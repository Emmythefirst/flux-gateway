import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assignMiners, assignmentSeed, contentSha256, findAssignmentGaps, fanoutChanges } from '../src/core/assignment.ts'

const miners = Array.from({ length: 12 }, (_, i) => `miner${i}`)
const T0 = Date.parse('2026-12-27T12:00:00Z')
const R = (id: string, miner: string, content: string, fanout = 3) => ({ request_id: id, miner_hotkey: miner, ts: new Date(T0 + 60_000).toISOString(), block: 1000, content_sha256: content, fanout })
const eligible = new Map(miners.map(m => [m, T0]))

test('the assignment is deterministic, k long, and independent of the pool order', () => {
  const seed = assignmentSeed(contentSha256({ text: 'invoice 1' }), '0xabc')
  const a = assignMiners(seed, miners, 4)
  assert.equal(a.length, 4)
  assert.deepEqual(assignMiners(seed, [...miners].reverse(), 4), a)
  assert.deepEqual(assignMiners(seed, miners, 0).length, 12, 'k = 0 means every miner')
})

test('every miner gets about k/n of the requests (no miner can be ranked out by design)', () => {
  const hits = new Map(miners.map(m => [m, 0]))
  for (let i = 0; i < 3000; i++) for (const m of assignMiners(assignmentSeed(contentSha256({ text: `req ${i}` }), '0xfeed'), miners, 3)) hits.set(m, hits.get(m)! + 1)
  for (const [m, n] of hits) assert.ok(n > 600 && n < 900, `${m} got ${n} of 3000 at k=3/12 (expect ~750)`)
})

test('a request sent to exactly its assigned miners has no gaps', () => {
  const content = contentSha256({ text: 'hello' }), seed = assignmentSeed(content, '0x01')
  const rs = assignMiners(seed, miners, 3).map(m => R('r1', m, content))
  const g = findAssignmentGaps(rs, eligible, 20_000, () => seed)
  assert.equal(g.missing.size, 0); assert.equal(g.extra.size, 0)
})

test('swapping an assigned miner for another shows as one missing and one steered miner', () => {
  const content = contentSha256({ text: 'hello' }), seed = assignmentSeed(content, '0x01')
  const assigned = assignMiners(seed, miners, 3), friend = miners.find(m => !assigned.includes(m))!
  const rs = [...assigned.slice(1), friend].map(m => R('r1', m, content))
  const g = findAssignmentGaps(rs, eligible, 20_000, () => seed)
  assert.deepEqual([...g.missing.keys()], [assigned[0]])
  assert.deepEqual([...g.extra.keys()], [friend])
})

test('k = 0 (or k >= pool) is the old rule: every eligible miner, no seed needed', () => {
  const rs = miners.slice(1).map(m => R('r1', m, 'x', 0))
  const g = findAssignmentGaps(rs, eligible, 20_000, () => { throw new Error('no seed needed') })
  assert.deepEqual([...g.missing.keys()], ['miner0'])
})

test('a request whose seed block is not known yet is skipped, and new miners get a grace period', () => {
  assert.equal(findAssignmentGaps([R('r1', 'miner0', 'x')], eligible, 20_000, () => undefined).missing.size, 0)
  const fresh = new Map([['late', T0 + 50_000]])
  assert.equal(findAssignmentGaps([R('r1', 'miner0', 'x', 0)], fresh, 20_000, () => undefined).missing.size, 0)
})

test('each request is judged by its own signed fanout, so a config change is not steering', () => {
  const content = contentSha256({ text: 'hello' }), seed = assignmentSeed(content, '0x01')
  const before = miners.map(m => R('old', m, content, 0))                       // sent to all, under fanout 0
  const after = assignMiners(seed, miners, 3).map(m => R('new', m, content, 3))
  const g = findAssignmentGaps([...before, ...after], eligible, 20_000, () => seed)
  assert.equal(g.missing.size, 0); assert.equal(g.extra.size, 0)
  assert.equal(fanoutChanges([...before, ...after]), 1)
})

