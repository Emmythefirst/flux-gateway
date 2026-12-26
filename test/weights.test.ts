import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tallyReceipts, means, crossCheck, toU16Weights, weightsFromReceipts } from '../src/core/weights.ts'
import type { Receipt } from '../src/core/receipts.ts'

const R = (miner: string, pass: boolean, score: number, paid: boolean): Receipt => ({ miner_hotkey: miner, pass, score, paid } as Receipt)

test('only paid requests count, and a failed answer counts as 0', () => {
  const t = tallyReceipts([R('good', true, 1, true), R('bad', false, 0.9, true), R('good', false, 0, false), R('bad', false, 0.2, false)])
  assert.deepEqual(t.get('good'), { sum: 1, n: 1 })
  assert.deepEqual(t.get('bad'), { sum: 0, n: 1 })
})

test('u16 weights are max-normalised like the chain stores them', () => {
  assert.deepEqual(toU16Weights(new Map([[3, 0], [2, 1]])), { uids: [2, 3], weights: [65535, 0] })
  assert.deepEqual(toU16Weights(new Map([[1, 0.5], [2, 0.25]])), { uids: [1, 2], weights: [65535, 32768] })
  assert.deepEqual(toU16Weights(new Map([[1, 0]])), { uids: [], weights: [] })
})

test('weightsFromReceipts maps hotkeys to uids and excludes the owner', () => {
  const uidOf = new Map([['good', 2], ['bad', 3], ['owner', 0]])
  const w = weightsFromReceipts([R('good', true, 1, true), R('bad', false, 0.875, true), R('owner', true, 1, true), R('stranger', true, 1, true)], uidOf, new Set(['owner']))
  assert.deepEqual({ uids: w.uids, weights: w.weights }, { uids: [2, 3], weights: [65535, 0] })
})

test('no paid receipts -> no weights at all (hidden tests never create weights)', () => {
  const w = weightsFromReceipts([R('good', true, 1, false)], new Map([['good', 2]]), new Set())
  assert.deepEqual(w.uids, [])
})

test('cross-check flags a gateway whose receipts contradict hidden tests', () => {
  const m = means(tallyReceipts([R('good', true, 1, true), R('bad', true, 1, true)]))
  const hidden = new Map([['good', { sum: 3, n: 3 }], ['bad', { sum: 0, n: 3 }]])
  const flagged = crossCheck(m, hidden, 0.5)
  assert.deepEqual(flagged.map(f => f.hotkey), ['bad'])
  assert.deepEqual(crossCheck(means(tallyReceipts([R('good', true, 1, true), R('bad', false, 0.9, true)])), hidden, 0.5), [])
})
