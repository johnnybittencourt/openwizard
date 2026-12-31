import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, test } from 'node:test'
import { format } from '../shared/i18n/index.js'
import { copyAttachmentFile, download, ownAttachments, sentAttachments, sweepUnsent } from './attachments.js'
import { createBackup, listBackups, pendingRestore, stageRestore } from './backup.js'
import { openMemory } from './brain/memory.js'
import { fixedClock } from './clock.js'
import { onCommit, openDb, readEvents, SCHEMA_VERSION, tx, type Db } from './db.js'
import { openEngine } from './engine.js'
import { checkInvariants } from './invariants.js'
import { armFailpoint, Crash, DEFAULT_SETTINGS, type Caps, MAX, MS, type ProviderEvent, type Attachment, type Delivery, type Message, type Settings, type Turn } from './model.js'
import { acquireLease, cutNote, LeaseHeld, onLost, recover, type LostCtx } from './recovery.js'
import { accepted, CAPS as TEST_CAPS, chat, engineProcess, openTestEngine, row, rows, run, scripted, tempDir, type TestEngine } from './testkit.js'
import pkg from '../package.json' with { type: 'json' }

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

test('an app left open: the daily backup runs after 2 idle minutes and the memory tidy after 30, whatever commits in the background', async () => {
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
    await minutes(1)
    accepted(te.cmd('conversation.create', { conversationId: 'c2', agentId: 'a1', cwd: te.dir })) // somebody is here
    await minutes(1)
    assert.deepEqual([copies(), facts()], [[], 2])
    await minutes(1)
    assert.deepEqual([copies(), facts()], [['daily'], 2])
    accepted(te.cmd('conversation.create', { conversationId: 'c3', agentId: 'a1', cwd: te.dir }))
    await minutes(29)
    assert.deepEqual([copies(), facts()], [['daily'], 2], 'one a day')
    await minutes(1)
    assert.deepEqual([copies(), facts()], [['daily'], 1])
    await minutes(23 * 60, 30)
    assert.equal(copies().length, 1, 'not again within the day')
    await minutes(90, 30)
    assert.deepEqual(copies(), ['daily', 'daily'])
  })
})

test('an app left open: old text chunks leave the events; every message, every other event and the newest ones stay', async () => {
  await run({}, async (te) => {
    await chat(te)
    const db = te.engine.db
    const add = db.prepare('INSERT INTO events (stream, type, at, data) VALUES (?, ?, 0, ?)')
    tx(db, () => {
      for (let i = 0; i < 14_500; i++) add.run('conv:c1', i % 10 ? 'message.delta' : 'turn.slow', JSON.stringify({ id: 'm', rev: i, append: 'x' }))
    })
    const rest = () => db.prepare(`SELECT * FROM events WHERE type <> 'message.delta' ORDER BY seq`).all().map((r) => ({ ...r }))
    const messages = () => db.prepare('SELECT * FROM messages ORDER BY n').all().map((r) => ({ ...r }))
    const deltas = (sql = '') => (db.prepare(`SELECT count(*) n FROM events WHERE type = 'message.delta' ${sql}`).get() as { n: number }).n
    const [top, others, said, old] = [readEvents(db).at(-1)!.seq, rest(), messages(), deltas()]
    const recent = deltas(`AND seq > ${top - MAX.sseBacklog}`)
    te.advance(29 * 60_000)
    await te.engine.idle() // the daily copy, which goes first
    assert.equal(deltas(), old, 'not while the person may be here')
    te.advance(60_000)
    assert.ok(deltas() > recent, 'a batch at a time, never the whole at once')
    await te.engine.idle()
    assert.deepEqual([deltas(), deltas(`AND seq > ${top - MAX.sseBacklog}`)], [recent, recent])
    assert.deepEqual(rest().slice(0, others.length), others)
    assert.deepEqual(messages(), said)
  })
})

