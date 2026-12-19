import { createRoot } from 'react-dom/client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { call } from './api.ts'
import { Dashboard } from './dashboard.tsx'
import type { Run } from './dashboard.tsx'
import { EvidenceDrawer, History } from './history.tsx'
import { Logs } from './logs.tsx'
import { actionLabel, beijingDateKey, mergeLogs } from './model.ts'
import type { Config, LogLine, MatrixCell, Snapshot, Theme } from './model.ts'
import { Pipeline } from './pipeline.tsx'
import { Guide } from './guide.tsx'
import { Settings } from './settings.tsx'
import type { SettingsHandle } from './settings.tsx'
import { Dialog, Empty, errorText, Icon, IconButton } from './ui.tsx'
import './style.css'

const pages = {
  today: { label: '今天', icon: 'today' },
  history: { label: '14 天矩阵', icon: 'matrix' },
  tasks: { label: '任务链', icon: 'chain' },
  logs: { label: '实时日志', icon: 'terminal' },
  guide: { label: '新手指引', icon: 'target' },
  settings: { label: '环境与设置', icon: 'settings' },
} as const
type Page = keyof typeof pages
const pageKeys = Object.keys(pages) as Page[]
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
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', mode === 'dark' ? '#1c1e22' : '#f3f5f8')
  }
  update()
  if (theme === 'system') system.addEventListener('change', update)
  return () => system.removeEventListener('change', update)
}

