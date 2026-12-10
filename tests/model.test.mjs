import assert from 'node:assert/strict'
import { test } from 'node:test'
import { duration, mergeLogs, moveStep, parseArgs, parseHeaders } from '../src/model.ts'

test('moves one step without mutating the original or changing other steps', () => {
  const input = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  assert.deepEqual(moveStep(input, 'b', -1).map(step => step.id), ['b', 'a', 'c'])
  assert.deepEqual(input.map(step => step.id), ['a', 'b', 'c'])
  assert.equal(moveStep(input, 'a', -1), input)
  assert.equal(moveStep(input, 'missing', 1), input)
})

test('orders and deduplicates logs, including events received during clear', () => {
  assert.deepEqual(mergeLogs([{ seq: 4 }, { seq: 7 }], [{ seq: 7 }, { seq: 6 }, { seq: 3 }], 4)
    .map(line => line.seq), [6, 7])
})

test('bounds the live log buffer at one thousand rows', () => {
  const logs = Array.from({ length: 1010 }, (_, seq) => ({ seq: seq + 1 }))
  const result = mergeLogs([], logs, 0)
  assert.equal(result.length, 1000)
  assert.equal(result[0].seq, 11)
})

test('preserves empty, quoted, and spaced arguments', () => {
  const args = ['', 'two words', 'a"b', '中文']
  assert.deepEqual(parseArgs(JSON.stringify(args)), args)
  assert.throws(() => parseArgs('[1]'))
  assert.throws(() => parseArgs('null'))
})

test('accepts only string-valued webhook request headers', () => {
  assert.deepEqual(parseHeaders('{"X-Test":"示例"}'), { 'X-Test': '示例' })
  for (const source of ['[]', '{"X-Test":1}', 'null', '{']) {
    assert.throws(() => parseHeaders(source))
  }
})

test('formats short and long durations', () => {
  assert.equal(duration(25), '25 毫秒')
  assert.equal(duration(1250), '1.3 秒')
  assert.equal(duration(125000), '2 分 5 秒')
  assert.equal(duration(3720000), '1 小时 2 分')
})
