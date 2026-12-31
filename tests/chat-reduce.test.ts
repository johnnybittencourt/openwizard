import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canRetry, initialState, keep, needsState, reduce, retryOf, RETRY_MS, TESTIDS, type Action, type AppState, type Pending } from '../shared/chat/reduce.js'
import type { AnyEvent, ConversationEntry, MessageView, Snapshot, StateView, ToolView } from '../shared/views.js'

const msg = (n: number, o: Partial<MessageView> = {}): MessageView => ({ n, id: `m${n}`, author: 'agent', agentId: 'claude', kind: 'text', text: `t${n}`,
  meta: {}, status: 'done', rev: 1, turnId: null, createdAt: n, attachments: [], ...o })
const conv = { id: 'c1', agentId: 'claude', title: 'A', cwd: '/x', archived: false, projectId: null, readN: 0 }
const entry = (id: string, o: Partial<ConversationEntry> = {}): ConversationEntry => ({ ...conv, id, lastMessageAt: null, queued: 0, unread: 0,
  preview: '', previewAuthor: null, pendingAttention: 0, lastTurn: null, prs: [], ...o })
const state = (seq = 10): StateView => ({ engine: { runId: 'r', version: '0', recovered: null }, settings: { continueCutTurns: true, lang: 'pt-BR' },
  agents: [], providers: [], projects: [], conversations: [entry('c1'), entry('c2')], seq })
const snap = (o: Partial<Snapshot> = {}): Snapshot => ({ seq: 10, conversation: conv, messages: [msg(1), msg(2)], hasMore: false, queue: [], turn: null,
  attention: [], session: null, rests: [], turns: [], tools: [], project: null, ...o })
const ev = (seq: number, type: AnyEvent['type'], data: unknown, stream = 'conv:c1'): Action =>
  ({ t: 'event', e: { seq, stream, type, at: seq, data } as AnyEvent })
const run = (...as: Action[]): AppState => as.reduce(reduce, initialState)
const pend = (o: Partial<Pending> = {}): Pending => ({ messageId: 'p1', commandId: 'k1', text: 'oi', attachments: [], state: 'sending', at: 0, ...o })
const tool = (o: Partial<ToolView> = {}): ToolView => ({ id: 'u1', turnId: 'T', name: 'Read', kind: 'read', verb: 'read', target: 'a.md', state: 'running',
  textAt: 0, startedAt: 1, endedAt: null, added: null, removed: null, attentionId: null, ...o })
const loaded = (...as: Action[]) => run({ t: 'state', state: state() }, { t: 'snapshot', snap: snap() }, ...as)

test('events at or below the conversation seq are ignored', () => {
  const s = loaded(ev(9, 'message.created', { message: msg(3) }), ev(10, 'message.created', { message: msg(4) }))
  assert.deepEqual(s.convs.c1!.messages.map((m) => m.n), [1, 2])
  const t = reduce(s, ev(11, 'message.created', { message: msg(3) }))
  assert.deepEqual(t.convs.c1!.messages.map((m) => m.n), [1, 2, 3])
  assert.equal(reduce(t, ev(11, 'message.created', { message: msg(9) })), t, 'a replayed seq changes nothing')
})

test('the optimistic bubble is replaced by message.created with the same id', () => {
  let s = loaded({ t: 'pending', convId: 'c1', p: pend() }, { t: 'pendingDone', convId: 'c1', messageId: 'p1', ok: true })
  assert.equal(s.convs.c1!.pending.length, 1, 'accepted but not arrived: still shown as sending')
  s = reduce(s, ev(11, 'message.created', { message: msg(3, { id: 'p1', author: 'person' }) }))
  assert.equal(s.convs.c1!.pending.length, 0)
  assert.ok(s.convs.c1!.messages.some((m) => m.id === 'p1'))
})

test('retry: unconfirmed keeps both ids; refused keeps the message id with a new command id; some codes never retry', () => {
  const u = run({ t: 'pending', convId: 'c1', p: pend() }, { t: 'pendingDone', convId: 'c1', messageId: 'p1', ok: false, unconfirmed: true }).convs.c1!.pending[0]!
  assert.equal(u.state, 'unconfirmed')
  assert.deepEqual([retryOf(u, 1, 'new')?.messageId, retryOf(u, 1, 'new')?.commandId, retryOf(u, 1, 'new')?.state], ['p1', 'k1', 'sending'])
  const f = run({ t: 'pending', convId: 'c1', p: pend() }, { t: 'pendingDone', convId: 'c1', messageId: 'p1', ok: false, error: 'busy' }).convs.c1!.pending[0]!
  assert.deepEqual([f.state, f.error], ['failed', 'busy'])
  assert.deepEqual([retryOf(f, 1, 'new')?.messageId, retryOf(f, 1, 'new')?.commandId], ['p1', 'new'])
  for (const code of ['too_long', 'empty', 'archived', 'agent_archived']) assert.equal(retryOf({ ...f, error: code }, 1, 'n'), null, code)
  assert.equal(canRetry(f, RETRY_MS + 1), false, 'only within 12 h')
  assert.equal(canRetry(pend(), 1), false, 'not while sending')
})

test('edit and dismiss drop the pending; restore from storage skips known ids', () => {
  let s = loaded({ t: 'pending', convId: 'c1', p: pend({ state: 'failed' }) }, { t: 'pendingDrop', convId: 'c1', messageId: 'p1' })
  assert.equal(s.convs.c1!.pending.length, 0)
  s = reduce(s, { t: 'pendingRestore', convId: 'c1', list: [pend({ state: 'failed' }), pend({ messageId: 'm1' }), pend({ messageId: 'p2' })] })
  assert.deepEqual(s.convs.c1!.pending.map((p) => p.messageId), ['p1', 'p2'], 'm1 already in the conversation')
  const fresh = run({ t: 'pendingRestore', convId: 'c9', list: [pend({ state: 'unconfirmed' })] })
  assert.equal(fresh.convs.c9!.pending[0]!.state, 'unconfirmed', 'restored before the snapshot arrives')
})