test('switching fanout request by request is counted', () => {
  const rs = Array.from({ length: 10 }, (_, i) => ({ request_id: `r${i}`, fanout: i % 2 ? 2 : 3 }))
  assert.equal(fanoutChanges(rs), 9)
  assert.equal(fanoutChanges([{ request_id: 'a', fanout: 2 }, { request_id: 'a', fanout: 2 }, { request_id: 'b', fanout: 2 }]), 0)
})

import { assignmentShares, skewedShares } from '../src/core/assignment.ts'
import { createHash } from 'node:crypto'
const rnd = (i: number) => createHash('sha256').update(`v${i}`).digest('hex')

test('fair assignments over many requests show no skew', () => {
  const rs = Array.from({ length: 600 }, (_, i) => { const c = contentSha256({ text: `t${i}` }); return assignMiners(assignmentSeed(c, rnd(i)), miners.slice(0, 4), 2).map(m => R(`r${i}`, m, c, 2)) }).flat()
  const shares = assignmentShares(rs, new Map(miners.slice(0, 4).map(m => [m, T0])), 20_000)
  assert.equal(shares.get('miner0')!.expected, 300)
  assert.deepEqual(skewedShares(shares), [])
})

test('handing out beacon values in pairs to keep a miner out is caught, though each assignment is valid', () => {
  const pool = miners.slice(0, 4), victim = pool[0]
  const rs: ReturnType<typeof R>[] = []
  for (let i = 0; i < 400; i += 2) {
    const a = contentSha256({ text: `a${i}` }), b = contentSha256({ text: `b${i}` }), v1 = rnd(i), v2 = rnd(i + 1)
    const hits = (c: string, v: string) => (assignMiners(assignmentSeed(c, v), pool, 2).includes(victim) ? 1 : 0)
    const swap = hits(a, v1) + hits(b, v2) > hits(a, v2) + hits(b, v1)
    for (const [id, c, v] of [[`a${i}`, a, swap ? v2 : v1], [`b${i}`, b, swap ? v1 : v2]] as const) rs.push(...assignMiners(assignmentSeed(c, v), pool, 2).map(m => R(id, m, c, 2)))
  }
  const skew = skewedShares(assignmentShares(rs, new Map(pool.map(m => [m, T0])), 20_000))
  assert.ok(skew.some(s => s.miner === victim && s.z < -4.5), JSON.stringify(skew))
})

import { pairTally, orderedPairs, binomialTwoSided } from '../src/core/assignment.ts'

/** A gateway handing out values in order (honest) or choosing the order of each pair (against `victim`). */
function run(n: number, victim?: string) {
  const pool = miners.slice(0, 4), rs: any[] = []
  for (let i = 0; i < n; i += 2) {
    const a = contentSha256({ text: `a${i}` }), b = contentSha256({ text: `b${i}` }), v1 = rnd(i), v2 = rnd(i + 1)
    const hits = (c: string, v: string) => (victim && assignMiners(assignmentSeed(c, v), pool, 2).includes(victim) ? 1 : 0)
    const swap = victim ? hits(a, v1) + hits(b, v2) > hits(a, v2) + hits(b, v1) : false
    const give: [string, string, string, number][] = [[`a${i}`, a, swap ? v2 : v1, swap ? i + 2 : i + 1], [`b${i}`, b, swap ? v1 : v2, swap ? i + 1 : i + 2]]
    for (const [id, c, v, idx] of give) rs.push(...assignMiners(assignmentSeed(c, v), pool, 2).map(m => ({ ...R(id, m, c, 2), beacon_tip: 'aa', beacon_index: idx, beacon_value: v })))
  }
  return orderedPairs(pairTally(rs, new Map(pool.map(m => [m, T0])), 20_000))
}

test('binomial test: a fair split is unremarkable, a one-sided one is not', () => {
  assert.ok(binomialTwoSided(10, 20) > 0.9)
  assert.ok(binomialTwoSided(0, 20) < 2e-6)
})

test('the pair test stays quiet for an honest gateway', () => { assert.deepEqual(run(400), []) })

test('the pair test catches ordering in-flight requests against a miner within ~100 requests', () => {
  const hit = run(100, miners[0])
  assert.ok(hit.some(h => h.miner === miners[0] && h.p < 1e-5), JSON.stringify(hit))
})
