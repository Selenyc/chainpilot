import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bottom, button, open, position } from './app.mjs'

async function expectFocus(target, inset = false) {
  await target.waitFor()
  const state = await target.evaluate(el => {
    const style = getComputedStyle(el)
    return {
      active: document.hasFocus() && document.activeElement === el,
      visible: el.matches(':focus-visible') && style.outlineStyle !== 'none',
      width: parseFloat(style.outlineWidth), offset: parseFloat(style.outlineOffset),
    }
  })
  assert.ok(state.active, 'expected keyboard focus on ' + target)
  assert.ok(state.visible && state.width >= 2, 'missing visible focus on ' + target)
  if (inset) assert.ok(state.offset <= -state.width, 'focus outline would be clipped on ' + target)
}

async function press(page, key, target, inset = false) {
  await page.keyboard.press(key)
  await expectFocus(target, inset)
}

async function scrollWithKey(page, target, key) {
  // A rounded scrollTop can reach zero before WebView2 finishes a Home animation.
  await target.evaluate(el => {
    const start = el.scrollTop
    window.keyboardScrolled = false
    el.addEventListener('scrollend', function done() {
      if (el.scrollTop === start) return
      el.removeEventListener('scrollend', done)
      window.keyboardScrolled = true
    })
  })
  await page.keyboard.press(key)
  await page.waitForFunction(() => window.keyboardScrolled)
}

test('the named step drawer has a visible, keyboard-scrollable stop in both directions', async t => {
  const page = await open(t)
  await button(page, '任务链').click()
  const add = button(page, '新增步骤')
  const drawer = page.getByRole('dialog', { name: '新增步骤' })
  const close = button(page, '关闭')
  const save = button(page, '保存步骤')
  const name = page.getByRole('textbox', { name: '步骤名称' })
  await page.evaluate(() => scrollTo(0, 48))
  await add.focus()
  await press(page, 'Enter', name)
  await press(page, 'Shift+Tab', close)
  await press(page, 'Shift+Tab', drawer, true)
  const hint = drawer.getByText(/Page Up.*Page Down/)
  assert.ok(await hint.isVisible())
  await scrollWithKey(page, drawer, 'PageDown')
  assert.ok((await position(drawer))[1] > 0)
  await expectFocus(drawer, true)
  assert.ok(await hint.evaluate(el => el.getBoundingClientRect().top >= 0))
  await press(page, 'Shift+Tab', save)
  assert.ok(await hint.isHidden())
  await press(page, 'Tab', drawer, true)
  await scrollWithKey(page, drawer, 'PageUp')
  assert.equal((await position(drawer))[1], 0)
  await press(page, 'Tab', close)
  await press(page, 'Tab', name)
  await press(page, 'Escape', add)
  assert.equal(await page.evaluate(() => scrollY), 48)
})

test('a drawer that fits skips the scroll stop, including after a resize', async t => {
  const page = await open(t)
  await button(page, '任务链').click()
  await button(page, '新增步骤').click()
  const drawer = page.getByRole('dialog', { name: '新增步骤' })
  const close = button(page, '关闭')
  await page.setViewportSize({ width: 1440, height: 1200 })
  assert.equal(await bottom(drawer), 0)
  await press(page, 'Shift+Tab', close)
  await press(page, 'Shift+Tab', button(page, '保存步骤'))
  await press(page, 'Tab', close)
  await page.setViewportSize({ width: 920, height: 620 })
  assert.ok(await bottom(drawer) > 0)
  await press(page, 'Shift+Tab', drawer, true)
  await press(page, 'Escape', button(page, '新增步骤'))
})

test('backward tabbing keeps fields visible below the sticky heading, including advanced fields', async t => {
  const page = await open(t)
  await button(page, '任务链').click()
  await button(page, '新增步骤').click()
  const drawer = page.getByRole('dialog', { name: '新增步骤' })
  const limit = await drawer.locator('button, input, textarea, summary').count()
  for (const expanded of [false, true]) {
    if (expanded) await drawer.locator('summary').press('Enter')
    await button(page, '保存步骤').focus()
    let reachedName = false
    let visitedAdvanced = false
    for (let i = 0; i < limit && !reachedName; i++) {
      await page.keyboard.press('Shift+Tab')
      const state = await drawer.evaluate(el => {
        const active = document.activeElement
        return {
          name: active.matches('[data-initial-focus]'),
          advanced: active.matches('details textarea'),
          visible: active.matches(':focus-visible') &&
            active.getBoundingClientRect().top >= el.querySelector('.dialog-head').getBoundingClientRect().bottom,
        }
      })
      assert.ok(state.visible, 'focus hidden behind the drawer heading')
      reachedName = state.name
      visitedAdvanced ||= state.advanced
    }
    assert.ok(reachedName)
    assert.equal(visitedAdvanced, expanded)
  }
})

test('only the topmost dialog cycles Tab and closing both restores the original opener', async t => {
  const page = await open(t)
  await button(page, '任务链').click()
  const edit = button(page, '编辑 步骤 12')
  await edit.evaluate(el => el.scrollIntoView({ block: 'center' }))
  const prior = await page.evaluate(() => scrollY)
  await edit.click()
  const name = page.getByRole('textbox', { name: '步骤名称' })
  await name.fill('保留输入')
  const prompt = page.getByRole('dialog', { name: '放弃未保存的修改？' })
  const keep = button(page, '继续编辑')
  await press(page, 'Escape', keep)
  await press(page, 'Tab', prompt.getByRole('button', { name: '关闭' }))
  await press(page, 'Shift+Tab', keep)
  await press(page, 'Escape', name)
  assert.equal(await name.inputValue(), '保留输入')
  await press(page, 'Shift+Tab', button(page, '关闭'))
  const drawer = page.getByRole('dialog', { name: '编辑步骤' })
  await press(page, 'Shift+Tab', drawer, true)
  await press(page, 'Escape', keep)
  await press(page, 'Enter', drawer, true)
  await press(page, 'Escape', keep)
  await press(page, 'Shift+Tab', button(page, '放弃修改'))
  await press(page, 'Enter', edit)
  assert.equal(await page.locator('dialog[open]').count(), 0)
  assert.equal(await page.evaluate(() => scrollY), prior)
})

