// Real chain calls via @polkadot/api. No mocks.
import { ApiPromise, WsProvider } from '@polkadot/api'
import type { SubmittableExtrinsic } from '@polkadot/api/types'
import type { KeyringPair } from './crypto.ts'

export type Api = ApiPromise
export const TAO = 1_000_000_000n
export const raoToTao = (rao: bigint | number): string => (Number(rao) / 1e9).toFixed(4).replace(/\.?0+$/, '') || '0'

export async function connect(ws: string, timeoutMs = 15_000): Promise<ApiPromise> {
  const provider = new WsProvider(ws, 2_000)
  const api = new ApiPromise({ provider, noInitWarn: true })
  const timer = new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`could not reach chain at ${ws}`)), timeoutMs))
  try {
    await Promise.race([api.isReadyOrError, timer])
  } catch (e) {
    await api.disconnect().catch(() => {})
    throw e
  }
  return api
}

/** Sign, submit and wait for inclusion. Throws with the decoded dispatch error (including inside sudo). */
export function send(api: ApiPromise, tx: SubmittableExtrinsic<'promise'>, who: KeyringPair, label: string): Promise<{ events: any[]; blockHash: string }> {
  return new Promise((resolve, reject) => {
    const decode = (err: any) => {
      if (err?.isModule) { const d = api.registry.findMetaError(err.asModule); return `${d.section}.${d.name}` }
      return err?.toString?.() ?? String(err)
    }
    tx.signAndSend(who, ({ status, events, dispatchError }) => {
      if (dispatchError) return reject(new Error(`${label}: ${decode(dispatchError)}`))
      if (!status.isInBlock) return
      for (const { event } of events) {
        if (event.section === 'sudo' && event.method === 'Sudid' && (event.data[0] as any).isErr) return reject(new Error(`${label}: ${decode((event.data[0] as any).asErr)}`))
      }
      resolve({ events: events.map(e => e.event), blockHash: status.asInBlock.toHex() })
    }).catch((e: Error) => reject(new Error(`${label}: ${e.message}`)))
  })
}

export const st = (api: ApiPromise): any => api.query.subtensorModule
export const stx = (api: ApiPromise): any => api.tx.subtensorModule

export async function bestBlock(api: ApiPromise): Promise<number> {
  return (await api.rpc.chain.getHeader()).number.toNumber()
}

/** A block's timestamp (ms), from its timestamp.set inherent: block bodies outlive the state a non-archive node discards. */
export async function blockTimestamp(api: ApiPromise, n: number): Promise<number> {
  const block = await api.rpc.chain.getBlock((await api.rpc.chain.getBlockHash(n)).toHex())
  const xt = block.block.extrinsics.find(x => x.method.section === 'timestamp' && x.method.method === 'set')
  if (!xt) throw new Error(`block ${n} has no timestamp`)
  return Number(xt.method.args[0].toString())
}

export async function waitBlocks(api: ApiPromise, n: number): Promise<void> {
  const target = (await bestBlock(api)) + n
  while ((await bestBlock(api)) < target) await new Promise(r => setTimeout(r, 250))
}

export async function ownerHotkey(api: ApiPromise, netuid: number): Promise<string> {
  return (await st(api).subnetOwnerHotkey(netuid)).toString()
}

export const ipFromU128 = (ip: bigint): string => [24n, 16n, 8n, 0n].map(s => ((ip >> s) & 255n).toString()).join('.')
export const ipToU128 = (ip: string): bigint => ip.split('.').reduce((a, o) => (a << 8n) | BigInt(o), 0n)

export interface Neuron { uid: number; hotkey: string; permit: boolean; axon: { ip: string; port: number } | null }

/** Minimal metagraph: uid, hotkey, validator permit and served axon for each neuron. */
export async function metagraph(api: ApiPromise, netuid: number): Promise<Neuron[]> {
  const q = st(api)
  const n = Number((await q.subnetworkN(netuid)).toString())
  const permits = ((await q.validatorPermit(netuid)).toJSON() ?? []) as boolean[]
  const out: Neuron[] = []
  for (let uid = 0; uid < n; uid++) {
    const hotkey = (await q.keys(netuid, uid)).toString()
    const ax: any = (await q.axons(netuid, hotkey)).toJSON()
    const ip = ax && ax.ip ? ipFromU128(BigInt(ax.ip)) : null
    out.push({ uid, hotkey, permit: !!permits[uid], axon: ip && ax.port ? { ip, port: Number(ax.port) } : null })
  }
  return out
}

/**
 * Identity of this chain INSTANCE. Every local chain starts from the same chain spec, so the genesis
 * hash alone is identical across restarts; block 1 carries a timestamp and differs per instance.
 * On a long-lived network (testnet) this is stable.
 */
export async function chainId(api: ApiPromise): Promise<string> {
  const zero = '0x' + '0'.repeat(64)
  for (;;) {
    const h1 = (await api.rpc.chain.getBlockHash(1)).toHex()
    if (h1 !== zero) return `${api.genesisHash.toHex()}:${h1}`
    await new Promise(r => setTimeout(r, 250))
  }
}

/**
 * Which hotkey's receipts to trust, decided from the CHAIN, never from the gateway:
 *  - the subnet owner hotkey (Flux run by the owner), or
 *  - a hotkey that holds a validator permit on the subnet AND has published a service there
 *    (Flux run as a validator's service on a subnet someone else owns).
 */
export async function trustedServiceHotkey(api: ApiPromise, netuid: number, claimed: string): Promise<{ ok: boolean; role?: 'owner' | 'validator'; why?: string }> {
  const q = st(api)
  if ((await ownerHotkey(api, netuid)) === claimed) return { ok: true, role: 'owner' }
  const uid = await q.uids(netuid, claimed)
  if (uid.isNone) return { ok: false, why: 'not registered on the subnet' }
  const permit = !!((await q.validatorPermit(netuid)).toJSON() as boolean[])[Number(uid.unwrap().toString())]
  if (!permit) return { ok: false, why: 'no validator permit' }
  const svc: any = (await q.services(netuid, claimed)).toHuman()
  if (!svc?.url) return { ok: false, why: 'no published service' }
  return { ok: true, role: 'validator' }
}
