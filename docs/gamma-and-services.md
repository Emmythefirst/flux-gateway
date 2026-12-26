# Paying with gamma: Flux as a Bittensor subnet service

Flux implements the subnet-service standard from the subtensor docs (`docs/guides/services.mdx`
and `docs/guides/gamma.mdx`). A customer can pay with **gamma** and use Flux through the official
`btcli` or Python SDK. No Flux account or API key is needed.

## How a customer pays and calls

```bash
btcli service show --netuid 2                       # finds Flux: the subnet owner's service
btcli gamma mint --netuid 2 --hotkey spend --amount-tao 1
btcli gamma spend --netuid 2 --service-hotkey <flux hotkey> --amount-gamma 1 -H spend
btcli service balance --netuid 2 -H spend          # credited_usd 1.00, remaining_usd 1.00
btcli service call --netuid 2 -H spend extract-invoice --text "$(cat invoice.txt)"
```

`npm run flux -- demo --gamma` runs exactly this as a customer would, then checks all five loop steps.

## What Flux does

| Standard | Flux |
|---|---|
| Owner publishes the document url on chain | `set_service(netuid, owner hotkey, http://…/services.json)`, done by `flux start` / `flux demo` |
| Services document | `GET /services.json`: name, description, `publishers` (netuid and owner hotkey), an `openapi` service, `payments: [{type: gamma, signature: btauth/1, balance}]`, `pricing`, `docs`, `keys.create` |
| OpenAPI 3 spec | `GET /openapi.json`: a `btauth` security scheme on `X-Bittensor-Signature`, operations `extractInvoice`, `createApiKey`, `getBalance`, `getInfo` (open), and an optional `Idempotency-Key` header (btcli shows it as `--idempotency-key`) |
| Accept gamma | At every **finalized** block, for each `GammaSpent` event at the Flux hotkey on its subnet, Flux reads the hotkey's `GammaSpent` total and credits only the increase. It stores `RegisteredSubnetCounter` with each total and starts again from zero if the subnet was re-registered. Re-reading a block credits nothing. |
| Signed requests | btauth/1, signed by the spending hotkey with the Flux hotkey as receiver. Requests are paid from that hotkey's credit. |
| Balance url | `GET /v1/gamma/balance?hotkey=<ss58>` returns `{hotkey, credited_usd, used_usd, remaining_usd}` as decimal strings |
| Can't pay | HTTP 402 `{ "error": "insufficient_balance" }`, and no work is done |
| API keys | `createApiKey` (signed by the hotkey) returns a key for tools that can't sign. The key draws on that hotkey's gamma. |

Price: 0.01 gamma (one US cent) per **passing** answer. A request where no miner passes costs
nothing, the same rule as test-TAO billing.

## Local chain vs testnet

| | Local chain | Testnet (checked 26 Dec 2026) |
|---|---|---|
| Gamma on network-wide | root (`//Alice`) turns it on | already on |
| TAO/USD price | **SIMULATED**: a dev oracle appointed by root feeds a fixed $400/TAO every 30 s | real oracle, fed every block (about $179/TAO) |
| Gamma on for the subnet | owner hyperparameter | owner hyperparameter |
| `set_service`, mint, spend, `GammaSpent` | real extrinsics and storage | the same |
| btcli | reaches `http://127.0.0.1` services because the chain is local | services must use https on a public host |
