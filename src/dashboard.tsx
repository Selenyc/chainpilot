import { call } from './api.ts'
import { nextAction, readiness, wakeLevel } from './guide-model.ts'
import type { DashboardHealth } from './guide-model.ts'
import { useEffect, useState, useMemo } from 'react'
import { duration, groupSteps, beijingDateKey, statusLabel, summarizeToday } from './model.ts'
import type { MatrixCell, Snapshot, Trigger } from './model.ts'
import { accentStyle, Badge, Empty, Icon, StepAvatar } from './ui.tsx'

export type Run = (trigger: Exclude<Trigger, 'schedule'>, stepId?: string) => void
export type Inspect = (cell: MatrixCell, name: string) => void
const fullDate = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Shanghai' })
const metrics = [
  { key: 'success', label: '成功', icon: 'check', tone: 'succeeded' },
  { key: 'warning', label: '有警告', icon: 'failure', tone: 'warning' },
  { key: 'failure', label: '失败', icon: 'failure', tone: 'failed', title: '含失败和超时的步骤' },
  { key: 'waiting', label: '待跑', icon: 'clock', tone: 'running' },
  { key: 'running', label: '运行中', icon: 'play', tone: 'running' },
  { key: 'skipped', label: '已跳过', icon: 'minus', tone: 'disabled', title: '已停用的步骤' },
  { key: 'aborted', label: '已中止', icon: 'stop', tone: 'aborted' },
] as const

export function Dashboard({ state, now, pending, run, guide, abort, inspect, edit }: {
  state: Snapshot; now: number; pending: boolean; run: Run; guide: (page: number, step?: string) => void; abort: () => void; inspect: Inspect; edit: () => void
}) {
  const date = new Date(now)
  const today = beijingDateKey(date)
  const { config, latest_step_runs: history, run_progress: progress } = state
  const [health, setHealth] = useState<DashboardHealth | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const revision = JSON.stringify([config.schedule, config.steps, state.history[0]?.id])
  useEffect(() => {
    let active = true
    const refresh = () => void call('dashboard_health').then(value => {
      if (active) { setHealth(value); setUnavailable(false) }
    }).catch(() => { if (active) { setHealth(null); setUnavailable(true) } })
    refresh()
    window.addEventListener('focus', refresh)
    return () => { active = false; window.removeEventListener('focus', refresh) }
  }, [revision])
  const action = nextAction(config, state.requires_admin, health)
  const healthSummary = health && readiness(config, health)
  const fallback = unavailable ? '读取失败' : '检查中'
  const activeId = progress?.step_id ?? null
  const summary = useMemo(() => summarizeToday(config.steps, history, today, activeId),
    [config.steps, history, today, activeId])
  const groups = groupSteps(summary.rows.map(row => ({ ...row, group: row.step.group })))
  const enabled = config.steps.filter(step => step.enabled).length
  const end = config.steps.reduce((last, step, index) => step.enabled ? index + 1 : last, 0)
  const resumable = new Set(config.steps.slice(0, end).map(step => step.id))
  const locked = pending || state.running || !!state.countdown
  const processed = summary.counts.success + summary.counts.warning + summary.counts.failure + summary.counts.aborted
  const completed = progress?.completed ?? processed
  const total = progress?.total ?? enabled
  const elapsed = progress ? Math.max(0, now - Date.parse(progress.started_at)) : 0
  const runningTitle = state.current_step
    ? [progress?.step_group, state.current_step].filter(Boolean).join(' / ')
    : progress?.completed ? '正在收尾' : '正在准备运行'

  return <>
    <section className="panel environment-status" aria-label="定时体检">
      <header><div><strong>{!health && !unavailable ? '正在检查游戏和定时…' : unavailable ? '暂时无法检查自动运行。' : action.text}</strong>
        {state.is_elevated && <p>当前窗口以管理员身份运行。</p>}</div>
        <button className={action.page === 2 ? '' : 'primary'} disabled={locked} onClick={() => guide(action.page, action.step)}>{action.button}<span aria-hidden="true">→</span></button>
      </header>
      <details><summary>查看检查结果</summary>
      <div className="status-grid">
        <div className="hardware-tile"><span>定时状态</span><strong>{healthSummary?.timer ?? fallback}</strong></div>
        <div className="hardware-tile"><span>Windows 唤醒权限等级</span><strong>{health ? wakeLevel(health.wake) : fallback}</strong></div>
        <div className="hardware-tile" title="按已启用、路径有效、最近无报错和 Windows 登记匹配估算，仍需试跑核实">
          <span>可无人值守游戏数</span><strong>{healthSummary?.count ?? fallback}</strong></div>
        <div className="hardware-tile"><span>待处理问题</span><strong>{healthSummary?.problems.length ?? fallback}</strong></div>
      </div>
      {!!healthSummary?.problems.length && <details><summary>查看问题和处理建议</summary>
        {healthSummary.problems.map(problem => <p key={problem}>{problem}</p>)}</details>}
      </details>
    </section>
    <section className="panel hero" aria-label="今日总览">
      <div className="hero-body">
        <div>
          <div className="date-line"><Icon name="calendar" /> <time dateTime={today}>{fullDate.format(date)}</time> · 北京时间 UTC+8</div>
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
          <button disabled={locked || !summary.resumeId} onClick={() => run('unfinished')}
            aria-describedby="resume-hint">
            <Icon name="resume" />继续未完成
          </button>
          <small id="resume-hint">只跑今天尚未成功的启用步骤，包含有警告的步骤。</small>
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
