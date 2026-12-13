import { useCallback, useEffect, useRef, useState } from 'react'
import { call } from './api.ts'
import { activateDetected, addDetected, guideLabels, wakeDetails } from './guide-model.ts'
import type { GuideItem, SetupDiagnostic } from './guide-model.ts'
import type { Config, Snapshot, WakeTaskStatus } from './model.ts'
import type { Run } from './dashboard.tsx'
import { dateTime, Dialog, errorText, Icon, week } from './ui.tsx'

type Confirm = { type: 'trial' | 'enable'; item: GuideItem } | { type: 'wake' }
type Props = {
  state: Snapshot
  pending: boolean
  save: (change: (config: Config) => Config, message: string) => Promise<void>
  run: Run
  settings: () => void
  tasks: () => void
  report: (error: unknown) => void
}

export function Guide({ state, pending, save, run, settings, tasks, report }: Props) {
  const { steps, schedule: saved } = state.config
  const [frequency, setFrequency] = useState<'' | 'daily' | 'weekly'>('')
  const [chosenTime, setChosenTime] = useState('')
  const [selectedDays, setSelectedDays] = useState<number[]>([])
  const schedule = saved.enabled ? saved : {
    enabled: false, time_hhmm: chosenTime, weekdays: frequency === 'weekly' ? selectedDays : [],
  }
  const ready = saved.enabled || !!(chosenTime && (frequency === 'daily' || (frequency === 'weekly' && selectedDays.length)))
  const [items, setItems] = useState<GuideItem[]>([])
  const [diagnostics, setDiagnostics] = useState<SetupDiagnostic[]>([])
  const [wake, setWake] = useState<WakeTaskStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [problem, setProblem] = useState('')
  const [working, setWorking] = useState(false)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const revision = useRef(0)
  const enabled = steps.filter(step => step.enabled).length
  const busy = pending || working || state.running || !!state.countdown
  const { time, matches } = wakeDetails(schedule, wake)
  const changed = JSON.stringify(steps.map(s => [s.id, s.command, s.enabled, s.working_dir, s.setup_game]))
  const refresh = useCallback(async () => {
    const ticket = ++revision.current
    setLoading(true)
    const [scan, task] = await Promise.allSettled([call('setup_guide'), call('get_wake_task_status')])
    if (ticket !== revision.current) return
    setLoading(false)
    setItems(scan.status === 'fulfilled' ? scan.value.items : [])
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
      run('single', 'cp.' + action.item.id)
      return
    }
    if (action.type === 'enable') {
      await save(c => activateDetected(c, action.item), '已启用此步骤')
      return
    }
    if (!ready) return
    setWorking(true)
    try {
      if (!schedule.enabled) await save(c => ({ ...c, schedule: { ...schedule, enabled: true } }), '定时已保存')
      setWake(await call('register_wake_task', { time: schedule.time_hhmm, daysOfWeek: schedule.weekdays, replaceExisting: !!wake?.exists && !wake.current_install }))
      await refresh()
    } finally { setWorking(false) }
  }

  const found = items.filter(i => i.state !== 'missing_game')
  const days = schedule.weekdays.length ? schedule.weekdays.map(n => '周' + week[n - 1]).join('、') : '每天'
  return <div className="setup-guide">
    <section className="panel guide-card">
      <header>
        <div><h2>1　核对游戏和助手</h2><p>只检查已知位置。添加的步骤默认停用，现有任务不变。</p></div>
        <button onClick={() => void refresh()} disabled={loading || busy}><Icon name="refresh" />{loading ? '正在检查' : '重新检查'}</button>
      </header>
      {problem && <p role="alert">{problem}</p>}
      {!loading && !found.length && <p>没有找到支持的游戏。可以让 Agent 指定安装目录，或直接编排自己的程序。</p>}
      {found.map(item => <div key={item.id} className="guide-row">
        <div className="guide-summary">
          <div><strong>{item.name}</strong> <span>{item.tool}</span>
            <small className={'tag ' + (item.state === 'enabled' ? 'guide-good' : '')}>{item.interactive_only && item.state === 'pending' ? '需现场授权' : guideLabels[item.state]}</small></div>
          {item.state !== 'existing' && <p>{item.hint}</p>}
          {item.interactive_only && item.state !== 'existing' && <p>当前入口每次需要在场授权，不能直接加入后台定时。</p>}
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
    <section className="panel guide-card">
      <header><div><h2>2　登录并试跑</h2><p>在助手和游戏里自行登录、选择任务。若仍会弹窗或助手提前退出，请先保留停用状态。</p></div></header>
      {diagnostics.map(d => <div className="guide-row" key={d.step}>
        <div className="guide-summary">
          <strong>上次运行 · {dateTime.format(new Date(d.started_at))} · 第 {d.step} 步 {steps[d.step - 1]?.name}</strong>
          <p>{d.hint}{d.exit_code !== null && <>（退出码 {d.exit_code}）</>}</p>
        </div>
        <button onClick={tasks}>核对步骤</button>
      </div>)}
      {items.filter(i => ['pending', 'enabled'].includes(i.state)).map(item => {
        const stepId = 'cp.' + item.id
        const latest = state.latest_step_runs.flatMap(r => r.steps).find(s => s.id === stepId)
        return <div className="guide-row" key={stepId}>
          <div><strong>{item.name}</strong>
            <p>{state.current_step === stepId ? '正在执行' : latest ? latest.status === 'succeeded' ? '上次进程正常退出，请核对游戏内结果。' :
              latest.error || '上次未完成，请检查实时日志。' : '还没有运行记录'}</p></div>
          <div className="actions">
            <button disabled={busy || loading} onClick={() => setConfirm({ type: 'trial', item })}><Icon name="play" />单步试跑</button>
            {item.interactive_only ? <span className="tag">仅现场试跑</span> : item.state === 'pending' ? <button className="primary" disabled={busy || loading}
              onClick={() => setConfirm({ type: 'enable', item })}>确认并启用</button> : <span className="tag guide-good">已启用</span>}
          </div>
        </div>
      })}
      <footer><span>任务链已启用 {enabled} / {steps.length} 步{!enabled && '，启用后可登记自动启动。'}</span>
        <button disabled={!state.running || state.stopping} onClick={() => void call('abort_run').catch(report)}>中止运行</button></footer>
    </section>
    <section className="panel guide-card">
      <header><div><h2>3　选择运行方式</h2><p>{saved.enabled ? '已使用保存的定时设置。' : '现在只手动运行。需要自动运行时，再选择时间和运行日。'}游戏操作通常需要登录并解锁桌面。</p></div>
        <button onClick={settings}>更多定时设置</button></header>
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
        <button onClick={tasks}>保留手动运行</button>
      </div>}
      <div className="guide-schedule">
        {ready ? <div><small>{days} · 北京时间</small>
          <strong>{schedule.time_hhmm === '00:00' && '前一天 '}{time} 静默启动　→　{schedule.time_hhmm} 开跑</strong>
          <p>{matches ? '已登记。后台任务和倒计时结束后自动退出。' : schedule.enabled ? '软件内定时已开，Windows 自动启动尚未确认。' : '尚未打开定时。授权前将先保存定时设置。'}</p></div> : <span>选好时间和运行日后，可以申请 Windows 自动启动。</span>}
        <button className={matches ? '' : 'primary'} disabled={!ready || busy || loading || !enabled || matches || !wake}
          onClick={() => setConfirm({ type: 'wake' })}><Icon name={matches ? 'check' : 'shield'} />
          {working ? '等待系统确认' : matches ? '已授权' : '授权自动启动'}</button>
      </div>
    </section>
    {confirm && <Dialog title={confirm.type === 'wake' ? '确认 Windows 唤醒' : confirm.type === 'trial' ? '试跑 ' + confirm.item.name : '启用 ' + confirm.item.name} close={() => setConfirm(null)}>
      <div className="dialog-content">
        {confirm.type === 'wake' ? <>
          <p>保存{days}北京时间 {schedule.time_hhmm} 的定时，提前一分钟以普通权限启动。请在 Windows 弹窗中确认。取消授权后，软件内定时仍会保留。</p>
          {wake?.exists && !wake.current_install && <p>已有任务指向其他程序或账户，确认后会改为当前安装位置。</p>}
        </> : confirm.type === 'trial' ? <>
          {confirm.item.interactive_only && <p>此入口每次运行都需要管理员确认。只授权这一次，请核对下方路径。中止或超时只会停止等待，需自行关闭助手。</p>}
          <p>会启动真实助手，可能操作键鼠或弹出系统授权。请先保存手头工作，确认助手设置和游戏账号。</p>
          <code>{steps.find(s => s.id === 'cp.' + confirm.item.id)?.command}</code>
        </> : <p>请确认你已核对游戏账号，助手能够独立完成任务并退出，无需在运行时点确认。启用后它会参加下一次整链运行。</p>}
        <div className="actions"><button onClick={() => setConfirm(null)}>取消</button>
          <button className="primary" disabled={busy} onClick={() => void accept(confirm).catch(report)}>
            {confirm.type === 'trial' ? '开始试跑' : confirm.type === 'wake' ? '保存并请求授权' : '我已核对，启用'}
          </button></div>
      </div>
    </Dialog>}
  </div>
}
