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
export function findGaps(entries: MinerLogEntry[], receipts: Iterable<Pick<Receipt, 'request_id' | 'miner_hotkey' | 'request_sha256'>>, minerHotkey: string, gatewayHotkey: string, now: number, graceMs: number, exclude: Set<string> = new Set()): GapReport {
  const have = new Map<string, string>()
  for (const r of receipts) if (r.miner_hotkey === minerHotkey) have.set(r.request_id, r.request_sha256)
  const report: GapReport = { miner: minerHotkey, minerCount: 0, gatewayCount: 0, missing: [], forged: 0 }
  for (const e of entries) {
    // `exclude`: requests the verifier sent itself (hidden tests). When Flux runs as a validator's
    // service, the validator and the gateway share one hotkey, so its hidden tests look like gateway calls.
    if (e.caller !== gatewayHotkey || e.miner !== minerHotkey || now - e.at < graceMs || exclude.has(e.request_id)) continue
    if (!verifyLogEntry(e)) { report.forged++; continue }
    report.minerCount++
    if (have.get(e.request_id) === e.request_sha256) report.gatewayCount++
    else report.missing.push(e.request_id)
  }
  return report
}

// ---- don't distrust on a single gap: retry, then require persistence or repetition ----

export interface WithholdingPolicy {
  /** Re-fetch attempts for each missing receipt before it counts as a strike. */
  retries: number
  /** Wait before the first re-fetch; doubles each attempt (1 s, 2 s, 4 s by default). */
  backoffMs: number
  /** A request missing (after retries) on this many separate checks is a persistent gap. */
  persistChecks: number
  /** Gaps (after retries) in this many different epochs is a repeated gap... */
  repeatEpochs: number
  /** ...counted over the last `epochWindow` epochs. */
  epochWindow: number
}
export const DEFAULT_WITHHOLDING_POLICY: WithholdingPolicy = { retries: 3, backoffMs: 1000, persistChecks: 2, repeatEpochs: 3, epochWindow: 10 }

type ReceiptRef = Pick<Receipt, 'request_id' | 'miner_hotkey' | 'request_sha256'>

/**
 * Re-fetch the receipts of requests that look withheld. A receipt can lag (gateway busy, network
 * blip, validator read before the write), so each missing request gets `retries` attempts with
 * backoff. `accept` must verify a fetched receipt (signature, chain) before it counts.
 */
export async function retryMissing(
  missing: string[],
  minerHotkey: string,
  fetchById: (requestId: string) => Promise<ReceiptRef[]>,
  accept: (r: ReceiptRef) => boolean,
  expectedSha: Map<string, string>,
  policy: Pick<WithholdingPolicy, 'retries' | 'backoffMs'> = DEFAULT_WITHHOLDING_POLICY,
  sleep: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
): Promise<{ found: ReceiptRef[]; stillMissing: string[]; attempts: number }> {
  let pending = [...missing]
  const found: ReceiptRef[] = []
  let attempts = 0
  for (let i = 0; i < policy.retries && pending.length; i++) {
    await sleep(policy.backoffMs * 2 ** i)
    attempts++
    const next: string[] = []
    for (const id of pending) {
      const got = await fetchById(id).catch(() => [] as ReceiptRef[])
      const match = got.find(r => r.request_id === id && r.miner_hotkey === minerHotkey && r.request_sha256 === expectedSha.get(id) && accept(r))
      if (match) found.push(match); else next.push(id)
    }
    pending = next
  }
  return { found, stillMissing: pending, attempts }
}

export interface WithholdingVerdict {
  distrust: boolean
  /** Requests missing on `persistChecks` or more separate checks, each after retries. */
  persistent: string[]
  /** Epochs (within the window) in which some gap survived the retries. */
  gapEpochs: number[]
  reason: string
}

/** Remembers gaps across checks and epochs, so one transient gap never drops all weights. */
export class WithholdingTracker {
  private strikes = new Map<string, number>() // `${miner}:${request}` -> checks it was still missing
  private epochs = new Set<number>()
  constructor(private policy: WithholdingPolicy = DEFAULT_WITHHOLDING_POLICY) {}

  /** Record one check of one miner: the requests still missing after retries. */
  observe(epoch: number, minerHotkey: string, stillMissing: string[]): void {
    const now = new Set(stillMissing.map(id => `${minerHotkey}:${id}`))
    for (const key of [...this.strikes.keys()]) if (key.startsWith(`${minerHotkey}:`) && !now.has(key)) this.strikes.delete(key) // receipt turned up
    for (const key of now) this.strikes.set(key, (this.strikes.get(key) ?? 0) + 1)
    if (now.size) this.epochs.add(epoch)
  }

  verdict(currentEpoch: number): WithholdingVerdict {
    const persistent = [...this.strikes].filter(([, n]) => n >= this.policy.persistChecks).map(([k]) => k.slice(k.indexOf(':') + 1))
    const gapEpochs = [...this.epochs].filter(e => e > currentEpoch - this.policy.epochWindow).sort((a, b) => a - b)
    const repeated = gapEpochs.length >= this.policy.repeatEpochs
    const reason = persistent.length ? `${persistent.length} receipt(s) still missing after retries on ${this.policy.persistChecks} checks`
      : repeated ? `gaps survived retries in ${gapEpochs.length} of the last ${this.policy.epochWindow} epochs`
      : gapEpochs.length ? `gap seen in ${gapEpochs.length} epoch(s); watching, not distrusted` : 'no gaps'
    return { distrust: persistent.length > 0 || repeated, persistent, gapEpochs, reason }
  }
}