test('a tall confirmation can scroll with the keyboard and returns to the delete button', async t => {
  const page = await open(t)
  await button(page, '任务链').click()
  const remove = page.getByRole('button', { name: /^删除 很长/ })
  await remove.focus()
  await press(page, 'Enter', button(page, '关闭'))
  const prompt = page.getByRole('dialog', { name: '删除步骤' })
  await press(page, 'Shift+Tab', prompt, true)
  await scrollWithKey(page, prompt, 'End')
  assert.ok(Math.abs((await position(prompt))[1] - await bottom(prompt)) <= 1)
  await press(page, 'Shift+Tab', button(page, '删除步骤'))
  await press(page, 'Tab', prompt, true)
  await press(page, 'Tab', button(page, '关闭'))
  await press(page, 'Escape', remove)
})

// Hold the mocked save until React has disabled the original opener.
async function completeWrite(page, action, fail = false) {
  await page.evaluate(() => {
    window.simulateSave = () => new Promise((resolve, reject) => {
      window.finishSave = fail => fail ? reject('模拟写入失败') : resolve()
    })
  })
  await action.press('Enter')
  await page.waitForFunction(() => window.finishSave && document.querySelector('.pipeline-toolbar button').disabled)
  await expectFocus(button(page, '关闭'))
  await page.evaluate(fail => {
    window.finishSave(fail)
    delete window.finishSave
    delete window.simulateSave
  }, fail)
  if (!fail) await page.locator('dialog[open]').waitFor({ state: 'detached' })
}

test('focus stays in the editor on failure and returns to the re-enabled trigger after a retry', async t => {
  const page = await open(t)
  await button(page, '任务链').click()
  const edit = button(page, '编辑 步骤 12')
  await edit.click()
  await page.getByRole('textbox', { name: '步骤名称' }).fill('更新名称')
  const save = button(page, '保存步骤')
  await completeWrite(page, save, true)
  await expectFocus(page.getByRole('alert').filter({ hasText: '模拟写入失败' }))
  await press(page, 'Tab', button(page, '取消'))
  await press(page, 'Tab', save)
  await completeWrite(page, save)
  await expectFocus(button(page, '编辑 更新名称'))
})

test('successful deletion moves focus to a surviving step instead of the page', async t => {
  const page = await open(t)
  await button(page, '任务链').click()
  for (const [removed, next] of [[12, 13], [23, 22]]) {
    await button(page, '删除 步骤 ' + removed).press('Enter')
    await completeWrite(page, button(page, '删除步骤'))
    await expectFocus(button(page, '编辑 步骤 ' + next))
  }
})

test('log and screenshot regions are named, keyboard-scrollable and restore focus one layer at a time', async t => {
  const page = await open(t)
  await button(page, '14 天矩阵').click()
  const failure = page.locator('.matrix-cell.tone-failed')
  const drawer = page.getByRole('dialog', { name: '日志与截图' })
  const log = page.getByRole('region', { name: '运行日志' })
  const preview = button(page, '查看原始截图')
  const lightbox = page.getByRole('dialog', { name: / · 失败截图$/ })
  const exitPreview = lightbox.getByRole('button', { name: '关闭' })
  const view = page.getByRole('region', { name: '截图查看区' })
  const close = button(page, '关闭')
  await failure.focus()
  await press(page, 'Enter', close)
  await preview.locator('img').evaluate(img => img.decode())
  await press(page, 'Shift+Tab', drawer, true)
  await press(page, 'Shift+Tab', log)
  await scrollWithKey(page, log, 'PageDown')
  const logPosition = await position(log)
  await press(page, 'Tab', drawer, true)
  await press(page, 'Tab', close)
  await press(page, 'Tab', preview)
  const held = await position(drawer)
  await press(page, 'Enter', exitPreview)
  await view.locator('img').evaluate(img => img.decode())
  await page.waitForFunction(() => {
    const img = document.querySelector('.original-screenshot img')
    return document.querySelector('.screenshot-tools output').textContent === Math.round(img.width / img.naturalWidth * 100) + '%'
  })
  await press(page, 'Shift+Tab', button(page, '原始大小'))
  await page.keyboard.press('Enter')
  assert.ok(await bottom(view) > 0)
  await press(page, 'Tab', exitPreview)
  await press(page, 'Tab', view, true)
  await scrollWithKey(page, view, 'Home')
  assert.equal((await position(view))[1], 0)
  await scrollWithKey(page, view, 'PageDown')
  assert.ok((await position(view))[1] > 0)
  const zoom = button(page, '放大截图')
  for (let i = 0; i < 8 && await zoom.isEnabled(); i++) await zoom.press('Enter')
  assert.ok(await zoom.isDisabled())
  await expectFocus(view, true)
  await press(page, 'Enter', view, true)
  await press(page, 'Escape', preview)
  assert.deepEqual(await position(drawer), held)
  assert.deepEqual(await position(log), logPosition)
  await press(page, 'Escape', failure)
})
