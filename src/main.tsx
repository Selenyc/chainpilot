import { createRoot } from 'react-dom/client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { connect } from './connection.ts'
import type { ConnectionIssue } from './connection.ts'
import { call } from './api.ts'
import { Dashboard } from './dashboard.tsx'
import type { Run } from './dashboard.tsx'
import { EvidenceDrawer, History } from './history.tsx'
import { Logs } from './logs.tsx'
import { actionLabel, beijingDateKey, mergeLogs, summarizeToday } from './model.ts'
import type { Config, LogLine, MatrixCell, Snapshot, Theme } from './model.ts'
import { batchKey, batchRows } from './queue.ts'
import { Pipeline } from './pipeline.tsx'
import type { StepEditorHandle } from './pipeline.tsx'
import { Guide } from './guide.tsx'
import { Settings } from './settings.tsx'
import type { SettingsHandle } from './settings.tsx'
import { Dialog, Empty, errorText, Icon, IconButton } from './ui.tsx'
import appIcon from './brand.svg?inline'
import { version } from '../package.json'
import './style.css'
import './dashboard.css'
import './responsive.css'
import { desktop, FrameTarget, pageScroller, WindowFrame } from './window-frame.tsx'
import './window-frame.css'
import { MaterialDialog, materialSettings, useWindowMaterial } from './window-material.tsx'
import type { MaterialSettings } from './window-material.tsx'

const pages = {
  today: { label: '今天', icon: 'today' },
  history: { label: '矩阵', icon: 'matrix' },
  tasks: { label: '任务链', icon: 'chain' },
  logs: { label: '实时日志', icon: 'terminal' },
  guide: { label: '新手指引', icon: 'target' },
  settings: { label: '环境与设置', icon: 'settings' },
} as const
type Page = keyof typeof pages
const shortNames: Record<Page, string> = { today: '今天', tasks: '任务链', history: '矩阵', logs: '日志', guide: '指引', settings: '设置' }
const sections = [
  { name: '工作区', keys: ['today', 'tasks', 'history', 'logs'] },
  { name: '管理', keys: ['guide', 'settings'] },
] as const
const timeOptions = { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false } as const
const timeOnly = new Intl.DateTimeFormat('zh-CN', timeOptions)
const withDay = new Intl.DateTimeFormat('zh-CN', { ...timeOptions, month: 'numeric', day: 'numeric' })

function nextTime(value: string | null, now: number) {
  if (!value) return '未安排'
  const date = new Date(value)
  if (!Number.isFinite(date.valueOf())) return '时间未知'
  const day = beijingDateKey(date)
  if (day === beijingDateKey(new Date(now))) return '今天 ' + timeOnly.format(date)
  if (day === beijingDateKey(new Date(now + 86_400_000))) return '明天 ' + timeOnly.format(date)
  return withDay.format(date)
}
const themes = [
  { value: 'light', label: '浅色主题', icon: 'sun' },
  { value: 'dark', label: '深色主题', icon: 'moon' },
  { value: 'system', label: '跟随系统', icon: 'monitor' },
] as const

function applyTheme(theme: Theme) {
  const system = window.matchMedia('(prefers-color-scheme: dark)')
  const update = () => {
    const mode = theme === 'system' ? system.matches ? 'dark' : 'light' : theme
    document.documentElement.dataset.theme = mode
    const canvas = getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim()
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', canvas)
  }
  update()
  if (theme === 'system') system.addEventListener('change', update)
  return () => system.removeEventListener('change', update)
}

