// Example subnet task: extract structured fields from invoice text.
// Everything is deterministic and CPU-only: no model, no paid service.
export interface LineItem { description: string; quantity: number; unit_price: number; amount: number }
export interface Invoice { vendor: string; invoice_number: string; date: string; currency: string; line_items: LineItem[]; total: number }
export interface InvoiceRequest { text: string }

const round2 = (x: number) => Math.round(x * 100) / 100
const money = (x: number) => x.toFixed(2)

/** Seeded PRNG so hidden tests and fixtures are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const VENDORS = ['Acme Paper Co.', 'Lagos Office Supply Ltd', 'Northwind Traders', 'Blue Harbor Print', 'Kite & Key Stationers']
const ITEMS: [string, number][] = [['A4 paper ream', 4.5], ['Stapler', 12], ['Ballpoint pens box', 6.25], ['Desk lamp', 38.9], ['USB-C cable', 9.99], ['Whiteboard marker set', 7.4], ['Filing cabinet', 145], ['Printer toner', 64.5]]
const CURRENCIES = ['USD', 'EUR', 'NGN', 'GBP']

/** Generate an invoice and its text. The Invoice is the ground truth. */
export function generateInvoice(seed: number): { request: InvoiceRequest; truth: Invoice } {
  const r = rng(seed)
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]
  const n = 2 + Math.floor(r() * 3)
  const chosen = [...ITEMS].sort(() => r() - 0.5).slice(0, n)
  const line_items = chosen.map(([description, unit]) => {
    const quantity = 1 + Math.floor(r() * 9)
    return { description, quantity, unit_price: unit, amount: round2(quantity * unit) }
  })
  const truth: Invoice = {
    vendor: pick(VENDORS),
    invoice_number: `INV-2026-${String(1000 + Math.floor(r() * 9000))}`,
    date: `2026-${String(1 + Math.floor(r() * 12)).padStart(2, '0')}-${String(1 + Math.floor(r() * 28)).padStart(2, '0')}`,
    currency: pick(CURRENCIES),
    line_items,
    total: round2(line_items.reduce((s, li) => s + li.amount, 0)),
  }
  const rows = line_items.map(li => `${String(li.quantity).padEnd(5)}${li.description.padEnd(26)}${money(li.unit_price).padStart(9)}${money(li.amount).padStart(11)}`)
  const text = [
    `INVOICE ${truth.invoice_number}`,
    `Vendor: ${truth.vendor}`,
    `Date: ${truth.date}`,
    `Currency: ${truth.currency}`,
    '',
    `${'Qty'.padEnd(5)}${'Description'.padEnd(26)}${'Unit'.padStart(9)}${'Amount'.padStart(11)}`,
    ...rows,
    '',
    `TOTAL DUE: ${money(truth.total)}`,
  ].join('\n')
  return { request: { text }, truth }
}

/** The good miner's extractor: a plain deterministic parser. */
export function parseInvoice(text: string): Invoice {
  const field = (re: RegExp) => text.match(re)?.[1]?.trim() ?? ''
  const line_items: LineItem[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^(\d+)\s+(.+?)\s{2,}(\d+\.\d{2})\s+(\d+\.\d{2})\s*$/)
    if (m) line_items.push({ description: m[2].trim(), quantity: Number(m[1]), unit_price: Number(m[3]), amount: Number(m[4]) })
  }
  return {
    vendor: field(/^Vendor:\s*(.+)$/m),
    invoice_number: field(/^INVOICE\s+(\S+)/m),
    date: field(/^Date:\s*(\S+)/m),
    currency: field(/^Currency:\s*(\S+)/m),
    line_items,
    total: Number(field(/^TOTAL DUE:\s*([\d.]+)/m)),
  }
}
