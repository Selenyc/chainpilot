import type { Config, Step, WakeTaskStatus } from './model.ts'

export const guideLabels = {
  missing_game: '未找到游戏', missing_tool: '缺少助手', choose_game: '多个游戏目录', choose_tool: '多个助手目录',
  pending: '待确认', enabled: '已启用', broken: '路径失效', existing: '已有手工步骤', available: '可添加', skipped: '跳过',
} as const

export interface SetupDiagnostic {
  step: number
  started_at: string
  reason: string
  exit_code: number | null
  hint: string
}

export interface GuideReport {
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
}

export function wakeDetails(schedule: Config['schedule'], wake: WakeTaskStatus | null) {
  const { time_hhmm, weekdays } = schedule
  if (!time_hhmm) return { time: '', mismatch: !!wake?.exists, matches: false }
  const [hours = 0, minutes = 0] = time_hhmm.split(':').map(Number)
  const start = (hours * 60 + minutes + 1439) % 1440
  const time = [Math.floor(start / 60), start % 60].map(n => String(n).padStart(2, '0')).join(':')
  const days = [...new Set(weekdays.map(d => time_hhmm === '00:00' ? (d === 1 ? 7 : d - 1) : d))].sort()
  const mismatch = !!wake?.exists && (wake.requires_update || !wake.current_install || wake.time !== time ||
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

export function activateDetected(config: Config, item: GuideItem): Config {
  const candidate = item.step
  const old = config.steps.find(step => step.id === candidate?.id)
  if (item.interactive_only || item.state !== 'pending' || !old || !candidate || old.enabled || old.command !== candidate.command ||
      old.setup_game !== candidate.setup_game || old.working_dir !== candidate.working_dir || JSON.stringify(old.args) !== JSON.stringify(candidate.args) ||
      old.pre_command || old.post_command || old.cleanup_processes.length) {
    throw new Error('步骤已修改，请到任务链检查命令后手动启用。')
  }
  return { ...config, steps: config.steps.map(s => s === old ? { ...old, enabled: true } : s) }
}
