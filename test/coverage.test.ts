import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findCoverageGaps, CoverageTracker } from '../src/core/coverage.ts'

const T0 = Date.parse('2026-12-27T00:00:00Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()
const R = (id: string, miner: string, s = 100) => ({ request_id: id, miner_hotkey: miner, ts: at(s) })
const eligible = new Map([['good', T0], ['bad', T0]])

test('no gap when every request went to every eligible miner', () => {
  const g = findCoverageGaps([R('r1', 'good'), R('r1', 'bad'), R('r2', 'good'), R('r2', 'bad')], eligible, 20_000)
  assert.equal(g.size, 0)
})

test('a request that left a miner out is a gap for that miner, from the gateway\'s own receipts', () => {
  const g = findCoverageGaps([R('r1', 'bad'), R('r2', 'good'), R('r2', 'bad')], eligible, 20_000)
  assert.deepEqual(g.get('good'), ['r1'])
  assert.equal(g.has('bad'), false)
})

test('miners first seen after the request (minus grace) are not expected in it', () => {
  const late = new Map([['good', T0], ['newcomer', T0 + 90_000]])
  const g = findCoverageGaps([R('r1', 'good', 100)], late, 20_000)
  assert.equal(g.has('newcomer'), false, 'request at t+100 s is before newcomer + grace (t+110 s)')
  const g2 = findCoverageGaps([R('r2', 'good', 200)], late, 20_000)
  assert.deepEqual(g2.get('newcomer'), ['r2'])
})

const policy = { graceMs: 20_000, maxUncovered: 3, repeatEpochs: 3, epochWindow: 10 }

test('one or two uncovered requests are watched, three distrust the gateway', () => {
  const t = new CoverageTracker(policy)
  t.observe(5, new Map([['good', ['r1']]]))
  assert.equal(t.verdict(5).distrust, false)
  t.observe(5, new Map([['good', ['r1', 'r2']]]))
  assert.equal(t.verdict(5).distrust, false, 'the same request seen twice counts once')
  t.observe(5, new Map([['good', ['r1', 'r2', 'r3']]]))
  const v = t.verdict(5)
  assert.equal(v.distrust, true)
  assert.deepEqual(v.starved, [{ miner: 'good', requests: 3 }])
})

test('gaps spread over three epochs distrust the gateway even if each is small', () => {
  const t = new CoverageTracker(policy)
  t.observe(1, new Map([['a', ['r1']]]))
  t.observe(4, new Map([['b', ['r2']]]))
  t.observe(7, new Map([['a', ['r3']]]))
  assert.equal(t.verdict(7).distrust, true)
  assert.match(t.verdict(7).reason, /3 of the last 10 epochs/)
})

test('old gaps age out of the window', () => {
  const t = new CoverageTracker(policy)
  t.observe(1, new Map([['good', ['r1', 'r2', 'r3']]]))
  assert.equal(t.verdict(1).distrust, true)
  assert.equal(t.verdict(20).distrust, false)
})
