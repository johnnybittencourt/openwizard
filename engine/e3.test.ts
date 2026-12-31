// E3 core: the queue the person edits (move, edit hold, steer, cancel/restore, resume), steer routing, questions with
// answers, plan carried along, rewind of the conversation, fork, worktree conversations, boot rules and the v3 -> v4
// migration. Store-level with the real scheduler (invariants after every step), plus the real engine where a restart
// or a crash is the point.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { fixedClock } from './clock.js'
import { decodeEvent, openDb, readEvents } from './db.js'
import { checkInvariants } from './invariants.js'
import { Readable } from 'node:stream'
import { makeApi, readJson } from './api.js'
import { type Caps, type CommandOf, type CommandType, Crash, DEFAULT_SETTINGS, type Effect, type EffectPayload, KV, MAX, MS,
  type ProviderId, type Settings, type Snapshot } from './model.js'
import { startServer } from './server.js'
import { recover } from './recovery.js'
import { slug, worktreeDir } from './rows.js'
import { pump } from './scheduler.js'
import { command, conversationSnapshot, facts, state, type StoreCtx, worktreesDir } from './store.js'
import { accepted, CAPS as NATIVE, chat, openTestEngine, row, rows, scripted, type TestEngine, until } from './testkit.js'

const FIXTURES = fileURLToPath(new URL('../../engine/fixtures/', import.meta.url))
const RESTART: Caps = { verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true, compact: 'native',
  usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: [] }

function setup(t: test.TestContext, o: { caps?: Partial<Record<ProviderId, Partial<Caps>>> } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-e3-')))
  const db = openDb(path.join(dir, 'engine.db'))
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  const clock = fixedClock()
  const settings = (): Settings => {
    const r = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV.settings) as { value: string } | undefined
    return { ...DEFAULT_SETTINGS, ...(r ? JSON.parse(r.value) : {}) }
  }
  const ctx: StoreCtx = { db, clock, env: {}, chatsDir: path.join(dir, 'chats'), settings, caps: (p) => ({ ...RESTART, ...o.caps?.[p] }),
    bin: () => undefined, closing: () => false }
  const live = new Set<string>()
  const f = facts(ctx)
  let n = 0
  const check = () => assert.deepEqual(checkInvariants(db, live), [])
  const cmd = <K extends CommandType>(type: K, payload: CommandOf<K>['payload']) => {
    const r = command(ctx, { id: `cmd${++n}`, type, payload })
    check()
    return r
  }
  const ok = <K extends CommandType>(type: K, payload: CommandOf<K>['payload']) => {
    const r = cmd(type, payload)
    assert.ok('receipt' in r && r.receipt.status === 'accepted', JSON.stringify(r))
    return r.receipt.result as Record<string, any>
  }
  const no = <K extends CommandType>(type: K, payload: CommandOf<K>['payload']) => {
    const r = cmd(type, payload)
    assert.ok('receipt' in r && r.receipt.status === 'rejected', JSON.stringify(r))
    return r.receipt.error!.code
  }
  const obj = (sql: string, ...a: (string | number)[]) => ({ ...(db.prepare(sql).get(...a) as object) }) as Record<string, any>
  const all = (sql: string, ...a: (string | number)[]) => (db.prepare(sql).all(...a) as object[]).map((r) => ({ ...r })) as Record<string, any>[]
  const did = (messageId: string) => obj('SELECT id FROM deliveries WHERE message_id = ?', messageId).id as string
  const events = () => obj('SELECT count(*) n FROM events').n as number
  const snap = (id = 'c1') => conversationSnapshot(ctx, id)!
  const send = (id: string, text: string, more: Partial<CommandOf<'message.send'>['payload']> = {}, conversationId = 'c1') =>
    ok('message.send', { conversationId, messageId: id, text, ...more })
  /** The real scheduler, then what the runtime does up to "acked and streaming". null = nothing started. */
  const startNext = (conversationId = 'c1') => {
    pump(db, clock)
    check()
    const e = db.prepare(`SELECT e.* FROM effects e WHERE e.kind = 'startTurn' AND e.state = 'pending' AND e.lane LIKE ? ORDER BY e.id LIMIT 1`)
      .get(`${conversationId}:%`) as Effect | undefined
    if (!e) return null
    const c = f.claimStart(e.id)!
    live.add(c.open.sessionRowId)
    assert.equal(f.markSent(c.turnId, c.sent), true)
    f.effectDone(e.id)
    f.acked(c.turnId)
    check()
    return { ...c, eid: e.id }
  }
  const end = (turnId: string, outcome: 'completed' | 'interrupted' = 'completed') => (f.ended(turnId, { outcome }), check())
  const base = (provider: ProviderId = 'claude') => {
    ok('agent.create', { agentId: 'a1', name: 'Ana', provider })
    ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  }
  /** An unsent upload of the conversation (a real file under its attachments folder). */
  const upload = (id: string, conversationId = 'c1', text = 'conteúdo') => {
    const file = path.join(dir, 'attachments', conversationId, id, `${id}.txt`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    db.prepare(`INSERT INTO attachments (id, conversation_id, name, mime, size, sha256, path, created_at) VALUES (?, ?, ?, 'text/plain', ?, '', ?, ?)`)
      .run(id, conversationId, `${id}.txt`, Buffer.byteLength(text), file, clock.now())
    return file
  }
  return { dir, db, ctx, clock, f, live, check, cmd, ok, no, obj, all, did, events, snap, send, startNext, end, base, upload }
}
type S = ReturnType<typeof setup>
const order = (s: S) => s.snap().queue.filter((q) => q.state === 'queued').map((q) => q.messageId)

// --- queue -------------------------------------------------------------------------------------------------

test('queue: move reorders; editing the 2nd of 3 holds the lane until saved; batch, request and qpos follow pos', (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'primeira')
  const t1 = s.startNext()!
  for (const [id, text] of [['m2', 'dois'], ['m3', 'tres'], ['m4', 'quatro']] as const) (s.clock.advance(10), s.send(id, text))
  assert.deepEqual(order(s), ['m2', 'm3', 'm4'])
  s.ok('delivery.move', { deliveryId: s.did('m4'), beforeId: s.did('m2') })
  assert.deepEqual(order(s), ['m4', 'm2', 'm3'])
  s.ok('delivery.move', { deliveryId: s.did('m2'), beforeId: null })
  assert.deepEqual(order(s), ['m4', 'm3', 'm2'])
  assert.equal(s.no('delivery.move', { deliveryId: s.did('m2'), beforeId: 'nada' }), 'not_found')
  assert.equal(s.no('delivery.move', { deliveryId: s.did('m1'), beforeId: null }), 'not_queued')

  s.ok('delivery.edit', { deliveryId: s.did('m3'), editing: true })
  assert.deepEqual(s.obj('SELECT hold_reason, hold_until FROM deliveries WHERE message_id = ?', 'm3'),
    { hold_reason: 'editing', hold_until: s.clock.now() + MS.editHold })
  s.end(t1.turnId)
  assert.equal(s.startNext(), null, 'nothing starts while the 2nd of 3 is being edited')
  assert.equal(s.snap().queue.find((q) => q.messageId === 'm3')!.holdReason, 'editing')

  const before = s.events()
  s.ok('delivery.edit', { deliveryId: s.did('m3'), text: 'três' })
  const edited = readEvents(s.db, { afterSeq: before }).find((e) => e.type === 'message.edited')!.data as Record<string, unknown>
  assert.deepEqual([edited.id, edited.rev, edited.text], ['m3', 1, 'três'])
  assert.equal(s.obj('SELECT hold_reason FROM deliveries WHERE message_id = ?', 'm3').hold_reason, null, 'saving ends the edit')
  const t2 = s.startNext()!
  const at = (x: string) => t2.input.text.indexOf(x)
  assert.ok(at('quatro') >= 0 && at('quatro') < at('três') && at('três') < at('dois'), t2.input.text)
  assert.equal(t2.input.text.split('três').length, 2, 'each queued message goes once, as the request')
  const m = new Map(s.snap().messages.map((x) => [x.id, x]))
  assert.ok(m.get('m4')!.qpos! < m.get('m3')!.qpos! && m.get('m3')!.qpos! < m.get('m2')!.qpos!)
  assert.equal(m.get('m4')!.turnStart, undefined, 'the lowest n of the batch opens it, not the first by pos')
  assert.equal(m.get('m2')!.turnStart, true)
})

test('queue: an edit hold also ends by cancel or by expiry; Stop overrides it', (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'um')
  s.send('m2', 'dois')
  s.ok('delivery.edit', { deliveryId: s.did('m2'), editing: true })
  assert.equal(s.startNext(), null)
  s.ok('delivery.edit', { deliveryId: s.did('m2'), editing: false })
  const t1 = s.startNext()!
  assert.deepEqual(t1.input.deliveryIds.length, 2, 'cancel frees the lane: both go')
  s.send('m3', 'tres')
  s.send('m4', 'quatro')
  s.ok('delivery.edit', { deliveryId: s.did('m4'), editing: true })
  s.ok('turn.stop', { turnId: t1.turnId })
  assert.deepEqual(s.all(`SELECT hold_reason, hold_until FROM deliveries WHERE state = 'queued' ORDER BY pos, rowid`),
    [{ hold_reason: 'stopped', hold_until: null }, { hold_reason: 'stopped', hold_until: null }], 'Stop wins over editing')
  s.ok('delivery.edit', { deliveryId: s.did('m4'), editing: true })
  assert.equal(s.obj('SELECT hold_reason FROM deliveries WHERE message_id = ?', 'm4').hold_reason, 'stopped', 'a stopped lane stays stopped')
  s.end(t1.turnId, 'interrupted')
  s.ok('queue.resume', { conversationId: 'c1' })
  s.ok('delivery.edit', { deliveryId: s.did('m3'), editing: true })
  assert.equal(s.startNext(), null)
  s.clock.advance(MS.editHold + 1)
  const t2 = s.startNext()!
  assert.equal(t2.input.deliveryIds.length, 2, 'an expired edit frees itself')
})

