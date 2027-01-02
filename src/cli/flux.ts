// flux CLI
//   flux init    write .flux/config.json for the local chain
//   flux start   start the local chain if needed, set up the subnet, run miners + gateway + validator
//   flux demo    one command: fresh local chain, all five loop steps, PASS/FAIL for each
//   flux demo --gamma   the same, paid with gamma by a customer using the official btcli
//   flux demo --commit-reveal   either, with commit-reveal ON (needs live drand; tempo 100)
//   flux demo --hosted   Flux as a VALIDATOR'S service on a subnet owned by a separate host team
//   flux setup   testnet: join subnet N as a validator's service (keys from FLUX_KEY_* env vars)
//   flux request [--junk]   send one real invoice into a running stack (watch it on the dashboard)
//   flux key <customer-ss58>   create an API key for a customer address
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configPath, defaultConfig, loadConfig, saveConfig, dbPath, fluxHome } from '../core/config.ts'
import { cryptoReady, keyFromUri } from '../core/crypto.ts'
import { openDb } from '../core/db.ts'
import { createApiKey, lookupApiKey } from '../gateway/billing.ts'
import { generateInvoice } from '../examples/invoice/invoice.ts'
import { ensureLocalChain, bootstrapLocal } from './bootstrap.ts'
import { startServices } from './stack.ts'
import { joinSubnetAsValidator } from './join.ts'
import { connect, send, TAO } from '../core/chain.ts'

const [cmd, ...args] = process.argv.slice(2)
import { demo } from './demo.ts'
import { demoMulti } from './demo-multi.ts'
import { demoSampling } from './demo-sampling.ts'
import { demoConsensus } from './demo-consensus.ts'

const c = { dim: (s: string) => `\x1b[2m${s}\x1b[0m`, bold: (s: string) => `\x1b[1m${s}\x1b[0m`, green: (s: string) => `\x1b[32m${s}\x1b[0m`, red: (s: string) => `\x1b[31m${s}\x1b[0m`, cyan: (s: string) => `\x1b[36m${s}\x1b[0m`, yellow: (s: string) => `\x1b[33m${s}\x1b[0m` }
const say = (s: string) => console.log(s)

const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined }

/** flux init                          local chain, dev keys
 *  flux init --network test --netuid N --public-url https://…   testnet, Flux as a validator's service on subnet N */
async function init() {
  if (existsSync(configPath())) { say(`config already exists at ${configPath()} (set FLUX_HOME to keep several)`); return }
  const cfg = defaultConfig()
  if (flag('network') === 'test') {
    cfg.network = 'test'
    cfg.ws = 'wss://test.finney.opentensor.ai:443'
    cfg.netuid = flag('netuid') ? Number(flag('netuid')) : null
    cfg.service = { role: 'validator' }
    if (flag('public-url')) cfg.gateway.publicUrl = flag('public-url')!.replace(/\/$/, '')
    cfg.validator.intervalSec = 30 // public RPC endpoints rate-limit; 12 s blocks don't need a faster loop
    if (args.includes('--count-transfers')) {
      // a test run on a subnet without gamma: count test-TAO transfers (paid to our own billing key), labelled
      cfg.validator.paymentWeights = { gamma: 1, transfer: 1 }
      say(c.red('NOTE: --count-transfers: paid requests by test-TAO transfer count for weights. On a real network Flux counts them as 0 (self-paid traffic costs only fees); this is for a test run on a subnet without gamma.'))
    }
  }
  saveConfig(cfg)
  openDb(dbPath()).close()
  say(`wrote ${configPath()} (${cfg.network === 'local' ? 'local chain, dev keys only' : `testnet, subnet ${cfg.netuid ?? '?'}, keys from FLUX_KEY_* env vars`}) and created ${dbPath()}`)
}

/** Join an existing subnet (e.g. a Track 1 team's) as a validator's service. No sudo, no owner rights.
 *  Keys come from FLUX_KEY_* env vars; nothing is funded for you: it tells you what to fund. */
