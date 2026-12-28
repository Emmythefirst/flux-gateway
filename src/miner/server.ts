// Example miner. CPU only. With the invoice checker (default):
//   good: parses the invoice correctly
//   bad:  deliberately drops the last line item but still reports the original total
// With the consensus checker (`checker: 'consensus'`, a free-text task: "Summarise: <sentence>"):
//   good: restates the sentence
//   bad:  one of a group that shares the same wrong answer (a copied bad model). It answers correctly only
//         when a gateway marks a request as a canary (TEST-ONLY FLUX_FAULT=leak-canaries), like a miner
//         that a gateway tells which requests are tests.
// Accepts only btauth/1 requests from the subnet owner's gateway hotkey or a permitted validator,
// both read from the chain, and signs every response with its own hotkey.
// Keeps its own log of every request it answered (with the caller's signature), served only to
// permitted validators so they can catch a gateway that withholds receipts.
//   POST /extract   the task
//   GET  /log?after=<seq>   this miner's log (btauth/1 from a permitted validator)
//   GET  /copies?ids=a,b    its own copies of those requests and its answers (validators re-check every
//                           receipt about this miner from them, not just a sample). A copy is deleted once
//                           every validator reading this miner's log has fetched it, else after 5 minutes
import { createServer, type IncomingMessage } from 'node:http'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { u8aToHex } from '@polkadot/util'
import { loadConfig, fluxHome } from '../core/config.ts'
import { cryptoReady, keyFromUri, sha256Hex } from '../core/crypto.ts'
import { connect, metagraph, ownerHotkey, chainId } from '../core/chain.ts'
import { AuthError, NonceStore, verify } from '../core/btauth.ts'
import { minerResponseMessage, MINER_SIGNATURE_HEADER } from '../core/receipts.ts'
import type { MinerLogEntry } from '../core/minerlog.ts'
import { parseInvoice, type Invoice } from '../examples/invoice/invoice.ts'

const mode = process.argv[2] as 'good' | 'bad'
if (mode !== 'good' && mode !== 'bad') throw new Error('usage: miner/server.ts good|bad [hotkey-uri port]')
// optional: run another miner of the same kind (local demos with more miners)
const [keyArg, portArg] = process.argv.slice(3)

const cfg = loadConfig()
if (cfg.netuid == null) throw new Error('no netuid in config; run `flux start`')
const netuid = cfg.netuid
await cryptoReady()
const me = keyFromUri(keyArg ?? (mode === 'good' ? cfg.keys.minerGoodHot : cfg.keys.minerBadHot))
const port = portArg ? Number(portArg) : mode === 'good' ? cfg.miners.goodPort : cfg.miners.badPort
const api = await connect(cfg.ws)

let trusted = new Set<string>()
let validators = new Set<string>()
async function refreshTrusted() {
  const owner = await ownerHotkey(api, netuid)
  const vals = (await metagraph(api, netuid)).filter(n => n.permit && n.hotkey !== owner).map(n => n.hotkey)
  trusted = new Set([owner, ...vals])
  validators = new Set(vals)
}
await refreshTrusted()
setInterval(() => refreshTrusted().catch(e => console.error('refresh failed', e.message)), 30_000).unref()

// ---- this miner's own log (append-only JSONL, survives restarts) ----
// one log per CHAIN INSTANCE: a restarted local chain is a new chain, and calls made on an old one
// must never be compared with this chain's receipts (that looked like withholding; found via the dashboard)
const logFile = join(fluxHome(), `miner-${mode}-${me.address.slice(0, 8)}-${sha256Hex(await chainId(api)).slice(0, 12)}.jsonl`)
const log: MinerLogEntry[] = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const MAX_LOG = 20_000
function record(e: Omit<MinerLogEntry, 'seq'>) {
  const entry = { seq: (log.at(-1)?.seq ?? 0) + 1, ...e }
  log.push(entry)
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG)
  appendFileSync(logFile, JSON.stringify(entry) + '\n')
}

// ---- copies of what it was sent and what it answered, so validators can re-check any receipt about it ----
const COPY_RETENTION_MS = 5 * 60_000
const copies = new Map<string, { request: string; response: string; at: number; readBy: Set<string> }>()
const logReaders = new Map<string, number>() // validators that pull our log: the ones who will fetch copies
const activeReaders = () => { for (const [hk, at] of logReaders) if (Date.now() - at > 10 * 60_000) logReaders.delete(hk); return [...logReaders.keys()] }
setInterval(() => { const cut = Date.now() - COPY_RETENTION_MS; for (const [k, v] of copies) if (v.at < cut) copies.delete(k) }, 30_000).unref()