test('a routine that cannot be saved (disk full) ends neither the engine nor the others due with it', async () => {
  await run({}, async (te) => {
    await chat(te)
    for (const id of ['r1', 'r2']) accepted(te.cmd('routine.create', { routineId: id, name: id, agentId: 'a1', schedule: '0 9 * * *',
      steps: [{ id: 's1', kind: 'approval', question: 'Posso?' }, { id: 's2', kind: 'agent', prompt: 'Vai' }] }))
    te.engine.db.exec(`CREATE TEMP TRIGGER full BEFORE INSERT ON main.routine_runs WHEN NEW.routine_id = 'r1' BEGIN SELECT RAISE(ABORT, 'full'); END;
      UPDATE routines SET next_at = 1`)
    te.tick()
    assert.deepEqual(te.engine.db.prepare('SELECT routine_id id FROM routine_runs').all().map((r) => r.id), ['r2'])
  })
})

/** A copy of the engine's data waiting to be restored at the next start. */
async function staged(te: { dir: string }) {
  const data = path.join(te.dir, 'data'), root = path.join(te.dir, 'backups')
  const b = await createBackup({ src: { data, brain: path.join(te.dir, 'brain') }, root, appVersion: pkg.version, reason: 'manual', now: new Date(2020, 0, 1), keep: 7 })
  stageRestore(data, root, b.name)
  return { data, root, name: b.name }
}

