// The gateway's beacon: an unpredictable value per request that the gateway can't choose either. It
// seeds which miners get the request (core/assignment.ts) together with the customer's payload hash.
//
// The gateway draws a secret root and computes a hash chain v_N = root, v_(j-1) = H(v_j), ..., v_0 = tip.
// It publishes the tip in every receipt and reveals v_1, v_2, ... one per request, in order. Then:
//   - a customer can't predict the next value, so it can't grind payloads toward a chosen miner;
//   - the gateway can't pick values: the whole sequence was fixed when it committed to the tip, and every
//     revealed value must hash back to it. Skipping an index (to throw away an unwanted assignment) leaves
//     a gap that validators count, and so does dropping a chain to start a new one.
// What remains: with several requests in flight at once, the gateway decides which gets which index; and
// a gateway that pays for its own requests knows future values and can craft payloads (self-paid traffic,
// which payment weighting already discounts).
import { createHash, randomBytes } from 'node:crypto'

export const BEACON_LENGTH = 65_536
export const beaconHash = (v: string) => createHash('sha256').update(`flux-beacon/1:${v}`).digest('hex')

export interface BeaconReveal { tip: string; index: number; value: string }

/** Gateway side. `root` is secret; `next` is the next index to reveal (1-based). */
export class BeaconChain {
  private values: string[] // values[j] = v_j
  constructor(readonly root: string = randomBytes(32).toString('hex'), public next = 1, readonly length = BEACON_LENGTH) {
    this.values = new Array(length + 1)
    this.values[length] = root
    for (let j = length - 1; j >= 0; j--) this.values[j] = beaconHash(this.values[j + 1])
  }
  get tip() { return this.values[0] }
  get exhausted() { return this.next > this.length }
  /** Reveal the next value. Synchronous, so concurrent requests can't get the same index. */
  reveal(): BeaconReveal {
    if (this.exhausted) throw new Error('beacon chain exhausted')
    const index = this.next++
    return { tip: this.tip, index, value: this.values[index] }
  }
}

/** Validator side: checks revealed values against their chain, and finds reused or skipped indices. */
export class BeaconVerifier {
  private chains = new Map<string, { known: Map<number, string>; used: Map<number, string>; max: number; maxSeenAt: Map<number, number>; firstSeen: number }>()
  private order: string[] = [] // tips in the order first seen

  /** Check one reveal. `requestId` is the request it was used for (all of a request's receipts share it). */
  check(r: BeaconReveal, requestId: string, now = Date.now(), length = BEACON_LENGTH): { ok: boolean; why?: string } {
    if (!/^[0-9a-f]{64}$/.test(r.tip) || !/^[0-9a-f]{64}$/.test(r.value) || !Number.isInteger(r.index) || r.index < 1 || r.index > length) return { ok: false, why: 'malformed beacon' }
    let c = this.chains.get(r.tip)
    if (!c) { c = { known: new Map([[0, r.tip]]), used: new Map(), max: 0, maxSeenAt: new Map(), firstSeen: now }; this.chains.set(r.tip, c); this.order.push(r.tip) }
    const prev = c.used.get(r.index)
    if (prev !== undefined && prev !== requestId) return { ok: false, why: `beacon index ${r.index} used for two requests` }
    const knownValue = c.known.get(r.index)
    if (knownValue !== undefined) return knownValue === r.value ? (c.used.set(r.index, requestId), { ok: true }) : { ok: false, why: 'beacon value is not in its chain' }
    // hash forward from the value to the nearest known index below it
    let below = 0
    for (const i of c.known.keys()) if (i < r.index && i > below) below = i
    let v = r.value
    for (let j = r.index; j > below; j--) v = beaconHash(v)
    if (v !== c.known.get(below)) return { ok: false, why: 'beacon value is not in its chain' }
    c.known.set(r.index, r.value); c.used.set(r.index, requestId)
    if (r.index > c.max) { c.max = r.index; c.maxSeenAt.set(r.index, now) }
    return { ok: true }
  }

  /** Indices skipped for longer than `graceMs` (a higher index was revealed that long ago), across all chains. */
  gaps(now = Date.now(), graceMs = 30_000): number {
    let n = 0
    for (const c of this.chains.values()) {
      let settledUpTo = 0
      for (const [i, at] of c.maxSeenAt) if (now - at >= graceMs && i > settledUpTo) settledUpTo = i
      for (let i = 1; i < settledUpTo; i++) if (!c.used.has(i)) n++
    }
    return n
  }

  /** Chains dropped before they ran out (each one a fresh start the gateway chose). */
  abandoned(length = BEACON_LENGTH): number {
    return this.order.slice(0, -1).filter(t => this.chains.get(t)!.max < length).length
  }
}
