import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taskTemplates } from '../src/model.ts'
import { resolveStepIcon, stepIconPaths, stepIcons } from '../src/step-icons.ts'

test('keeps the common step icons and templates mapped to their SVG paths', () => {
  for (const key of ['gamepad', 'sparkles', 'sword', 'shield', 'wrench', 'clock', 'terminal', 'rocket', 'star', 'flame']) {
    assert.equal(resolveStepIcon(key), key)
    assert.ok(stepIcons[key])
    assert.match(stepIconPaths[key], /^[Mm]/)
    if (key !== 'terminal') assert.notEqual(stepIconPaths[key], stepIconPaths.terminal)
  }
  for (const { icon } of Object.values(taskTemplates)) {
    assert.equal(resolveStepIcon(icon), icon)
  }
})

test('preserves the legacy spark icon and falls back for unknown keys', () => {
  assert.equal(resolveStepIcon('spark'), 'sparkles')
  for (const key of ['', undefined, null, 'missing', '__proto__', 'constructor']) {
    assert.equal(resolveStepIcon(key), 'terminal')
  }
})