test('message.deleted with ids removes them (and a deleted reply its turn); a clear or a restore marks the conversation unloaded', () => {
  const s = loaded({ t: 'snapshot', snap: snap({ messages: [msg(1, { author: 'person' }), msg(2, { turnId: 'T' })],
    turns: [{ id: 'T', anchorN: 1, state: 'completed', endReason: null, failure: null, startedAt: 1, endedAt: 2, counts: {}, failed: 0, denied: 0,
      steps: 0, lastTextAt: null, changedFiles: [] }] }) })
  const d = reduce(s, ev(11, 'message.deleted', { conversationId: 'c1', batchId: 'b', ids: ['m2'] }))
  assert.deepEqual(d.convs.c1!.messages.map((m) => m.id), ['m1'])
  assert.equal(d.convs.c1!.turns.T, undefined)
  assert.equal(reduce(s, ev(11, 'message.deleted', { conversationId: 'c1', batchId: 'b', all: true })).convs.c1!.loaded, false)
  assert.equal(reduce(d, ev(12, 'message.restored', { conversationId: 'c1', batchId: 'b' })).convs.c1!.loaded, false)
})

test('tool.changed merges by id (a repeated start updates the target); old events without a view are skipped', () => {
  const t = { id: 'T', state: 'running', provider: 'claude', model: null, kind: 'normal', level: 'ask', slow: false }
  let s = loaded(ev(11, 'turn.changed', { turn: t }))
  s = reduce(s, ev(12, 'tool.changed', { turnId: 'T', tool: { phase: 'start', id: 'u1', name: 'Read', kind: 'read' }, view: tool({ target: null }) }))
  s = reduce(s, ev(13, 'tool.changed', { turnId: 'T', tool: { phase: 'start', id: 'u1', name: 'Read', kind: 'read' }, view: tool() }))
  s = reduce(s, ev(14, 'tool.changed', { turnId: 'T', tool: { phase: 'end', id: 'u2', name: 'Edit', kind: 'file_change' } }))
  assert.deepEqual(s.convs.c1!.tools.T!.map((x) => [x.id, x.target]), [['u1', 'a.md']])
  s = reduce(s, ev(15, 'tool.changed', { turnId: 'T', tool: { phase: 'end', id: 'u2', name: 'Edit', kind: 'file_change' },
    view: tool({ id: 'u2', name: 'Edit', verb: 'edit', state: 'ok', target: 'b.ts', textAt: 5, startedAt: 2 }) }))
  const sum = s.convs.c1!.turns.T!
  assert.deepEqual([sum.steps, sum.counts.read, sum.counts.edit, sum.lastTextAt, sum.changedFiles], [2, 1, 1, 5, ['b.ts']])
  s = reduce(s, ev(16, 'tool.changed', { turnId: 'T', tool: { phase: 'end', id: 'u3', name: 'Bash', kind: 'command' },
    view: tool({ id: 'u3', name: 'Bash', kind: 'command', verb: 'command', state: 'cut', target: 'sleep 6', textAt: 5, startedAt: 3 }) }))
  assert.deepEqual([s.convs.c1!.turns.T!.steps, s.convs.c1!.turns.T!.counts.command], [3, undefined], 'cut: not "rodou" (as the engine counts)')
  assert.equal(s.convs.c1!.turn?.id, 'T')
  s = reduce(s, ev(17, 'turn.changed', { turn: { ...t, state: 'completed' } }))
  assert.equal(s.convs.c1!.turn, null)
  assert.equal(s.convs.c1!.turns.T!.state, 'completed')
})

test('the list of chats knows a file two of them changed until the next turn, and a turn gone quiet', () => {
  const t = { id: 'T1', state: 'running', provider: 'claude', model: null, kind: 'normal', level: 'edit', slow: false }
  const first = (s: AppState) => s.state!.conversations[0]!
  const warn = msg(3, { author: 'system', kind: 'notice', text: '', meta: { code: 'same_file', params: { file: 'a.ts', name: 'Bia', chat: 'Topo' } } })
  let s = run({ t: 'state', state: state() }, ev(11, 'turn.changed', { turn: t }), ev(12, 'message.created', { message: warn }), ev(13, 'turn.quiet', { turnId: 'T1', since: 7 }))
  assert.deepEqual([first(s).sameFile, first(s).activeTurn?.quietSince], [{ file: 'a.ts', name: 'Bia', chat: 'Topo' }, 7])
  s = reduce(s, ev(14, 'turn.quiet', { turnId: 'T1', since: null }))
  assert.equal(first(s).activeTurn?.quietSince, null)
  s = reduce(s, ev(15, 'turn.changed', { turn: { ...t, state: 'completed' } }))
  assert.equal(first(s).sameFile?.file, 'a.ts', 'still true when the turn ends')
  assert.equal(first(reduce(s, ev(16, 'turn.changed', { turn: { ...t, id: 'T2' } }))).sameFile, undefined)
  assert.equal(first(reduce(s, ev(16, 'turn.changed', { turn: { ...t, state: 'interrupted', endReason: 'cut' } }))).lastTurn, 'stopped')
})

