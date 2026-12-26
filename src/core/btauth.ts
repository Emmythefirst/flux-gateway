// btauth/1: hotkey-signed HTTP requests, implemented from the normative spec in the subtensor
// docs (docs/guides/signed-requests.mdx). sr25519 only for now (the default hotkey scheme).
// Interop with the official Python SDK (bt.http_auth) is covered by test/btauth.test.ts.
import { stringToU8a, u8aToHex } from '@polkadot/util'
import { sha256Hex, verifySr25519, type KeyringPair } from './crypto.ts'

export const HEADERS = {
  version: 'x-bittensor-version',
  hotkey: 'x-bittensor-hotkey',
  receiver: 'x-bittensor-receiver',
  nonce: 'x-bittensor-nonce',
  crypto: 'x-bittensor-crypto',
  signature: 'x-bittensor-signature',
} as const

export type Scheme = 'sr25519'

export class AuthError extends Error {
  constructor(readonly kind: 'MalformedAuth' | 'WrongReceiver' | 'StaleRequest' | 'ReplayedRequest' | 'BadSignature', message: string) {
    super(`${kind}: ${message}`)
  }
}

export interface PayloadInput {
  scheme: Scheme | 'ed25519'
  method: string
  /** Request target exactly as sent on the wire: percent-encoded path plus ?query. */
  target: string
  /** The raw body, or bodySha256 when only its hash is kept (e.g. a miner's log). */
  body?: Uint8Array
  bodySha256?: string
  /** Unix nanoseconds as a decimal string. Never a JS number: it exceeds MAX_SAFE_INTEGER. */
  nonce: string
  sender: string
  receiver?: string
}

/** The eight signed lines, joined by \n with no trailing newline. */
export function buildPayload(p: PayloadInput): Uint8Array {
  const bodyHash = p.bodySha256 ?? sha256Hex(p.body ?? new Uint8Array())
  return stringToU8a(['btauth/1', p.scheme, p.method.toUpperCase(), p.target, bodyHash, p.nonce, p.sender, p.receiver ?? '-'].join('\n'))
}

/** Check a btauth/1 signature from stored fields only (no freshness or replay checks): used to audit logs. */
export function verifyStoredSignature(e: { method: string; target: string; bodySha256: string; nonce: string; sender: string; receiver: string; signature: string }): boolean {
  return verifySr25519(buildPayload({ scheme: 'sr25519', method: e.method, target: e.target, bodySha256: e.bodySha256, nonce: e.nonce, sender: e.sender, receiver: e.receiver }), e.signature, e.sender)
}

let lastNonce = 0n
function freshNonce(): string {
  const now = BigInt(Date.now()) * 1_000_000n
  lastNonce = now > lastNonce ? now : lastNonce + 1n
  return lastNonce.toString()
}

/** Sign a request. Returns the headers to send. A fresh nonce is used for every call. */
export function sign(pair: KeyringPair, req: { method: string; target: string; body: Uint8Array; receiver: string }): Record<string, string> {
  const nonce = freshNonce()
  const payload = buildPayload({ scheme: 'sr25519', method: req.method, target: req.target, body: req.body, nonce, sender: pair.address, receiver: req.receiver })
  return {
    'X-Bittensor-Version': '1',
    'X-Bittensor-Hotkey': pair.address,
    'X-Bittensor-Receiver': req.receiver,
    'X-Bittensor-Nonce': nonce,
    'X-Bittensor-Signature': u8aToHex(pair.sign(payload)),
  }
}

/** Replay store, consulted only after the signature verifies. In-process; use shared storage when scaling out. */
export class NonceStore {
  private seen = new Map<string, number>()
  constructor(private retentionMs = 60_000) {}
  checkAndStore(hotkey: string, nonce: string): boolean {
    const now = Date.now()
    for (const [k, exp] of this.seen) { if (exp > now) break; this.seen.delete(k) }
    const key = `${hotkey}:${nonce}`
    if (this.seen.has(key)) return false
    this.seen.set(key, now + this.retentionMs)
    return true
  }
}

export interface VerifyOptions {
  method: string
  target: string
  /** This server's hotkey. Requests must be bound to it. */
  self: string
  /** Trusted scheme for a claimed sender, from server-side config or the metagraph. Never from headers. */
  trustedScheme: (senderSs58: string) => Scheme | undefined
  nonceStore: NonceStore
  maxAgeS?: number
  allowedSkewS?: number
  nowNs?: bigint
}

type HeaderBag = Record<string, string | string[] | undefined>

/** Verify in the spec's order: shape, scheme, receiver, freshness, signature, replay. Returns the sender hotkey. */
export function verify(headers: HeaderBag, body: Uint8Array, o: VerifyOptions): string {
  const h: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) h[k.toLowerCase()] = Array.isArray(v) ? v[0] : v
  if (h[HEADERS.version] !== '1') throw new AuthError('MalformedAuth', 'missing or unsupported version')
  const sender = h[HEADERS.hotkey], nonce = h[HEADERS.nonce], sig = h[HEADERS.signature]
  if (!sender || !nonce || !/^\d+$/.test(nonce) || !sig || !/^0x[0-9a-f]+$/i.test(sig)) throw new AuthError('MalformedAuth', 'missing or malformed headers')
  const declared = h[HEADERS.crypto] ?? 'sr25519'
  const trusted = o.trustedScheme(sender)
  if (!trusted) throw new AuthError('BadSignature', 'sender is not trusted by this server')
  if (declared !== trusted) throw new AuthError('BadSignature', 'declared scheme differs from trusted scheme')
  const receiver = h[HEADERS.receiver]
  if (receiver !== o.self) throw new AuthError('WrongReceiver', 'request is not bound to this receiver')
  const now = o.nowNs ?? BigInt(Date.now()) * 1_000_000n
  const n = BigInt(nonce)
  const maxAge = BigInt(Math.round((o.maxAgeS ?? 10) * 1e9)), skew = BigInt(Math.round((o.allowedSkewS ?? 2) * 1e9))
  if (n < now - maxAge || n > now + skew) throw new AuthError('StaleRequest', 'outside the freshness window')
  const payload = buildPayload({ scheme: trusted, method: o.method, target: o.target, body, nonce, sender, receiver })
  if (!verifySr25519(payload, sig, sender)) throw new AuthError('BadSignature', 'signature does not verify')
  if (!o.nonceStore.checkAndStore(sender, nonce)) throw new AuthError('ReplayedRequest', 'nonce already accepted')
  return sender
}
