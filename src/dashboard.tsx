import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { actionLabel, beijingDateKey, duration, statusLabel, stepStatusLabel, summarizeToday } from './model.ts'
import type { MatrixCell, Snapshot, Trigger } from './model.ts'
import { batchKey, batchRows, groupOf, issue, queueView, scopes, timecode } from './queue.ts'
import type { Batch, Scope, TaskRow } from './queue.ts'
import { ScheduleCheck } from './schedule-check.tsx'
import { accentStyle, Dialog, Empty, Icon, StepAvatar, statusIcons } from './ui.tsx'
import type { IconName } from './ui.tsx'

export type Run = (trigger: Exclude<Trigger, 'schedule'>, stepId?: string, reviewed?: string) => void
export type Inspect = (cell: MatrixCell, name: string) => void
const dateLabel = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', timeZone: 'Asia/Shanghai' })
const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'short', timeZone: 'Asia/Shanghai' })
const symbols: Record<TaskRow['status'], IconName> = {
  ...statusIcons, succeeded: 'circleCheck', failed: 'circleX', disabled: 'pause', waiting: 'clock',
}
const stepNumber = (index: number) => String(index + 1).padStart(2, '0')

type Review = {
  trigger: Batch
  stepId?: string
  items: ReturnType<typeof batchRows>
  visible: Set<string>
  day: string
  post: Snapshot['config']['post_action']
}

function RunReview({ review, close, confirm }: { review: Review; close: () => void; confirm: () => void }) {
  const { trigger, items, visible, post } = review
  const hidden = items.filter(({ row }) => !visible.has(row.step.id)).length
  const description = {
    unfinished: '运行今天尚未成功的启用步骤，包含有警告的步骤。',
    manual: '运行整条任务链中所有已启用的步骤，包含今天已成功的步骤。',
    resume: '从所选位置开始，依次运行后面所有已启用的步骤，包含已成功的步骤。',
  }
  return <Dialog title="确认运行范围" close={close}>
    <div className="dialog-content run-review">
      <div>
        <h3>将按任务链顺序运行 {items.length} 步</h3>
        <p>{description[trigger]}</p>
      </div>
      <p className={hidden ? 'outside-filter' : 'muted'}>{hidden
        ? <>其中 <strong>{hidden} 步</strong> 被当前筛选隐藏，也会运行。</>
        : '本次要运行的步骤都在筛选结果中。'}</p>
      <ol className="review-list" aria-label="本次运行清单" tabIndex={0}>
        {items.map(({ row, index }) => <li key={row.step.id} value={index + 1}>
          <span className="review-index">{stepNumber(index)}</span>
          <span><strong>{row.step.name}</strong><small>{groupOf(row)} · {stepStatusLabel[row.status]}</small></span>
          {!visible.has(row.step.id) && <span className="outside-label">筛选外</span>}
        </li>)}
      </ol>
      {post.action !== 'none' && <p className="post-warning"><Icon name="clock" size={16}/>全部成功后，倒计时 {post.countdown_secs} 秒将{actionLabel[post.action]}。</p>}
      <div className="dialog-actions">
        <button data-initial-focus onClick={close}>取消</button>
        <button className="primary" onClick={confirm}><Icon name="play" size={16}/>确认运行 {items.length} 步</button>
      </div>
    </div>
  </Dialog>
}

const issueKinds = ['failed', 'timed_out', 'warning', 'aborted'] as const

