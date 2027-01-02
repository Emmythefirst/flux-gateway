// Flux configuration. Lives in .flux/config.json (gitignored), written by `flux init`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface FluxConfig {
  network: 'local' | 'test'
  ws: string
  /** Docker image for the local chain. */
  localImage: string
  /** Subnet id; filled in by `flux start` after it creates or finds the subnet. */
  netuid: number | null
  /**
   * Secret URIs for each role. On the LOCAL chain these are public dev paths (//FluxOwner …),
   * worthless anywhere else. For testnet, put real secrets in env vars (FLUX_KEY_<ROLE>), never here.
   */
  keys: Record<'ownerCold' | 'ownerHot' | 'validatorCold' | 'validatorHot' | 'minerGoodCold' | 'minerGoodHot' | 'minerBadCold' | 'minerBadHot' | 'customer' | 'billing' | 'oracle', string>
  gateway: { port: number; priceRao: number; priceGamma: number; publicUrl?: string; minerTimeoutMs: number
    /** Send a canary (a known-answer request from the checker, never billed) every this many seconds; 0 = off.
     *  Consensus checkers weigh each miner's vote by its canary record (core/reliability.ts). */
    canaryEverySec: number
    /** Miners per request (0 = all). Which ones is decided by the payload and the gateway's beacon (core/assignment.ts), not by the gateway. */
    fanout: number
    /** Share of requests whose raw bodies are kept for audit (decided by a later block's hash); the rest are deleted within seconds. */
    auditRate: number
    /** How long sampled bodies are kept at most. They're deleted sooner, as soon as every validator that audits
     *  this gateway has read them (validators audit within seconds of the sample being decided). */
    auditRetentionSec: number; rateLimit: { capacity: number; refillPerSec: number } }
  miners: { axonIp: string; goodPort: number; badPort: number }
  validator: {
    intervalSec: number
    /** Share of a gateway's requests this validator audits. The gateway must keep at least this share (its auditRate). */
    sampleRate: number
    crossCheckTolerance: number
    /** How much a paid request counts by payment kind. Default: transfers count on the local chain only. */
    paymentWeights?: { gamma: number; transfer: number }
    /** Gateways whose receipts this validator scores from (each trusted separately). Default: the local gateway. */
    gateways?: string[]
    /** Port for customer disputes (POST /v1/disputes, see src/client/verify.ts). Unset = not listening. */
    disputePort?: number
    /** Proven misbehaviour (starving, steering, withholding, phantom failures, beacon or fanout games, skewed
     *  assignment rates) keeps a gateway distrusted at least this long after it was last seen. Default 3600. */
    distrustHoldSec?: number
    /** Mystery shopping (core/mystery.ts): buy a known-answer request from each listed gateway every `everySec`,
     *  as an ordinary customer. `keys` maps a gateway URL to an API key bought there like any customer's. */
    mystery?: { everySec: number; keys: Record<string, string> }
  }
  /** LOCAL ONLY: the simulated TAO/USD price the dev oracle feeds, in US dollars. */
  localTaoUsd: number
  /** LOCAL ONLY: keep commit-reveal ON (needs live drand) and run tempo 100, like testnet's 99. */
  localCommitReveal: boolean
  /**
   * Who runs Flux on the subnet. 'owner': the subnet owner (service hotkey = owner hotkey).
   * 'validator': a validator's service on a subnet someone else owns (service hotkey = validator
   * hotkey, which needs a validator permit and a published service there).
   */
  service: { role: 'owner' | 'validator' }
  /** Route only to these miner hotkeys (needed on a shared subnet whose other miners run something else). Empty = every served axon. */
  minerAllowlist: string[]
  /** The owner's checker, by name (src/checker/registry.ts). Miners, gateway and validator all use it. */
  checker?: 'invoice' | 'consensus'
}

export const fluxHome = (): string => resolve(process.env.FLUX_HOME ?? '.flux')
export const configPath = (): string => join(fluxHome(), 'config.json')
export const dbPath = (): string => join(fluxHome(), 'flux.db')

