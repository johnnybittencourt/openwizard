import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dur, friendlyStep, noticeVars, rows, sentence, toolDur, type Row, type RowsIn, type TurnRow } from '../shared/chat/rows.js'
import type { AttentionView, MessageView, QueueItemView, ToolView, TurnSummaryView, TurnView } from '../shared/views.js'
import { format } from '../shared/i18n/index.js'

const NOW = new Date(2026, 9, 30, 15, 0).getTime()
const MIN = 60_000
type P = { messageId: string; at: number }
const msg = (n: number, o: Partial<MessageView> = {}): MessageView => ({ n, id: `m${n}`, author: 'person', agentId: null,
  kind: 'text', text: `texto ${n}`, meta: {}, status: 'done', rev: 0, turnId: null, createdAt: NOW - 60 * MIN + n * MIN,
  attachments: [], ...o })
const agent = (n: number, turnId: string, o: Partial<MessageView> = {}) => msg(n, { author: 'agent', agentId: 'claude', turnId, ...o })
const sum = (id: string, o: Partial<TurnSummaryView> = {}): TurnSummaryView => ({ id, anchorN: null, state: 'completed',
  endReason: null, failure: null, startedAt: NOW - 30 * MIN, endedAt: NOW - 30 * MIN + 41_000, counts: {}, failed: 0, denied: 0,
  steps: 0, lastTextAt: null, changedFiles: [], ...o })
const tool = (id: string, textAt: number, o: Partial<ToolView> = {}): ToolView => ({ id, turnId: 't1', name: 'Read', kind: 'read',
  verb: 'read', target: 'a.md', state: 'ok', textAt, startedAt: NOW - 30 * MIN + textAt, endedAt: null, added: null, removed: null,
  attentionId: null, ...o })
const conv = (o: Partial<RowsIn<P>> = {}): RowsIn<P> => ({ messages: [], turns: {}, tools: {}, attention: {}, turn: null,
  unreadFrom: 1e9, pending: [], ...o })
const R = (c: Partial<RowsIn<P>>, lang: 'pt-BR' | 'en' = 'pt-BR', open: string[] = []) =>
  rows(conv(c), { lang, openFolds: new Set(open), now: NOW })
const kinds = (r: Row<P>[]) => r.map((x) => x.k)
const turnOf = (r: Row<P>[]) => r.find((x): x is TurnRow => x.k === 'turn')!

test('day separators: today, yesterday, other year; the first row always gets one', () => {
  const day = (at: number) => (R({ messages: [msg(1, { createdAt: at })] })[0] as { label: string }).label
  assert.match(day(NOW - MIN), /^Hoje \d\d:\d\d$/)
  assert.match(day(NOW - 86_400_000), /^Ontem /)
  assert.match(day(new Date(2025, 9, 28, 13, 11).getTime()), /28 de out\. de 2025/)
  assert.doesNotMatch(day(new Date(2026, 9, 2, 13, 11).getTime()), /2026/)
  const two = R({ messages: [msg(1, { createdAt: NOW - 86_400_000 }), msg(2)] })
  assert.deepEqual(kinds(two), ['day', 'person', 'day', 'person'])
})

test('5-minute blocks; a row without time breaks the block', () => {
  const r = R({ messages: [msg(1), msg(2), msg(3, { createdAt: NOW }), msg(4, { author: 'system', kind: 'notice', createdAt: NOW + 1 }),
    msg(5, { createdAt: NOW + 2 })] })
  const persons = r.filter((x) => x.k === 'person') as { cont: boolean }[]
  assert.deepEqual(persons.map((p) => p.cont), [false, true, false, false])
})

test('unread line goes before the first agent text after unreadFrom, never before person or notice', () => {
  const r = R({ unreadFrom: 1, messages: [msg(1), msg(2, { author: 'system', kind: 'notice' }), msg(3), agent(4, 't1')],
    turns: { t1: sum('t1', { anchorN: 3 }) } })
  assert.deepEqual(kinds(r), ['day', 'person', 'notice', 'person', 'unread', 'turn'])
})

test('handoff has no row; continue is a notice line', () => {
  const r = R({ messages: [msg(1, { author: 'system', kind: 'handoff' }), msg(2, { author: 'system', kind: 'continue' })] })
  assert.deepEqual(kinds(r), ['day', 'notice'])
  // Nor does a compaction that worked: its notice says it. A stopped or failed one keeps its line (the cause and what to do).
  const shrunk = (state: 'completed' | 'interrupted' | 'failed') => kinds(R({ messages: [msg(1), msg(2, { author: 'system', kind: 'notice' })], turns: { t1: sum('t1', { kind: 'compact', state }) } }))
  assert.deepEqual([shrunk('completed').includes('turn'), shrunk('interrupted').includes('turn'), shrunk('failed').includes('turn')], [false, true, true])
})

