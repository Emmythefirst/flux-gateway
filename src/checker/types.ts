// The one interface a subnet owner implements. Flux calls it on every miner answer.
export interface CheckResult {
  /** true only if this answer may be returned to the customer and billed. */
  pass: boolean
  /** 0..1 quality score, recorded in the receipt and used for miner weights. */
  score: number
  /** Short human-readable reason, shown on the dashboard and in receipts. */
  reason: string
}

/** What Flux tells `checkAll` besides the answers. */
export interface CheckContext {
  /** Vote weight of each answer's miner, 0..1, same order as the answers: its record on canaries
   *  (known-answer requests, see core/reliability.ts). 0.5 for a miner with no record; 1 when unweighted. */
  weights: number[]
}

/** A request whose right answer the checker knows, generated from a seed so anyone can regenerate it. */
export interface Canary<Req, Res> {
  request: Req
  /** 0..1: how right the answer is. `undefined` = no parseable answer. */
  judge(response: Res | undefined): number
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
  checkAll?(request: Req, responses: (Res | undefined)[], ctx: CheckContext): CheckResult[] | Promise<CheckResult[]>
  /**
   * Optional: a known-answer request for a seed. The gateway mixes these in with real traffic (they look
   * the same to miners, are never billed and never count for weights) and publishes their receipts;
   * each miner's canary record becomes its vote weight in `checkAll`. Consensus checkers need this:
   * without it, a majority that is wrong together wins.
   */
  canary?(seed: number): Canary<Req, Res>
}

const clamp = (r: CheckResult): CheckResult => ({ pass: !!r.pass, score: Math.max(0, Math.min(1, Number(r.score) || 0)), reason: String(r.reason).slice(0, 200) })

/** Run a checker over every answer to one request; the same code path for the gateway and the validator. */
export async function runChecker<Req, Res>(checker: Checker<Req, Res>, request: Req, responses: (Res | undefined)[], ctx: CheckContext = { weights: responses.map(() => 1) }): Promise<CheckResult[]> {
  if (checker.checkAll) {
    if (ctx.weights.length !== responses.length) throw new Error(`${ctx.weights.length} weights for ${responses.length} answers`)
    const out = await checker.checkAll(request, responses, ctx)
    if (out.length !== responses.length) throw new Error(`${checker.name}.checkAll returned ${out.length} results for ${responses.length} answers`)
    return out.map(clamp)
  }
  return Promise.all(responses.map(async r => (r === undefined ? { pass: false, score: 0, reason: 'no parseable answer' } : clamp(await checker.check(request, r)))))
}

/** Score a canary answer the same way on the gateway and the validator. Passing = at least half right. */
export function judgeCanary<Req, Res>(canary: Canary<Req, Res>, response: Res | undefined): CheckResult {
  const score = Math.round(Math.max(0, Math.min(1, Number(canary.judge(response)) || 0)) * 10_000) / 10_000
  return { pass: score >= 0.5, score, reason: `canary: ${score === 1 ? 'matches the known answer' : `${Math.round(score * 100)}% of the known answer`}` }
}
