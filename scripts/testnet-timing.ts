// Read-only probe of the Bittensor TESTNET: does the timing Flux uses for 12-second chains hold there?
// No keys, no TAO, no transactions: it only reads public blocks.
//   npx tsx scripts/testnet-timing.ts [ws-url] [samples]
// Checks, for core/audit-sample.ts auditTiming('test'):
//   - block intervals (from each block's timestamp inherent, which is what validators read)
//   - finality lag (the audit sample waits for receipt block + delay to be FINAL)
//   - that an honest receipt (block = best at arrival, ts after the miners answer) is within tolerance
//   - that the deciding block (+delay) is always further away than the tolerance a gateway may use
//   - that old block bodies are still readable (validators read timestamps from bodies, not state)
//   - how old the newest block is when a gateway reads it (an honest receipt names that block)
import { writeFileSync, mkdirSync } from 'node:fs'
import { connect, blockTimestamp } from '../src/core/chain.ts'
import { auditTiming } from '../src/core/audit-sample.ts'

const ws = process.argv[2] ?? 'wss://test.finney.opentensor.ai:443'
const samples = Number(process.argv[3] ?? 60)
const MINER_TIMEOUT_MS = 5000 // the gateway's default miner timeout: the longest an honest request takes

const api = await connect(ws, 30_000)
const t = auditTiming('test')
const head = (await api.rpc.chain.getHeader()).number.toNumber()
const fin = (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber()
const now = Date.now()
const times: number[] = []
for (let n = head - samples; n <= head; n++) times.push(await blockTimestamp(api, n))
const gaps = times.slice(1).map((x, i) => x - times[i])
const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length
const sorted = [...gaps].sort((a, b) => a - b)
const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))], max = sorted.at(-1)!, min = sorted[0]
const headAge = now - times.at(-1)! // how old the newest block was when read: up to one interval, plus propagation
const old: Record<string, string> = {}
for (const back of [1_000, 10_000, 100_000]) {
  const n = head - back
  old[`${back} blocks back`] = n > 0 ? await blockTimestamp(api, n).then(ts => `readable (${new Date(ts).toISOString()})`, e => `NOT readable: ${e.message}`) : 'chain too short'
}
await api.disconnect()

// honest case: the request arrives just before the next block (the named block is as old as one interval),
// then the miners take up to their timeout
const honestWorst = Math.max(max, headAge) + MINER_TIMEOUT_MS
const rows = {
  endpoint: ws, measuredAt: new Date(now).toISOString(), head, finalized: fin, finalityLagBlocks: head - fin,
  blockIntervalMs: { mean: Math.round(mean), min, p99, max, samples: gaps.length },
  headBlockAgeMs: headAge,
  timing: t,
  checks: {
    honestReceiptWithinTolerance: { ok: honestWorst <= t.toleranceMs, worstCaseMs: honestWorst, toleranceMs: t.toleranceMs },
    decidingBlockBeyondTolerance: { ok: t.delayBlocks * min > t.toleranceMs + t.skewMs, delayMsAtFastestBlocks: t.delayBlocks * min, needsMoreThanMs: t.toleranceMs + t.skewMs },
    sampleDecidedAfterMs: Math.round((t.delayBlocks + (head - fin)) * mean),
    oldBlockBodies: old,
  },
}
console.log(JSON.stringify(rows, null, 2))
mkdirSync('.flux', { recursive: true })
writeFileSync('.flux/testnet-timing.json', JSON.stringify(rows, null, 2))
