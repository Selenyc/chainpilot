import assert from 'node:assert/strict'
import { test } from 'node:test'
import { button, focused, open } from './app.mjs'

async function fixture(t, mode = '') {
  return open(t, { prepare: page => page.addInitScript(mode => {
    window.commands = []
    window.update = () => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'chainpilot:changed' })
    window.interceptIPC = async (invoke, command, args) => {
      if (command === 'get_state') {
        if (window.rejectRead) throw Error('模拟读取失败')
        if (mode === 'delayed' && window.commands.at(-1)?.[0] === 'start_run') {
          await new Promise(resolve => { window.finishRead = resolve })
        }
        if (!window.data) {
          const state = await invoke(command, args)
          const steps = state.config.steps.slice(0, 6).map((step, index) => ({
            ...step, enabled: index !== 4, group: index < 3 ? '分组一' : '分组二', needs_admin: false,
          }))
          const statuses = ['succeeded', 'warning', 'succeeded', 'failed', 'warning']
          const results = statuses.map((status, index) => ({
            id: steps[index].id, status, duration_ms: 1500, exit_code: 0, error: '原因 ' + index,
          }))
          state.config.steps = steps
          if (mode === 'admin') steps[1].needs_admin = true
          state.config.post_action = { action: 'lock', countdown_secs: 30 }
          state.latest_step_runs = [{ id: 'latest', started_at: new Date().toISOString(), steps: results }]
          window.data = state
        }
        return structuredClone(window.data)
      }
      if (command === 'dashboard_health') {
        const health = await invoke(command, args)
        health.diagnostics = [{ step: 4, reason: 'failed', hint: '检查模拟任务' }]
        if (mode === 'missing') health.missing = [3]
        return health
      }
      if (['start_run', 'manual_access', 'run_once', 'abort_run', 'cancel_post_action'].includes(command)) {
        window.commands.push([command, args])
        if (command === 'run_once' && window.cancelAuthorization) throw Error('已取消 Windows 授权，可稍后重试')
        if (command === 'run_once' && window.delayWorker) await new Promise(resolve => { window.finishWorker = resolve })
        return command === 'manual_access' && mode === 'admin' ? 'mock-confirmation' : null
      }
      return invoke(command, args)
    }
  }, mode) })
}

const actions = p => p.evaluate(() => commands)
const filter = p => p.getByRole('searchbox').fill('步骤 1')
const confirm = p => button(p, '确认运行 3 步').press('Enter')
const review = page => page.getByRole('dialog', { name: '确认运行范围' })

test('filtered review lists hidden steps and post-action; Escape and cancellation do not invoke any run commands', async t => {
  const page = await fixture(t)
  await filter(page)
  assert.equal(await page.locator('.queue-row').count(), 1)
  const trigger = button(page, '继续未完成')
  await trigger.press('Enter')
  assert.ok(await focused(button(page, '取消')))
  assert.deepEqual(await review(page).locator('li strong').allTextContents(), ['步骤 1', '步骤 3', '步骤 5'])
  assert.deepEqual(await review(page).locator('.review-index').allTextContents(), ['02', '04', '06'])
  assert.equal(await review(page).getByText('筛选外').count(), 2)
  assert.match(await review(page).innerText(), /倒计时 30 秒将锁屏/)
  await page.keyboard.press('Escape')
  assert.ok(await focused(trigger))
  await trigger.press('Enter')
  await button(page, '取消').press('Enter')
  assert.deepEqual(await actions(page), [])
  await trigger.press('Enter')
  await confirm(page)
  assert.deepEqual(await actions(page), [
    ['manual_access', { trigger: 'unfinished', stepId: null }],
    ['start_run', { trigger: 'unfinished', stepId: null }],
  ])
})

test('group filters also guard manual and resume without changing direct single runs or unfiltered runs', async t => {
  const page = await fixture(t)
  await page.getByLabel('任务分组').selectOption('分组一')
  await button(page, '一键运行全部').click()
  assert.equal(await review(page).getByRole('listitem').count(), 5)
  assert.equal(await review(page).getByText('筛选外').count(), 2)
  await page.keyboard.press('Escape')
  await button(page, '展开 步骤 2 的详情').click()
  await button(page, '从此续跑').click()
  assert.deepEqual(await review(page).locator('li strong').allTextContents(), ['步骤 2', '步骤 3', '步骤 5'])
  await confirm(page)
  await button(page, '试跑 步骤 1').click()
  await button(page, '清除筛选').click()
  await button(page, '一键运行全部').click()
  assert.deepEqual((await actions(page)).filter(([cmd]) => cmd === 'start_run').map(([, request]) => request), [
    { trigger: 'resume', stepId: '2' }, { trigger: 'single', stepId: '1' }, { trigger: 'manual', stepId: null },
  ])
})

test('reviewed unfinished steps go straight to Windows authorization without another app dialog', async t => {
  const page = await fixture(t, 'admin')
  await button(page, '未完成').click()
  await button(page, '继续未完成').click()
  assert.equal(await review(page).getByText('筛选外').count(), 0)
  await confirm(page)
  await page.waitForFunction(() => commands.length === 2)
  assert.deepEqual(await actions(page), [
    ['manual_access', { trigger: 'unfinished', stepId: null }],
    ['run_once', { trigger: 'unfinished', stepId: null, confirmed: 'mock-confirmation' }],
  ])
  assert.equal(await page.getByRole('dialog').count(), 0)
})

