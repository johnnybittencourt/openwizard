import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixedClock } from './clock.js'
import { onCommit, openDb, readEvents } from './db.js'
import type { Rest } from './model.js'
import { pickTarget, pump, turnKind } from './scheduler.js'

function setup() {
  const db = openDb(':memory:')
  const clock = fixedClock(Date.UTC(2026, 9, 29))
  const t0 = clock.now()
  let seq = 0
  const agent = (id: string, o: { provider?: string; model?: string | null; fallbacks?: unknown[] } = {}) => {
    db.prepare(`INSERT INTO agents (id, name, provider, model, fallbacks, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, id, o.provider ?? 'claude', o.model === undefined ? 'sonnet' : o.model, JSON.stringify(o.fallbacks ?? []), t0)
    for (const c of ['c1', 'c2', 'c3', 'c4']) db.prepare(`INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES (?, ?, '/tmp', ?)`).run(`${c}${id}`, id, t0)
  }
  // Deliveries are created a millisecond apart so age order is explicit.
  const dlv = (id: string, conv: string, ag: string, o: Record<string, string | number | null> = {}) => {
    const row = { id, conversation_id: conv, agent_id: ag, lane: `${conv}:${ag}`, kind: 'message', sender_kind: 'person', root_id: id,
      mode: 'queue', front: 0, state: 'queued', created_at: t0 + ++seq, updated_at: t0, ...o }
    const keys = Object.keys(row)
    db.prepare(`INSERT INTO deliveries (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...(Object.values(row) as (string | number | null)[]))
  }
  const get = (id: string) => db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id) as Record<string, any>
  const starts = () => (db.prepare(`SELECT payload FROM effects WHERE kind = 'startTurn' ORDER BY id`).all() as { payload: string }[]).map((e) => JSON.parse(e.payload))
  const rest = (r: Partial<Rest>) => db.prepare(`INSERT INTO rests (provider, account_id, model, reason, until, at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(r.provider ?? 'claude', r.account_id ?? '', r.model ?? '', r.reason ?? 'limit', r.until!, t0)
  const finish = (lane: string) => db.prepare(`UPDATE deliveries SET state = 'done', turn_id = 'x' WHERE lane = ? AND state = 'starting'`).run(lane)
  return { db, clock, t0, agent, dlv, get, starts, rest, finish, run: (o?: { autoFallback?: boolean }) => pump(db, clock, o) }
}

test('person and system first, then front, then age; one turn per lane', () => {
  const s = setup()
  s.agent('a')
  s.dlv('routine', 'c1a', 'a', { sender_kind: 'routine', front: 1 })
  s.dlv('peer', 'c1a', 'a', { sender_kind: 'agent' })
  s.dlv('person', 'c1a', 'a')
  assert.equal(s.run(), 1)
  assert.deepEqual(s.starts().map((e) => e.deliveryIds), [['person']])
  assert.equal(s.get('routine').hold_reason, 'lane_busy')
  assert.equal(s.get('peer').hold_reason, 'lane_busy')
  const events = readEvents(s.db).length
  assert.equal(s.run(), 0)
  assert.equal(readEvents(s.db).length, events, 'unchanged holds emit nothing')
  s.finish('c1a:a')
  s.run()
  s.finish('c1a:a')
  s.run()
  assert.deepEqual(s.starts().map((e) => e.deliveryIds[0]), ['person', 'routine', 'peer'])
})

test('same agent runs four conversations in parallel; a second delivery in a busy conversation waits with lane_busy', () => {
  const s = setup()
  s.agent('a')
  s.dlv('d1', 'c1a', 'a')
  s.dlv('d2', 'c2a', 'a')
  s.dlv('d3', 'c3a', 'a')
  s.dlv('d4', 'c4a', 'a')
  assert.equal(s.run(), 4)
  assert.deepEqual(s.starts().map((e) => e.deliveryIds[0]).sort(), ['d1', 'd2', 'd3', 'd4'])
  for (const id of ['d1', 'd2', 'd3', 'd4']) assert.equal(s.get(id).state, 'starting')
  s.dlv('d1b', 'c1a', 'a')
  assert.equal(s.run(), 0)
  assert.deepEqual([s.get('d1b').state, s.get('d1b').hold_reason], ['queued', 'lane_busy'])
})

test('waiting person messages in one lane go together; stopped holds stay out', () => {
  const s = setup()
  s.agent('a')
  s.dlv('busy', 'c1a', 'a', { state: 'starting' })
  s.dlv('m1', 'c1a', 'a')
  s.dlv('m2', 'c1a', 'a')
  s.dlv('rt', 'c1a', 'a', { sender_kind: 'routine' })
  s.run()
  s.finish('c1a:a')
  s.dlv('stop', 'c2a', 'a', { hold_reason: 'stopped' })
  s.run()
  assert.deepEqual(s.starts()[0].deliveryIds, ['m1', 'm2'])
  assert.deepEqual([s.get('rt').state, s.get('stop').state, s.get('stop').hold_reason], ['queued', 'queued', 'stopped'])
})

test('rests: fallback off by default holds on primary; fallback on switches in order', () => {
  const s = setup()
  s.agent('a', { provider: 'codex', model: 'gpt', fallbacks: [{ provider: 'claude', model: 'sonnet' }] })
  s.rest({ provider: 'codex', model: '', until: s.t0 + 60_000 })
  s.dlv('d0', 'c1a', 'a')
  // Default (autoFallback off): keeps primary and holds until its rest ends.
  assert.equal(s.run(), 0)
  assert.deepEqual([s.get('d0').hold_reason, s.get('d0').hold_until], ['rest', s.t0 + 60_000])
  s.db.prepare(`UPDATE deliveries SET state = 'cancelled' WHERE id = 'd0'`).run()
  // Opt-in (autoFallback on): falls back to claude/sonnet.
  s.dlv('d', 'c2a', 'a')
  s.run({ autoFallback: true })
  assert.deepEqual(s.starts()[0], { deliveryIds: ['d'], provider: 'claude', model: 'sonnet' })
  s.finish('c2a:a')

  s.rest({ provider: 'claude', model: 'sonnet', until: s.t0 + 120_000 })
  s.dlv('w', 'c2a', 'a')
  s.run({ autoFallback: true })
  assert.deepEqual([s.get('w').hold_reason, s.get('w').hold_until], ['rest', s.t0 + 60_000])
  s.clock.advance(59_000)
  assert.equal(s.run({ autoFallback: true }), 0)
  s.clock.advance(1_001)
  assert.equal(s.run({ autoFallback: true }), 1)
  assert.equal(s.starts()[1].provider, 'codex')
  assert.equal(s.get('w').hold_reason, null)
})

test('pickTarget: tried targets come back only after every rest is over', () => {
  const now = 1_000
  const c = [{ provider: 'codex' as const, model: 'gpt' }, { provider: 'claude' as const, model: null }]
  const r = (provider: Rest['provider'], model: string, until: number, account_id = ''): Rest =>
    ({ provider, account_id, model, until, reason: 'limit', strikes: 1, detail: '', at: 0 })
  assert.deepEqual(pickTarget(c, ['codex/gpt'], [], now), { target: c[1] })
  assert.deepEqual(pickTarget(c, ['codex/gpt'], [r('claude', '', 5_000)], now), { wait: 5_000 })
  assert.deepEqual(pickTarget(c, ['codex/gpt', 'claude/'], [r('claude', '', 500)], now), { target: c[0] })
  assert.deepEqual(pickTarget(c, [], [r('codex', 'other', 5_000)], now), { target: c[0] }, 'another model resting does not block')
  assert.equal(pickTarget([], [], [], now), null)
  assert.equal(turnKind({ kind: 'message', attempt: 0, tried: '["codex/"]' }), 'fallback')
  assert.equal(turnKind({ kind: 'message', attempt: 1, tried: '[]' }), 'retry')
})

test('a pinned continuation respects rests and is superseded by a later turn in its lane', () => {
  const s = setup()
  s.agent('a')
  s.db.prepare(`INSERT INTO sessions (id, conversation_id, agent_id, provider, model, system_prompt, instructions_seen, created_at)
    VALUES ('s1', 'c1a', 'a', 'claude', 'haiku', '', '', ?)`).run(s.t0)
  const turn = (id: string, dlvId: string) => s.db.prepare(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id,
    provider, kind, level, state, failure, created_at, ended_at) VALUES (?, ?, 'c1a:a', 'a', 'c1a', 's1', 'claude', 'normal', 'ask', 'interrupted', NULL, ?, ?)`)
    .run(id, dlvId, s.t0, s.t0)
  s.dlv('cut', 'c1a', 'a', { state: 'interrupted', reason: 'cut', turn_id: 't1' })
  turn('t1', 'cut')
  s.dlv('cont', 'c1a', 'a', { kind: 'continue', sender_kind: 'system', front: 1, parent_id: 'cut', pin_session: 's1' })
  s.rest({ provider: 'claude', model: 'haiku', reason: 'rate', until: s.t0 + 60_000 })
  s.run()
  assert.deepEqual([s.get('cont').hold_reason, s.get('cont').hold_until], ['rest', s.t0 + 60_000])
  s.dlv('other', 'c2a', 'a')
  s.dlv('later', 'c1a', 'a', { state: 'done', turn_id: 't2' })
  turn('t2', 'later')
  s.clock.advance(60_001)
  s.run()
  assert.deepEqual([s.get('cont').state, s.get('cont').reason], ['cancelled', 'superseded'])
})