test('a second engine on the same data folder puts nothing in place, neither a restore nor a whole copy over a damaged database', async () => {
  await run({}, async (te) => {
    await chat(te)
    const { data, root, name } = await staged(te)
    fs.mkdirSync(path.join(data, 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(data, 'attachments', 'novo.txt'), 'x')
    const second = () => openEngine({ dataDir: data, chatsDir: path.join(te.dir, 'chats'), clock: te.clock, bins: {} })
    const same = () => {
      assert.equal(pendingRestore(data), name, 'still waiting for its turn')
      assert.deepEqual([listBackups(root).length, fs.readdirSync(data).filter((f) => /\.(damaged|restore)-/.test(f))], [1, []])
      assert.ok(fs.existsSync(path.join(data, 'attachments', 'novo.txt')))
    }
    await assert.rejects(second(), LeaseHeld)
    same()
    // The header is gone while the first one works: nothing can be read of it, and still nobody else repairs it.
    const file = path.join(data, 'engine.db')
    const h = fs.openSync(file, 'r+')
    const head = Buffer.alloc(100)
    fs.readSync(h, head, 0, 100, 0)
    fs.writeSync(h, Buffer.alloc(100, 7), 0, 100, 0)
    await assert.rejects(second(), LeaseHeld)
    same()
    fs.writeSync(h, head, 0, 100, 0)
    fs.closeSync(h)
    // An engine of an older version holds only the lease inside the database.
    await te.engine.close()
    let db = new DatabaseSync(file)
    const lease = (heartbeatAt: number) => db.prepare("UPDATE kv SET value = ? WHERE key = 'engine.lease'").run(JSON.stringify({ runId: 'x', pid: process.ppid, heartbeatAt, clean: false }))
    lease(te.clock.now())
    await assert.rejects(second(), LeaseHeld)
    same()
    // Its lease cannot be read while it holds the database for itself: that is somebody at work, not a free folder.
    db.close()
    db = new DatabaseSync(file)
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE')
    const error = await second().then((e) => e.close(), (e) => e)
    db.close()
    assert.ok(error instanceof LeaseHeld, String(error))
    db = new DatabaseSync(file)
    same()
    lease(te.clock.now() - 60_000) // it died: the restore goes on
    db.close()
    await te.restart()
    assert.equal(pendingRestore(data), undefined)
  })
})

test('an engine killed a moment ago leaves nothing that stops the next one from restoring', async () => {
  const ep = engineProcess()
  try {
    await ep.start()
    const root = path.join(ep.dir, 'copias')
    const b = await createBackup({ src: { data: ep.data, brain: path.join(ep.data, 'brain') }, root, appVersion: pkg.version, reason: 'manual', now: new Date(2020, 0, 1), keep: 7 })
    stageRestore(ep.data, root, b.name)
    await ep.hardKill()
    await ep.start()
    assert.equal(pendingRestore(ep.data), undefined)
    assert.deepEqual(listBackups(root).map((x) => x.reason), ['before-restore', 'manual'])
  } finally {
    await ep.cleanup()
  }
})

test('a copy restored on another computer: attachments and the folders of chats without a project are this one\'s, and nothing of the old place is touched', async () => {
  const codex = scripted(TEST_CAPS, { send: (s) => void setImmediate(() => { s.emit({ t: 'ack' }); s.emit({ t: 'end', outcome: 'completed' }) }) })
  await run({ adapters: { codex: codex.adapter } }, async (old) => {
    accepted(old.cmd('agent.create', { agentId: 'a1', name: 'a1', provider: 'codex', model: 'm' }))
    for (const id of ['c1', 'c2']) accepted(old.cmd('conversation.create', { conversationId: id, agentId: 'a1' }))
    accepted(old.cmd('conversation.create', { conversationId: 'fora', agentId: 'a1', cwd: path.join(old.dir, 'work') })) // a folder the person chose
    const db = old.engine.db
    const file = (id: string, dir: string, message: string | null, at: number, name = 'nota.txt') => {
      const p = path.join(old.dir, 'data', 'attachments', 'c1', dir, name)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, 'x')
      db.prepare('INSERT INTO attachments (id, conversation_id, message_id, name, mime, size, sha256, path, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)').run(id, 'c1', message, name, 'text/plain', 'h', p, at)
      return p
    }
    accepted(old.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' }))
    await old.idle()
    file('f1', 'f1', 'm1', old.clock.now())
    file('f1-again', 'f1', 'm1', old.clock.now()) // sent again: its own row, the first one's folder
    const never = file('f2', 'f2', null, old.clock.now() - 30 * 86_400_000) // never sent: the start deletes it
    // Written on Windows, whatever this computer is.
    db.prepare("UPDATE attachments SET path = 'C:\\Users\\usuario\\data\\attachments\\c1\\f1\\nota.txt' WHERE id = 'f1-again'").run()
    accepted(old.cmd('conversation.fork', { conversationId: 'c1', messageId: 'm1', newConversationId: 'c3' })) // works in c1's folder
    const { root, name } = await staged(old)

    await run({ adapters: { codex: codex.adapter } }, async (te) => {
      await te.engine.close()
      stageRestore(path.join(te.dir, 'data'), root, name)
      te.clock.advance(60_000) // the lease in the copy is of an engine still open in this process
      await te.restart()
      const data = path.join(te.dir, 'data')
      const q = (sql: string) => te.engine.db.prepare(sql).all().map((r) => Object.values(r))
      const at = path.join(data, 'attachments', 'c1', 'f1', 'nota.txt')
      assert.deepEqual(q("SELECT id, path FROM attachments WHERE conversation_id = 'c1' ORDER BY id"), [['f1', at], ['f1-again', at]])
      assert.deepEqual(sentAttachments(te.engine.db, 'c1').map((a) => a.missing ?? false), [false, false])
      assert.ok(fs.existsSync(never), 'the other data folder is not ours to clean')
      assert.deepEqual(q('SELECT id, cwd FROM conversations ORDER BY id'), [['c1', path.join(te.dir, 'chats', 'c1')], ['c2', path.join(te.dir, 'chats', 'c2')],
        ['c3', path.join(te.dir, 'chats', 'c1')], ['fora', path.join(old.dir, 'work')]])
      assert.deepEqual(q("SELECT state FROM sessions WHERE conversation_id = 'c1'"), [['retired']])
      accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'e agora?' }))
      await te.idle()
      assert.deepEqual(q("SELECT t.state FROM turns t JOIN deliveries d ON d.turn_id = t.id WHERE d.message_id = 'm2'"), [['completed']])
    })
  })
})

