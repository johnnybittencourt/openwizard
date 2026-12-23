import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loopOf, stepOf } from '../shared/chat/activity.js'
import type { ToolView } from '../shared/views.js'

let at = 0
const tool = (name: string, o: Partial<ToolView> = {}): ToolView => ({ id: `t${++at}`, turnId: 't1', name, kind: 'other',
  verb: 'other', target: null, state: 'ok', textAt: 0, startedAt: at, endedAt: null, added: null, removed: null, attentionId: null, ...o })
const run = (name: string, verb: ToolView['verb'], target: string | null = null) => tool(name, { verb, target, state: 'running' })
const calls = (s: string) => [...s].map((c) => tool(c, { sig: `sig-${c}` }))

test('stepOf: the step running now, or n parallel ones of one verb', () => {
  assert.deepEqual(stepOf([run('Edit', 'edit', 'a/b\\notas.txt')]), { verb: 'edit', target: 'notas.txt', title: 'a/b\\notas.txt', n: 1 })
  assert.deepEqual(stepOf([run('Bash', 'command', 'npm test')]), { verb: 'command', target: 'npm test', title: 'npm test', n: 1 })
  assert.deepEqual(stepOf([run('Read', 'read', 'a'), run('Read', 'read', 'b'), run('Read', 'read', 'c')]),
    { verb: 'read', n: 3, target: null, title: null })
  assert.equal(stepOf([run('Read', 'read', 'a'), run('Grep', 'search', 'foo')])?.target, 'foo') // mixed: the latest
  assert.equal(stepOf([{ ...run('mcp__x__y', 'mcp'), sig: 'x' }])?.verb, 'other')
  assert.equal(stepOf([run('TodoWrite', 'other'), run('question', 'other')]), null)
  assert.equal(stepOf([run('Edit', 'edit', 'a.txt'), run('TodoWrite', 'other')])?.n, 1)
  assert.equal(stepOf([tool('Read', { verb: 'read' })]), null)
  assert.equal(stepOf([]), null)
  // Input still streaming: the step before it, or none ("Trabalhando"); never a bare "Rodando".
  assert.equal(stepOf([run('Bash', 'command')]), null)
  assert.deepEqual(stepOf([run('Edit', 'edit', 'a.txt'), run('Bash', 'command')])?.target, 'a.txt')
  assert.equal(stepOf([{ ...run('Bash', 'command'), sig: 'x' }])?.verb, 'command', 'input in, no target: the verb alone')
  const bare = run('wait', 'other')
  assert.equal(stepOf([bare], bare.startedAt + 999), null, 'within a second: still streaming')
  assert.equal(stepOf([bare], bare.startedAt + 1000)?.verb, 'other', 'no input ever came: the verb alone, not Trabalhando')
})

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
