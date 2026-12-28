// Flux validator. Scores miners from the receipts of one or more gateways and does not blindly trust
// any of them. For EACH gateway, separately:
//   - trust its signing hotkey only if the CHAIN allows it to run a service here (subnet owner hotkey,
//     or a validator-permit hotkey with a published service), and verify every receipt's signatures
//   - re-check exactly the requests a later block's hash sampled (raw bodies from its audit endpoint,
//     matched to receipt hashes); a sampled request whose bodies are gone, or a receipt naming a
//     backdated block, is a failed audit
//   - compare each miner's own signed call log with its receipts (withholding), with retries
//   - check that every request went to the miners assigned to it (all of them, or k of them by payload
//     and beacon): leaving one out is starvation, sending to others is steering
//   - compare what its receipts say about each miner with this validator's own hidden tests
// A gateway that fails any check is dropped; the others keep counting. Weights come ONLY from the
// verified, paid receipts of trusted gateways, weighted by how the customer paid.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadConfig, fluxHome } from '../core/config.ts'
import { cryptoReady, keyFromUri, sha256Hex, verifySr25519, randomId } from '../core/crypto.ts'
import { connect, metagraph, ownerHotkey, send, st, stx, bestBlock, chainId, trustedServiceHotkey, blockTimestamp, type Neuron } from '../core/chain.ts'
import { sign as btSign } from '../core/btauth.ts'
import { verifyReceipt, minerResponseMessage, MINER_SIGNATURE_HEADER, type Receipt } from '../core/receipts.ts'
import { weightsFromReceipts, crossCheck, means, tallyReceipts, paymentWeightsFor, type ScoreTally } from '../core/weights.ts'
import { findGaps, retryMissing, WithholdingTracker, type MinerLogEntry } from '../core/minerlog.ts'
import { CoverageTracker, DEFAULT_COVERAGE_POLICY } from '../core/coverage.ts'
import { findAssignmentGaps, assignmentSeed, fanoutChanges, assignmentShares, skewedShares, pairTally, orderedPairs } from '../core/assignment.ts'
import { BeaconVerifier } from '../core/beacon.ts'
import { judgeFailures, type Observation } from '../core/failures.ts'
import { auditTiming, isSampled, checkReceiptBlock } from '../core/audit-sample.ts'
import { checkerFor } from '../checker/registry.ts'
import { reliabilityAt, requestBody } from '../core/reliability.ts'
import { recheck } from '../core/recheck.ts'
import { judgeMystery } from '../core/mystery.ts'
import { buyTokens, type Token } from '../client/tokens.ts'
import { judgeDispute, type Dispute } from '../client/verify.ts'
import { createServer } from 'node:http'

const cfg = loadConfig()
if (cfg.netuid == null) throw new Error('no netuid in config; run `flux start`')
const netuid = cfg.netuid
await cryptoReady()
const me = keyFromUri(cfg.keys.validatorHot)
const api = await connect(cfg.ws)
const thisChain = await chainId(api)
const paymentWeights = paymentWeightsFor(cfg.network, cfg.validator.paymentWeights)
const gatewayUrls = process.env.FLUX_GATEWAY_URL ? [process.env.FLUX_GATEWAY_URL] : (cfg.validator.gateways ?? [`http://127.0.0.1:${cfg.gateway.port}`])
const log = (...a: unknown[]) => console.log(...a)
const checker = checkerFor(cfg.checker) // the owner's checker, the same one the gateway runs
const timing = auditTiming(cfg.network)
const blockTimes = new Map<number, number>()
const blockTime = async (n: number) => { let t = blockTimes.get(n); if (t === undefined) { t = await blockTimestamp(api, n); blockTimes.set(n, t); if (blockTimes.size > 5000) blockTimes.delete(blockTimes.keys().next().value!) } return t }

const WINDOW = 500
const WITHHOLD_GRACE_MS = 15_000
const MAX_FANOUT_CHANGES = 2 // a config change or two; more is choosing k per request (also: beacon chains dropped)
const MINER_COPY_DELAY_MS = 3_000      // let the receipt and the miner's copy both settle
const MINER_COPY_MAX_AGE_MS = 240_000  // miners keep unread copies 5 min; stay inside that
const FRESH_MS = 60_000                // only judge receipts first seen within this long of their ts: bodies and
                                       // copies of older ones may be gone by design (deleted once audited)
const MAX_BEACON_GAPS = 3    // a crash can burn an index; skipping on purpose burns many
const myHiddenIds = new Set<string>() // our own hidden-test requests, never counted as gateway calls
const hidden = new Map<string, ScoreTally>()   // our direct hidden tests (a miner can see they come from a validator)
const shopped = new Map<string, ScoreTally>()  // mystery purchases (nobody can tell them from customers)
const MIN_SHOPPED = 3
/** What the receipts must agree with: mystery results once a miner has enough, else the direct hidden tests. */
const groundTruth = () => new Map([...new Set([...hidden.keys(), ...shopped.keys()])].map(hk => { const s = shopped.get(hk); return [hk, s && s.n >= MIN_SHOPPED ? s : hidden.get(hk) ?? s!] }))
const firstSeen = new Map<string, number>() // miner hotkey -> when this validator first saw it serving
const minerLogs = new Map<string, { entries: MinerLogEntry[]; cursor: number }>()
const logReadable = new Set<string>()          // miners whose log was read this tick
const observations = new Map<string, Observation[]>() // our own direct contacts with each miner (hidden tests)
let lastWeightsTx: { block: number; blockHash: string; txHash: string | null; call: string } | null = null