test('queue: Stop holds the queue; Retomar fila runs one batch in pos order', (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'um')
  const t1 = s.startNext()!
  s.clock.advance(5)
  s.send('m2', 'dois')
  s.clock.advance(5)
  s.send('m3', 'tres')
  s.ok('delivery.move', { deliveryId: s.did('m3'), beforeId: s.did('m2') })
  s.ok('turn.stop', { turnId: t1.turnId })
  s.end(t1.turnId, 'interrupted')
  assert.equal(s.startNext(), null, 'held by the stop')
  assert.deepEqual(s.snap().queue.filter((q) => q.state === 'queued').map((q) => q.holdReason), ['stopped', 'stopped'])
  assert.equal(s.no('queue.resume', { conversationId: 'nada' }), 'not_found')
  s.ok('queue.resume', { conversationId: 'c1' })
  const t2 = s.startNext()!
  assert.ok(t2.input.text.indexOf('tres') < t2.input.text.indexOf('dois'), 'one batch, in pos order')
  assert.equal(s.obj(`SELECT count(*) n FROM turns`).n, 2)
})

test('queue: a message brought back goes to the AI its member has on the team', (t) => {
  const s = setup(t)
  s.base()
  s.ok('team.update', { team: { leaderId: null, members: [{ agentId: s.obj(`SELECT agent_id FROM conversations WHERE id = 'c1'`).agent_id, provider: 'codex' }] } })
  s.send('m1', 'um')
  s.ok('delivery.cancel', { deliveryId: s.did('m1'), batchId: 'b1' })
  const r = s.ok('delivery.restore', { batchId: 'b1' })
  assert.equal(JSON.parse(s.obj('SELECT target FROM deliveries WHERE id = ?', r.deliveryId).target).provider, 'codex')
})

test('queue: Apagar hides and cancels; Desfazer brings it back at the same place, with its plan and files', (t) => {
  const s = setup(t, { caps: { claude: { plan: true } } })
  s.base()
  s.send('m1', 'um')
  const t1 = s.startNext()!
  s.upload('f1')
  s.clock.advance(5)
  s.send('m2', 'dois', { plan: true, attachments: ['f1'] })
  s.clock.advance(5)
  s.send('m3', 'tres')
  const pos = s.obj('SELECT pos FROM deliveries WHERE message_id = ?', 'm2').pos
  const before = s.events()
  s.ok('delivery.cancel', { deliveryId: s.did('m2'), batchId: 'b1' })
  const del = readEvents(s.db, { afterSeq: before }).find((e) => e.type === 'message.deleted')!.data as Record<string, unknown>
  assert.deepEqual([del.batchId, del.ids], ['b1', ['m2']])
  assert.deepEqual(order(s), ['m3'])
  assert.ok(!s.snap().messages.some((m) => m.id === 'm2'), 'hidden')
  const r = s.ok('delivery.restore', { batchId: 'b1' })
  assert.equal(r.messageId, 'b1:r')
  assert.deepEqual(s.obj('SELECT pos, plan, state FROM deliveries WHERE id = ?', r.deliveryId), { pos, plan: 1, state: 'queued' })
  assert.deepEqual(order(s), ['b1:r', 'm3'])
  assert.equal(s.obj('SELECT count(*) n FROM attachments WHERE message_id = ?', 'b1:r').n, 1, 'its file goes again')
  assert.equal(s.no('delivery.restore', { batchId: 'b1' }), 'already_restored')
  assert.equal(s.no('delivery.restore', { batchId: 'b9' }), 'not_found')
  s.end(t1.turnId)
})

// --- steer --------------------------------------------------------------------------------------------------

test('steer routing: native, tool between steps, restart for files / plan / a pending question / no tool; queue otherwise', (t) => {
  const route = (caps: Partial<Caps>, prep: (s: S, turnId: string) => void, more: Partial<CommandOf<'message.send'>['payload']> = {}) => {
    const s = setup(t, { caps: { claude: { plan: true, ...caps } } })
    s.base()
    s.send('m1', 'faz')
    const c = s.startNext()!
    prep(s, c.turnId)
    const r = s.send('m2', 'muda', { mode: 'steer', ...more })
    const turn = s.obj('SELECT state, end_reason FROM turns WHERE id = ?', c.turnId)
    const d = s.obj('SELECT state, front, mode, turn_id, first_turn_id FROM deliveries WHERE id = ?', r.deliveryId)
    const how = d.state === 'starting' ? 'native' : turn.state === 'stopping' && turn.end_reason === 'steered' ? 'restart' : 'queue'
    if (how === 'native') assert.equal(s.obj(`SELECT dedupe_key FROM effects WHERE kind = 'steer'`).dedupe_key, `steer:${r.deliveryId}`)
    if (how === 'native') assert.equal(d.first_turn_id, c.turnId, 'a retry later keeps the turn it joined')
    if (how === 'restart') assert.equal(d.front, 1)
    assert.equal(d.mode, 'steer')
    return how
  }
  const tool = (s: S, id: string) => s.f.tool(id, { t: 'tool', phase: 'start', id: 'u1', name: 'Bash', kind: 'command', input: { command: 'sleep 3' } })
  assert.equal(route({ steer: 'native' }, () => {}), 'native')
  assert.equal(route({ steer: 'tool' }, () => {}), 'restart', 'tool: no tool running')
  assert.equal(route({ steer: 'tool' }, tool), 'native', 'tool: between tool steps')
  assert.equal(route({ steer: 'tool' }, (s, id) => (tool(s, id), s.f.request(id, { t: 'request', id: 'r1', kind: 'approval', summary: 'Bash' }))),
    'restart', 'a pending approval: restart')
  assert.equal(route({ steer: 'native' }, (s) => void s.upload('f1'), { attachments: ['f1'] }), 'restart', 'files never go mid-turn')
  assert.equal(route({ steer: 'native' }, () => {}, { plan: true }), 'restart', 'plan differs from the running turn')
  assert.equal(route({ steer: 'restart' }, () => {}), 'restart')
  assert.equal(route({ steer: 'native' }, (s, id) => s.db.prepare('UPDATE turns SET acked_at = NULL WHERE id = ?').run(id)), 'queue', 'not acked')
  assert.equal(route({ steer: 'native' }, (s, id) => s.ok('turn.stop', { turnId: id })), 'queue', 'steer after Stop: queued')
})

test('steer: delivery.steer jumps the queue; a refused native steer goes back first, stopped after a Stop', (t) => {
  const s = setup(t, { caps: { claude: { steer: 'native' } } })
  s.base()
  s.send('m1', 'um')
  s.send('m2', 'dois')
  s.ok('delivery.edit', { deliveryId: s.did('m2'), editing: true })
  s.ok('delivery.steer', { deliveryId: s.did('m2') })
  assert.deepEqual(s.obj('SELECT mode, front, hold_reason FROM deliveries WHERE message_id = ?', 'm2'), { mode: 'steer', front: 1, hold_reason: null })
  assert.deepEqual(order(s), ['m2', 'm1'])
  const c = s.startNext()!
  assert.deepEqual(c.input.text, 'dois', 'a steered row runs alone, first')
  s.send('m3', 'tres')
  s.ok('delivery.steer', { deliveryId: s.did('m3') })
  const d3 = s.did('m3')
  assert.equal(s.obj('SELECT state FROM deliveries WHERE id = ?', d3).state, 'starting', 'native into the running turn')
  const fx = s.obj(`SELECT id FROM effects WHERE kind = 'steer'`).id
  s.db.prepare(`UPDATE effects SET state = 'running' WHERE id = ?`).run(fx)
  assert.equal(s.f.markSent(c.turnId, { deliveryIds: [d3], seenN: 0 }), true)
  s.f.effectDone(fx)
  assert.equal(s.obj('SELECT state FROM deliveries WHERE id = ?', d3).state, 'running')
  s.f.steerRefused(c.turnId, [d3])
  s.check()
  assert.deepEqual(s.obj('SELECT state, turn_id, front, hold_reason FROM deliveries WHERE id = ?', d3),
    { state: 'queued', turn_id: null, front: 1, hold_reason: 'steer_failed' })
  assert.equal(s.obj('SELECT count(*) n FROM sends WHERE delivery_id = ?', d3).n, 0, 'it never reached the model: it may go again')

  s.send('m4', 'quatro', { mode: 'steer' })
  const d4 = s.did('m4')
  s.db.prepare(`UPDATE effects SET state = 'running' WHERE dedupe_key = ?`).run(`steer:${d4}`)
  assert.equal(s.f.markSent(c.turnId, { deliveryIds: [d4], seenN: 0 }), true)
  s.ok('turn.stop', { turnId: c.turnId })
  s.f.steerRefused(c.turnId, [d4])
  assert.equal(s.obj('SELECT hold_reason FROM deliveries WHERE id = ?', d4).hold_reason, 'stopped')
  s.f.effectDone(s.obj(`SELECT id FROM effects WHERE dedupe_key = ?`, `steer:${d4}`).id)
  s.end(c.turnId, 'interrupted')
  assert.equal(s.obj('SELECT state FROM deliveries WHERE id = ?', d4).state, 'queued', 'the late effect end leaves it queued')
})

