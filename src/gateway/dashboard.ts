// Data for the dashboard: one snapshot from the gateway's database plus a few chain reads.
// Customer accounts are shown truncated; no request or response bodies are included.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { kvGet, type DB } from '../core/db.ts'
import type { Api, Neuron } from '../core/chain.ts'
import { st, bestBlock } from '../core/chain.ts'
import type { Receipt } from '../core/receipts.ts'
import { fluxHome } from '../core/config.ts'

export interface DashboardContext {
  db: DB
  api: Api
  netuid: number
  serviceHotkey: string
  role: 'owner' | 'validator'
  checker: string
  priceRao: number
  priceGamma: number
  /** The chain endpoint, for "View on chain" links (Polkadot.js Apps explorer). */
  ws: string
  neurons: () => Neuron[]
  miners: () => Neuron[]
  /** The latest answered run's raw bodies, kept in memory by the gateway (the audit store keeps only a sample). */
  latestRun: () => LatestRun | null
}
export interface LatestRun { requestId: string; request: string; responses: Map<string, string> }

const short = (s: string) => (s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s)

interface TxRef { block: number; blockHash: string | null; txHash: string | null; call?: string }
const weightsTxCache = new Map<number, TxRef>()

/** Find the validator's weights transaction in a block (fallback when its status file isn't available).
 *  A non-archive node discards old block state, so this can fail: then only the block number is shown. */
async function findWeightsTx(api: Api, block: number, validatorHotkey: string): Promise<TxRef> {
  const hit = weightsTxCache.get(block)
  if (hit) return hit
  let ref: TxRef = { block, blockHash: null, txHash: null }
  try {
    const hash = (await api.rpc.chain.getBlockHash(block)).toHex()
    ref = { block, blockHash: hash, txHash: null }
    const body = await api.rpc.chain.getBlock(hash)
    const evs: any = await (await api.at(hash)).query.system.events()
    for (const { event, phase } of evs) {
      if (event.section !== 'subtensorModule' || !phase.isApplyExtrinsic) continue
      if (!['WeightsSet', 'TimelockedWeightsCommitted'].includes(event.method)) continue
      const xt = body.block.extrinsics[phase.asApplyExtrinsic.toNumber()]
      if (xt.signer.toString() !== validatorHotkey) continue
      ref = { block, blockHash: hash, txHash: xt.hash.toHex(), call: event.method === 'WeightsSet' ? 'set_weights' : 'commit_timelocked_weights' }
      break
    }
  } catch { /* pruned: keep what we have */ }
  weightsTxCache.set(block, ref)
  return ref
}

export function dashboardSnapshot(ctx: DashboardContext) {
  let cache: { at: number; value: unknown } | undefined
  return async () => {
    if (cache && Date.now() - cache.at < 4000) return cache.value
    const value = await build(ctx)
    cache = { at: Date.now(), value }
    return value
  }
}

