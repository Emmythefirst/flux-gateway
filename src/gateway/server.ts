// Flux gateway.
//   POST /v1/extract     customer request (Authorization: Bearer <api key>, optional Idempotency-Key),
//                        or Authorization: Token <t>.<sig>, a prepaid token (core/blind.ts)
//   GET  /v1/tokens/keys the public keys tokens are signed with, and prices
//   POST /v1/tokens      buy tokens: { kind, blinded: [hex] }, paid from the caller's account; returns blind signatures
//   GET  /v1/balance     customer credit
//   GET  /v1/receipts    signed receipts (hashes only), public, for validators and auditors
//   GET  /v1/audit/:id   raw bodies for one request, btauth/1-signed by a permitted validator only; deleted
//                        once every active auditor has read them
//   GET  /v1/auditor     a permitted validator says it audits this gateway (btauth/1)
//   GET  /v1/info        netuid, gateway hotkey, billing address, price, miners
//   Subnet-service standard (docs/guides/services.mdx): customers may instead pay with gamma spent at
//   this hotkey on chain and sign requests with btauth/1 (no API key needed):
//   GET  /services.json  services document (published on chain with set_service)
//   GET  /openapi.json   OpenAPI 3.1 spec of the paid operations
//   GET  /pricing.json   prices
//   GET  /v1/gamma/balance?hotkey=<ss58>   balance in the standard's shape
//   POST /v1/keys        btauth-signed by a hotkey: an API key paid from that hotkey's gamma
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { loadConfig, dbPath, serviceKeyUri } from '../core/config.ts'
import { cryptoReady, keyFromUri, randomId, sha256Hex, verifySr25519 } from '../core/crypto.ts'
import { connect, metagraph, raoToTao, chainId, type Neuron } from '../core/chain.ts'
import { openDb, kvGet, kvSet } from '../core/db.ts'
import { sign as btSign, verify as btVerify, AuthError, NonceStore } from '../core/btauth.ts'
import { signReceipt, minerResponseMessage, MINER_SIGNATURE_HEADER, type Receipt, type CallStatus, type PaymentKind } from '../core/receipts.ts'
import { runChecker, judgeCanary, type Checker, type CheckResult } from '../checker/types.ts'
import { checkerFor } from '../checker/registry.ts'
import { reserve, refund, settle, balance, lookupApiKey, createApiKey, gammaAccount, isGammaAccount, gammaBalanceDoc, type ApiKeyRow } from './billing.ts'
import { watchPayments } from './deposits.ts'
import { servicesDocument, openApiSpec, pricingDocument } from './service-docs.ts'
import { dashboardSnapshot, dashboardFile, type LatestRun } from './dashboard.ts'
import { auditTiming, decidePendingAudits } from '../core/audit-sample.ts'
import { assignMiners, assignmentSeed, contentSha256 } from '../core/assignment.ts'
import { BeaconChain, type BeaconReveal } from '../core/beacon.ts'
import { reliabilityAt, requestBody } from '../core/reliability.ts'
import { canaryRealism, type Realism } from '../core/realism.ts'
import { generateKey, keyToJson, keyFromJson, publicOf, signBlinded, verifyToken, parseTokenHeader, fromHex } from '../core/blind.ts'

const cfg = loadConfig()
if (cfg.netuid == null) throw new Error('no netuid in config; run `flux start`')
const netuid = cfg.netuid
const checker: Checker<any, any> = checkerFor(cfg.checker) // the owner's plugin
await cryptoReady()
// The service hotkey: the subnet owner's (role 'owner'), or a validator's (role 'validator', for a
// subnet someone else owns). Verifiers check it on chain: owner hotkey, or permit + published service.
const gateway = keyFromUri(serviceKeyUri(cfg))
const billing = keyFromUri(cfg.keys.billing)
const db = openDb(dbPath())
const api = await connect(cfg.ws)

// A restarted local chain is a NEW chain (block numbers from 0) even though its genesis hash is the
// same. Billing state from the old chain must not carry over: the deposit cursor would skip new
// blocks and old credit would count. Chain instance id = genesis + block 1 hash.
const genesis = await chainId(api)
const knownGenesis = kvGet(db, 'chain.id')
if (knownGenesis !== genesis && (knownGenesis || kvGet(db, 'chain.genesis'))) {
  console.log(`new chain instance detected: clearing deposits, credit, receipts and audit data from the old chain`)
  db.exec("DELETE FROM deposits; DELETE FROM accounts; DELETE FROM requests; DELETE FROM receipts; DELETE FROM audit; DELETE FROM audit_pending; DELETE FROM gamma_totals; DELETE FROM kv WHERE k LIKE 'deposits.%';")
}
kvSet(db, 'chain.id', genesis)

