// Re-run the owner's checker over one request's raw bodies and compare with the gateway's receipts.
// The bodies come from one of two places:
//   - 'gateway': its audit store, for the requests a later block sampled. Anything missing or not matching
//     the receipts' hashes is the gateway's fault: 'disagree'.
//   - 'miners': each miner's own copy of the request it was sent and the answer it gave. Every receipt can
//     be re-checked this way, not only a sample, so a gateway can't lie about an honest miner's answer even
//     once. A copy that doesn't match the receipts' hashes is ignored (a miner can't frame a gateway with a
//     doctored copy), and a request missing copies is 'incomplete' unless the checker judges answers one
//     at a time, in which case the copies we have are still checked.
import { sha256Hex } from './crypto.ts'
import { contentSha256 } from './assignment.ts'
import { runChecker, judgeCanary, type Checker, type CheckContext } from '../checker/types.ts'
import type { Receipt } from './receipts.ts'

export type RecheckVerdict = { verdict: 'agree' } | { verdict: 'disagree'; why: string } | { verdict: 'incomplete' }

const differs = (e: { pass: boolean; score: number }, r: Receipt) => e.pass !== r.pass || Math.abs(e.score - r.score) > 1e-6
const parse = (s: string) => { try { return JSON.parse(s) } catch { return undefined } }

export async function recheck(checker: Checker<any, any>, receipts: Receipt[], requestBody: string | undefined, responses: Record<string, string | undefined>,
  weightsFor: (answered: Receipt[]) => CheckContext, source: 'gateway' | 'miners'): Promise<RecheckVerdict> {
  const r = receipts[0]
  const untrusted: RecheckVerdict = source === 'gateway' ? { verdict: 'disagree', why: 'bodies or verdicts differ from the receipts' } : { verdict: 'incomplete' }
  if (typeof requestBody !== 'string' || sha256Hex(requestBody) !== r.request_sha256) return untrusted
  const text = parse(requestBody)?.text
  const request = { text }
  // the body is authentic (its hash is in the gateway's receipt), so from here every mismatch is the gateway's
  if (contentSha256(request) !== r.content_sha256) return { verdict: 'disagree', why: "the payload hash in its receipts isn't the customer's real payload" }
  const answered = receipts.filter(x => x.status === 'ok')
  const have = answered.map(x => { const b = responses[x.miner_hotkey]; return typeof b === 'string' && sha256Hex(b) === x.response_sha256 ? b : undefined })
  const why = source === 'gateway' ? 'bodies or verdicts differ from the receipts' : "its verdict differs from the miner's own copy of the request and answer"

  if (r.canary_seed != null) {
    if (!checker.canary) return { verdict: 'disagree', why: 'a canary for a checker without canaries' }
    const canary = checker.canary(r.canary_seed)
    for (const [i, x] of answered.entries()) {
      if (have[i] === undefined) { if (source === 'gateway') return untrusted; continue }
      if (differs(judgeCanary(canary, parse(have[i]!)), x)) return { verdict: 'disagree', why }
    }
    return { verdict: 'agree' }
  }
  const complete = have.every(b => b !== undefined)
  if (!complete && (source === 'gateway' || checker.checkAll)) return untrusted
  if (complete) {
    // the same call the gateway made: every answer at once, with the same vote weights
    const answers = have.map(b => parse(b!))
    const mine = await runChecker(checker, request, answers, weightsFor(answered))
    for (const [i, x] of answered.entries()) if (differs(answers[i] === undefined ? { pass: false, score: 0 } : mine[i], x)) return { verdict: 'disagree', why }
    return { verdict: 'agree' }
  }
  // one answer at a time (checker has no checkAll): check the copies we have
  for (const [i, x] of answered.entries()) {
    if (have[i] === undefined) continue
    const a = parse(have[i]!)
    const [e] = await runChecker(checker, request, [a])
    if (differs(a === undefined ? { pass: false, score: 0 } : e, x)) return { verdict: 'disagree', why }
  }
  return { verdict: 'agree' }
}
