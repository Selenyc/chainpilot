import { listen } from '@tauri-apps/api/event'
import { call } from './api.ts'
import type { LogLine, Snapshot } from './model.ts'

const labels = {
  changed: '运行状态', log: '实时日志', guide: '托盘指引', manual: '托盘运行', error: '错误提示',
}
type Channel = keyof typeof labels
export type ConnectionIssue = { read: string; events: string[] }
type Handlers = {
  snapshot: (state: Snapshot) => void
  connection: (issue: ConnectionIssue) => void
  guide: () => void
  manual: () => void
  log: (line: LogLine) => void
  error: (error: unknown) => void
}

const backoff = (attempt: number) => Math.min(1000 * 2 ** attempt, 15000)
const timeout = 8000

// Only get_state and event registration can be retried. Never replay a user action.
export function connect(handlers: Handlers) {
  let disposed = false
  let revision = 0
  let reading = false
  const opening = new Set<Channel>(['changed', 'log'])
  // Wait briefly for state/log registration, never for an unresponsive event plugin.
  const firstRead = window.setTimeout(() => { if (!revision) sync() }, 150)
  let readError = ''
  let failures = 0
  let timer: number | undefined
  const broken = new Map<Channel, () => void>()
  const cleanup: (() => void)[] = []

  function notify() {
    handlers.connection({ read: readError, events: [...broken.keys()].map(key => labels[key]) })
  }

  function schedule() {
    window.clearTimeout(timer)
    if (disposed || reading) return
    const poll = opening.size > 0 || broken.has('changed') || broken.has('log')
    if (readError || poll) timer = window.setTimeout(sync, readError ? backoff(failures - 1) : 1000)
  }

  async function refresh() {
    if (disposed) return null
    window.clearTimeout(timer)
    const ticket = ++revision
    reading = true
    let deadline: number | undefined
    try {
      const next = await Promise.race([
        call('get_state'),
        new Promise<never>((_, reject) => {
          deadline = window.setTimeout(() => reject(new Error('读取状态超时')), timeout)
        }),
      ])
      if (ticket !== revision) return null
      handlers.snapshot(next)
      failures = 0
      if (readError) {
        readError = ''
        notify()
      }
      return next
    } catch (error) {
      if (ticket !== revision) return null
      failures++
      readError = (error instanceof Error ? error.message : String(error)) || '读取状态失败'
      notify()
      throw error
    } finally {
      window.clearTimeout(deadline)
      if (ticket === revision) {
        reading = false
        schedule()
      }
    }
  }

  // Background reads report through the persistent connection notice.
  function sync() { void refresh().catch(() => {}) }

  function registered(key: Channel, restored: boolean) {
    if (!opening.delete(key) && !restored) return
    if (!opening.size || revision) sync()
  }

  function subscribe<T>(key: Channel, receive: (payload: T) => void) {
    let generation = 0
    let attempts = 0
    let pending = false
    let retry: number | undefined
    let stop: (() => void) | undefined
    function start() {
      if (disposed || pending || stop) return
      window.clearTimeout(retry)
      pending = true
      const id = ++generation
      function fail() {
        if (id !== generation || disposed) return
        // A late listener must neither act on events nor supersede its replacement.
        ++generation
        pending = false
        window.clearTimeout(retry)
        broken.set(key, start)
        notify()
        retry = window.setTimeout(start, backoff(attempts++))
        if (key === 'changed' || key === 'log') {
          if (!revision) registered(key, false)
          schedule()
        }
      }
      retry = window.setTimeout(fail, timeout)
      void listen<T>('chainpilot:' + key, event => {
        if (!disposed && generation === id) receive(event.payload)
      }).then(unlisten => {
        if (disposed || generation !== id) {
          void Promise.resolve(unlisten()).catch(() => {})
          return
        }
        window.clearTimeout(retry)
        pending = false
        stop = unlisten
        const restored = broken.delete(key)
        if (restored) notify()
        // Synchronize once after any gap, including a slow initial registration.
        if (key === 'changed' || key === 'log') registered(key, restored)
      }, fail)
    }
    cleanup.push(() => {
      window.clearTimeout(retry)
      if (stop) void Promise.resolve(stop()).catch(() => {})
    })
    start()
  }

  subscribe('guide', handlers.guide)
  subscribe('manual', handlers.manual)
  subscribe('log', handlers.log)
  subscribe('changed', sync)
  subscribe('error', handlers.error)

  return {
    refresh,
    sync,
    retry() {
      for (const start of broken.values()) start()
      if (!reading) sync()
    },
    close() {
      disposed = true
      ++revision
      window.clearTimeout(timer)
      window.clearTimeout(firstRead)
      for (const stop of cleanup) stop()
    },
  }
}
