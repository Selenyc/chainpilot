import { createContext, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { isTauri } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'

export const desktop = isTauri()
export const FrameTarget = createContext<(target: HTMLDialogElement | null) => void>(() => {})

export function pageScroller() {
  return (desktop && document.querySelector<HTMLElement>('.page-viewport')) || document.scrollingElement!
}

// showModal makes the rest of the document inert. Keep one set of controls in
// the active top layer, outside the dialog's form and keyboard focus cycle.
export function WindowFrame({ target, report }: {
  target: HTMLDialogElement | null
  report: (error: unknown) => void
}) {
  const [appWindow] = useState(getCurrentWindow)
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    let frame = 0
    let version = 0
    const update = () => {
      const token = ++version
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        void appWindow.isMaximized().then(value => {
          if (token === version) setMaximized(value)
        }, report)
      })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('focus', update)
    return () => {
      version++
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', update)
      window.removeEventListener('focus', update)
    }
  }, [appWindow, report])

  const sizeLabel = maximized ? '还原' : '最大化'
  const button = (label: string, path: string, action: () => Promise<void>, close = false) =>
    <button type="button" aria-label={label} title={label} tabIndex={target ? -1 : 0}
      className={close ? 'window-close' : undefined}
      onMouseDown={event => event.preventDefault()} onClick={() => void action().catch(report)}>
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor">
        <path d={path}/>
      </svg>
    </button>
  return createPortal(
    <div className="window-frame" role="group" aria-label="窗口控制" data-tauri-drag-region="">
      {button('最小化', 'M1 6.5h10', () => appWindow.minimize())}
      {button(sizeLabel, maximized ? 'M3.5 3.5v-2h7v7h-2 M1.5 3.5h7v7h-7z' : 'M1.5 1.5h9v9h-9z', () => appWindow.toggleMaximize())}
      {button('关闭到托盘', 'm1 1 10 10M11 1 1 11', () => appWindow.close(), true)}
    </div>,
    target ?? document.body,
  )
}
