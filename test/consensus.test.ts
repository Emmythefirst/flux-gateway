import { test } from 'node:test'
import assert from 'node:assert/strict'
import { consensusChecker, similarity } from '../src/examples/consensus/checker.ts'
import { runChecker } from '../src/checker/types.ts'
import { invoiceChecker } from '../src/examples/invoice/checker.ts'
import { generateInvoice, parseInvoice } from '../src/examples/invoice/invoice.ts'

const req = { text: 'Summarise: The council approved the new bridge budget after a long debate on Tuesday.' }
const A = (text: string) => ({ text })
const honest = [
  A('The council approved the budget for the new bridge after a long debate.'),
  A('After a long debate on Tuesday, the council approved the new bridge budget.'),
  A('Council approved new bridge budget following long Tuesday debate.'),
]

test('similarity: paraphrases agree, unrelated text does not', () => {
  assert.ok(similarity(honest[0].text, honest[1].text) >= 0.5)
  assert.ok(similarity(honest[0].text, 'Buy cheap watches online today, free shipping!') < 0.1)
})

test('the majority passes; an off-topic answer and a spam answer are rejected as outliers', async () => {
  const out = await runChecker(consensusChecker(), req, [...honest, A('The weather was sunny and warm all week.'), A('Buy cheap watches online today, free shipping!')])
  assert.deepEqual(out.map(r => r.pass), [true, true, true, false, false])
  assert.match(out[0].reason, /majority \(3 of 5\)/)
  assert.match(out[4].reason, /^outlier: average agreement/)
  assert.ok(out[0].score > out[4].score, 'honest answers score higher than the outlier')
})

test('no majority: when every answer disagrees, nobody passes (and nobody is charged)', async () => {
  const out = await runChecker(consensusChecker(), req, [A('The bridge was cancelled.'), A('Sunny weather all week.'), A('Watches on sale.')])
  assert.ok(out.every(r => !r.pass))
  assert.match(out[0].reason, /no majority/)
})

test('two answers can never establish consensus', async () => {
  const out = await runChecker(consensusChecker(), req, honest.slice(0, 2))
  assert.ok(out.every(r => !r.pass))
  assert.match(out[0].reason, /consensus needs at least 3/)
})

test('missing or empty answers fail on shape and do not count towards the majority', async () => {
  const out = await runChecker(consensusChecker(), req, [...honest, undefined, A('   ')])
  assert.deepEqual(out.map(r => r.pass), [true, true, true, false, false])
  assert.match(out[3].reason, /^schema/)
})

test('a 2-vs-2 split has no strict majority', async () => {
  const out = await runChecker(consensusChecker(), req, [honest[0], honest[1], A('Watches on sale, free shipping today.'), A('Cheap watches on sale today with free shipping.')])
  assert.ok(out.every(r => !r.pass))
})

test('runChecker: checkers without checkAll still judge each answer on its own', async () => {
  const { request } = generateInvoice(3)
  const good = parseInvoice(request.text), bad = { ...good, line_items: good.line_items.slice(1) }
  const out = await runChecker(invoiceChecker, request, [good, bad, undefined])
  assert.deepEqual(out.map(r => r.pass), [true, false, false])
  assert.equal(out[2].reason, 'no parseable answer')
})
