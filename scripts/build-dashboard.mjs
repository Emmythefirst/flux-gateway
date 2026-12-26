// Bundle the React dashboard into dashboard/dist (served by the gateway at /). Takes well under a second.
import { build } from 'esbuild'
import { copyFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

export async function buildDashboard() {
  mkdirSync(join(root, 'dashboard/dist'), { recursive: true })
  await build({
    entryPoints: [join(root, 'dashboard/src/main.tsx')],
    bundle: true,
    minify: true,
    jsx: 'automatic',
    outdir: join(root, 'dashboard/dist'),
    define: { 'process.env.NODE_ENV': '"production"' },
    target: ['es2022'],
    logLevel: 'warning',
  })
  copyFileSync(join(root, 'dashboard/index.html'), join(root, 'dashboard/dist/index.html'))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildDashboard().then(() => console.log('dashboard built: dashboard/dist'))
