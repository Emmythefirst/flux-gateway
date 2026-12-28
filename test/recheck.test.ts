import { test } from 'node:test'
import assert from 'node:assert/strict'
import { recheck } from '../src/core/recheck.ts'
import { sha256Hex } from '../src/core/crypto.ts'
import { contentSha256 } from '../src/core/assignment.ts'
import { requestBody } from '../src/core/reliability.ts'
import { invoiceChecker } from '../src/examples/invoice/checker.ts'
import { consensusChecker } from '../src/examples/consensus/checker.ts'
import { generateInvoice } from '../src/examples/invoice/invoice.ts'
import { runChecker } from '../src/checker/types.ts'
import type { Receipt } from '../src/core/receipts.ts'

const unweighted = (rs: Receipt[]) => ({ weights: rs.map(() => 1) })

/** A request as an honest gateway records it: two miners, their bodies, and receipts with the checker's verdicts. */
async function honest(checker = invoiceChecker as any, answers?: unknown[], text?: string) {
  const { request, truth } = generateInvoice(5)
  const t = text ?? request.text
  const wrong = { ...truth, line_items: truth.line_items.slice(0, -1) }
  const as = answers ?? [truth, wrong]
  const body = requestBody('req_1', t), bodies = as.map(a => JSON.stringify(a))
  const verdicts = await runChecker(checker, { text: t }, as)
  const receipts = as.map((_, i) => ({
    request_id: 'req_1', miner_hotkey: `m${i}`, status: 'ok', request_sha256: sha256Hex(body), response_sha256: sha256Hex(bodies[i]),
    content_sha256: contentSha256({ text: t }), canary_seed: null, pass: verdicts[i].pass, score: verdicts[i].score, paid: true,
  })) as unknown as Receipt[]
  return { body, receipts, responses: Object.fromEntries(bodies.map((b, i) => [`m${i}`, b])) as Record<string, string> }
}

test("an honest gateway's receipts agree with the miners' own copies", async () => {
  const h = await honest()
  assert.deepEqual(await recheck(invoiceChecker, h.receipts, h.body, h.responses, unweighted, 'miners'), { verdict: 'agree' })
})

test('a lie about one miner is caught from that miner\'s copy alone, without any sample', async () => {
  const h = await honest()
  h.receipts[0] = { ...h.receipts[0], pass: false, score: 0 }
  const v = await recheck(invoiceChecker, h.receipts, h.body, { m0: h.responses.m0 }, unweighted, 'miners')
  assert.equal(v.verdict, 'disagree')
  assert.match((v as any).why, /miner's own copy/)
})

test('a doctored copy is ignored, so a miner cannot frame an honest gateway', async () => {
  const h = await honest()
  const v = await recheck(invoiceChecker, h.receipts, h.body, { ...h.responses, m1: h.responses.m0 }, unweighted, 'miners')
  assert.equal(v.verdict, 'agree', "m1's fake copy doesn't match its receipt hash, so only m0 is checked")
  assert.deepEqual(await recheck(invoiceChecker, h.receipts, h.body.replace('req_1', 'req_2'), h.responses, unweighted, 'miners'), { verdict: 'incomplete' })
})

test('a checker that compares answers needs every copy; with one missing the request is skipped', async () => {
  const say = (t: string) => ({ text: t })
  const answers = [say('The council approved the bridge budget.'), say('Council approved the bridge budget on Tuesday.'), say('The council approved the budget for the bridge.')]
  const h = await honest(consensusChecker(), answers, 'Summarise: the council approved the bridge budget on Tuesday.')
  const c = consensusChecker()
  assert.deepEqual(await recheck(c, h.receipts, h.body, h.responses, unweighted, 'miners'), { verdict: 'agree' })
  assert.deepEqual(await recheck(c, h.receipts, h.body, { m0: h.responses.m0, m1: h.responses.m1 }, unweighted, 'miners'), { verdict: 'incomplete' })
})

test('from the gateway\'s own audit store, anything missing is the gateway\'s fault', async () => {
  const h = await honest()
  assert.deepEqual(await recheck(invoiceChecker, h.receipts, h.body, h.responses, unweighted, 'gateway'), { verdict: 'agree' })
  assert.equal((await recheck(invoiceChecker, h.receipts, h.body, { m0: h.responses.m0 }, unweighted, 'gateway')).verdict, 'disagree')
})

test('a payload hash that is not the real payload is caught from an authentic body', async () => {
  const h = await honest()
  h.receipts = h.receipts.map(r => ({ ...r, content_sha256: 'ff'.repeat(32) }))
  const v = await recheck(invoiceChecker, h.receipts, h.body, h.responses, unweighted, 'miners')
  assert.match((v as any).why, /payload hash/)
})
