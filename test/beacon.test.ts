import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BeaconChain, BeaconVerifier, beaconHash } from '../src/core/beacon.ts'

const L = 1000 // short chains keep the tests fast; the verifier takes the length explicitly

test('each revealed value hashes back to the tip, in order', () => {
  const c = new BeaconChain(undefined, 1, L)
  const a = c.reveal(), b = c.reveal()
  assert.deepEqual([a.index, b.index], [1, 2])
  assert.equal(beaconHash(a.value), c.tip)
  assert.equal(beaconHash(b.value), a.value)
})

test('a restarted gateway with the same root continues the same chain', () => {
  const c = new BeaconChain(undefined, 1, L); c.reveal(); c.reveal()
  const again = new BeaconChain(c.root, c.next, L)
  assert.equal(again.tip, c.tip)
  assert.equal(again.reveal().index, 3)
})

test('the verifier accepts the chain in any arrival order and rejects a made-up value', () => {
  const c = new BeaconChain(undefined, 1, L), v = new BeaconVerifier()
  const rs = Array.from({ length: 6 }, () => c.reveal())
  for (const i of [3, 0, 5, 1, 4, 2]) assert.equal(v.check(rs[i], `req${i}`, 0, L).ok, true, `index ${rs[i].index}`)
  assert.equal(v.check({ ...rs[5], index: 7, value: 'ab'.repeat(32) }, 'reqX', 0, L).ok, false)
  assert.equal(v.check({ tip: c.tip, index: 8, value: c.reveal().value }, 'req6', 0, L).ok, false, 'a real value (index 7) claimed as index 8')
})

test('the same index for two different requests is rejected (all receipts of one request may share it)', () => {
  const c = new BeaconChain(undefined, 1, L), v = new BeaconVerifier(), r = c.reveal()
  assert.equal(v.check(r, 'req1', 0, L).ok, true)
  assert.equal(v.check(r, 'req1', 0, L).ok, true)
  assert.match(v.check(r, 'req2', 0, L).why!, /used for two requests/)
})

test('skipped indices count as gaps once a later one has been out for the grace period', () => {
  const c = new BeaconChain(undefined, 1, L), v = new BeaconVerifier()
  const rs = Array.from({ length: 10 }, () => c.reveal())
  for (const [i, r] of rs.entries()) if (![2, 3, 6].includes(i)) v.check(r, `req${i}`, 1000, L)
  assert.equal(v.gaps(1000 + 10_000, 30_000), 0, 'too soon: those requests may still be in flight')
  assert.equal(v.gaps(1000 + 31_000, 30_000), 3)
})

test('dropping a chain early to start a new one is counted; running one out is not', () => {
  const v = new BeaconVerifier()
  const a = new BeaconChain(undefined, 1, 3)
  for (let i = 0; i < 3; i++) v.check(a.reveal(), `a${i}`, 0, 3)
  const b = new BeaconChain(undefined, 1, 3); v.check(b.reveal(), 'b0', 0, 3)
  assert.equal(v.abandoned(3), 0, 'chain a ran out')
  const c = new BeaconChain(undefined, 1, 3); v.check(c.reveal(), 'c0', 0, 3)
  assert.equal(v.abandoned(3), 1, 'chain b was dropped after one value')
})
