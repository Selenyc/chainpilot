import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { ReactNode, Ref } from 'react'
import { elevationLabel, elevationRisk, wakeDetails, wakeLevel } from './guide-model.ts'
import { call } from './api.ts'
import { actionLabel, parseHeaders } from './model.ts'
import type { Action, CloseAction, Config, EnvironmentStatus, Theme, WakeTaskStatus } from './model.ts'
import { createSettingsSaver, settingsDraft } from './settings-model.ts'
import type { SaveStatus, SettingsConfig } from './settings-model.ts'
import { dateTime, Dialog, errorText, Field, Icon, Switch, week } from './ui.tsx'
import type { IconName } from './ui.tsx'

type Environment = Config['environment']
type SettingsSectionId = 'appearance' | 'runtime' | 'schedule' | 'notifications' | 'lifecycle'
export type SettingsHandle = { leave: (proceed: () => void) => void; focus: (section: string) => void }

const settingsSections: { id: SettingsSectionId; title: string; description: string; icon: IconName }[] = [
  { id: 'appearance', title: '外观', description: '主题与窗口材质', icon: 'layers' },
  { id: 'runtime', title: '运行环境', description: '执行前后的系统状态', icon: 'shield' },
  { id: 'schedule', title: '定时与唤醒', description: '自动运行与 Windows 计划任务', icon: 'calendar' },
  { id: 'notifications', title: '通知方式', description: '桌面通知与 Webhook', icon: 'bell' },
  { id: 'lifecycle', title: '启动与收尾', description: '开机自启与运行结束动作', icon: 'bolt' },
]
const themeOptions: { value: Theme; label: string; description: string; icon: IconName }[] = [
  { value: 'system', label: '跟随系统', description: '使用 Windows 的浅色或深色主题', icon: 'monitor' },
  { value: 'light', label: '浅色主题', description: '适合白天和明亮环境', icon: 'sun' },
  { value: 'dark', label: '深色主题', description: '适合夜间使用', icon: 'moon' },
]
const sectionTargets: Record<SettingsSectionId, string> = {
  appearance: '外观', runtime: '运行环境', schedule: '定时调度与休眠唤醒',
  notifications: '通知', lifecycle: '启动与收尾动作',
}
function sectionForTarget(target = ''): SettingsSectionId {
  if (target === sectionTargets.appearance || /主题|材质|外观/.test(target)) return 'appearance'
  if (target === sectionTargets.schedule || /定时|唤醒/.test(target)) return 'schedule'
  if (target === sectionTargets.notifications || /通知/.test(target)) return 'notifications'
  if (target === sectionTargets.lifecycle || /启动|收尾/.test(target)) return 'lifecycle'
  return 'runtime'
}
export function focusSetting(section: string) {
  const target = document.getElementById(section)
  target?.focus({ preventScroll: true })
  target?.scrollIntoView({ block: 'start' })
}

function SettingsCard({ title, icon, children }: { title: string; icon: IconName; children: ReactNode }) {
  return <section id={title} tabIndex={-1} aria-label={title} className="settings-card"><h2><Icon name={icon} />{title}</h2>{children}</section>
}

function ToggleRow({ label, hint, value, change }: {
  label: string; hint?: string; value: boolean; change: (value: boolean) => void
}) {
  return <div className="setting-row"><div>{label}{hint && <small>{hint}</small>}</div>
    <Switch label={label} checked={value} set={change} /></div>
}

function wakeLabel(wake: WakeTaskStatus | null) {
  return !wake ? '未知' : !wake.exists ? '未注册' : wake.requires_update ? '需要更新' : !wake.enabled ? '已停用' : wake.wake_to_run ? '唤醒已开启' : '未开启唤醒'
}