test('steer: a steer the turn never took forgets that turn; it shows in the turn that really got it', (t) => {
  const s = setup(t, { caps: { claude: { steer: 'native' } } })
  s.base()
  s.send('m1', 'um')
  const c = s.startNext()!
  s.send('m2', 'dois', { mode: 'steer' })
  s.send('m3', 'tres', { mode: 'steer' })
  const [d2, d3] = [s.did('m2'), s.did('m3')]
  s.f.steerRefused(c.turnId, [d2]) // refused by the provider
  s.db.prepare(`UPDATE effects SET state = 'running' WHERE dedupe_key = ?`).run(`steer:${d3}`)
  s.f.effectDone(s.obj(`SELECT id FROM effects WHERE dedupe_key = ?`, `steer:${d3}`).id,
    { class: 'other', message: 'turn/steer refused', source: 'protocol' }) // its write answered with an error
  s.check()
  for (const d of [d2, d3]) assert.deepEqual(s.obj('SELECT state, turn_id, first_turn_id FROM deliveries WHERE id = ?', d),
    { state: 'queued', turn_id: null, first_turn_id: null }, 'never received by the refused turn')
  s.end(c.turnId)
  s.ok('delivery.steer', { deliveryId: d2 })
  const c2 = s.startNext()!
  assert.equal(s.snap().messages.find((m) => m.id === 'm2')!.deliveredIn, c2.turnId, 'not the turn that refused it')
})

test('steer: a failed write that may have arrived is uncertain, never resent; only a provider answer sends it back', (t) => {
  const s = setup(t, { caps: { claude: { steer: 'native' } } })
  s.base()
  s.send('m1', 'um')
  const c = s.startNext()!
  const write = (id: string, error: Parameters<S['f']['effectDone']>[1]) => {
    s.send(id, id, { mode: 'steer' })
    const d = s.did(id)
    const fx = s.obj(`SELECT id FROM effects WHERE dedupe_key = ?`, `steer:${d}`).id
    s.db.prepare(`UPDATE effects SET state = 'running' WHERE id = ?`).run(fx)
    assert.equal(s.f.markSent(c.turnId, { deliveryIds: [d], seenN: 0 }), true)
    s.f.effectDone(fx, error)
    s.check()
    return { ...s.obj('SELECT state, reason, hold_reason FROM deliveries WHERE id = ?', d), sends: s.obj('SELECT count(*) n FROM sends WHERE delivery_id = ?', d).n }
  }
  const uncertain = { state: 'interrupted', reason: 'uncertain', hold_reason: null, sends: 1 }
  assert.deepEqual(write('s1', { class: 'crashed', message: 'stdin closed', source: 'protocol' }), uncertain, 'a broken pipe')
  assert.deepEqual(write('s2', { class: 'network', message: 'turn/steer: no answer in 30000 ms', source: 'status' }), uncertain, 'no answer')
  assert.deepEqual(write('s3', { class: 'other', message: 'boom', source: 'protocol' }), uncertain)
  assert.deepEqual(write('s4', { class: 'protocol', code: '-32600', message: 'turn mismatch', source: 'protocol' }),
    { state: 'queued', reason: null, hold_reason: 'steer_failed', sends: 0 }, 'an error answer: not taken, may go again')
})

test('steer: Enter while the turn starts waits first in line and goes in at the ack, ahead of later queued messages', (t) => {
  const s = setup(t, { caps: { claude: { steer: 'native' } } })
  s.base()
  s.send('m1', 'um')
  pump(s.db, s.clock)
  const e = s.obj(`SELECT id FROM effects WHERE kind = 'startTurn' AND state = 'pending'`).id
  const c = s.f.claimStart(e)!
  s.live.add(c.open.sessionRowId)
  assert.equal(s.f.markSent(c.turnId, c.sent), true)
  s.f.effectDone(e)
  s.clock.advance(5)
  s.send('q1', 'fila1')
  s.clock.advance(5)
  s.send('s1', 'guia', { mode: 'steer' })
  s.clock.advance(5)
  s.send('q2', 'fila2')
  assert.equal(s.obj('SELECT front FROM deliveries WHERE id = ?', s.did('s1')).front, 1)
  assert.deepEqual(order(s), ['s1', 'q1', 'q2'], 'the tray shows it first')
  s.f.acked(c.turnId)
  s.check()
  assert.equal(s.obj('SELECT state FROM deliveries WHERE id = ?', s.did('s1')).state, 'starting', 'into the running turn')
  assert.equal(s.obj(`SELECT dedupe_key FROM effects WHERE kind = 'steer'`).dedupe_key, `steer:${s.did('s1')}`)
  assert.deepEqual(order(s), ['q1', 'q2'])
  // Held rows stay held at the ack: a stopped lane is the person's to resume.
  s.ok('turn.stop', { turnId: c.turnId })
  s.send('s2', 'guia2', { mode: 'steer' })
  s.db.prepare(`UPDATE deliveries SET hold_reason = 'steer_failed' WHERE id = ?`).run(s.did('s2'))
  s.db.prepare('UPDATE turns SET acked_at = NULL WHERE id = ?').run(c.turnId)
  s.f.acked(c.turnId)
  assert.equal(s.obj('SELECT hold_reason FROM deliveries WHERE id = ?', s.did('s2')).hold_reason, 'steer_failed')
})

test('steer: one that never went out comes back held after a Stop (end, write after the Stop, lost process)', (t) => {
  const held = { state: 'queued', turn_id: null, front: 1, hold_reason: 'stopped' }
  const row = (s: S, id: string) => s.obj('SELECT state, turn_id, front, hold_reason FROM deliveries WHERE id = ?', s.did(id))
  const run = (finish: (s: S, turnId: string) => void) => {
    const s = setup(t, { caps: { claude: { steer: 'native' } } })
    s.base()
    s.send('m1', 'um')
    const c = s.startNext()!
    s.send('s1', 'guia', { mode: 'steer' })
    assert.equal(row(s, 's1').state, 'starting')
    s.send('q1', 'fila')
    s.ok('turn.stop', { turnId: c.turnId })
    finish(s, c.turnId)
    s.check()
    assert.deepEqual(row(s, 's1'), held)
    assert.equal(row(s, 'q1').hold_reason, 'stopped')
    assert.equal(s.startNext(), null, 'held with the lane')
    s.ok('queue.resume', { conversationId: 'c1' })
    assert.match(s.startNext()!.input.text, /(^|\n)guia$/, 'Retomar fila: it goes first, alone')
  }
  run((s, id) => s.end(id, 'interrupted'))
  run((s, id) => {
    assert.equal(s.f.markSent(id, { deliveryIds: [s.did('s1')], seenN: 0 }), false)
    s.end(id, 'interrupted')
  })
  run((s, id) => s.f.lost(id, { stderrTail: '', reason: 'exit' }))
})

test('stop: a turn that fails after the Stop holds too; its message never runs again by itself', (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'um')
  const c = s.startNext()!
  s.send('q1', 'fila')
  s.ok('turn.stop', { turnId: c.turnId })
  s.f.ended(c.turnId, { outcome: 'failed', failure: { class: 'network', message: 'reset', source: 'status' } })
  s.check()
  assert.deepEqual(s.obj('SELECT state, reason, hold_reason FROM deliveries WHERE id = ?', s.did('m1')),
    { state: 'interrupted', reason: 'stopped', hold_reason: null })
  assert.equal(s.obj('SELECT hold_reason FROM deliveries WHERE id = ?', s.did('q1')).hold_reason, 'stopped')
  s.clock.advance(3_600_000)
  assert.equal(s.startNext(), null)
  assert.equal(s.obj('SELECT count(*) n FROM turns').n, 1)
})

