import assert from 'node:assert/strict'
import test from 'node:test'
import { notices, snapshotOf } from '../shared/notify.js'
import type { ConversationEntry } from '../shared/views.js'

const conv = (id: string, o: Partial<ConversationEntry> = {}) => ({ id, title: id.toUpperCase(), pendingAttention: 0, queued: 0, lastTurn: null, ...o }) as ConversationEntry
const busy = { activeTurn: {} as ConversationEntry['activeTurn'] }

test('notices: done, failed and waiting once; never the conversation on screen, a finished routine run or a brand-new one', () => {
  const before = snapshotOf([conv('a', busy), conv('b', busy), conv('c'), conv('d', busy), conv('r', busy)])
  const after = [conv('a'), conv('b', { lastTurn: 'failed' }), conv('c', { pendingAttention: 1 }), conv('d'), conv('r'), conv('new', busy)]
  assert.deepEqual(notices(before, after, { focusedConv: 'd', routines: new Set(['r']) }), [
    { convId: 'a', kind: 'done', title: 'A' }, { convId: 'b', kind: 'failed', title: 'B' }, { convId: 'c', kind: 'waiting', title: 'C' }])
  assert.deepEqual(notices(snapshotOf(after), after, { focusedConv: null, routines: new Set() }), [], 'no change, no notice')
  assert.equal(notices(before, [conv('r', { ...busy, pendingAttention: 1 })], { focusedConv: null, routines: new Set(['r']) })[0]?.kind, 'waiting', 'a routine that needs an answer asks for it')
})

test('notices: a task handed over tells only when it waits or nobody hears its end; a queue going on is not done', () => {
  const kinds = (o: Partial<ConversationEntry>, parent: ConversationEntry[] = [conv('main')]) =>
    notices(snapshotOf([conv('w', busy)]), [...parent, conv('w', { channel: JSON.stringify({ worker_of: 'main', task: 'x' }), ...o })], { focusedConv: null, routines: new Set() }).map((n) => n.kind)
  assert.deepEqual(kinds({}), [], 'the main chat gets the result')
  assert.deepEqual(kinds({ lastTurn: 'failed' }), [])
  assert.deepEqual(kinds({ ...busy, pendingAttention: 1 }), ['waiting'])
  assert.deepEqual(kinds({}, []), ['done'], 'its main chat is gone')
  assert.deepEqual(kinds({ lastTurn: 'failed' }, [conv('main', { archived: true })]), ['failed'], 'its main chat is archived')
  assert.deepEqual(kinds({ channel: null, queued: 1 }), [], 'the next message starts right away')
  assert.deepEqual(kinds({ channel: null, queued: 1, lastTurn: 'failed' }), ['failed'])
})
