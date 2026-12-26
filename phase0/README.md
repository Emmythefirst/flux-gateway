# Phase 0: feasibility checks

These scripts check each building block of Flux against a **local** subtensor chain before
any product code is written. Every key is a public dev-URI key (`//Alice`, `//FluxOwner`, …),
which is worthless outside a localnet. Nothing here touches testnet or mainnet.

Checked on 26 Dec 2026 against the `ghcr.io/raofoundation/subtensor-localnet:devnet` image
(runtime `node-subtensor` spec 602), bittensor 11.3.17 and @polkadot/api 17.0.2.

## Results

| Check | Result | How |
|---|---|---|
| a. Official TS SDK | Not usable as a dependency | `@bittensor/sdk` 0.1.0 is `"private": true` and not on npm. It needs a Rust native build, and its e2e CI is disabled |
| b. Local chain, subnet, 2 miners, 1 validator | **Pass** (pure TS) | `bde_chain.ts` |
| c. btauth/1 sign and verify | **Pass** (pure TS, golden vectors, both directions with Python) | `c_btauth.ts`, `py_checks.py btauth` |
| d. Set weights and read them back | **Pass** with commit-reveal off. Commit-reveal on: the commit is accepted, but the reveal needs live drand | `bde_chain.ts`, `py_checks.py weights` |
| e. Test TAO deposit detection | **Pass** (finalized blocks, idempotent) | `bde_chain.ts` |

Evidence from the passing runs is in `evidence-*.txt`.

## Run

```bash
docker run -d --rm --name flux_local_chain -p 9944:9944 -p 9945:9945 \
  ghcr.io/raofoundation/subtensor-localnet:devnet
npm install
npx tsx c_btauth.ts          # btauth/1 golden vectors
npx tsx bde_chain.ts         # needs a FRESH chain (it creates netuid 2)
uv venv .venv --python 3.12 && uv pip install --python .venv/bin/python bittensor==11.3.17
.venv/bin/python -I py_checks.py btauth
```

## Localnet behaviour found during these checks

- `serve_axon` rejects exactly `127.0.0.1` (`InvalidIpAddress`, custom error 11). Use `127.0.0.2`.
- Commit-reveal is on by default. A plain `set_weights` then fails before dispatch (custom error 255).
- `AdminFreezeWindow` (10) is at least the localnet tempo (10), so owner hyperparameter changes are
  always frozen. Root sets the window to 0. This is localnet only; testnet tempo is 360.
- Registration sets `LastUpdate`, so a new validator waits `WeightsSetRateLimit` (100 blocks)
  before its first weights. That is about 25 s with fast blocks and about 20 min with 12 s blocks.
- GRANDPA finalizes in batches, and `subscribeFinalizedHeads` reports only the newest head.
  A deposit scanner must walk every block number from the last one it processed.
- The node fetches drand over HTTP with a short deadline. On a slow connection the pulses stall
  and timelocked commits never reveal.
