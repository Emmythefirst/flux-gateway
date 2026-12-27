# Writing a checker, including for AI output

Flux is only as strong as the subnet owner's check. The invoice example is deliberately easy to
check. This page covers subnets whose output has no single right answer, such as text, labels,
images and predictions.

## The interface

```ts
interface Checker<Req, Res> {
  name: string
  check(request: Req, response: Res): CheckResult | Promise<CheckResult>            // judge one answer
  checkAll?(request: Req, responses: (Res | undefined)[]): CheckResult[] | Promise<CheckResult[]>  // judge them together
}
interface CheckResult { pass: boolean; score: number /* 0..1 */; reason: string }
```

- `pass` decides whether the answer can be returned to the customer and billed.
- `score` feeds miner weights, as a mean over paid requests.
- `reason` goes into the signed receipt and onto the dashboard.

When `checkAll` exists, Flux calls it once with every miner's answer to the request. The gateway
uses it when scoring, and the validator uses the same function when it re-checks a sample, so the
two can't drift apart.

## Four patterns, from strongest to weakest

| Pattern | Works for | Example in this repo |
|---|---|---|
| **Deterministic constraints**: schema, maths, grounding in the input, compiles, passes tests | extraction, code, structured data, anything with a verifiable shape | `src/examples/invoice/checker.ts` |
| **Known answers**: the validator's hidden tests have ground truth | any task where you can make test cases | the validator's hidden invoices |
| **Consensus between miners**: answers that agree with a strict majority pass | free text, labels, short answers from models | `src/examples/consensus/checker.ts` |
| **Model-graded**: a judge model scores the answer | open-ended generation | not included (it needs a model; the interface supports it) |

Most real subnets combine several. For example, a summarisation subnet could require valid JSON and
a length cap (constraints), pass answers that agree with the majority (consensus), and rely on the
validator's hidden test documents with reference summaries (known answers) to catch a majority that's
wrong together.

## The consensus checker

`consensusChecker()` scores each text answer by its average agreement with the other answers
(word-set overlap after light normalisation), and passes only the members of the largest group of
mutually agreeing answers, if that group is a strict majority.

- **Fewer than 3 answers:** nobody passes, because two answers agreeing proves nothing.
- **No majority:** nobody passes, and nobody is charged.
- **Outliers:** rejected, with their average agreement given as the reason.

**Its limit:** if most miners are wrong in the same way (they copy each other, or share a bad model),
the majority is wrong. That's why Flux doesn't rely on the checker alone.

## Why a weaker checker doesn't break Flux

Weights come only from verified, paid receipts. The validator also checks every gateway against its
own hidden tests: if the receipts' view of a miner differs from what the hidden tests show by more
than the tolerance (0.5), the gateway is distrusted and its receipts don't count. A lenient or
gamed checker therefore shows up as a contradiction with ground truth. The stronger the hidden tests,
the weaker the checker can afford to be.
