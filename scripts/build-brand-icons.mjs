// Render the sidebar SVG with the project's existing Edge test runtime.
// Usage: node scripts/build-brand-icons.mjs (no installer or network access).
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const source = new URL('../src/brand.svg', import.meta.url)
const destination = new URL('../src-tauri/icons/', import.meta.url)
const sizes = [16, 20, 24, 28, 32, 36, 40, 44, 48, 56, 64, 72, 80, 96, 128, 256]
const svg = await readFile(source, 'utf8')
const browser = await chromium.launch({ channel: 'msedge', args: ['--disable-gpu'] })
try {
  const page = await browser.newPage()
  await page.route('**/*', route => route.abort())
  const frames = await page.evaluate(async ({ svg, sizes }) => {
    const vector = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
    if (vector.localName !== 'svg') throw new Error('Invalid brand SVG')
    const images = []
    for (const size of sizes) {
      const resolution = size * 8
      vector.setAttribute('width', String(resolution))
      vector.setAttribute('height', String(resolution))
      const img = new Image()
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(vector))
      await img.decode()
      const buffer = document.createElement('canvas')
      buffer.width = buffer.height = resolution
      buffer.getContext('2d').drawImage(img, 0, 0)
      const result = document.createElement('canvas')
      result.width = result.height = size
      const ctx = result.getContext('2d')
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(buffer, 0, 0, size, size)
      if (ctx.getImageData(0, 0, 1, 1).data[3] !== 0) throw new Error('Missing transparency')
      images.push(result.toDataURL('image/png').split(',')[1])
    }
    return images
  }, { svg, sizes })
  const pngs = frames.map(frame => Buffer.from(frame, 'base64'))
  // ICONDIR followed by one ICONDIRENTRY for each transparent PNG.
  const directory = Buffer.alloc(6 + sizes.length * 16)
  directory.writeUInt16LE(1, 2)
  directory.writeUInt16LE(sizes.length, 4)
  let offset = directory.length
  pngs.forEach((png, i) => {
    const entry = 6 + i * 16
    const size = sizes[i]
    assert.equal(png.readUInt32BE(16), size)
    assert.equal(png.readUInt32BE(20), size)
    assert.equal(png[25], 6)
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size
    directory.writeUInt16LE(1, entry + 4)
    directory.writeUInt16LE(32, entry + 6)
    directory.writeUInt32LE(png.length, entry + 8)
    directory.writeUInt32LE(offset, entry + 12)
    offset += png.length
  })
  await writeFile(new URL('icon.ico', destination), Buffer.concat([directory, ...pngs]))
  await writeFile(new URL('icon.png', destination), pngs.at(-1))
  console.log('Generated Windows icon sizes:', sizes.join(', '))
} finally {
  await browser.close()
}