test('unloaded conversations: unread and preview from message.created via countsAsUnread, no refetch', () => {
  let s = run({ t: 'state', state: state() })
  s = reduce(s, ev(11, 'message.created', { message: msg(5) }, 'conv:c2'))
  s = reduce(s, ev(12, 'message.created', { message: msg(6, { author: 'person', text: 'eu' }) }, 'conv:c2'))
  s = reduce(s, ev(13, 'message.created', { message: msg(7, { kind: 'notice' }) }, 'conv:c2'))
  const c2 = s.state!.conversations.find((c) => c.id === 'c2')!
  assert.deepEqual([c2.unread, c2.preview, c2.previewAuthor], [1, 'eu', 'person'])
  assert.equal(reduce(run({ t: 'state', state: state(20) }), ev(11, 'message.created', { message: msg(5) }, 'conv:c2')).state!.conversations[1]!.unread, 0,
    'already counted by the state fetch')
  s = reduce(s, ev(14, 'conversation.changed', { conversation: { ...conv, id: 'c2', readN: 7 } }, 'conv:c2'))
  assert.equal(s.state!.conversations[1]!.unread, 0)
  s = reduce(s, ev(15, 'conversation.changed', { conversation: { ...conv, id: 'c3' } }, 'conv:c3'))
  assert.ok(s.state!.conversations.some((c) => c.id === 'c3'), 'a new conversation joins the list')
})

test('a reset keeps pending sends; a fresh snapshot keeps unreadFrom until unload', () => {
  let s = loaded({ t: 'pending', convId: 'c1', p: pend({ state: 'failed' }) }, { t: 'reset', seq: 3 })
  s = reduce(s, { t: 'snapshot', snap: snap({ seq: 5, conversation: { ...conv, readN: 2 } }) })
  assert.equal(s.convs.c1!.pending.length, 1)
  assert.equal(s.convs.c1!.unreadFrom, 0, 'frozen at the first open')
  s = reduce(s, { t: 'unload', convId: 'c1' })
  assert.deepEqual([s.convs.c1!.loaded, s.convs.c1!.unreadFrom, s.convs.c1!.pending.length], [false, null, 1])
  const seen = reduce(s, { t: 'snapshot', snap: snap({ conversation: { ...conv, readN: 2 } }) })
  assert.equal(seen.convs.c1!.unreadFrom, Infinity, 'nothing unread at open: live replies get no NOVAS line')
  assert.equal(reduce(s, ev(4, 'message.created', { message: msg(3) })).seq, 4, 'after a reset lower seqs apply again')
})

test('toasts: at most 3, newest last', () => {
  const s = run(...[1, 2, 3, 4].map((i): Action => ({ t: 'toast', toast: { id: `t${i}`, text: String(i) } })), { t: 'toastGone', id: 't3' })
  assert.deepEqual(s.toasts.map((x) => x.id), ['t2', 't4'])
})

test('races: an event replayed after an older snapshot applies; a stale reload or /api/state never undoes newer events', () => {
  const e = ev(11, 'message.created', { message: msg(3, { id: 'p1', author: 'person' }) })
  const s = run({ t: 'state', state: state() }, { t: 'pending', convId: 'c1', p: pend() }, e, { t: 'snapshot', snap: snap() }, e,
    { t: 'pendingDone', convId: 'c1', messageId: 'p1', ok: true })
  assert.deepEqual(s.convs.c1!.messages.map((m) => m.n), [1, 2, 3], 'store.load replays its buffer after the snapshot')
  assert.equal(s.convs.c1!.pending.length, 0)
  const T = { id: 'T', state: 'running', kind: 'message', startedAt: 1, slow: false } as unknown as Snapshot['turn']
  const done = ev(11, 'turn.changed', { turn: { ...T, state: 'completed', endReason: 'completed' } })
  const t = run({ t: 'state', state: state() }, { t: 'snapshot', snap: snap({ turn: T }) }, done, { t: 'snapshot', snap: snap({ turn: T }) })
  assert.equal(t.convs.c1!.turn, null, 'an older snapshot is ignored once the conversation is ahead of it')
  const c3 = { ...conv, id: 'c3' }
  const u = run({ t: 'state', state: state() }, ev(11, 'conversation.changed', { conversation: c3 }, 'engine'), { t: 'state', state: state(10) })
  assert.ok(u.state!.conversations.some((c) => c.id === 'c3'), 'a stale /api/state does not drop a new conversation')
  const w = run({ t: 'state', state: state() }, ev(11, 'conversation.changed', { conversation: { ...conv, accountId: 'work' } }, 'engine'), { t: 'state', state: state(10) })
  assert.equal(w.state!.conversations[0]!.accountId, 'work', 'nor undo a change to a known one')
  const busy = { ...state(), conversations: [entry('c1', { activeTurn: T as never })] }
  const x = run({ t: 'state', state: busy }, done, { t: 'state', state: busy })
  assert.equal(x.state!.conversations[0]!.activeTurn, undefined, 'nor bring a finished turn back')
})

test('sidebar preview follows the streamed reply, without Markdown marks', () => {
  let s = loaded(ev(11, 'message.created', { message: msg(3, { text: '## Não', status: 'streaming' }) }))
  s = reduce(s, ev(12, 'message.delta', { id: 'm3', append: ' executei `echo`', rev: 2 }))
  assert.equal(s.state!.conversations[0]!.preview, 'Não executei echo')
  s = reduce(s, ev(13, 'message.delta', { id: 'm3', append: 'a'.repeat(200), rev: 3 }))
  const long = reduce(s, ev(14, 'message.delta', { id: 'm3', append: ' mais', rev: 4 }))
  assert.equal(long.state, s.state, 'past the preview length a chunk leaves the engine state as it is')
  assert.ok(long.convs.c1!.messages.at(-1)!.text.endsWith(' mais'))
  const other = reduce(s, ev(14, 'message.delta', { id: 'x', append: 'oi', rev: 2 }, 'conv:c2'))
  assert.equal(other.state, s.state, 'a chunk of a chat whose row shows the person\'s text changes nothing either')
  // A chat not open here is known only by its preview: a chunk ending in a space must not glue the next word.
  let far = reduce(s, ev(14, 'message.created', { message: msg(4, { id: 'y', text: '', status: 'streaming' }) }, 'conv:c2'))
  for (const [i, append] of ['discount and ', 'quantity\n', 'checks'].entries()) far = reduce(far, ev(15 + i, 'message.delta', { id: 'y', append, rev: 2 + i }, 'conv:c2'))
  assert.equal(far.state!.conversations.find((c) => c.id === 'c2')!.preview, 'discount and quantity checks')
})