test('snapshot: native steers sit inside their turn (anchor, steered); a restart says so', (t) => {
  const s = setup(t, { caps: { claude: { steer: 'tool' } } })
  s.base()
  s.send('m1', 'faz')
  const c = s.startNext()!
  s.f.tool(c.turnId, { t: 'tool', phase: 'start', id: 'u1', name: 'Bash', kind: 'command' })
  const d2 = s.send('m2', 'e isto', { mode: 'steer' }).deliveryId
  const fx = s.obj(`SELECT id FROM effects WHERE kind = 'steer'`).id
  s.db.prepare(`UPDATE effects SET state = 'running' WHERE id = ?`).run(fx)
  s.f.markSent(c.turnId, { deliveryIds: [d2], seenN: 0 })
  s.f.effectDone(fx)
  s.f.text(c.turnId, 'ok')
  s.f.todos(c.turnId, [{ text: 'ler', state: 'done' }, { text: 'mudar', state: 'active' }, { text: 'x'.repeat(10), state: 'bogus' as never }])
  s.f.toolCp(['u1'], { c: 'c'.repeat(40), a: 3, r: 1, f: 2, n: 1 })
  const live = s.snap()
  assert.deepEqual(live.turn!.todos, [{ text: 'ler', state: 'done' }, { text: 'mudar', state: 'active' }, { text: 'xxxxxxxxxx', state: 'pending' }])
  assert.deepEqual(live.tools.find((x) => x.id === 'u1')!.cp, { files: 2, added: 3, removed: 1, coalesced: 1 })
  s.end(c.turnId)
  let snap = s.snap()
  assert.equal(snap.turns[0]!.todos!.length, 3)
  const m1 = snap.messages.find((m) => m.id === 'm1')!
  assert.equal(snap.turns[0]!.anchorN, m1.n, 'the native steer does not pull the turn down')
  assert.equal(snap.messages.find((m) => m.id === 'm2')!.steered, 'native')
  assert.equal(m1.turnStart, true)
  assert.equal(snap.messages.find((m) => m.id === 'm2')!.turnStart, undefined)
  s.send('m3', 'longo')
  const c2 = s.startNext()!
  s.send('m4', 'pare', { mode: 'steer' }) // no tool: restart
  s.end(c2.turnId, 'interrupted')
  s.startNext()
  snap = s.snap()
  assert.equal(snap.messages.find((m) => m.id === 'm4')!.steered, 'restart')
  // The live event says the same as the snapshot (the client never guesses).
  const live2 = (id: string) => readEvents(s.db).filter((e) => e.type === 'delivery.changed')
    .map((e) => (e.data as { delivery: { messageId: string; steered?: string } }).delivery).filter((d) => d.messageId === id).at(-1)!.steered
  assert.deepEqual([live2('m2'), live2('m4'), live2('m1'), live2('m3')], ['native', 'restart', undefined, undefined])
})

for (const how of ['killed', 'exit', 'boot'] as const) test(`steer: a restart whose CLI ignored the interrupt, died on it or went with the app (${how}) still ends steered; the steer runs next, nothing continues`, (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'longo')
  const c = s.startNext()!
  s.send('m2', 'pare', { mode: 'steer' }) // no native steer: restart
  if (how === 'boot') {
    recover(s.db, { clock: s.clock, settings: DEFAULT_SETTINGS, caps: () => RESTART, prevClean: false })
    s.live.clear()
  } else s.f.lost(c.turnId, { stderrTail: '', reason: how }) // killed: the grace ran out
  s.check()
  assert.deepEqual(s.obj('SELECT state, end_reason FROM turns WHERE id = ?', c.turnId), { state: 'interrupted', end_reason: 'steered' })
  assert.deepEqual(s.obj('SELECT state, reason FROM deliveries WHERE message_id = ?', 'm1'), { state: 'interrupted', reason: 'steered' })
  s.startNext()
  const turns = s.all('SELECT kind, delivery_id FROM turns ORDER BY rowid')
  assert.deepEqual(turns.map((x) => [x.kind, x.delivery_id]), [['normal', s.did('m1')], ['normal', s.did('m2')]])
  assert.equal(s.snap().messages.find((m) => m.id === 'm2')!.steered, 'restart')
})

// --- questions and plan ---------------------------------------------------------------------------------------

test('questions: answers checked against the questions; files bound to the answer by path; Pular denies', (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'pergunte')
  const c = s.startNext()!
  const questions = [{ id: 'q1', text: 'Cor?', options: [{ label: 'Azul' }, { label: 'Verde' }], multi: false },
    { id: 'q2', text: 'Quais?', options: [{ label: 'a' }, { label: 'b' }], multi: true }]
  const a = s.f.request(c.turnId, { t: 'request', id: 'r1', kind: 'question', summary: 'Cor?', questions })
  assert.deepEqual(s.snap().attention[0]!.questions, questions)
  const bad = (answers: any, more = {}) => s.no('attention.answer', { attentionId: a, decision: 'allow', answers, ...more })
  assert.equal(s.no('attention.answer', { attentionId: a, decision: 'allow' }), 'bad_answer', 'allow needs answers')
  assert.equal(bad([{ id: 'q1', choices: ['Roxo'] }]), 'bad_answer', 'unknown label')
  assert.equal(bad([{ id: 'q1', choices: ['Azul', 'Verde'] }]), 'bad_answer', 'two on a single choice')
  assert.equal(bad([{ id: 'q9', choices: ['Azul'] }]), 'bad_answer', 'unknown question')
  assert.equal(bad([{ id: 'q1', choices: [], text: 'x'.repeat(MAX.answerBytes + 1) }]), 'bad_answer', 'text too long')
  assert.equal(bad([{ id: 'q1', choices: [] }]), 'bad_answer', 'empty answer')
  assert.equal(bad([{ id: 'q1', choices: ['Azul'] }], { attachments: ['nada'] }), 'attachment_missing')
  const file = s.upload('f1')
  s.ok('attention.answer', { attentionId: a, decision: 'allow', answers: [{ id: 'q1', choices: ['Verde'] },
    { id: 'q2', choices: ['a', 'b'], text: 'os dois' }], attachments: ['f1'] })
  assert.equal(s.obj('SELECT attention_id FROM attachments WHERE id = ?', 'f1').attention_id, a)
  const pay = JSON.parse(s.obj(`SELECT payload FROM effects WHERE kind = 'answer'`).payload) as EffectPayload['answer']
  assert.equal(pay.allow, true)
  assert.equal(pay.answers![0]!.choices[0], 'Verde')
  assert.ok(pay.answers![1]!.text!.startsWith('os dois\n\n') && pay.answers![1]!.text!.includes(file), 'the file goes by path in the last answer')
  assert.deepEqual(s.snap().attention[0]!.answers, pay.answers)

  const a2 = s.f.request(c.turnId, { t: 'request', id: 'r2', kind: 'question', summary: 'Cor?', questions })
  s.ok('attention.answer', { attentionId: a2, decision: 'deny' }) // Pular
  assert.equal(s.obj('SELECT decision FROM attention WHERE id = ?', a2).decision, 'deny')
  s.end(c.turnId)
})

test("a connector's form: each answer must fit its field; optional ones may stay empty; no files", (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'crie')
  const c = s.startNext()!
  const field = (id: string, field: 'text' | 'integer' | 'choice', required?: true) =>
    ({ id, text: id, options: field === 'choice' ? [{ label: 'Alta' }] : [], multi: false, field, ...(required && { required }) })
  const ask = (id: string, questions: any[]) => s.f.request(c.turnId, { t: 'request', id, kind: 'question', summary: 'x', questions })
  const a = ask('r1', [field('n', 'text', true), field('q', 'integer'), field('p', 'choice')])
  const bad = (answers: any, more = {}) => s.no('attention.answer', { attentionId: a, decision: 'allow', answers, ...more })
  const n = { id: 'n', choices: [], text: 'ana' }
  assert.equal(bad([{ id: 'q', choices: [], text: '3' }]), 'bad_answer', 'a required field is missing')
  assert.equal(bad([n, { id: 'q', choices: [], text: '3,5' }]), 'bad_answer', 'not a whole number')
  assert.equal(bad([n, { id: 'p', choices: [], text: 'Urgente' }]), 'bad_answer', 'free text on a closed list')
  s.upload('f1')
  assert.equal(bad([{ id: 'n', choices: [], text: 'ghp_' + 'a'.repeat(36) }]), 'answer_secret', 'never swapped for "<redacted>" on its way to the connector')
  assert.equal(bad([n], { attachments: ['f1'] }), 'bad_answer', 'a form takes no file')
  s.ok('attention.answer', { attentionId: a, decision: 'allow', answers: [n, { id: 'q', choices: [], text: '3' }] })
  s.ok('attention.answer', { attentionId: ask('r2', [field('q', 'integer')]), decision: 'allow', answers: [] })
  const many = { ...field('m', 'choice'), multi: true, options: Array.from({ length: 12 }, (_, i) => ({ label: `o${i}` })) }
  s.ok('attention.answer', { attentionId: ask('r3', [many]), decision: 'allow', answers: [{ id: 'm', choices: many.options.map((o) => o.label) }] })
  s.end(c.turnId)
})

test('plan: needs caps.plan; reaches the turn; copied on resend, restore and continue; batches never mix it', (t) => {
  const no = setup(t)
  no.base()
  assert.equal(no.no('message.send', { conversationId: 'c1', messageId: 'm1', text: 'planeje', plan: true }), 'plan_unsupported')

  const s = setup(t, { caps: { claude: { plan: true } } })
  s.base()
  s.send('m1', 'planeje', { plan: true })
  s.send('m2', 'sem plano')
  const c = s.startNext()!
  assert.deepEqual([c.input.plan, c.open.plan, c.input.deliveryIds.length], [true, true, 1], 'a plan turn never takes a non-plan message')
  assert.equal(s.obj('SELECT plan FROM turns WHERE id = ?', c.turnId).plan, 1)
  assert.equal(s.snap().turn!.plan, true)
  // Written but never confirmed (uncertain), then "Mandar de novo": still a plan.
  s.db.prepare('UPDATE turns SET acked_at = NULL WHERE id = ?').run(c.turnId)
  s.f.lost(c.turnId, { stderrTail: '', reason: 'ack_timeout' })
  s.check()
  assert.equal(s.obj('SELECT reason FROM deliveries WHERE message_id = ?', 'm1').reason, 'uncertain')
  const r = s.ok('delivery.resend', { deliveryId: s.did('m1'), messageId: 'm1b' })
  assert.equal(s.obj('SELECT plan FROM deliveries WHERE id = ?', r.deliveryId).plan, 1)

  // A cut turn that continues by itself keeps its plan.
  const k = setup(t, { caps: { claude: { plan: true } } })
  k.base()
  k.send('m1', 'planeje', { plan: true })
  const kc = k.startNext()!
  k.f.sessionId(kc.open.sessionRowId, 'native-1')
  k.f.lost(kc.turnId, { stderrTail: 'gone', reason: 'exit' })
  k.check()
  assert.deepEqual(k.obj(`SELECT kind, plan FROM deliveries WHERE kind = 'continue'`), { kind: 'continue', plan: 1 })
})