test('unfiltered manual, unfinished, single, resume and tray dispatch each authorize exactly once', async t => {
  const page = await fixture(t, 'admin')
  await button(page, '一键运行全部').click()
  await button(page, '继续未完成').click()
  await button(page, '试跑 步骤 1').click()
  await button(page, '展开 步骤 2 的详情').click()
  await button(page, '从此续跑').click()
  await page.waitForFunction(() => commands.length === 8)
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'chainpilot:manual' }))
  await page.waitForFunction(() => commands.length === 10)
  const expected = [['manual', null], ['unfinished', null], ['single', '1'], ['resume', '2'], ['manual', null]]
  assert.deepEqual(await actions(page), expected.flatMap(([trigger, stepId]) => [
    ['manual_access', { trigger, stepId }], ['run_once', { trigger, stepId, confirmed: 'mock-confirmation' }],
  ]))
  assert.equal(await page.getByRole('dialog').count(), 0)
})

test('cancelling Windows authorization reports once without a modal or automatic retry', async t => {
  const page = await fixture(t, 'admin')
  await page.evaluate(() => { window.cancelAuthorization = true })
  await button(page, '继续未完成').click()
  await page.getByRole('alert').filter({ hasText: '已取消 Windows 授权' }).waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.deepEqual((await actions(page)).map(([cmd]) => cmd), ['manual_access', 'run_once'])
  await page.evaluate(() => { window.cancelAuthorization = false })
  await button(page, '继续未完成').click()
  await page.waitForFunction(() => commands.length === 4)
  assert.equal(await page.getByText(/已取消 Windows 授权/).count(), 0)
})

test('waiting for Windows blocks duplicate runs while leaving stop and countdown controls usable', async t => {
  const page = await fixture(t, 'admin')
  await page.evaluate(() => { window.delayWorker = true })
  await button(page, '继续未完成').click()
  await page.waitForFunction(() => !!window.finishWorker)
  assert.ok(await button(page, '一键运行全部').isDisabled())
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'chainpilot:manual' }))
  await page.evaluate(() => { data.running = true; return update() })
  await button(page, '中止运行').click()
  await page.evaluate(() => { data.countdown = { action: 'lock', deadline_ms: Date.now() + 30000 }; return update() })
  await button(page, '取消收尾动作').click()
  await page.evaluate(() => { data.running = false; data.countdown = null; finishWorker() })
  await button(page, '继续未完成').waitFor()
  assert.deepEqual((await actions(page)).map(([cmd]) => cmd), ['manual_access', 'run_once', 'abort_run', 'cancel_post_action'])
})

test('a changed selection or unavailable snapshot at confirmation is never executed', async t => {
  const page = await fixture(t)
  await filter(page)
  await button(page, '继续未完成').click()
  await page.evaluate(() => { data.config.steps[5].enabled = false })
  await confirm(page)
  await page.getByText(/请重新核对运行清单/).waitFor()
  await button(page, '关闭提示').click()
  await button(page, '继续未完成').click()
  await page.evaluate(() => { window.rejectRead = true })
  await button(page, '确认运行 2 步').click()
  await page.getByText(/暂时无法确认任务范围/).waitFor()
  await page.evaluate(() => { window.rejectRead = false })
  await button(page, '重新连接').click()
  await page.locator('.connection-notice').waitFor({ state: 'detached' })
  assert.deepEqual(await actions(page), [])
})

test('a new countdown takes priority over a filtered review', async t => {
  const page = await fixture(t)
  await filter(page)
  await button(page, '继续未完成').click()
  await page.evaluate(() => { data.countdown = { action: 'lock', deadline_ms: Date.now() + 30000 }; return update() })
  await review(page).waitFor({ state: 'detached' })
  assert.ok(await button(page, '取消收尾动作').isEnabled())
  assert.deepEqual(await actions(page), [])
})

test('all today issues remain discoverable when filtered; setup failures still have a separate action', async t => {
  const page = await fixture(t, 'missing')
  await button(page, '重新查找').waitFor()
  await filter(page)
  const issues = page.locator('.issue-toggle')
  assert.match(await issues.innerText(), /今日异常 2 项/)
  assert.match(await issues.innerText(), /警告\s+1\b/)
  assert.match(await issues.innerText(), /失败\s+1\b/)
  await issues.press('Enter')
  assert.deepEqual(await page.locator('.issue-copy strong').allTextContents(), ['步骤 1', '步骤 3'])
  assert.deepEqual(await page.locator('.issue-copy p').allTextContents(), ['原因 1', '原因 3'])
  await button(page, '定位到任务').last().press('Enter')
  assert.ok(await focused(page.locator('.queue-row[data-index="3"] .row-name')))
  assert.deepEqual(await actions(page), [])
})

test('run buttons stay locked while a successful dispatch is waiting for its state read', async t => {
  const page = await fixture(t, 'delayed')
  const start = button(page, '继续未完成')
  await start.click()
  await page.waitForFunction(() => !!window.finishRead)
  assert.ok(await start.isDisabled())
  assert.ok(await button(page, '一键运行全部').isDisabled())
  await page.evaluate(() => { data.running = true; finishRead() })
  await button(page, '中止运行').waitFor()
  assert.ok(await button(page, '中止运行').isEnabled())
  assert.equal((await actions(page)).length, 2)
})
