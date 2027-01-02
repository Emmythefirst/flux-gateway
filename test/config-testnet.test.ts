import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { defaultConfig, loadConfig } from '../src/core/config.ts'
import { cryptoReady, keyFromUri } from '../src/core/crypto.ts'

const ROLE_ENV = ['VALIDATOR_COLD', 'VALIDATOR_HOT', 'MINER_GOOD_COLD', 'MINER_GOOD_HOT', 'MINER_BAD_COLD', 'MINER_BAD_HOT', 'CUSTOMER', 'BILLING'].map(r => `FLUX_KEY_${r}`)
function withTestnetConfig(env: Record<string, string>, fn: () => void) {
  const home = mkdtempSync(join(tmpdir(), 'flux-cfg-')), saved = { ...process.env }
  writeFileSync(join(home, 'config.json'), JSON.stringify({ ...defaultConfig(), network: 'test', service: { role: 'validator' } }))
  process.env.FLUX_HOME = home
  for (const k of Object.keys(process.env)) if (k.startsWith('FLUX_KEY_')) delete process.env[k]
  Object.assign(process.env, env)
  try { fn() } finally { process.env = saved }
}
const phrase = 'bottom drive obey lake curtain smoke basket hold race lonely fit walk' // the public dev test phrase

test('on testnet a validator-service setup needs only its own keys; unused roles fail loudly if used', async () => {
  await cryptoReady()
  withTestnetConfig(Object.fromEntries(ROLE_ENV.map(k => [k, phrase])), () => {
    const cfg = loadConfig()
    assert.equal(cfg.keys.ownerHot, 'unused:ownerHot')
    assert.throws(() => keyFromUri(cfg.keys.ownerHot), /not used in this setup/)
    assert.equal(keyFromUri(cfg.keys.validatorHot).address.length > 40, true)
  })
})

test('a missing testnet key is named in the error', () => {
  withTestnetConfig(Object.fromEntries(ROLE_ENV.filter(k => k !== 'FLUX_KEY_BILLING').map(k => [k, phrase])), () => {
    assert.throws(() => loadConfig(), /FLUX_KEY_BILLING/)
  })
})
