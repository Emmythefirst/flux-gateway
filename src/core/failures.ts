// Fake failure receipts. A gateway could sign a "timeout" or "error" receipt for a call it never made,
// to drag a miner's score down. A failed-call receipt therefore counts against the miner only when
// something independent backs it up:
//   - the miner's own call log shows the request arrived (the miner really was slow or broke), or
//   - the validator's own direct contact with that miner (its hidden tests) failed around that time.
// If the validator reached the miner fine around then and the miner's log has no such request, the
// claim is a PHANTOM: excluded from scoring, and a strike against the gateway. With no evidence either
// way, the receipt is simply excluded (no strike).
import type { Receipt } from './receipts.ts'

/** One direct contact between the validator and a miner: `ok` = the miner answered and signed. */
export interface Observation { at: number; ok: boolean }
export type FailureVerdict = 'counted' | 'phantom' | 'unknown'

export interface FailureEvidence {
  /** Request ids in the miner's own log, or undefined if the log couldn't be read. */
  logIds: Set<string> | undefined
  /** The validator's recent direct contacts with this miner. */
  observations: Observation[]
}

export function classifyFailure(r: Pick<Receipt, 'request_id' | 'ts' | 'status'>, ev: FailureEvidence, windowMs = 30_000): FailureVerdict | null {
  if (r.status === 'ok') return null
  if (ev.logIds?.has(r.request_id)) return 'counted'
  const at = Date.parse(r.ts)
  const near = ev.observations.filter(o => Math.abs(o.at - at) <= windowMs)
  if (near.some(o => !o.ok)) return 'counted'
  if (ev.logIds && near.some(o => o.ok)) return 'phantom'
  return 'unknown'
}

/**
 * Split a gateway's failure receipts. Returns the receipt keys (`request_id:miner`) to leave out of
 * scoring, and the phantom request ids per miner (for the gateway's strike tracker).
 * Receipts younger than `graceMs` aren't judged yet (the miner's log may lag); they're left out for now.
 */
export function judgeFailures(receipts: Receipt[], evidence: (miner: string) => FailureEvidence, now: number, graceMs = 15_000, windowMs = 30_000): { excluded: Set<string>; phantom: Map<string, string[]>; counted: number } {
  const excluded = new Set<string>()
  const phantom = new Map<string, string[]>()
  let counted = 0
  for (const r of receipts) {
    if (r.status === 'ok') continue
    const key = `${r.request_id}:${r.miner_hotkey}`
    if (now - Date.parse(r.ts) < graceMs) { excluded.add(key); continue }
    const v = classifyFailure(r, evidence(r.miner_hotkey), windowMs)
    if (v === 'counted') { counted++; continue }
    excluded.add(key)
    if (v === 'phantom') phantom.set(r.miner_hotkey, [...(phantom.get(r.miner_hotkey) ?? []), r.request_id])
  }
  return { excluded, phantom, counted }
}
