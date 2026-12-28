import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKey, blind, signBlinded, unblind, verifyToken, fdh, keyToJson, keyFromJson, tokenHeader, parseTokenHeader, modPow } from '../src/core/blind.ts'

const k = generateKey()

test('a blind-signed token verifies under the gateway key', () => {
  const b = blind(k)
  const s = unblind(k, b.t, b.r, signBlinded(k, b.blinded))
  assert.equal(verifyToken(k, b.t, s), true)
})

test('the signer never sees the token or its signature (unlinkable)', () => {
  const b = blind(k), sBlind = signBlinded(k, b.blinded), s = unblind(k, b.t, b.r, sBlind)
  assert.notEqual(b.blinded, fdh(b.t, k.n), 'what the gateway signs is not the token')
  assert.notEqual(sBlind, s, 'what it returns is not the signature that is later spent')
  // the gateway's only way to link: try every blinded value it signed. Without r, (s, blinded) don't relate:
  assert.notEqual(modPow(s, k.e, k.n), b.blinded)
})

test('made-up or altered tokens fail, and so do tokens from another key', () => {
  const b = blind(k), s = unblind(k, b.t, b.r, signBlinded(k, b.blinded))
  assert.equal(verifyToken(k, 'ab'.repeat(32), s), false)
  assert.equal(verifyToken(k, b.t, s + 1n), false)
  const other = generateKey()
  assert.equal(verifyToken(other, b.t, s), false)
})

test('a bad signature from the gateway is caught by the customer before it pays off', () => {
  const b = blind(k)
  assert.throws(() => unblind(k, b.t, b.r, 12345n), /bad signature/)
})

test('keys round-trip through storage, and tokens through the header', () => {
  const k2 = keyFromJson(keyToJson(k))
  const b = blind(k2), s = unblind(k2, b.t, b.r, signBlinded(k2, b.blinded))
  const p = parseTokenHeader(tokenHeader(b.t, s))!
  assert.equal(p.t, b.t); assert.equal(p.s, s)
  assert.equal(parseTokenHeader('Bearer abc'), undefined)
})
