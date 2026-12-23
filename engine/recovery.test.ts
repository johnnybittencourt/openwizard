import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { listBackups } from './backup.js'
import { openMemory } from './brain/memory.js'
import { fixedClock } from './clock.js'
import { onCommit, openDb, readEvents, tx, type Db } from './db.js'
import { checkInvariants } from './invariants.js'
import { armFailpoint, Crash, DEFAULT_SETTINGS, type Caps, type Delivery, type Message, type Settings, type Turn } from './model.js'
import { acquireLease, cutNote, LeaseHeld, onLost, recover, type LostCtx } from './recovery.js'
import { accepted, chat, run, tempDir } from './testkit.js'

const START = Date.UTC(2026, 0, 1)
const CAPS: Caps = { verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true, compact: 'native',
  usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: ['model', 'level', 'effort'] }
const open: { dir: string; db: Db }[] = []
afterEach(() => {
  for (const o of open.splice(0)) o.db.close(), fs.rmSync(o.dir, { recursive: true, force: true })
})

function setup(o: { resume?: boolean; settings?: Partial<Settings> } = {}) {
  const dir = tempDir()
  const db = openDb(path.join(dir, 'engine.db'))
  open.push({ dir, db })
  const clock = fixedClock(START)
  db.exec(`INSERT INTO agents (id, name, provider, model, created_at) VALUES ('a1', 'A', 'claude', 'sonnet', ${START});
    INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES ('c1', 'a1', '.', ${START});
    INSERT INTO sessions (id, conversation_id, agent_id, provider, provider_session_id, started, system_prompt, instructions_seen, seen_n, created_at)
      VALUES ('s1', 'c1', 'a1', 'claude', 'u1', 1, '', '', 5, ${START});`)
  const ctx: LostCtx = { clock, settings: { ...DEFAULT_SETTINGS, ...o.settings }, caps: () => ({ ...CAPS, resume: o.resume ?? true }) }
  let k = 0
  /** One person message, its delivery and a turn on session s1 (active unless `final`). */
  const turn = (t: { acked?: boolean; sent?: boolean; kind?: string; attempt?: number; stop?: boolean; outward?: boolean
    tools?: string; final?: boolean; at?: number } = {}) => {
    const i = ++k
    const at = t.at ?? clock.now()
    const acked = t.acked ?? true
    const state = t.final ? 'completed' : acked ? 'running' : 'starting'
    db.prepare(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES (?, 'c1', 'person', ?, ?)`).run(`m${i}`, `oi ${i}`, at)
    db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, turn_id, attempt, created_at, updated_at)
      VALUES (?, ?, 'c1', 'a1', 'c1:a1', 'person', ?, ?, ?, ?, ?, ?)`).run(`d${i}`, `m${i}`, `d${i}`, t.final ? 'done' : acked ? 'running' : 'starting', `t${i}`, t.attempt ?? 0, at, at)
    db.prepare(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, acted, acted_outward,
      open_tools, stop_requested_at, written_at, acked_at, created_at, ended_at) VALUES (?, ?, 'c1:a1', 'a1', 'c1', 's1', 'claude', ?, 'ask', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(`t${i}`, `d${i}`, t.kind ?? 'normal', state, t.outward ? 1 : 0, t.outward ? 1 : 0, t.tools ?? '[]', t.stop ? at : null, at,
        acked ? at : null, at, t.final ? at : null)
    if (t.sent ?? true) db.prepare(`INSERT INTO sends (delivery_id, session_id, turn_id, at) VALUES (?, 's1', ?, ?)`).run(`d${i}`, `t${i}`, at)
    return { d: `d${i}`, t: `t${i}` }
  }
  const lost = (t: string, why: Parameters<typeof onLost>[2] = 'boot', tail = '') => tx(db, () => onLost(db, t, why, ctx, tail))
  const dl = (id: string) => db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id) as Delivery
  const tn = (id: string) => db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as Turn
  const notices = () => (db.prepare(`SELECT * FROM messages WHERE kind = 'notice' ORDER BY n`).all() as Message[]).map((m) => JSON.parse(m.meta))
  const continues = () => db.prepare(`SELECT * FROM deliveries WHERE kind = 'continue'`).all() as Delivery[]
  return { db, clock, ctx, turn, lost, dl, tn, notices, continues }
}
const healthy = (db: Db) => assert.deepEqual(checkInvariants(db, new Set()), [])