test('unloaded preview keeps leading and trailing spaces across created, deltas, markdown marks and unload', () => {
  const previewOfC2 = (s: AppState) => s.state!.conversations.find((c) => c.id === 'c2')!.preview
  // First chunk ends in space (Coalescer splits right after whitespace): must not glue with the next chunk.
  let s = run({ t: 'state', state: state() })
  s = reduce(s, ev(11, 'message.created', { message: msg(1, { id: 'a1', text: 'Atualizei o ', status: 'streaming' }) }, 'conv:c2'))
  assert.equal(previewOfC2(s), 'Atualizei o')
  s = reduce(s, ev(12, 'message.delta', { id: 'a1', append: 'preço do ', rev: 2 }, 'conv:c2'))
  s = reduce(s, ev(13, 'message.delta', { id: 'a1', append: 'cafe', rev: 3 }, 'conv:c2'))
  assert.equal(previewOfC2(s), 'Atualizei o preço do cafe')
  s = reduce(s, ev(14, 'message.done', { id: 'a1', status: 'done', rev: 3 }, 'conv:c2'))
  assert.equal(s.convs.c2?.livePreview, null)

  // Leading space on deltas and space followed by a Markdown mark split across chunks.
  s = reduce(s, ev(15, 'message.created', { message: msg(2, { id: 'a2', text: 'Atualizei', status: 'streaming' }) }, 'conv:c2'))
  s = reduce(s, ev(16, 'message.delta', { id: 'a2', append: ' o **', rev: 2 }, 'conv:c2'))
  s = reduce(s, ev(17, 'message.delta', { id: 'a2', append: 'preço**', rev: 3 }, 'conv:c2'))
  s = reduce(s, ev(18, 'message.delta', { id: 'a2', append: ' do `cafe`', rev: 4 }, 'conv:c2'))
  assert.equal(previewOfC2(s), 'Atualizei o preço do cafe')

  // Unloading mid-stream keeps the raw text so the next delta does not drop its trailing space.
  let open = loaded(ev(11, 'message.created', { message: msg(3, { id: 'a3', text: 'Atualizei o ', status: 'streaming' }) }))
  open = reduce(open, { t: 'unload', convId: 'c1' })
  open = reduce(open, ev(12, 'message.delta', { id: 'a3', append: 'preço do cafe', rev: 2 }))
  assert.equal(open.state!.conversations[0]!.preview, 'Atualizei o preço do cafe')
})

test('provider.changed is applied from its payload, with no refetch, and an older /api/state does not undo it', () => {
  const p = (o: object) => ({ id: 'codex', status: 'ok', rests: [], ...o }) as unknown as StateView['providers'][number]
  const e = (seq: number, provider: unknown) => ev(seq, 'provider.changed', { provider }, 'engine') as Extract<Action, { t: 'event' }>
  let s = loaded(e(11, p({ version: '1' })))
  assert.deepEqual(s.state!.providers.map((x) => x.version), ['1'], 'a provider new to the list joins it')
  assert.equal(needsState(s, e(12, p({})).e), false)
  s = reduce(s, e(12, p({ version: '2' })))
  assert.deepEqual(s.state!.providers.map((x) => x.version), ['2'])
  assert.equal(reduce(s, { t: 'state', state: state(11) }).state!.providers[0]!.version, '2')
  assert.equal(reduce(reduce(s, { t: 'state', state: state(20) }), e(13, p({}))).state!.providers.length, 0, 'the fetched state already had it')
  assert.equal(needsState(initialState, e(12, p({})).e), true, 'the first fetch may be older than it')
})

test('hold: a chat just left keeps its newest 50 messages with their turns, live, until it is opened again', () => {
  const sum = (id: string, anchorN: number, startedAt: number) => ({ id, anchorN, startedAt, endedAt: startedAt, state: 'completed', counts: {} }) as unknown as Snapshot['turns'][number]
  const messages = Array.from({ length: 60 }, (_, i) => msg(i + 1, i % 2 ? { turnId: `T${i + 1}` } : { author: 'person' }))
  const turns = messages.filter((m) => m.turnId).map((m) => sum(m.turnId!, m.n - 1, m.n))
  let s = run({ t: 'state', state: state() }, { t: 'snapshot', snap: snap({ messages, turns, tools: [tool({ turnId: 'T2' }), tool({ turnId: 'T60' })] }) }, { t: 'hold', convId: 'c1' })
  let c = s.convs.c1!
  assert.deepEqual([c.loaded, c.messages.length, c.messages[0]!.n, c.hasMore, c.unreadFrom], [true, 50, 11, true, null])
  assert.deepEqual([Object.keys(c.turns).length, c.turns.T10, Object.keys(c.tools)], [25, undefined, ['T60']], 'no turn without its messages')
  s = reduce(s, ev(12, 'message.created', { message: msg(61) }))
  assert.equal(s.convs.c1!.messages.at(-1)!.n, 61, 'it still follows the stream')
  // Opened again: a snapshot older than what the stream already brought still says where the unread line goes.
  c = reduce(s, { t: 'snapshot', snap: snap({ seq: 11, messages: [msg(61)], conversation: { ...conv, readN: 60 } }) }).convs.c1!
  assert.deepEqual([c.messages.length, c.unreadFrom], [51, 60])
  c = reduce(s, { t: 'snapshotFailed', convId: 'c1', gone: true }).convs.c1!
  assert.deepEqual([c.loaded, c.messages.length, c.error], [false, 0, 'gone'], 'deleted, or no longer shared')
  const few = loaded({ t: 'hold', convId: 'c1' }).convs.c1!
  assert.deepEqual([few.messages.length, few.hasMore], [2, false])
})