async function setup() {
  const cfg = loadConfig()
  if (cfg.network === 'local') throw new Error('`flux setup` is for testnet; on the local chain use `flux start` or `flux demo --hosted`')
  if (cfg.netuid == null) throw new Error('no subnet: run `flux init --network test --netuid N --public-url https://…`')
  if (!cfg.gateway.publicUrl?.startsWith('https://')) throw new Error('testnet clients only call https services on public hosts: set --public-url (a free tunnel such as `cloudflared tunnel --url http://localhost:8080` works)')
  await cryptoReady()
  const api = await connect(cfg.ws, 60_000)
  await joinSubnetAsValidator(api, cfg, { netuid: cfg.netuid, stakeTao: Number(flag('stake') ?? 2), log: s => say(c.dim(`[setup] ${s}`)) })
  saveConfig(cfg)
  await api.disconnect()
  say(c.bold(`ready: Flux is the validator's service on subnet ${cfg.netuid}. Next: npm run flux -- start`))
}

async function start() {
  if (!existsSync(configPath())) await init()
  const cfg = loadConfig()
  await cryptoReady()
  if (cfg.network === 'local') {
    const api = await ensureLocalChain(cfg, s => say(c.dim(`[chain] ${s}`)))
    cfg.netuid = await bootstrapLocal(api, cfg, s => say(c.dim(`[setup] ${s}`)))
    saveConfig(cfg)
    await api.disconnect()
  } else if (cfg.netuid == null || cfg.service.role !== 'validator') {
    throw new Error('on testnet run `flux setup` first')
  }
  const stack = await startServices('console', { 'miner:good': c.green, 'miner:bad': c.red, gateway: c.cyan, validator: c.yellow }, cfg.network === 'local')
  const stop = async () => { await stack.stop(); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
  say(c.bold(`\nFlux is running on netuid ${cfg.netuid}. Dashboard: http://localhost:${cfg.gateway.port}/   (Ctrl-C stops everything)\n`))
}

/** Send one real invoice into a RUNNING stack (`flux start`) as the local dev customer, so you can
 *  watch it on the dashboard. First use: creates an API key and deposits 1 test TAO on chain.
 *  Pays with a prepaid, blind-signed token (bought 5 at a time with the API key, kept in tokens.json), so
 *  the gateway can't link the request to the account; --api-key pays with the key directly.
 *  --junk sends text that isn't an invoice (no miner can answer; not charged). LOCAL CHAIN ONLY. */
async function request() {
  const cfg = loadConfig()
  const gw = `http://127.0.0.1:${cfg.gateway.port}`
  const info: any = await fetch(`${gw}/v1/info`).then(r => r.json()).catch(() => { throw new Error('gateway not reachable; run `npm run flux -- start` first') })
  await cryptoReady()
  const keyFile = join(fluxHome(), 'dev-customer-key') // local dev only; the gateway stores just its hash
  let key = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : ''
  const db = openDb(dbPath())
  if (!key || !lookupApiKey(db, key)) { key = createApiKey(db, keyFromUri(cfg.keys.customer).address).key; writeFileSync(keyFile, key + '\n', { mode: 0o600 }) }
  const auth = { authorization: `Bearer ${key}` }
  const balance = async () => Number(((await fetch(`${gw}/v1/balance`, { headers: auth }).then(r => r.json())) as any).remaining_tao)
  const useKey = args.includes('--api-key')
  if ((await balance()) < (useKey ? 1 : 5) * cfg.gateway.priceRao / 1e9) {
    const api = await connect(cfg.ws)
    await send(api, api.tx.balances.transferKeepAlive(info.billing_address, 1n * TAO), keyFromUri(cfg.keys.customer), 'deposit')
    await api.disconnect()
    say(c.dim(`deposited 1 test TAO on chain to ${info.billing_address}; waiting for finality…`))
    for (let i = 0; i < (cfg.network === 'local' ? 120 : 240) && (await balance()) < 1; i++) await new Promise(r => setTimeout(r, cfg.network === 'local' ? 500 : 1000)) // testnet finality: ~12-36 s
  }
  const text = args.includes('--junk') ? 'Hello, could you check my order status?' : generateInvoice(Math.floor(Math.random() * 1e9)).request.text
  // prepaid tokens (bearer secrets: kept in FLUX_HOME, readable only by you)
  const tokFile = join(fluxHome(), 'tokens.json')
  const tokens: Record<string, string[]> = existsSync(tokFile) ? JSON.parse(readFileSync(tokFile, 'utf8')) : {}
  let payWith = auth.authorization, token: string | undefined
  if (!useKey) {
    const mine = tokens[gw] ?? []
    if (!mine.length) {
      const { buyTokens } = await import('../client/tokens.ts')
      mine.push(...(await buyTokens(gw, key, 5)).map(t => t.header))
      say(c.dim("bought 5 prepaid tokens (blind-signed: the gateway can't link the requests they pay for to your account)"))
    }
    token = mine.shift()!; payWith = token; tokens[gw] = mine
    writeFileSync(tokFile, JSON.stringify(tokens), { mode: 0o600 })
  }
  const res = await fetch(`${gw}/v1/extract`, { method: 'POST', headers: { authorization: payWith, 'content-type': 'application/json' }, body: JSON.stringify({ text }) })
  const out: any = await res.json()
  if (token && res.status === 502) { tokens[gw] = [token, ...(tokens[gw] ?? [])]; writeFileSync(tokFile, JSON.stringify(tokens), { mode: 0o600 }) } // not used up
  // check what we were served: the receipt's hash, the miner's signature, and the public checker's verdict
  if (res.status === 200) {
    const { checkServed } = await import('../client/verify.ts'), { checkerFor } = await import('../checker/registry.ts')
    const served = await checkServed(checkerFor(cfg.checker), text, out, info.gateway_hotkey, out.receipts?.[0]?.chain ?? '')
    if (served.ok) say(c.dim('checked: the answer is the one its receipt describes, signed by the miner, and the checker agrees'))
    else {
      say(c.red(`the answer does not match its receipt: ${served.why}`))
      if (served.dispute && cfg.validator.disputePort) {
        const d = await fetch(`http://127.0.0.1:${cfg.validator.disputePort}/v1/disputes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(served.dispute) }).then(r => r.json()).catch(() => null) as any
        say(d ? `dispute sent to the validator: ${d.upheld ? 'upheld' : `rejected (${d.why})`}` : 'could not reach the validator to send the dispute')
      }
    }
  }
  for (const r of out.receipts ?? []) say(`  UID ${r.miner_uid}  ${r.pass ? c.green('PASS') : c.red('FAIL')}  ${r.reason}`)
  say(res.status === 200 ? `answered by UID ${out.miner_uid}; ${token ? `paid with a prepaid token (${tokens[gw].length} left)` : `charged ${out.charged_tao} TAO`}; balance ${await balance()} TAO` : `${res.status} ${out.error} (not charged${token ? '; the token is kept' : ''})`)
  say(c.dim(`dashboard: ${gw}/#${out.request_id}`))
}

async function key(addr: string) {
  if (!addr) throw new Error('usage: flux key <customer-ss58>')
  const { id, key } = createApiKey(openDb(dbPath()), addr)
  say(`${id}: ${key}\n(shown once; only its hash is stored)`)
}

const cmds: Record<string, () => Promise<unknown>> = { init, setup, start, request, demo: () => (args.includes('--multi') ? demoMulti() : args.includes('--sampling') ? demoSampling() : args.includes('--consensus') ? demoConsensus() : demo(args.includes('--gamma') ? 'gamma' : 'tao', { commitReveal: args.includes('--commit-reveal'), hosted: args.includes('--hosted') })), key: () => key(args[0]) }
if (!cmds[cmd]) { say('usage: flux init [--network test --netuid N --public-url URL [--count-transfers]] | setup [--stake TAO] | start | request [--junk] [--api-key] | demo [--gamma] [--commit-reveal] [--hosted] [--multi] [--sampling] [--consensus] | key <customer-ss58>'); process.exit(1) }
cmds[cmd]().then(r => { if (cmd !== 'start') process.exit(cmd === 'demo' && r === false ? 1 : 0) }, e => { console.error(c.red(`error: ${e.message}`)); process.exit(1) })
