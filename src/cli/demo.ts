// `flux demo`: one command, fresh local chain, all five loop steps, PASS/FAIL for each.
// Weights must come only from verified receipts: the demo recomputes them independently from the
// gateway's signed receipts (checked against the owner hotkey read from chain) and requires the
// on-chain weights to equal that result.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import { defaultConfig, saveConfig, loadConfig, fluxHome, dbPath, serviceKeyUri } from '../core/config.ts'
import { cryptoReady, keyFromUri } from '../core/crypto.ts'
import { send, st, stx, metagraph, ownerHotkey, bestBlock, raoToTao, chainId, trustedServiceHotkey, TAO, type Api } from '../core/chain.ts'
import { openDb } from '../core/db.ts'
import { verifyReceipt, type Receipt } from '../core/receipts.ts'
import { weightsFromReceipts, paymentWeightsFor } from '../core/weights.ts'
import { findGaps, retryMissing, WithholdingTracker, type MinerLogEntry } from '../core/minerlog.ts'
import { sign as btSign } from '../core/btauth.ts'
import { createApiKey } from '../gateway/billing.ts'
import { generateInvoice } from '../examples/invoice/invoice.ts'
import { ensureLocalChain, bootstrapLocal } from './bootstrap.ts'
import { createHostTeamSubnet, joinSubnetAsValidator } from './join.ts'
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

interface Customer { unit: 'TAO' | 'gamma'; price: number; chargedField: string; call(body: unknown, idem?: string): Promise<{ status: number; body: any }>; balance(): Promise<number> }

