// flux CLI
//   flux init    write .flux/config.json for the local chain
//   flux start   start the local chain if needed, set up the subnet, run miners + gateway + validator
//   flux demo    one command: fresh local chain, all five loop steps, PASS/FAIL for each
//   flux demo --gamma   the same, paid with gamma by a customer using the official btcli
//   flux demo --commit-reveal   either, with commit-reveal ON (needs live drand; tempo 100)
//   flux demo --hosted   Flux as a VALIDATOR'S service on a subnet owned by a separate host team
//   flux setup   testnet: join subnet N as a validator's service (keys from FLUX_KEY_* env vars)
//   flux key <customer-ss58>   create an API key for a customer address
import { existsSync } from 'node:fs'
import { configPath, defaultConfig, loadConfig, saveConfig, dbPath } from '../core/config.ts'
import { cryptoReady } from '../core/crypto.ts'
import { openDb } from '../core/db.ts'
import { createApiKey } from '../gateway/billing.ts'
import { ensureLocalChain, bootstrapLocal } from './bootstrap.ts'
import { startServices } from './stack.ts'
import { joinSubnetAsValidator } from './join.ts'
import { connect } from '../core/chain.ts'

const [cmd, ...args] = process.argv.slice(2)
import { demo } from './demo.ts'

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
  say(c.bold(`\nFlux is running on netuid ${cfg.netuid}. Dashboard: http://127.0.0.1:${cfg.gateway.port}/   (Ctrl-C stops everything)\n`))
}

async function key(addr: string) {
  if (!addr) throw new Error('usage: flux key <customer-ss58>')
  const { id, key } = createApiKey(openDb(dbPath()), addr)
  say(`${id}: ${key}\n(shown once; only its hash is stored)`)
}

const cmds: Record<string, () => Promise<unknown>> = { init, setup, start, demo: () => demo(args.includes('--gamma') ? 'gamma' : 'tao', { commitReveal: args.includes('--commit-reveal'), hosted: args.includes('--hosted') }), key: () => key(args[0]) }
if (!cmds[cmd]) { say('usage: flux init [--network test --netuid N --public-url URL] | setup [--stake TAO] | start | demo [--gamma] [--commit-reveal] [--hosted] | key <customer-ss58>'); process.exit(1) }
cmds[cmd]().then(r => { if (cmd !== 'start') process.exit(cmd === 'demo' && r === false ? 1 : 0) }, e => { console.error(c.red(`error: ${e.message}`)); process.exit(1) })
