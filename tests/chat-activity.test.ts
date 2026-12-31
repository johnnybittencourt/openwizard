import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loopOf } from '../shared/chat/activity.js'
import type { ToolView } from '../shared/views.js'

let at = 0
const tool = (name: string, o: Partial<ToolView> = {}): ToolView => ({ id: `t${++at}`, turnId: 't1', name, kind: 'other',
  verb: 'other', target: null, state: 'ok', textAt: 0, startedAt: at, endedAt: null, added: null, removed: null, attentionId: null, ...o })
const calls = (s: string) => [...s].map((c) => tool(c, { sig: `sig-${c}` }))

test('loopOf: the same call 3 times, or 2 or 3 calls repeating 3 times in order', () => {
  assert.deepEqual(loopOf(calls('AAA')), { kind: 'same', name: 'A', n: 3 })
  assert.deepEqual(loopOf(calls('BAAAAB')), { kind: 'same', name: 'A', n: 4 })
  assert.equal(loopOf(calls('AA')), null)
  assert.deepEqual(loopOf(calls('ABABAB')), { kind: 'cycle', names: ['A', 'B'] })
  assert.deepEqual(loopOf(calls('XABCABCABC')), { kind: 'cycle', names: ['A', 'B', 'C'] })
  assert.equal(loopOf(calls('ABAB')), null)
  // ten reads of different files: different sig, no loop
  assert.equal(loopOf(Array.from({ length: 10 }, (_, i) => tool('Read', { sig: `f${i}` }))), null)
  // a call whose input is still unknown is skipped; neutral tools too
  const cmd = () => tool('commandExecution', { verb: 'command', target: 'echo um', sig: 'sig-e' })
  assert.deepEqual(loopOf([cmd(), cmd(), cmd()]), { kind: 'same', name: 'echo um', n: 3 }, 'a command loop reads by its command')
  assert.deepEqual(loopOf([...calls('AA'), tool('A'), tool('TodoWrite', { sig: 'sig-T' }), ...calls('A')]), { kind: 'same', name: 'A', n: 3 })
  // it latches: a later different call does not clear it
  assert.deepEqual(loopOf(calls('AAAB')), { kind: 'same', name: 'A', n: 3 })
  assert.deepEqual(loopOf(calls('ABABABC')), { kind: 'cycle', names: ['A', 'B'] })
  // sorted by start, whatever the order given
  assert.deepEqual(loopOf(calls('ABABAB').reverse()), { kind: 'cycle', names: ['A', 'B'] })
})