function TodayIssues({ issues, locked, locate, guide }: {
  issues: ReturnType<typeof queueView>['issues']
  locked: boolean
  locate: (id: string) => void
  guide: (page: number, step?: string) => void
}) {
  const [open, setOpen] = useState(false)
  const resultOf = (row: TaskRow) => row.today?.status ?? row.status
  return <div className="today-issues">
    <button className="issue-toggle" aria-expanded={open} aria-controls="issue-list" onClick={() => setOpen(!open)}>
      <strong>今日异常 {issues.length} 项</strong>
      <span className="issue-kinds">
        {issueKinds.map(kind => {
          const count = issues.filter(({ row }) => row.today?.status === kind).length
          return count > 0 && <span key={kind} className={'tone-' + kind}>
            <Icon name={symbols[kind]} size={15}/>{kind === 'warning' ? '警告' : statusLabel[kind]}
            <b className="issue-count">{count}</b>
          </span>
        })}
      </span>
      <span className="issue-link">{open ? '收起' : '查看详情'}<Icon name="chevron" size={15}/></span>
    </button>
    <ul id="issue-list" hidden={!open}>
      {issues.map(({ row, index }) => <li key={row.step.id} className={'tone-' + resultOf(row)}>
        <span className="issue-index">{stepNumber(index)}</span>
        <div className="issue-copy">
          <strong>{row.step.name}</strong>
          <span>{row.status === 'running' ? '重试中 · 上次' : ''}{stepStatusLabel[resultOf(row)]}</span>
          <p>{row.today?.error}</p>
        </div>
        <div className="actions">
          <button className="text-button" onClick={() => locate(row.step.id)}>定位到任务</button>
          <button disabled={locked} onClick={() => guide(0, row.step.id)}>处理并试跑<Icon name="arrow" size={14}/></button>
        </div>
      </li>)}
    </ul>
  </div>
}

function Status({ value, live }: { value: TaskRow['status']; live: boolean }) {
  return <span className={'row-status tone-' + value}><Icon name={symbols[value]} size={16}/>{live && value === 'waiting' ? '未记录' : stepStatusLabel[value]}</span>
}

function Sequence({ rows, locate, selected }: {
  rows: TaskRow[]; locate: (id: string) => void; selected: string | null
}) {
  const rail = useRef<HTMLDivElement>(null)
  const current = rows.findIndex(row => row.status === 'running')
  useLayoutEffect(() => {
    const track = rail.current
    const node = track?.children[current]
    if (!track || !node || track.scrollWidth <= track.clientWidth) return
    track.scrollLeft += node.getBoundingClientRect().left - track.getBoundingClientRect().left - (track.clientWidth - node.clientWidth) / 2
  }, [current])

  const [edges, setEdges] = useState({ before: false, after: false })
  useLayoutEffect(() => {
    const track = rail.current
    if (!track) return
    function update() {
      if (!track) return
      const before = track.scrollLeft > 1
      const after = track.scrollWidth - track.clientWidth - track.scrollLeft > 1
      setEdges(old => old.before === before && old.after === after ? old : { before, after })
    }
    const observer = new ResizeObserver(update)
    observer.observe(track)
    track.addEventListener('scroll', update)
    update()
    return () => {
      observer.disconnect()
      track.removeEventListener('scroll', update)
    }
  }, [rows])

  function shift(direction: number) {
    const track = rail.current!
    track.scrollLeft += direction * Math.max(60, track.clientWidth - 110)
  }
  const overflow = edges.before || edges.after
  return <div className="sequence-wrap">
    {overflow && <button className="shift before" aria-label="查看前面的步骤" disabled={!edges.before}
      onClick={() => shift(-1)}><Icon name="right" size={16}/></button>}
    <div className="sequence" aria-label="执行顺序，选择步骤查看详情" role="group" ref={rail}>
      {rows.map(({ step, status }, index) => {
        const label = '第 ' + (index + 1) + ' 步 · ' + step.name + ' · ' + (current >= 0 && status === 'waiting' ? '未记录' : stepStatusLabel[status])
        return <button key={step.id} className={'waypoint tone-' + status} aria-label={label} title={label}
          aria-current={status === 'running' ? 'step' : undefined} aria-pressed={selected === step.id}
          onClick={() => locate(step.id)}>
          <span className="station"><Icon name={status === 'waiting' ? 'clock' : statusIcons[status]} size={15}/></span>
          <span className="station-label">{step.name.replace(/\s*·\s*/g, '·')}</span>
        </button>
      })}
    </div>
    {overflow && <button className="shift after" aria-label="查看后面的步骤" disabled={!edges.after}
      onClick={() => shift(1)}><Icon name="right" size={16}/></button>}
  </div>
}

