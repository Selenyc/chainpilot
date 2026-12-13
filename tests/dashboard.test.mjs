import assert from 'node:assert/strict'
import { test } from 'node:test'
import { groupSteps, indexMatrix, beijingDateKey, logSource, newStep, reorderStep, summarizeToday } from '../src/model.ts'

test('builds four independent task templates without preset process cleanup', () => {
  const launcher = newStep('launcher-1', 'launcher')
  assert.equal(launcher.id, 'launcher-1')
  assert.equal(launcher.timeout_minutes, 20)
  assert.equal(launcher.capture_on_failure, true)
  assert.deepEqual(launcher.cleanup_processes, [])
  launcher.cleanup_processes.push('Other.exe')
  assert.deepEqual(newStep('launcher-2', 'launcher').cleanup_processes, [])

  const python = newStep('python-1', 'python')
  assert.deepEqual([python.command, python.args, python.timeout_minutes, python.retry_count, python.capture_on_failure],
    ['python.exe', ['-u', 'script.py'], 15, 1, true])
  python.args.push('extra')
  assert.deepEqual(newStep('python-2', 'python').args, ['-u', 'script.py'])

  const shell = newStep('shell-1', 'powershell')
  assert.equal(shell.command, 'powershell.exe')
  assert.deepEqual(shell.args.slice(0, 2), ['-NoProfile', '-File'])
  assert.equal(shell.timeout_minutes, 5)
  const batch = newStep('batch-1', 'batch')
  assert.equal(batch.command, 'cmd.exe')
  assert.equal(batch.args[0], '/c')
  assert.equal(newStep('blank').command, '')
})

test('groups by first appearance and preserves order within each group', () => {
  const input = [
    { id: 'a', group: '游戏日常' }, { id: 'b', group: ' ' },
    { id: 'c', group: '环境维护' }, { id: 'd', group: '游戏日常' }, { id: 'e', group: null },
  ]
  assert.deepEqual([...groupSteps(input)].map(([group, steps]) => [group, steps.map(step => step.id)]), [
    ['游戏日常', ['a', 'd']], ['默认分组', ['b', 'e']], ['环境维护', ['c']],
  ])
})

test('reorders against the chosen drop edge without changing the other steps', () => {
  const input = ['a', 'b', 'c', 'd'].map(id => ({ id }))
  assert.deepEqual(reorderStep(input, 'a', 'c', true).map(step => step.id), ['b', 'c', 'a', 'd'])
  assert.deepEqual(reorderStep(input, 'd', 'b', false).map(step => step.id), ['a', 'd', 'b', 'c'])
  assert.equal(reorderStep(input, 'a', 'b', false), input)
  assert.equal(reorderStep(input, 'c', 'c', true), input)
  assert.equal(reorderStep(input, 'missing', 'b', false), input)
  assert.equal(reorderStep(input, 'a', 'missing', false), input)
  assert.deepEqual(input.map(step => step.id), ['a', 'b', 'c', 'd'])
})

const runAt = (hour, steps, day = 10) => ({
  id: `run-${day}-${hour}`, started_at: new Date(Date.UTC(2026, 11, day, hour - 8)).toISOString(), steps,
})
const result = (id, status, detail = {}) => ({ id, status, duration_ms: 250, exit_code: null, ...detail })

test('summarizes the latest Beijing-day results and resumes the first enabled incomplete step', () => {
  const steps = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(id => ({ ...newStep(id), enabled: id !== 'b' }))
  const previousDay = runAt(23, [result('f', 'succeeded')], 9)
  const failed = runAt(7, [result('a', 'failed'), result('b', 'succeeded')])
  const latest = runAt(8, [
    result('a', 'succeeded'), result('c', 'timed_out', { screenshot_path: 'shot.png', step_log_path: 'step.log' }),
    result('d', 'aborted'), result('removed', 'failed'),
  ])
  const { counts, resumeId, rows } = summarizeToday(steps, [failed, previousDay, latest], '2026-12-10', 'e')
  assert.deepEqual(counts, { success: 1, warning: 0, failure: 1, waiting: 2, running: 1, skipped: 1, aborted: 1 })
  assert.equal(resumeId, 'c')
  assert.deepEqual(rows.map(row => row.status), ['succeeded', 'disabled', 'timed_out', 'aborted', 'running', 'waiting', 'waiting'])
  assert.equal(rows[2].today.screenshot_path, 'shot.png')
  assert.equal(rows[2].today.log_path, 'step.log')
  assert.equal(rows[5].last.date, '2026-12-09')
  assert.equal(rows[5].today, undefined)
  assert.equal(summarizeToday(steps.slice(0, 2), [latest], '2026-12-10', null).resumeId, null)
  assert.equal(beijingDateKey(new Date('2026-01-03T15:59:59Z')), '2026-01-03')
  assert.equal(beijingDateKey(new Date('2026-01-03T16:00:00Z')), '2026-01-04')
})

test('indexes fourteen dates independently by step ID and retains empty and archived cells', () => {
  const dates = Array.from({ length: 14 }, (_, index) => beijingDateKey(new Date(2026, 11, index + 1)))
  const cells = ['active', 'archived:1'].flatMap(step_id => dates.map((date, index) => ({
    step_id, date, status: index === 2 ? 'succeeded' : null,
    duration_ms: index === 2 ? 8 : null, run_id: null, log_path: null, screenshot_path: null, error: null,
  })))
  const index = indexMatrix(cells)
  assert.equal(index.get('active').size, 14)
  assert.equal(index.get('archived:1').get(dates[2]), cells[16])
  assert.equal(index.get('active').get(dates[2]), cells[2])
  assert.equal(index.get('active').get(dates[13]).status, null)
  assert.equal(index.get('removed'), undefined)
})

test('distinguishes guard events from task output and regular system messages', () => {
  assert.equal(logSource({ step: null, message: '已恢复蓝牙' }), 'environment')
  assert.equal(logSource({ step: null, message: '主屏分辨率为 800×600，预期 1920×1080' }), 'environment')
  assert.equal(logSource({ step: null, message: '启动任务链，共 1 步' }), 'system')
  assert.equal(logSource({ step: '游戏日常', message: '已恢复蓝牙', level: 'stdout' }), 'step')
})

test('zero exit with warnings stays visible and unfinished', () => {
  const run = runAt(8, [result('a', 'warning', { exit_code: 0, error: '未领取' })])
  const summary = summarizeToday([{ id: 'a', enabled: true }], [run], '2026-12-10', null)
  assert.equal(summary.counts.warning, 1)
  assert.equal(summary.counts.success, 0)
  assert.equal(summary.resumeId, 'a')
  assert.equal(summary.rows[0].today.error, '未领取')
})
