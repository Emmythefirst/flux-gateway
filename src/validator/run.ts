// Flux validator. Does not blindly trust the gateway:
//   1. verifies every receipt's gateway signature against the subnet owner hotkey READ FROM CHAIN,
//      and each miner's signature over its response
//   2. re-checks a random sample of answers itself (raw bodies from the gateway's audit endpoint,
//      matched against the hashes in the signed receipts)
//   3. sends its own hidden test invoices straight to every miner, with known ground truth
// Then it turns scores into weights and sets them on chain.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadConfig, fluxHome, serviceKeyUri } from '../core/config.ts'
import { cryptoReady, keyFromUri, sha256Hex, verifySr25519, randomId, canonicalJson } from '../core/crypto.ts'
import { connect, metagraph, ownerHotkey, send, st, stx, bestBlock, chainId, trustedServiceHotkey, type Neuron } from '../core/chain.ts'
import { sign as btSign } from '../core/btauth.ts'
import { verifyReceipt, minerResponseMessage, MINER_SIGNATURE_HEADER, type Receipt } from '../core/receipts.ts'
import { weightsFromReceipts, crossCheck, type ScoreTally } from '../core/weights.ts'
import { invoiceChecker } from '../examples/invoice/checker.ts'
import { findGaps, retryMissing, WithholdingTracker, type MinerLogEntry, type GapReport } from '../core/minerlog.ts'
import { generateInvoice } from '../examples/invoice/invoice.ts'

const cfg = loadConfig()
if (cfg.netuid == null) throw new Error('no netuid in config; run `flux start`')
const netuid = cfg.netuid
await cryptoReady()
const me = keyFromUri(cfg.keys.validatorHot)
const api = await connect(cfg.ws)
const thisChain = await chainId(api)
const gatewayUrl = process.env.FLUX_GATEWAY_URL ?? `http://127.0.0.1:${cfg.gateway.port}`
const log = (...a: unknown[]) => console.log(...a)

const WINDOW = 500
let cursor = 0
const window: Receipt[] = []
const audited = new Set<string>()
// every verified receipt ever seen (for the withholding check), and each miner's own log
const published: Pick<Receipt, 'request_id' | 'miner_hotkey' | 'request_sha256'>[] = []
const minerLogs = new Map<string, { entries: MinerLogEntry[]; cursor: number }>()
const WITHHOLD_GRACE_MS = 15_000
const withholdingTracker = new WithholdingTracker()
const myHiddenIds = new Set<string>() // our own hidden-test requests, never counted as gateway calls

async function pullMinerLog(m: Neuron): Promise<boolean> {
  const ml = minerLogs.get(m.hotkey) ?? { entries: [], cursor: 0 }
  const target = `/log?after=${ml.cursor}`
  const res = await fetch(`http://${m.axon!.ip}:${m.axon!.port}${target}`, { headers: btSign(me, { method: 'GET', target, body: new Uint8Array(), receiver: m.hotkey }), signal: AbortSignal.timeout(cfg.gateway.minerTimeoutMs) }).catch(() => null)
  if (!res?.ok) return false
  const { entries, next } = (await res.json()) as { entries: MinerLogEntry[]; next: number }
  ml.entries.push(...entries); ml.cursor = next
  minerLogs.set(m.hotkey, ml)
  return true
}
const hidden = new Map<string, ScoreTally>()
let gatewayDisagreements = 0
let rejectedReceipts = 0

async function auditOne(r: Receipt, ours: Receipt[]): Promise<'agree' | 'disagree' | 'unavailable'> {
  const target = `/v1/audit/${encodeURIComponent(r.request_id)}`
  const headers = btSign(me, { method: 'GET', target, body: new Uint8Array(), receiver: r.gateway_hotkey })
  const res = await fetch(gatewayUrl + target, { headers }).catch(() => null)
  if (!res?.ok) return 'unavailable'
  const a: any = await res.json()
  if (sha256Hex(a.request_body ?? '') !== r.request_sha256) return 'disagree'
  const request = { text: JSON.parse(a.request_body).text }
  for (const rec of ours) {
    if (rec.status !== 'ok') continue
    const body = a.responses?.[rec.miner_hotkey]
    if (typeof body !== 'string' || sha256Hex(body) !== rec.response_sha256) return 'disagree'
    let answer: unknown
    try { answer = JSON.parse(body) } catch { answer = undefined }
    const mine = answer === undefined ? { pass: false, score: 0 } : await invoiceChecker.check(request, answer as any) // checkers may be async
    if (mine.pass !== rec.pass || Math.abs(mine.score - rec.score) > 1e-6) return 'disagree'
  }
  return 'agree'
}

