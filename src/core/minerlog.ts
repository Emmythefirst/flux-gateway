// Receipt-withholding detection.
// Each miner keeps its own log of every request it answered. An entry holds the CALLER's btauth/1
// signature over that request, so a miner cannot invent calls to frame a gateway: every entry is
// checked against the caller's hotkey. The validator then compares, per miner, the calls the
// gateway provably made (from the miner's log) with the receipts the gateway published.
import { verifyStoredSignature } from './btauth.ts'
import type { Receipt } from './receipts.ts'

export interface MinerLogEntry {
  seq: number
  request_id: string
  /** Caller hotkey (the gateway, or a validator's hidden test). */
  caller: string
  /** The miner's own hotkey: the btauth receiver. */
  miner: string
  method: string
  target: string
  nonce: string
  request_sha256: string
  /** The caller's btauth/1 signature over this request. */
  request_signature: string
  response_sha256: string
  /** Unix milliseconds when the miner answered. */
  at: number
}

export const verifyLogEntry = (e: MinerLogEntry): boolean =>
  verifyStoredSignature({ method: e.method, target: e.target, bodySha256: e.request_sha256, nonce: e.nonce, sender: e.caller, receiver: e.miner, signature: e.request_signature })

export interface GapReport {
  miner: string
  /** Gateway calls the miner proves it answered, old enough that their receipts should exist. */
  minerCount: number
  /** Of those, how many the gateway published a receipt for. */
  gatewayCount: number
  /** request_ids the miner answered but the gateway published no receipt for. */
  missing: string[]
  /** Log entries that failed signature checks (a miner trying to frame the gateway). */
  forged: number
}

/**
 * Compare one miner's log with the gateway's receipts. Entries younger than `graceMs` are skipped,
 * because the gateway signs receipts only after every miner has answered.
 */
export function findGaps(entries: MinerLogEntry[], receipts: Iterable<Pick<Receipt, 'request_id' | 'miner_hotkey' | 'request_sha256'>>, minerHotkey: string, gatewayHotkey: string, now: number, graceMs: number): GapReport {
  const have = new Map<string, string>()
  for (const r of receipts) if (r.miner_hotkey === minerHotkey) have.set(r.request_id, r.request_sha256)
  const report: GapReport = { miner: minerHotkey, minerCount: 0, gatewayCount: 0, missing: [], forged: 0 }
  for (const e of entries) {
    if (e.caller !== gatewayHotkey || e.miner !== minerHotkey || now - e.at < graceMs) continue
    if (!verifyLogEntry(e)) { report.forged++; continue }
    report.minerCount++
    if (have.get(e.request_id) === e.request_sha256) report.gatewayCount++
    else report.missing.push(e.request_id)
  }
  return report
}
