# Flux

[![ci](https://github.com/Emmythefirst/flux-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Emmythefirst/flux-gateway/actions/workflows/ci.yml)

A gateway for Bittensor subnet owners. Sell your subnet's output to customers, check every
miner answer before it is returned, keep a signed receipt for every miner call, and let
validators reward miners from those receipts.

An ordinary API gateway handles keys, limits and billing. Flux also checks each answer and
records which miner produced it, so rewards follow real, paid work.

> Status: prototype for the 2026 Bittensor Global Hackathon (Track 2). CI runs the whole loop on
> every push, on a fresh **local** subtensor chain with commit-reveal **on**. It never uses mainnet.

## Quick start

You need:

- **Node 22.13 or newer** (for the built-in `node:sqlite`).
- **Docker**, usable without `sudo` (your user is in the `docker` group). The first run downloads
  the official local chain image, `ghcr.io/raofoundation/subtensor-localnet:devnet`.
- Free local ports **9944, 9945** (chain), **8080** (gateway), **8091, 8092** (miners).
- Optional, for the Python interop tests: [uv](https://docs.astral.sh/uv/). Without it those two
  tests are skipped and say so.

```bash
npm install
npm run flux -- demo      # ONE command: fresh local chain, subnet, 2 miners, gateway, validator,
                          # then all five loop steps with PASS/FAIL for each (about 2 minutes)
npm run flux -- demo --gamma   # the same loop, paid with gamma by a customer using the official btcli
                               # (needs `npm run py:setup` once, for btcli)
npm run flux -- demo --commit-reveal   # any demo with commit-reveal ON (needs live drand; CI runs this)
npm run flux -- demo --hosted          # Flux as a VALIDATOR'S service on a subnet another team owns
npm test                  # unit tests (run `npm run py:setup` first for the Python interop tests)
npm run flux -- start     # or: keep the whole stack running; dashboard at http://127.0.0.1:8080/
```

Notes:

- npm may warn that `esbuild` has an install script that was not run. It isn't needed, so you
  can ignore the warning.
- `flux demo` always starts a **fresh** chain. It replaces any running container named
  `flux_local_chain`, keeps its state in `.flux/demo/`, stops its services when it finishes, and
  exits non-zero if any step fails. Service logs are in `.flux/demo/logs/`.
- Run `npm run py:setup` once before `npm test` to include the tests against the official Python SDK.

## The loop

![Flux architecture](docs/architecture.svg)


1. A customer deposits test TAO on chain and calls the gateway with an API key.
2. The gateway sends the request to every miner, signed with btauth/1.
3. The subnet owner's checker scores each answer. The example task is invoice extraction, which
   checks the schema, the line maths, the total, and that every field appears in the source text.
4. The customer gets the best passing answer and is charged only if an answer passed.
5. The validator verifies the gateway's signed receipts and sets weights on chain **from verified,
   paid receipts only**. Its own re-checks of sampled answers and its hidden test requests never add
   to a miner's score. They decide whether the gateway is trusted: if either contradicts the
   receipts, the validator sets no weights. The demo recomputes the weights from the receipts on its
   own and checks that they equal what is on chain.

Customers can pay two ways: test TAO deposited on chain with an API key, or **gamma** spent at
the Flux service hotkey, as defined by Bittensor's subnet-service standard. Flux publishes a services
document on chain, so `btcli service show/call/balance` work against it with no Flux-specific
client. See [docs/gamma-and-services.md](docs/gamma-and-services.md).

What is real and what is not: [docs/real-vs-simulated.md](docs/real-vs-simulated.md).
Testnet plan and how to get test TAO: [docs/testnet-plan.md](docs/testnet-plan.md).
Demo video script: [docs/demo-script.md](docs/demo-script.md). Go-to-market: [docs/go-to-market.md](docs/go-to-market.md).

## Keys

The local chain uses public dev keys (`//Alice`, `//FluxOwner`, …), which are worthless
anywhere else. Flux refuses to use them on any other network. Real keys go in `FLUX_KEY_*`
environment variables and are never written to disk by Flux.

## Layout

`src/core` (btauth/1, receipts, weights, chain), `src/gateway`, `src/miner`, `src/validator`,
`src/examples/invoice`, `src/cli`, `python` (official-SDK helpers), `test`, `phase0`
(feasibility checks), `docs`.

## License

MIT
