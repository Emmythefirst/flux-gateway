// Customer side: check the answer you were served against its receipt, and against the owner's public
// checker. A gateway could call a wrong answer right (for a miner it favours) and charge you for it; that
// lie earns the miner nothing (it can't be paid on an answer it won't show), but you'd still have been
// served it. You hold the exact bytes, bound by the receipt's hash and the miner's signature, so you can
// prove it to any validator: send the dispute to its /v1/disputes.
import { sha256Hex, verifySr25519 } from '../core/crypto.ts'
import { verifyReceipt, minerResponseMessage, type Receipt } from '../core/receipts.ts'
import { requestBody } from '../core/reliability.ts'
import { runChecker, type Checker } from '../checker/types.ts'

export interface Dispute { receipt: Receipt; text: string; answer_body: string }
export type Served = { ok: true } | { ok: false; why: string; dispute?: Dispute }

const parse = (s: string) => { try { return JSON.parse(s) } catch { return undefined } }

/** Is the served answer the one the receipt describes, and is the receipt's verdict the checker's? */
export async function checkServed(checker: Checker<any, any>, text: string, body: any, gatewayHotkey: string, chain: string): Promise<Served> {
  const receipts: Receipt[] = body?.receipts ?? []
  const chosen = receipts.find(r => r.chosen && r.miner_hotkey === body?.miner_hotkey)
  if (!chosen || typeof body?.result_body !== 'string') return { ok: false, why: 'no chosen receipt or no answer bytes in the response' }
  if (!verifyReceipt(chosen, gatewayHotkey, chain).ok) return { ok: false, why: 'the receipt does not verify' }
  if (sha256Hex(requestBody(chosen.request_id, text)) !== chosen.request_sha256) return { ok: false, why: 'the receipt is for a different request' }
  if (sha256Hex(body.result_body) !== chosen.response_sha256) return { ok: false, why: 'the answer bytes are not the ones the receipt hashes' }
  if (!verifySr25519(minerResponseMessage(chosen.request_id, chosen.response_sha256!, gatewayHotkey), chosen.miner_signature ?? '', chosen.miner_hotkey)) return { ok: false, why: 'the miner did not sign this answer' }
  if (checker.checkAll) return { ok: true } // a consensus verdict needs every answer; one customer can't re-check it
  const answer = parse(body.result_body)
  const [mine] = await runChecker(checker, { text }, [answer])
  const expect = answer === undefined ? { pass: false, score: 0 } : mine
  if (expect.pass !== chosen.pass || Math.abs(expect.score - chosen.score) > 1e-6)
    return { ok: false, why: `the receipt says ${chosen.pass ? 'passed' : 'failed'} with score ${chosen.score}; the checker says ${expect.pass ? 'passed' : 'failed'} with ${expect.score}${expect.pass ? '' : ` (${mine.reason})`}`, dispute: { receipt: chosen, text, answer_body: body.result_body } }
  return { ok: true }
}

/** Validator side: is this dispute proven? Same checks, from the receipt alone. */
export async function judgeDispute(checker: Checker<any, any>, d: Dispute, gatewayHotkey: string, chain: string): Promise<{ upheld: boolean; why: string }> {
  const r = d?.receipt
  if (!r || typeof d.text !== 'string' || typeof d.answer_body !== 'string') return { upheld: false, why: 'malformed dispute' }
  if (checker.checkAll) return { upheld: false, why: 'this checker compares answers; one answer cannot be judged alone' }
  const served = await checkServed(checker, d.text, { receipts: [r], miner_hotkey: r.miner_hotkey, result_body: d.answer_body }, gatewayHotkey, chain)
  if (served.ok) return { upheld: false, why: "the receipt's verdict is the checker's" }
  return served.dispute ? { upheld: true, why: served.why } : { upheld: false, why: served.why }
}