// --- rewind and fork ---------------------------------------------------------------------------------------

/** Two finished turns: m1 -> r1 (t1), m2 -> r2 (t2). */
function twoTurns(s: S) {
  s.base()
  s.send('m1', 'primeira')
  const t1 = s.startNext()!
  s.f.text(t1.turnId, 'resposta um')
  s.end(t1.turnId)
  s.send('m2', 'segunda')
  const t2 = s.startNext()!
  s.f.text(t2.turnId, 'resposta dois')
  s.end(t2.turnId)
  return { t1: t1.turnId, t2: t2.turnId }
}

test('rewind: every refusal writes nothing; files without a restore point refuse', (t) => {
  const s = setup(t)
  const { t2 } = twoTurns(s)
  const r2 = s.obj(`SELECT id FROM messages WHERE turn_id = ? AND author = 'agent'`, t2).id
  const refuse = (p: Partial<CommandOf<'conversation.rewind'>['payload']>) => {
    const ev = s.events()
    const hidden = s.obj('SELECT count(*) n FROM messages WHERE deleted_batch IS NOT NULL').n
    const code = s.no('conversation.rewind', { conversationId: 'c1', messageId: 'm2', batchId: 'b1', files: false, ...p })
    assert.equal(s.events(), ev, `${code}: no events`)
    assert.equal(s.obj('SELECT count(*) n FROM messages WHERE deleted_batch IS NOT NULL').n, hidden)
    assert.equal(s.obj('SELECT count(*) n FROM rewinds').n, 0)
    return code
  }
  assert.equal(refuse({ messageId: r2 }), 'not_first')
  assert.equal(refuse({ messageId: 'nada' }), 'not_found')
  assert.equal(refuse({ files: true }), 'no_checkpoint')
  s.f.cpOpen(t2, { gitDir: path.join(s.dir, '.git'), root: s.dir, shadow: false })
  assert.equal(refuse({ files: true }), 'no_checkpoint', 'pending, no before yet')
  s.send('m3', 'mais')
  assert.equal(refuse({}), 'queue_not_empty')
  const c3 = s.startNext()!
  assert.equal(refuse({}), 'busy')
  s.end(c3.turnId)
  s.f.cpSet(t2, { before: 'b'.repeat(40) })
  // Another conversation working inside the same folder.
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1', cwd: path.join(s.dir, 'sub') })
  s.send('x1', 'outra', {}, 'c2')
  const cx = s.startNext('c2')!
  assert.equal(refuse({ files: true }), 'busy_folder')
  s.end(cx.turnId)
  assert.equal(s.no('turn.rewind', { turnId: t2 }), 'rewind_unsupported', 'rule 15 untouched')
  // An open rewind blocks a second one, sends and resends.
  s.ok('conversation.rewind', { conversationId: 'c1', messageId: 'm2', batchId: 'b1', files: true })
  assert.equal(s.snap().rewind!.state, 'checking')
  assert.equal(s.no('conversation.rewind', { conversationId: 'c1', messageId: 'm2', batchId: 'b2', files: false }), 'rewinding')
  assert.equal(s.no('message.send', { conversationId: 'c1', messageId: 'm9', text: 'oi' }), 'rewinding')
  assert.equal(s.no('conversation.clear', { conversationId: 'c1', batchId: 'b3' }), 'busy')
})

test('rewind of the conversation only: hidden from M on, undo brings it back, too late after a send', (t) => {
  const s = setup(t)
  const { t2 } = twoTurns(s)
  const before = s.events()
  s.ok('conversation.rewind', { conversationId: 'c1', messageId: 'm2', batchId: 'b1', files: false })
  const m2n = s.obj(`SELECT n FROM messages WHERE id = 'm2'`).n
  const del = readEvents(s.db, { afterSeq: before }).find((e) => e.type === 'message.deleted')!.data as Record<string, unknown>
  assert.deepEqual([del.batchId, del.fromN, del.ids, del.all], ['b1', m2n, undefined, undefined])
  assert.ok(readEvents(s.db, { afterSeq: before }).some((e) => e.type === 'rewind.changed'))
  let snap = s.snap()
  assert.deepEqual(snap.messages.map((m) => m.kind === 'notice' ? (m.meta as any).code : m.id).slice(-1), ['rewound'])
  assert.ok(!snap.messages.some((m) => m.id === 'm2' || m.turnId === t2))
  assert.ok(!snap.turns.some((x) => x.id === t2), 'its turn leaves the timeline')
  assert.deepEqual(snap.rewind, { batchId: 'b1', messageId: 'm2', state: 'done', files: false, paths: 0, undoable: true })
  assert.notEqual(s.obj(`SELECT cleared_at FROM conversations WHERE id = 'c1'`).cleared_at, null)
  s.ok('rewind.undo', { batchId: 'b1' })
  snap = s.snap()
  assert.ok(snap.messages.some((m) => m.id === 'm2') && !snap.messages.some((m) => m.kind === 'notice'), 'back, notice gone')
  assert.equal(s.obj(`SELECT cleared_at FROM conversations WHERE id = 'c1'`).cleared_at, null)
  assert.equal(snap.rewind, null)
  assert.equal(s.no('rewind.undo', { batchId: 'b1' }), 'too_late', 'once')

  s.ok('conversation.rewind', { conversationId: 'c1', messageId: 'm2', batchId: 'b2', files: false })
  s.send('m3', 'de novo')
  assert.equal(s.no('rewind.undo', { batchId: 'b2' }), 'too_late', 'after the next send')
  const c = s.startNext()!
  assert.equal(c.sent.handoff !== undefined, true, 'a new session with the budgeted handoff')
  assert.ok(!c.input.text.includes('resposta dois'), 'the rewound turn never reaches the model again')
})

test('rewind facts: done hides in one go; undone restores; checking at boot becomes refused', (t) => {
  const s = setup(t)
  const { t2 } = twoTurns(s)
  s.f.cpOpen(t2, { gitDir: path.join(s.dir, '.git'), root: s.dir, shadow: false })
  s.f.cpSet(t2, { before: 'a'.repeat(40), after: 'b'.repeat(40), state: 'ok', files: [{ path: 'a.txt', status: 'A', old_path: null, added: 1, removed: 0 }] })
  assert.deepEqual(s.snap().turns.find((x) => x.id === t2)!.cp, { state: 'ok', files: 1, added: 1, removed: 0, notTracked: 0 })
  s.ok('conversation.rewind', { conversationId: 'c1', messageId: 'm2', batchId: 'b1', files: true })
  // Another conversation in a folder inside the one being rewound waits until the rewind is over.
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1', cwd: path.join(s.dir, 'w2') })
  s.send('x1', 'outra', {}, 'c2')
  assert.equal(s.startNext('c2'), null)
  assert.equal(s.obj(`SELECT hold_reason FROM deliveries WHERE message_id = 'x1'`).hold_reason, 'lane_busy')
  s.f.rewindSet('b1', { state: 'restoring', paths: [{ path: 'a.txt', blob: null, mode: '100644', wrote: null }], backup: 'c'.repeat(40) })
  assert.equal(s.snap().rewind!.paths, 1)
  s.f.rewindDone('b1')
  s.check()
  assert.equal(s.snap().rewind!.state, 'done')
  s.end(s.startNext('c2')!.turnId)
  assert.ok(!s.snap().messages.some((m) => m.id === 'm2'))
  s.ok('rewind.undo', { batchId: 'b1' })
  assert.equal(s.snap().rewind!.state, 'undoing', 'files: the rewinder undoes')
  s.f.rewindUndone('b1')
  assert.ok(s.snap().messages.some((m) => m.id === 'm2'))
  assert.equal(s.obj(`SELECT state FROM rewinds WHERE batch_id = 'b1'`).state, 'undone')

  s.ok('conversation.rewind', { conversationId: 'c1', messageId: 'm2', batchId: 'b2', files: true })
  recover(s.db, { clock: s.clock, settings: DEFAULT_SETTINGS, caps: () => RESTART, prevClean: true })
  assert.deepEqual(s.obj(`SELECT state, error FROM rewinds WHERE batch_id = 'b2'`), { state: 'refused', error: '{"code":"interrupted"}' })
})