test('hold: the unread badge counts past the 50 messages kept', () => {
  const messages = Array.from({ length: 80 }, (_, i) => msg(i + 1))
  const base = { ...state(), conversations: [entry('c1', { unread: 80 })] }
  let s = run({ t: 'state', state: base }, { t: 'snapshot', snap: snap({ messages }) }, { t: 'hold', convId: 'c1' }, ev(11, 'message.created', { message: msg(81) }))
  assert.equal(s.state!.conversations[0]!.unread, 81)
  s = reduce(s, ev(12, 'conversation.changed', { conversation: { ...conv, title: 'B' } }))
  assert.equal(s.state!.conversations[0]!.unread, 81, 'a rename changes no count')
  s = reduce(s, ev(13, 'conversation.changed', { conversation: { ...conv, readN: 81 } }))
  assert.equal(s.state!.conversations[0]!.unread, 0)
})

test('a fresh snapshot keeps the steps already loaded of the turns that did not change', () => {
  const T = sum('T', 1, { steps: 1 })
  const at = (seq: number, o: Partial<Snapshot> = {}): Action => ({ t: 'snapshot', snap: snap({ seq, turns: [T], ...o }) })
  const s = run({ t: 'state', state: state() }, at(10), { t: 'turn', turnId: 'T', tools: [tool({ state: 'ok' })], attention: [] }, { t: 'hold', convId: 'c1' })
  const tools = (a: Action) => Object.keys(reduce(s, a).convs.c1!.tools)
  assert.deepEqual(tools(at(12)), ['T'], 'an open fold does not empty and load again')
  assert.deepEqual(tools(at(12, { turns: [{ ...T, steps: 2 }] })), [], 'more steps than we have: loaded again')
  assert.deepEqual(tools(at(12, { turns: [] })), [], 'no longer on the page')
})

test('keep: an equal value keeps its identity, part by part', () => {
  const a = { id: 'a', items: [{ text: 'x' }], fn: assert.ok }
  assert.equal(keep(a, { ...a, items: [{ text: 'x' }] }), a)
  const l = [a, { id: 'b', items: [] }]
  const next = keep(l, [{ ...a }, { id: 'b', items: [1] }] as unknown as typeof l)
  assert.notEqual(next, l)
  assert.equal(next[0], a, 'the row that did not change')
  assert.deepEqual(next[1], { id: 'b', items: [1] })
  const m = new Map([[1, 2]])
  assert.equal(keep<object>(new Map([[1, 2]]), m), m, 'anything but plain objects and lists is compared by identity')
})

test('an Undo toast is never pushed out before its time; others are', () => {
  let s = initialState
  for (let i = 1; i <= 4; i++) s = reduce(s, { t: 'toast', toast: { id: `u${i}`, key: 'toast.deleted', undo: () => {} } })
  s = reduce(s, { t: 'toast', toast: { id: 'c1', key: 'common.pathCopied' } })
  s = reduce(s, { t: 'toast', toast: { id: 'c2', key: 'common.pathCopied' } })
  assert.deepEqual(s.toasts.map((x) => x.id), ['u1', 'u2', 'u3', 'u4', 'c2'])
})

// --- E3 ---
const sum = (id: string, anchorN: number | null, o: Partial<Snapshot['turns'][number]> = {}): Snapshot['turns'][number] => ({ id, anchorN,
  state: 'completed', endReason: null, failure: null, startedAt: 1, endedAt: 2, counts: {}, failed: 0, denied: 0, steps: 0, lastTextAt: null,
  changedFiles: [], ...o })
const queued = (id: string, o: Partial<Snapshot['queue'][number]> = {}): Snapshot['queue'][number] => ({ deliveryId: id, messageId: `q${id}`,
  kind: 'message', state: 'queued', holdReason: null, holdUntil: null, mode: 'queue', pos: 1, plan: false, ...o })

test('message.edited changes a queued message text and rev', () => {
  const s = loaded(ev(11, 'message.edited', { id: 'm2', rev: 3, text: 'novo' }))
  assert.deepEqual([s.convs.c1!.messages[1]!.text, s.convs.c1!.messages[1]!.rev], ['novo', 3])
})

test('delivery.changed carries mode, position and plan; done or cancelled leaves the queue', () => {
  let s = loaded(ev(11, 'delivery.changed', { delivery: queued('d1', { pos: 5, plan: true }) }))
  s = reduce(s, ev(12, 'delivery.changed', { delivery: queued('d1', { pos: 2.5, mode: 'steer', plan: true, holdReason: 'editing', holdUntil: 9 }) }))
  assert.deepEqual(s.convs.c1!.queue.map((q) => [q.deliveryId, q.pos, q.mode, q.plan, q.holdReason]), [['d1', 2.5, 'steer', true, 'editing']])
  s = reduce(s, ev(13, 'delivery.changed', { delivery: queued('d1', { state: 'cancelled' }) }))
  assert.equal(s.convs.c1!.queue.length, 0)
})