export function Settings({ ref, section, config, save, pending, flash, theme, changeTheme, closeAction, changeCloseAction, materialSummary, openMaterial }: {
  ref: Ref<SettingsHandle>
  section?: string
  config: Config; save: (settings: SettingsConfig) => Promise<void>; pending: boolean
  flash: (message: string, kind?: 'error' | 'ok') => void
  theme: Theme; changeTheme: (theme: Theme) => void
  closeAction: CloseAction; changeCloseAction: (next: CloseAction) => void
  materialSummary: string; openMaterial: () => void
}) {
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() => section ? sectionForTarget(section) : 'appearance')
  const pendingFocus = useRef('')
  const focusSection = useCallback((target: string) => {
    pendingFocus.current = target
    const next = sectionForTarget(target)
    setActiveSection(current => {
      if (current === next) window.setTimeout(() => focusSetting(target), 0)
      return next
    })
  }, [])
  useEffect(() => { if (section) focusSection(section) }, [section, focusSection])
  useEffect(() => {
    const target = pendingFocus.current
    if (!target) return
    pendingFocus.current = ''
    const frame = window.requestAnimationFrame(() => focusSetting(target))
    return () => window.cancelAnimationFrame(frame)
  }, [activeSection])
  const [draft, setDraft] = useState(() => settingsDraft(config))
  const [status, setStatus] = useState<SaveStatus>({ phase: 'idle', message: '修改会自动保存' })
  const [saver] = useState(() => createSettingsSaver(config, save, setStatus))
  const [blocked, setBlocked] = useState<{ message: string; proceed: () => void } | null>(null)
  const leaving = useRef(0)
  useImperativeHandle(ref, () => ({
    focus: focusSection,
    async leave(proceed) {
      const ticket = ++leaving.current
      const message = await saver.finish()
      if (ticket !== leaving.current) return
      if (message) setBlocked({ message, proceed })
      else proceed()
    },
  }), [focusSection, saver])
  useEffect(() => {
    const flush = () => { void saver.flush() }
    const hidden = () => { if (document.hidden) flush() }
    window.addEventListener('blur', flush)
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      window.removeEventListener('blur', flush)
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', hidden)
      flush()
    }
  }, [saver])
  const [environment, setEnvironment] = useState<EnvironmentStatus | null>(null)
  const [wake, setWake] = useState<WakeTaskStatus | null>(null)
  const [statusError, setStatusError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [working, setWorking] = useState(false)
  const [confirm, setConfirm] = useState<'register' | 'remove' | null>(null)
  const revision = useRef(0)
  const wakeEdit = useRef(false)

  const refresh = useCallback(async (quiet = false) => {
    if (wakeEdit.current) return
    const ticket = ++revision.current
    if (!quiet) setRefreshing(true)
    const [hardware, schedule] = await Promise.allSettled([call('get_environment_status'), call('get_wake_task_status')])
    if (ticket !== revision.current) return
    setRefreshing(false)
    setEnvironment(hardware.status === 'fulfilled' ? hardware.value : null)
    setWake(schedule.status === 'fulfilled' ? schedule.value : hardware.status === 'fulfilled' ? hardware.value.wake_task : null)
    const errors = [
      ...(hardware.status === 'fulfilled' ? hardware.value.errors : [errorText(hardware.reason)]),
      ...(schedule.status === 'rejected' ? [errorText(schedule.reason)] : []),
    ]
    setStatusError([...new Set(errors)].join(' · '))
  }, [])
  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(true) }, 15_000)
    return () => { ++revision.current; window.clearInterval(timer) }
  }, [refresh])

  function update(patch: Partial<typeof draft>, defer = false) {
    const next = { ...draft, ...patch }
    setDraft(next)
    saver.change(next, defer)
  }
  function env<K extends keyof Environment>(key: K, value: Environment[K]) {
    update({ environment: { ...draft.environment, [key]: value } }, typeof value === 'number')
  }
  const schedule = (value: Partial<Config['schedule']>) =>
    update({ schedule: { ...draft.schedule, ...value } }, 'time_hhmm' in value)
  const notification = (value: Partial<typeof draft.notification>) =>
    update({ notification: { ...draft.notification, ...value } }, !('desktop_enabled' in value))

  async function testNotification() {
    setWorking(true)
    try {
      await call('test_notification', {
        config: { ...draft.notification, webhook_headers: parseHeaders(draft.notification.webhook_headers) },
      })
      flash('测试通知已发送')
    } catch (error) { flash(errorText(error), 'error') }
    finally { setWorking(false) }
  }

  const unsaved = status.phase === 'invalid' || status.phase === 'failed'
  const { enabled, time_hhmm, weekdays } = draft.schedule
  const hasStep = config.steps.some(step => step.enabled)
  const saved = draft.schedule.allow_elevated === config.schedule.allow_elevated && enabled === config.schedule.enabled && time_hhmm === config.schedule.time_hhmm
    && weekdays.join() === config.schedule.weekdays.join()
  const { time: wakeTime, mismatch } = wakeDetails(draft.schedule, wake)

  async function editWake(action: 'register' | 'remove') {
    setConfirm(null)
    wakeEdit.current = true
    ++revision.current
    setRefreshing(false)
    setWorking(true)
    try {
      setWake(action === 'register' ? await call('register_wake_task', {
        time: draft.schedule.time_hhmm, daysOfWeek: draft.schedule.weekdays, replaceExisting: !!wake?.exists && !wake.current_install,
      }) : await call('remove_wake_task'))
      flash(action === 'register' ? '唤醒计划任务已注册' : '唤醒计划任务已移除')
    } catch (error) { flash(errorText(error), 'error') }
    finally {
      wakeEdit.current = false
      setWorking(false)
      void refresh(true)
    }
  }

  const current = draft.environment
  const resolution = environment?.resolution
  const hdr = environment?.hdr_enabled ? '已开启' : environment?.hdr_supported === false ? '不支持'
    : environment?.hdr_enabled === false ? '已关闭' : '未知'
  const hardware: { icon: IconName; label: string; value: string }[] = [
    { icon: 'monitor', label: '主屏分辨率', value: resolution ? `${resolution.width} × ${resolution.height}` : '未知' },
    { icon: 'mute', label: '系统静音', value: environment?.muted == null ? '未知' : environment.muted ? '已静音' : '未静音' },
    { icon: 'sun', label: 'HDR', value: hdr },
    { icon: 'clock', label: '计划任务唤醒', value: wakeLabel(wake) },
  ]

  return <>
    <div className="settings-page">
      <div className="settings-overview">
        <div><p className="settings-kicker">ChainPilot 设置</p><h2>应用设置</h2>
          <p>每次修改都会自动保存。左侧选择分类，右侧调整对应选项。</p></div>
        <span role="status" className="settings-save-status">{!unsaved && status.phase === 'saved' && <Icon name="check" size={15}/>}
          {unsaved ? '有修改未保存' : status.message}</span>
      </div>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          {settingsSections.map(item => <button key={item.id} className={activeSection === item.id ? 'is-active' : ''}
            aria-current={activeSection === item.id ? 'page' : undefined} onClick={() => setActiveSection(item.id)}>
            <Icon name={item.icon} size={18}/><span>{item.title}<small>{item.description}</small></span>
          </button>)}
        </nav>
        <div className="settings-content" onBlur={event => {
          if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) void saver.flush()
        }}>
          {activeSection === 'appearance' && <div className="settings-category">
            <header className="settings-category-head"><p>个性化</p><h2>外观</h2><span>调整 ChainPilot 的主题和窗口材质。</span></header>
            <SettingsCard title="主题" icon="sun">
              <div className="theme-choice-grid">
                {themeOptions.map(option => <button type="button" key={option.value} className={`theme-choice${theme === option.value ? ' is-selected' : ''}`}
                  aria-pressed={theme === option.value} onClick={() => changeTheme(option.value)}>
                  <Icon name={option.icon} size={18}/><span><strong>{option.label}</strong><small>{option.description}</small></span>
                </button>)}
              </div>
            </SettingsCard>
            <SettingsCard title="窗口材质" icon="layers">
              <div className="settings-action-row"><div><strong>Windows 窗口背景</strong><small>{materialSummary}</small></div>
                <button type="button" onClick={openMaterial}>更改材质</button></div>
              <p>云母、磨砂玻璃和透明效果会跟随系统能力自动回退。透明度只影响透明材质。</p>
            </SettingsCard>
          </div>}
          {activeSection === 'runtime' && <div className="settings-category">
            <header className="settings-category-head"><p>系统</p><h2>运行环境</h2><span>运行前检查设备状态，运行后尽力恢复系统选项。</span></header>
            <section className="environment-status" aria-busy={refreshing}>
              <header><h3>本机状态</h3><button disabled={refreshing || working} onClick={() => void refresh()}>
                <Icon name="refresh" />{refreshing ? '刷新中' : '刷新状态'}</button></header>
              <div className="status-grid">{hardware.map(({ icon, label, value }) => <div className="hardware-tile" key={label}>
                <span><Icon name={icon} />{label}</span><strong>{value}</strong>
              </div>)}</div>
              {statusError && <p className="error-text">{statusError}</p>}
            </section>
            <SettingsCard title="运行环境" icon="shield">
          <ToggleRow label="运行时静音" value={current.mute_during_run}
            change={value => env('mute_during_run', value)} />
          <ToggleRow label="失败或强制结束前截图" hint="包括中止。仅截取主屏，保存在本机日志旁的 screenshots 目录，默认保留 14 天。" value={current.capture_on_failure}
            change={value => env('capture_on_failure', value)} />
          <Field label="截图保留天数" hint="0 或 1 表示仅保留当天。"><input type="number" required min="0" max="4294967295"
            value={Number.isNaN(current.screenshot_retention_days) ? '' : current.screenshot_retention_days}
            onChange={event => env('screenshot_retention_days', event.target.valueAsNumber)} /></Field>
          <ToggleRow label="校验主屏分辨率" value={current.check_resolution}
            change={value => env('check_resolution', value)} />
          <div className="form-grid">
            <Field label="期望宽度"><input type="number" required min="1" max="4294967295" value={current.expected_width || ''}
              onChange={event => env('expected_width', event.target.valueAsNumber)} /></Field>
            <Field label="期望高度"><input type="number" required min="1" max="4294967295" value={current.expected_height || ''}
              onChange={event => env('expected_height', event.target.valueAsNumber)} /></Field>
          </div>
          <Field label="分辨率不符时"><select value={current.resolution_mismatch_policy}
            onChange={event => env('resolution_mismatch_policy', event.target.value as Environment['resolution_mismatch_policy'])}>
            <option value="warn">提示后继续</option><option value="abort">中止运行</option>
          </select></Field>
          <ToggleRow label="运行时关闭 HDR" value={current.disable_hdr_during_run}
            change={value => env('disable_hdr_during_run', value)} />
          <ToggleRow label="运行时关闭蓝牙" value={current.disable_bluetooth_during_run}
            change={value => env('disable_bluetooth_during_run', value)} />
          <p>运行结束后会尽力恢复静音、HDR 和蓝牙。应用被强制结束或设备发生变动时，可能无法恢复。</p>
            </SettingsCard>
          </div>}
          {activeSection === 'schedule' && <div className="settings-category">
            <header className="settings-category-head"><p>自动化</p><h2>定时与唤醒</h2><span>设置每天何时运行，以及电脑睡眠时是否唤醒。</span></header>
            <SettingsCard title="定时调度与休眠唤醒" icon="calendar">
          <ToggleRow label="启用定时运行" value={draft.schedule.enabled} change={enabled => schedule({ enabled, manual_only: !enabled })} />
          <Field label="运行时间（北京时间）"><input type="time" required={enabled} value={draft.schedule.time_hhmm}
            onChange={event => schedule({ time_hhmm: event.target.value })} /></Field>
          <div className="field"><span>运行星期</span><div className="days">
            {week.map((day, index) => {
              const number = index + 1
              const active = draft.schedule.weekdays.includes(number)
              return <button type="button" key={day} aria-label={`星期${day}`} aria-pressed={active} onClick={() => schedule({
                weekdays: active ? draft.schedule.weekdays.filter(day => day !== number) : [...draft.schedule.weekdays, number].sort(),
              })}>{day}</button>
            })}
          </div><small>全部留空时每天运行。</small></div>
          <ToggleRow label="启动失败后自动补跑" value={!!draft.schedule.recover_launch_failures}
            hint="定时运行时，遇到明确的启动超时或更新后需重启，等其他游戏跑完再试一次。跳过账号、领奖、维护异常和已设置重试的步骤。"
            change={recover_launch_failures => schedule({ recover_launch_failures })} />
          <ToggleRow label={elevationLabel} hint={elevationRisk} value={draft.schedule.allow_elevated}
            change={allow_elevated => schedule({ allow_elevated })} />
          <div className="wake-block">
            <div className="wake-head"><h3>Windows 计划任务</h3><span className="tag">{wakeLabel(wake)} · {wakeLevel(wake)}</span></div>
            <code>{'\\ChainPilot\\DailyWake'}</code>
            {wake?.exists && <p>{wake.time ? `${wake.time} · ` : ''}
              {wake.days_of_week.length ? wake.days_of_week.map(day => `周${week[day - 1]}`).join('、') : '每天'}
              {wake.next_run && ` · 下次启动（北京时间 UTC+8）${dateTime.format(new Date(wake.next_run))}`}</p>}
            {wake?.exists && !wake.current_install && <p>已有任务指向其他程序或账户。更新会改用当前程序。</p>}
            {(wake?.requires_update || mismatch) && <p>Windows 任务与当前设置不一致，请更新自动启动。</p>}
            <p>{time_hhmm ? `北京时间 ${time_hhmm === '00:00' ? '前一天 ' : ''}${wakeTime} 静默启动，${time_hhmm} 开跑。跑完自动退出，正在查看的窗口会保留。` : '请先选择运行时间。'}</p>
            <p>{!hasStep ? '请先启用至少一个可运行的步骤。' : !enabled ? '请先启用定时运行。停用后如需取消唤醒，请移除 Windows 任务。' : !saved ? '定时设置保存成功后才能更新自动启动。' : draft.schedule.allow_elevated ? '将以当前账户的最高可用权限运行整条链。' : '定时任务使用普通权限。'}</p>
            <div className="actions">
              <button type="button" disabled={working || pending || !hasStep || !enabled || !saved || !time_hhmm} onClick={() => setConfirm('register')}>
                <Icon name="shield" />授权并开启或更新自动启动</button>
              <button type="button" disabled={working || pending || !wake?.exists || !wake.current_install} onClick={() => setConfirm('remove')}>移除唤醒任务</button>
            </div>
          </div>
            </SettingsCard>
          </div>}
          {activeSection === 'notifications' && <div className="settings-category">
            <header className="settings-category-head"><p>反馈</p><h2>通知方式</h2><span>运行完成或异常时，选择 ChainPilot 如何提醒你。</span></header>
            <SettingsCard title="通知" icon="bell">
          <ToggleRow label="桌面通知" value={draft.notification.desktop_enabled} change={desktop_enabled => notification({ desktop_enabled })} />
          <Field label="Webhook URL"><input type="url" autoComplete="off" spellCheck={false} value={draft.notification.webhook_url}
            onChange={event => notification({ webhook_url: event.target.value })} /></Field>
          <Field label="Webhook 请求头" hint="填写 JSON 对象，值须为字符串。">
            <textarea spellCheck={false} className="code-field" rows={3} value={draft.notification.webhook_headers}
              onChange={event => notification({ webhook_headers: event.target.value })} /></Field>
          <Field label="请求体模板" hint="留空使用默认 JSON。变量有 status、summary、duration、succeeded、failed、failed_steps。">
            <textarea spellCheck={false} className="code-field" rows={3} placeholder={'{"text":"{{summary}}"}'}
              value={draft.notification.webhook_body_template}
              onChange={event => notification({ webhook_body_template: event.target.value })} /></Field>
          <button type="button" className="align-start" disabled={pending || working} onClick={() => void testNotification()}>发送测试通知</button>
            </SettingsCard>
          </div>}
          {activeSection === 'lifecycle' && <div className="settings-category">
            <header className="settings-category-head"><p>应用行为</p><h2>启动与收尾</h2><span>控制 ChainPilot 何时启动，以及整条任务链结束后的动作。</span></header>
            <SettingsCard title="启动与收尾动作" icon="bolt">
          <ToggleRow label="开机自启" hint="登录 Windows 后启动到托盘。" value={draft.autostart} change={autostart => update({ autostart })} />
          <Field label="点击关闭按钮时" hint="若勾选了“下次不再询问”，可在这里随时改回。">
            <select value={closeAction} disabled={pending} onChange={event => changeCloseAction(event.target.value as CloseAction)}>
              <option value="ask">每次询问</option>
              <option value="tray">缩小到托盘</option>
              <option value="quit">退出程序</option>
            </select>
          </Field>
          <Field label="整链成功后"><select value={draft.post_action.action}
            onChange={event => update({ post_action: { ...draft.post_action, action: event.target.value as Action } })}>
            {Object.entries(actionLabel).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></Field>
          <Field label="收尾倒计时（秒）"><input type="number" required min="5" max="3600" value={draft.post_action.countdown_secs || ''}
            onChange={event => update({ post_action: { ...draft.post_action, countdown_secs: event.target.valueAsNumber } }, true)} /></Field>
            </SettingsCard>
          </div>}
        </div>
      </div>
    </div>
    {!blocked && unsaved && <div className="toast error settings-error" role="alert">
      <Icon name="failure" /><span>有修改未保存 · {status.message}</span>
      {status.phase === 'failed' && <button onClick={saver.retry}>重试</button>}
    </div>}
    {blocked && <Dialog title="有修改未保存" close={() => setBlocked(null)}>
      <div className="dialog-content">
        <p>{blocked.message}</p>
        <div className="dialog-actions">
          <button className="primary" onClick={() => setBlocked(null)}>继续修改</button>
          <button className="danger" onClick={blocked.proceed}>放弃未保存的修改并离开</button>
        </div>
      </div>
    </Dialog>}
    {confirm && <Dialog title={confirm === 'register' ? '授权并开启或更新自动启动' : '移除唤醒任务'} close={() => setConfirm(null)}>
      <div className="dialog-content">
        <p>{confirm === 'register' ? `按所选运行日提前一分钟启动（北京时间 ${wakeTime}），${time_hhmm} 开跑。将以${draft.schedule.allow_elevated ? '最高可用权限运行整条链' : '普通权限运行'}。请在 Windows 弹窗中确认授权。`
          : '将移除 Windows 计划任务 \u005cChainPilot\u005cDailyWake。Windows 会请求管理员确认。'}</p>
        {confirm === 'register' && wake?.exists && !wake.current_install && <p>将替换其他程序或账户的同名任务，请确认它已经不再使用。</p>}
        <div className="dialog-actions"><button onClick={() => setConfirm(null)}>取消</button>
          <button className={confirm === 'register' ? 'primary' : 'danger'} onClick={() => void editWake(confirm)}>确认</button></div>
      </div>
    </Dialog>}
  </>
}
