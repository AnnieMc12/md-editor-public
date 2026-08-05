// Generates public/icon-192.png, public/icon-512.png and public/icon.svg.
// Design: a "manuscript page" — three text bars, first one indented.
import { deflateSync } from 'node:zlib'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')
mkdirSync(out, { recursive: true })

const BG = [0x1a, 0x1a, 0x1a]
const FG = [0xe8, 0xe6, 0xe3]

// Bars in a 100x100 coordinate space: [x0, x1, y0, y1]
const BARS = [
  [36, 78, 26, 34],
  [22, 78, 44, 52],
  [22, 62, 62, 70]
]

function crc32(buf) {
  let c, table = []
  for (let n = 0; n < 256; n++) {
    c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  let crc = 0xffffffff
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function makePng(size) {
  const raw = Buffer.alloc(size * (size * 3 + 1))
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1)
    raw[row] = 0 // filter: none
    for (let x = 0; x < size; x++) {
      const gx = (x / size) * 100
      const gy = (y / size) * 100
      let px = BG
      for (const [x0, x1, y0, y1] of BARS) {
        if (gx >= x0 && gx <= x1 && gy >= y0 && gy <= y1) { px = FG; break }
      }
      const o = row + 1 + x * 3
      raw[o] = px[0]; raw[o + 1] = px[1]; raw[o + 2] = px[2]
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8  // bit depth
  ihdr[9] = 2  // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

for (const size of [192, 512]) {
  writeFileSync(join(out, `icon-${size}.png`), makePng(size))
}

const rects = BARS.map(([x0, x1, y0, y1]) =>
  `<rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" rx="2" fill="#e8e6e3"/>`
).join('')
writeFileSync(join(out, 'icon.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#1a1a1a"/>${rects}</svg>\n`)

console.log('icons written to', out)
