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

- **Commit-reveal is off on the local chain.** New subnets default to commit-reveal on, and the local
  node fetches the drand randomness for revealing over HTTP with a short deadline. On a slow
  connection the pulses stall and weights never reveal. The owner turns commit-reveal off with a
  real hyperparameter call. When commit-reveal is on, the validator commits through the official
  Python SDK (`python/set_weights.py`). That path is not yet proven end to end; testnet is next.
- **Admin freeze window set to 0 by sudo.** On the local chain the freeze window equals the tempo, so
  owner hyperparameter changes would always be frozen. Testnet does not need this.
- **Fast blocks.** 0.25-second blocks, so the 100-block weights rate limit takes about 25 seconds
  instead of about 20 minutes.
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
