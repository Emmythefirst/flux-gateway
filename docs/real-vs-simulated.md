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
keep counting (`flux demo --multi`, run in CI).

**Who may sign receipts.** Decided by the chain, never the gateway: the subnet owner hotkey, or a
hotkey that holds a validator permit **and** has published a service on the subnet. So any
validator can run its own Flux gateway, and the owner doesn't have to be the only one.

**Self-paid traffic.** Weights are a *mean* score per miner over paid requests, and every request
goes to every miner, so sending more traffic doesn't by itself shift the split between honest
miners. The risk is *crafted* requests (inputs a colluding miner knows how to answer), paid for by
the operator to its own billing address. So each receipt records, signed, how the customer paid:
- **gamma:** spending gamma burns alpha, and that value goes to alpha holders, not the operator.
  Always counts.
- **transfer:** test TAO sent to the gateway's billing address, so self-payment costs only fees.
  Counts on the local chain, and **not at all** on any real network by default
  (`validator.paymentWeights`).
Crafted traffic big enough to matter also shows up as a contradiction with the validator's own
hidden tests (tolerance 0.5), which distrusts the gateway.

**Starving a miner.** A gateway must send every request to every eligible miner, and its own signed
receipts show whom it called. A request with no receipt for an eligible miner (one seen serving for
longer than 20 seconds) is a coverage gap. Unpaid requests count too, because skipping the best
miner makes requests fail. The gateway is distrusted once one miner is left out of 3 requests, or
gaps appear in 3 of the last 10 epochs. The multi-gateway demo shows this end to end.

**Withholding receipts.** Each miner logs every request it answers, with the gateway's btauth/1
signature over that request, so a miner can't invent calls to frame the gateway. The validator
compares those logs with the published receipts. A gap first triggers 3 re-fetches with backoff
(1 s, 2 s, 4 s). Only a gap that survives is a strike, and the gateway is distrusted only if the
same receipt is still missing on 2 checks, or gaps survive in 3 epochs within the last 10.

**Lying about scores.** The validator re-checks a sample of answers itself (raw bodies from the
audit endpoint, matched to the receipts' hashes) and compares the receipts' view of each miner with
its own hidden tests.

**Other validators.** Yuma consensus averages every validator's weights, so Flux matters most when
several validators use the receipts. Receipts are public and checkable against the chain. Python
validators can use `python/flux_verify`, which verifies a gateway's receipts with the official SDK
and returns the same weights as the TypeScript validator (parity-tested, and checked live in
`flux demo`). It checks receipts only; the miner-log, coverage and hidden-test checks need access
to the miners.

**Still open:**
- A gateway can sign a failing "timeout" receipt for a call it never made. That lowers the miner's
  receipt score, and the hidden-test cross-check catches it only once the difference exceeds 0.5.
- Consensus checkers fail if most miners are wrong in the same way; hidden tests with known answers
  are the backstop. See [writing-checkers.md](writing-checkers.md).
- With very many miners, calling every miner for every request is costly. Sampling miners by a hash
  of the request (which a validator can recompute) is the natural extension, but a gateway that can
  choose request ids could grind for a favourable sample. Not built.
- Gamma-paid traffic still lets someone who is willing to burn value buy influence, in proportion to
  what they burn.
- The audit endpoint keeps raw request and response bodies for one hour (configurable, or 0 to turn
  it off), so validators can re-check samples. That's customer data held for a short time.
