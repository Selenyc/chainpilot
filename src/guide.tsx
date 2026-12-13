import { useCallback, useEffect, useRef, useState } from 'react'
import { call } from './api.ts'
import { actionLabel } from './model.ts'
import { checklist, trialPassed, activateDetected, addDetected, guideLabels, elevationLabel, elevationRisk, wakeDetails, wakeLevel } from './guide-model.ts'
import type { GuideMarks, GuideReport, GuideItem, SetupDiagnostic } from './guide-model.ts'
import type { Config, Snapshot, WakeTaskStatus } from './model.ts'
import type { Run } from './dashboard.tsx'
import { dateTime, Dialog, errorText, Icon, Switch, week } from './ui.tsx'

type Confirm = { type: 'trial' | 'enable'; item: GuideItem; stepId: string } | { type: 'wake' }
type Props = {
  state: Snapshot
  pending: boolean
  save: (change: (config: Config) => Config, message: string) => Promise<void>
  run: Run
  settings: (section?: string) => void
  home: () => void
  tasks: () => void
  report: (error: unknown) => void
}

export function Guide({ state, pending, save, run, settings, home, tasks, report }: Props) {
  const { steps, schedule: saved } = state.config
  const [frequency, setFrequency] = useState<'' | 'daily' | 'weekly'>('')
  const [chosenTime, setChosenTime] = useState('')
  const [selectedDays, setSelectedDays] = useState<number[]>([])
  const schedule = saved.enabled ? saved : {
    allow_elevated: saved.allow_elevated, enabled: false, time_hhmm: chosenTime, weekdays: frequency === 'weekly' ? selectedDays : [],
  }
  const ready = saved.enabled || !!(chosenTime && (frequency === 'daily' || (frequency === 'weekly' && selectedDays.length)))
  const [scanResult, setScan] = useState<GuideReport | null>(null)
  const items = scanResult?.items ?? []
  const [marks, setMarks] = useState<GuideMarks>({})
  const [review, setReview] = useState('')
  const storageKey = (profile: string) => 'chainpilot.guide.v1.' + profile
  function remember(patch: GuideMarks) {
    if (!scanResult) return
    const next = { ...marks, ...patch }
    setMarks(next)
    try { localStorage.setItem(storageKey(scanResult.keys.profile), JSON.stringify(next)) }
    catch { report('本机无法保存指引进度，关闭后需要重新确认。') }
  }
  const [diagnostics, setDiagnostics] = useState<SetupDiagnostic[]>([])
  const [wake, setWake] = useState<WakeTaskStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [problem, setProblem] = useState('')
  const [working, setWorking] = useState(false)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const revision = useRef(0)
  const enabled = steps.filter(step => step.enabled).length
  const busy = pending || working || state.running || !!state.countdown
  const { time, matches, mismatch } = wakeDetails(schedule, wake)
  const changed = JSON.stringify([steps, saved])
  const refresh = useCallback(async () => {
    const ticket = ++revision.current
    setLoading(true)
    const [scan, task] = await Promise.allSettled([call('setup_guide'), call('get_wake_task_status')])
    if (ticket !== revision.current) return
    setLoading(false)
    setScan(scan.status === 'fulfilled' ? scan.value : null)
    if (scan.status === 'fulfilled') {
      try { setMarks(JSON.parse(localStorage.getItem(storageKey(scan.value.keys.profile)) ?? '{}') ?? {}) }
      catch { setMarks({}) }
    }
    setDiagnostics(scan.status === 'fulfilled' ? scan.value.diagnostics : [])
    setWake(task.status === 'fulfilled' ? task.value : null)
    setProblem([scan, task].flatMap(r => r.status === 'rejected' ? [errorText(r.reason)] : []).join(' · '))
  }, [])
  useEffect(() => {
    void refresh()
    return () => { ++revision.current }
  }, [refresh, changed, state.history[0]?.id])

  async function accept(action: Confirm) {
    setConfirm(null)
    if (busy) return
    if (action.type === 'trial') {
      const game = games.find(g => g.step.id === action.stepId)
      if (!game?.path || !game.login || !game.tasks) return
      game.update({ verified: false, baseline: game.last?.id ?? '' })
      run('single', game.step.id)
      return
    }
    if (action.type === 'enable') {
      if (!games.some(g => g.step.id === action.stepId && g.tested && g.path)) return
      await save(c => activateDetected(c, action.item), '已启用此步骤')
      return
    }
    if (!ready || !enabled || loading) return
    setWorking(true)
    try {
      if (!schedule.enabled) await save(c => ({ ...c, schedule: { ...schedule, enabled: true } }), '定时已保存')
      setWake(await call('register_wake_task', { time: schedule.time_hhmm, daysOfWeek: schedule.weekdays, replaceExisting: !!wake?.exists && !wake.current_install }))
      await refresh()
    } finally { setWorking(false) }
  }

  const games = steps.flatMap((step, index) => {
    const item = items.find(i => i.step_ids.includes(step.id))
    if (!item) return []
    const key = scanResult?.keys.steps[step.id]
    if (!key) return []
    const mark = marks.games?.[key] ?? {}
    const update = (patch: typeof mark) => remember({ games: { ...marks.games, [key]: { ...mark, ...patch } } })
    const last = state.latest_step_runs.find(r => r.steps.some(s => s.id === step.id))
    const result = last?.steps.find(s => s.id === step.id)
    const passed = trialPassed(mark, last?.id, result?.status) && (last?.trigger === 'single' || !!mark.verified)
    const path = (item.state === 'existing' || !step.setup_game || ['pending', 'enabled'].includes(item.state)) && !scanResult?.missing.includes(index + 1)
    return [{ step, item, mark, update, path, last, passed, login: !!mark.login, tasks: !!mark.tasks,
      tested: passed && !!mark.verified, enabled: step.enabled, skipped: !step.enabled && (!!mark.skip || !!item?.interactive_only) }]
  })
  const selected = games.filter(g => !g.skipped)
  const broken = steps.filter((s, i) => s.enabled && scanResult?.missing.includes(i + 1))
  const requiresAdmin = games.some(g => g.enabled && g.item.requires_admin)
  const progress = checklist(selected, !!marks.environment, requiresAdmin ? saved.allow_elevated && matches : saved.enabled || !!marks.manual)
  const readyToRun = !loading && progress.complete && !broken.length && !selected.some(g => g.item?.interactive_only) && !!scanResult
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ block: 'start' })
  const found = items.filter(i => i.state !== 'missing_game')
  const days = schedule.weekdays.length ? schedule.weekdays.map(n => '周' + week[n - 1]).join('、') : '每天'
  const summary = steps.filter(s => s.enabled).map(s => s.name).join(' → ')
  const modeLabel = saved.enabled ? days + ' 北京时间 ' + saved.time_hhmm : '手动运行'
  const signature = JSON.stringify([steps, saved, state.config.post_action])
  return <div className="setup-guide">
    <section className="panel guide-card">
      <header><h2>{readyToRun ? '配置完成' : '新手配置'} · {progress.count} / {progress.entries.length}</h2>
        <span>{selected.filter(g => g.enabled && g.tested && g.path).length} / {selected.length} 款游戏就绪</span></header>
      <progress aria-label="必要设置进度" value={progress.count} max={progress.entries.length} />
      <div className="guide-list">{progress.entries.map(e => <button key={e.title} onClick={() => jump(e.target)}
        className={e.done ? 'checked' : ''}>{e.done ? '✓' : '○'}　{e.title}</button>)}</div>
      <p>点击任一项继续。进度保存在本机，未添加、已跳过和仅限现场试跑的游戏不计入整链。</p>
      {broken.length > 0 && <p role="alert">请到任务链修复路径失效的步骤　{broken.map(s => s.name).join('、')}</p>}
      {games.length > 0 && games.every(g => g.skipped) && <p>目前没有参加整链的游戏。需要现场授权的入口请在下方单步试跑，已跳过的游戏可以恢复。</p>}
      {readyToRun && <button className="primary" onClick={() => jump('finish')}>查看运行选择</button>}
      <div id="environment" className="guide-row">
        <div><strong>运行环境</strong><p>核对分辨率、运行库和桌面登录状态。缺少组件时请让 Agent 运行体检。</p></div>
        <div className="actions"><button onClick={() => settings('运行环境')}>环境设置</button>
          <button disabled={!scanResult || loading || busy} onClick={() => remember({ environment: !marks.environment })}>
            {marks.environment ? '已核对 · 撤销' : '我已核对环境'}</button></div>
      </div>
    </section>
    <section id="games" className="panel guide-card">
      <header>
        <div><h2>1　核对游戏和助手</h2><p>只检查已知位置。添加的步骤默认停用，现有任务不变。</p></div>
        <button onClick={() => void refresh()} disabled={loading || busy}><Icon name="refresh" />{loading ? '正在检查' : '重新检查'}</button>
      </header>
      <div className="setting-row">
        <div>{elevationLabel}<small>{elevationRisk} 此开关立即保存，仍需在第 3 步登记。</small></div>
        <Switch label={elevationLabel} checked={saved.allow_elevated} disabled={loading || busy}
          set={allow_elevated => void save(c => ({ ...c, schedule: { ...c.schedule, allow_elevated } }), '权限选择已保存，请核对 Windows 唤醒').catch(report)} />
      </div>
      {scanResult?.warnings.map((hint, i) => <p role="alert" key={i}>{hint}</p>)}
      {problem && <p role="alert">{problem}</p>}
      {!loading && !found.length && <p>没有找到支持的游戏。可以让 Agent 指定安装目录，或直接编排自己的程序。</p>}
      {found.map(item => <div key={item.id} className="guide-row">
        <div className="guide-summary">
          <div><strong>{item.name}</strong> <span>{item.tool}</span>
            <small className={'tag ' + (item.state === 'enabled' ? 'guide-good' : '')}>{item.interactive_only && item.state === 'pending' ? '需现场授权' : guideLabels[item.state]}</small></div>
          {item.state !== 'existing' && <p>{item.hint}</p>}
          {item.requires_admin && <p>{item.interactive_only ? '定时需要管理员权限，请先开启上方开关。' : '需管理员权限，请在第 3 步登记 Windows 唤醒。'}</p>}
          {item.state === 'existing' ? <p>已保留原有入口，不会重复添加。</p> :
            <details><summary>查看识别到的路径</summary>
              {[...item.games, ...item.tools].map(p => <code key={p}>{p}</code>)}
              {item.step && <code>{item.step.command} {item.step.args.join(' ')}</code>}
            </details>}
        </div>
        <div className="actions">
          {item.state === 'missing_tool' && <button onClick={() => void call('open_setup_location', { id: item.id, website: true }).catch(report)}>官方下载页</button>}
          {item.state === 'available' && item.step &&
            <button disabled={busy || loading} onClick={() => void save(c => addDetected(c, item), '已添加，试跑前请先完成登录').catch(report)}><Icon name="plus" />添加步骤</button>}
          {item.tools.length === 1 && item.state !== 'existing' &&
            <button onClick={() => void call('open_setup_location', { id: item.id, website: false }).catch(report)}><Icon name="folder" />助手目录</button>}
          {['broken', 'choose_tool', 'choose_game'].includes(item.state) && <button onClick={tasks}>手动核对</button>}
        </div>
      </div>)}
      <footer><span>{loading ? '正在读取安装目录…' : '识别到 ' + found.length + ' 项 · 其他程序可以手动添加'}</span>
        <button onClick={tasks}>管理任务链</button></footer>
    </section>
    <section id="trials" className="panel guide-card">
      <header><div><h2>2　登录并试跑</h2><p>在助手和游戏里自行登录、选择任务。若仍会弹窗或助手提前退出，请先保留停用状态。</p></div></header>
      {diagnostics.map(d => <div className="guide-row" key={d.step}>
        <div className="guide-summary">
          <strong>上次运行 · {dateTime.format(new Date(d.started_at))} · 第 {d.step} 步 {steps[d.step - 1]?.name}</strong>
          <p>{d.hint}{d.exit_code !== null && <>（退出码 {d.exit_code}）</>}</p>
        </div>
        <button onClick={tasks}>核对步骤</button>
      </div>)}
      {!games.length && <p>在上方添加游戏步骤后，逐项登录并选择任务。</p>}
      {games.map(game => {
        const { item, mark, update, last, passed, step } = game
        const skip = !step.enabled && !item?.interactive_only && <button disabled={busy || loading}
          onClick={() => update({ skip: !mark.skip })}>{mark.skip ? '恢复配置' : '暂时跳过'}</button>
        if (!item || !game.path || (mark.skip && !step.enabled)) return <div className="guide-row" key={step.id}>
          <strong>{step.name} · {mark.skip && !step.enabled ? '已跳过' : '请核对游戏和助手目录'}</strong>
          <div className="actions">{skip}<button onClick={() => jump('games')}>查看路径</button></div></div>
        const stepId = step.id
        const latest = state.latest_step_runs.flatMap(r => r.steps).find(s => s.id === stepId)
        return <div className="guide-row guide-trial" key={stepId}>
          <div className="actions"><strong>{item.tool}</strong>
            {item.state === 'existing' ? <button onClick={tasks}>核对手工步骤</button> :
              <button onClick={() => void call('open_setup_location', { id: item.id, website: false }).catch(report)}>打开助手目录</button>}
            {skip}</div>
          <p>{item.hint} 在助手里选好要执行的日常任务，保存后关闭助手再试跑。</p>
          <div className="actions">{(['login', 'tasks'] as const).map(key => <label key={key}>
            <input type="checkbox" checked={!!mark[key]} disabled={busy || loading} onChange={e =>
              update({ [key]: e.target.checked, baseline: last?.id ?? '', verified: false })} />
            {key === 'login' ? '已登录正确账号' : '已选好助手任务'}</label>)}</div>
          <div><strong>{item.name}</strong>
            <p>{state.run_progress?.step_id === stepId ? '正在执行' : latest ? latest.status === 'succeeded' ? '上次进程正常退出，请核对游戏内结果。' :
              latest.error || '上次未完成，请检查实时日志。' : '还没有运行记录'}</p></div>
          <div className="actions">
            {passed && <label><input type="checkbox" checked={!!mark.verified} disabled={busy || loading}
              onChange={e => update({ verified: e.target.checked })} />已核对游戏内结果</label>}
            {latest && !passed && <button onClick={() => settings('运行环境')}>核对环境</button>}
            <button disabled={busy || loading || !mark.login || !mark.tasks} onClick={() => setConfirm({ type: 'trial', item, stepId })}><Icon name="play" />单步试跑</button>
            {item.interactive_only ? <span className="tag">仅现场试跑</span> : !step.enabled && (!step.setup_game || item.state === 'existing') ? <button onClick={tasks}>去任务链核对并启用</button> : item.state === 'pending' ? <button className="primary" disabled={busy || loading || !game.tested}
              onClick={() => setConfirm({ type: 'enable', item, stepId })}>确认并启用</button> : <span className="tag guide-good">已启用</span>}
          </div>
        </div>
      })}
      <footer><span>任务链已启用 {enabled} / {steps.length} 步{!enabled && '，启用后可登记自动启动。'}</span>
        <button disabled={!state.running || state.stopping} onClick={() => void call('abort_run').catch(report)}>中止运行</button></footer>
    </section>
    <section id="mode" className="panel guide-card">
      <header><div><h2>3　选择运行方式</h2><p>{saved.enabled ? '已使用保存的定时设置。' : '现在只手动运行。需要自动运行时，再选择时间和运行日。'}游戏操作通常需要登录并解锁桌面。</p></div>
        <button onClick={() => settings('定时调度与休眠唤醒')}>更多定时设置</button></header>
      <p>Windows 唤醒权限 · {wakeLevel(wake)}{mismatch && '，与设置不一致，请重新登记。'}</p>
      {requiresAdmin && !matches && <p role="alert">需提权游戏不能靠普通托盘定时运行，请保存管理员权限并登记 Windows 唤醒。</p>}
      {!saved.enabled && <div className="guide-options">
        <label className="field">运行时间（北京时间）
          <input type="time" value={chosenTime} onChange={e => setChosenTime(e.target.value)} />
        </label>
        <label className="field">运行日
          <select value={frequency} onChange={e => setFrequency(e.target.value as typeof frequency)}>
            <option value="">请选择</option><option value="daily">每天</option><option value="weekly">指定星期</option>
          </select>
        </label>
        {frequency === 'weekly' && <div className="days">{week.map((day, i) => {
          const n = i + 1
          const active = selectedDays.includes(n)
          return <button key={n} aria-label={'星期' + day} aria-pressed={active} onClick={() =>
            setSelectedDays(active ? selectedDays.filter(d => d !== n) : [...selectedDays, n].sort())}>{day}</button>
        })}</div>}
        <button disabled={!scanResult || loading || busy} onClick={() => {
          setChosenTime(''); setSelectedDays([]); setFrequency(''); remember({ manual: true })
        }}>{marks.manual ? '已选择手动运行' : '保留手动运行'}</button>
        <button disabled={!ready || !enabled || busy || loading || requiresAdmin} onClick={() => void save(c => ({
          ...c, schedule: { ...schedule, enabled: true },
        }), '已保存应用内定时，请保持链航运行').catch(report)}>仅保存应用内定时</button>
      </div>}
      <div className="guide-schedule">
        {ready ? <div><small>{days} · 北京时间</small>
          <strong>{schedule.time_hhmm === '00:00' && '前一天 '}{time} 静默启动　→　{schedule.time_hhmm} 开跑</strong>
          <p>{matches ? '已登记。后台任务和倒计时结束后自动退出。' : schedule.enabled ? '软件内定时已开，Windows 自动启动尚未确认。' : '尚未打开定时。授权前将先保存定时设置。'}</p></div> : <span>选好时间和运行日后，可以申请 Windows 自动启动。</span>}
        <button className={matches ? '' : 'primary'} disabled={!ready || busy || loading || !enabled || matches || !wake || (requiresAdmin && !saved.allow_elevated)}
          onClick={() => setConfirm({ type: 'wake' })}><Icon name={matches ? 'check' : 'shield'} />
          {working ? '等待系统确认' : matches ? '已授权' : '授权自动启动'}</button>
      </div>
    </section>
    <section className="panel guide-card">
      <header><h2>可选设置</h2></header>
      {([['notification', '通知'], ['finish', '启动与收尾动作'], ['wake', 'Windows 后台自动启动']] as const).map(([key, title]) =>
        <div className="guide-row" key={key}>
          <div><strong>{title}</strong><p>{marks[key] ? '已跳过本项提醒' : key === 'notification' ?
            [state.config.notification.desktop_enabled && '桌面通知', state.config.notification.webhook_url && 'Webhook'].filter(Boolean).join('、') || '未开启'
            : key === 'finish' ? '结束后 · ' + actionLabel[state.config.post_action.action] :
            matches ? '已授权' : requiresAdmin ? '需登记管理员唤醒' : '未确认自动启动，应用内定时需要保持链航运行'}</p></div>
          <div className="actions">{!marks[key] && <button onClick={() => key === 'wake' ? jump('mode') : settings(title)}>设置</button>}
            <button disabled={busy || loading || !scanResult} onClick={() => remember({ [key]: !marks[key] })}>
              {marks[key] ? '已跳过 · 恢复' : '跳过'}</button></div>
        </div>)}
      <p>跳过只略过提醒，不会关闭已有设置。</p>
    </section>
    <section id="finish" className="panel guide-card">
      <header><h2>{readyToRun ? '配置完成' : '还需核对'}</h2></header>
      {readyToRun ? <>
        <strong>{modeLabel} · 共 {enabled} 步</strong>
        <p>整链包含所有已启用的步骤，包括手工添加的步骤。{summary}</p>
        {saved.enabled && <p>{matches ? 'Windows 自动启动已确认。' : '请保持链航运行，或返回上方申请 Windows 自动启动。'}</p>}
        <div className="actions">
          {!requiresAdmin && <button className="primary" disabled={busy || loading} onClick={() => setReview(signature)}>立即运行一次</button>}
          {saved.enabled && <button onClick={home}>等待定时运行</button>}
          <button onClick={home}>暂不运行</button>
        </div>
        {saved.enabled && <p>暂不运行只跳过这一次手动启动，已保存的定时仍然有效。</p>}
      </> : <div className="actions">{progress.entries.filter(e => !e.done).map(e =>
        <button key={e.title} onClick={() => jump(e.target)}>{e.title} →</button>)}
        {!!broken.length && <button onClick={tasks}>修复步骤</button>}</div>}
    </section>
    {review && <Dialog title="确认运行全部已启用步骤" close={() => setReview('')}>
      <div className="dialog-content"><p>{summary}</p>
        <p>将真实操作电脑。结束后的动作为「{actionLabel[state.config.post_action.action]}」。请先保存手头工作。</p>
        {saved.enabled && <p>手动运行不会取消已有定时。</p>}
        <div className="actions"><button onClick={() => setReview('')}>取消</button>
          <button className="primary" disabled={busy || loading || !readyToRun || signature !== review}
            onClick={() => { setReview(''); run('manual'); home() }}>确认运行整链</button></div>
      </div></Dialog>}
    {confirm && <Dialog title={confirm.type === 'wake' ? '确认 Windows 唤醒' : confirm.type === 'trial' ? '试跑 ' + confirm.item.name : '启用 ' + confirm.item.name} close={() => setConfirm(null)}>
      <div className="dialog-content">
        {confirm.type === 'wake' ? <>
          <p>保存{days}北京时间 {schedule.time_hhmm} 的定时，提前一分钟以{saved.allow_elevated ? '最高可用权限运行整条链' : '普通权限启动'}。请在 Windows 弹窗中确认。取消授权后，软件内定时仍会保留。</p>
          {wake?.exists && !wake.current_install && <p>已有任务指向其他程序或账户，确认后会改为当前安装位置。</p>}
        </> : confirm.type === 'trial' ? <>
          {confirm.item.requires_admin && <p>本次试跑可能请求管理员确认。请核对下方路径。中止或超时只会停止等待，需自行关闭助手。</p>}
          <p>会启动真实助手，可能操作键鼠或弹出系统授权。请先保存手头工作，确认助手设置和游戏账号。</p>
          <code>{steps.find(s => s.id === confirm.stepId)?.command}</code>
        </> : <p>请确认你已核对游戏账号，助手能够独立完成任务并退出，无需在运行时点确认。启用后它会参加下一次整链运行。</p>}
        <div className="actions"><button onClick={() => setConfirm(null)}>取消</button>
          <button className="primary" disabled={busy || loading} onClick={() => void accept(confirm).catch(report)}>
            {confirm.type === 'trial' ? '开始试跑' : confirm.type === 'wake' ? '保存并请求授权' : '我已核对，启用'}
          </button></div>
      </div>
    </Dialog>}
  </div>
}