/** Everything this validator knows about one gateway. */
class Gateway {
  hotkey = ''
  cursor = 0
  window: Receipt[] = []                 // recent verified receipts (for weights)
  all: Receipt[] = []                    // every verified receipt kept for coverage (bounded)
  published: Pick<Receipt, 'request_id' | 'miner_hotkey' | 'request_sha256'>[] = []
  audited = new Set<string>()
  minerChecked = new Set<string>()       // requests re-checked from the miners' own copies
  seenAt = new Map<string, number>()     // request id -> when this validator first saw its receipts
  auditorAt = 0                          // when we last told it we audit it (it then keeps bodies until we've read them)
  minerCheckedCount = 0
  held = new Map<string, { text: string; until: number }>() // proven misbehaviour, held for distrustHoldSec
  withheldCopies = new Set<string>()     // `${request_id}:${miner}` receipts whose miner couldn't show its answer
  auditRate: number | null = null        // share of requests whose bodies it says it keeps (from /v1/info)
  disagreements = 0                      // failed audits: wrong verdicts, missing bodies, backdated blocks
  auditFailures: { request_id: string; why: string }[] = []
  canaries: Receipt[] = []               // its canary receipts: each miner's vote weight comes from these
  mystery = { sent: 0, answered: 0, truthSum: 0, lastAt: 0, withTokens: 0 } // our own known-answer purchases from it
  tokens: Token[] = []                   // prepaid, blind-signed: the gateway can't link them to our account
  tokensOk: boolean | undefined = undefined // does it sell tokens? false only if it doesn't (then: API key)
  rejected = 0
  withholding = new WithholdingTracker()
  coverage = new CoverageTracker()
  steered = new CoverageTracker()        // requests sent to miners that weren't assigned
  beacon = new BeaconVerifier()          // its revealed beacon values: in its chain, never reused, none skipped
  phantom = new CoverageTracker()        // claims that miners failed calls they never received
  scoring: Receipt[] = []                // window minus failure receipts that aren't corroborated
  constructor(readonly url: string) {}
}
const gateways = gatewayUrls.map(u => new Gateway(u))

// ---- customer disputes: a customer proves the answer it was served doesn't get the verdict its receipt
// claims (src/client/verify.ts). Proven disputes are failed audits of that gateway. ----
const disputed = new Set<string>()
if (cfg.validator.disputePort) createServer((req, res) => {
  const reply = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  if (req.method !== 'POST' || req.url !== '/v1/disputes') return reply(404, { error: 'not_found' })
  const chunks: Buffer[] = []; let n = 0
  req.on('data', (c: Buffer) => { n += c.length; if (n > 256 * 1024) req.destroy(); else chunks.push(c) })
  req.on('end', async () => {
    let d: Dispute
    try { d = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reply(400, { error: 'invalid_json' }) }
    const g = gateways.find(x => x.hotkey && x.hotkey === d?.receipt?.gateway_hotkey)
    if (!g) return reply(404, { error: 'not a gateway this validator scores' })
    const v = await judgeDispute(checker, d, g.hotkey, thisChain)
    log(`[${g.url}] customer dispute on ${d.receipt.request_id}: ${v.upheld ? 'UPHELD' : 'rejected'} (${v.why})`)
    if (v.upheld && !disputed.has(d.receipt.request_id)) { disputed.add(d.receipt.request_id); failAudit(g, d.receipt.request_id, 'a customer showed the answer it was served, and its receipt claims a verdict the checker does not give') }
    reply(v.upheld ? 200 : 422, v)
  })
}).listen(cfg.validator.disputePort, '0.0.0.0', () => log(`disputes accepted on :${cfg.validator.disputePort} (POST /v1/disputes)`))
function failAudit(g: Gateway, id: string, why: string) {
  g.disagreements++; g.auditFailures.push({ request_id: id, why }); g.auditFailures.splice(0, Math.max(0, g.auditFailures.length - 20))
  log(`[${g.url}] audit ${id}: FAILED, ${why}`)
}
/** Vote weights for one request's answers, rebuilt from the gateway's canary receipts exactly as it did. */
const weightsFor = (g: Gateway, rs: Receipt[]) => ({ weights: rs.map(rec => reliabilityAt(g.canaries, rec.miner_hotkey, Date.parse(rec.ts))) })
/** A canary receipt must be the request its seed generates, unbilled. */
function checkCanaryReceipt(r: Receipt): string | undefined {
  if (!checker.canary) return 'this checker has no canaries'
  if (r.paid || r.payment !== 'none') return 'canary marked as paid'
  if (sha256Hex(requestBody(r.request_id, checker.canary(r.canary_seed!).request.text)) !== r.request_sha256) return 'canary request is not the one its seed generates'
}

