// One-off icon generator for Yuuki-Code desktop.
// Reuses the DeepSeek whale path from apps/web/public/favicon.svg and renders
// it as a white whale on a DeepSeek-blue rounded square, emitted as a
// multi-size .ico (Windows) plus a 512px .png (window icon fallback).
import fs from 'node:fs'
import path from 'node:path'
import { Resvg } from '@resvg/resvg-js'

const repoRoot = 'E:/workspace_work/Yuuki-Code/deepseek-harness'
const faviconPath = path.join(repoRoot, 'apps/web/public/favicon.svg')
const outDir = path.join(repoRoot, 'desktop/assets')

const favicon = fs.readFileSync(faviconPath, 'utf8')
const m = favicon.match(/<path[^>]*\sd="([^"]+)"/) || favicon.match(/\sd="([^"]+)"/)
if (!m) throw new Error('could not extract whale path from favicon.svg')
const whaleD = m[1]

const S = 512
// DeepSeek brand blue gradient on a rounded square; white whale centered.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#4D6BFE"/>
      <stop offset="1" stop-color="#1E40AF"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${S}" height="${S}" rx="112" ry="112" fill="url(#bg)"/>
  <g transform="translate(46,46) scale(8.4)">
    <path d="${whaleD}" fill="#ffffff"/>
  </g>
</svg>`

fs.writeFileSync(path.join(outDir, 'icon.svg'), svg)

const sizes = [256, 128, 64, 48, 32, 24, 16]
const pngs = {}
for (const sz of sizes) {
  const r = new Resvg(svg, { fitTo: { mode: 'width', value: sz } })
  pngs[sz] = r.render().asPng()
}

function pngDims(buf) {
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
}

// Assemble a Windows .ico from the PNG buffers (PNG-inside-ICO).
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length, 4)

const entries = []
let offset = 6 + sizes.length * 16
const images = []
for (const sz of sizes) {
  const png = pngs[sz]
  const { w, h } = pngDims(png)
  const entry = Buffer.alloc(16)
  entry.writeUInt8(w >= 256 ? 0 : w, 0)
  entry.writeUInt8(h >= 256 ? 0 : h, 1)
  entry.writeUInt8(0, 2) // color count (0 = truecolor)
  entry.writeUInt8(0, 3) // reserved
  entry.writeUInt16LE(1, 4) // planes
  entry.writeUInt16LE(32, 6) // bits per pixel
  entry.writeUInt32LE(png.length, 8) // bytes in this image
  entry.writeUInt32LE(offset, 12) // offset to this image
  entries.push(entry)
  images.push(png)
  offset += png.length
}

const ico = Buffer.concat([header, ...entries, ...images])
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico)

// 512px PNG for the running window icon / fallback.
const r512 = new Resvg(svg, { fitTo: { mode: 'width', value: 512 } })
fs.writeFileSync(path.join(outDir, 'icon.png'), r512.render().asPng())

console.log(`wrote icon.ico (${sizes.length} sizes) + icon.png (512px) to ${outDir}`)
