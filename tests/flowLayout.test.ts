import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nextSlot, posOf } from '../ui/src/flowLayout.js'

test('the next step never lands on another one', () => {
  assert.deepEqual(nextSlot({}, ['trigger', 'a']), posOf({}, 'b', 2)) // untouched flow: the zigzag's next slot
  assert.deepEqual(nextSlot({ a: { x: 500, y: 40 } }, ['trigger', 'a']), { x: 892, y: 40 }) // beside a dragged last step
  // The last step was dragged to the left of another one: its right side is taken, so the slot goes below.
  assert.deepEqual(nextSlot({ a: { x: 432, y: 40 }, b: { x: 40, y: 280 }, c: { x: 432, y: 280 }, d: { x: 40, y: 40 } }, ['trigger', 'a', 'b', 'c', 'd']), { x: 432, y: 520 })
})
