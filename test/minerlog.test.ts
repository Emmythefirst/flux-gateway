import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { cryptoReady, keyFromUri, sha256Hex } from '../src/core/crypto.ts'
import { sign } from '../src/core/btauth.ts'
import { findGaps, verifyLogEntry, type MinerLogEntry } from '../src/core/minerlog.ts'

before(async () => { await cryptoReady() })

const NOW = 1_000_000
let seq = 0
/** A real log entry: the caller signs the request with btauth/1, the miner records it. */
function entry(callerUri: string, minerUri: string, requestId: string, at = NOW - 60_000): MinerLogEntry {
  const caller = keyFromUri(callerUri), miner = keyFromUri(minerUri)
  const body = Buffer.from(JSON.stringify({ request_id: requestId, text: 'x' }))
  const h = sign(caller, { method: 'POST', target: '/extract', body, receiver: miner.address })
  return { seq: ++seq, request_id: requestId, caller: caller.address, miner: miner.address, method: 'POST', target: '/extract', nonce: h['X-Bittensor-Nonce'], request_sha256: sha256Hex(body), request_signature: h['X-Bittensor-Signature'], response_sha256: sha256Hex('{}'), at }
}
const receiptFor = (e: MinerLogEntry) => ({ request_id: e.request_id, miner_hotkey: e.miner, request_sha256: e.request_sha256 })
const GW = '//TestGateway', M = '//TestMiner', V = '//TestValidator'

test('log entries carry a verifiable gateway signature', () => {
  const e = entry(GW, M, 'req_a')
  assert.equal(verifyLogEntry(e), true)
  assert.equal(verifyLogEntry({ ...e, request_sha256: sha256Hex('other') }), false)
})

test('no gap when the gateway published a receipt for every call', () => {
  const es = [entry(GW, M, 'req_1'), entry(GW, M, 'req_2'), entry(GW, M, 'req_3')]
  const r = findGaps(es, es.map(receiptFor), keyFromUri(M).address, keyFromUri(GW).address, NOW, 15_000)
  assert.deepEqual({ ...r, miner: '' }, { miner: '', minerCount: 3, gatewayCount: 3, missing: [], forged: 0 })
})

test('a withheld receipt is flagged with its request id', () => {
  const es = [entry(GW, M, 'req_1'), entry(GW, M, 'req_2'), entry(GW, M, 'req_3')]
  const r = findGaps(es, [receiptFor(es[0]), receiptFor(es[2])], keyFromUri(M).address, keyFromUri(GW).address, NOW, 15_000)
  assert.equal(r.minerCount, 3)
  assert.equal(r.gatewayCount, 2)
  assert.deepEqual(r.missing, ['req_2'])
})

test('a receipt for a different request body does not count', () => {
  const e = entry(GW, M, 'req_1')
  const r = findGaps([e], [{ ...receiptFor(e), request_sha256: sha256Hex('something else') }], keyFromUri(M).address, keyFromUri(GW).address, NOW, 15_000)
  assert.deepEqual(r.missing, ['req_1'])
})

test('a miner cannot frame the gateway with invented calls', () => {
  const forged = { ...entry('//SomeoneElse', M, 'req_fake'), caller: keyFromUri(GW).address }
  const r = findGaps([forged], [], keyFromUri(M).address, keyFromUri(GW).address, NOW, 15_000)
  assert.equal(r.forged, 1)
  assert.deepEqual(r.missing, [])
  assert.equal(r.minerCount, 0)
})

test('recent calls (inside the grace window) and validator hidden tests are not counted', () => {
  const recent = entry(GW, M, 'req_new', NOW - 1_000)
  const hidden = entry(V, M, 'hid_1')
  const r = findGaps([recent, hidden], [], keyFromUri(M).address, keyFromUri(GW).address, NOW, 15_000)
  assert.equal(r.minerCount, 0)
  assert.deepEqual(r.missing, [])
})

// ---- retries and persistence (one gap must not drop all weights) ----
import { retryMissing, WithholdingTracker } from '../src/core/minerlog.ts'

const MINER = 'miner-hk'
const ref = (id: string, sha = 'sha-' + id) => ({ request_id: id, miner_hotkey: MINER, request_sha256: sha })
const shas = (...ids: string[]) => new Map(ids.map(id => [id, 'sha-' + id]))

test('retry: a lagging receipt found on the 2nd attempt is not a gap; backoff doubles', async () => {
  const waits: number[] = []
  let calls = 0
  const r = await retryMissing(['req_1'], MINER, async () => (++calls >= 2 ? [ref('req_1')] : []), () => true, shas('req_1'), { retries: 3, backoffMs: 1000 }, async ms => { waits.push(ms) })
  assert.deepEqual(r.stillMissing, [])
  assert.equal(r.found.length, 1)
  assert.equal(r.attempts, 2)
  assert.deepEqual(waits, [1000, 2000])
})

