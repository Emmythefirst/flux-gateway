// The Python verifier (python/flux_verify, for validators written in Python) must agree with the
// TypeScript validator byte for byte: same receipt verdicts, same weights. Skipped, loudly, without
// Python + bittensor (`npm run py:setup`).
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { u8aToHex } from '@polkadot/util'
import { cryptoReady, keyFromUri, sha256Hex } from '../src/core/crypto.ts'
import { signReceipt, verifyReceipt, minerResponseMessage, type ReceiptBody, type Receipt } from '../src/core/receipts.ts'
import { weightsFromReceipts, STRICT_PAYMENT_WEIGHTS, LOCAL_PAYMENT_WEIGHTS, type PaymentWeights } from '../src/core/weights.ts'

const PY = resolve(process.env.FLUX_PYTHON ?? '.venv/bin/python')
const pyOk = existsSync(PY) && spawnSync(PY, ['-I', '-c', 'import bittensor'], { encoding: 'utf8' }).status === 0
const why = pyOk ? false : `Python with bittensor not found at ${PY}; run \`npm run py:setup\``
before(async () => { await cryptoReady() })

const CHAIN = '0x' + 'ab'.repeat(32) + ':0x' + 'cd'.repeat(32)
function receipts(): Receipt[] {
  const gw = keyFromUri('//TestGateway'), good = keyFromUri('//TestMinerGood'), bad = keyFromUri('//TestMinerBad')
  const mk = (id: string, miner: typeof good, o: Partial<ReceiptBody>): Receipt => {
    const resp = `{"id":"${id}","m":"${miner.address.slice(0, 6)}"}`
    return signReceipt(gw, {
      v: 1, request_id: id, chain: CHAIN, netuid: 2, gateway_hotkey: gw.address, miner_hotkey: miner.address, miner_uid: miner === good ? 2 : 3,
      request_sha256: sha256Hex(`{"text":"${id}"}`), response_sha256: sha256Hex(resp),
      miner_signature: u8aToHex(miner.sign(minerResponseMessage(id, sha256Hex(resp), gw.address))),
      status: 'ok', pass: true, score: 1, reason: 'all checks passed', latency_ms: 40, block: 100, content_sha256: 'cc'.repeat(32), beacon_tip: 'aa'.repeat(32), beacon_index: 1, beacon_value: 'bb'.repeat(32), fanout: 0, canary_seed: null, chosen: false, paid: true, payment: 'gamma', ts: '2026-12-27T10:00:00.000Z', ...o,
    })
  }
  const list = [
    mk('r1', good, { chosen: true }),
    mk('r1', bad, { pass: false, score: 0.875, reason: 'line items sum to 120.00 but total is 353.40' }),
    mk('r2', good, { chosen: true, payment: 'transfer' }),
    mk('r2', bad, { pass: false, score: 0.9, reason: 'Kite & Key — “grounding” failed: café ✕', payment: 'transfer' }),
    mk('r3', good, { paid: false, pass: false, score: 0, reason: 'schema: missing vendor' }),
  ]
  const tampered = { ...mk('r4', good, {}), score: 0.5 }
  const otherChain = mk('r5', bad, { chain: '0x' + '11'.repeat(32) + ':0x' + '22'.repeat(32) })
  return [...list, tampered, otherChain]
}

function runPython(rs: Receipt[], trusted: string, pw: PaymentWeights) {
  const dir = mkdtempSync(join(tmpdir(), 'flux-pyv-'))
  const uidOf = { [keyFromUri('//TestMinerGood').address]: 2, [keyFromUri('//TestMinerBad').address]: 3 }
  writeFileSync(join(dir, 'r.json'), JSON.stringify(rs)); writeFileSync(join(dir, 'u.json'), JSON.stringify(uidOf)); writeFileSync(join(dir, 'p.json'), JSON.stringify(pw))
  const out = spawnSync(PY, ['-m', 'flux_verify', 'selftest', join(dir, 'r.json'), trusted, CHAIN, join(dir, 'u.json'), join(dir, 'p.json')], { encoding: 'utf8', cwd: resolve('python') })
  assert.equal(out.status, 0, out.stderr)
  return { ...(JSON.parse(out.stdout) as { verdicts: [boolean, string | null][]; weights: Record<string, number> }), uidOf }
}

test('Python and TypeScript agree on every receipt verdict (incl. non-ASCII text, fractional scores, tampering, other chain)', { skip: why }, () => {
  const rs = receipts(), gw = keyFromUri('//TestGateway').address
  const py = runPython(rs, gw, LOCAL_PAYMENT_WEIGHTS)
  const ts = rs.map(r => { const v = verifyReceipt(r, gw, CHAIN); return [v.ok, v.why ?? null] })
  assert.deepEqual(py.verdicts, ts)
  assert.deepEqual(ts.map(x => x[0]), [true, true, true, true, true, false, false])
})

test('Python and TypeScript compute the same weights, local and strict payment weights', { skip: why }, () => {
  const rs = receipts(), gw = keyFromUri('//TestGateway').address
  for (const pw of [LOCAL_PAYMENT_WEIGHTS, STRICT_PAYMENT_WEIGHTS, { gamma: 1, transfer: 0.25 }]) {
    const py = runPython(rs, gw, pw)
    const ok = rs.filter(r => verifyReceipt(r, gw, CHAIN).ok)
    const ts = weightsFromReceipts(ok, new Map(Object.entries(py.uidOf)), new Set(), pw)
    assert.deepEqual(py.weights, Object.fromEntries(ts.uids.map((u, i) => [String(u), ts.weights[i]])), JSON.stringify(pw))
  }
})

test('Python rejects every receipt when trusting a different gateway hotkey', { skip: why }, () => {
  const py = runPython(receipts(), keyFromUri('//NotTheGateway').address, LOCAL_PAYMENT_WEIGHTS)
  assert.ok(py.verdicts.every(([ok]) => !ok))
  assert.deepEqual(py.weights, {})
})
