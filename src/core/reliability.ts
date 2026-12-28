// Each miner's vote weight for consensus checkers: its record on canaries, the known-answer requests the
// gateway mixes into real traffic (Checker.canary). The weight is a pure function of the gateway's own
// published canary receipts, so a validator re-checking a sampled request rebuilds exactly the weights
// the gateway used, from the same receipts, and gets the same verdicts:
//     weight(miner, t) = (sum of its last N canary scores before t + 1) / (count + 2)
// (a miner with no record weighs 0.5). The gateway fixes t = the receipt's ts before it judges, and a
// canary's receipt is signed and stored in the same step as its ts is set, so both sides see the same set.
//
// Limit: canaries only help while miners can't tell them from customer requests. They look the same on
// the wire; a gateway that leaked them to a friendly miner would be colluding, which canaries can't fix.
import type { Receipt } from './receipts.ts'

export const CANARY_WINDOW = 20

type CanaryRef = Pick<Receipt, 'request_id' | 'miner_hotkey' | 'ts' | 'score'> & { canary_seed?: number | null }

export function reliabilityAt(receipts: Iterable<CanaryRef>, miner: string, beforeMs: number, window = CANARY_WINDOW): number {
  const mine = [...receipts].filter(r => r.canary_seed != null && r.miner_hotkey === miner && Date.parse(r.ts) < beforeMs)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || (a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0))
    .slice(-window)
  const sum = mine.reduce((s, r) => s + r.score, 0)
  return (sum + 1) / (mine.length + 2)
}

/** The exact bytes the gateway sends miners for a request (also how a canary's request hash is checked). */
export const requestBody = (requestId: string, text: string) => JSON.stringify({ request_id: requestId, text })
