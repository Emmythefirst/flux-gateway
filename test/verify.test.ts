import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { u8aToHex } from '@polkadot/util'
import { cryptoReady, keyFromUri, sha256Hex } from '../src/core/crypto.ts'
import { signReceipt, minerResponseMessage } from '../src/core/receipts.ts'
import { requestBody } from '../src/core/reliability.ts'
import { checkServed, judgeDispute } from '../src/client/verify.ts'
import { invoiceChecker } from '../src/examples/invoice/checker.ts'
import { consensusChecker } from '../src/examples/consensus/checker.ts'
import { generateInvoice } from '../src/examples/invoice/invoice.ts'

before(async () => { await cryptoReady() })
const CHAIN = '0x' + 'ab'.repeat(32)
const { request, truth } = generateInvoice(11)
const wrong = { ...truth, line_items: truth.line_items.slice(0, -1) }

/** A gateway's response: the given answer served, with a receipt claiming pass/score. */
function served(answer: unknown, pass: boolean, score: number) {
  const gw = keyFromUri('//TestGateway'), miner = keyFromUri('//TestMiner')
  const resp = JSON.stringify(answer), sha = sha256Hex(resp)
  const r = signReceipt(gw, {
    v: 1, request_id: 'req_9', chain: CHAIN, netuid: 2, gateway_hotkey: gw.address, miner_hotkey: miner.address, miner_uid: 3,
    request_sha256: sha256Hex(requestBody('req_9', request.text)), response_sha256: sha, miner_signature: u8aToHex(miner.sign(minerResponseMessage('req_9', sha, gw.address))),
    status: 'ok', pass, score, reason: 'all checks passed', latency_ms: 5, block: 1, content_sha256: 'cc'.repeat(32), beacon_tip: 'aa'.repeat(32), beacon_index: 1, beacon_value: 'bb'.repeat(32),
    fanout: 0, canary_seed: null, chosen: true, paid: true, payment: 'transfer', ts: new Date().toISOString(),
  })
  return { gw: gw.address, body: { request_id: 'req_9', result: answer, result_body: resp, miner_hotkey: miner.address, receipts: [r] } }
}

test('an honestly served answer checks out', async () => {
  const s = served(truth, true, 1)
  assert.deepEqual(await checkServed(invoiceChecker, request.text, s.body, s.gw, CHAIN), { ok: true })
})

test('a wrong answer called right becomes a dispute, and a validator upholds it from the receipt alone', async () => {
  const s = served(wrong, true, 1)
  const c = await checkServed(invoiceChecker, request.text, s.body, s.gw, CHAIN)
  assert.equal(c.ok, false)
  assert.ok(!c.ok && c.dispute, 'a provable dispute')
  const v = await judgeDispute(invoiceChecker, (c as any).dispute, s.gw, CHAIN)
  assert.equal(v.upheld, true, v.why)
})

test('a customer cannot fake a dispute: other answer bytes, another request, or a correct verdict', async () => {
  const s = served(truth, true, 1)
  assert.equal((await judgeDispute(invoiceChecker, { receipt: s.body.receipts[0], text: request.text, answer_body: JSON.stringify(wrong) }, s.gw, CHAIN)).upheld, false)
  assert.equal((await judgeDispute(invoiceChecker, { receipt: s.body.receipts[0], text: 'another invoice', answer_body: s.body.result_body }, s.gw, CHAIN)).upheld, false)
  assert.equal((await judgeDispute(invoiceChecker, { receipt: s.body.receipts[0], text: request.text, answer_body: s.body.result_body }, s.gw, CHAIN)).upheld, false)
})

test('consensus verdicts are not judged from one answer', async () => {
  const s = served({ text: 'x' }, true, 1)
  assert.match((await judgeDispute(consensusChecker(), { receipt: s.body.receipts[0], text: request.text, answer_body: s.body.result_body }, s.gw, CHAIN)).why, /compares answers/)
})