test('delivery.changed keeps the sidebar row\'s queued count, loaded or not; the state is fetched only when the event cannot tell', () => {
  const d = (seq: number, o: Partial<Snapshot['queue'][number]>, id = 'd1', c = 'c1') => ev(seq, 'delivery.changed', { delivery: queued(id, o) }, `conv:${c}`) as Extract<Action, { t: 'event' }>
  const count = (s: AppState, i = 0) => s.state!.conversations[i]!.queued
  let s = loaded(d(11, { holdReason: 'rest' }))
  assert.equal(count(s), 1)
  s = reduce(s, d(12, { holdReason: null }))
  assert.equal(count(s), 1, 'the same message, now without its hold')
  s = reduce(s, d(13, {}, 'd2'))
  assert.equal(count(s), 2)
  s = reduce(s, d(14, { state: 'starting' }))
  assert.equal(count(s), 1)
  s = reduce(s, d(15, { state: 'cancelled' }, 'd2'))
  assert.equal(count(s), 0)
  // Not loaded: a message that waits, starts, runs and ends needs no fetch.
  for (const [i, o, n] of [[16, {}, 1], [17, { state: 'starting' }, 0], [18, { state: 'starting', turnId: 'T' }, 0], [19, { state: 'running', turnId: 'T' }, 0], [20, { state: 'done', turnId: 'T' }, 0]] as const) {
    const a = d(i, o, 'd1', 'c2')
    assert.equal(needsState(s, a.e), false, JSON.stringify(o))
    s = reduce(s, a)
    assert.equal(count(s, 1), n, JSON.stringify(o))
  }
  s = reduce(s, d(21, {}, 'd1', 'c2'))
  assert.equal(needsState(s, d(22, {}, 'd2', 'c2').e), true, 'a second message, or the first one again with a hold')
  assert.equal(needsState(s, d(22, { state: 'cancelled' }, 'd1', 'c2').e), true)
})

test('a finished delivery keeps its queue position and how the engine says it steered on its message (live, no refetch)', () => {
  const person = (n: number) => ev(n, 'message.created', { message: msg(n, { author: 'person', createdAt: n }) })
  const done = (seq: number, id: string, o: Record<string, unknown>) =>
    ev(seq, 'delivery.changed', { delivery: queued(id, { messageId: id.replace('d', 'm'), turnId: 'T', state: 'done', ...o }) })
  let s = loaded(person(12), done(13, 'd12', { mode: 'steer', pos: 7, steered: 'native' }))
  const m = (n: number) => s.convs.c1!.messages.find((x) => x.n === n)
  assert.deepEqual([m(12)?.steered, m(12)?.qpos], ['native', 7])
  s = reduce(reduce(s, person(15)), done(16, 'd15', { mode: 'steer', pos: 2, steered: 'restart' }))
  assert.deepEqual([m(15)?.steered, m(15)?.qpos], ['restart', 2])
  // A steer the engine did not mark (sent while idle) and a queued send never steered; qpos stays either way.
  s = reduce(reduce(s, person(19)), done(20, 'd19', { mode: 'queue', pos: 3 }))
  assert.deepEqual([m(19)?.steered, m(19)?.qpos], [undefined, 3])
  assert.equal(m(19)?.deliveredIn, 'T')
  // Retried or sent to a fallback: it reads before the first turn that took it.
  s = reduce(reduce(s, person(21)), done(22, 'd21', { pos: 4, firstTurnId: 'T0' }))
  assert.equal(m(21)?.deliveredIn, 'T0')
})

test('turn.changed keeps plan and todos on the summary', () => {
  const t = { id: 'T', state: 'running', provider: 'claude', model: null, kind: 'normal', level: 'ask', slow: false, plan: true,
    todos: [{ text: 'a', state: 'active' }] }
  let s = loaded(ev(11, 'turn.changed', { turn: t }))
  assert.deepEqual([s.convs.c1!.turn?.todos?.length, s.convs.c1!.turns.T!.plan, s.convs.c1!.turns.T!.todos?.[0]?.state], [1, true, 'active'])
  s = reduce(s, ev(12, 'turn.changed', { turn: { ...t, state: 'completed', todos: [{ text: 'a', state: 'done' }] } }))
  assert.equal(s.convs.c1!.turns.T!.todos?.[0]?.state, 'done')
  s = reduce(s, ev(13, 'turn.changed', { turn: { id: 'T', state: 'completed', provider: 'claude', model: null, kind: 'normal', level: 'ask', slow: false } }))
  assert.deepEqual([s.convs.c1!.turns.T!.plan, s.convs.c1!.turns.T!.todos?.length], [true, 1], 'an old event shape keeps what we had')
})

test('checkpoint.changed sets the turn restore point and the tools numbers', () => {
  const t = { id: 'T', state: 'running', provider: 'claude', model: null, kind: 'normal', level: 'ask', slow: false }
  let s = loaded(ev(11, 'turn.changed', { turn: t }), ev(12, 'tool.changed', { turnId: 'T', tool: { phase: 'end', id: 'u1', name: 'Edit', kind: 'file_change' },
    view: tool({ name: 'Edit', verb: 'edit', state: 'ok' }) }))
  const cp = { state: 'ok', files: 2, added: 5, removed: 1, notTracked: 0 }
  s = reduce(s, ev(13, 'checkpoint.changed', { conversationId: 'c1', turnId: 'T', cp, tools: [{ id: 'u1', cp: { files: 1, added: 3, removed: 0, coalesced: 1 } }] }))
  assert.deepEqual(s.convs.c1!.turns.T!.cp, cp)
  assert.deepEqual(s.convs.c1!.tools.T![0]!.cp, { files: 1, added: 3, removed: 0, coalesced: 1 })
  const u = reduce(s, ev(14, 'checkpoint.changed', { conversationId: 'c1', turnId: 'X', cp }))
  assert.equal(u.convs.c1!.turns.X, undefined, 'an unknown turn stays unknown')
})

