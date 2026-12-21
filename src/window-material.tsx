import { useEffect, useLayoutEffect, useState } from 'react'
import { call } from './api.ts'
import type { Config, WindowMaterial } from './model.ts'
import { Dialog, errorText } from './ui.tsx'
import { desktop } from './window-frame.tsx'
import './window-material.css'

const options = {
  mica: ['云母', '取用桌面壁纸的色调，背景柔和，不会透出其他窗口。'],
  acrylic: ['磨砂玻璃', '模糊背后的窗口，保留光影和颜色。'],
  transparent: ['透明', '可以看见背后的窗口，文字和按钮保持清晰。'],
  solid: ['纯色', '使用当前主题的纯色背景，完全不透明。'],
} satisfies Record<WindowMaterial, [string, string]>

export type MaterialSettings = { material: WindowMaterial; transparency: number }
export function materialSettings(ui?: Config['ui']): MaterialSettings {
  return {
    material: ui?.material ?? 'mica',
    transparency: Math.max(5, Math.min(35, ui?.transparency ?? 20)),
  }
}

export function useWindowMaterial({ material, transparency }: MaterialSettings, ready: boolean) {
  const [notice, setNotice] = useState('')
  useLayoutEffect(() => {
    if (desktop) document.documentElement.style.setProperty('--window-transparency', transparency + '%')
  }, [transparency])

  useEffect(() => {
    if (!desktop || !ready) return
    const root = document.documentElement
    const reduced = matchMedia('(forced-colors: active), (prefers-reduced-transparency: reduce)')
    let revision = 0
    const apply = async () => {
      const current = ++revision
      const useSolid = reduced.matches && material !== 'solid'
      try {
        const reason = await call('set_window_material', { material: useSolid ? 'solid' : material })
        if (current !== revision) return
        root.dataset.material = reason || useSolid ? 'solid' : material
        setNotice(useSolid ? '系统要求减少透明效果，当前使用纯色。' : reason ?? '')
      } catch {
        if (current !== revision) return
        root.dataset.material = 'solid'
        setNotice('暂时无法应用窗口材质，当前使用纯色。')
      }
    }
    void apply()
    // A user may enable Windows transparency while this dialog stays open.
    reduced.addEventListener('change', apply)
    window.addEventListener('focus', apply)
    return () => {
      revision++
      reduced.removeEventListener('change', apply)
      window.removeEventListener('focus', apply)
    }
  }, [material, ready])
  return notice
}

export function MaterialDialog({ value, change, close, save, notice }: {
  value: MaterialSettings; change: (next: MaterialSettings) => void
  close: () => void; save: () => Promise<void>; notice: string
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  async function confirm() {
    if (saving) return
    setSaving(true)
    setError('')
    try { await save() }
    catch (reason) {
      setError('保存失败，' + errorText(reason))
      setSaving(false)
    }
  }
  return <Dialog title="窗口材质" close={() => { if (!saving) close() }}>
    <div className="material-picker">
      <div className="material-options" role="radiogroup" aria-label="背景材质">
        {(Object.keys(options) as WindowMaterial[]).map(key => <label key={key}>
          <span className={'material-sample sample-' + key} aria-hidden="true"><i /></span>
          <span className="material-name">
            <input type="radio" name="material" value={key} checked={value.material === key}
              data-initial-focus={value.material === key || undefined} disabled={saving}
              onChange={() => change({ ...value, material: key })}/>
            {options[key][0]}
          </span>
        </label>)}
      </div>
      <p role="status" className={notice ? 'material-notice' : ''}>{notice || options[value.material][1]}</p>
      {value.material === 'transparent' && <label className="material-range">
        背景透明度
        <input type="range" aria-label="背景透明度" aria-valuetext={value.transparency + '%'}
          min="5" max="35" value={value.transparency} disabled={saving || !!notice}
          onChange={event => change({ ...value, transparency: event.target.valueAsNumber })}/>
        <span>{value.transparency}%</span>
      </label>}
      {error && <p role="alert" className="form-error">{error}</p>}
    </div>
    <footer className="material-actions">
      <button disabled={saving} onClick={close}>取消</button>
      <button className="primary" disabled={saving} onClick={() => void confirm()}>{saving ? '保存中…' : '确定'}</button>
    </footer>
  </Dialog>
}
