import { useEffect, useMemo, useRef, useState } from 'react'
import { logSource } from './model.ts'
import type { LogLine, LogSource } from './model.ts'
import { Icon, Switch } from './ui.tsx'

const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const levels: Record<string, string> = { info: '信息', stdout: '输出', stderr: '错误流', warning: '警告', error: '错误' }
const sources: Record<LogSource, string> = { system: '系统', step: '任务步骤', environment: '环境守护' }

async function writeClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const input = document.createElement('textarea')
    const focused = document.activeElement
    input.className = 'clipboard-proxy'
    input.value = text
    input.readOnly = true
    document.body.append(input)
    try {
      input.select()
      if (!document.execCommand('copy')) throw new Error('无法写入剪贴板')
    } finally {
      input.remove()
      if (focused instanceof HTMLElement) focused.focus()
    }
  }
}

export function Logs({ lines, open, clear, pending, flash }: {
  lines: LogLine[]; open: () => void; clear: () => void; pending: boolean
  flash: (message: string, kind?: 'error' | 'ok') => void
}) {
  const terminal = useRef<HTMLDivElement>(null)
  const [autoScroll, setAutoScroll] = useState(true)
  const [keyword, setKeyword] = useState('')
  const [level, setLevel] = useState('')
  const [source, setSource] = useState('')
  const shown = useMemo(() => {
    const query = keyword.trim().toLowerCase()
    return lines.filter(line => (!level || line.level === level) && (!source || logSource(line) === source)
      && (!query || `${line.step ?? ''} ${line.message}`.toLowerCase().includes(query)))
  }, [lines, keyword, level, source])
  useEffect(() => {
    const view = terminal.current
    if (view && autoScroll) view.scrollTop = view.scrollHeight
  }, [shown, autoScroll])

  async function copy() {
    try {
      await writeClipboard(shown.map(line => `${line.time} [${line.level}] ${line.step ? `[${line.step}] ` : ''}${line.message}`).join('\n'))
      flash(`已复制 ${shown.length} 行日志`)
    } catch { flash('无法写入剪贴板', 'error') }
  }

  const filtered = Boolean(keyword.trim() || level || source)
  return <section className="logs-panel">
    <div className="log-tools">
      <label className="log-search"><Icon name="search" /><input aria-label="搜索日志" type="search"
        placeholder="搜索日志或步骤名称" value={keyword} onChange={event => setKeyword(event.target.value)} /></label>
      <select aria-label="按日志级别筛选" value={level} onChange={event => setLevel(event.target.value)}>
        <option value="">全部级别</option>{Object.entries(levels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <select aria-label="按日志来源筛选" value={source} onChange={event => setSource(event.target.value)}>
        <option value="">全部来源</option>{Object.entries(sources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      {filtered && <button className="text-button clear-filters" onClick={() => {
        setKeyword('')
        setLevel('')
        setSource('')
      }}><Icon name="close" size={15}/>清除筛选</button>}
    </div>
    <div className="terminal-shell">
      <div className="terminal-bar"><span><Icon name="terminal" /><strong>运行输出</strong><small>{shown.length} / {lines.length} 行</small></span>
        <div className="actions">
          <div className="auto-scroll"><span>跟随最新日志</span><Switch label="跟随最新日志" checked={autoScroll} set={setAutoScroll} /></div>
          <button disabled={!shown.length} onClick={() => void copy()}><Icon name="copy" size={16} />复制日志</button>
          <button disabled={!lines.length || pending} onClick={clear}><Icon name="trash" size={16} />清空当前显示</button>
          <button onClick={open}><Icon name="folderOpen" size={16} />打开日志目录</button>
        </div>
      </div>
      <div className="terminal" ref={terminal} tabIndex={0} aria-label="实时日志输出"
        onWheel={event => { if (event.deltaY < 0) setAutoScroll(false) }}
        onKeyDown={event => { if (['Home', 'ArrowUp', 'PageUp'].includes(event.key)) setAutoScroll(false) }}>
        {shown.length === 0 && <p className="terminal-empty" role="status">{lines.length ? '没有符合筛选条件的日志。' : '运行日志将在这里显示。'}</p>}
        {shown.map(line => {
          const origin = logSource(line)
          return <div className={`log-line log-${line.level} log-origin-${origin}`} key={line.seq}>
            <time dateTime={line.time}>{clock.format(new Date(line.time))}</time>
            <span className="log-level">{levels[line.level] ?? line.level}</span>
            <b>{line.step ?? sources[origin]}</b>
            <span>{line.message}</span>
          </div>
        })}
      </div>
    </div>
  </section>
}
