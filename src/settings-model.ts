import { parseHeaders } from './model.ts'
import type { Config } from './model.ts'

export type SettingsConfig = Omit<Config, 'steps' | 'ui'>
export type SaveStatus = { phase: 'idle' | 'pending' | 'saved' | 'invalid' | 'failed'; message: string }

function settingsOnly({ autostart, schedule, environment, post_action, notification }: SettingsConfig): SettingsConfig {
  return { autostart, schedule, environment, post_action, notification }
}

export function settingsDraft(config: SettingsConfig) {
  const { notification, ...settings } = settingsOnly(config)
  return { ...settings, notification: {
    ...notification, webhook_headers: JSON.stringify(notification.webhook_headers, null, 2),
  } }
}
type Draft = ReturnType<typeof settingsDraft>

// Incomplete input stays in the editor. Independent changes can still be saved.
function prepare(draft: Draft, saved: SettingsConfig) {
  const errors: string[] = []
  const environment = { ...draft.environment }
  const post_action = { ...draft.post_action }
  const schedule = { ...draft.schedule }
  const inRange = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max
  for (const key of ['expected_width', 'expected_height', 'screenshot_retention_days'] as const) {
    const days = key === 'screenshot_retention_days'
    if (!inRange(environment[key], days ? 0 : 1, 4294967295)) {
      environment[key] = saved.environment[key]
      errors.push(days ? '截图保留天数须为非负整数' : '期望宽度和高度须为正整数')
    }
  }
  if (!inRange(post_action.countdown_secs, 5, 3600)) {
    post_action.countdown_secs = saved.post_action.countdown_secs
    errors.push('收尾倒计时须为 5 至 3600 之间的整数')
  }
  if ((schedule.enabled || schedule.time_hhmm) && !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time_hhmm)) {
    schedule.enabled = saved.schedule.enabled
    schedule.manual_only = saved.schedule.manual_only
    schedule.time_hhmm = saved.schedule.time_hhmm
    errors.push('请填写有效的运行时间')
  }

  let notification = { ...saved.notification, desktop_enabled: draft.notification.desktop_enabled }
  try {
    const url = draft.notification.webhook_url.trim()
    if (url) {
      const parsed = URL.canParse(url) && new URL(url)
      if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error('Webhook 须使用不含登录信息的 HTTP 或 HTTPS URL')
      }
    }
    notification = { ...draft.notification, webhook_headers: parseHeaders(draft.notification.webhook_headers) }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }
  const settings = { autostart: draft.autostart, schedule, environment, post_action, notification }
  return { settings, problem: [...new Set(errors)].join('，') }
}

export function createSettingsSaver(initial: SettingsConfig, write: (settings: SettingsConfig) => Promise<void>,
  report: (status: SaveStatus) => void) {
  let saved = settingsOnly(initial)
  let draft = settingsDraft(initial)
  let timer: ReturnType<typeof setTimeout> | undefined
  let writing: Promise<void> | undefined
  let dirty = false
  let problem = ''

  async function flush() {
    clearTimeout(timer)
    timer = undefined
    while (writing) await writing
    if (!dirty || timer !== undefined) return problem
    dirty = false
    const next = prepare(draft, saved)
    problem = next.problem
    let failed = false
    if (JSON.stringify(next.settings) !== JSON.stringify(saved)) {
      writing = write(next.settings).then(() => { saved = next.settings }, error => {
        failed = true
        problem = (error instanceof Error ? error.message : String(error)) || '设置写入失败'
      }).finally(() => { writing = undefined })
      await writing
    }
    // A newer edit owns the status and its own debounce timer.
    if (!dirty) report(problem
      ? { phase: failed ? 'failed' : 'invalid', message: problem }
      : { phase: 'saved', message: '已自动保存' })
    return problem
  }

  function change(next: Draft, defer = false) {
    draft = next
    dirty = true
    clearTimeout(timer)
    report({ phase: 'pending', message: '正在保存…' })
    if (defer) timer = setTimeout(flush, 400)
    else void flush()
  }

  async function finish() {
    do { await flush() } while (dirty || writing)
    return problem
  }

  return { change, flush, finish, retry: () => change(draft) }
}
