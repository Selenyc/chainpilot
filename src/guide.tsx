import { useCallback, useEffect, useRef, useState } from 'react'
import { call } from './api.ts'
import { actionLabel } from './model.ts'
import { addDetected, guideLabels, guideProgress, needsRestart, wakeLevel } from './guide-model.ts'
import type { GuideReport } from './guide-model.ts'
import type { Config, Snapshot, WakeTaskStatus } from './model.ts'
import type { Run } from './dashboard.tsx'
import { Dialog, errorText, Icon, Switch, week } from './ui.tsx'

type Props = {
  state: Snapshot
  pending: boolean
  save: (change: (config: Config) => Config, message: string) => Promise<void>
  run: Run
  settings: (section?: string) => void
  home: () => void
  tasks: () => void
  logs: () => void
  restart: () => void
  report: (error: unknown) => void
}

const days = (list: number[]) => list.length ? list.map(n => '周' + week[n - 1]).join('、') : '每天'

export function Guide({ state, pending, save, run, settings, home, tasks, logs, restart, report }: Props) {
  const { steps, schedule: saved } = state.config
  const admin = state.requires_admin
  const [page, setPage] = useState<number | null>(null)
  const [scan, setScan] = useState<GuideReport | null>(null)
  const [wake, setWake] = useState<WakeTaskStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const [draft, setDraft] = useState({ ...saved, enabled: saved.enabled || !saved.manual_only })
  const [weekly, setWeekly] = useState(saved.weekdays.length > 0)
  const [confirm, setConfirm] = useState<{ kind: 'run' | 'wake'; signature: string } | null>(null)
  const revision = useRef(0)
  const busy = pending || working || state.running || !!state.countdown
  const changed = JSON.stringify([steps, saved])
  const signature = JSON.stringify([changed, state.config.post_action, draft])
  const refresh = useCallback(async () => {
    const ticket = ++revision.current
    setLoading(true)
    const [result, task] = await Promise.allSettled([call('setup_guide'), call('get_wake_task_status')])
    if (ticket !== revision.current) return
    setScan(result.status === 'fulfilled' ? result.value : null)
    setWake(task.status === 'fulfilled' ? task.value : null)
    setProblem([result, task].flatMap(r => r.status === 'rejected' ? [errorText(r.reason)] : []).join(' · '))
    setLoading(false)
  }, [])
  useEffect(() => {
    if (working) return
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, 60000)
    return () => { ++revision.current; window.clearInterval(timer) }
  }, [refresh, changed, state.history[0]?.id, working])

  const { enabled, broken, pathsReady, modeReady, initial, matches, mismatch, time } =
    guideProgress(state.config, scan?.missing, admin, wake)
  useEffect(() => {
    if (!loading && scan) setPage(current => current ?? initial)
  }, [loading, scan, initial])
  const current = page ?? 0
  const go = (index: number) => { setPage(index); window.scrollTo(0, 0) }
  const ready = pathsReady && modeReady
  const summary = enabled.map(s => s.name).join(' → ')
  const wakeInfo = !wake ? '无法读取 Windows 唤醒，请重新检查。'
    : !wake.exists ? '尚未登记 Windows 唤醒。'
    : !wake.current_install ? '已有任务指向其他程序或账户。'
    : !wake.enabled ? 'Windows 唤醒任务已停用。'
    : mismatch ? '任务的时间、运行日、权限或启动参数与已保存设置不符，请重新登记。'
    : !wake.wake_to_run ? '计划任务未开启唤醒电脑。' : '计划任务没有下次运行时间。'
  const wakeText = days(saved.weekdays) + ' 北京时间' + (saved.time_hhmm === '00:00' ? '前一天 ' : ' ') +
    time + ' 以' + wakeLevel(wake) + '静默拉起，' + saved.time_hhmm + ' 开始执行'
  const issues: [number, string][] = []
  if (!scan) issues.push([0, '尚未完成路径检查，请重新检查。'])
  else if (!enabled.length) issues.push([0, '请至少启用一个步骤。'])
  for (const step of broken) issues.push([0, step.name + ' 的程序或脚本路径失效。'])
  if (!modeReady) {
    if (!saved.enabled) issues.push([1, '请保存定时或确认仅手动运行。'])
    else {
      if (!saved.allow_elevated) issues.push([1, '请允许管理员权限无人值守运行。'])
      if (!matches || !saved.allow_elevated) issues.push([1, matches ? '请重新登记最高可用权限的 Windows 唤醒。' : wakeInfo])
    }
  }
  const valid = !!draft.time_hhmm && (!weekly || draft.weekdays.length > 0)
  const register = valid && pathsReady && !state.is_elevated && (!admin || draft.allow_elevated)
  const dirty = draft.enabled !== saved.enabled || (draft.enabled && (draft.time_hhmm !== saved.time_hhmm ||
    draft.allow_elevated !== saved.allow_elevated || draft.weekdays.join() !== saved.weekdays.join() || !valid))

  async function saveMode(withWake: boolean) {
    setConfirm(null)
    setNotice('')
    setWorking(true)
    try {
      const schedule = draft.enabled ? { ...draft, manual_only: false } : { ...saved, enabled: false, manual_only: true }
      await save(c => ({ ...c, schedule }), schedule.enabled ? '定时已保存' : '已选择仅手动运行')
      setDraft(schedule)
      setWeekly(schedule.weekdays.length > 0)
      if (withWake) {
        setWake(await call('register_wake_task', {
          time: schedule.time_hhmm, daysOfWeek: schedule.weekdays, replaceExisting: !!wake?.exists && !wake.current_install,
        }))
      }
      go(2)
    } catch (error) {
      if (errorText(error).includes('已取消 Windows 授权')) setNotice('已取消登记。定时设置已保存，请稍后重新登记 Windows 唤醒。')
      else throw error
    } finally { setWorking(false) }
  }

  return <div className="setup-guide">
    <nav className="guide-steps" aria-label="配置步骤">
      {['游戏与路径', '定时与权限', '就绪总览'].map((title, index) =>
        <button key={title} aria-current={current === index ? 'step' : undefined} onClick={() => go(index)}>
          <b className={[pathsReady, modeReady, ready][index] ? 'done' : ''}>
            {[pathsReady, modeReady, ready][index] ? '✓' : index + 1}</b>{title}
        </button>)}
    </nav>
    {problem && <div className="panel guide-card"><p role="alert">{problem}</p></div>}
    {loading && page === null ? <section className="panel guide-card">正在检查游戏路径和 Windows 唤醒…</section> :
    current === 0 ? <section className="panel guide-card">
      <header><h2>先确认要自动跑的游戏，确保每个步骤的程序路径都正常。</h2>
        <button disabled={busy || loading} onClick={() => void refresh()}><Icon name="refresh" />重新检查</button></header>
      <p>新添加的步骤默认停用。请先自行登录、选择助手任务，在任务链单步试跑后再启用。</p>
      {scan?.warnings.filter(hint => hint.includes('March7th')).map(hint => <p key={hint}>{hint}</p>)}
      {steps.map((step, index) => {
        const bad = scan?.missing.includes(index + 1)
        const item = scan?.items.find(i => i.step_ids.includes(step.id))
        return <div className="guide-row" key={step.id}>
          <div className="guide-summary"><strong>{step.name}</strong>
            <small className={'tag ' + (bad ? 'guide-bad' : scan && step.enabled ? 'guide-good' : '')}>
              {!scan ? '待检查' : bad ? '路径失效' : step.enabled ? '已就绪' : '未启用'}</small>
            <details><summary>查看路径</summary><code>{step.command} {step.args.join(' ')}</code>
              {step.setup_game && <code>{step.setup_game}</code>}</details>
          </div>
          <div className="actions">
            {item?.tools.length === 1 && <button onClick={() => void call('open_setup_location', { id: item.id, website: false }).catch(report)}>打开目录</button>}
            {bad && item && <button onClick={() => void call('open_setup_location', { id: item.id, website: true }).catch(report)}>官方下载页</button>}
            {(bad || !step.enabled) && <button onClick={tasks}>{bad ? '去任务链修复' : '去任务链查看'}</button>}
          </div>
        </div>
      })}
      {scan?.items.filter(i => !i.step_ids.length && !['missing_game', 'skipped'].includes(i.state)).map(item =>
        <div key={item.id} className="guide-row">
          <div><strong>{item.name} · {item.tool}</strong>
            <small className={'tag ' + (item.state === 'missing_tool' ? 'guide-bad' : '')}>{guideLabels[item.state]}</small>
            <p>{item.hint}</p>{[...item.games, ...item.tools].map(path => <p key={path}>{path}</p>)}</div>
          <div className="actions">
            {item.state === 'available' && item.step ?
              <button className="primary" disabled={busy || loading} onClick={() => void save(c => addDetected(c, item), '已添加，请在任务链试跑并启用').catch(report)}>一键添加</button>
              : item.state === 'missing_tool' ?
                <button onClick={() => void call('open_setup_location', { id: item.id, website: true }).catch(report)}>官方下载页</button>
                : <button onClick={tasks}>去任务链修复</button>}
          </div>
        </div>)}
      <footer><div><button onClick={tasks}>管理任务链</button> {issues.find(([index]) => index === 0)?.[1]}</div>
        <button className="primary" onClick={() => go(1)}>下一步：定时与权限 →</button></footer>
    </section> :
    current === 1 ? <section className="panel guide-card">
      <header><h2>设置每天自动跑的时间</h2>
        <button disabled={busy || loading} onClick={() => void refresh()}>重新检查</button></header>
      <p>如果包含原神、星铁、鸣潮、异环或崩坏3，需要开启管理员无人值守并登记 Windows 唤醒。</p>
      <div className="guide-modes actions">
        <button aria-pressed={draft.enabled} onClick={() => setDraft({ ...draft, enabled: true })}>定时自动运行（推荐）</button>
        <button aria-pressed={!draft.enabled} onClick={() => setDraft({ ...draft, enabled: false })}>仅手动运行</button>
      </div>
      {draft.enabled ? <>
        <div className="guide-options">
          <label className="field">运行时间（北京时间）
            <input type="time" value={draft.time_hhmm} onChange={e => setDraft({ ...draft, time_hhmm: e.target.value })} />
          </label>
          <label className="field">运行日
            <select value={weekly ? 'weekly' : 'daily'} onChange={e => {
              setWeekly(e.target.value === 'weekly')
              setDraft({ ...draft, weekdays: [] })
            }}><option value="daily">每天</option><option value="weekly">指定星期</option></select>
          </label>
          {weekly && <div className="days">{week.map((day, i) => {
            const n = i + 1
            const active = draft.weekdays.includes(n)
            return <button key={day} aria-label={'星期' + day} aria-pressed={active} onClick={() => setDraft({ ...draft,
              weekdays: active ? draft.weekdays.filter(d => d !== n) : [...draft.weekdays, n].sort(),
            })}>{day}</button>
          })}</div>}
        </div>
        {(admin || saved.allow_elevated) && <div className="setting-row">
          <div>允许管理员权限无人值守运行<small>整条链的程序、脚本、前后置命令和清理都可能以管理员身份执行，不会逐次询问。请只用可信配置。</small></div>
          <Switch label="允许管理员权限无人值守运行" checked={draft.allow_elevated} disabled={busy}
            set={allow_elevated => setDraft({ ...draft, allow_elevated })} />
        </div>}
        <div className="actions">
          <button className="primary" disabled={busy || loading || !register}
            onClick={() => setConfirm({ kind: 'wake', signature })}>保存并登记 Windows 唤醒</button>
          {!admin && <button disabled={busy || !valid} onClick={() => void saveMode(false).catch(report)}>仅保存应用内定时</button>}
        </div>
        {notice && <p role="status">{notice}</p>}
        {!valid && <p>请选择运行时间和运行日。</p>}
        {!pathsReady && <p>登记前请先完成第 1 步。</p>}
        {admin && !draft.allow_elevated && <p>这条链需要开启上方权限才能登记。</p>}
        {state.is_elevated && <p>请从托盘退出，再以普通权限打开链航登记唤醒。</p>}
        {!admin && <p>只用应用内定时需保持链航运行。登记 Windows 唤醒后可以退出软件。</p>}
        <div className={'guide-result ' + (matches ? 'ready' : '')}>
          <strong>{matches ? '✓ 已登记 Windows 唤醒：' + wakeText : !saved.enabled && wake?.exists ?
            '应用定时已关闭，Windows 仍有旧任务。' : wakeInfo}</strong>
          {dirty && <p>这里显示已保存的状态。上面的修改还没有保存。</p>}
        </div>
      </> : <>
        <p>确认后将关闭应用定时，保留原来的时间和星期。{wake?.exists && '已有 Windows 任务仍会唤醒电脑，可在设置中移除。'}</p>
        <div className="actions"><button className="primary" disabled={busy} onClick={() => void saveMode(false).catch(report)}>确认仅手动运行</button>
          {wake?.exists && <button onClick={() => settings('定时调度与休眠唤醒')}>管理 Windows 唤醒</button>}</div>
      </>}
      <footer><button onClick={() => go(0)}>← 上一步</button>
        <button onClick={() => go(2)}>下一步：查看是否就绪 →</button></footer>
    </section> : <>
      <section className={'panel guide-card guide-result ' + (ready ? 'ready' : 'attention')}>
        <header><h2>{ready ? '✓ 已全部设置完成' : '还有 ' + issues.length + ' 项需要处理'}</h2>
          <button disabled={busy || loading} onClick={() => void refresh()}>重新检查</button></header>
        {ready ? <>
          {!saved.enabled ? <strong>所有已启用步骤路径正常，随时可以在首页点击运行。</strong>
            : matches ? <>
              <strong>现在可以直接关闭窗口，不需要挂着软件。</strong>
              <p>系统会在{wakeText}这 {enabled.length} 步。请保持账户登录，操作桌面时需解锁。</p>
              {state.is_elevated && !saved.allow_elevated && <p>当前管理员窗口不执行普通定时，请从托盘退出，避免挡住普通唤醒。</p>}
            </> : <>
              <strong>仅应用内定时，请保持链航运行。</strong>
              {state.is_elevated && !saved.allow_elevated && <p>当前管理员窗口无法执行普通定时，请从托盘退出后用普通权限重新打开。</p>}
              <p>{days(saved.weekdays)} 北京时间 {saved.time_hhmm} 执行。{wakeInfo}</p>
              <button onClick={() => go(1)}>登记 Windows 唤醒</button>
            </>}
          <p>{summary}</p>
          {!saved.enabled && wake?.exists && <p>应用定时已关闭。Windows 仍有唤醒任务，可到设置中移除。</p>}
        </> : issues.map(([index, text], i) => <div className="guide-row" key={i}>{text}
          <button onClick={() => go(index)}>去处理</button></div>)}
        {dirty && (saved.enabled || saved.manual_only) && <p>总览按已保存的配置显示。第 2 步还有未保存的修改。</p>}
      </section>
      {!!scan?.diagnostics.length && <section className="panel guide-card guide-result attention">
        <strong>上次运行出现问题，不影响配置就绪判断</strong>
        {scan.diagnostics.map(d => <p key={d.step}>第 {d.step} 步 · {d.hint || d.reason}</p>)}
        <div className="actions"><button onClick={logs}>查看日志</button><button onClick={tasks}>核对步骤</button></div>
      </section>}
      <section className="panel guide-card">
        <header><h2>想现在试跑一下？</h2></header>
        {needsRestart(state.is_elevated, admin, 'manual') ?
          <><p>当前是普通权限窗口，想现在手动跑整链需要先以管理员身份重启。重启后请再点运行。</p>
            <button className="primary" disabled={busy} onClick={restart}>以管理员身份重启</button></> :
          <button className="primary" disabled={busy || loading || !pathsReady}
            onClick={() => setConfirm({ kind: 'run', signature })}>立即运行一次</button>}
        <div className="actions"><button onClick={home}>返回首页</button><button onClick={tasks}>去任务链单步试跑</button></div>
      </section>
      <details className="panel guide-card"><summary>其他可选设置</summary>
        <div className="actions"><button onClick={() => settings('通知')}>通知</button>
          <button onClick={() => settings('启动与收尾动作')}>跑完后关机或休眠</button>
          <button onClick={() => settings('运行环境')}>运行环境设置</button></div>
      </details>
    </>}
    {confirm && <Dialog title={confirm.kind === 'wake' ? '确认 Windows 唤醒' : '确认运行全部已启用步骤'} close={() => setConfirm(null)}>
      <div className="dialog-content">
        {confirm.kind === 'wake' ? <>
          <p>{days(draft.weekdays)} 北京时间 {draft.time_hhmm} 开跑，提前一分钟以{draft.allow_elevated ? '最高可用权限' : '普通权限'}启动。取消 Windows 授权后，已保存的定时仍会保留。</p>
          {wake?.exists && !wake.current_install && <p>已有任务指向其他程序或账户，确认后会改为当前安装位置。</p>}
        </> : <><p>{summary}</p><p>将真实操作电脑。结束后的动作为「{actionLabel[state.config.post_action.action]}」。请先保存手头工作。</p></>}
        <div className="actions"><button onClick={() => setConfirm(null)}>取消</button>
          <button className="primary" disabled={busy || loading || signature !== confirm.signature || (confirm.kind === 'wake' ? !register : !pathsReady)}
            onClick={() => {
              if (confirm.kind === 'wake') void saveMode(true).catch(report)
              else { setConfirm(null); run('manual'); home() }
            }}>{confirm.kind === 'wake' ? '保存并请求授权' : '确认运行整链'}</button></div>
      </div>
    </Dialog>}
  </div>
}
