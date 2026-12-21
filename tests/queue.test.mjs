import assert from 'node:assert/strict'
import test from 'node:test'
import { newStep, summarizeToday } from '../src/model.ts'
import { batchKey, batchRows, groupOf, issue, queueView, timecode } from '../src/queue.ts'

const steps = ['启动', '账号 A', '脚本', '账号 B', '收尾', '归档', '检查'].map((name, i) => ({
  ...newStep(String(i)), name, group: i === 1 || i === 3 ? '游戏' : ' ', enabled: i !== 5,
}))
const records = [{
  id: 'run', started_at: '2026-12-18T20:00:00Z',
  steps: ['succeeded', 'warning', 'timed_out', 'failed', 'aborted', 'failed'].map((status, i) =>
    ({ id: String(i), status, duration_ms: 1000, exit_code: i === 1 ? 0 : 1 })),
}]
const { rows } = summarizeToday(steps, records, '2026-12-19', null)

test('status filters preserve the chain order and the resume boundary', () => {
  const view = queueView(rows, '异常', '', '')
  assert.deepEqual(view.visible.map(item => item.index), [1, 2, 3, 4])
  assert.deepEqual(view.counts, { 全部任务: 7, 未完成: 5, 异常: 4 })
  assert.equal(view.end, 6)
  assert.equal(view.enabled, 6)
  assert.ok(issue('timed_out') && issue('warning') && !issue('disabled'))
  assert.equal(queueView(rows.slice(0, 6), '全部任务', '', '').end, 4)
})

test('search and group affect visible rows only, preserving full-chain counts', () => {
  const all = queueView(rows, '未完成', '', '')
  const matches = queueView(rows, '未完成', ' 账号 b ', '游戏')
  assert.deepEqual(matches.visible.map(item => item.index), [3])
  assert.deepEqual(matches.counts, all.counts)
  assert.deepEqual(matches.groups, ['默认分组', '游戏'])
  assert.equal(groupOf(rows[0]), '默认分组')
  assert.deepEqual(queueView(rows, '全部任务', '不存在', '').visible, [])
  assert.deepEqual(queueView(rows, '异常', '游戏', '').visible.map(item => item.index), [1, 3])
  assert.deepEqual(queueView(rows, '未完成', '', '').visible.map(item => item.index), [1, 2, 3, 4, 6])
})

test('a single trial of a disabled step does not change the enabled list or mark an old warning successful', () => {
  const trial = summarizeToday(steps, records, '2026-12-19', '5')
  const view = queueView(trial.rows, '未完成', '', '')
  assert.equal(trial.rows[5].status, 'running')
  assert.deepEqual(view.visible.map(item => item.index), [1, 2, 3, 4, 6])
  assert.equal(queueView([], '全部任务', '', '').end, -1)
  assert.equal(queueView(rows.slice(5, 6), '全部任务', '', '').end, -1)
})

test('elapsed time labels preserve milliseconds below a second and do not wrap at 24 hours', () => {
  assert.deepEqual([0, 540, 1000, 61_000, 3_601_000, 86_400_000].map(timecode),
    ['0 毫秒', '540 毫秒', '00:01', '01:01', '01:00:01', '24:00:00'])
})

test('an in-progress retry remains in the issue filter until a fresh result is available', () => {
  const retry = summarizeToday(steps, records, '2026-12-19', '1')
  const view = queueView(retry.rows, '异常', '', '')
  assert.deepEqual(view.visible.map(item => item.index), [1, 2, 3, 4])
  assert.equal(view.visible[0].row.status, 'running')
  const resolved = summarizeToday(steps, [{
    id: 'new', started_at: '2026-12-19T04:00:00Z',
    steps: [{ id: '1', status: 'succeeded', duration_ms: 1200, exit_code: 0 }],
  }, ...records], '2026-12-19', null)
  assert.deepEqual(queueView(resolved.rows, '异常', '', '').visible.map(item => item.index), [2, 3, 4])
})

test('review includes hidden warnings and unrecorded steps, skips disabled steps and preserves resume index', () => {
  const indexes = (trigger, start) => batchRows(rows, trigger, start).map(item => item.index)
  assert.deepEqual(indexes('unfinished'), [1, 2, 3, 4, 6])
  assert.deepEqual(indexes('manual'), [0, 1, 2, 3, 4, 6])
  assert.deepEqual(indexes('resume', '3'), [3, 4, 6])
  assert.deepEqual(indexes('resume', '5'), [6])
  assert.deepEqual(indexes('resume', 'gone'), [])
  const view = queueView(rows, '异常', '账号 B', '')
  assert.deepEqual(view.issues.map(item => item.index), [1, 2, 3, 4])
  assert.deepEqual(view.visible.map(item => item.index), [3])
})

test('review cannot silently cross midnight or accept a changed selection, command or post-action', () => {
  const post = { action: 'none', countdown_secs: 30 }
  const key = (items = rows, action = 'none', day = '2026-12-19') =>
    batchKey(batchRows(items, 'unfinished'), { ...post, action }, day)
  assert.equal(key(), key(structuredClone(rows)))
  assert.notEqual(key(), key(rows, 'lock'))
  assert.notEqual(key(), key(rows, 'none', '2026-12-20'))
  assert.notEqual(key(), key(rows.slice(1)))
  const edited = structuredClone(rows)
  edited[1].step.command = 'another.exe'
  assert.notEqual(key(), key(edited))
  edited[1] = { ...rows[1], today: { status: 'succeeded' } }
  assert.notEqual(key(), key(edited))
})