test('fork: visible messages up to M, new turn ids, attachment files copied, read, handoff on the first send', (t) => {
  const s = setup(t)
  s.base()
  const src = s.upload('f1', 'c1', 'arquivo')
  s.send('m1', 'olhe o anexo', { attachments: ['f1'] })
  const t1 = s.startNext()!
  s.f.text(t1.turnId, 'vi o anexo')
  s.end(t1.turnId)
  s.send('m2', 'depois')
  const t2 = s.startNext()!
  s.f.text(t2.turnId, 'resposta dois')
  s.end(t2.turnId)
  const r1 = s.obj(`SELECT id FROM messages WHERE turn_id = ? AND author = 'agent'`, t1.turnId).id
  assert.equal(s.no('conversation.fork', { conversationId: 'c1', messageId: r1, newConversationId: 'c1' }), 'exists')
  assert.equal(s.no('conversation.fork', { conversationId: 'c1', messageId: r1, newConversationId: 'a b' }), 'bad_id')
  const r = s.ok('conversation.fork', { conversationId: 'c1', messageId: r1, newConversationId: 'c2' })
  assert.equal(r.n, 2)
  const c2 = s.obj(`SELECT * FROM conversations WHERE id = 'c2'`)
  const c1 = s.obj(`SELECT * FROM conversations WHERE id = 'c1'`)
  assert.deepEqual([c2.agent_id, c2.cwd, c2.title, c2.project_id], [c1.agent_id, c1.cwd, `${c1.title} (cópia)`, c1.project_id])
  const msgs = s.all(`SELECT * FROM messages WHERE conversation_id = 'c2' ORDER BY n`)
  assert.deepEqual(msgs.map((m) => m.text).slice(0, 2), ['olhe o anexo', 'vi o anexo'])
  assert.equal(msgs[1]!.turn_id, `fork:c2:${t1.turnId}`)
  assert.equal(JSON.parse(msgs[2]!.meta).code, 'forked')
  assert.equal(c2.read_n, msgs.at(-1)!.n)
  const att = s.obj(`SELECT * FROM attachments WHERE conversation_id = 'c2'`)
  assert.equal(att.message_id, msgs[0]!.id)
  assert.notEqual(att.path, src)
  assert.ok(att.path.startsWith(path.join(s.dir, 'attachments', 'c2')))
  assert.equal(fs.readFileSync(att.path, 'utf8'), 'arquivo')
  const snap = s.snap('c2')
  assert.equal(snap.messages.length, 3, 'replies without a turn row still show')
  s.send('k1', 'continue daqui', {}, 'c2')
  const c = s.startNext('c2')!
  assert.ok(c.sent.handoff && c.input.text.includes('vi o anexo') && !c.input.text.includes('resposta dois'))
  assert.ok(c.input.text.includes(att.path), 'the copied file is the one the agent gets')
})

test('side chat: a copy up to the latest message no running turn writes, marked with its parent, not in the parent list', (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'primeira')
  const t1 = s.startNext()!
  s.f.text(t1.turnId, 'resposta um')
  s.end(t1.turnId)
  s.send('m2', 'segunda')
  const t2 = s.startNext()!
  s.f.text(t2.turnId, 'ainda escrevendo')
  const r = s.ok('conversation.side', { conversationId: 'c1', newConversationId: 's1' })
  assert.equal(r.n, 3, 'the running turn is left out: m1, its reply and m2')
  const side = s.obj(`SELECT channel, title FROM conversations WHERE id = 's1'`)
  assert.deepEqual([JSON.parse(side.channel), side.title], [{ side: 'c1' }, 'Chat lateral'])
  assert.deepEqual(s.all(`SELECT text FROM messages WHERE conversation_id = 's1' AND kind = 'text' ORDER BY n`).map((m) => m.text), ['primeira', 'resposta um', 'segunda'])
  assert.equal(s.no('conversation.side', { conversationId: 'c1', newConversationId: 's1' }), 'exists')
  assert.equal(s.no('conversation.side', { conversationId: 'nope', newConversationId: 's2' }), 'not_found')
})

// --- worktree, settings ------------------------------------------------------------------------------------

test('worktree: only the folder made for this project and id, existing; a notice tells what was set up', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  const folder = path.join(s.dir, 'loja')
  s.ok('conversation.create', { conversationId: 'c0', agentId: 'a1', cwd: folder })
  s.ok('project.create', { projectId: 'p1', name: 'Loja Ação', conversationId: 'c0' })
  const dir = worktreeDir(worktreesDir(s.ctx), { id: 'p1', name: 'Loja Ação' }, 'c1')
  assert.equal(dir, path.join(path.dirname(s.ctx.chatsDir), 'worktrees', 'loja-acao-p1', 'c1'))
  const twin = (id: string) => worktreeDir(worktreesDir(s.ctx), { id: 'p1', name: 'Loja Ação' }, id)
  assert.notEqual(twin('abcd1234-0000-4000-8000-000000000000'), twin('abcd1234-ffff-4000-8000-000000000000'),
    'ids that share a prefix never share a folder')
  const wt = { branch: 'openwizard/corrige', base: 'main@abc1234' }
  const make = (more: Partial<CommandOf<'conversation.create'>['payload']>) =>
    s.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1', projectId: 'p1', cwd: dir, worktree: wt, ...more })
  const code = (r: ReturnType<S['cmd']>) => ('receipt' in r ? r.receipt.error?.code : r.error)
  assert.equal(code(make({})), 'bad_worktree', 'the folder must exist')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  assert.equal(code(make({ projectId: undefined })), 'bad_worktree')
  assert.equal(code(make({ cwd: folder })), 'bad_worktree')
  assert.equal(code(make({ cwd: undefined })), 'bad_worktree')
  assert.equal(code(make({ conversationId: 'c9' })), 'bad_worktree', 'another id, another folder')
  assert.ok('receipt' in make({}) && s.obj(`SELECT count(*) n FROM conversations WHERE id = 'c1'`).n === 1)
  assert.deepEqual(s.snap().conversation.worktree, { ...wt, path: dir })
  const n = s.snap().messages.find((m) => m.kind === 'notice')!
  assert.deepEqual(n.meta, { code: 'worktree', params: { ...wt, path: dir, deps: 1 } })
})

test('settings: worktreePrefix validated; the view shows it and the worktrees folder', (t) => {
  const s = setup(t)
  for (const bad of ['-x/', 'a..b/', '/x', 'a b', 'x'.repeat(41), 'ç/']) assert.equal(s.no('settings.update', { worktreePrefix: bad }), 'bad_prefix', bad)
  assert.equal(state(s.ctx).settings.worktreePrefix, DEFAULT_SETTINGS.worktreePrefix)
  s.ok('settings.update', { worktreePrefix: 'eu/' })
  assert.deepEqual(state(s.ctx).settings, { ...state(s.ctx).settings, worktreePrefix: 'eu/', worktreesDir: worktreesDir(s.ctx) })
  assert.equal(slug('  Ação: Rápida!! Ünïcode — teste  '), 'acao-rapida-unicode-teste')
  assert.equal(slug('---'), '')
  assert.equal(slug('a'.repeat(39) + ' b'), 'a'.repeat(39))
})

// --- boot ----------------------------------------------------------------------------------------------------

test('boot: a pending restore point of a turn that sent nothing is ok (after = before); any other is skipped late', (t) => {
  const s = setup(t)
  s.base()
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  s.send('m1', 'um')
  s.send('x1', 'dois', {}, 'c2')
  pump(s.db, s.clock)
  const effects = s.all(`SELECT id, lane FROM effects WHERE kind = 'startTurn' ORDER BY id`)
  const quiet = s.f.claimStart(effects[0]!.id)! // claimed, never written
  const sent = s.f.claimStart(effects[1]!.id)!
  s.live.add(sent.open.sessionRowId)
  s.f.markSent(sent.turnId, sent.sent)
  for (const x of [quiet, sent]) {
    s.f.cpOpen(x.turnId, { gitDir: path.join(s.dir, '.git'), root: s.dir, shadow: false })
    s.f.cpSet(x.turnId, { before: 'f'.repeat(40) })
  }
  recover(s.db, { clock: s.clock, settings: DEFAULT_SETTINGS, caps: () => RESTART, prevClean: false })
  s.live.clear()
  s.check()
  assert.deepEqual(s.obj('SELECT state, after, skip FROM checkpoints WHERE turn_id = ?', quiet.turnId), { state: 'ok', after: 'f'.repeat(40), skip: null })
  assert.deepEqual(s.obj('SELECT state, skip FROM checkpoints WHERE turn_id = ?', sent.turnId), { state: 'skipped', skip: 'late' })
})

