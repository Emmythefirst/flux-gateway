import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reliabilityAt, CANARY_WINDOW } from '../src/core/reliability.ts'
import { consensusChecker, textCanary, canarySentence } from '../src/examples/consensus/checker.ts'
import { invoiceChecker } from '../src/examples/invoice/checker.ts'
import { generateInvoice } from '../src/examples/invoice/invoice.ts'
import { runChecker, judgeCanary } from '../src/checker/types.ts'

const T0 = Date.parse('2026-12-28T10:00:00Z')
const C = (miner: string, i: number, score: number, canary = true) => ({ request_id: `c${i}`, miner_hotkey: miner, ts: new Date(T0 + i * 1000).toISOString(), score, canary_seed: canary ? i : null })

test('weight = canary record with a 0.5 prior; only canaries before the cutoff count', () => {
  assert.equal(reliabilityAt([], 'm', T0), 0.5, 'no record: 0.5')
  const rs = [C('m', 1, 1), C('m', 2, 1), C('m', 3, 0), C('other', 4, 0), C('m', 5, 1, false)]
  assert.equal(reliabilityAt(rs, 'm', T0 + 10_000), (2 + 1) / (3 + 2))
  assert.equal(reliabilityAt(rs, 'm', T0 + 2000), (1 + 1) / (1 + 2), 'strictly before the cutoff')
})

test('only the last N canaries count, so a miner can recover (or lose) its weight', () => {
  const rs = [...Array.from({ length: 30 }, (_, i) => C('m', i, 0)), ...Array.from({ length: CANARY_WINDOW }, (_, i) => C('m', 100 + i, 1))]
  assert.equal(reliabilityAt(rs, 'm', T0 + 1e9), (CANARY_WINDOW + 1) / (CANARY_WINDOW + 2))
})

test('the result does not depend on the order receipts arrive in (gateway and validator agree)', () => {
  const rs = Array.from({ length: 40 }, (_, i) => C('m', i, (i * 7) % 3 / 2))
  assert.equal(reliabilityAt(rs, 'm', T0 + 1e9), reliabilityAt([...rs].reverse(), 'm', T0 + 1e9))
})

const req = { text: 'Summarise: The council approved the new bridge budget after a long debate on Tuesday.' }
const A = (text: string) => ({ text })
const truthful = [A('The council approved the new bridge budget after a long debate.'), A('After a long Tuesday debate, the council approved the bridge budget.')]
const colluders = [A('The council rejected the bridge plan and cut the library budget.'), A('Council rejected the bridge plan, cut library budget.'), A('The council rejected the bridge plan and cut library budget.')]

test('unweighted, three colluding miners outvote two truthful ones', async () => {
  const out = await runChecker(consensusChecker(), req, [...truthful, ...colluders])
  assert.deepEqual(out.map(r => r.pass), [false, false, true, true, true])
})

test('weighted by canary record, the truthful pair wins and the colluders are rejected', async () => {
  const weights = [0.95, 0.9, 0.1, 0.15, 0.1] // the colluders got canaries wrong
  const out = await runChecker(consensusChecker(), req, [...truthful, ...colluders], { weights })
  assert.deepEqual(out.map(r => r.pass), [true, true, false, false, false])
  assert.match(out[0].reason, /% of the vote weight/)
})

test('all weights 1 is exactly the old unweighted rule', async () => {
  const answers = [...truthful, ...colluders]
  assert.deepEqual(await runChecker(consensusChecker(), req, answers, { weights: answers.map(() => 1) }), await runChecker(consensusChecker(), req, answers))
})

test('canaries regenerate from their seed, and judge the known answer right', () => {
  assert.equal(canarySentence(42), canarySentence(42))
  assert.notEqual(canarySentence(42), canarySentence(43))
  const c = textCanary(7)
  assert.equal(c.request.text, textCanary(7).request.text)
  assert.equal(judgeCanary(c, { text: canarySentence(7) }).pass, true)
  assert.equal(judgeCanary(c, { text: 'Buy cheap watches online today' }).pass, false)
  assert.equal(judgeCanary(c, undefined).score, 0)
  const inv = invoiceChecker.canary!(99), { truth } = generateInvoice(99)
  assert.equal(judgeCanary(inv, truth).score, 1)
  assert.equal(judgeCanary(inv, { ...truth, total: truth.total + 1 }).score, 0)
})

test('runChecker refuses weights that do not line up with the answers', async () => {
  await assert.rejects(runChecker(consensusChecker(), req, truthful, { weights: [1] }), /1 weights for 2 answers/)
})

test('a passing answer scores by agreement with the majority, not with the outliers it beat', async () => {
  const weights = [0.95, 0.9, 0.1, 0.15, 0.1]
  const out = await runChecker(consensusChecker(), req, [...truthful, ...colluders], { weights })
  assert.ok(out[0].score >= 0.5 && out[1].score >= 0.5, `truthful answers score ${out[0].score}, ${out[1].score}`)
  assert.ok(out.slice(2).every(r => r.score < 0.3), 'the colluders score low: they disagree with the majority')
})
