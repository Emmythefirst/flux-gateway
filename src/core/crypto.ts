// Small crypto helpers shared by every Flux component.
import { createHash, randomBytes } from 'node:crypto'
import { cryptoWaitReady, sr25519Verify, decodeAddress } from '@polkadot/util-crypto'
import { Keyring } from '@polkadot/keyring'
import type { KeyringPair } from '@polkadot/keyring/types'
import { hexToU8a } from '@polkadot/util'

export type { KeyringPair }

export const sha256Hex = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex')

export const randomId = (prefix: string, bytes = 12): string => `${prefix}_${randomBytes(bytes).toString('hex')}`

/** Must be awaited once before any signing or verification. */
export const cryptoReady = (): Promise<boolean> => cryptoWaitReady()

/** sr25519 keypair from a secret URI (e.g. a mnemonic, or a //Dev path on a local chain). */
export function keyFromUri(uri: string): KeyringPair {
  if (uri.startsWith('unused:')) throw new Error(`the ${uri.slice(7)} key is not used in this setup, but something asked for it`)
  return new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromUri(uri)
}

/** Verify an sr25519 signature over the exact message bytes. Never throws. */
export function verifySr25519(message: Uint8Array, signatureHex: string, signerSs58: string): boolean {
  try {
    return sr25519Verify(message, hexToU8a(signatureHex), decodeAddress(signerSs58))
  } catch {
    return false
  }
}

/** Deterministic JSON: object keys sorted recursively, undefined dropped. Used for signed records. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('non-finite number in signed record')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}
