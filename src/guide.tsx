import { pageScroller } from './window-frame.tsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import { call } from './api.ts'
import { actionLabel } from './model.ts'
import { autoPlan, guideProgress, useDetected, wakeDetails } from './guide-model.ts'
import type { GuideItem, GuideReport } from './guide-model.ts'
import type { Config, Snapshot, WakeTaskStatus } from './model.ts'
import type { Run } from './dashboard.tsx'
import { Dialog, errorText, Icon, week } from './ui.tsx'

type Props = {
  state: Snapshot
  pending: boolean
  save: (change: (config: Config) => Config, message: string) => Promise<void>
  refreshState: () => Promise<void>
  destination: { page: number; step?: string } | null
  run: Run
  abort: () => void
  settings: (section?: string) => void
  home: () => void
  tasks: () => void
}

const days = (list: number[]) => list.length ? list.map(n => '周' + week[n - 1]).join('、') : '每天'
const unique = (choices: string[]) => choices.length === 1 ? choices[0]! : null

export function Guide({ state, pending, save, run, abort, refreshState, destination, settings, home, tasks }: Props) {
  const { steps, schedule: saved } = state.config
  const [page, setPage] = useState<number | null>(destination?.page ?? null)
  const [selected, setSelected] = useState<string | null>(destination?.step ?? null)
  const [candidate, setCandidate] = useState<GuideItem | null>(null)
  const [scan, setScan] = useState<GuideReport | null>(null)
  const [wake, setWake] = useState<WakeTaskStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [working, setWorking] = useState('')
  const [problem, setProblem] = useState('')
  const [time, setTime] = useState(saved.time_hhmm)
  const [weekly, setWeekly] = useState(saved.weekdays.length > 0)
  const [weekdays, setWeekdays] = useState(saved.weekdays)
  const [confirm, setConfirm] = useState<{ kind: 'auto' | 'manual' | 'trial' | 'remove' | 'run' | 'skip'; signature: string } | null>(null)
  const [privilegedTrial, setPrivilegedTrial] = useState(false)
  const [trial, setTrial] = useState<{ id: string; before?: string; config: string } | null>(null)
  const revision = useRef(0)
  const lock = useRef(false)
  const busy = pending || !!working || state.running || !!state.countdown
  const changed = JSON.stringify([steps, saved])
  const refresh = useCallback(async () => {
    const ticket = ++revision.current
    setLoading(true)
    const [report, task] = await Promise.allSettled([call('setup_guide'), call('get_wake_task_status')])
    if (ticket !== revision.current) return
    setScan(report.status === 'fulfilled' ? report.value : null)
    setWake(task.status === 'fulfilled' ? task.value : null)
    setLoading(false)
  }, [])
  useEffect(() => {
    if (working || state.running) return
    void refresh()
    const focus = () => { if (!lock.current) void refresh() }
    window.addEventListener('focus', focus)
    return () => { ++revision.current; window.removeEventListener('focus', focus) }
  }, [refresh, changed, state.history[0]?.id, working, state.running])

  const { enabled, broken, pathsReady, initial, matches } = guideProgress(state.config, scan?.missing, state.requires_admin, wake)
  useEffect(() => {
    if (!loading && scan) setPage(current => current ?? (saved.enabled && (!matches || (saved.allow_elevated && !scan.can_elevate)) && pathsReady ? 1 : initial))
  }, [loading, scan, initial, saved.enabled, matches, pathsReady])
  const current = page ?? 0
  const go = (index: number, id: string | null = null) => {
    setPage(index); setSelected(id); setCandidate(null); setTrial(null); setProblem('')
    pageScroller().scrollTo(0, 0)
  }
  const step = steps.find(s => s.id === selected)
  const index = step ? steps.indexOf(step) + 1 : 0
  const bad = !!scan?.missing.includes(index)
  const linked = scan?.items.find(i => i.step_ids.includes(selected ?? ''))
  const item = candidate ?? linked
  const diag = scan?.diagnostics.find(d => d.step === index)
  const latest = state.latest_step_runs.find(r => r.steps.some(s => s.id === selected))
  const result = trial && step && trial.id === step.id && trial.config === JSON.stringify(step) &&
    latest?.trigger === 'single' && latest.id !== trial.before ? latest.steps.find(s => s.id === selected) : null
  const success = result?.status === 'succeeded' && !diag && !state.running && !loading && !bad
  const schedule = autoPlan(saved, time, weekly ? weekdays : [], state.requires_admin)
  const valid = /^([01]\d|2[0-3]):[0-5]\d$/.test(time) && (!weekly || weekdays.length > 0)
  const elevated = schedule.allow_elevated
  const ready = pathsReady && (saved.enabled ? matches && (!state.requires_admin || saved.allow_elevated) && (!saved.allow_elevated || scan?.can_elevate) : saved.manual_only)
  const summary = enabled.map(s => s.name).join(' → ')
  const order = enabled.length ? <ol className="guide-order" aria-label="已启用步骤的执行顺序">
    {enabled.map((s, i) => <li key={s.id}><span aria-hidden="true">{i + 1}</span>{s.name}</li>)}
  </ol> : <p>还没选好游戏</p>
  const after = state.config.post_action.action === 'none' ? '运行结束后保持电脑当前状态。' : '全部成功后将' + actionLabel[state.config.post_action.action] + '。'
  const signature = JSON.stringify([state.config, schedule, selected, wake?.exists, wake?.current_install])
  const ask = (kind: NonNullable<typeof confirm>['kind']) => setConfirm({ kind, signature })
  const canAuto = valid && pathsReady && !!wake && !state.is_elevated && (!elevated || !!scan?.can_elevate)
  const foreign = !!wake?.exists && !wake.current_install
  const upcoming = days(schedule.weekdays) + ' 北京时间 ' + time
  const editable = !!step && !!item && !!step.setup_game && step.id === 'cp.' + item.id &&
    !step.pre_command && !step.post_command && !step.cleanup_processes.length
  const custom = !step?.setup_game || !linked || step.id !== 'cp.' + linked.id
  const retryAdmin = !state.is_elevated && !scan?.trials.includes(step?.id ?? '') && (!!step?.needs_admin ||
    (!!diag && ['access_denied', 'requires_elevation', 'consent_cancelled'].includes(diag.reason)))
  const remember = !!step && privilegedTrial && !scan?.admin_steps?.includes(step.id)
  const live = !!step && state.running && trial?.id === step.id
  const waiting = busy || loading

  async function work(message: string, fn: () => Promise<void>) {
    if (lock.current || busy) return
    lock.current = true
    setProblem('')
    setWorking(message)
    try { await fn() }
    catch (error) {
      const text = errorText(error)
      setProblem(text.includes('已取消 Windows 授权') ? '你取消了授权，原来的设置没有改变。想继续时再点一次。' : text)
    } finally { lock.current = false; setWorking('') }
  }

  function find(i: GuideItem, pick: 'game' | 'tool' | null, game = unique(i.games), tool = unique(i.tools)) {
    void work('正在查找游戏和助手…', async () => {
      const value = await call('find_game', { id: i.id, game, tool, pick })
      if (value) setCandidate(value)
    })
  }
  function connect(i: GuideItem) {
    void work('正在连接助手…', async () => {
      await save(c => {
        const next = useDetected(c, i, step?.id)
        if (next === c) throw new Error('已保留原有任务。这个步骤有自定义设置，无法直接替换。')
        return next
      }, '已连接助手，试跑后再启用')
      go(0, i.step!.id)
    })
  }
  function toggle(id: string, on: boolean, mark = false) {
    void work('正在保存…', async () => {
      await save(c => ({ ...c, steps: c.steps.map(s => s.id === id ? { ...s, enabled: on, ...(mark ? { needs_admin: true } : {}) } : s) }),
        on ? '已启用' : '已暂停这个游戏')
      go(on && (mark || !steps.some(s => !s.enabled && s.id !== id)) ? 1 : 0)
    })
  }

  function accept(kind: NonNullable<typeof confirm>['kind']) {
    setConfirm(null)
    if (kind === 'run') { home(); run('manual'); return }
    if (kind === 'skip' && step) { toggle(step.id, false); return }
    if (kind === 'trial' && step) {
      void work('正在启动助手…', async () => {
        setTrial({ id: step.id, before: latest?.id, config: JSON.stringify(step) })
        if (privilegedTrial) {
          const request = { trigger: 'single', stepId: step.id } as const
          const confirmed = await call('manual_access', request)
          if (!confirmed) throw new Error('试跑状态已改变，请重新确认。')
          // Keep the stop button usable while the separate worker runs.
          setWorking('')
          await call('run_once', { ...request, confirmed })
        } else await call('start_run', { trigger: 'single', stepId: step.id })
        await refreshState()
      })
      return
    }
    void work('请在 Windows 弹窗中确认，ChainPilot会自动检查结果…', async () => {
      if (kind === 'remove') {
        setWake(await call('remove_wake_task'))
        return
      }
      if (kind === 'manual') {
        await save(c => ({ ...c, schedule: { ...c.schedule, enabled: false, manual_only: true, allow_elevated: false } }), '已关闭自动运行')
      } else {
        const actual = await call('configure_auto', { expected: state.config, schedule, replaceExisting: foreign })
        setWake(actual)
        await refreshState()
        if (!wakeDetails(schedule, actual).matches) throw new Error('Windows 还没有确认新时间，请重试。')
      }
      go(2)
    })
  }

  function locate(i: GuideItem) {
    const game = unique(i.games)
    const tool = unique(i.tools)
    return <>
      <h2>{!game ? '找到' + i.name + '的游戏程序' : !tool ? '为' + i.name + '连接' + i.tool : '找到了' + i.name + '和' + i.tool}</h2>
      {!game ? <>
        <p>{i.games.length ? '这台电脑里有多个版本。点你平时玩的那个。' : '没在常用位置找到游戏。请选择平时启动游戏用的程序。'}</p>
        {i.games.map(path => <button key={path} className="choice" disabled={waiting} onClick={() => find(i, null, path)}>{path}</button>)}
        <button disabled={waiting} className="primary" onClick={() => find(i, 'game')}>选择游戏程序</button>
      </> : !tool ? <>
        {i.tools.length ? <><p>你平时用的是哪一个？</p>
          {i.tools.map(path => <button key={path} className="choice" disabled={waiting} onClick={() => find(i, null, game, path)}>{path}</button>)}</> : <>
          <p>ChainPilot可以从 GitHub 下载 {i.tool} {i.release.tag}，校验后解压到ChainPilot旁的 assistants 文件夹。不会替你启动游戏。</p>
          <button className="primary" disabled={waiting || state.is_elevated} onClick={() => void work('正在下载和校验 ' + i.tool + '，请保持窗口打开…', async () => {
            setCandidate(await call('install_tool', { id: i.id, game }))
          })}>下载并安装助手 · {Math.ceil(i.release.size / 1048576)} MB</button>
          {state.is_elevated && <p>下载助手需要普通权限。请退出ChainPilot后双击打开。</p>}
          {problem && <button disabled={waiting} onClick={() => void work('正在打开官方下载页…', () => call('open_setup_location', { id: i.id, website: true }))}>打开官方下载页</button>}
        </>}
        <button disabled={waiting} onClick={() => find(i, 'tool')}>我已安装，选择助手</button>
      </> : <>
        <p>{step ? '换好位置后会暂停这个游戏，试跑成功再启用。' : '先把助手连到ChainPilot，稍后再试跑。'}</p>
        <div className="guide-path">{game}<br />{tool}</div>
        <button disabled={waiting || !i.step} className="primary" onClick={() => connect(i)}>{step ? '使用新位置并暂停' : '连接助手'}</button>
        <button disabled={waiting} onClick={() => find(i, 'tool')}>换个助手</button>
      </>}
      {game && <button disabled={waiting} onClick={() => find(i, 'game')}>换个游戏位置</button>}
    </>
  }

  const others = scan?.items.filter(i => !i.step_ids.length) ?? []
  const first = broken[0] ?? steps.find(s => !s.enabled)
  return <div className="setup-guide simple-guide">
    <nav className="guide-rail" aria-label="设置进度">{['选游戏', '选时间', '完成'].map((name, n) => {
      const canReturn = n < current || (n === 0 && (step || candidate))
      const label = <><b aria-hidden="true">{n + 1}</b>{name}</>
      return <span key={name} aria-current={current === n ? 'step' : undefined}>
        {canReturn ? <button disabled={waiting} onClick={() => go(n)} title={n === 0 ? '返回游戏列表' : '返回选时间'}>{label}</button> : label}
      </span>
    })}</nav>
    <section className="panel guide-card">
      {working && <div role="status" className="guide-note">{working}</div>}
      {problem && <p role="alert">{problem}</p>}
      {!scan ? <>{loading ? <p>正在查找游戏和助手…</p> : <><h2>这次没能读到游戏列表</h2>
        <button className="primary" onClick={() => void refresh()}>再查一次</button></>}</> :
      current === 0 ? <>
        {candidate || (bad && editable && item) ? locate((candidate ?? item)!) :
        step ? <>
          <h2>{live ? '正在试跑' : success ? '游戏里的任务完成了吗？' : bad ? '找不到程序' : '试跑一次'} · {step.name}</h2>
          {live ? <><p>正在等助手完成。请留在电脑前，如果弹出 Windows 授权，请核对程序名称。</p>
            <button disabled={pending || state.stopping} onClick={abort}>停止试跑</button></> :
          bad ? <><p>这个步骤使用了自定义命令，ChainPilot会保留原设置。可以先跳过，继续设置其他游戏。</p>
            {step.enabled && <button className="primary" disabled={waiting} onClick={() => ask('skip')}>先跳过这个游戏</button>}
            <button onClick={tasks}>编辑原任务</button></> :
          success ? <>
            <p>助手已经正常退出。请确认游戏内的任务或奖励确实完成了。</p>
            {remember && <p>这次使用了管理员权限。记住后，ChainPilot会在运行这个任务前请求授权。自动运行需要单独确认。</p>}
            {saved.enabled && !step.enabled && <p>启用后会加入已有定时，{days(saved.weekdays)} 北京时间 {saved.time_hhmm} 执行。{saved.allow_elevated && '已有定时会以管理员身份运行这个任务。'}</p>}
            <button className="primary" disabled={waiting} onClick={() => remember ? toggle(step.id, true, true) : step.enabled ? go(0) : toggle(step.id, true)}>
              {remember ? '已完成，记住权限需求并启用' : step.enabled ? '已完成，返回游戏列表' : '已完成，启用这个游戏'}</button>
            {remember && <button disabled={waiting} onClick={() => go(0)}>保留原设置</button>}
            <button onClick={() => setTrial(null)}>没有完成，重新设置</button>
          </> : <>
            {diag && <div className="guide-note">{diag.reason === 'failed' ? '助手没有顺利完成。请先打开助手，确认已经登录并选好了任务，再回来试跑。' : retryAdmin ? '上次运行遇到权限问题。请核对程序后，点下面的按钮，只重试这一个任务。' : diag.reason === 'access_denied' || diag.reason === 'requires_elevation' ? '上次系统没有允许助手运行。请再试一次，并核对 Windows 授权弹窗。' : diag.reason === 'consent_cancelled' ? '上次取消了授权。再次试跑时，核对程序后在 Windows 弹窗中点「是」。' : diag.hint}</div>}
            {result && !diag && result.status !== 'succeeded' && <p role="alert">这次没跑完，请打开助手检查登录，再试一次。</p>}
            {item && !custom ? <>
              <p>{item.hint}</p>
              <p>先打开助手，登录并选好要做的任务。保存后退出助手，回到这里点「开始试跑」。</p>
              <button disabled={waiting} onClick={() => void work('正在打开助手…', () => call('open_assistant', { id: item.id }))}>打开{item.tool}设置</button>
            </> : <p>这是已有的任务。请核对下方程序，试跑只执行这个步骤。</p>}
            <button className="primary" disabled={waiting} onClick={() => { setPrivilegedTrial(retryAdmin); ask('trial') }}>{retryAdmin ? '用管理员权限试跑一次' : result || diag ? '重新试跑' : '开始试跑'}</button>
            {step.enabled && <button disabled={waiting} onClick={() => ask('skip')}>暂停这个游戏</button>}
            {editable && <button disabled={waiting} onClick={() => setCandidate(item!)}>更换位置</button>}
          </>}
        </> : <>
          <h2>{broken.length ? '有游戏需要重新连接' : steps.length ? '想运行哪些游戏？' : '先选一个想自动运行的游戏'}</h2>
          <p>{broken.length ? '点下面的游戏，ChainPilot会帮你重新找文件。' : steps.length ? '只会运行已启用的游戏。其他游戏可以以后再加。' : '点一个游戏，ChainPilot会帮你找游戏和助手。'}</p>
          {steps.map((s, n) => {
            const missing = scan.missing.includes(n + 1)
            return <div className="guide-row" key={s.id}><div><strong>{s.name}</strong>
              <small className={'tag ' + (missing ? 'guide-bad' : s.enabled ? 'guide-good' : '')}>{missing ? '缺少文件' : s.enabled ? '已启用' : '未启用'}</small></div>
              <button disabled={waiting} className={s === first && !pathsReady ? 'primary' : ''} onClick={() => go(0, s.id)}>
                {missing ? '重新连接' : s.enabled ? '试跑或暂停' : '设置并试跑'}</button></div>
          })}
          {pathsReady && <button disabled={waiting} className="primary" onClick={() => go(1)}>继续 · 已选 {enabled.length} 个</button>}
          {!!others.length && <div className="game-choices">{[...others].sort((a, b) => Number(!!b.games.length) - Number(!!a.games.length)).map(i =>
            <button key={i.id} disabled={waiting} onClick={() => setCandidate(i)}>
              <strong>{i.name}</strong><small>{i.games.length ? i.tools.length ? '已找到游戏和助手' : '已找到游戏' : '选择游戏位置'}</small>
              <Icon name="plus" size={18}/>
            </button>)}</div>}
          <footer><button disabled={waiting} onClick={() => void refresh()}><Icon name="refresh" />{loading ? '正在查找' : '重新查找'}</button>
            <button disabled={busy} onClick={tasks}>添加其他程序</button></footer>
        </>}
        {(step || candidate) && !live && <footer><button disabled={busy} onClick={() => go(0)}>← 返回游戏列表</button>
          {bad && editable && step?.enabled && <button disabled={waiting} onClick={() => ask('skip')}>先跳过这个游戏</button>}
          {step && !bad && <button disabled={busy} onClick={tasks}>编辑任务</button>}</footer>}
      </> : current === 1 ? <>
        <h2>{saved.enabled && !matches ? '让ChainPilot到点自动运行' : '希望什么时候运行？'}</h2>
        {order}
        {!pathsReady ? <button className="primary" onClick={() => go(0)}>先选好游戏</button> : <>
          <div className="guide-options">
            <label className="field">北京时间<input type="time" value={time} disabled={busy} onChange={e => setTime(e.target.value)} /></label>
            <label className="field">重复<select value={weekly ? 'weekly' : 'daily'} disabled={busy} onChange={e => setWeekly(e.target.value === 'weekly')}>
              <option value="daily">每天</option><option value="weekly">指定星期</option></select></label>
            {weekly && <div className="days">{week.map((day, i) => {
              const n = i + 1
              const active = weekdays.includes(n)
              return <button key={day} aria-label={'星期' + day} disabled={busy} aria-pressed={active}
                onClick={() => setWeekdays(active ? weekdays.filter(d => d !== n) : [...weekdays, n].sort())}>{day}</button>
            })}</div>}
          </div>
          {state.is_elevated ? <p role="alert">这是管理员窗口，不能在这里设置自动运行。请从托盘退出ChainPilot，再双击打开。</p> :
            elevated && !scan.can_elevate ? <p role="alert">当前 Windows 账户不能自动取得管理员权限。可以选手动运行，或切换到管理员账户。</p> :
            !wake ? <><p>暂时没能连接到 Windows，原来的设置会保留。</p><button disabled={waiting} onClick={() => void refresh()}>重新连接</button></> : <>
              <p>{!valid ? time ? '请选择至少一天。' : '先选一个时间。' : elevated ? 'ChainPilot会一起申请所需权限。Windows 确认后，以后到点无需再点。' : '设置后，ChainPilot即使关着也能到点启动。'}</p>
              <button className="primary" disabled={waiting || !canAuto} onClick={() => ask('auto')}>
                {wakeDetails(schedule, wake).matches && matches ? '确认时间' : saved.enabled ? '更新并检查自动运行' : '开启自动运行'}</button>
            </>}
          <button disabled={waiting} onClick={() => saved.enabled || wake?.exists ? ask('manual') : accept('manual')}>只在我点的时候运行</button>
        </>}
        <footer><button disabled={busy} onClick={() => go(0)}>← 更改游戏</button></footer>
      </> : <>
        <h2>{ready ? saved.enabled ? '自动运行已设置好' : '已设置为手动运行' : '还差一步'}</h2>
        {order}
        {ready ? <>
          {saved.enabled ? <>
            <div className="guide-note good"><Icon name="circleCheck" size={18}/>已向 Windows 核对 · {days(saved.weekdays)} 北京时间 {saved.time_hhmm} 开始</div>
            <p>可以关闭ChainPilot。到点请保持电脑开机或可唤醒，登录 Windows 并解锁桌面。</p>
          </> : <p>想跑时点「立即运行」。需要授权时，按 Windows 提示确认即可。</p>}
          <p>{after}</p>
          <button disabled={waiting} className="primary" onClick={home}>完成，回到首页</button>
          <button disabled={waiting} onClick={() => state.requires_admin && !state.is_elevated ? accept('run') : ask('run')}>立即运行一次</button>
          {!saved.enabled && wake?.exists && wake.current_install && <div className="guide-note">
            旧的 Windows 定时仍会唤醒电脑。<button disabled={waiting} onClick={() => ask('remove')}>移除旧定时</button></div>}
        </> : <>
          <p>{pathsReady ? 'Windows 自动运行还没有设置好。' : '请选好游戏并检查文件。'}</p>
          <button disabled={waiting} className="primary" onClick={() => go(pathsReady ? 1 : 0)}>继续设置</button>
        </>}
        <footer><button disabled={busy} onClick={() => go(0)}>更改游戏</button>
          <button disabled={busy} onClick={() => go(1)}>更改时间</button>
          <button disabled={busy} onClick={() => settings('启动与收尾动作')}>更改结束动作</button></footer>
      </>}
    </section>
    {confirm && <Dialog title={{ auto: '确认自动运行', manual: '关闭自动运行？', trial: '现在开始试跑？', remove: '移除旧定时？', run: '现在运行全部游戏？', skip: '暂停这个游戏？' }[confirm.kind]}
      close={() => setConfirm(null)}>
      <div className="dialog-content">
        {confirm.kind === 'auto' ? <>
          <strong>{upcoming}</strong><p>{summary}</p>
          <p>Windows 会提前一分钟启动ChainPilot。{after}</p>
          {elevated && <p>以后整条任务链都会使用管理员权限，包括脚本、前后置命令和清理操作。只授权你信任的程序。</p>}
          {foreign && <p role="alert">已有定时属于其他程序位置或账户。继续会替换它。</p>}
          <p>如果 Windows 询问是否允许更改，确认后点「是」。</p>
        </> : confirm.kind === 'trial' && step ? <>
          <strong>{step.name}</strong><code>{step.command} {step.args.join(' ')}</code>
          <p>会实际操作游戏。请先保存手头的工作，试跑结束后不会关机。</p>
          {privilegedTrial && <p>只有这一个任务会以管理员身份运行，包括它的前后置命令和清理操作。不会改变定时权限。</p>}
          {scan?.trials.includes(step.id) && !state.is_elevated && <p>Windows 会询问本次管理员授权。中止后可能需要你手动关闭助手。</p>}
          {(step.pre_command || step.post_command || step.cleanup_processes.length > 0) && <p>本次包含自定义命令或进程清理，请只运行可信任务。</p>}
        </> : confirm.kind === 'manual' ? <p>将关闭应用定时和自动管理员授权，保留原来的时间。{wake?.exists && '完成后可单独移除 Windows 唤醒。'}</p> :
          confirm.kind === 'remove' ? <p>Windows 会要求确认。已选游戏和助手会保留。</p> :
          confirm.kind === 'skip' ? <p>以后不会自动运行「{step?.name}」。需要时可重新试跑并启用。</p> :
          <p>{summary}。会真实操作电脑，{after}</p>}
        <div className="actions"><button onClick={() => setConfirm(null)}>取消</button>
          <button className="primary" disabled={waiting || signature !== confirm.signature || (confirm.kind === 'auto' && !canAuto)}
            onClick={() => accept(confirm.kind)}>{confirm.kind === 'auto' ? foreign ? '替换并授权' : elevated ? '同意并授权自动运行' : '确认开启' :
            { manual: '只手动运行', trial: '确认试跑', remove: '移除旧定时', run: '确认运行', skip: '暂停' }[confirm.kind]}</button></div>
      </div>
    </Dialog>}
  </div>
}
