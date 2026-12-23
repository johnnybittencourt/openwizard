import assert from 'node:assert/strict'
import { test } from 'node:test'
import { closing, popClosed, pushClosed } from '../shared/chat/tabs.js'

test('close others / to the right / all pick the right tabs', () => {
  const tabs = ['a', 'b', 'c', 'd']
  assert.deepEqual(closing(tabs, 'b', 'others'), ['a', 'c', 'd'])
  assert.deepEqual(closing(tabs, 'b', 'right'), ['c', 'd'])
  assert.deepEqual(closing(tabs, 'd', 'right'), [])
  assert.deepEqual(closing(tabs, 'b', 'all'), tabs)
  assert.deepEqual(closing(tabs, 'x', 'others'), [])
})

test('reopen takes the newest closed tab that still exists and is not open', () => {
  let stack = pushClosed([], ['a', 'b'])
  stack = pushClosed(stack, ['c', 'a'])
  assert.deepEqual(stack, ['b', 'c', 'a'])
  const open = new Set(['a'])
  const r = popClosed(stack, (id) => id !== 'c' && !open.has(id))
  assert.equal(r.id, 'b')
  assert.deepEqual(r.stack, [])
  assert.equal(popClosed([], () => true).id, null)
  assert.equal(pushClosed(Array.from({ length: 20 }, (_, i) => String(i)), ['n']).length, 20)
})