async function hiddenTest(m: Neuron): Promise<{ score: number; reason: string }> {
  const { request, truth } = generateInvoice(Math.floor(Math.random() * 2 ** 31))
  const requestId = randomId('hid')
  myHiddenIds.add(requestId)
  const body = Buffer.from(JSON.stringify({ request_id: requestId, text: request.text }))
  try {
    const res = await fetch(`http://${m.axon!.ip}:${m.axon!.port}/extract`, { method: 'POST', body, headers: { ...btSign(me, { method: 'POST', target: '/extract', body, receiver: m.hotkey }), 'content-type': 'application/json' }, signal: AbortSignal.timeout(cfg.gateway.minerTimeoutMs) })
    const raw = Buffer.from(await res.arrayBuffer())
    if (!res.ok) return { score: 0, reason: `HTTP ${res.status} ${raw.toString('utf8').slice(0, 120)}` }
    if (!verifySr25519(minerResponseMessage(requestId, sha256Hex(raw), me.address), res.headers.get(MINER_SIGNATURE_HEADER) ?? '', m.hotkey)) return { score: 0, reason: 'response not signed by miner' }
    const answer = JSON.parse(raw.toString('utf8'))
    const c = await invoiceChecker.check(request, answer) // checkers may be async
    // ground truth is known here, so a consistent but wrong answer also scores below 1
    if (c.pass && canonicalJson(answer) === canonicalJson(truth)) return { score: 1, reason: 'matches ground truth' }
    return c.pass ? { score: 0.5, reason: 'passes checks but differs from ground truth' } : { score: 0, reason: c.reason }
  } catch (e: any) { return { score: 0, reason: e?.name === 'TimeoutError' ? 'timeout' : `unreachable: ${e?.cause?.code ?? e?.message}` } }
}

