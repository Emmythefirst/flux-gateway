import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canaryRealism } from '../src/core/realism.ts'
import { invoiceChecker } from '../src/examples/invoice/checker.ts'
import { generateInvoice } from '../src/examples/invoice/invoice.ts'
import { textCanary, trafficSentence } from '../src/examples/consensus/checker.ts'
import { CANARY_POOL, TRAFFIC_POOL, redrawNumbers } from '../src/examples/consensus/corpus.ts'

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

test("the consensus example's canaries, each used once, can't be told from its traffic", () => {
  const real = TRAFFIC_POOL.map((s, i) => `Summarise: ${redrawNumbers(s, i + 1)}`)
  const can = CANARY_POOL.map((s, i) => `Summarise: ${redrawNumbers(s, i + 1000)}`)
  const r = canaryRealism(real, can)
  assert.equal(r.verdict, 'indistinguishable', JSON.stringify(r))
})

test('but a small pool reused over and over becomes recognisable, which the realism check flags', () => {
  const real = seeds(160, 7).map(s => `Summarise: ${trafficSentence(s)}`)
  const can = seeds(160, 900_001).map(s => textCanary(s).request.text)
  assert.notEqual(canaryRealism(real, can).verdict, 'indistinguishable', 'repeats are a tell: a real subnet needs a fresh source of canaries')
})

test('a fixed sentence template is a tell next to real text (why the example draws from a corpus)', () => {
  const S = ['The council', 'A small bakery', 'The river authority', 'Our school board'], V = ['approved', 'postponed', 'announced', 'rejected'], O = ['a new bridge budget', 'the summer festival', 'longer opening hours', 'a solar roof project'], W = ['on Tuesday', 'after a long debate', 'last weekend', 'this morning']
  const template = seeds(120, 3).map(s => `Summarise: ${S[s % 4]} ${V[(s >> 2) % 4]} ${O[(s >> 4) % 4]} ${W[(s >> 6) % 4]}.`)
  const real = seeds(120, 7).map(s => `Summarise: ${trafficSentence(s)}`)
  assert.equal(canaryRealism(real, template).verdict, 'distinguishable')
})

test('too few samples is an error, not a verdict', () => {
  assert.throws(() => canaryRealism(['a'], ['b']), /need at least/)
})