async function pullMinerLog(m: Neuron): Promise<boolean> {
  const ml = minerLogs.get(m.hotkey) ?? { entries: [], cursor: 0 }
  const target = `/log?after=${ml.cursor}`
  const res = await fetch(`http://${m.axon!.ip}:${m.axon!.port}${target}`, { headers: btSign(me, { method: 'GET', target, body: new Uint8Array(), receiver: m.hotkey }), signal: AbortSignal.timeout(cfg.gateway.minerTimeoutMs) }).catch(() => null)
  if (!res?.ok) return false
  const { entries, next } = (await res.json()) as { entries: MinerLogEntry[]; next: number }
  ml.entries.push(...entries); ml.cursor = next
  minerLogs.set(m.hotkey, ml)
  return true
}

async function auditOne(g: Gateway, r: Receipt, ours: Receipt[]): Promise<'agree' | 'disagree' | 'missing' | 'unreachable'> {
  const target = `/v1/audit/${encodeURIComponent(r.request_id)}`
  const res = await fetch(g.url + target, { headers: btSign(me, { method: 'GET', target, body: new Uint8Array(), receiver: r.gateway_hotkey }) }).catch(() => null)
  if (res?.status === 404) return 'missing'
  if (!res?.ok) return 'unreachable'
  const a: any = await res.json()
  const v = await recheck(checker, ours, a.request_body, a.responses ?? {}, rs => weightsFor(g, rs), 'gateway')
  return v.verdict === 'agree' ? 'agree' : 'disagree'
}

/** The miners' own copies of requests they were sent and answers they gave (kept a few minutes). */
async function minerCopies(m: Neuron, ids: string[]): Promise<Record<string, { request: string; response: string }> | null> {
  const target = `/copies?ids=${ids.map(encodeURIComponent).join(',')}`
  const res = await fetch(`http://${m.axon!.ip}:${m.axon!.port}${target}`, { headers: btSign(me, { method: 'GET', target, body: new Uint8Array(), receiver: m.hotkey }), signal: AbortSignal.timeout(cfg.gateway.minerTimeoutMs) }).catch(() => null)
  if (!res?.ok) return null
  return ((await res.json()) as any).copies ?? {}
}

async function hiddenTest(m: Neuron): Promise<{ score: number; reason: string; reached: boolean }> {
  if (!checker.canary) return { score: 0, reason: 'this checker has no known-answer requests', reached: false }
  const canary = checker.canary(Math.floor(Math.random() * 2 ** 31)), request = canary.request
  const requestId = randomId('hid')
  myHiddenIds.add(requestId)
  const body = Buffer.from(JSON.stringify({ request_id: requestId, text: request.text }))
  try {
    const res = await fetch(`http://${m.axon!.ip}:${m.axon!.port}/extract`, { method: 'POST', body, headers: { ...btSign(me, { method: 'POST', target: '/extract', body, receiver: m.hotkey }), 'content-type': 'application/json' }, signal: AbortSignal.timeout(cfg.gateway.minerTimeoutMs) })
    const raw = Buffer.from(await res.arrayBuffer())
    if (!res.ok) return { score: 0, reason: `HTTP ${res.status} ${raw.toString('utf8').slice(0, 120)}`, reached: false }
    if (!verifySr25519(minerResponseMessage(requestId, sha256Hex(raw), me.address), res.headers.get(MINER_SIGNATURE_HEADER) ?? '', m.hotkey)) return { score: 0, reason: 'response not signed by miner', reached: false }
    const answer = JSON.parse(raw.toString('utf8'))
    // the right answer is known here, so a consistent but wrong answer also scores below 1
    const right = Math.max(0, Math.min(1, Number(canary.judge(answer)) || 0))
    if (right >= 1) return { score: 1, reason: 'matches the known answer', reached: true }
    if (!checker.checkAll) {
      const c = await checker.check(request, answer) // checkers may be async
      return c.pass ? { score: 0.5, reason: 'passes checks but differs from the known answer', reached: true } : { score: 0, reason: c.reason, reached: true }
    }
    return { score: Math.round(right * 1000) / 1000, reason: `${Math.round(right * 100)}% of the known answer`, reached: true }
  } catch (e: any) { return { score: 0, reason: e?.name === 'TimeoutError' ? 'timeout' : `unreachable: ${e?.cause?.code ?? e?.message}`, reached: false } }
}

