// Verifiable miner sampling. On a large subnet a gateway can't send every request to every miner, so it
// sends each request to k miners. Which k is not the gateway's choice: they are the k eligible miners
// with the lowest H(seed, hotkey), where
//     seed = H(content_sha256, hash of the first block of the window holding receipt.block)
// content_sha256 is the hash of the customer's own payload (the gateway can't change it without failing
// a sampled audit), and the window block hash comes from the chain. Anyone holding the receipts can
// recompute the assignment, so leaving a miner out, or sending its work to a friend, shows in the
// gateway's own signed receipts. With k >= the number of miners this is "every request to every miner".
//
// Why a window: the gateway signs `block` and may name any block within the clock tolerance
// (core/audit-sample.ts). Each window is longer than that tolerance, so the gateway can pick between at
// most two seeds, not one per recent block, which leaves it almost no room to steer the assignment.
import { createHash } from 'node:crypto'
import { canonicalJson } from './crypto.ts'
import type { Receipt } from './receipts.ts'

const h = (s: string) => createHash('sha256').update(s).digest('hex')

/** The hash customers can compute themselves: sha256 of the canonical JSON of what they sent. */
export const contentSha256 = (request: unknown) => h(canonicalJson(request))

/** The block whose hash seeds the assignment for a receipt naming `block`. */
export const seedBlockOf = (block: number, windowBlocks: number) => block - (block % windowBlocks)

export const assignmentSeed = (contentSha: string, seedBlockHash: string) => h(`flux-assign/1:${contentSha}:${seedBlockHash}`)

/** The k miners a request must go to, from a pool of eligible hotkeys. k <= 0 means all of them. */
export function assignMiners(seed: string, pool: Iterable<string>, k: number): string[] {
  const ranked = [...new Set(pool)].map(hk => ({ hk, r: h(`${seed}:${hk}`) })).sort((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : 0)).map(x => x.hk)
  return k > 0 ? ranked.slice(0, k) : ranked
}

type ReceiptRef = Pick<Receipt, 'request_id' | 'miner_hotkey' | 'ts'> & Partial<Pick<Receipt, 'content_sha256' | 'block' | 'fanout'>>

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
 * seed, or undefined if its block hash isn't known yet (that request is skipped this time).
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
