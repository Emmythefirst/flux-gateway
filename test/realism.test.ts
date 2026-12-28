import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canaryRealism } from '../src/core/realism.ts'
import { invoiceChecker } from '../src/examples/invoice/checker.ts'
import { generateInvoice } from '../src/examples/invoice/invoice.ts'
import { textCanary } from '../src/examples/consensus/checker.ts'

const seeds = (n: number, from: number) => Array.from({ length: n }, (_, i) => from + i * 7919)

test('invoice canaries are drawn from the same generator as the demo traffic: indistinguishable', () => {
  const real = seeds(120, 1).map(s => generateInvoice(s).request.text)
  const can = seeds(120, 500_000).map(s => invoiceChecker.canary!(s).request.text)
  const r = canaryRealism(real, can)
  assert.equal(r.verdict, 'indistinguishable', JSON.stringify(r))
})

test('canaries that do not look like the traffic are flagged', () => {
  const real = Array.from({ length: 120 }, (_, i) => `Hi, my order #${1000 + i} has not arrived yet. Could you check where it is? Thanks, customer ${i}`)
  const can = seeds(120, 3).map(s => invoiceChecker.canary!(s).request.text)
  assert.equal(canaryRealism(real, can).verdict, 'distinguishable')
})

test("the consensus example's template sentences are easy to spot next to varied real text", () => {
  const subjects = ['Rain', 'The market', 'A new study', 'Our team', 'The mayor', 'Local schools', 'Two engineers', 'The festival']
  const real = Array.from({ length: 120 }, (_, i) => `Summarise: ${subjects[i % 8]} ${['said on Monday that', 'reported', 'found evidence', 'expects'][i % 4]} ${i * 37 % 100} percent of residents ${['support the plan', 'were affected', 'will travel', 'disagree'][(i >> 2) % 4]}, according to figures released ${['today', 'this week', 'in March', 'overnight'][(i >> 4) % 4]}.`)
  const can = seeds(120, 9).map(s => textCanary(s).request.text)
  assert.notEqual(canaryRealism(real, can).verdict, 'indistinguishable', 'a fixed template is a tell: real canaries must come from real-looking inputs')
})

test('too few samples is an error, not a verdict', () => {
  assert.throws(() => canaryRealism(['a'], ['b']), /need at least/)
})
