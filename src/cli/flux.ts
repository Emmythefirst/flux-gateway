// flux CLI
//   flux init    write .flux/config.json for the local chain
//   flux start   start the local chain if needed, set up the subnet, run miners + gateway + validator
//   flux demo    one command: fresh local chain, all five loop steps, PASS/FAIL for each
//   flux demo --gamma   the same, paid with gamma by a customer using the official btcli
//   flux key <customer-ss58>   create an API key for a customer address
import { existsSync } from 'node:fs'
import { configPath, defaultConfig, loadConfig, saveConfig, dbPath } from '../core/config.ts'
import { cryptoReady } from '../core/crypto.ts'
import { openDb } from '../core/db.ts'
import { createApiKey } from '../gateway/billing.ts'
import { ensureLocalChain, bootstrapLocal } from './bootstrap.ts'
import { startServices } from './stack.ts'
import { demo } from './demo.ts'

const c = { dim: (s: string) => `\x1b[2m${s}\x1b[0m`, bold: (s: string) => `\x1b[1m${s}\x1b[0m`, green: (s: string) => `\x1b[32m${s}\x1b[0m`, red: (s: string) => `\x1b[31m${s}\x1b[0m`, cyan: (s: string) => `\x1b[36m${s}\x1b[0m`, yellow: (s: string) => `\x1b[33m${s}\x1b[0m` }
const say = (s: string) => console.log(s)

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
  const stack = await startServices('console', { 'miner:good': c.green, 'miner:bad': c.red, gateway: c.cyan, validator: c.yellow })
  const stop = async () => { await stack.stop(); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
  say(c.bold(`\nFlux is running on netuid ${cfg.netuid}. Ctrl-C stops everything.\n`))
}

async function key(addr: string) {
  if (!addr) throw new Error('usage: flux key <customer-ss58>')
  const { id, key } = createApiKey(openDb(dbPath()), addr)
  say(`${id}: ${key}\n(shown once; only its hash is stored)`)
}

const [cmd, ...args] = process.argv.slice(2)
const cmds: Record<string, () => Promise<unknown>> = { init, start, demo: () => demo(args.includes('--gamma') ? 'gamma' : 'tao'), key: () => key(args[0]) }
if (!cmds[cmd]) { say('usage: flux init | start | demo [--gamma] | key <customer-ss58>'); process.exit(1) }
cmds[cmd]().then(r => { if (cmd !== 'start') process.exit(cmd === 'demo' && r === false ? 1 : 0) }, e => { console.error(c.red(`error: ${e.message}`)); process.exit(1) })
