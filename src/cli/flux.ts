// flux CLI
//   flux init    write .flux/config.json for the local chain
//   flux start   start the local chain if needed, set up the subnet, run miners + gateway + validator
//   flux demo    run the core loop as a customer against a running `flux start`
//   flux key <customer-ss58>   create an API key for a customer address
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { configPath, defaultConfig, loadConfig, saveConfig, dbPath, fluxHome } from '../core/config.ts'
import { cryptoReady, keyFromUri } from '../core/crypto.ts'
import { connect, send, st, raoToTao, TAO, bestBlock } from '../core/chain.ts'
import { openDb } from '../core/db.ts'
import { createApiKey } from '../gateway/billing.ts'
import { generateInvoice } from '../examples/invoice/invoice.ts'
import { ensureLocalChain, bootstrapLocal } from './bootstrap.ts'

const c = { dim: (s: string) => `\x1b[2m${s}\x1b[0m`, bold: (s: string) => `\x1b[1m${s}\x1b[0m`, green: (s: string) => `\x1b[32m${s}\x1b[0m`, red: (s: string) => `\x1b[31m${s}\x1b[0m`, cyan: (s: string) => `\x1b[36m${s}\x1b[0m`, yellow: (s: string) => `\x1b[33m${s}\x1b[0m` }
const say = (s: string) => console.log(s)
const step = (n: number, s: string) => say(`\n${c.bold(c.cyan(`[${n}/5]`))} ${c.bold(s)}`)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function init() {
  if (existsSync(configPath())) { say(`config already exists at ${configPath()}`); return }
  saveConfig(defaultConfig())
  openDb(dbPath()).close()
  say(`wrote ${configPath()} (local chain, dev keys only) and created ${dbPath()}`)
}

