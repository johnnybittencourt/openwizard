import assert from 'node:assert/strict'
import test from 'node:test'
import { queuedEditBlocked, queuedEditExit } from './queueEdit.js'

test('queued edit exit: an unchanged edit closes without touching the draft', () => {
  assert.deepEqual(queuedEditExit({ original: 'oi', text: 'oi ', before: '' }), { kind: 'clean', text: '' })
  assert.deepEqual(queuedEditExit({ original: 'oi', text: 'oi', before: 'outro' }), { kind: 'clean', text: 'outro' })
})

test('queued edit exit: a cleared edit has nothing to put back', () => {
  assert.deepEqual(queuedEditExit({ original: 'oi', text: '  ', before: 'rascunho' }), { kind: 'clean', text: 'rascunho' })
})

test('queued edit exit: a changed edit is kept; it never overwrites the separate draft', () => {
  assert.deepEqual(queuedEditExit({ original: 'oi', text: 'mudou', before: '' }), { kind: 'kept', text: 'mudou' })
  assert.deepEqual(queuedEditExit({ original: 'oi', text: 'mudou', before: 'rascunho' }), { kind: 'kept', text: 'rascunho\n\nmudou' })
})

test('queued edit is blocked only while a question holds the composer', () => {
  assert.equal(queuedEditBlocked(false), false)
  assert.equal(queuedEditBlocked(true), true)
})
