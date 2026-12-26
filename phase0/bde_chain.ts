// Phase 0 checks (b), (d), (e) against a LOCAL subtensor chain, pure TypeScript (@polkadot/api).
// LOCAL ONLY: all keys are public dev-URI keys (//FluxOwner ...), worthless outside a localnet.
//   b. create subnet, start emissions, register 1 validator + 2 miners, serve miner axons
//   d. set weights from validator, read back; probe commit-reveal + rate limit behaviour
//   e. customer -> gateway test-TAO transfer, detected from finalized-block events (with dedupe)
import { ApiPromise, WsProvider, Keyring } from '@polkadot/api'
import type { KeyringPair } from '@polkadot/keyring/types'
import type { SubmittableExtrinsic } from '@polkadot/api/types'

const WS = process.env.WS ?? 'ws://127.0.0.1:9944'
const TAO = 1_000_000_000n
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)

const api = await ApiPromise.create({ provider: new WsProvider(WS), noInitWarn: true })
const kr = new Keyring({ type: 'sr25519', ss58Format: 42 })
const k = (uri: string) => kr.addFromUri(uri)
const alice = k('//Alice'), bob = k('//Bob')
const owner = { cold: k('//FluxOwner'), hot: k('//FluxOwner/hot') }
const vali = { cold: k('//FluxValidator'), hot: k('//FluxValidator/hot') }
const good = { cold: k('//FluxMinerGood'), hot: k('//FluxMinerGood/hot') }
const bad = { cold: k('//FluxMinerBad'), hot: k('//FluxMinerBad/hot') }
const customer = k('//FluxCustomer'), gateway = k('//FluxGatewayBilling')

/** Sign, submit, wait for inclusion; throw decoded dispatch error. Returns events + block hash. */
async function send(tx: SubmittableExtrinsic<'promise'>, who: KeyringPair, label: string, finalized = false) {
  return new Promise<{ events: any[]; blockHash: string }>((resolve, reject) => {
    tx.signAndSend(who, ({ status, events, dispatchError }) => {
      if (dispatchError) {
        let msg = dispatchError.toString()
        if (dispatchError.isModule) { const d = api.registry.findMetaError(dispatchError.asModule); msg = `${d.section}.${d.name}` }
        return reject(new Error(`${label}: ${msg}`))
      }
      if ((finalized && status.isFinalized) || (!finalized && status.isInBlock)) {
        const blockHash = (finalized ? status.asFinalized : status.asInBlock).toHex()
        // sudo wraps the inner result in Sudid
        for (const { event } of events) if (event.section === 'sudo' && event.method === 'Sudid') {
          const r: any = event.data[0]; if (r.isErr) { const e = r.asErr; const d = e.isModule ? api.registry.findMetaError(e.asModule) : null; return reject(new Error(`${label}: sudo inner ${d ? d.section + '.' + d.name : e.toString()}`)) }
        }
        resolve({ events: events.map(e => e.event), blockHash })
      }
    }).catch(e => reject(new Error(`${label}: ${e.message}`)))
  })
}
const q: any = api.query.subtensorModule
const tx: any = api.tx.subtensorModule
const block = async () => (await api.rpc.chain.getHeader()).number.toNumber()
const waitBlocks = async (n: number) => { const t = (await block()) + n; while ((await block()) < t) await new Promise(r => setTimeout(r, 250)) }
const free = async (a: string) => BigInt((await api.query.system.account(a)).data.free.toString())

log('connected', (await api.rpc.system.chain()).toString(), 'spec', api.runtimeVersion.specVersion.toNumber(), 'block', await block())

// ---------- b. fund roles ----------
const fund: [KeyringPair, bigint][] = [[owner.cold, 3000n], [vali.cold, 2000n], [good.cold, 100n], [bad.cold, 100n], [customer, 50n],
  [owner.hot, 1n], [vali.hot, 1n], [good.hot, 1n], [bad.hot, 1n]]
await send(api.tx.utility.batchAll(fund.map(([p, amt]) => api.tx.balances.transferKeepAlive(p.address, amt * TAO))), alice, 'fund')
log('b: funded owner/validator/miners/customer from Alice')

// ---------- b. create subnet ----------
const before = Number((await q.totalNetworks()).toString())
const lock = (await (api.call as any).subnetRegistrationRuntimeApi?.getNetworkRegistrationCost?.())?.toString()
const reg = await send(tx.registerNetwork(owner.hot.address), owner.cold, 'registerNetwork')
const added = reg.events.find(e => e.method === 'NetworkAdded')
const netuid = added ? Number(added.data[0].toString()) : before
log('b: registerNetwork ok -> netuid', netuid, 'lock cost rao', lock ?? '(n/a)', 'events', reg.events.map(e => e.method).join(','))

