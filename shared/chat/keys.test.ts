import assert from 'node:assert/strict'
import test from 'node:test'
import { approvalKey, DEFAULT_ENTER_MODE, defaultSendIntent, isTypingKey, sendIntent, type KeyLike } from './keys.js'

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

test('approvalKey: only a fresh key pressed outside any text answers the card', () => {
  const o = { editable: false, dialog: false, sinceTyped: Infinity, busy: false, refusing: false, risky: false, chat: true }
  const at = (k: string, e: Partial<KeyLike & { repeat: boolean }> = {}, x: Partial<typeof o> = {}) => approvalKey({ ...key({ key: k }), ...e }, { ...o, ...x })
  assert.deepEqual(['a', 'A', 'r', 'c', 'x', 'Enter'].map((k) => at(k)), ['allow', 'allow', 'refuse', 'chat', null, null])
  assert.equal(at('a', {}, { risky: true }), 'hold')
  assert.equal(at('c', {}, { chat: false }), null)
  for (const k of ['a', 'r', 'c']) {
    for (const x of [{ editable: true }, { dialog: true }, { sinceTyped: 300 }, { refusing: true }]) assert.equal(at(k, {}, x), null, `${k} ${JSON.stringify(x)}`)
    for (const e of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }]) assert.equal(at(k, e), null, `${k} ${JSON.stringify(e)}`)
    assert.equal(at(k, { repeat: true }), 'ignore', `${k} still held from the card before`)
    assert.equal(at(k, {}, { busy: true }), 'ignore', `${k} never passes from a card being answered to the next`)
  }
})

test('isTypingKey: text in a field or a word typed outside one; an approval shortcut or an app shortcut is not typing', () => {
  assert.deepEqual([['a', true], [' ', true], ['m', false], ['ç', false]].map(([k, f]) => isTypingKey(key({ key: k as string }), f as boolean)), [true, true, true, true])
  assert.deepEqual([['a', false], ['R', false], ['Enter', true], ['Backspace', true], [' ', false]].map(([k, f]) => isTypingKey(key({ key: k as string }), f as boolean)), [false, false, false, false, false])
  assert.equal(isTypingKey(key({ key: 'k', ctrlKey: true }), true), false)
  assert.equal(isTypingKey(key({ key: 'Process', keyCode: 229 }), true), true)
})
