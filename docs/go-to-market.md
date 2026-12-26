# Flux: go-to-market

## Who it's for

**Subnet owners who want revenue from outside Bittensor.** A subnet with useful output (extraction,
inference, search, scoring) has no simple way to sell it to businesses and to prove that the
miners being rewarded did the paid work. Flux is the layer between the customer and the miners.

**Validators who already run an API business** on someone else's subnet. Flux runs as a
validator's service, with no owner rights needed.

## The problem, in one line

Customers pay for answers they can't verify, and the chain rewards miners it can't connect to real
customer value.

## What Flux does differently

| An ordinary API gateway | Flux |
|---|---|
| Keys, limits, billing | The same, plus a check on **every** answer before it's returned |
| Charges for every call | Charges **only when an answer passes** the owner's check |
| Logs on a server | **Signed receipts** for every miner call, verifiable against the chain |
| Nothing for the chain | Validators set weights **from verified, paid receipts**, so rewards follow real work |
| Trust the operator | Validators re-check samples, send hidden tests, and compare miners' own logs to catch withheld receipts |
| Its own client | A **Bittensor subnet service**: customers use the official `btcli` and pay with gamma |

## How it's adopted

1. **Drop-in for an owner.** Write one function, `check(request, response) -> {pass, score,
   reason}`. Run `flux start`. The invoice example is about 50 lines.
2. **Discovery for free.** Flux publishes its services document on chain, so `btcli service list`
   and the Python SDK find it without any marketing site.
3. **Payment rails that already exist.** Test TAO deposits today; gamma (dollar-valued credits)
   through the services standard. No card processor, no new token.

## Business model (open source core)

- **Free and open source:** the gateway, the checker interface, receipts, and the validator.
- **Paid later, hosted:** managed gateway hosting, a public https endpoint, uptime, and dashboard
  history for owners who don't want to run infrastructure. Priced as a small share of the gamma
  spent through the service.
- **Paid later, checkers:** ready-made checkers for common task types (structured extraction,
  JSON-schema output, retrieval grounding).

## First customers

1. **Track 1 teams from this hackathon.** Each new subnet needs a way to sell its output. Flux can
   run on their subnet as a validator's service, so it can be offered to them straight away.
2. **Subnets with deterministic or checkable output** (extraction, code, data cleaning), where
   a checker is easy to write and the value of "only pay for passing answers" is obvious.
3. **Validators already reselling subnet output**, who gain receipts and checkable quality.

## Why now

Bittensor SDK v11 replaced Axon/Dendrite with plain signed HTTP (btauth/1) and introduced the
subnet-service standard and gamma. Flux is built on exactly these primitives, so it fits the way
subnets are now expected to sell their output.

## Milestones

| When | What |
|---|---|
| Done | Five-step loop end to end; CI with commit-reveal on; gamma and btcli; validator's-service mode; dashboard |
| Next | Testnet run on a Track 1 team's subnet |
| Then | Two more example checkers; hosted gateway beta for three subnet owners |