/** Run every check on one gateway. Returns its status; `trusted` decides whether its receipts count. */
async function checkGateway(g: Gateway, miners: Neuron[], uidOf: Map<string, number>, epoch: number) {
  // who signs this gateway's receipts? (a claim from /v1/info; the chain decides whether to trust it)
  if (!g.hotkey) {
    const info: any = await fetch(`${g.url}/v1/info`).then(r => r.json()).catch(() => null)
    if (info?.gateway_hotkey) g.hotkey = info.gateway_hotkey
    if (typeof info?.audit_rate === 'number') g.auditRate = info.audit_rate
  }
  // tell the gateway we audit it, so it keeps sampled bodies until we've read them (then deletes them)
  if (g.hotkey && Date.now() - g.auditorAt > 10 * 60_000) {
    const target = '/v1/auditor'
    const ok = await fetch(g.url + target, { headers: btSign(me, { method: 'GET', target, body: new Uint8Array(), receiver: g.hotkey }) }).then(r => r.ok).catch(() => false)
    if (ok) g.auditorAt = Date.now()
  }
  const status: any = { url: g.url, hotkey: g.hotkey || null }
  if (!g.hotkey) return { ...status, trusted: false, reason: 'gateway unreachable' }
  const trust = await trustedServiceHotkey(api, netuid, g.hotkey)
  status.role = trust.role ?? null

  // 1. pull and verify receipts
  const res = await fetch(`${g.url}/v1/receipts?after=${g.cursor}`).catch(() => null)
  if (res?.ok) {
    const { receipts, next } = (await res.json()) as { receipts: Receipt[]; next: number }
    g.cursor = next
    for (const r of receipts) {
      const v = !trust.ok ? { ok: false, why: `signer not trusted on chain: ${trust.why}` }
        : r.gateway_hotkey !== g.hotkey ? { ok: false, why: 'signed by a different hotkey than this gateway' }
        : verifyReceipt(r, g.hotkey, thisChain)
      if (!v.ok || r.netuid !== netuid) { g.rejected++; log(`[${g.url}] rejected receipt ${r.request_id}: ${v.why ?? 'wrong netuid'}`); continue }
      const b = g.beacon.check({ tip: r.beacon_tip, index: r.beacon_index, value: r.beacon_value }, r.request_id)
      if (!b.ok) { g.rejected++; failAudit(g, r.request_id, b.why!); continue }
      if (r.canary_seed != null) {
        const bad = checkCanaryReceipt(r)
        if (bad) { g.rejected++; failAudit(g, r.request_id, bad); continue }
        g.canaries.push(r); g.canaries.splice(0, Math.max(0, g.canaries.length - 2000))
      }
      g.seenAt.set(r.request_id, g.seenAt.get(r.request_id) ?? Date.now())
      g.window.push(r); g.all.push(r)
      g.published.push({ request_id: r.request_id, miner_hotkey: r.miner_hotkey, request_sha256: r.request_sha256 })
    }
    g.window.splice(0, Math.max(0, g.window.length - WINDOW))
    g.all.splice(0, Math.max(0, g.all.length - 5 * WINDOW))
  }

  // 2. audit exactly the paid requests a later block's hash sampled (core/audit-sample.ts). Waits until
  //    the deciding block is final; checks first that the receipt didn't name a backdated block.
  const fail = (id: string, why: string) => failAudit(g, id, why)
  const byReq = new Map<string, Receipt[]>()
  for (const r of g.window) byReq.set(r.request_id, [...(byReq.get(r.request_id) ?? []), r])
  const final = (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber()
  for (const [id, rs] of byReq) {
    if (g.audited.has(id) || !(rs[0].paid || rs[0].canary_seed != null)) continue // customer-paid requests and canaries
    if ((g.seenAt.get(id) ?? 0) - Date.parse(rs[0].ts) > FRESH_MS) { g.audited.add(id); continue } // seen late: not ours to judge
    const block = rs[0].block
    if (!Number.isInteger(block) || rs.some(r => r.block !== block)) { g.audited.add(id); fail(id, 'receipts name no block or different blocks'); continue }
    if (block + timing.delayBlocks > final) continue // not decided yet
    g.audited.add(id)
    const when = checkReceiptBlock(await blockTime(block), rs[0].ts, timing)
    if (!when.ok) { fail(id, `receipt ${when.why}`); continue }
    if (!isSampled((await api.rpc.chain.getBlockHash(block + timing.delayBlocks)).toHex(), id, cfg.validator.sampleRate)) continue
    const verdict = await auditOne(g, rs[0], rs)
    if (verdict === 'unreachable') { g.audited.delete(id); continue } // try again next tick
    if (verdict === 'agree') log(`[${g.url}] audit ${id}: agree`)
    else fail(id, verdict === 'missing' ? 'sampled for audit but its bodies are gone' : 'bodies or verdicts differ from the receipts')
  }

  // 2b. every other request: re-check from the miners' own copies (not a sample; see core/recheck.ts)
  const byMinerIds = new Map<string, string[]>()
  const due: [string, Receipt[]][] = []
  for (const [id, rs] of byReq) {
    if (g.minerChecked.has(id)) continue
    if ((g.seenAt.get(id) ?? 0) - Date.parse(rs[0].ts) > FRESH_MS) { g.minerChecked.add(id); continue } // seen late
    const age = Date.now() - Date.parse(rs[0].ts)
    if (age < MINER_COPY_DELAY_MS || age > MINER_COPY_MAX_AGE_MS) continue // paid or not: refusing a good answer is a lie too
    due.push([id, rs])
    for (const x of rs) if (x.status === 'ok') byMinerIds.set(x.miner_hotkey, [...(byMinerIds.get(x.miner_hotkey) ?? []), id])
  }
  const copies = new Map<string, Record<string, { request: string; response: string }> | null>() // miner -> id -> copy; null = unreachable
  for (const [hk, ids] of byMinerIds) {
    const m = miners.find(n => n.hotkey === hk)
    if (!m?.axon) { copies.set(hk, null); continue }
    let got: Record<string, { request: string; response: string }> | null = {}
    for (let i = 0; i < ids.length && got; i += 50) { const part = await minerCopies(m, ids.slice(i, i + 50)); got = part ? Object.assign(got, part) : null }
    copies.set(hk, got)
  }
  for (const [id, rs] of due) {
    const okRs = rs.filter(x => x.status === 'ok')
    // credit needs evidence: a miner must be able to show the answer it is being paid for. One that can't
    // (or won't: a friend the gateway lies for keeps quiet) earns nothing from that receipt.
    const age = Date.now() - Date.parse(rs[0].ts)
    if (okRs.some(x => copies.get(x.miner_hotkey) === null) && age < MINER_COPY_MAX_AGE_MS - 60_000) continue // unreachable: try again later
    g.minerChecked.add(id)
    for (const x of okRs) {
      const c = copies.get(x.miner_hotkey)?.[id]
      if (!c || sha256Hex(c.response) !== x.response_sha256) {
        g.withheldCopies.add(`${id}:${x.miner_hotkey}`)
        if (x.paid) log(`[${g.url}] miner uid ${uidOf.get(x.miner_hotkey)} can't show its answer to ${id}: that receipt earns it nothing`)
      }
    }
    const req = okRs.map(x => copies.get(x.miner_hotkey)?.[id]?.request).find(b => typeof b === 'string' && sha256Hex(b) === rs[0].request_sha256)
    const responses = Object.fromEntries(okRs.map(x => [x.miner_hotkey, copies.get(x.miner_hotkey)?.[id]?.response]))
    const v = await recheck(checker, rs, req, responses, x => weightsFor(g, x), 'miners')
    if (v.verdict === 'incomplete') continue
    g.minerCheckedCount++
    if (v.verdict === 'disagree') fail(id, v.why)
  }

  // 3. withholding: calls each miner proves this gateway made vs receipts it published (with retries)
  const gaps: any[] = []
  for (const m of miners) {
    const ml = minerLogs.get(m.hotkey)
    if (!ml) continue
    const found = findGaps(ml.entries, g.published, m.hotkey, g.hotkey, Date.now(), WITHHOLD_GRACE_MS, myHiddenIds)
    let stillMissing = found.missing, retriedFound = 0
    if (found.missing.length) {
      const expectedSha = new Map(ml.entries.map(e => [e.request_id, e.request_sha256]))
      const fetchById = async (id: string) => ((await (await fetch(`${g.url}/v1/receipts?request_id=${encodeURIComponent(id)}`)).json()) as { receipts: Receipt[] }).receipts
      const r = await retryMissing(found.missing, m.hotkey, fetchById, rr => verifyReceipt(rr as Receipt, g.hotkey, thisChain).ok, expectedSha)
      for (const f of r.found) g.published.push(f)
      stillMissing = r.stillMissing; retriedFound = r.found.length
      log(`[${g.url}] gap: miner uid ${uidOf.get(m.hotkey)} answered ${found.minerCount} calls, ${found.gatewayCount} receipts; ${found.missing.length} missing -> ${retriedFound} found on retry, ${stillMissing.length} still missing`)
    }
    g.withholding.observe(epoch, m.hotkey, stillMissing)
    if (found.forged) log(`[${g.url}] miner uid ${uidOf.get(m.hotkey)} log has ${found.forged} entries without a valid gateway signature (ignored)`)
    gaps.push({ uid: uidOf.get(m.hotkey), minerCount: found.minerCount, gatewayCount: found.gatewayCount, missing: found.missing, retriedFound, stillMissing, forged: found.forged })
  }
  const withholding = g.withholding.verdict(epoch)

  // 4. assignment: did every request go to exactly its assigned miners? (its own receipts say)
  const eligible = new Map(miners.map(m => [m.hotkey, firstSeen.get(m.hotkey)!]))
  // (receipts in g.all passed the beacon check above, so the value is the one the chain of reveals fixed)
  const assignment = findAssignmentGaps(g.all, eligible, DEFAULT_COVERAGE_POLICY.graceMs, r => (r.content_sha256 && r.beacon_value ? assignmentSeed(r.content_sha256, r.beacon_value) : undefined))
  const beaconGaps = g.beacon.gaps(), beaconDropped = g.beacon.abandoned()
  // and over many requests, is each miner picked about as often as chance says? (catches reordering in-flight
  // requests between beacon values, and self-paid payloads crafted toward a miner)
  const skew = skewedShares(assignmentShares(g.all, eligible, DEFAULT_COVERAGE_POLICY.graceMs))
  // and for consecutive requests: would swapping their two beacon values change a miner's picks? (it should,
  // in that miner's favour, about half the time)
  const ordered = orderedPairs(pairTally(g.all, eligible, DEFAULT_COVERAGE_POLICY.graceMs))
  const kChanges = fanoutChanges(g.all)
  g.coverage.observe(epoch, assignment.missing)
  g.steered.observe(epoch, assignment.extra)
  const coverage = g.coverage.verdict(epoch), steered = g.steered.verdict(epoch)
  for (const [hk, ids] of assignment.missing) log(`[${g.url}] coverage: miner uid ${uidOf.get(hk)} left out of ${ids.length} request(s) it was assigned`)
  for (const [hk, ids] of assignment.extra) log(`[${g.url}] steering: miner uid ${uidOf.get(hk)} sent ${ids.length} request(s) it wasn't assigned`)

  // 5. failure receipts ("timeout", "error") count against a miner only if corroborated (see core/failures.ts)
  const judged = judgeFailures(g.window, hk => ({
    logIds: logReadable.has(hk) ? new Set((minerLogs.get(hk)?.entries ?? []).filter(e => e.caller === g.hotkey).map(e => e.request_id)) : undefined,
    observations: observations.get(hk) ?? [],
  }), Date.now())
  g.phantom.observe(epoch, judged.phantom)
  const phantom = g.phantom.verdict(epoch)
  for (const [hk, ids] of judged.phantom) log(`[${g.url}] phantom failures: ${ids.length} receipt(s) claim miner uid ${uidOf.get(hk)} failed calls it never received, while it answered our own tests`)
  g.scoring = g.window.filter(r => !judged.excluded.has(`${r.request_id}:${r.miner_hotkey}`) && !g.withheldCopies.has(`${r.request_id}:${r.miner_hotkey}`))

  // 6. what its receipts say about each miner vs what our own hidden tests saw
  const mismatches = crossCheck(means(tallyReceipts(g.scoring, paymentWeights)), groundTruth(), cfg.validator.crossCheckTolerance ?? 0.5)

  const problems = [
    !trust.ok && `not allowed to run a service on chain (${trust.why})`,
    g.auditRate !== null && g.auditRate < cfg.validator.sampleRate && `keeps bodies for only ${g.auditRate * 100}% of requests, below the ${cfg.validator.sampleRate * 100}% this validator audits`,
    g.disagreements > 0 && `${g.disagreements} failed audit(s): ${[...new Set(g.auditFailures.map(f => f.why))].join(', ')}`,
    mismatches.length > 0 && `receipts contradict hidden tests for ${mismatches.length} miner(s)`,
  ].filter(Boolean) as string[]
  // misbehaviour the gateway's own signed receipts (or the miners' signed logs) prove: held for at least an
  // hour after it was last seen, so a gateway isn't forgiven as soon as the evidence leaves the window
  // (10 epochs is ~27 s on the fast local chain). Failed audits above are already permanent.
  const proven = ([
    ['withholding', withholding.distrust && `withholding: ${withholding.reason}`],
    ['starving', coverage.distrust && `starving miners: ${coverage.reason}`],
    ['skew', skew.length > 0 && `picks miners at rates chance doesn't explain: ${skew.map(s => `uid ${uidOf.get(s.miner)} got ${s.assigned} of ~${s.expected} expected (z ${s.z})`).join(', ')}`],
    ['pairs', ordered.length > 0 && `orders its requests ${ordered.map(o => `${o.against ? 'against' : 'for'} uid ${uidOf.get(o.miner)}: in ${o.against ? o.fewer : o.discordant - o.fewer} of ${o.discordant} pairs where swapping two beacon values mattered (p ${o.p.toExponential(1)})`).join(', ')}`],
    ['beacon-gaps', beaconGaps >= MAX_BEACON_GAPS && `skipped ${beaconGaps} beacon values (each skip throws away a miner assignment it didn't like)`],
    ['beacon-dropped', beaconDropped > MAX_FANOUT_CHANGES && `started ${beaconDropped} new beacon chains before the old ones ran out`],
    ['fanout', kChanges > MAX_FANOUT_CHANGES && `changes how many miners get each request (${kChanges} times in its last ${g.all.length} receipts)`],
    ['steering', steered.distrust && `sends miners work they weren't assigned (${steered.starved.reduce((a, s) => Math.max(a, s.requests), 0)} requests)`],
    ['phantom', phantom.distrust && `claims miners failed calls they never received (${phantom.starved.reduce((a, s) => Math.max(a, s.requests), 0)} receipts)`],
  ] as [string, string | false][]).filter((x): x is [string, string] => !!x[1])
  const holdMs = (cfg.validator.distrustHoldSec ?? 3600) * 1000
  for (const [kind, text] of proven) g.held.set(kind, { text, until: Date.now() + holdMs })
  for (const [kind, h] of g.held) {
    if (h.until < Date.now()) { g.held.delete(kind); continue }
    problems.push(proven.some(([k]) => k === kind) ? h.text : `${h.text} (seen in the last ${Math.round(holdMs / 60_000)} min)`)
  }
  if (problems.length) log(`[${g.url}] DISTRUSTED: ${problems.join('; ')}`)
  return {
    ...status, trusted: problems.length === 0, reason: problems.join('; ') || 'all checks passed',
    gatewayDisagreements: g.disagreements, auditFailures: g.auditFailures, auditRate: g.auditRate, crossCheckMismatches: mismatches, rejectedReceipts: g.rejected,
    verifiedReceipts: g.window.length, receiptIds: [...new Set(g.window.map(r => r.request_id))],
    withholding: gaps, withholdingVerdict: withholding, coverage: coverage, steered, fanout: g.all.at(-1)?.fanout ?? null, fanoutChanges: kChanges, minerChecked: g.minerCheckedCount, withheldCopies: g.window.filter(r => r.paid && g.withheldCopies.has(`${r.request_id}:${r.miner_hotkey}`)).length, mystery: { ...g.mystery, meanTruth: g.mystery.answered ? Math.round((g.mystery.truthSum / g.mystery.answered) * 1000) / 1000 : null }, beaconGaps, beaconDropped, assignmentSkew: skew, orderedPairs: ordered, canaries: new Set(g.canaries.map(c => c.request_id)).size,
    reliability: Object.fromEntries(miners.map(m => [uidOf.get(m.hotkey), Math.round(reliabilityAt(g.canaries, m.hotkey, Date.now()) * 1000) / 1000])), phantom, failureReceiptsCounted: judged.counted, failureReceiptsExcluded: judged.excluded.size,
  }
}

async function tick() {
  const [subnetOwner, neurons] = await Promise.all([ownerHotkey(api, netuid), metagraph(api, netuid)])
  const uidOf = new Map(neurons.map(n => [n.hotkey, n.uid]))
  const gatewayKeys = new Set(gateways.map(g => g.hotkey).filter(Boolean))
  const allowMiners = new Set(cfg.minerAllowlist)
  const miners = neurons.filter(n => n.axon && n.hotkey !== subnetOwner && n.hotkey !== me.address && !gatewayKeys.has(n.hotkey) && (allowMiners.size === 0 || allowMiners.has(n.hotkey)))
  for (const m of miners) if (!firstSeen.has(m.hotkey)) firstSeen.set(m.hotkey, Date.now())

  // hidden tests (gateway-independent), then each miner's own log once per tick
  for (const m of miners) {
    const h = await hiddenTest(m)
    const t = hidden.get(m.hotkey) ?? { sum: 0, n: 0 }
    hidden.set(m.hotkey, { sum: t.sum + h.score, n: t.n + 1 })
    observations.set(m.hotkey, [...(observations.get(m.hotkey) ?? []), { at: Date.now(), ok: h.reached }].slice(-300))
    log(`hidden test uid ${m.uid}: ${h.score} (${h.reason})`)
  }
  logReadable.clear()
  for (const m of miners) if (await pullMinerLog(m)) logReadable.add(m.hotkey)

  // mystery shopping: known-answer requests bought from each gateway like any customer (core/mystery.ts)
  for (const g of gateways) {
    const key = cfg.validator.mystery?.keys?.[g.url]
    if (!key || !g.hotkey || !checker.canary) continue
    // pay with prepaid tokens when the gateway sells them. Buy them on a tick we don't spend, in batches of a
    // random size, and spend at random intervals around everySec, so the gateway can't pair a purchase with
    // the requests it pays for by timing.
    const every = cfg.validator.mystery!.everySec * 1000
    const restock = async () => {
      try { g.tokens.push(...await buyTokens(g.url, key, 8 + Math.floor(Math.random() * 9))); g.tokensOk = true }
      catch (e: any) { if (/HTTP 404/.test(e.message)) g.tokensOk = false; else log(`[${g.url}] tokens not bought yet: ${e.message.slice(0, 120)}`) }
    }
    if (Date.now() < g.mystery.lastAt) { // not time to shop: maybe restock, never in the same tick as a purchase
      if (g.tokens.length < 3 && g.tokensOk !== false && Math.random() < 0.3) await restock()
      continue
    }
    if (!g.tokens.length && g.tokensOk !== false) { await restock(); g.mystery.lastAt = Date.now() + every * Math.random(); continue } // spend on a later tick
    g.mystery.lastAt = Date.now() + every * (0.5 + Math.random()) // next purchase at a random time, 0.5x to 1.5x everySec
    const canary = checker.canary(Math.floor(Math.random() * 2 ** 31))
    const token = g.tokens.shift()
    const res = await fetch(`${g.url}/v1/extract`, { method: 'POST', headers: { authorization: token ? token.header : `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(canary.request), signal: AbortSignal.timeout(3 * cfg.gateway.minerTimeoutMs) })
      .then(async r => ({ status: r.status, body: await r.json() })).catch(() => null)
    if (token && res?.status === 502) g.tokens.push(token) // no passing answer: the token wasn't used up
    if (!res || res.status === 402 || res.status === 401) { log(`[${g.url}] mystery request not bought (${res ? `HTTP ${res.status}` : 'unreachable'})`); continue }
    g.mystery.sent++
    if (token) g.mystery.withTokens++
    const m = await judgeMystery(checker, canary, res, g.hotkey, thisChain)
    if (m.miner !== undefined && m.truth !== undefined) {
      g.mystery.answered++; g.mystery.truthSum += m.truth
      const t = shopped.get(m.miner) ?? { sum: 0, n: 0 }
      shopped.set(m.miner, { sum: t.sum + m.truth, n: t.n + 1 })
    }
    log(`[${g.url}] mystery request: ${m.miner ? `answered by uid ${uidOf.get(m.miner)}, ${Math.round((m.truth ?? 0) * 100)}% right` : 'no passing answer'}${m.problem ? `; ${m.problem}` : ''}`)
    if (m.problem) failAudit(g, res.body?.request_id ?? 'mystery', `on our own known-answer request it ${m.problem}`)
  }

  const epoch = Math.floor((await bestBlock(api)) / (Number((await st(api).tempo(netuid)).toString()) + 1))
  const results: any[] = []
  for (const g of gateways) results.push(await checkGateway(g, miners, uidOf, epoch))

  // weights: only from verified, paid receipts of TRUSTED gateways, weighted by how the customer paid
  const trustedReceipts = gateways.filter((_, i) => results[i].trusted).flatMap(g => g.scoring)
  const exclude = new Set([subnetOwner, me.address, ...gatewayKeys])
  const { uids, weights, means: receiptMeans } = weightsFromReceipts(trustedReceipts, uidOf, exclude, paymentWeights)
  const scores = Object.fromEntries([...receiptMeans].filter(([hk]) => uidOf.has(hk)).map(([hk, s]) => [uidOf.get(hk), Number(s.toFixed(4))]))
  const primary = results[0]
  // top-level fields describe the first (usually local) gateway; `gateways` has every one
  const status: any = {
    at: new Date().toISOString(), netuid, validator: me.address, paymentWeights,
    trustGateway: primary.trusted, gatewayDisagreements: primary.gatewayDisagreements, crossCheckMismatches: primary.crossCheckMismatches,
    withholding: primary.withholding, withholdingVerdict: primary.withholdingVerdict, coverage: primary.coverage,
    rejectedReceipts: primary.rejectedReceipts, verifiedReceipts: primary.verifiedReceipts, receiptIds: primary.receiptIds,
    gateways: results, trustedGateways: results.filter(r => r.trusted).map(r => r.url),
    scores, hidden: Object.fromEntries([...hidden].map(([hk, t]) => [uidOf.get(hk), Number((t.sum / t.n).toFixed(4))])), weights: { uids, weights },
  }
  if (!results.some(r => r.trusted)) {
    status.set = `not set: no gateway trusted (${results.map(r => `${r.url}: ${r.reason}`).join(' | ')})`
    log(status.set)
  } else if (!uids.length) {
    status.set = 'not set: no verified paid receipts yet'
  } else {
    const myUid = uidOf.get(me.address)
    const q = st(api)
    const [lastUpdate, limit, cr, vkey, block] = await Promise.all([q.lastUpdate(netuid), q.weightsSetRateLimit(netuid), q.commitRevealWeightsEnabled(netuid), q.weightsVersionKey(netuid), bestBlock(api)])
    const lu = Number(((lastUpdate.toJSON() as number[]) ?? [])[myUid ?? -1] ?? 0)
    const wait = lu + Number(limit.toString()) - block
    if (myUid === undefined) status.set = 'validator not registered'
    else if (wait > 0) status.set = `rate limited: ${wait} blocks to go`
    else if (cr.isTrue) {
      const r = setWithPython(uids, weights)
      status.set = r.text
      // the SDK reports the block and "block-index" of its commit; read the tx hash while the block is fresh
      if (r.blockHash && r.extrinsicId) {
        const idx = Number(r.extrinsicId.split('-')[1])
        const body = await api.rpc.chain.getBlock(r.blockHash).catch(() => null)
        const num = body ? body.block.header.number.toNumber() : Number(r.extrinsicId.split('-')[0])
        lastWeightsTx = { block: num, blockHash: r.blockHash, txHash: body?.block.extrinsics[idx]?.hash.toHex() ?? null, call: 'commit_timelocked_weights' }
      }
    } else {
      const xt = stx(api).setWeights(netuid, uids, weights, vkey)
      const res = await send(api, xt, me, 'setWeights')
      const num = (await api.rpc.chain.getHeader(res.blockHash)).number.toNumber()
      lastWeightsTx = { block: num, blockHash: res.blockHash, txHash: xt.hash.toHex(), call: 'set_weights' }
      status.set = `set at block ~${block}`
      status.onChain = (await q.weights(netuid, myUid)).toJSON()
    }
    log(`scores ${JSON.stringify(scores)} from ${status.trustedGateways.length}/${gateways.length} trusted gateway(s) -> weights ${JSON.stringify(status.weights)} (${status.set})`)
  }
  status.weightsTx = lastWeightsTx // the last weights transaction this validator sent (shown with a "View on chain" link)
  writeFileSync(join(fluxHome(), 'validator-status.json'), JSON.stringify(status, null, 2))
}

/** Commit-reveal path: the chain needs a timelock-encrypted commit, which the official Python SDK builds. */
function setWithPython(uids: number[], weights: number[]): { text: string; blockHash?: string; extrinsicId?: string } {
  const py = process.env.FLUX_PYTHON ?? '.venv/bin/python'
  const r = spawnSync(py, ['-I', 'python/set_weights.py', cfg.ws, String(netuid), JSON.stringify(Object.fromEntries(uids.map((u, i) => [u, weights[i] / 65535])))], { encoding: 'utf8', env: { ...process.env, FLUX_VALIDATOR_URI: cfg.keys.validatorHot } })
  if (r.status !== 0) return { text: `python commit failed: ${(r.stderr || r.error?.message || '').trim().slice(0, 200)}` }
  const out = r.stdout.trim()
  return { text: `committed via Python SDK (commit-reveal on): ${out.slice(0, 120)}`, blockHash: /block_hash=(0x[0-9a-f]{64})/i.exec(out)?.[1], extrinsicId: /extrinsic_id=(\d+-\d+)/.exec(out)?.[1] }
}

log(`validator ${me.address} on netuid ${netuid}; scoring from ${gateways.length} gateway(s): ${gatewayUrls.join(', ')}; payment weights ${JSON.stringify(paymentWeights)}`)
for (;;) {
  await tick().catch(e => log('tick failed:', e.message))
  await new Promise(r => setTimeout(r, cfg.validator.intervalSec * 1000))
}
