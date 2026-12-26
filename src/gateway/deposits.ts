// Watches FINALIZED blocks for test-TAO transfers to the gateway's billing address.
// GRANDPA finalizes in batches and the head subscription only reports the newest head,
// so every block number from the last processed one is walked (found in Phase 0).
import type { Api } from '../core/chain.ts'
import { kvGet, kvSet, type DB } from '../core/db.ts'
import { creditDeposit } from './billing.ts'

export async function watchDeposits(api: Api, db: DB, billingAddress: string, onCredit: (from: string, amountRao: number) => void): Promise<() => void> {
  const head = async () => (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber()
  const stateKey = `deposits.last:${billingAddress}`
  let last = Number(kvGet(db, stateKey) ?? (await head()))
  let queue = Promise.resolve()
  const unsub = await api.rpc.chain.subscribeFinalizedHeads(h => {
    queue = queue.then(async () => {
      for (let n = last + 1; n <= h.number.toNumber(); n++) {
        const hash = (await api.rpc.chain.getBlockHash(n)).toHex()
        const events: any = await (await api.at(hash)).query.system.events()
        events.forEach((rec: any, i: number) => {
          const ev = rec.event
          if (ev.section !== 'balances' || ev.method !== 'Transfer' || ev.data[1].toString() !== billingAddress) return
          const from = ev.data[0].toString(), amount = Number(ev.data[2].toString())
          if (creditDeposit(db, { id: `${hash}:${i}`, from, amountRao: amount, block: n })) onCredit(from, amount)
        })
        last = n
        kvSet(db, stateKey, String(n))
      }
    }).catch(e => console.error('deposit scan error', e.message))
  })
  return unsub
}
