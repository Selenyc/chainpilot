import type { Config, Step, WakeTaskStatus } from './model.ts'

export const guideLabels = {
  missing_game: '未找到游戏', missing_tool: '缺少助手', choose_game: '多个游戏目录', choose_tool: '多个助手目录',
  pending: '待确认', enabled: '已启用', broken: '路径失效', existing: '已添加', available: '可添加', skipped: '跳过',
} as const

export interface SetupDiagnostic {
  step: number
  started_at: string
  reason: string
  exit_code: number | null
  hint: string
}

export interface GuideReport {
  missing: number[]
  items: GuideItem[]
  diagnostics: SetupDiagnostic[]
  warnings: string[]
}

export interface GuideItem {
  id: string
  name: string
  tool: string
  games: string[]
  tools: string[]
  step: Step | null
  state: keyof typeof guideLabels
  hint: string
  interactive_only: boolean
  requires_admin: boolean
  step_ids: string[]
}

export const elevationLabel = '允许管理员权限无人值守运行（需提权游戏必填）'
export const elevationRisk = '原神、星铁、鸣潮、异环、崩坏3 需要此权限。登记后，整条链的程序、脚本、前后置命令和清理操作都可能以管理员身份执行，不会逐次询问。只用可信配置和私有目录。关闭后请重新登记普通权限或移除旧任务。'

export function wakeLevel(wake: WakeTaskStatus | null) {
  if (!wake) return '读取失败'
  if (!wake.exists) return '未登记'
  return wake.run_level === 'HighestAvailable' ? '最高可用权限' : wake.run_level === 'LeastPrivilege' ? '普通权限' : '未知'
}

export function wakeDetails(schedule: Config['schedule'], wake: WakeTaskStatus | null) {
  const { time_hhmm, weekdays } = schedule
  if (!time_hhmm) return { time: '', mismatch: !!wake?.exists, matches: false }
  const [hours = 0, minutes = 0] = time_hhmm.split(':').map(Number)
  const start = (hours * 60 + minutes + 1439) % 1440
  const time = [Math.floor(start / 60), start % 60].map(n => String(n).padStart(2, '0')).join(':')
  const days = [...new Set(weekdays.map(d => time_hhmm === '00:00' ? (d === 1 ? 7 : d - 1) : d))].sort()
  const mismatch = !!wake?.exists && (wake.requires_update || !wake.current_install ||
    wake.run_level !== (schedule.allow_elevated ? 'HighestAvailable' : 'LeastPrivilege') || wake.time !== time ||
    [...wake.days_of_week].sort().join() !== days.join())
  const matches = !!(schedule.enabled && wake?.exists && wake.enabled && wake.wake_to_run && wake.next_run && !mismatch)
  return { time, mismatch, matches }
}

export function addDetected(config: Config, item: GuideItem): Config {
  if (item.state !== 'available' || !item.step || item.games.length !== 1 || item.tools.length !== 1) return config
  const step = item.step
  if (config.steps.some(s => s.id === step.id || s.command.toLowerCase() === step.command.toLowerCase())) return config
  return { ...config, steps: [...config.steps, { ...step, enabled: false }] }
}

export function guideProgress(config: Config, missing: number[] | undefined, admin: boolean, wake: WakeTaskStatus | null) {
  const { steps, schedule } = config
  const enabled = steps.filter(s => s.enabled)
  const broken = steps.filter((s, i) => s.enabled && missing?.includes(i + 1))
  const pathsReady = !!missing && enabled.length > 0 && !broken.length
  const { matches, mismatch, time } = wakeDetails(schedule, wake)
  const modeReady = schedule.enabled ? !admin || (schedule.allow_elevated && matches) : !!schedule.manual_only
  const initial = !pathsReady ? 0 : !modeReady ? 1 : 2
  return { enabled, broken, pathsReady, modeReady, initial, matches, mismatch, time }
}

export function needsRestart(elevated: boolean, admin: boolean, trigger: string) {
  return !elevated && admin && trigger !== 'single'
}

export interface DashboardHealth extends Pick<GuideReport, 'missing' | 'diagnostics' | 'warnings'> {
  wake: WakeTaskStatus | null
  games: { step: string; game: string; admin: boolean }[]
}

export function readiness(config: Config, health: DashboardHealth) {
  const { schedule, steps } = config
  const { wake, games, missing, diagnostics } = health
  const { matches, mismatch } = wakeDetails(schedule, wake)
  const problems = new Set(health.warnings)
  if (!wake) problems.add('无法读取 Windows 计划任务，请在设置里重新检查。')
  else if (mismatch && wake.run_level === (schedule.allow_elevated ? 'HighestAvailable' : 'LeastPrivilege')) problems.add('Windows 唤醒与设置不符，请重新登记。')
  else if (schedule.enabled && wake.exists && !matches && !mismatch) problems.add('Windows 唤醒不可用，请检查任务是否已启用。')
  const blocked = new Set<string>()
  for (const [index, step] of steps.entries()) {
    if (!step.enabled) continue
    const diagnostic = diagnostics.find(d => d.step === index + 1)
    if (missing.includes(index + 1) || diagnostic) {
      blocked.add(step.id)
      problems.add(step.name + ' · ' + (missing.includes(index + 1) ? '检查程序或脚本路径' : diagnostic?.hint))
    }
  }
  const permitted = !games.some(g => g.admin) || (schedule.allow_elevated && matches && wake?.run_level === 'HighestAvailable')
  const count = matches && permitted ? new Set(games.filter(g => !blocked.has(g.step)).map(g => g.game)).size : 0
  const timer = !schedule.enabled ? '已关闭' : !permitted ? '需管理员唤醒' : matches ? '已登记' : '仅应用内定时'
  return { count, timer, problems: [...problems] }
}