test('attachments: a row that points outside the app\'s own folder, by its text or through a link, is never read, copied or cleaned; ours all open', () => {
  const { db, clock } = setup()
  const home = path.dirname(db.location()!)
  const root = path.join(home, 'attachments')
  const put = (...at: string[]) => {
    const p = path.join(home, ...at)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, 'x')
    return p
  }
  db.exec(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m1', 'c1', 'person', 'oi', 1)`)
  const add = (id: string, p: string, message: string | null = 'm1') => db.prepare(`INSERT INTO attachments (id, conversation_id, message_id, name, mime, size, sha256, path, created_at)
    VALUES (?, 'c1', ?, 'a.txt', 'text/plain', 1, 'h', ?, 1)`).run(id, message, p)
  const secret = put('fora', 'k1', 'a.txt'), key = put('.ssh', 'a.txt')
  const sent = put('attachments', 'c1', 'f1', 'a.txt')
  fs.symlinkSync(path.join(home, 'fora'), path.join(root, 'ligada'), 'junction')
  fs.symlinkSync(path.join(home, 'fora', 'k1'), path.join(root, 'c1', 'ligada'), 'junction')
  add('ours', sent)
  add('flat', put('attachments', 'c1', 'solto.txt')) // no folder of its own: it still opens
  add('up', `${root}${path.sep}..${path.sep}.ssh${path.sep}a.txt`)
  add('far', key)
  add('link', path.join(root, 'ligada', 'k1', 'a.txt'))
  add('link2', path.join(root, 'c1', 'ligada', 'a.txt'))
  add('dir', path.dirname(sent))
  ownAttachments(db)
  const all = () => db.prepare('SELECT * FROM attachments ORDER BY rowid').all() as Attachment[]
  const status = (id: string) => {
    let s = 0
    download(db, { method: 'HEAD', headers: {} } as never, { writeHead: (n: number) => (s = n), setHeader() {}, end() {} } as never, id)
    return s
  }
  assert.deepEqual(all().map((a) => [a.id, status(a.id)]), [['ours', 200], ['flat', 200], ['up', 404], ['far', 404], ['link', 404], ['link2', 404], ['dir', 404]])
  assert.deepEqual(sentAttachments(db, 'c1').filter((a) => !a.missing).map((a) => a.id).sort(), ['flat', 'ours'])
  assert.deepEqual(all().filter((a) => fs.existsSync(copyAttachmentFile(db, a, 'c2', 'm2')!.path)).map((a) => a.id), ['ours', 'flat'])
  // Never sent, and old: its own folder goes, never the one of a whole chat, of another row's name for it, or outside.
  db.exec('DELETE FROM attachments')
  add('dot', `/outra/attachments/c1/f1/.`, null)
  add('dot-here', `${root}${path.sep}c1${path.sep}f1${path.sep}.`, null)
  add('flat', path.join(root, 'c1', 'solto.txt'), null)
  add('link', path.join(root, 'ligada', 'k1', 'a.txt'), null)
  add('link2', path.join(root, 'c1', 'ligada', 'a.txt'), null)
  add('up', `${root}${path.sep}..${path.sep}.ssh${path.sep}a.txt`, null)
  add('old', put('attachments', 'c1', 'f2', 'a.txt'), null)
  ownAttachments(db)
  tx(db, () => assert.equal(sweepUnsent(db, clock.now()), 7))
  assert.deepEqual([secret, key, sent].map((f) => fs.existsSync(f)), [true, true, true])
  assert.equal(fs.existsSync(path.join(root, 'c1', 'f2')), false)
})

