# What is real, and what is not

Flux runs against a real subtensor node. Nothing on the chain side is mocked.

## Real

- **Chain.** The official `ghcr.io/raofoundation/subtensor-localnet:devnet` image, the same runtime
  version as testnet when this was written (spec 602). All chain calls are real extrinsics and
  storage reads through `@polkadot/api`: subnet registration, `start_call`, neuron registration,
  `serve_axon`, staking, `set_weights`, transfers, and reads of weights, incentive and the metagraph.
- **Money.** Test TAO moved by real `balances.transfer_keep_alive` extrinsics. Deposits are credited
  only from finalized blocks.
- **Identity.** btauth/1 signatures (sr25519) on every gateway→miner and validator→miner request,
  checked against the official golden vectors and the official Python SDK.
- **Receipts.** Signed by the subnet owner hotkey. The validator and the demo read that hotkey from
  chain (`SubnetOwnerHotkey`); they never take it from the gateway.
- **Rewards.** The incentive the demo prints is the chain's own Yuma consensus output.

## Different from mainnet, on purpose

- **Commit-reveal: proven in CI with the default (on).** Every push runs the five-step demo on a
  fresh local chain with commit-reveal **on** (`flux demo --commit-reveal`): test TAO and gamma,
  owner-run and as a validator's service. The validator commits through the official Python SDK.
  From chain history the demo shows:
  - a plain `set_weights` refused
  - a timelocked commit stored with no plaintext weights
  - the **chain itself** decrypting and applying the weights once the drand round arrived

  Those weights equal the weights recomputed from the verified receipts. In GitHub Actions run
  52001362696 the reveal came 3–93 blocks after the commit in all four jobs.
  Two local-chain settings make this possible:
  - **Tempo 100**, set by sudo. The chain reveals a commit only during the one epoch
    `reveal_period` after it, if the drand pulse is stored by then. At the localnet default
    (tempo 10, 0.25 s blocks) that window is 2.5 s, too short for drand fetch latency. Testnet's
    tempo is 99.
  - **Live drand.** The local node fetches drand over HTTP. On a slow connection the pulses stall
    and nothing reveals, which is what happened in Phase 0. The plain `flux demo` (no flag)
    therefore runs with commit-reveal **off**, an owner hyperparameter, so it works on any
    connection. A testnet run is now a bonus, not a requirement.
- **Admin freeze window set to 0 by sudo.** On the local chain the freeze window equals the tempo, so
  owner hyperparameter changes would always be frozen. Testnet does not need this.
- **Fast blocks.** 0.25-second blocks, so the 100-block weights rate limit takes about 25 seconds
  instead of about 20 minutes.
- **Flux as a validator's service** (`flux demo --hosted`). A separate local "host team" key owns
  the subnet and runs its own miner, standing in for a Track 1 team. Flux joins with no owner
  rights. Its receipts are trusted only because the chain shows its validator hotkey holds a permit
  and has published the service. The host's miner is never called.
- **TAO/USD price on the local chain is simulated.** Minting gamma needs a TAO/USD price. On the
  local chain, root appoints a dev oracle (`//FluxOracle`) that feeds a fixed $400/TAO every 30
  seconds. Testnet already has a real oracle. Everything else about gamma (`set_service`, mint,
  spend, `GammaSpent`, btcli discovery and calls) is real.
- **Dev keys.** `//Alice` and the `//Flux…` keys are public dev keys, valid only on a local chain.
  Flux refuses to use them on any other network.
- **The example task is deliberately simple.** The "bad" miner makes one fixed mistake (it drops
  the last line item) so the check is easy to see. Real subnets plug in their own checker.

## Still trusted, and what an attacker could still do

Flux's validator scores miners from gateway receipts, so the question is what a dishonest gateway,
owner or miner can still do. Each check below runs **per gateway**: a validator can score from
several gateways (`validator.gateways`), and one that fails a check is dropped while the others
keep counting (`flux demo --multi`, run in CI). A failed audit drops a gateway for good. Misbehaviour
its own signed receipts or the miners' signed logs prove (starving, steering, withholding, faked
failures, beacon or fanout games, skewed assignment rates) keeps it dropped for at least an hour after it
was last seen (`validator.distrustHoldSec`), even when the strikes age out of their window.