// ---- miners and validators from the metagraph ----
let neurons: Neuron[] = []
const refresh = async () => { neurons = await metagraph(api, netuid) }
await refresh()
setInterval(() => refresh().catch(e => console.error('metagraph refresh failed', e.message)), 15_000).unref()
const minerAllow = new Set(cfg.minerAllowlist)
// on a shared subnet, route only to our miners: the host's own miners run a different task
const miners = () => neurons.filter(n => n.axon && n.hotkey !== gateway.address && (minerAllow.size === 0 || minerAllow.has(n.hotkey)))

// TEST-ONLY FAULT INJECTION (used by `flux demo --multi` to show a misbehaving gateway being caught):
//   FLUX_FAULT=skip:<miner hotkey>      never send that miner requests (starvation)
//   FLUX_FAULT=withhold:<miner hotkey>  call it, but publish no receipt for it (withholding)
//   FLUX_FAULT=fake-timeout:<hotkey>  never call that miner, but sign a "timeout" receipt for it
//   FLUX_FAULT=steer:<hotkey>         always send that miner the request, in place of an assigned one
//   FLUX_FAULT=misscore:<hotkey>      record that miner's passing answers as failed (a lie against it)
//   FLUX_FAULT=inflate:<hotkey>       record that miner's failing answers as passing, and serve them (a lie for it)
//   FLUX_FAULT=reorder:<hotkey>       pair up in-flight requests and give them beacon values in whichever
//                                     order leaves that miner out more often (each assignment stays valid)
//   FLUX_FAULT=leak-canaries          tell miners which requests are canaries (header x-flux-canary: 1)
//   FLUX_FAULT=drop-bodies            claim to keep bodies for audit, but delete them all once the sample is decided
const dropBodies = process.env.FLUX_FAULT === 'drop-bodies', leakCanaries = process.env.FLUX_FAULT === 'leak-canaries'
const fault = /^(skip|withhold|fake-timeout|steer|misscore|inflate|reorder):(\w{46,48})$/.exec(process.env.FLUX_FAULT ?? '')
if (process.env.FLUX_FAULT && !fault && !dropBodies && !leakCanaries) throw new Error('FLUX_FAULT must be skip:<hotkey>, withhold:<hotkey>, fake-timeout:<hotkey>, steer:<hotkey>, misscore:<hotkey>, inflate:<hotkey>, reorder:<hotkey>, drop-bodies or leak-canaries')
if (leakCanaries) console.log(`!!! TEST-ONLY FAULT INJECTION ACTIVE: this gateway will tell miners which requests are canaries !!!`)
if (dropBodies) console.log(`!!! TEST-ONLY FAULT INJECTION ACTIVE: this gateway will delete every body it should keep for audit !!!`)
if (fault) console.log(`!!! TEST-ONLY FAULT INJECTION ACTIVE: this gateway will ${({ skip: 'never call', withhold: 'withhold receipts for', 'fake-timeout': 'sign fake timeout receipts for', steer: 'send every request to', misscore: 'record failing scores for', inflate: 'record passing scores for', reorder: 'reorder requests to leave out' } as Record<string, string>)[fault[1]]} miner ${fault[2]} !!!`)

// ---- sampled retention: bodies are kept only for requests a LATER block's hash picks for audit ----
// Each receipt names the best block at signing; once block + delay is final, its hash decides which
// requests keep their bodies (for validators to re-check). The rest are deleted then, within seconds.
const timing = auditTiming(cfg.network)
let head = (await api.rpc.chain.getHeader()).number.toNumber()
await api.rpc.chain.subscribeNewHeads(h => { head = Math.max(head, h.number.toNumber()) })
let deciding = false
await api.rpc.chain.subscribeFinalizedHeads(async h => {
  if (deciding) return
  deciding = true
  try {
    const r = await decidePendingAudits(db, h.number.toNumber(), async n => (await api.rpc.chain.getBlockHash(n)).toHex(), dropBodies ? 0 : cfg.gateway.auditRate, timing.delayBlocks)
    if (r.kept + r.deleted) console.log(`audit sample decided: kept bodies of ${r.kept} request(s), deleted ${r.deleted}`)
  } catch (e: any) { console.log(`audit sample: ${e?.message ?? e}`) } finally { deciding = false }
})
// ---- the beacon: one value per request from a hash chain committed in advance (core/beacon.ts) ----
// The root is this gateway's secret (kept in its local database, like its other state); the next index
// is saved with every reveal, so a restart continues the same chain instead of starting a new one.
let beacon = new BeaconChain(kvGet(db, 'beacon.root') ?? undefined, Number(kvGet(db, 'beacon.next') ?? 1))
kvSet(db, 'beacon.root', beacon.root)
function reveal() {
  if (beacon.exhausted) { beacon = new BeaconChain(); kvSet(db, 'beacon.root', beacon.root) }
  const r = beacon.reveal()
  kvSet(db, 'beacon.next', String(beacon.next))
  return r
}
// TEST-ONLY (FLUX_FAULT=reorder): hold a request up to 300 ms for a partner, then hand out the next two
// values in the order that assigns the victim least. Every assignment stays valid; only the shares skew.
let partner: { contentSha: string; give: (b: BeaconReveal) => void } | null = null
function revealFor(contentSha: string): Promise<BeaconReveal> {
  if (fault?.[1] !== 'reorder') return Promise.resolve(reveal())
  const pool = miners().map(m => m.hotkey), hits = (c: string, v: BeaconReveal) => (assignMiners(assignmentSeed(c, v.value), pool, cfg.gateway.fanout).includes(fault![2]) ? 1 : 0)
  if (partner) {
    const p = partner; partner = null
    const v1 = reveal(), v2 = reveal()
    if (hits(p.contentSha, v1) + hits(contentSha, v2) <= hits(p.contentSha, v2) + hits(contentSha, v1)) { p.give(v1); return Promise.resolve(v2) }
    p.give(v2); return Promise.resolve(v1)
  }
  return new Promise(give => { const me = { contentSha, give }; partner = me; setTimeout(() => { if (partner === me) { partner = null; give(reveal()) } }, 300) })
}
// validators that audit us: sampled bodies are deleted as soon as all of them have read them (else at expiry)
const auditors = new Map<string, number>(), auditReads = new Map<string, Set<string>>()
const noteAuditor = (hk: string) => auditors.set(hk, Date.now())
const activeAuditors = () => { for (const [hk, at] of auditors) if (Date.now() - at > 60 * 60_000) auditors.delete(hk); return [...auditors.keys()] }
setInterval(() => { for (const id of auditReads.keys()) if (!db.prepare('SELECT 1 FROM audit WHERE request_id = ?').get(id)) auditReads.delete(id) }, 60_000).unref()
let latestRun: LatestRun | null = null // the dashboard's latest answered run, in memory only (never on disk)

