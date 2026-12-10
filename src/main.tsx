import { createRoot } from 'react-dom/client'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import appIcon from '../src-tauri/icons/icon.png'
import {
  actionLabel, duration, mergeLogs, moveStep, parseArgs, parseHeaders, statusLabel, triggerLabel,
} from './model.ts'
import type { Action, Config, LogLine, NotificationConfig, RunRecord, Snapshot, Step, Trigger } from './model.ts'
import './style.css'

type Page = 'pipeline' | 'logs' | 'history' | 'settings'
type StepEditor = { kind: 'edit'; step: Step } | { kind: 'delete'; step: Step }
const pages: { key: Page; label: string; subtitle: string; glyph: string }[] = [
  { key: 'pipeline', label: '任务链', subtitle: '按顺序运行你的桌面任务', glyph: '≋' },
  { key: 'logs', label: '实时日志', subtitle: '查看任务输出和运行事件', glyph: '›_' },
  { key: 'history', label: '历史战报', subtitle: '查看每次运行和步骤结果', glyph: '◷' },
  { key: 'settings', label: '设置', subtitle: '管理调度、通知和系统动作', glyph: '⚙' },
]
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const calendar = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
const phaseLabel = { pre: '前置', main: '主命令', post: '后置' }
const levelLabel: Record<string, string> = { info: '信息', stdout: '输出', stderr: '错误流', warning: '警告', error: '错误' }
const weekdays = ['一', '二', '三', '四', '五', '六', '日']

function newStep(): Step {
  return {
    id: crypto.randomUUID(), name: '', enabled: true, command: '', args: [],
    working_dir: null, timeout_minutes: 10, retry_count: 0, retry_delay_secs: 5,
    pre_command: null, post_command: null, cleanup_processes: [],
  }
}

function Switch({ label, checked, set, disabled }: { label: string; checked: boolean; set: (v: boolean) => void; disabled?: boolean }) {
  return <button type="button" role="switch" aria-label={label} aria-checked={checked}
    className="switch" disabled={disabled} onClick={() => set(!checked)}><span /></button>
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}

function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const element = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = element.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return <dialog ref={element} aria-labelledby="dialog-title" onCancel={close}>
    <div className="dialog-head"><h2 id="dialog-title">{title}</h2><button type="button" className="icon-button" onClick={close} aria-label="关闭">×</button></div>
    {children}
  </dialog>
}

function EditStep({ step, isNew, close, save, busy }: {
  step: Step; isNew: boolean; close: () => void; save: (step: Step) => Promise<void>; busy: boolean
}) {
  const [draft, setDraft] = useState(step)
  const [args, setArgs] = useState(JSON.stringify(step.args))
  const [cleanup, setCleanup] = useState(step.cleanup_processes.join('\n'))
  const [error, setError] = useState('')
  function update<K extends keyof Step>(field: K, value: Step[K]) {
    setDraft(previous => ({ ...previous, [field]: value }))
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    try {
      await save({
        ...draft, name: draft.name.trim(), command: draft.command.trim(), args: parseArgs(args),
        working_dir: draft.working_dir?.trim() || null,
        cleanup_processes: cleanup.split(/\r?\n/).map(name => name.trim()).filter(Boolean),
      })
      close()
    } catch (error) { setError(String(error instanceof Error ? error.message : error)) }
  }
  return <Modal title={isNew ? '新增步骤' : '编辑步骤'} close={close}>
    <form className="dialog-form" onSubmit={event => void submit(event)}>
      <Field label="步骤名称"><input autoFocus required value={draft.name} onChange={e => update('name', e.target.value)} /></Field>
      <Field label="执行程序" hint="输入 .exe 的绝对路径，或 PATH 中的程序名。">
        <input required placeholder="powershell.exe" value={draft.command} onChange={e => update('command', e.target.value)} />
      </Field>
      <Field label="参数" hint='使用 JSON 字符串数组，例如 ["-NoProfile","-File","C:\\Scripts\\task.ps1"]。'>
        <textarea className="code-field" rows={2} value={args} onChange={e => setArgs(e.target.value)} required />
      </Field>
      <Field label="工作目录" hint="留空时使用配置目录。"><input placeholder="C:\Scripts" value={draft.working_dir ?? ''} onChange={e => update('working_dir', e.target.value)} /></Field>
      <div className="form-grid three">
        <Field label="超时（分钟）"><input type="number" required min="1" max="1440" value={draft.timeout_minutes} onChange={e => update('timeout_minutes', e.target.valueAsNumber)} /></Field>
        <Field label="失败重试次数"><input type="number" required min="0" max="20" value={draft.retry_count} onChange={e => update('retry_count', e.target.valueAsNumber)} /></Field>
        <Field label="重试间隔（秒）"><input type="number" required min="0" max="3600" value={draft.retry_delay_secs} onChange={e => update('retry_delay_secs', e.target.valueAsNumber)} /></Field>
      </div>
      <div className="form-grid">
        <Field label="前置命令" hint="可选，由 cmd.exe 执行。"><textarea rows={2} value={draft.pre_command ?? ''} onChange={e => update('pre_command', e.target.value || null)} /></Field>
        <Field label="后置命令" hint="可选，由 cmd.exe 执行。"><textarea rows={2} value={draft.post_command ?? ''} onChange={e => update('post_command', e.target.value || null)} /></Field>
      </div>
      <Field label="失败时清理残留进程" hint="每行填写一个完整的 .exe 文件名。它也可能结束同一用户会话内的同名程序。">
        <textarea className="code-field" rows={2} value={cleanup} onChange={e => setCleanup(e.target.value)} />
      </Field>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" onClick={close}>取消</button><button className="primary" disabled={busy}>保存步骤</button></div>
    </form>
  </Modal>
}

