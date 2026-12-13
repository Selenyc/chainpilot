import { useEffect, useMemo, useState } from 'react'
import { call } from './api.ts'
import type { Inspect } from './dashboard.tsx'
import { duration, indexMatrix, statusLabel, triggerLabel } from './model.ts'
import type { MatrixCell, MatrixHistory, RunRecord, RunStatus } from './model.ts'
import { accentStyle, Badge, dateTime, Dialog, Empty, errorText, Icon, StepAvatar, statusIcons } from './ui.tsx'

const ranges = [7, 14, 30]
const dayFormatter = new Intl.DateTimeFormat('zh-CN', { weekday: 'short', timeZone: 'UTC' })
const phaseLabels: Record<string, string> = { pre: '前置', main: '主命令', post: '后置' }
const legend: (RunStatus | 'waiting')[] = ['succeeded', 'warning', 'failed', 'timed_out', 'aborted', 'waiting']

export function History({ today, revision, records, inspect, openRun }: {
  today: string; revision: string; records: RunRecord[]; inspect: Inspect; openRun: (id: string) => void
}) {
  const [days, setDays] = useState(14)
  const [reload, setReload] = useState(0)
  const [response, setResponse] = useState<{ key: string; data?: MatrixHistory; error?: string }>()
  const key = JSON.stringify([days, reload, today, revision])
  const loading = response?.key !== key
  useEffect(() => {
    let active = true
    void call('get_matrix_history', { days }).then(
      data => { if (active) setResponse({ key, data }) },
      error => { if (active) setResponse({ key, error: errorText(error) }) },
    )
    return () => { active = false }
  }, [days, key])
  const data = loading ? undefined : response.data
  const index = useMemo(() => indexMatrix(data?.cells ?? []), [data])
  const dates = data?.dates.map(value => {
    const date = new Date(`${value}T00:00:00Z`)
    return { value, day: dayFormatter.format(date), weekend: [0, 6].includes(date.getUTCDay()) }
  }) ?? []
  const matrixToday = data?.dates.at(-1) ?? today
  const [scroll, setScroll] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (data && scroll) scroll.scrollLeft = scroll.scrollWidth
  }, [data, scroll])

  return <>
    <section className="panel matrix-panel" aria-label="历史状态矩阵" aria-busy={loading}>
      <header className="matrix-tools">
        <div className="actions">
          <div className="segmented" role="group" aria-label="历史范围">
            {ranges.map(range => <button key={range} aria-pressed={days === range} onClick={() => setDays(range)}>{range} 天</button>)}
          </div>
          <button onClick={() => setReload(value => value + 1)} disabled={loading}><Icon name="refresh" />刷新</button>
        </div>
        <div className="legend">{legend.map(status => <span key={status}>
          <i aria-hidden="true" className={`tone-${status}`} />{status === 'waiting' ? '未跑' : statusLabel[status]}
        </span>)}</div>
      </header>
      {loading ? <p className="inline-state" role="status">正在读取历史记录…</p>
        : response.error ? <p className="inline-state error-text" role="alert">{response.error}</p>
        : !data?.steps.length ? <p className="inline-state">添加步骤或完成一次运行后，这里会显示每日状态。</p>
        : <div className="matrix-scroll" ref={setScroll} tabIndex={0} aria-label="可横向滚动的日期表格">
          <table className="matrix-table">
            <thead><tr><th scope="col">任务步骤</th>{dates.map(({ value, day, weekend }) =>
              <th scope="col" className={value === matrixToday ? 'matrix-today' : weekend ? 'matrix-weekend' : ''} key={value}>
                <time dateTime={value}>{value.slice(5)}</time><small>{value === matrixToday ? '今天' : day}</small>
              </th>)}</tr></thead>
            <tbody>{data.steps.map(step => <tr key={step.id}>
              <th scope="row" style={accentStyle(step.accent_color)}><div className="matrix-step">
                <StepAvatar icon={step.icon} avatarPath={step.avatar_path} /><i className="step-dot" /><div><strong title={step.name}>{step.name}</strong>
                  <small>{step.group || '历史步骤'}</small></div>
              </div></th>
              {dates.map(({ value, weekend }) => {
                const cell = index.get(step.id)?.get(value)
                const tone = cell?.status ?? 'waiting'
                const label = `${value} · ${cell?.status ? statusLabel[cell.status] : '未跑'}` +
                  (cell?.duration_ms == null ? '' : ` · ${duration(cell.duration_ms)}`) + (cell?.screenshot_path ? ' · 有截图' : '')
                return <td key={value} className={weekend ? 'matrix-weekend' : undefined}>
                  {cell?.status ? <button className={`matrix-cell tone-${tone}`} title={label} aria-label={`${step.name} · ${label}`}
                    onClick={() => inspect(cell, step.name)}>
                    <Icon name={statusIcons[tone]} size={14} />
                    {cell.screenshot_path && <i className="matrix-camera"><Icon name="camera" size={10} /></i>}
                  </button> : <span className="matrix-cell tone-waiting" title={label} aria-label={label}><Icon name="minus" size={13} /></span>}
                </td>
              })}
            </tr>)}</tbody>
          </table>
        </div>}
    </section>
    <details className="panel run-list">
      <summary><Icon name="clock" /><strong>最近整链运行记录</strong><small>{records.length} 条记录</small><Icon name="chevron" /></summary>
      {records.length === 0 ? <p className="inline-state">运行结束后会生成整轮战报。</p>
        : <div className="runs">{records.map(run => <details className="run-record" key={run.id}>
          <summary><Badge status={run.status} /><strong>{dateTime.format(new Date(run.started_at))}</strong>
            <span>{triggerLabel[run.trigger]}</span><span>{duration(run.duration_ms)}</span>
            <small>成功 {run.succeeded} · 失败 {run.failed} · 警告 {run.steps.filter(s => s.status === 'warning').length}</small><Icon name="chevron" /></summary>
          <div className="run-body">
            {run.error && <p className="error-text">{run.error}</p>}
            {run.steps.length > 0 && <div className="run-table-scroll"><table className="run-table">
              <thead><tr><th>步骤</th><th>结果</th><th>阶段</th><th>退出码</th><th>尝试次数</th><th>耗时</th></tr></thead>
              <tbody>{run.steps.map(step => <tr key={step.id}><td>{step.name}</td><td>{statusLabel[step.status]}</td>
                <td>{phaseLabels[step.phase] ?? step.phase}</td><td>{step.exit_code ?? '—'}</td>
                <td>{step.attempts}</td><td>{duration(step.duration_ms)}</td></tr>)}</tbody>
            </table></div>}
            <div className="run-log"><code>{run.log_file}</code><button onClick={() => openRun(run.id)}><Icon name="log" />打开整轮日志</button></div>
          </div>
        </details>)}</div>}
    </details>
  </>
}

