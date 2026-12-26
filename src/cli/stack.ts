// Run the Flux services (2 miners, gateway, validator) as child processes.
import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fluxHome } from '../core/config.ts'
import { buildDashboard } from '../../scripts/build-dashboard.mjs'

export interface Stack { stop(): Promise<void>; procs: { name: string; proc: ChildProcess }[] }

/** mode 'console' prints prefixed output; 'files' writes each service to <FLUX_HOME>/logs/<name>.log */
export async function startServices(mode: 'console' | 'files', color: Record<string, (s: string) => string> = {}, local = true): Promise<Stack> {
  const logDir = join(fluxHome(), 'logs')
  mkdirSync(logDir, { recursive: true })
  const procs: { name: string; proc: ChildProcess }[] = []
  const run = (name: string, file: string, args: string[]) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', file, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FLUX_HOME: fluxHome() } })
    if (mode === 'files') {
      const out = createWriteStream(join(logDir, `${name.replace(':', '-')}.log`))
      proc.stdout!.pipe(out); proc.stderr!.pipe(out)
    } else {
      const c = color[name] ?? ((s: string) => s)
      const pipe = (d: Buffer) => d.toString().split('\n').filter(Boolean).forEach(l => console.log(`${c(name.padEnd(10))} ${l}`))
      proc.stdout!.on('data', pipe); proc.stderr!.on('data', pipe)
      proc.on('exit', code => console.log(`${c(name.padEnd(10))} exited (${code})`))
    }
    procs.push({ name, proc })
  }
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  await buildDashboard() // served by the gateway at /
  if (local) run('oracle', 'src/oracle/feeder.ts', []) // simulated price, local chain only
  run('miner:good', 'src/miner/server.ts', ['good'])
  run('miner:bad', 'src/miner/server.ts', ['bad'])
  await sleep(1500)
  run('gateway', 'src/gateway/server.ts', [])
  await sleep(1500)
  run('validator', 'src/validator/run.ts', [])
  return {
    procs,
    async stop() {
      await Promise.all(procs.map(({ proc }) => new Promise<void>(res => {
        if (proc.exitCode !== null || proc.signalCode !== null) return res()
        proc.once('exit', () => res())
        proc.kill('SIGTERM')
        setTimeout(() => { proc.kill('SIGKILL'); res() }, 3000).unref()
      })))
    },
  }
}
