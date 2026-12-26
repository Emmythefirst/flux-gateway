// The one interface a subnet owner implements. Flux calls it on every miner answer.
export interface CheckResult {
  /** true only if this answer may be returned to the customer and billed. */
  pass: boolean
  /** 0..1 quality score, recorded in the receipt and used for miner weights. */
  score: number
  /** Short human-readable reason, shown on the dashboard and in receipts. */
  reason: string
}

export interface Checker<Req = unknown, Res = unknown> {
  name: string
  check(request: Req, response: Res): CheckResult | Promise<CheckResult>
}
