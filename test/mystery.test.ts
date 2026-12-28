import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { u8aToHex } from '@polkadot/util'
import { cryptoReady, keyFromUri, sha256Hex } from '../src/core/crypto.ts'
import { signReceipt, minerResponseMessage, type ReceiptBody } from '../src/core/receipts.ts'
import { judgeMystery } from '../src/core/mystery.ts'
import { invoiceChecker } from '../src/examples/invoice/checker.ts'
import { generateInvoice } from '../src/examples/invoice/invoice.ts'

before(async () => { await cryptoReady() })
const CHAIN = '0x' + 'ab'.repeat(32)
const SEED = 77

/** What an honest gateway would answer: the given answer from the good miner, signed receipts. */
function response(answer: unknown, o: Partial<ReceiptBody> = {}, extra: Record<string, unknown> = {}) {
  const gw = keyFromUri('//TestGateway'), miner = keyFromUri('//TestMiner')
  const resp = JSON.stringify(answer)
  const r = signReceipt(gw, {
    v: 1, request_id: 'req_1', chain: CHAIN, netuid: 2, gateway_hotkey: gw.address, miner_hotkey: miner.address, miner_uid: 2,
    request_sha256: sha256Hex('{}'), response_sha256: sha256Hex(resp), miner_signature: u8aToHex(miner.sign(minerResponseMessage('req_1', sha256Hex(resp), gw.address))),
    status: 'ok', pass: true, score: 1, reason: 'all checks passed', latency_ms: 10, block: 1, content_sha256: 'cc'.repeat(32), beacon_tip: 'aa'.repeat(32), beacon_index: 1, beacon_value: 'bb'.repeat(32),
    fanout: 0, canary_seed: null, chosen: true, paid: true, payment: 'transfer', ts: new Date().toISOString(), ...o,
  })
  return { gw: gw.address, res: { status: 200, body: { request_id: 'req_1', result: answer, miner_hotkey: miner.address, receipts: [r], ...extra } } }
}

test('a right answer is credited to the miner that gave it, at 100%', async () => {
  const { gw, res } = response(generateInvoice(SEED).truth)
  const m = await judgeMystery(invoiceChecker, invoiceChecker.canary!(SEED), res, gw, CHAIN)
  assert.equal(m.truth, 1); assert.equal(m.problem, undefined); assert.equal(m.miner, keyFromUri('//TestMiner').address)
})

test('an answer that passes the checker but is wrong is credited at 0% (what a canary leak would hide)', async () => {
  const { truth } = generateInvoice(SEED)
  const { gw, res } = response({ ...truth, invoice_number: truth.invoice_number.replace(/\d$/, d => String((Number(d) + 1) % 10)) })
  const m = await judgeMystery(invoiceChecker, invoiceChecker.canary!(SEED), res, gw, CHAIN)
  assert.equal(m.truth, 0)
})

test('charging for an answer the checker fails is a problem, and so is a wrong score', async () => {
  const { truth } = generateInvoice(SEED)
  const bad = response({ ...truth, line_items: truth.line_items.slice(0, -1) })
  assert.match((await judgeMystery(invoiceChecker, invoiceChecker.canary!(SEED), bad.res, bad.gw, CHAIN)).problem!, /checker fails/)
  const off = response(truth, { score: 0.7 })
  assert.match((await judgeMystery(invoiceChecker, invoiceChecker.canary!(SEED), off.res, off.gw, CHAIN)).problem!, /scored the answer 0.7/)
})

test('receipts that do not verify, or that do not match the answer returned, are problems', async () => {
  const { truth } = generateInvoice(SEED)
  const forged = response(truth)
  forged.res.body.receipts[0] = { ...forged.res.body.receipts[0], score: 0.9 }
  assert.match((await judgeMystery(invoiceChecker, invoiceChecker.canary!(SEED), forged.res, forged.gw, CHAIN)).problem!, /do not verify/)
  const other = response(truth, {}, { miner_hotkey: keyFromUri('//Someone').address })
  assert.match((await judgeMystery(invoiceChecker, invoiceChecker.canary!(SEED), other.res, other.gw, CHAIN)).problem!, /not the passing answer/)
})

test('no passing answer (502): nothing to credit and nothing wrong', async () => {
  const { gw, res } = response(generateInvoice(SEED).truth, { pass: false, chosen: false, paid: false })
  assert.deepEqual(await judgeMystery(invoiceChecker, invoiceChecker.canary!(SEED), { ...res, status: 502 }, gw, CHAIN), {})
})
