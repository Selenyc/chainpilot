import { desktop, FrameTarget } from './window-frame.tsx'
import { cloneElement, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, ReactElement, ReactNode } from 'react'
import { call } from './api.ts'
import { resolveStepIcon, stepIconPaths } from './step-icons.ts'
import { stepColors, stepStatusLabel } from './model.ts'
import type { StepStatus } from './model.ts'

const paths = {
  ...stepIconPaths,
  right: 'm9 5 7 7-7 7',
  warning: 'M12 8v5m0 3h.01M10.3 4.3a2 2 0 0 1 3.4 0l8 14a1.8 1.8 0 0 1-1.6 2.7H3.9a1.8 1.8 0 0 1-1.6-2.7z',
  circleCheck: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12l3 3 5-6',
  circleX: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9l6 6m0-6-6 6',
  pause: 'M9 5v14M15 5v14',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  today: 'M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM7 2v4m10-4v4M3 9h18m-13 6 3 3 5-6',
  matrix: 'M4 5h16v14H4zM4 10h16M9 5v14m6-14v14',
  chain: 'M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9 6h8a3 3 0 0 1 0 6H7a3 3 0 0 0 0 6h8',
  settings: 'M10 3h4l.7 2.8 2 .9 2.6-1 2 3.4-2 1.9v2l2 1.9-2 3.4-2.6-1-2 .9L14 21h-4l-.7-2.8-2-.9-2.6 1-2-3.4 2-1.9v-2l-2-1.9 2-3.4 2.6 1 2-.9zM15 12a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  sun: 'M16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19m0-14-1.5 1.5m-11 11L5 19',
  moon: 'M20 15.4A8.6 8.6 0 0 1 8.6 4a8.6 8.6 0 1 0 11.4 11.4Z',
  layers: 'M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
  folder: 'M3 7V5h7l2 2h9v12H3V7Zm0 3h18',
  folderOpen: 'M3 19V5h6l2 2h9v3M3 19l4-9h15l-4 9z',
  calendar: 'M4 6h16v14H4zM8 4v4m8-4v4M4 11h16m-12 4h2m4 0h2',
  play: 'M8 5l11 7-11 7z',
  resume: 'M5 8h8a5 5 0 0 1 0 10h-2M5 8l4-4M5 8l4 4',
  stop: 'M6 6h12v12H6z',
  check: 'm5 12 4 4L19 6',
  failure: 'M12 8v5m0 3h.01M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0Z',
  minus: 'M6 12h12',
  camera: 'M4 8h4l2-3h4l2 3h4v11H4zm11 5.5a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  log: 'M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6',
  refresh: 'M19 10a7 7 0 0 0-12-4L4 9m0-5v5h5m-4 5a7 7 0 0 0 12 4l3-3m0 5v-5h-5',
  chevron: 'm7 10 5 5 5-5',
  plus: 'M12 5v14M5 12h14',
  grip: 'M8 6h.01M8 12h.01M8 18h.01M16 6h.01m0 6h.01m0 6h.01',
  up: 'M12 19V5m-5 5 5-5 5 5',
  down: 'M12 5v14m-5-5 5 5 5-5',
  edit: 'M5 16 16 5l3 3L8 19H5zm9-9 3 3',
  copy: 'M8 8h11v12H8zM5 16V4h11',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13m-8 4v5m4-5v5',
  close: 'm6 6 12 12M18 6 6 18',
  search: 'M16 10a6 6 0 1 0-12 0 6 6 0 0 0 12 0Zm-2 4 6 6',
  mute: 'M3 9h4l5-4v14l-5-4H3zm13 0 5 6m0-6-5 6',
  bell: 'M5 17h14l-2-3V9A5 5 0 0 0 7 9v5zM10 20h4',
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
} as const

export type IconName = keyof typeof paths
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="none"
    stroke="currentColor" strokeWidth={name === 'grip' ? 3.2 : 1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>
}

