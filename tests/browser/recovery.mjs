import assert from 'node:assert/strict'
import { test } from 'node:test'
import { button, open } from './app.mjs'

async function recovery(t, faults) {
  return open(t, {
    ready: false,
    async prepare(page) {
      await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
      await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
      await page.addInitScript(options => {
        window.faults = options
        window.counts = { reads: 0, listeners: {}, removed: [], actions: [] }
        window.snapshot = {}
        window.emit = (name, payload) => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
          event: 'chainpilot:' + name, payload,
        })
        window.interceptIPC = async (original, command, args) => {
          if (command === 'get_state') {
            const number = ++counts.reads
            if (number <= faults.reads) throw new Error('模拟断开')
            if (number === faults.delayRead) await new Promise((resolve, reject) => {
              window.releaseRead = () => faults.rejectLate ? reject(new Error('旧请求')) : resolve()
            })
            return { ...await original(command, args), ...snapshot }
          }
          if (command === 'plugin:event|listen') {
            const key = args.event.split(':')[1]
            counts.listeners[key] = (counts.listeners[key] ?? 0) + 1
            if (counts.listeners[key] <= faults[key]) throw new Error(key)
            if (key === faults.delayEvent && counts.listeners[key] === 1) {
              const id = await original(command, args)
              await new Promise(resolve => { window.releaseListener = resolve })
              return id
            }
          }
          if (command === 'plugin:event|unlisten') counts.removed.push(args.event)
          if (['manual_access', 'start_run', 'run_once'].includes(command)) {
            counts.actions.push(command)
            return null
          }
          return original(command, args)
        }
      }, faults)
    },
  })
}

const ready = page => page.getByRole('heading', { name: '今日总览' }).waitFor()
const reads = page => page.evaluate(() => counts.reads)

test('first read retries independently of dismissible messages and clears only connection failures', async t => {
  const page = await recovery(t, { reads: 2 })
  await button(page, '重新连接').waitFor()
  await page.evaluate(() => emit('error', '无关的提示'))
  await button(page, '关闭提示').press('Enter')
  assert.ok(await button(page, '重新连接').isVisible())
  await page.clock.fastForward(1000)
  assert.equal(await reads(page), 2)
  await page.evaluate(() => emit('error', '需要保留的提示'))
  await page.clock.fastForward(1999)
  assert.equal(await reads(page), 2)
  await page.clock.fastForward(1)
  await ready(page)
  assert.equal(await page.getByText('模拟断开').count(), 0)
  assert.ok(await page.getByText('需要保留的提示').isVisible())
  await page.clock.fastForward(90000)
  assert.equal(await reads(page), 3)
  assert.deepEqual(await page.evaluate(() => counts.actions), [])
})

test('manual retry cancels a scheduled read and never duplicates a healthy subscription', async t => {
  const page = await recovery(t, { reads: 1, changed: 1 })
  await button(page, '重新连接').press('Enter')
  await ready(page)
  await page.locator('.connection-notice').waitFor({ state: 'detached' })
  const n = await reads(page)
  await page.clock.fastForward(30000)
  assert.equal(await reads(page), n)
  assert.deepEqual(await page.evaluate(() => counts.listeners), { guide: 1, manual: 1, log: 1, changed: 2, error: 1 })
  await page.evaluate(() => emit('changed'))
  assert.equal(await reads(page), n + 1)
})

test('poll while disconnected, show stop and countdown, then restore a single event stream', async t => {
  const page = await recovery(t, { changed: 2, log: 1 })
  await ready(page)
  await page.getByText(/运行状态.*实时更新/).waitFor()
  await page.evaluate(() => { snapshot.running = true })
  await page.clock.fastForward(1000)
  await button(page, '中止运行').waitFor()
  await page.evaluate(() => {
    snapshot.running = false
    snapshot.countdown = { action: 'lock', deadline_ms: Date.now() + 30000 }
  })
  await page.clock.fastForward(1000)
  await button(page, '取消收尾动作').waitFor()
  await page.clock.fastForward(1000)
  await page.locator('.connection-notice').waitFor({ state: 'detached' })
  await page.evaluate(() => { snapshot.countdown = null; return emit('changed') })
  await page.locator('.countdown').waitFor({ state: 'detached' })
  const n = await reads(page)
  await page.clock.fastForward(60000)
  assert.equal(await reads(page), n)
  assert.deepEqual(await page.evaluate(() => counts.listeners), { guide: 1, manual: 1, log: 2, changed: 3, error: 1 })
  assert.deepEqual(await page.evaluate(() => counts.actions), [])
})

test('a stalled subscription cannot block startup or replay a tray run after recovery', async t => {
  const page = await recovery(t, { delayEvent: 'manual' })
  await ready(page)
  await page.clock.fastForward(8000)
  await page.locator('.connection-notice').waitFor()
  await page.clock.fastForward(1000)
  await page.locator('.connection-notice').waitFor({ state: 'detached' })
  assert.deepEqual(await page.evaluate(() => counts.actions), [])
  await page.evaluate(() => emit('manual'))
  assert.deepEqual(await page.evaluate(() => counts.actions), ['manual_access', 'start_run'])
  await page.evaluate(() => releaseListener())
  assert.deepEqual(await page.evaluate(() => counts.removed), ['chainpilot:manual'])
})

test('a hung changed listener does not delay the snapshot; a read timeout is recoverable', async t => {
  const page = await recovery(t, { delayEvent: 'changed', delayRead: 1 })
  await page.clock.fastForward(200)
  assert.equal(await reads(page), 1)
  await page.clock.fastForward(8000)
  await page.getByText('读取状态超时').waitFor()
  await page.clock.fastForward(1000)
  await ready(page)
  await page.evaluate(() => { releaseRead(); releaseListener() })
  assert.deepEqual(await page.evaluate(() => counts.removed), ['chainpilot:changed'])
  assert.equal(await page.locator('.connection-notice').count(), 0)
})

test('late rejection of an older snapshot cannot spoil a newer success', async t => {
  const page = await recovery(t, { delayRead: 1, rejectLate: true })
  await page.evaluate(() => emit('changed'))
  await ready(page)
  await page.evaluate(() => releaseRead())
  await page.clock.fastForward(90000)
  assert.equal(await reads(page), 2)
  assert.equal(await page.getByRole('alert').count(), 0)
  assert.equal(await page.locator('.connection-notice').count(), 0)
})
