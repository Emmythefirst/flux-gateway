import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assignMiners, assignmentSeed, contentSha256, seedBlockOf, findAssignmentGaps, fanoutChanges } from '../src/core/assignment.ts'
import { auditTiming } from '../src/core/audit-sample.ts'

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

test('the seed block is fixed for a whole window, longer than the clock tolerance', () => {
  for (const net of ['local', 'test']) {
    const t = auditTiming(net), blockMs = net === 'local' ? 250 : 12_000
    assert.ok(t.seedWindowBlocks * blockMs > t.toleranceMs + t.skewMs, `${net}: a gateway may choose between at most two seed windows`)
  }
  assert.equal(seedBlockOf(1000, 64), 960)
  assert.equal(seedBlockOf(1023, 64), 960)
  assert.equal(seedBlockOf(1024, 64), 1024)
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
