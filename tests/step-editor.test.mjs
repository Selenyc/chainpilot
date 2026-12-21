import assert from 'node:assert/strict'
import { test } from 'node:test'
import { newStep } from '../src/model.ts'
import { prepareStep, stepDraft, stepEdited } from '../src/step-editor.ts'

test('unchanged, reverted, template and copied steps close without prompting', () => {
  for (const step of [newStep('blank'), newStep('preset', 'python'), { ...newStep('copy'), name: '副本' }]) {
    const draft = stepDraft(step)
    assert.equal(stepEdited(step, draft), false)
    draft.name += 'x'
    assert.equal(stepEdited(step, draft), true)
    draft.name = step.name
    assert.equal(stepEdited(step, draft), false)
  }
})

test('closing protects partial input and changes outside the name field', () => {
  const step = newStep('editing', 'python')
  for (const [key, value] of Object.entries({
    args: '[', cleanup_processes: 'helper.exe\n', command: '', working_dir: 'D:\\Temp',
    timeout_minutes: NaN, avatar_path: 'icon.png', icon: 'shield', capture_on_failure: false,
    needs_admin: true, pre_command: 'echo ready', detached_children: true,
  })) {
    assert.equal(stepEdited(step, { ...stepDraft(step), [key]: value }), true, key)
  }
})

test('blank and whitespace-only required values produce simultaneous field errors', () => {
  const empty = stepDraft(newStep('blank'))
  for (const draft of [empty, { ...empty, name: '\t ', command: '   ' }]) {
    const result = prepareStep(draft)
    assert.equal(result.step, null)
    assert.deepEqual(Object.keys(result.errors), ['name', 'command'])
    assert.match(result.errors.name, /名称/)
    assert.match(result.errors.command, /程序/)
  }
})

test('invalid JSON, arguments, paths and cleanup entries are attributed to their fields', () => {
  const draft = stepDraft(newStep('advanced', 'batch'))
  for (const args of ['', '[', '{}', '[1]', '["\\u0000"]']) {
    const result = prepareStep({ ...draft, args, working_dir: 'relative', cleanup_processes: 'app.exe\n*.exe' })
    assert.equal(result.step, null)
    assert.deepEqual(Object.keys(result.errors), ['args', 'working_dir', 'cleanup_processes'])
  }
  assert.ok(prepareStep({ ...draft, command: 'cmd\0.exe' }).errors.command)
})

test('numeric controls require whole numbers with the same limits as the backend', () => {
  const draft = stepDraft(newStep('numeric', 'python'))
  for (const [key, min, max] of [['timeout_minutes', 1, 1440], ['retry_count', 0, 20], ['retry_delay_secs', 0, 3600]]) {
    for (const value of [NaN, min - 1, max + 1, min + 0.5]) {
      const result = prepareStep({ ...draft, [key]: value })
      assert.equal(result.step, null)
      assert.deepEqual(Object.keys(result.errors), [key])
    }
    for (const value of [min, max]) assert.equal(prepareStep({ ...draft, [key]: value }).step[key], value)
  }
})

test('a valid save trims the same fields as before and preserves command arguments and setup metadata', () => {
  const initial = { ...newStep('existing', 'python'), needs_admin: true, setup_game: 'demo' }
  const draft = stepDraft(initial)
  assert.deepEqual(prepareStep(draft).step, initial)
  for (const working_dir of ['D:\\Work', '\\\\host\\share', 'C:/Tools', '']) {
    const result = prepareStep({ ...draft, command: ' demo.exe ', name: ' 归档 ', group: '  ',
      args: '["", "a b", " 文本 "]', working_dir, cleanup_processes: ' one.exe \r\n\n two.EXE ' })
    assert.deepEqual(result.errors, {})
    assert.deepEqual(result.step, { ...initial, name: '归档', command: 'demo.exe', args: ['', 'a b', ' 文本 '],
      working_dir: working_dir || null, group: '默认分组', cleanup_processes: ['one.exe', 'two.EXE'] })
  }
  assert.equal(stepEdited(initial, draft), false)
})