async function build(ctx: DashboardContext) {
  const { db, api, netuid } = ctx
  const q = st(api)
  const unitOf = (keyId: string): 'gamma' | 'tao' => {
    if (keyId.startsWith('hk:') || keyId === 'token:gamma') return 'gamma'
    const row = db.prepare('SELECT customer_address FROM api_keys WHERE id = ?').get(keyId) as { customer_address: string } | undefined
    return row?.customer_address.startsWith('gamma:') ? 'gamma' : 'tao'
  }

  // requests and their receipts
  const reqRows = db.prepare('SELECT request_id, key_id, status, charged_rao, created_at FROM requests ORDER BY created_at DESC LIMIT 30').all() as { request_id: string; key_id: string; status: string; charged_rao: number; created_at: string }[]
  const receiptsFor = (id: string) => (db.prepare('SELECT json FROM receipts WHERE request_id = ? ORDER BY seq').all(id) as { json: string }[]).map(r => JSON.parse(r.json) as Receipt)
  const requests = reqRows.map(r => {
    const rs = receiptsFor(r.request_id)
    const unit = unitOf(r.key_id)
    return {
      id: r.request_id, at: r.created_at, answered: r.status === 'answered', unit, charged: r.charged_rao / 1e9,
      calls: rs.map(x => ({ uid: x.miner_uid, pass: x.pass, score: x.score, reason: x.reason, latencyMs: x.latency_ms, status: x.status, chosen: x.chosen })),
    }
  })

  // totals
  const t = db.prepare("SELECT COUNT(*) AS n, SUM(status = 'answered') AS answered FROM requests").get() as { n: number; answered: number | null }
  const revenue = { tao: 0, gamma: 0 }
  for (const r of db.prepare('SELECT key_id, charged_rao FROM requests WHERE charged_rao > 0').all() as { key_id: string; charged_rao: number }[]) revenue[unitOf(r.key_id)] += r.charged_rao / 1e9

  // per-miner from every receipt
  // customer traffic only: canaries (known-answer requests, never billed) are not part of a miner's service record
  const all = (db.prepare('SELECT json FROM receipts').all() as { json: string }[]).map(r => JSON.parse(r.json) as Receipt).filter(r => r.canary_seed == null)
  const neurons = ctx.neurons()
  const block = await bestBlock(api)
  const permits = neurons.filter(n => n.permit && n.hotkey !== ctx.serviceHotkey)
  const rows = await Promise.all(permits.map(async v => ({ uid: v.uid, row: (await q.weights(netuid, v.uid)).toJSON() as [number, number][] })))
  const weightsFrom = rows.find(r => r.row.length) // the validator that has set weights
  const weightSum = weightsFrom ? weightsFrom.row.reduce((a, [, w]) => a + w, 0) : 0
  const incentive = ((await q.incentive(netuid)).toJSON() ?? []) as number[]
  const incentiveSum = incentive.reduce((a, b) => a + b, 0)
  const miners = ctx.miners().map(m => {
    const mine = all.filter(r => r.miner_hotkey === m.hotkey)
    const paid = mine.filter(r => r.paid)
    const w = weightsFrom?.row.find(([u]) => u === m.uid)?.[1] ?? 0
    // only rejections on PAID requests: when no miner could answer (e.g. not an invoice), nobody was wrong
    const lastFail = [...mine].reverse().find(r => !r.pass && r.paid)
    return {
      uid: m.uid, hotkey: short(m.hotkey), calls: mine.length, passes: mine.filter(r => r.pass).length,
      score: paid.length ? paid.reduce((a, r) => a + (r.pass ? r.score : 0), 0) / paid.length : null,
      latencyMs: mine.length ? Math.round(mine.reduce((a, r) => a + r.latency_ms, 0) / mine.length) : null,
      weight: weightSum ? w / weightSum : null,
      incentive: incentiveSum ? (incentive[m.uid] ?? 0) / incentiveSum : null,
      lastFailure: lastFail?.reason ?? null,
    }
  })
  const answers = all.length, passing = all.filter(r => r.pass).length

  // customers (truncated)
  const customers = (db.prepare('SELECT customer_address, credit_rao, spent_rao FROM accounts ORDER BY spent_rao DESC, credit_rao DESC LIMIT 8').all() as { customer_address: string; credit_rao: number; spent_rao: number }[]).map(a => {
    const gamma = a.customer_address.startsWith('gamma:')
    return { account: short(gamma ? a.customer_address.slice(6) : a.customer_address), unit: gamma ? 'gamma' : 'tao', remaining: a.credit_rao / 1e9, spent: a.spent_rao / 1e9 }
  })

  // the validator's own status file, when it runs alongside (same FLUX_HOME)
  const statusFile = join(fluxHome(), 'validator-status.json')
  const vsAll = existsSync(statusFile) ? JSON.parse(readFileSync(statusFile, 'utf8')) : null
  // the validator may score several gateways: use this gateway's own entry, keep top-level fields (set, weightsTx)
  const mine = vsAll?.gateways?.find((g: any) => g.hotkey === ctx.serviceHotkey)
  const vs = vsAll ? { ...vsAll, ...(mine ? { trustGateway: mine.trusted, gatewayDisagreements: mine.gatewayDisagreements, crossCheckMismatches: mine.crossCheckMismatches, withholdingVerdict: mine.withholdingVerdict, verifiedReceipts: mine.verifiedReceipts, rejectedReceipts: mine.rejectedReceipts, coverage: mine.coverage } : {}) } : null
  const lastUpdate = weightsFrom ? Number(((await q.lastUpdate(netuid)).toJSON() as number[])[weightsFrom.uid] ?? 0) : null

  // ---- the latest run, told as one story: request in, both answers, the check, the charge, the weights ----
  // Bodies come from the gateway's memory (latest run only, never written to disk for this), else from the
  // audit store if this request was sampled; otherwise the run is shown from receipts and hashes only.
  let live: unknown = null
  const latest = (db.prepare("SELECT request_id, key_id, charged_rao, created_at FROM requests WHERE status = 'answered' ORDER BY created_at DESC LIMIT 1").get() as { request_id: string; key_id: string; charged_rao: number; created_at: string } | undefined)
  if (latest) {
    const mem = ctx.latestRun()
    const bodies = mem?.requestId === latest.request_id ? new Map([['', mem.request], ...mem.responses])
      : new Map((db.prepare('SELECT miner_hotkey, body FROM audit WHERE request_id = ?').all(latest.request_id) as { miner_hotkey: string; body: string }[]).map(r => [r.miner_hotkey, r.body]))
    const parse = (s?: string) => { try { return s ? JSON.parse(s) : null } catch { return null } }
    const uidOf = new Map(neurons.map(n => [n.hotkey, n.uid]))
    const rs = receiptsFor(latest.request_id)
    // when were the weights set, and was that after this request? (block timestamp from the chain)
    let setAtTime: string | null = null
    if (lastUpdate) {
      const at: any = await api.at((await api.rpc.chain.getBlockHash(lastUpdate)).toHex())
      setAtTime = new Date(Number((await at.query.timestamp.now()).toString())).toISOString()
    }
    // the customer's latest on-chain payment (captured by the payment watcher when it was credited)
    const account = latest.key_id.startsWith('hk:') ? `gamma:${latest.key_id.slice(3)}`
      : (db.prepare('SELECT customer_address FROM api_keys WHERE id = ?').get(latest.key_id) as { customer_address: string } | undefined)?.customer_address
    const payRaw = account ? kvGet(db, `paytx:${account}`) : undefined
    const payment = payRaw ? (JSON.parse(payRaw) as TxRef) : null
    // the weights transaction: from the validator's own record when it matches, else looked up on chain
    const validatorHotkey = weightsFrom ? neurons.find(n => n.uid === weightsFrom.uid)?.hotkey : undefined
    const weightsTx: TxRef | null = !lastUpdate ? null
      : vs?.weightsTx?.block === lastUpdate ? vs.weightsTx
      : validatorHotkey ? await findWeightsTx(api, lastUpdate, validatorHotkey) : { block: lastUpdate, blockHash: null, txHash: null }
    live = {
      id: latest.request_id,
      payment,
      weightsTx,
      at: latest.created_at,
      text: parse(bodies.get(''))?.text ?? null,
      unit: unitOf(latest.key_id),
      charged: latest.charged_rao / 1e9,
      answers: rs.map(r => ({
        uid: r.miner_uid, hotkey: short(r.miner_hotkey), pass: r.pass, score: r.score, reason: r.reason, latencyMs: r.latency_ms,
        chosen: r.chosen, status: r.status, signature: short(r.signature), answer: parse(bodies.get(r.miner_hotkey)),
      })),
      weights: {
        setAt: lastUpdate, setAtTime, afterRequest: setAtTime ? setAtTime > latest.created_at : false,
        shares: (weightsFrom?.row ?? []).map(([uid, w]) => ({ uid, share: weightSum ? w / weightSum : 0 })).filter(x => uidOf.size === 0 || [...uidOf.values()].includes(x.uid)),
        incentive: ctx.miners().map(m => ({ uid: m.uid, share: incentiveSum ? (incentive[m.uid] ?? 0) / incentiveSum : 0 })),
        validatorState: vs?.set ?? null,
      },
    }
  }

  return {
    live,
    service: { netuid, role: ctx.role, hotkey: short(ctx.serviceHotkey), checker: ctx.checker, priceTao: ctx.priceRao / 1e9, priceGamma: ctx.priceGamma / 1e9, block, explorer: `https://polkadot.js.org/apps/?rpc=${encodeURIComponent(ctx.ws)}#/explorer/query/` },
    totals: { requests: t.n, answered: t.answered ?? 0, passRate: answers ? passing / answers : null, answers, revenue, customers: customers.length },
    miners,
    requests,
    customers,
    validator: {
      uid: weightsFrom?.uid ?? permits[0]?.uid ?? null,
      weightsSetAt: lastUpdate,
      trusted: vs?.trustGateway ?? null,
      verifiedReceipts: vs?.verifiedReceipts ?? null,
      rejectedReceipts: vs?.rejectedReceipts ?? null,
      note: vs ? (vs.trustGateway !== false ? null
        : vs.gatewayDisagreements > 0 ? `${vs.gatewayDisagreements} failed audit${vs.gatewayDisagreements > 1 ? 's' : ''}`
        : vs.crossCheckMismatches?.length ? 'Receipts contradict hidden tests'
        : vs.withholdingVerdict?.persistent?.length ? `${vs.withholdingVerdict.persistent.length} receipt${vs.withholdingVerdict.persistent.length > 1 ? 's' : ''} withheld`
        : vs.withholdingVerdict?.distrust ? 'Receipts repeatedly missing'
        : vs.coverage?.distrust ? 'Leaving miners out of requests' : 'Receipts rejected') : null,
    },
  }
}

/** Serve the built dashboard (dashboard/dist) at / */
export function dashboardFile(urlPath: string): { body: Buffer; type: string } | undefined {
  const dist = resolve(process.cwd(), 'dashboard/dist')
  const name = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
  if (!/^[\w.-]+$/.test(name)) return undefined
  const file = join(dist, name)
  if (!existsSync(file)) return undefined
  const type = name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.js') ? 'text/javascript; charset=utf-8' : name.endsWith('.css') ? 'text/css; charset=utf-8' : name.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream'
  return { body: readFileSync(file), type }
}
