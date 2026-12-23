import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSendKey, optionKey, parseSendShortcut, sendIntent } from '../shared/chat/keys.js'

const k = (o: Partial<Parameters<typeof isSendKey>[0]> = {}) => ({ key: 'Enter', shiftKey: false, altKey: false, keyCode: 13, ...o })

test('Enter sends; Shift, Alt, an IME composing or keyCode 229 do not', () => {
  assert.equal(isSendKey(k()), true)
  assert.equal(isSendKey(k({ shiftKey: true })), false)
  assert.equal(isSendKey(k({ altKey: true })), false)
  assert.equal(isSendKey(k({ isComposing: true })), false)
  assert.equal(isSendKey(k({ keyCode: 229 })), false)
  assert.equal(isSendKey(k({ key: 'a', keyCode: 65 })), false)
})

test('send shortcut setting: Ctrl/Cmd+Enter only, or only for multiline text; busy keeps the follow-up choice', () => {
  const idle = { busy: false, enter: 'steer' as const }
  assert.equal(sendIntent(k(), { ...idle, shortcut: 'mod-enter' }), null)
  assert.equal(sendIntent(k({ ctrlKey: true }), { ...idle, shortcut: 'mod-enter' }), 'send')
  assert.equal(sendIntent(k(), { ...idle, shortcut: 'mod-enter-multiline', multiline: false }), 'send')
  assert.equal(sendIntent(k(), { ...idle, shortcut: 'mod-enter-multiline', multiline: true }), null)
  assert.equal(sendIntent(k({ metaKey: true }), { ...idle, shortcut: 'mod-enter-multiline', multiline: true }), 'send')
  assert.equal(sendIntent(k({ ctrlKey: true }), { busy: true, enter: 'queue', shortcut: 'mod-enter' }), 'queue')
  assert.equal(sendIntent(k(), { busy: true, enter: 'queue', shortcut: 'mod-enter' }), null)
  assert.equal(parseSendShortcut('x'), 'enter')
})

test('busy: Enter steers and Ctrl/Cmd+Enter queues; the setting swaps them; idle both send', () => {
  const busy = { busy: true, enter: 'steer' as const }
  assert.equal(sendIntent(k(), busy), 'steer')
  assert.equal(sendIntent(k({ ctrlKey: true }), busy), 'queue')
  assert.equal(sendIntent(k({ metaKey: true }), busy), 'queue')
  const swapped = { busy: true, enter: 'queue' as const }
  assert.equal(sendIntent(k(), swapped), 'queue')
  assert.equal(sendIntent(k({ ctrlKey: true }), swapped), 'steer')
  for (const enter of ['steer', 'queue'] as const) {
    assert.equal(sendIntent(k(), { busy: false, enter }), 'send')
    assert.equal(sendIntent(k({ metaKey: true }), { busy: false, enter }), 'send')
  }
})

test('never a send during IME composition, with Shift/Alt, or for other keys', () => {
  const busy = { busy: true, enter: 'steer' as const }
  assert.equal(sendIntent(k({ isComposing: true }), busy), null)
  assert.equal(sendIntent(k({ isComposing: true, ctrlKey: true }), busy), null)
  assert.equal(sendIntent(k({ keyCode: 229 }), { busy: false, enter: 'steer' }), null)
  assert.equal(sendIntent(k({ shiftKey: true }), busy), null)
  assert.equal(sendIntent(k({ altKey: true, ctrlKey: true }), busy), null)
  assert.equal(sendIntent(k({ key: 'a', keyCode: 65 }), busy), null)
})

test('1-9 pick an option only with an empty field, no modifier and no composition', () => {
  const d = (key: string, o: Partial<Parameters<typeof optionKey>[0]> = {}) => ({ key, shiftKey: false, altKey: false, ...o })
  assert.equal(optionKey(d('1'), true), 1)
  assert.equal(optionKey(d('9'), true), 9)
  assert.equal(optionKey(d('0'), true), null)
  assert.equal(optionKey(d('3'), false), null)
  assert.equal(optionKey(d('3', { isComposing: true }), true), null)
  assert.equal(optionKey(d('3', { keyCode: 229 }), true), null)
  assert.equal(optionKey(d('3', { ctrlKey: true }), true), null)
  assert.equal(optionKey(d('3', { metaKey: true }), true), null)
  assert.equal(optionKey(d('3', { altKey: true }), true), null)
  assert.equal(optionKey(d('12'), true), null)
})
