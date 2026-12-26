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