async function start() {
  if (!existsSync(configPath())) await init()
  const cfg = loadConfig()
  await cryptoReady()
  const api = await ensureLocalChain(cfg, s => say(c.dim(`[chain] ${s}`)))
  cfg.netuid = await bootstrapLocal(api, cfg, s => say(c.dim(`[setup] ${s}`)))
  saveConfig(cfg)
  await api.disconnect()
  const kids: ChildProcess[] = []
  const run = (name: string, file: string, args: string[], color: (s: string) => string) => {
    const p = spawn(process.execPath, ['--import', 'tsx', file, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
    const pipe = (d: Buffer) => d.toString().split('\n').filter(Boolean).forEach(l => console.log(`${color(name.padEnd(10))} ${l}`))
    p.stdout!.on('data', pipe); p.stderr!.on('data', pipe)
    p.on('exit', code => console.log(`${color(name.padEnd(10))} exited (${code})`))
    kids.push(p)
  }
  run('miner:good', 'src/miner/server.ts', ['good'], c.green)
  run('miner:bad', 'src/miner/server.ts', ['bad'], c.red)
  await sleep(1500)
  run('gateway', 'src/gateway/server.ts', [], c.cyan)
  await sleep(1500)
  run('validator', 'src/validator/run.ts', [], c.yellow)
  const stop = () => { kids.forEach(k => k.kill('SIGTERM')); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
  say(c.bold(`\nFlux is running on netuid ${cfg.netuid}. In another terminal: npm run flux -- demo   (Ctrl-C stops everything)\n`))
}

async function demo() {
  const cfg = loadConfig()
  const gw = `http://127.0.0.1:${cfg.gateway.port}`
  await cryptoReady()
  const info: any = await fetch(`${gw}/v1/info`).then(r => r.json()).catch(() => { throw new Error('gateway not reachable; run `npm run flux -- start` first') })
  const api = await connect(cfg.ws)
  const customer = keyFromUri(cfg.keys.customer)
  const db = openDb(dbPath())
  say(c.bold(`Flux demo: subnet ${info.netuid}, checker "${info.checker}", ${info.miners.length} miners, price ${info.price_tao} TAO per passing answer`))
  say(c.dim('Local chain, commit-reveal off. Real chain calls throughout.'))

  // 1. API key + deposit
  step(1, 'Customer gets an API key and deposits 1 test TAO on chain')
  const { key } = createApiKey(db, customer.address)
  const auth = { authorization: `Bearer ${key}` }
  say(`  API key ${key.slice(0, 14)}… (stored only as a sha256 hash)`)
  const before = (await fetch(`${gw}/v1/balance`, { headers: auth }).then(r => r.json()) as any).remaining_tao
  await send(api, api.tx.balances.transferKeepAlive(info.billing_address, 1n * TAO), customer, 'deposit')
  say(`  sent 1 TAO to the gateway billing address ${info.billing_address.slice(0, 10)}…; waiting for finality`)
  let bal: any
  for (let i = 0; i < 120; i++) { bal = await fetch(`${gw}/v1/balance`, { headers: auth }).then(r => r.json()); if (Number(bal.remaining_tao) > Number(before)) break; await sleep(500) }
  say(`  ${c.green('credited')}: balance ${before} -> ${bal.remaining_tao} TAO`)

  // 2-4. request
  step(2, 'Customer sends an invoice; Flux sends it to both miners')
  const { request } = generateInvoice(Date.now() % 100000)
  say(c.dim(request.text.split('\n').map(l => '  | ' + l).join('\n')))
  const idemKey = `demo-${Date.now()}`
  const res = await fetch(`${gw}/v1/extract`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': idemKey }, body: JSON.stringify(request) })
  const out: any = await res.json()
  step(3, "The owner's checker scores every answer")
  for (const r of out.receipts) say(`  uid ${r.miner_uid} ${r.pass ? c.green('PASS') : c.red('FAIL')} score ${r.score}  ${r.latency_ms} ms  ${r.reason}  ${c.dim('receipt sig ' + r.signature.slice(0, 12) + '…')}`)
  step(4, 'Customer gets the good answer and pays only for it')
  if (res.status !== 200) { say(c.red(`  ${res.status} ${JSON.stringify(out)}`)); process.exit(1) }
  say(`  answer from uid ${out.miner_uid}: ${out.result.invoice_number}, ${out.result.vendor}, ${out.result.line_items.length} lines, total ${out.result.total} ${out.result.currency}`)
  const after = (await fetch(`${gw}/v1/balance`, { headers: auth }).then(r => r.json()) as any)
  say(`  charged ${out.charged_tao} TAO; balance now ${after.remaining_tao} TAO`)
  const again: any = await fetch(`${gw}/v1/extract`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': idemKey }, body: JSON.stringify(request) }).then(r => r.json())
  const after2 = (await fetch(`${gw}/v1/balance`, { headers: auth }).then(r => r.json()) as any)
  say(`  same request again with the same Idempotency-Key: replayed=${again.replayed}, same request_id=${again.request_id === out.request_id}, balance still ${after2.remaining_tao} TAO`)

  // 5. weights
  step(5, 'Validator verifies receipts, re-checks, runs hidden tests, sets weights on chain')
  const q = st(api)
  const vUid = Number((await q.uids(info.netuid, keyFromUri(cfg.keys.validatorHot).address)).unwrap().toString())
  const startBlock = await bestBlock(api)
  let row: [number, number][] = []
  for (let i = 0; i < 240; i++) {
    const s = existsSync(join(fluxHome(), 'validator-status.json')) ? JSON.parse(readFileSync(join(fluxHome(), 'validator-status.json'), 'utf8')) : null
    const lu = Number(((await q.lastUpdate(info.netuid)).toJSON() as number[])[vUid] ?? 0)
    row = (await q.weights(info.netuid, vUid)).toJSON() as [number, number][]
    if (lu > startBlock && row.length) break
    if (i % 10 === 0 && s) say(c.dim(`  validator: ${s.set ?? 'scoring'}; scores ${JSON.stringify(s.scores)}; gateway trusted=${s.trustGateway}`))
    await sleep(1000)
  }
  say(`  on-chain Weights[validator uid ${vUid}] = ${JSON.stringify(row)}`)
  const tempo = Number((await q.tempo(info.netuid)).toString())
  const b0 = await bestBlock(api)
  while ((await bestBlock(api)) < b0 + tempo + 2) await sleep(500)
  const inc = (await q.incentive(info.netuid)).toJSON() as number[]
  const total = inc.reduce((a, b) => a + b, 0) || 1
  for (const m of info.miners) say(`  ${c.bold('Incentive')} uid ${m.uid}: ${((100 * (inc[m.uid] ?? 0)) / total).toFixed(0)}%`)
  say(c.bold(c.green('\nDone: a paid, checked request became on-chain reward for the miner that did the work.')))
  await api.disconnect()
}

async function key(addr: string) {
  if (!addr) throw new Error('usage: flux key <customer-ss58>')
  const { id, key } = createApiKey(openDb(dbPath()), addr)
  say(`${id}: ${key}\n(shown once; only its hash is stored)`)
}

const [cmd, ...args] = process.argv.slice(2)
const cmds: Record<string, () => Promise<void>> = { init, start, demo, key: () => key(args[0]) }
if (!cmds[cmd]) { say('usage: flux init | start | demo | key <customer-ss58>'); process.exit(1) }
cmds[cmd]().then(() => { if (cmd !== 'start') process.exit(0) }, e => { console.error(c.red(`error: ${e.message}`)); process.exit(1) })
