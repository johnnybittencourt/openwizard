import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_ENTER_MODE, defaultSendIntent, sendIntent, type KeyLike } from './keys.js'

const key = (over: Partial<KeyLike> = {}): KeyLike => ({
  key: 'Enter',
  shiftKey: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  ...over,
})

test('default enter mode while busy is queue', () => {
  assert.equal(DEFAULT_ENTER_MODE, 'queue')
  assert.equal(defaultSendIntent(false), 'send')
  assert.equal(defaultSendIntent(true), 'queue')
  assert.equal(defaultSendIntent(true, 'queue'), 'queue')
  assert.equal(defaultSendIntent(true, 'steer'), 'steer')
})

test('sendIntent: idle -> send, running + default -> queue, explicit mod+Enter -> steer', () => {
  assert.equal(sendIntent(key(), { busy: false, enter: DEFAULT_ENTER_MODE }), 'send')
  assert.equal(sendIntent(key({ ctrlKey: true }), { busy: false, enter: DEFAULT_ENTER_MODE }), 'send')

  assert.equal(sendIntent(key(), { busy: true, enter: 'queue' }), 'queue')
  assert.equal(sendIntent(key({ ctrlKey: true }), { busy: true, enter: 'queue' }), 'steer')
  assert.equal(sendIntent(key({ metaKey: true }), { busy: true, enter: 'queue' }), 'steer')

  assert.equal(sendIntent(key(), { busy: true, enter: 'steer' }), 'steer')
  assert.equal(sendIntent(key({ ctrlKey: true }), { busy: true, enter: 'steer' }), 'queue')
})

test('sendIntent: ignores Shift+Enter, Alt+Enter, IME composition, and respects mod-enter shortcut', () => {
  assert.equal(sendIntent(key({ shiftKey: true }), { busy: true, enter: 'queue' }), null)
  assert.equal(sendIntent(key({ altKey: true }), { busy: true, enter: 'queue' }), null)
  assert.equal(sendIntent(key({ isComposing: true }), { busy: true, enter: 'queue' }), null)
  assert.equal(sendIntent(key({ keyCode: 229 }), { busy: true, enter: 'queue' }), null)

  assert.equal(sendIntent(key(), { busy: true, enter: 'queue', shortcut: 'mod-enter' }), null)
  assert.equal(sendIntent(key({ ctrlKey: true }), { busy: true, enter: 'queue', shortcut: 'mod-enter' }), 'queue')
  assert.equal(sendIntent(key({ ctrlKey: true }), { busy: false, enter: 'queue', shortcut: 'mod-enter' }), 'send')
  assert.equal(sendIntent(key(), { busy: true, enter: 'queue', shortcut: 'mod-enter-multiline', multiline: true }), null)
  assert.equal(sendIntent(key(), { busy: true, enter: 'queue', shortcut: 'mod-enter-multiline', multiline: false }), 'queue')
})
