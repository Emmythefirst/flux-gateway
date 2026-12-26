// `flux demo`: one command, fresh local chain, all five loop steps, PASS/FAIL for each.
// Weights must come only from verified receipts: the demo recomputes them independently from the
// gateway's signed receipts (checked against the owner hotkey read from chain) and requires the
// on-chain weights to equal that result.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { defaultConfig, saveConfig, loadConfig, fluxHome, dbPath } from '../core/config.ts'
import { cryptoReady, keyFromUri } from '../core/crypto.ts'
import { send, st, metagraph, ownerHotkey, bestBlock, raoToTao, chainId, TAO, type Api } from '../core/chain.ts'
import { openDb } from '../core/db.ts'
import { verifyReceipt, type Receipt } from '../core/receipts.ts'
import { weightsFromReceipts } from '../core/weights.ts'
import { findGaps, type MinerLogEntry } from '../core/minerlog.ts'
import { sign as btSign } from '../core/btauth.ts'
import { createApiKey } from '../gateway/billing.ts'
import { generateInvoice } from '../examples/invoice/invoice.ts'
import { ensureLocalChain, bootstrapLocal } from './bootstrap.ts'
import { startServices, type Stack } from './stack.ts'

const c = { dim: (s: string) => `\x1b[2m${s}\x1b[0m`, bold: (s: string) => `\x1b[1m${s}\x1b[0m`, green: (s: string) => `\x1b[32m${s}\x1b[0m`, red: (s: string) => `\x1b[31m${s}\x1b[0m`, cyan: (s: string) => `\x1b[36m${s}\x1b[0m` }
const say = (s: string) => console.log(s)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

interface Check { ok: boolean; what: string }
interface StepResult { n: number; title: string; checks: Check[] }
const results: StepResult[] = []
let current: StepResult
function step(n: number, title: string) { current = { n, title, checks: [] }; results.push(current); say(`\n${c.bold(c.cyan(`[${n}/5]`))} ${c.bold(title)}`) }
function check(ok: boolean, what: string) { current.checks.push({ ok, what }); say(`  ${ok ? c.green('✓') : c.red('✗')} ${what}`); return ok }
const info = (s: string) => say(c.dim(`    ${s}`))

async function until<T>(fn: () => Promise<T | undefined>, timeoutMs: number, every = 500): Promise<T | undefined> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = await fn().catch(() => undefined); if (v !== undefined) return v; await sleep(every) }
  return undefined
}

