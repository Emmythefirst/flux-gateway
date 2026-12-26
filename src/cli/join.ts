// Run Flux as a VALIDATOR'S SERVICE on a subnet someone else owns (e.g. a Track 1 team's subnet).
// No sudo and no owner rights: register a validator and two miners, serve the miners' axons, stake
// the validator until it holds a permit, then publish Flux's services document under the
// validator hotkey (the services standard lets any permitted validator do this).
// Works on testnet (keys pre-funded by you) and on the local chain (a payer funds the roles).
import type { FluxConfig } from '../core/config.ts'
import { keyFromUri, type KeyringPair } from '../core/crypto.ts'
import { send, st, stx, TAO, waitBlocks, ipToU128, raoToTao, type Api } from '../core/chain.ts'

export interface JoinOptions {
  netuid: number
  /** LOCAL ONLY: an account that funds the role keys. On testnet you fund them yourself. */
  payer?: KeyringPair
  /** TAO to stake on the validator hotkey (for the permit). */
  stakeTao: number
  log: (s: string) => void
}

export async function joinSubnetAsValidator(api: Api, cfg: FluxConfig, o: JoinOptions): Promise<void> {
  const q = st(api), t = stx(api), k = cfg.keys, n = o.netuid
  if ((await q.networksAdded(n)).isFalse) throw new Error(`subnet ${n} does not exist`)
  const roles = [
    { name: 'validator', cold: keyFromUri(k.validatorCold), hot: keyFromUri(k.validatorHot), port: 0 },
    { name: 'good miner', cold: keyFromUri(k.minerGoodCold), hot: keyFromUri(k.minerGoodHot), port: cfg.miners.goodPort },
    { name: 'bad miner', cold: keyFromUri(k.minerBadCold), hot: keyFromUri(k.minerBadHot), port: cfg.miners.badPort },
  ]
  const free = async (a: string) => BigInt(((await api.query.system.account(a)) as any).data.free.toString())
  const burn = BigInt((await q.burn(n)).toString())
  const unregistered: typeof roles = []
  for (const r of roles) if ((await q.uids(n, r.hot.address)).isNone) unregistered.push(r)

  // what each coldkey needs: the current burn per registration (it rises with each one), stake, fees
  const fee = TAO / 100n
  const need = new Map<string, bigint>()
  unregistered.forEach((r, i) => need.set(r.cold.address, (need.get(r.cold.address) ?? 0n) + (burn * BigInt(Math.round(1.3 ** i * 100))) / 100n + fee))
  need.set(roles[0].cold.address, (need.get(roles[0].cold.address) ?? 0n) + BigInt(Math.round(o.stakeTao * 1e9)) + fee)
  const short: string[] = []
  for (const [addr, amt] of need) {
    const have = await free(addr)
    if (have >= amt) continue
    if (o.payer) await send(api, api.tx.balances.transferKeepAlive(addr, amt - have + TAO), o.payer, 'fund')
    else short.push(`${addr} needs ${raoToTao(amt)} TAO, has ${raoToTao(have)}`)
  }
  if (short.length) throw new Error(`fund these coldkeys first (current burn ${raoToTao(burn)} TAO per registration):\n  ${short.join('\n  ')}`)

  for (const r of roles) {
    if ((await q.uids(n, r.hot.address)).isNone) {
      const b = (await q.burn(n)).toString()
      await send(api, t.burnedRegister(n, r.hot.address), r.cold, `register ${r.name}`)
      o.log(`registered ${r.name} on subnet ${n} (burned ${raoToTao(BigInt(b))} TAO)`)
    }
    if (r.port) {
      const ax: any = (await q.axons(n, r.hot.address)).toJSON()
      if (!ax || Number(ax.port) !== r.port || BigInt(ax.ip ?? 0) !== ipToU128(cfg.miners.axonIp)) {
        await send(api, t.serveAxon(n, 1, ipToU128(cfg.miners.axonIp), r.port, 4, 0, 0, 0), r.hot, `serveAxon ${r.name}`)
        o.log(`${r.name} serving at ${cfg.miners.axonIp}:${r.port}`)
      }
    }
  }

  const vali = roles[0]
  const vUid = Number((await q.uids(n, vali.hot.address)).unwrap().toString())
  const permit = async () => !!((await q.validatorPermit(n)).toJSON() as boolean[])[vUid]
  if (!(await permit())) {
    await send(api, t.addStake(vali.hot.address, n, BigInt(Math.round(o.stakeTao * 1e9))), vali.cold, 'addStake')
    const tempo = Number((await q.tempo(n)).toString())
    o.log(`validator staked ${o.stakeTao} TAO; waiting for the next epoch (tempo ${tempo} blocks) to get a permit…`)
    for (let i = 0; i < 400 && !(await permit()); i++) await waitBlocks(api, Math.max(5, Math.ceil(tempo / 10)))
    if (!(await permit())) throw new Error('validator did not get a permit; it may need more stake on this subnet')
  }
  o.log(`validator uid ${vUid} holds a validator permit on subnet ${n}`)

  // publish Flux under the VALIDATOR hotkey; the chain checks the permit
  const url = `${cfg.gateway.publicUrl ?? `http://127.0.0.1:${cfg.gateway.port}`}/services.json`
  const cur: any = (await q.services(n, vali.hot.address)).toHuman()
  if (cur?.url !== url) {
    await send(api, t.setService(n, vali.hot.address, url), vali.cold, 'setService')
    o.log(`Flux published as the validator's service on subnet ${n}: ${url}`)
  }
  cfg.netuid = n
  cfg.service = { role: 'validator' }
  cfg.minerAllowlist = [roles[1].hot.address, roles[2].hot.address]
}

