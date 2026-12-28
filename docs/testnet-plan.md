# Testnet plan: one run with commit-reveal on

Goal: run the five-step loop once on the public Bittensor **testnet**, with commit-reveal **on**
(the default), and see the good miner's weight revealed by the chain. Never mainnet, never real TAO.

Live values read from testnet on 26 Dec 2026 (runtime spec 602, the same as the local image):

| Item | Value |
|---|---|
| WebSocket endpoint | `wss://test.finney.opentensor.ai:443` (btcli network name `test`) |
| Subnet registration (lock) cost | 1 TAO (`btcli subnet create-cost --network test`) |
| New subnets | one every 720 blocks (about 2.4 h), **network-wide**, and slots are being taken |
| Neuron registration (burn) | 0.0005 TAO on an old subnet; about 1 TAO and rising on a **new** one |
| Start-call delay | 0 blocks |
| Commit-reveal on a subnet | on, reveal period 1 epoch |
| Tempo | 99 blocks, about 20 minutes at 12 s per block |
| Weights rate limit | 100 blocks, about 20 minutes |
| Admin freeze window | 10 blocks (owners can change hyperparameters, unlike on localnet) |
| Drand pulses | advancing (4 rounds in 9 s), so timelocked commits can reveal |
| Faucet | none |

## 1. Getting testnet TAO

There is no testnet faucet. Test TAO is handed out by people in the Bittensor community Discord.

1. Make a testnet-only wallet. It must never hold real TAO, and it is never used on mainnet:
   ```bash
   npm run py:setup                         # once, installs btcli 11.3.17 into .venv
   .venv/bin/btcli wallet create -w flux-testnet-owner -H default --type standard --crypto-type sr25519
   ```
   btcli prints the mnemonics. Write them down offline. Never paste them into chat, an issue, a
   commit or the Discord.
2. Get the **coldkey address** (public, safe to share):
   ```bash
   .venv/bin/btcli wallet show -w flux-testnet-owner -n test
   ```
