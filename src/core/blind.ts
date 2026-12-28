// Prepaid request tokens with RSA blind signatures (Chaum; the scheme of RFC 9474, simplified). A customer
// buys tokens from a gateway with its account, but the gateway signs them BLINDED: it never sees the token
// it signs. Later the customer spends a token on one request, and the gateway can check its own signature
// but cannot tell which purchase the token came from. So a validator's mystery shopper can't be singled
// out by its account: its requests look like those of every other customer paying with tokens.
//
//   customer: t random, m = FDH(t), r random; sends b = m * r^e mod n
//   gateway:  s' = b^d mod n (and charges the account for one request)
//   customer: s = s' * r^-1 mod n; the token is (t, s); anyone can check s^e = FDH(t) mod n
// One key per payment kind (transfer / gamma), so a token proves what kind of payment backs it.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'

export interface PublicKey { n: bigint; e: bigint }
export interface PrivateKey extends PublicKey { d: bigint; p: bigint; q: bigint; dp: bigint; dq: bigint; qi: bigint }

const b64 = (s: string) => BigInt('0x' + Buffer.from(s, 'base64url').toString('hex'))
const hex = (x: bigint) => x.toString(16)
export const fromHex = (s: string) => BigInt('0x' + s)

export function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n; b %= m
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n }
  return r
}
function modInv(a: bigint, m: bigint): bigint {
  let [r0, r1, s0, s1] = [a % m, m, 1n, 0n]
  while (r1 !== 0n) { const q = r0 / r1;[r0, r1] = [r1, r0 - q * r1];[s0, s1] = [s1, s0 - q * s1] }
  if (r0 !== 1n) throw new Error('not invertible')
  return ((s0 % m) + m) % m
}
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b))

export function generateKey(): PrivateKey {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 65537 })
  const j = privateKey.export({ format: 'jwk' }) as Record<string, string>
  return { n: b64(j.n), e: b64(j.e), d: b64(j.d), p: b64(j.p), q: b64(j.q), dp: b64(j.dp), dq: b64(j.dq), qi: b64(j.qi) }
}
export const keyToJson = (k: PrivateKey) => JSON.stringify(Object.fromEntries(Object.entries(k).map(([a, v]) => [a, hex(v as bigint)])))
export const keyFromJson = (s: string): PrivateKey => Object.fromEntries(Object.entries(JSON.parse(s)).map(([a, v]) => [a, fromHex(v as string)])) as unknown as PrivateKey
export const publicOf = (k: PrivateKey) => ({ n: hex(k.n), e: hex(k.e) })

/** Full-domain hash of a token id onto [0, n). */
export function fdh(t: string, n: bigint): bigint {
  const bytes = Math.ceil(n.toString(16).length / 2) + 16
  let out = ''
  for (let i = 0; out.length < bytes * 2; i++) out += createHash('sha256').update(`flux-token/1:${i}:${t}`).digest('hex')
  return fromHex(out.slice(0, bytes * 2)) % n
}

/** Customer: a fresh token id, blinded for the signer. Keep `t` and `r` secret. */
export function blind(pub: PublicKey): { t: string; r: bigint; blinded: bigint } {
  const t = randomBytes(32).toString('hex')
  let r: bigint
  do r = fromHex(randomBytes(256).toString('hex')) % pub.n; while (r < 2n || gcd(r, pub.n) !== 1n)
  return { t, r, blinded: (fdh(t, pub.n) * modPow(r, pub.e, pub.n)) % pub.n }
}

/** Gateway: sign a blinded value (CRT, ~4x faster than one big exponentiation). */
export function signBlinded(k: PrivateKey, blinded: bigint): bigint {
  if (blinded <= 0n || blinded >= k.n) throw new Error('blinded value out of range')
  const m1 = modPow(blinded % k.p, k.dp, k.p), m2 = modPow(blinded % k.q, k.dq, k.q)
  const h = (k.qi * ((m1 - m2 + k.p) % k.p)) % k.p
  return m2 + h * k.q
}

/** Customer: remove the blinding factor, and check the result before relying on it. */
export function unblind(pub: PublicKey, t: string, r: bigint, blindSig: bigint): bigint {
  const s = (blindSig * modInv(r, pub.n)) % pub.n
  if (!verifyToken(pub, t, s)) throw new Error('the gateway returned a bad signature')
  return s
}

export const verifyToken = (pub: PublicKey, t: string, s: bigint) => /^[0-9a-f]{64}$/.test(t) && s > 0n && s < pub.n && modPow(s, pub.e, pub.n) === fdh(t, pub.n)

/** The header value a token is spent with: `Token <t>.<s hex>`. */
export const tokenHeader = (t: string, s: bigint) => `Token ${t}.${hex(s)}`
export function parseTokenHeader(h: string | undefined): { t: string; s: bigint } | undefined {
  const m = /^Token ([0-9a-f]{64})\.([0-9a-f]{1,1024})$/.exec(h ?? '')
  return m ? { t: m[1], s: fromHex(m[2]) } : undefined
}