test('text and tools interleave by textAt; neutral tools hidden; lone read not grouped', () => {
  const text = 'Vou ler.Li. Agora rodo.Pronto.'
  const r = R({ messages: [msg(1), agent(2, 't1', { text })], turns: { t1: sum('t1', { anchorN: 1, state: 'failed' }) },
    tools: { t1: [tool('b', 23, { verb: 'command', name: 'Bash', kind: 'command' }), tool('a', 8), tool('n', 12, { name: 'TodoWrite', verb: 'other' })] } })
  const t = turnOf(r)
  assert.deepEqual(t.items.map((i) => (i.k === 'text' ? i.text : i.k === 'tool' ? i.tool.id : i.k)), ['Vou ler.', 'a', 'Li. Agora rodo.', 'b', 'Pronto.'])
  assert.equal(t.fold, null)
})

test('groups: >= 2 consecutive read/search; failures counted', () => {
  const r = R({ turn: { id: 't1', state: 'running', provider: 'claude', model: null, kind: 'normal', level: 'ask', slow: false },
    messages: [msg(1)], tools: { t1: [tool('a', 0), tool('b', 0, { verb: 'search', name: 'Grep', state: 'failed' }), tool('c', 0, { state: 'running' })] } })
  const g = turnOf(r).items[0]!
  assert.equal(g.k, 'group')
  if (g.k !== 'group') return
  assert.equal(g.label, 'Explorando: 2 leituras e 1 busca')
  assert.equal(g.failed, 1)
})

test('fold: completed with tools folds with a sentence; only text after lastTextAt stays', () => {
  const text = 'Antes. Depois.'
  const c = { messages: [msg(1), agent(2, 't1', { text })], tools: {},
    turns: { t1: sum('t1', { anchorN: 1, steps: 6, counts: { read: 4, command: 2 }, lastTextAt: 7 }) } }
  const t = turnOf(R(c))
  assert.equal(t.fold, 'Trabalhou por 41 s · leu 4 arquivos e rodou 2 comandos')
  assert.ok(t.folded)
  assert.deepEqual(t.items.map((i) => i.k === 'text' && i.text), ['Depois.'])
  const open = turnOf(R(c, 'pt-BR', ['t1']))
  assert.ok(open.loading && !open.folded)
  assert.equal(open.header, '6 passos · 41 s')
})

test('never folds: active, failed, pending approval; stopped reads "Você parou depois de"', () => {
  const base = { messages: [msg(1), agent(2, 't1')] }
  const s = { anchorN: 1, steps: 1, counts: { command: 1 } }
  assert.equal(turnOf(R({ ...base, turns: { t1: sum('t1', { ...s, state: 'running' }) } })).fold, null)
  assert.equal(turnOf(R({ ...base, turns: { t1: sum('t1', { ...s, state: 'failed' }) } })).fold, null)
  const a = { id: 'x', turnId: 't1', state: 'pending', toolId: null } as AttentionView
  assert.equal(turnOf(R({ ...base, attention: { x: a }, turns: { t1: sum('t1', s) } })).fold, null)
  const stopped = turnOf(R({ ...base, turns: { t1: sum('t1', { ...s, state: 'interrupted', endReason: 'stopped', endedAt: NOW - 30 * MIN + 64_000 }) } }))
  assert.equal(stopped.fold, 'Você parou depois de 1m 4s · rodou 1 comando')
})

test('an open fold has a check only when the turn ended on its own; a stop or a steer shows its own mark', () => {
  const base = { messages: [msg(1), agent(2, 't1')] }
  const s = { anchorN: 1, steps: 1, counts: {} } // its only command was cancelled: nothing counted
  const mark = (o: Partial<TurnSummaryView>) => turnOf(R({ ...base, turns: { t1: sum('t1', { ...s, ...o }) } }, 'pt-BR', ['t1'])).mark
  assert.equal(mark({}), 'done')
  assert.equal(mark({ state: 'interrupted', endReason: 'steered' }), 'restarted')
  assert.equal(mark({ state: 'interrupted', endReason: 'stopped' }), 'stopped')
  assert.equal(mark({ state: 'interrupted', endReason: 'killed' }), 'stopped')
  assert.equal(mark({ denied: 1 }), null) // no ok step
  assert.equal(mark({ denied: 1, counts: { edit: 1 } }), 'partial') // a final reply after you refused a step
})

test('Parte feita: an ok step, then a stop, a kill, a failure or a refusal; a restart, no ok step or failed-only stays normal', () => {
  const base = { messages: [msg(1), agent(2, 't1')] }
  const s = { anchorN: 1, steps: 1, counts: { edit: 1 } }
  const partial = (o: Partial<TurnSummaryView>, live = false) =>
    turnOf(R({ ...base, turns: { t1: sum('t1', { ...s, ...o }) }, ...(live && { turn: { id: 't1', state: 'running' } as TurnView }) })).partial
  assert.equal(partial({ state: 'interrupted', endReason: 'stopped' }), true)
  assert.equal(partial({ state: 'interrupted', endReason: 'killed' }), true)
  assert.equal(partial({ state: 'failed' }), true)
  assert.equal(partial({ state: 'interrupted', endReason: 'steered' }), false)
  assert.equal(partial({ state: 'interrupted', endReason: 'stopped', counts: {} }), false)
  assert.equal(partial({ state: 'failed', counts: { edit: 1 }, failed: 1 }), false) // its one step failed
  assert.equal(partial({ counts: { command: 2 }, failed: 1 }), false) // completed after a failed step
  assert.equal(partial({ state: 'running' }, true), false)
  assert.equal(partial({}), false)
})

