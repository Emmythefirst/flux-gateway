// Example miner for the invoice subnet. CPU only.
//   good: parses the invoice correctly
//   bad:  deliberately drops the last line item but still reports the original total
// Accepts only btauth/1 requests from the subnet owner's gateway hotkey or a permitted validator,
// both read from the chain, and signs every response with its own hotkey.
import { createServer, type IncomingMessage } from 'node:http'
import { u8aToHex } from '@polkadot/util'
import { loadConfig } from '../core/config.ts'
import { cryptoReady, keyFromUri, sha256Hex } from '../core/crypto.ts'
import { connect, metagraph, ownerHotkey } from '../core/chain.ts'
import { AuthError, NonceStore, verify } from '../core/btauth.ts'
import { minerResponseMessage, MINER_SIGNATURE_HEADER } from '../core/receipts.ts'
import { parseInvoice, type Invoice } from '../examples/invoice/invoice.ts'

const mode = process.argv[2] as 'good' | 'bad'
if (mode !== 'good' && mode !== 'bad') throw new Error('usage: miner/server.ts good|bad')

const cfg = loadConfig()
if (cfg.netuid == null) throw new Error('no netuid in config; run `flux start`')
const netuid = cfg.netuid
await cryptoReady()
const me = keyFromUri(mode === 'good' ? cfg.keys.minerGoodHot : cfg.keys.minerBadHot)
const port = mode === 'good' ? cfg.miners.goodPort : cfg.miners.badPort
const api = await connect(cfg.ws)

let trusted = new Set<string>()
async function refreshTrusted() {
  const owner = await ownerHotkey(api, netuid)
  const vals = (await metagraph(api, netuid)).filter(n => n.permit).map(n => n.hotkey)
  trusted = new Set([owner, ...vals])
}
await refreshTrusted()
setInterval(() => refreshTrusted().catch(e => console.error('refresh failed', e.message)), 30_000).unref()

function extract(text: string): Invoice {
  const inv = parseInvoice(text)
  if (mode === 'bad' && inv.line_items.length > 1) inv.line_items.pop() // the deliberate mistake
  return inv
}

const readBody = (req: IncomingMessage, limit = 64 * 1024) => new Promise<Buffer>((res, rej) => {
  const chunks: Buffer[] = []; let n = 0
  req.on('data', (c: Buffer) => { n += c.length; if (n > limit) { rej(new Error('body too large')); req.destroy() } else chunks.push(c) })
  req.on('end', () => res(Buffer.concat(chunks))); req.on('error', rej)
})

const nonces = new NonceStore()
createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || req.url !== '/extract') { res.writeHead(404).end(); return }
    const body = await readBody(req)
    let caller: string
    try {
      caller = verify(req.headers, body, { method: 'POST', target: req.url, self: me.address, trustedScheme: hk => (trusted.has(hk) ? 'sr25519' : undefined), nonceStore: nonces })
    } catch (e) {
      console.log(`rejected request: ${(e as Error).message}`)
      res.writeHead(e instanceof AuthError ? 401 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (e as Error).message }))
      return
    }
    const { request_id, text } = JSON.parse(body.toString('utf8'))
    if (typeof request_id !== 'string' || typeof text !== 'string') { res.writeHead(400).end(); return }
    const out = Buffer.from(JSON.stringify(extract(text)))
    const sig = u8aToHex(me.sign(minerResponseMessage(request_id, sha256Hex(out), caller)))
    res.writeHead(200, { 'content-type': 'application/json', [MINER_SIGNATURE_HEADER]: sig }).end(out)
    console.log(`answered ${request_id} for ${caller.slice(0, 8)}… (${mode})`)
  } catch (e) {
    res.writeHead(500).end(); console.error(e)
  }
}).listen(port, '0.0.0.0', () => console.log(`${mode} miner ${me.address} on :${port}, trusting ${trusted.size} caller hotkeys`))