function QueueEntry({ row, index, expanded, toggle, locked, resumable, inspect, run, logs, running }: {
  row: TaskRow; index: number; expanded: boolean; toggle: () => void; locked: boolean; resumable: boolean; running: boolean
  inspect: Inspect; run: Run; logs: () => void
}) {
  const { step, today, last, status } = row
  const live = status === 'running'
  const name = step.name
  const evidence = last && (last.log_path || last.run_id || last.screenshot_path)
  const note = live && today?.error ? '上次 · ' + today.error : issue(status) && today?.error
  const elapsed = live ? null : today?.duration_ms
  const details = 'step-info-' + index
  const caption = last?.status ? (today ? '今日最近一次' : last.date) + ' · ' + statusLabel[last.status] : '还没有执行记录'
  return <>
    <tr className={'queue-row tone-' + status} data-expanded={expanded} data-index={index}>
      <td className="row-index">{stepNumber(index)}</td>
      <th scope="row">
        <button className="row-name" style={accentStyle(step.accent_color)} aria-expanded={expanded}
          aria-controls={expanded ? details : undefined} title={name} onClick={toggle}>
          <StepAvatar icon={step.icon} avatarPath={step.avatar_path}/>
          <span className="row-text"><strong>{name}</strong>{note && <small title={note}>{note}</small>}</span>
        </button>
      </th>
      <td className="row-group" title={groupOf(row)}>{groupOf(row)}</td>
      <td className="result"><Status value={status} live={running}/></td>
      <td className="row-duration" title={elapsed == null ? undefined : duration(elapsed)} aria-label={elapsed == null ? '暂无今日耗时' : duration(elapsed)}>
        {elapsed == null ? '—' : timecode(elapsed)}
      </td>
      <td className="row-buttons"><div>
        {live ? <button className="log-link" onClick={logs}><Icon name="terminal" size={15}/>查看日志</button>
          : evidence && <button className="log-link" aria-label={name + (today ? ' · 看日志/截图' : ' · 上次日志/截图')}
            title={caption + (last.screenshot_path ? ' · 有失败截图' : '')} onClick={() => inspect(last, name)}>
            <Icon name={last.screenshot_path ? 'camera' : 'log'} size={15}/>{today ? (last.screenshot_path ? '日志/截图' : '日志') : '上次日志'}
          </button>}
        <button className="try-step" disabled={locked} onClick={() => run('single', step.id)}
          title={'只试跑「' + name + '」'} aria-label={'试跑 ' + name}><Icon name="play" size={14}/>试跑</button>
        <button className="expand-row icon-button" aria-label={(expanded ? '收起 ' : '展开 ') + name + ' 的详情'}
          title="步骤详情与续跑" onClick={toggle} aria-expanded={expanded} aria-controls={expanded ? details : undefined}>
          <Icon name="chevron" size={17}/>
        </button>
      </div></td>
    </tr>
    {expanded && <tr className="queue-details">
      <td colSpan={6}><div id={details} className="queue-info">
        <div>
          <h3>{name}</h3><p>{groupOf(row)} · {step.timeout_minutes} 分钟超时 · 重试 {step.retry_count} 次</p>
          <p>{live ? '正在运行。' : ''}{caption}{last?.duration_ms != null && ' · ' + duration(last.duration_ms)}</p>
          {last?.error && <p className="step-reason">{last.error}</p>}
          {!resumable && <p>从这里开始没有已启用的步骤。</p>}
          {resumable && !step.enabled && <p>此步已停用，续跑将从后面第一个启用的步骤开始。</p>}
        </div>
        <div className="actions">
          <button className="narrow-trial" disabled={locked} onClick={() => run('single', step.id)}><Icon name="play" size={15}/>试跑</button>
          <button disabled={locked || !resumable} title="按原任务链顺序，运行从这里开始的所有启用步骤"
            onClick={() => run('resume', step.id)}><Icon name="resume" size={16}/>从此续跑</button>
        </div>
      </div></td>
    </tr>}
  </>
}

