import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { call } from './api.ts'
import type { Inspect } from './dashboard.tsx'
import { duration, indexMatrix, statusLabel, triggerLabel } from './model.ts'
import type { MatrixCell, MatrixHistory, RunRecord, RunStatus } from './model.ts'
import { accentStyle, Badge, dateTime, Dialog, Empty, errorText, Icon, IconButton, StepAvatar, statusIcons } from './ui.tsx'

const ranges = [7, 14, 30]
const dayFormatter = new Intl.DateTimeFormat('zh-CN', { weekday: 'short', timeZone: 'UTC' })
const phaseLabels: Record<string, string> = { pre: '前置', main: '主命令', post: '后置' }
const legend: (RunStatus | 'waiting')[] = ['succeeded', 'warning', 'failed', 'timed_out', 'aborted', 'waiting']

export function History({ days, setDays, today, revision, records, inspect, openRun }: {
  days: number; setDays: (days: number) => void
  today: string; revision: string; records: RunRecord[]; inspect: Inspect; openRun: (id: string) => void
}) {
  const [reload, setReload] = useState(0)
  const [response, setResponse] = useState<{ key: string; days: number; data?: MatrixHistory; error?: string }>()
  const key = JSON.stringify([days, reload, today, revision])
  const loading = response?.key !== key
  useEffect(() => {
    let active = true
    void call('get_matrix_history', { days }).then(
      data => { if (active) setResponse({ key, days, data }) },
      error => { if (active) setResponse(old => ({ key, days, error: errorText(error), data: old?.days === days ? old.data : undefined })) },
    )
    return () => { active = false }
  }, [days, key])
  const data = response?.days === days ? response.data : undefined
  const index = useMemo(() => indexMatrix(data?.cells ?? []), [data])
  const dates = data?.dates.map(value => {
    const date = new Date(`${value}T00:00:00Z`)
    return { value, day: dayFormatter.format(date), weekend: [0, 6].includes(date.getUTCDay()) }
  }) ?? []
  const matrixToday = data?.dates.at(-1) ?? today
  const [scroll, setScroll] = useState<HTMLDivElement | null>(null)
  const [stepWidth, setStepWidth] = useState(180)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [dense, setDense] = useState(true)
  const compact = days === 30 && dense
  const atEnd = useRef(true)
  useLayoutEffect(() => { atEnd.current = true }, [days, compact])
  useLayoutEffect(() => {
    if (data && scroll && atEnd.current) scroll.scrollLeft = scroll.scrollWidth
  }, [data, scroll, compact])
  useLayoutEffect(() => {
    if (scroll && atEnd.current) scroll.scrollLeft = scroll.scrollWidth
  }, [scroll, stepWidth])

  return <>
    <section className="panel matrix-panel" aria-label="历史状态矩阵" aria-busy={loading}>
      <header className="matrix-tools">
        <div className="actions">
          <div className="segmented" role="group" aria-label="历史范围">
            {ranges.map(range => <button key={range} aria-pressed={days === range} onClick={() => setDays(range)}>{range} 天</button>)}
          </div>
          <button onClick={() => setReload(value => value + 1)} disabled={loading}><Icon name="refresh" />刷新</button>
          {days === 30 && <button className="matrix-density" aria-pressed={dense}
            onClick={() => setDense(value => !value)} title="收窄日期列，查看更多天数">紧凑显示</button>}
        </div>
        <div className="legend">{legend.map(status => <span key={status}>
          <i aria-hidden="true" className={`tone-${status}`}><Icon name={statusIcons[status]} size={14}/></i>{status === 'waiting' ? '未跑' : statusLabel[status]}
        </span>)}</div>
      </header>
      {loading && <p className="inline-state" role="status">{data ? '正在刷新，仍显示上次结果…' : '正在读取历史记录…'}</p>}
      {!loading && response.error && <p className="inline-state error-text" role="alert">{data && '刷新失败，仍显示上次结果。'}{response.error}</p>}
      {!data ? null : !data.steps.length ? <p className="inline-state">添加步骤或完成一次运行后，这里会显示每日状态。</p>
        : <div className="matrix-scroll" ref={setScroll} role="region" tabIndex={0} aria-label="每日运行状态"
          style={{ '--step-width': stepWidth + 'px', '--days': dates.length } as CSSProperties}
          onScroll={event => {
            const el = event.currentTarget
            atEnd.current = el.scrollWidth - el.scrollLeft - el.clientWidth < 2
          }}>
          <table className={'matrix-table' + (compact ? ' compact' : '')}>
            <thead><tr><th scope="col">
              <div className="matrix-column">
                <div>任务步骤{compact && <small>{dates[0]?.value.slice(5)} 至 {matrixToday.slice(5)}</small>}</div>
                <label>列宽<input type="range" aria-label="步骤列宽" min="156" max="396" step="4" value={stepWidth}
                  title={`步骤列宽 ${stepWidth} 像素`} aria-valuetext={`${stepWidth} 像素`}
                  onChange={event => setStepWidth(event.target.valueAsNumber)} /></label>
              </div>
            </th>{dates.map(({ value, day, weekend }) =>
              <th scope="col" className={value === matrixToday ? 'matrix-today' : weekend ? 'matrix-weekend' : ''}
                title={value + ' ' + day} aria-label={value + ' ' + (value === matrixToday ? '今天' : day)} key={value}>
                <time dateTime={value}>{value.slice(compact ? 8 : 5)}</time>
                <small>{compact ? (value === matrixToday ? '今' : day.slice(-1)) : value === matrixToday ? '今天' : day}</small>
              </th>)}</tr></thead>
            <tbody>{data.steps.map(step => <tr key={step.id}>
              <th scope="row" style={accentStyle(step.accent_color)}>
                <button className="matrix-step" aria-expanded={expanded === step.id}
                  title={step.name + '\n' + (step.group || '历史步骤')} onClick={() => setExpanded(expanded === step.id ? null : step.id)}>
                  <StepAvatar icon={step.icon} avatarPath={step.avatar_path} />
                  <span className="matrix-name"><strong>{step.name}</strong><small>{step.group || '历史步骤'}</small></span>
                  <Icon name="chevron" size={13} />
                </button>
              </th>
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
              <tbody>{run.steps.map(step => <tr key={step.id}><td>{step.name}
                {step.launch_recovery && <small>（{step.launch_recovery.reason}，已自动补跑
                  {step.launch_recovery.external_retry?.state === 'retried' && '，已按外部请求再次补跑'}）</small>}</td><td>{statusLabel[step.status]}</td>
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
        {log.content !== undefined ? <pre className="artifact-log" tabIndex={0} role="region" aria-label="运行日志">{log.content
          ? log.content.split('\n').map((line, index) => {
            const level = /^[^ ]+ \[(\w+)\]/.exec(line)?.[1] ?? ''
            return <span className={`log-${level}`} key={index}>{line}{'\n'}</span>
          }) : '日志文件为空。'}</pre>
          : <p className={log.error ? 'error-text' : 'muted'}>{log.error
            ? `日志读取失败 · ${log.error}` : hasLog ? '正在读取日志…' : '这次运行没有留存日志。'}</p>}
      </section>
    </div>
    {full && image.content && <ScreenshotViewer src={image.content} name={name} close={() => setFull(false)} />}
  </Dialog>
}

function ScreenshotViewer({ src, name, close }: { src: string; name: string; close: () => void }) {
  const viewport = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const [{ fit, width }, setSize] = useState({ fit: 1, width: 0 })
  const [zoom, setZoom] = useState<number | null>(null)
  const scale = zoom ?? fit
  const center = useRef({ x: 0.5, y: 0.5 })

  useLayoutEffect(() => {
    const box = viewport.current!
    const img = image.current!
    function measure() {
      if (!img.naturalWidth || !box.offsetWidth) return
      const fit = Math.min(1, box.offsetWidth / img.naturalWidth, box.offsetHeight / img.naturalHeight)
      setSize({ fit, width: img.naturalWidth })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    img.addEventListener('load', measure)
    return () => { observer.disconnect(); img.removeEventListener('load', measure) }
  }, [])

  function changeZoom(next: number | null) {
    if (!width) return
    const box = viewport.current!
    const img = image.current!
    // Keep the point being inspected in view, even after scrolling a large screenshot.
    center.current = {
      x: (box.scrollLeft + box.clientWidth / 2 - img.offsetLeft) / img.offsetWidth,
      y: (box.scrollTop + box.clientHeight / 2 - img.offsetTop) / img.offsetHeight,
    }
    setZoom(next)
  }
  useLayoutEffect(() => {
    const box = viewport.current!
    const img = image.current!
    box.scrollLeft = img.offsetLeft + img.offsetWidth * center.current.x - box.clientWidth / 2
    box.scrollTop = img.offsetTop + img.offsetHeight * center.current.y - box.clientHeight / 2
  }, [zoom])

  return <Dialog wide title={`${name} · 失败截图`} close={close}>
    <div className="original-screenshot" ref={viewport} tabIndex={0} role="region" aria-label="截图查看区" data-focus-fallback>
      <img ref={image} src={src} alt={`${name}的原始失败截图`} draggable={false}
        style={zoom === null ? undefined : { width: width * zoom, maxWidth: 'none', maxHeight: 'none' }} />
    </div>
    <div className="screenshot-tools" role="group" aria-label="截图缩放">
      <IconButton label="缩小截图" icon="minus" disabled={scale <= 0.05} onClick={() => changeZoom(Math.max(0.05, scale / 1.25))} />
      <output>{Math.round(scale * 100)}%</output>
      <IconButton label="放大截图" icon="plus" disabled={scale >= 4} onClick={() => changeZoom(Math.min(4, scale * 1.25))} />
      <button aria-pressed={zoom === null} onClick={() => changeZoom(null)}><Icon name="expand" size={15} />适应窗口</button>
      <button aria-pressed={zoom === 1} onClick={() => changeZoom(1)}>原始大小</button>
    </div>
  </Dialog>
}