/** Runs the official btcli (from the Python SDK) against the local chain with a demo-only wallet folder. */
function btcliRunner(cfg: { ws: string }, walletPath: string) {
  const bin = process.env.FLUX_BTCLI ?? '.venv/bin/btcli'
  if (!existsSync(bin)) throw new Error(`btcli not found at ${bin}; run \`npm run py:setup\` (needed for --gamma)`)
  const run = (args: string[]) => new Promise<{ code: number; out: string; err: string }>(resolve => {
    const p = spawn(bin, ['-n', cfg.ws, '--wallet-path', walletPath, '-w', 'customer', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', d => (out += d)); p.stderr.on('data', d => (err += d))
    p.on('close', code => resolve({ code: code ?? 1, out, err }))
  })
  return { run, json: async (args: string[]) => { const r = await run([...args, '--json']); let json: any; try { json = JSON.parse(r.out) } catch { json = undefined } return { ...r, json } } }
}

export async function demo(payment: 'tao' | 'gamma' = 'tao', opts: { commitReveal?: boolean; hosted?: boolean } = {}): Promise<boolean> {
  const cr = !!opts.commitReveal, hosted = !!opts.hosted
  const t0 = Date.now()
  // ---- fresh state: own FLUX_HOME, new config and database, new chain ----
  process.env.FLUX_HOME = join(process.env.FLUX_HOME ?? '.flux', 'demo')
  rmSync(fluxHome(), { recursive: true, force: true })
  const base = defaultConfig()
  saveConfig({ ...base, localCommitReveal: cr, gateway: { ...base.gateway, auditRate: 1 }, validator: { ...base.validator, sampleRate: 1, intervalSec: 3 } }) // keep and audit every request
  const cfg = loadConfig()
  await cryptoReady()
  say(c.bold(`Flux demo: fresh local chain, all five loop steps, paid with ${payment === 'tao' ? 'test TAO (API key)' : 'gamma via the official btcli'}, commit-reveal ${cr ? 'ON (timelock + drand, auto-revealed by the chain)' : 'off'}`))
  if (payment === 'gamma') say(c.dim('The TAO/USD price on the local chain is fed by a SIMULATED dev oracle; testnet has a real one.'))
  if (hosted) say(c.dim(`Hosted mode: the subnet belongs to a separate "host team" (stand-in for a Track 1 team). Flux joins it as a VALIDATOR'S SERVICE, with no owner rights.`))
  say(c.dim(`state in ${fluxHome()}, service logs in ${join(fluxHome(), 'logs')}`))
  let api: Api | undefined
  let stack: Stack | undefined
  try {
    api = await ensureLocalChain(cfg, s => info(`[chain] ${s}`), true)
    const genesis = await chainId(api)
    info(`[chain] instance ${genesis.slice(0, 12)}…:${genesis.split(':')[1].slice(0, 12)}… (genesis : block 1)`)
    let hostMiner = ''
    if (hosted) {
      const host = await createHostTeamSubnet(api, cfg, s => info(`[host team] ${s}`))
      hostMiner = host.hostMiner
      await joinSubnetAsValidator(api, cfg, { netuid: host.netuid, payer: keyFromUri('//Alice'), stakeTao: 1000, log: s => info(`[flux joins] ${s}`) })
      await send(api, api.tx.balances.transferKeepAlive(keyFromUri(cfg.keys.customer).address, 50n * TAO), keyFromUri('//Alice'), 'fund customer')
    } else {
      cfg.netuid = await bootstrapLocal(api, cfg, s => info(`[setup] ${s}`))
    }
    saveConfig(cfg)
    const netuid = cfg.netuid!
    stack = await startServices('files')
    const gw = `http://127.0.0.1:${cfg.gateway.port}`
    const gwInfo: any = await until(async () => { const r = await fetch(`${gw}/v1/info`); return r.ok ? r.json() : undefined }, 60_000)
    if (!gwInfo) throw new Error('gateway did not start; see logs/gateway.log')
    const q = st(api)
    // `owner` below = the SERVICE hotkey whose receipts we verify: the subnet owner's, or (hosted) our
    // validator's. Trust in it is decided from the chain, never from the gateway.
    const subnetOwner = await ownerHotkey(api, netuid)
    const owner = keyFromUri(serviceKeyUri(cfg)).address
    const trusted = await trustedServiceHotkey(api, netuid, owner)
    const neurons = await metagraph(api, netuid)
    const uidOf = new Map(neurons.map(n => [n.hotkey, n.uid]))
    const goodUid = uidOf.get(keyFromUri(cfg.keys.minerGoodHot).address)!, badUid = uidOf.get(keyFromUri(cfg.keys.minerBadHot).address)!
    const vUid = uidOf.get(keyFromUri(cfg.keys.validatorHot).address)!
    const hostUid = hostMiner ? uidOf.get(hostMiner) : undefined
    info(`subnet ${netuid}: owner uid ${uidOf.get(subnetOwner)}${hosted ? ' (host team)' : ''}, validator uid ${vUid}${hosted ? ' (runs Flux)' : ''}, good miner uid ${goodUid}, bad miner uid ${badUid}${hosted ? `, host team's own miner uid ${hostUid}` : ''}`)
    const weightsRow = async () => (await q.weights(netuid, vUid)).toJSON() as [number, number][]
    const noWeightsBefore = (await weightsRow()).length === 0

    // ---- 1 ----
    const { request } = generateInvoice(Math.floor(Math.random() * 1e9))
    const idem = `demo-${Date.now()}`
    let customer: Customer
    if (payment === 'tao') {
      step(1, 'Customer sends a request with an API key')
      const ck = keyFromUri(cfg.keys.customer)
      const { key } = createApiKey(openDb(dbPath()), ck.address)
      const auth = { authorization: `Bearer ${key}` }
      const post = (body: unknown, headers: Record<string, string> = {}) => fetch(`${gw}/v1/extract`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
      customer = {
        unit: 'TAO', price: cfg.gateway.priceRao / 1e9, chargedField: 'charged_tao',
        call: async (body, ik) => { const r = await post(body, { ...auth, ...(ik ? { 'idempotency-key': ik } : {}) }); return { status: r.status, body: await r.json() } },
        balance: async () => Number(((await fetch(`${gw}/v1/balance`, { headers: auth }).then(r => r.json())) as any).remaining_tao),
      }
      check((await post(request)).status === 401, 'request without an API key is refused (401)')
      check((await post(request, { authorization: 'Bearer flux_sk_wrong' })).status === 401, 'request with a wrong API key is refused (401)')
      check((await post(request, auth)).status === 402, 'request with a valid key but no credit is refused (402 insufficient_balance)')
      await send(api, api.tx.balances.transferKeepAlive(gwInfo.billing_address, 1n * TAO), ck, 'deposit')
      const credited = await until(async () => ((await customer.balance()) >= 1 ? true : undefined), 90_000)
      check(!!credited, `1 test TAO deposited on chain is credited after finality (balance ${await customer.balance()} TAO)`)
    } else {
      step(1, 'Customer pays with gamma and calls Flux with the official btcli (subnet-service standard)')
      const bt = btcliRunner(cfg, join(fluxHome(), 'wallets'))
      const seeds = { cold: '0x' + randomBytes(32).toString('hex'), hot: '0x' + randomBytes(32).toString('hex') }
      await bt.run(['wallet', 'regen-coldkey', '-w', 'customer', '--seed', seeds.cold, '--no-password'])
      await bt.run(['wallet', 'regen-hotkey', '-w', 'customer', '-H', 'spend', '--seed', seeds.hot])
      const cold = keyFromUri(seeds.cold), spendHot = keyFromUri(seeds.hot)
      await send(api, api.tx.balances.transferKeepAlive(cold.address, 5n * TAO), keyFromUri('//Alice'), 'fund customer')
      info(`btcli wallet "customer" (coldkey ${cold.address.slice(0, 8)}…, spending hotkey ${spendHot.address.slice(0, 8)}…) funded with 5 test TAO`)
      const svcFlag = hosted ? ['--service-hotkey', gwInfo.gateway_hotkey] : []
      const shown = await bt.json(['service', 'show', '--netuid', String(netuid), ...svcFlag])
      const ops = JSON.stringify(shown.json ?? {})
      check(shown.code === 0 && ops.includes('extract-invoice') && ops.includes(gwInfo.gateway_hotkey), `btcli service show finds Flux on chain as ${hosted ? "a validator's service (named with --service-hotkey)" : "the subnet owner's service"}, with extract-invoice (${shown.code === 0 ? 'ok' : shown.err.slice(0, 120)})`)
      const unsigned = await fetch(`${gw}/v1/extract`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
      check(unsigned.status === 401, 'a request with neither a hotkey signature nor an API key is refused (401)')
      customer = {
        unit: 'gamma', price: cfg.gateway.priceGamma / 1e9, chargedField: 'charged_gamma',
        call: async (body, ik) => {
          const args = ['-H', 'spend', 'service', 'call', '--netuid', String(netuid), ...svcFlag, 'extract-invoice', '--text', String((body as any).text), ...(ik ? ['--idempotency-key', ik] : [])]
          const r = await bt.json(args)
          if (r.code === 0) return { status: r.json.status, body: r.json.body }
          const e = (() => { try { return JSON.parse(r.err) } catch { return {} } })() as any
          return { status: Number(e.status ?? 0), body: e.body ?? e }
        },
        balance: async () => Number((await bt.json(['-H', 'spend', 'service', 'balance', '--netuid', String(netuid), ...svcFlag])).json?.remaining_usd ?? NaN),
      }
      const early = await customer.call(request)
      check(early.status === 402, `btcli service call before paying is refused (HTTP ${early.status} ${early.body?.error ?? ''})`)
      const mint = await bt.run(['gamma', 'mint', '--netuid', String(netuid), '--hotkey', 'spend', '--amount-tao', '1', '-y'])
      const spend = await bt.run(['-H', 'spend', 'gamma', 'spend', '--netuid', String(netuid), '--service-hotkey', gwInfo.gateway_hotkey, '--amount-gamma', '1', '-y'])
      check(mint.code === 0 && spend.code === 0, `btcli gamma mint (1 TAO -> gamma) and btcli gamma spend (1 gamma at Flux's hotkey) succeeded on chain`)
      const credited = await until(async () => ((await customer.balance()) >= 1 ? true : undefined), 90_000, 2000)
      check(!!credited, `the gateway credited the spend from a finalized block; btcli service balance shows $${await customer.balance()}`)
    }
    const paidBlock = await bestBlock(api)
    const res = await customer.call(request, idem)
    const out: any = res.body
    check(res.status === 200, `request accepted (HTTP ${res.status}, ${out?.request_id})`)

    // ---- 2 ----
    step(2, 'Gateway sends it to a good and a bad miner')
    const receipts: Receipt[] = out.receipts ?? []
    const verified = receipts.map(r => ({ r, v: verifyReceipt(r, owner, genesis) }))
    check(receipts.length === 2 && new Set(receipts.map(r => r.miner_uid)).size === 2 && receipts.some(r => r.miner_uid === goodUid) && receipts.some(r => r.miner_uid === badUid), `both registered miners were called (uids ${receipts.map(r => r.miner_uid).join(', ')}), found from their on-chain axons`)
    check(receipts.every(r => r.status === 'ok'), 'both miners answered over btauth/1 and signed their responses')
    check(trusted.ok && verified.every(x => x.v.ok), `every receipt verifies: signed by the service hotkey, which the chain trusts (${trusted.ok ? (trusted.role === 'owner' ? 'subnet owner hotkey' : 'validator permit + published service') : 'NOT trusted: ' + trusted.why}); miner signatures valid; this chain`)
    if (hosted) check(hostUid !== undefined && !receipts.some(r => r.miner_uid === hostUid), `the host team's own miner (uid ${hostUid}, a different task) was not called: Flux routes only to its allow-listed miners`)
    const good = receipts.find(r => r.miner_uid === goodUid), bad = receipts.find(r => r.miner_uid === badUid)

    // ---- 3 ----
    step(3, "The owner's check rejects the bad answer")
    check(!!bad && !bad.pass, `bad miner rejected: "${bad?.reason}" (score ${bad?.score})`)
    check(!!good && good.pass && good.score === 1, `good miner passed: "${good?.reason}"`)

    // ---- 4 ----
    step(4, `Customer receives the good answer and is charged in ${customer.unit === 'TAO' ? 'test TAO' : 'gamma'}`)
    check(out.miner_uid === goodUid && good?.chosen === true && bad?.chosen === false, `the answer returned is the good miner's (${out.result?.invoice_number}, total ${out.result?.total} ${out.result?.currency})`)
    const afterCharge = await customer.balance()
    check(Number(out[customer.chargedField]) === customer.price && Math.abs(1 - afterCharge - customer.price) < 1e-9, `charged ${out[customer.chargedField]} ${customer.unit}; balance 1 -> ${afterCharge} ${customer.unit === 'TAO' ? 'TAO' : 'USD of gamma'}`)
    const again = await customer.call(request, idem)
    check(again.body?.replayed === true && again.body?.request_id === out.request_id && (await customer.balance()) === afterCharge, 'duplicate request (same Idempotency-Key) returns the same answer and is not charged again')
    const junk = await customer.call({ text: 'hello, this is not an invoice' })
    check(junk.status === 502 && (await customer.balance()) === afterCharge, 'a request no miner can answer (both fail) is not charged (502 no_passing_answer)')

    // ---- 5 ----
    step(5, "Validator sets weights from the gateway's receipts, rewarding the good miner")
    check(noWeightsBefore, 'before any paid request, the validator had set no weights on chain')
    if (cr) {
      const refused = await send(api, stx(api).setWeights(netuid, [goodUid], [65535], 0), keyFromUri(cfg.keys.validatorHot), 'plain setWeights').then(() => '', e => (e as Error).message)
      // (Don't also require "no weights yet": with fast drand the validator's own commit may already be revealed.)
      check(/Custom error: 255|CommitRevealEnabled/.test(refused), `with commit-reveal on, a plain set_weights is refused by the chain (${refused.replace(/^plain setWeights: /, '').slice(0, 60) || 'it was accepted'})`)
    }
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
    check(!!set, `validator verified the receipts and ${cr ? 'committed timelocked weights' : 'set weights'} at block ${set ? Number(((await q.lastUpdate(netuid)).toJSON() as number[])[vUid]) : '-'} (after the paid request)`)
    let revealed: [number, number][] = []
    if (cr) {
      // Proven from chain HISTORY, so it doesn't matter how quickly the reveal happened:
      // find the validator's commit and reveal events after the paid request, then read the state
      // AT the commit block (commit stored, no plaintext weights) and the drand round at the reveal.
      const lastRound = async () => Number((await (api!.query as any).drand.lastStoredRound()).toString())
      const rev = await until(async () => { const w = await weightsRow(); return w.some(([, x]) => x > 0) ? w : undefined }, 300_000, 1000)
      revealed = rev ?? []
      const vHot = keyFromUri(cfg.keys.validatorHot).address
      let commit: { block: number; round: number } | undefined, reveal: { block: number } | undefined
      const head = await bestBlock(api)
      for (let b = paidBlock; b <= head && !(commit && reveal); b++) {
        const hash = (await api.rpc.chain.getBlockHash(b)).toHex()
        const evs: any = await (await api.at(hash)).query.system.events()
        for (const { event: ev } of evs) {
          if (ev.section !== 'subtensorModule') continue
          if (!commit && ev.method === 'TimelockedWeightsCommitted' && ev.data[0].toString() === vHot && Number(ev.data[1].toString()) === netuid) commit = { block: b, round: Number(ev.data[3].toString()) }
          if (commit && !reveal && ev.method === 'TimelockedWeightsRevealed' && ev.data[1].toString() === vHot && Number(ev.data[0].toString()) === netuid) reveal = { block: b }
        }
      }
      if (commit) {
        const at: any = await api.at((await api.rpc.chain.getBlockHash(commit.block)).toHex())
        const stored = (await at.query.subtensorModule.timelockedWeightCommits.entries(netuid)).flatMap(([, v]: any) => v.toJSON() as any[]).find((c: any[]) => c[0] === vHot)
        const plainThen = (await at.query.subtensorModule.weights(netuid, vUid)).toJSON() as [number, number][]
        check(!!stored && plainThen.length === 0, `block ${commit.block}: the chain stored the validator's timelocked commit (${stored ? `${String(stored[2]).length / 2 - 1} encrypted bytes` : 'not found'}, drand round ${commit.round}) and held no plaintext weights`)
      } else check(false, 'no TimelockedWeightsCommitted event from the validator after the paid request')
      if (reveal && commit) {
        const roundThen = Number((await (await api.at((await api.rpc.chain.getBlockHash(reveal.block)).toHex()) as any).query.drand.lastStoredRound()).toString())
        check(!!rev && reveal.block > commit.block && roundThen >= commit.round, `block ${reveal.block}: the chain decrypted and applied the weights by itself (${reveal.block - commit.block} blocks after the commit, drand round ${roundThen} >= ${commit.round}): ${JSON.stringify(rev)}`)
      } else check(false, `weights were NOT revealed${rev ? ' (no TimelockedWeightsRevealed event found)' : ' within 300 s'}; drand lastStoredRound now ${await lastRound()}${commit ? `, commit round ${commit.round}` : ''}; see the chain's "Drand" log lines`)
    }
    // the audit waits until the block that decides the sample is final (receipt block + 60 here, ~15 s)
    const vlog = join(fluxHome(), 'logs', 'validator.log')
    const audit = await until(async () => (existsSync(vlog) && readFileSync(vlog, 'utf8').includes(`audit ${out.request_id}: agree`)) || undefined, 60_000, 1000)
    check(!!audit && set?.trustGateway === true && set?.rejectedReceipts === 0, `validator re-checked this answer itself once a later block sampled it (audit: agree), hidden tests agree with the receipts, 0 receipts rejected`)
    // and the gateway didn't keep the customer's data once its only auditor had read it
    const gone = await until(async () => ((openDb(dbPath()).prepare('SELECT COUNT(*) AS n FROM audit WHERE request_id = ?').get(out.request_id) as { n: number }).n === 0 ? true : undefined), 30_000, 1000)
    check(!!gone, `the gateway deleted this request's bodies as soon as its only auditor had read them (not after the ${cfg.gateway.auditRetentionSec / 60}-minute limit)`)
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
    // the demo stands in for the validator here, so it leaves out the validator's own hidden tests
    // (ids "hid_…"): when hosted, they are signed by the same hotkey as the gateway's calls
    const hiddenIds = new Set(goodLog.filter(e => e.request_id.startsWith('hid_')).map(e => e.request_id))
    const gap = findGaps(goodLog, dropped, goodNeuron.hotkey, owner, Date.now(), 0, hiddenIds)
    const expectedSha = new Map(goodLog.map(e => [e.request_id, e.request_sha256]))
    const accept = (r: any) => verifyReceipt(r as Receipt, owner, genesis).ok
    const fastRetry = { retries: 3, backoffMs: 200 }
    // (a) transient: the receipt is missing from the list, but the real gateway still has it, so a retry finds it
    const realFetch = async (id: string) => ((await fetch(`${gw}/v1/receipts?request_id=${encodeURIComponent(id)}`).then(r => r.json())) as any).receipts as Receipt[]
    const transient = await retryMissing(gap.missing, goodNeuron.hotkey, realFetch, accept, expectedSha, fastRetry)
    const tA = new WithholdingTracker()
    tA.observe(0, goodNeuron.hotkey, transient.stillMissing)
    check(gap.missing.length === 1 && transient.found.length === 1 && !tA.verdict(0).distrust, `SIMULATED transient gap: with the good miner's receipt removed from the list, the check sees a gap (miner ${gap.minerCount} calls, ${gap.gatewayCount} receipts), re-fetches it from the gateway by id and finds it after ${transient.attempts} attempt(s); not distrusted`)
    // (b) persistent: a gateway that keeps hiding it; one check is only watched, the second distrusts
    const hidingFetch = async (id: string) => (await realFetch(id)).filter(r => !(r.request_id === out.request_id && r.miner_hotkey === goodNeuron.hotkey))
    const tB = new WithholdingTracker()
    const c1 = await retryMissing(gap.missing, goodNeuron.hotkey, hidingFetch, accept, expectedSha, fastRetry)
    tB.observe(0, goodNeuron.hotkey, c1.stillMissing)
    const v1 = tB.verdict(0)
    const c2 = await retryMissing(gap.missing, goodNeuron.hotkey, hidingFetch, accept, expectedSha, fastRetry)
    tB.observe(0, goodNeuron.hotkey, c2.stillMissing)
    const v2 = tB.verdict(0)
    check(!v1.distrust && v2.distrust && v2.persistent[0] === out.request_id, `SIMULATED persistent withholding: still missing after ${c1.attempts} retries -> "${v1.reason}"; still missing on the next check -> distrusted ("${v2.reason}")`)
    // independent recomputation: all receipts the gateway published, verified here, -> expected weights
    const all: Receipt[] = ((await fetch(`${gw}/v1/receipts?after=0&limit=500`).then(r => r.json())) as any).receipts
    const ok = all.filter(r => verifyReceipt(r, owner, genesis).ok)
    const expected = weightsFromReceipts(ok, uidOf, new Set([owner, subnetOwner, keyFromUri(cfg.keys.validatorHot).address]), paymentWeightsFor(cfg.network, cfg.validator.paymentWeights))
    const onChain = await weightsRow()
    const expectedRow = expected.uids.map((u, i) => [u, expected.weights[i]]).filter(([, w]) => w > 0)
    const onChainRow = onChain.filter(([, w]) => w > 0)
    check(JSON.stringify(onChainRow) === JSON.stringify(expectedRow), `on-chain weights ${JSON.stringify(onChain)} = weights recomputed here from ${ok.length} verified receipts ${JSON.stringify(expected.uids.map((u, i) => [u, expected.weights[i]]))}`)
    // a validator written in Python, using the official SDK, reaches the same weights on its own
    const py = resolve(process.env.FLUX_PYTHON ?? '.venv/bin/python')
    if (existsSync(py)) {
      const r = spawnSync(py, ['-m', 'flux_verify', '--gateway', gw, '--netuid', String(netuid), '--network', cfg.ws], { encoding: 'utf8', cwd: resolve('python'), timeout: 120_000 })
      const v = (() => { try { return JSON.parse(r.stdout) } catch { return null } })()
      const pyRow = v ? Object.entries(v.weights as Record<string, number>).map(([u, w]) => [Number(u), w]).filter(([, w]) => w > 0) : null
      check(!!v && v.trusted && JSON.stringify(pyRow) === JSON.stringify(onChainRow), `Python verifier (python -m flux_verify, official SDK) trusts the gateway as ${v?.role ?? '?'}, verifies ${v?.verified ?? 0} receipts and computes the same weights ${JSON.stringify(pyRow)}${v ? '' : ` (failed: ${(r.stderr || '').trim().slice(-160)})`}`)
    } else info('Python verifier check skipped: run `npm run py:setup` to include it')
    const tempo = Number((await q.tempo(netuid)).toString())
    const b0 = await bestBlock(api)
    await until(async () => ((await bestBlock(api!)) >= b0 + tempo + 2 ? true : undefined), 120_000, 500)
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
