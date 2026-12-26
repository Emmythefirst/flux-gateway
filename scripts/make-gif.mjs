// Turn a folder of dashboard screenshots (PNG, sorted by name) into an animated GIF for the README.
// Consecutive identical frames are merged. Usage: node scripts/make-gif.mjs <frames-dir> <out.gif> [ms-per-frame]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { PNG } from 'pngjs'
import gifenc from 'gifenc'
const { GIFEncoder, quantize, applyPalette } = gifenc

const [dir, out, ms = '1400'] = process.argv.slice(2)
const files = readdirSync(dir).filter(f => f.endsWith('.png')).sort()
const frames = []
let last = ''
for (const f of files) {
  const png = PNG.sync.read(readFileSync(join(dir, f)))
  const h = createHash('sha1').update(png.data).digest('hex')
  if (h === last) { frames[frames.length - 1].hold++; continue }
  last = h
  frames.push({ png, hold: 1 })
}
const gif = GIFEncoder()
frames.forEach(({ png, hold }, i) => {
  const palette = quantize(png.data, 256)
  const index = applyPalette(png.data, palette)
  const delay = Number(ms) * hold * (i === frames.length - 1 ? 2.5 : 1)
  gif.writeFrame(index, png.width, png.height, { palette, delay })
})
gif.finish()
writeFileSync(out, gif.bytes())
console.log(`${frames.length} frames (${files.length} screenshots) -> ${out}, ${(gif.bytes().length / 1e6).toFixed(2)} MB`)
