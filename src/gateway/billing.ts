// Billing: customers deposit test TAO on chain, get credit, and are charged only for a passing answer.
// Credit is reserved before miners are called and refunded if no answer passes, so concurrent
// requests can't overspend.
import { randomBytes } from 'node:crypto'
import { sha256Hex } from '../core/crypto.ts'
import { tx, type DB } from '../core/db.ts'

export interface Deposit { id: string; from: string; amountRao: number; block: number }

/** Credit a finalized deposit exactly once. Returns false if this deposit id was already credited. */
export function creditDeposit(db: DB, d: Deposit): boolean {
  return tx(db, () => {
    const ins = db.prepare('INSERT OR IGNORE INTO deposits (id, from_address, amount_rao, block_number, credited_at) VALUES (?, ?, ?, ?, ?)').run(d.id, d.from, d.amountRao, d.block, new Date().toISOString())
    if (ins.changes === 0) return false
    db.prepare('INSERT INTO accounts (customer_address, credit_rao) VALUES (?, ?) ON CONFLICT(customer_address) DO UPDATE SET credit_rao = credit_rao + excluded.credit_rao').run(d.from, d.amountRao)
    return true
  })
}

/** Atomically hold `amount` of credit. Returns false (and holds nothing) if the balance can't cover it. */
export function reserve(db: DB, address: string, amount: number): boolean {
  return db.prepare('UPDATE accounts SET credit_rao = credit_rao - ? WHERE customer_address = ? AND credit_rao >= ?').run(amount, address, amount).changes === 1
}

export function refund(db: DB, address: string, amount: number): void {
  db.prepare('UPDATE accounts SET credit_rao = credit_rao + ? WHERE customer_address = ?').run(amount, address)
}

/** Turn a reservation into a charge. */
export function settle(db: DB, address: string, amount: number): void {
  db.prepare('UPDATE accounts SET spent_rao = spent_rao + ? WHERE customer_address = ?').run(amount, address)
}

export function balance(db: DB, address: string): { credit_rao: number; spent_rao: number } {
  const row = db.prepare('SELECT credit_rao, spent_rao FROM accounts WHERE customer_address = ?').get(address) as { credit_rao: number; spent_rao: number } | undefined
  return { credit_rao: row?.credit_rao ?? 0, spent_rao: row?.spent_rao ?? 0 }
}

// ---- API keys: stored hashed, shown once ----
export interface ApiKeyRow { id: string; customer_address: string }

export function createApiKey(db: DB, customerAddress: string): { id: string; key: string } {
  const key = `flux_sk_${randomBytes(24).toString('base64url')}`
  const id = `key_${randomBytes(6).toString('hex')}`
  db.prepare('INSERT INTO api_keys (id, key_hash, customer_address, created_at) VALUES (?, ?, ?, ?)').run(id, sha256Hex(key), customerAddress, new Date().toISOString())
  return { id, key }
}

export function lookupApiKey(db: DB, key: string): ApiKeyRow | undefined {
  // Keys are 192-bit random, so a plain sha256 is enough (no password-style stretching needed).
  return db.prepare('SELECT id, customer_address FROM api_keys WHERE key_hash = ? AND revoked = 0').get(sha256Hex(key)) as ApiKeyRow | undefined
}