export function defaultConfig(): FluxConfig {
  return {
    network: 'local',
    ws: 'ws://127.0.0.1:9944',
    localImage: 'ghcr.io/raofoundation/subtensor-localnet:devnet',
    netuid: null,
    keys: {
      ownerCold: '//FluxOwner', ownerHot: '//FluxOwner/hot',
      validatorCold: '//FluxValidator', validatorHot: '//FluxValidator/hot',
      minerGoodCold: '//FluxMinerGood', minerGoodHot: '//FluxMinerGood/hot',
      minerBadCold: '//FluxMinerBad', minerBadHot: '//FluxMinerBad/hot',
      customer: '//FluxCustomer', billing: '//FluxGatewayBilling',
      oracle: '//FluxOracle', // LOCAL ONLY: feeds a simulated TAO/USD price (testnet has a real oracle)
    },
    gateway: { port: 8080, priceRao: 10_000_000, priceGamma: 10_000_000, minerTimeoutMs: 5000, canaryEverySec: 0, fanout: 0, auditRate: 0.2, auditRetentionSec: 300, rateLimit: { capacity: 10, refillPerSec: 1 } },
    // The chain rejects exactly 127.0.0.1 as an axon IP; 127.0.0.2 is still loopback on Linux.
    miners: { axonIp: '127.0.0.2', goodPort: 8091, badPort: 8092 },
    validator: { intervalSec: 5, sampleRate: 0.2, crossCheckTolerance: 0.5, disputePort: 8099 },
    localTaoUsd: 400,
    localCommitReveal: false,
    service: { role: 'owner' },
    minerAllowlist: [],
  }
}

export function loadConfig(): FluxConfig {
  if (!existsSync(configPath())) throw new Error(`no config at ${configPath()}; run \`npm run flux -- init\` first`)
  const file = JSON.parse(readFileSync(configPath(), 'utf8'))
  const d = defaultConfig()
  const cfg = { ...d, ...file, keys: { ...d.keys, ...file.keys }, gateway: { ...d.gateway, ...file.gateway }, validator: { ...d.validator, ...file.validator }, service: { ...d.service, ...file.service } } as FluxConfig
  for (const role of Object.keys(cfg.keys) as (keyof FluxConfig['keys'])[]) {
    const env = process.env[`FLUX_KEY_${role.replace(/[A-Z]/g, c => '_' + c).toUpperCase()}`]
    if (env) cfg.keys[role] = env
  }
  if (cfg.network !== 'local') {
    // off the local chain, only the roles this setup uses need real keys; the rest get a placeholder that
    // fails loudly if anything tries to use it (never a dev key, never an empty seed)
    const unused = new Set<string>(['oracle', ...(cfg.service.role === 'validator' ? ['ownerCold', 'ownerHot'] : [])])
    for (const role of unused) if ((cfg.keys as Record<string, string>)[role].startsWith('//Flux')) (cfg.keys as Record<string, string>)[role] = `unused:${role}`
    const dev = Object.entries(cfg.keys).filter(([, k]) => k.startsWith('//Flux')).map(([r]) => `FLUX_KEY_${r.replace(/[A-Z]/g, c => '_' + c).toUpperCase()}`)
    if (dev.length) throw new Error(`dev keys (//Flux…) are for the local chain only; set ${dev.join(', ')}`)
  }
  return cfg
}

/** The hotkey the gateway signs receipts and btauth requests with, and publishes its service under. */
export const serviceKeyUri = (cfg: FluxConfig): string => (cfg.service.role === 'validator' ? cfg.keys.validatorHot : cfg.keys.ownerHot)

export function saveConfig(cfg: FluxConfig): void {
  mkdirSync(fluxHome(), { recursive: true })
  // Never persist env-provided secrets: only write dev URIs back.
  const keys = Object.fromEntries(Object.entries(cfg.keys).map(([k, v]) => [k, v.startsWith('//') ? v : defaultConfig().keys[k as keyof FluxConfig['keys']]]))
  writeFileSync(configPath(), JSON.stringify({ ...cfg, keys }, null, 2) + '\n')
}
