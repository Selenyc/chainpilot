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
  trials: string[]
  admin_steps: string[]
  can_elevate: boolean
  missing: number[]
  items: GuideItem[]
  diagnostics: SetupDiagnostic[]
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
  release: { size: number; tag: string; repo: string }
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

export interface DashboardHealth extends Pick<GuideReport, 'missing' | 'diagnostics'> {
  warnings: string[]
  wake: WakeTaskStatus | null
  can_elevate?: boolean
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
  const permitted = (!schedule.allow_elevated || health.can_elevate !== false) && (!(games.some(g => g.admin) || steps.some(s => s.enabled && s.needs_admin)) || (schedule.allow_elevated && matches && wake?.run_level === 'HighestAvailable'))
  const count = matches && permitted ? new Set(games.filter(g => !blocked.has(g.step)).map(g => g.game)).size : 0
  const timer = !schedule.enabled ? '已关闭' : !permitted ? '需管理员唤醒' : matches ? '已登记' : '仅应用内定时'
  return { count, timer, problems: [...problems] }
}

export function nextAction(config: Config, admin: boolean, health: DashboardHealth | null) {
  const { schedule, steps } = config
  if (!steps.some(s => s.enabled)) return { page: 0, text: '选一个游戏，跟着提示试跑一次。', button: '开始设置' }
  if (!health) return { page: 0, text: '还没检查完游戏和时间。', button: '打开指引' }
  const broken = steps.find((s, i) => s.enabled && health.missing.includes(i + 1))
  if (broken) return { page: 0, step: broken.id, text: '找不到「' + broken.name + '」的文件。', button: '重新查找' }
  if (schedule.enabled && (admin || schedule.allow_elevated) && health.can_elevate === false)
    return { page: 1, text: '此 Windows 账户不能自动以管理员身份运行。', button: '更改运行方式' }
  if (schedule.enabled && (admin || schedule.allow_elevated || health.wake?.exists) &&
    ((admin && !schedule.allow_elevated) || !wakeDetails(schedule, health.wake).matches)) {
    return { page: 1, text: '到点可能不会自动运行。已保留你的时间和游戏。', button: '修复自动运行' }
  }
  const failed = health.diagnostics.find(d => steps[d.step - 1]?.enabled)
  if (failed) {
    const permission = ['requires_elevation', 'access_denied', 'consent_cancelled'].includes(failed.reason)
    return { page: 0, step: steps[failed.step - 1]!.id, text: steps[failed.step - 1]!.name +
      (permission ? ' 上次遇到权限问题。' : ' 上次没顺利完成。'), button: '处理并试跑' }
  }
  if (!schedule.enabled && !schedule.manual_only) return { page: 1, text: '想让ChainPilot每天自己跑吗？', button: '选择运行方式' }
  if (schedule.enabled && !wakeDetails(schedule, health.wake).matches)
    return { page: 1, text: '目前要保持ChainPilot打开，才能到点运行。', button: '设置自动启动' }
  return { page: 2, text: schedule.enabled ? '已设置自动运行 · 北京时间 ' + schedule.time_hhmm : '已设置为手动运行', button: '查看或修改' }
}

export function autoPlan(saved: Config['schedule'], time: string, days: number[], admin: boolean) {
  return { ...saved, manual_only: false, enabled: true, time_hhmm: time,
    weekdays: [...days].sort(), allow_elevated: admin || saved.allow_elevated }
}

export function useDetected(config: Config, item: GuideItem, oldId?: string): Config {
  if (!oldId) return addDetected(config, item)
  const old = config.steps.find(s => s.id === oldId)
  const step = item.step
  if (!old?.setup_game || !step || old.id !== step.id || old.pre_command || old.post_command ||
    old.cleanup_processes.length || JSON.stringify(old.args) !== JSON.stringify(step.args) ||
    config.steps.some(s => s !== old && s.command.toLowerCase() === step.command.toLowerCase())) return config
  return { ...config, steps: config.steps.map(s => s !== old ? s : { ...s, command: step.command,
    working_dir: step.working_dir, setup_game: step.setup_game, enabled: false }) }
}
