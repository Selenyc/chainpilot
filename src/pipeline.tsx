import { pageScroller } from './window-frame.tsx'
import { useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, PointerEvent as ReactPointerEvent, Ref } from 'react'
import type { Run } from './dashboard.tsx'
import { call } from './api.ts'
import { resolveStepIcon, stepIcons } from './step-icons.ts'
import { defaultGroup, taskTemplates, groupSteps, moveStep, newStep, reorderStep, stepColors } from './model.ts'
import type { Step, Template } from './model.ts'
import { prepareStep, stepDraft, stepEdited, stepNumbers } from './step-editor.ts'
import type { StepDraft } from './step-editor.ts'
import { findTargetIndex, siblingOffset } from './pipeline-drag.ts'
import type { StepBounds } from './pipeline-drag.ts'
import { accentStyle, Dialog, Empty, errorText, Field, Icon, IconButton, StepAvatar, Switch } from './ui.tsx'
import type { IconName } from './ui.tsx'

type ChangeSteps = (change: (steps: Step[]) => Step[]) => Promise<void>
type Editor = { kind: 'edit'; step: Step; template?: boolean } | { kind: 'delete'; step: Step } | { kind: 'templates' }
const templateKeys = Object.keys(taskTemplates) as Template[]
const interactive = 'button, input, a, label, select, textarea, summary, [contenteditable], [tabindex], [role="button"], [role="switch"]'

export type StepEditorHandle = { leave: (next: () => void) => void }

