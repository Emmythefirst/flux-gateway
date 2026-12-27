import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyFailure, judgeFailures } from '../src/core/failures.ts'
import type { Receipt } from '../src/core/receipts.ts'

const T = Date.parse('2026-12-27T12:00:00Z')
const R = (id: string, status: string, miner = 'm', at = T): Receipt => ({ request_id: id, miner_hotkey: miner, status, ts: new Date(at).toISOString() } as Receipt)

test('a failure the miner logged is counted: the miner really was slow', () => {
  assert.equal(classifyFailure(R('r1', 'timeout'), { logIds: new Set(['r1']), observations: [{ at: T, ok: true }] }), 'counted')
})

test('a failure while the validator also could not reach the miner is counted: the miner was down', () => {
  assert.equal(classifyFailure(R('r1', 'error'), { logIds: new Set(), observations: [{ at: T + 10_000, ok: false }] }), 'counted')
})

test('the validator reached the miner fine and its log has no such request: a phantom', () => {
  assert.equal(classifyFailure(R('r1', 'timeout'), { logIds: new Set(['other']), observations: [{ at: T - 5_000, ok: true }] }), 'phantom')
})

test('no evidence either way (log unreadable, or no contact near that time): unknown, not a phantom', () => {
  assert.equal(classifyFailure(R('r1', 'timeout'), { logIds: undefined, observations: [{ at: T, ok: true }] }), 'unknown')
  assert.equal(classifyFailure(R('r1', 'timeout'), { logIds: new Set(), observations: [{ at: T + 120_000, ok: true }] }), 'unknown')
})

test('successful calls are not judged', () => {
  assert.equal(classifyFailure(R('r1', 'ok'), { logIds: new Set(), observations: [] }), null)
})

test('judgeFailures: phantoms and unknowns are excluded from scoring; only phantoms are strikes; fresh receipts wait', () => {
  const now = T + 60_000
  const rs = [R('p1', 'timeout', 'good'), R('p2', 'timeout', 'good'), R('c1', 'timeout', 'slow'), R('u1', 'error', 'quiet'), R('fresh', 'timeout', 'good', now - 2_000), R('ok1', 'ok', 'good')]
  const ev = (m: string) => m === 'good' ? { logIds: new Set<string>(), observations: [{ at: T, ok: true }] }
    : m === 'slow' ? { logIds: new Set(['c1']), observations: [] }
    : { logIds: undefined, observations: [] }
  const j = judgeFailures(rs, ev, now)
  assert.deepEqual([...j.excluded].sort(), ['fresh:good', 'p1:good', 'p2:good', 'u1:quiet'])
  assert.deepEqual(j.phantom.get('good'), ['p1', 'p2'])
  assert.equal(j.counted, 1)
})