function App() {
  const [adminPrompt, setAdminPrompt] = useState<{ trigger: Parameters<Run>[0]; stepId: string | null; confirmed: string; error?: string } | null>(null)
  const [destination, setDestination] = useState<{ page: number; step?: string } | null>(null)
  const settings = useRef<SettingsHandle>(null)
  function navigate(next: Page, destination: { page: number; step?: string } | null = null) {
    const show = () => {
      setDestination(destination)
      setGuideSection('')
      setPage(next)
      window.scrollTo(0, 0)
    }
    if (settings.current && next !== 'settings') settings.current.leave(show)
    else show()
  }
  const openGuide = (page?: number, step?: string) => {
    navigate('guide', page === undefined ? null : { page, step })
  }
  const trayRun = useRef<Run>(() => {})
  const [guideSection, setGuideSection] = useState('')
  const [page, setPage] = useState<Page>('today')
  const [state, setState] = useState<Snapshot | null>(null)
  const [logs, setLogs] = useState<LogLine[]>([])
  const [evidence, setEvidence] = useState<{ cell: MatrixCell; name: string } | null>(null)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState<{ text: string; kind: 'error' | 'ok' } | null>(null)
  const [now, setNow] = useState(Date.now)
  const [themeOverride, setThemeOverride] = useState<Theme | null>(null)
  const latestState = useRef<Snapshot | null>(null)
  const clearThrough = useRef(0)
  const requestId = useRef(0)
  const requestBusy = useRef<{ done: Promise<void>; autosave: boolean } | null>(null)
  const theme = themeOverride ?? state?.config.ui.theme ?? 'system'
  const themeLoaded = state !== null
  useEffect(() => applyTheme(theme), [theme])

  const flash = useCallback((text: string, kind: 'error' | 'ok' = 'ok') => setMessage({ text, kind }), [])
  const report = useCallback((error: unknown) => flash(errorText(error), 'error'), [flash])
  useEffect(() => {
    if (!themeLoaded) return
    let active = true
    void call('set_window_theme', { theme }).catch(error => { if (active) report(error) })
    return () => { active = false }
  }, [theme, themeLoaded, report])

  const refresh = useCallback(async () => {
    const id = ++requestId.current
    const next = await call('get_state')
    if (id !== requestId.current) return
    latestState.current = next
    setState(next)
    setLogs(existing => mergeLogs(existing, next.logs, clearThrough.current))
  }, [])

  useEffect(() => {
    let disposed = false
    let frame: number | null = null
    let buffer: LogLine[] = []
    const unlisten: (() => void)[] = []
    const register = (stop: () => void) => { if (disposed) stop(); else unlisten.push(stop) }
    void call('launch_guide').then(open => { if (open && !disposed) openGuide() }).catch(report)
    void Promise.allSettled([
      listen('chainpilot:guide', () => { if (!disposed) openGuide() }).then(register),
      listen('chainpilot:manual', () => { if (!disposed) trayRun.current('manual') }).then(register),
      listen<LogLine>('chainpilot:log', event => {
        if (disposed) return
        buffer.push(event.payload)
        if (buffer.length > 1000) buffer.shift()
        if (frame !== null) return
        frame = requestAnimationFrame(() => {
          frame = null
          const batch = buffer
          buffer = []
          setLogs(existing => mergeLogs(existing, batch, clearThrough.current))
        })
      }).then(register),
      listen('chainpilot:changed', () => { if (!disposed) void refresh().catch(report) }).then(register),
      listen<string>('chainpilot:error', event => { if (!disposed) report(event.payload) }).then(register),
    ]).then(results => {
      if (disposed) return
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') report(failure.reason)
      void refresh().catch(report)
    })
    return () => {
      disposed = true
      for (const stop of unlisten) stop()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [refresh, report])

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
      catch (error) { flash(`已保存，读取最新状态失败 · ${errorText(error)}`, 'error') }
    }, confirmation === null)
  }

  function changeTheme(next: Theme) {
    if (next === theme || themeOverride || pending) return
    setThemeOverride(next)
    void save(config => ({ ...config, ui: { theme: next } }), '主题已保存')
      .catch(report).finally(() => setThemeOverride(null))
  }

  function changeSteps(change: (steps: Config['steps']) => Config['steps']) {
    return save(config => {
      const steps = change(config.steps)
      return steps === config.steps ? config : { ...config, steps }
    }, '任务链已保存')
  }

  const run: Run = (trigger, stepId) => perform(async () => {
    const request = { trigger, stepId: stepId ?? null }
    const marked = state?.config.steps.find(s => s.id === stepId)?.needs_admin
    const confirmed = trigger === 'single' && (!marked || state?.is_elevated) ? null : await call('manual_access', request)
    if (confirmed) {
      setAdminPrompt({ ...request, confirmed })
      return
    }
    await call('start_run', request)
    await refresh()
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
    finally { authorizing.current = false; void refresh().catch(report) }
  }
  const inspect = (cell: MatrixCell, name: string) => setEvidence({ cell, name })
  const today = beijingDateKey(new Date(now))
  const countdown = state?.countdown
  const activeLabel = countdown ? '收尾倒计时' : state?.stopping ? '正在中止' : state?.running ? '运行中' : state ? '空闲' : '正在连接'

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="brand"><span className="brand-icon"><Icon name="brand" size={27} /></span><strong>ChainPilot <span>· 链航</span></strong></div>
        <div className={`state-indicator${countdown ? ' state-countdown' : active ? ' state-active' : ''}`}><i />{activeLabel}</div>
      </div>
      <nav aria-label="主导航">{pageKeys.map(key => <button key={key} aria-current={page === key ? 'page' : undefined}
        onClick={() => navigate(key)}><Icon name={pages[key].icon} /><span>{pages[key].label}</span></button>)}</nav>
      <div className="sidebar-bottom">
        <div className="sidebar-label">外观</div>
        <div className="sidebar-tools">
          <div className="theme-tools" role="group" aria-label="主题">
            {themes.map(option => <IconButton key={option.value} icon={option.icon} label={option.label} pressed={theme === option.value}
              disabled={!state || pending} onClick={() => changeTheme(option.value)} />)}
          </div>
          <IconButton icon="folder" label="打开配置目录" disabled={!state} onClick={() => open(() => call('open_config_dir'))} />
        </div>
      </div>
    </aside>
    <main>
      <header className="page-head"><h1>{pages[page].label}</h1></header>
      {countdown && <section className="countdown" aria-label="收尾动作倒计时">
        <div><Icon name="clock" /><strong>即将{actionLabel[countdown.action]}</strong>
          <span>{Math.max(0, Math.ceil((countdown.deadline_ms - now) / 1000))} 秒</span></div>
        <button disabled={pending} onClick={() => perform(() => call('cancel_post_action'))}>取消收尾动作</button>
      </section>}
      {!state && <Empty icon="bolt" title={message?.kind === 'error' ? '读取状态失败' : '正在读取运行状态…'}>
        {message?.kind === 'error' && <button onClick={() => void refresh().catch(report)}><Icon name="refresh" />重新连接</button>}
      </Empty>}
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
        run={run} home={() => { setPage('today'); window.scrollTo(0, 0) }}
        settings={section => { setGuideSection(section ?? ''); setPage('settings') }} tasks={() => setPage('tasks')} />}
      {state && page === 'today' && <Dashboard guide={openGuide} state={state} now={now} pending={pending} run={run} inspect={inspect}
        edit={() => setPage('tasks')} abort={() => perform(() => call('abort_run'))} />}
      {state && page === 'history' && <History today={today} records={state.history} inspect={inspect}
        revision={JSON.stringify([state.history[0]?.id, state.config.steps.map(step => [step.id, step.name, step.group, step.icon, step.accent_color, step.avatar_path])])}
        openRun={id => open(() => call('open_history_log', { id }))} />}
      {state && page === 'tasks' && <Pipeline steps={state.config.steps} pending={pending} running={active}
        run={run} change={changeSteps} report={report} />}
      {state && page === 'logs' && <Logs lines={logs} pending={pending} flash={flash} open={() => open(() => call('open_log_dir'))}
        clear={() => perform(async () => {
          clearThrough.current = await call('clear_logs')
          setLogs(existing => mergeLogs(existing, [], clearThrough.current))
        })} />}
      {page === 'settings' && guideSection && <button className="guide-return" onClick={() => navigate('guide', destination)}>
        ← 返回新手指引</button>}
      {state && page === 'settings' && <Settings ref={settings} section={guideSection} config={state.config} pending={pending} flash={flash}
        save={values => save(config => ({ ...config, ...values }), null)} />}
    </main>
    {message && <div className={`toast ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
      <Icon name={message.kind === 'error' ? 'failure' : 'check'} /><span>{message.text}</span>
      <IconButton icon="close" label="关闭提示" onClick={() => setMessage(null)} />
    </div>}
    {evidence && <EvidenceDrawer key={JSON.stringify(evidence.cell)} {...evidence} close={() => setEvidence(null)} />}
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