async function tick() {
  const [subnetOwner, neurons] = await Promise.all([ownerHotkey(api, netuid), metagraph(api, netuid)])
  // Trust the receipts' signer only if the CHAIN says it may run a service here: the owner hotkey,
  // or a validator-permit hotkey with a published service (Flux as a validator's service).
  const owner = keyFromUri(serviceKeyUri(cfg)).address
  const trust = await trustedServiceHotkey(api, netuid, owner)
  if (!trust.ok) log(`service hotkey ${owner.slice(0, 8)}… is not trusted on chain (${trust.why}); its receipts are rejected`)
  // 1. pull and verify receipts
  const res = await fetch(`${gatewayUrl}/v1/receipts?after=${cursor}`).catch(() => null)
  if (res?.ok) {
    const { receipts, next } = (await res.json()) as { receipts: Receipt[]; next: number }
    cursor = next
    for (const r of receipts) {
      const v = trust.ok ? verifyReceipt(r, owner, thisChain) : { ok: false, why: `service hotkey not trusted on chain: ${trust.why}` }
      if (!v.ok || r.netuid !== netuid) { rejectedReceipts++; log(`rejected receipt ${r.request_id}: ${v.why ?? 'wrong netuid'}`); continue }
      window.push(r)
      published.push({ request_id: r.request_id, miner_hotkey: r.miner_hotkey, request_sha256: r.request_sha256 })
    }
    window.splice(0, Math.max(0, window.length - WINDOW))
  }
  // 2. audit a sample of paid requests
  const byReq = new Map<string, Receipt[]>()
  for (const r of window) byReq.set(r.request_id, [...(byReq.get(r.request_id) ?? []), r])
  for (const [id, rs] of byReq) {
    if (audited.has(id) || !rs[0].paid) continue
    audited.add(id)
    if (Math.random() > cfg.validator.sampleRate) continue
    const verdict = await auditOne(rs[0], rs)
    if (verdict === 'disagree') gatewayDisagreements++
    log(`audit ${id}: ${verdict}`)
  }
  // 3. hidden tests, one per miner per tick
  const allowMiners = new Set(cfg.minerAllowlist)
  const miners = neurons.filter(n => n.axon && n.hotkey !== owner && n.hotkey !== subnetOwner && n.hotkey !== me.address && (allowMiners.size === 0 || allowMiners.has(n.hotkey)))
  for (const m of miners) {
    const h = await hiddenTest(m)
    const t = hidden.get(m.hotkey) ?? { sum: 0, n: 0 }
    hidden.set(m.hotkey, { sum: t.sum + h.score, n: t.n + 1 })
    log(`hidden test uid ${m.uid}: ${h.score} (${h.reason})`)
  }
  // 4. weights from verified receipts ONLY; audits and hidden tests are gates on trusting them
  const uidOf = new Map(neurons.map(n => [n.hotkey, n.uid]))
  const { uids, weights, means: receiptMeans } = weightsFromReceipts(window, uidOf, new Set([owner, subnetOwner, me.address]))
  const mismatches = crossCheck(receiptMeans, hidden, cfg.validator.crossCheckTolerance ?? 0.5)
  // withholding check: calls each miner proves the gateway made vs receipts the gateway published
  // A gap first triggers re-fetches of those receipts by id (with backoff). Only gaps that survive
  // the retries become strikes, and the gateway is distrusted only if a gap PERSISTS across checks
  // or gaps REPEAT across epochs (WithholdingTracker). One transient gap never drops all weights.
  const epoch = Math.floor((await bestBlock(api)) / (Number((await st(api).tempo(netuid)).toString()) + 1))
  const gaps: (GapReport & { uid: number | undefined; retriedFound: number; stillMissing: string[] })[] = []
  for (const m of miners) {
    if (!(await pullMinerLog(m))) continue
    const g = findGaps(minerLogs.get(m.hotkey)!.entries, published, m.hotkey, owner, Date.now(), WITHHOLD_GRACE_MS, myHiddenIds)
    let stillMissing = g.missing, retriedFound = 0
    if (g.missing.length) {
      const expectedSha = new Map(minerLogs.get(m.hotkey)!.entries.map(e => [e.request_id, e.request_sha256]))
      const fetchById = async (id: string) => ((await (await fetch(`${gatewayUrl}/v1/receipts?request_id=${encodeURIComponent(id)}`)).json()) as { receipts: Receipt[] }).receipts
      const r = await retryMissing(g.missing, m.hotkey, fetchById, rr => verifyReceipt(rr as Receipt, owner, thisChain).ok, expectedSha)
      for (const f of r.found) published.push(f)
      stillMissing = r.stillMissing; retriedFound = r.found.length
      log(`gap: miner uid ${uidOf.get(m.hotkey)} answered ${g.minerCount} gateway calls, ${g.gatewayCount} receipts; ${g.missing.length} missing -> ${retriedFound} found on retry (${r.attempts} attempts), ${stillMissing.length} still missing`)
    }
    withholdingTracker.observe(epoch, m.hotkey, stillMissing)
    gaps.push({ ...g, uid: uidOf.get(m.hotkey), retriedFound, stillMissing })
  }
  const withholding = withholdingTracker.verdict(epoch)
  if (withholding.distrust) log(`WITHHOLDING: ${withholding.reason}`)
  for (const g of gaps) if (g.forged) log(`miner uid ${g.uid} log has ${g.forged} entries without a valid gateway signature (ignored)`)
  const withheld = withholding.distrust ? Math.max(1, withholding.persistent.length) : 0
  const trustGateway = gatewayDisagreements === 0 && mismatches.length === 0 && !withholding.distrust
  const scores = Object.fromEntries([...receiptMeans].filter(([hk]) => uidOf.has(hk)).map(([hk, s]) => [uidOf.get(hk), Number(s.toFixed(4))]))
  const status: any = { at: new Date().toISOString(), netuid, validator: me.address, trustGateway, gatewayDisagreements, crossCheckMismatches: mismatches, withholding: gaps.map(g => ({ uid: g.uid, minerCount: g.minerCount, gatewayCount: g.gatewayCount, missing: g.missing, retriedFound: g.retriedFound, stillMissing: g.stillMissing, forged: g.forged })), withholdingVerdict: withholding, rejectedReceipts, verifiedReceipts: window.length, receiptIds: [...new Set(window.map(r => r.request_id))], scores, hidden: Object.fromEntries([...hidden].map(([hk, t]) => [uidOf.get(hk), Number((t.sum / t.n).toFixed(4))])), weights: { uids, weights } }
  if (!trustGateway) {
    status.set = `not set: gateway distrusted (${gatewayDisagreements} audit disagreements, ${mismatches.length} hidden-test mismatches, withholding: ${withholding.reason})`
    log(status.set)
  } else if (!uids.length) {
    status.set = 'not set: no verified paid receipts yet'
  } else {
    const myUid = uidOf.get(me.address)
    const q = st(api)
    const [lastUpdate, limit, cr, vkey, block] = await Promise.all([q.lastUpdate(netuid), q.weightsSetRateLimit(netuid), q.commitRevealWeightsEnabled(netuid), q.weightsVersionKey(netuid), bestBlock(api)])
    const lu = Number(((lastUpdate.toJSON() as number[]) ?? [])[myUid ?? -1] ?? 0)
    const wait = lu + Number(limit.toString()) - block
    if (myUid === undefined) status.set = 'validator not registered'
    else if (wait > 0) status.set = `rate limited: ${wait} blocks to go`
    else if (cr.isTrue) {
      const r = setWithPython(uids, weights)
      status.set = r.text
      // the SDK reports the block and "block-index" of its commit; read the tx hash while the block is fresh
      if (r.blockHash && r.extrinsicId) {
        const idx = Number(r.extrinsicId.split('-')[1])
        const body = await api.rpc.chain.getBlock(r.blockHash).catch(() => null)
        const num = body ? body.block.header.number.toNumber() : Number(r.extrinsicId.split('-')[0])
        lastWeightsTx = { block: num, blockHash: r.blockHash, txHash: body?.block.extrinsics[idx]?.hash.toHex() ?? null, call: 'commit_timelocked_weights' }
      }
    } else {
      const xt = stx(api).setWeights(netuid, uids, weights, vkey)
      const res = await send(api, xt, me, 'setWeights')
      const num = (await api.rpc.chain.getHeader(res.blockHash)).number.toNumber()
      lastWeightsTx = { block: num, blockHash: res.blockHash, txHash: xt.hash.toHex(), call: 'set_weights' }
      status.set = `set at block ~${block}`
      status.onChain = (await q.weights(netuid, myUid)).toJSON()
    }
    log(`scores ${JSON.stringify(status.scores)} -> weights ${JSON.stringify(status.weights)} (${status.set})`)
  }
  status.weightsTx = lastWeightsTx // the last weights transaction this validator sent (shown with a "View on chain" link)
  writeFileSync(join(fluxHome(), 'validator-status.json'), JSON.stringify(status, null, 2))
}