3. Join the Bittensor community Discord and post in the testnet TAO request thread that the
   official guide links to (https://discord.com/channels/799672011265015819/1107738550373454028/threads/1331693251589312553,
   from https://guides.learnbittensor.org/evm-tutorials/evm-testnet-with-metamask-wallet). If that
   thread is closed, follow the pinned testnet-TAO post in the server's FAQ channel.
4. What to post: one short message with your coldkey address, the amount (**25 test TAO**, see
   below), and what it's for, e.g. "Building Flux (subnet gateway) for the 2026 Bittensor Global
   Hackathon, Track 2. Need 25 testnet TAO to register a test subnet with 2 miners and 1 validator:
   <address>".
   The hackathon organisers on HackQuest are a second place to ask.
5. **Safety:** anyone who DMs you offering TAO or "support" is an impostor. Share only the address.
   No one legitimate needs your mnemonic or a payment.
6. Check that it arrived: `.venv/bin/btcli wallet balance -w flux-testnet-owner -n test`

### How much to ask for: 25 test TAO

Measured on 26 Dec 2026 with `btcli subnet create-cost --network test` (1 TAO) and
`btcli subnet burn-cost <netuid> --network test`, plus the newest testnet subnets:

| Cost for one run | TAO | Kept or spent |
|---|---|---|
| Subnet lock (`create-cost`) | 1.00 | spent (it seeds the subnet's pool) |
| Owner hotkey registration | 0 | it is UID 0 automatically |
| Register validator + 2 miners **right after creation** | about 3.84 (1.00 + 1.26 + 1.58) | spent (burned) |
| Validator stake for a permit | 2.00 | kept: can be unstaked later |
| Customer deposit for the TAO demo | 1.00 | kept: it goes to our own billing key |
| Gamma demo mint | 1.00 | spent (alpha burned for gamma) |
| Transaction fees (about 40 extrinsics) | about 0.10 | spent |
| **Total for one run** | **about 9** | about 6 spent, about 3 recoverable |

Why registration is the big item: `burn-cost` on an old subnet is the 0.0005 TAO floor, but a
**new** subnet starts at about 1 TAO per registration and rises about 26% with each one. It then
halves roughly every 1.3 hours (testnet subnet 795: 1.07 TAO at 0.7 h; 794: 0.21 at 3.1 h;
790: 0.0008 at 12.7 h). Waiting about 12 hours after creating the subnet makes the three
registrations almost free. Registering at once costs about 3.84 TAO.

25 TAO covers one run (about 9), a full second attempt (about 9), and a buffer for a higher
lock cost or burn price. With the 12-hour wait, about 5 TAO would cover one run.

### The real blocker: one new subnet every 720 blocks, network-wide

`RegisterNetwork` is rate-limited by a single global `NetworkLastRegistered`
(pallets/subtensor/src/utils/rate_limiting.rs), so all of testnet gets one new subnet every 720
blocks (about 2.4 hours). Testnet subnets 788–795 were created at block intervals of 720, 720,
727, 721, 721, 721 and 720, so every slot is being claimed as soon as it opens. To create a subnet
we have to submit at the block the limit ends, and may still lose the race. That costs only a
fee, but it means waiting another 2.4 hours. An existing subnet from the organisers would avoid
this entirely (see the message below).

### Message to the HackQuest organisers

> Hi! I'm building **Flux** for the 2026 Bittensor Global Hackathon, Track 2 (Developer Tools &
> Infrastructure). It is a gateway that checks every miner answer, keeps signed receipts, and
> lets a validator set weights from them. It already runs end to end on a local chain. I'd like
> to run it once on **testnet** with commit-reveal on.
>
> Do you provide participants with either:
> 1. an existing **testnet subnet** we can use (owner access, or a validator slot), or
> 2. **test TAO**? I need about 25: 1 for the subnet lock, about 4 for registering one
>    validator and two miners, 2 for validator stake, and the rest for test payments and a retry.
>
> Testnet subnet creation is limited to one every 720 blocks network-wide, and every slot seems
> to be taken as it opens, so an existing subnet would help most. My testnet coldkey address is
> `<address>`. Thank you!

If they offer a subnet we don't own: the services standard also lets a **validator** with a
permit publish a service. Flux would then sign receipts with that validator hotkey, so the
receipt check would need to trust it instead of the owner hotkey (a small configuration change).

## 2. Preferred: run on a Track 1 team's subnet (no subnet registration)

Flux can run as a **validator's service** on a subnet someone else owns. The services standard
lets any hotkey with a validator permit publish a service. Nothing here needs owner rights or
sudo, and it avoids the subnet-registration race. `npm run flux -- demo --hosted` runs exactly
this on the local chain: a separate "host team" owns the subnet and runs its own miner, and Flux
joins as a validator.

What the host team needs to agree to: we register one validator and two miners on their subnet,
our validator sets weights (only on our two miners), and, if they want customers to pay in gamma,
they turn on `gamma_enabled` for their subnet (owner hyperparameter).

```bash
# 1. keys: one btcli wallet per role, standard sr25519 (validator, good miner, bad miner)
.venv/bin/btcli wallet create -w flux-validator -H default --type standard --crypto-type sr25519
.venv/bin/btcli wallet create -w flux-miner-good -H default --type standard --crypto-type sr25519
.venv/bin/btcli wallet create -w flux-miner-bad  -H default --type standard --crypto-type sr25519
# 2. fund the three coldkeys with test TAO (see the cost table above; registration burns vary)
# 3. put the mnemonics in .env.testnet (gitignored), chmod 600, then load them:
#    FLUX_KEY_VALIDATOR_COLD, FLUX_KEY_VALIDATOR_HOT, FLUX_KEY_MINER_GOOD_COLD, FLUX_KEY_MINER_GOOD_HOT,
#    FLUX_KEY_MINER_BAD_COLD, FLUX_KEY_MINER_BAD_HOT
set -a; . ./.env.testnet; set +a
# 4. a public https url for the gateway (testnet clients only call https on public hosts); free:
cloudflared tunnel --url http://localhost:8080        # prints https://<random>.trycloudflare.com
# 5. configure, join, run
export FLUX_HOME=.flux/testnet
npm run flux -- init --network test --netuid <their netuid> --public-url https://<random>.trycloudflare.com
npm run flux -- setup --stake 2     # register, serve axons, stake for a permit, publish the service
npm run flux -- start               # miners, gateway, validator (commit-reveal handled automatically)
```

`flux setup` funds nothing. If a coldkey is short, it lists each address with the amount it
needs at the subnet's current burn price. The miner axons are registered as `127.0.0.2`, so only
our own validator can reach them, and that limitation is stated wherever this run is shown.

## 3. What must be built first (if we own the subnet instead)

| Piece | Why |
|---|---|
| `flux testnet-setup` | The local bootstrap uses sudo (`//Alice`), which testnet doesn't have. Testnet setup is owner-signed only: fund the role keys from the owner coldkey, register the subnet, `start_call`, register 3 neurons, serve the 2 miner axons, stake the validator. It must be idempotent, so a failed step can simply be rerun. |
| Keys from env | Each role is a separate btcli key. Mnemonics go in a local `.env.testnet` (gitignored, `chmod 600`), loaded as `FLUX_KEY_*`. Flux already refuses `//Flux…` dev keys off localnet. |
| Commit-reveal path | The validator already calls `python/set_weights.py` (official SDK, timelock commit) when commit-reveal is on. It has only been tried on localnet, where drand stalled. |
| Public RPC budget | Public endpoints allow about 1 request per second per IP. The metagraph refresh, deposit scanner and validator must batch reads and slow their polling (for example a 60 s metagraph refresh). |
| Testnet demo mode | Timeouts in hours rather than minutes, and step 5 waits for the *revealed* weights. |

Miner axons: the gateway, miners and validator all run on this one machine, so the miners register
`127.0.0.2`. The chain allows that and it is reachable locally. That is a known limitation of this
run (other validators couldn't reach these miners), and it will be labelled that way.

## 4. The run (about 1.5–2 hours, mostly waiting on chain timing)

| Time | Step |
|---|---|
| 0:00 | `flux testnet-setup`: subnet, start_call, 3 neurons, axons, validator stake. Check that commit-reveal is **on**. |
| 0:05 | Start the miners, gateway and validator against testnet. |
| 0:05 | Customer deposits 1 test TAO. The gateway credits it after finality (about 12–24 s). |
| 0:06 | Paid request: both miners called, bad answer rejected, good answer returned, 0.01 TAO charged, duplicate not charged. |
| ~0:20 | First weights allowed (100 blocks after registration). The validator commits through the Python SDK, and the chain stores a **timelocked commit**, not plaintext weights. |
| ~0:20–1:00 | Reveal: the chain decrypts the commit once the drand round for the reveal epoch arrives (1 epoch, about 20 min, aligned to the tempo). |
| after reveal | Read `Weights[netuid][validator]` = `[[good, 65535], [bad, 0]]`, matching the weights recomputed from verified receipts. |
| next epoch | Incentive: good miner > bad miner. |

Pass criteria are the same as `flux demo`, plus three more:
- a timelocked commit is seen on chain before the reveal
- plain `set_weights` is refused while commit-reveal is on
- the revealed weights equal the weights computed from the receipts

## 5. Timing, measured on testnet (read-only)

Several checks depend on block timing: the audit sample waits for a later block, and a receipt's block
must not be older than a tolerance. The values for 12-second chains were checked against the live
testnet with a probe that only reads public blocks (no keys, no TAO):

```bash
npx tsx scripts/testnet-timing.ts            # wss://test.finney.opentensor.ai:443, last 60 blocks
```

Measured on 28 Dec 2026 (two runs):

| | Measured | What Flux needs |
|---|---|---|
| Block interval | 11.996–12.004 s (mean 12.000 s) | the 3-block audit delay must exceed tolerance + skew: 36.0 s > 30 s |
| Honest receipt's block age | ≤ 12.0 s + 5 s miner timeout = 17.0 s | within the 25 s tolerance (was 20 s; raised after this measurement for margin) |
| Finality lag | 2–3 blocks | the sample is decided 60–72 s after a request; validators wait for it |
| Old block bodies | readable 1,000, 10,000 and 100,000 blocks back | validators read block timestamps from bodies, not from pruned state |

## 6. Risks

- Losing the race for a subnet slot (one every 720 blocks network-wide). Submit as the limit
  ends. If we lose, wait 2.4 hours, or use a subnet from the organisers.
- The public RPC rate-limits our polling. Back off, or run a lite node (free, but slow to sync on
  this connection).
- The reveal doesn't happen. Check that `drand.lastStoredRound` advances and that the commit is in
  `TimelockedWeightCommits`, then compare with what the Python SDK expects.
