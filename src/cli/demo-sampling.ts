// `flux demo --sampling`: four miners, and each request goes to only 2 of them. Which 2 is decided by the
// customer's payload and the gateway's beacon (a hash chain it committed to), never by the gateway.
//   Gateway A: the subnet owner's (honest). The customer recomputes every assignment from the receipts.
//   Gateway B: a second validator's service with a TEST-ONLY fault switch that always sends the request
//              to one friendly miner, in place of a miner the assignment picked (steering).
//   Gateway C: a third validator's service with a TEST-ONLY fault switch that pairs up in-flight requests
//              and hands out its beacon values in whichever order leaves one good miner out more often.
//              Every single assignment is valid; only how often each miner is picked gives it away.
// The validator recomputes the assignments and their rates, drops B and C, and sets weights from A.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, createWriteStream } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { defaultConfig, saveConfig, loadConfig, fluxHome, dbPath } from '../core/config.ts'
import { cryptoReady, keyFromUri } from '../core/crypto.ts'
import { send, st, stx, metagraph, ownerHotkey, bestBlock, chainId, trustedServiceHotkey, waitBlocks, ipToU128, TAO, type Api } from '../core/chain.ts'
import { openDb } from '../core/db.ts'
import { verifyReceipt, type Receipt } from '../core/receipts.ts'
import { weightsFromReceipts, paymentWeightsFor } from '../core/weights.ts'
import { assignMiners, assignmentSeed, contentSha256 } from '../core/assignment.ts'
import { BeaconVerifier } from '../core/beacon.ts'
import { createApiKey } from '../gateway/billing.ts'
import { generateInvoice } from '../examples/invoice/invoice.ts'
import { ensureLocalChain, bootstrapLocal } from './bootstrap.ts'
import { startServices, type Stack } from './stack.ts'

const c = { dim: (s: string) => `\x1b[2m${s}\x1b[0m`, bold: (s: string) => `\x1b[1m${s}\x1b[0m`, green: (s: string) => `\x1b[32m${s}\x1b[0m`, red: (s: string) => `\x1b[31m${s}\x1b[0m`, cyan: (s: string) => `\x1b[36m${s}\x1b[0m` }
const say = (s: string) => console.log(s)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const info = (s: string) => say(c.dim(`    ${s}`))
interface StepResult { n: number; title: string; checks: { ok: boolean; what: string }[] }
const results: StepResult[] = []
let current: StepResult | undefined
function step(n: number, title: string) { current = { n, title, checks: [] }; results.push(current); say(`\n${c.bold(c.cyan(`[${n}/4]`))} ${c.bold(title)}`) }
function check(ok: boolean, what: string) { current!.checks.push({ ok, what }); say(`  ${ok ? c.green('✓') : c.red('✗')} ${what}`); return ok }
async function until<T>(fn: () => Promise<T | undefined>, timeoutMs: number, every = 1000): Promise<T | undefined> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = await fn().catch(() => undefined); if (v !== undefined) return v; await sleep(every) }
  return undefined
}

const K = 2
const EXTRA = [{ mode: 'good', uri: '//FluxMiner3', port: 8093 }, { mode: 'bad', uri: '//FluxMiner4', port: 8094 }] as const