test('sentence: priority, at most two, "mais N", ListFormat, pt and en plurals', () => {
  assert.equal(sentence({ read: 4, edit: 2, web: 3 }, 'pt-BR'), 'leu 4 arquivos, editou 2 arquivos e fez mais 3 ações')
  assert.equal(sentence({ read: 1, search: 1, command: 1 }, 'pt-BR'), 'leu 1 arquivo, rodou 1 comando e fez mais 1 ação')
  assert.equal(sentence({ read: 4, edit: 2, web: 3 }, 'en'), 'read 4 files, edited 2 files, and did 3 more actions')
  assert.equal(sentence({ mcp: 1 }, 'en'), 'used 1 tool')
})

test('approval card sits at its tool; deleted reply hides its turn; deleted anchor falls back', () => {
  const a = { id: 'x', turnId: 't1', state: 'pending', toolId: 'a' } as AttentionView
  const r = R({ messages: [msg(1), agent(2, 't1', { text: 'oi tchau' })], attention: { x: a },
    turns: { t1: sum('t1', { anchorN: 1, state: 'running' }) }, tools: { t1: [tool('a', 3, { verb: 'command' })] } })
  assert.deepEqual(turnOf(r).items.map((i) => i.k), ['text', 'tool', 'approval', 'text'])
  // deleting a reply drops its turn and tools from the store (reduce.ts): no row is left behind
  assert.deepEqual(kinds(R({ messages: [msg(1)] })), ['day', 'person'])
  // a text-less turn that did work keeps its row
  assert.deepEqual(kinds(R({ messages: [msg(1)], turns: { t1: sum('t1', { anchorN: 1, steps: 1, counts: { edit: 1 } }) } })), ['day', 'person', 'turn'])
  // anchor 1 deleted: the turn falls back to its reply's place (after message 3)
  const fb = R({ messages: [agent(2, 't1'), msg(3)], turns: { t1: sum('t1', { anchorN: 1 }) } })
  assert.deepEqual(kinds(fb), ['day', 'turn', 'person'])
})

test('pending sends come last; durations', () => {
  assert.deepEqual(kinds(R({ messages: [msg(1)], pending: [{ messageId: 'p', at: NOW }] })), ['day', 'person', 'pending'])
  assert.equal(dur(41_000), '41 s')
  assert.equal(dur(192_000), '3m 12s')
  assert.equal(dur(3_840_000), '1h 4m')
  assert.equal(toolDur(1_200, 'pt-BR'), '1,2 s')
})

// --- E3 ---
const q = (messageId: string, o: Partial<QueueItemView> = {}): QueueItemView => ({ deliveryId: `d-${messageId}`, messageId, kind: 'message',
  state: 'queued', holdReason: null, holdUntil: null, mode: 'queue', pos: 0, plan: false, ...o })
const running = { id: 't1', state: 'running', provider: 'claude', model: null, kind: 'normal', level: 'ask', slow: false } as const
const persons = (r: Row<P>[]) => r.flatMap((x) => (x.k === 'person' ? [x] : []))
const shape = (t: TurnRow) => t.items.map((i) => (i.k === 'text' ? i.text : i.k === 'tool' ? i.tool.id : i.k))

test('queued messages stay in the tray; a running delivery shows', () => {
  const r = R({ messages: [msg(1), msg(2), msg(3)], queue: [q('m2'), q('m3', { state: 'running', turnId: 't1' })] })
  assert.deepEqual(persons(r).map((p) => p.m.id), ['m1', 'm3'])
})

test('a batch reads in its queue order (qpos), the turn after it', () => {
  const r = R({ messages: [msg(1, { qpos: 30 }), msg(2, { qpos: 10 }), msg(3, { qpos: 20 }), agent(4, 't1')],
    turns: { t1: sum('t1', { anchorN: 3 }) } })
  assert.deepEqual(r.filter((x) => x.k === 'person' || x.k === 'turn').map((x) => (x.k === 'person' ? x.m.id : 'turn')), ['m2', 'm3', 'm1', 'turn'])
})

test('a native steer is a bubble inside its turn, after the tool that ran when it was sent', () => {
  const t0 = NOW - 30 * MIN
  const c = { messages: [msg(1, { turnStart: true, qpos: 1 }), msg(2, { steered: 'native', qpos: 2, createdAt: t0 + 5_000 }),
    agent(3, 't1', { text: 'Leio. Depois sigo.' })],
  turns: { t1: sum('t1', { anchorN: 1, steps: 2, counts: { read: 1, command: 1 }, endedAt: t0 + 60_000 }) },
  tools: { t1: [tool('a', 5, { startedAt: t0 + 1_000 }), tool('b', 18, { verb: 'command', name: 'Bash', kind: 'command', startedAt: t0 + 9_000 })] } }
  const r = R(c, 'pt-BR', ['t1'])
  assert.deepEqual(persons(r).map((p) => p.m.id), ['m1'], 'not a row of its own')
  assert.deepEqual(shape(turnOf(r)), ['Leio.', 'a', 'steer', ' Depois sigo.', 'b'])
  assert.deepEqual(turnOf(R(c)).items.map((i) => i.k), ['steer', 'text'], 'folded, the words of the person stay in sight')
})