test('a damaged database: the app opens with the newest whole copy and keeps the damaged file; a newer schema is not damage', async () => {
  await run({}, async (te) => {
    await chat(te)
    const data = path.join(te.dir, 'data')
    const file = path.join(data, 'engine.db')
    const src = { data, brain: path.join(te.dir, 'brain') }
    const copy = (day: number) => createBackup({ src, root: path.join(te.dir, 'backups'), appVersion: pkg.version, reason: 'manual', now: new Date(2020, 0, day), keep: 7 })
    const good = await copy(1)
    const bad = await copy(2)
    const wreck = (f: string) => {
      const h = fs.openSync(f, 'r+')
      fs.writeSync(h, Buffer.alloc(100, 7), 0, 100, 0)
      fs.closeSync(h)
    }
    wreck(path.join(te.dir, 'backups', bad.name, 'data', 'engine.db'))
    fs.mkdirSync(path.join(data, 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(data, 'attachments', 'novo.txt'), 'x')
    const damaged = () => fs.readdirSync(data).filter((f) => f.startsWith('engine.db.'))
    accepted(te.cmd('conversation.create', { conversationId: 'c2', agentId: 'a1', cwd: te.dir })) // after the copies
    await te.engine.close()
    wreck(file)
    await te.restart()
    const chats = () => te.engine.db.prepare('SELECT id FROM conversations').all().map((r) => r.id)
    assert.deepEqual(chats(), ['c1'])
    assert.deepEqual(te.engine.state().engine.replaced, { from: good.createdAt })
    assert.equal(damaged().length, 1)
    assert.match(damaged()[0]!, /^engine\.db\.damaged-/)
    assert.ok(fs.existsSync(path.join(data, 'attachments', 'novo.txt')), 'the attachments on the disk are newer and stay')
    await te.restart()
    assert.equal(te.engine.state().engine.replaced, undefined, 'said once')

    te.engine.db.exec('PRAGMA user_version = 9999')
    await te.engine.close()
    await assert.rejects(te.restart(), /newer than this app knows/)
    assert.equal(damaged().length, 1)
    // No copy at all: it opens empty, and the file is still there.
    const db = new DatabaseSync(file)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.close()
    wreck(file)
    fs.rmSync(path.join(te.dir, 'backups'), { recursive: true })
    te.clock.advance(1_000)
    await te.restart()
    assert.deepEqual([chats(), te.engine.state().engine.replaced, damaged().length], [[], { from: null }, 2])
  })
})

// --- whoever waits for the work hears how it ended ---

/** A real engine with one task ('sub') of c1 at work; the coordinator's own turns are never started by the script. */
async function task(fn: (te: TestEngine, a: ReturnType<typeof scripted>, told: () => string[]) => Promise<void>, o: { silent?: true; settings?: Partial<Settings> } = {}) {
  const a = scripted(TEST_CAPS, { send: (s) => void setImmediate(() => { if (!o.silent) s.emit({ t: 'ack' }) }) })
  const te = await openTestEngine({ adapters: { codex: a.adapter }, settings: o.settings ?? {} })
  try {
    await chat(te, { agent: { provider: 'codex', model: 'm' } })
    accepted(te.cmd('conversation.create', { conversationId: 'sub', agentId: 'a1', channel: JSON.stringify({ worker_of: 'c1', task: 'sub' }) }))
    accepted(te.cmd('message.send', { conversationId: 'sub', messageId: 'm-sub', text: '[Do chat "c1"]\nTASK' }))
    await te.idle()
    await fn(te, a, () => rows(te, `SELECT text FROM messages WHERE conversation_id = 'c1' AND id LIKE 'worker:%' AND deleted_batch IS NULL ORDER BY n`).map((r) => String(r.text).split('\n')[1]!))
  } finally { await te.close() }
}
const say = (key: 'worker.uncertain' | 'worker.cut' | 'worker.stopped' | 'worker.failed') => format('pt-BR', key, { title: 'sub' })

test('a task nobody can go on with is told once to its coordinator, and as what it is: uncertain or cut', async () => {
  await task(async (te, _a, told) => {
    te.advance(MS.ack + 1)
    await te.idle()
    assert.deepEqual(told(), [`${say('worker.uncertain')}.`], 'never confirmed while running')
    await te.restart()
    await te.idle()
    assert.equal(told().length, 1)
  }, { silent: true })
  await task(async (te, _a, told) => {
    await te.crash()
    await te.idle()
    assert.deepEqual(told(), [`${say('worker.uncertain')}.`], 'the app died before the confirmation')
  }, { silent: true })
  await task(async (te, a, told) => {
    a.sessions[0]!.emit({ t: 'request', id: 'q1', kind: 'approval', summary: 'rm x', detail: { tool: 'Bash', input: { command: 'rm x' } } } as ProviderEvent)
    await te.idle()
    await te.restart()
    await te.idle()
    assert.deepEqual(told(), [`${say('worker.cut')}.`], 'closed while it waited for the person')
  })
  await task(async (te, a, told) => {
    await te.restart()
    await te.idle()
    assert.deepEqual(told(), [], 'it goes on by itself')
    for (const e of [{ t: 'text', delta: 'done it' }, { t: 'end', outcome: 'completed' }] as ProviderEvent[]) a.sessions.findLast((s) => !s.closed)!.emit(e)
    await te.idle()
    assert.equal(told().length, 1)
  })
})

test('a task cut with a message held by Stop in its queue goes on by itself instead of waiting inside that message', async () => {
  await task(async (te, _a, told) => {
    accepted(te.cmd('message.send', { conversationId: 'sub', messageId: 'held', text: 'later' }))
    te.engine.db.exec(`UPDATE deliveries SET hold_reason = 'stopped' WHERE message_id = 'held'`)
    await te.restart()
    await te.idle()
    assert.equal(rows(te, `SELECT 1 FROM deliveries WHERE kind = 'continue'`).length, 1)
    assert.deepEqual(told(), [])
  })
})

test('a task stopped with its chat stays silent across a restart', async () => {
  await task(async (te, _a, told) => {
    te.engine.db.exec(`UPDATE turns SET stop_requested_at = 1, state = 'stopping', end_reason = 'quiet' WHERE conversation_id = 'sub'`)
    await te.crash()
    await te.idle()
    assert.deepEqual(told(), [])
  })
})

/** Luna (called by the person) and the bots she may ask, each a scripted CLI told apart by its model. */
async function bots(fn: (te: TestEngine, x: { of(agent: string): ReturnType<typeof scripted>['sessions'][number]; reply(agent: string, text: string): Promise<void>
  fail(agent: string): Promise<void>; heard(): string; luna(): number }) => Promise<void>, levels: Record<string, 'ask' | 'full'> = {}) {
  const a = scripted(TEST_CAPS, { send: (s) => void setImmediate(() => s.emit({ t: 'ack' })) })
  const te = await openTestEngine({ adapters: { codex: a.adapter } })
  try {
    for (const n of ['apple', 'luna', 'sol', 'bea']) accepted(te.cmd('agent.create', { agentId: n, name: n[0]!.toUpperCase() + n.slice(1), provider: 'codex',
      model: `m-${n}`, level: levels[n] ?? 'ask', ...(n !== 'apple' && { persona: JSON.stringify({ role: 'x' }) }) }))
    await chat(te, { agentId: 'apple', create: false })
    accepted(te.cmd('project.create', { projectId: 'p', name: 'S', conversationId: 'c1' }))
    accepted(te.cmd('project.team', { projectId: 'p', team: { leaderId: null, members: ['luna', 'sol', 'bea'].map((agentId) => ({ agentId })) } }))
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: '@Luna go' }))
    await te.idle()
    const of = (agent: string) => a.sessions.findLast((s) => s.spawned!.model === `m-${agent}` && !s.closed)!
    const end = async (agent: string, evs: ProviderEvent[]) => { for (const e of evs) of(agent).emit(e); await te.idle() }
    await fn(te, { of, heard: () => of('luna').sent.at(-1)!.text, reply: (n, text) => end(n, [{ t: 'text', delta: text }, { t: 'end', outcome: 'completed' }]),
      fail: (n) => end(n, [{ t: 'end', outcome: 'failed', failure: { class: 'refused', message: 'no', source: 'status' } }]),
      luna: () => rows(te, `SELECT 1 FROM deliveries WHERE agent_id = 'luna' AND sender_kind = 'agent'`).length })
  } finally { await te.close() }
}

