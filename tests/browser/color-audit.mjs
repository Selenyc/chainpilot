import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { button, focused, open } from './app.mjs'
import { contrast, samplePaint } from './contrast.mjs'
import { paletteFixture } from './palette-fixture.mjs'

const output = join(process.cwd(), 'test-output', 'colors')
mkdirSync(output, { recursive: true })
const results = ['succeeded', 'warning', 'failed', 'timed_out', 'aborted']
const tones = [...results, 'waiting']

async function desktop(t, theme, running = false) {
  const page = await open(t, { prepare: async page => {
    await page.setViewportSize({ width: 1160, height: 760 })
    await page.emulateMedia({ colorScheme: theme })
    await page.clock.setFixedTime(new Date('2026-12-19T12:30:00Z'))
    await page.addInitScript(paletteFixture, running)
  } })
  await page.locator('html.desktop[data-theme="' + theme + '"] .check-panel[aria-busy=false]').waitFor()
  return page
}

for (const theme of ['light', 'dark']) {
  test(theme + ' desktop: composed contrast, selection and keyboard focus', async t => {
    const page = await desktop(t, theme)
    const dark = theme === 'dark'
    const samples = {}
    const shot = async name => {
      await page.mouse.move(1, 1)
      await page.screenshot({ path: join(output, theme + '-' + name + '.png'), animations: 'disabled' })
    }
    async function check(label, selector, part = 'text', view = page) {
      const sample = await view.locator(selector).first().evaluate(samplePaint, part)
      const { color, background, outside } = sample
      const ratio = Math.min(contrast(color, background), outside ? contrast(color, outside) : Infinity)
      // Preserve light mode's decorative lines and disabled styling.
      const target = part === 'text' || part === 'placeholder' ? 4.5
        : !dark && ['border', 'disabled'].includes(part) ? 0 : 3
      samples[label] = { ...sample, part, ratio, target }
      return background
    }

    await shot('today')
    await check('nav.active', '.sidebar [aria-current]')
    await check('nav.inactive', '.sidebar nav button:not([aria-current])')
    await check('nav.schedule', '.side-schedule small')
    await check('today.date', '.today-head time')
    await check('today.primary', '.today-head .primary')
    await check('today.primary.edge', '.today-head .primary', 'border')
    await check('today.header', '.queue thead th')
    await check('today.time', '.queue-row .row-duration')
    await check('today.group', '.queue-row .row-group')
    await check('today.action', '.row-buttons .expand-row svg', 'graphic')
    await check('today.log', '.row-buttons .log-link')
    await check('today.try', '.row-buttons .try-step')
    await check('today.search', '.query input', 'placeholder')
    await check('today.searchEdge', '.query input', 'border')
    for (const tone of [...tones, 'disabled']) {
      await check('today.' + tone, '.row-status.tone-' + tone)
      await check('sequence.' + tone, '.waypoint.tone-' + tone + ' .station-label')
      const station = '.waypoint.tone-' + tone + ' .station'
      if (tone === 'waiting') await check('station.' + tone, station, 'border')
      else await check('station.' + tone, station + ' svg', 'graphic')
    }
    await page.locator('.today-head .primary').hover()
    await check('today.primary.hover', '.today-head .primary')
    await check('today.primary.hoverEdge', '.today-head .primary', 'border')
    assert.deepEqual(await page.locator('.issue-count').allTextContents(), ['10', '1', '2', '1'])
    for (const state of ['plain', 'hover']) {
      if (state === 'hover') await page.locator('.issue-toggle').hover()
      for (const tone of ['failed', 'timed_out', 'warning', 'aborted']) {
        const selector = '.issue-kinds .tone-' + tone + ' .issue-count'
        await check('count.' + state + '.' + tone, selector)
        await check('countEdge.' + state + '.' + tone, selector, 'border')
      }
    }
    const row = page.locator('.queue-row.tone-failed').first()
    await row.locator('.row-name').hover()
    await check('today.hover', '.queue-row.tone-failed .row-text small')
    await check('today.hoverTime', '.queue-row.tone-failed .row-duration')
    await check('today.hoverStatus', '.queue-row.tone-failed .row-status')
    await row.locator('.expand-row').click()
    await check('today.expanded', '.queue-info p')
    await check('today.expandedTime', '.queue-row[data-expanded=true] .row-duration')
    await check('today.expandedStatus', '.queue-row[data-expanded=true] .row-status')
    await row.locator('.expand-row').click()
    await button(page, '异常').click()
    assert.equal(await page.locator('.queue-row').count(), 14)
    await button(page, '全部任务').click()

    await button(page, '任务链').click()
    await shot('pipeline')
    await check('pipeline.meta', '.step-meta span')
    await check('pipeline.metaIcon', '.step-meta svg', 'graphic')
    await check('pipeline.selected', '.group-filters [aria-pressed=true]')
    await check('pipeline.tag', '.pipeline-info .tag')
    await check('pipeline.disabled', '.pipeline-actions button:disabled svg', 'disabled')
    await check('pipeline.on', '.pipeline-toggle [aria-checked=true] span', 'thumb')
    await check('pipeline.off', '.pipeline-toggle [aria-checked=false] span', 'thumb')
    for (const icon of ['down', 'edit', 'copy', 'trash']) {
      const selector = '.pipeline-actions [data-icon=' + icon + '] svg'
      await page.mouse.move(1, 1)
      await check('action.' + icon, selector, 'graphic')
      await page.locator(selector).first().hover()
      await check('action.hover.' + icon, selector, 'graphic')
    }
    const add = button(page, '新增步骤')
    await add.click()
    const field = page.getByRole('textbox', { name: '步骤名称' })
    await field.waitFor()
    assert.ok(await focused(field))
    await shot('drawer')
    await check('drawer.text', '.step-form input[list]')
    await check('drawer.placeholder', '[data-initial-focus]', 'placeholder')
    await check('drawer.input', '[data-initial-focus]', 'border')
    await check('drawer.hint', '.step-form .field > small')
    await check('drawer.required', '.step-form .required-mark')
    await check('drawer.icon', '.icon-picker [aria-pressed=true] svg', 'graphic')
    await check('drawer.iconEdge', '.icon-picker [aria-pressed=true]', 'border')
    if (dark) {
      const swatches = await page.locator('.color-picker button').count()
      assert.ok(swatches > 0)
      for (let i = 1; i <= swatches; i++) {
        await check('drawer.swatch.' + i, '.color-picker button:nth-child(' + i + ')', 'border')
      }
    }
    await check('drawer.disabled', '.avatar-editor button:disabled', 'disabled')
    await check('drawer.focus', '[data-initial-focus]', 'focus')
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Shift+Tab')
    await check('drawer.focusTitle', 'dialog:focus-visible .dialog-scroll-hint')
    await shot('drawer-keyboard')
    await button(page, '保存步骤').click()
    await page.locator('.step-form [aria-invalid=true]').first().waitFor()
    await check('drawer.error', '.step-form .error-text')
    await check('drawer.errorEdge', '.step-form [aria-invalid=true]', 'border')
    assert.notDeepEqual(samples['drawer.input'].color, samples['drawer.errorEdge'].color, 'invalid border must change')
    await shot('drawer-error')
    await page.keyboard.press('Escape')
    await page.locator('dialog[open]').waitFor({ state: 'hidden' })
    assert.ok(await focused(add))

    await button(page, '14 天矩阵').click()
    await page.locator('.matrix-cell.tone-succeeded').first().waitFor()
    await shot('matrix')
    await check('matrix.date', 'thead time')
    await check('matrix.weekday', 'thead small')
    await check('matrix.today', 'th.matrix-today time')
    await check('matrix.todayLabel', 'th.matrix-today small')
    await check('matrix.range', '.segmented [aria-pressed=true]')
    await check('matrix.legend', '.legend span')
    await check('matrix.weekend', 'thead th.matrix-weekend time')
    await check('matrix.step', '.matrix-step small')
    await check('matrix.camera', '.matrix-camera svg', 'graphic')
    const cells = page.locator('td:last-child .matrix-cell')
    const marks = await cells.evaluateAll(nodes => nodes.slice(0, 6).map(node => ({
      name: node.getAttribute('aria-label'), icon: node.querySelector('svg').innerHTML,
    })))
    assert.equal(new Set(marks.map(mark => mark.icon)).size, 6)
    for (const [i, label] of ['成功', '有警告', '失败', '超时', '已中止', '未跑'].entries()) {
      assert.ok(marks[i].name.includes(label))
    }
    for (const column of ['td:nth-last-child(2)', 'td.matrix-weekend:not(:last-child)', 'td:last-child']) {
      for (const tone of tones) {
        const cell = column + ' .matrix-cell.tone-' + tone
        await check('matrix.' + column + '.' + tone, cell + ' > svg', 'graphic')
        await check('matrixEdge.' + column + '.' + tone, cell, 'border')
      }
    }
    const today = samples['matrixEdge.td:last-child.succeeded']
    const weekend = samples['matrixEdge.td.matrix-weekend:not(:last-child).succeeded']
    if (dark) assert.notDeepEqual(today.outside, weekend.outside)
    else assert.deepEqual(today.outside, weekend.outside, 'light Saturday must keep its weekend background')
    for (const tone of results) {
      const selector = 'td:last-child .matrix-cell.tone-' + tone
      await page.locator(selector).first().hover()
      await check('matrix.hover.' + tone, selector + ' > svg', 'graphic')
      await check('matrix.hoverEdge.' + tone, selector, 'border')
    }
    const success = 'td:last-child .matrix-cell.tone-succeeded'
    await page.locator(success).first().hover()
    await page.locator('tbody tr:first-child td:nth-last-child(2) button').focus()
    await page.keyboard.press('Tab')
    await check('matrix.focus', 'button.matrix-cell:focus-visible', 'focus')
    const trigger = page.locator(success).first()
    assert.ok(await focused(trigger))
    await page.keyboard.press('Enter')
    await page.getByRole('dialog').waitFor()
    await check('matrix.badge', '.evidence .badge')
    await page.keyboard.press('Escape')
    await page.locator('dialog[open]').waitFor({ state: 'hidden' })
    assert.ok(await focused(trigger))
    await page.locator('.run-list > summary').click()
    for (const tone of results) {
      await check('history.' + tone, '.run-record .badge.tone-' + tone)
    }
    await page.locator('.run-list > summary').click()
    for (const days of [30, 7, 14]) {
      await button(page, days + ' 天').click()
      await page.getByRole('heading', { name: days + ' 天矩阵' }).waitFor()
      await button(page, days + ' 天矩阵').waitFor()
      await page.locator('.matrix-panel[aria-busy=false] td:last-child .tone-failed').first().waitFor()
      assert.equal(await page.locator('thead time').count(), days)
      if (days === 30) {
        await page.setViewportSize({ width: 920, height: 620 })
        await shot('matrix-compact')
        const warning = page.locator('td:last-child .matrix-cell.tone-warning').first()
        await warning.focus()
        await page.keyboard.press('Shift+Tab')
        await page.keyboard.press('Tab')
        assert.ok(await focused(warning))
        await check('matrix.compactFocus', '.compact .matrix-cell:focus-visible', 'focus')
        if (dark) {
          const offset = await warning.evaluate(el => parseFloat(getComputedStyle(el).outlineOffset))
          assert.equal(offset, -1, 'leave the warning symbol clear in the narrowest cells')
        }
        await shot('matrix-compact-focus')
        await page.setViewportSize({ width: 1160, height: 760 })
      }
    }

    await button(page, '实时日志').click()
    await page.locator('.log-error').waitFor()
    await shot('logs')
    await check('log.shell', '.terminal-shell', 'border')
    await check('log.count', '.terminal-bar small')
    for (const type of ['info', 'stdout', 'warning', 'stderr', 'error']) {
      for (const part of ['time', '.log-level', 'b', 'span:last-child']) {
        await check('log.' + type + '.' + part, '.log-' + type + ' ' + part)
      }
    }
    await page.locator('.log-info').hover()
    await check('log.hover', '.log-info time')
    await page.getByRole('searchbox', { name: '搜索日志' }).fill('无匹配示例')
    await check('log.empty', '.terminal-empty')
    await check('log.disabled', '.terminal-bar button:disabled', 'disabled')
    await button(page, '清除筛选').click()
    assert.equal(await page.locator('.log-line').count(), 5)

    const live = await desktop(t, theme, true)
    await check('running.icon', '.waypoint.tone-running .station svg', 'graphic', live)
    await check('running.time', '.queue-row.tone-running .row-duration', 'text', live)
    for (const selector of ['.tone-running .row-status', '.live-step span', '.tone-running .station-label']) {
      await check('running.' + selector, selector, 'text', live)
    }
    await live.screenshot({ path: join(output, theme + '-running.png'), animations: 'disabled' })
    writeFileSync(join(output, theme + '-contrast.json'), JSON.stringify(samples, null, 2))
    const failures = Object.entries(samples).filter(([, sample]) => sample.ratio < sample.target)
    assert.deepEqual(failures.map(([name, sample]) => name + ' ' + sample.ratio.toFixed(2)), [])
  })
}
