// LOCAL CHAIN ONLY. SIMULATED TAO/USD price feed. A gamma mint needs a price fed within the last
// 300 blocks (75 s with fast blocks), so the dev oracle refeeds a fixed price every 30 s. On testnet
// a real oracle appointed by root feeds the price, and this process never runs.
import { loadConfig } from '../core/config.ts'
import { cryptoReady, keyFromUri } from '../core/crypto.ts'
import { connect, send, stx } from '../core/chain.ts'

const cfg = loadConfig()
if (cfg.network !== 'local') throw new Error('the price feeder runs on the local chain only')
await cryptoReady()
const oracle = keyFromUri(cfg.keys.oracle)
const api = await connect(cfg.ws)
const price = BigInt(Math.round(cfg.localTaoUsd * 1e9))
console.log(`SIMULATED oracle ${oracle.address} feeding $${cfg.localTaoUsd}/TAO every 30 s (local chain only)`)
for (;;) {
  await send(api, stx(api).feedTaoUsdPrice(price), oracle, 'feed').catch(e => console.error(e.message))
  await new Promise(r => setTimeout(r, 30_000))
}