**Who may sign receipts.** Decided by the chain, never the gateway: the subnet owner hotkey, or a
hotkey that holds a validator permit **and** has published a service on the subnet. So any
validator can run its own Flux gateway, and the owner doesn't have to be the only one.

**Self-paid traffic.** Weights are a *mean* score per miner over paid requests, and each request
goes to the miners the chain assigns, so sending more traffic doesn't by itself shift the split
between honest miners. The risk is *crafted* requests (inputs a colluding miner knows how to answer), paid for by
the operator to its own billing address. So each receipt records, signed, how the customer paid:
- **gamma:** spending gamma burns alpha, and that value goes to alpha holders, not the operator.
  Always counts.
- **transfer:** test TAO sent to the gateway's billing address, so self-payment costs only fees.
  Counts on the local chain, and **not at all** on any real network by default
  (`validator.paymentWeights`).
Crafted traffic big enough to matter also shows up as a contradiction with the validator's own
hidden tests (tolerance 0.5), which distrusts the gateway.

**Starving a miner.** Each request goes to the miners assigned to it: every eligible miner by default
(`gateway.fanout: 0`), or, on a large subnet, `k` of them. Which `k` is not the gateway's choice. They
are the `k` miners with the lowest `H(seed, hotkey)`, where the seed is the hash of the customer's
payload and the gateway's next **beacon** value.

The beacon is a hash chain the gateway commits to before it uses it: it draws a secret root, hashes it
65,536 times, and puts the last hash (the tip) in every receipt. Each request reveals the next value
back down the chain, and every revealed value must hash back to the tip. So:
- **a customer can't predict** the next value, and can't try payloads until one reaches a chosen miner;
- **the gateway can't pick values**, because the whole sequence was fixed by the tip. Validators count
  any skipped index (an assignment thrown away) and any chain dropped before it runs out. Skipping 3
  values, or dropping more than 2 chains, distrusts the gateway.

Receipts sign the payload hash, the beacon value and `k`, so anyone can recompute the assignment from
the receipts alone, and customers can check their own. Each request is judged by its own signed `k`.
- **An assigned miner with no receipt** is a coverage gap. Unpaid requests count too, because skipping
  the best miner makes requests fail.
- **A miner called without being assigned** is steering: work sent to a friend.
- **Either one** distrusts the gateway once a miner is affected in 3 requests, or in 3 of the last 10
  epochs. A miner must have been seen serving for 20 seconds before it's expected.
- **A gateway whose `k` changes more than twice** is distrusted. A smaller `k` drops the lowest-ranked
  miners, so choosing `k` request by request would be another way to trim a miner.
- **Requests ordered for or against a miner** distrust the gateway. For each two requests with
  consecutive beacon values, the validator asks whether swapping the values would change how many of
  the two a miner gets. An honest gateway's order favours the miner about half the time. A gateway that
  decides which in-flight request gets which value favours it nearly every time, or almost never. This
  is a two-sided binomial test, p < 10⁻⁵ over at least 12 such pairs.
- **A miner picked far more or less often than chance** distrusts the gateway (|z| ≥ 4.5, once 30 or
  more picks are expected). This catches what no single assignment shows. One case is a gateway that
  decides which of its in-flight requests gets which beacon value, so a miner is left out more often.
  Another is payloads crafted toward a friendly miner.

The multi-gateway demo shows starvation caught with every miner assigned. `flux demo --sampling` runs
four miners with `k = 2`. The customer recomputes all 12 assignments from the receipts, and two
cheating gateways are dropped:
- **B** steers work to a friendly miner.
- **C** pairs up in-flight requests and hands out its beacon values to keep a good miner out. All 100
  of C's assignments are individually valid. In all 33 of 33 pairs where the order mattered, C chose the
  order that left that miner out (p 2.3 × 10⁻¹⁰).

