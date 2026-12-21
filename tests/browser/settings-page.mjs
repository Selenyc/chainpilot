import assert from 'node:assert/strict'
import { test } from 'node:test'
import { button, open } from './app.mjs'

test('settings page exposes Windows-style categories and keeps appearance controls in settings', async t => {
  const page = await open(t)
  await button(page, '环境与设置').click()
  await page.getByRole('heading', { name: '应用设置' }).waitFor()

  const nav = page.locator('.settings-nav button')
  assert.equal(await nav.count(), 5)
  assert.equal(await page.locator('.settings-category-head h2').textContent(), '外观')
  assert.equal(await page.locator('.theme-choice').count(), 3)
  assert.ok(await page.getByText('窗口材质', { exact: true }).count() >= 1)

  await nav.filter({ hasText: '运行环境' }).click()
  assert.equal(await page.locator('.settings-category-head h2').textContent(), '运行环境')
  assert.ok(await page.getByText('本机状态', { exact: true }).isVisible())

  await nav.filter({ hasText: '定时与唤醒' }).click()
  assert.equal(await page.locator('.settings-category-head h2').textContent(), '定时与唤醒')
  assert.ok(await page.locator('#定时调度与休眠唤醒').isVisible())
  assert.equal(await page.locator('.settings-nav button.is-active').textContent().then(text => text.includes('定时与唤醒')), true)
})