function App() {
  const [frameTarget, setFrameTarget] = useState<HTMLDialogElement | null>(null)
  const [adminPrompt, setAdminPrompt] = useState<{ trigger: Parameters<Run>[0]; stepId: string | null; confirmed: string; error?: string } | null>(null)
  const [destination, setDestination] = useState<{ page: number; step?: string } | null>(null)
  const settings = useRef<SettingsHandle>(null)
  const stepEditor = useRef<StepEditorHandle>(null)
  function navigate(next: Page, destination: { page: number; step?: string } | null = null, section = '') {
    const show = () => {
      setDestination(destination)
      setSettingsTarget({ section, fromGuide: false })
      setPage(next)
      pageScroller().scrollTo(0, 0)
    }
    if (settings.current && next !== 'settings') settings.current.leave(show)
    else if (stepEditor.current && next !== 'tasks') stepEditor.current.leave(show)
    else show()
  }
  const openGuide = (page?: number, step?: string) => {
    navigate('guide', page === undefined ? null : { page, step })
  }
  const trayRun = useRef<Run>(() => {})
  const [settingsTarget, setSettingsTarget] = useState({ section: '', fromGuide: false })
  const [page, setPage] = useState<Page>('today')
  const [historyDays, setHistoryDays] = useState(14)
  const pageLabel = (key: Page) => (key === 'history' ? `${historyDays} 天` : '') + pages[key].label
  const [state, setState] = useState<Snapshot | null>(null)
  const [logs, setLogs] = useState<LogLine[]>([])
  const [evidence, setEvidence] = useState<{ cell: MatrixCell; name: string } | null>(null)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState<{ text: string; kind: 'error' | 'ok' } | null>(null)
  const [now, setNow] = useState(Date.now)
  const [themeOverride, setThemeOverride] = useState<Theme | null>(null)
  const latestState = useRef<Snapshot | null>(null)
  const clearThrough = useRef(0)
  const runtime = useRef<ReturnType<typeof connect> | null>(null)
  const [connection, setConnection] = useState<ConnectionIssue>({ read: '', events: [] })
  const requestBusy = useRef<{ done: Promise<void>; autosave: boolean } | null>(null)
  const theme = themeOverride ?? state?.config.ui.theme ?? 'system'
  const themeLoaded = state !== null
  useEffect(() => applyTheme(theme), [theme])
  const [materialDraft, setMaterialDraft] = useState<MaterialSettings | null>(null)
  const savedMaterial = materialSettings(state?.config.ui)
  const materialNames = { mica: '云母', acrylic: '磨砂玻璃', transparent: '透明', solid: '纯色' } as const
  const materialSummary = `${materialNames[savedMaterial.material]} · 透明度 ${savedMaterial.transparency}%`
  const materialNotice = useWindowMaterial(materialDraft ?? savedMaterial, themeLoaded)
  const openMaterial = () => setMaterialDraft(savedMaterial)

  const flash = useCallback((text: string, kind: 'error' | 'ok' = 'ok') => setMessage({ text, kind }), [])
  const report = useCallback((error: unknown) => flash(errorText(error), 'error'), [flash])
  useEffect(() => {
    if (!themeLoaded) return
    let active = true
    void call('set_window_theme', { theme }).catch(error => { if (active) report(error) })
    return () => { active = false }
  }, [theme, themeLoaded, report])

  const refresh = useCallback(async () => { await runtime.current?.refresh() }, [])

  useEffect(() => {
    let disposed = false
    let frame: number | null = null
    let buffer: LogLine[] = []
    void call('launch_guide').then(open => { if (open && !disposed) openGuide() })
      .catch(error => { if (!disposed) report(error) })
    const session = connect({
      snapshot(next) {
        latestState.current = next
        setState(next)
        setLogs(existing => mergeLogs(existing, next.logs, clearThrough.current))
      },
      connection: setConnection,
      guide: () => openGuide(),
      manual: () => trayRun.current('manual'),
      error: report,
      log(line) {
        buffer.push(line)
        if (buffer.length > 1000) buffer.shift()
        if (frame !== null) return
        frame = requestAnimationFrame(() => {
          frame = null
          const batch = buffer
          buffer = []
          setLogs(existing => mergeLogs(existing, batch, clearThrough.current))
        })
      },
    })
    runtime.current = session
    return () => {
      disposed = true
      runtime.current = null
      session.close()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [report])

  const active = Boolean(state?.running || state?.countdown)
  useEffect(() => {
    const tick = () => setNow(Date.now())
    tick()
    const interval = window.setInterval(tick, active ? 250 : 10_000)
    window.addEventListener('focus', tick)
    return () => { window.clearInterval(interval); window.removeEventListener('focus', tick) }
  }, [active])
  useEffect(() => {
    if (!message || message.kind === 'error') return
    const timer = window.setTimeout(() => setMessage(null), 3500)
    return () => window.clearTimeout(timer)
  }, [message])

  // An input can blur just before a button click. Serialize the two writes
  // without disabling the clicked button for a background save.
  async function exclusive(work: () => Promise<void>, autosave = false) {
    while (requestBusy.current) {
      const active = requestBusy.current
      if (!autosave && !active.autosave) throw new Error('正在处理上一项操作，请稍候')
      await active.done.catch(() => {}) // The original caller reports its own error.
    }
    const done = Promise.resolve().then(work)
    requestBusy.current = { done, autosave }
    if (!autosave) setPending(true)
    try { await done }
    finally {
      requestBusy.current = null
      if (!autosave) setPending(false)
    }
  }

  function perform(work: () => Promise<void>) { void exclusive(work).catch(report) }
  function open(work: () => Promise<void>) { void work().catch(report) }

  async function save(change: (config: Config) => Config, confirmation: string | null) {
    await exclusive(async () => {
      const snapshot = latestState.current
      if (!snapshot) return
      const config = change(snapshot.config)
      if (config === snapshot.config) return
      await call('save_config', { config })
      const updated = { ...(latestState.current ?? snapshot), config }
      latestState.current = updated
      setState(updated)
      if (confirmation) flash(confirmation)
      try { await refresh() }
      catch { flash('已保存，正在重新读取状态') }
    }, confirmation === null)
  }

  function changeTheme(next: Theme) {
    if (next === theme || themeOverride || pending) return
    setThemeOverride(next)
    void save(config => ({ ...config, ui: { ...config.ui, theme: next } }), '主题已保存')
      .catch(report).finally(() => setThemeOverride(null))
  }

  function changeSteps(change: (steps: Config['steps']) => Config['steps']) {
    return save(config => {
      const steps = change(config.steps)
      return steps === config.steps ? config : { ...config, steps }
    }, '任务链已保存')
  }

  const run: Run = (trigger, stepId, reviewed) => perform(async () => {
    if (reviewed && trigger !== 'single') {
      const fresh = await runtime.current?.refresh().catch(() => null)
      if (!fresh || fresh.running || fresh.countdown || fresh.stopping) {
        throw new Error('暂时无法确认任务范围，本次没有启动。请稍后重试。')
      }
      const day = beijingDateKey(new Date())
      const { rows } = summarizeToday(fresh.config.steps, fresh.latest_step_runs, day, null)
      if (batchKey(batchRows(rows, trigger, stepId), fresh.config.post_action, day) !== reviewed) {
        throw new Error('任务或今日结果已变化，本次没有启动。请重新核对运行清单。')
      }
    }
    const request = { trigger, stepId: stepId ?? null }
    const marked = state?.config.steps.find(s => s.id === stepId)?.needs_admin
    const confirmed = trigger === 'single' && (!marked || state?.is_elevated) ? null : await call('manual_access', request)
    if (confirmed) {
      setAdminPrompt({ ...request, confirmed })
      return
    }
    await call('start_run', request)
    // Keep the dispatch locked until the read settles. A read error does not
    // mean the command failed, so only the connection notice should report it.
    await runtime.current?.refresh().catch(() => null)
  })
  trayRun.current = run

  // The worker lives until the chain finishes. Keep stop and cancel-countdown usable.
  const authorizing = useRef(false)
  async function runConfirmed() {
    if (!adminPrompt || authorizing.current) return
    authorizing.current = true
    const { trigger, stepId, confirmed } = adminPrompt
    setAdminPrompt(null)
    navigate('today')
    try { await call('run_once', { trigger, stepId, confirmed }) }
    catch (error) { setAdminPrompt({ trigger, stepId, confirmed, error: errorText(error) }) }
    finally { authorizing.current = false; runtime.current?.sync() }
  }
  const inspect = (cell: MatrixCell, name: string) => setEvidence({ cell, name })
  const today = beijingDateKey(new Date(now))
  const countdown = state?.countdown
  const activeLabel = connection.read ? '正在重连' : countdown ? '收尾倒计时' : state?.stopping ? '正在中止' : state?.running ? '运行中' : state ? '空闲' : '正在连接'
  const retry = <button onClick={() => runtime.current?.retry()}><Icon name="refresh" size={16}/>重新连接</button>

  return <FrameTarget.Provider value={setFrameTarget}><div className="app-shell">
    <aside className="sidebar">
      <div className="brand" data-tauri-drag-region="deep"><img draggable={false} src={appIcon} alt="" width="36" height="36" />
        <div><strong>ChainPilot</strong><small>ChainPilot · v{version}</small></div>
      </div>
      <nav aria-label="主导航">
        {sections.map(section => <div className="nav-section" key={section.name}>
          <div className="sidebar-label">{section.name}</div>
          {section.keys.map(key => <button key={key} aria-current={page === key ? 'page' : undefined}
            title={pageLabel(key)} onClick={() => navigate(key)}><Icon name={pages[key].icon} size={19}/><span>{pageLabel(key)}</span><small aria-hidden="true">{shortNames[key]}</small></button>)}
        </div>)}
      </nav>
      <div className="sidebar-bottom">
        <div className={`state-indicator${countdown ? ' state-countdown' : active ? ' state-active' : ''}`} role="status"><i />{activeLabel}</div>
        <button className="side-schedule" title="在环境与设置里查看定时" disabled={!state}
          aria-label={`下次定时，${state ? nextTime(state.next_run, now) : '读取中'}，北京时间，查看定时设置`}
          onClick={() => {
            const section = '定时调度与休眠唤醒'
            if (page === 'settings') settings.current?.focus(section)
            else navigate('settings', null, section)
          }}>
          <Icon name="clock" size={17} />
          <span>下次定时<small>北京时间</small></span>
          <strong>{state ? nextTime(state.next_run, now) : '读取中'}</strong>
          <Icon name="right" size={14}/>
        </button>
        <div className="sidebar-tools">
          <div className="theme-tools" role="group" aria-label="主题">
            {themes.map(option => <IconButton key={option.value} icon={option.icon} label={option.label} pressed={theme === option.value}
              disabled={!state || pending} onClick={() => changeTheme(option.value)} />)}
          </div>
          {desktop && <IconButton icon="layers" label="窗口材质" disabled={!state || pending} onClick={openMaterial} />}
          <IconButton icon="folder" label="打开配置目录" disabled={!state} onClick={() => open(() => call('open_config_dir'))} />
        </div>
      </div>
    </aside>
    <div className="page-viewport"><main className={'page-' + page}>
      {((page !== 'today' && page !== 'tasks') || !state) && <header className="page-head"><h1>{pageLabel(page)}</h1>
        {page === 'logs' && <span className="page-context">北京时间 UTC+8</span>}
        {page === 'history' && <span className="page-context">按北京时间统计</span>}
        {desktop && page === 'settings' && <button className="material-launcher" disabled={!state || pending}
          onClick={openMaterial}><Icon name="layers" size={17}/>窗口材质</button>}
      </header>}
      {countdown && <section className="countdown" aria-label="收尾动作倒计时">
        <div><Icon name="clock" /><strong>即将{actionLabel[countdown.action]}</strong>
          <span>{Math.max(0, Math.ceil((countdown.deadline_ms - now) / 1000))} 秒</span></div>
        <button disabled={pending} onClick={() => perform(() => call('cancel_post_action'))}>取消收尾动作</button>
      </section>}
      {!state && <Empty icon="bolt" title={connection.read ? '读取状态失败' : '正在读取运行状态…'}>
        {connection.read && <>
          <p className="connection-reason" role="alert">{connection.read}</p>
          <p>正在自动重试，也可以手动重新连接。</p>{retry}
        </>}
      </Empty>}
      {state && (connection.read || connection.events.length > 0) && <div className="connection-notice" role="status">
        <Icon name="warning" size={17}/>
        <div>{connection.read && <p>状态可能已过期，正在重试。{connection.read}</p>}
          {!!connection.events.length && <p>{connection.events.join('、')}暂时无法实时更新，正在重新连接。</p>}</div>
        {retry}
      </div>}
      {adminPrompt && state && <Dialog title={adminPrompt.error ? '本次运行未完成' : '允许这次运行吗？'} close={() => setAdminPrompt(null)}>
        <div className="dialog-content">
          {adminPrompt.error && <p role="alert">{adminPrompt.error}</p>}
          <p>{{ manual: '运行全部已启用的游戏', unfinished: '只运行今天还没完成的游戏', resume: '从所选游戏继续运行', single: '只试跑选中的一个任务' }[adminPrompt.trigger]}。在 Windows 弹窗中选「是」后会直接开始，无需重启。</p>
          <p>本次所选程序、脚本和清理操作都会使用管理员权限。{adminPrompt.trigger !== 'single' && state.config.post_action.action !== 'none' && '全部成功后将' + actionLabel[state.config.post_action.action] + '。'}定时设置不会改变。</p>
          <div className="actions"><button onClick={() => setAdminPrompt(null)}>取消</button>
            {adminPrompt.error && !adminPrompt.error.includes('已取消') ?
              <button className="primary" onClick={() => { setAdminPrompt(null); openGuide() }}>检查游戏和设置</button> :
              <button className="primary" disabled={pending || active} onClick={() => void runConfirmed()}>{adminPrompt.error ? '重新授权并运行' : '授权并立即运行'}</button>}</div>
        </div>
      </Dialog>}
      {state && page === 'guide' && <Guide state={state} pending={pending} save={save}
        destination={destination} refreshState={refresh} abort={() => perform(() => call('abort_run'))}
        run={run} home={() => { setPage('today'); pageScroller().scrollTo(0, 0) }}
        settings={section => {
          setSettingsTarget({ section: section ?? '', fromGuide: true })
          setPage('settings')
          pageScroller().scrollTo(0, 0)
        }} tasks={() => navigate('tasks')} />}
      {state && page === 'today' && <Dashboard guide={openGuide} state={state} now={now} pending={pending} run={run} inspect={inspect}
        edit={() => navigate('tasks')} logs={() => navigate('logs')} abort={() => perform(() => call('abort_run'))} />}
      {state && page === 'history' && <History days={historyDays} setDays={setHistoryDays} today={today} records={state.history} inspect={inspect}
        revision={JSON.stringify([state.history[0]?.id, state.config.steps.map(step => [step.id, step.name, step.group, step.icon, step.accent_color, step.avatar_path])])}
        openRun={id => open(() => call('open_history_log', { id }))} />}
      {state && page === 'tasks' && <Pipeline editorRef={stepEditor} steps={state.config.steps} pending={pending} running={active}
        run={run} change={changeSteps} report={report} />}
      {state && page === 'logs' && <Logs lines={logs} pending={pending} flash={flash} open={() => open(() => call('open_log_dir'))}
        clear={() => perform(async () => {
          clearThrough.current = await call('clear_logs')
          setLogs(existing => mergeLogs(existing, [], clearThrough.current))
        })} />}
      {page === 'settings' && settingsTarget.fromGuide && <button className="guide-return" onClick={() => navigate('guide', destination)}>
        ← 返回新手指引</button>}
      {state && page === 'settings' && <Settings ref={settings} section={settingsTarget.section} config={state.config} pending={pending} flash={flash}
        save={values => save(config => ({ ...config, ...values }), null)} theme={theme} changeTheme={changeTheme}
        materialSummary={materialSummary} openMaterial={openMaterial} />}
    </main></div>
    {message && <div className={`toast ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
      <Icon name={message.kind === 'error' ? 'failure' : 'check'} /><span>{message.text}</span>
      <IconButton icon="close" label="关闭提示" onClick={() => setMessage(null)} />
    </div>}
    {evidence && <EvidenceDrawer key={JSON.stringify(evidence.cell)} {...evidence} close={() => setEvidence(null)} />}
    {materialDraft && <MaterialDialog value={materialDraft} change={setMaterialDraft}
      notice={materialNotice} close={() => setMaterialDraft(null)}
      save={async () => {
        if (materialDraft.material !== savedMaterial.material || materialDraft.transparency !== savedMaterial.transparency) {
          await save(config => ({ ...config, ui: { ...config.ui, ...materialDraft } }), null)
        }
        setMaterialDraft(null)
      }}/>}
  </div>
    {desktop && <WindowFrame target={frameTarget} report={report}/>}
  </FrameTarget.Provider>
}

if (desktop) document.documentElement.classList.add('desktop')
createRoot(document.getElementById('root')!).render(<App />)