test('back on the primary after a fallback shows a notice; an idle pump commits nothing', () => {
  const s = setup()
  s.agent('a', { provider: 'codex', model: 'gpt', fallbacks: [{ provider: 'claude', model: 'sonnet' }] })
  s.db.prepare(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at)
    VALUES ('s1', 'c1a', 'a', 'claude', '', '', ?)`).run(s.t0)
  s.dlv('old', 'c1a', 'a', { state: 'done', turn_id: 't1' })
  s.db.prepare(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, model, kind, level, state,
    created_at, ended_at) VALUES ('t1', 'old', 'c1a:a', 'a', 'c1a', 's1', 'claude', 'sonnet', 'fallback', 'ask', 'completed', ?, ?)`).run(s.t0, s.t0)
  s.dlv('n', 'c1a', 'a')
  s.run({ autoFallback: true })
  const notices = () => (s.db.prepare(`SELECT meta FROM messages WHERE kind = 'notice'`).all() as { meta: string }[]).map((m) => JSON.parse(m.meta))
  assert.deepEqual(notices(), [{ code: 'back', params: { provider: 'codex', model: 'gpt' } }])
  // Nothing left to change: no transaction, so commit listeners (and a pump wired to them) stay quiet.
  let commits = 0
  onCommit(s.db, () => commits++)
  s.run()
  assert.equal(commits, 0)
})

