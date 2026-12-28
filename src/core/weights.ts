// Weights come ONLY from verified receipts. The validator's own audits and hidden tests never add
// to a miner's score: they are gates that decide whether the gateway's receipts are trusted at all.
import type { Receipt, PaymentKind } from './receipts.ts'

/** How much one paid request counts, by how it was paid. Gamma burns real value, so it always counts;
 *  a transfer goes to the operator, so self-paid traffic is nearly free and counts only if allowed. */
export type PaymentWeights = Record<Exclude<PaymentKind, 'none'>, number>
export const LOCAL_PAYMENT_WEIGHTS: PaymentWeights = { gamma: 1, transfer: 1 }
export const STRICT_PAYMENT_WEIGHTS: PaymentWeights = { gamma: 1, transfer: 0 }
/** Configured weights, else: transfers count on the local chain only (strict on any real network). */
export const paymentWeightsFor = (network: string, configured?: PaymentWeights): PaymentWeights =>
  configured ?? (network === 'local' ? LOCAL_PAYMENT_WEIGHTS : STRICT_PAYMENT_WEIGHTS)

export interface ScoreTally { sum: number; n: number }

/**
 * Per-miner tally of receipt scores, counting only paid requests (a failed answer counts as 0).
 * Requests where no answer passed are unpaid and ignored: bad input, or traffic sent to make
 * competitors look bad, can't be told apart from bad miners there. Fake traffic that does
 * count has to be paid for in test TAO.
 */
export function tallyReceipts(receipts: Receipt[], paymentWeights: PaymentWeights = LOCAL_PAYMENT_WEIGHTS): Map<string, ScoreTally> {
  const t = new Map<string, ScoreTally>()
  for (const r of receipts) {
    if (!r.paid) continue
    const w = r.payment === 'none' ? 0 : (paymentWeights[r.payment ?? 'transfer'] ?? 0)
    if (w <= 0) continue
    const cur = t.get(r.miner_hotkey) ?? { sum: 0, n: 0 }
    cur.sum += w * (r.pass ? r.score : 0)
    cur.n += w
    t.set(r.miner_hotkey, cur)
  }
  return t
}

export const means = (t: Map<string, ScoreTally>): Map<string, number> =>
  new Map([...t].filter(([, v]) => v.n > 0).map(([k, v]) => [k, v.sum / v.n]))

/**
 * Compare what the receipts say about each miner with what the validator saw itself in hidden tests.
 * Returns the miners whose two scores differ by more than `tolerance`; any mismatch means the
 * gateway's receipts are not trusted this round.
 */
export function crossCheck(receiptMeans: Map<string, number>, hidden: Map<string, ScoreTally>, tolerance: number): { hotkey: string; receipts: number; hidden: number }[] {
  const out: { hotkey: string; receipts: number; hidden: number }[] = []
  for (const [hk, r] of receiptMeans) {
    const h = hidden.get(hk)
    if (!h || h.n === 0) continue
    const hm = h.sum / h.n
    if (Math.abs(r - hm) > tolerance) out.push({ hotkey: hk, receipts: r, hidden: hm })
  }
  return out
}

/** Max-normalise to u16, the same way the chain stores weights (largest weight = 65535). */
export function toU16Weights(scoreByUid: Map<number, number>): { uids: number[]; weights: number[] } {
  const entries = [...scoreByUid.entries()].sort(([a], [b]) => a - b)
  const max = Math.max(0, ...entries.map(([, s]) => s))
  if (max <= 0) return { uids: [], weights: [] }
  return { uids: entries.map(([u]) => u), weights: entries.map(([, s]) => Math.round((Math.max(0, s) / max) * 65535)) }
}

/** The whole pipeline: verified receipts -> per-uid u16 weights. Shared by the validator and the demo's independent check. */
export function weightsFromReceipts(receipts: Receipt[], uidOf: Map<string, number>, exclude: Set<string>, paymentWeights: PaymentWeights = LOCAL_PAYMENT_WEIGHTS): { uids: number[]; weights: number[]; means: Map<string, number> } {
  const m = means(tallyReceipts(receipts, paymentWeights))
  const byUid = new Map<number, number>()
  for (const [hk, s] of m) if (uidOf.has(hk) && !exclude.has(hk)) byUid.set(uidOf.get(hk)!, s)
  return { ...toU16Weights(byUid), means: m }
}
