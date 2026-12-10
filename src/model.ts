export type Action = 'none' | 'lock' | 'display_off' | 'sleep' | 'shutdown'
export type Trigger = 'manual' | 'schedule' | 'single' | 'resume'
export type RunStatus = 'succeeded' | 'failed' | 'timed_out' | 'aborted'

export interface Step {
  id: string
  name: string
  enabled: boolean
  command: string
  args: string[]
  working_dir: string | null
  timeout_minutes: number
  retry_count: number
  retry_delay_secs: number
  pre_command: string | null
  post_command: string | null
  cleanup_processes: string[]
}

export interface NotificationConfig {
  desktop_enabled: boolean
  webhook_url: string
  webhook_headers: Record<string, string>
  webhook_body_template: string
}

export interface Config {
  steps: Step[]
  schedule: { enabled: boolean; time_hhmm: string; weekdays: number[] }
  post_action: { action: Action; countdown_secs: number }
  notification: NotificationConfig
  autostart: boolean
}

interface StepRecord {
  id: string
  name: string
  status: RunStatus
  phase: 'pre' | 'main' | 'post'
  exit_code: number | null
  attempts: number
  duration_ms: number
}

export interface RunRecord {
  id: string
  trigger: Trigger
  started_at: string
  duration_ms: number
  status: RunStatus
  succeeded: number
  failed: number
  log_file: string
  steps: StepRecord[]
}

export interface LogLine {
  seq: number
  time: string
  level: string
  step: string | null
  message: string
}

export interface Snapshot {
  config: Config
  running: boolean
  stopping: boolean
  current_step: string | null
  countdown: { action: Action; deadline_ms: number } | null
  next_run: string | null
  history: RunRecord[]
  logs: LogLine[]
}

export const actionLabel: Record<Action, string> = {
  none: '不执行', lock: '锁屏', display_off: '息屏', sleep: '休眠', shutdown: '关机',
}
export const statusLabel: Record<RunStatus, string> = {
  succeeded: '成功', failed: '失败', timed_out: '超时', aborted: '已中止',
}
export const triggerLabel: Record<Trigger, string> = {
  manual: '手动', schedule: '定时', single: '单步试跑', resume: '指定步骤续跑',
}

export function moveStep(steps: Step[], id: string, offset: -1 | 1): Step[] {
  const index = steps.findIndex(step => step.id === id)
  const target = index + offset
  if (index < 0 || target < 0 || target >= steps.length) return steps
  const next = steps.slice()
  const step = next.splice(index, 1)[0]!
  next.splice(target, 0, step)
  return next
}

export function mergeLogs(existing: LogLine[], incoming: LogLine[], clearedThrough: number): LogLine[] {
  const bySequence = new Map<number, LogLine>()
  for (const list of [existing, incoming]) {
    for (const line of list) {
      if (line.seq > clearedThrough) bySequence.set(line.seq, line)
    }
  }
  return [...bySequence.values()].sort((a, b) => a.seq - b.seq).slice(-1000)
}

export function parseArgs(text: string): string[] {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error('参数须为有效的 JSON 字符串数组') }
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error('参数须为有效的 JSON 字符串数组')
  }
  return value
}

export function parseHeaders(text: string): Record<string, string> {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error('请求头须为有效的 JSON 对象') }
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.values(value).some(item => typeof item !== 'string')) {
    throw new Error('请求头须为 JSON 对象，且每个值都是字符串')
  }
  return value as Record<string, string>
}

export function duration(ms: number): string {
  if (ms < 1000) return ms + ' 毫秒'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return (ms / 1000).toFixed(1) + ' 秒'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + ' 分 ' + seconds % 60 + ' 秒'
  return Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分'
}
