import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateInvoice, parseInvoice } from '../src/examples/invoice/invoice.ts'
import { invoiceChecker } from '../src/examples/invoice/checker.ts'
import { canonicalJson } from '../src/core/crypto.ts'

const check = (req: any, ans: any) => invoiceChecker.check(req, ans) as { pass: boolean; score: number; reason: string }

test('good parser passes and matches ground truth on 2000 seeds', () => {
  for (let s = 0; s < 2000; s++) {
    const { request, truth } = generateInvoice(s)
    const ans = parseInvoice(request.text)
    assert.equal(check(request, ans).pass, true, `seed ${s}`)
    assert.equal(canonicalJson(ans), canonicalJson(truth), `seed ${s}`)
  }
})

test('dropped line item (the bad miner) fails on the sum', () => {
  const { request } = generateInvoice(7)
  const ans = parseInvoice(request.text)
  ans.line_items.pop()
  const r = check(request, ans)
  assert.equal(r.pass, false)
  assert.match(r.reason, /line items sum to .* but total is/)
  assert.ok(r.score > 0 && r.score < 1)
})

test('wrong line amount fails', () => {
  const { request } = generateInvoice(8)
  const ans = parseInvoice(request.text)
  ans.line_items[0].amount += 1
  const r = check(request, ans)
  assert.equal(r.pass, false)
  assert.match(r.reason, /line 1: .* is not/)
})

test('internally consistent but invented answer fails grounding', () => {
  const { request } = generateInvoice(9)
  const ans = { vendor: 'Made Up Ltd', invoice_number: 'INV-0000-0000', date: '2026-01-01', currency: 'USD', line_items: [{ description: 'Gold bar', quantity: 1, unit_price: 10, amount: 10 }], total: 10 }
  const r = check(request, ans)
  assert.equal(r.pass, false)
  assert.match(r.reason, /not found in the invoice text/)
})

test('schema errors fail with score 0', () => {
  const { request } = generateInvoice(10)
  for (const bad of [null, 'text', {}, { ...parseInvoice(request.text), total: '12.00' }, { ...parseInvoice(request.text), line_items: [] }, { ...parseInvoice(request.text), date: '01/02/2026' }]) {
    const r = check(request, bad)
    assert.equal(r.pass, false)
    assert.equal(r.score, 0)
    assert.match(r.reason, /^schema:/)
  }
})
