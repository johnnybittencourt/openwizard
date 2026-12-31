import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialState, reduce } from './chat/reduce.js'
import { formatTokens, tasksAsking } from './executionTree.js'
import { notices, snapshotOf } from './notify.js'
import type { AnyEvent, AttentionView, ConversationEntry, StateView } from './views.js'

const convEntry = (id: string, agentId: string, overrides: Partial<ConversationEntry> = {}): ConversationEntry => ({
  id,
  agentId,
  title: id,
  cwd: '/tmp/work',
  archived: false,
  projectId: 'p1',
  readN: 0,
  channel: null,
  lastMessageAt: 1000,
  queued: 0,
  unread: 0,
  preview: '',
  previewAuthor: null,
  pendingAttention: 0,
  lastTurn: null,
  prs: [],
  ...overrides,
})

test('formatTokens formats token counts', () => {
  assert.equal(formatTokens(null), '0')
  assert.equal(formatTokens(960), '960')
  assert.equal(formatTokens(44_200), '44k')
  assert.equal(formatTokens(1_500_000), '1.5M')
})

test('what a task asks shows in every chat above it, live, and goes when it is answered anywhere; its notice comes once', () => {
  const under = (of: string) => ({ channel: JSON.stringify({ worker_of: of, task: 'T' }) })
  const conversations = [convEntry('main', 'a1'), convEntry('t1', 'a1', under('main')), convEntry('t2', 'a1', under('t1')), convEntry('other', 'a1'),
    convEntry('loop', 'a1', under('loop'))]
  let s = reduce(initialState, { t: 'state', state: { agents: [], conversations, seq: 1 } as unknown as StateView })
  let seq = 1
  const ask = (conv: string, id: string, state: AttentionView['state']) => {
    s = reduce(s, { t: 'event', e: { seq: ++seq, stream: `conv:${conv}`, type: 'attention.changed', at: seq,
      data: { attention: { id, turnId: 't', kind: 'approval', summary: 'Bash', options: [], state, createdAt: seq } } } as unknown as AnyEvent })
  }
  const list = () => s.state!.conversations
  const shown = (id: string) => tasksAsking(list(), id).map((x) => `${x.task.id}:${x.a.id}`)
  const before = snapshotOf(list())
  ask('t2', 'q1', 'pending')
  ask('t2', 'q1', 'pending') // said twice, shown once
  assert.deepEqual([shown('main'), shown('t1'), shown('t2'), shown('other')], [['t2:q1'], ['t2:q1'], [], []])
  const told = (focusedConv: string | null) => notices(before, list(), { focusedConv, routines: new Set() }).map((n) => n.convId)
  assert.deepEqual([told(null), told('other'), told('main'), told('t1')], [['t2'], ['t2'], [], []])
  ask('t1', 'q2', 'pending')
  ask('main', 'q3', 'pending')
  ask('loop', 'q4', 'pending')
  assert.deepEqual([shown('main'), shown('loop')], [['t2:q1', 't1:q2'], []], 'the chat\'s own request is not a task\'s')
  assert.equal(list().find((c) => c.id === 'main')!.asks, undefined)
  ask('t2', 'q1', 'answered')
  ask('t1', 'q2', 'expired')
  assert.deepEqual(shown('main'), [])
  assert.ok(list().every((c) => !('asks' in c) || c.id === 'loop'))
})