test('a live steer (no snapshot fields yet) reads how it steered from its delivery', () => {
  const t0 = NOW - 30 * MIN
  const base = { turn: running, messages: [msg(1), msg(2, { createdAt: t0 + 5_000 })],
    turns: { t1: sum('t1', { state: 'running', startedAt: t0, endedAt: null }) } }
  const native = R({ ...base, queue: [q('m2', { mode: 'steer', state: 'running', turnId: 't1', steered: 'native' })] })
  assert.deepEqual(persons(native).map((p) => p.m.id), ['m1'])
  assert.ok(turnOf(native).items.some((i) => i.k === 'steer'))
  const t2 = sum('t2', { state: 'running', startedAt: t0 + 6_000, endedAt: null })
  const restart = R({ ...base, turn: { ...running, id: 't2' }, turns: { t1: sum('t1', { startedAt: t0, endReason: 'steered', endedAt: t0 + 5_500 }), t2 },
    queue: [q('m2', { mode: 'steer', state: 'running', turnId: 't2', steered: 'restart' })] })
  assert.equal(persons(restart).find((p) => p.m.id === 'm2')?.steered, 'restart')
})

test('restart: the stopped turn ends with the restart line; the steer bubble says so and opens its turn', () => {
  const r = R({ messages: [msg(1), agent(2, 't1'), msg(3, { steered: 'restart', qpos: 3, turnStart: true }), agent(4, 't2')],
    turns: { t1: sum('t1', { anchorN: 1, state: 'interrupted', endReason: 'steered' }), t2: sum('t2', { anchorN: 3, startedAt: NOW - 20 * MIN }) } })
  assert.deepEqual(r.filter((x): x is TurnRow => x.k === 'turn').map((t) => t.restarted), [true, false])
  assert.equal(persons(r)[1]!.steered, 'restart')
  assert.equal(persons(r)[1]!.start, true)
})

test('restart with a queued message: the restart message and its reply first, then the queued one and its own', () => {
  const t0 = NOW - 30 * MIN
  const turns = { t1: sum('t1', { anchorN: 1, state: 'interrupted', endReason: 'steered', startedAt: t0, endedAt: t0 + 5_000 }),
    t2: sum('t2', { anchorN: 4, startedAt: t0 + 5_000, endedAt: t0 + 8_000 }), t3: sum('t3', { anchorN: 3, startedAt: t0 + 8_000, endedAt: t0 + 9_000 }) }
  const order = (r: Row<P>[]) => r.flatMap((x) => (x.k === 'person' ? [x.m.id] : x.k === 'turn' ? [x.id] : []))
  // A (n 3) was queued before the restart message B (n 4); t2 took B, then t3 took A.
  const snap = R({ messages: [msg(1, { qpos: 1, deliveredIn: 't1' }), msg(3, { qpos: 2, deliveredIn: 't3' }),
    msg(4, { qpos: 3, steered: 'restart', deliveredIn: 't2' }), agent(5, 't2'), agent(6, 't3')], turns })
  assert.deepEqual(order(snap), ['m1', 't1', 'm4', 't2', 'm3', 't3'], 'from a snapshot')
  const live = R({ messages: [msg(1), msg(3), msg(4), agent(5, 't2'), agent(6, 't3')], turn: { ...running, id: 't3' },
    turns: { ...turns, t1: { ...turns.t1, anchorN: null }, t2: { ...turns.t2, anchorN: null }, t3: { ...turns.t3, anchorN: null, state: 'running', endedAt: null } },
    queue: [q('m1', { state: 'done', turnId: 't1' }), q('m4', { state: 'done', turnId: 't2', steered: 'restart' }), q('m3', { state: 'running', turnId: 't3' })] })
  assert.deepEqual(order(live), ['m1', 't1', 'm4', 't2', 'm3', 't3'], 'live')
  assert.ok(!snap.some((x) => x.k === 'turn' && x.id === 't3' && x.cont), 'each reply under its own header')
})

