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
import { needsRestart, wakeDetails } from './guide-model.ts'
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
  const [adminPrompt, setAdminPrompt] = useState<boolean | null>(null)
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
  const requestBusy = useRef(false)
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
    void call('launch_guide').then(open => { if (open && !disposed) setPage('guide') }).catch(report)
    void Promise.allSettled([
      listen('chainpilot:guide', () => { if (!disposed) setPage('guide') }).then(register),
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

  async function exclusive(work: () => Promise<void>) {
    if (requestBusy.current) throw new Error('正在处理上一项操作，请稍候')
    requestBusy.current = true
    setPending(true)
    try { await work() }
    finally { requestBusy.current = false; setPending(false) }
  }

  function perform(work: () => Promise<void>) { void exclusive(work).catch(report) }
  function open(work: () => Promise<void>) { void work().catch(report) }

  async function save(change: (config: Config) => Config, confirmation: string) {
    await exclusive(async () => {
      const snapshot = latestState.current
      if (!snapshot) return
      const config = change(snapshot.config)
      if (config === snapshot.config) return
      await call('save_config', { config })
      const updated = { ...(latestState.current ?? snapshot), config }
      latestState.current = updated
      setState(updated)
      flash(confirmation)
      try { await refresh() }
      catch (error) { flash(`已保存，读取最新状态失败 · ${errorText(error)}`, 'error') }
    })
  }

  function changeTheme(next: Theme) {
    if (next === theme || requestBusy.current) return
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

  const restart = () => perform(async () => {
    setAdminPrompt(null)
    if (!await call('relaunch_as_admin', { guide: page === 'guide' })) flash('已保留当前窗口')
  })

  const run: Run = (trigger, stepId) => perform(async () => {
    if (state && needsRestart(state.is_elevated, state.requires_admin, trigger)) {
      const schedule = state.config.schedule
      const wake = await call('get_wake_task_status').catch(() => null)
      setAdminPrompt(schedule.allow_elevated && wakeDetails(schedule, wake).matches)
      return
    }
    await call('start_run', { trigger, stepId: stepId ?? null })
    await refresh()
  })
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
        onClick={() => { setGuideSection(''); setPage(key); window.scrollTo(0, 0) }}><Icon name={pages[key].icon} /><span>{pages[key].label}</span></button>)}</nav>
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
      {adminPrompt !== null && <Dialog title="手动运行需要管理员权限" close={() => setAdminPrompt(null)}>
        <div className="dialog-content">
          <p>{adminPrompt ? '你的定时唤醒已就绪，不受影响。只是当前双击打开的是普通权限窗口，无法直接手动运行需提权游戏。'
            : '链里包含需管理员权限的游戏，当前普通窗口无法直接运行整条链。'}</p>
          <p>重启后请再点一次运行。</p>
          <div className="actions"><button onClick={() => setAdminPrompt(null)}>取消</button>
            <button className="primary" disabled={pending || active} onClick={restart}>以管理员身份重启</button></div>
        </div>
      </Dialog>}
      {state && page === 'guide' && <Guide state={state} pending={pending} save={save}
        restart={restart} logs={() => setPage('logs')} run={run} home={() => { setPage('today'); window.scrollTo(0, 0) }}
        settings={section => { setGuideSection(section ?? ''); setPage('settings') }} tasks={() => setPage('tasks')} report={report} />}
      {state && page === 'today' &&
        <button className="guide-entry panel" onClick={() => setPage('guide')}>
          <Icon name="target" /><strong>{state.config.steps.length ? '游戏配置与试跑' : '首次使用链航'}</strong>
          <span>查看进度，继续上次配置或检查运行方式</span><b>打开新手指引 →</b>
        </button>}
      {state && page === 'today' && <Dashboard restart={restart} state={state} now={now} pending={pending} run={run} inspect={inspect}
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
      {page === 'settings' && guideSection && <button className="guide-return" onClick={() => {
        setGuideSection(''); setPage('guide'); window.scrollTo(0, 0)
      }}>← 返回新手指引（请先保存修改）</button>}
      {state && page === 'settings' && <Settings section={guideSection} config={state.config} pending={pending} flash={flash}
        save={settings => save(config => ({ ...config, ...settings }), '设置已保存')} />}
    </main>
    {message && <div className={`toast ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
      <Icon name={message.kind === 'error' ? 'failure' : 'check'} /><span>{message.text}</span>
      <IconButton icon="close" label="关闭提示" onClick={() => setMessage(null)} />
    </div>}
    {evidence && <EvidenceDrawer key={JSON.stringify(evidence.cell)} {...evidence} close={() => setEvidence(null)} />}
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