Both demos run in CI.

**Withholding receipts.** Each miner logs every request it answers, with the gateway's btauth/1
signature over that request, so a miner can't invent calls to frame the gateway. The validator
compares those logs with the published receipts. A gap first triggers 3 re-fetches with backoff
(1 s, 2 s, 4 s). Only a gap that survives is a strike. The gateway is distrusted only if the same
receipt is still missing on 2 checks, or gaps survive in 3 epochs within the last 10.

**Faking failures.** A gateway could sign a "timeout" receipt for a call it never made, to drag a
miner's score down. So a failed-call receipt counts against a miner only if something independent
backs it up:
- the miner's own log shows the request arrived (it really was slow or broken), or
- the validator's own hidden test failed to reach that miner within 30 seconds of it.

If the validator reached the miner fine at that time and the miner's log has no such request, the
receipt is a phantom. It doesn't count, and phantoms affecting a miner in 3 requests distrust the
gateway. A failed-call receipt with no evidence either way is simply left out. The multi-gateway demo
runs a gateway that does exactly this, and it is caught.

**Lying about scores.** Validators re-check answers themselves, in two ways, and also compare the
receipts' view of each miner with their own hidden tests (tolerance 0.5).

**Every request, from the miners' own copies.** Each miner keeps a copy of every request it was sent and
the answer it gave, for 10 minutes, served only to permitted validators. A copy counts only if it
matches the hashes in the gateway's signed receipt, so a miner can't frame an honest gateway with a
doctored one. The validator re-runs the checker on every request, paid or not, and any verdict that
differs from the receipt is a failed audit. A gateway therefore can't lie about an honest miner's answer
even once. In the multi-gateway demo, gateway E records the best miner's good answers as failed. The
customer gets nothing and pays nothing, so no sample would ever look at those requests, but the miner's
copies catch it.

**Credit needs evidence.** A miner that colludes with the gateway could keep its copies to itself, so a
lie in its favour couldn't be checked. So a receipt earns weight only if its miner can show the answer it
is being paid for. If the validator asks and the copy isn't there (or doesn't match the receipt), that
receipt is dropped from scoring. An unreachable miner is retried for 4 minutes first. A favourable lie
then pays only if the miner reveals the answer, and revealing it gets the lie caught. In the
multi-gateway demo, gateway F records the bad miner's wrong answers as passing, and the bad miner hides
its copies. Those receipts earn it nothing, and F's sampled audits fail as well. Checkers that compare
answers (consensus) need every miner's copy to re-check a request.

**Customers can prove it too.** A lie in a miner's favour still means a customer was served a wrong
answer. The customer holds the exact bytes: the gateway returns them, and the receipt binds their hash
and the miner's signature.
- **Flux's client** (`src/client/verify.ts`, and `flux request`) checks every answer it's served against
  its receipt and re-runs the owner's public checker.
- **When the receipt's verdict isn't the checker's,** the client sends the proof to a validator
  (`POST /v1/disputes`, `validator.disputePort`). The validator verifies it from the receipt alone and
  fails the gateway's audit.
- **Fake disputes don't work:** other answer bytes, another request, or a correct verdict are rejected.

In the multi-gateway demo, a customer of F is served the bad answer and the dispute is upheld. This
works for checkers that judge one answer at a time; a consensus verdict can't be re-checked from one
answer.

**A sample, from the gateway's own store.** Which requests are re-checked is decided after the fact,
by the chain. The hash of the block 60 blocks
after the receipt's block (about 15 s locally; 3 blocks, about 36 s, elsewhere) picks the sample. The
gateway keeps bodies only for that sample (`gateway.auditRate`, default 20%) and deletes the rest as
soon as the sample is decided. When it answers, it can't know which requests will be audited, so it
can't behave well only on those.

