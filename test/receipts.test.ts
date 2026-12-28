import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { u8aToHex } from '@polkadot/util'
import { cryptoReady, keyFromUri, sha256Hex } from '../src/core/crypto.ts'
import { signReceipt, verifyReceipt, minerResponseMessage, type ReceiptBody } from '../src/core/receipts.ts'

before(async () => { await cryptoReady() })

const CHAIN = '0x' + 'ab'.repeat(32)
function body(): ReceiptBody {
  const gw = keyFromUri('//TestGateway'), miner = keyFromUri('//TestMiner')
  const resp = '{"total":1}'
  return {
    v: 1, request_id: 'req_1', chain: CHAIN, netuid: 2, gateway_hotkey: gw.address, miner_hotkey: miner.address, miner_uid: 2,
    request_sha256: sha256Hex('{"text":"x"}'), response_sha256: sha256Hex(resp),
    miner_signature: u8aToHex(miner.sign(minerResponseMessage('req_1', sha256Hex(resp), gw.address))),
    status: 'ok', pass: true, score: 1, reason: 'all checks passed', latency_ms: 12, block: 100, content_sha256: 'cc'.repeat(32), beacon_tip: 'aa'.repeat(32), beacon_index: 1, beacon_value: 'bb'.repeat(32), fanout: 0, canary_seed: null, chosen: true, paid: true, payment: 'gamma', ts: '2026-12-26T00:00:00.000Z',
  }
}

test('a gateway-signed receipt verifies against the trusted gateway hotkey', () => {
  const gw = keyFromUri('//TestGateway')
  assert.deepEqual(verifyReceipt(signReceipt(gw, body()), gw.address, CHAIN), { ok: true })
})

test('any edited field breaks the signature', () => {
  const gw = keyFromUri('//TestGateway')
  const r = signReceipt(gw, { ...body(), pass: false, score: 0.5, reason: 'x', chosen: false })
  for (const edit of [{ score: 1 }, { pass: true }, { paid: false }, { payment: 'transfer' }, { miner_uid: 3 }, { latency_ms: 1 }, { reason: 'fine' }]) {
    assert.equal(verifyReceipt({ ...r, ...edit } as any, gw.address, CHAIN).ok, false, JSON.stringify(edit))
  }
})

test('receipts from an untrusted key, another chain, or with a forged miner signature are rejected', () => {
  const gw = keyFromUri('//TestGateway'), other = keyFromUri('//NotTheOwner')
  assert.match(verifyReceipt(signReceipt(gw, body()), other.address, CHAIN).why!, /untrusted gateway/)
  const forged = signReceipt(other, { ...body(), gateway_hotkey: other.address })
  assert.equal(verifyReceipt(forged, gw.address, CHAIN).ok, false)
  assert.match(verifyReceipt(signReceipt(gw, body()), gw.address, '0x' + 'cd'.repeat(32)).why!, /another chain/)
  // gateway signs a receipt claiming the miner said something it never signed
  const lie = signReceipt(gw, { ...body(), response_sha256: sha256Hex('{"total":999}') })
  assert.match(verifyReceipt(lie, gw.address, CHAIN).why!, /bad miner signature/)
})

test('signing refuses a body naming a different gateway key', () => {
  assert.throws(() => signReceipt(keyFromUri('//NotTheOwner'), body()))
})
