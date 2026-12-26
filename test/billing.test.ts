import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/core/db.ts'
import { creditDeposit, reserve, refund, settle, balance, createApiKey, lookupApiKey } from '../src/gateway/billing.ts'

const A = '5FluxTestCustomerAddressAAAAAAAAAAAAAAAAAAAAAAA'

test('a deposit is credited exactly once, however often its block is scanned', () => {
  const db = openDb(':memory:')
  const d = { id: '0xblock:3', from: A, amountRao: 1_000_000_000, block: 10 }
  assert.equal(creditDeposit(db, d), true)
  assert.equal(creditDeposit(db, d), false)
  assert.equal(creditDeposit(db, { ...d }), false)
  assert.equal(balance(db, A).credit_rao, 1_000_000_000)
})

test('two real deposits (different events) are both credited', () => {
  const db = openDb(':memory:')
  creditDeposit(db, { id: '0xblock:3', from: A, amountRao: 500, block: 10 })
  creditDeposit(db, { id: '0xblock:4', from: A, amountRao: 700, block: 10 })
  assert.equal(balance(db, A).credit_rao, 1200)
})

test('reserve -> settle charges; reserve -> refund (no passing answer) charges nothing', () => {
  const db = openDb(':memory:')
  creditDeposit(db, { id: 'x:1', from: A, amountRao: 100, block: 1 })
  assert.equal(reserve(db, A, 30), true)
  settle(db, A, 30)
  assert.deepEqual(balance(db, A), { credit_rao: 70, spent_rao: 30 })
  assert.equal(reserve(db, A, 30), true)
  refund(db, A, 30)
  assert.deepEqual(balance(db, A), { credit_rao: 70, spent_rao: 30 })
})

test('reserve refuses when the balance cannot cover the price, and holds nothing', () => {
  const db = openDb(':memory:')
  creditDeposit(db, { id: 'x:1', from: A, amountRao: 25, block: 1 })
  assert.equal(reserve(db, A, 10), true)
  assert.equal(reserve(db, A, 10), true)
  assert.equal(reserve(db, A, 10), false)
  assert.equal(balance(db, A).credit_rao, 5)
  assert.equal(reserve(db, 'unknown-address', 1), false)
})

test('API keys are stored hashed and looked up by the key', () => {
  const db = openDb(':memory:')
  const { id, key } = createApiKey(db, A)
  assert.match(key, /^flux_sk_/)
  const stored = db.prepare('SELECT key_hash FROM api_keys WHERE id = ?').get(id) as { key_hash: string }
  assert.notEqual(stored.key_hash, key)
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM api_keys').all()).includes(key))
  assert.equal(lookupApiKey(db, key)?.customer_address, A)
  assert.equal(lookupApiKey(db, key + 'x'), undefined)
  db.prepare('UPDATE api_keys SET revoked = 1 WHERE id = ?').run(id)
  assert.equal(lookupApiKey(db, key), undefined)
})
