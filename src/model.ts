export type Action = 'none' | 'lock' | 'display_off' | 'sleep' | 'shutdown'
export type Trigger = 'manual' | 'schedule' | 'single' | 'resume' | 'unfinished'
export type RunStatus = 'succeeded' | 'warning' | 'failed' | 'timed_out' | 'aborted'
export type Theme = 'system' | 'light' | 'dark'
export type WindowMaterial = 'mica' | 'acrylic' | 'transparent' | 'solid'
export type CloseAction = 'ask' | 'tray' | 'quit'
export type StepStatus = RunStatus | 'running' | 'waiting' | 'disabled'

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
  detached_children: boolean
  group: string
  accent_color: string
  icon: string
  avatar_path: string | null
  setup_game?: string | null
  needs_admin?: boolean
  capture_on_failure: boolean
}

export interface NotificationConfig {
  desktop_enabled: boolean
  webhook_url: string
  webhook_headers: Record<string, string>
  webhook_body_template: string
}

export interface Config {
  steps: Step[]
  schedule: { manual_only: boolean; enabled: boolean; allow_elevated: boolean; recover_launch_failures?: boolean; allow_external_retry?: boolean; time_hhmm: string; weekdays: number[] }
  post_action: { action: Action; countdown_secs: number }
  notification: NotificationConfig
  autostart: boolean
  ui: { theme: Theme; material?: WindowMaterial; transparency?: number; close_action?: CloseAction }
  environment: {
    mute_during_run: boolean
    capture_on_failure: boolean
    screenshot_retention_days: number
    check_resolution: boolean
    expected_width: number
    expected_height: number
    resolution_mismatch_policy: 'warn' | 'abort'
    disable_hdr_during_run: boolean
    disable_bluetooth_during_run: boolean
  }
}

export interface StepRecord {
  id: string
  name: string
  status: RunStatus
  phase: 'pre' | 'main' | 'post'
  exit_code: number | null
  attempts: number
  launch_recovery?: {
    reason: string; initial_status: RunStatus; initial_exit_code: number | null; initial_log_path: string | null
    external_retry?: { ticket: string; state: 'retried' | 'skipped' | 'unavailable' | 'expired' | 'blocked' | 'cancelled' }
  }
  duration_ms: number
  screenshot_path: string | null
  step_log_path: string | null
  error: string | null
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
  error: string | null
}

export interface LogLine {
  seq: number
  time: string
  level: string
  step: string | null
  message: string
}

export interface Snapshot {
  is_elevated: boolean
  requires_admin: boolean
  config: Config
  running: boolean
  stopping: boolean
  current_step: string | null
  countdown: { action: Action; deadline_ms: number } | null
  next_run: string | null
  history: RunRecord[]
  latest_step_runs: Pick<RunRecord, 'id' | 'trigger' | 'started_at' | 'steps'>[]
  logs: LogLine[]
  run_progress: {
    started_at: string
    step_id: string | null
    step_group: string | null
    completed: number
    total: number
  } | null
}

export interface MatrixStep {
  id: string
  name: string
  group: string | null
  accent_color: string | null
  icon: string | null
  avatar_path: string | null
}

export interface MatrixCell {
  step_id: string
  date: string
  status: RunStatus | null
  duration_ms: number | null
  run_id: string | null
  log_path: string | null
  screenshot_path: string | null
  error: string | null
}

export interface MatrixHistory {
  dates: string[]
  steps: MatrixStep[]
  cells: MatrixCell[]
}

export interface WakeTaskStatus {
  current_install: boolean
  exists: boolean
  enabled: boolean
  wake_to_run: boolean
  run_level: 'HighestAvailable' | 'LeastPrivilege' | null
  requires_update: boolean
  time: string | null
  days_of_week: number[]
  next_run: string | null
}

export interface EnvironmentStatus {
  resolution: { width: number; height: number } | null
  muted: boolean | null
  hdr_enabled: boolean | null
  hdr_supported: boolean | null
  wake_task: WakeTaskStatus | null
  errors: string[]
}

export const actionLabel: Record<Action, string> = {
  none: '不执行', lock: '锁屏', display_off: '息屏', sleep: '休眠', shutdown: '关机',
}
export const statusLabel: Record<RunStatus, string> = {
  succeeded: '成功', warning: '有警告', failed: '失败', timed_out: '超时', aborted: '已中止',
}
export const stepStatusLabel: Record<StepStatus, string> = {
  ...statusLabel, running: '运行中', waiting: '待跑', disabled: '已停用',
}
export const triggerLabel: Record<Trigger, string> = {
  manual: '手动', schedule: '定时', single: '单步试跑', resume: '指定步骤续跑', unfinished: '继续未完成',
}

export const defaultGroup = '默认分组'
export const stepColors = ['#0f6cbd', '#15756b', '#6941a5', '#956118', '#355c9b', '#ad4568', '#c74437', '#16824b'] as const

