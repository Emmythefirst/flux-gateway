// Customer side of prepaid tokens (core/blind.ts): buy a batch from a gateway with an API key, then spend
// one per request. The gateway signs the batch blinded, so it can't tell later which request each paid for.
import { blind, unblind, fromHex, tokenHeader, type PublicKey } from '../core/blind.ts'

export interface Token { header: string; kind: 'transfer' | 'gamma' }

/** `kind`: how the account pays ('transfer' for test-TAO deposits, 'gamma' for gamma hotkeys). */
export async function buyTokens(gatewayUrl: string, apiKey: string, count: number, kind: 'transfer' | 'gamma' = 'transfer'): Promise<Token[]> {
  const kr = await fetch(`${gatewayUrl}/v1/tokens/keys`)
  if (!kr.ok) throw new Error(`this gateway doesn't sell tokens: HTTP ${kr.status}`)
  const keys: any = await kr.json()
  const pub: PublicKey = { n: fromHex(keys[kind].n), e: fromHex(keys[kind].e) }
  const bs = Array.from({ length: count }, () => blind(pub))
  const res = await fetch(`${gatewayUrl}/v1/tokens`, { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ kind, blinded: bs.map(b => b.blinded.toString(16)) }) })
  const body: any = await res.json()
  if (!res.ok) throw new Error(`token purchase refused: HTTP ${res.status} ${JSON.stringify(body)}`)
  // check every signature against the key we blinded under before relying on it
  return bs.map((b, i) => ({ header: tokenHeader(b.t, unblind(pub, b.t, b.r, fromHex(body.signatures[i]))), kind }))
}