test('the bot that asked goes on when the last one it asked fails, with who did not answer', async () => {
  await bots(async (te, x) => {
    await x.reply('luna', '@Sol A\n@Bea B')
    await x.reply('bea', 'B done')
    assert.equal(x.luna(), 0)
    await x.fail('sol')
    assert.equal(x.luna(), 1)
    assert.match(x.heard(), /B done[\s\S]*Sol/)
    await x.reply('luna', 'thanks')
    assert.equal(x.luna(), 1, 'once')
    assert.equal(rows(te, `SELECT 1 FROM deliveries WHERE state IN ('queued','running')`).length, 0)
  })
  await bots(async (_te, x) => {
    await x.reply('luna', '@Sol A')
    x.of('sol').emit({ t: 'text', delta: 'half a sen' })
    await x.fail('sol')
    assert.equal(x.luna(), 1)
    assert.ok(x.heard().includes(format('pt-BR', 'bot.noAnswer', { names: 'Sol' })), x.heard())
    assert.ok(!x.heard().includes('? respondeu'), 'nobody answered')
  })
})

test('the bot that asked goes on when the one it asked is lost at a restart, archived or taken off the queue; Stop still ends the chain', async () => {
  await bots(async (te, x) => {
    await x.reply('luna', '@Sol A')
    x.of('sol').emit({ t: 'request', id: 'q1', kind: 'approval', summary: 'rm x', detail: { tool: 'Bash', input: { command: 'rm x' } } } as ProviderEvent)
    await te.idle()
    await te.restart()
    await te.idle()
    assert.equal(x.luna(), 1)
  })
  await bots(async (te, x) => {
    await x.reply('luna', '@Sol A')
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: '@Sol and this' }))
    await te.restart()
    await te.idle()
    assert.equal(x.luna(), 0)
    await x.reply('sol', 'A done')
    assert.equal(x.luna(), 1, 'the person had something for that bot in the queue')
  })
  for (const how of ['archive', 'cancel'] as const) await bots(async (te, x) => {
    te.engine.db.prepare(`INSERT INTO rests (provider, account_id, model, reason, until, strikes, detail, at) VALUES ('codex', '', 'm-sol', 'limit', ?, 1, '', 1)`).run(te.clock.now() + 3600_000)
    await x.reply('luna', '@Sol A')
    const d = row(te, `SELECT id, state, hold_reason FROM deliveries WHERE agent_id = 'sol'`)
    assert.deepEqual([d.state, d.hold_reason], ['queued', 'rest'])
    if (how === 'archive') accepted(te.cmd('agent.archive', { agentId: 'sol', archived: true }))
    else accepted(te.cmd('delivery.cancel', { deliveryId: String(d.id) }))
    await te.idle()
    assert.deepEqual([row(te, `SELECT state FROM deliveries WHERE agent_id = 'sol'`).state, x.luna()], ['cancelled', 1], how)
  })
  await bots(async (te, x) => {
    await x.reply('luna', '@Sol A')
    accepted(te.cmd('turn.stop', { turnId: String(row(te, `SELECT id FROM turns WHERE agent_id = 'sol'`).id) }))
    x.of('sol').emit({ t: 'end', outcome: 'interrupted' })
    await te.idle()
    assert.equal(x.luna(), 0)
  })
})