let lastWeightsTx: { block: number; blockHash: string; txHash: string | null; call: string } | null = null

/** Commit-reveal path: the chain needs a timelock-encrypted commit, which the official Python SDK builds. */
function setWithPython(uids: number[], weights: number[]): { text: string; blockHash?: string; extrinsicId?: string } {
  const py = process.env.FLUX_PYTHON ?? '.venv/bin/python'
  const r = spawnSync(py, ['-I', 'python/set_weights.py', cfg.ws, String(netuid), JSON.stringify(Object.fromEntries(uids.map((u, i) => [u, weights[i] / 65535])))], { encoding: 'utf8', env: { ...process.env, FLUX_VALIDATOR_URI: cfg.keys.validatorHot } })
  if (r.status !== 0) return { text: `python commit failed: ${(r.stderr || r.error?.message || '').trim().slice(0, 200)}` }
  const out = r.stdout.trim()
  return { text: `committed via Python SDK (commit-reveal on): ${out.slice(0, 120)}`, blockHash: /block_hash=(0x[0-9a-f]{64})/i.exec(out)?.[1], extrinsicId: /extrinsic_id=(\d+-\d+)/.exec(out)?.[1] }
}

log(`validator ${me.address} on netuid ${netuid}, gateway ${gatewayUrl}`)
for (;;) {
  await tick().catch(e => log('tick failed:', e.message))
  await new Promise(r => setTimeout(r, cfg.validator.intervalSec * 1000))
}
