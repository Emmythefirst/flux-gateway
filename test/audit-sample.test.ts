import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSampled, decidePendingAudits, checkReceiptBlock, auditTiming } from '../src/core/audit-sample.ts'
import { openDb } from '../src/core/db.ts'

const hash = (n: number) => '0x' + n.toString(16).padStart(64, '0')

test('sampling is deterministic and close to the rate', () => {
  assert.equal(isSampled(hash(7), 'req_a', 0.1), isSampled(hash(7), 'req_a', 0.1))
  let kept = 0
  for (let i = 0; i < 5000; i++) if (isSampled(hash(1000 + (i % 97)), `req_${i}`, 0.1)) kept++
  assert.ok(kept > 400 && kept < 600, `kept ${kept} of 5000 at rate 0.1`)
  assert.equal(isSampled(hash(1), 'x', 1), true)
  assert.equal(isSampled(hash(1), 'x', 0), false)
})

test('a different decision block changes the sample (the gateway cannot know it in advance)', () => {
  const ids = Array.from({ length: 200 }, (_, i) => `req_${i}`)
  const a = ids.filter(id => isSampled(hash(1), id, 0.5)), b = ids.filter(id => isSampled(hash(2), id, 0.5))
  assert.notDeepEqual(a, b)
})

test('a lower gateway rate keeps a subset of a higher validator rate (same seed)', () => {
  for (let i = 0; i < 500; i++) if (isSampled(hash(9), `r${i}`, 0.05)) assert.ok(isSampled(hash(9), `r${i}`, 0.2))
})

test('decidePendingAudits deletes unsampled bodies once the decision block is final, and keeps the sample', async () => {
  const db = openDb(':memory:')
  for (let i = 0; i < 40; i++) {
    db.prepare('INSERT INTO audit (request_id, miner_hotkey, body, expires_at) VALUES (?, ?, ?, ?)').run(`r${i}`, '', 'request body', 9e12)
    db.prepare('INSERT INTO audit (request_id, miner_hotkey, body, expires_at) VALUES (?, ?, ?, ?)').run(`r${i}`, 'miner', 'answer', 9e12)
    db.prepare('INSERT INTO audit_pending (request_id, block) VALUES (?, ?)').run(`r${i}`, 100)
  }
  const D = 60
  const early = await decidePendingAudits(db, 100 + D - 1, async n => hash(n), 0.25, D)
  assert.deepEqual(early, { kept: 0, deleted: 0 }, 'nothing is decided before the decision block is final')
  const r = await decidePendingAudits(db, 100 + D, async n => hash(n), 0.25, D)
  assert.equal(r.kept + r.deleted, 40)
  const left = (db.prepare('SELECT DISTINCT request_id FROM audit').all() as { request_id: string }[]).map(x => x.request_id).sort()
  const expected = Array.from({ length: 40 }, (_, i) => `r${i}`).filter(id => isSampled(hash(160), id, 0.25)).sort()
  assert.deepEqual(left, expected)
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM audit_pending').get() as { n: number }).n, 0)
})

test('a receipt may not name a block older than the tolerance (its deciding hash would already be known)', () => {
  for (const net of ['local', 'test']) {
    const t = auditTiming(net), blockMs = net === 'local' ? 250 : 12_000
    assert.ok(t.delayBlocks * blockMs > t.toleranceMs + t.skewMs, `${net}: the deciding block must be in the future for any block the gateway may name`)
  }
  const t = auditTiming('local'), ts = '2026-12-27T12:00:10.000Z', at = Date.parse(ts)
  assert.equal(checkReceiptBlock(at - 300, ts, t).ok, true)
  assert.equal(checkReceiptBlock(at - 30_000, ts, t).ok, false)
  assert.match(checkReceiptBlock(at - 30_000, ts, t).why!, /backdated/)
  assert.equal(checkReceiptBlock(at + 60_000, ts, t).ok, false)
})