A failed audit distrusts the gateway. An audit fails when:
- the gateway's verdicts differ from the validator's own run of the checker;
- a sampled request's bodies are gone;
- the payload hash that seeds the miner assignment isn't the customer's real payload;
- a receipt names a backdated block. The validator checks the block's on-chain timestamp against
  the receipt's time. Allowing 10 s locally and 25 s elsewhere means any block the gateway may
  legally name still has its deciding block in the future.

A gateway that keeps less than the validator's own audit rate (`validator.sampleRate`) is distrusted. In
the multi-gateway demo, gateway D says it keeps every body but deletes them once the sample is
decided; its first two sampled requests fail their audits and it is dropped.

**A majority that is wrong together.** Consensus checkers pass answers that agree with each other, so
miners that copy one bad answer would win. Checkers can therefore supply **canaries**: requests
generated from a seed, whose right answer the checker knows. The gateway mixes them into real traffic
(`gateway.canaryEverySec`). They look the same to miners, are never billed, never count for weights,
and their receipts carry the seed.

Each miner's vote then counts in proportion to its record on its last 20 canaries (0.5 with no
record). That weight is computed only from published receipts, so validators rebuild exactly the
weights the gateway used and re-check consensus verdicts. Validators regenerate every canary from its
seed and re-judge the sampled ones, so canary results can't be invented. In a live run, 23 canaries put
the good miner at 0.955 and the bad one at 0.045.

