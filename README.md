# Flux

Bittensor subnets produce useful work, but there's no simple way to sell it: an ordinary API gateway
can't tell a good miner answer from a bad one, and the chain never learns which miner did the paid work.
**Flux checks every answer before the customer gets it, charges only for answers that pass, and turns signed receipts into on-chain rewards.**

[![ci](https://github.com/Emmythefirst/flux-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Emmythefirst/flux-gateway/actions/workflows/ci.yml)

![The Flux dashboard during one real run: a request arrives, both miners answer, the bad answer is rejected with its reason, the customer is charged for the good one, and the weights land on chain at 100% / 0%.](docs/dashboard.gif)

*One real run on a local chain: request in, both answers side by side, the bad one rejected with its
reason, the charge, and the weights on chain (100% / 0%).*

## Try it

You need **Node 22.13+** and **Docker** (usable without `sudo`). The first run downloads the official
local chain image.

```bash
npm install
npm run flux -- start        # local chain, subnet, 2 miners, gateway, validator; dashboard at http://localhost:8080/
npm run flux -- request      # in a second terminal: send a real invoice (paid with a prepaid token) and watch it on the dashboard
```

Or check the whole loop in one command, with PASS/FAIL for each step (about 2 minutes, fresh chain):

```bash
npm run flux -- demo                  # paid with test TAO and an API key
npm run flux -- demo --gamma          # paid with gamma by a customer using the official btcli (run `npm run py:setup` once)
npm run flux -- demo --commit-reveal  # with commit-reveal on, as CI runs it (needs live drand)
npm run flux -- demo --hosted         # Flux as a validator's service on a subnet another team owns
npm run flux -- demo --multi          # five gateways: starving a miner, faking failures, deleting audit data, lying about scores; all caught
npm run flux -- demo --sampling       # four miners, two per request, picked by the payload and a beacon; a steering gateway is caught
npm run flux -- demo --consensus      # free text judged by consensus: canaries beat a wrong majority; a gateway leaking them is caught
npm test                              # 135 unit tests, including parity with the official Python SDK
```

Ports used: 9944/9945 (chain), 8080 (gateway and dashboard), 8091/8092 (miners), and for `--multi`,
`--sampling` and `--consensus` also 8081–8084 (more gateways) and 8093–8095 (more miners). npm may warn that
`esbuild` has an install script that wasn't run; it isn't needed. `flux demo` always replaces the
local chain container, keeps its state in `.flux/demo/`, and exits non-zero if any step fails.

## How it works

![Flux architecture](docs/architecture.svg)

1. A customer calls the gateway: with an API key (paying with test TAO deposited on chain), or by
   signing with a hotkey that spent **gamma** at Flux (Bittensor's subnet-service standard, so
   `btcli service call` works with no Flux-specific client). Customers can also prepay with blind-signed
   tokens, so the gateway can't link a request to the account that paid for it.
2. The gateway sends the request to every miner (or, on a large subnet, to `k` miners picked by the
   payload and a hash-chain beacon the gateway committed to, not by the gateway), signed with btauth/1.
3. The subnet owner's checker, `check(request, response) -> { pass, score, reason }`, scores each
   answer. The example task is invoice extraction: schema, line maths, total, and every field found
   in the source text.
4. The customer gets the best passing answer and is charged only if an answer passed. Every miner
   call gets a gateway-signed receipt; miners sign their answers too.
5. The validator sets weights **from verified, paid receipts only**, weighted by how the customer
   paid (gamma burns real value and always counts; transfers to the operator count only on the local
   chain). It can score from **several gateways**, trusting each separately. A gateway is dropped if
   any check fails:
   - its signer isn't allowed by the chain
   - a re-check disagrees: of any request, from the miners' own copies, or of the requests a later
     block sampled, from the gateway's store (or those bodies are gone)
   - miners' own call logs show withheld receipts
   - its receipts show it left out an assigned miner (starvation), or called one that wasn't (steering)
   - it claims miners failed calls they never received
   - its receipts contradict the validator's hidden tests

   The checks never add to a miner's score.

Validators written in Python can verify a gateway and get the same weights with
[`python/flux_verify`](python/flux_verify/__init__.py) (`python -m flux_verify --gateway URL --netuid N`).
Subnets without a single checkable answer can use the consensus checker. Its votes are weighted by
each miner's record on canaries (known-answer requests), so a majority that's wrong together loses;
see [docs/writing-checkers.md](docs/writing-checkers.md). What a dishonest gateway can still do is in
[docs/real-vs-simulated.md](docs/real-vs-simulated.md#still-trusted-and-what-an-attacker-could-still-do).

## What's real vs local-only

| Real (same code and runtime as testnet) | Local-only, and why |
|---|---|
| The chain: the official subtensor node image (runtime spec 602, the same as testnet), real extrinsics and storage | **Fast blocks** (0.25 s), so a 100-block rate limit takes 25 s instead of 20 min |
| Test TAO deposits, credited only from finalized blocks | **Dev keys** (`//Alice`, `//Flux…`): public and worthless elsewhere. Flux refuses them on other networks |
| btauth/1 signatures, checked against official test vectors and the official Python SDK | **Tempo 100 in CI** (testnet uses 99). The chain reveals a timelocked commit only during one epoch; the localnet default (tempo 10) makes that window 2.5 s, too short for drand to arrive. Tempo 100 gives about 25 s |
| Commit-reveal weights: a timelocked commit the chain reveals itself once the drand round arrives, proven in CI on every push | **Plain `flux demo` and `flux start` run with commit-reveal off** (an owner setting), because the local node fetches drand over the network and stalls on slow connections |
| Gamma: `set_service`, mint, spend, `GammaSpent`, and btcli discovery and calls | **The TAO/USD price for gamma is simulated** by a dev oracle; testnet has a real one. **Transfer-paid requests count towards weights** only on the local chain; on real networks only gamma-paid ones do by default |
| Incentive: the chain's own Yuma consensus output | **Sudo for local setup** (freeze window, gamma switch, oracle); testnet doesn't need it |

Details, including what an attacker could still do: [docs/real-vs-simulated.md](docs/real-vs-simulated.md).

## More

- What a dishonest gateway, owner or miner can still do: [docs/real-vs-simulated.md](docs/real-vs-simulated.md#still-trusted-and-what-an-attacker-could-still-do)
- Writing a checker, including for AI output: [docs/writing-checkers.md](docs/writing-checkers.md)
- Paying with gamma and the services standard: [docs/gamma-and-services.md](docs/gamma-and-services.md)
- Testnet plan, test TAO costs, and running on a Track 1 team's subnet: [docs/testnet-plan.md](docs/testnet-plan.md)
- Demo video script: [docs/demo-script.md](docs/demo-script.md) · Go-to-market: [docs/go-to-market.md](docs/go-to-market.md)
- Keys: real keys go in `FLUX_KEY_*` environment variables and are never written to disk by Flux.
- Layout: `src/core` (btauth/1, receipts, weights, chain), `src/gateway`, `src/miner`,
  `src/validator`, `src/examples/invoice`, `src/cli`, `dashboard`, `python` (official-SDK helpers),
  `test`, `phase0` (feasibility checks), `docs`.

Built for the 2026 Bittensor Global Hackathon, Track 2. It never touches mainnet. MIT licensed.