export async function demo(): Promise<boolean> {
  const t0 = Date.now()
  // ---- fresh state: own FLUX_HOME, new config and database, new chain ----
  process.env.FLUX_HOME = join(process.env.FLUX_HOME ?? '.flux', 'demo')
  rmSync(fluxHome(), { recursive: true, force: true })
  const base = defaultConfig()
  saveConfig({ ...base, validator: { ...base.validator, sampleRate: 1, intervalSec: 3 } }) // audit every paid request
  const cfg = loadConfig()
  await cryptoReady()
  say(c.bold('Flux demo: fresh local chain, all five loop steps, commit-reveal off'))
  say(c.dim(`state in ${fluxHome()}, service logs in ${join(fluxHome(), 'logs')}`))
  let api: Api | undefined
  let stack: Stack | undefined
  try {
    api = await ensureLocalChain(cfg, s => info(`[chain] ${s}`), true)
    const genesis = await chainId(api)
    info(`[chain] instance ${genesis.slice(0, 12)}…:${genesis.split(':')[1].slice(0, 12)}… (genesis : block 1)`)
    cfg.netuid = await bootstrapLocal(api, cfg, s => info(`[setup] ${s}`))
    saveConfig(cfg)
    const netuid = cfg.netuid
    stack = await startServices('files')
    const gw = `http://127.0.0.1:${cfg.gateway.port}`
    const gwInfo: any = await until(async () => { const r = await fetch(`${gw}/v1/info`); return r.ok ? r.json() : undefined }, 60_000)
    if (!gwInfo) throw new Error('gateway did not start; see logs/gateway.log')
    const q = st(api)
    const owner = await ownerHotkey(api, netuid)
    const neurons = await metagraph(api, netuid)
    const uidOf = new Map(neurons.map(n => [n.hotkey, n.uid]))
    const goodUid = uidOf.get(keyFromUri(cfg.keys.minerGoodHot).address)!, badUid = uidOf.get(keyFromUri(cfg.keys.minerBadHot).address)!
    const vUid = uidOf.get(keyFromUri(cfg.keys.validatorHot).address)!
    info(`subnet ${netuid}: owner/gateway uid ${uidOf.get(owner)}, validator uid ${vUid}, good miner uid ${goodUid}, bad miner uid ${badUid}`)
    const weightsRow = async () => (await q.weights(netuid, vUid)).toJSON() as [number, number][]
    const noWeightsBefore = (await weightsRow()).length === 0

    // ---- 1 ----
    step(1, 'Customer sends a request with an API key')
    const customer = keyFromUri(cfg.keys.customer)
    const { key } = createApiKey(openDb(dbPath()), customer.address)
    const auth = { authorization: `Bearer ${key}` }
    const bal = async () => Number(((await fetch(`${gw}/v1/balance`, { headers: auth }).then(r => r.json())) as any).remaining_tao)
    const { request } = generateInvoice(Math.floor(Math.random() * 1e9))
    const post = (body: unknown, headers: Record<string, string> = {}) => fetch(`${gw}/v1/extract`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    check((await post(request)).status === 401, 'request without an API key is refused (401)')
    check((await post(request, { authorization: 'Bearer flux_sk_wrong' })).status === 401, 'request with a wrong API key is refused (401)')
    check((await post(request, auth)).status === 402, 'request with a valid key but no credit is refused (402 insufficient_balance)')
    await send(api, api.tx.balances.transferKeepAlive(gwInfo.billing_address, 1n * TAO), customer, 'deposit')
    const credited = await until(async () => ((await bal()) >= 1 ? true : undefined), 90_000)
    check(!!credited, `1 test TAO deposited on chain is credited after finality (balance ${await bal()} TAO)`)
    const idem = `demo-${Date.now()}`
    const res = await post(request, { ...auth, 'idempotency-key': idem })
    const out: any = await res.json()
    check(res.status === 200, `request with the API key is accepted (HTTP ${res.status}, ${out.request_id})`)

    // ---- 2 ----
    step(2, 'Gateway sends it to a good and a bad miner')
    const receipts: Receipt[] = out.receipts ?? []
    const verified = receipts.map(r => ({ r, v: verifyReceipt(r, owner, genesis) }))
    check(receipts.length === 2 && new Set(receipts.map(r => r.miner_uid)).size === 2 && receipts.some(r => r.miner_uid === goodUid) && receipts.some(r => r.miner_uid === badUid), `both registered miners were called (uids ${receipts.map(r => r.miner_uid).join(', ')}), found from their on-chain axons`)
    check(receipts.every(r => r.status === 'ok'), 'both miners answered over btauth/1 and signed their responses')
    check(verified.every(x => x.v.ok), 'every receipt verifies: gateway signature = subnet owner hotkey from chain, miner signature valid, this chain')
    const good = receipts.find(r => r.miner_uid === goodUid), bad = receipts.find(r => r.miner_uid === badUid)

    // ---- 3 ----
    step(3, "The owner's check rejects the bad answer")
    check(!!bad && !bad.pass, `bad miner rejected: "${bad?.reason}" (score ${bad?.score})`)
    check(!!good && good.pass && good.score === 1, `good miner passed: "${good?.reason}"`)

    // ---- 4 ----
    step(4, 'Customer receives the good answer and is charged in test TAO')
    check(out.miner_uid === goodUid && good?.chosen === true && bad?.chosen === false, `the answer returned is the good miner's (${out.result?.invoice_number}, total ${out.result?.total} ${out.result?.currency})`)
    const afterCharge = await bal()
    check(out.charged_tao === raoToTao(cfg.gateway.priceRao) && Math.abs(1 - afterCharge - cfg.gateway.priceRao / 1e9) < 1e-9, `charged ${out.charged_tao} TAO; balance 1 -> ${afterCharge} TAO`)
    const again: any = await post(request, { ...auth, 'idempotency-key': idem }).then(r => r.json())
    check(again.replayed === true && again.request_id === out.request_id && (await bal()) === afterCharge, 'duplicate request (same Idempotency-Key) returns the same answer and is not charged again')
    const junk = await post({ text: 'hello, this is not an invoice' }, auth)
    check(junk.status === 502 && (await bal()) === afterCharge, 'a request no miner can answer (both fail) is not charged (502 no_passing_answer)')

    // ---- 5 ----
    step(5, "Validator sets weights from the gateway's receipts, rewarding the good miner")
    check(noWeightsBefore, 'before any paid request, the validator had set no weights on chain')
    const reqBlock = await bestBlock(api)
    const statusFile = join(fluxHome(), 'validator-status.json')
    const readStatus = () => (existsSync(statusFile) ? JSON.parse(readFileSync(statusFile, 'utf8')) : undefined)
    let lastShown = ''
    const set = await until(async () => {
      const s = readStatus()
      if (s && s.set !== lastShown && !String(s.set).startsWith('set at')) { lastShown = s.set; info(`validator: ${s.set}`) }
      const lu = Number(((await q.lastUpdate(netuid)).toJSON() as number[])[vUid] ?? 0)
      return lu > reqBlock && s?.receiptIds?.includes(out.request_id) ? s : undefined
    }, 240_000, 1000)
    check(!!set, `validator verified the receipts and set weights at block ${set ? Number(((await q.lastUpdate(netuid)).toJSON() as number[])[vUid]) : '-'} (after the paid request)`)
    const audit = existsSync(join(fluxHome(), 'logs', 'validator.log')) && readFileSync(join(fluxHome(), 'logs', 'validator.log'), 'utf8').includes(`audit ${out.request_id}: agree`)
    check(audit && set?.trustGateway === true && set?.rejectedReceipts === 0, `validator re-checked this answer itself (audit: agree), hidden tests agree with the receipts, 0 receipts rejected`)
    // withholding check: each miner's own signed log vs the receipts the gateway published
    const logs = await until(async () => {
      const s = readStatus()
      const w = s?.withholding as { uid: number; minerCount: number; gatewayCount: number; missing: string[] }[] | undefined
      return w && w.length === 2 && w.every(g => g.minerCount >= 2) ? w : undefined
    }, 90_000, 1000)
    check(!!logs && logs.every(g => g.missing.length === 0 && g.gatewayCount === g.minerCount), `validator compared each miner's own log with the gateway's receipts: ${logs ? logs.map(g => `uid ${g.uid} answered ${g.minerCount} gateway calls, ${g.gatewayCount} receipts`).join('; ') : 'no data'}; no gap`)
    const receiptsNow: Receipt[] = ((await fetch(`${gw}/v1/receipts?after=0&limit=500`).then(r => r.json())) as any).receipts
    const vali = keyFromUri(cfg.keys.validatorHot)
    const goodNeuron = neurons.find(n => n.uid === goodUid)!
    const target = '/log?after=0'
    const goodLog = (await fetch(`http://${goodNeuron.axon!.ip}:${goodNeuron.axon!.port}${target}`, { headers: btSign(vali, { method: 'GET', target, body: new Uint8Array(), receiver: goodNeuron.hotkey }) }).then(r => r.json()) as any).entries as MinerLogEntry[]
    const dropped = receiptsNow.filter(r => !(r.request_id === out.request_id && r.miner_hotkey === goodNeuron.hotkey))
    const gap = findGaps(goodLog, dropped, goodNeuron.hotkey, owner, Date.now(), 0)
    check(gap.missing.length === 1 && gap.missing[0] === out.request_id, `SIMULATED withholding: with the good miner's receipt for ${out.request_id} removed from the gateway's list, the same check flags it (miner ${gap.minerCount} calls, gateway ${gap.gatewayCount} receipts, missing ${gap.missing.join(', ')})`)
    // independent recomputation: all receipts the gateway published, verified here, -> expected weights
    const all: Receipt[] = ((await fetch(`${gw}/v1/receipts?after=0&limit=500`).then(r => r.json())) as any).receipts
    const ok = all.filter(r => verifyReceipt(r, owner, genesis).ok)
    const expected = weightsFromReceipts(ok, uidOf, new Set([owner]))
    const onChain = await weightsRow()
    const expectedRow = expected.uids.map((u, i) => [u, expected.weights[i]]).filter(([, w]) => w > 0)
    const onChainRow = onChain.filter(([, w]) => w > 0)
    check(JSON.stringify(onChainRow) === JSON.stringify(expectedRow), `on-chain weights ${JSON.stringify(onChain)} = weights recomputed here from ${ok.length} verified receipts ${JSON.stringify(expected.uids.map((u, i) => [u, expected.weights[i]]))}`)
    const tempo = Number((await q.tempo(netuid)).toString())
    const b0 = await bestBlock(api)
    await until(async () => ((await bestBlock(api)) >= b0 + tempo + 2 ? true : undefined), 120_000, 500)
    const inc = (await q.incentive(netuid)).toJSON() as number[]
    const total = inc.reduce((a, b) => a + b, 0)
    const pct = (u: number) => (total ? (100 * (inc[u] ?? 0)) / total : 0)
    check(total > 0 && inc[goodUid] > (inc[badUid] ?? 0), `after the epoch, incentive: good miner ${pct(goodUid).toFixed(0)}%, bad miner ${pct(badUid).toFixed(0)}%`)
  } catch (e: any) {
    if (!current) step(0, 'Setup')
    check(false, `aborted: ${e.message}`)
  } finally {
    await stack?.stop()
    await api?.disconnect().catch(() => {})
  }

  // ---- summary ----
  say(`\n${c.bold('Summary')} ${c.dim(`(${((Date.now() - t0) / 1000).toFixed(0)} s)`)}`)
  for (const r of results) {
    const ok = r.checks.length > 0 && r.checks.every(x => x.ok)
    say(`  ${ok ? c.green('PASS') : c.red('FAIL')}  ${r.n}. ${r.title} ${c.dim(`(${r.checks.filter(x => x.ok).length}/${r.checks.length} checks)`)}`)
  }
  const allOk = results.length === 5 && results.every(r => r.checks.length > 0 && r.checks.every(x => x.ok))
  say(allOk ? c.bold(c.green('\nAll five steps passed.')) : c.bold(c.red('\nSome steps failed.')))
  return allOk
}
