// Example checker for tasks with NO single checkable answer (free-text summaries, labels, short answers
// from AI models). It compares the miners' answers with each other: answers that agree with a strict
// majority pass; outliers are rejected, with the agreement they reached as the reason.
//
// Deterministic and CPU-only: agreement is word-set overlap (Jaccard) after light normalisation. A real
// subnet would swap in a better similarity (embeddings, a judge model) without changing the interface.
//
// What plain consensus cannot do: if most miners are wrong in the same way, the majority is wrong. So votes
// are weighted by each miner's record on canaries (known-answer requests, `canary` below): a group of
// miners that agree with each other but get canaries wrong carries little weight. The Flux validator
// also sends its own hidden tests and distrusts receipts that contradict them.
import type { Checker, CheckResult, Canary } from '../../checker/types.ts'

export interface TextRequest { text: string }
export interface TextAnswer { text: string }

const STOP = new Set(['a', 'an', 'the', 'of', 'to', 'and', 'or', 'in', 'on', 'for', 'is', 'are', 'was', 'were', 'it', 'its', 'this', 'that', 'with', 'by', 'as', 'at', 'be'])
export const words = (s: string): Set<string> =>
  new Set(s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(w => w.length > 1 && !STOP.has(w)))

export function similarity(a: string, b: string): number {
  const A = words(a), B = words(b)
  if (A.size === 0 && B.size === 0) return 1
  let inter = 0
  for (const w of A) if (B.has(w)) inter++
  return inter / (A.size + B.size - inter)
}

export interface ConsensusOptions {
  /** Two answers "agree" at or above this similarity. */
  agree: number
  /** Fewer answers than this can't establish a majority (two answers agreeing proves nothing). */
  minAnswers: number
  maxChars: number
}
export const DEFAULT_CONSENSUS: ConsensusOptions = { agree: 0.5, minAnswers: 3, maxChars: 4000 }

export function consensusChecker(o: ConsensusOptions = DEFAULT_CONSENSUS): Checker<TextRequest, TextAnswer> {
  const valid = (x: TextAnswer | undefined): x is TextAnswer => !!x && typeof x.text === 'string' && x.text.trim().length > 0 && x.text.length <= o.maxChars
  return {
    name: 'consensus-v1',
    // judged alone, an answer can only be checked for shape; agreement needs checkAll
    check(_req, ans): CheckResult {
      return valid(ans) ? { pass: false, score: 0, reason: 'needs other answers to compare with' } : { pass: false, score: 0, reason: 'schema: expected a non-empty text answer' }
    },
    checkAll(_req, answers, ctx): CheckResult[] {
      const weight = (i: number) => Math.max(0, ctx?.weights?.[i] ?? 1)
      const idx = answers.map((a, i) => (valid(a) ? i : -1)).filter(i => i >= 0)
      const texts = answers.map(a => (valid(a) ? a.text : ''))
      const sim = (i: number, j: number) => similarity(texts[i], texts[j])
      // each valid answer's group: itself plus every answer it agrees with. The heaviest group (votes weighted
      // by canary record) is the candidate majority; it must hold more than half of all the weight.
      const sum = (g: number[]) => g.reduce((s, j) => s + weight(j), 0)
      let best: number[] = []
      for (const i of idx) {
        const group = idx.filter(j => j === i || sim(i, j) >= o.agree)
        if (sum(group) > sum(best) || (sum(group) === sum(best) && group.length > best.length)) best = group
      }
      const total = sum(idx), share = total > 0 ? sum(best) / total : 0
      const majority = idx.length >= o.minAnswers && share > 0.5 ? new Set(best) : new Set<number>()
      const weighted = ctx?.weights?.some(w => w !== 1) ?? false
      const groupSize = weighted ? `${Math.round(share * 100)}% of the vote weight` : `${best.length} of ${idx.length}`
      return answers.map((a, i) => {
        if (!valid(a)) return { pass: false, score: 0, reason: 'schema: expected a non-empty text answer' }
        // the score is agreement with the majority (or, with no majority, with every other answer), so an
        // answer in the winning group isn't marked down by the outliers it beat
        const ref = (majority.size ? [...majority] : idx).filter(j => j !== i)
        const mean = ref.length ? ref.reduce((s, j) => s + sim(i, j), 0) / ref.length : majority.has(i) ? 1 : 0
        const score = Math.round(mean * 10_000) / 10_000
        if (idx.length < o.minAnswers) return { pass: false, score, reason: `only ${idx.length} answer(s); consensus needs at least ${o.minAnswers}` }
        if (majority.size === 0) return { pass: false, score, reason: `no majority agrees (largest group ${groupSize})` }
        return majority.has(i)
          ? { pass: true, score, reason: `agrees with the majority (${groupSize})` }
          : { pass: false, score, reason: `outlier: average agreement ${score.toFixed(2)} with the majority` }
      })
    },
    canary: textCanary,
  }
}

// ---- canaries: restate a sentence from a corpus of real-looking text; the known answer is the sentence ----
// (A fixed template, as this example first used, is easy to tell from real traffic: see test/realism.test.ts.)
import { canarySentence, trafficSentence } from './corpus.ts'
export { canarySentence, trafficSentence }

export function textCanary(seed: number): Canary<TextRequest, TextAnswer> {
  const sentence = canarySentence(seed)
  return { request: { text: `Summarise: ${sentence}` }, judge: a => (a && typeof a.text === 'string' ? similarity(a.text, sentence) : 0) }
}
