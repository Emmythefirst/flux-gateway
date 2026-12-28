# Writing a checker, including for AI output

Flux is only as strong as the subnet owner's check. The invoice example is deliberately easy to
check. This page covers subnets whose output has no single right answer, such as text, labels,
images and predictions.

## The interface

```ts
interface Checker<Req, Res> {
  name: string
  check(request: Req, response: Res): CheckResult | Promise<CheckResult>            // judge one answer
  checkAll?(request: Req, responses: (Res | undefined)[], ctx: { weights: number[] }): CheckResult[] | Promise<CheckResult[]>  // judge them together
  canary?(seed: number): { request: Req; judge(response: Res | undefined): number /* 0..1 */ }      // a known-answer request
}
interface CheckResult { pass: boolean; score: number /* 0..1 */; reason: string }
```

- `pass` decides whether the answer can be returned to the customer and billed.
- `score` feeds miner weights, as a mean over paid requests.
- `reason` goes into the signed receipt and onto the dashboard.

When `checkAll` exists, Flux calls it once with every miner's answer to the request. The gateway
uses it when scoring, and the validator uses the same function when it re-checks a sample, so the
two can't drift apart. `ctx.weights` gives each answer's vote weight, from its miner's canary record
(see below), or 1 for every answer when no canaries run.

`canary(seed)` returns a request whose right answer the checker knows, and a `judge` that scores an
answer against it. It must be deterministic: validators regenerate the canary from the seed in the
receipt. A canary passes at a score of 0.5 or more. Both examples have one: the invoice checker
generates an invoice and knows its true extraction, and the consensus checker asks for a sentence
from its corpus to be restated.

Canaries are only as good as they are hard to spot. Miners must not be able to tell them from customer
requests, so draw them from the same kind of input customers send. Validators use the same generator
for mystery shopping: they buy known-answer requests through the gateway as an ordinary customer.

**Check it.** While canaries run, the gateway keeps the last 200 customer requests and the last 200
canaries in memory. Every minute it trains two simple classifiers to tell them apart (shape: length,
digits, punctuation; and words), and reports their cross-validated accuracy at `/v1/info` as
`canary_realism`, with a warning in its log when they can tell. About 50% means a miner can't tell
either; 70% or more means it can. You can run the same test on any two sets of requests with
`canaryRealism(real, canaries)` from `src/core/realism.ts`.

The test is deliberately simple, so passing it rules out the obvious tells, not every tell. The repo's
own examples show what passes and what doesn't (`test/realism.test.ts`):
- **invoice canaries** next to generated invoices: indistinguishable;
- **a fixed sentence template** next to real text: easy to spot. The consensus example first used one,
  so it now draws canaries from a corpus of 157 varied, real-looking sentences
  (`src/examples/consensus/corpus.ts`), split so canaries and traffic never share one;
- **that corpus, each sentence used once:** indistinguishable from traffic;
- **the same small pool reused many times:** recognisable again, because a miner (or the classifier)
  learns which sentences are tests. A real subnet needs a fresh source of canaries, such as new inputs
  labelled offline. When a pool starts to repeat, the gateway's realism check reports it.

## Four patterns, from strongest to weakest

| Pattern | Works for | Example in this repo |
|---|---|---|
| **Deterministic constraints**: schema, maths, grounding in the input, compiles, passes tests | extraction, code, structured data, anything with a verifiable shape | `src/examples/invoice/checker.ts` |
| **Known answers**: the validator's hidden tests have ground truth | any task where you can make test cases | the validator's hidden invoices |
| **Consensus between miners**: answers that hold most of the vote weight pass | free text, labels, short answers from models | `src/examples/consensus/checker.ts` |
| **Model-graded**: a judge model scores the answer | open-ended generation | not included (it needs a model; the interface supports it) |

Most real subnets combine several. For example, a summarisation subnet could require valid JSON and
a length cap (constraints), pass answers that agree with the majority (consensus), and rely on the
validator's hidden test documents with reference summaries (known answers) to catch a majority that's
wrong together.

## The consensus checker

Set `checker: 'consensus'` in the config to run it (the miners in `src/miner/server.ts` then do a
free-text task: restate a sentence). Checkers are looked up by name in `src/checker/registry.ts`;
add your own there.

`consensusChecker()` scores each text answer by its average agreement with the other answers
(word-set overlap after light normalisation). It passes only the members of the heaviest group of
mutually agreeing answers, if that group holds more than half of the vote weight. With equal weights,
that means a strict majority.

- **Fewer than 3 answers:** nobody passes, because two answers agreeing proves nothing.
- **No majority:** nobody passes, and nobody is charged.
- **Outliers:** rejected, with their average agreement given as the reason.

**A majority that's wrong together.** If most miners are wrong in the same way (they copy each other,
or share a bad model), an unweighted majority is wrong. So turn on canaries (`gateway.canaryEverySec`,
for example 30). Each miner's vote then counts in proportion to its record on its last 20 canaries,
or 0.5 with no record yet. Three miners that agree with each other but fail canaries lose to two that
get canaries right (tested in `test/reliability.test.ts`, and live in `flux demo --consensus`). A
passing answer's score is its agreement with the rest of the winning group, so the outliers it beat
don't mark it down.

The weights are computed only from the gateway's published canary receipts, so a validator re-checking
a request rebuilds them exactly. Canaries help only while miners can't tell them from customer
requests. They look the same on the wire, and they are one more reason Flux doesn't rely on the checker
alone.

## Why a weaker checker doesn't break Flux

Weights come only from verified, paid receipts. The validator also checks every gateway against its
own hidden tests: if the receipts' view of a miner differs from what the hidden tests show by more
than the tolerance (0.5), the gateway is distrusted and its receipts don't count. A lenient or
gamed checker therefore shows up as a contradiction with ground truth. The stronger the hidden tests,
the weaker the checker can afford to be.
