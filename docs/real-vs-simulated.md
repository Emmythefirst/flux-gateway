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

- **Withholding receipts is detected.** Each miner logs every request it answers, together with
  the gateway's btauth/1 signature over that request, so a miner cannot invent calls to frame the
  gateway. The validator fetches each miner's log (btauth/1, permitted validators only), checks
  every signature against the subnet owner hotkey, and compares the calls with the published
  receipts (calls younger than 15 seconds are skipped).
  A single gap does **not** drop all weights:
  1. The validator re-fetches each missing receipt by request id, 3 times with backoff
     (1 s, 2 s, 4 s). A receipt that turns up counts. Lag and network blips end here.
  2. A gap that survives the retries is a strike. It is cleared if the receipt appears later.
  3. The gateway is distrusted, and no weights are set, only if the **same** receipt is still
     missing on 2 separate checks (persistent), or if gaps survive retries in **3 different
     epochs** within the last 10 (repeated). All four numbers are configurable.
  In the demo the real check runs on the live logs. The *attacks* are simulated: one receipt is
  removed from the gateway's list. As a transient gap, the retry fetches it from the gateway and
  nobody is distrusted. As persistent withholding (the gateway keeps hiding it), the first check
  only watches, and the second distrusts the gateway.
- Still open: a gateway that never calls a miner at all (routes every request to others) leaves
  no trace in that miner's log. Hidden tests would show the miner is good, but it earns nothing
  from receipts. A gateway could also sign a failing "timeout" receipt for a call it never made;
  that drags the miner's receipt score down, and the hidden-test cross-check flags it once the gap
  exceeds the tolerance (0.5).
- An owner can pay for its own traffic to steer rewards. That costs real TAO for every paid request,
  and the receipts must still carry real, miner-signed answers that pass the check.
- The audit endpoint keeps raw request and response bodies for one hour (configurable, or 0 to turn
  it off), so validators can re-check samples. That is customer data held for a short time.