test('a retried or fallback delivery: the message reads before its first (failed) try, not before the turn that took it last', () => {
  const t0 = NOW - 30 * MIN
  const fail = { class: 'rate', message: 'm', source: 'text' } as const
  const turns = { t1: sum('t1', { state: 'failed', failure: fail, startedAt: t0, endedAt: t0 + 1_000 }),
    t2: sum('t2', { anchorN: 1, startedAt: t0 + 5_000, endedAt: t0 + 9_000 }) }
  const order = (r: Row<P>[]) => r.flatMap((x) => (x.k === 'person' ? [x.m.id] : x.k === 'turn' ? [x.id] : []))
  const snap = R({ messages: [msg(1, { qpos: 1, deliveredIn: 't1' }), agent(2, 't1'), agent(3, 't2')], turns })
  assert.deepEqual(order(snap), ['m1', 't1', 't2'], 'from a snapshot')
  const live = R({ messages: [msg(1), agent(2, 't1'), agent(3, 't2')], turn: { ...running, id: 't2' },
    turns: { ...turns, t2: { ...turns.t2, anchorN: null, state: 'running', endedAt: null } },
    queue: [q('m1', { state: 'running', turnId: 't2', firstTurnId: 't1' })] })
  assert.deepEqual(order(live), ['m1', 't1', 't2'], 'live')
})

test('a fallback notice reads between the failed try and the turn that took over', () => {
  const t0 = NOW - 30 * MIN
  const fail = { class: 'rate', message: 'm', source: 'text' } as const
  const turns = { t1: sum('t1', { anchorN: 1, state: 'failed', failure: fail, startedAt: t0, endedAt: t0 + 1_000 }),
    t2: sum('t2', { anchorN: 1, startedAt: t0 + 5_000, endedAt: t0 + 9_000 }) }
  const fb = msg(3, { author: 'system', kind: 'notice', meta: { code: 'fallback', params: {} }, createdAt: t0 + 1_000 })
  const order = (r: Row<P>[]) => r.flatMap((x) => (x.k === 'person' ? [x.m.id] : x.k === 'turn' ? [x.id] : x.k === 'notice' ? ['fb'] : []))
  const snap = R({ messages: [msg(1, { qpos: 1, deliveredIn: 't1' }), agent(2, 't1'), fb, agent(4, 't2')], turns })
  assert.deepEqual(order(snap), ['m1', 't1', 'fb', 't2'], 'from a snapshot')
  const live = R({ messages: [msg(1), agent(2, 't1'), fb, agent(4, 't2')], turn: { ...running, id: 't2' },
    turns: { t1: { ...turns.t1, anchorN: null }, t2: { ...turns.t2, anchorN: null, state: 'running', endedAt: null } },
    queue: [q('m1', { state: 'running', turnId: 't2', firstTurnId: 't1' })] })
  assert.deepEqual(order(live), ['m1', 't1', 'fb', 't2'], 'live')
})

test('questions: a waiting line at its (hidden) tool; answered ones stay, folded too; the question tool is not drawn', () => {
  const qv = { id: 'q1', text: 'Cor?', options: [{ label: 'Azul' }, { label: 'Verde' }], multi: false }
  const a = (state: AttentionView['state'], o: Partial<AttentionView> = {}) => ({ id: 'x', turnId: 't1', kind: 'question', state,
    toolId: 'ask', questions: [qv], expiresAt: NOW, ...o }) as AttentionView
  const tools = { t1: [tool('ask', 8, { name: 'AskUserQuestion', verb: 'other' }), tool('b', 16, { verb: 'command', name: 'Bash', kind: 'command' })] }
  const live = R({ turn: running, messages: [msg(1), agent(2, 't1', { text: 'Vou ver. Pronto.' })], attention: { x: a('pending') }, tools,
    turns: { t1: sum('t1', { state: 'running', anchorN: 1, endedAt: null }) } })
  assert.deepEqual(shape(turnOf(live)), ['Vou ver.', 'question', ' Pronto.', 'b'])
  const done = { messages: [msg(1), agent(2, 't1', { text: 'Ok.' })], tools,
    attention: { x: a('answered', { decision: 'allow', answers: [{ id: 'q1', choices: ['Verde'] }] }) },
    turns: { t1: sum('t1', { anchorN: 1, steps: 1, counts: { command: 1 } }) } }
  assert.deepEqual(turnOf(R(done)).items.map((i) => i.k), ['question', 'text'])
  assert.deepEqual(shape(turnOf(R(done, 'pt-BR', ['t1']))), ['Ok.', 'question', 'b'])
  const ap = { ...a('pending'), kind: 'approval', toolId: 'b', questions: undefined } as AttentionView
  assert.deepEqual(shape(turnOf(R({ ...done, attention: { x: ap } }, 'pt-BR', ['t1']))).slice(-2), ['b', 'approval'], 'an approval stays a card')
})

test('plan flag; a restore point with files joins the fold line, the sentence stays', () => {
  const cp = { state: 'ok', files: 3, added: 10, removed: 2, notTracked: 0 } as const
  const s = { anchorN: 1, steps: 2, counts: { edit: 2 }, plan: true }
  const t = turnOf(R({ messages: [msg(1), agent(2, 't1')], turns: { t1: sum('t1', { ...s, cp }) } }))
  assert.deepEqual([t.plan, t.files, t.fold], [true, 3, 'Trabalhou por 41 s · editou 2 arquivos'])
  const none = turnOf(R({ messages: [msg(1), agent(2, 't1')], turns: { t1: sum('t1', { ...s, cp: { ...cp, files: 0 } }) } }))
  assert.deepEqual([none.files, none.fold], [null, 'Trabalhou por 41 s · editou 2 arquivos'])
  assert.equal(turnOf(R({ messages: [msg(1), agent(2, 't1')], turns: { t1: sum('t1', { ...s, cp: { ...cp, state: 'skipped' } }) } })).files, null)
  assert.equal(turnOf(R({ messages: [msg(1), agent(2, 't1')], turns: { t1: sum('t1', { anchorN: 1 }) } })).plan, false)
})

