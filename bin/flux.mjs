#!/usr/bin/env node
// Thin launcher so `npx flux <cmd>` works without a build step.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const child = spawn(process.execPath, ['--import', 'tsx', join(root, 'src/cli/flux.ts'), ...process.argv.slice(2)], { stdio: 'inherit', cwd: process.cwd() })
child.on('exit', code => process.exit(code ?? 1))