test('migration 4 on an E2 database: queue positions, defaults, new tables; old events upcast', async () => {
  const dir = fs.mkdtempSync(path.join(fileURLToPath(new URL('.', import.meta.url)), 'm4-'))
  try {
    const file = path.join(dir, 'engine.db')
    const { DatabaseSync } = await import('node:sqlite')
    const old = new DatabaseSync(file)
    old.exec(fs.readFileSync(path.join(FIXTURES, 'schema-v3.sql'), 'utf8'))
    old.close()
    const db = openDb(file)
    const q = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }))
    assert.deepEqual(q('SELECT id, pos, plan FROM deliveries ORDER BY rowid'),
      [{ id: 'd1', pos: 1767225601000, plan: 0 }, { id: 'd3', pos: 1767225604000, plan: 0 }, { id: 'd4', pos: 1767225605000, plan: 0 }])
    assert.deepEqual(q('SELECT plan, todos FROM turns'), [{ plan: 0, todos: null }])
    assert.deepEqual(q('SELECT worktree FROM conversations'), [{ worktree: null }])
    assert.deepEqual(q('SELECT answers FROM attention'), [{ answers: null }])
    assert.deepEqual(q('SELECT attention_id FROM attachments'), [{ attention_id: null }])
    assert.deepEqual(q('SELECT cp FROM tool_calls'), [{ cp: null }])
    for (const tb of ['checkpoints', 'cp_raw', 'turn_files', 'rewinds']) assert.deepEqual(q(`SELECT count(*) n FROM ${tb}`), [{ n: 0 }])
    const evs = readEvents(db).map(decodeEvent)
    const dlv = evs.find((e) => e?.type === 'delivery.changed')
    assert.ok(dlv?.type === 'delivery.changed' && dlv.data.delivery.mode === 'queue' && dlv.data.delivery.pos === 1767225604000
      && dlv.data.delivery.plan === false)
    const turn = evs.find((e) => e?.type === 'turn.changed')
    assert.ok(turn?.type === 'turn.changed' && turn.data.turn.plan === false && turn.data.turn.todos === null)
    const cv = evs.find((e) => e?.type === 'conversation.changed')
    assert.ok(cv?.type === 'conversation.changed' && cv.data.conversation.worktree === null)
    // The store reads it: the queue in front-then-pos order, the stopped hold kept.
    const ctx: StoreCtx = { db, clock: fixedClock(), env: {}, chatsDir: path.join(dir, 'chats'), settings: () => DEFAULT_SETTINGS,
      caps: () => RESTART, bin: () => undefined, closing: () => false }
    const snap = conversationSnapshot(ctx, 'c1') as Snapshot
    assert.deepEqual(snap.queue.map((x) => [x.deliveryId, x.holdReason]), [['d4', null], ['d3', 'stopped']])
    assert.equal(snap.messages.find((m) => m.id === 'm1')!.turnStart, true)
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  // Every stored event line of v3 still decodes with today's code.
  for (const l of fs.readFileSync(path.join(FIXTURES, 'events-v3.jsonl'), 'utf8').split('\n').filter(Boolean))
    assert.ok(decodeEvent(JSON.parse(l))?.data)
})

// --- the real engine: restart and crashes -------------------------------------------------------------------

const ack = { send: (s: { emit(e: object): void }) => void setImmediate(() => s.emit({ t: 'ack' })),
  interrupt: (s: { emit(e: object): void }) => void setImmediate(() => s.emit({ t: 'end', outcome: 'interrupted' })) }
async function real(fn: (te: TestEngine, a: ReturnType<typeof scripted>) => Promise<void>) {
  // ponytail: the scripted adapter stands in for any CLI; queue rules do not depend on which.
  const a = scripted({ ...NATIVE, steer: 'restart' }, ack)
  const te = await openTestEngine({ adapters: { codex: a.adapter } })
  try {
    await chat(te, { agent: { provider: 'codex', model: 'm' } })
    await fn(te, a)
  } finally {
    await te.close()
  }
}
const sendTo = (te: TestEngine, id: string, text: string) => accepted(te.cmd('message.send', { conversationId: 'c1', messageId: id, text }))
const dlv = (te: TestEngine, m: string) => row(te, 'SELECT id FROM deliveries WHERE message_id = ?', m).id as string
const queueOf = (te: TestEngine) => te.engine.snapshot('c1')!.queue.filter((q) => q.state === 'queued').map((q) => [q.messageId, q.holdReason])

test('the queue survives a restart: order, text and the edit hold; then the batch goes in that order', async () => {
  await real(async (te, a) => {
    sendTo(te, 'm1', 'um')
    await te.idle()
    for (const [id, text] of [['m2', 'dois'], ['m3', 'tres'], ['m4', 'quatro']] as const) (te.clock.advance(5), sendTo(te, id, text))
    accepted(te.cmd('delivery.move', { deliveryId: dlv(te, 'm4'), beforeId: dlv(te, 'm2') }))
    accepted(te.cmd('delivery.edit', { deliveryId: dlv(te, 'm2'), text: 'dois!' }))
    accepted(te.cmd('delivery.edit', { deliveryId: dlv(te, 'm3'), editing: true }))
    const before = queueOf(te)
    await te.restart() // the running turn is cut by the boot; the queue stays as the person left it
    await te.idle()
    assert.deepEqual(queueOf(te).map((x) => x[0]), before.map((x) => x[0]))
    assert.equal(queueOf(te).find((x) => x[0] === 'm3')![1], 'editing')
    assert.equal(row(te, `SELECT text FROM messages WHERE id = 'm2'`).text, 'dois!')
    assert.equal(rows(te, `SELECT 1 FROM turns WHERE state IN ('starting','running')`).length, 0, 'nothing starts while m3 is edited')
    accepted(te.cmd('delivery.edit', { deliveryId: dlv(te, 'm3'), editing: false }))
    await te.idle()
    const text = a.got().at(-1)!
    assert.ok(text.indexOf('quatro') < text.indexOf('dois!') && text.indexOf('dois!') < text.indexOf('tres'), text)
  })
})

test('a crash right after each queue command leaves the invariants clean and the command applied', async () => {
  await real(async (te, a) => {
    sendTo(te, 'm1', 'um')
    await te.idle()
    sendTo(te, 'm2', 'dois')
    sendTo(te, 'm3', 'tres')
    // Stopped: each reopen recovers, and the held queue stays put between the steps.
    accepted(te.cmd('turn.stop', { turnId: row(te, 'SELECT id FROM turns').id }))
    await te.idle()
    const steps: [string, () => unknown][] = [
      ['move', () => te.cmd('delivery.move', { deliveryId: dlv(te, 'm3'), beforeId: dlv(te, 'm2') })],
      ['edit', () => te.cmd('delivery.edit', { deliveryId: dlv(te, 'm2'), editing: true })],
      ['cancel', () => te.cmd('delivery.cancel', { deliveryId: dlv(te, 'm2'), batchId: 'b1' })],
      ['restore', () => te.cmd('delivery.restore', { batchId: 'b1' })],
    ]
    for (const [what, step] of steps) {
      const fired = te.failAt('cmd.after_commit')
      assert.throws(step, Crash, what)
      await fired
      await te.crash() // checks the invariants on the reopened engine
    }
    assert.deepEqual(queueOf(te).map((x) => x[0]), ['m3', 'b1:r'], 'every command committed before the crash')
    // Retomar fila, and the engine dies right after the scheduler committed the start: the batch still goes, once, in pos order.
    const fired = te.failAt('pump.after_commit')
    assert.throws(() => te.cmd('queue.resume', { conversationId: 'c1' }), Crash)
    await fired
    await te.crash()
    await te.idle()
    assert.deepEqual(a.got().slice(1).map((x) => [x.indexOf('tres') >= 0 && x.indexOf('tres') < x.indexOf('dois'), x.split('dois').length]),
      [[true, 2]])
  })
})

// --- Reiniciar turno (restart: true) and the tool signature -------------------------------------------------

test('restart: first in line, the running turn stops now, never native; the queue is not held', (t) => {
  const s = setup(t, { caps: { claude: { steer: 'native' } } })
  const fx = (kind: string) => s.all('SELECT payload FROM effects WHERE kind = ?', kind).map((e) => JSON.parse(e.payload))
  s.base()
  s.send('m1', 'faz')
  const c = s.startNext()!
  s.send('q1', 'fila')
  const r = s.send('m2', 'muda', { mode: 'steer', restart: true })
  assert.equal(r.state, 'queued')
  assert.deepEqual(fx('steer'), [], 'never the native branch')
  assert.deepEqual(fx('interrupt'), [{ turnId: c.turnId }])
  assert.deepEqual(s.obj('SELECT mode, front, hold_reason FROM deliveries WHERE id = ?', r.deliveryId), { mode: 'steer', front: 1, hold_reason: null })
  assert.deepEqual(s.obj('SELECT state, hold_reason FROM deliveries WHERE message_id = ?', 'q1'), { state: 'queued', hold_reason: null })
  assert.deepEqual(order(s), ['m2', 'q1'])
  s.end(c.turnId, 'interrupted')
  assert.deepEqual(s.obj('SELECT state, end_reason FROM turns WHERE id = ?', c.turnId), { state: 'interrupted', end_reason: 'steered' })
  assert.match(s.startNext()!.input.text, /Pedido atual:\nmuda$/, 'it runs next, alone (after the handoff context)')
  assert.equal(s.snap().messages.find((m) => m.id === 'm2')!.steered, 'restart')

  // No active turn: a plain send. restart without a mode is a steer all the same.
  const n = setup(t)
  n.base()
  const r2 = n.send('m1', 'oi', { restart: true })
  assert.equal(n.obj('SELECT mode FROM deliveries WHERE id = ?', r2.deliveryId).mode, 'steer')
  assert.equal(n.startNext()!.input.text, 'oi')
  assert.equal(n.obj(`SELECT count(*) n FROM effects WHERE kind = 'interrupt'`).n, 0)

  // Already stopping by a person's stop: first in line, no second interrupt.
  const p = setup(t)
  p.base()
  p.send('m1', 'um')
  const c3 = p.startNext()!
  p.ok('turn.stop', { turnId: c3.turnId })
  const r3 = p.send('m2', 'dois', { mode: 'steer', restart: true })
  assert.deepEqual(p.obj('SELECT state, front, hold_reason FROM deliveries WHERE id = ?', r3.deliveryId), { state: 'queued', front: 1, hold_reason: null })
  assert.equal(p.obj(`SELECT count(*) n FROM effects WHERE kind = 'interrupt'`).n, 1)
  assert.equal(p.obj('SELECT end_reason FROM turns WHERE id = ?', c3.turnId).end_reason, null, 'still a person stop')
})