// ---- payments: test-TAO deposits and gamma spent at this service, from finalized blocks ----
await watchPayments(api, db, { billingAddress: billing.address, serviceHotkey: gateway.address, netuid }, (kind, who, amt) =>
  console.log(kind === 'tao' ? `credited deposit ${raoToTao(amt)} TAO from ${who.slice(0, 8)}…` : `credited ${amt / 1e9} gamma spent at this service by hotkey ${who.slice(0, 8)}…`))
const priceFor = (account: string) => (isGammaAccount(account) ? cfg.gateway.priceGamma : cfg.gateway.priceRao)
const charged = (account: string, units: number) => (isGammaAccount(account) ? { charged_gamma: String(units / 1e9), charged_usd: (units / 1e9).toFixed(2) } : { charged_tao: raoToTao(units) })

// ---- prepaid tokens: blind-signed, so a request paid with one can't be linked to who bought it ----
const tokenKeys = Object.fromEntries((['transfer', 'gamma'] as const).map(kind => {
  const saved = kvGet(db, `token.key.${kind}`)
  const k = saved ? keyFromJson(saved) : generateKey()
  if (!saved) kvSet(db, `token.key.${kind}`, keyToJson(k))
  return [kind, k]
})) as Record<'transfer' | 'gamma', ReturnType<typeof generateKey>>
const tokensInFlight = new Set<string>()

/** Who pays for one request: an account (API key or gamma hotkey), or a prepaid token. */
interface Payer { keyId: string; payment: 'gamma' | 'transfer'; price: number; reserve(): boolean; settle(): void; refund(): void; short(): object; charged(paid: boolean): object }
function accountPayer(key: ApiKeyRow): Payer {
  const a = key.customer_address, price = priceFor(a)
  return {
    keyId: key.id, payment: isGammaAccount(a) ? 'gamma' : 'transfer', price,
    reserve: () => reserve(db, a, price), settle: () => settle(db, a, price), refund: () => refund(db, a, price),
    short: () => (isGammaAccount(a) ? { error: 'insufficient_balance', spend_gamma_at: gateway.address, netuid, price_gamma: String(price / 1e9) } : { error: 'insufficient_balance', deposit_to: billing.address, price_tao: raoToTao(price) }),
    charged: paid => charged(a, paid ? price : 0),
  }
}
function tokenPayer(kind: 'gamma' | 'transfer', t: string): Payer {
  const h = sha256Hex(t), price = kind === 'gamma' ? cfg.gateway.priceGamma : cfg.gateway.priceRao
  return {
    keyId: `token:${kind}`, payment: kind, price,
    reserve: () => { if (tokensInFlight.has(h) || db.prepare('SELECT 1 FROM spent_tokens WHERE t_hash = ?').get(h)) return false; tokensInFlight.add(h); return true },
    settle: () => { db.prepare('INSERT INTO spent_tokens (t_hash, at) VALUES (?, ?)').run(h, Date.now()); tokensInFlight.delete(h) },
    refund: () => { tokensInFlight.delete(h) }, // no passing answer: the token isn't used up
    short: () => ({ error: 'token_already_spent' }),
    charged: paid => ({ paid_with: 'token', token_spent: paid }),
  }
}