function Settings({ config, save, call, busy, flash }: {
  config: Config; save: (config: Config) => Promise<void>; call: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  busy: boolean; flash: (text: string, kind?: 'error' | 'ok') => void;
}) {
  const [draft, setDraft] = useState(config)
  const [headers, setHeaders] = useState(JSON.stringify(config.notification.webhook_headers, null, 2))
  const notification = (patch: Partial<NotificationConfig>) => setDraft(value => ({ ...value, notification: { ...value.notification, ...patch } }))
  const schedule = (patch: Partial<Config['schedule']>) => setDraft(value => ({ ...value, schedule: { ...value.schedule, ...patch } }))
  const withHeaders = () => ({ ...draft.notification, webhook_headers: parseHeaders(headers) })
  async function submit(event: FormEvent) {
    event.preventDefault()
    try {
      await save({ ...draft, steps: config.steps, notification: withHeaders() })
      flash('设置已保存')
    } catch (error) { flash(error instanceof Error ? error.message : String(error), 'error') }
  }
  async function testNotification() {
    try {
      await call('test_notification', { config: withHeaders() })
      flash('测试通知已发送')
    } catch (error) { flash(error instanceof Error ? error.message : String(error), 'error') }
  }
  return <form className="settings" onSubmit={event => void submit(event)}>
    <div className="form-grid settings-grid">
      <section className="panel settings-panel">
        <h2>定时触发</h2>
        <div className="setting-row"><label>启用定时</label><Switch label="启用定时" checked={draft.schedule.enabled} set={enabled => schedule({ enabled })} /></div>
        <Field label="本地时间"><input type="time" required value={draft.schedule.time_hhmm} onChange={e => schedule({ time_hhmm: e.target.value })} /></Field>
        <div className="field"><span>运行星期</span><div className="days">{weekdays.map((day, i) => <button type="button" key={day}
          aria-label={'星期' + day} aria-pressed={draft.schedule.weekdays.includes(i + 1)}
          onClick={() => schedule({ weekdays: draft.schedule.weekdays.includes(i + 1) ? draft.schedule.weekdays.filter(n => n !== i + 1) : [...draft.schedule.weekdays, i + 1].sort() })}>{day}</button>)}</div>
          <small>全部留空时每天运行。</small>
        </div>
      </section>
      <section className="panel settings-panel">
        <h2>系统</h2>
        <div className="setting-row"><div>开机自启<small>登录 Windows 后启动到托盘。</small></div>
          <Switch label="开机自启" checked={draft.autostart} set={autostart => setDraft(value => ({ ...value, autostart }))} /></div>
        <div className="form-grid">
          <Field label="整链成功后"><select value={draft.post_action.action} onChange={e => setDraft(value => ({ ...value, post_action: { ...value.post_action, action: e.target.value as Action } }))}>
            {Object.entries(actionLabel).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></Field>
          <Field label="倒计时（秒）"><input type="number" required min="5" max="3600" value={draft.post_action.countdown_secs}
            onChange={e => setDraft(value => ({ ...value, post_action: { ...value.post_action, countdown_secs: e.target.valueAsNumber } }))} /></Field>
        </div>
        <button type="button" disabled={busy} onClick={() => void call('open_config_dir').catch(error => flash(String(error), 'error'))}>打开配置目录</button>
      </section>
    </div>
    <section className="panel settings-panel">
      <h2>通知</h2>
      <div className="setting-row"><label>桌面通知</label>
        <Switch label="桌面通知" checked={draft.notification.desktop_enabled} set={desktop_enabled => notification({ desktop_enabled })} />
      </div>
      <Field label="Webhook URL"><input type="url" placeholder="https://example.com/hooks/chainpilot" value={draft.notification.webhook_url} onChange={e => notification({ webhook_url: e.target.value })} /></Field>
      <div className="form-grid">
        <Field label="请求头" hint="JSON 对象，可填写鉴权请求头。"><textarea className="code-field" rows={5} value={headers} onChange={e => setHeaders(e.target.value)} /></Field>
        <Field label="请求体模板" hint="留空使用默认 JSON。变量有 status、summary、duration、succeeded、failed、failed_steps。">
          <textarea className="code-field" rows={5} placeholder={'{"text":"{{summary}}"}'} value={draft.notification.webhook_body_template}
            onChange={e => notification({ webhook_body_template: e.target.value })} /></Field>
      </div>
      <button type="button" disabled={busy} onClick={() => void testNotification()}>发送测试通知</button>
    </section>
    <div className="actions settings-actions"><button className="primary" disabled={busy}>保存设置</button></div>
  </form>
}

function Logs({ lines, open, clear }: { lines: LogLine[]; open: () => void; clear: () => void }) {
  const terminal = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [level, setLevel] = useState('')
  useEffect(() => {
    const el = terminal.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [lines, level])
  const shown = lines.filter(line => !level || line.level === level)
  return <section className="terminal-panel">
    <div className="terminal-bar"><div><strong>运行输出</strong><small>{shown.length} 行</small></div>
      <div className="actions"><select aria-label="按日志级别筛选" value={level} onChange={e => { follow.current = true; setLevel(e.target.value) }}>
        <option value="">全部级别</option>{Object.entries(levelLabel).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
        <button onClick={clear}>清空</button><button onClick={open}>打开日志目录</button></div>
    </div>
    <div className="terminal" ref={terminal} tabIndex={0} aria-label="实时日志输出"
      onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32 }}>
      {shown.length === 0 && <p className="terminal-empty">{lines.length ? '当前级别没有日志' : '运行日志将在这里显示'}</p>}
      {shown.map(line => {
        const color = line.step ? [...line.step].reduce((sum, char) => sum + char.codePointAt(0)!, 0) % 4 : 0
        return <div key={line.seq} className={'log-line ' + line.level}><time>{clock.format(new Date(line.time))}</time>
          <span className="log-level">{levelLabel[line.level] ?? line.level}</span>
          <span>{line.step && <span className={'log-step step-color-' + color}>[{line.step}] </span>}{line.message}</span></div>
      })}
    </div>
  </section>
}

function History({ records, open }: { records: RunRecord[]; open: (id: string) => void }) {
  if (!records.length) return <div className="empty panel"><span className="empty-mark">◷</span><h2>暂无运行记录</h2><p>运行结束后会生成一条战报。</p></div>
  return <div className="history-list">{records.map(record => <details className="panel record" key={record.id}>
    <summary><span className={'pill ' + record.status}>{statusLabel[record.status]}</span>
      <strong>{calendar.format(new Date(record.started_at))}</strong><span>{triggerLabel[record.trigger]}</span>
      <span>{duration(record.duration_ms)}</span><span>成功 {record.succeeded} · 失败 {record.failed}</span><span className="chevron" aria-hidden="true">⌄</span></summary>
    <div className="record-body">
      {record.steps.length > 0 && <div className="table-wrap"><table><thead><tr><th>步骤</th><th>结果</th><th>阶段</th><th>退出码</th><th>尝试次数</th><th>耗时</th></tr></thead>
        <tbody>{record.steps.map(step => <tr key={step.id}><td>{step.name}</td><td>{statusLabel[step.status]}</td><td>{phaseLabel[step.phase]}</td>
          <td>{step.exit_code ?? '—'}</td><td>{step.attempts}</td><td>{duration(step.duration_ms)}</td></tr>)}</tbody></table></div>}
      <div className="record-log"><code>{record.log_file}</code><button onClick={() => open(record.id)}>打开日志</button></div>
    </div>
  </details>)}</div>
}

function App() {
  const [page, setPage] = useState<Page>('pipeline')
  const [state, setState] = useState<Snapshot | null>(null)
  const [logs, setLogs] = useState<LogLine[]>([])
  const [editor, setEditor] = useState<StepEditor | null>(null)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState<{ text: string; kind: 'error' | 'ok' } | null>(null)
  const [time, setTime] = useState(Date.now)
  const clearThrough = useRef(0)
  const requestId = useRef(0)
  const requestBusy = useRef(false)
  const unflushed = useRef<LogLine[]>([])
  const frame = useRef<number | null>(null)
  const flash = useCallback((text: string, kind: 'error' | 'ok' = 'ok') => setMessage({ text, kind }), [])
  const refresh = useCallback(async () => {
    const id = ++requestId.current
    const next = await invoke<Snapshot>('get_state')
    if (id === requestId.current) {
      setState(next)
      setLogs(existing => mergeLogs(existing, next.logs, clearThrough.current))
    }
  }, [])
  useEffect(() => {
    let disposed = false
    const unlisten: (() => void)[] = []
    function register(stop: () => void) { if (disposed) stop(); else unlisten.push(stop) }
    const binds = [
      listen<LogLine>('chainpilot:log', event => {
        unflushed.current.push(event.payload)
        if (frame.current !== null) return
        frame.current = requestAnimationFrame(() => {
          frame.current = null
          const next = unflushed.current
          unflushed.current = []
          setLogs(existing => mergeLogs(existing, next, clearThrough.current))
        })
      }).then(register),
      listen('chainpilot:changed', () => { void refresh().catch(error => flash(String(error), 'error')) }).then(register),
      listen<string>('chainpilot:error', event => flash(event.payload, 'error')).then(register),
    ]
    void Promise.all(binds).then(() => { if (!disposed) return refresh() }).catch(error => flash(String(error), 'error'))
    return () => {
      disposed = true
      for (const stop of unlisten) stop()
      if (frame.current !== null) cancelAnimationFrame(frame.current)
    }
  }, [flash, refresh])

  const deadline = state?.countdown?.deadline_ms
  useEffect(() => {
    if (!deadline) return
    setTime(Date.now())
    const interval = window.setInterval(() => setTime(Date.now()), 150)
    return () => window.clearInterval(interval)
  }, [deadline])
  useEffect(() => {
    if (!message || message.kind === 'error') return
    const timer = window.setTimeout(() => setMessage(null), 3200)
    return () => window.clearTimeout(timer)
  }, [message])

  async function call(name: string, args?: Record<string, unknown>) {
    if (requestBusy.current) throw new Error('请稍候，正在处理上一个操作')
    requestBusy.current = true
    setPending(true)
    try { return await invoke(name, args) }
    finally { requestBusy.current = false; setPending(false) }
  }
  async function perform(name: string, args?: Record<string, unknown>) {
    try { await call(name, args) } catch (error) { flash(error instanceof Error ? error.message : String(error), 'error') }
  }
  async function save(config: Config) {
    await call('save_config', { config })
    await refresh()
  }
  async function changeSteps(change: (steps: Step[]) => Step[]) {
    if (!state) return
    await save({ ...state.config, steps: change(state.config.steps) })
  }
  function mutate(change: (steps: Step[]) => Step[]) {
    void changeSteps(change).catch(error => flash(error instanceof Error ? error.message : String(error), 'error'))
  }
  function run(trigger: Trigger, stepId?: string) { void perform('start_run', { trigger, stepId }) }
  async function clear() {
    try {
      clearThrough.current = Number(await call('clear_logs'))
      setLogs(existing => mergeLogs(existing, [], clearThrough.current))
    } catch (error) { flash(error instanceof Error ? error.message : String(error), 'error') }
  }

  const current = pages.find(entry => entry.key === page)!
  const steps = state?.config.steps ?? []
  const enabled = steps.filter(step => step.enabled).length
  const busy = Boolean(state?.running || state?.countdown)
  const isNew = editor ? !steps.some(step => step.id === editor.step.id) : false
  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><img src={appIcon} alt="" /><div><strong>ChainPilot</strong><span>链航</span></div></div>
      <nav aria-label="主导航">{pages.map(({ key, label, glyph }) => <button key={key} className={page === key ? 'selected' : ''}
        aria-current={page === key ? 'page' : undefined} onClick={() => setPage(key)}><span aria-hidden="true">{glyph}</span>{label}</button>)}</nav>
      <div className="sidebar-foot"><span>桌面自动化</span><small>v1.0.0</small></div>
    </aside>
    <main>
      <header className="page-head"><div><h1>{current.label}</h1><p>{current.subtitle}</p></div>
        {page === 'pipeline' && <button className="primary" disabled={!state || pending} onClick={() => setEditor({ kind: 'edit', step: newStep() })}>＋ 新增步骤</button>}
      </header>
      {state?.countdown && <div className="countdown" role="status">
        <div><strong>即将{actionLabel[state.countdown.action]}</strong><span>{Math.max(0, Math.ceil((state.countdown.deadline_ms - time) / 1000))} 秒</span></div>
        <button onClick={() => void perform('cancel_post_action')}>取消</button>
      </div>}
      {message && <div className={'notice ' + message.kind} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}
        <button aria-label="关闭提示" onClick={() => setMessage(null)}>×</button></div>}
      {!state && <div className="panel empty"><p>{message?.kind === 'error' ? '读取状态失败' : '正在读取运行状态…'}</p></div>}
      {state && page === 'pipeline' && <>
        <section className="overview panel">
          <div><span className="section-label">当前状态</span><strong className="run-state"><i className={busy ? 'active' : ''} />
            {state.countdown ? '等待收尾' : state.stopping ? '正在中止' : state.running ? state.current_step ?? '运行中' : '空闲'}</strong></div>
          <div><span className="section-label">下次定时</span><strong>{state.next_run ? calendar.format(new Date(state.next_run)) : '未安排'}</strong></div>
          <div className="actions overview-actions">
            <button disabled={pending || !state.running || state.stopping} onClick={() => void perform('abort_run')}>中止</button>
            <button className="primary" disabled={pending || busy || !enabled} onClick={() => run('manual')}><span aria-hidden="true">▶</span> 运行全部</button>
          </div>
        </section>
        <div className="list-head"><h2>步骤</h2><span>{enabled} 个启用 · 共 {steps.length} 个</span></div>
        {!steps.length && <div className="empty panel"><span className="empty-mark">≋</span><h2>任务链还是空的</h2><p>新增步骤后，ChainPilot 会按列表顺序运行。</p></div>}
        <div className="step-list">{steps.map((step, index) => <article key={step.id} className={'panel step-card' + (step.enabled ? '' : ' disabled-step')}>
          <div className="step-index" aria-label={'第 ' + (index + 1) + ' 步'}>{String(index + 1).padStart(2, '0')}</div>
          <div className="step-info"><h3>{step.name}</h3><code title={step.command}>{step.command}</code>
            <div className="step-meta"><span>{step.timeout_minutes} 分钟超时</span><span>重试 {step.retry_count} 次</span>
              {(step.pre_command || step.post_command) && <span>含前置或后置命令</span>}</div>
          </div>
          <div className="step-tools">
            <div className="actions"><Switch label={'启用 ' + step.name} checked={step.enabled} disabled={pending}
              set={enabled => mutate(list => list.map(item => item.id === step.id ? { ...item, enabled } : item))} />
              <button className="icon-button" title="上移" aria-label={'上移 ' + step.name} disabled={pending || index === 0} onClick={() => mutate(list => moveStep(list, step.id, -1))}>↑</button>
              <button className="icon-button" title="下移" aria-label={'下移 ' + step.name} disabled={pending || index === steps.length - 1} onClick={() => mutate(list => moveStep(list, step.id, 1))}>↓</button></div>
            <div className="actions step-buttons">
              <button disabled={pending || busy} onClick={() => run('single', step.id)}>试跑</button>
              <button disabled={pending || busy || !steps.slice(index).some(item => item.enabled)} onClick={() => run('resume', step.id)}>从此续跑</button>
              <button disabled={pending} onClick={() => setEditor({ kind: 'edit', step })}>编辑</button>
              <button className="delete" disabled={pending} onClick={() => setEditor({ kind: 'delete', step })}>删除</button>
            </div>
          </div>
        </article>)}</div>
      </>}
      {state && page === 'logs' && <Logs lines={logs} open={() => void perform('open_log_dir')} clear={() => void clear()} />}
      {state && page === 'history' && <History records={state.history} open={id => void perform('open_history_log', { id })} />}
      {state && page === 'settings' && <Settings config={state.config} save={save} call={call} busy={pending} flash={flash} />}
    </main>
    {editor?.kind === 'edit' && <EditStep key={editor.step.id} step={editor.step} isNew={isNew} busy={pending}
      close={() => setEditor(null)} save={step => changeSteps(list => isNew ? [...list, step] : list.map(item => item.id === step.id ? step : item))} />}
    {editor?.kind === 'delete' && <Modal title="删除步骤" close={() => setEditor(null)}>
      <div className="dialog-form"><p>删除「{editor.step.name}」？</p><div className="dialog-actions">
        <button onClick={() => setEditor(null)}>取消</button><button className="danger" disabled={pending} onClick={async () => {
          try { await changeSteps(list => list.filter(step => step.id !== editor.step.id)); setEditor(null) }
          catch (error) { setEditor(null); flash(error instanceof Error ? error.message : String(error), 'error') }
        }}>删除</button></div></div>
    </Modal>}
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