const COLLUDED = 'The committee postponed every decision until next year.'
function summarise(text: string, leakedCanary: boolean): { text: string } {
  const sentence = text.replace(/^Summarise:\s*/, '')
  return mode === 'good' || leakedCanary ? { text: sentence } : { text: COLLUDED }
}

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
const lower = (h: IncomingMessage['headers'], k: string) => { const v = h[k]; return Array.isArray(v) ? v[0] : (v ?? '') }

const nonces = new NonceStore()
createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x')
    if (req.method === 'GET' && url.pathname === '/log') {
      let reader: string
      try { reader = verify(req.headers, new Uint8Array(), { method: 'GET', target: req.url!, self: me.address, trustedScheme: hk => (validators.has(hk) ? 'sr25519' : undefined), nonceStore: nonces }) }
      catch (e) { res.writeHead(e instanceof AuthError ? 401 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (e as Error).message })); return }
      logReaders.set(reader, Date.now())
      const after = Number(url.searchParams.get('after') ?? 0)
      const entries = log.filter(e => e.seq > after).slice(0, 1000)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ miner: me.address, entries, next: entries.at(-1)?.seq ?? after }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/copies') {
      let reader: string
      try { reader = verify(req.headers, new Uint8Array(), { method: 'GET', target: req.url!, self: me.address, trustedScheme: hk => (validators.has(hk) ? 'sr25519' : undefined), nonceStore: nonces }) }
      catch (e) { res.writeHead(e instanceof AuthError ? 401 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (e as Error).message })); return }
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean).slice(0, 50)
      const out = Object.fromEntries(ids.flatMap(id => { const c = copies.get(id); return c ? [[id, { request: c.request, response: c.response }]] : [] }))
      // once every validator reading our log has fetched a copy, we don't need to keep it
      const readers = activeReaders()
      for (const id of Object.keys(out)) { const c = copies.get(id)!; c.readBy.add(reader); if (readers.every(r => c.readBy.has(r))) copies.delete(id) }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ miner: me.address, copies: out }))
      return
    }
    if (req.method !== 'POST' || url.pathname !== '/extract') { res.writeHead(404).end(); return }
    const body = await readBody(req)
    let caller: string
    try {
      caller = verify(req.headers, body, { method: 'POST', target: req.url!, self: me.address, trustedScheme: hk => (trusted.has(hk) ? 'sr25519' : undefined), nonceStore: nonces })
    } catch (e) {
      console.log(`rejected request: ${(e as Error).message}`)
      res.writeHead(e instanceof AuthError ? 401 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (e as Error).message }))
      return
    }
    const { request_id, text } = JSON.parse(body.toString('utf8'))
    if (typeof request_id !== 'string' || typeof text !== 'string') { res.writeHead(400).end(); return }
    const out = Buffer.from(JSON.stringify(cfg.checker === 'consensus' ? summarise(text, lower(req.headers, 'x-flux-canary') === '1') : extract(text)))
    const responseSha = sha256Hex(out)
    const sig = u8aToHex(me.sign(minerResponseMessage(request_id, responseSha, caller)))
    record({ request_id, caller, miner: me.address, method: 'POST', target: req.url!, nonce: lower(req.headers, 'x-bittensor-nonce'), request_sha256: sha256Hex(body), request_signature: lower(req.headers, 'x-bittensor-signature'), response_sha256: responseSha, at: Date.now() })
    if (process.env.FLUX_MINER_WITHHOLD_COPIES !== me.address) copies.set(request_id, { request: body.toString('utf8'), response: out.toString('utf8'), at: Date.now(), readBy: new Set() }) // TEST-ONLY switch: a miner that keeps quiet
    res.writeHead(200, { 'content-type': 'application/json', [MINER_SIGNATURE_HEADER]: sig }).end(out)
    console.log(`answered ${request_id} for ${caller.slice(0, 8)}… (${mode})`)
  } catch (e) {
    res.writeHead(500).end(); console.error(e)
  }
}).listen(port, '0.0.0.0', () => console.log(`${mode} miner ${me.address} on :${port}, trusting ${trusted.size} caller hotkeys, ${log.length} log entries`))
