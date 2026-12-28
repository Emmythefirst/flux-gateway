// Mystery shopping. A validator buys from a gateway like any customer, with requests whose right answer it
// knows (the checker's own `canary(seed)`), so neither the gateway nor the miners can tell these requests
// from real traffic. This covers what gateway canaries can't: a gateway that tells a friendly miner which
// requests are its canaries makes that miner look reliable, but it can't recognise the validator's
// requests, so the miner's real record shows here.
//
// From each answer the validator learns:
//   - how right the answer it was given is (the canary's judge), credited to the miner whose answer it got.
//     This goes into the same record as the validator's own hidden tests, which the receipts must agree with;
//   - whether the gateway's verdict on that answer is the checker's verdict (for checkers that judge one
//     answer at a time), and whether the receipts behind it are genuine.
import { runChecker, type Canary, type Checker } from '../checker/types.ts'
import { verifyReceipt, type Receipt } from './receipts.ts'

export interface MysteryResponse { status: number; body: any }
export interface MysteryResult {
  /** The miner whose answer the gateway returned, and how right it was (0..1). */
  miner?: string
  truth?: number
  /** Something the gateway did wrong on this request. */
  problem?: string
}

export async function judgeMystery(checker: Checker<any, any>, canary: Canary<any, any>, res: MysteryResponse, gatewayHotkey: string, chain: string): Promise<MysteryResult> {
  const receipts: Receipt[] = res.body?.receipts ?? []
  if (receipts.some(r => !verifyReceipt(r, gatewayHotkey, chain).ok)) return { problem: 'returned receipts that do not verify' }
  if (res.status !== 200) return {} // nothing passed: no answer to judge (and nothing was charged)
  const chosen = receipts.find(r => r.chosen)
  if (!chosen || chosen.miner_hotkey !== res.body.miner_hotkey || !chosen.pass) return { problem: 'the answer it returned is not the passing answer its receipts chose' }
  const answer = res.body.result
  const truth = Math.max(0, Math.min(1, Number(canary.judge(answer)) || 0))
  if (!checker.checkAll) {
    const [mine] = await runChecker(checker, canary.request, [answer])
    if (!mine.pass) return { miner: chosen.miner_hotkey, truth, problem: `returned an answer the checker fails (${mine.reason}) and charged for it` }
    if (Math.abs(mine.score - chosen.score) > 1e-6) return { miner: chosen.miner_hotkey, truth, problem: `scored the answer ${chosen.score}; the checker gives ${mine.score}` }
  }
  return { miner: chosen.miner_hotkey, truth }
}
