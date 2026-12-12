import { useMemo } from 'react'
import { duration, groupSteps, beijingDateKey, statusLabel, summarizeToday } from './model.ts'
import type { MatrixCell, Snapshot, Trigger } from './model.ts'
import { accentStyle, Badge, Empty, Icon, StepAvatar } from './ui.tsx'

export type Run = (trigger: Exclude<Trigger, 'schedule'>, stepId?: string) => void
export type Inspect = (cell: MatrixCell, name: string) => void
const fullDate = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Shanghai' })
const metrics = [
  { key: 'success', label: '成功', icon: 'check', tone: 'succeeded' },
  { key: 'failure', label: '失败', icon: 'failure', tone: 'failed', title: '含失败和超时的步骤' },
  { key: 'waiting', label: '待跑', icon: 'clock', tone: 'running' },
  { key: 'running', label: '运行中', icon: 'play', tone: 'running' },
  { key: 'skipped', label: '已跳过', icon: 'minus', tone: 'disabled', title: '已停用的步骤' },
  { key: 'aborted', label: '已中止', icon: 'stop', tone: 'aborted' },
] as const

export function Dashboard({ state, now, pending, run, abort, inspect, edit }: {
  state: Snapshot; now: number; pending: boolean; run: Run; abort: () => void; inspect: Inspect; edit: () => void
}) {
  const date = new Date(now)
  const today = beijingDateKey(date)
  const { config, latest_step_runs: history, run_progress: progress } = state
  const activeId = progress?.step_id ?? null
  const summary = useMemo(() => summarizeToday(config.steps, history, today, activeId),
    [config.steps, history, today, activeId])
  const groups = groupSteps(summary.rows.map(row => ({ ...row, group: row.step.group })))
  const enabled = config.steps.filter(step => step.enabled).length
  const end = config.steps.reduce((last, step, index) => step.enabled ? index + 1 : last, 0)
  const resumable = new Set(config.steps.slice(0, end).map(step => step.id))
  const locked = pending || state.running || !!state.countdown
  const processed = summary.counts.success + summary.counts.failure + summary.counts.aborted
  const completed = progress?.completed ?? processed
  const total = progress?.total ?? enabled
  const elapsed = progress ? Math.max(0, now - Date.parse(progress.started_at)) : 0
  const runningTitle = state.current_step
    ? [progress?.step_group, state.current_step].filter(Boolean).join(' / ')
    : progress?.completed ? '正在收尾' : '正在准备运行'

  return <>
    <section className="panel hero" aria-label="今日总览">
      <div className="hero-body">
        <div>
          <div className="date-line"><Icon name="calendar" /> <time dateTime={today}>{fullDate.format(date)}</time></div>
          <h2>今日总览</h2>
          <div className="metrics">{metrics.map(metric => <div key={metric.key} className="metric" title={'title' in metric ? metric.title : undefined}>
            <span className={`metric-label tone-${metric.tone}`}><Icon name={metric.icon} size={15} />{metric.label}</span>
            <strong>{summary.counts[metric.key]}</strong>
          </div>)}</div>
        </div>
        <div className="hero-actions">
          {state.running && !state.countdown
            ? <button className="danger" disabled={pending || state.stopping} onClick={abort}>
              <Icon name="stop" />{state.stopping ? '正在中止' : '中止运行'}
            </button>
            : <button className="primary" disabled={locked || !enabled} onClick={() => run('manual')}>
              <Icon name="play" />一键运行全部
            </button>}
          <button disabled={locked || !summary.resumeId} onClick={() => run('resume', summary.resumeId ?? undefined)}
            aria-describedby="resume-hint">
            <Icon name="resume" />继续未完成
          </button>
          <small id="resume-hint">从首个未完成步骤开始，按任务链顺序继续运行。</small>
        </div>
      </div>
      <div className="hero-footer">
        <div className="progress-area">
          <div className="progress-label">
            <span>{state.running && !state.countdown ? runningTitle : state.countdown ? '本轮执行进度' : '今日已执行'}</span>
            <span>{completed} / {total}{state.running && !state.countdown && ` · 已耗时 ${duration(Math.floor(elapsed / 1000) * 1000)}`}</span>
          </div>
          <progress aria-label={state.running ? '当前运行进度' : '今日完成进度'} max={Math.max(1, total)} value={completed} />
        </div>
        <div className="next-run"><Icon name="clock" /><div><small>下次定时（北京时间）</small>
          <strong>{state.next_run ? new Date(state.next_run).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '未安排'}</strong>
        </div></div>
      </div>
    </section>
    <div className="section-head"><h2>今日任务</h2><span>{enabled} 个启用 / 共 {config.steps.length} 个</span></div>
    {config.steps.length === 0 && <Empty icon="terminal" title="还没有任务步骤">
      <p>添加程序或脚本后，就能在这里查看进度和结果。</p>
      <button onClick={edit}><Icon name="plus" />前往任务链</button>
    </Empty>}
    {[...groups].map(([group, rows]) => <section className="game-group" key={group}>
      <h3>{group}</h3>
      <div className="game-grid">{rows.map(({ step, status, today: result, last }) => {
        const hasEvidence = result && (result.log_path || result.run_id || result.screenshot_path)
        const dateLabel = last?.date.slice(5)
        const summaryText = last?.error ?? (last?.status
          ? `${result ? '最近一次' : dateLabel} · ${statusLabel[last.status]}` : '还没有执行记录')
        return <article className="panel game-card" key={step.id} style={accentStyle(step.accent_color)}>
          <header><StepAvatar icon={step.icon} avatarPath={step.avatar_path} /><div className="game-name"><h3>{step.name}</h3><span className="tag">{group}</span></div>
            <Badge status={status} /></header>
          <div className="game-result">
            <p className="game-duration"><Icon name="clock" size={15} /> 今日耗时 <strong>{result?.duration_ms == null ? '—' : duration(result.duration_ms)}</strong></p>
            <p className="game-summary" title={summaryText}>{summaryText}</p>
            {result?.screenshot_path && <span className="capture-tag"><Icon name="camera" size={14} />有失败截图</span>}
          </div>
          <footer className="actions">
            <button disabled={locked} onClick={() => run('single', step.id)}><Icon name="play" size={15} />试跑</button>
            <button disabled={locked || !resumable.has(step.id)}
              onClick={() => run('resume', step.id)}>从此续跑</button>
            {hasEvidence && <button className="text-button" onClick={() => inspect(result, step.name)}>看日志/截图</button>}
          </footer>
        </article>
      })}</div>
    </section>)}
  </>
}