test('rewind: snapshot and rewind.changed keep the latest; message.deleted fromN hides it and every later turn; restored refetches', () => {
  const rw = { batchId: 'b', messageId: 'm2', state: 'checking', files: true, paths: 0, undoable: false } as const
  let s = loaded({ t: 'snapshot', snap: snap({ messages: [msg(1, { author: 'person' }), msg(2, { turnId: 'T1' }), msg(3, { author: 'person' }),
    msg(4, { turnId: 'T2' })], turns: [sum('T1', 1), sum('T2', 3), sum('T3', 3, { state: 'failed' })], rewind: null }) })
  assert.equal(s.convs.c1!.rewind?.batchId, undefined, 'none yet')
  s = reduce(s, ev(11, 'rewind.changed', { conversationId: 'c1', rewind: rw }))
  assert.equal(s.convs.c1!.rewind?.state, 'checking')
  s = reduce(s, ev(12, 'message.deleted', { conversationId: 'c1', batchId: 'b', fromN: 3 }))
  s = reduce(s, ev(13, 'rewind.changed', { conversationId: 'c1', rewind: { ...rw, state: 'done', paths: 2, undoable: true } }))
  assert.deepEqual(s.convs.c1!.messages.map((m) => m.n), [1, 2])
  assert.deepEqual(Object.keys(s.convs.c1!.turns), ['T1'], 'T2 by its reply, T3 (no reply) by its anchor')
  assert.deepEqual([s.convs.c1!.rewind?.state, s.convs.c1!.rewind?.undoable], ['done', true])
  assert.equal(reduce(s, ev(14, 'message.restored', { conversationId: 'c1', batchId: 'b' })).convs.c1!.loaded, false)
  assert.equal(run({ t: 'snapshot', snap: snap({ rewind: { ...rw, state: 'done', undoable: true } }) }).convs.c1!.rewind?.undoable, true)
})

test('message.deleted with ids (Apagar on a queued row) hides only those', () => {
  const s = loaded(ev(11, 'message.deleted', { conversationId: 'c1', batchId: 'b', ids: ['m1'] }))
  assert.deepEqual(s.convs.c1!.messages.map((m) => m.id), ['m2'])
})

test('attention.changed carries questions and answers; the sidebar badge counts questions too', () => {
  const a = { id: 'a1', turnId: 'T', kind: 'question', summary: '', options: [], state: 'pending', expiresAt: 9, note: null, decidedBy: null,
    closedAt: null, toolId: null, detail: {}, questions: [{ id: 'q1', text: 'Cor?', options: [{ label: 'Azul' }, { label: 'Verde' }], multi: false }] }
  let s = loaded(ev(11, 'attention.changed', { attention: a }))
  assert.equal(s.convs.c1!.attention.a1!.questions?.[0]?.options.length, 2)
  assert.equal(s.state!.conversations[0]!.pendingAttention, 1)
  s = reduce(s, ev(12, 'attention.changed', { attention: { ...a, state: 'answered', decision: 'allow', answers: [{ id: 'q1', choices: ['Verde'] }] } }))
  assert.deepEqual(s.convs.c1!.attention.a1!.answers, [{ id: 'q1', choices: ['Verde'] }])
  assert.equal(s.state!.conversations[0]!.pendingAttention, 0)
})

test('conversation.changed brings the worktree to the sidebar entry', () => {
  const wt = { branch: 'openwizard/corrige', base: 'main@abc1234', path: '/w/c1' }
  const s = loaded(ev(11, 'conversation.changed', { conversation: { ...conv, worktree: wt } }, 'engine'))
  assert.deepEqual(s.state!.conversations[0]!.worktree, wt)
})

test('action.changed is kept per conversation, loaded or not, and survives unload', () => {
  const a = { name: 'dev', command: 'vite', state: 'running', code: null, startedAt: 1 }
  let s = run({ t: 'state', state: state() }, ev(11, 'action.changed', { conversationId: 'c2', action: a }, 'conv:c2'))
  assert.equal(s.convs.c2!.actions.dev!.state, 'running')
  assert.equal(s.convs.c2!.loaded, false)
  s = reduce(s, ev(12, 'action.changed', { conversationId: 'c2', action: { ...a, state: 'exited', code: 0 } }, 'conv:c2'))
  s = reduce(s, { t: 'unload', convId: 'c2' })
  assert.equal(s.convs.c2!.actions.dev!.code, 0)
})

test('the E3 testid list has no repeats', () => {
  assert.equal(new Set(TESTIDS).size, TESTIDS.length)
})

test('a conversation new to the sidebar (a fork with messages) refetches the state for its time and preview', () => {
  const s = run({ t: 'state', state: state() })
  const changed = (id: string) => (ev(11, 'conversation.changed', { conversation: { ...conv, id } }, `conv:${id}`) as { e: AnyEvent }).e
  assert.equal(needsState(s, changed('fork1')), true, 'unknown conversation')
  assert.equal(needsState(s, changed('c1')), false, 'a known one is patched in place')
  assert.equal(needsState(initialState, changed('fork1')), false, 'no state yet: the first fetch brings it')
  assert.equal(needsState(s, (ev(11, 'project.changed', {}, 'engine') as { e: AnyEvent }).e), true)
})