test('rewound row: Desfazer only while that same rewind is undoable', () => {
  const notice = msg(3, { author: 'system', kind: 'notice', meta: { code: 'rewound', params: { files: 0, batchId: 'b1' } } })
  const rw = { batchId: 'b1', messageId: 'm2', state: 'done', files: false, paths: 0, undoable: true } as const
  const undo = (rewind: RowsIn<P>['rewind']) => {
    const row = R({ messages: [msg(1), notice], rewind }).find((x) => x.k === 'rewound')
    return row?.k === 'rewound' ? row.undo : 'no row'
  }
  assert.equal(undo(rw), 'b1')
  assert.equal(undo({ ...rw, undoable: false }), null)
  assert.equal(undo({ ...rw, batchId: 'other' }), null)
  assert.equal(undo(null), null)
})

test('fork: "Copiada de…" comes first; copied replies render without a turn row; copies never offer Editar a partir daqui', () => {
  const r = R({ messages: [msg(1), agent(2, 'fork:c2:t1', { text: 'oi' }), msg(3), agent(4, 'fork:c2:t2', { text: 'tchau' }),
    msg(5, { author: 'system', kind: 'notice', meta: { code: 'forked', params: { from: 'c1', title: 'A', n: 4 } }, createdAt: NOW })] })
  assert.deepEqual(kinds(r).filter((k) => k !== 'day'), ['forked', 'person', 'turn', 'person', 'turn'])
  const turns = r.filter((x): x is TurnRow => x.k === 'turn')
  assert.deepEqual(turns.map((t) => [t.sum, t.m?.text, t.active, shape(t)]), [[null, 'oi', false, ['oi']], [null, 'tchau', false, ['tchau']]])
  assert.deepEqual(persons(r).map((p) => p.start), [false, false])
})

test('worktree notice is a row of its own', () => {
  const wt = msg(1, { author: 'system', kind: 'notice', meta: { code: 'worktree', params: { branch: 'b', base: 'main@1', path: '/p', deps: 1 } } })
  assert.deepEqual(kinds(R({ messages: [wt, msg(2)] })), ['day', 'worktree', 'person'])
})

test('Editar a partir daqui: the snapshot marks it; a live message is the first of the run right before its turn', () => {
  const snap = R({ messages: [msg(1, { qpos: 1, turnStart: true }), msg(2, { qpos: 2 }), agent(3, 't1')], turns: { t1: sum('t1', { anchorN: 2 }) } })
  assert.deepEqual(persons(snap).map((p) => p.start), [true, false])
  const live = R({ turn: running, messages: [msg(1, { qpos: 1, turnStart: true }), agent(2, 'tA'), msg(3), msg(4)],
    turns: { tA: sum('tA', { anchorN: 1, startedAt: NOW - 58 * MIN }), t1: sum('t1', { state: 'running', startedAt: NOW - MIN, endedAt: null }) } })
  assert.deepEqual(persons(live).map((p) => [p.m.id, p.start]), [['m1', true], ['m3', true], ['m4', false]])
})

test('live: a queue batch reads after the reply it waited for, in the tray order a move left', () => {
  // m1 started t1; m2..m4 were queued while t1 ran (its reply m5 came later); a move put m4 before m3; t2 took them.
  const t1 = sum('t1', { startedAt: NOW - 58.5 * MIN, endedAt: NOW - 55.5 * MIN })
  const t2 = sum('t2', { state: 'running', startedAt: NOW - 54.5 * MIN, endedAt: null })
  const order = (r: Row<P>[]) => r.flatMap((x) => (x.k === 'person' ? [x.m.id] : x.k === 'turn' ? [x.id] : []))
  const base = { messages: [msg(1), msg(2), msg(3), msg(4), agent(5, 't1', { text: 'fim' })], turns: { t1, t2 } }
  const run = R({ ...base, turn: { ...running, id: 't2' },
    queue: [q('m2', { state: 'running', turnId: 't2', pos: 1 }), q('m3', { state: 'running', turnId: 't2', pos: 3 }), q('m4', { state: 'running', turnId: 't2', pos: 2 })] })
  assert.deepEqual(order(run), ['m1', 't1', 'm2', 'm4', 'm3', 't2'])
  assert.deepEqual(persons(run).map((p) => p.start), [true, true, false, false])
  // Done: the deliveries left the queue; the messages carry their queue position (no snapshot turnStart yet).
  const done = R({ ...base, messages: [msg(1, { qpos: 0 }), msg(2, { qpos: 1 }), msg(3, { qpos: 3 }), msg(4, { qpos: 2 }), agent(5, 't1'), agent(6, 't2')],
    turns: { t1, t2: { ...t2, state: 'completed', endedAt: NOW - 54 * MIN } } })
  assert.deepEqual(order(done), ['m1', 't1', 'm2', 'm4', 'm3', 't2'])
  assert.deepEqual(persons(done).map((p) => p.start), [true, true, false, false])
})

