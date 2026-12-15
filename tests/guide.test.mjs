import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { guideProgress, needsRestart, addDetected, readiness, wakeDetails } from '../src/guide-model.ts'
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

test('guide starts at the first incomplete step and ignores disabled paths', () => {
  const config = { schedule: { enabled: false, time_hhmm: '', weekdays: [] }, steps: [] }
  const check = missing => guideProgress(config, missing, false, null).initial
  assert.equal(check([]), 0)
  config.steps.push({ enabled: true }, { enabled: false })
  assert.equal(check(undefined), 0)
  assert.equal(check([1]), 0)
  assert.equal(check([2]), 1)
  config.schedule.manual_only = true
  assert.equal(check([2]), 2)
  assert.equal(guideProgress(config, [], true, null).initial, 2)
  config.schedule.enabled = true
  config.schedule.time_hhmm = '05:01'
  assert.equal(check([]), 2)
  assert.equal(guideProgress(config, [], true, null).initial, 1)
})

test('only ordinary windows running an admin chain prompt for restart', () => {
  for (const trigger of ['manual', 'unfinished', 'resume']) {
    assert.equal(needsRestart(false, true, trigger), true)
    assert.equal(needsRestart(true, true, trigger), false)
    assert.equal(needsRestart(false, false, trigger), false)
  }
  assert.equal(needsRestart(false, true, 'single'), false)
})

test('admin games need opt-in and matching Windows registration', () => {
  const schedule = { enabled: true, weekdays: [], time_hhmm: '06:30', allow_elevated: true }
  const wake = { enabled: true, exists: true, current_install: true, wake_to_run: true, run_level: 'HighestAvailable',
    next_run: '2026-12-14T06:29:00', requires_update: false, time: '06:29', days_of_week: [] }
  const config = { schedule, steps: [{ id: '04-genshin', enabled: true }] }
  const health = { games: [{ step: '04-genshin', game: 'genshin', admin: true }], warnings: [], missing: [], diagnostics: [], wake }
  assert.equal(wakeDetails(schedule, wake).matches, true)
  assert.equal(guideProgress(config, [], true, wake).initial, 2)
  assert.equal(guideProgress(config, [], true, { ...wake, enabled: false }).initial, 1)
  assert.equal(guideProgress(config, [], true, null).initial, 1)
  assert.equal(readiness(config, health).count, 1)
  assert.equal(readiness(config, { ...health, missing: [1] }).count, 0)
  assert.equal(wakeDetails({ ...schedule, allow_elevated: false }, wake).mismatch, true)
  wake.run_level = 'LeastPrivilege'
  assert.equal(wakeDetails(schedule, wake).mismatch, true)
  assert.equal(readiness(config, health).count, 0)
})
