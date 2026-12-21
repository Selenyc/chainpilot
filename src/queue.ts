import { defaultGroup } from './model.ts'
import type { Config, StepStatus, Trigger, summarizeToday } from './model.ts'

export type TaskRow = ReturnType<typeof summarizeToday>['rows'][number]
export const scopes = ['全部任务', '未完成', '异常'] as const
export type Scope = typeof scopes[number]

export function issue(status: StepStatus) {
  return status === 'warning' || status === 'failed' || status === 'timed_out' || status === 'aborted'
}

export function groupOf(row: TaskRow) {
  return row.step.group.trim() || defaultGroup
}

export type Batch = Exclude<Trigger, 'schedule' | 'single'>
type IndexedRow = { row: TaskRow; index: number }
const incomplete = (row: TaskRow) => row.step.enabled && row.today?.status !== 'succeeded'

// Mirrors Engine::selected. A filter changes visibility only, never the command.
export function batchRows(rows: TaskRow[], trigger: Batch, stepId?: string) {
  const start = trigger === 'resume' ? rows.findIndex(row => row.step.id === stepId) : 0
  if (start < 0) return []
  return rows.flatMap((row, index) =>
    index >= start && (trigger === 'unfinished' ? incomplete(row) : row.step.enabled) ? [{ row, index }] : [])
}

// Compare the actual selection, order, commands and post-action again before dispatch.
export function batchKey(items: IndexedRow[], post: Config['post_action'], day: string) {
  return JSON.stringify([day, post, items.map(({ row, index }) => [index, row.step, row.today?.status])])
}

// Keep the original chain index even when groups are interleaved or results are filtered.
export function queueView(rows: TaskRow[], scope: Scope, query: string, group: string) {
  const keyword = query.trim().toLowerCase()
  const counts = { 全部任务: rows.length, 未完成: 0, 异常: 0 }
  const groups = new Set<string>()
  let enabled = 0
  let end = -1
  const visible: IndexedRow[] = []
  const issues: IndexedRow[] = []
  for (const [index, row] of rows.entries()) {
    const name = groupOf(row)
    groups.add(name)
    if (row.step.enabled) {
      enabled++
      end = index
    }
    const unfinished = incomplete(row)
    // Retrying an issue must not remove the row until the new result is recorded.
    const abnormal = issue(row.status) ||
      (row.status === 'running' && row.step.enabled && issue(row.today?.status ?? 'waiting'))
    if (unfinished) counts.未完成++
    if (abnormal) {
      counts.异常++
      issues.push({ row, index })
    }
    if (scope === '未完成' && !unfinished || scope === '异常' && !abnormal) continue
    if (group && group !== name) continue
    if (keyword && !(row.step.name + ' ' + name).toLowerCase().includes(keyword)) continue
    visible.push({ row, index })
  }
  return { visible, issues, counts, groups: [...groups], enabled, end }
}

export function timecode(ms: number) {
  if (ms < 1000) return ms + ' 毫秒'
  const seconds = Math.floor(ms / 1000)
  const units = [Math.floor(seconds / 60) % 60, seconds % 60]
  if (seconds >= 3600) units.unshift(Math.floor(seconds / 3600))
  return units.map(n => String(n).padStart(2, '0')).join(':')
}