test('a turn stopped by force (killed after Parar) is a stopped turn: neutral end line, "Você parou depois de"', () => {
  const k = (o: Partial<TurnSummaryView>) => turnOf(R({ messages: [msg(1)], turns: { t1: sum('t1', { anchorN: 1, state: 'interrupted', endReason: 'killed', ...o }) } }))
  const empty = k({})
  assert.deepEqual([empty.stopped, empty.fold, empty.items.length], [true, null, 0])
  assert.equal(k({ steps: 1, counts: { command: 1 } }).fold, 'Você parou depois de 41 s · rodou 1 comando')
  assert.equal(turnOf(R({ messages: [msg(1)], turns: { t1: sum('t1', { anchorN: 1, steps: 1, counts: { command: 1 } }) } })).stopped, false)
})

test('a turn whose only tool was cut (steered mid-command, or its request cancelled) folds to the time alone, no dangling dot', () => {
  // The engine leaves cut tools out of counts (they did not run to the end): steps 1, counts {}.
  const k = (o: Partial<TurnSummaryView>) => turnOf(R({ messages: [msg(1)], turns: { t1: sum('t1', { anchorN: 1, steps: 1, ...o }) } }))
  assert.equal(k({ state: 'interrupted', endReason: 'stopped' }).fold, 'Você parou depois de 41 s')
  assert.equal(k({}).fold, 'Trabalhou por 41 s')
})

test('notices read provider names and the reason in words, never the stored ids', () => {
  const name = (p: string) => ({ codex: 'Codex', claude: 'Claude' })[p] ?? p
  const time = () => '22:27'
  const v = (code: string, p: Record<string, string | number>) => format('pt-BR', `notice.${code}` as never, noticeVars('pt-BR', p, name, time))
  assert.equal(v('rest', { provider: 'codex', model: 'gpt', reason: 'provider', until: NOW }), 'Codex com erro até 22:27. A mensagem espera e segue sozinha.')
  assert.equal(v('limit', { provider: 'claude', until: NOW }), 'Claude chegou ao limite de uso. A mensagem segue sozinha às 22:27.')
  assert.equal(v('fallback', { from: 'claude', fromModel: '', to: 'codex', toModel: '', reason: 'rate', until: 0 }), 'Claude sobrecarregado. Codex continuou.')
  assert.equal(v('back', { provider: 'codex', model: '' }), 'De volta ao Codex.')
  assert.equal(v('version_untested', { provider: 'codex', version: '1', tested: '2' }), 'A versão 1 do Codex ainda não foi testada com o app. Se algo falhar, instale a 2.')
})

// --- Production MessagesTimeline.logic.test.ts parity (S1b) ---
test('prod: the previous turn stays folded while a newly sent message awaits its turn', () => {
  const r = R({ messages: [msg(1), agent(2, 't1')], pending: [{ messageId: 'p', at: NOW }],
    turns: { t1: sum('t1', { anchorN: 1, steps: 2, counts: { read: 2 } }) } })
  assert.deepEqual(kinds(r).slice(-2), ['turn', 'pending'])
  assert.ok(turnOf(r).folded)
})

test('prod: an ended turn is not live work (no working row); the session turn stays open even when its summary says completed', () => {
  const ended = turnOf(R({ messages: [msg(1), agent(2, 't1')], turns: { t1: sum('t1', { anchorN: 1, steps: 1, counts: { read: 1 } }) } }))
  assert.ok(!ended.active && ended.folded)
  const live = turnOf(R({ turn: running, messages: [msg(1), agent(2, 't1')], turns: { t1: sum('t1', { anchorN: 1, steps: 1, counts: { read: 1 } }) } }))
  assert.ok(live.active && !live.folded && live.fold === null)
})

test('a big task is one row: what runs now while it works, then a summary; delegated work keeps its own', () => {
  const cmd = (id: string, o: Partial<ToolView> = {}) => tool(id, 0, { verb: 'command', name: 'Bash', kind: 'command', target: `echo ${id}`, ...o })
  const many = Array.from({ length: 40 }, (_, n) => cmd(`c${n}`, n === 7 ? { state: 'failed' } : n === 8 ? { state: 'denied' } : {}))
  const at = (tools: ToolView[], text = '') => turnOf(R({ turn: running, messages: [msg(1), agent(2, 't1', { text })], tools: { t1: tools } })).items
  const [live, ...none] = at([...many, tool('e', 0, { verb: 'edit', name: 'Edit' }), cmd('last', { state: 'running' })])
  assert.ok(live?.k === 'group' && !none.length)
  assert.deepEqual([live.label, live.failed], ['Rodando echo last · 42 passos', 1])
  const [between] = at(many)
  assert.ok(between?.k === 'group' && between.label === 'Rodando echo c39 · 40 passos', 'no flicker to the summary between two steps')
  const [done] = at([...many, tool('e', 0, { verb: 'edit', name: 'Edit' })], 'Pronto.')
  assert.ok(done?.k === 'group')
  assert.match(done.label, /^Editou 1 arquivo, rodou 39 comandos e .*recus/)
  assert.deepEqual(at([cmd('a'), cmd('b'), tool('d', 0, { verb: 'agent', name: 'Task', kind: 'subagent' }), cmd('c')]).map((i) => i.k), ['group', 'tool', 'tool'])
})

