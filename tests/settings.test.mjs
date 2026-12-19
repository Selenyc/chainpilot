import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createSettingsSaver, settingsDraft } from '../src/settings-model.ts'

function setup(write = async () => {}) {
  const config = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url)))
  config.schedule.manual_only = true
  const writes = []
  const statuses = []
  const saver = createSettingsSaver(config, async next => {
    writes.push(next)
    await write(next)
  }, status => statuses.push(status))
  return { saver, draft: settingsDraft(config), writes, statuses }
}

test('opening settings, refreshing or leaving an untouched page does not write', async () => {
  const { saver, draft, writes } = setup()
  await saver.flush()
  await saver.finish()
  saver.change({ ...draft, notification: { ...draft.notification, webhook_headers: '{  }' } })
  await saver.finish()
  assert.deepEqual(writes, [])
})

test('switches save immediately, typing is coalesced and leaving flushes the final value', async () => {
  const { saver, draft, writes } = setup()
  const enabled = { ...draft, autostart: true }
  saver.change(enabled)
  assert.equal(writes[0].autostart, true)
  await saver.finish()
  for (const expected_width of [NaN, 2, 25, 256, 2560]) {
    saver.change({ ...enabled, environment: { ...draft.environment, expected_width } }, true)
  }
  assert.equal(writes.length, 1)
  assert.equal(await saver.finish(), '')
  assert.equal(writes.length, 2)
  assert.equal(writes[1].environment.expected_width, 2560)
  assert.equal(writes[1].autostart, true)
  assert.equal('steps' in writes[1] || 'ui' in writes[1], false)
})

test('pausing in an input saves without a blur, page change or submit', { timeout: 3000 }, async () => {
  const written = Promise.withResolvers()
  const { saver, draft, writes } = setup(() => written.resolve())
  saver.change({ ...draft, post_action: { action: 'none', countdown_secs: 12 } }, true)
  saver.change({ ...draft, post_action: { action: 'none', countdown_secs: 120 } }, true)
  assert.equal(writes.length, 0)
  await written.promise
  assert.equal(writes.length, 1)
  assert.equal(writes[0].post_action.countdown_secs, 120)
})

test('only the latest queued changes follow a slow write, including reverting a switch', async () => {
  const gate = Promise.withResolvers()
  const { saver, draft, writes, statuses } = setup(() => gate.promise)
  saver.change({ ...draft, autostart: true })
  saver.change({ ...draft, autostart: true, post_action: { action: 'lock', countdown_secs: 30 } })
  saver.change({ ...draft, post_action: { action: 'lock', countdown_secs: 18 } })
  const leaving = saver.finish()
  assert.equal(writes.length, 1)
  assert.equal(statuses.at(-1).phase, 'pending')
  gate.resolve()
  assert.equal(await leaving, '')
  assert.equal(writes.length, 2)
  assert.equal(writes[1].autostart, false)
  assert.deepEqual(writes[1].post_action, { action: 'lock', countdown_secs: 18 })
  assert.equal(statuses.at(-1).phase, 'saved')
})

test('a rejected stale write cannot discard a newer edit or leave a stale warning', async () => {
  const first = Promise.withResolvers()
  let attempts = 0
  const { saver, draft, writes, statuses } = setup(() => ++attempts === 1 ? first.promise : undefined)
  saver.change({ ...draft, autostart: true })
  saver.change({ ...draft, autostart: true, environment: { ...draft.environment, expected_height: 1440 } })
  first.reject('earlier write failed')
  assert.equal(await saver.finish(), '')
  assert.equal(writes.length, 2)
  assert.equal(writes[1].autostart, true)
  assert.equal(writes[1].environment.expected_height, 1440)
  assert.equal(statuses.at(-1).phase, 'saved')
  assert.ok(!statuses.some(status => status.phase === 'failed'))
})

test('incomplete numbers and headers never replace saved values or block unrelated changes', async () => {
  const { saver, draft, writes, statuses } = setup()
  const next = {
    ...draft,
    environment: { ...draft.environment, expected_width: NaN, expected_height: 3.5, screenshot_retention_days: 0 },
    post_action: { action: 'lock', countdown_secs: 4 },
    notification: { ...draft.notification, desktop_enabled: true, webhook_headers: '{"x":' },
  }
  saver.change(next)
  assert.match(await saver.finish(), /宽度.*倒计时.*请求头/)
  assert.equal(statuses.at(-1).phase, 'invalid')
  assert.deepEqual(writes[0].environment, { ...draft.environment, screenshot_retention_days: 0 })
  assert.deepEqual(writes[0].post_action, { action: 'lock', countdown_secs: 30 })
  assert.equal(writes[0].notification.desktop_enabled, true)
  assert.deepEqual(writes[0].notification.webhook_headers, {})
  saver.change({ ...next, environment: { ...draft.environment, screenshot_retention_days: -1 } })
  assert.match(await saver.finish(), /天数/)
  assert.equal(writes.length, 1)
})

test('the timer cannot be enabled without a time, then saves time and weekdays together', async () => {
  const { saver, draft, writes } = setup()
  const schedule = { ...draft.schedule, enabled: true, manual_only: false }
  saver.change({ ...draft, schedule })
  assert.match(await saver.finish(), /运行时间/)
  assert.equal(writes.length, 0)
  const ready = { ...schedule, time_hhmm: '00:00', weekdays: [1, 7] }
  saver.change({ ...draft, schedule: ready }, true)
  assert.equal(await saver.finish(), '')
  assert.deepEqual(writes[0].schedule, ready)
})

test('invalid webhook URL stays local until corrected and headers save as an object', async () => {
  const { saver, draft, writes } = setup()
  const notification = { ...draft.notification, webhook_headers: '{"X-Test":"ok"}' }
  for (const webhook_url of ['invalid', 'file:///example', 'https://user@example.org']) {
    saver.change({ ...draft, notification: { ...notification, webhook_url } })
    assert.match(await saver.finish(), /Webhook/)
  }
  assert.equal(writes.length, 0)
  saver.change({ ...draft, notification: { ...notification, webhook_url: 'https://example.org/' } })
  assert.equal(await saver.finish(), '')
  assert.deepEqual(writes[0].notification.webhook_headers, { 'X-Test': 'ok' })
})

test('a failed write is not reported as saved or retried on every blur, and can be retried', async () => {
  let failed = true
  const { saver, draft, writes, statuses } = setup(async () => { if (failed) throw new Error('写入失败') })
  saver.change({ ...draft, autostart: true })
  assert.equal(await saver.finish(), '写入失败')
  assert.equal(statuses.at(-1).phase, 'failed')
  assert.equal(await saver.flush(), '写入失败')
  assert.equal(writes.length, 1)
  failed = false
  saver.retry()
  assert.equal(await saver.finish(), '')
  assert.equal(writes.length, 2)
  assert.deepEqual(writes[0], writes[1])
  assert.equal(statuses.at(-1).phase, 'saved')
})