export function accentStyle(color?: string | null): CSSProperties {
  return { '--step-accent': /^#[0-9a-f]{6}$/i.test(color ?? '') ? color : stepColors[0] } as CSSProperties
}

export function StepAvatar({ icon, avatarPath }: { icon?: string | null; avatarPath?: string | null }) {
  const path = avatarPath?.trim()
  const [image, setImage] = useState<{ path: string; src: string } | null>(null)
  useEffect(() => {
    setImage(null)
    if (!path) return
    let active = true
    const timer = window.setTimeout(() => {
      void call('read_step_avatar', { path }).then(src => {
        if (active) setImage({ path, src })
      }).catch(() => { if (active) setImage(null) })
    }, 150)
    return () => { active = false; window.clearTimeout(timer) }
  }, [path])

  return <span className="step-icon">
    {image && image.path === path
      ? <img src={image.src} alt="" draggable={false} onError={() => setImage(current => current === image ? null : current)} />
      : <Icon name={resolveStepIcon(icon)} size={21} />}
  </span>
}

export const statusIcons: Record<StepStatus, IconName> = {
  succeeded: 'check', warning: 'warning', failed: 'close', timed_out: 'clock', aborted: 'stop',
  running: 'play', waiting: 'minus', disabled: 'minus',
}

export function Badge({ status }: { status: StepStatus }) {
  return <span className={`badge tone-${status}`}><Icon name={statusIcons[status]} size={13} />{stepStatusLabel[status]}</span>
}

export function IconButton({ icon, label, onClick, disabled, pressed }: {
  icon: IconName; label: string; onClick: () => void; disabled?: boolean; pressed?: boolean
}) {
  return <button type="button" className="icon-button" data-icon={icon} title={label} aria-label={label} aria-pressed={pressed}
    disabled={disabled} onClick={onClick}><Icon name={icon} /></button>
}

export function Switch({ label, checked, set, disabled }: {
  label: string; checked: boolean; set: (value: boolean) => void; disabled?: boolean
}) {
  return <button type="button" className="switch" role="switch" aria-label={label} aria-checked={checked}
    disabled={disabled} onClick={() => set(!checked)}><span /></button>
}

export function Field({ label, hint, error, children }: {
  label: string; hint?: string; error?: string
  children: ReactElement<{ required?: boolean; 'aria-invalid'?: boolean; 'aria-labelledby'?: string; 'aria-describedby'?: string }>
}) {
  const id = useId()
  const message = error || hint
  return <label className="field">
    <span><span id={id}>{label}</span>{children.props.required && <small className="required-mark" aria-hidden="true">必填</small>}</span>
    {cloneElement(children, {
      'aria-labelledby': id, 'aria-describedby': message ? id + '-hint' : undefined, 'aria-invalid': error ? true : undefined,
    })}
    {message && <small id={id + '-hint'} className={error ? 'error-text' : undefined} role={error ? 'alert' : undefined}>{message}</small>}
  </label>
}

// Keep native tab order inside the dialog. At the ends WebView2 can move focus
// out of the document, so wrap through the dialog itself only when it scrolls.
function wrapDialogFocus(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== 'Tab' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
  const dialog = event.currentTarget
  const active = document.activeElement
  if (active?.closest('dialog') !== dialog) return

  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
    'button, input, select, textarea, summary, a[href], [tabindex]',
  ))
  const available = (el: HTMLElement) => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') &&
    el.closest('dialog') === dialog && el.checkVisibility({ visibilityProperty: true })
  const first = controls.find(available) ?? dialog
  const last = controls.reverse().find(available) ?? dialog
  if (active !== dialog && active !== (event.shiftKey ? first : last)) return

  event.preventDefault()
  const scrollable = dialog.scrollHeight > dialog.clientHeight && getComputedStyle(dialog).overflowY === 'auto'
  if (active !== dialog && scrollable) dialog.focus({ preventScroll: true })
  else (event.shiftKey ? last : first).focus()
}

export function Dialog({ title, close, children, drawer = false, wide = false }: {
  title: string; close: () => void; children: ReactNode; drawer?: boolean; wide?: boolean
}) {
  const element = useRef<HTMLDialogElement>(null)
  const setFrameTarget = useContext(FrameTarget)
  const titleId = useId()
  // Close before unmount so the browser can restore focus to the invoking control.
  useLayoutEffect(() => {
    const dialog = element.current
    if (!dialog) return
    // Measure before :modal hides the page scrollbar. A nested dialog must
    // keep the original gutter until the last modal closes.
    const root = document.documentElement
    if (!root.querySelector('dialog:modal')) {
      root.style.setProperty('--dialog-gutter', `${window.innerWidth - root.clientWidth}px`)
    }
    dialog.showModal()
    if (desktop) setFrameTarget(dialog)
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
    return () => {
      // Discard can unmount the prompt and drawer together. Close inside out
      // so native focus restoration reaches the original opener.
      for (const child of Array.from(dialog.querySelectorAll<HTMLDialogElement>('dialog:modal')).reverse()) child.close()
      dialog.close()
      if (desktop) setFrameTarget(Array.from(root.querySelectorAll<HTMLDialogElement>('dialog:modal')).at(-1) ?? null)
      if (!root.querySelector('dialog:modal')) root.style.removeProperty('--dialog-gutter')
    }
  }, [setFrameTarget])
  // A pending save or a zoom limit can disable the currently focused control.
  useLayoutEffect(() => {
    const dialog = element.current
    const active = document.activeElement
    if (active !== document.body && !active?.matches(':disabled, [inert] *')) return
    if (dialog?.open && !dialog.querySelector('dialog:modal')) {
      const fallback = dialog.querySelector<HTMLElement>('[data-focus-fallback]') ??
        dialog.querySelector<HTMLButtonElement>('.dialog-head button')
      fallback?.focus({ preventScroll: true })
    }
  })
  return <dialog ref={element} className={drawer ? 'drawer' : wide ? 'lightbox' : 'modal'}
    onKeyDown={wrapDialogFocus}
    aria-labelledby={titleId} onCancel={event => { event.preventDefault(); event.stopPropagation(); close() }}
    onClick={event => { if (event.target === event.currentTarget) close() }}>
    <div className="dialog-surface">
      <header className="dialog-head">
        <h2 id={titleId}>{title}</h2>
        {!wide && <span className="dialog-scroll-hint">Page Up / Page Down 滚动</span>}
        <IconButton icon="close" label="关闭" onClick={close} />
      </header>
      {children}
    </div>
  </dialog>
}

export function Empty({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return <div className="panel empty">
    <span className="empty-icon"><Icon name={icon} size={23} /></span>
    <h2>{title}</h2>{children}
  </div>
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const dateTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
export const week = ['一', '二', '三', '四', '五', '六', '日']