test('prod: separated in-progress tool runs stay visible, not merged across other work', () => {
  const t = turnOf(R({ turn: running, messages: [msg(1)], tools: { t1: [tool('a', 0, { state: 'running' }),
    tool('e', 0, { verb: 'agent', name: 'Task' }), tool('b', 0, { state: 'running' })] } }))
  assert.deepEqual(shape(t), ['a', 'e', 'b'])
})

test('prod: a mixed exploring group reads live while a member runs, then settled', () => {
  const g = (st: 'running' | 'ok') => turnOf(R({ turn: running, messages: [msg(1), agent(2, 't1', { text: 'Ok.' })], tools: { t1: [tool('a', 0),
    tool('b', 0, { verb: 'search', name: 'Grep', state: st })] } }, 'en')).items[0]!
  const live = g('running'), done = g('ok')
  assert.ok(live.k === 'group' && done.k === 'group')
  assert.notEqual(live.label, done.label)
})

test('prod: a failed turn keeps its work visible and grouped, never folded', () => {
  const t = turnOf(R({ messages: [msg(1), agent(2, 't1')], tools: { t1: [tool('a', 0), tool('b', 0, { verb: 'search', name: 'Grep' }),
    tool('c', 0, { verb: 'command', name: 'Bash', kind: 'command', state: 'failed' })] },
    turns: { t1: sum('t1', { anchorN: 1, state: 'failed', steps: 3, counts: { read: 1, search: 1, command: 1 }, failed: 1 }) } }))
  assert.equal(t.fold, null)
  assert.deepEqual(t.items.map((i) => i.k).filter((k) => k !== 'text'), ['group'])
})

test('prod: consecutive connector/other tools collapse into one summary row with total time', () => {
  const mcp = (id: string, o: Partial<ToolView> = {}) => tool(id, 0, { name: `mcp__claude_ai_Linear__list_issues`, kind: 'mcp', verb: 'mcp',
    target: null, endedAt: NOW - 30 * MIN + 600, ...o })
  const t = turnOf(R({ messages: [msg(1), agent(2, 't1')], tools: { t1: [mcp('a'), mcp('b'), mcp('c'), tool('r', 0)] },
    turns: { t1: sum('t1', { anchorN: 1, state: 'failed' }) } }))
  const g = t.items.find((i) => i.k === 'group')!
  assert.ok(g.k === 'group')
  assert.equal(g.tools.length, 4)
  assert.equal(g.label, 'Leu 1 arquivo e usou 3 ferramentas · 1,8 s')
  const live = turnOf(R({ turn: running, messages: [msg(1)], tools: { t1: [mcp('a'), mcp('b', { state: 'running', endedAt: null })] } })).items[0]!
  assert.ok(live.k === 'group' && live.label === 'Usando Linear · list issues · 2 passos')
})

test('friendlyStep: known tools use the chat wording in the person\'s language; unknown tools keep their text', () => {
  assert.equal(friendlyStep('fileChange: loja.js', 'pt-BR'), 'Editando loja.js')
  assert.equal(friendlyStep('fileChange: loja.js', 'en'), 'Editing loja.js')
  assert.equal(friendlyStep('Read: src/app.ts', 'pt-BR'), 'Lendo src/app.ts')
  assert.equal(friendlyStep('Read: src/app.ts', 'en'), 'Reading src/app.ts')
  assert.equal(friendlyStep('Grep: cafe', 'pt-BR'), 'Buscando cafe')
  assert.equal(friendlyStep('Write: novo.js', 'pt-BR'), 'Criando novo.js')
  assert.equal(friendlyStep('commandExecution: echo a: b', 'pt-BR'), 'Rodando echo a: b')
  assert.equal(friendlyStep('WebFetch: https://example.com', 'en'), 'Opening https://example.com')
  assert.equal(friendlyStep('Task: atualizar preço', 'pt-BR'), 'Delegando atualizar preço')
  assert.equal(friendlyStep('fileChange', 'pt-BR'), 'Editando')
  assert.equal(friendlyStep('fileChange', 'en'), 'Editing')
  assert.equal(friendlyStep('customTool: loja.js', 'pt-BR'), 'customTool: loja.js')
  assert.equal(friendlyStep('openwizard · delegate task', 'pt-BR'), 'openwizard · delegate task')
  assert.equal(friendlyStep('mystery', 'en'), 'mystery')
})