export function Dashboard({ state, now, pending, run: dispatch, guide, abort, inspect, edit, logs }: {
  state: Snapshot; now: number; pending: boolean; run: Run; guide: (page: number, step?: string) => void
  abort: () => void; inspect: Inspect; edit: () => void; logs: () => void
}) {
  const today = beijingDateKey(new Date(now))
  const { config, latest_step_runs: history, run_progress: progress } = state
  const [review, setReview] = useState<Review | null>(null)
  const [scope, setScope] = useState<Scope>('全部任务')
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [target, setTarget] = useState<string | null>(null)
  const table = useRef<HTMLTableElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const activeId = progress?.step_id ?? null
  const summary = useMemo(() => summarizeToday(config.steps, history, today, activeId),
    [config.steps, history, today, activeId])
  const { rows, counts } = summary
  const view = useMemo(() => queueView(rows, scope, query, group), [rows, scope, query, group])
  const filtering = !!query.trim() || !!group || scope !== '全部任务'
  const { enabled } = view
  const live = state.running && !state.countdown
  const locked = pending || state.running || !!state.countdown
  const processed = counts.success + counts.warning + counts.failure + counts.aborted
  const completed = progress?.completed ?? processed
  const total = progress?.total ?? enabled
  const elapsed = progress ? Math.max(0, now - Date.parse(progress.started_at)) : 0
  const runTitle = state.stopping ? '正在中止' : state.current_step
    ? [progress?.step_group, state.current_step].filter(Boolean).join(' / ')
    : progress?.completed ? '正在收尾' : '正在准备运行'
  const unfinished = view.counts.未完成
  const showResume = unfinished > 0 && unfinished < enabled
  const run: Run = (trigger, stepId) => {
    if (!filtering || trigger === 'single') return dispatch(trigger, stepId)
    const items = batchRows(rows, trigger, stepId)
    if (!items.length) return
    setReview({ trigger, stepId, items, day: today, post: config.post_action,
      visible: new Set(view.visible.map(({ row }) => row.step.id)) })
  }
  useLayoutEffect(() => {
    // A scheduled run or countdown must remain accessible while reviewing.
    if (state.running || state.countdown) setReview(null)
  }, [state.running, state.countdown])

  function reset() {
    setScope('全部任务')
    setQuery('')
    setGroup('')
    setSelected(null)
  }
  function locate(id: string) {
    reset()
    setSelected(id)
    setTarget(id)
  }
  useLayoutEffect(() => {
    if (!target) return
    const index = rows.findIndex(row => row.step.id === target)
    const row = table.current?.querySelector<HTMLElement>('[data-index="' + index + '"]')
    row?.querySelector<HTMLButtonElement>('.row-name')?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'center', inline: 'nearest' })
    setTarget(null)
  }, [target, rows])

  return <>
    {review && <RunReview review={review} close={() => setReview(null)} confirm={() => {
      setReview(null)
      dispatch(review.trigger, review.stepId, batchKey(review.items, review.post, review.day))
    }}/>}
    <header className="page-head today-head">
      <div><h1>今日总览</h1><time dateTime={today}>{dateLabel.format(now)}　{weekday.format(now)}</time></div>
      {!!rows.length && <div className="actions">
        {!live && <button className={showResume ? 'primary' : ''} disabled={locked || !summary.resumeId} onClick={() => run('unfinished')}
          aria-describedby="resume-hint" title="只运行今天尚未成功的启用步骤，包含有警告的步骤">
          <Icon name="resume" size={17}/>继续未完成{unfinished > 0 && !live && <span aria-hidden="true">{unfinished}</span>}
        </button>}
        {live ? <>
          <button onClick={logs}><Icon name="terminal" size={17}/>查看实时日志</button>
          <button className="danger" disabled={pending || state.stopping} onClick={abort}>
            <Icon name="stop" size={17}/>{state.stopping ? '正在中止' : '中止运行'}
          </button></> :
          <button className={showResume ? '' : 'primary'} disabled={locked || !enabled} onClick={() => run('manual')}>
            <Icon name="play" size={17}/>一键运行全部
          </button>}
      </div>}
    </header>
    <p id="resume-hint" className="visually-hidden">只跑今天尚未成功的启用步骤，包含有警告的步骤。列表筛选不影响运行范围。</p>

    {!!rows.length && <section className="daily-progress" aria-label="今日进度">
      <div className="daily-totals">
        <div className="daily-count"><span>{progress ? '本轮已执行' : '今日已执行'}</span>
          <strong>{completed}</strong><span className="total">/ {total}</span></div>
        <progress className="visually-hidden" aria-label={progress ? '当前运行进度' : '今日完成进度'} max={Math.max(1, total)} value={completed}/>
        <ScheduleCheck state={state} rows={rows} locked={locked} guide={guide}/>
      </div>
      {live && <div className="live-step"><span role="status">{runTitle}</span>
        {progress && <span>本轮结束后更新结果 · 已耗时 {timecode(Math.floor(elapsed / 1000) * 1000)}</span>}</div>}
      <Sequence rows={rows} locate={locate} selected={selected}/>
      {!!view.issues.length && <TodayIssues issues={view.issues} locked={locked} locate={locate} guide={guide}/>}
    </section>}
    {!!rows.length && !enabled && <p className="muted all-disabled">所有步骤均已停用。<button className="text-button" onClick={edit}>前往任务链启用步骤</button></p>}
    {!rows.length ? <Empty icon="chain" title="还没有任务步骤">
      <p>按顺序添加游戏、程序或脚本。运行后，这里会显示每一步的进度和结果。</p>
      <div className="actions">
        <button className="primary" disabled={locked} onClick={() => guide(0)}><Icon name="gamepad"/>设置游戏</button>
        <button onClick={edit}><Icon name="plus"/>前往任务链</button>
      </div>
    </Empty> : <>
      <div className="queue-toolbar">
        <div role="group" aria-label="按状态筛选" className="scope-tabs">
          {scopes.map(key => <button key={key} aria-pressed={scope === key} onClick={() => { setScope(key); setSelected(null) }}>
            {key}
          </button>)}
        </div>
        <div className="queue-tools">
          {view.groups.length > 1 && <select aria-label="任务分组" value={group}
            onChange={event => { setGroup(event.target.value); setSelected(null) }}>
            <option value="">全部分组</option>
            {view.groups.map(name => <option value={name} key={name}>{name}</option>)}
          </select>}
          <label className="query"><Icon name="search" size={17}/><input ref={search} type="search" aria-label="搜索任务或分组"
            value={query} placeholder="搜索任务或分组" onChange={event => { setQuery(event.target.value); setSelected(null) }}/></label>
        </div>
      </div>
      {filtering && <div className="filter-state"><span role="status">显示 {view.visible.length} / {rows.length} 步 · 筛选不改变运行范围</span>
        <button className="text-button" onClick={() => { reset(); search.current?.focus() }}>清除筛选</button></div>}
      {view.visible.length ? <table className="queue" ref={table} aria-label="今日任务">
        <thead><tr><th scope="col" className="row-index">序号</th><th scope="col">任务名称</th>
          <th scope="col" className="row-group">分组</th><th scope="col" className="result">{live ? '最近结果' : '状态'}</th>
          <th scope="col" className="row-duration">今日耗时</th><th scope="col" className="row-buttons">操作</th></tr></thead>
        <tbody>{view.visible.map(({ row, index }) => <QueueEntry row={row} key={row.step.id} index={index} locked={locked} running={live}
          resumable={index <= view.end} inspect={inspect} logs={logs} run={run} expanded={selected === row.step.id}
          toggle={() => setSelected(selected === row.step.id ? null : row.step.id)}/>)}</tbody>
      </table> : <p className="inline-state no-matches">没有符合当前筛选条件的任务。</p>}
    </>}
  </>
}