export const taskTemplates = {
  launcher: {
    name: '运行本机程序', group: '通用工具', icon: 'wrench',
    command: 'C:\\Tools\\program.exe', args: [], timeout_minutes: 20,
    accent_color: stepColors[0],
  },
  python: {
    name: '运行 Python 脚本', group: '脚本任务', icon: 'sparkles',
    command: 'python.exe', args: ['-u', 'script.py'], timeout_minutes: 15,
    retry_count: 1, accent_color: stepColors[2],
  },
  powershell: {
    name: 'PowerShell 环境维护', group: '环境维护', icon: 'wrench',
    command: 'powershell.exe', args: ['-NoProfile', '-File', 'C:\\Scripts\\maintenance.ps1'],
    timeout_minutes: 5, accent_color: stepColors[1],
  },
  batch: {
    name: '命令行或批处理任务', group: '通用工具', icon: 'terminal',
    command: 'cmd.exe', args: ['/c', 'C:\\Scripts\\task.cmd'], accent_color: stepColors[3],
  },
} satisfies Record<string, Partial<Step>>

export type Template = keyof typeof taskTemplates

export function newStep(id: string, template?: Template): Step {
  const step: Step = {
    id, name: '', enabled: true, command: '', args: [], working_dir: null,
    timeout_minutes: 10, retry_count: 0, retry_delay_secs: 5,
    pre_command: null, post_command: null, cleanup_processes: [],
    group: defaultGroup, accent_color: stepColors[0], icon: 'terminal', avatar_path: null, capture_on_failure: true,
    detached_children: false,
  }
  if (!template) return step
  const preset: Partial<Step> = taskTemplates[template]
  return { ...step, ...preset, args: [...(preset.args ?? [])] }
}

export function groupSteps<T extends { group: string | null }>(steps: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const step of steps) {
    const name = step.group?.trim() || defaultGroup
    const group = groups.get(name)
    if (group) group.push(step)
    else groups.set(name, [step])
  }
  return groups
}

export function reorderStep<T extends { id: string }>(steps: T[], id: string, anchorId: string, after: boolean): T[] {
  const source = steps.find(step => step.id === id)
  if (!source || id === anchorId) return steps
  const next = steps.filter(step => step.id !== id)
  const anchor = next.findIndex(step => step.id === anchorId)
  if (anchor < 0) return steps
  next.splice(anchor + Number(after), 0, source)
  return next.every((step, index) => step === steps[index]) ? steps : next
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

export function beijingDateKey(date: Date): string {
  return new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
}

export function indexMatrix(cells: readonly MatrixCell[]): Map<string, Map<string, MatrixCell>> {
  const index = new Map<string, Map<string, MatrixCell>>()
  for (const cell of cells) {
    let row = index.get(cell.step_id)
    if (!row) {
      row = new Map()
      index.set(cell.step_id, row)
    }
    row.set(cell.date, cell)
  }
  return index
}

export function summarizeToday(
  steps: readonly Step[], records: readonly Pick<RunRecord, 'id' | 'started_at' | 'steps'>[],
  date: string, activeStepId: string | null,
) {
  const latest = new Map<string, MatrixCell>()
  for (const run of [...records].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))) {
    for (const step of run.steps) {
      if (latest.has(step.id)) continue
      latest.set(step.id, {
        step_id: step.id, date: beijingDateKey(new Date(run.started_at)), status: step.status,
        duration_ms: step.duration_ms, run_id: run.id, log_path: step.step_log_path ?? null,
        screenshot_path: step.screenshot_path ?? null, error: step.error ?? (
          step.status === 'succeeded' ? null : statusLabel[step.status] +
            (step.exit_code === null ? '' : ` · 退出码 ${step.exit_code}`)
        ),
      })
    }
  }
  const counts = { success: 0, warning: 0, failure: 0, waiting: 0, running: 0, skipped: 0, aborted: 0 }
  let resumeId: string | null = null
  const rows = steps.map(step => {
    const last = latest.get(step.id)
    const today = last?.date === date ? last : undefined
    const status: StepStatus = step.id === activeStepId ? 'running'
      : !step.enabled ? 'disabled' : today?.status ?? 'waiting'
    if (step.enabled && today?.status !== 'succeeded') resumeId ??= step.id
    if (status === 'succeeded') counts.success++
    else if (status === 'failed' || status === 'timed_out') counts.failure++
    else if (status === 'disabled') counts.skipped++
    else counts[status]++
    return { step, status, today, last }
  })
  return { counts, resumeId, rows }
}

export type LogSource = 'system' | 'step' | 'environment'
export function logSource(line: LogLine): LogSource {
  if (!line.step && /^(环境检查|主屏分辨率|无法读取主屏|系统静音|启用系统静音|跳过(?:静音| HDR|蓝牙)|未发现已开启|(?:已关闭|关闭|已恢复|恢复)(?:HDR|蓝牙|系统静音)|清理过期截图)/.test(line.message)) return 'environment'
  return line.step ? 'step' : 'system'
}
