import assert from 'node:assert/strict'
import { test } from 'node:test'
import { button, focused, open } from './app.mjs'

test('search keeps chain numbering and a waypoint reveals a hidden step without running it', async t => {
  const page = await open(t)
  const search = page.getByRole('searchbox', { name: '搜索任务或分组' })
  const rows = page.locator('.queue-row')
  assert.equal(await rows.count(), 24)
  await search.fill('步骤 23')
  assert.equal(await rows.count(), 1)
  assert.equal(await rows.locator('.row-index').textContent(), '24')
  await page.getByRole('button', { name: /^第 9 步 · / }).press('Enter')
  assert.equal(await rows.count(), 24)
  const row = rows.nth(8)
  assert.equal(await search.inputValue(), '')
  assert.ok(await focused(row.locator('.row-name')))
  assert.equal(await row.getAttribute('data-expanded'), 'true')
  assert.equal(await page.locator('.queue-info h3').textContent(), '步骤 8')
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.ok(await button(page, '从此续跑').isEnabled())
})

test('an empty filter can be cleared from the keyboard, even after a narrow resize', async t => {
  const page = await open(t)
  await page.setViewportSize({ width: 320, height: 640 })
  await page.getByRole('button', { name: /^异常/ }).press('Space')
  await page.getByText('没有符合当前筛选条件的任务。').waitFor()
  await button(page, '清除筛选').press('Enter')
  const search = page.getByRole('searchbox', { name: '搜索任务或分组' })
  assert.ok(await focused(search))
  assert.equal(await page.locator('.queue-row').count(), 24)
  await page.getByRole('button', { name: /^第 8 步 · / }).press('Enter')
  assert.ok(await page.locator('.queue-info h3').evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
})

test('Tab and Shift+Tab reveal multiline fields fully inside the sticky step editor', async t => {
  const page = await open(t)
  await button(page, '任务链').click()
  await button(page, '新增步骤').press('Enter')
  await page.locator('details.advanced').evaluate(el => { el.open = true })
  const initial = page.locator('[data-initial-focus]')
  for (const key of ['Tab', 'Shift+Tab']) {
    let seen = 0
    for (let n = 0; n < 80; n++) {
      await page.keyboard.press(key)
      if (await focused(initial)) break
      const bounds = await page.evaluate(() => {
        const el = document.activeElement
        if (el.tagName !== 'TEXTAREA') return null
        const rect = el.getBoundingClientRect()
        const header = el.closest('dialog').querySelector('.dialog-head').getBoundingClientRect()
        return { top: rect.top - header.bottom, bottom: innerHeight - rect.bottom }
      })
      if (!bounds) continue
      seen++
      assert.ok(bounds.top >= 2 && bounds.bottom >= 2, key + ' clipped the field ' + JSON.stringify(bounds))
    }
    assert.ok(seen >= 4)
    assert.ok(await focused(initial))
  }
})

test('scroll buttons reveal distant steps and preserve the chain index; a long review can be read by keyboard', async t => {
  const page = await open(t)
  const rail = page.locator('.sequence')
  const before = button(page, '查看前面的步骤')
  const after = button(page, '查看后面的步骤')
  assert.ok(await before.isDisabled())
  await after.press('Enter')
  await page.waitForFunction(() => document.querySelector('.sequence').scrollLeft > 0)
  assert.ok(await before.isEnabled())
  await before.press('Enter')
  await page.waitForFunction(() => document.querySelector('.sequence').scrollLeft === 0)
  await rail.getByRole('button').last().press('Enter')
  assert.ok(await focused(page.locator('.queue-row').last().locator('.row-name')))
  await page.setViewportSize({ width: 320, height: 640 })
  await page.getByRole('searchbox').fill('不存在的任务')
  await button(page, '继续未完成').press('Enter')
  const list = page.getByRole('list', { name: '本次运行清单' })
  assert.equal(await list.getByRole('listitem').count(), 24)
  assert.equal(await list.getByText('筛选外').count(), 24)
  assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth))
  await page.keyboard.press('Shift+Tab')
  assert.ok(await focused(list))
  await page.keyboard.press('End')
  await page.waitForFunction(() => {
    const el = document.querySelector('.review-list')
    return el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight <= 1
  })
  await page.keyboard.press('Escape')
  assert.ok(await focused(button(page, '继续未完成')))
})
