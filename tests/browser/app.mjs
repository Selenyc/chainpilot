import assert from 'node:assert/strict'
import { after, before } from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

let browser
const files = new Map()

before(async () => {
  // Build current sources in memory. Install mock IPC before React starts.
  const { output } = await build({
    logLevel: 'error', build: { write: false },
    plugins: [{
      name: 'test-ipc',
      transformIndexHtml: {
        order: 'pre',
        handler: () => [{ tag: 'script', attrs: { type: 'module', src: '/tests/browser/mock-tauri.js' }, injectTo: 'head-prepend' }],
      },
    }],
  })
  for (const file of output) {
    const contentType = file.type === 'chunk' ? 'text/javascript' : file.fileName.endsWith('.css') ? 'text/css' : 'text/html'
    files.set('http://localhost/' + file.fileName, { contentType, body: file.code ?? file.source })
  }
  browser = await chromium.launch({
    channel: 'msedge', args: ['--disable-smooth-scrolling'], ignoreDefaultArgs: ['--hide-scrollbars'],
  })
})
after(() => browser?.close())

export async function open(t, { prepare, ready = true } = {}) {
  const page = await browser.newPage({ viewport: { width: 920, height: 620 }, reducedMotion: 'reduce' })
  const errors = []
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  t.after(async () => { await page.close(); assert.deepEqual(errors, []) })
  await page.route('**/*', route => {
    const file = files.get(route.request().url())
    return file ? route.fulfill(file) : route.abort()
  })
  if (prepare) await prepare(page)
  await page.goto('http://localhost/index.html')
  if (ready) await page.getByRole('heading', { name: '今日总览' }).waitFor()
  return page
}

export const button = (page, name) => page.getByRole('button', { name, exact: true })
export const position = locator => locator.evaluate(el => [el.scrollLeft, el.scrollTop])
export const bottom = locator => locator.evaluate(el => el.scrollHeight - el.clientHeight)
export const focused = locator => locator.evaluate(el => el === document.activeElement)
