import { useEffect, useState } from 'react'
import { call } from './api.ts'
import { nextAction, readiness, wakeLevel } from './guide-model.ts'
import type { DashboardHealth } from './guide-model.ts'
import type { Snapshot } from './model.ts'
import { issue } from './queue.ts'
import type { TaskRow } from './queue.ts'
import { Icon } from './ui.tsx'

type Check = { key: string; health: DashboardHealth | null }

export function ScheduleCheck({ state, rows, locked, guide }: {
  state: Snapshot; rows: TaskRow[]; locked: boolean; guide: (page: number, step?: string) => void
}) {
  const { config } = state
  const [check, setCheck] = useState<Check | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [open, setOpen] = useState(false)
  const key = JSON.stringify([config.schedule, config.steps, state.history[0]?.id, refresh])

  useEffect(() => {
    let ticket = 0
    const update = async () => {
      const id = ++ticket
      const health = await call('dashboard_health').catch(() => null)
      if (ticket === id) setCheck({ key, health })
    }
    void update()
    window.addEventListener('focus', update)
    return () => { ++ticket; window.removeEventListener('focus', update) }
  }, [key])

  const health = check?.key === key ? check.health : null
  const loading = check?.key !== key
  // Today's results have their own complete list. Keep older diagnostics, missing
  // paths and Windows registration issues actionable even when that list is open.
  const separate = health && { ...health, diagnostics: health.diagnostics.filter(item =>
    !issue(rows[item.step - 1]?.today?.status ?? 'waiting')) }
  const action = nextAction(config, state.requires_admin, separate)
  const result = health && readiness(config, health)
  const remaining = separate && readiness(config, separate)
  const needsAttention = !loading && (!health || action.page !== 2 || !!remaining?.problems.length)
  const affected = action.step && rows.find(row => row.step.id === action.step)
  const cause = affected && action.button === '处理并试跑' && affected.last?.error
  const prompt = loading ? '正在检查游戏和定时…' : !health ? '暂时无法检查自动运行'
    : cause ? '上次运行 · ' + affected.step.name + ' · ' + cause
    : action.page === 2 && remaining?.problems.length ? remaining.problems[0]!
    : action.page === 2 && config.schedule.enabled && remaining?.timer === '已登记' ? '定时已登记'
    : action.text
  const checked = health && !needsAttention
  return <section className={'check-panel' + (needsAttention ? ' needs-attention' : '')} aria-label="定时体检" aria-busy={loading}>
    <div className="check-row">
      <Icon name={checked ? 'shield' : needsAttention ? 'failure' : 'refresh'} size={17}/>
      <div className="check-caption">
        <span title={prompt}>{prompt}</span>
        {state.is_elevated && <strong>窗口正以管理员身份运行</strong>}
      </div>
      <div className="check-actions">
        {!loading && !health && <button className="text-button" onClick={() => setRefresh(n => n + 1)}>重新检查</button>}
        {health && <button className="text-button" aria-expanded={open} aria-controls="check-details" onClick={() => setOpen(!open)}>
          {open ? '收起检查结果' : '查看检查结果'}<Icon name="chevron" size={14}/>
        </button>}
        {!loading && (action.page !== 2 || open) && <button className="check-next" disabled={locked} onClick={() => guide(action.page, action.step)}>
          {action.button}<Icon name="arrow" size={15}/>
        </button>}
      </div>
    </div>
    {health && result && <div id="check-details" hidden={!open}>
      <dl>
        <div><dt>定时状态</dt><dd>{result.timer}</dd></div>
        <div><dt>Windows 唤醒权限</dt><dd>{wakeLevel(health.wake)}</dd></div>
        <div><dt>可无人值守游戏数（估算）</dt><dd>{result.count}</dd></div>
        <div><dt>体检提示</dt><dd>{result.problems.length}</dd></div>
      </dl>
      {!!result.problems.length && <ul>{result.problems.map(problem => <li key={problem}>{problem}</li>)}</ul>}
      <small>体检会检查程序路径、最近一次运行结果和 Windows 登记，可能包含往日记录。请试跑核对游戏内结果。</small>
    </div>}
  </section>
}
