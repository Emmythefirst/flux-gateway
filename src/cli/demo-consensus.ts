// `flux demo --consensus`: a free-text task with no single checkable answer, judged by agreement between
// miners. Five miners: two honest, three that share the same wrong answer (a copied bad model), so they
// are a majority.
//   Gateway A: the subnet owner's (honest). It mixes canaries (known-answer requests) into its traffic;
//              each miner's vote counts in proportion to its canary record, so the wrong majority loses.
//   Gateway B: a second validator's service with a TEST-ONLY fault switch that tells miners which requests
//              are canaries. The three answer those right, look reliable, and win everything else.
// The validator buys known-answer requests from both like a customer (mystery shopping), re-checks the
// consensus verdicts with the weights rebuilt from the canary receipts, drops B, and rewards from A.
// Customers and the validator's shopper pay with prepaid blind-signed tokens, so the gateways can't tell
// the validator's purchases from anyone else's.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, createWriteStream } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { defaultConfig, saveConfig, loadConfig, fluxHome, dbPath } from '../core/config.ts'
import { cryptoReady, keyFromUri } from '../core/crypto.ts'
import { send, st, stx, metagraph, ownerHotkey, bestBlock, chainId, trustedServiceHotkey, waitBlocks, ipToU128, TAO, type Api } from '../core/chain.ts'
import { openDb } from '../core/db.ts'
import { verifyReceipt, type Receipt } from '../core/receipts.ts'
import { weightsFromReceipts, paymentWeightsFor } from '../core/weights.ts'
import { reliabilityAt } from '../core/reliability.ts'
import { runChecker } from '../checker/types.ts'
import { consensusChecker, trafficSentence, similarity } from '../examples/consensus/checker.ts'
import { createApiKey } from '../gateway/billing.ts'
import { buyTokens, type Token } from '../client/tokens.ts'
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

// two more colluders and one more honest miner, beside the stack's own two (honest :8091, colluder :8092)
const EXTRA = [{ mode: 'good', uri: '//FluxMiner3', port: 8093 }, { mode: 'bad', uri: '//FluxMiner4', port: 8094 }, { mode: 'bad', uri: '//FluxMiner5', port: 8095 }] as const
const pct = (x: number) => `${Math.round(x * 100)}%`

