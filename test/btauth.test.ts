// btauth/1: official golden vectors, attack cases, and interop with the official Python SDK
// (bt.http_auth). The Python tests need .venv (npm run py:setup) or FLUX_PYTHON; they are
// skipped, loudly, if Python with bittensor is not available.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { u8aToHex, stringToU8a } from '@polkadot/util'
import { Keyring } from '@polkadot/keyring'
import { cryptoReady, keyFromUri, sha256Hex } from '../src/core/crypto.ts'
import { buildPayload, sign, verify, NonceStore } from '../src/core/btauth.ts'

before(async () => { await cryptoReady() })

const BODY = stringToU8a('{"prompt": "hello"}')
const NONCE = '1752076800000000000'
const TARGET = '/generate?stream=false'

test('golden vector: body hash and dev addresses', () => {
  assert.equal(sha256Hex(BODY), '341c57448e531310fbbe83f44cea2a5e838bd9e8a6b82b269f01d0dbbc23c3cc')
  assert.equal(keyFromUri('//Alice').address, '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY')
  assert.equal(keyFromUri('//Bob').address, '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty')
})

test('golden vector: ed25519 signature is byte-exact', () => {
  const aliceEd = new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromUri('//Alice')
  assert.equal(aliceEd.address, '5FA9nQDVg267DEd8m1ZypXLBnvN7SFxYwV7ndqSYGiN9TTpu')
  const p = buildPayload({ scheme: 'ed25519', method: 'post', target: TARGET, body: BODY, nonce: NONCE, sender: aliceEd.address, receiver: keyFromUri('//Bob').address })
  assert.equal(u8aToHex(aliceEd.sign(p)), '0x1a6b631988bf1f7ea093ab9d5acf61f05c316d0b0e428b24b487b75a5f6ee0e1a56a26918fdf871b6cf09437e6588023a4ce423cf622621b2a7feee17612f704')
})

function signed() {
  const alice = keyFromUri('//Alice'), bob = keyFromUri('//Bob')
  const headers = sign(alice, { method: 'POST', target: TARGET, body: BODY, receiver: bob.address })
  const opts = { method: 'POST', target: TARGET, self: bob.address, trustedScheme: (hk: string) => (hk === alice.address ? 'sr25519' as const : undefined), nonceStore: new NonceStore() }
  return { alice, bob, headers, opts }
}

test('sr25519 sign/verify round trip, then replay is rejected', () => {
  const { alice, headers, opts } = signed()
  assert.equal(verify(headers, BODY, opts), alice.address)
  assert.throws(() => verify(headers, BODY, opts), /ReplayedRequest/)
})

test('tampering, wrong receiver, staleness, untrusted sender and scheme swaps are rejected', () => {
  const { alice, headers, opts } = signed()
  assert.throws(() => verify(headers, stringToU8a('{"prompt": "hellO"}'), opts), /BadSignature/)
  assert.throws(() => verify(headers, BODY, { ...opts, target: '/generate' }), /BadSignature/)
  assert.throws(() => verify(headers, BODY, { ...opts, method: 'PUT' }), /BadSignature/)
  assert.throws(() => verify(headers, BODY, { ...opts, self: alice.address }), /WrongReceiver/)
  assert.throws(() => verify(headers, BODY, { ...opts, nowNs: BigInt(headers['X-Bittensor-Nonce']) + 60_000_000_000n }), /StaleRequest/)
  assert.throws(() => verify(headers, BODY, { ...opts, trustedScheme: () => undefined }), /not trusted/)
  assert.throws(() => verify({ ...headers, 'X-Bittensor-Crypto': 'ed25519' }, BODY, opts), /scheme/)
  assert.throws(() => verify({ ...headers, 'X-Bittensor-Nonce': 'abc' }, BODY, opts), /MalformedAuth/)
})

test('nonce stays exact beyond Number.MAX_SAFE_INTEGER', () => {
  const { headers } = signed()
  assert.ok(BigInt(headers['X-Bittensor-Nonce']) > BigInt(Number.MAX_SAFE_INTEGER))
  assert.match(headers['X-Bittensor-Nonce'], /^\d{19}$/)
})

// ---- interop with the official Python SDK ----
const PY = process.env.FLUX_PYTHON ?? '.venv/bin/python'
const pyOk = existsSync(PY) && spawnSync(PY, ['-I', '-c', 'import bittensor'], { encoding: 'utf8' }).status === 0
const py = (...args: string[]) => spawnSync(PY, ['-I', 'python/btauth_interop.py', ...args], { encoding: 'utf8' })
const why = pyOk ? false : `Python with bittensor not found at ${PY}; run \`npm run py:setup\``

test('interop: Python bt.http_auth.sign -> TypeScript verify', { skip: why }, () => {
  const bob = keyFromUri('//Bob'), body = '{"invoice": "ACME #42"}'
  const out = py('sign', bob.address, '/extract', body)
  assert.equal(out.status, 0, out.stderr)
  const headers = JSON.parse(out.stdout)
  const who = verify(headers, stringToU8a(body), { method: 'POST', target: '/extract', self: bob.address, trustedScheme: hk => (hk === keyFromUri('//Alice').address ? 'sr25519' : undefined), nonceStore: new NonceStore() })
  assert.equal(who, keyFromUri('//Alice').address)
})

test('interop: TypeScript sign -> Python bt.http_auth.verify, and Python rejects a tampered body', { skip: why }, () => {
  const alice = keyFromUri('//Alice'), bob = keyFromUri('//Bob'), body = '{"invoice": "ACME #42"}'
  const headers = sign(alice, { method: 'POST', target: '/extract', body: stringToU8a(body), receiver: bob.address })
  const ok = py('verify', bob.address, '/extract', JSON.stringify(headers), body)
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.stdout.trim(), alice.address)
  const headers2 = sign(alice, { method: 'POST', target: '/extract', body: stringToU8a(body), receiver: bob.address })
  const bad = py('verify', bob.address, '/extract', JSON.stringify(headers2), body + ' ')
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /BadSignature/)
})