test('onLost: never sent goes back to the front of the queue and keeps seen_n', () => {
  const s = setup()
  const { d, t } = s.turn({ acked: false, sent: false })
  assert.equal(s.lost(t).neverSent, 1)
  assert.deepEqual([s.dl(d).state, s.dl(d).front, s.dl(d).turn_id], ['queued', 1, null])
  assert.deepEqual([s.tn(t).state, s.tn(t).end_reason], ['interrupted', 'never_sent'])
  assert.equal((s.db.prepare(`SELECT seen_n FROM sessions WHERE id = 's1'`).get() as { seen_n: number }).seen_n, 5)
  healthy(s.db)
})

test('onLost: sent but never confirmed is uncertain, never resent', () => {
  const s = setup()
  const { d, t } = s.turn({ acked: false })
  assert.equal(s.lost(t).uncertain, 1)
  assert.deepEqual([s.dl(d).state, s.dl(d).reason], ['interrupted', 'uncertain'])
  assert.deepEqual(s.notices(), [{ code: 'uncertain', params: { deliveryId: d } }])
  assert.equal(s.continues().length, 0)
  healthy(s.db)
})

test('onLost: a confirmed cut continues in the same session, visibly', () => {
  const s = setup()
  const { d, t } = s.turn({ tools: JSON.stringify([{ id: 'x', name: 'Bash', summary: 'npm test' }]) })
  const target = '{"provider":"codex","model":null,"accountId":null,"source":"team"}'
  s.db.prepare('UPDATE deliveries SET target = ? WHERE id = ?').run(target, d)
  assert.equal(s.lost(t).continued, 1)
  assert.equal(s.continues()[0]!.target, target, 'on the same AI')
  assert.deepEqual([s.tn(t).state, s.tn(t).end_reason, s.dl(d).state, s.dl(d).reason], ['interrupted', 'cut', 'interrupted', 'cut'])
  const [c] = s.continues()
  assert.deepEqual([c?.sender_kind, c?.front, c?.pin_session, c?.parent_id, c?.root_id, c?.state], ['system', 1, 's1', d, d, 'queued'])
  const m = s.db.prepare('SELECT * FROM messages WHERE id = ?').get(c!.message_id) as Message
  assert.equal(m.kind, 'continue')
  assert.equal(m.text, 'Continue de onde parou.\nCortado enquanto rodava: Bash npm test')
  healthy(s.db)
  // In the app's language.
  const en = setup({ settings: { lang: 'en' } })
  en.lost(en.turn().t)
  assert.equal((en.db.prepare(`SELECT text FROM messages WHERE kind = 'continue'`).get() as Message).text, 'Continue where you left off.')
})

test('onLost: at most 3 continuations per lane in 5 minutes', () => {
  const s = setup()
  for (let i = 0; i < 3; i++) s.turn({ kind: 'continue', final: true })
  const { d, t } = s.turn()
  s.lost(t)
  assert.equal(s.dl(d).reason, 'continue_limit')
  assert.deepEqual(s.notices(), [{ code: 'continue_limit', params: { n: 3, min: 5 } }])
  assert.equal(s.continues().length, 0)
  s.clock.advance(300_001)
  const b = s.turn()
  assert.equal(s.lost(b.t).continued, 1)
})