// start_call (activates emissions). May need StartCallDelay blocks after registration.
const delay = Number((await q.startCallDelay?.())?.toString() ?? '0')
log('b: StartCallDelay', delay, 'blocks; waiting')
for (let i = 0; ; i++) {
  try { await send(tx.startCall(netuid), owner.cold, 'startCall'); log('b: startCall ok'); break }
  catch (e: any) { if (i > 200 || !/NeedWaitingMoreBlocksToStarCall|NeedWait/i.test(e.message)) throw e; await waitBlocks(Math.max(10, Math.ceil(delay / 20))) }
}

// burned register validator + 2 miners (each coldkey signs for its hotkey)
for (const [name, r] of [['validator', vali], ['minerGood', good], ['minerBad', bad]] as const) {
  const burn = (await q.burn(netuid)).toString()
  await send(tx.burnedRegister(netuid, r.hot.address), r.cold, `burnedRegister ${name}`)
  log(`b: burnedRegister ${name} ok (burn ${burn} rao)`)
}
const uidOf = async (hot: string) => { const u = await q.uids(netuid, hot); return u.isSome ? Number(u.unwrap().toString()) : -1 }
const uids = { owner: await uidOf(owner.hot.address), validator: await uidOf(vali.hot.address), good: await uidOf(good.hot.address), bad: await uidOf(bad.hot.address) }
log('b: UIDs', JSON.stringify(uids), 'SubnetworkN', (await q.subnetworkN(netuid)).toString())

// miners publish where to reach them (ip 127.0.0.1 as u128, port), signed by hotkey
const ip = (127n << 24n) | 2n // chain rejects exactly 127.0.0.1 (InvalidIpAddress=custom 11); 127.0.0.2 is still loopback
await send(tx.serveAxon(netuid, 1, ip, 8091, 4, 0, 0, 0), good.hot, 'serveAxon good')
await send(tx.serveAxon(netuid, 1, ip, 8092, 4, 0, 0, 0), bad.hot, 'serveAxon bad')
const ax = await q.axons(netuid, good.hot.address)
log('b: serveAxon ok; good miner axon on chain:', JSON.stringify(ax.toJSON()))

// validator stake -> permit at next epoch
await send(tx.addStake(vali.hot.address, netuid, 1000n * TAO), vali.cold, 'addStake validator')
log('b: validator staked 1000 TAO; waiting for an epoch to recompute validator permits (tempo', (await q.tempo(netuid)).toString(), 'blocks)')
const permitOf = async (uid: number) => ((await q.validatorPermit(netuid)).toJSON() as boolean[])[uid]
for (let i = 0; i < 120 && !(await permitOf(uids.validator)); i++) await waitBlocks(5)
log('b: validator permit =', await permitOf(uids.validator))

// ---------- d. weights ----------
const cr = (await q.commitRevealWeightsEnabled(netuid)).toString()
const wrl = (await q.weightsSetRateLimit(netuid)).toString()
const vkey = (await q.weightsVersionKey(netuid)).toString()
log('d: commitRevealWeightsEnabled', cr, 'WeightsSetRateLimit', wrl, 'versionKey', vkey, 'revealPeriodEpochs', (await q.revealPeriodEpochs?.(netuid))?.toString(), 'drand lastStoredRound', (await (api.query.drand as any).lastStoredRound()).toString())
const dests = [uids.good, uids.bad], weights = [65535, 0] // reward good miner only
try { await send(tx.setWeights(netuid, dests, weights, vkey), vali.hot, 'setWeights(CR on)'); log('d: plain setWeights accepted with CR on (unexpected)') }
catch (e: any) { log('d: plain setWeights with CR on ->', e.message, '(expected: CommitRevealEnabled)') }

// LOCALNET-ONLY: AdminFreezeWindow (10) >= tempo (10) means owner hparam changes are permanently frozen.
// Root sets the freeze window to 0. On testnet/mainnet tempo is 360 so the owner just waits for the window.
log('d: AdminFreezeWindow', (await q.adminFreezeWindow()).toString(), '>= tempo -> sudo sets it to 0 (localnet only)')
await send(api.tx.sudo.sudo(api.tx.adminUtils.sudoSetAdminFreezeWindow(0)), alice, 'sudo freeze window 0')
// owner turns commit-reveal off for the local demo (owner hparam; try owner, then sudo)
try { await send(api.tx.adminUtils.sudoSetCommitRevealWeightsEnabled(netuid, false), owner.cold, 'owner disable CR'); log('d: owner disabled commit-reveal') }
catch (e: any) { log('d: owner disable CR failed:', e.message, '-> using sudo'); await send(api.tx.sudo.sudo(api.tx.adminUtils.sudoSetCommitRevealWeightsEnabled(netuid, false)), alice, 'sudo disable CR'); log('d: sudo disabled commit-reveal') }

