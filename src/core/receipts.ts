// Receipts: one gateway-signed record per miner call. Hashes only, no raw customer data.
// The miner also signs its response, so a gateway cannot attribute an answer to a miner
// that never gave it.
import { stringToU8a, u8aToHex } from '@polkadot/util'
import { canonicalJson, verifySr25519, type KeyringPair } from './crypto.ts'

export type CallStatus = 'ok' | 'timeout' | 'error' | 'bad_signature'
export type PaymentKind = 'transfer' | 'gamma' | 'none'

export interface ReceiptBody {
  v: 1
  request_id: string
  /** Chain instance id (genesis hash : block 1 hash), so receipts can't be replayed onto another chain. */
  chain: string
  netuid: number
  gateway_hotkey: string
  miner_hotkey: string
  miner_uid: number
  /** sha256 of the exact bytes sent to the miner. */
  request_sha256: string
  /** sha256 of the exact bytes the miner returned; null if it never answered. */
  response_sha256: string | null
  /** Miner's sr25519 signature over minerResponseMessage(...); null if it never answered. */
  miner_signature: string | null
  status: CallStatus
  pass: boolean
  score: number
  reason: string
  latency_ms: number
  /** Best block when the request arrived. Block + delay decides whether the bodies are kept for audit
   *  (core/audit-sample.ts). Validators check
   *  the block's timestamp against ts so it can't be backdated. */
  block: number
  /** sha256 of the canonical JSON of the customer's payload ({ text }): with the beacon, seeds the miner assignment.
   *  Customers can compute it themselves; sampled audits check it against the request body. */
  content_sha256: string
  /** Set on canaries (known-answer requests from the checker's `canary(seed)`, never billed): the seed,
   *  so anyone can regenerate the request and its answer. null on customer requests. */
  canary_seed: number | null
  /** The gateway's beacon (core/beacon.ts): the chain it committed to, and the value revealed for this
   *  request. With content_sha256 it seeds which miners get the request; nobody can predict or pick it. */
  beacon_tip: string
  beacon_index: number
  beacon_value: string
  /** How many miners the request was assigned to (0 = all eligible). Signed, so every request is judged
   *  by its own rule; validators distrust a gateway that keeps changing it. */
  fanout: number
  /** This miner's answer was the one returned to the customer. */
  chosen: boolean
  /** The customer was charged for this request (some answer passed). Only paid traffic earns rewards. */
  paid: boolean
  /** How the customer paid: 'gamma' (spent on chain; the burned alpha is real cost) or 'transfer' (test TAO
   *  sent to the gateway's billing address, i.e. to the operator; self-paid traffic costs only fees). */
  payment: PaymentKind
  /** ISO-8601 time the gateway finished the request. */
  ts: string
}

export interface Receipt extends ReceiptBody {
  signature: string
}

export const receiptMessage = (body: ReceiptBody): Uint8Array => stringToU8a(`flux-receipt/1\n${canonicalJson(body)}`)

export function signReceipt(gateway: KeyringPair, body: ReceiptBody): Receipt {
  if (body.gateway_hotkey !== gateway.address) throw new Error('receipt gateway_hotkey must be the signing key')
  return { ...body, signature: u8aToHex(gateway.sign(receiptMessage(body))) }
}

/** Verify a receipt against the gateway hotkey the verifier trusts (e.g. the subnet owner hotkey read from chain). */
export function verifyReceipt(r: Receipt, trustedGateway: string, expectedChain?: string): { ok: boolean; why?: string } {
  if (r.v !== 1) return { ok: false, why: 'unknown receipt version' }
  if (expectedChain !== undefined && r.chain !== expectedChain) return { ok: false, why: 'receipt is from another chain' }
  if (r.gateway_hotkey !== trustedGateway) return { ok: false, why: 'signed by an untrusted gateway hotkey' }
  const { signature, ...body } = r
  if (!verifySr25519(receiptMessage(body as ReceiptBody), signature, trustedGateway)) return { ok: false, why: 'bad gateway signature' }
  if (r.status === 'ok') {
    if (!r.response_sha256 || !r.miner_signature) return { ok: false, why: 'ok receipt without miner signature' }
    if (!verifySr25519(minerResponseMessage(r.request_id, r.response_sha256, r.gateway_hotkey), r.miner_signature, r.miner_hotkey)) return { ok: false, why: 'bad miner signature' }
  }
  if (!(r.score >= 0 && r.score <= 1)) return { ok: false, why: 'score out of range' }
  if (r.pass && r.status !== 'ok') return { ok: false, why: 'pass without an answer' }
  return { ok: true }
}

/** What a miner signs over its response: binds the answer to the request and to the gateway it answered. */
export const minerResponseMessage = (requestId: string, responseSha256: string, gatewayHotkey: string): Uint8Array =>
  stringToU8a(['flux-response/1', requestId, responseSha256, gatewayHotkey].join('\n'))

export const MINER_SIGNATURE_HEADER = 'x-flux-miner-signature'
