// `flux demo --multi`: six gateways on one subnet, five of them misbehaving.
//   Gateway A: the subnet owner's (honest).
//   Gateway B: a second validator's published service, run with a TEST-ONLY fault switch that makes it
//              never call the best miner (starvation).
//   Gateway C: a third validator's service whose fault switch signs fake "timeout" receipts for the best
//              miner without ever calling it (phantom failures).
//   Gateway D: a fourth validator's service that says it keeps every body for audit, but deletes them all
//              once the sample is decided.
//   Gateway E: a fifth validator's service that records the best miner's good answers as failed. Caught
//              from the miner's own copy of each request and answer: every receipt, not a sample.
//   Gateway F: a sixth validator's service that records the bad miner's failing answers as passing, and the
//              bad miner keeps its copies to itself. Those receipts earn it nothing: it can't show its answers.
// The validator scores from all four, trusts each separately, catches B, C and D from their own receipts,
// the miners' logs and its audits, drops them, and keeps setting weights from A. Fresh local chain.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, createWriteStream } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { defaultConfig, saveConfig, loadConfig, fluxHome, dbPath } from '../core/config.ts'
import { cryptoReady, keyFromUri } from '../core/crypto.ts'
import { send, st, stx, metagraph, ownerHotkey, bestBlock, chainId, trustedServiceHotkey, waitBlocks, TAO, type Api } from '../core/chain.ts'
import { openDb } from '../core/db.ts'
import { verifyReceipt, type Receipt } from '../core/receipts.ts'
import { weightsFromReceipts, paymentWeightsFor } from '../core/weights.ts'
import { createApiKey } from '../gateway/billing.ts'
import { checkServed } from '../client/verify.ts'
import { invoiceChecker } from '../examples/invoice/checker.ts'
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

