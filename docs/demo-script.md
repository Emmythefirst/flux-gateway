# Flux: 90-second demo video script

Recorded on a local subtensor chain. Two windows: a terminal on the left, the dashboard
(`http://127.0.0.1:8080/`) on the right. Record with commit-reveal on:
`npm run flux -- demo --commit-reveal`. This needs live drand; CI runs it on every push. On a
slow connection use plain `npm run flux -- demo`, which runs with commit-reveal off (see
[real-vs-simulated](real-vs-simulated.md)).

## 0:00–0:12 Problem
**Show:** the dashboard, empty.
**Say:** "Subnet owners want to sell their subnet's output. An ordinary API gateway handles keys
and billing, but it can't tell whether a miner's answer was any good, and the chain never learns
which miner did the paid work."

## 0:12–0:25 Before
**Show:** the two miners on the dashboard: UID 2 extracts invoices correctly; UID 3 drops a line
item but still reports the original total.
**Say:** "Put these two behind an ordinary gateway, and a customer can be sold the wrong answer,
and both miners get paid the same."

## 0:25–0:55 Action
**Run:** `npm run flux -- demo --gamma --commit-reveal`
**Show,** in the terminal as each step turns green, with the dashboard updating beside it:
1. A customer, using only the official `btcli`, finds Flux on chain, mints gamma, and spends 1
   gamma at Flux. The dashboard's customer balance appears.
2. `btcli service call extract-invoice` sends one invoice. Flux sends it to both miners.
3. The owner's check rejects UID 3: *line items sum to 466.92 but total is 817.02*. Open that
   request on the dashboard to show both signed receipts.
4. The customer gets UID 2's answer and is charged one cent. A repeat with the same idempotency
   key is not charged again.

## 0:55–1:20 The "aha"
**Show:** step 5 in the terminal.
**Say:** "The validator verifies every receipt against the chain, re-checks the answer itself, and
compares each miner's own log with the receipts, so the gateway can't quietly withhold one. Its
weights are timelock-encrypted. The chain stores the commit, and once the drand round arrives, the
chain reveals it by itself."
**Show:** the dashboard's Miners table: weight 100% for UID 2, 0% for UID 3, then the same split in
incentive after the epoch.
**Say:** "Paid customer traffic, checked answer by answer, became on-chain reward for the miner who
did the work."

## 1:20–1:30 Close
**Show:** the README with the CI badge.
**Say:** "Flux: every answer checked, every miner call receipted, rewards that follow real work.
It runs with one command, as the subnet owner or as a validator on someone else's subnet. Open
source, and tested end to end on every push."
