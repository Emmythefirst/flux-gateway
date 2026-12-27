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
  /** Judge one answer on its own (deterministic checks, constraints, known answers). */
  check(request: Req, response: Res): CheckResult | Promise<CheckResult>
  /**
   * Optional: judge all of a request's answers together (e.g. consensus between miners, for tasks with no
   * single checkable answer). When present, Flux uses it instead of `check`, in the gateway and in the
   * validator's re-checks alike. `undefined` marks a miner that gave no parseable answer.
   */
  checkAll?(request: Req, responses: (Res | undefined)[]): CheckResult[] | Promise<CheckResult[]>
}

const clamp = (r: CheckResult): CheckResult => ({ pass: !!r.pass, score: Math.max(0, Math.min(1, Number(r.score) || 0)), reason: String(r.reason).slice(0, 200) })

/** Run a checker over every answer to one request; the same code path for the gateway and the validator. */
export async function runChecker<Req, Res>(checker: Checker<Req, Res>, request: Req, responses: (Res | undefined)[]): Promise<CheckResult[]> {
  if (checker.checkAll) {
    const out = await checker.checkAll(request, responses)
    if (out.length !== responses.length) throw new Error(`${checker.name}.checkAll returned ${out.length} results for ${responses.length} answers`)
    return out.map(clamp)
  }
  return Promise.all(responses.map(async r => (r === undefined ? { pass: false, score: 0, reason: 'no parseable answer' } : clamp(await checker.check(request, r)))))
}
