// The subnet owner's checking function for invoice extraction. Deterministic.
// 1. the answer matches the schema
// 2. each line's amount = quantity x unit price
// 3. the line items add up to the total
// 4. the answer is grounded in the input: invoice number, vendor, total and each item appear in the text
import type { Checker, CheckResult } from '../../checker/types.ts'
import { generateInvoice, type Invoice, type InvoiceRequest } from './invoice.ts'
import { canonicalJson } from '../../core/crypto.ts'

const TOL = 0.005
const money = (x: number) => x.toFixed(2)
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)

function schemaErrors(a: any): string[] {
  const e: string[] = []
  if (!a || typeof a !== 'object') return ['answer is not an object']
  for (const f of ['vendor', 'invoice_number', 'date', 'currency'] as const) if (typeof a[f] !== 'string' || !a[f]) e.push(`missing ${f}`)
  if (typeof a.date === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(a.date)) e.push('date is not YYYY-MM-DD')
  if (typeof a.currency === 'string' && !/^[A-Z]{3}$/.test(a.currency)) e.push('currency is not a 3-letter code')
  if (!isNum(a.total)) e.push('total is not a number')
  if (!Array.isArray(a.line_items) || a.line_items.length === 0) e.push('no line_items')
  else a.line_items.forEach((li: any, i: number) => {
    if (typeof li?.description !== 'string' || !li.description) e.push(`line ${i + 1}: missing description`)
    if (!isNum(li?.quantity) || li.quantity <= 0) e.push(`line ${i + 1}: bad quantity`)
    if (!isNum(li?.unit_price) || li.unit_price < 0) e.push(`line ${i + 1}: bad unit_price`)
    if (!isNum(li?.amount)) e.push(`line ${i + 1}: bad amount`)
  })
  return e
}

export const invoiceChecker: Checker<InvoiceRequest, Invoice> = {
  name: 'invoice-v1',
  // a generated invoice whose true extraction is known: right = exactly the truth
  canary(seed) {
    const { request, truth } = generateInvoice(seed)
    return { request, judge: a => (a !== undefined && canonicalJson(a) === canonicalJson(truth) ? 1 : 0) }
  },
  check(request, answer): CheckResult {
    const schema = schemaErrors(answer)
    if (schema.length) return { pass: false, score: 0, reason: `schema: ${schema.slice(0, 3).join('; ')}` }
    const text = request.text
    const failures: string[] = []
    let checks = 0
    for (const [i, li] of answer.line_items.entries()) {
      checks++
      if (Math.abs(li.quantity * li.unit_price - li.amount) > TOL + 1e-9) failures.push(`line ${i + 1}: ${li.quantity} x ${money(li.unit_price)} is not ${money(li.amount)}`)
    }
    checks++
    const sum = answer.line_items.reduce((s, li) => s + li.amount, 0)
    if (Math.abs(sum - answer.total) > 0.01 + 1e-9) failures.push(`line items sum to ${money(sum)} but total is ${money(answer.total)}`)
    const grounded: [string, string][] = [['invoice_number', answer.invoice_number], ['vendor', answer.vendor], ['total', money(answer.total)], ...answer.line_items.map((li, i) => [`line ${i + 1}`, li.description] as [string, string])]
    for (const [name, value] of grounded) { checks++; if (!text.includes(value)) failures.push(`${name} "${value}" not found in the invoice text`) }
    const score = Math.round(((checks - failures.length) / checks) * 10_000) / 10_000
    return failures.length ? { pass: false, score, reason: failures[0] + (failures.length > 1 ? ` (+${failures.length - 1} more)` : '') } : { pass: true, score: 1, reason: 'all checks passed' }
  },
}