test('pump uses send-time team target and gives conversation selection priority over it', () => {
  const s = setup()
  s.agent('a', { provider: 'claude', model: 'sonnet' })
  s.db.prepare(`UPDATE conversations SET model = 'haiku' WHERE id = 'c2a'`).run()
  // Team target captured at send time (source: 'team')
  s.dlv('d-team', 'c1a', 'a', { target: JSON.stringify({ provider: 'claude', model: 'opus', accountId: null, source: 'team' }) })
  // Conversation selection ('haiku') wins over send-time team target ('opus')
  s.dlv('d-conv', 'c2a', 'a', { target: JSON.stringify({ provider: 'claude', model: 'opus', accountId: null, source: 'team' }) })
  s.run()
  s.finish('c1a:a')
  s.run()
  assert.deepEqual(s.starts().map((e) => [e.deliveryIds[0], e.model]), [
    ['d-team', 'opus'],
    ['d-conv', 'haiku'],
  ])
})

test('scheduler pump skips disabled providers and disabled fallbacks during routing', () => {
  const s = setup()
  s.agent('a', {
    provider: 'codex',
    model: 'gpt',
    fallbacks: [{ provider: 'claude', model: 'sonnet' }, { provider: 'gemini', model: 'pro' }],
  })
  s.db.prepare(`INSERT INTO login_prefs (login, enabled) VALUES ('default:codex', 0), ('default:claude', 0)`).run()
  s.dlv('d1', 'c1a', 'a')
  assert.equal(s.run(), 1)
  assert.deepEqual(s.starts().map((e) => [e.deliveryIds[0], e.provider, e.model]), [['d1', 'gemini', 'pro']])
})

test('rests are per provider + account: resting one Codex account does not block default login or another account', () => {
  const s = setup()
  s.db.prepare(`INSERT INTO accounts (id, provider, label, created_at) VALUES ('acc-1', 'codex', 'One', ?), ('acc-2', 'codex', 'Two', ?)`).run(s.t0, s.t0)
  s.agent('a-default', { provider: 'codex', model: 'gpt' })
  s.agent('a-acc1', { provider: 'codex', model: 'gpt' })
  s.agent('a-acc2', { provider: 'codex', model: 'gpt' })
  s.db.prepare(`UPDATE agents SET account_id = 'acc-1' WHERE id = 'a-acc1'`).run()
  s.db.prepare(`UPDATE agents SET account_id = 'acc-2' WHERE id = 'a-acc2'`).run()

  // Only acc-1 is resting.
  s.rest({ provider: 'codex', account_id: 'acc-1', model: '', reason: 'limit', until: s.t0 + 60_000 })
  s.dlv('d-def', 'c1a-default', 'a-default')
  s.dlv('d-acc1', 'c1a-acc1', 'a-acc1')
  s.dlv('d-acc2', 'c1a-acc2', 'a-acc2')

  assert.equal(s.run(), 2)
  assert.deepEqual(s.starts().map((e) => e.deliveryIds[0]).sort(), ['d-acc2', 'd-def'])
  assert.deepEqual([s.get('d-acc1').hold_reason, s.get('d-acc1').hold_until], ['rest', s.t0 + 60_000])
})

test('bot conversation provider+model override keeps agent_id on the bot and runs on chosen provider/model', () => {
  const s = setup()
  s.agent('bot-atlas', { provider: 'claude', model: 'sonnet' })
  s.db.prepare(`UPDATE agents SET persona = '{"template":"coder","avatar":{"shape":1,"color":2}}' WHERE id = 'bot-atlas'`).run()
  s.dlv('d1', 'c1bot-atlas', 'bot-atlas')
  // Override provider and model on the conversation without changing agent_id.
  s.db.prepare(`UPDATE conversations SET provider = 'codex', model = 'gpt-5.4' WHERE id = 'c1bot-atlas'`).run()

  assert.equal(s.run(), 1)
  const conv = s.db.prepare('SELECT agent_id, provider, model FROM conversations WHERE id = ?').get('c1bot-atlas') as { agent_id: string; provider: string | null; model: string | null }
  assert.equal(conv.agent_id, 'bot-atlas')
  assert.deepEqual(s.starts().map((e) => [e.deliveryIds[0], e.provider, e.model]), [['d1', 'codex', 'gpt-5.4']])
})