test('onLost: a queued message carries the cut note instead of a continuation', () => {
  const s = setup()
  const { t } = s.turn()
  s.db.exec(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('mq', 'c1', 'person', 'next', ${START});
    INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, created_at, updated_at)
      VALUES ('dq', 'mq', 'c1', 'a1', 'c1:a1', 'person', 'dq', ${START}, ${START});`)
  s.lost(t)
  assert.equal(s.continues().length, 0)
  assert.equal(s.dl('dq').note, 'Sua resposta anterior foi cortada no meio.')
})

test('onLost: stop, archive, pending question and the setting each end without continuing', () => {
  const stop = setup()
  const a = stop.turn({ stop: true })
  stop.lost(a.t)
  assert.equal(stop.dl(a.d).reason, 'stopped')

  const arch = setup()
  const b = arch.turn()
  arch.db.exec(`UPDATE conversations SET archived_at = ${START}`)
  arch.lost(b.t)
  assert.equal(arch.dl(b.d).reason, 'closed')

  const ask = setup()
  const c = ask.turn()
  ask.db.exec(`INSERT INTO attention (id, turn_id, conversation_id, kind, provider_request_id, summary, level, expires_at, created_at)
    VALUES ('q1', '${c.t}', 'c1', 'approval', 'r1', 'Bash', 'ask', ${START + 600_000}, ${START})`)
  ask.lost(c.t)
  assert.deepEqual([ask.dl(c.d).reason, ask.notices()[0]?.code], ['cut', 'cut_attention'])
  assert.deepEqual({ ...ask.db.prepare(`SELECT state, decision FROM attention`).get() }, { state: 'expired', decision: 'deny' })

  const off = setup({ settings: { continueCutTurns: false } })
  const e = off.turn()
  off.lost(e.t)
  assert.deepEqual([off.dl(e.d).reason, off.notices()[0]?.code, off.continues().length], ['cut', 'cut_off', 0])
  for (const x of [stop, arch, ask, off]) healthy(x.db)
})

test('onLost: without a resumable session, repeat once and never after acting outward', () => {
  const s = setup({ resume: false })
  const a = s.turn()
  assert.equal(s.lost(a.t).repeated, 1)
  assert.deepEqual([s.dl(a.d).state, s.dl(a.d).attempt, s.dl(a.d).front, s.dl(a.d).turn_id], ['queued', 1, 1, null])
  assert.deepEqual({ ...s.db.prepare(`SELECT state, retired_reason FROM sessions`).get() }, { state: 'retired', retired_reason: 'stateless_repeat' })

  const r = setup({ resume: false })
  const b = r.turn({ attempt: 1 })
  r.lost(b.t)
  assert.deepEqual([r.dl(b.d).reason, r.notices()[0]?.code], ['retry_spent', 'retry_spent'])

  const o = setup({ resume: false })
  const c = o.turn({ outward: true })
  o.lost(c.t)
  assert.deepEqual([o.dl(c.d).reason, o.notices()[0]?.code], ['acted', 'acted'])
})

test('onLost while running: exit is crashed (stderr redacted), kill is interrupted', () => {
  const s = setup()
  const a = s.turn()
  s.lost(a.t, 'exit', 'boom sk-canary-0123456789abcdefABCDEF')
  assert.deepEqual([s.tn(a.t).state, s.tn(a.t).end_reason], ['failed', 'lost'])
  const f = JSON.parse(s.tn(a.t).failure!)
  assert.equal(f.class, 'crashed')
  assert.ok(!f.message.includes('canary'))
  assert.equal(s.continues().length, 1) // an acted turn continues in its own session

  const k = setup()
  const b = k.turn()
  k.lost(b.t, 'killed')
  assert.deepEqual([k.tn(b.t).state, k.tn(b.t).end_reason], ['interrupted', 'killed'])
})

test('cutNote caps items and length', () => {
  const tools = Array.from({ length: 12 }, (_, i) => ({ id: `${i}`, name: 'Bash', summary: 'x'.repeat(300) }))
  const lines = cutNote({ open_tools: JSON.stringify(tools) }).split('\n')
  assert.equal(lines.length, 10)
  assert.ok(lines.every((l) => l.length <= 160))
  assert.equal(cutNote({ open_tools: '[]' }), '')
})

test('recover: one transaction that leaves every non-final row owned', () => {
  const s = setup()
  const cut = s.turn()
  s.clock.advance(1)
  const { db } = s
  db.exec(`INSERT INTO messages (id, conversation_id, author, agent_id, turn_id, text, status, created_at)
      VALUES ('ma', 'c1', 'agent', 'a1', '${cut.t}', 'parcial', 'streaming', ${START});
    INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('mp', 'c1', 'person', 'p', ${START}), ('mo', 'c1', 'person', 'o', ${START});
    INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, created_at, updated_at) VALUES
      ('dp', 'mp', 'c1', 'a1', 'c1:a1', 'person', 'dp', 'starting', ${START}, ${START}),
      ('do', 'mo', 'c1', 'a1', 'c1:a1', 'person', 'do', 'starting', ${START}, ${START});
    INSERT INTO effects (kind, lane, dedupe_key, payload, state, created_at, updated_at) VALUES
      ('startTurn', 'c1:a1', NULL, '{"deliveryIds":["dp"],"provider":"claude"}', 'pending', ${START}, ${START}),
      ('startTurn', 'c1:a2', NULL, '{"deliveryIds":["zz"],"provider":"claude"}', 'running', ${START}, ${START}),
      ('interrupt', 'c1:a1', 'interrupt:${cut.t}', '{"turnId":"${cut.t}"}', 'pending', ${START}, ${START});
    INSERT INTO rests (provider, model, reason, until, at) VALUES ('claude', 'sonnet', 'provider', ${START + 1e6}, ${START}),
      ('codex', '', 'limit', ${START + 1e6}, ${START});`)
  const out = recover(db, { ...s.ctx, prevClean: false })
  assert.deepEqual(out, { neverSent: 0, uncertain: 0, cut: 1, continued: 1, repeated: 0, notResumed: 0, attentionExpired: 0,
    effectsRetired: 2, clean: false })
  assert.deepEqual(db.prepare(`SELECT kind, state FROM effects ORDER BY id`).all().map((r) => Object.values(r)),
    [['startTurn', 'pending'], ['startTurn', 'retired'], ['interrupt', 'retired']])
  assert.equal(s.dl('dp').state, 'starting') // its pending startTurn still owns it
  assert.equal(s.dl('do').state, 'queued')
  assert.equal((db.prepare(`SELECT status FROM messages WHERE id = 'ma'`).get() as Message).status, 'interrupted')
  assert.deepEqual(db.prepare(`SELECT provider FROM rests`).all().map((r) => r.provider), ['codex'])
  assert.equal(readEvents(db).at(-1)?.type, 'engine.recovered')
  healthy(db)
})

test('recover: a crash mid-way rolls everything back', async () => {
  const s = setup()
  const { t } = s.turn()
  const before = readEvents(s.db).length
  void armFailpoint('recover.mid')
  try {
    assert.throws(() => recover(s.db, { ...s.ctx, prevClean: true }), Crash)
  } finally {
    void armFailpoint(undefined)
  }
  assert.equal(s.tn(t).state, 'running')
  assert.equal(readEvents(s.db).length, before)
  recover(s.db, { ...s.ctx, prevClean: true })
  assert.equal(s.tn(t).state, 'interrupted')
})

test('lease: a second engine is refused; abandon frees memory only; stale leases are taken over', () => {
  const s = setup()
  const a = acquireLease(s.db, s.clock)
  assert.equal(a.prevClean, true)
  assert.throws(() => acquireLease(s.db, s.clock), LeaseHeld)
  a.release(false) // abandon: like a crash
  const b = acquireLease(s.db, s.clock)
  assert.equal(b.prevClean, false)
  b.release(true)
  const c = acquireLease(s.db, s.clock)
  assert.equal(c.prevClean, true)
  // another (dead or silent) process: a fresh heartbeat from a live pid holds, a stale one does not
  s.db.prepare(`UPDATE kv SET value = ? WHERE key = 'engine.lease'`).run(JSON.stringify({ runId: 'x', pid: process.ppid, heartbeatAt: s.clock.now(), clean: true }))
  assert.throws(() => acquireLease(s.db, s.clock), LeaseHeld)
  s.clock.advance(15_000)
  assert.equal(acquireLease(s.db, s.clock).prevClean, true)
})

test('lease: a heartbeat only touches its own lease and wakes nobody', () => {
  const s = setup()
  const lease = acquireLease(s.db, s.clock)
  let woken = 0
  const off = onCommit(s.db, () => woken++)
  const at = () => (JSON.parse((s.db.prepare(`SELECT value FROM kv WHERE key = 'engine.lease'`).get() as { value: string }).value) as { runId: string; heartbeatAt: number })
  s.clock.advance(6_000)
  lease.beat()
  assert.deepEqual([at().heartbeatAt, woken], [s.clock.now(), 0])
  s.db.prepare(`UPDATE kv SET value = json_set(value, '$.runId', 'outro') WHERE key = 'engine.lease'`).run()
  const theirs = at()
  s.clock.advance(6_000)
  lease.beat()
  lease.release(true)
  assert.deepEqual(at(), theirs, 'a lease taken by another engine is left alone')
  off()
})

test('an app left open: the daily backup and the memory tidy run after 30 idle minutes, whatever commits in the background', async () => {
  await run({}, async (te) => {
    await chat(te)
    const mem = openMemory(path.join(te.dir, 'data'))
    mem['db'].exec(`INSERT INTO facts (text, author_kind, created_at) VALUES ('gosta de café', 'user', 1), ('gosta de café', 'user', 1)`)
    const facts = () => (mem['db'].prepare('SELECT count(*) n FROM facts').get() as { n: number }).n
    const copies = () => listBackups(path.join(te.dir, 'backups')).map((b) => b.reason)
    const minutes = async (n: number, step = 1) => {
      for (let i = 0; i < n; i += step) {
        tx(te.engine.db, () => {}) // what a provider check or the plan usage does
        te.advance(step * 60_000)
        await te.engine.idle()
      }
    }
    await minutes(20)
    accepted(te.cmd('conversation.create', { conversationId: 'c2', agentId: 'a1', cwd: te.dir })) // somebody is here
    await minutes(29)
    assert.deepEqual([copies(), facts()], [[], 2])
    await minutes(1)
    assert.deepEqual([copies(), facts()], [['daily'], 1])
    await minutes(23 * 60, 30)
    assert.equal(copies().length, 1, 'not again within the day')
    await minutes(90, 30)
    assert.deepEqual(copies(), ['daily', 'daily'])
  })
})