// ---- rate limit: token bucket per API key ----
const buckets = new Map<string, { tokens: number; at: number }>()
function allow(keyId: string): boolean {
  const { capacity, refillPerSec } = cfg.gateway.rateLimit
  const now = Date.now(), b = buckets.get(keyId) ?? { tokens: capacity, at: now }
  b.tokens = Math.min(capacity, b.tokens + ((now - b.at) / 1000) * refillPerSec); b.at = now
  buckets.set(keyId, b)
  if (b.tokens < 1) return false
  b.tokens -= 1
  return true
}

// ---- idempotency: same key + Idempotency-Key returns the first result, never charges twice ----
const idem = new Map<string, { at: number; result: Promise<{ status: number; body: unknown }> }>()
setInterval(() => { const cut = Date.now() - 10 * 60_000; for (const [k, v] of idem) if (v.at < cut) idem.delete(k) }, 60_000).unref()

// ---- one miner call ----
interface CallResult { miner: Neuron; status: CallStatus; latency: number; raw?: Buffer; sig?: string; answer?: unknown; check: CheckResult }
async function callMiner(m: Neuron, requestId: string, body: Buffer, extraHeaders: Record<string, string> = {}): Promise<CallResult> {
  const t0 = performance.now()
  const fail = (status: CallStatus, reason: string, extra: Partial<CallResult> = {}): CallResult => ({ miner: m, status, latency: Math.round(performance.now() - t0), check: { pass: false, score: 0, reason }, ...extra })
  try {
    const headers = btSign(gateway, { method: 'POST', target: '/extract', body, receiver: m.hotkey })
    const res = await fetch(`http://${m.axon!.ip}:${m.axon!.port}/extract`, { method: 'POST', body, headers: { ...headers, ...extraHeaders, 'content-type': 'application/json' }, signal: AbortSignal.timeout(cfg.gateway.minerTimeoutMs) })
    const raw = Buffer.from(await res.arrayBuffer())
    if (!res.ok) return fail('error', `miner returned HTTP ${res.status}`)
    const sig = res.headers.get(MINER_SIGNATURE_HEADER) ?? ''
    if (!verifySr25519(minerResponseMessage(requestId, sha256Hex(raw), gateway.address), sig, m.hotkey)) return fail('bad_signature', 'response not signed by the miner hotkey')
    let answer: unknown
    try { answer = JSON.parse(raw.toString('utf8')) } catch { return fail('ok', 'response is not JSON', { raw, sig }) }
    return { miner: m, status: 'ok', latency: Math.round(performance.now() - t0), raw, sig, answer, check: { pass: false, score: 0, reason: 'not checked yet' } }
  } catch (e: any) {
    return e?.name === 'TimeoutError' ? fail('timeout', `no answer within ${cfg.gateway.minerTimeoutMs} ms`) : fail('error', `miner unreachable: ${e?.cause?.code ?? e?.message ?? e}`)
  }
}

// which miners get a request: the payload and the next beacon value decide, not the gateway
async function dispatch(text: string, isCanary = false) {
  const requestId = randomId('req')
  const body = Buffer.from(requestBody(requestId, text))
  const block = head, contentSha = contentSha256({ text }), b = await revealFor(contentSha)
  const ms = miners()
  const assigned = new Set(assignMiners(assignmentSeed(contentSha, b.value), ms.map(m => m.hotkey), cfg.gateway.fanout))
  const targets = ms.filter(m => assigned.has(m.hotkey))
  if (fault?.[1] === 'steer' && !assigned.has(fault[2])) { const friend = ms.find(m => m.hotkey === fault[2]); if (friend && targets.length) targets[targets.length - 1] = friend }
  const called = fault && (fault[1] === 'skip' || fault[1] === 'fake-timeout') ? targets.filter(m => m.hotkey !== fault[2]) : targets
  const results = await Promise.all(called.map(m => callMiner(m, requestId, body, isCanary && leakCanaries ? { 'x-flux-canary': '1' } : {})))
  if (fault?.[1] === 'fake-timeout') { const victim = targets.find(m => m.hotkey === fault[2]); if (victim) results.push({ miner: victim, status: 'timeout', latency: cfg.gateway.minerTimeoutMs, check: { pass: false, score: 0, reason: `no answer within ${cfg.gateway.minerTimeoutMs} ms` } }) }
  return { requestId, body, block, contentSha, beacon: b, results }
}

type Dispatched = Awaited<ReturnType<typeof dispatch>>
/** Sign one receipt per miner call and store receipts and audit bodies. Synchronous from signing to insert,
 *  so a receipt is stored the moment its ts exists (canary weights depend on that, see core/reliability.ts). */