test('two bots at work in one chat: the list and the chat know both, and the one left when the other ends', async () => {
  await bots(async (te, x) => {
    await x.reply('luna', '@Sol A\n@Bea B')
    const entry = () => te.engine.state().conversations.find((c) => c.id === 'c1')!
    const seen = () => [entry().activeTurn?.agentId, entry().activeTurns?.map((y) => y.turn.agentId), te.engine.snapshot('c1')!.turn?.agentId, te.engine.snapshot('c1')!.active?.map((y) => y.agentId)]
    assert.deepEqual(seen(), ['sol', ['sol', 'bea'], 'sol', ['sol', 'bea']])
    await x.reply('sol', 'A done')
    assert.deepEqual(seen(), ['bea', undefined, 'bea', ['bea']])
    accepted(te.cmd('turn.stop', { turnId: te.engine.snapshot('c1')!.turn!.id }))
    x.of('bea').emit({ t: 'end', outcome: 'interrupted' })
    await te.idle()
    assert.deepEqual(seen(), [undefined, undefined, undefined, []])
  })
})

test('a card about calling a bot that nobody answers expires as a no, and the bot that asked goes on', async () => {
  await bots(async (te, x) => {
    await x.reply('luna', '@Sol A')
    await x.reply('sol', 'A done\n@Bea check it')
    assert.equal(x.luna(), 0)
    te.advance(DEFAULT_SETTINGS.attentionTtlMs + 1)
    await te.idle()
    assert.deepEqual([row(te, 'SELECT state FROM attention').state, x.luna(), rows(te, `SELECT 1 FROM deliveries WHERE agent_id = 'bea'`).length], ['expired', 1, 0])
  }, { bea: 'full' })
})

test('"Resume queue" frees what Stop held for a bot called into the chat too', async () => {
  await bots(async (te, x) => {
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: '@Luna and this' }))
    accepted(te.cmd('turn.stop', { turnId: String(row(te, `SELECT id FROM turns WHERE state = 'running'`).id) }))
    x.of('luna').emit({ t: 'end', outcome: 'interrupted' })
    await te.idle()
    assert.equal(row(te, `SELECT hold_reason h FROM deliveries WHERE message_id = 'm2'`).h, 'stopped')
    accepted(te.cmd('queue.resume', { conversationId: 'c1' }))
    await te.idle()
    assert.equal(row(te, `SELECT state FROM deliveries WHERE message_id = 'm2'`).state, 'running')
  })
})