**Leaking canaries, and mystery shopping.** A gateway that tells a friendly miner which requests are
canaries makes that miner look reliable. So validators also shop: they buy requests whose answer they
know (the checker's `canary(seed)`) from each gateway, as an ordinary customer (`validator.mystery`). Neither the gateway nor the miners can tell those requests from real traffic.

From each purchase:
- **How right the returned answer is** goes into the same record as the validator's hidden tests,
  which every gateway's receipts must agree with.
- **The gateway's verdict on the answer** must be the checker's verdict, and its receipts must
  verify. Anything else is a failed audit.

The shopper pays with **prepaid tokens**, and so do ordinary customers by default (`flux request`, and
`src/client/tokens.ts`):
- **Buying:** a customer pays for a batch of tokens from its account. The gateway signs them *blinded*
  (RSA blind signatures, as in RFC 9474), so it never sees the tokens it signed.
- **Spending:** each token pays for one request, `Authorization: Token <t>.<sig>`. The gateway checks
  its own signature but can't tell which purchase a token came from. A request with no passing answer
  doesn't use up its token.
- **Timing:** the shopper buys batches of a random size (8 to 16), never on the tick it spends. It spends
  at random intervals around `everySec`, so a purchase and the requests it pays for can't be paired up
  by timing.

So the gateway learns that the shopper's account bought some tokens, not which requests they paid for.
In `flux demo --consensus`, gateway A's records show every token-paid request and none under the
shopper's account. One key per payment kind keeps payment weighting intact: a token proves whether
transfer or gamma backs it.

Miners can recognise the validator's direct hidden tests, because the validator signs them. So once a
miner has 3 or more mystery results, the receipts are compared with those instead.

`flux demo --consensus` shows both halves on a free-text task. There are five miners, and three of them
share one wrong answer:
- **At honest gateway A**, the canary records are honest miners 94%, colluders 6%. The same five answers
  that a plain majority vote would hand to the colluders pass only for the honest pair (91% of the vote
  weight).
- **Gateway B tells the miners which requests are canaries** (a test-only fault). The colluders' record
  there is 94%, and they win B's customers with their wrong answer.
- **The validator's purchases** from B came back 0% right, and from A 100%. B is dropped. The validator
  rebuilt A's vote weights from its canary receipts, re-checked 22 consensus verdicts (all agree), and
  rewards only the honest miners.

In the multi-gateway demo, the validator also buys from gateway A every 8 seconds: 5 bought, all answered
by the good miner, 100% right.

**Gamma buys influence: a deliberate trade-off.** Gamma-paid requests always count, so someone
willing to burn alpha can send traffic that counts toward weights. That is the intended design, not an
oversight:
- **It costs real value.** Spending gamma burns alpha, and the value goes to the subnet's alpha holders,
  not to the person buying influence or to the operator.
- **It is demand.** A subnet's weights should follow what customers actually pay for. Influence in
  proportion to what someone burns is that.
- **It is bounded.** Weights are a mean score per miner, so more traffic doesn't by itself move them.
  Paid traffic can't change how an honest miner scores on the same requests. All it can do is pick the
  inputs (and, with `k` miners per request, aim them at a miner; see "Grinding" below).
- **Crafted inputs are checked.** Inputs that only a colluding miner answers well still have to pass the
  owner's checker. Any gap that opens shows up against the validator's own hidden tests, which distrust
  the gateway.

Capping each payer's weight (diminishing returns per hotkey) is possible, but a buyer can split spending
across hotkeys at no cost, so it adds rules without adding protection. Not built.

**Other validators.** Yuma consensus averages every validator's weights, so Flux matters most when
several validators use the receipts. Receipts are public and checkable against the chain. Python
validators can use `python/flux_verify`, which verifies a gateway's receipts with the official SDK
and returns the same weights as the TypeScript validator. It is parity-tested and checked live in
`flux demo`. It checks receipts only. The miner-log, assignment, audit and hidden-test checks need
access to the miners and the gateway.

**Still open:**
- **Steering by self-paid payloads** (only with `k` miners per request). Reordering in-flight requests
  is caught pair by pair. A gateway that pays for its own requests knows its future beacon values,
  though, and can craft payloads toward a miner. The share test catches that once it moves a miner's
  share well past chance, and payment weighting discounts self-paid traffic. Weights are a mean score,
  so extra requests alone don't help a miner; they matter only together with crafted inputs, which still
  face the checker and the tests.
- **Recognisable tests.** Canaries and mystery requests only work if they look like real traffic, so
  a checker's `canary(seed)` must draw from the same kind of requests customers send. The gateway
  measures this continuously (`canary_realism` at `/v1/info`, see
  [writing-checkers.md](writing-checkers.md)), but a simple classifier failing to tell them apart doesn't
  prove that a determined miner can't. Tokens hide which requests
  a shopper paid for among all token users, and Flux's own client uses them by default. A gateway with
  very few customers can still guess. The account that buys the tokens is visible to the gateway, and on
  chain its funding can be traced, so it shouldn't be the validator's own.
- **Wrong answers served under a consensus checker.** A customer can prove a wrong answer was called
  right only when the checker judges one answer at a time. Under a consensus checker, that lie is left
  to the sampled audit, the miners' copies (if every miner shows its copy) and mystery shopping.
- **Customer data, held only until it's checked.** Checking answers means someone sees them, briefly:
  - **the gateway** keeps the sampled share of request and response bodies only until every validator
    that audits it has read them. Validators say so with a signed `GET /v1/auditor`. The bodies are then
    deleted, seconds after the sample is decided, and the rest are deleted as soon as the sample is
    decided. Anything unread goes after 5 minutes (`gateway.auditRetentionSec`);
  - **each miner** keeps its own requests and answers only until every validator reading its log has
    fetched them, else 5 minutes, readable only by permitted validators.

  Validators store none of it. To make early deletion safe, a validator judges only receipts it saw
  within a minute of their time, because the bodies of older ones may be gone by design. The dashboard's
  latest run is held in the gateway's memory only. `flux demo` checks that the request's bodies are gone
  right after the validator's audit.
- **Timing on testnet: measured, not yet run end to end.** A read-only probe of the public testnet
  (`npx tsx scripts/testnet-timing.ts`, no keys or TAO) found blocks every 11.996 to 12.004 s, finality 2
  to 3 blocks behind, and block bodies 100,000 blocks back still readable. With those numbers an honest
  receipt names a block at most ~17 s old (tolerance 25 s), and the deciding block is 36 s on (more than
  the 30 s a backdating gateway would need). Gateways, miners and validators have not yet run there
  together (see [testnet-plan.md](testnet-plan.md)).
