import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { trialPassed, checklist, addDetected, activateDetected, readiness, wakeDetails } from '../src/guide-model.ts'
import { newStep } from '../src/model.ts'

const item = { id: 'ww', state: 'available', games: ['example'], tools: ['demo'],
  step: { ...newStep('cp.ww'), command: 'C:\\Tools\\app.exe', enabled: true } }

test('guide adds a disabled copy once and preserves custom settings', () => {
  const original = { steps: [newStep('manual')], notification: { keep: true } }
  const added = addDetected(original, item)
  assert.equal(added.steps.length, 2)
  assert.equal(added.steps[1].enabled, false)
  assert.equal(added.steps[0], original.steps[0])
  assert.equal(added.notification, original.notification)
  assert.equal(addDetected(added, item), added)
  assert.equal(addDetected(original, { ...item, games: ['a', 'b'] }), original)
  assert.equal(addDetected(original, { ...item, tools: [] }), original)
  assert.equal(addDetected(original, { ...item, state: 'existing' }), original)
})

test('activation requires matching original command and explicit confirmation', () => {
  const config = addDetected({ steps: [] }, item)
  const pending = { ...item, state: 'pending' }
  assert.equal(activateDetected(config, pending).steps[0].enabled, true)
  assert.equal(config.steps[0].enabled, false)
  assert.throws(() => activateDetected(config, { ...pending, interactive_only: true }))
  config.steps[0].pre_command = 'custom'
  assert.throws(() => activateDetected(config, pending))
})

test('empty schedule does not invent a wake time', () => {
  assert.deepEqual(wakeDetails({ enabled: false, weekdays: [], time_hhmm: '' }, null),
    { time: '', matches: false, mismatch: false })
})

test('wake check handles previous-day rotation, missing task and wrong program', () => {
  const slot = { enabled: true, weekdays: [1,7], time_hhmm: '00:00' }
  const wake = { enabled: true, exists: true, current_install: true, wake_to_run: true,
    run_level: 'LeastPrivilege', next_run: '2026-12-13T23:59:00', requires_update: false, time: '23:59', days_of_week: [6,7] }
  assert.deepEqual(wakeDetails(slot, wake), { time: '23:59', mismatch: false, matches: true })
  assert.equal(wakeDetails(slot, { ...wake, current_install: false }).matches, false)
  assert.equal(wakeDetails(slot, { ...wake, next_run: null }).matches, false)
  assert.equal(wakeDetails(slot, { ...wake, days_of_week: [7] }).matches, false)
  assert.equal(wakeDetails({ ...slot, enabled: false }, wake).matches, false)
  assert.equal(wakeDetails({ ...slot, time_hhmm: '05:01' }, null).time, '05:00')
})

test('pinned packages belong to the selected project and describe one portable asset', () => {
  const catalog = JSON.parse(readFileSync(new URL('../setup/catalog.json', import.meta.url)))
  assert.equal(new Set(catalog.map(i => i.id)).size, 6)
  for (const { release, commands } of catalog) {
    assert.equal(release.url, 'https://github.com/' + release.repo + '/releases/download/' + release.tag + '/' + release.asset)
    assert.match(release.asset, new RegExp(release.pattern))
    assert.match(release.sha256, /^[0-9a-f]{64}$/)
    assert.ok(release.size > 0 && commands.length > 0)
    for (const { exe } of commands) {
      assert.doesNotMatch(exe, /(^\/|:|\.\.)/)
      assert.match(exe, /\.exe$/i)
    }
  }
})

const ok = { path: true, login: true, tasks: true, tested: true, enabled: true }
test('empty setup cannot finish, manual mode needs an explicit choice', () => {
  assert.equal(checklist([], true, true).complete, false)
  assert.equal(checklist([ok], true, false).count, 7)
  assert.equal(checklist([ok], true, true).complete, true)
})
test('any pending game, broken path, failed trial or missing environment blocks completion', () => {
  for (const flag of Object.keys(ok)) {
    assert.equal(checklist([ok, { ...ok, [flag]: false }], true, true).complete, false)
  }
  assert.equal(checklist([ok], false, true).complete, false)
})

test('trial after setup changes needs a fresh successful result', () => {
  const mark = { login: true, tasks: true, baseline: 'previous' }
  assert.equal(trialPassed(mark, 'previous', 'succeeded'), false)
  assert.equal(trialPassed(mark, 'next', 'failed'), false)
  assert.equal(trialPassed(mark, 'next', 'succeeded'), true)
  assert.equal(trialPassed({ ...mark, login: false }, 'next', 'succeeded'), false)
})

test('admin games need opt-in and matching Windows registration', () => {
  const schedule = { enabled: true, weekdays: [], time_hhmm: '06:30', allow_elevated: true }
  const wake = { enabled: true, exists: true, current_install: true, wake_to_run: true, run_level: 'HighestAvailable',
    next_run: '2026-12-14T06:29:00', requires_update: false, time: '06:29', days_of_week: [] }
  const config = { schedule, steps: [{ id: '04-genshin', enabled: true }] }
  const health = { games: [{ step: '04-genshin', game: 'genshin', admin: true }], warnings: [], missing: [], diagnostics: [], wake }
  assert.equal(wakeDetails(schedule, wake).matches, true)
  assert.equal(readiness(config, health).count, 1)
  assert.equal(readiness(config, { ...health, missing: [1] }).count, 0)
  assert.equal(wakeDetails({ ...schedule, allow_elevated: false }, wake).mismatch, true)
  wake.run_level = 'LeastPrivilege'
  assert.equal(wakeDetails(schedule, wake).mismatch, true)
  assert.equal(readiness(config, health).count, 0)
})