export function Pipeline({ editorRef, steps, pending, running, run, change, report }: {
  editorRef: Ref<StepEditorHandle>
  steps: Step[]; pending: boolean; running: boolean; run: Run; change: ChangeSteps; report: (error: unknown) => void
}) {
  const [group, setGroup] = useState<string | null>(null)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const [dropPreview, setDropPreview] = useState<{ base: Step[]; order: Step[] } | null>(null)
  const listRef = useRef<HTMLOListElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<{ trigger: HTMLElement; index: number } | null>(null)
  const cancelDrag = useRef<(() => void) | null>(null)
  const displayedSteps = dropPreview?.base === steps ? dropPreview.order : steps
  const groups = groupSteps(displayedSteps)
  const filter = group && groups.has(group) ? group : null
  const visible = filter ? groups.get(filter)! : displayedSteps
  const close = () => setEditor(null)
  function openEditor(next: Editor) {
    if (!editor && document.activeElement instanceof HTMLElement) {
      const index = next.kind === 'templates' ? -1 : visible.findIndex(step => step.id === next.step.id)
      returnFocus.current = { trigger: document.activeElement, index }
    }
    setEditor(next)
  }
  const edit = (step: Step, template = false) => openEditor({ kind: 'edit', step, template })
  const mutate = (update: Parameters<ChangeSteps>[0]) => { void change(update).catch(report) }
  const isNew = editor?.kind === 'edit' && !steps.some(step => step.id === editor.step.id)

  useLayoutEffect(() => () => cancelDrag.current?.(), [filter, pending, editor, steps])

  // Native dialog.close() may run before React re-enables a save's trigger.
  // If the row disappeared, prefer editing its neighbour to another delete.
  useLayoutEffect(() => {
    if (editor || pending || !returnFocus.current) return
    const { trigger, index } = returnFocus.current
    returnFocus.current = null
    if (document.activeElement !== document.body) return
    if (trigger.isConnected) {
      trigger.focus({ preventScroll: true })
      return
    }
    const edits = listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-icon="edit"]')
    const fallback = edits?.[index] ?? edits?.[index - 1] ?? addButton.current
    fallback?.focus()
  }, [editor, pending])

  function startDrag(event: ReactPointerEvent<HTMLLIElement>, id: string) {
    const list = listRef.current
    if (!list || pending || dropPreview || editor || cancelDrag.current || event.button !== 0 || !event.isPrimary) return
    if (!(event.target instanceof Element) || event.target.closest(interactive)) return

    const card = event.currentTarget
    const { pointerId, clientX: startX, clientY: startClientY } = event
    const listeners = new AbortController()
    const options = { signal: listeners.signal }
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const scroller = pageScroller()
    const scrollOrigin = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top
    let snapshot: {
      cards: (StepBounds & { element: HTMLElement; id: string })[]
      fromIndex: number
      initialCenterY: number
      stride: number
      scrollTop: number
      maxScrollTop: number
    } | undefined
    let toIndex = -1
    let clientY = startClientY
    let scrollFrame = 0
    let returnTimer = 0
    let previousFrame = 0
    event.preventDefault()

    function activate() {
      const cards = Array.from(list!.querySelectorAll<HTMLElement>('.pipeline-step[data-step-id]'), element => {
        const { top, height } = element.getBoundingClientRect()
        return { element, id: element.dataset.stepId!, top, height }
      })
      const fromIndex = cards.findIndex(item => item.element === card)
      const source = cards[fromIndex]!
      const gap = Number.parseFloat(getComputedStyle(list!).rowGap) || 0
      snapshot = {
        cards, fromIndex, initialCenterY: source.top + source.height / 2,
        stride: source.height + gap, scrollTop: scroller.scrollTop,
        maxScrollTop: scroller.scrollHeight - scroller.clientHeight,
      }
      toIndex = fromIndex
      card.setPointerCapture(pointerId)
      document.body.classList.add('is-reordering-pipeline')
      list!.classList.add('is-sorting')
      card.classList.add('is-dragging')
      scrollFrame = requestAnimationFrame(autoScroll)
    }

    function renderDrag() {
      if (!snapshot) return
      const { cards, fromIndex, initialCenterY, stride, scrollTop } = snapshot
      const deltaY = clientY - startClientY + scroller.scrollTop - scrollTop
      card.style.setProperty('--drag-y', deltaY + 'px')
      const target = findTargetIndex(cards, fromIndex, initialCenterY + deltaY)
      if (target === toIndex) return
      toIndex = target
      cards.forEach(({ element }, index) => {
        if (index !== fromIndex) element.style.setProperty('--drag-y', siblingOffset(index, fromIndex, target, stride) + 'px')
      })
    }

    function autoScroll(now: number) {
      const elapsed = previousFrame ? Math.min(now - previousFrame, 32) : 16
      previousFrame = now
      const edge = 56
      const y = clientY - scrollOrigin
      const pressure = Math.max(0, Math.min(1, (y - scroller.clientHeight + edge) / edge))
        - Math.max(0, Math.min(1, (edge - y) / edge))
      if (pressure && snapshot && !reducedMotion.matches) {
        const next = scroller.scrollTop + pressure * elapsed * 0.8
        scroller.scrollTop = Math.max(0, Math.min(snapshot.maxScrollTop, next))
      }
      scrollFrame = requestAnimationFrame(autoScroll)
    }

    function move(pointer: PointerEvent) {
      if (pointer.pointerId !== pointerId) return
      if (!snapshot) {
        if (Math.hypot(pointer.clientX - startX, pointer.clientY - startClientY) <= 5) return
        activate()
      }
      clientY = pointer.clientY
      renderDrag()
    }

    function stopTracking() {
      listeners.abort()
      cancelAnimationFrame(scrollFrame)
      if (card.hasPointerCapture(pointerId)) card.releasePointerCapture(pointerId)
      document.body.classList.remove('is-reordering-pipeline')
    }

    function finish() {
      stopTracking()
      window.clearTimeout(returnTimer)
      list!.classList.remove('is-sorting')
      card.classList.remove('is-dragging', 'is-returning')
      snapshot?.cards.forEach(({ element }) => element.style.removeProperty('--drag-y'))
      cancelDrag.current = null
    }

    function returnToSlot() {
      if (!snapshot || reducedMotion.matches) return finish()
      stopTracking()
      card.classList.add('is-returning')
      snapshot.cards.forEach(({ element }) => element.style.removeProperty('--drag-y'))
      returnTimer = window.setTimeout(finish, 180)
    }

    cancelDrag.current = finish
    window.addEventListener('pointermove', move, options)
    const scrollTarget = scroller === document.scrollingElement ? window : scroller
    scrollTarget.addEventListener('scroll', renderDrag, { ...options, passive: true })
    window.addEventListener('pointerup', pointer => {
      if (pointer.pointerId !== pointerId) return
      clientY = pointer.clientY
      renderDrag()
      if (!snapshot || toIndex === snapshot.fromIndex) return returnToSlot()

      const anchor = snapshot.cards[toIndex]!
      const after = toIndex > snapshot.fromIndex
      const reorder = (items: Step[]) => reorderStep(items, id, anchor.id, after)
      finish()
      // Keep the dropped order visible while the backend saves it.
      setDropPreview({ base: steps, order: reorder(steps) })
      void change(reorder).catch(report).finally(() => setDropPreview(null))
    }, options)
    window.addEventListener('pointercancel', pointer => {
      if (pointer.pointerId === pointerId) returnToSlot()
    }, options)
    card.addEventListener('lostpointercapture', pointer => {
      if (pointer instanceof PointerEvent && pointer.pointerId === pointerId && pointer.target === card) returnToSlot()
    }, options)
    window.addEventListener('blur', returnToSlot, options)
    window.addEventListener('keydown', key => {
      if (key.key === 'Escape') returnToSlot()
    }, options)

    if (event.target.closest('.drag-handle')) activate()
  }

  return <>
    <header className="page-head chain-head">
      <h1>任务链</h1><span className="page-context">{steps.filter(step => step.enabled).length} 个启用，共 {steps.length} 步</span>
      <div className="actions pipeline-toolbar" aria-label="任务链操作" role="group">
        <button ref={addButton} className="primary" disabled={pending} onClick={() => edit(newStep(crypto.randomUUID()))}><Icon name="plus" />新增步骤</button>
        <button disabled={pending} onClick={() => openEditor({ kind: 'templates' })}><Icon name="terminal" />从模板新增<Icon name="chevron" size={15} /></button>
      </div>
    </header>
    {!!steps.length && <section className="pipeline-filters" aria-label="任务分组">
      <div className="group-filters" aria-label="按分组筛选" role="group">
        <button aria-pressed={!filter} onClick={() => setGroup(null)}>全部分组</button>
        {[...groups.keys()].map(name => <button key={name} aria-pressed={filter === name} onClick={() => setGroup(name)}>{name}</button>)}
      </div>
      <p className="chain-sort"><Icon name="grip" size={15}/>{filter ? '仅显示此分组，序号对应整条链' : '拖动或用箭头调整顺序'}</p>
    </section>}
    {visible.length === 0 && <Empty icon="chain" title="任务链还是空的"><p>新增步骤后，启用的任务会按列表顺序运行。</p></Empty>}
    <ol ref={listRef} className="pipeline-list">{visible.map(step => {
      const index = displayedSteps.indexOf(step)
      const visibleIndex = visible.indexOf(step)
      function shift(offset: -1 | 1) {
        const anchor = visible[visibleIndex + offset]
        if (anchor) mutate(list => filter ? reorderStep(list, step.id, anchor.id, offset > 0) : moveStep(list, step.id, offset))
      }
      return <li key={step.id} value={index + 1} data-step-id={step.id}
        className="pipeline-step" data-enabled={step.enabled} style={accentStyle(step.accent_color)}
        onPointerDown={event => startDrag(event, step.id)}>
        <div className="pipeline-order">
          <span className="drag-handle" title="拖拽排序"><Icon name="grip" size={16} /></span>
          <span aria-label={`第 ${index + 1} 步`}>{String(index + 1).padStart(2, '0')}</span><StepAvatar icon={step.icon} avatarPath={step.avatar_path} />
        </div>
        <div className="pipeline-info"><div><h3>{step.name}</h3><span className="tag">{step.group.trim() || defaultGroup}</span></div>
          <div className="step-meta"><span><Icon name="clock" size={14} />{step.timeout_minutes} 分钟超时</span>
            <span><Icon name="refresh" size={14} />重试 {step.retry_count} 次</span>
            {step.capture_on_failure && <span><Icon name="camera" size={14} />失败截屏</span>}
            {step.detached_children && <span title="不等待已脱离后台进程"><Icon name="shield" size={14} />主程序退出即继续</span>}</div>
        </div>
        <div className="pipeline-actions">
          <div className="actions">
            <span className="pipeline-toggle"><span>{step.enabled ? '启用' : '停用'}</span><Switch label={`启用 ${step.name}`}
              checked={step.enabled} disabled={pending} set={enabled => mutate(list => list.map(item => item.id === step.id ? { ...item, enabled } : item))} /></span>
            <IconButton icon="up" label={`上移 ${step.name}`} disabled={pending || visibleIndex === 0} onClick={() => shift(-1)} />
            <IconButton icon="down" label={`下移 ${step.name}`} disabled={pending || visibleIndex === visible.length - 1} onClick={() => shift(1)} />
          </div>
          <div className="actions">
            <button disabled={running || pending} onClick={() => run('single', step.id)}><Icon name="play" size={15} />试跑</button>
            <IconButton icon="edit" label={`编辑 ${step.name}`} onClick={() => edit(step)} disabled={pending} />
            <IconButton icon="copy" label={`复制 ${step.name}`} disabled={pending}
              onClick={() => edit({ ...step, id: crypto.randomUUID(), name: `${step.name}（副本）` })} />
            <IconButton icon="trash" label={`删除 ${step.name}`} onClick={() => {
              setDeleteError('')
              openEditor({ kind: 'delete', step })
            }} disabled={pending} />
          </div>
        </div>
      </li>
    })}</ol>
    {editor?.kind === 'templates' && <Dialog title="从模板新增" close={close}>
      <div className="dialog-content template-list"><p className="muted">选择一个模板，再填写自己的程序和脚本路径。</p>
        {templateKeys.map(key => {
          const step = newStep('', key)
          return <button className="template-option" key={key} style={accentStyle(step.accent_color)}
            onClick={() => edit(newStep(crypto.randomUUID(), key), true)}>
            <StepAvatar icon={step.icon} /><span><strong>{step.name}</strong>
              <small>{step.timeout_minutes} 分钟超时 · 重试 {step.retry_count} 次</small></span><Icon name="plus" />
          </button>
        })}
      </div>
    </Dialog>}
    {editor?.kind === 'edit' && <StepEditor ref={editorRef} key={editor.step.id} step={editor.step} groups={[...groups.keys()]}
      isNew={isNew} template={editor.template} pending={pending} close={close}
      save={step => change(list => isNew ? [...list, step] : list.map(item => item.id === step.id ? step : item))} />}
    {editor?.kind === 'delete' && <Dialog title="删除步骤" close={close}>
      <div className="dialog-content"><p className="delete-prompt">删除「{editor.step.name}」？</p>
        {deleteError && <StepError message={deleteError} />}
        <div className="dialog-actions"><button onClick={close}>取消</button>
          <button className="danger" disabled={pending} onClick={() => {
            setDeleteError('')
            void change(list => list.filter(step => step.id !== editor.step.id)).then(close, error => setDeleteError(errorText(error)))
          }}>删除步骤</button>
        </div>
      </div>
    </Dialog>}
  </>
}

