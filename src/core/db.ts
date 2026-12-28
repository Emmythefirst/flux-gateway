// SQLite storage (Node's built-in node:sqlite, no native dependency).
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export type DB = DatabaseSync

const SCHEMA = `
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,      -- sha256 of the key; the key itself is shown once and never stored
  customer_address TEXT NOT NULL,     -- the coldkey the customer deposits test TAO from
  created_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS accounts (
  customer_address TEXT PRIMARY KEY,
  credit_rao INTEGER NOT NULL DEFAULT 0,
  spent_rao INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS deposits (
  id TEXT PRIMARY KEY,                -- finalized block hash : event index (idempotency key)
  from_address TEXT NOT NULL,
  amount_rao INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  credited_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  request_id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL,
  idempotency_key TEXT,
  status TEXT NOT NULL,               -- answered | no_passing_answer
  charged_rao INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS receipts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  miner_hotkey TEXT NOT NULL,
  json TEXT NOT NULL                  -- the full signed receipt
);
CREATE TABLE IF NOT EXISTS audit (       -- raw bodies kept briefly so validators can re-check a sample
  request_id TEXT NOT NULL,
  miner_hotkey TEXT NOT NULL,         -- '' for the request body itself
  body TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (request_id, miner_hotkey)
);
CREATE TABLE IF NOT EXISTS spent_tokens (  -- prepaid tokens already used (sha256 of the token id)
  t_hash TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_pending (  -- requests whose audit sample isn't decided yet
  request_id TEXT PRIMARY KEY,
  block INTEGER NOT NULL              -- the block the request was handled at (the decision uses block + 2)
);
CREATE TABLE IF NOT EXISTS gamma_totals (   -- last GammaSpent total read per spending hotkey
  hotkey TEXT PRIMARY KEY,
  total INTEGER NOT NULL,             -- gamma units (10^9 per gamma = per US dollar)
  counter INTEGER NOT NULL            -- the subnet's RegisteredSubnetCounter when it was read
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  db.exec(SCHEMA)
  return db
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

export const kvGet = (db: DB, k: string): string | undefined => (db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v
export const kvSet = (db: DB, k: string, v: string): void => { db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v) }
