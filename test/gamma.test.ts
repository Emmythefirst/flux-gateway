import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/core/db.ts'
import { creditGammaTotal, gammaAccount, gammaBalanceDoc, balance, reserve, settle, createApiKey, lookupApiKey } from '../src/gateway/billing.ts'
import { servicesDocument, openApiSpec } from '../src/gateway/service-docs.ts'

const HK = '5GBnss6PAQM4okYR9oU3HBnxFaVZKph1scFTN58VdxEbYJ5g'
const G = 1_000_000_000

test('credits only what GammaSpent grew by, once per block', () => {
  const db = openDb(':memory:')
  assert.equal(creditGammaTotal(db, { id: 'b1:gamma:hk', hotkey: HK, total: 1 * G, counter: 1, block: 1 }), 1 * G)
  assert.equal(creditGammaTotal(db, { id: 'b1:gamma:hk', hotkey: HK, total: 1 * G, counter: 1, block: 1 }), 0, 'same block re-read')
  assert.equal(creditGammaTotal(db, { id: 'b2:gamma:hk', hotkey: HK, total: 1 * G, counter: 1, block: 2 }), 0, 'total unchanged')
  assert.equal(creditGammaTotal(db, { id: 'b3:gamma:hk', hotkey: HK, total: 3.5 * G, counter: 1, block: 3 }), 2.5 * G)
  assert.equal(balance(db, gammaAccount(HK)).credit_rao, 3.5 * G)
})

test('a re-registered subnet (counter grew) restarts totals from zero', () => {
  const db = openDb(':memory:')
  creditGammaTotal(db, { id: 'a', hotkey: HK, total: 5 * G, counter: 1, block: 1 })
  assert.equal(creditGammaTotal(db, { id: 'b', hotkey: HK, total: 2 * G, counter: 2, block: 9 }), 2 * G)
  assert.equal(balance(db, gammaAccount(HK)).credit_rao, 7 * G)
})

test('balance document follows the services standard (decimal USD strings)', () => {
  const db = openDb(':memory:')
  assert.deepEqual(gammaBalanceDoc(db, HK), { hotkey: HK, credited_usd: '0.00', used_usd: '0.00', remaining_usd: '0.00' })
  creditGammaTotal(db, { id: 'a', hotkey: HK, total: 1 * G, counter: 1, block: 1 })
  assert.equal(reserve(db, gammaAccount(HK), 0.01 * G), true)
  settle(db, gammaAccount(HK), 0.01 * G)
  assert.deepEqual(gammaBalanceDoc(db, HK), { hotkey: HK, credited_usd: '1.00', used_usd: '0.01', remaining_usd: '0.99' })
})

test('an API key created for a hotkey draws on that hotkey\'s gamma', () => {
  const db = openDb(':memory:')
  const { key } = createApiKey(db, gammaAccount(HK))
  assert.equal(lookupApiKey(db, key)?.customer_address, gammaAccount(HK))
})

test('services document and spec have what btcli needs', () => {
  const doc = servicesDocument('http://127.0.0.1:8080', 2, HK)
  assert.equal(doc.version, 1)
  assert.deepEqual(doc.publishers, [{ netuid: 2, hotkey: HK }])
  assert.deepEqual(doc.payments, [{ type: 'gamma', signature: 'btauth/1', balance: 'http://127.0.0.1:8080/v1/gamma/balance' }])
  assert.equal(doc.keys.create.operationId, 'createApiKey')
  const spec: any = openApiSpec('http://127.0.0.1:8080')
  assert.equal(spec.components.securitySchemes.btauth.name, 'X-Bittensor-Signature')
  const ops = Object.values(spec.paths).flatMap((p: any) => Object.values(p).map((o: any) => o.operationId))
  assert.deepEqual(ops.sort(), ['createApiKey', 'extractInvoice', 'getBalance', 'getInfo'])
  assert.ok(ops.includes(doc.keys.create.operationId))
  assert.deepEqual(spec.paths['/info'].get.security, [])
})
