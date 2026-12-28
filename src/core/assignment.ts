// Verifiable miner sampling. On a large subnet a gateway can't send every request to every miner, so it
// sends each request to k miners. Which k is not the gateway's choice: they are the k eligible miners
// with the lowest H(seed, hotkey), where
//     seed = H(content_sha256, beacon value revealed for this request)
// content_sha256 is the hash of the customer's own payload (the gateway can't change it without failing
// a sampled audit). The beacon value comes from a hash chain the gateway committed to in advance
// (core/beacon.ts): the customer can't predict it, and the gateway can't pick it. Anyone holding the
// receipts can recompute the assignment, so leaving a miner out, or sending its work to a friend, shows
// in the gateway's own signed receipts. With k >= the number of miners this is "every request to every miner".
import { createHash } from 'node:crypto'
import { canonicalJson } from './crypto.ts'
import type { Receipt } from './receipts.ts'

const h = (s: string) => createHash('sha256').update(s).digest('hex')

/** The hash customers can compute themselves: sha256 of the canonical JSON of what they sent. */
export const contentSha256 = (request: unknown) => h(canonicalJson(request))

export const assignmentSeed = (contentSha: string, beaconValue: string) => h(`flux-assign/2:${contentSha}:${beaconValue}`)

/** The k miners a request must go to, from a pool of eligible hotkeys. k <= 0 means all of them. */
export function assignMiners(seed: string, pool: Iterable<string>, k: number): string[] {
  const ranked = [...new Set(pool)].map(hk => ({ hk, r: h(`${seed}:${hk}`) })).sort((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : 0)).map(x => x.hk)
  return k > 0 ? ranked.slice(0, k) : ranked
}

type ReceiptRef = Pick<Receipt, 'request_id' | 'miner_hotkey' | 'ts'> & Partial<Pick<Receipt, 'content_sha256' | 'beacon_value' | 'fanout'>>

export interface AssignmentGaps {
  /** miner -> requests it was assigned but not sent (starvation). */
  missing: Map<string, string[]>
  /** miner -> requests it was sent but not assigned (work steered to it). */
  extra: Map<string, string[]>
}

/**
 * Compare each request's called miners (its receipts) with its assignment. The pool for a request is the
 * miners this verifier saw eligible at that time, plus the ones the gateway called (it may know a miner a
 * moment earlier). k is the request's own signed `fanout` (missing = 0 = all). `seedOf` gives a request's
 * seed, or undefined if it can't be trusted (that request is skipped).
 */
export function findAssignmentGaps(receipts: Iterable<ReceiptRef>, eligible: Map<string, number>, graceMs: number, seedOf: (r: ReceiptRef) => string | undefined): AssignmentGaps {
  const byRequest = new Map<string, { first: ReceiptRef; ts: number; called: Set<string> }>()
  for (const r of receipts) {
    const e = byRequest.get(r.request_id) ?? { first: r, ts: Date.parse(r.ts), called: new Set<string>() }
    e.called.add(r.miner_hotkey)
    byRequest.set(r.request_id, e)
  }
  const missing = new Map<string, string[]>(), extra = new Map<string, string[]>()
  const add = (m: Map<string, string[]>, hk: string, id: string) => m.set(hk, [...(m.get(hk) ?? []), id])
  for (const [id, req] of byRequest) {
    const pool = new Set(req.called)
    for (const [hk, seen] of eligible) if (req.ts >= seen + graceMs) pool.add(hk)
    const k = req.first.fanout ?? 0
    if (k > 0 && k < pool.size) {
      const seed = seedOf(req.first)
      if (seed === undefined) continue
      const assigned = new Set(assignMiners(seed, pool, k))
      for (const hk of assigned) if (!req.called.has(hk)) add(missing, hk, id)
      for (const hk of req.called) if (!assigned.has(hk)) add(extra, hk, id)
    } else {
      for (const hk of pool) if (!req.called.has(hk)) add(missing, hk, id)
    }
  }
  return { missing, extra }
}

/**
 * How often the fanout changes from one request to the next (in publication order). A smaller k only
 * drops the lowest-ranked miners, so a gateway that picks k per request could still trim miners it
 * dislikes. One change is a config change; many is steering.
 */
export function fanoutChanges(receipts: Iterable<Pick<Receipt, 'request_id'> & Partial<Pick<Receipt, 'fanout'>>>): number {
  let changes = 0, last: number | undefined, lastId: string | undefined
  for (const r of receipts) {
    const k = r.fanout ?? 0
    if (last !== undefined && k !== last) changes++
    if (r.request_id !== lastId || k !== last) { last = k; lastId = r.request_id }
  }
  return changes
}

export interface AssignmentShare { assigned: number; expected: number; variance: number }

/**
 * How often each miner was sent requests versus how often a fair assignment would pick it (k of the pool,
 * each request). Every assignment can look valid on its own and the shares still be skewed: a gateway that
 * decides which in-flight request gets which beacon value, or crafts self-paid payloads toward a miner,
 * shifts how often a miner is picked. Only requests with 0 < k < pool size count.
 */