export async function demoConsensus(): Promise<boolean> {
  const t0 = Date.now()
  process.env.FLUX_HOME = join(process.env.FLUX_HOME ?? '.flux', 'demo')
  rmSync(fluxHome(), { recursive: true, force: true })
  const homeA = fluxHome(), homeB = join(homeA, 'gateway-b')
  const A = 'http://127.0.0.1:8080', B = 'http://127.0.0.1:8081'
  const base = defaultConfig()
  saveConfig({ ...base, checker: 'consensus', gateway: { ...base.gateway, auditRate: 1, canaryEverySec: 2 }, validator: { ...base.validator, sampleRate: 1, intervalSec: 3, gateways: [A, B] } })
  const cfg = loadConfig()
  await cryptoReady()
  say(c.bold('Flux demo: a free-text task judged by consensus, where a majority of miners shares one wrong answer'))
  say(c.dim('Gateway B runs with a TEST-ONLY fault switch (leak-canaries). Detection uses only real receipts, canary records, purchases and chain state.'))
  let api: Api | undefined, stack: Stack | undefined
  const extra: ReturnType<typeof spawn>[] = []
  try {
    api = await ensureLocalChain(cfg, s => info(`[chain] ${s}`), true)
    const genesis = await chainId(api)
    cfg.netuid = await bootstrapLocal(api, cfg, s => info(`[setup] ${s}`))
    const netuid = cfg.netuid, q = st(api), t = stx(api)
    const alice = keyFromUri('//Alice')
    for (const m of EXTRA) {
      const cold = keyFromUri(m.uri), hot = keyFromUri(`${m.uri}/hot`)
      await send(api, api.tx.utility.batchAll([api.tx.balances.transferKeepAlive(cold.address, 100n * TAO), api.tx.balances.transferKeepAlive(hot.address, TAO)]), alice, `fund ${m.uri}`)
      await send(api, t.burnedRegister(netuid, hot.address), cold, `register ${m.uri}`)
      await send(api, t.serveAxon(netuid, 1, ipToU128(cfg.miners.axonIp), m.port, 4, 0, 0, 0), hot, `serveAxon ${m.uri}`)
    }
    const honest = [cfg.keys.minerGoodHot, `${EXTRA[0].uri}/hot`].map(u => keyFromUri(u).address)
    const colluders = [cfg.keys.minerBadHot, `${EXTRA[1].uri}/hot`, `${EXTRA[2].uri}/hot`].map(u => keyFromUri(u).address)
    cfg.minerAllowlist = [...honest, ...colluders]

    const v = { cold: keyFromUri('//FluxValidator2'), hot: keyFromUri('//FluxValidator2/hot') }
    await send(api, api.tx.utility.batchAll([api.tx.balances.transferKeepAlive(v.cold.address, 2000n * TAO), api.tx.balances.transferKeepAlive(v.hot.address, TAO)]), alice, 'fund v2')
    await send(api, t.burnedRegister(netuid, v.hot.address), v.cold, 'register v2')
    await send(api, t.addStake(v.hot.address, netuid, 1000n * TAO), v.cold, 'stake v2')
    const v2uid = Number((await q.uids(netuid, v.hot.address)).unwrap().toString())
    for (let i = 0; i < 120 && !((await q.validatorPermit(netuid)).toJSON() as boolean[])[v2uid]; i++) await waitBlocks(api, 5)
    await send(api, t.setService(netuid, v.hot.address, `${B}/services.json`), v.cold, 'setService v2')
    mkdirSync(homeB, { recursive: true })
    const dbB = join(homeB, 'flux.db')

    // the validator shops at both gateways like any customer
    const shopper = keyFromUri('//FluxMysteryShopper'), customer = keyFromUri(cfg.keys.customer)
    await send(api, api.tx.balances.transferKeepAlive(shopper.address, 5n * TAO), alice, 'fund shopper')
    const shopperKeyA = createApiKey(openDb(dbPath()), shopper.address)
    cfg.validator.mystery = { everySec: 6, keys: { [A]: shopperKeyA.key, [B]: createApiKey(openDb(dbB), shopper.address).key } }
    saveConfig(cfg)
    writeFileSync(join(homeB, 'config.json'), JSON.stringify({ ...cfg, keys: { ...cfg.keys, validatorCold: '//FluxValidator2', validatorHot: '//FluxValidator2/hot', billing: '//FluxGatewayBilling2' }, service: { role: 'validator' }, gateway: { ...cfg.gateway, port: 8081, publicUrl: B }, validator: { ...cfg.validator, gateways: [B] } }, null, 2))

    stack = await startServices('files')
    const spawnLogged = (name: string, args: string[], env: Record<string, string>) => {
      const out = createWriteStream(join(homeA, 'logs', `${name}.log`))
      const p = spawn(process.execPath, ['--import', 'tsx', ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
      p.stdout!.pipe(out); p.stderr!.pipe(out); extra.push(p)
    }
    for (const m of EXTRA) spawnLogged(`miner-${m.uri.slice(2).toLowerCase()}`, ['src/miner/server.ts', m.mode, `${m.uri}/hot`, String(m.port)], { FLUX_HOME: homeA })
    spawnLogged('gateway-b', ['src/gateway/server.ts'], { FLUX_HOME: homeB, FLUX_FAULT: 'leak-canaries' })
    const infoOf = (url: string) => until(async () => { const r = await fetch(`${url}/v1/info`); const j: any = r.ok ? await r.json() : undefined; return j?.miners?.length === 5 ? j : undefined }, 90_000)
    const infoA: any = await infoOf(A), infoB: any = await infoOf(B)
    if (!infoA || !infoB) throw new Error('a gateway did not start or does not see 5 miners; see logs/')
    const neurons = await metagraph(api, netuid)
    const uidOf = new Map(neurons.map(n => [n.hotkey, n.uid]))
    const vUid = uidOf.get(keyFromUri(cfg.keys.validatorHot).address)!
    const uids = (hks: string[]) => hks.map(h => uidOf.get(h)).sort((a, b) => a! - b!).join('+')
    const statusFile = join(homeA, 'validator-status.json')
    const status = () => (existsSync(statusFile) ? JSON.parse(readFileSync(statusFile, 'utf8')) : undefined)
    const gwStatus = (url: string) => status()?.gateways?.find((g: any) => g.url === url)
    const canaryReceipts = async (url: string) => ((await fetch(`${url}/v1/receipts?after=0&limit=1000`).then(r => r.json())) as any).receipts.filter((r: Receipt) => r.canary_seed != null) as Receipt[]
    const record = (rs: Receipt[], hks: string[]) => hks.map(h => reliabilityAt(rs, h, Date.now())).reduce((a, b) => a + b, 0) / hks.length

    // ---- 1 ----
    step(1, 'Five miners on a free-text task; a majority of three shares one wrong answer')
    const owner = await ownerHotkey(api, netuid)
    const tA = await trustedServiceHotkey(api, netuid, infoA.gateway_hotkey), tB = await trustedServiceHotkey(api, netuid, infoB.gateway_hotkey)
    check(infoA.checker === 'consensus-v1' && infoB.checker === 'consensus-v1', `both gateways run the consensus checker: an answer passes only if its group holds more than half the vote weight`)
    check(tA.ok && infoA.gateway_hotkey === owner && tB.ok && tB.role === 'validator', `gateway A signs as the subnet owner, gateway B as validator uid ${v2uid} (permit + published service); honest UIDs ${uids(honest)}, colluding UIDs ${uids(colluders)}`)
    const keyA = createApiKey(openDb(dbPath()), customer.address).key, keyB = createApiKey(openDb(dbB), customer.address).key
    await send(api, api.tx.utility.batchAll([infoA, infoB].flatMap(i => [api!.tx.balances.transferKeepAlive(i.billing_address, 2n * TAO)])), customer, 'deposits')
    const bal = async (url: string, key: string) => Number(((await fetch(`${url}/v1/balance`, { headers: { authorization: `Bearer ${key}` } }).then(r => r.json())) as any).remaining_tao)
    await until(async () => ((await bal(A, keyA)) >= 1 && (await bal(B, keyB)) >= 1 ? true : undefined), 90_000)
    // let both gateways build a canary record (one every 2 s), and the validator see the miners serving
    const built = await until(async () => ((await canaryReceipts(A)).length >= 5 * 10 && (await canaryReceipts(B)).length >= 5 * 10 ? true : undefined), 120_000, 2000)
    check(!!built, `each gateway has sent 10+ canaries to every miner (known-answer requests that look like customer requests, never billed)`)
    // only now can the validator's shopper pay (before a canary record exists, nothing outweighs the majority)
    await send(api, api.tx.utility.batchAll([infoA, infoB].map(i => api!.tx.balances.transferKeepAlive(i.billing_address, 2n * TAO))), shopper, 'shopper deposits')
    await sleep(10_000)
    // the customer pays with prepaid tokens, like the validator's shopper does
    const tokens = new Map<string, Token[]>([[A, await buyTokens(A, keyA, 10)], [B, await buyTokens(B, keyB, 10)]])
    const ask = async (url: string, _key: string) => {
      const sentence = trafficSentence(Math.floor(Math.random() * 2 ** 31)) // customer text: never one of the canaries
      const r = await fetch(`${url}/v1/extract`, { method: 'POST', headers: { authorization: tokens.get(url)!.shift()!.header, 'content-type': 'application/json' }, body: JSON.stringify({ text: `Summarise: ${sentence}` }) })
      return { sentence, status: r.status, body: (await r.json()) as any }
    }

    // ---- 2 ----
    step(2, 'At gateway A, canary records outweigh the wrong majority')
    const recA = await canaryReceipts(A)
    check(record(recA, honest) > 0.8 && record(recA, colluders) < 0.2, `A's canary record: honest miners ${pct(record(recA, honest))}, colluding miners ${pct(record(recA, colluders))}: that's each one's vote weight`)
    const a1 = await ask(A, keyA)
    check(a1.status === 200 && honest.includes(a1.body.miner_hotkey) && similarity(a1.body.result?.text ?? '', a1.sentence) === 1 && a1.body.token_spent === true, `customer request via A, paid with a prepaid token: answered by honest UID ${a1.body.miner_uid} ("${a1.body.result?.text}")`)
    const rows = openDb(dbPath()).prepare('SELECT miner_hotkey, body FROM audit WHERE request_id = ?').all(a1.body.request_id) as { miner_hotkey: string; body: string }[]
    const rs: Receipt[] = a1.body.receipts ?? []
    const answered = rs.filter(r => r.status === 'ok')
    const answers = answered.map(r => JSON.parse(rows.find(x => x.miner_hotkey === r.miner_hotkey)?.body ?? 'null'))
    const plain = await runChecker(consensusChecker(), { text: `Summarise: ${a1.sentence}` }, answers)
    const plainWinners = answered.filter((_, i) => plain[i].pass).map(r => r.miner_hotkey)
    const weightedWinners = answered.filter(r => r.pass).map(r => r.miner_hotkey)
    check(plainWinners.length === 3 && plainWinners.every(h => colluders.includes(h)) && weightedWinners.length === 2 && weightedWinners.every(h => honest.includes(h)), `the same five answers by plain majority vote: the three colluders would pass; weighted by canary record (A's receipts): only the two honest answers pass ("${answered.find(r => r.pass)?.reason}")`)

    // ---- 3 ----
    step(3, 'Gateway B leaks its canaries, and the wrong majority wins there')
    const recB = await canaryReceipts(B)
    check(record(recB, colluders) > 0.8, `B's canary record: colluding miners ${pct(record(recB, colluders))}, honest ${pct(record(recB, honest))}: told which requests were tests, the colluders answered those right`)
    const b1 = await ask(B, keyB)
    check(b1.status === 200 && colluders.includes(b1.body.miner_hotkey) && similarity(b1.body.result?.text ?? '', b1.sentence) < 0.5, `customer request via B: answered by colluding UID ${b1.body.miner_uid} with "${b1.body.result?.text}" (the request was "${b1.sentence}"), and the customer's token was spent`)
    for (let i = 0; i < 3; i++) await ask(B, keyB)
    const paidBlock = await bestBlock(api)

    // ---- 4 ----
    step(4, 'The validator shops at both, drops B, and rewards from A')
    const caught = await until(async () => { const x = gwStatus(B); return x && x.trusted === false && /contradict/.test(x.reason) ? x : undefined }, 150_000)
    check(!!caught, `gateway B distrusted: ${caught?.reason ?? gwStatus(B)?.reason ?? 'no verdict'}; the validator's own purchases from B came back ${pct(caught?.mystery?.meanTruth ?? 0)} right`)
    const a = await until(async () => { const x = gwStatus(A); return x?.trusted && x.mystery?.answered >= 2 && x.minerChecked > 0 ? x : undefined }, 90_000)
    check(!!a, `gateway A trusted: ${a?.reason ?? gwStatus(A)?.reason}; the validator rebuilt its vote weights from its canary receipts and re-checked ${a?.minerChecked ?? 0} consensus verdicts (all agree), and its purchases from A came back ${pct(a?.mystery?.meanTruth ?? 0)} right`)
    const rowsA = openDb(dbPath()).prepare('SELECT key_id, COUNT(*) AS n FROM requests GROUP BY key_id').all() as { key_id: string; n: number }[]
    const byToken = rowsA.find(r => r.key_id === 'token:transfer')?.n ?? 0, byShopper = rowsA.find(r => r.key_id === shopperKeyA.id)?.n ?? 0
    check(byShopper === 0 && byToken >= 1 + (a?.mystery?.withTokens ?? 0) && (a?.mystery?.withTokens ?? 0) >= 2, `A's own records: ${byToken} requests paid with tokens and none with the shopper's account. It sold tokens to the customer and to the shopper, but can't tell which of those requests were the validator's ${a?.mystery?.withTokens ?? 0}`)
    const set = await until(async () => {
      const lu = Number(((await q.lastUpdate(netuid)).toJSON() as number[])[vUid] ?? 0)
      const s = status()
      return lu > paidBlock && s?.trustedGateways?.length === 1 && s.trustedGateways[0] === A ? s : undefined
    }, 240_000)
    const fromA: Receipt[] = ((await fetch(`${A}/v1/receipts?after=0&limit=1000`).then(r => r.json())) as any).receipts.filter((r: Receipt) => verifyReceipt(r, infoA.gateway_hotkey, genesis).ok)
    const expected = weightsFromReceipts(fromA, uidOf, new Set([owner, keyFromUri(cfg.keys.validatorHot).address, infoB.gateway_hotkey]), paymentWeightsFor(cfg.network, cfg.validator.paymentWeights))
    const onChain = (await q.weights(netuid, vUid)).toJSON() as [number, number][]
    const nz = (r: [number, number][]) => JSON.stringify(r.filter(([, w]) => w > 0))
    const rewarded = onChain.filter(([, w]) => w > 0).map(([u]) => neurons.find(n => n.uid === u)!.hotkey)
    check(!!set && nz(onChain) === nz(expected.uids.map((u, i) => [u, expected.weights[i]])) && rewarded.length === 2 && rewarded.every(h => honest.includes(h)), `weights from gateway A alone: on chain ${JSON.stringify(onChain)} = recomputed from A's receipts; only the honest miners (UIDs ${uids(honest)}) are rewarded`)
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
