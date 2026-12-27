// Starvation detection ("coverage"). A gateway sends every request to every eligible miner; its own
// signed receipts say which miners it called. A request with no receipt for an eligible miner means
// the gateway left that miner out, and the evidence is signed by the gateway itself. Unpaid requests
// count too: a gateway that skips the best miner makes requests fail, and must still be caught.
import type { Receipt } from './receipts.ts'

export interface CoveragePolicy {
  /** A miner must have been seen this long before a request to be expected in it (metagraph lag, new miners). */
  graceMs: number
  /** Distrust the gateway once one miner is missing from this many distinct requests... */
  maxUncovered: number
  /** ...or once uncovered requests appear in this many different epochs... */
  repeatEpochs: number
  /** ...within the last `epochWindow` epochs. */
  epochWindow: number
}
export const DEFAULT_COVERAGE_POLICY: CoveragePolicy = { graceMs: 20_000, maxUncovered: 3, repeatEpochs: 3, epochWindow: 10 }

type ReceiptRef = Pick<Receipt, 'request_id' | 'miner_hotkey' | 'ts'>

/**
 * For each eligible miner, the requests whose receipts leave it out.
 * `eligible` maps a miner hotkey to when the verifier first saw it serving (ms).
 */
export function findCoverageGaps(receipts: Iterable<ReceiptRef>, eligible: Map<string, number>, graceMs: number): Map<string, string[]> {
  const byRequest = new Map<string, { ts: number; miners: Set<string> }>()
  for (const r of receipts) {
    const e = byRequest.get(r.request_id) ?? { ts: Date.parse(r.ts), miners: new Set<string>() }
    e.miners.add(r.miner_hotkey)
    byRequest.set(r.request_id, e)
  }
  const gaps = new Map<string, string[]>()
  for (const [miner, firstSeen] of eligible) {
    const missing: string[] = []
    for (const [id, req] of byRequest) if (req.ts >= firstSeen + graceMs && !req.miners.has(miner)) missing.push(id)
    if (missing.length) gaps.set(miner, missing)
  }
  return gaps
}

export interface CoverageVerdict { distrust: boolean; starved: { miner: string; requests: number }[]; gapEpochs: number[]; reason: string }

/** Remembers uncovered requests per miner across checks and epochs. A receipt set is final, so a gap never heals. */
export class CoverageTracker {
  private uncovered = new Map<string, Map<string, number>>() // miner -> request_id -> epoch first seen
  constructor(private policy: CoveragePolicy = DEFAULT_COVERAGE_POLICY) {}

  observe(epoch: number, gaps: Map<string, string[]>): void {
    for (const [miner, ids] of gaps) {
      const m = this.uncovered.get(miner) ?? new Map<string, number>()
      for (const id of ids) if (!m.has(id)) m.set(id, epoch)
      this.uncovered.set(miner, m)
    }
  }

  verdict(currentEpoch: number): CoverageVerdict {
    const since = currentEpoch - this.policy.epochWindow
    const starved: { miner: string; requests: number }[] = []
    const epochs = new Set<number>()
    for (const [miner, ids] of this.uncovered) {
      const recent = [...ids.values()].filter(e => e > since)
      recent.forEach(e => epochs.add(e))
      if (recent.length) starved.push({ miner, requests: recent.length })
    }
    const gapEpochs = [...epochs].sort((a, b) => a - b)
    const worst = starved.reduce((a, s) => Math.max(a, s.requests), 0)
    const persistent = worst >= this.policy.maxUncovered
    const repeated = gapEpochs.length >= this.policy.repeatEpochs
    const reason = persistent ? `a miner was left out of ${worst} requests`
      : repeated ? `miners left out in ${gapEpochs.length} of the last ${this.policy.epochWindow} epochs`
      : starved.length ? `a miner was left out of ${worst} request(s); watching, not distrusted` : 'every request went to every eligible miner'
    return { distrust: persistent || repeated, starved, gapEpochs, reason }
  }
}