test('turn.quiet sets and clears quietSince of the active turn only; a retry keeps restart', () => {
  const t = { id: 'T', state: 'running', provider: 'claude', model: null, kind: 'normal', level: 'ask', slow: false }
  let s = loaded(ev(11, 'turn.changed', { turn: t }), ev(12, 'turn.quiet', { turnId: 'X', since: 5 }))
  assert.equal(s.convs.c1!.turn!.quietSince, undefined, 'another turn')
  s = reduce(s, ev(13, 'turn.quiet', { turnId: 'T', since: 5 }))
  assert.equal(s.convs.c1!.turn!.quietSince, 5)
  s = reduce(s, ev(14, 'turn.quiet', { turnId: 'T', since: null }))
  assert.equal(s.convs.c1!.turn!.quietSince, null)
  assert.equal(retryOf(pend({ state: 'failed', mode: 'steer', restart: true }), 0, 'k2')!.restart, true)
})

test('conversation.changed to another agent: the provider it leaves joins the row\'s earlier ones, the one it reaches leaves them', () => {
  const agent = (id: string, provider: 'claude' | 'codex' | 'gemini') => ({ id, name: id, instructions: '', provider, model: null, effort: null, level: 'ask' as const, fallbacks: [],
    endpoint: null, apiKeyEnv: null, archived: false, color: 1 })
  const base = { ...state(), agents: [agent('claude', 'claude'), agent('codex', 'codex'), agent('gemini', 'gemini')] }
  const change = (s: AppState, seq: number, agentId: string) => reduce(s, ev(seq, 'conversation.changed', { conversation: { ...conv, agentId } }, 'engine'))
  const prior = (s: AppState) => s.state!.conversations.find((c) => c.id === 'c1')!.prior
  let s = run({ t: 'state', state: base })
  s = change(s, 11, 'codex')
  assert.deepEqual(prior(s), ['claude'])
  s = change(s, 12, 'gemini')
  assert.deepEqual(prior(s), ['claude', 'codex'])
  s = change(s, 13, 'claude')
  assert.deepEqual(prior(s), ['codex', 'gemini'], 'back on claude: it is the current one, not an earlier one')
  s = reduce(s, ev(14, 'conversation.changed', { conversation: { ...conv, agentId: 'claude', title: 'B' } }, 'engine'))
  assert.deepEqual(prior(s), ['codex', 'gemini'], 'a rename keeps them')
})

test('several AIs at work in one chat: each end takes only its own turn away, open or not, live and after a reload', () => {
  const T = (id: string, agentId: string, state = 'running') => ({ id, agentId, state, kind: 'normal', provider: 'claude', model: null, level: 'ask', slow: false }) as unknown as NonNullable<Snapshot['turn']>
  const change = (seq: number, t: ReturnType<typeof T>) => ev(seq, 'turn.changed', { turn: t })
  const seen = (s: AppState) => {
    const c = s.state!.conversations[0]!
    return [s.convs.c1!.turn?.id, s.convs.c1!.active?.map((x) => x.id), c.activeTurn?.id, c.turnStartedAt, c.activeTurns?.map((x) => x.turn.id)]
  }
  // Live: two bots, then the chat's own AI, whose turn stands for the chat (what Stop acts on first).
  let s = loaded(change(11, T('L', 'luna')), change(12, T('S', 'sol')))
  assert.deepEqual(seen(s), ['L', ['L', 'S'], 'L', 11, ['L', 'S']])
  const mine = [change(13, T('A', 'claude')), change(14, T('A', 'claude', 'completed'))].reduce(reduce, s)
  assert.deepEqual(seen(reduce(s, change(13, T('A', 'claude')))), ['A', ['L', 'S', 'A'], 'A', 13, ['L', 'S', 'A']])
  assert.deepEqual(seen(mine), ['L', ['L', 'S'], 'L', 11, ['L', 'S']])
  assert.equal(mine.state!.conversations[0]!.lastTurnMs, 1)
  s = [ev(13, 'turn.quiet', { turnId: 'S', since: 5 }), ev(14, 'turn.slow', { turnId: 'S' }), change(15, T('L', 'luna', 'stopping')), change(16, T('L', 'luna', 'interrupted'))].reduce(reduce, s)
  assert.deepEqual(seen(s), ['S', ['S'], 'S', 12, undefined])
  assert.deepEqual([s.convs.c1!.turn!.quietSince, s.convs.c1!.turn!.slow], [5, true])
  assert.deepEqual(seen(reduce(s, change(17, T('S', 'sol', 'completed')))), [undefined, [], undefined, null, undefined])
  // After a reload; the last to start ends first. The chat was never opened: the sidebar alone.
  const two = [T('L', 'luna'), T('S', 'sol')]
  const list = { ...state(), conversations: [entry('c1', { activeTurn: two[0], turnStartedAt: 3, activeTurns: two.map((turn, i) => ({ turn, at: 3 + i })) })] }
  const side = run({ t: 'state', state: list }, change(11, T('S', 'sol', 'completed')))
  assert.deepEqual([side.state!.conversations[0]!.activeTurn?.id, side.state!.conversations[0]!.turnStartedAt], ['L', 3])
  assert.equal(reduce(side, change(12, T('L', 'luna', 'completed'))).state!.conversations[0]!.activeTurn, undefined)
  const open = run({ t: 'state', state: list }, { t: 'snapshot', snap: snap({ turn: two[0], active: two }) })
  assert.deepEqual(seen(reduce(open, change(11, T('L', 'luna', 'completed')))).slice(0, 3), ['S', ['S'], 'S'])
  // An older host tells only one of them: the other joins with its next change, and nothing it does not know is taken away.
  const old = run({ t: 'state', state: { ...state(), conversations: [entry('c1', { activeTurn: two[0], turnStartedAt: 3 })] } }, { t: 'snapshot', snap: snap({ turn: two[0] }) })
  assert.deepEqual(seen(reduce(old, change(11, T('S', 'sol', 'completed')))).slice(0, 3), ['L', ['L'], 'L'])
})
