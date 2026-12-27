import assert from 'node:assert/strict'
import { test } from 'node:test'
import { button, focused, open } from './app.mjs'
import { contrast, samplePaint } from './contrast.mjs'

async function desktop(t, theme = 'light') {
  return open(t, { prepare: page => page.addInitScript(initialTheme => {
    window.isTauri = true
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' } } }
    window.writes = []
    window.interceptIPC = async (invoke, command, args) => {
      if (command === 'set_window_material') {
        window.nativeMaterial = args.material
        return window.unavailable && args.material !== 'solid' ? '系统已关闭透明效果' : null
      }
      if (command === 'save_config') {
        if (window.writeFailure) throw new Error('写入受限')
        window.writes.push(args.config.ui)
        localStorage.setItem('saved', JSON.stringify(args.config.ui))
        return
      }
      const result = await invoke(command, args)
      if (command === 'get_state') {
        result.config.ui = JSON.parse(localStorage.getItem('saved')) ?? { theme: initialTheme }
      }
      return result
    }
  }, theme) })
}

const material = (page, name) => page.getByRole('radio', { name, exact: true })
const applied = (page, name) => page.waitForFunction(value =>
  document.documentElement.dataset.material === value && window.nativeMaterial === value, name)

test('live preview, keyboard cancel and close button all restore the previous backdrop', async t => {
  const page = await desktop(t)
  await applied(page, 'mica')
  const opener = button(page, '窗口材质')
  for (const [width, height] of [[1160, 760], [920, 620], [1440, 960], [480, 640]]) {
    await page.setViewportSize({ width, height })
    const sidebar = page.locator('.sidebar')
    assert.ok(await sidebar.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    const box = await opener.boundingBox()
    assert.ok(box.y + box.height <= height && box.y >= 32, 'material shortcut must be visible')
    await opener.click()
    const dialog = page.getByRole('dialog', { name: '窗口材质' })
    assert.equal(await dialog.getByRole('radio').count(), 4)
    assert.ok(await focused(material(page, '云母')))
    await page.keyboard.press('ArrowRight')
    await applied(page, 'acrylic')
    assert.equal(await dialog.locator('.window-frame').count(), 1)
    await page.keyboard.press('Escape')
    await applied(page, 'mica')
    assert.ok(await focused(opener))
  }
  for (const name of ['取消', '关闭']) {
    await opener.click()
    await material(page, '纯色').check()
    await applied(page, 'solid')
    const scope = name === '关闭' ? page.getByRole('dialog').locator('.dialog-head') : page.getByRole('dialog')
    await button(scope, name).click()
    await applied(page, 'mica')
  }
  assert.deepEqual(await page.evaluate(() => window.writes), [])
})

test('saving a material survives reload and changing the theme preserves transparency', async t => {
  const page = await desktop(t)
  await button(page, '窗口材质').click()
  await material(page, '透明').check()
  await applied(page, 'transparent')
  const range = page.getByRole('slider', { name: '背景透明度' })
  await range.press('ArrowRight')
  assert.equal(await range.inputValue(), '21')
  await button(page, '确定').click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.deepEqual(await page.evaluate(() => window.writes), [{ theme: 'light', material: 'transparent', transparency: 21 }])
  await button(page, '深色主题').click()
  await page.waitForFunction(() => window.writes.length === 2)
  await page.reload()
  await applied(page, 'transparent')
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark')
  await button(page, '窗口材质').click()
  assert.equal(await range.inputValue(), '21')
  await range.press('End')
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--window-transparency')), '21%')
})

test('unsupported materials use a solid backdrop and settings cannot silently fail to save', async t => {
  const page = await desktop(t)
  await applied(page, 'mica')
  await page.evaluate(() => { window.unavailable = true; window.writeFailure = true })
  await button(page, '窗口材质').click()
  await material(page, '磨砂玻璃').check()
  await page.getByText('系统已关闭透明效果').waitFor()
  assert.equal(await page.locator('html').getAttribute('data-material'), 'solid')
  await button(page, '确定').click()
  await page.getByText(/保存失败.*写入受限/).waitFor()
  await page.evaluate(() => { window.unavailable = false })
  await button(page, '取消').click()
  await applied(page, 'mica')
  await page.emulateMedia({ forcedColors: 'active' })
  await applied(page, 'solid')
  await page.emulateMedia({ forcedColors: 'none' })
  await applied(page, 'mica')
  assert.deepEqual(await page.evaluate(() => window.writes), [])
})

for (const theme of ['light', 'dark']) {
  test(theme + ' text stays legible over a contrasting background', async t => {
    const page = await desktop(t, theme)
    await button(page, '窗口材质').click()
    await material(page, '透明').check()
    await page.getByRole('slider').press('End')
    await button(page, '确定').click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await applied(page, 'transparent')
    await page.addStyleTag({ content: 'html.desktop {background: ' + (theme === 'light' ? 'black' : 'white') + ' !important}' })
    for (const selector of ['.today-head h1', '.today-head time', '.scope-tabs button[aria-pressed="true"]',
      '.scope-tabs button[aria-pressed="false"]', '.queue-row .row-group', '.sidebar nav button:not([aria-current])', '.brand strong']) {
      const { color, background } = await page.locator(selector).first().evaluate(samplePaint, 'text')
      const ratio = contrast(color, background)
      assert.ok(ratio >= (selector.endsWith('h1') ? 3 : 4.5), selector + ' has contrast ' + ratio)
    }
  })
}