test('restart: idempotent by receipt and by messageId; a pending question is cancelled', (t) => {
  const s = setup(t, { caps: { claude: { steer: 'native' } } })
  s.base()
  s.send('m1', 'faz')
  const c = s.startNext()!
  s.f.request(c.turnId, { t: 'request', id: 'r1', kind: 'question', summary: 'Cor?',
    questions: [{ id: '0', text: 'Cor?', options: [{ label: 'Verde' }], multi: false }] })
  const raw = { id: 'cmd-restart', type: 'message.send', payload: { conversationId: 'c1', messageId: 'm2', text: 'muda', mode: 'steer', restart: true } }
  const one = command(s.ctx, raw)
  const two = command(s.ctx, raw)
  s.check()
  assert.ok('receipt' in one && 'receipt' in two && one.receipt.status === 'accepted')
  assert.deepEqual(two.receipt, one.receipt, 'the same receipt')
  const again = s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'muda', mode: 'steer', restart: true })
  assert.equal(again.deliveryId, (one.receipt.result as Record<string, string>).deliveryId)
  assert.equal(s.obj(`SELECT count(*) n FROM deliveries WHERE message_id = 'm2'`).n, 1)
  assert.equal(s.obj(`SELECT count(*) n FROM effects WHERE kind = 'interrupt'`).n, 1)
  const answer = s.all(`SELECT payload FROM effects WHERE kind = 'answer'`).map((e) => JSON.parse(e.payload))
  assert.deepEqual(answer.map((a) => [a.requestId, a.allow, a.cancelled]), [['r1', false, true]])
  assert.equal(s.obj('SELECT state FROM attention').state, 'cancelled')
})

test('tool sig: same name and input = same sig; another input differs; a command\'s description and timeout do not count; no input, no sig', (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'faz')
  const c = s.startNext()!
  const tool = (id: string, input?: unknown) => s.f.tool(c.turnId, { t: 'tool', phase: 'start', id, name: 'Bash', kind: 'command',
    ...(input !== undefined && { input }) })
  tool('u1', { command: 'ls' })
  tool('u2', { command: 'ls' })
  tool('u3', { command: 'pwd' })
  tool('u4')
  tool('u5', { command: 'ls', description: 'Lista os arquivos' }) // Claude and OpenCode rewrite it on each repeat
  tool('u6', { command: 'pwd', description: 'Lista os arquivos' })
  tool('u7', { command: 'ls', timeout: 120000 }) // does not change what runs
  const sig = Object.fromEntries(s.snap().tools.map((x) => [x.id, x.sig]))
  assert.match(sig.u1!, /^[0-9a-f]{12}$/)
  assert.equal(sig.u2, sig.u1)
  assert.notEqual(sig.u3, sig.u1)
  assert.equal(sig.u4, undefined)
  assert.equal(sig.u5, sig.u1)
  assert.equal(sig.u6, sig.u3)
  assert.equal(sig.u7, sig.u1)
  const live = readEvents(s.db).filter((e) => e.type === 'tool.changed').map((e) => (e.data as { view: { id: string; sig?: string } }).view)
  assert.equal(live.find((v) => v.id === 'u2')!.sig, sig.u1, 'tool.changed carries it too')
})

test('tool sig: a finished call counts its output, so re-reading a page that changes is not a loop', (t) => {
  const s = setup(t)
  s.base()
  s.send('m1', 'faz')
  const c = s.startNext()!
  const read = (id: string, output: string) => {
    s.f.tool(c.turnId, { t: 'tool', phase: 'start', id, name: 'browser_read', kind: 'other', input: { tab: 1 } })
    s.f.tool(c.turnId, { t: 'tool', phase: 'end', id, name: 'browser_read', kind: 'other', ok: true, output })
  }
  read('r1', 'Carregando...')
  read('r2', 'Jira: EOP-67')
  read('r3', 'Jira: EOP-67')
  const sig = Object.fromEntries(s.snap().tools.map((x) => [x.id, x.sig]))
  assert.notEqual(sig.r1, sig.r2, 'the page changed')
  assert.equal(sig.r2, sig.r3, 'same page again')
})

test('restart before the ack: the interrupt waits for the ack, then the same outcome', async () => {
  const a = scripted({ ...NATIVE }, { interrupt: (s) => void setImmediate(() => s.emit({ t: 'end', outcome: 'interrupted' })),
    send: (s, i) => void (i.text === 'muda' && setImmediate(() => s.emit({ t: 'ack' }))) })
  const te = await openTestEngine({ adapters: { codex: a.adapter } })
  try {
    await chat(te, { agent: { provider: 'codex', model: 'm' } })
    sendTo(te, 'm1', 'um')
    await until(() => a.sessions[0]?.sent.length === 1, 'the first write')
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'muda', mode: 'steer', restart: true }))
    await te.idle()
    assert.deepEqual([a.sessions[0]!.interrupts, a.sessions[0]!.steers.length], [0, 0], 'parked until the ack')
    a.sessions[0]!.emit({ t: 'ack' })
    await until(() => a.sessions.flatMap((s) => s.sent).length === 2, 'the restart runs')
    await te.idle()
    assert.equal(a.sessions[0]!.interrupts, 1)
    assert.deepEqual(a.got(), ['um', 'muda'])
    assert.deepEqual(rows(te, 'SELECT state, end_reason FROM turns ORDER BY rowid').map((x) => [x.state, x.end_reason])[0], ['interrupted', 'steered'])
    assert.equal(te.engine.snapshot('c1')!.messages.find((m) => m.id === 'm2')!.steered, 'restart')
  } finally {
    await te.close()
  }
})

test('restart: a crash right after the command commits restarts once, never twice', async () => {
  await real(async (te, a) => {
    sendTo(te, 'm1', 'um')
    await te.idle()
    const fired = te.failAt('cmd.after_commit')
    assert.throws(() => te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'muda', mode: 'steer', restart: true }), Crash)
    await fired
    await te.crash()
    await te.idle()
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'muda', mode: 'steer', restart: true }))
    await te.idle()
    assert.equal(a.got().filter((x) => x.includes('muda')).length, 1, 'the provider got it once')
    assert.equal(rows(te, `SELECT 1 FROM turns WHERE delivery_id = ?`, dlv(te, 'm2')).length, 1, 'one restart')
    assert.equal(rows(te, `SELECT 1 FROM deliveries WHERE message_id = 'm2'`).length, 1)
  })
})

test('routes: E3 modules mount behind the guards; 405 on a wrong method, 503 without the services; readJson limits', async () => {
  const te = await openTestEngine()
  const { kit: _kit, ...bare } = te.engine
  const servers = [makeApi(te.engine), makeApi({ ...bare, db: te.engine.db })]
  const up = await Promise.all(servers.map((api) => startServer({ port: 0, api: api.handle })))
  try {
    const at = (i: number, p: string, init?: RequestInit) => fetch(`http://127.0.0.1:${up[i]!.port}${p}`, init).then(async (r) => [r.status, await r.json()])
    assert.deepEqual(await at(0, '/api/worktrees'), [405, { error: 'method_not_allowed' }])
    assert.deepEqual(await at(1, '/api/conversations/x/diff'), [503, { error: 'unavailable' }])
    assert.deepEqual(await at(0, '/api/conversations/x/diff', { headers: { origin: 'http://evil.example' } }), [403, { error: 'forbidden_origin' }])
    // A bad escape in a path group is a 400 for every route (decoded once, before the route runs), never a 500.
    for (const p of ['/api/conversations/%E0%A4%A/diff', '/api/conversations/%E0%A4%A/file?path=a', '/api/conversations/%E0%A4%A/rewind?messageId=m',
      '/api/conversations/%E0%A4%A/git', '/api/projects/%zz/git', '/api/conversations/c1/actions/%E0%A4%A/output'])
      assert.deepEqual(await at(0, p), [400, { error: 'bad_path' }], p)
    assert.deepEqual(await at(0, '/api/conversations/%6E%6F%70%65/diff'), [404, { error: 'not_found' }], 'decoded: "nope"')
    // The mount reads a POST body once (readJson) before any route runs: its 415/400 answer for every POST route.
    assert.deepEqual(await at(0, '/api/worktrees', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }),
      [415, { error: 'unsupported_media_type' }])
    assert.deepEqual(await at(0, '/api/conversations/nope/git/commit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{no' }),
      [400, { error: 'bad_json' }])
    assert.deepEqual(await at(0, '/api/conversations/nope/git/commit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      [404, { error: 'not_found' }], 'a good body reaches the route')
  } finally {
    for (const [i, x] of up.entries()) (servers[i]!.close(), x.server.close(), x.server.closeAllConnections())
    await te.close()
  }
  const req = (body: string, type = 'application/json') => Object.assign(Readable.from([Buffer.from(body)]), { headers: { 'content-type': type } }) as never
  assert.deepEqual(await readJson(req('{"a":1}')), { a: 1 })
  await assert.rejects(readJson(req('{}', 'text/plain')), { status: 415 })
  await assert.rejects(readJson(req('{"a":"' + 'x'.repeat(100) + '"}'), 64), { status: 413 })
  await assert.rejects(readJson(req('{nope')), { status: 400 })
})
