// Guards against an edit that empties a file: an empty .ts file still typechecks, and nothing else would
// notice until a service silently hangs on start (it happened once to src/gateway/server.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const files = (dir: string): string[] => readdirSync(dir).flatMap(f => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [] })

test('no source file is empty', () => {
  for (const f of files('src')) assert.ok(statSync(f).size > 100, `${f} is (nearly) empty`)
})

test('each service still starts its server or loop', () => {
  assert.match(readFileSync('src/gateway/server.ts', 'utf8'), /createServer\(/)
  assert.match(readFileSync('src/miner/server.ts', 'utf8'), /createServer\(/)
  assert.match(readFileSync('src/validator/run.ts', 'utf8'), /async function tick\(/)
})