export async function demoMulti(): Promise<boolean> {
  const t0 = Date.now()
  process.env.FLUX_HOME = join(process.env.FLUX_HOME ?? '.flux', 'demo')
  rmSync(fluxHome(), { recursive: true, force: true })
  const homeA = fluxHome(), homeB = join(homeA, 'gateway-b'), homeC = join(homeA, 'gateway-c'), homeD = join(homeA, 'gateway-d'), homeE = join(homeA, 'gateway-e'), homeF = join(homeA, 'gateway-f')
  const A = 'http://127.0.0.1:8080', B = 'http://127.0.0.1:8081', C = 'http://127.0.0.1:8082', D = 'http://127.0.0.1:8083', E = 'http://127.0.0.1:8084', F = 'http://127.0.0.1:8085'
  const base = defaultConfig()
  saveConfig({ ...base, gateway: { ...base.gateway, auditRate: 1 }, validator: { ...base.validator, sampleRate: 1, intervalSec: 3, gateways: [A, B, C, D, E, F] } })
  const cfg = loadConfig()
  await cryptoReady()
  say(c.bold('Flux demo: six gateways on one subnet; five misbehave: starving, faking failures, deleting audit data, lying against and for miners'))
  say(c.dim('Gateways B to F run with TEST-ONLY fault switches (skip / fake-timeout / misscore of UID 2, drop-bodies, inflate UID 3, whose miner also hides its copies). Detection uses only real receipts, miner logs and copies, audits and chain state.'))
  let api: Api | undefined, stack: Stack | undefined
  const extra: ReturnType<typeof spawn>[] = []
  try {
    api = await ensureLocalChain(cfg, s => info(`[chain] ${s}`), true)
    const genesis = await chainId(api)
    cfg.netuid = await bootstrapLocal(api, cfg, s => info(`[setup] ${s}`))
    saveConfig(cfg)
    const netuid = cfg.netuid, q = st(api), t = stx(api)
    const alice = keyFromUri('//Alice')
    const good = keyFromUri(cfg.keys.minerGoodHot).address, bad = keyFromUri(cfg.keys.minerBadHot).address

    // five more validators run gateways B to F as their published services (no owner rights)
    async function serviceValidator(n: number, url: string, home: string, port: number) {
      const v = { cold: keyFromUri(`//FluxValidator${n}`), hot: keyFromUri(`//FluxValidator${n}/hot`) }
      await send(api!, api!.tx.utility.batchAll([api!.tx.balances.transferKeepAlive(v.cold.address, 2000n * TAO), api!.tx.balances.transferKeepAlive(v.hot.address, TAO)]), alice, `fund v${n}`)
      await send(api!, t.burnedRegister(netuid, v.hot.address), v.cold, `register v${n}`)
      await send(api!, t.addStake(v.hot.address, netuid, 1000n * TAO), v.cold, `stake v${n}`)
      const uid = Number((await q.uids(netuid, v.hot.address)).unwrap().toString())
      for (let i = 0; i < 120 && !((await q.validatorPermit(netuid)).toJSON() as boolean[])[uid]; i++) await waitBlocks(api!, 5)
      await send(api!, t.setService(netuid, v.hot.address, `${url}/services.json`), v.cold, `setService v${n}`)
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'config.json'), JSON.stringify({ ...cfg, keys: { ...cfg.keys, validatorCold: `//FluxValidator${n}`, validatorHot: `//FluxValidator${n}/hot`, billing: `//FluxGatewayBilling${n}` }, service: { role: 'validator' }, gateway: { ...cfg.gateway, port, publicUrl: url }, minerAllowlist: [good, bad], validator: { ...cfg.validator, gateways: [url] } }, null, 2))
      info(`[setup] validator uid ${uid} holds a permit and published ${url} as its service`)
      return uid
    }
    const v2uid = await serviceValidator(2, B, homeB, 8081)
    const v3uid = await serviceValidator(3, C, homeC, 8082)
    const v4uid = await serviceValidator(4, D, homeD, 8083)
    const v5uid = await serviceValidator(5, E, homeE, 8084)
    const v6uid = await serviceValidator(6, F, homeF, 8085)

    // the validator also shops at gateway A like any customer, with known-answer requests (mystery shopping)
    const shopper = keyFromUri('//FluxMysteryShopper')
    await send(api, api.tx.balances.transferKeepAlive(shopper.address, 5n * TAO), alice, 'fund shopper')
    cfg.validator.mystery = { everySec: 8, keys: { [A]: createApiKey(openDb(dbPath()), shopper.address).key } }
    saveConfig(cfg)

    process.env.FLUX_MINER_WITHHOLD_COPIES = bad // TEST-ONLY: the bad miner keeps its copies to itself
    stack = await startServices('files')
    for (const [home, fault, name] of [[homeB, `skip:${good}`, 'gateway-b'], [homeC, `fake-timeout:${good}`, 'gateway-c'], [homeD, 'drop-bodies', 'gateway-d'], [homeE, `misscore:${good}`, 'gateway-e'], [homeF, `inflate:${bad}`, 'gateway-f']]) {
      const out = createWriteStream(join(homeA, 'logs', `${name}.log`))
      const p = spawn(process.execPath, ['--import', 'tsx', 'src/gateway/server.ts'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FLUX_HOME: home, FLUX_FAULT: fault } })
      p.stdout!.pipe(out); p.stderr!.pipe(out); extra.push(p)
    }
    const infoOf = (url: string) => until(async () => { const r = await fetch(`${url}/v1/info`); return r.ok ? r.json() : undefined }, 60_000)
    const infoA: any = await infoOf(A), infoB: any = await infoOf(B), infoC: any = await infoOf(C), infoD: any = await infoOf(D), infoE: any = await infoOf(E), infoF: any = await infoOf(F)
    if (!infoA || !infoB || !infoC || !infoD || !infoE || !infoF) throw new Error('a gateway did not start; see logs/')
    const neurons = await metagraph(api, netuid)
    const uidOf = new Map(neurons.map(n => [n.hotkey, n.uid]))
    const goodUid = uidOf.get(good)!, badUid = uidOf.get(bad)!, vUid = uidOf.get(keyFromUri(cfg.keys.validatorHot).address)!
    const statusFile = join(homeA, 'validator-status.json')
    const status = () => (existsSync(statusFile) ? JSON.parse(readFileSync(statusFile, 'utf8')) : undefined)
    const gwStatus = (url: string) => status()?.gateways?.find((g: any) => g.url === url)

    // ---- 1 ----
    step(1, 'Six gateways serve the same subnet, each allowed by the chain')
    const subnetOwner = await ownerHotkey(api, netuid)
    const trustA = await trustedServiceHotkey(api, netuid, infoA.gateway_hotkey), trustB = await trustedServiceHotkey(api, netuid, infoB.gateway_hotkey)
    check(trustA.ok && trustA.role === 'owner' && infoA.gateway_hotkey === subnetOwner, `gateway A signs as the subnet owner hotkey (chain: SubnetOwnerHotkey)`)
    check(trustB.ok && trustB.role === 'validator', `gateway B signs as validator uid ${v2uid}, which the chain shows holds a permit and published the service`)
    const trustC = await trustedServiceHotkey(api, netuid, infoC.gateway_hotkey)
    check(trustC.ok && trustC.role === 'validator', `gateway C signs as validator uid ${v3uid}, likewise allowed by the chain`)
    const trustD = await trustedServiceHotkey(api, netuid, infoD.gateway_hotkey)
    check(trustD.ok && trustD.role === 'validator' && infoD.audit_rate === 1, `gateway D signs as validator uid ${v4uid}, allowed by the chain, and says it keeps 100% of bodies for audit`)
    const trustE = await trustedServiceHotkey(api, netuid, infoE.gateway_hotkey)
    check(trustE.ok && trustE.role === 'validator', `gateway E signs as validator uid ${v5uid}, allowed by the chain`)
    const trustF = await trustedServiceHotkey(api, netuid, infoF.gateway_hotkey)
    check(trustF.ok && trustF.role === 'validator', `gateway F signs as validator uid ${v6uid}, allowed by the chain`)

    // customers with credit on both gateways
    const customer = keyFromUri(cfg.keys.customer)
    const keyA = createApiKey(openDb(dbPath()), customer.address).key
    const keyB = createApiKey(openDb(join(homeB, 'flux.db')), customer.address).key
    const keyC = createApiKey(openDb(join(homeC, 'flux.db')), customer.address).key
    const keyD = createApiKey(openDb(join(homeD, 'flux.db')), customer.address).key
    const keyE = createApiKey(openDb(join(homeE, 'flux.db')), customer.address).key
    const keyF = createApiKey(openDb(join(homeF, 'flux.db')), customer.address).key
    await send(api, api.tx.utility.batchAll([infoA, infoB, infoC, infoD, infoE, infoF].map(i => api!.tx.balances.transferKeepAlive(i.billing_address, TAO))), customer, 'deposits')
    const bal = async (url: string, key: string) => Number(((await fetch(`${url}/v1/balance`, { headers: { authorization: `Bearer ${key}` } }).then(r => r.json())) as any).remaining_tao)
    await send(api, api.tx.balances.transferKeepAlive(infoA.billing_address, 2n * TAO), shopper, 'shopper deposit')
    await until(async () => ((await bal(A, keyA)) >= 1 && (await bal(B, keyB)) >= 1 && (await bal(C, keyC)) >= 1 && (await bal(D, keyD)) >= 1 && (await bal(E, keyE)) >= 1 && (await bal(F, keyF)) >= 1 ? true : undefined), 90_000)
    // the starvation check only expects miners seen serving for longer than its grace period
    await until(async () => (status() ? true : undefined), 60_000)
    await sleep(22_000)

    // ---- 2 ----
    step(2, 'Customers use all six; B starves the best miner, C fakes its timeouts, D looks normal, E calls its answers wrong, F calls the bad miner right')
    const post = (url: string, key: string) => fetch(`${url}/v1/extract`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(generateInvoice(Math.floor(Math.random() * 1e9)).request) }).then(async r => ({ status: r.status, body: await r.json() as any }))
    const a1 = await post(A, keyA)
    const paidBlock = await bestBlock(api)
    check(a1.status === 200 && a1.body.miner_uid === goodUid && (a1.body.receipts ?? []).length === 2, `via gateway A: both miners called, UID ${goodUid}'s answer returned, charged ${a1.body.charged_tao} TAO`)
    const bs = [await post(B, keyB), await post(B, keyB), await post(B, keyB)]
    const bReceipts: Receipt[] = bs.flatMap(r => r.body.receipts ?? [])
    check(bReceipts.length === 3 && bReceipts.every(r => r.miner_uid === badUid && verifyReceipt(r, infoB.gateway_hotkey, genesis).ok), `via gateway B: 3 requests, and B's own signed receipts show only UID ${badUid} was called; UID ${goodUid} was left out of all three`)
    const cs = [await post(C, keyC), await post(C, keyC), await post(C, keyC)]
    const cReceipts: Receipt[] = cs.flatMap(r => r.body.receipts ?? [])
    const fake = cReceipts.filter(r => r.miner_uid === goodUid)
    check(fake.length === 3 && fake.every(r => r.status === 'timeout' && verifyReceipt(r, infoC.gateway_hotkey, genesis).ok), `via gateway C: 3 requests, and C signed a "timeout" receipt for UID ${goodUid} each time (it never called it)`)
    const ds = [await post(D, keyD), await post(D, keyD)]
    check(ds.every(r => r.status === 200 && r.body.miner_uid === goodUid && (r.body.receipts ?? []).length === 2), `via gateway D: 2 requests answered correctly by UID ${goodUid}, both miners called (D's fault is invisible to the customer)`)
    const es = [await post(E, keyE), await post(E, keyE)]
    const eGood = es.flatMap(r => (r.body.receipts ?? []) as Receipt[]).filter(r => r.miner_uid === goodUid)
    check(eGood.length === 2 && eGood.every(r => r.status === 'ok' && !r.pass && verifyReceipt(r, infoE.gateway_hotkey, genesis).ok), `via gateway E: 2 requests; E's signed receipts say UID ${goodUid}'s answers failed ("${eGood[0]?.reason}"), so the customer got nothing and paid nothing`)
    const fs = [await post(F, keyF), await post(F, keyF)]
    const fBad = fs.flatMap(r => (r.body.receipts ?? []) as Receipt[]).filter(r => r.miner_uid === badUid)
    check(fBad.length === 2 && fBad.every(r => r.pass && r.score === 1 && r.paid && verifyReceipt(r, infoF.gateway_hotkey, genesis).ok), `via gateway F: 2 paid requests; F's signed receipts say UID ${badUid}'s answers passed with score 1 (they drop a line item)`)
    // a customer of F who is served the bad answer checks it, and proves it to the validator
    let dispute: any, servedBad = 0
    for (let i = 0; i < 10 && !dispute; i++) {
      const request = generateInvoice(Math.floor(Math.random() * 1e9)).request
      const r = await fetch(`${F}/v1/extract`, { method: 'POST', headers: { authorization: `Bearer ${keyF}`, 'content-type': 'application/json' }, body: JSON.stringify(request) }).then(async x => ({ status: x.status, body: await x.json() as any }))
      if (r.status !== 200 || r.body.miner_uid !== badUid) continue
      servedBad++
      const c = await checkServed(invoiceChecker, request.text, r.body, infoF.gateway_hotkey, genesis)
      if (!c.ok && c.dispute) dispute = { ...c.dispute, why: c.why }
    }
    const filed = dispute && await fetch(`http://127.0.0.1:${cfg.validator.disputePort}/v1/disputes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(dispute) }).then(async x => ({ status: x.status, body: await x.json() as any })).catch(() => undefined)
    check(!!filed && filed.status === 200 && filed.body.upheld === true, `a customer of F was served UID ${badUid}'s answer, checked it against its receipt and the public checker (${dispute?.why ?? 'no dispute'}), and sent the proof to the validator: ${filed ? (filed.body.upheld ? 'upheld' : `rejected: ${filed.body.why}`) : 'not sent'}`)

    // ---- 3 ----
    step(3, 'The validator checks each gateway separately')
    const caught = await until(async () => { const b = gwStatus(B); return b && b.trusted === false && /starving/.test(b.reason) ? b : undefined }, 120_000)
    check(!!caught, `gateway B distrusted: ${caught?.reason ?? gwStatus(B)?.reason ?? 'no verdict'}`)
    const caughtC = await until(async () => { const x = gwStatus(C); return x && x.trusted === false && /never received/.test(x.reason) ? x : undefined }, 150_000)
    check(!!caughtC, `gateway C distrusted: ${caughtC?.reason ?? gwStatus(C)?.reason ?? 'no verdict'} (UID ${goodUid}'s own log has none of those calls, and it answered the validator's tests at the same time)`)
    const caughtD = await until(async () => { const x = gwStatus(D); return x && x.trusted === false && /bodies are gone/.test(x.reason) ? x : undefined }, 120_000)
    check(!!caughtD, `gateway D distrusted: ${caughtD?.reason ?? gwStatus(D)?.reason ?? 'no verdict'} (a later block picked those requests for audit after D had answered; D had already deleted them)`)
    const caughtE = await until(async () => { const x = gwStatus(E); return x && x.trusted === false && /miner's own copy/.test(x.reason) ? x : undefined }, 120_000)
    check(!!caughtE, `gateway E distrusted: ${caughtE?.reason ?? gwStatus(E)?.reason ?? 'no verdict'} (UID ${goodUid} kept a copy of each request and its answer; the checker passes them)`)
    const caughtF = await until(async () => { const x = gwStatus(F); return x && x.trusted === false && x.withheldCopies >= 2 ? x : undefined }, 120_000)
    check(!!caughtF, `gateway F distrusted: ${caughtF?.reason ?? gwStatus(F)?.reason ?? 'no verdict'}; and even before that, UID ${badUid} earned nothing from F's ${caughtF?.withheldCopies ?? 0} favourable receipts: it kept its copies to itself, so it can't show the answers it would be paid for`)
    const a = gwStatus(A)
    check(!!a && a.trusted === true, `gateway A still trusted: ${a?.reason ?? 'no verdict'}`)
    const shopped = await until(async () => { const x = gwStatus(A); return x?.mystery?.answered >= 2 ? x.mystery : undefined }, 90_000)
    check(!!shopped && shopped.meanTruth === 1 && (gwStatus(A)?.trusted ?? false), `the validator bought ${shopped?.sent ?? 0} known-answer requests from A as an ordinary customer (A and the miners can't tell them from real traffic): ${shopped?.answered ?? 0} answered, ${Math.round((shopped?.meanTruth ?? 0) * 100)}% right, verdicts match the checker`)

    // ---- 4 ----
    step(4, 'Rewards keep flowing from the honest gateway')
    const set = await until(async () => {
      const lu = Number(((await q.lastUpdate(netuid)).toJSON() as number[])[vUid] ?? 0)
      const s = status()
      return lu > paidBlock && s?.trustedGateways?.length === 1 && s.trustedGateways[0] === A ? s : undefined
    }, 240_000)
    check(!!set, `validator set weights from 1 of 6 gateways (${set?.trustedGateways?.join(', ') ?? 'none'})`)
    const fromA: Receipt[] = ((await fetch(`${A}/v1/receipts?after=0&limit=500`).then(r => r.json())) as any).receipts.filter((r: Receipt) => verifyReceipt(r, infoA.gateway_hotkey, genesis).ok)
    const expected = weightsFromReceipts(fromA, uidOf, new Set([subnetOwner, keyFromUri(cfg.keys.validatorHot).address, infoB.gateway_hotkey, infoC.gateway_hotkey, infoD.gateway_hotkey, infoE.gateway_hotkey, infoF.gateway_hotkey]), paymentWeightsFor(cfg.network, cfg.validator.paymentWeights))
    const onChain = (await q.weights(netuid, vUid)).toJSON() as [number, number][]
    const nz = (rows: [number, number][]) => JSON.stringify(rows.filter(([, w]) => w > 0))
    check(nz(onChain) === nz(expected.uids.map((u, i) => [u, expected.weights[i]])), `on-chain weights ${JSON.stringify(onChain)} = weights recomputed from gateway A's verified receipts alone`)
    const tempo = Number((await q.tempo(netuid)).toString()), b0 = await bestBlock(api)
    await until(async () => ((await bestBlock(api!)) >= b0 + tempo + 2 ? true : undefined), 120_000, 500)
    const inc = (await q.incentive(netuid)).toJSON() as number[]
    const total = inc.reduce((x, y) => x + y, 0)
    check(total > 0 && inc[goodUid] > (inc[badUid] ?? 0), `incentive: UID ${goodUid} ${Math.round((100 * (inc[goodUid] ?? 0)) / (total || 1))}%, UID ${badUid} ${Math.round((100 * (inc[badUid] ?? 0)) / (total || 1))}%: the starved miner is still rewarded through the honest gateway`)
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