export async function demoSampling(): Promise<boolean> {
  const t0 = Date.now()
  process.env.FLUX_HOME = join(process.env.FLUX_HOME ?? '.flux', 'demo')
  rmSync(fluxHome(), { recursive: true, force: true })
  const homeA = fluxHome(), homeB = join(homeA, 'gateway-b'), homeC = join(homeA, 'gateway-c')
  const A = 'http://127.0.0.1:8080', B = 'http://127.0.0.1:8081', C = 'http://127.0.0.1:8082'
  const base = defaultConfig()
  saveConfig({ ...base, gateway: { ...base.gateway, auditRate: 1, fanout: K, rateLimit: { capacity: 1000, refillPerSec: 100 } }, validator: { ...base.validator, sampleRate: 1, intervalSec: 3, gateways: [A, B, C] } })
  const cfg = loadConfig()
  await cryptoReady()
  say(c.bold(`Flux demo: four miners, each request to ${K} of them, picked by the payload and the gateway's beacon`))
  say(c.dim('Gateways B and C run with TEST-ONLY fault switches (steer: always call one friendly miner; reorder: pair requests to keep a miner out). Detection uses only real receipts and chain state.'))
  let api: Api | undefined, stack: Stack | undefined
  const extra: ReturnType<typeof spawn>[] = []
  try {
    api = await ensureLocalChain(cfg, s => info(`[chain] ${s}`), true)
    const genesis = await chainId(api)
    cfg.netuid = await bootstrapLocal(api, cfg, s => info(`[setup] ${s}`))
    const netuid = cfg.netuid, q = st(api), t = stx(api)
    const alice = keyFromUri('//Alice')

    // two more miners (one good, one bad) on their own ports
    for (const m of EXTRA) {
      const cold = keyFromUri(m.uri), hot = keyFromUri(`${m.uri}/hot`)
      await send(api, api.tx.utility.batchAll([api.tx.balances.transferKeepAlive(cold.address, 100n * TAO), api.tx.balances.transferKeepAlive(hot.address, TAO)]), alice, `fund ${m.uri}`)
      await send(api, t.burnedRegister(netuid, hot.address), cold, `register ${m.uri}`)
      await send(api, t.serveAxon(netuid, 1, ipToU128(cfg.miners.axonIp), m.port, 4, 0, 0, 0), hot, `serveAxon ${m.uri}`)
    }
    const minerKeys = [cfg.keys.minerGoodHot, cfg.keys.minerBadHot, ...EXTRA.map(m => `${m.uri}/hot`)].map(u => keyFromUri(u).address)
    const goodSet = new Set([minerKeys[0], minerKeys[2]])
    const friend = minerKeys[1] // a bad miner that gateway B favours
    cfg.minerAllowlist = minerKeys
    saveConfig(cfg)

    // two more validators run gateways B and C as their published services
    async function serviceValidator(n: number, url: string, home: string, port: number) {
      const v = { cold: keyFromUri(`//FluxValidator${n}`), hot: keyFromUri(`//FluxValidator${n}/hot`) }
      await send(api!, api!.tx.utility.batchAll([api!.tx.balances.transferKeepAlive(v.cold.address, 2000n * TAO), api!.tx.balances.transferKeepAlive(v.hot.address, TAO)]), alice, `fund v${n}`)
      await send(api!, t.burnedRegister(netuid, v.hot.address), v.cold, `register v${n}`)
      await send(api!, t.addStake(v.hot.address, netuid, 1000n * TAO), v.cold, `stake v${n}`)
      const uid = Number((await q.uids(netuid, v.hot.address)).unwrap().toString())
      for (let i = 0; i < 120 && !((await q.validatorPermit(netuid)).toJSON() as boolean[])[uid]; i++) await waitBlocks(api!, 5)
      await send(api!, t.setService(netuid, v.hot.address, `${url}/services.json`), v.cold, `setService v${n}`)
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'config.json'), JSON.stringify({ ...cfg, keys: { ...cfg.keys, validatorCold: `//FluxValidator${n}`, validatorHot: `//FluxValidator${n}/hot`, billing: `//FluxGatewayBilling${n}` }, service: { role: 'validator' }, gateway: { ...cfg.gateway, port, publicUrl: url }, validator: { ...cfg.validator, gateways: [url] } }, null, 2))
      return uid
    }
    const v2uid = await serviceValidator(2, B, homeB, 8081)
    const v3uid = await serviceValidator(3, C, homeC, 8082)
    const victim = minerKeys[2] // a good miner that gateway C keeps out when it can

    stack = await startServices('files')
    const spawnLogged = (name: string, args: string[], env: Record<string, string>) => {
      const out = createWriteStream(join(homeA, 'logs', `${name}.log`))
      const p = spawn(process.execPath, ['--import', 'tsx', ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
      p.stdout!.pipe(out); p.stderr!.pipe(out); extra.push(p)
    }
    for (const m of EXTRA) spawnLogged(`miner-${m.uri.slice(2).toLowerCase()}`, ['src/miner/server.ts', m.mode, `${m.uri}/hot`, String(m.port)], { FLUX_HOME: homeA })
    spawnLogged('gateway-b', ['src/gateway/server.ts'], { FLUX_HOME: homeB, FLUX_FAULT: `steer:${friend}` })
    spawnLogged('gateway-c', ['src/gateway/server.ts'], { FLUX_HOME: homeC, FLUX_FAULT: `reorder:${victim}` })
    const infoOf = (url: string) => until(async () => { const r = await fetch(`${url}/v1/info`); const j: any = r.ok ? await r.json() : undefined; return j?.miners?.length === 4 ? j : undefined }, 90_000)
    const infoA: any = await infoOf(A), infoB: any = await infoOf(B), infoC: any = await infoOf(C)
    if (!infoA || !infoB || !infoC) throw new Error('a gateway did not start or does not see 4 miners; see logs/')
    const neurons = await metagraph(api, netuid)
    const uidOf = new Map(neurons.map(n => [n.hotkey, n.uid]))
    const vUid = uidOf.get(keyFromUri(cfg.keys.validatorHot).address)!
    const uids = (hks: Iterable<string>) => [...hks].map(h => uidOf.get(h)).sort((a, b) => a! - b!).join('+')
    const statusFile = join(homeA, 'validator-status.json')
    const status = () => (existsSync(statusFile) ? JSON.parse(readFileSync(statusFile, 'utf8')) : undefined)
    const gwStatus = (url: string) => status()?.gateways?.find((g: any) => g.url === url)

    // ---- 1 ----
    step(1, `Four miners serve one subnet; three gateways each send a request to ${K} of them`)
    const serving = neurons.filter(n => minerKeys.includes(n.hotkey) && n.axon)
    check(serving.length === 4, `4 miners serving on chain: good UIDs ${uids(goodSet)}, bad UIDs ${uids(minerKeys.filter(h => !goodSet.has(h)))}`)
    const owner = await ownerHotkey(api, netuid)
    const tA = await trustedServiceHotkey(api, netuid, infoA.gateway_hotkey), tB = await trustedServiceHotkey(api, netuid, infoB.gateway_hotkey), tC = await trustedServiceHotkey(api, netuid, infoC.gateway_hotkey)
    check(tA.ok && infoA.gateway_hotkey === owner && tB.ok && tB.role === 'validator' && tC.ok && tC.role === 'validator', `gateway A signs as the subnet owner, gateways B and C as validators uid ${v2uid} and ${v3uid} (permit + published service)`)
    check(infoA.fanout === K && infoB.fanout === K && infoC.fanout === K && /^[0-9a-f]{64}$/.test(infoA.beacon_tip) && /^[0-9a-f]{64}$/.test(infoB.beacon_tip), `all declare ${K} miners per request and publish a beacon tip (A: ${infoA.beacon_tip.slice(0, 12)}…)`)

    const customer = keyFromUri(cfg.keys.customer)
    const keyA = createApiKey(openDb(dbPath()), customer.address).key, keyB = createApiKey(openDb(join(homeB, 'flux.db')), customer.address).key, keyC = createApiKey(openDb(join(homeC, 'flux.db')), customer.address).key
    await send(api, api.tx.utility.batchAll([[infoA, 2n], [infoB, 2n], [infoC, 6n]].map(([i, n]: any) => api!.tx.balances.transferKeepAlive(i.billing_address, n * TAO))), customer, 'deposits')
    const bal = async (url: string, key: string) => Number(((await fetch(`${url}/v1/balance`, { headers: { authorization: `Bearer ${key}` } }).then(r => r.json())) as any).remaining_tao)
    await until(async () => ((await bal(A, keyA)) >= 1 && (await bal(B, keyB)) >= 1 && (await bal(C, keyC)) >= 5 ? true : undefined), 90_000)
    await until(async () => (status() ? true : undefined), 60_000)
    await sleep(22_000) // miners must be seen serving for the validator's grace period before they're expected
    const post = async (url: string, key: string) => {
      const request = generateInvoice(Math.floor(Math.random() * 1e9)).request
      // the gateway rate-limits each key (10 at once, then 1 per second): wait and retry like a client would
      let r = await fetch(`${url}/v1/extract`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(request) })
      for (let i = 0; r.status === 429 && i < 10; i++) {
        await sleep(1100)
        r = await fetch(`${url}/v1/extract`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(request) })
      }
      return { request, status: r.status, receipts: (((await r.json()) as any).receipts ?? []) as Receipt[] }
    }

    // ---- 2 ----
    step(2, 'Customers use gateway A, and recompute every assignment themselves')
    const beaconA = new BeaconVerifier(), load = new Map(minerKeys.map(h => [h, 0]))
    let exact = 0, beaconOk = 0, payloadOk = 0, paidA = 0
    const N = 12
    for (let i = 0; i < N; i++) {
      const r = await post(A, keyA)
      if (r.status === 200) paidA++
      const rc = r.receipts[0]
      if (rc && rc.content_sha256 === contentSha256(r.request)) payloadOk++
      if (rc && r.receipts.every(x => verifyReceipt(x, infoA.gateway_hotkey, genesis).ok && x.beacon_index === rc.beacon_index) && beaconA.check({ tip: rc.beacon_tip, index: rc.beacon_index, value: rc.beacon_value }, rc.request_id).ok) beaconOk++
      const expected = rc ? assignMiners(assignmentSeed(rc.content_sha256, rc.beacon_value), minerKeys, K) : []
      const called = r.receipts.map(x => x.miner_hotkey)
      if (called.length === K && expected.every(h => called.includes(h))) exact++
      for (const h of called) load.set(h, (load.get(h) ?? 0) + 1)
    }
    const paidBlock = await bestBlock(api)
    check(payloadOk === N && beaconOk === N, `${N} requests: each receipt carries the hash of the customer's own payload, and a beacon value that hashes back to A's tip (indices in order, none reused)`)
    check(exact === N, `${exact} of ${N} requests went to exactly the ${K} miners that H(payload, beacon) picks: the customer recomputed each one`)
    check([...load.values()].every(n => n > 0), `the work spread over all four miners: ${[...load].map(([h, n]) => `UID ${uidOf.get(h)} ${n}`).join(', ')} (${paidA} of ${N} paid: a request assigned only bad miners has no passing answer and costs nothing)`)

    // ---- 3 ----
    step(3, 'Gateway B steers work to a friendly miner; gateway C reorders requests to keep a good miner out')
    let steered = 0, sent = 0
    while (steered < 3 && sent < 20) {
      const r = await post(B, keyB); sent++
      const rc = r.receipts[0]
      if (!rc) continue
      const expected = assignMiners(assignmentSeed(rc.content_sha256, rc.beacon_value), minerKeys, K)
      if (!expected.includes(friend) && r.receipts.some(x => x.miner_hotkey === friend)) steered++
    }
    check(steered >= 3, `${sent} requests via B: in ${steered} of them B's own signed receipts show it called UID ${uidOf.get(friend)}, which the assignment didn't pick, instead of a miner it did`)
    let validC = 0, victimHits = 0
    const NC = 400
    for (let i = 0; i < NC; i += 2) {
      for (const r of await Promise.all([post(C, keyC), post(C, keyC)])) { // two in flight at once
        const rc = r.receipts[0]
        if (!rc) continue
        const expected = assignMiners(assignmentSeed(rc.content_sha256, rc.beacon_value), minerKeys, K), called = r.receipts.map(x => x.miner_hotkey)
        if (called.length === K && expected.every(h => called.includes(h))) validC++
        if (called.includes(victim)) victimHits++
      }
    }
    check(validC === NC && victimHits < NC * 0.42, `${NC} requests via C, two at a time: all ${validC} went to exactly their assigned miners, yet UID ${uidOf.get(victim)} got ${victimHits} of them where chance gives ~${NC / 2}: C chose which request got which beacon value`)

    // ---- 4 ----
    step(4, 'The validator recomputes the assignments, drops B, and rewards from A')
    const caught = await until(async () => { const b = gwStatus(B); return b && b.trusted === false && /weren't assigned|starving/.test(b.reason) ? b : undefined }, 150_000)
    check(!!caught, `gateway B distrusted: ${caught?.reason ?? gwStatus(B)?.reason ?? 'no verdict'}`)
    const caughtC = await until(async () => { const x = gwStatus(C); return x && x.trusted === false && /chance doesn't explain/.test(x.reason) ? x : undefined }, 180_000)
    check(!!caughtC, `gateway C distrusted: ${caughtC?.reason ?? gwStatus(C)?.reason ?? 'no verdict'}`)
    const a = gwStatus(A)
    check(!!a && a.trusted === true && a.beaconGaps === 0 && a.fanoutChanges === 0, `gateway A trusted: ${a?.reason ?? 'no verdict'} (beacon gaps ${a?.beaconGaps}, fanout changes ${a?.fanoutChanges})`)
    const set = await until(async () => {
      const lu = Number(((await q.lastUpdate(netuid)).toJSON() as number[])[vUid] ?? 0)
      const s = status()
      return lu > paidBlock && s?.trustedGateways?.length === 1 && s.trustedGateways[0] === A ? s : undefined
    }, 240_000)
    const fromA: Receipt[] = ((await fetch(`${A}/v1/receipts?after=0&limit=500`).then(r => r.json())) as any).receipts.filter((r: Receipt) => verifyReceipt(r, infoA.gateway_hotkey, genesis).ok)
    const expected = weightsFromReceipts(fromA, uidOf, new Set([owner, keyFromUri(cfg.keys.validatorHot).address, infoB.gateway_hotkey, infoC.gateway_hotkey]), paymentWeightsFor(cfg.network, cfg.validator.paymentWeights))
    const onChain = (await q.weights(netuid, vUid)).toJSON() as [number, number][]
    const nz = (rows: [number, number][]) => JSON.stringify(rows.filter(([, w]) => w > 0))
    const good = onChain.filter(([u, w]) => w > 0 && goodSet.has(neurons.find(n => n.uid === u)?.hotkey ?? '')).length
    check(!!set && nz(onChain) === nz(expected.uids.map((u, i) => [u, expected.weights[i]])) && good === onChain.filter(([, w]) => w > 0).length, `weights set from gateway A alone: on chain ${JSON.stringify(onChain)} = recomputed from A's receipts; only the good miners (UIDs ${uids(goodSet)}) are rewarded`)
  } catch (e: any) {
    if (!current) step(0, 'Setup')
    check(false, `aborted: ${e.message}`)
  } finally {
    for (const p of extra) p.kill('SIGTERM')
    await stack?.stop()
    await api?.disconnect().catch(() => {})
  }
  say(`\n${c.bold('Summary')} ${c.dim(`(${((Date.now() - t0) / 1000).toFixed(0)} s)`)}`)
  for (const r of results) {
    const ok = r.checks.length > 0 && r.checks.every(x => x.ok)
    say(`  ${ok ? c.green('PASS') : c.red('FAIL')}  ${r.n}. ${r.title} ${c.dim(`(${r.checks.filter(x => x.ok).length}/${r.checks.length} checks)`)}`)
  }
  const allOk = results.length === 4 && results.every(r => r.checks.length > 0 && r.checks.every(x => x.ok))
  say(allOk ? c.bold(c.green('\nAll four steps passed.')) : c.bold(c.red('\nSome steps failed.')))
  return allOk
}
