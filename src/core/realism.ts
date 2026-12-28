// Can canaries be told apart from real customer requests? Canaries (and validators' mystery requests) only
// work while miners can't spot them, so a checker's canary(seed) has to look like real traffic. This trains
// two simple classifiers to separate the two sets and reports their cross-validated accuracy:
//   ~50%  indistinguishable (good)        >= 70%  a miner could spot canaries (fix the generator)
// The classifiers are deliberately simple (a miner could do better), so a low score is necessary, not
// sufficient: it rules out the obvious tells (length, shape, vocabulary), not every possible one.
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

function shape(s: string): number[] {
  const w = words(s), n = Math.max(1, s.length)
  return [
    Math.log1p(s.length), Math.log1p(w.length), (s.match(/\d/g)?.length ?? 0) / n, (s.match(/[A-Z]/g)?.length ?? 0) / n,
    (s.match(/\n/g)?.length ?? 0), (s.match(/[^\w\s]/g)?.length ?? 0) / n, w.reduce((a, x) => a + x.length, 0) / Math.max(1, w.length),
    new Set(w).size / Math.max(1, w.length),
  ]
}

/** Nearest centroid on standardised shape features. */
function centroidClassifier(train: { x: string; y: 0 | 1 }[]): (s: string) => 0 | 1 {
  const f = train.map(t => shape(t.x)), dim = f[0].length
  const mean = Array.from({ length: dim }, (_, d) => f.reduce((a, v) => a + v[d], 0) / f.length)
  const sd = Array.from({ length: dim }, (_, d) => Math.sqrt(f.reduce((a, v) => a + (v[d] - mean[d]) ** 2, 0) / f.length) || 1)
  const z = (v: number[]) => v.map((x, d) => (x - mean[d]) / sd[d])
  const cent = ([0, 1] as const).map(y => { const rows = train.map((t, i) => [t.y, z(f[i])] as const).filter(([yy]) => yy === y).map(([, v]) => v); return Array.from({ length: dim }, (_, d) => rows.reduce((a, v) => a + v[d], 0) / Math.max(1, rows.length)) })
  return s => { const v = z(shape(s)); const dist = (c: number[]) => c.reduce((a, x, d) => a + (x - v[d]) ** 2, 0); return dist(cent[0]) <= dist(cent[1]) ? 0 : 1 }
}

/** Naive Bayes on words (Laplace-smoothed). */
function wordClassifier(train: { x: string; y: 0 | 1 }[]): (s: string) => 0 | 1 {
  const count = [new Map<string, number>(), new Map<string, number>()], total = [0, 0], docs = [0, 0], vocab = new Set<string>()
  for (const t of train) { docs[t.y]++; for (const w of new Set(words(t.x))) { count[t.y].set(w, (count[t.y].get(w) ?? 0) + 1); total[t.y]++; vocab.add(w) } }
  const V = vocab.size + 1
  return s => {
    const score = [0, 1].map(y => Math.log((docs[y] + 1) / (train.length + 2)) + [...new Set(words(s))].reduce((a, w) => a + Math.log(((count[y].get(w) ?? 0) + 1) / (total[y] + V)), 0))
    return score[0] >= score[1] ? 0 : 1
  }
}

export interface Realism { accuracy: number; byShape: number; byWords: number; n: number; verdict: 'indistinguishable' | 'borderline' | 'distinguishable' }

/** Cross-validated accuracy of telling `canaries` (1) from `real` (0), on balanced samples. */
export function canaryRealism(real: string[], canaries: string[], folds = 5): Realism {
  const n = Math.min(real.length, canaries.length)
  if (n < folds * 2) throw new Error(`need at least ${folds * 2} of each, have ${real.length} real and ${canaries.length} canaries`)
  // interleave so each fold gets both classes; deterministic
  const data = Array.from({ length: n }, (_, i) => [{ x: real[i], y: 0 as const }, { x: canaries[i], y: 1 as const }]).flat()
  const acc = (make: typeof centroidClassifier) => {
    let right = 0
    for (let f = 0; f < folds; f++) {
      const test = data.filter((_, i) => i % folds === f), train = data.filter((_, i) => i % folds !== f)
      const clf = make(train)
      right += test.filter(t => clf(t.x) === t.y).length
    }
    return right / data.length
  }
  const byShape = acc(centroidClassifier), byWords = acc(wordClassifier), accuracy = Math.max(byShape, byWords)
  const r = (x: number) => Math.round(x * 1000) / 1000
  return { accuracy: r(accuracy), byShape: r(byShape), byWords: r(byWords), n, verdict: accuracy >= 0.7 ? 'distinguishable' : accuracy >= 0.6 ? 'borderline' : 'indistinguishable' }
}
