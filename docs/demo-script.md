# Flux: 90-second demo script

Total running time: about 90 seconds. Recorded in a terminal against a local subtensor chain.
Record with `npm run flux -- demo --commit-reveal` (commit-reveal on, as in CI) when the connection
is fast enough for drand. Otherwise use plain `flux demo`, which runs with commit-reveal off (see
[real-vs-simulated](real-vs-simulated.md)).

## 0:00–0:15 Problem
**Say:** "A subnet owner wants to sell their subnet's output to customers. Today they can put an
ordinary API gateway in front of the miners: keys, limits, billing. That gateway can't tell
whether a miner's answer was any good, and the chain never learns which miner did the paid work."

## 0:15–0:30 Before
**Show:** two miners on subnet 2. One extracts invoices correctly. The other drops a line item
but still reports the original total.
**Say:** "With an ordinary gateway, the customer can get the bad answer and pay for it, and both
miners are rewarded the same."

## 0:30–0:60 Action
**Run:** `npm run flux -- demo --commit-reveal`
**Show, in order:**
1. The customer deposits 1 test TAO on chain, and the gateway credits it after finality.
2. The customer sends one invoice with an API key.
3. Flux sends it to both miners. The owner's checker rejects one answer:
   `line items sum to 13.50 but total is 25.50`.
4. The customer gets the correct fields and is charged 0.01 TAO, only because an answer passed.
5. The same request is sent again with the same Idempotency-Key, and it is not charged again.

## 0:60–0:80 The "aha"
**Show:** the validator's log. It checks every receipt's signature, re-checks a sample of the
answers itself, and sends its own hidden invoice to each miner. Then it sets weights on chain.
**Show:** the on-chain readout, `Incentive: good miner 100%, bad miner 0%`.
**Say:** "Paid customer traffic, checked answer by answer, turned into on-chain rewards for the
miner who actually did the work."

## 0:80–0:90 Close
**Say:** "Flux is a gateway for subnet owners: every answer checked, every miner call receipted,
rewards that follow real work. It's open source and runs with one command."
