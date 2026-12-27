import assert from 'node:assert/strict'
import { test } from 'node:test'
import { button, focused, open, position } from './app.mjs'

async function desktop(t) {
  return open(t, { prepare: page => page.addInitScript(() => {
    window.isTauri = true
    window.actions = []
    window.interceptIPC = (invoke, command, args) => {
      if (!command.startsWith('plugin:window|')) return invoke(command, args)
      if (command === 'plugin:window|is_maximized') return Promise.resolve(Boolean(window.maximized))
      window.actions.push(command)
      if (command === 'plugin:window|toggle_maximize') {
        window.maximized = !window.maximized
        window.dispatchEvent(new Event('resize'))
      }
      return Promise.resolve()
    }
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' } } }
  }) })
}

async function checkFrame(page) {
  const frame = page.locator('.window-frame')
  assert.equal(await frame.count(), 1)
  const bounds = await frame.boundingBox()
  assert.deepEqual(bounds, { x: 0, y: 0, width: page.viewportSize().width, height: 32 })
  assert.ok(await frame.evaluate(el => Array.from(el.children).every(button => {
    const { x, y, width, height } = button.getBoundingClientRect()
    return document.elementFromPoint(x + width / 2, y + height / 2)?.closest('button') === button
      && !button.hasAttribute('data-tauri-drag-region')
  })))
}

test('desktop controls reach only window commands and leave page controls clear', async t => {
  const page = await desktop(t)
  for (const [width, height] of [[1160,760],[920,620],[1440,960],[760,550],[480,650]]) {
    await page.setViewportSize({width, height})
    await checkFrame(page)
    const caption = await page.locator('.window-frame').boundingBox()
    const title = await page.locator('.today-head h1').boundingBox()
    const viewport = await page.locator('.page-viewport').boundingBox()
    const brand = await page.locator('.brand').boundingBox()
    assert.ok(viewport.y >= caption.height, 'the scrollbar must start below the window controls')
    assert.ok(title.y - caption.height >= (width >= 1021 && height > 685 ? 12 : 8))
    if (width > 585) assert.ok(Math.abs(brand.y - title.y) < 8, 'align the title and brand')
    assert.ok(await page.locator('.page-viewport').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    assert.ok(await page.locator('.brand').evaluate(el => el.hasAttribute('data-tauri-drag-region')))
  }
  await button(page, '最大化').click()
  await button(page, '还原').click()
  await button(page, '最小化').click()
  await button(page, '关闭').click()
  assert.deepEqual(await page.evaluate(() => window.actions), [
    'plugin:window|toggle_maximize', 'plugin:window|toggle_maximize', 'plugin:window|minimize', 'plugin:window|close',
  ])
})

test('window stays fixed above the sticky queue and over nested dialogs without stealing Tab', async t => {
  const page = await desktop(t)
  const viewport = page.locator('.page-viewport')
  await viewport.evaluate(el => el.scrollTop = 420)
  assert.ok((await position(viewport))[1] > 0)
  await checkFrame(page)
  await button(page, '任务链').click()
  assert.equal((await position(viewport))[1], 0)
  const edit = button(page, '编辑 步骤 12')
  await edit.evaluate(el => el.scrollIntoView({block:'center'}))
  const prior = await position(viewport)
  await edit.click()
  const name = page.getByRole('textbox', {name:'步骤名称'})
  await name.fill('保留输入')
  await checkFrame(page)
  assert.ok(await page.locator('dialog.drawer').evaluate(el => el.getBoundingClientRect().top >= 32))
  await button(page, '最大化').click()
  assert.ok(await focused(name))
  await page.keyboard.press('Escape')
  await checkFrame(page)
  const keep = button(page, '继续编辑')
  assert.ok(await focused(keep))
  await button(page, '还原').click()
  assert.ok(await focused(keep))
  await page.keyboard.press('Tab')
  assert.ok(await focused(button(page.getByRole('dialog', {name: '放弃未保存的修改？'}).locator('.dialog-head'), '关闭')))
  await page.keyboard.press('Escape')
  assert.equal(await name.inputValue(), '保留输入')
  await checkFrame(page)
  await page.keyboard.press('Escape')
  await button(page,'放弃修改').click()
  await checkFrame(page)
  assert.ok(await focused(edit))
  assert.deepEqual(await position(viewport), prior)
})

test('a regular browser has no simulated window buttons', async t => {
  const page = await open(t)
  assert.equal(await page.locator('.window-frame').count(), 0)
  assert.equal(await page.locator('.page-viewport').evaluate(el => getComputedStyle(el).display), 'contents')
})

test('at the desktop minimum height Page Up returns to the start of the basic editor', async t => {
  const page = await desktop(t)
  await button(page,'任务链').click()
  await button(page,'新增步骤').press('Enter')
  const drawer = page.locator('dialog.drawer')
  await button(page,'保存步骤').focus()
  await page.keyboard.press('Tab')
  assert.ok(await focused(drawer))
  await drawer.evaluate(el => el.scrollTop = el.scrollHeight)
  assert.ok((await position(drawer))[1] > 0)
  await page.keyboard.press('PageUp')
  await page.waitForFunction(() => document.querySelector('dialog.drawer').scrollTop === 0)
  await checkFrame(page)
})

test('dragging the task list scrolls its own viewport and Escape cancels without reordering', async t => {
  const page = await desktop(t)
  await page.emulateMedia({ reducedMotion:'no-preference' })
  await button(page,'任务链').click()
  const first = page.locator('.pipeline-step').first()
  const rect = await first.boundingBox()
  const id = await first.getAttribute('data-step-id')
  const x = rect.x + 25
  await page.mouse.move(x, rect.y + rect.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, page.viewportSize().height-5, {steps:5})
  await page.waitForFunction(() => document.querySelector('.page-viewport').scrollTop > 80)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await page.waitForFunction(() => !document.body.classList.contains('is-reordering-pipeline'))
  assert.equal(await first.getAttribute('data-step-id'), id)
  assert.equal(await page.evaluate(() => window.scrollY), 0)
  await checkFrame(page)
})