// Registration sets LastUpdate = registration block, so even a new validator waits WeightsSetRateLimit blocks.
const lu0 = Number(((await q.lastUpdate(netuid)).toJSON() as number[])[uids.validator])
log('d: validator LastUpdate', lu0, '(set at registration) -> first setWeights allowed at block', lu0 + Number(wrl), '; now', await block())
while ((await block()) < lu0 + Number(wrl)) await waitBlocks(5)
const sw = await send(tx.setWeights(netuid, [uids.good, uids.bad], [65535, 6553], vkey), vali.hot, 'setWeights')
log('d: setWeights ok, events', sw.events.filter(e => e.section === 'subtensorModule').map(e => e.method).join(','))
const row = (await q.weights(netuid, uids.validator)).toJSON()
log('d: read back Weights[netuid][validatorUid] =', JSON.stringify(row))
try { await send(tx.setWeights(netuid, [uids.good], [65535], vkey), vali.hot, 'setWeights again'); log('d: immediate 2nd setWeights accepted (rate limit not hit?)') }
catch (e: any) { log('d: immediate 2nd setWeights ->', e.message, `(rate limit ${wrl} blocks)`) }
const lastUpd = ((await q.lastUpdate(netuid)).toJSON() as number[])[uids.validator]
log('d: waiting until', Number(lastUpd) + Number(wrl), 'to clear the rate limit (block now', await block(), ')')
while ((await block()) < Number(lastUpd) + Number(wrl)) await waitBlocks(5)
await send(tx.setWeights(netuid, [uids.good, uids.bad], [65535, 0], vkey), vali.hot, 'setWeights after limit')
log('d: setWeights after rate limit ok; Weights row now', JSON.stringify((await q.weights(netuid, uids.validator)).toJSON()))
// wait one epoch and read consensus outputs (incentive) to show the good miner is rewarded
await waitBlocks(Number((await q.tempo(netuid)).toString()) + 2)
const inc = (await q.incentive(netuid)).toJSON?.() ?? (await q.incentive.entries?.()).map(([k, v]: any) => [k.args.map(String), v.toJSON()])
log('d: Incentive after epoch:', JSON.stringify(inc))

// ---------- e. billing deposit detection ----------
const startBal = await free(gateway.address)
const seen = new Set<string>()
const deposits: { from: string; amount: bigint; id: string }[] = []
let gotIt: () => void
const detected = new Promise<void>(r => (gotIt = r))
// GRANDPA finalizes in batches and the subscription only reports the newest head, so we must
// walk EVERY block from lastProcessed+1..head (bug found in run 4: a deposit block was skipped).
let lastProcessed = (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber()
let scanning = Promise.resolve()
const unsub = await api.rpc.chain.subscribeFinalizedHeads((head) => { scanning = scanning.then(async () => {
 for (let n = lastProcessed + 1; n <= head.number.toNumber(); n++) {
  const hash = (await api.rpc.chain.getBlockHash(n)).toHex()
  const h = { number: { toNumber: () => n } }
  lastProcessed = n
  const evs: any = await (await api.at(hash)).query.system.events()
  evs.forEach((r: any, i: number) => {
    const ev = r.event
    if (ev.section === 'balances' && ev.method === 'Transfer' && ev.data[1].toString() === gateway.address) {
      const id = `${hash}:${i}` // idempotency key: (finalized block hash, event index)
      if (seen.has(id)) return; seen.add(id)
      deposits.push({ from: ev.data[0].toString(), amount: BigInt(ev.data[2].toString()), id })
      log(`e: DEPOSIT detected at finalized #${h.number.toNumber()} from ${ev.data[0].toString().slice(0, 8)}… amount ${Number(BigInt(ev.data[2].toString())) / 1e9} TAO id=${id.slice(0, 14)}…`)
      gotIt()
    }
  })
 }
}) })
const t0 = Date.now()
await send(api.tx.balances.transferKeepAlive(gateway.address, 5n * TAO), customer, 'customer deposit')
log('e: customer sent 5 TAO (in block); waiting for finality…')
await Promise.race([detected, new Promise((_, rej) => setTimeout(() => rej(new Error('e: no finalized deposit in 120s')), 120_000))])
log(`e: detected ${((Date.now() - t0) / 1000).toFixed(1)}s after submit; gateway balance delta ${Number((await free(gateway.address)) - startBal) / 1e9} TAO; deposits recorded ${deposits.length}`)
unsub()
// duplicate-processing guard: re-scan the same finalized block; idempotency key must block a 2nd credit
const dupHash = deposits[0].id.split(':')[0]
const again: any = await (await api.at(dupHash)).query.system.events()
let dupCredits = 0
again.forEach((r: any, i: number) => { const id = `${dupHash}:${i}`; if (r.event.method === 'Transfer' && r.event.data[1].toString() === gateway.address && !seen.has(id)) dupCredits++ })
log('e: re-scan of same block produced', dupCredits, 'new credits (expected 0)')

console.log('\nSUMMARY', JSON.stringify({ netuid, uids, commitRevealDefault: cr, weightsSetRateLimit: wrl, weightsRow: row, deposits: deposits.length }))
await api.disconnect()
