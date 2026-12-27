// Watches FINALIZED blocks for customer payments:
//   - test-TAO transfers to the gateway's billing address (credited as TAO)
//   - gamma spent at this service's hotkey (credited as gamma, read from GammaSpent storage)
// GRANDPA finalizes in batches and the head subscription only reports the newest head,
// so every block number from the last processed one is walked (found in Phase 0).
import type { Api } from '../core/chain.ts'
import { kvGet, kvSet, type DB } from '../core/db.ts'
import { creditDeposit, creditGammaTotal, gammaAccount } from './billing.ts'

export interface PaymentTargets { billingAddress: string; serviceHotkey: string; netuid: number }
export type OnCredit = (kind: 'tao' | 'gamma', who: string, amount: number) => void

export async function watchPayments(api: Api, db: DB, t: PaymentTargets, onCredit: OnCredit): Promise<() => void> {
  const head = async () => (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber()
  const stateKey = `deposits.last:${t.billingAddress}`
  let last = Number(kvGet(db, stateKey) ?? (await head()))
  let queue = Promise.resolve()
  const unsub = await api.rpc.chain.subscribeFinalizedHeads(h => {
    queue = queue.then(async () => {
      for (let n = last + 1; n <= h.number.toNumber(); n++) {
        const hash = (await api.rpc.chain.getBlockHash(n)).toHex()
        const at: any = await api.at(hash)
        const events: any = await at.query.system.events()
        const spenders = new Map<string, number>() // hotkey -> extrinsic index of its spend
        const paid: { account: string; xt: number }[] = []
        events.forEach((rec: any, i: number) => {
          const ev = rec.event
          const xt = rec.phase?.isApplyExtrinsic ? rec.phase.asApplyExtrinsic.toNumber() : -1
          if (ev.section === 'balances' && ev.method === 'Transfer' && ev.data[1].toString() === t.billingAddress) {
            const from = ev.data[0].toString(), amount = Number(ev.data[2].toString())
            if (creditDeposit(db, { id: `${hash}:${i}`, from, amountRao: amount, block: n })) { onCredit('tao', from, amount); paid.push({ account: from, xt }) }
          }
          if (ev.section === 'subtensorModule' && ev.method === 'GammaSpent') {
            const [netuid, hotkey, service] = [Number(ev.data[0].toString()), ev.data[1].toString(), ev.data[2].toString()]
            if (netuid === t.netuid && service === t.serviceHotkey) spenders.set(hotkey, xt)
          }
        })
        if (spenders.size) {
          const counter = Number((await at.query.subtensorModule.registeredSubnetCounter(t.netuid)).toString())
          for (const hotkey of spenders.keys()) {
            const total = Number((await at.query.subtensorModule.gammaSpent(t.netuid, t.serviceHotkey, hotkey)).toString())
            const credited = creditGammaTotal(db, { id: `${hash}:gamma:${hotkey}`, hotkey, total, counter, block: n })
            if (credited > 0) { onCredit('gamma', hotkey, credited); paid.push({ account: gammaAccount(hotkey), xt: spenders.get(hotkey) ?? -1 }) }
          }
        }
        // Remember each customer's latest paying transaction (block + tx hash), captured now because
        // a non-archive node discards old block state. Shown on the dashboard with a "View on chain" link.
        if (paid.length) {
          const body = await api.rpc.chain.getBlock(hash).catch(() => null)
          for (const p of paid) {
            const txHash = body && p.xt >= 0 ? body.block.extrinsics[p.xt]?.hash.toHex() ?? null : null
            kvSet(db, `paytx:${p.account}`, JSON.stringify({ block: n, blockHash: hash, txHash }))
          }
        }
        last = n
        kvSet(db, stateKey, String(n))
      }
    }).catch(e => console.error('payment scan error', e.message))
  })
  return unsub
}
