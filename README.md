# Flux

A gateway for Bittensor subnet owners. Sell your subnet's output to customers, check every
miner answer before it is returned, keep a signed receipt for every miner call, and let
validators reward miners from those receipts.

An ordinary API gateway handles keys, limits and billing. Flux also checks each answer and
records which miner produced it, so rewards follow real, paid work.

> Status: early prototype for the 2026 Bittensor Global Hackathon (Track 2). It runs
> against a **local** subtensor chain. Testnet comes next. It never uses mainnet.

## Quick start

Needs Node 22.13+ and Docker. The Python tests also need [uv](https://docs.astral.sh/uv/).

```bash
npm install
npm run flux -- demo      # ONE command: fresh local chain, subnet, 2 miners, gateway, validator,
                          # then all five loop steps with PASS/FAIL for each (about 2 minutes)
npm test                  # unit tests (run `npm run py:setup` first for the Python interop tests)
npm run flux -- start     # or: keep the whole stack running for your own requests
```

## The loop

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

What is real and what is not: [docs/real-vs-simulated.md](docs/real-vs-simulated.md).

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
