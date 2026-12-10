import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findTargetIndex, siblingOffset } from '../src/pipeline-drag.ts'
import { reorderStep } from '../src/model.ts'

const visible = [
  { id: 'a', top: 20, height: 40 },
  { id: 'b', top: 70, height: 60 },
  { id: 'c', top: 140, height: 80 },
]
const gap = 10

function offsets(fromIndex, dragCenterY) {
  const toIndex = findTargetIndex(visible, fromIndex, dragCenterY)
  return visible.map((_, index) => siblingOffset(index, fromIndex, toIndex, visible[fromIndex].height + gap))
}

test('dragging down crosses each original midpoint and shifts intervening siblings up', () => {
  assert.equal(findTargetIndex(visible, 0, 100), 0)
  assert.equal(findTargetIndex(visible, 0, 180), 1)
  assert.equal(findTargetIndex(visible, 0, 181), 2)
  assert.deepEqual(offsets(0, 101), [0, -50, 0])
  assert.deepEqual(offsets(0, 250), [0, -50, -50])
})

test('dragging up crosses each original midpoint and shifts intervening siblings down', () => {
  assert.equal(findTargetIndex(visible, 2, 100), 2)
  assert.equal(findTargetIndex(visible, 2, 40), 1)
  assert.equal(findTargetIndex(visible, 2, 39), 0)
  assert.deepEqual(offsets(2, 99), [0, 90, 0])
  assert.deepEqual(offsets(2, 0), [90, 90, 0])
})

test('the original slot and reversing direction restore sibling offsets', () => {
  assert.equal(findTargetIndex(visible, 1, 100), 1)
  assert.deepEqual(offsets(1, 30), [70, 0, 0])
  assert.deepEqual(offsets(1, 100), [0, 0, 0])
  assert.deepEqual(offsets(1, 181), [0, 0, -70])
  assert.equal(findTargetIndex(visible.slice(0, 1), 0, 250), 0)
})

test('a filtered drop uses the visible target ID and preserves the order of hidden steps', () => {
  const list = [visible[0], { id: 'hidden-1' }, visible[1], { id: 'hidden-2' }, visible[2]]
  for (const [fromIndex, center, expected] of [
    [0, 110, ['hidden-1', 'b', 'a', 'hidden-2', 'c']],
    [2, 90, ['a', 'hidden-1', 'c', 'b', 'hidden-2']],
  ]) {
    const toIndex = findTargetIndex(visible, fromIndex, center)
    const result = reorderStep(list, visible[fromIndex].id, visible[toIndex].id, toIndex > fromIndex)
    assert.deepEqual(result.map(step => step.id), expected)
  }
})
