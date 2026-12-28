// Which requests keep their raw bodies for audit. Only a sample is kept; the rest are deleted as soon as
// the sample is decided (seconds, not an hour). The sample is decided by the hash of a block that does
// not exist yet when the gateway signs its receipts: receipt.block + delayBlocks. So the gateway can't
// know which requests will be audited and can't behave well only on those.
//
// `block` is the best block when the request arrived (before the miners are called: it also seeds which
// miners get the request, see core/assignment.ts). The gateway signs it, so it could backdate it to an older block whose deciding hash it
// already knows. Validators stop that by checking the block's on-chain timestamp against the receipt's
// `ts`: it must be at most `toleranceMs` older. delayBlocks × block time is longer than that tolerance,
// so a block the gateway may legally name is always one whose deciding block is still in the future.
//
// Validators recompute the same selection and audit exactly the sample; a sampled request whose bodies
// are gone counts as a failed audit. The gateway publishes its rate; a validator distrusts a gateway
// whose rate is below its own (a lower rate keeps a subset of a higher one with the same seed).
import { createHash } from 'node:crypto'
import type { DB } from './db.ts'

export interface AuditTiming {
  /** The deciding block is receipt.block + delayBlocks. */
  delayBlocks: number
  /** How much older than the receipt's ts the named block may be. */
  toleranceMs: number
  /** How much newer (clock skew between the gateway and the chain). */
  skewMs: number
  /** Miner assignment seeds come from the first block of windows this long (core/assignment.ts); longer than tolerance + skew. */
  seedWindowBlocks: number
}

/** Local fast blocks are 0.25 s: 60 blocks = 15 s > 10 s tolerance. Testnet/mainnet blocks are 12 s: 3 blocks = 36 s > 20 s. */
export function auditTiming(network: string): AuditTiming {
  return network === 'local' ? { delayBlocks: 60, toleranceMs: 10_000, skewMs: 3_000, seedWindowBlocks: 64 } : { delayBlocks: 3, toleranceMs: 20_000, skewMs: 5_000, seedWindowBlocks: 3 }
}

/** Deterministic: the same block hash, request id and rate always give the same answer. */
export function isSampled(decisionBlockHash: string, requestId: string, rate: number): boolean {
  if (rate >= 1) return true
  if (rate <= 0) return false
  const h = createHash('sha256').update(`flux-audit/1:${decisionBlockHash}:${requestId}`).digest()
  return h.readUInt32BE(0) / 0x1_0000_0000 < rate
}

/** Validator side: is the block a receipt names consistent with the receipt's own time? */
export function checkReceiptBlock(blockTimeMs: number, receiptTs: string, t: AuditTiming): { ok: boolean; why?: string } {
  const ts = Date.parse(receiptTs)
  if (!Number.isFinite(ts)) return { ok: false, why: 'receipt ts is not a date' }
  if (blockTimeMs < ts - t.toleranceMs) return { ok: false, why: `names a block ${Math.round((ts - blockTimeMs) / 1000)} s older than the receipt (backdated: its audit sample was already known)` }
  if (blockTimeMs > ts + t.skewMs) return { ok: false, why: `names a block ${Math.round((blockTimeMs - ts) / 1000)} s newer than the receipt` }
  return { ok: true }
}

/**
 * Gateway side: decide every pending request whose deciding block is now final. Bodies of requests
 * that weren't sampled are deleted. Returns how many were kept and deleted.
 */
export async function decidePendingAudits(db: DB, finalizedBlock: number, blockHash: (n: number) => Promise<string>, rate: number, delayBlocks: number): Promise<{ kept: number; deleted: number }> {
  const due = db.prepare('SELECT request_id, block FROM audit_pending WHERE block + ? <= ?').all(delayBlocks, finalizedBlock) as { request_id: string; block: number }[]
  let kept = 0, deleted = 0
  for (const p of due) {
    const sampled = isSampled(await blockHash(p.block + delayBlocks), p.request_id, rate)
    if (sampled) kept++
    else { db.prepare('DELETE FROM audit WHERE request_id = ?').run(p.request_id); deleted++ }
    db.prepare('DELETE FROM audit_pending WHERE request_id = ?').run(p.request_id)
  }
  return { kept, deleted }
}