export function assignmentShares(receipts: Iterable<ReceiptRef>, eligible: Map<string, number>, graceMs: number): Map<string, AssignmentShare> {
  const byRequest = new Map<string, { k: number; ts: number; called: Set<string> }>()
  for (const r of receipts) {
    const e = byRequest.get(r.request_id) ?? { k: r.fanout ?? 0, ts: Date.parse(r.ts), called: new Set<string>() }
    e.called.add(r.miner_hotkey)
    byRequest.set(r.request_id, e)
  }
  const shares = new Map<string, AssignmentShare>()
  for (const req of byRequest.values()) {
    const pool = new Set(req.called)
    for (const [hk, seen] of eligible) if (req.ts >= seen + graceMs) pool.add(hk)
    if (!(req.k > 0 && req.k < pool.size)) continue
    const p = req.k / pool.size
    for (const hk of pool) {
      const s = shares.get(hk) ?? { assigned: 0, expected: 0, variance: 0 }
      s.assigned += req.called.has(hk) ? 1 : 0; s.expected += p; s.variance += p * (1 - p)
      shares.set(hk, s)
    }
  }
  return shares
}

/** Miners picked far more or far less often than chance allows (|z| >= zLimit, with enough requests to tell). */
export function skewedShares(shares: Map<string, AssignmentShare>, zLimit = 4.5, minExpected = 30): { miner: string; assigned: number; expected: number; z: number }[] {
  const out: { miner: string; assigned: number; expected: number; z: number }[] = []
  for (const [miner, s] of shares) {
    if (s.expected < minExpected || s.variance <= 0) continue
    const z = (s.assigned - s.expected) / Math.sqrt(s.variance)
    if (Math.abs(z) >= zLimit) out.push({ miner, assigned: s.assigned, expected: Math.round(s.expected * 10) / 10, z: Math.round(z * 10) / 10 })
  }
  return out
}

// ---- the pair test: did the gateway choose which of two requests got which beacon value? ----
// For two requests with consecutive beacon indices, swap their values and ask, for each miner, whether the
// swap would change how many of the two requests that miner gets. Among pairs where it would ("discordant"),
// an honest gateway's actual choice gives the miner fewer about half the time; a gateway that orders its
// in-flight requests against (or for) a miner chooses the same way nearly every time. Much stronger than
// the share test: a dozen or two discordant pairs, instead of hundreds of requests.
type BeaconRef = ReceiptRef & Partial<Pick<Receipt, 'beacon_tip' | 'beacon_index'>>
export interface PairTally { discordant: number; fewer: number }

export function pairTally(receipts: Iterable<BeaconRef>, eligible: Map<string, number>, graceMs: number): { even: Map<string, PairTally>; odd: Map<string, PairTally> } {
  const reqs = new Map<string, { content: string; value: string; k: number; ts: number; called: Set<string> }>()
  for (const r of receipts) {
    if (!r.beacon_tip || !r.beacon_index || !r.beacon_value || !r.content_sha256) continue
    const key = `${r.beacon_tip}:${r.beacon_index}`
    const e = reqs.get(key) ?? { content: r.content_sha256, value: r.beacon_value, k: r.fanout ?? 0, ts: Date.parse(r.ts), called: new Set<string>() }
    e.called.add(r.miner_hotkey)
    reqs.set(key, e)
  }
  const poolOf = (q: { ts: number; called: Set<string> }) => { const p = new Set(q.called); for (const [hk, seen] of eligible) if (q.ts >= seen + graceMs) p.add(hk); return p }
  const out = { even: new Map<string, PairTally>(), odd: new Map<string, PairTally>() }
  for (const [key, a] of reqs) {
    const [tip, idx] = [key.slice(0, key.lastIndexOf(':')), Number(key.slice(key.lastIndexOf(':') + 1))]
    const b = reqs.get(`${tip}:${idx + 1}`)
    if (!b || !(a.k > 0) || a.k !== b.k) continue
    const pa = poolOf(a), pb = poolOf(b)
    if (a.k >= pa.size || a.k >= pb.size) continue
    const pick = (c: string, v: string, pool: Set<string>) => new Set(assignMiners(assignmentSeed(c, v), pool, a.k))
    const act = [pick(a.content, a.value, pa), pick(b.content, b.value, pb)], sw = [pick(a.content, b.value, pa), pick(b.content, a.value, pb)]
    const tally = idx % 2 === 0 ? out.even : out.odd
    for (const hk of new Set([...pa, ...pb])) {
      const n = (s: Set<string>[]) => s.filter(x => x.has(hk)).length
      if (n(act) === n(sw)) continue
      const t = tally.get(hk) ?? { discordant: 0, fewer: 0 }
      t.discordant++; if (n(act) < n(sw)) t.fewer++
      tally.set(hk, t)
    }
  }
  return out
}

/** Two-sided binomial test of `fewer` out of `discordant` against a fair coin. */
export function binomialTwoSided(k: number, n: number): number {
  const lc = (a: number) => { let s = 0; for (let i = 2; i <= a; i++) s += Math.log(i); return s }
  const m = Math.min(k, n - k)
  let tail = 0
  for (let i = 0; i <= m; i++) tail += Math.exp(lc(n) - lc(i) - lc(n - i) - n * Math.log(2))
  return Math.min(1, 2 * tail)
}

/** Miners whose paired requests were ordered one way far too often (p < pLimit, with enough pairs to tell). */
export function orderedPairs(t: { even: Map<string, PairTally>; odd: Map<string, PairTally> }, pLimit = 1e-5, minDiscordant = 12): { miner: string; against: boolean; fewer: number; discordant: number; p: number }[] {
  const out: { miner: string; against: boolean; fewer: number; discordant: number; p: number }[] = []
  for (const m of [t.even, t.odd]) for (const [miner, x] of m) {
    if (x.discordant < minDiscordant) continue
    const p = binomialTwoSided(x.fewer, x.discordant)
    if (p < pLimit && !out.some(o => o.miner === miner)) out.push({ miner, against: x.fewer * 2 < x.discordant ? false : true, fewer: x.fewer, discordant: x.discordant, p })
  }
  return out
}