type Load = { content?: string; error?: string }

export function EvidenceDrawer({ cell, name, close }: { cell: MatrixCell; name: string; close: () => void }) {
  const [image, setImage] = useState<Load>({})
  const [log, setLog] = useState<Load>({})
  const [full, setFull] = useState(false)
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState('')
  const { log_path, run_id, screenshot_path } = cell
  const hasLog = Boolean(log_path || run_id)
  useEffect(() => {
    let alive = true
    if (screenshot_path) void call('read_screenshot_base64', { path: screenshot_path }).then(
      content => { if (alive) setImage({ content }) },
      error => { if (alive) setImage({ error: errorText(error) }) },
    )
    if (hasLog) void call('read_step_log', { path: log_path, runId: run_id, tailLines: 500 }).then(
      content => { if (alive) setLog({ content }) },
      error => { if (alive) setLog({ error: errorText(error) }) },
    )
    return () => { alive = false }
  }, [hasLog, log_path, run_id, screenshot_path])

  async function reveal() {
    setOpening(true)
    setOpenError('')
    try { await call('reveal_step_log', { path: log_path, runId: run_id }) }
    catch (error) { setOpenError(errorText(error)) }
    finally { setOpening(false) }
  }

  return <Dialog drawer title="日志与截图" close={close}>
    <div className="dialog-content evidence">
      <div className="evidence-title"><div><h3>{name}</h3><time dateTime={cell.date}>{cell.date}</time></div>
        {cell.status && <Badge status={cell.status} />}</div>
      <p className="evidence-duration"><Icon name="clock" />耗时 {cell.duration_ms == null ? '—' : duration(cell.duration_ms)}</p>
      {cell.error && <p className="form-error">{cell.error}</p>}
      <section>
        <h3>失败截图</h3>
        {image.content ? <button className="screenshot-preview" onClick={() => setFull(true)} aria-label="查看原始截图">
          <img src={image.content} alt={`${name}的失败截图`} /><span><Icon name="expand" size={15} />放大</span>
        </button> : <p className={image.error ? 'error-text' : 'muted'}>{image.error
          ? `截图读取失败 · ${image.error}` : screenshot_path ? '正在加载截图…' : '这次运行没有留存截图。'}</p>}
      </section>
      <section>
        <div className="evidence-log-head"><div><h3>日志</h3>{hasLog && <small>最近 500 行</small>}</div>
          {hasLog && <button disabled={opening} onClick={() => void reveal()}><Icon name="folderOpen" />在资源管理器中显示</button>}</div>
        {openError && <p className="error-text" role="alert">{openError}</p>}
        {log.content !== undefined ? <pre className="artifact-log" tabIndex={0}>{log.content
          ? log.content.split('\n').map((line, index) => {
            const level = /^[^ ]+ \[(\w+)\]/.exec(line)?.[1] ?? ''
            return <span className={`log-${level}`} key={index}>{line}{'\n'}</span>
          }) : '日志文件为空。'}</pre>
          : <p className={log.error ? 'error-text' : 'muted'}>{log.error
            ? `日志读取失败 · ${log.error}` : hasLog ? '正在读取日志…' : '这次运行没有留存日志。'}</p>}
      </section>
    </div>
    {full && image.content && <Dialog wide title={`${name} · 失败截图`} close={() => setFull(false)}>
      <div className="original-screenshot" tabIndex={0}><img src={image.content} alt={`${name}的原始失败截图`} /></div>
    </Dialog>}
  </Dialog>
}