test('retry: network errors are retried; a receipt that never comes stays missing after all attempts', async () => {
  const waits: number[] = []
  let calls = 0
  const r = await retryMissing(['req_1', 'req_2'], MINER, async id => { calls++; if (calls === 1) throw new Error('ECONNRESET'); return id === 'req_1' ? [ref('req_1')] : [] }, () => true, shas('req_1', 'req_2'), { retries: 3, backoffMs: 10 }, async ms => { waits.push(ms) })
  assert.deepEqual(r.stillMissing, ['req_2'])
  assert.equal(r.attempts, 3)
  assert.deepEqual(waits, [10, 20, 40])
})

test('retry: an unverifiable receipt, or one for a different request body, does not count', async () => {
  const noSleep = async () => {}
  const forged = await retryMissing(['req_1'], MINER, async () => [ref('req_1')], () => false, shas('req_1'), { retries: 2, backoffMs: 0 }, noSleep)
  assert.deepEqual(forged.stillMissing, ['req_1'])
  const otherBody = await retryMissing(['req_1'], MINER, async () => [ref('req_1', 'sha-other')], () => true, shas('req_1'), { retries: 2, backoffMs: 0 }, noSleep)
  assert.deepEqual(otherBody.stillMissing, ['req_1'])
})

const policy = { retries: 3, backoffMs: 0, persistChecks: 2, repeatEpochs: 3, epochWindow: 10 }

test('tracker: a single gap (after retries) is watched, not distrusted', () => {
  const t = new WithholdingTracker(policy)
  t.observe(5, MINER, ['req_1'])
  const v = t.verdict(5)
  assert.equal(v.distrust, false)
  assert.deepEqual(v.gapEpochs, [5])
  assert.match(v.reason, /watching, not distrusted/)
})

test('tracker: the same receipt still missing on a second check is a persistent gap', () => {
  const t = new WithholdingTracker(policy)
  t.observe(5, MINER, ['req_1'])
  t.observe(5, MINER, ['req_1'])
  const v = t.verdict(5)
  assert.equal(v.distrust, true)
  assert.deepEqual(v.persistent, ['req_1'])
})

test('tracker: a receipt that turns up later clears its strike', () => {
  const t = new WithholdingTracker(policy)
  t.observe(5, MINER, ['req_1'])
  t.observe(5, MINER, [])
  t.observe(6, MINER, [])
  assert.equal(t.verdict(6).distrust, false)
  assert.deepEqual(t.verdict(6).persistent, [])
})

test('tracker: gaps that each resolve but repeat in 3 different epochs distrust the gateway', () => {
  const t = new WithholdingTracker(policy)
  for (const [epoch, id] of [[1, 'a'], [4, 'b'], [7, 'c']] as const) { t.observe(epoch, MINER, [id]); t.observe(epoch, MINER, []) }
  const v = t.verdict(7)
  assert.equal(v.distrust, true)
  assert.deepEqual(v.gapEpochs, [1, 4, 7])
  assert.match(v.reason, /3 of the last 10 epochs/)
})

test('tracker: several gaps in ONE epoch are not "repeated across epochs"', () => {
  const t = new WithholdingTracker(policy)
  for (const id of ['a', 'b', 'c']) { t.observe(3, MINER, [id]); t.observe(3, MINER, []) }
  assert.equal(t.verdict(3).distrust, false)
})

test('tracker: gap epochs older than the window are forgotten', () => {
  const t = new WithholdingTracker(policy)
  for (const e of [1, 2, 3]) { t.observe(e, MINER, ['x' + e]); t.observe(e, MINER, []) }
  assert.equal(t.verdict(3).distrust, true)
  assert.equal(t.verdict(12).distrust, false)
  assert.deepEqual(t.verdict(12).gapEpochs, [3])
})

test('tracker: one miner\'s clean check does not clear another miner\'s strike', () => {
  const t = new WithholdingTracker(policy)
  t.observe(5, 'miner-a', ['req_1'])
  t.observe(5, 'miner-b', [])
  t.observe(5, 'miner-a', ['req_1'])
  assert.deepEqual(t.verdict(5).persistent, ['req_1'])
})

test('the verifier\'s own hidden tests are excluded even when it shares the gateway\'s hotkey', () => {
  const shared = '//TestValidatorService'
  const hidden = entry(shared, M, 'hid_1'), paid = entry(shared, M, 'req_1')
  const r = findGaps([hidden, paid], [receiptFor(paid)], keyFromUri(M).address, keyFromUri(shared).address, NOW, 15_000, new Set(['hid_1']))
  assert.deepEqual({ count: r.minerCount, missing: r.missing }, { count: 1, missing: [] })
  const without = findGaps([hidden, paid], [receiptFor(paid)], keyFromUri(M).address, keyFromUri(shared).address, NOW, 15_000)
  assert.deepEqual(without.missing, ['hid_1'])
})