/**
 * LOCAL DEMO ONLY: stand in for a Track 1 team's subnet. A separate "host team" owns it, runs its
 * own miner (which does NOT speak Flux's task), and makes its own choices about commit-reveal and
 * gamma. Root (//Alice) only does the localnet-wide things testnet already has (gamma network-wide,
 * a price oracle, the freeze window, tempo 100 for commit-reveal).
 */
export async function createHostTeamSubnet(api: Api, cfg: FluxConfig, log: (s: string) => void): Promise<{ netuid: number; hostMiner: string }> {
  const q = st(api), t = stx(api), a: any = api.tx.adminUtils
  const alice = keyFromUri('//Alice')
  const host = { cold: keyFromUri('//HostTeamOwner'), hot: keyFromUri('//HostTeamOwner/hot') }
  const hostMiner = { cold: keyFromUri('//HostTeamMiner'), hot: keyFromUri('//HostTeamMiner/hot') }
  await send(api, api.tx.utility.batchAll([host.cold, hostMiner.cold, keyFromUri(k(cfg).oracle)].map(p => api.tx.balances.transferKeepAlive(p.address, 2000n * TAO))), alice, 'fund host team')
  const r = await send(api, t.registerNetwork(host.hot.address), host.cold, 'host registerNetwork')
  const netuid = Number(r.events.find((e: any) => e.method === 'NetworkAdded').data[0].toString())
  await send(api, t.startCall(netuid), host.cold, 'host startCall')
  await send(api, t.burnedRegister(netuid, hostMiner.hot.address), hostMiner.cold, 'host miner register')
  await send(api, t.serveAxon(netuid, 1, ipToU128(cfg.miners.axonIp), 8093, 4, 0, 0, 0), hostMiner.hot, 'host miner axon')
  log(`host team created subnet ${netuid} (owner ${host.hot.address.slice(0, 8)}…) with its own miner at ${cfg.miners.axonIp}:8093 (a different task, nothing for Flux)`)
  if (Number((await q.adminFreezeWindow()).toString()) >= Number((await q.tempo(netuid)).toString())) await send(api, api.tx.sudo.sudo(a.sudoSetAdminFreezeWindow(0)), alice, 'freeze window')
  if (cfg.localCommitReveal) {
    await send(api, api.tx.sudo.sudo(a.sudoSetTempo(netuid, 100)), alice, 'tempo 100')
    log('commit-reveal stays ON (the default); tempo 100 (root, localnet)')
  } else {
    await send(api, a.sudoSetCommitRevealWeightsEnabled(netuid, false), host.cold, 'host commit-reveal off')
    log('host team turned commit-reveal off on its subnet (owner hyperparameter)')
  }
  // gamma: network-wide switch + oracle are root's (testnet already has both); the subnet switch is the host's choice
  if ((await q.gammaEnabled()).isFalse) await send(api, api.tx.sudo.sudo(a.sudoSetGammaEnabled(true)), alice, 'gamma on')
  const oracle = keyFromUri(cfg.keys.oracle)
  if ((await q.taoUsdPriceOracle()).toString() !== oracle.address) await send(api, api.tx.sudo.sudo(a.sudoSetTaoUsdPriceOracle(oracle.address)), alice, 'oracle')
  await send(api, t.feedTaoUsdPrice(BigInt(Math.round(cfg.localTaoUsd * 1e9))), oracle, 'feed price')
  await send(api, a.sudoSetSubnetGammaEnabled(netuid, true), host.cold, 'host gamma on')
  log(`host team enabled gamma on its subnet; dev oracle feeds a SIMULATED $${cfg.localTaoUsd}/TAO`)
  return { netuid, hostMiner: hostMiner.hot.address }
}
const k = (cfg: FluxConfig) => cfg.keys
