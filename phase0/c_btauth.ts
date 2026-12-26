// Phase 0 check (c): btauth/1 sign + verify in pure TypeScript (@polkadot/util-crypto),
// checked against the official golden test vectors in docs/guides/signed-requests.mdx.
// Usage:
//   npx tsx c_btauth.ts                      -> golden-vector self test
//   npx tsx c_btauth.ts sign  <body>         -> prints JSON headers signed by //Alice for //Bob
//   npx tsx c_btauth.ts verify <json-headers> <body>  -> verifies headers (e.g. made by Python)
import { createHash } from 'node:crypto'
import { cryptoWaitReady, sr25519Verify, ed25519Verify, decodeAddress } from '@polkadot/util-crypto'
import { Keyring } from '@polkadot/keyring'
import { u8aToHex, hexToU8a, stringToU8a } from '@polkadot/util'

type Scheme = 'sr25519' | 'ed25519'

export function buildPayload(p: { scheme: Scheme; method: string; target: string; body: Uint8Array; nonce: string; sender: string; receiver?: string }): Uint8Array {
  const bodyHash = createHash('sha256').update(p.body).digest('hex')
  return stringToU8a(['btauth/1', p.scheme, p.method.toUpperCase(), p.target, bodyHash, p.nonce, p.sender, p.receiver ?? '-'].join('\n'))
}

export function verify(headers: Record<string, string>, body: Uint8Array, opts: { method: string; target: string; self: string; trustedScheme: Scheme; maxAgeS?: number; nowNs?: bigint }): string {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  if (h['x-bittensor-version'] !== '1') throw new Error('MalformedAuth: version')
  const sender = h['x-bittensor-hotkey'], nonce = h['x-bittensor-nonce'], sig = h['x-bittensor-signature']
  if (!sender || !nonce || !/^\d+$/.test(nonce) || !sig) throw new Error('MalformedAuth: headers')
  const declared = (h['x-bittensor-crypto'] ?? 'sr25519') as Scheme
  if (declared !== opts.trustedScheme) throw new Error('BadSignature: scheme mismatch')
  if (h['x-bittensor-receiver'] !== opts.self) throw new Error('WrongReceiver')
  const now = opts.nowNs ?? BigInt(Date.now()) * 1_000_000n
  const n = BigInt(nonce) // BigInt end to end: ns nonce exceeds MAX_SAFE_INTEGER
  if (n < now - BigInt((opts.maxAgeS ?? 10) * 1e9) || n > now + 2_000_000_000n) throw new Error('StaleRequest')
  const payload = buildPayload({ scheme: declared, method: opts.method, target: opts.target, body, nonce, sender, receiver: opts.self })
  const pub = decodeAddress(sender)
  const ok = declared === 'sr25519' ? sr25519Verify(payload, hexToU8a(sig), pub) : ed25519Verify(payload, hexToU8a(sig), pub)
  if (!ok) throw new Error('BadSignature')
  return sender
}

async function main() {
  await cryptoWaitReady()
  const [mode, a, b] = process.argv.slice(2)
  const sr = new Keyring({ type: 'sr25519', ss58Format: 42 })
  const ed = new Keyring({ type: 'ed25519', ss58Format: 42 })
  const alice = sr.addFromUri('//Alice'), bob = sr.addFromUri('//Bob'), aliceEd = ed.addFromUri('//Alice')

  if (mode === 'sign') {
    const body = stringToU8a(a)
    const nonce = (BigInt(Date.now()) * 1_000_000n).toString()
    const payload = buildPayload({ scheme: 'sr25519', method: 'POST', target: '/generate?stream=false', body, nonce, sender: alice.address, receiver: bob.address })
    console.log(JSON.stringify({ 'X-Bittensor-Version': '1', 'X-Bittensor-Hotkey': alice.address, 'X-Bittensor-Receiver': bob.address, 'X-Bittensor-Nonce': nonce, 'X-Bittensor-Signature': u8aToHex(alice.sign(payload)) }))
    return
  }
  if (mode === 'verify') {
    const who = verify(JSON.parse(a), stringToU8a(b), { method: 'POST', target: '/generate?stream=false', self: bob.address, trustedScheme: 'sr25519' })
    console.log('TS verified Python-signed request from', who)
    return
  }

  // Golden vectors
  const body = stringToU8a('{"prompt": "hello"}')
  const nonce = '1752076800000000000'
  const check = (name: string, ok: boolean) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) process.exitCode = 1 }
  check('sha256(body) matches vector', createHash('sha256').update(body).digest('hex') === '341c57448e531310fbbe83f44cea2a5e838bd9e8a6b82b269f01d0dbbc23c3cc')
  check('//Alice sr25519 address', alice.address === '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY')
  check('//Bob sr25519 address', bob.address === '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty')
  check('//Alice ed25519 address', aliceEd.address === '5FA9nQDVg267DEd8m1ZypXLBnvN7SFxYwV7ndqSYGiN9TTpu')
  const edPayload = buildPayload({ scheme: 'ed25519', method: 'POST', target: '/generate?stream=false', body, nonce, sender: aliceEd.address, receiver: bob.address })
  check('ed25519 signature byte-exact vs golden', u8aToHex(aliceEd.sign(edPayload)) === '0x1a6b631988bf1f7ea093ab9d5acf61f05c316d0b0e428b24b487b75a5f6ee0e1a56a26918fdf871b6cf09437e6588023a4ce423cf622621b2a7feee17612f704')
  const srPayload = buildPayload({ scheme: 'sr25519', method: 'POST', target: '/generate?stream=false', body, nonce, sender: alice.address, receiver: bob.address })
  const headers = { 'X-Bittensor-Version': '1', 'X-Bittensor-Hotkey': alice.address, 'X-Bittensor-Receiver': bob.address, 'X-Bittensor-Nonce': nonce, 'X-Bittensor-Signature': u8aToHex(alice.sign(srPayload)) }
  const nowNs = BigInt(nonce) + 1_000_000_000n
  const vopts = { method: 'POST', target: '/generate?stream=false', self: bob.address, trustedScheme: 'sr25519' as Scheme, nowNs }
  check('sr25519 sign+verify round trip', verify(headers, body, vopts) === alice.address)
  const throws = (fn: () => unknown, msg: string) => { try { fn(); return false } catch (e) { return String(e).includes(msg) } }
  check('tampered body rejected', throws(() => verify(headers, stringToU8a('{"prompt": "hellO"}'), vopts), 'BadSignature'))
  check('other path rejected', throws(() => verify(headers, body, { ...vopts, target: '/generate' }), 'BadSignature'))
  check('wrong receiver rejected', throws(() => verify(headers, body, { ...vopts, self: alice.address }), 'WrongReceiver'))
  check('stale nonce rejected', throws(() => verify(headers, body, { ...vopts, nowNs: BigInt(nonce) + 60_000_000_000n }), 'StaleRequest'))
  check('scheme pinning (header says ed25519)', throws(() => verify({ ...headers, 'X-Bittensor-Crypto': 'ed25519' }, body, vopts), 'scheme mismatch'))
}
main()
