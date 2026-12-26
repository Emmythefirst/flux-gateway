// Bring a LOCAL chain to a ready state, idempotently: subnet, emissions, 1 validator, 2 miners,
// served axons, validator permit, commit-reveal off (labelled in the docs).
import { execFileSync } from 'node:child_process'
import type { FluxConfig } from '../core/config.ts'
import { keyFromUri } from '../core/crypto.ts'
import { connect, send, st, stx, TAO, waitBlocks, ipToU128, type Api } from '../core/chain.ts'

/** Connect to the local chain, starting it in Docker if needed. `fresh` always replaces it with a new chain. */
export async function ensureLocalChain(cfg: FluxConfig, log: (s: string) => void, fresh = false): Promise<Api> {
  if (!fresh) { try { return await connect(cfg.ws, 4_000) } catch { /* not running */ } }
  if (cfg.network !== 'local') throw new Error(`cannot reach ${cfg.ws}`)
  log(`starting a ${fresh ? 'fresh ' : ''}local chain (${cfg.localImage}) in Docker…`)
  try { execFileSync('docker', ['rm', '-f', 'flux_local_chain'], { stdio: 'ignore' }) } catch { /* none */ }
  execFileSync('docker', ['run', '-d', '--rm', '--name', 'flux_local_chain', '-p', '9944:9944', '-p', '9945:9945', cfg.localImage], { stdio: 'ignore' })
  // Probe the node's HTTP JSON-RPC until it answers, then open the WebSocket once. Connecting
  // while it boots makes the websocket client log a stream of "disconnected" lines.
  const http = cfg.ws.replace(/^ws/, 'http')
  for (let i = 0; i < 240; i++) {
    await new Promise(r => setTimeout(r, 500))
    const ok = await fetch(http, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'chain_getHeader', params: [] }), signal: AbortSignal.timeout(2000) })
      .then(async r => r.ok && Number(((await r.json()) as any)?.result?.number ?? 0) > 0).catch(() => false)
    if (ok) return connect(cfg.ws, 10_000)
  }
  throw new Error('local chain did not come up in 120 s; check `docker logs flux_local_chain`')
}

export async function bootstrapLocal(api: Api, cfg: FluxConfig, log: (s: string) => void): Promise<number> {
  const k = cfg.keys, q = st(api), t = stx(api)
  const alice = keyFromUri('//Alice') // localnet genesis dev account, public
  const owner = { cold: keyFromUri(k.ownerCold), hot: keyFromUri(k.ownerHot) }
  const roles = [
    { name: 'validator', cold: keyFromUri(k.validatorCold), hot: keyFromUri(k.validatorHot), port: 0 },
    { name: 'good miner', cold: keyFromUri(k.minerGoodCold), hot: keyFromUri(k.minerGoodHot), port: cfg.miners.goodPort },
    { name: 'bad miner', cold: keyFromUri(k.minerBadCold), hot: keyFromUri(k.minerBadHot), port: cfg.miners.badPort },
  ]
  const free = async (a: string) => BigInt((await api.query.system.account(a)).data.free.toString())

  // fund everyone from Alice (only those below target)
  const targets: [string, bigint][] = [[owner.cold.address, 3000n], [roles[0].cold.address, 2000n], [roles[1].cold.address, 100n], [roles[2].cold.address, 100n], [keyFromUri(k.customer).address, 50n], [owner.hot.address, 1n], ...roles.map(r => [r.hot.address, 1n] as [string, bigint])]
  const need = []
  for (const [a, amt] of targets) if ((await free(a)) < (amt * TAO) / 2n) need.push(api.tx.balances.transferKeepAlive(a, amt * TAO))
  if (need.length) { await send(api, api.tx.utility.batchAll(need), alice, 'fund'); log(`funded ${need.length} accounts from //Alice`) }

  // subnet owned by our owner hotkey, or create one
  let netuid = -1
  const total = Number((await q.totalNetworks()).toString())
  for (let n = 1; n < total + 4 && netuid < 0; n++) if ((await q.networksAdded(n)).isTrue && (await q.subnetOwnerHotkey(n)).toString() === owner.hot.address) netuid = n
  if (netuid < 0) {
    const r = await send(api, t.registerNetwork(owner.hot.address), owner.cold, 'registerNetwork')
    netuid = Number(r.events.find(e => e.method === 'NetworkAdded').data[0].toString())
    log(`created subnet netuid ${netuid}`)
  } else log(`using existing subnet netuid ${netuid}`)
  if ((await q.firstEmissionBlockNumber(netuid)).isNone) { await send(api, t.startCall(netuid), owner.cold, 'startCall'); log('started emissions (start_call)') }

  for (const r of roles) {
    if ((await q.uids(netuid, r.hot.address)).isNone) { await send(api, t.burnedRegister(netuid, r.hot.address), r.cold, `register ${r.name}`); log(`registered ${r.name}`) }
    if (r.port) {
      const ax: any = (await q.axons(netuid, r.hot.address)).toJSON()
      if (!ax || Number(ax.port) !== r.port || BigInt(ax.ip ?? 0) !== ipToU128(cfg.miners.axonIp)) {
        await send(api, t.serveAxon(netuid, 1, ipToU128(cfg.miners.axonIp), r.port, 4, 0, 0, 0), r.hot, `serveAxon ${r.name}`)
        log(`${r.name} serving at ${cfg.miners.axonIp}:${r.port}`)
      }
    }
  }

  // validator permit needs stake; permits are recomputed each epoch
  const vali = roles[0]
  const vUid = Number((await q.uids(netuid, vali.hot.address)).unwrap().toString())
  const permit = async () => !!((await q.validatorPermit(netuid)).toJSON() as boolean[])[vUid]
  if (!(await permit())) {
    await send(api, t.addStake(vali.hot.address, netuid, 1000n * TAO), vali.cold, 'addStake')
    log('validator staked 1000 TAO; waiting for the next epoch to get a permit…')
    for (let i = 0; i < 120 && !(await permit()); i++) await waitBlocks(api, 5)
  }

  // LOCAL ONLY: the freeze window equals the localnet tempo, so owner hyperparameter changes are
  // always frozen. Root (//Alice, sudo on localnet) sets it to 0. Then the OWNER turns commit-reveal off.
  if ((await q.commitRevealWeightsEnabled(netuid)).isTrue) {
    if (Number((await q.adminFreezeWindow()).toString()) >= Number((await q.tempo(netuid)).toString())) await send(api, api.tx.sudo.sudo(api.tx.adminUtils.sudoSetAdminFreezeWindow(0)), alice, 'freeze window')
    await send(api, api.tx.adminUtils.sudoSetCommitRevealWeightsEnabled(netuid, false), owner.cold, 'commit-reveal off')
    log('commit-reveal turned off for the local demo (owner hyperparameter)')
  }
  return netuid
}