function StepError({ message }: { message: string }) {
  const alert = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => { alert.current?.focus() }, [message])
  return <p ref={alert} tabIndex={-1} className="form-error" role="alert">{message}</p>
}

function StepEditor({ ref, step, groups, pending, isNew, template, close, save }: {
  ref: Ref<StepEditorHandle>
  step: Step; groups: string[]; pending: boolean; isNew: boolean; template?: boolean; close: () => void; save: (step: Step) => Promise<void>
}) {
  const [draft, setDraft] = useState(() => stepDraft(step))
  const [discard, setDiscard] = useState<(() => void) | null>(null)
  const [attempted, setAttempted] = useState(false)
  const errors = attempted ? prepareStep(draft).errors : {}
  const [error, setError] = useState('')
  const [avatarBusy, setAvatarBusy] = useState(false)
  const patch = <K extends keyof StepDraft,>(field: K, value: StepDraft[K]) => setDraft(previous => ({ ...previous, [field]: value }))

  function leave(next: () => void) {
    if (pending || avatarBusy || discard) return
    if (stepEdited(step, draft)) setDiscard(() => next)
    else next()
  }
  useImperativeHandle(ref, () => ({ leave }))
  const closeEditor = () => leave(close)

  async function chooseAvatar(source: 'file' | 'exe') {
    setAvatarBusy(true)
    setError('')
    try {
      const path = source === 'file'
        ? await call('pick_step_avatar', { stepId: draft.id })
        : await call('extract_exe_icon', {
          exePath: draft.command.trim(), stepId: draft.id, workingDir: draft.working_dir?.trim() || null,
        })
      if (path) patch('avatar_path', path)
    } catch (error) { setError(errorText(error)) }
    finally { setAvatarBusy(false) }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || avatarBusy) return
    setError('')
    const result = prepareStep(draft)
    if (!result.step) {
      setAttempted(true)
      const form = event.currentTarget
      requestAnimationFrame(() => {
        const first = form.querySelector<HTMLElement>('[aria-invalid="true"]')
        const advanced = first?.closest('details')
        if (advanced) advanced.open = true
        first?.focus({ preventScroll: true })
        first?.scrollIntoView({ block: 'center' })
      })
      return
    }
    setAvatarBusy(true)
    try {
      await save(result.step)
      close()
    } catch (error) { setError(errorText(error)) }
    finally { setAvatarBusy(false) }
  }

  return <Dialog drawer title={isNew ? '新增步骤' : '编辑步骤'} close={closeEditor}>
    <form noValidate inert={pending || avatarBusy} className="dialog-content step-form" style={accentStyle(draft.accent_color)} onSubmit={event => void submit(event)}>
      {template && <p className="inline-note">保存前请替换占位路径和参数。</p>}
      <fieldset><legend>基础信息</legend>
        <div className="form-grid">
          <Field label="步骤名称" error={errors.name}><input data-initial-focus required placeholder="例如，每日备份" value={draft.name} onChange={event => patch('name', event.target.value)} /></Field>
          <Field label="分组"><input list="existing-groups" value={draft.group} onChange={event => patch('group', event.target.value)} /></Field>
          <datalist id="existing-groups">{groups.map(group => <option value={group} key={group} />)}</datalist>
        </div>
        <div className="field"><span id="icon-picker">步骤图标</span>
          <div className="icon-picker" role="group" aria-labelledby="icon-picker">
            {(Object.entries(stepIcons) as [IconName, string][]).map(([icon, label]) => <IconButton
              key={icon} icon={icon} label={label} pressed={resolveStepIcon(draft.icon) === icon} onClick={() => patch('icon', icon)} />)}
          </div>
        </div>
        <div className="avatar-editor">
          <StepAvatar icon={draft.icon} avatarPath={draft.avatar_path} />
          <div>
            <Field label="步骤头像" hint="支持 PNG、JPG、WebP、ICO，最大 2 MB。">
              <input value={draft.avatar_path ?? ''} placeholder="尚未选择图片" readOnly />
            </Field>
            <div className="actions">
              <button type="button" disabled={avatarBusy || pending} onClick={() => void chooseAvatar('file')}>
                <Icon name="folderOpen" size={15} />选择图片
              </button>
              <button type="button" disabled={avatarBusy || pending || !draft.command.trim()} onClick={() => void chooseAvatar('exe')}>
                从执行程序提取图标
              </button>
              <button type="button" disabled={avatarBusy || pending || !draft.avatar_path} onClick={() => patch('avatar_path', null)}>清空</button>
            </div>
          </div>
        </div>
        <div className="field"><span id="color-picker">主题色标</span>
          <div className="color-picker" role="group" aria-labelledby="color-picker">
            {stepColors.map(color => <button type="button" key={color} aria-label={color}
              style={accentStyle(color)} aria-pressed={color.toLowerCase() === draft.accent_color.toLowerCase()} onClick={() => patch('accent_color', color)} />)}
            <input type="color" aria-label="自定义色标" title="自定义色标"
              value={/^#[\da-f]{6}$/i.test(draft.accent_color) ? draft.accent_color : stepColors[0]}
              onChange={event => patch('accent_color', event.target.value)} />
          </div>
        </div>
      </fieldset>
      <fieldset><legend>执行命令</legend>
        <Field label="程序路径" error={errors.command} hint="填写绝对路径，或 PATH 中的程序名。">
          <input required placeholder="python.exe" value={draft.command} onChange={event => patch('command', event.target.value)} />
        </Field>
        <Field label="参数列表" error={errors.args} hint='没有参数时填 []。有参数时填 JSON 字符串数组，例如 ["-u", "script.py"]。'>
          <textarea required className="code-field" rows={2} value={draft.args} onChange={event => patch('args', event.target.value)} />
        </Field>
        <Field label="工作目录" error={errors.working_dir} hint="使用绝对路径。留空时使用配置目录。">
          <input value={draft.working_dir} onChange={event => patch('working_dir', event.target.value)} />
        </Field>
        <div className="form-grid three">
          {stepNumbers.map(({ key, label, min, max }) => <Field key={key} label={label} error={errors[key]}>
            <input type="number" required min={min} max={max} value={Number.isNaN(draft[key]) ? '' : draft[key]}
              onChange={event => patch(key, event.target.valueAsNumber)} />
          </Field>)}
        </div>
        <div className="setting-row"><div>失败时自动截图<small>需在环境守护中开启截图留证。</small></div>
          <Switch label="失败时自动截图" checked={draft.capture_on_failure} set={value => patch('capture_on_failure', value)} /></div>
      </fieldset>
      <details className="advanced"><summary>高级项<Icon name="chevron" /></summary>
        <div>
          <label className="setting-row">
            <span>主程序退出即继续（不等待已脱离后台进程）</span>
            <input type="checkbox" checked={draft.detached_children} onChange={event => patch('detached_children', event.target.checked)} />
          </label>
          <div className="setting-row"><div>额外要求管理员权限<small>适用于自定义任务。关闭后，内置游戏仍按自身要求申请权限。</small></div>
            <Switch label="额外要求管理员权限" checked={!!draft.needs_admin} set={value => patch('needs_admin', value)} /></div>
          <Field label="前置命令" hint="可选，由 cmd.exe 执行。"><textarea rows={2} value={draft.pre_command ?? ''}
            onChange={event => patch('pre_command', event.target.value || null)} /></Field>
          <Field label="后置命令" hint="可选，由 cmd.exe 执行。"><textarea rows={2} value={draft.post_command ?? ''}
            onChange={event => patch('post_command', event.target.value || null)} /></Field>
          <Field label="残留进程清理" error={errors.cleanup_processes} hint="每行一个 .exe 文件名。失败时会清理同一用户会话中的同名进程。">
            <textarea className="code-field" rows={2} value={draft.cleanup_processes} onChange={event => patch('cleanup_processes', event.target.value)} />
          </Field>
        </div>
      </details>
      {error && <StepError message={error} />}
      <div className="dialog-actions"><button type="button" onClick={closeEditor} disabled={pending || avatarBusy}>取消</button>
        <button className="primary" disabled={pending || avatarBusy}>保存步骤</button></div>
    </form>
    {discard && <Dialog title="放弃未保存的修改？" close={() => setDiscard(null)}>
      <div className="dialog-content">
        <p>{isNew ? '这个步骤还没有保存。放弃后，已填写的内容会丢失。' : '放弃后，这个步骤会保留上次保存的内容。'}</p>
        <div className="dialog-actions">
          <button className="danger" onClick={discard}>放弃修改</button>
          <button className="primary" data-initial-focus onClick={() => setDiscard(null)}>继续编辑</button>
        </div>
      </div>
    </Dialog>}
  </Dialog>
}