function store(d: Dispatched, ts: string, o: { winner?: CallResult; paid: boolean; payment: PaymentKind; canarySeed: number | null }, requestRow?: (insert: typeof db) => void): Receipt[] {
  const receipts: Receipt[] = d.results.map(r => signReceipt(gateway, {
    v: 1, request_id: d.requestId, chain: genesis, netuid, gateway_hotkey: gateway.address, miner_hotkey: r.miner.hotkey, miner_uid: r.miner.uid,
    request_sha256: sha256Hex(d.body), response_sha256: r.raw ? sha256Hex(r.raw) : null, miner_signature: r.sig ?? null,
    status: r.status, pass: r.check.pass, score: r.check.score, reason: r.check.reason, latency_ms: r.latency, block: d.block, content_sha256: d.contentSha,
    beacon_tip: d.beacon.tip, beacon_index: d.beacon.index, beacon_value: d.beacon.value,
    fanout: cfg.gateway.fanout, canary_seed: o.canarySeed, chosen: r === o.winner, paid: o.paid, payment: o.payment, ts,
  }))
  const expires = Math.floor(Date.now() / 1000) + cfg.gateway.auditRetentionSec
  db.exec('BEGIN')
  try {
    requestRow?.(db)
    const insR = db.prepare('INSERT INTO receipts (request_id, miner_hotkey, json) VALUES (?, ?, ?)')
    for (const r of receipts) if (!(fault?.[1] === 'withhold' && r.miner_hotkey === fault[2])) insR.run(d.requestId, r.miner_hotkey, JSON.stringify(r))
    if (cfg.gateway.auditRetentionSec > 0) {
      const insA = db.prepare('INSERT INTO audit (request_id, miner_hotkey, body, expires_at) VALUES (?, ?, ?, ?)')
      insA.run(d.requestId, '', d.body.toString('utf8'), expires)
      for (const r of d.results) if (r.raw) insA.run(d.requestId, r.miner.hotkey, r.raw.toString('utf8'), expires)
      db.prepare('INSERT INTO audit_pending (request_id, block) VALUES (?, ?)').run(d.requestId, d.block)
    }
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
  if (o.canarySeed !== null) { canaries.push(...receipts); canaries.splice(0, Math.max(0, canaries.length - 2000)) }
  for (const r of d.results) console.log(`${d.requestId} uid ${r.miner.uid} ${r.status} ${r.check.pass ? 'PASS' : 'FAIL'} score=${r.check.score} ${r.latency}ms: ${r.check.reason}`)
  return receipts
}

// ---- canaries: known-answer requests mixed into real traffic; their record weighs each miner's vote ----
const canaries: Receipt[] = (db.prepare('SELECT json FROM receipts ORDER BY seq DESC LIMIT 2000').all() as { json: string }[]).map(r => JSON.parse(r.json) as Receipt).filter(r => r.canary_seed != null).reverse()
// can miners tell canaries from customer requests? Measured on the last 200 of each, held in memory only
const recentCustomer: string[] = [], recentCanary: string[] = []
const remember = (list: string[], text: string) => { list.push(text); if (list.length > 200) list.shift() }
let realism: Realism | null = null
setInterval(() => {
  if (recentCustomer.length < 20 || recentCanary.length < 20) return
  realism = canaryRealism(recentCustomer, recentCanary)
  if (realism.verdict !== 'indistinguishable') console.log(`WARNING canaries look different from customer requests: a simple classifier tells them apart ${Math.round(realism.accuracy * 100)}% of the time (50% = can't). Make the checker's canary(seed) draw from real-looking inputs.`)
}, 60_000).unref()
if (checker.canary && cfg.gateway.canaryEverySec > 0) {
  console.log(`canaries: a known-answer request to the assigned miners every ${cfg.gateway.canaryEverySec} s (never billed, published as receipts)`)
  setInterval(async () => {
    if (miners().length === 0) return
    const seed = Math.floor(Math.random() * 2 ** 31), canary = checker.canary!(seed)
    remember(recentCanary, canary.request.text)
    const d = await dispatch(canary.request.text, true)
    for (const r of d.results) if (r.status === 'ok') r.check = judgeCanary(canary, r.answer) // a non-JSON answer judges as undefined: 0
    store(d, new Date().toISOString(), { paid: false, payment: 'none', canarySeed: seed })
  }, cfg.gateway.canaryEverySec * 1000).unref()
}

// ---- the core loop for one customer request ----
async function handleExtract(payer: Payer, request: { text: string }, idemKey?: string): Promise<{ status: number; body: unknown }> {
  if (miners().length === 0) return { status: 503, body: { error: 'no_miners' } }
  const price = payer.price
  if (!payer.reserve()) return { status: 402, body: payer.short() }
  if (checker.canary && cfg.gateway.canaryEverySec > 0) remember(recentCustomer, request.text)
  const d = await dispatch(request.text)
  const { requestId, body, results } = d
  // the owner's checker sees every answer at once (`checkAll` lets it compare miners, e.g. consensus),
  // each vote weighted by that miner's canary record up to this receipt's ts (fixed before judging)
  const ts = new Date().toISOString()
  const answered = results.filter(r => r.status === 'ok' && r.raw)
  const weights = answered.map(r => reliabilityAt(canaries, r.miner.hotkey, Date.parse(ts)))
  const verdicts = await runChecker(checker, request, answered.map(r => r.answer), { weights })
  answered.forEach((r, i) => { r.check = r.answer === undefined ? { pass: false, score: 0, reason: 'response is not JSON' } : verdicts[i] })
  if (fault?.[1] === 'misscore') for (const r of answered) if (r.miner.hotkey === fault[2] && r.check.pass) r.check = { pass: false, score: 0, reason: 'line items do not add up' }
  if (fault?.[1] === 'inflate') for (const r of answered) if (r.miner.hotkey === fault[2] && !r.check.pass) r.check = { pass: true, score: 1, reason: 'all checks passed' }
  const winner = results.filter(r => r.check.pass).sort((a, b) => b.check.score - a.check.score || a.latency - b.latency)
    .sort((a, b) => (fault?.[1] === 'inflate' ? Number(b.miner.hotkey === fault[2]) - Number(a.miner.hotkey === fault[2]) : 0))[0]
  const paid = !!winner
  if (paid) payer.settle(); else payer.refund()
  const receipts = store(d, ts, { winner, paid, payment: payer.payment, canarySeed: null }, x =>
    x.prepare('INSERT INTO requests (request_id, key_id, idempotency_key, status, charged_rao, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(requestId, payer.keyId, idemKey ?? null, paid ? 'answered' : 'no_passing_answer', paid ? price : 0, ts))
  if (paid) latestRun = { requestId, request: body.toString('utf8'), responses: new Map(results.filter(r => r.raw).map(r => [r.miner.hotkey, r.raw!.toString('utf8')])) }
  if (!paid) return { status: 502, body: { error: 'no_passing_answer', request_id: requestId, ...payer.charged(false), reasons: results.map(r => ({ miner_uid: r.miner.uid, reason: r.check.reason })), receipts } }
  // result_body: the exact bytes the miner returned, so the customer can check them against the receipt's hash
  return { status: 200, body: { request_id: requestId, result: winner.answer, result_body: winner.raw!.toString('utf8'), miner_hotkey: winner.miner.hotkey, miner_uid: winner.miner.uid, score: winner.check.score, ...payer.charged(true), receipts } }
}
setInterval(() => db.prepare('DELETE FROM audit WHERE expires_at < ?').run(Math.floor(Date.now() / 1000)), 60_000).unref()

// ---- HTTP plumbing ----
const send = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }).end(JSON.stringify(body))
const readBody = (req: IncomingMessage, limit = 64 * 1024) => new Promise<Buffer>((ok, bad) => {
  const chunks: Buffer[] = []; let n = 0
  req.on('data', (c: Buffer) => { n += c.length; if (n > limit) { bad(new Error('body too large')); req.destroy() } else chunks.push(c) })
  req.on('end', () => ok(Buffer.concat(chunks))); req.on('error', bad)
})
const apiKey = (req: IncomingMessage) => { const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? ''); return m ? lookupApiKey(db, m[1]) : undefined }
const auditNonces = new NonceStore()
const customerNonces = new NonceStore()
const hasBtauth = (req: IncomingMessage) => typeof req.headers['x-bittensor-signature'] === 'string'
/** A customer hotkey signing with btauth/1, receiver = this service's hotkey. Customer hotkeys are standard sr25519. */
function hotkeyCaller(req: IncomingMessage, body: Uint8Array): string {
  return btVerify(req.headers, body, { method: req.method!, target: req.url!, self: gateway.address, trustedScheme: () => 'sr25519', nonceStore: customerNonces })
}
const baseUrl = cfg.gateway.publicUrl ?? `http://127.0.0.1:${cfg.gateway.port}`
const snapshot = dashboardSnapshot({ db, api, netuid, serviceHotkey: gateway.address, role: cfg.service.role, checker: checker.name, priceRao: cfg.gateway.priceRao, priceGamma: cfg.gateway.priceGamma, ws: cfg.ws, neurons: () => neurons, miners, latestRun: () => latestRun })

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x')
  try {
    if (req.method === 'GET' && url.pathname === '/v1/info') {
      return send(res, 200, { netuid, gateway_hotkey: gateway.address, billing_address: billing.address, price_tao: raoToTao(cfg.gateway.priceRao), checker: checker.name, fanout: cfg.gateway.fanout, audit_rate: cfg.gateway.auditRate, audit_delay_blocks: timing.delayBlocks, beacon_tip: beacon.tip, canary_realism: realism, miners: miners().map(m => ({ uid: m.uid, hotkey: m.hotkey })) })
    }
    if (req.method === 'GET' && url.pathname === '/v1/receipts') {
      const byId = url.searchParams.get('request_id')
      if (byId) return send(res, 200, { receipts: (db.prepare('SELECT json FROM receipts WHERE request_id = ? ORDER BY seq').all(byId) as { json: string }[]).map(r => JSON.parse(r.json)) })
      const after = Number(url.searchParams.get('after') ?? 0), limit = Math.min(500, Number(url.searchParams.get('limit') ?? 200))
      const rows = db.prepare('SELECT seq, json FROM receipts WHERE seq > ? ORDER BY seq LIMIT ?').all(after, limit) as { seq: number; json: string }[]
      return send(res, 200, { receipts: rows.map(r => JSON.parse(r.json)), next: rows.at(-1)?.seq ?? after })
    }
    if (req.method === 'GET' && url.pathname === '/v1/auditor') {
      const permitted = new Set(neurons.filter(n => n.permit).map(n => n.hotkey))
      let who: string
      try { who = btVerify(req.headers, new Uint8Array(), { method: 'GET', target: req.url!, self: gateway.address, trustedScheme: hk => (permitted.has(hk) ? 'sr25519' : undefined), nonceStore: auditNonces }) }
      catch (e) { return send(res, e instanceof AuthError ? 401 : 400, { error: (e as Error).message }) }
      noteAuditor(who)
      return send(res, 200, { auditor: who, keep_until_read: true, retention_sec: cfg.gateway.auditRetentionSec })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/audit/')) {
      // permitted validators (in 'validator' role this includes our own hotkey: the operator audits itself)
      const permitted = new Set(neurons.filter(n => n.permit).map(n => n.hotkey))
      let who: string
      try { who = btVerify(req.headers, new Uint8Array(), { method: 'GET', target: req.url!, self: gateway.address, trustedScheme: hk => (permitted.has(hk) ? 'sr25519' : undefined), nonceStore: auditNonces }) }
      catch (e) { return send(res, e instanceof AuthError ? 401 : 400, { error: (e as Error).message }) }
      noteAuditor(who)
      const id = decodeURIComponent(url.pathname.slice('/v1/audit/'.length))
      const rows = db.prepare('SELECT miner_hotkey, body FROM audit WHERE request_id = ? AND expires_at >= ?').all(id, Math.floor(Date.now() / 1000)) as { miner_hotkey: string; body: string }[]
      if (!rows.length) return send(res, 404, { error: 'not_found_or_expired' })
      const reads = auditReads.get(id) ?? new Set<string>(); reads.add(who); auditReads.set(id, reads)
      const waiting = activeAuditors().filter(a => !reads.has(a))
      if (waiting.length === 0) { db.prepare('DELETE FROM audit WHERE request_id = ?').run(id); auditReads.delete(id) }
      console.log(`audit ${id} served to validator ${who.slice(0, 8)}…${waiting.length ? ` (kept for ${waiting.length} more auditor(s))` : '; bodies deleted (every active auditor has read them)'}`)
      return send(res, 200, { request_id: id, request_body: rows.find(r => r.miner_hotkey === '')?.body, responses: Object.fromEntries(rows.filter(r => r.miner_hotkey).map(r => [r.miner_hotkey, r.body])) })
    }
    if (req.method === 'GET' && url.pathname === '/v1/dashboard') return send(res, 200, await snapshot())
    if (req.method === 'GET' && !url.pathname.startsWith('/v1/') && !url.pathname.endsWith('.json')) {
      const f = dashboardFile(url.pathname)
      if (f) return res.writeHead(200, { 'content-type': f.type, 'cache-control': 'no-cache' }).end(f.body)
    }
    if (req.method === 'GET' && url.pathname === '/services.json') return send(res, 200, servicesDocument(baseUrl, netuid, gateway.address))
    if (req.method === 'GET' && url.pathname === '/openapi.json') return send(res, 200, openApiSpec(baseUrl))
    if (req.method === 'GET' && url.pathname === '/pricing.json') return send(res, 200, pricingDocument(cfg.gateway.priceGamma, cfg.gateway.priceRao))
    if (req.method === 'GET' && url.pathname === '/v1/gamma/balance') {
      const hk = url.searchParams.get('hotkey') ?? ''
      if (!/^[1-9A-HJ-NP-Za-km-z]{46,48}$/.test(hk)) return send(res, 400, { error: 'hotkey must be an ss58 address' })
      return send(res, 200, gammaBalanceDoc(db, hk))
    }
    if (req.method === 'GET' && url.pathname === '/v1/tokens/keys') return send(res, 200, { transfer: publicOf(tokenKeys.transfer), gamma: publicOf(tokenKeys.gamma), price_tao: raoToTao(cfg.gateway.priceRao), price_gamma: String(cfg.gateway.priceGamma / 1e9) })
    // who is calling: an API key, a hotkey signing with btauth/1 (paid from its gamma), or a prepaid token
    const rawBody = req.method === 'POST' ? await readBody(req) : Buffer.alloc(0)
    const token = parseTokenHeader(req.headers.authorization)
    if (token && req.method === 'POST' && url.pathname === '/v1/extract') {
      const kind = (['transfer', 'gamma'] as const).find(k => verifyToken(tokenKeys[k], token.t, token.s))
      if (!kind) return send(res, 401, { error: 'invalid_token' })
      if (!allow(`token:${sha256Hex(token.t)}`)) return send(res, 429, { error: 'rate_limited' })
      let payload: any
      try { payload = JSON.parse(rawBody.toString('utf8')) } catch { return send(res, 400, { error: 'invalid_json' }) }
      if (typeof payload?.text !== 'string' || !payload.text.trim() || payload.text.length > 32_000) return send(res, 400, { error: 'text must be a non-empty string up to 32000 chars' })
      const r = await handleExtract(tokenPayer(kind, token.t), { text: payload.text })
      return send(res, r.status, r.body)
    }
    let key = apiKey(req)
    if (!key && hasBtauth(req) && url.pathname.startsWith('/v1/')) {
      let hk: string
      try { hk = hotkeyCaller(req, rawBody) } catch (e) { return send(res, e instanceof AuthError ? 401 : 400, { error: (e as Error).message }) }
      if (req.method === 'POST' && url.pathname === '/v1/keys') {
        const created = createApiKey(db, gammaAccount(hk))
        console.log(`API key ${created.id} created for gamma hotkey ${hk.slice(0, 8)}…`)
        return send(res, 201, { id: created.id, key: created.key, hotkey: hk, usage: 'Authorization: Bearer <key> on /v1/extract; requests are paid from this hotkey\'s gamma at this service' })
      }
      key = { id: `hk:${hk}`, customer_address: gammaAccount(hk) }
    }
    if (url.pathname.startsWith('/v1/') && !key) return send(res, 401, { error: 'invalid_api_key' })
    if (req.method === 'GET' && url.pathname === '/v1/balance') {
      if (isGammaAccount(key!.customer_address)) return send(res, 200, gammaBalanceDoc(db, key!.customer_address.slice('gamma:'.length)))
      const b = balance(db, key!.customer_address)
      return send(res, 200, { customer_address: key!.customer_address, remaining_tao: raoToTao(b.credit_rao), spent_tao: raoToTao(b.spent_rao), deposit_to: billing.address })
    }
    if (req.method === 'POST' && url.pathname === '/v1/tokens') {
      // sell tokens: charged now from the account, signed blinded (we never see the tokens we sign)
      let blinded: bigint[], asked: unknown
      try { const p = JSON.parse(rawBody.toString('utf8')); asked = p?.kind; if (!Array.isArray(p?.blinded) || p.blinded.length < 1 || p.blinded.length > 100) throw 0; blinded = p.blinded.map((x: unknown) => { if (typeof x !== 'string' || !/^[0-9a-f]{1,1024}$/.test(x)) throw 0; return fromHex(x) }) }
      catch { return send(res, 400, { error: 'body must be { kind, blinded: [hex, ...] } with 1 to 100 values' }) }
      const payer = accountPayer(key!), kind = payer.payment, k = tokenKeys[kind]
      if (asked !== kind) return send(res, 409, { error: 'wrong_kind', kind, detail: `this account pays with ${kind}: blind under the ${kind} key` }) // before charging
      if (blinded.some(b => b <= 0n || b >= k.n)) return send(res, 400, { error: 'blinded value out of range' })
      const total = payer.price * blinded.length
      if (!reserve(db, key!.customer_address, total)) return send(res, 402, payer.short())
      settle(db, key!.customer_address, total)
      console.log(`sold ${blinded.length} ${kind} token(s) to ${key!.id}`)
      return send(res, 200, { kind, signatures: blinded.map(b => signBlinded(k, b).toString(16)), key: publicOf(k) })
    }
    if (req.method === 'POST' && url.pathname === '/v1/extract') {
      if (!allow(key!.id)) return send(res, 429, { error: 'rate_limited' })
      let payload: any
      try { payload = JSON.parse(rawBody.toString('utf8')) } catch { return send(res, 400, { error: 'invalid_json' }) }
      if (typeof payload?.text !== 'string' || !payload.text.trim() || payload.text.length > 32_000) return send(res, 400, { error: 'text must be a non-empty string up to 32000 chars' })
      const ik = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].slice(0, 200) : undefined
      if (ik) {
        const k = `${key!.id}:${ik}`, prior = idem.get(k)
        if (prior) { const r = await prior.result; return send(res, r.status, { ...(r.body as object), replayed: true }) }
        const result = handleExtract(accountPayer(key!), { text: payload.text }, ik)
        idem.set(k, { at: Date.now(), result })
        result.catch(() => idem.delete(k))
        const r = await result
        return send(res, r.status, r.body)
      }
      const r = await handleExtract(accountPayer(key!), { text: payload.text })
      return send(res, r.status, r.body)
    }
    send(res, 404, { error: 'not_found' })
  } catch (e) {
    console.error(e); send(res, 500, { error: 'internal' })
  }
// IPv4 bind: WSL forwards Windows' 127.0.0.1 only to IPv4 listeners (a dual-stack '::' listener is
// reachable from Windows only as localhost/::1). The gateway is a public service, so all interfaces.
}).listen(cfg.gateway.port, '0.0.0.0', () => console.log(`gateway ${gateway.address} on :${cfg.gateway.port}, netuid ${netuid}, ${miners().length} miners, billing ${billing.address}`))
