import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ANSWER_MAX_CHARS } from '../shared/agentTools.js'
import { BRAND } from '../shared/brand.js'
import { format } from '../shared/i18n/index.js'
import { PROJECT_LOG_PATH, PROJECT_LOG_TITLE } from '../shared/projectLog.js'
import './api.js' // api and brain/routes import each other: load api first, as the engine does
import { closeMemory, openMemory } from './brain/memory.js'
import { appendNote } from './brain/routes.js'
import { closeVaults, openVault } from './brain/vault.js'
import { listConnectors } from './connectors.js'
import { fixedClock } from './clock.js'
import { m365Routes } from './m365Tools.js'
import type { AuthContext } from './devices.js'
import { openDb, readEvents } from './db.js'
import { accepted, run } from './testkit.js'
import { readSecretFile } from './secretFile.js'
import { checkInvariants } from './invariants.js'
import { armFailpoint, type Attention, type Caps, type CommandOf, type CommandType, DEFAULT_SETTINGS, type Delivery, type Effect, type LimitWindow, type Message,
  type ProviderId, type Session, type Turn } from './model.js'
import { enumeratePeriods } from '../shared/usageView.js'
import { recordHelperUsage } from './helperUsage.js'
import { accountHome, announceProviders, command, conversationSnapshot, facts, guestOfAgent, helperLogin, limitGone, state, type StoreCtx, taskNotRun, usageReport, worktreesDir } from './store.js'
import { pump as schedulePump } from './scheduler.js'
import { guestOf as guestOfDevice, replacePerson, replaceProof, revokePerson } from './shares.js'

const CAPS: Caps = { verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true, compact: 'native',
  usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: [] }

function setup(t: test.TestContext, o: { caps?: Partial<Record<ProviderId, Partial<Caps>>> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-store-'))
  const db = openDb(path.join(dir, 'engine.db'))
  t.after(() => (closeMemory(), closeVaults(dir), db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  const clock = fixedClock()
  let closing = false
  const ctx: StoreCtx = { db, clock, env: {}, chatsDir: path.join(dir, 'chats'), dataDir: dir, settings: () => DEFAULT_SETTINGS,
    caps: (p) => ({ ...CAPS, ...o.caps?.[p] }), bin: () => undefined, closing: () => closing,
    detected: () => ({ claude: { found: true, path: '/bin/claude', version: '2.1.302' } }) }
  const live = new Set<string>()
  const f = facts(ctx)
  let n = 0
  const check = () => assert.deepEqual(checkInvariants(db, live), [])
  const cmd = <K extends CommandType>(type: K, payload: CommandOf<K>['payload'], id = `cmd${++n}`) => {
    const r = command(ctx, { id, type, payload })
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
  const obj = (sql: string, ...a: (string | number)[]) => ({ ...db.prepare(sql).get(...a) })
  const row = <T,>(sql: string, ...a: (string | number)[]) => db.prepare(sql).get(...a) as T
  const rows = <T>(sql: string, ...a: (string | number)[]) => db.prepare(sql).all(...a) as T[]
  /** What pump() does: queued deliveries of the conversation become one startTurn. */
  const pump = (conversationId = 'c1', provider: ProviderId = 'claude') => {
    const ds = rows<Delivery>(`SELECT * FROM deliveries WHERE conversation_id = ? AND state = 'queued' AND hold_reason IS NULL`, conversationId)
    db.prepare(`UPDATE deliveries SET state = 'starting' WHERE id IN (${ds.map(() => '?').join(',')})`).run(...ds.map((d) => d.id))
    const r = db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, 0, 0)`)
      .run(ds[0]!.lane, JSON.stringify({ deliveryIds: ds.map((d) => d.id), provider }))
    return Number(r.lastInsertRowid)
  }
  /** Runs a turn up to "acked and streaming", as the runtime would. */
  const start = (conversationId = 'c1', provider: ProviderId = 'claude') => {
    const eid = pump(conversationId, provider)
    const c = f.claimStart(eid)!
    live.add(c.open.sessionRowId)
    assert.equal(f.markSent(c.turnId, c.sent), true)
    f.effectDone(eid)
    f.acked(c.turnId)
    check()
    return { ...c, eid }
  }
  const base = () => {
    ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
    ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  }
  return { dir, db, ctx, clock, f, live, check, cmd, ok, no, obj, row, rows, pump, start, base, setClosing: (v: boolean) => void (closing = v) }
}

test('receipts: replay, reuse, bad, closing, refusals stay refused', (t) => {
  const s = setup(t)
  s.base()
  const send = { conversationId: 'c1', messageId: 'm1', text: 'oi' }
  const first = s.cmd('message.send', send, 'X')
  const events = s.rows('SELECT seq FROM events').length
  const again = s.cmd('message.send', send, 'X')
  assert.ok('receipt' in first && 'receipt' in again)
  assert.deepEqual(again.receipt, first.receipt)
  assert.equal(again.replayed, true)
  assert.equal(s.rows('SELECT seq FROM events').length, events, 'a replay writes nothing')
  assert.deepEqual(s.cmd('message.send', { ...send, text: 'outro' }, 'X'), { error: 'command_id_reused' })
  // Same message id under another command id: still one message, one delivery.
  const other = s.cmd('message.send', send, 'Y')
  assert.ok('receipt' in other && other.receipt.result!.deliveryId === first.receipt.result!.deliveryId)
  assert.equal(s.row<{ n: number }>('SELECT count(*) n FROM deliveries').n, 1)

  for (const bad of [{}, { id: 'z', type: 'nope', payload: {} }, { id: 'z', type: 'turn.stop', payload: { turnId: 1 } },
    { id: 'z', type: 'turn.stop', payload: { turnId: 't', extra: 1 } }, { id: '', type: 'turn.stop', payload: { turnId: 't' } }])
    assert.deepEqual(command(s.ctx, bad), { error: 'bad_command' })
  assert.equal(s.row<{ n: number }>(`SELECT count(*) n FROM receipts WHERE command_id = 'z'`).n, 0)

  assert.equal(s.no('message.send', { conversationId: 'c9', messageId: 'm9', text: 'x' }), 'not_found')
  const refused = s.cmd('message.send', { conversationId: 'c2', messageId: 'm2', text: 'x' }, 'R')
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  assert.deepEqual(s.cmd('message.send', { conversationId: 'c2', messageId: 'm2', text: 'x' }, 'R'), { ...refused, replayed: true })
  const before = s.rows('SELECT seq FROM events').length
  assert.equal(s.no('turn.rewind', { turnId: 'anything' }), 'rewind_unsupported')
  assert.equal(s.rows('SELECT seq FROM events').length, before)

  s.setClosing(true)
  assert.deepEqual(s.cmd('message.send', { conversationId: 'c1', messageId: 'm3', text: 'x' }, 'Z'), { error: 'closing' })
  assert.ok('receipt' in s.cmd('message.send', send, 'X'), 'replays still answer while closing')
  assert.equal(s.row<{ n: number }>(`SELECT count(*) n FROM receipts WHERE command_id = 'Z'`).n, 0)
  for (const e of readEvents(s.db)) assert.ok((e.data as { commandId?: string }).commandId, 'command events name their command')
})

test('agents and conversations', (t) => {
  const s = setup(t)
  assert.deepEqual(s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' }), { agentId: 'a1', model: 'sonnet' })
  assert.equal(s.ok('agent.create', { agentId: 'a2', name: 'Bia', provider: 'codex' }).model, null)
  assert.equal(s.no('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' }), 'exists')
  assert.equal(s.no('agent.create', { agentId: 'a3', name: 'x', provider: 'claude', instructions: 'x'.repeat(8193) }), 'instructions_too_long')
  s.ok('agent.update', { agentId: 'a2', provider: 'claude', level: 'full', fallbacks: [{ provider: 'codex' }] })
  assert.deepEqual(s.obj('SELECT provider, model, level, fallbacks FROM agents WHERE id = ?', 'a2'),
    { provider: 'claude', model: 'sonnet', level: 'full', fallbacks: '[{"provider":"codex"}]' })
  const c = s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  assert.ok(fs.statSync(c.cwd).isDirectory())
  assert.equal(s.no('conversation.create', { conversationId: '../x', agentId: 'a1' }), 'bad_id')
  assert.equal(s.no('conversation.create', { conversationId: 'c2', agentId: 'nope' }), 'agent_not_found')
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: '  Olá\n  mundo  ' })
  assert.equal(s.row<{ title: string }>('SELECT title FROM conversations').title, 'Olá mundo')
  assert.equal(s.no('message.send', { conversationId: 'c1', messageId: 'm2', text: '   ' }), 'empty')
})

test('a full turn: claim, send once, ack, stream, tool, question, usage, end', (t) => {
  const s = setup(t)
  s.base()
  const sent = s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  assert.equal(sent.state, 'queued')
  const eid = s.pump()
  const c = s.f.claimStart(eid)!
  assert.equal(s.f.claimStart(eid), null, 'an effect is claimed once')
  s.live.add(c.open.sessionRowId)
  assert.equal(c.open.started, false)
  assert.match(c.open.nativeId!, /^[0-9a-f-]{36}$/)
  assert.equal(c.open.model, 'sonnet')
  assert.equal(c.open.level, 'ask')
  assert.equal(c.input.text, 'oi')
  assert.deepEqual(c.sent.deliveryIds, [sent.deliveryId])
  assert.equal(s.f.markSent(c.turnId, c.sent), true)
  assert.equal(s.f.markSent(c.turnId, c.sent), false, 'the sends key refuses a second delivery to the session')
  assert.equal(s.row<{ n: number }>('SELECT count(*) n FROM sends').n, 1)
  s.f.effectDone(eid)
  assert.ok(s.row<Turn>('SELECT * FROM turns').written_at !== null)
  s.f.acked(c.turnId)
  assert.equal(s.row<Turn>('SELECT * FROM turns').state, 'running')
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries').state, 'running')
  s.f.text(c.turnId, 'ol')
  s.f.text(c.turnId, 'á')
  const m = s.row<Message>(`SELECT * FROM messages WHERE author = 'agent'`)
  assert.deepEqual([m.text, m.rev, m.status], ['olá', 1, 'streaming'])
  s.f.tool(c.turnId, { t: 'tool', phase: 'start', id: 'k1', name: 'Bash', kind: 'command', summary: 'ls' })
  assert.deepEqual(s.obj('SELECT acted, acted_outward, open_tools FROM turns'), { acted: 1, acted_outward: 1, open_tools: '[{"id":"k1","name":"Bash","summary":"ls"}]' })
  s.f.tool(c.turnId, { t: 'tool', phase: 'end', id: 'k1', name: 'Bash', kind: 'command', ok: true })
  assert.equal(s.row<Turn>('SELECT * FROM turns').open_tools, '[]')
  const att = s.f.request(c.turnId, { t: 'request', id: 'q1', kind: 'approval', summary: 'Bash: ls' })
  assert.equal(s.f.request(c.turnId, { t: 'request', id: 'q1', kind: 'approval', summary: 'Bash: ls' }), att)
  assert.deepEqual(s.ok('attention.answer', { attentionId: att, decision: 'allow' }), { attentionId: att, state: 'answered' })
  assert.equal(s.no('attention.answer', { attentionId: att, decision: 'deny' }), 'not_pending')
  const ans = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'answer'`)
  assert.deepEqual(JSON.parse(ans.payload), { attentionId: att, turnId: c.turnId, requestId: 'q1', allow: true })
  // The AI withdraws a request: its card closes with nothing sent back; one already answered stays as it was.
  const gone = s.f.request(c.turnId, { t: 'request', id: 'q2', kind: 'approval', summary: 'Bash: pwd', toolId: 'k2' })
  for (const id of ['q1', 'q2', 'q9']) s.f.requestGone(c.turnId, id)
  assert.deepEqual(s.rows('SELECT id, state, closed_at IS NOT NULL closed FROM attention ORDER BY rowid').map((r) => ({ ...r as object })), [{ id: att, state: 'answered', closed: 1 }, { id: gone, state: 'cancelled', closed: 1 }])
  assert.equal(s.rows(`SELECT 1 FROM effects WHERE kind = 'answer'`).length, 1)
  assert.equal((readEvents(s.db).at(-1)!.data as { attention: { state: string } }).attention.state, 'cancelled')
  // A hook of the person's allowed it instead: it ran, so how it ended is its own.
  s.f.tool(c.turnId, { t: 'tool', phase: 'end', id: 'k2', name: 'Bash', kind: 'command', ok: false })
  assert.equal(s.row<{ state: string }>(`SELECT state FROM tool_calls WHERE id = 'k2'`).state, 'failed')
  s.f.usage(c.turnId, { input: 10, output: 5, costUsd: 0.01, contextTokens: 25_000, cacheTtlMs: 300_000 }, false)
  s.f.ended(c.turnId, { outcome: 'completed' })
  s.check()
  assert.deepEqual(s.obj('SELECT state, ended_at IS NOT NULL ended FROM turns'), { state: 'completed', ended: 1 })
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries').state, 'done')
  assert.equal(s.row<Message>(`SELECT * FROM messages WHERE author = 'agent'`).status, 'done')
  assert.equal(s.row<Session>('SELECT * FROM sessions').seen_n, m.n)

  const snap = conversationSnapshot(s.ctx, 'c1')!
  assert.deepEqual(snap.messages.map((x) => [x.author, x.text]), [['person', 'oi'], ['agent', 'olá']])
  assert.deepEqual([snap.queue, snap.turn, snap.attention.map((a) => [a.state, a.decidedBy])], [[], null, [['answered', 'person'], ['cancelled', null]]]) // E2: closed questions of the page's turns stay (history)
  assert.equal(snap.session!.compactChip, null)
  s.clock.advance(300_001)
  assert.deepEqual(conversationSnapshot(s.ctx, 'c1')!.session!.compactChip, { tokens: 25_000 })
  assert.equal(conversationSnapshot(s.ctx, 'c1', snap.messages[1]!.n, 1)!.hasMore, false)
  assert.equal(conversationSnapshot(s.ctx, 'nope'), null)

  const u = usageReport(s.ctx, { days: 30, tzOffsetMin: -180 })
  assert.equal(u.calls.agent, 1)
  assert.deepEqual({ ...u.byAgent[0] }, { agentId: 'a1', model: 'sonnet', turns: 1, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.01, unknownCost: 0 })
  assert.deepEqual(u.byDay.map((d) => d.day), ['2025-12-31'], 'midnight UTC is still the 31st three hours west')
  assert.deepEqual([u.byDay[0]!.input, u.byDay[0]!.output], [10, 5], 'tokens per day')
  assert.deepEqual(u.byProject!.map((p) => ({ ...p })), [{ projectId: null, turns: 1, tokens: 15, costUsd: 0.01 }])
  assert.equal(u.sessions, 1)
  assert.deepEqual(u.byProvider!.map((p) => [p.provider, p.sessions, p.input, p.costUsd]), [['claude', 1, 10, 0.01]])
  assert.deepEqual(u.byPeriod!.map((p) => [p.period, p.provider, p.output]), [['2025-12-31', 'claude', 5]])
  assert.deepEqual(usageReport(s.ctx, { days: 1, tzOffsetMin: -180, hourly: true }).byPeriod!.map((p) => p.period), ['2025-12-31T21'])
  const st = state(s.ctx)
  assert.deepEqual(st.providers.find((p) => p.id === 'claude')!.status, 'ok')
  assert.equal(st.providers.find((p) => p.id === 'codex')!.status, 'missing')
  assert.equal(st.conversations[0]!.title, 'oi')
  assert.equal(st.agents[0]!.model, 'sonnet')

  // Second turn: the session started, instructions changed once -> a one-time note.
  s.f.sessionId(c.open.sessionRowId, c.open.nativeId!)
  s.ok('agent.update', { agentId: 'a1', instructions: 'Seja breve.' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'de novo' })
  const c2 = s.start()
  assert.equal(c2.open.started, true)
  assert.equal(c2.open.sessionRowId, c.open.sessionRowId, 'same session is resumed')
  assert.match(c2.input.text, /de novo\n\n\[Nota: .*Seja breve\./)
  s.f.ended(c2.turnId, { outcome: 'completed' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm3', text: 'mais' })
  const c3 = s.start()
  assert.equal(c3.input.text, 'mais', 'the note goes once')
  s.f.ended(c3.turnId, { outcome: 'completed' })
  assert.equal(usageReport(s.ctx, { days: 1, tzOffsetMin: 0 }).calls.agent, 3, 'every turn leaves one usage row')
})

test('stop: deny pending questions first, hold the lane until the next message', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'conta até 300' })
  const c = s.start()
  const att = s.f.request(c.turnId, { t: 'request', id: 'q1', kind: 'approval', summary: 'Bash' })
  const q = s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'depois' })
  assert.deepEqual(s.ok('turn.stop', { turnId: c.turnId }), { turnId: c.turnId, state: 'stopping' })
  assert.equal(s.ok('turn.stop', { turnId: c.turnId }).already, true)
  assert.equal(s.row<{ state: string }>('SELECT state FROM attention WHERE id = ?', att).state, 'cancelled')
  const fx = s.rows<Effect>(`SELECT * FROM effects WHERE kind IN ('answer','interrupt') ORDER BY id`)
  assert.deepEqual(fx.map((e) => [e.kind, JSON.parse(e.payload).allow]), [['answer', false], ['interrupt', undefined]])
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', q.deliveryId).hold_reason, 'stopped')
  s.f.ended(c.turnId, { outcome: 'interrupted' })
  s.check()
  assert.deepEqual(s.obj('SELECT state, reason FROM deliveries WHERE message_id = ?', 'm1'), { state: 'interrupted', reason: 'stopped' })
  assert.equal(s.row<Turn>('SELECT * FROM turns').end_reason, 'stopped')
  s.ok('message.send', { conversationId: 'c1', messageId: 'm3', text: 'segue' })
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', q.deliveryId).hold_reason, null)
})

test('steer: native goes into the running turn, restart interrupts and runs next', (t) => {
  const s = setup(t, { caps: { codex: { steer: 'native' } } })
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'codex' })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'faz' })
  const c = s.start('c1', 'codex')
  const st = s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'e também', mode: 'steer' })
  assert.equal(st.state, 'starting')
  const fx = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'steer'`)
  assert.equal(fx.dedupe_key, `steer:${st.deliveryId}`)
  s.db.prepare(`UPDATE effects SET state = 'running' WHERE id = ?`).run(fx.id)
  assert.equal(s.f.markSent(c.turnId, { deliveryIds: [st.deliveryId], seenN: 0 }), true)
  s.f.effectDone(fx.id)
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', st.deliveryId).state, 'running')
  s.f.ended(c.turnId, { outcome: 'completed' })
  assert.deepEqual(s.rows<Delivery>('SELECT * FROM deliveries ORDER BY created_at, rowid').map((d) => d.state), ['done', 'done'])

  // A steer the turn ended before sending goes back to the queue.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm3', text: 'outra' })
  const c2 = s.start('c1', 'codex')
  const st2 = s.ok('message.send', { conversationId: 'c1', messageId: 'm4', text: 'mudou', mode: 'steer' })
  s.f.ended(c2.turnId, { outcome: 'completed' })
  s.check()
  assert.deepEqual(s.obj('SELECT state, front, turn_id FROM deliveries WHERE id = ?', st2.deliveryId), { state: 'queued', front: 1, turn_id: null })

  const r = setup(t) // claude: restart
  r.base()
  r.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'faz' })
  const rc = r.start()
  const rs = r.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'mudou', mode: 'steer' })
  assert.deepEqual(r.obj('SELECT state, front FROM deliveries WHERE id = ?', rs.deliveryId), { state: 'queued', front: 1 })
  assert.equal(r.row<Turn>('SELECT * FROM turns').state, 'stopping')
  assert.equal(r.row<Effect>(`SELECT * FROM effects WHERE kind = 'interrupt'`).dedupe_key, `interrupt:${rc.turnId}`)
  r.f.ended(rc.turnId, { outcome: 'interrupted' })
  assert.deepEqual(r.obj('SELECT state, reason FROM deliveries WHERE message_id = ?', 'm1'), { state: 'interrupted', reason: 'steered' })
  assert.equal(r.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', rs.deliveryId).hold_reason, null, 'a steer is not held by its own interrupt')
})

test('failures: policy decides unless the turn acted; rests, notices and rest.clear', (t) => {
  const resetsAt = Date.UTC(2026, 0, 1) + 3_600_000
  const until = resetsAt + 30_000 // the limit rest ends 30 s after the provider's reset
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  const c = s.start()
  s.f.ended(c.turnId, { outcome: 'failed', failure: { class: 'limit', message: 'usage limit', source: 'protocol', resetsAt } })
  s.check()
  assert.deepEqual(s.obj('SELECT state, hold_reason, hold_until, tried FROM deliveries'),
    { state: 'queued', hold_reason: 'rest', hold_until: until, tried: '["claude/sonnet"]' })
  assert.deepEqual(s.obj('SELECT provider, model, reason FROM rests'), { provider: 'claude', model: '', reason: 'limit' })
  assert.equal(JSON.parse(s.row<Message>(`SELECT * FROM messages WHERE kind = 'notice'`).meta).code, 'limit')
  assert.equal(conversationSnapshot(s.ctx, 'c1')!.rests.length, 1)
  s.ok('rest.clear', { provider: 'claude' })
  assert.equal(s.rows('SELECT * FROM rests').length, 0)
  assert.deepEqual(s.obj('SELECT hold_reason, hold_until FROM deliveries'), { hold_reason: null, hold_until: null })

  // Acted: failed whatever the policy says. (pickTarget never sends m1 to the target it tried; this stub pump would.)
  s.ok('delivery.cancel', { deliveryId: c.sent.deliveryIds[0]! })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'outra' })
  const c2 = s.start()
  s.f.text(c2.turnId, 'parte')
  s.f.ended(c2.turnId, { outcome: 'failed', failure: { class: 'provider', message: '500', source: 'status' } })
  assert.equal(s.row<Delivery>(`SELECT * FROM deliveries WHERE message_id = 'm2'`).state, 'failed')
  assert.equal(s.row<Message>(`SELECT * FROM messages WHERE author = 'agent'`).status, 'failed')
})

test('start failures and lost processes', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  // Failed before markSent: nothing reached the provider; the policy decides (a protocol failure: no switch, failed).
  const eid = s.pump()
  const c = s.f.claimStart(eid)!
  s.live.add(c.open.sessionRowId)
  s.f.effectDone(eid, { class: 'protocol', message: 'bad frame', source: 'protocol' })
  s.check()
  assert.deepEqual(s.obj('SELECT state, reason FROM deliveries'), { state: 'failed', reason: null })
  assert.equal(JSON.parse(s.row<Turn>('SELECT * FROM turns').failure!).class, 'protocol')
  assert.equal(s.ok('delivery.resend', { deliveryId: c.sent.deliveryIds[0]!, messageId: 'm1b' }).state, 'queued')

  // Process gone after the ack, session never started: onLost repeats once in a fresh session; usage row still written.
  const c2 = s.start()
  s.f.text(c2.turnId, 'meio')
  s.f.lost(c2.turnId, { stderrTail: 'boom', reason: 'exit' })
  s.check()
  const t2 = s.row<Turn>('SELECT * FROM turns WHERE id = ?', c2.turnId)
  assert.deepEqual([t2.state, JSON.parse(t2.failure!).class], ['failed', 'crashed'])
  assert.equal(s.row<Message>(`SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, c2.turnId).status, 'interrupted')
  assert.deepEqual(s.obj(`SELECT state, attempt FROM deliveries WHERE message_id = 'm1b'`), { state: 'queued', attempt: 1 })
  assert.equal(s.row<{ n: number }>('SELECT count(*) n FROM usage WHERE turn_id = ?', c2.turnId).n, 1)
  s.ok('delivery.cancel', { deliveryId: s.row<Delivery>(`SELECT * FROM deliveries WHERE message_id = 'm1b'`).id })

  // No ack in time: uncertain, offered to resend exactly once.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'chegou?' })
  const e3 = s.pump()
  const c3 = s.f.claimStart(e3)!
  s.f.markSent(c3.turnId, c3.sent)
  s.f.effectDone(e3)
  s.f.lost(c3.turnId, { stderrTail: '', reason: 'ack_timeout' })
  s.check()
  assert.equal(s.row<Turn>('SELECT * FROM turns WHERE id = ?', c3.turnId).end_reason, 'uncertain')
  const d3 = c3.sent.deliveryIds[0]!
  assert.ok(conversationSnapshot(s.ctx, 'c1')!.queue.some((q) => q.deliveryId === d3 && q.reason === 'uncertain'))
  s.ok('delivery.resend', { deliveryId: d3, messageId: 'm2b' })
  assert.equal(s.no('delivery.resend', { deliveryId: d3, messageId: 'm2c' }), 'already_resent')
  assert.equal(s.row<Message>(`SELECT * FROM messages WHERE id = 'm2b'`).text, 'chegou?')
})

test('archive, cancel, compact', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  const c = s.start()
  assert.equal(s.no('conversation.archive', { conversationId: 'c1', archived: true }), 'busy')
  assert.equal(s.no('session.compact', { conversationId: 'c1' }), 'busy')
  const q = s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'fila' })
  assert.equal(s.no('delivery.cancel', { deliveryId: c.sent.deliveryIds[0]! }), 'not_queued')
  s.f.ended(c.turnId, { outcome: 'completed' })
  s.ok('delivery.cancel', { deliveryId: q.deliveryId })
  assert.equal(s.ok('session.compact', { conversationId: 'c1' }).mode, 'native')
  assert.deepEqual(s.obj(`SELECT kind, message_id, pin_session IS NOT NULL pinned FROM deliveries WHERE kind = 'compact'`),
    { kind: 'compact', message_id: null, pinned: 1 })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm3', text: 'mais' })
  s.ok('conversation.archive', { conversationId: 'c1', archived: true })
  assert.deepEqual(s.rows<Delivery>(`SELECT * FROM deliveries WHERE state = 'cancelled' AND reason = 'closed'`).length, 2)
  assert.equal(s.row<Session>('SELECT * FROM sessions').retired_reason, 'archived')
  assert.equal(s.no('message.send', { conversationId: 'c1', messageId: 'm4', text: 'x' }), 'archived')
  s.ok('conversation.archive', { conversationId: 'c1', archived: false }) // back paused: never a bubble that looks sent
  assert.deepEqual(s.rows<Delivery>(`SELECT * FROM deliveries WHERE state = 'queued'`).map((d) => d.hold_reason), ['stopped'])
  assert.equal(s.rows(`SELECT 1 FROM messages WHERE text = 'mais' AND deleted_batch IS NULL`).length, 1)
  s.ok('conversation.archive', { conversationId: 'c1', archived: true })

  const h = setup(t, { caps: { claude: { compact: 'handoff' } } })
  h.base()
  assert.equal(h.no('session.compact', { conversationId: 'c1' }), 'no_session')
  h.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  h.f.ended(h.start().turnId, { outcome: 'completed' })
  assert.equal(h.ok('session.compact', { conversationId: 'c1' }).mode, 'handoff')
  assert.equal(h.row<Session>('SELECT * FROM sessions').retired_reason, 'compact_handoff')
})

/** "Guardar e resumir": c1 with one finished turn, and helpers to run what the command queued. */
function shrinkSetup(t: test.TestContext, caps: Partial<Caps>, extra: Partial<Record<ProviderId, Partial<Caps>>> = {}) {
  const s = setup(t, { caps: { claude: caps, ...extra } })
  s.base()
  const send = (id: string, text: string) => s.ok('message.send', { conversationId: 'c1', messageId: id, text })
  const reply = (text: string, contextTokens = 250_000) => {
    const c = s.start()
    s.f.sessionId(c.open.sessionRowId, 'n-' + c.open.sessionRowId)
    if (text) s.f.text(c.turnId, text)
    s.f.usage(c.turnId, { contextTokens }, false)
    s.f.ended(c.turnId, { outcome: 'completed' })
    s.clock.advance(1_000)
    return c
  }
  send('m1', 'primeiro fato: a porta é 4711')
  reply('anotado')
  const notices = () => s.rows<{ meta: string }>(`SELECT meta FROM messages WHERE kind = 'notice' ORDER BY n`).map((m) => JSON.parse(m.meta) as { code: string; params?: Record<string, any> })
  const file = path.join(s.dir, 'brain', 'geral', 'resumos', 'c1.md')
  const note = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
  const queued = (kind: string) => s.rows<Delivery>(`SELECT * FROM deliveries WHERE state = 'queued' AND kind = ?`, kind)
  const open = () => s.row<{ n: number }>(`SELECT count(*) n FROM sessions WHERE state = 'open'`).n
  const save = () => s.ok('session.compact', { conversationId: 'c1', save: true }).mode
  return { ...s, send, reply, notices, note, queued, open, save }
}

test('Guardar e resumir, memo first: note, then the compaction ahead of a waiting message, then the notes once', (t) => {
  const s = shrinkSetup(t, {})
  s.db.prepare(`UPDATE conversations SET title = 'Site: preços?'`).run()
  assert.equal(s.save(), 'memo')
  const c = s.start()
  assert.ok(c.input.text.startsWith(format('pt-BR', 'compact.ask')) && c.input.text.includes('Não use ferramentas'))
  s.send('m2', 'e agora?')
  assert.equal(s.send('m3', 'já').state, 'queued')
  s.f.text(c.turnId, 'Decisão: porta 4711. @Ana chave sk-abcdefghijklmnopqrstuvwx')
  s.f.usage(c.turnId, { contextTokens: 251_000 }, false)
  s.f.ended(c.turnId, { outcome: 'completed' })
  assert.match(s.note()!, /^# Site: preços\?\n\n## \d{4}-\d\d-\d\d \d\d:\d\d\nDecisão: porta 4711\. @Ana chave <redacted>\n$/)
  const next = () => { // only the delivery the scheduler picks
    schedulePump(s.db, s.clock)
    const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending'`)
    const x = s.f.claimStart(e.id)!
    assert.equal(s.f.markSent(x.turnId, x.sent), true)
    s.f.effectDone(e.id)
    s.f.acked(x.turnId)
    return x
  }
  const k = next()
  assert.equal(k.input.compact, true)
  assert.equal(k.open.sessionRowId, c.open.sessionRowId)
  s.f.usage(k.turnId, { contextTokens: 18_000 }, false)
  s.f.ended(k.turnId, { outcome: 'completed' })
  const { memo, turn, ...line } = s.notices().at(-1)!.params!
  assert.deepEqual([s.notices().at(-1)!.code, line], ['compacted', { before: 251_000, after: 18_000, note: 'resumos/c1.md', scope: 'geral' }])
  assert.ok(memo && turn === k.turnId)
  const after = next()
  assert.ok(after.input.text.startsWith('e agora?\n\njá') && after.input.text.includes('Decisão: porta 4711') && after.input.text.includes('chat "this"'))
  s.f.ended(after.turnId, { outcome: 'completed' })
  s.send('m4', 'mais uma')
  assert.equal(next().input.text, 'mais uma', 'the notes go once')
})

test('Guardar e resumir on a hand-over provider: the memo always reaches the new session, once, and never with a /command', (t) => {
  const s = shrinkSetup(t, { compact: 'handoff' })
  assert.equal(s.save(), 'memo')
  const c = s.start()
  s.send('m2', `longo ${'x'.repeat(16_000)}`) // typed before the memo's first word, and over the hand-over budget
  s.f.text(c.turnId, 'MEMO-1')
  assert.equal(s.open(), 1, 'nothing is retired before the note exists')
  s.f.ended(c.turnId, { outcome: 'completed' })
  assert.equal(s.open(), 0)
  assert.ok(s.note()!.includes('MEMO-1'))
  assert.deepEqual([s.notices().at(-1)!.code, s.notices().at(-1)!.params!.before], ['compacted', undefined], 'no size to show')
  const n = s.start()
  assert.equal(n.input.text.split('MEMO-1').length, 2)
  s.f.ended(n.turnId, { outcome: 'completed' })

  const k = shrinkSetup(t, { compact: 'handoff' })
  k.save()
  k.reply('MEMO-2')
  k.send('m2', '/status')
  assert.ok(!k.reply('ok').input.text.includes('chat "this"'))
  k.send('m3', 'oi')
  const first = k.reply('ok').input.text
  assert.equal(first.split('MEMO-2').length, 2)
})

test('Guardar e resumir: a first message that fails before any output carries the memo again when it is retried', (t) => {
  const failed = (cls: 'session_lost' | 'auth') => ({ outcome: 'failed' as const, failure: { class: cls, message: '', source: 'status' as const } })
  for (const compact of ['handoff', 'native'] as const) for (const cls of ['session_lost', 'auth'] as const) {
    const s = shrinkSetup(t, { compact })
    s.save()
    s.reply('MEMO-9')
    if (compact === 'native') s.reply('')
    s.send('m2', `longo ${'x'.repeat(16_000)}`)
    const told = (text: string) => assert.deepEqual([text.split('MEMO-9').length, text.includes('chat "this"')], [2, true], `${compact} ${cls}`)
    const first = s.start()
    told(first.input.text)
    s.f.ended(first.turnId, failed(cls))
    if (cls === 'auth') s.ok('delivery.resend', { deliveryId: first.input.deliveryIds[0]!, messageId: 'm2b' })
    told(s.reply('ok').input.text)
    s.send('m3', 'oi')
    assert.ok(!s.reply('ok').input.text.includes('chat "this"'), 'answered: not told again')
  }
})

test('Guardar e resumir: password-like text is masked in the note, and never makes the save fail', (t) => {
  for (const [secret, value] of [['password = "hunter2hunter2"', 'hunter2'], ['api_key: "abcdEFGH12345678ijkl"', 'abcdEFGH'],
    ['postgres://app:segredo99@db.local/x', 'segredo99'], ['-----BEGIN CERTIFICATE-----\nMIIB1\n-----END CERTIFICATE-----', 'MIIB1'],
    ['commit 0123456789abcdef0123456789abcdef01234567 da api', '']] as const) {
    const s = shrinkSetup(t, { compactSummary: true })
    s.save()
    s.f.ended(s.start().turnId, { outcome: 'completed', summary: `Antes\n${secret}\nDepois` })
    assert.equal(s.notices().at(-1)!.params!.note, 'resumos/c1.md', secret)
    const note = s.note()!
    assert.ok(note.includes('Antes') && note.includes('Depois'))
    if (value) assert.ok(!note.includes(value) && note.includes('<redacted>'), note)
    else assert.ok(note.includes(secret), 'a commit hash stays')
  }
})

test('Guardar e resumir: a memo that failed, stopped, came empty, lost its session or could not be saved changes nothing', (t) => {
  const memo = (o: { run(s: ReturnType<typeof shrinkSetup>, turnId: string): void }, caps: Partial<Caps> = {}) => {
    const s = shrinkSetup(t, caps)
    s.save()
    const c = s.start()
    o.run(s, c.turnId)
    assert.deepEqual([s.queued('compact').length, s.queued('message').length, s.open(), s.note()], [0, 0, 1, null])
    assert.equal(s.row<{ id: string }>(`SELECT id FROM sessions WHERE state = 'open'`).id, c.open.sessionRowId)
    return s.notices().at(-1)?.code
  }
  // context_overflow and limit would retry in a new session, or on another AI.
  for (const cls of ['context_overflow', 'session_lost', 'limit', 'network'] as const)
    assert.equal(memo({ run: (s, id) => s.f.ended(id, { outcome: 'failed', failure: { class: cls, message: '', source: 'status' } }) }), 'compact_unsaved')
  assert.equal(memo({ run: (s, id) => s.f.ended(id, { outcome: 'completed' }) }), 'compact_unsaved')
  assert.equal(memo({ run: (s, id) => (s.f.text(id, 'meio'), s.ok('turn.stop', { turnId: id }), s.f.ended(id, { outcome: 'interrupted' })) }), undefined)
  assert.equal(memo({ run: (s, id) => (s.f.text(id, 'meio'), s.f.lost(id, { stderrTail: '', reason: 'exit' })) }), 'compact_unsaved')
  assert.equal(memo({ run: (s, id) => {
    const v = openVault({ data: s.dir, chats: s.ctx.chatsDir }, 'geral')
    fs.writeFileSync(path.join(v.dir, 'resumos'), 'a file where the folder goes')
    s.f.text(id, 'MEMO')
    s.f.ended(id, { outcome: 'completed' })
  } }), 'compact_unsaved')
  // Asked in another session than the one that answered.
  assert.equal(memo({ run: (s, id) => {
    s.db.prepare(`UPDATE messages SET meta = '{"memo":"other"}' WHERE meta LIKE '%"memo"%'`).run()
    s.f.text(id, 'MEMO')
    s.f.ended(id, { outcome: 'completed' })
  } }), 'compact_unsaved')

  // A crash between the note and the commit: the note stays, the chat does not move, and asking again adds a section.
  const x = shrinkSetup(t, {})
  x.save()
  const c = x.start()
  x.f.text(c.turnId, 'MEMO')
  void armFailpoint('turn.end.before_commit')
  assert.throws(() => x.f.ended(c.turnId, { outcome: 'completed' }))
  void armFailpoint(undefined)
  assert.deepEqual([x.queued('compact').length, x.row<Turn>('SELECT * FROM turns WHERE id = ?', c.turnId).state], [0, 'running'])
  x.f.lost(c.turnId, { stderrTail: '', reason: 'exit' })
  assert.equal(x.notices().at(-1)!.code, 'compact_unsaved')
  x.save()
  x.reply('MEMO')
  assert.deepEqual([x.note()!.split('MEMO').length, x.queued('compact').length], [3, 1])

  const s = shrinkSetup(t, { compact: 'handoff' }) // no notes folder at all: nothing is even asked; the plain way still works
  s.ctx.dataDir = undefined
  assert.equal(s.save(), 'unsaved')
  assert.deepEqual([s.queued('message').length, s.notices().at(-1)!.code], [0, 'compact_unsaved'])
  assert.equal(s.ok('session.compact', { conversationId: 'c1' }).mode, 'handoff')
  assert.equal(s.notices().at(-1)!.code, 'compacted')
})

test('Guardar e resumir with a CLI that writes its own summary: one compaction, its summary is the note, and no false success', (t) => {
  const go = (e: Parameters<ReturnType<typeof facts>['ended']>[1] | 'lost') => {
    const s = shrinkSetup(t, { compactSummary: true })
    assert.equal(s.save(), 'native')
    const c = s.start()
    if (e === 'lost') s.f.lost(c.turnId, { stderrTail: '', reason: 'exit' })
    else {
      if (e.outcome === 'completed') s.f.usage(c.turnId, { contextTokens: 2_400 }, false)
      s.f.ended(c.turnId, e)
    }
    assert.deepEqual([s.queued('compact').length, s.queued('continue').length, s.open()], [0, 0, 1])
    const { turn: _, ...params } = s.notices().at(-1)!.params ?? {}
    return { s, code: s.notices().at(-1)!.code, params }
  }
  const good = go({ outcome: 'completed', summary: 'RESUMO DA CLI' })
  assert.deepEqual([good.code, good.params], ['compacted', { before: 250_000, after: 2_400, note: 'resumos/c1.md', scope: 'geral' }])
  assert.ok(good.s.note()!.includes('RESUMO DA CLI'))
  good.s.send('m2', 'oi')
  const text = good.s.reply('ok').input.text
  assert.ok(text.includes('resumos/c1.md') && text.includes('search_chats') && !text.includes('RESUMO DA CLI'), 'the session already has it')
  const none = go({ outcome: 'completed' })
  assert.deepEqual([none.code, none.params, none.s.note()], ['compacted', { before: 250_000, after: 2_400, unsaved: 1 }, null])
  assert.equal(go({ outcome: 'failed', failure: { class: 'limit', message: '', source: 'status' } }).code, 'compact_failed')
  assert.equal(go('lost').code, 'compact_failed')
})

test('Guardar e resumir: in a project others are in, the summary goes to the private notepad', (t) => {
  const s = shrinkSetup(t, { compactSummary: true })
  s.ok('project.create', { projectId: 'p1', name: 'App', conversationId: 'c1' })
  s.db.prepare(`INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('sh', 'project', 'p1', '[]', 1)`).run()
  s.db.prepare(`INSERT INTO share_people (id, share_id, name, joined_at) VALUES ('pp', 'sh', 'Bia', 1)`).run()
  s.save()
  const c = s.start()
  s.f.ended(c.turnId, { outcome: 'completed', summary: 'SEGREDO' })
  assert.equal(s.notices().at(-1)!.params!.private, 1)
  assert.match(fs.readFileSync(path.join(s.dir, 'notepads', 'c1.txt'), 'utf8'), /SEGREDO/)
  assert.equal(fs.existsSync(path.join(s.dir, 'brain', 'p1', 'resumos')), false)
})

test('a memo turn is about the context: no other message joins it or stops it, no bot is called, no parent chat hears of it', (t) => {
  const b = shrinkSetup(t, {})
  b.ok('project.create', { projectId: 'p1', name: 'App', conversationId: 'c1' })
  for (const [agentId, name] of [['a1', 'Ana'], ['b1', 'Bia']] as const) {
    if (agentId === 'b1') b.ok('agent.create', { agentId, name, provider: 'claude', persona: '{"role":"x"}' })
    else b.ok('agent.update', { agentId, persona: '{"role":"x"}' })
  }
  b.ok('project.team', { projectId: 'p1', team: { leaderId: 'a1', members: [{ agentId: 'a1' }, { agentId: 'b1' }] } as never })
  const called = () => b.row<{ n: number }>(`SELECT count(*) n FROM deliveries WHERE agent_id = 'b1'`).n
  b.save()
  b.reply('Em aberto:\n@Bia confere o PR')
  assert.equal(called(), 0)
  b.reply('') // the compaction
  b.send('m9', 'siga')
  b.reply('@Bia confere o PR')
  assert.equal(called(), 1, 'an ordinary reply does call her')

  const s = shrinkSetup(t, { steer: 'native' })
  s.ok('conversation.create', { conversationId: 'sub', agentId: 'a1', channel: JSON.stringify({ worker_of: 'c1', task: 'parte' }) })
  s.save()
  s.send('m2', 'uma pergunta de verdade')
  schedulePump(s.db, s.clock)
  const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending'`)
  assert.equal((JSON.parse(e.payload) as { deliveryIds: string[] }).deliveryIds.length, 1, 'the memo goes alone')
  const c = s.f.claimStart(e.id)!
  s.f.markSent(c.turnId, c.sent)
  s.f.effectDone(e.id)
  s.f.acked(c.turnId)
  assert.equal(s.ok('message.send', { conversationId: 'c1', messageId: 'm3', text: 'agora', mode: 'steer' }).state, 'queued')
  assert.equal(s.ok('message.send', { conversationId: 'c1', messageId: 'm4', text: 'já', restart: true }).state, 'queued')
  assert.equal(s.row<Turn>('SELECT * FROM turns WHERE id = ?', c.turnId).state, 'running')

  const w = shrinkSetup(t, {})
  w.ok('conversation.create', { conversationId: 'sub', agentId: 'a1', channel: JSON.stringify({ worker_of: 'c1', task: 'parte' }) })
  w.ok('message.send', { conversationId: 'sub', messageId: 's1', text: 'faça' })
  const work = w.start('sub')
  w.f.text(work.turnId, 'feito')
  w.f.ended(work.turnId, { outcome: 'completed' })
  const heard = () => w.row<{ n: number }>(`SELECT count(*) n FROM messages WHERE id LIKE 'worker:%'`).n
  assert.equal(heard(), 1)
  for (const end of ['completed', 'failed'] as const) {
    w.ok('session.compact', { conversationId: 'sub', save: true })
    const m = w.start('sub')
    w.f.text(m.turnId, 'MEMO')
    w.f.ended(m.turnId, { outcome: end })
    if (end === 'completed') w.f.ended(w.start('sub').turnId, { outcome: 'completed' })
  }
  assert.equal(heard(), 1)
  const failed = w.rows<Delivery>(`SELECT * FROM deliveries WHERE state = 'failed'`).at(-1)!
  w.ok('delivery.resend', { deliveryId: failed.id, messageId: 'again' })
  assert.ok(w.rows<Delivery>(`SELECT * FROM deliveries WHERE state = 'queued' AND conversation_id = 'sub'`)[0]!.note, 'a memo sent again is still a memo')
})

test('cumulative usage is diffed against the session mark', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  const c = s.start()
  s.f.usage(c.turnId, { input: 100, output: 10 }, true)
  s.f.usage(c.turnId, { input: 150, output: 30 }, true)
  s.f.ended(c.turnId, { outcome: 'completed' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'de novo' })
  const c2 = s.start()
  s.f.usage(c2.turnId, { input: 400, output: 50 }, true)
  assert.deepEqual(s.rows<{ input: number; output: number; cost_usd: null }>('SELECT input, output, cost_usd FROM usage ORDER BY id').map((r) => ({ ...r })),
    [{ input: 150, output: 30, cost_usd: null }, { input: 250, output: 20, cost_usd: null }])
})

test('constraints the store relies on', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  const c = s.start()
  s.f.text(c.turnId, 'ok')
  s.f.ended(c.turnId, { outcome: 'completed' })
  const d = c.sent.deliveryIds[0]!
  assert.throws(() => s.db.prepare(`UPDATE deliveries SET state = 'queued', turn_id = NULL WHERE id = ?`).run(d), /delivery_final/)
  assert.throws(() => s.db.prepare(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at)
    VALUES ('s2', 'c1', 'a1', 'claude', '', '', 0)`).run(), /UNIQUE/)
  assert.throws(() => s.db.prepare(`INSERT INTO messages (id, conversation_id, author, agent_id, turn_id, created_at)
    VALUES ('x', 'c1', 'agent', 'a1', ?, 0)`).run(c.turnId), /UNIQUE|CHECK/)
  assert.throws(() => s.db.prepare(`INSERT INTO messages (id, conversation_id, author, created_at) VALUES ('y', 'c1', 'agent', 0)`).run(), /CHECK/)
  const ins = (id: string) => s.db.prepare(`INSERT INTO deliveries (id, conversation_id, agent_id, lane, kind, sender_kind, root_id, parent_id,
    created_at, updated_at) VALUES (?, 'c1', 'a1', 'c1:a1', 'continue', 'system', ?, ?, 0, 0)`).run(id, d, d)
  ins('k1')
  assert.throws(() => ins('k2'), /UNIQUE/, 'one continuation per cut delivery')
  assert.throws(() => s.db.prepare(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
    VALUES ('t2', ?, 'c1:a1', 'a1', 'c1', ?, 'claude', 'normal', 'ask', 'bad', 0)`).run(d, c.open.sessionRowId), /CHECK/)
})

test('a completed turn clears its target transient rests (rate, network, provider); a limit rest stays', (t) => {
  const s = setup(t)
  s.base()
  const model = s.row<{ model: string }>(`SELECT model FROM agents WHERE id = 'a1'`).model
  const add = (m: string, reason: string) => s.db.prepare(`INSERT INTO rests (provider, model, reason, until, strikes, detail, at)
    VALUES ('claude', ?, ?, ?, 1, '', 0)`).run(m, reason, s.clock.now() - 1) // expired: does not block the start
  add(model, 'rate')
  add('', 'limit')
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  const c = s.start()
  const seq = s.row<{ n: number }>('SELECT max(seq) n FROM events').n
  s.f.ended(c.turnId, { outcome: 'completed' })
  assert.deepEqual(s.rows<{ model: string; reason: string }>('SELECT model, reason FROM rests').map((r) => ({ ...r })), [{ model: '', reason: 'limit' }])
  const ev = readEvents(s.db, { afterSeq: seq }).find((e) => e.type === 'rest.changed')
  assert.deepEqual(ev?.data, { rest: null, provider: 'claude', model })
})

test('load balancing never picks a login known to be signed out; one not checked yet may be picked', (t) => {
  const s = setup(t)
  s.base()
  s.ok('account.create', { accountId: 'work', provider: 'claude', label: 'Trabalho' })
  s.ctx.settings = () => ({ ...DEFAULT_SETTINGS, prefs: { loadBalancingEnabled: true } })
  const limits = new Map<ProviderId, LimitWindow[]>([['claude', [{ mins: 300, usedPercent: 80, resetsAt: null }]]])
  s.ctx.limits = limits
  let work: 'no' | 'unknown' = 'no', main: 'ok' | 'no' = 'ok'
  s.ctx.logins = () => new Map([['work', { login: work, plan: null }]])
  s.ctx.detected = () => ({ claude: { found: true, path: '/c', version: '1', login: main, account: null } })
  const pick = (id: string) => {
    s.ok('conversation.create', { conversationId: id, agentId: 'a1' })
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: 'oi' })
    s.start(id)
    return s.row<{ account_id: string | null }>('SELECT account_id FROM conversations WHERE id = ?', id).account_id
  }
  assert.equal(pick('b1'), '')
  work = 'unknown'
  assert.equal(pick('b2'), 'work')
  limits.clear()
  main = 'no'
  assert.equal(pick('b3'), 'work')
})

test('a sign-in lets go what that login held for its limit or its payment; a plan reading releases held messages only after dropping from 100%', (t) => {
  const s = setup(t)
  s.base()
  s.ctx.limits = new Map()
  const rest = (account: string, reason: string) => s.db.prepare(`INSERT INTO rests (provider, account_id, model, reason, until, at) VALUES ('claude', ?, '', ?, ?, 0)`)
    .run(account, reason, s.clock.now() + 60_000)
  rest('', 'billing')
  rest('work', 'limit')
  const { deliveryId } = s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  assert.equal(schedulePump(s.db, s.clock), 0)
  limitGone(s.ctx, 'claude', null, true)
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', deliveryId).hold_reason, null)
  assert.equal(schedulePump(s.db, s.clock), 1)
  assert.deepEqual(s.rows<{ account_id: string }>('SELECT account_id FROM rests').map((r) => r.account_id), ['work'])

  // Held by a limit rest: 60% -> 5% keeps the hold; 100% -> 5% releases it.
  const until = s.clock.now() + 3_600_000
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  rest('', 'limit')
  const { deliveryId: heldId } = s.ok('message.send', { conversationId: 'c2', messageId: 'm2', text: 'oi' })
  assert.equal(schedulePump(s.db, s.clock), 0)
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', heldId).hold_reason, 'rest')
  const read = (usedPercent: number) => s.f.limits('claude', [{ mins: 300, usedPercent, resetsAt: until }], null)
  read(60)
  read(5)
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', heldId).hold_reason, 'rest')
  read(100)
  read(5)
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', heldId).hold_reason, null)
  assert.equal(schedulePump(s.db, s.clock), 1)
})

test('settings.update stores the person choice; state shows it', (t) => {
  const s = setup(t)
  s.ctx.settings = () => ({ ...DEFAULT_SETTINGS, ...JSON.parse(s.row<{ value: string } | undefined>(`SELECT value FROM kv WHERE key = 'settings'`)?.value ?? '{}') })
  const want = { continueCutTurns: false, lang: 'en', worktreePrefix: DEFAULT_SETTINGS.worktreePrefix, worktreesDir: worktreesDir(s.ctx), prefs: {} }
  assert.deepEqual(s.ok('settings.update', { continueCutTurns: false, lang: 'en' }), want)
  assert.deepEqual(state(s.ctx).settings, want)
  assert.deepEqual(s.cmd('settings.update', { lang: 'fr' } as never), { error: 'bad_command' })
})

test('settings.update prefs: known environment keys merge, anything else is a bad command', (t) => {
  const s = setup(t)
  s.ctx.settings = () => ({ ...DEFAULT_SETTINGS, ...JSON.parse(s.row<{ value: string } | undefined>(`SELECT value FROM kv WHERE key = 'settings'`)?.value ?? '{}') })
  s.ok('settings.update', { prefs: { sidebarAutoSettleAfterDays: 14 } })
  assert.deepEqual(s.ok('settings.update', { prefs: { worktreeOnMerge: true }, lang: 'en' }).prefs, { sidebarAutoSettleAfterDays: 14, worktreeOnMerge: true })
  assert.deepEqual(state(s.ctx).settings.prefs, { sidebarAutoSettleAfterDays: 14, worktreeOnMerge: true })
  for (const bad of [{ sidebarAutoSettleAfterDays: 91 }, { sidebarAutoSettleAfterDays: 1.5 }, { worktreeOnMerge: 'yes' }, { defaultRuntimeMode: 'root' },
    { chatWidth: 'wide' } /* a device setting */, { guestSharingEnabled: true } /* a setting removed */, { nope: true }])
    assert.deepEqual(s.cmd('settings.update', { prefs: bad } as never), { error: 'bad_command' }, JSON.stringify(bad))
})

test('channels: create, validate, update, and session system prompt notes', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a1', name: 'Lia', provider: 'claude', instructions: 'Base.' })
  s.ok('agent.create', { agentId: 'a2', name: 'Caio', provider: 'claude', instructions: 'Revise.' })

  assert.equal(s.no('conversation.create', { conversationId: 'bad1', agentId: 'a1', channel: 'not json' }), 'bad_channel')
  assert.equal(s.no('conversation.create', { conversationId: 'bad2', agentId: 'a1', channel: '[]' }), 'bad_channel')
  assert.equal(s.no('conversation.create', { conversationId: 'bad3', agentId: 'a1', channel: `{"name":"${'x'.repeat(2050)}"}` }), 'bad_channel')

  const memberCh = JSON.stringify({ of: 'c-lead' })
  const leaderCh = JSON.stringify({ name: 'marketing', members: ['c-mem'] })
  s.ok('conversation.create', { conversationId: 'c-mem', agentId: 'a2', title: '#marketing · Caio', channel: memberCh })
  s.ok('conversation.create', { conversationId: 'c-lead', agentId: 'a1', title: '# marketing', channel: leaderCh })

  assert.equal(conversationSnapshot(s.ctx, 'c-lead')!.conversation.channel, leaderCh)
  assert.equal(conversationSnapshot(s.ctx, 'c-mem')!.conversation.channel, memberCh)
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c-lead')!.channel, leaderCh)

  assert.equal(s.no('conversation.channel', { conversationId: 'nope', channel: leaderCh }), 'not_found')
  assert.equal(s.no('conversation.channel', { conversationId: 'c-lead', channel: '42' }), 'bad_channel')
  const updatedCh = JSON.stringify({ name: 'vendas', members: ['c-mem'] })
  const seqBefore = s.row<{ n: number }>('SELECT max(seq) n FROM events').n
  assert.deepEqual(s.ok('conversation.channel', { conversationId: 'c-lead', channel: updatedCh }), { conversationId: 'c-lead' })
  assert.equal(conversationSnapshot(s.ctx, 'c-lead')!.conversation.channel, updatedCh)
  const ev = readEvents(s.db, { afterSeq: seqBefore }).find((e) => e.type === 'conversation.changed')
  assert.equal((ev?.data as { conversation?: { channel?: string } })?.conversation?.channel, updatedCh)

  s.ok('message.send', { conversationId: 'c-lead', messageId: 'm1', text: 'oi time' })
  const leadTurn = s.start('c-lead')
  assert.ok(leadTurn.open.systemPrompt.startsWith('Base.\n\n'))
  assert.match(leadTurn.open.systemPrompt, /Você lidera o canal #vendas\./)
  assert.match(leadTurn.open.systemPrompt, /Caio no chat "#marketing · Caio"/)
  assert.match(leadTurn.open.systemPrompt, /ask_chat ou send_to_chat/)
  assert.match(leadTurn.open.systemPrompt, /save_card/)
  assert.match(leadTurn.open.systemPrompt, /log_entry/)
  s.f.ended(leadTurn.turnId, { outcome: 'completed' })

  s.ok('message.send', { conversationId: 'c-mem', messageId: 'm2', text: 'faça isso' })
  const memTurn = s.start('c-mem')
  assert.ok(memTurn.open.systemPrompt.startsWith('Revise.\n\n'))
  assert.match(memTurn.open.systemPrompt, /Você faz parte do canal #vendas, liderado por Lia\./)
  s.f.ended(memTurn.turnId, { outcome: 'completed' })
})

test('project log: project chats get the project notes block in system prompt; plain chats do not', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a1', name: 'Lia', provider: 'claude', instructions: 'Base.' })
  s.ok('conversation.create', { conversationId: 'c-plain', agentId: 'a1' })
  s.ok('message.send', { conversationId: 'c-plain', messageId: 'm1', text: 'oi' })
  const plainTurn = s.start('c-plain')
  assert.equal(plainTurn.open.systemPrompt, 'Base.')
  assert.ok(!plainTurn.open.systemPrompt.includes('<project_notes>'))
  s.f.ended(plainTurn.turnId, { outcome: 'completed' })

  s.ok('conversation.create', { conversationId: 'c-seed', agentId: 'a1' })
  s.ok('project.create', { projectId: 'p1', name: 'App', conversationId: 'c-seed' })
  const v = openVault({ data: s.dir, chats: s.ctx.chatsDir }, 'p1')
  v.create('Antiga.md', '# Antiga\nnota antiga')
  v.create('Recente.md', '# Recente\nnota recente')
  const future = new Date(Date.now() + 60_000)
  fs.utimesSync(path.join(v.dir, 'Recente.md'), future, future)
  appendNote(v, { path: PROJECT_LOG_PATH, heading: '## 2026-11-26 10:00', text: 'decidido: usar sqlite', agentId: 'a1', conversationId: 'c-seed' })
  appendNote(v, { path: PROJECT_LOG_PATH, heading: '## 2026-11-26 11:00', text: 'feito: rota append', agentId: 'a1', conversationId: 'c-seed' })
  assert.deepEqual(v.revisions(PROJECT_LOG_PATH).map((r) => [r.action, r.author.kind, r.author.agentId]), [
    ['edit', 'agent', 'a1'],
    ['create', 'agent', 'a1'],
  ])

  s.ok('conversation.create', { conversationId: 'c-proj', agentId: 'a1', projectId: 'p1' })
  s.ok('message.send', { conversationId: 'c-proj', messageId: 'm2', text: 'vamos lá' })
  const projTurn = s.start('c-proj')
  assert.ok(projTurn.open.systemPrompt.startsWith('Base.\n\n<project_notes>\n'))
  assert.ok(projTurn.open.systemPrompt.includes('## 2026-11-26 10:00\n\ndecidido: usar sqlite'))
  assert.ok(projTurn.open.systemPrompt.includes('## 2026-11-26 11:00\n\nfeito: rota append'))
  assert.ok(projTurn.open.systemPrompt.includes('Notes: Recente; Antiga\n'))
  assert.ok(projTurn.open.systemPrompt.includes(`"${PROJECT_LOG_TITLE}"`))
  assert.ok(projTurn.open.systemPrompt.includes('log_entry'))
  assert.ok(projTurn.open.systemPrompt.includes('read_note'))
  assert.ok(projTurn.open.systemPrompt.includes('search_notes'))
  s.f.ended(projTurn.turnId, { outcome: 'completed' })
})

test('pull requests: a shell create command records its PR link on the conversation; gh pr list records nothing', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'abra o PR' })
  const c = s.start()
  const seqBefore = s.row<{ n: number }>('SELECT max(seq) n FROM events').n

  s.f.tool(c.turnId, { t: 'tool', phase: 'start', id: 'k1', name: 'Bash', kind: 'command', input: { command: 'gh pr create --fill' } })
  s.f.tool(c.turnId, { t: 'tool', phase: 'end', id: 'k1', name: 'Bash', kind: 'command', ok: true,
    output: 'Creating pull request for feat into main in acme/app\n\nhttps://github.com/acme/app/pull/42\n' })

  assert.deepEqual(state(s.ctx).conversations.find((x) => x.id === 'c1')!.prs, [
    { url: 'https://github.com/acme/app/pull/42', number: 42, repo: 'acme/app', title: null, state: null, draft: false, review: null, checks: null, headSha: null, updatedAt: null, syncedAt: null },
  ])
  const prEv = readEvents(s.db, { afterSeq: seqBefore }).find((e) => e.type === 'conversation.prs')
  assert.ok(prEv)

  // A listing command prints a PR URL but never created it: must record nothing.
  s.clock.advance(1_000)
  s.f.tool(c.turnId, { t: 'tool', phase: 'start', id: 'k2', name: 'Bash', kind: 'command', input: { command: 'gh pr list --json url --jq ".[].url"' } })
  s.f.tool(c.turnId, { t: 'tool', phase: 'end', id: 'k2', name: 'Bash', kind: 'command', ok: true,
    output: 'https://github.com/acme/app/pull/99\n' })
  assert.deepEqual(state(s.ctx).conversations.find((x) => x.id === 'c1')!.prs.map((p) => p.number), [42])

  // A second created PR appears newest first.
  s.clock.advance(1_000)
  s.f.tool(c.turnId, { t: 'tool', phase: 'end', id: 'k3', name: 'Bash', kind: 'command', input: { command: 'gh pr create --fill' }, ok: true,
    output: 'https://github.com/acme/app/pull/43\n' })
  assert.deepEqual(state(s.ctx).conversations.find((x) => x.id === 'c1')!.prs.map((p) => p.number), [43, 42])

  s.f.ended(c.turnId, { outcome: 'completed' })
})

test('conversation actions: rename, pin/unpin, archive/restore, unread, and soft-delete with undo', (t) => {
  const s = setup(t)
  s.base()

  // Rename: trims whitespace, rejects empty or missing conversation.
  assert.equal(s.no('conversation.rename', { conversationId: 'nope', title: 'Novo' }), 'not_found')
  assert.equal(s.no('conversation.rename', { conversationId: 'c1', title: '   ' }), 'name_required')
  assert.deepEqual(s.ok('conversation.rename', { conversationId: 'c1', title: '  Planejamento   Q4  ' }), {
    conversationId: 'c1', title: 'Planejamento Q4',
  })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.title, 'Planejamento Q4')
  assert.equal(conversationSnapshot(s.ctx, 'c1')!.conversation.title, 'Planejamento Q4')

  // Pin / unpin: stores timestamp on first pin, keeps it if pinned again, clears on unpin.
  assert.equal(s.no('conversation.pin', { conversationId: 'nope', pinned: true }), 'not_found')
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.pinnedAt, null)
  const pinnedAt = s.clock.now()
  assert.deepEqual(s.ok('conversation.pin', { conversationId: 'c1', pinned: true }), { conversationId: 'c1', pinnedAt })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.pinnedAt, pinnedAt)
  s.clock.advance(5_000)
  assert.deepEqual(s.ok('conversation.pin', { conversationId: 'c1', pinned: true }), { conversationId: 'c1', pinnedAt })
  assert.deepEqual(s.ok('conversation.pin', { conversationId: 'c1', pinned: true, at: 42 }), { conversationId: 'c1', pinnedAt: 42 })
  assert.deepEqual(s.ok('conversation.pin', { conversationId: 'c1', pinned: false }), { conversationId: 'c1', pinnedAt: null })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.pinnedAt, null)

  // Unread: after reading past an agent reply, marking unread sets read_n back so unread >= 1.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  const turn = s.start()
  s.f.text(turn.turnId, 'olá!')
  s.f.ended(turn.turnId, { outcome: 'completed' })
  const snap = conversationSnapshot(s.ctx, 'c1')!
  const lastN = snap.messages.at(-1)!.n
  s.ok('conversation.read', { conversationId: 'c1', n: lastN })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.unread, 0)
  assert.equal(s.no('conversation.unread', { conversationId: 'nope' }), 'not_found')
  const unreadRes = s.ok('conversation.unread', { conversationId: 'c1' })
  assert.equal(unreadRes.readN, lastN - 1)
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.unread, 1)

  // Archive / restore round trip.
  s.ok('conversation.archive', { conversationId: 'c1', archived: true })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.archived, true)
  assert.equal(s.no('message.send', { conversationId: 'c1', messageId: 'm-arch', text: 'nope' }), 'archived')
  s.ok('conversation.archive', { conversationId: 'c1', archived: false })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.archived, false)

  // Soft-delete hides from state() and retires sessions; refuses when busy; undo restores it.
  s.ok('conversation.pin', { conversationId: 'c1', pinned: true })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'rodando' })
  const busyTurn = s.start()
  assert.equal(s.no('conversation.delete', { conversationId: 'c1' }), 'busy')
  s.f.ended(busyTurn.turnId, { outcome: 'completed' })

  assert.deepEqual(s.ok('conversation.delete', { conversationId: 'c1' }), { conversationId: 'c1', deleted: true, wasArchived: false })
  assert.equal(state(s.ctx).conversations.some((c) => c.id === 'c1'), false)
  assert.equal(s.no('message.send', { conversationId: 'c1', messageId: 'm-del', text: 'nope' }), 'archived')

  // Undo restores conversation to active state.
  assert.deepEqual(s.ok('conversation.delete', { conversationId: 'c1', deleted: false }), { conversationId: 'c1', deleted: false })
  const restored = state(s.ctx).conversations.find((c) => c.id === 'c1')!
  assert.equal(restored.archived, false)
  assert.equal(restored.deleted, false)
  assert.equal(restored.pinnedAt, null)

  // Deleting an already-archived conversation and undoing with archived: true keeps it archived.
  s.ok('conversation.archive', { conversationId: 'c1', archived: true })
  assert.deepEqual(s.ok('conversation.delete', { conversationId: 'c1' }), { conversationId: 'c1', deleted: true, wasArchived: true })
  assert.equal(state(s.ctx).conversations.some((c) => c.id === 'c1'), false)
  s.ok('conversation.delete', { conversationId: 'c1', deleted: false, archived: true })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.archived, true)
})

test('conversation.model overrides the model for that conversation only; the next turn spawns with it', (t) => {
  const s = setup(t)
  s.base()
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  assert.equal(s.no('conversation.model', { conversationId: 'nope', model: 'opus' }), 'not_found')
  assert.deepEqual(s.ok('conversation.model', { conversationId: 'c1', model: ' opus ' }), { conversationId: 'c1', model: 'opus' })
  const turnModel = (conv: string, msg: string) => {
    s.ok('message.send', { conversationId: conv, messageId: msg, text: 'oi' })
    const c = s.start(conv)
    const m = s.row<{ model: string | null }>('SELECT model FROM turns WHERE id = ?', c.turnId).model
    s.f.ended(c.turnId, { outcome: 'completed' })
    s.live.delete(c.open.sessionRowId)
    return m
  }
  assert.equal(turnModel('c1', 'm1'), 'opus')
  assert.equal(turnModel('c2', 'm2'), 'sonnet', 'the other conversation keeps the agent model')
  assert.equal(s.row<{ model: string }>(`SELECT model FROM agents WHERE id = 'a1'`).model, 'sonnet')
  s.ok('conversation.model', { conversationId: 'c1', model: '' })
  assert.equal(s.row<{ model: string | null }>(`SELECT model FROM conversations WHERE id = 'c1'`).model, null)
})

test('conversation.model sets this conversation\'s account only; a provider change or agent change drops it', (t) => {
  const s = setup(t)
  s.base()
  s.ok('account.create', { accountId: 'acc-w', provider: 'claude', label: 'Trabalho' })
  s.ok('account.create', { accountId: 'acc-x', provider: 'codex', label: 'X' })
  const acc = () => s.row<{ account_id: string | null }>(`SELECT account_id FROM conversations WHERE id = 'c1'`).account_id
  assert.equal(s.no('conversation.model', { conversationId: 'c1', model: '', accountId: 'acc-x' }), 'account_other_provider')
  s.ok('conversation.model', { conversationId: 'c1', model: '', accountId: 'acc-w' })
  assert.equal(acc(), 'acc-w')
  assert.equal(s.row<{ account_id: string | null }>(`SELECT account_id FROM agents WHERE id = 'a1'`).account_id, null, 'the agent is untouched')
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.accountId, 'acc-w')
  s.ok('conversation.model', { conversationId: 'c1', model: 'opus' })
  assert.equal(acc(), 'acc-w', 'a model change keeps the account')
  s.ok('conversation.model', { conversationId: 'c1', model: '', provider: 'codex' })
  assert.equal(acc(), null)
  s.ok('conversation.model', { conversationId: 'c1', model: '', provider: 'codex', accountId: 'acc-x' })
  s.ok('agent.create', { agentId: 'a2', name: 'Bia', provider: 'codex' })
  s.ok('conversation.agent', { conversationId: 'c1', agentId: 'a2' })
  assert.equal(acc(), null)
})

test('conversation.model checks the account against the provider a team override runs the chat on', (t) => {
  const s = setup(t)
  s.base()
  s.ok('account.create', { accountId: 'acc-c', provider: 'claude', label: 'C' })
  s.ok('account.create', { accountId: 'acc-x', provider: 'codex', label: 'X' })
  s.ok('team.update', { team: { leaderId: 'a1', members: [{ agentId: 'a1', provider: 'codex' }] } })
  assert.equal(s.no('conversation.model', { conversationId: 'c1', model: '', accountId: 'acc-c' }), 'account_other_provider')
  s.ok('conversation.model', { conversationId: 'c1', model: '', accountId: 'acc-x' })
  assert.equal(s.row<{ account_id: string | null }>(`SELECT account_id FROM conversations WHERE id = 'c1'`).account_id, 'acc-x')
})

test('a hand-off lists the providers earlier sessions ran on, oldest first, never the current one', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  s.f.ended(s.start().turnId, { outcome: 'completed' })
  assert.equal(state(s.ctx).conversations[0]!.prior, undefined, 'no hand-off yet')
  s.ok('agent.create', { agentId: 'a2', name: 'Bia', provider: 'codex' })
  s.ok('conversation.agent', { conversationId: 'c1', agentId: 'a2' })
  assert.deepEqual(state(s.ctx).conversations[0]!.prior, ['claude'])
  s.ok('conversation.agent', { conversationId: 'c1', agentId: 'a1' })
  assert.equal(state(s.ctx).conversations[0]!.prior, undefined, 'back on claude: the retired claude session is not "earlier"')
})

test('agent team: personal default inheritance, project override, partial override, reset, and scheduler model resolution', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'b1', name: 'Lia', provider: 'claude', model: 'sonnet', level: 'ask' })
  s.ok('agent.create', { agentId: 'b2', name: 'Caio', provider: 'claude', model: 'sonnet', level: 'ask' })

  // Two projects (each from its own folder) and a plain conversation without a project.
  s.ok('conversation.create', { conversationId: 'c-plain', agentId: 'b1' })
  s.ok('conversation.create', { conversationId: 'c-seed1', agentId: 'b1' })
  s.ok('project.create', { projectId: 'p-inherit', name: 'Herda', conversationId: 'c-seed1' })
  s.ok('conversation.create', { conversationId: 'c-seed2', agentId: 'b1' })
  s.ok('project.create', { projectId: 'p-custom', name: 'Propria', conversationId: 'c-seed2' })
  s.ok('conversation.create', { conversationId: 'c-p2-b2', agentId: 'b2', projectId: 'p-custom' })

  // Validation: missing project, missing agent, and malformed teams are refused.
  assert.equal(s.no('project.team', { projectId: 'nope', team: null }), 'not_found')
  assert.equal(s.no('project.team', { projectId: 'p-custom', team: { leaderId: 'ghost', members: [{ agentId: 'ghost' }] } }), 'agent_not_found')
  assert.equal(s.no('team.update', { team: { leaderId: 'ghost', members: [{ agentId: 'ghost' }] } }), 'agent_not_found')
  assert.deepEqual(s.cmd('team.update', { team: { leaderId: 'b1', members: [] } } as never), { error: 'bad_command' })

  // An AI removed after the team was saved leaves it on the next save, instead of blocking every change.
  s.ok('agent.create', { agentId: 'gone', name: 'Saiu', provider: 'claude' })
  s.ok('agent.archive', { agentId: 'gone', archived: true })
  for (const [type, extra] of [['project.team', { projectId: 'p-custom' }], ['team.update', {}]] as const) {
    const saved = s.ok(type, { ...extra, team: { leaderId: 'gone', members: [{ agentId: 'gone' }, { agentId: 'b1' }], edges: [{ from: 'gone', to: 'b1' }] } } as never) as { team: { leaderId: string | null; members: { agentId: string }[]; edges?: unknown[] } }
    assert.deepEqual([saved.team.leaderId, saved.team.members.map((m) => m.agentId), saved.team.edges ?? []], [null, ['b1'], []], type)
    s.ok(type, { ...extra, team: null } as never)
  }

  // Set personal default team: Lia leads on opus/edits, Caio on haiku/full.
  const personal = {
    leaderId: 'b1',
    members: [
      { agentId: 'b1', model: 'opus', level: 'edits' as const },
      { agentId: 'b2', model: 'haiku', level: 'full' as const },
    ],
  }
  const seq0 = s.row<{ n: number }>('SELECT max(seq) n FROM events').n
  assert.deepEqual(s.ok('team.update', { team: personal }), { team: personal })
  assert.deepEqual(state(s.ctx).personalTeam, personal)
  assert.equal(state(s.ctx).projects.find((p) => p.id === 'p-inherit')!.team, null)
  assert.ok(readEvents(s.db, { afterSeq: seq0 }).some((e) => e.type === 'team.changed'))

  const runTurn = (convId: string, msgId: string) => {
    s.ok('message.send', { conversationId: convId, messageId: msgId, text: 'oi' })
    assert.equal(schedulePump(s.db, s.clock), 1)
    const fx = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id DESC LIMIT 1`)
    const c = s.f.claimStart(fx.id)!
    s.live.add(c.open.sessionRowId)
    assert.equal(s.f.markSent(c.turnId, c.sent), true)
    s.f.effectDone(fx.id)
    s.f.acked(c.turnId)
    const turn = s.row<Turn>('SELECT * FROM turns WHERE id = ?', c.turnId)
    const out = { openModel: c.open.model, openLevel: c.open.level, inputModel: c.input.model, inputLevel: c.input.level, turnModel: turn.model, turnLevel: turn.level }
    s.f.ended(c.turnId, { outcome: 'completed' })
    s.live.delete(c.open.sessionRowId)
    return out
  }

  // 1. Conversation without a project uses personal default.
  assert.deepEqual(runTurn('c-plain', 'm-plain'), {
    openModel: 'opus', openLevel: 'edits', inputModel: 'opus', inputLevel: 'edits', turnModel: 'opus', turnLevel: 'edits',
  })

  // 2. Project without override inherits personal default.
  assert.deepEqual(runTurn('c-seed1', 'm-inherit'), {
    openModel: 'opus', openLevel: 'edits', inputModel: 'opus', inputLevel: 'edits', turnModel: 'opus', turnLevel: 'edits',
  })

  // 3. Project with override: Lia keeps inherited model (null -> opus) with overridden level (full); Caio is excluded.
  const custom = {
    leaderId: 'b1',
    members: [{ agentId: 'b1', model: null, level: 'full' as const }],
  }
  const seq1 = s.row<{ n: number }>('SELECT max(seq) n FROM events').n
  assert.deepEqual(s.ok('project.team', { projectId: 'p-custom', team: custom }), { projectId: 'p-custom', team: custom })
  assert.deepEqual(state(s.ctx).projects.find((p) => p.id === 'p-custom')!.team, custom)
  assert.deepEqual(conversationSnapshot(s.ctx, 'c-seed2')!.project!.team, custom)
  assert.ok(readEvents(s.db, { afterSeq: seq1 }).some((e) => e.type === 'project.changed'))

  assert.deepEqual(runTurn('c-seed2', 'm-custom-partial'), {
    openModel: 'opus', openLevel: 'full', inputModel: 'opus', inputLevel: 'full', turnModel: 'opus', turnLevel: 'full',
  })

  // Excluded agent in an overridden project falls back to its own base model/level (not personal default).
  assert.deepEqual(runTurn('c-p2-b2', 'm-custom-excluded'), {
    openModel: 'sonnet', openLevel: 'ask', inputModel: 'sonnet', inputLevel: 'ask', turnModel: 'sonnet', turnLevel: 'ask',
  })

  // Full project override of both model and level.
  s.ok('project.team', {
    projectId: 'p-custom',
    team: { leaderId: 'b1', members: [{ agentId: 'b1', model: 'haiku', level: 'ask' }] },
  })
  assert.deepEqual(runTurn('c-seed2', 'm-custom-full'), {
    openModel: 'haiku', openLevel: 'ask', inputModel: 'haiku', inputLevel: 'ask', turnModel: 'haiku', turnLevel: 'ask',
  })

  // Per-conversation model override still takes precedence over project team model.
  s.ok('conversation.model', { conversationId: 'c-seed2', model: 'sonnet' })
  assert.deepEqual(runTurn('c-seed2', 'm-conv-override'), {
    openModel: 'sonnet', openLevel: 'ask', inputModel: 'sonnet', inputLevel: 'ask', turnModel: 'sonnet', turnLevel: 'ask',
  })
  s.ok('conversation.model', { conversationId: 'c-seed2', model: '' })

  // 4. Default model setting does not override a model inherited from the personal team on a partial project override.
  const origSettings = s.ctx.settings
  s.ctx.settings = () => ({ ...DEFAULT_SETTINGS, prefs: { defaultModelSelection: 'claude:haiku' } })
  s.ok('project.team', { projectId: 'p-custom', team: custom })
  s.ok('conversation.create', { conversationId: 'c-inherit-dm', agentId: 'b1', projectId: 'p-custom' })
  assert.equal(conversationSnapshot(s.ctx, 'c-inherit-dm')!.conversation.model, null)
  assert.deepEqual(runTurn('c-inherit-dm', 'm-inherit-dm'), {
    openModel: 'opus', openLevel: 'full', inputModel: 'opus', inputLevel: 'full', turnModel: 'opus', turnLevel: 'full',
  })
  s.ctx.settings = origSettings

  // 5. Resetting project team to null restores inheritance from personal default.
  assert.deepEqual(s.ok('project.team', { projectId: 'p-custom', team: null }), { projectId: 'p-custom', team: null })
  assert.equal(state(s.ctx).projects.find((p) => p.id === 'p-custom')!.team, null)
  assert.deepEqual(runTurn('c-seed2', 'm-reset'), {
    openModel: 'opus', openLevel: 'edits', inputModel: 'opus', inputLevel: 'edits', turnModel: 'opus', turnLevel: 'edits',
  })

  // 6. Clearing personal default returns conversations to the agent's own model and level.
  assert.deepEqual(s.ok('team.update', { team: null }), { team: null })
  assert.equal(state(s.ctx).personalTeam, null)
  assert.deepEqual(runTurn('c-plain', 'm-cleared'), {
    openModel: 'sonnet', openLevel: 'ask', inputModel: 'sonnet', inputLevel: 'ask', turnModel: 'sonnet', turnLevel: 'ask',
  })
})

test('state() includes orchestration telemetry: context, tools, cost, timing and handoffs', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm-ho', text: '[Do chat "# equipe"]\nRevise a página de checkout' })
  const run = s.start('c1')
  s.f.tool(run.turnId, { t: 'tool', phase: 'start', id: 'tl1', name: 'Read', kind: 'read', input: { file_path: 'checkout.ts' } })
  s.f.tool(run.turnId, { t: 'tool', phase: 'end', id: 'tl1', name: 'Read', kind: 'read', ok: true })
  s.f.tool(run.turnId, { t: 'tool', phase: 'start', id: 'tl2', name: 'Bash', kind: 'command', input: { command: 'npm test' } })
  s.f.tool(run.turnId, { t: 'tool', phase: 'end', id: 'tl2', name: 'Bash', kind: 'command', ok: true })
  s.f.usage(run.turnId, { input: 1000, output: 200, costUsd: 0.05, contextTokens: 42_000, contextWindow: 200_000 }, false)
  s.clock.advance(4500)
  const during = state(s.ctx).conversations.find((c) => c.id === 'c1')!
  assert.equal(during.contextTokens, 42_000)
  assert.equal(during.contextWindow, 200_000)
  assert.deepEqual(during.toolVerbs, ['command', 'read'])
  assert.equal(during.lastStep, 'Bash: npm test')
  assert.equal(during.handoff?.from, '# equipe')
  assert.equal(during.handoff?.summary, 'Revise a página de checkout')
  assert.equal(during.costUsd, 0.05)
  assert.ok(during.turnStartedAt != null)

  s.f.ended(run.turnId, { outcome: 'completed' })
  const after = state(s.ctx).conversations.find((c) => c.id === 'c1')!
  assert.equal(after.lastTurnMs, 4500)
})

test('state() brings what a task waits for the person to answer, only while it waits and never for the person\'s own chat', (t) => {
  const s = setup(t)
  s.base()
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1', channel: JSON.stringify({ worker_of: 'c1', task: 'Count' }) } as CommandOf<'conversation.create'>['payload'])
  const asks = (id: string) => state(s.ctx).conversations.find((c) => c.id === id)!.asks
  for (const id of ['c1', 'c2']) {
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: 'go' })
    s.f.request(s.start(id).turnId, { t: 'request', id: `r-${id}`, kind: 'approval', summary: 'Bash: ls' })
  }
  assert.equal(asks('c1'), undefined)
  assert.deepEqual(asks('c2')!.map((a) => [a.summary, a.state]), [['Bash: ls', 'pending']])
  s.ok('attention.answer', { attentionId: asks('c2')![0]!.id, decision: 'allow' })
  assert.equal(asks('c2'), undefined)
})

test('channel leader prompt lists member roles, models, and role-based delegation routing', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'lead', name: 'Lia', provider: 'claude', model: 'opus', instructions: 'Coordene.' })
  s.ok('agent.create', { agentId: 'rev', name: 'Caio', provider: 'claude', model: 'sonnet', instructions: 'Revise.' })
  s.ok('agent.create', {
    agentId: 'dev',
    name: 'Theo',
    provider: 'codex',
    model: 'gpt-5',
    persona: JSON.stringify({ template: 'dev', role: 'Desenvolvedor', avatar: { shape: 1, color: 2 } }),
  })

  s.ok('conversation.create', { conversationId: 'c-seed', agentId: 'lead' })
  s.ok('project.create', { projectId: 'p-team', name: 'App', conversationId: 'c-seed' })
  s.ok('project.team', {
    projectId: 'p-team',
    team: {
      leaderId: 'lead',
      members: [
        { agentId: 'lead', model: 'opus', level: 'edits', role: 'Orquestradora', owner: 'local' },
        { agentId: 'rev', model: 'haiku', level: 'ask', role: 'Revisor de código', owner: 'local' },
        { agentId: 'dev', model: null, level: 'edits', owner: 'local' },
      ],
    },
  })

  s.ok('conversation.create', { conversationId: 'c-rev', agentId: 'rev', projectId: 'p-team', title: '#app · Caio', channel: JSON.stringify({ of: 'c-ch' }) })
  s.ok('conversation.create', { conversationId: 'c-dev', agentId: 'dev', projectId: 'p-team', title: '#app · Theo', channel: JSON.stringify({ of: 'c-ch' }) })
  s.ok('conversation.create', { conversationId: 'c-ch', agentId: 'lead', projectId: 'p-team', title: '# app', channel: JSON.stringify({ name: 'app', members: ['c-rev', 'c-dev'] }) })

  s.ok('message.send', { conversationId: 'c-ch', messageId: 'm-role', text: 'Revise o PR e corrija os testes' })
  const turn = s.start('c-ch')
  assert.match(turn.open.systemPrompt, /Caio no chat "#app · Caio" \(Revisor de código · haiku\)/)
  assert.match(turn.open.systemPrompt, /Theo no chat "#app · Theo" \(Desenvolvedor · gpt-5\)/)
  assert.match(turn.open.systemPrompt, /Revisor de código -> Caio/)
  assert.match(turn.open.systemPrompt, /Desenvolvedor -> Theo/)
  s.f.ended(turn.turnId, { outcome: 'completed' })
})

test('conversation.project moves a conversation between projects and no-project', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  s.ok('conversation.create', { conversationId: 'c-seed', agentId: 'a1' })
  s.ok('project.create', { projectId: 'p1', name: 'Alpha', conversationId: 'c-seed' })
  s.ok('conversation.create', { conversationId: 'c-move', agentId: 'a1' })

  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c-move')?.projectId, null)

  s.ok('conversation.project', { conversationId: 'c-move', projectId: 'p1' })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c-move')?.projectId, 'p1')

  s.ok('conversation.project', { conversationId: 'c-move', projectId: null })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c-move')?.projectId, null)

  assert.equal(s.no('conversation.project', { conversationId: 'c-move', projectId: 'missing-proj' }), 'not_found')
})

test('conversation.settle, autoSettle, and regenerateTitle', (t) => {
  const s = setup(t)
  s.base()

  assert.equal(s.no('conversation.settle', { conversationId: 'nope', settled: true }), 'not_found')
  assert.equal(s.no('conversation.autoSettle', { conversationId: 'nope', enabled: false }), 'not_found')
  assert.equal(s.no('conversation.regenerateTitle', { conversationId: 'nope' }), 'not_found')

  // Pin and snooze, then settle: clears pin and snooze and records settledAt.
  s.ok('conversation.pin', { conversationId: 'c1', pinned: true })
  s.ok('conversation.snooze', { conversationId: 'c1', until: s.clock.now() + 60_000 })
  const settledRes = s.ok('conversation.settle', { conversationId: 'c1', settled: true })
  assert.equal(settledRes.settledAt, s.clock.now())
  const settledConv = state(s.ctx).conversations.find((c) => c.id === 'c1')!
  assert.equal(settledConv.settledAt, s.clock.now())
  assert.equal(settledConv.pinnedAt, null)
  assert.equal(settledConv.snoozedUntil, null)

  // Reopen an explicitly settled conversation: clears settledAt, keeps autoSettle enabled.
  s.ok('conversation.settle', { conversationId: 'c1', settled: false })
  const reopened = state(s.ctx).conversations.find((c) => c.id === 'c1')!
  assert.equal(reopened.settledAt, null)
  assert.equal(reopened.autoSettle, true)

  // Reopening when settledAt is already null (auto-settled) opts out of autoSettle so it stays open.
  s.ok('conversation.settle', { conversationId: 'c1', settled: false })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.autoSettle, false)

  // Explicit autoSettle toggle.
  s.ok('conversation.autoSettle', { conversationId: 'c1', enabled: true })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.autoSettle, true)
  s.ok('conversation.autoSettle', { conversationId: 'c1', enabled: false })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.autoSettle, false)

  // Refuses settle while busy (active turn), and sending a new message wakes an explicitly settled conversation.
  s.ok('conversation.settle', { conversationId: 'c1', settled: true })
  assert.notEqual(state(s.ctx).conversations.find((c) => c.id === 'c1')!.settledAt, null)
  s.ok('message.send', { conversationId: 'c1', messageId: 'm-busy', text: 'oi' })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.settledAt, null)
  const turn = s.start('c1')
  assert.equal(s.no('conversation.settle', { conversationId: 'c1', settled: true }), 'busy')
  s.f.ended(turn.turnId, { outcome: 'completed' })

  // Regenerate title marks titlePending.
  s.ok('conversation.regenerateTitle', { conversationId: 'c1' })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')!.titlePending, true)
})

test('provider enable/disable persists across reopen and account delete cleans leftovers without losing chat history', (t) => {
  const s = setup(t)
  s.base()
  // Disable default claude login -> sending fails with provider_disabled, persists in login_prefs.
  s.ok('login.update', { login: 'default:claude', enabled: false })
  assert.equal(s.row<{ enabled: number }>('SELECT enabled FROM login_prefs WHERE login = ?', 'default:claude').enabled, 0)
  assert.equal(s.no('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' }), 'provider_disabled')

  // Re-open store on same db -> disabled state persists until explicitly turned back on.
  const s2 = state(s.ctx)
  assert.equal(s2.providers.find((p) => p.id === 'claude')?.enabled, false)
  s.ok('login.update', { login: 'default:claude', enabled: true })
  assert.equal(state(s.ctx).providers.find((p) => p.id === 'claude')?.enabled, true)

  // Create account, send message in conversation, seed import kv leftovers, delete account, verify history kept & no leftovers, then re-add.
  const created = s.ok('account.create', { accountId: 'acc-work', provider: 'claude', label: 'Trabalho' })
  const accId = created.accountId as string
  s.ok('agent.create', { agentId: 'a-work', name: 'Work', provider: 'claude', accountId: accId })
  s.ok('conversation.create', { conversationId: 'c-work', agentId: 'a-work' })
  s.ok('message.send', { conversationId: 'c-work', messageId: 'm-work', text: 'olá' })
  s.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(`import:provider_instance:old`, JSON.stringify(accId))

  s.ok('account.delete', { accountId: accId })
  assert.equal(state(s.ctx).accounts?.some((a) => a.id === accId), false)
  assert.equal(s.row<{ n: number }>('SELECT COUNT(*) AS n FROM kv WHERE value = ?', JSON.stringify(accId)).n, 0)
  // Chat history remains intact after account removal.
  assert.equal(conversationSnapshot(s.ctx, 'c-work')?.messages.length, 1)

  // Re-adding an account with the same label succeeds cleanly with no duplicates.
  const readded = s.ok('account.create', { accountId: 'acc-work-2', provider: 'claude', label: 'Trabalho' })
  assert.notEqual(readded.accountId, accId)
  assert.equal(state(s.ctx).accounts?.filter((a) => a.label === 'Trabalho').length, 1)
})

test('conversation.channel sets and clears channel metadata', (t) => {
  const s = setup(t)
  s.base()
  const raw = JSON.stringify({ name: 'Canal', members: ['m1'] })
  s.ok('conversation.channel', { conversationId: 'c1', channel: raw })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')?.channel, raw)
  s.ok('conversation.channel', { conversationId: 'c1', channel: '' })
  assert.equal(state(s.ctx).conversations.find((c) => c.id === 'c1')?.channel, null)
  assert.equal(s.no('conversation.channel', { conversationId: 'c1', channel: 'not-json' }), 'bad_channel')
})

test('team member accountId and provider are used when starting a turn', (t) => {
  const s = setup(t)
  s.ok('account.create', { accountId: 'acc-2', provider: 'codex', label: 'Conta 2' })
  s.ok('agent.create', { agentId: 'a-luna', name: 'Luna', provider: 'codex' })
  s.ok('agent.create', { agentId: 'a-claude', name: 'Claude', provider: 'claude' })
  s.ok('team.update', {
    team: {
      leaderId: 'a-luna',
      members: [
        { agentId: 'a-luna', accountId: 'acc-2', model: null, level: null },
        { agentId: 'a-claude', provider: 'codex', accountId: 'acc-2', model: null, level: null },
      ],
    },
  })

  const startScheduled = () => {
    assert.equal(schedulePump(s.db, s.clock), 1)
    const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id DESC LIMIT 1`)
    const c = s.f.claimStart(e.id)!
    s.live.add(c.open.sessionRowId)
    assert.equal(s.f.markSent(c.turnId, c.sent), true)
    s.f.effectDone(e.id)
    s.f.acked(c.turnId)
    s.check()
    return c
  }

  // Member with accountId X spawns the CLI with X's config dir.
  s.ok('conversation.create', { conversationId: 'c-team', agentId: 'a-luna' })
  s.ok('message.send', { conversationId: 'c-team', messageId: 'm-team', text: 'oi' })
  const turn = startScheduled()
  assert.equal(turn.open.env.CODEX_HOME, accountHome(s.ctx, 'acc-2'))
  s.f.ended(turn.turnId, { outcome: 'completed' })

  // Member overriding both provider and accountId runs on the member's provider and account config dir.
  s.ok('conversation.create', { conversationId: 'c-team-prov', agentId: 'a-claude' })
  s.ok('message.send', { conversationId: 'c-team-prov', messageId: 'm-team-prov', text: 'oi' })
  const turn2 = startScheduled()
  assert.equal(s.row<Turn>('SELECT * FROM turns WHERE id = ?', turn2.turnId).provider, 'codex')
  assert.equal(turn2.open.env.CODEX_HOME, accountHome(s.ctx, 'acc-2'))
  s.f.ended(turn2.turnId, { outcome: 'completed' })
})

test('team prompt includes members, roles, models and delegation targets for leader, and role and leader for member', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a-luna', name: 'Luna', provider: 'codex', model: 'gpt-5.6-luna' })
  s.ok('agent.create', { agentId: 'a-apple', name: 'Apple', provider: 'codex' })
  s.ok('agent.create', { agentId: 'a-bob', name: 'Bob', provider: 'claude' })
  s.ok('team.update', {
    team: {
      leaderId: 'a-luna',
      members: [
        { agentId: 'a-luna', role: 'Tech lead', model: null, level: null },
        { agentId: 'a-apple', role: 'Tester', model: 'gpt-6-luna', level: null },
        { agentId: 'a-bob', role: 'Reviewer', model: null, level: null },
      ],
      edges: [{ from: 'a-luna', to: 'a-apple' }],
    },
  })

  s.ok('conversation.create', { conversationId: 'c-leader', agentId: 'a-luna' })
  s.ok('message.send', { conversationId: 'c-leader', messageId: 'm-leader', text: 'oi' })
  const leaderTurn = s.start('c-leader', 'codex')
  const leaderPrompt = leaderTurn.open.systemPrompt
  assert.match(leaderPrompt, /Tech lead/)
  assert.match(leaderPrompt, /Apple \(Tester · gpt-6-luna\)/)
  assert.match(leaderPrompt, /Bob \(Reviewer · sonnet\)/)
  assert.match(leaderPrompt, /Delega para: Apple\./)
  assert.match(leaderPrompt, /delegate_task/)
  assert.doesNotMatch(leaderPrompt, /Delega para:.*Bob/)
  s.f.ended(leaderTurn.turnId, { outcome: 'completed' })

  s.ok('conversation.create', { conversationId: 'c-member', agentId: 'a-apple' })
  s.ok('message.send', { conversationId: 'c-member', messageId: 'm-member', text: 'oi' })
  const memberTurn = s.start('c-member', 'codex')
  const memberPrompt = memberTurn.open.systemPrompt
  assert.match(memberPrompt, /Tester/)
  assert.match(memberPrompt, /Líder: Luna\./)
  assert.doesNotMatch(memberPrompt, /delegate_task/)
  s.f.ended(memberTurn.turnId, { outcome: 'completed' })
})

test('@bot mention runs a turn for the mentioned bot in the same conversation with its own model and instructions', (t) => {
  const s = setup(t)
  const persona = JSON.stringify({ role: 'helper' })
  s.ok('agent.create', { agentId: 'a-apple', name: 'Apple', provider: 'codex', model: 'gpt-apple', instructions: 'Prefix with APPLE' })
  s.ok('agent.create', { agentId: 'a-luna', name: 'Luna', provider: 'claude', model: 'haiku', instructions: 'Prefix with LUNA', persona })
  s.ok('agent.create', { agentId: 'a-apple2', name: 'Apple2', provider: 'claude', model: 'haiku', persona })
  s.ok('agent.create', { agentId: 'a-plain', name: 'Plain', provider: 'claude', model: 'haiku' })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a-apple' })
  s.ok('conversation.model', { conversationId: 'c1', model: 'gpt-conv-override' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  s.ok('project.team', { projectId: 'p1', team: { leaderId: null, members: [{ agentId: 'a-luna' }, { agentId: 'a-apple2' }] } })
  s.ctx.mcp = (conv, agent) => [{ name: 'x', command: 'x', args: [], env: { conv, agent: agent ?? '' } }]
  const agents = (m: string) => s.rows<Delivery>('SELECT * FROM deliveries WHERE message_id = ? ORDER BY rowid', m).map((d) => d.agent_id)

  // (a) a leading @Luna routes the turn to Luna in c1; the primary agent does not run.
  const r1 = s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: '@Luna reply with PING' })
  const ds1 = s.rows<Delivery>(`SELECT * FROM deliveries WHERE message_id = 'm1'`)
  assert.deepEqual(ds1.map((d) => d.agent_id), ['a-luna'])
  // (g) the delivery is the task: it replies to the person's message and roots its own chain.
  assert.equal(ds1[0]!.message_id, 'm1')
  assert.equal(ds1[0]!.root_id, ds1[0]!.id)
  // (e) the same messageId again returns the same delivery and creates nothing.
  const again = s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: '@Luna reply with PING' })
  assert.equal(again.deliveryId, r1.deliveryId)
  assert.equal(agents('m1').length, 1)

  assert.equal(schedulePump(s.db, s.clock), 1)
  const e1 = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id DESC LIMIT 1`)
  const turn1 = s.f.claimStart(e1.id)!
  s.live.add(turn1.open.sessionRowId)
  assert.equal(s.f.markSent(turn1.turnId, turn1.sent), true)
  s.f.effectDone(e1.id)
  s.f.acked(turn1.turnId)
  const t1 = s.row<Turn>('SELECT * FROM turns WHERE id = ?', turn1.turnId)
  assert.equal(t1.agent_id, 'a-luna')
  assert.equal(t1.provider, 'claude')
  assert.equal(t1.model, 'haiku')
  assert.deepEqual(turn1.open.mcp?.[0]?.env, { conv: 'c1', agent: 'a-luna' })
  assert.match(turn1.open.systemPrompt, /Prefix with LUNA/)
  assert.doesNotMatch(turn1.open.systemPrompt, /Prefix with APPLE/)

  // (f) a second call to Luna while her turn runs waits its turn in the same lane.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1b', text: '@Luna again' })
  assert.equal(s.row<Delivery>(`SELECT * FROM deliveries WHERE message_id = 'm1b'`).state, 'queued')
  assert.equal(s.rows(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending'`).length, 0)
  s.f.text(turn1.turnId, 'LUNA PING')
  s.f.ended(turn1.turnId, { outcome: 'completed' })
  s.check()

  // (b) a chip picked mid-text binds through mentions; (c) '#Luna' is plain text for the primary agent.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'hey @Luna', mentions: ['a-luna'] })
  assert.deepEqual(agents('m2'), ['a-luna'])
  const conv = s.row<{ channel: string | null }>(`SELECT channel FROM conversations WHERE id = 'c1'`).channel
  const convCount = s.rows('SELECT id FROM conversations').length
  s.ok('message.send', { conversationId: 'c1', messageId: 'm3', text: '#Luna reply' })
  assert.deepEqual(agents('m3'), ['a-apple'])
  assert.equal(s.row<{ channel: string | null }>(`SELECT channel FROM conversations WHERE id = 'c1'`).channel, conv)
  assert.equal(s.rows('SELECT id FROM conversations').length, convCount)
  // A bot without a persona or mid-prose is not an address.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm4', text: '@Plain hi, ask @Luna later' })
  assert.deepEqual(agents('m4'), ['a-apple'])

  // (d) two leading mentions create one delivery each, in order.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm5', text: '@Luna @Apple2 both' })
  assert.deepEqual(agents('m5'), ['a-luna', 'a-apple2'])
  assert.equal(s.row<{ meta: string }>(`SELECT meta FROM messages WHERE id = 'm2'`).meta, '{"mentions":["a-luna"]}')
})

test('conversation.model: switching provider while a message is queued is accepted and the next turn runs on the new provider', (t) => {
  const s = setup(t)
  s.base()
  // First turn runs on claude.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'primeira' })
  const t1 = s.start('c1', 'claude')
  s.f.text(t1.turnId, 'resposta claude')
  // Queue a second message while turn 1 is still running, then switch provider to codex without 'busy' refusal.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'segunda' })
  s.ok('conversation.model', { conversationId: 'c1', model: 'gpt-5-codex', provider: 'codex' })
  s.f.ended(t1.turnId, { outcome: 'completed' })
  s.check()

  // The queued message starts on codex with context handoff while keeping the claude session open for delta handoff on switch-back.
  assert.equal(schedulePump(s.db, s.clock), 1)
  const e2 = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id DESC LIMIT 1`)
  const t2 = s.f.claimStart(e2.id)!
  s.live.add(t2.open.sessionRowId)
  assert.equal(s.f.markSent(t2.turnId, t2.sent), true)
  s.f.effectDone(e2.id)
  s.f.acked(t2.turnId)
  const turn2 = s.row<Turn>('SELECT * FROM turns WHERE id = ?', t2.turnId)
  assert.equal(turn2.provider, 'codex')
  assert.equal(turn2.model, 'gpt-5-codex')
  assert.equal(turn2.agent_id, 'a1')
  assert.notEqual(t2.open.sessionRowId, t1.open.sessionRowId)
  assert.ok(t2.sent.handoff, 'switching provider hands conversation context to the new session')
  const oldSession = s.row<Session>('SELECT * FROM sessions WHERE id = ?', t1.open.sessionRowId)
  assert.equal(oldSession.state, 'open')
  s.f.ended(t2.turnId, { outcome: 'completed' })
  s.check()
})

test('conversation.model: picking another AI model in a bot chat keeps agent_id = bot', (t) => {
  const s = setup(t)
  s.ok('agent.create', {
    agentId: 'bot-1',
    name: 'Assistente',
    provider: 'claude',
    model: 'sonnet',
    persona: JSON.stringify({ role: 'Reviewer' }),
  })
  s.ok('conversation.create', { conversationId: 'c-bot', agentId: 'bot-1' })
  s.ok('conversation.model', { conversationId: 'c-bot', model: 'gpt-5-codex', provider: 'codex' })
  const conv = state(s.ctx).conversations.find((c) => c.id === 'c-bot')!
  assert.equal(conv.agentId, 'bot-1')
  assert.equal(conv.provider, 'codex')
  assert.equal(conv.model, 'gpt-5-codex')

  s.ok('message.send', { conversationId: 'c-bot', messageId: 'm-bot', text: 'oi bot' })
  assert.equal(schedulePump(s.db, s.clock), 1)
  const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id DESC LIMIT 1`)
  const turn = s.f.claimStart(e.id)!
  s.live.add(turn.open.sessionRowId)
  assert.equal(s.f.markSent(turn.turnId, turn.sent), true)
  s.f.effectDone(e.id)
  s.f.acked(turn.turnId)
  const row = s.row<Turn>('SELECT * FROM turns WHERE id = ?', turn.turnId)
  assert.equal(row.agent_id, 'bot-1')
  assert.equal(row.provider, 'codex')
  assert.equal(row.model, 'gpt-5-codex')
  s.f.ended(turn.turnId, { outcome: 'completed' })
  s.check()
})

test('held message on resting Codex runs immediately and once on Claude after switching provider', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a-codex', name: 'Codex', provider: 'codex', model: 'gpt-5-codex' })
  s.ok('conversation.create', { conversationId: 'c-hold', agentId: 'a-codex' })
  const until = s.clock.now() + 60_000
  s.db.prepare(`INSERT INTO rests (provider, account_id, model, reason, until, at) VALUES ('codex', '', '', 'limit', ?, ?)`)
    .run(until, s.clock.now())

  const { deliveryId } = s.ok('message.send', { conversationId: 'c-hold', messageId: 'm-hold', text: 'oi' })
  assert.equal(schedulePump(s.db, s.clock), 0)
  const held = s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', deliveryId)
  assert.equal(held.hold_reason, 'rest')
  assert.equal(held.hold_until, until)

  // Switch the conversation to Claude: queued delivery resets tried/hold/pin_session and runs immediately on Claude.
  s.ok('conversation.model', { conversationId: 'c-hold', provider: 'claude', model: 'sonnet' })
  const released = s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', deliveryId)
  assert.equal(released.tried, '[]')
  assert.equal(released.hold_reason, null)
  assert.equal(released.hold_until, null)
  assert.equal(released.pin_session, null)

  assert.equal(schedulePump(s.db, s.clock), 1)
  assert.equal(schedulePump(s.db, s.clock), 0)
  const starts = s.rows<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' ORDER BY id`)
  assert.equal(starts.length, 1)
  const payload = JSON.parse(starts[0]!.payload) as { deliveryIds: string[]; provider: string; model?: string }
  assert.deepEqual(payload, { deliveryIds: [deliveryId], provider: 'claude', model: 'sonnet' })

  // The rests table still keeps Codex's per-account rest.
  const codexRest = s.row<{ provider: string; until: number }>(`SELECT provider, until FROM rests WHERE provider = 'codex'`)
  assert.equal(codexRest.until, until)
  s.check()
})

test('agent.archive deletes a bot for good, undo brings it back, its chats stay', (t) => {
  const s = setup(t)
  s.base()
  s.ok('agent.archive', { agentId: 'a1', archived: true })
  assert.equal(s.row<{ archived: number }>('SELECT archived_at IS NOT NULL archived FROM agents WHERE id = ?', 'a1').archived, 1)
  assert.equal(s.row<{ n: number }>(`SELECT count(*) n FROM conversations WHERE id = 'c1' AND archived_at IS NULL`).n, 1)
  assert.equal(s.no('conversation.create', { conversationId: 'c2', agentId: 'a1' }), 'agent_not_found')
  s.ok('agent.archive', { agentId: 'a1', archived: false })
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  assert.equal(s.no('agent.archive', { agentId: 'nope', archived: true }), 'not_found')
})

test('usage totals and the chart cover the same days and hours', (t) => {
  const s = setup(t)
  s.base()
  const noon = new Date(2026, 4, 20, 12, 30).getTime(), H = 3_600_000
  s.clock.advance(noon - s.clock.now())
  const add = (ago: number, input: number) => {
    s.db.prepare(`INSERT INTO usage (turn_id, agent_id, conversation_id, provider, call_kind, input, at) VALUES (?, 'a1', 'c1', 'claude', 'agent', ?, ?)`).run(`u${input}`, input, noon - ago)
    recordHelperUsage(s.db, { kind: 'title', provider: 'claude', model: null, input, output: 0, at: noon - ago })
  }
  add(0, 1), add(23 * H + 20 * 60_000, 10), add(23 * H + 40 * 60_000, 20), add(6 * 24 * H + 12 * H, 100), add(6 * 24 * H + 20 * H, 1000)
  const tzOffsetMin = -new Date(noon).getTimezoneOffset()
  for (const [days, want] of [[7, 131], [1, 11]] as const) {
    const u = usageReport(s.ctx, { days, tzOffsetMin, hourly: days === 1 })
    const drawn = new Set(enumeratePeriods(days, noon))
    assert.equal(u.byProvider![0]!.input, want)
    assert.equal(u.byPeriod!.filter((p) => drawn.has(p.period)).reduce((a, p) => a + p.input, 0), want)
    assert.equal(u.helper!.totals.input, want)
  }
})

test('bot turn input: preamble in the system prompt, [rules update] once on change, request first, own replies out, project index, others asked', (t) => {
  const s = setup(t)
  s.ctx.settings = () => ({ ...DEFAULT_SETTINGS, lang: 'en' })
  const persona = JSON.stringify({ role: 'Reviewer' })
  s.ok('agent.create', { agentId: 'a-apple', name: 'Apple', provider: 'claude', model: 'haiku' })
  s.ok('agent.create', { agentId: 'a-luna', name: 'Luna', provider: 'claude', model: 'haiku', instructions: 'Prefix with LUNA', persona })
  s.ok('agent.create', { agentId: 'a-sol', name: 'Sol', provider: 'claude', model: 'haiku', persona })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a-apple' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  s.ok('conversation.create', { conversationId: 'cA', agentId: 'a-apple', projectId: 'p1' })
  s.ok('project.team', { projectId: 'p1', team: { leaderId: 'a-luna', members: [{ agentId: 'a-luna' }, { agentId: 'a-sol' }] } })
  s.ok('conversation.create', { conversationId: 'cB', agentId: 'a-sol', projectId: 'p1' })
  s.db.exec(`UPDATE conversations SET title = 'Alpha chat' WHERE id = 'cA'; UPDATE conversations SET title = 'Beta chat' WHERE id = 'cB'`)
  const turn = (messageId: string, text: string, reply: string) => {
    s.ok('message.send', { conversationId: 'c1', messageId, text })
    schedulePump(s.db, s.clock)
    const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id LIMIT 1`)
    const c = s.f.claimStart(e.id)!
    s.live.add(c.open.sessionRowId)
    assert.equal(s.f.markSent(c.turnId, c.sent), true)
    s.f.effectDone(e.id)
    s.f.acked(c.turnId)
    s.f.text(c.turnId, reply)
    s.f.ended(c.turnId, { outcome: 'completed' })
    return c
  }

  // (a) the first @Luna turn carries the preamble; (d) its input lists the project's other chats.
  const t1 = turn('m1', '@Luna first look', 'LUNA ONE')
  assert.match(t1.open.systemPrompt, /a bot in OpenWizard, working in project "Site"/)
  assert.match(t1.open.systemPrompt, /Prefix with LUNA/)
  assert.ok(!t1.open.systemPrompt.includes('delegate_task'))
  assert.ok(t1.input.text.includes('Alpha chat') && t1.input.text.includes('Beta chat'))
  turn('m2', 'plain note for Apple', 'APPLE OK')

  // (b) a changed instruction re-sends the preamble once; (c) the delta has the person's note, not Luna's own reply, request first.
  s.ok('agent.update', { agentId: 'a-luna', instructions: 'Prefix with MOON' })
  const t3 = turn('m3', '@Luna second look', 'LUNA TWO').input.text
  assert.equal(t3.split('[rules update]').length, 2)
  assert.match(t3, /Prefix with MOON/)
  assert.ok(t3.includes('plain note for Apple'))
  assert.ok(!t3.includes('LUNA ONE'))
  assert.ok(t3.indexOf('@Luna second look') < t3.indexOf('plain note for Apple'))
  openMemory(s.dir).add({ text: 'Prefers short answers', author: { kind: 'user' } })
  assert.ok(!turn('m4', '@Luna third look', 'LUNA THREE').input.text.includes('[rules update]'), 'a new fact alone does not send them again')

  // (e) two bots asked at once: each knows the other was asked.
  const t5 = turn('m5', '@Luna @Sol both of you', 'LUNA FOUR').input.text
  assert.match(t5, /Also asked about this message: Sol\./)

  // (f) work handed over from another chat: Sol's own chat, and a header in the model's language (the stored one is Portuguese).
  s.ok('message.send', { conversationId: 'cB', messageId: 'm6', text: '[Do chat "Alpha chat"]\nReview cart.js' })
  schedulePump(s.db, s.clock)
  const own = s.f.claimStart(s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id DESC LIMIT 1`).id)!
  assert.match(own.open.systemPrompt, /This chat is yours/)
  assert.match(own.input.text, /^\[From chat "Alpha chat"\]\nReview cart\.js/m)
})

test('@Name in a reply to a bot with more access waits for the person: yes runs it, no goes on without it, and one yes counts for the chat', (t) => {
  const s = setup(t)
  const persona = JSON.stringify({ role: 'helper' })
  for (const [n, level] of [['Apple', 'ask'], ['Luna', 'full'], ['Sol', 'ask']] as const)
    s.ok('agent.create', { agentId: `a-${n.toLowerCase()}`, name: n, provider: 'claude', model: 'haiku', level, persona })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a-apple' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  s.ok('project.team', { projectId: 'p1', team: { leaderId: null, members: ['apple', 'luna', 'sol'].map((n) => ({ agentId: `a-${n}` })) } })
  const waiting = () => { schedulePump(s.db, s.clock); return s.rows<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id`) }
  const reply = (text: string) => {
    const e = waiting()[0]!, c = s.f.claimStart(e.id)!
    s.live.add(c.open.sessionRowId)
    s.f.markSent(c.turnId, c.sent)
    s.f.effectDone(e.id)
    s.f.acked(c.turnId)
    s.f.text(c.turnId, text)
    s.f.ended(c.turnId, { outcome: 'completed' })
    return s.row<Turn>('SELECT * FROM turns WHERE id = ?', c.turnId)
  }
  const cards = () => s.rows<Attention>(`SELECT * FROM attention WHERE state = 'pending'`)
  const answer = (decision: 'allow' | 'deny') => s.ok('attention.answer', { attentionId: cards()[0]!.id, decision })
  const say = (id: string, text: string) => s.ok('message.send', { conversationId: 'c1', messageId: id, text })

  say('m1', 'hi')
  reply('@Sol look\n@Luna run it')
  assert.deepEqual([cards().length, cards()[0]!.provider_request_id], [1, 'pass:a-luna'])
  assert.equal(reply('Looks fine.').agent_id, 'a-sol', 'the equal one was not asked about')
  assert.equal(reply('Thanks, Sol.').agent_id, 'a-apple')
  assert.equal(waiting().length, 0)
  answer('allow')
  const luna = reply('Done.')
  assert.deepEqual([luna.agent_id, luna.level], ['a-luna', 'full'])
  assert.equal(reply('Good.').agent_id, 'a-apple')

  say('m2', 'again')
  reply('@Luna once more')
  assert.equal(cards().length, 0, 'one yes counts for this AI in this chat')
  reply('Ok.')
  reply('Good.')

  // Another chat asks again; a no runs nothing, and so does a chat that is archived meanwhile.
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a-apple', projectId: 'p1' })
  s.ok('message.send', { conversationId: 'c2', messageId: 'm3', text: 'hi' })
  reply('@Luna run it')
  answer('deny')
  assert.equal(waiting().length, 0)
  s.ok('message.send', { conversationId: 'c2', messageId: 'm4', text: 'hi' })
  reply('@Luna run it')
  assert.equal(cards().length, 1)
  s.db.prepare(`INSERT INTO rewinds (batch_id, conversation_id, message_id, turn_id, from_n, files, state, created_at)
    SELECT 'rw', conversation_id, 'm4', turn_id, 1, 0, 'checking', 1 FROM attention WHERE id = ?`).run(cards()[0]!.id)
  assert.equal(s.no('attention.answer', { attentionId: cards()[0]!.id, decision: 'allow' }), 'rewinding', 'the reply that calls it may be about to go')
  s.db.exec('DELETE FROM rewinds')
  s.ok('conversation.archive', { conversationId: 'c2', archived: true })
  assert.equal(cards().length, 0)

  // A no stays a no: the yes to another card never brings the refused call back.
  s.ok('conversation.create', { conversationId: 'c3', agentId: 'a-apple', projectId: 'p1' })
  s.ok('agent.update', { agentId: 'a-sol', level: 'full' })
  const card = (turnId: string, agent: string) => s.row<Attention>('SELECT * FROM attention WHERE turn_id = ? AND provider_request_id = ?', turnId, `pass:${agent}`).id
  s.ok('message.send', { conversationId: 'c3', messageId: 'm6', text: 'hi' })
  const both = reply('@Sol look\n@Luna delete it').id
  s.ok('attention.answer', { attentionId: card(both, 'a-luna'), decision: 'deny' })
  s.ok('message.send', { conversationId: 'c3', messageId: 'm7', text: 'hi' })
  s.ok('attention.answer', { attentionId: card(reply('@Luna read it').id, 'a-luna'), decision: 'allow' })
  s.ok('attention.answer', { attentionId: card(both, 'a-sol'), decision: 'allow' })
  while (waiting().length) reply('Ok.')
  assert.deepEqual(s.rows<{ agent_id: string }>(`SELECT d.agent_id FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.turn_id = ? AND m.author = 'agent'`, both).map((d) => d.agent_id), ['a-sol'])

  // Called by the person, Luna runs at once.
  say('m5', '@Luna hi')
  assert.equal(reply('Hello.').agent_id, 'a-luna')
  assert.equal(cards().length, 0)
})

test('bot replies: NO_REPLY leaves no row, empty answer retries once, @handoffs chain with caps, Stop ends the chain', (t) => {
  const s = setup(t)
  const persona = JSON.stringify({ role: 'helper' })
  s.ok('agent.create', { agentId: 'a-apple', name: 'Apple', provider: 'claude', model: 'haiku' })
  for (const n of ['Luna', 'Sol', 'Bea', 'Cid', 'Dan', 'Eva', 'Fio', 'Zed'])
    s.ok('agent.create', { agentId: `a-${n.toLowerCase()}`, name: n, provider: 'claude', model: 'haiku', persona })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a-apple' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  s.ok('project.team', { projectId: 'p1', team: { leaderId: null,
    members: ['luna', 'sol', 'bea', 'cid', 'dan', 'eva', 'fio'].map((n) => ({ agentId: `a-${n}` })) } })
  s.ok('conversation.create', { conversationId: 'c9', agentId: 'a-apple' })
  s.ok('project.create', { projectId: 'p2', name: 'Other', conversationId: 'c9' })
  s.ok('project.team', { projectId: 'p2', team: { leaderId: null, members: [{ agentId: 'a-zed' }] } })
  let input = ''
  const next = () => {
    schedulePump(s.db, s.clock)
    const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id LIMIT 1`)
    const c = s.f.claimStart(e.id)!
    input = c.input.text
    s.live.add(c.open.sessionRowId)
    assert.equal(s.f.markSent(c.turnId, c.sent), true)
    s.f.effectDone(e.id)
    s.f.acked(c.turnId)
    return c.turnId
  }
  const reply = (text: string) => {
    const id = next()
    if (text) s.f.text(id, text)
    s.f.ended(id, { outcome: 'completed' })
    return s.row<Turn>('SELECT * FROM turns WHERE id = ?', id)
  }
  const agentMsgs = () => s.rows<Message>(`SELECT * FROM messages WHERE conversation_id = 'c1' AND author = 'agent'`)
  const d = (m: string, agent: string) => s.row<Delivery>('SELECT * FROM deliveries WHERE message_id = ? AND agent_id = ?', m, agent)

  // (a) NO_REPLY: no row, delivery done; the same messageId again creates nothing.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: '@Luna anything?' })
  reply('  NO_REPLY \n')
  assert.equal(agentMsgs().length, 0)
  assert.equal(d('m1', 'a-luna').state, 'done')
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: '@Luna anything?' })
  assert.equal(agentMsgs().length, 0)

  // (b) an empty answer retries once, then fails with empty_answer.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: '@Luna say it' })
  reply('')
  assert.equal(d('m2', 'a-luna').state, 'queued')
  assert.equal(d('m2', 'a-luna').attempt, 1)
  reply('')
  assert.equal(d('m2', 'a-luna').state, 'failed')
  assert.equal(d('m2', 'a-luna').reason, 'empty_answer')

  // (b2) work another chat handed to Sol's own chat: silence without a single tool gets the same one more try; a helper's report may be met with silence.
  s.ok('conversation.create', { conversationId: 'cS', agentId: 'a-sol', projectId: 'p1' })
  s.ok('message.send', { conversationId: 'cS', messageId: 'w1', text: '[Do chat "Apple"]\nReview cart.js' })
  reply('NO_REPLY')
  assert.deepEqual([d('w1', 'a-sol').state, d('w1', 'a-sol').attempt], ['queued', 1])
  reply('Two bugs.')
  assert.equal(d('w1', 'a-sol').state, 'done')
  s.ok('message.send', { conversationId: 'cS', messageId: 'w2', text: '[Do chat "Apple"]\nReview menu.js' })
  reply('NO_REPLY')
  reply('NO_REPLY')
  assert.deepEqual([d('w2', 'a-sol').state, d('w2', 'a-sol').reason], ['failed', 'empty_answer'])
  s.ok('message.send', { conversationId: 'cS', messageId: 'w3', text: '[Do chat "Helper"]\nDone.' })
  s.db.exec(`BEGIN; PRAGMA defer_foreign_keys = ON; UPDATE messages SET id = 'worker:t0' WHERE id = 'w3'; UPDATE deliveries SET message_id = 'worker:t0' WHERE message_id = 'w3'; COMMIT`) // the app's own id: nobody else may send it
  reply('NO_REPLY')
  assert.equal(d('worker:t0', 'a-sol').state, 'done')

  // (b3) Sol's chat gave Luna a task in a chat of its own: her answer goes back to Sol's chat, so its '@Sol' only says who it is for.
  s.ok('conversation.create', { conversationId: 'cL', agentId: 'a-luna', projectId: 'p1', channel: JSON.stringify({ worker_of: 'cS', task: 'Count' }) } as CommandOf<'conversation.create'>['payload'])
  s.ok('message.send', { conversationId: 'cL', messageId: 'w3', text: '[Do chat "Sol"]\nCount the drinks' })
  reply('@Sol six drinks.\n@Bea check the prices')
  assert.deepEqual(s.rows<Delivery>(`SELECT * FROM deliveries WHERE conversation_id = 'cL' AND sender_kind = 'agent'`).map((x) => x.agent_id), ['a-bea'])
  assert.equal(s.rows(`SELECT 1 FROM messages WHERE conversation_id = 'cS' AND id LIKE 'worker:%' AND text LIKE '%six drinks%'`).length, 1)
  while (s.rows(`SELECT 1 FROM deliveries WHERE state IN ('queued', 'starting')`).length) reply('ok')

  // (c) Luna hands off to Sol; Sol's '@Luna done' wakes Luna again until she stops mentioning.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm3', text: '@Luna plan it' })
  const root = d('m3', 'a-luna').id
  reply('Sure.\n@Sol please draft it')
  const handoffs = s.rows<Delivery>(`SELECT * FROM deliveries WHERE sender_kind = 'agent' AND root_id = ?`, root)
  assert.deepEqual(handoffs.map((x) => [x.agent_id, x.parent_id]), [['a-sol', root]])
  reply('@Luna done')
  const after = s.rows<Delivery>(`SELECT * FROM deliveries WHERE sender_kind = 'agent' AND root_id = ? ORDER BY rowid`, root)
  assert.deepEqual(after.map((x) => x.agent_id), ['a-sol', 'a-luna'])
  reply('thanks')
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE state = 'queued'`).length, 0)

  // (c2) the chat archived with Sol's request in the queue: brought back, it is still Luna's request in the person's chain.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm3b', text: '@Luna plan it' })
  const root3b = d('m3b', 'a-luna').id
  reply('@Sol please draft it')
  s.f.ended(next(), { outcome: 'failed', failure: { class: 'limit', message: 'usage limit', source: 'protocol', resetsAt: s.clock.now() + 60_000 } }) // it waits for the limit, with a turn behind it
  s.ok('conversation.archive', { conversationId: 'c1', archived: true })
  s.ok('conversation.archive', { conversationId: 'c1', archived: false })
  const kept = s.rows<Delivery>(`SELECT * FROM deliveries WHERE conversation_id = 'c1' AND state = 'queued'`)
  assert.deepEqual(kept.map((x) => [x.agent_id, x.root_id, x.parent_id, x.hold_reason]), [['a-sol', root3b, root3b, 'stopped']])
  s.clock.advance(300_001)
  s.ok('queue.resume', { conversationId: 'c1' })
  assert.equal(reply('drafted').agent_id, 'a-sol')
  assert.equal(reply('NO_REPLY').agent_id, 'a-luna')
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE state = 'queued'`).length, 0)

  // (d) Luna > Sol > Bea > Cid > Dan > Eva > Fio all run with no hop cap.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm4', text: '@Luna go' })
  const root4 = d('m4', 'a-luna').id
  for (const n of ['Sol', 'Bea', 'Cid', 'Dan', 'Eva', 'Fio']) reply(`@${n} over to you`)
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE sender_kind = 'agent' AND root_id = ?`, root4).length, 6)
  // The answer goes back up through everyone who asked; the ones with nothing to add say nothing and pass it on.
  reply('done')
  for (const n of ['Eva', 'Dan', 'Cid', 'Bea', 'Sol', 'Luna']) assert.equal(reply('NO_REPLY').agent_id, `a-${n.toLowerCase()}`)
  assert.ok(input.includes(`${format('pt-BR', 'bot.answered', { name: 'Fio' })}\ndone`), input)
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE state = 'queued'`).length, 0)

  // (d2) ping-pong between Luna and Sol runs without cap until a reply stops mentioning.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm4b', text: '@Luna go' })
  const root4b = d('m4b', 'a-luna').id
  for (const text of ['@Sol over', '@Luna back', '@Sol over', '@Luna back', 'done']) reply(text)
  const pong = s.rows<Delivery>(`SELECT * FROM deliveries WHERE sender_kind = 'agent' AND root_id = ? ORDER BY rowid`, root4b)
  assert.deepEqual(pong.map((x) => x.agent_id), ['a-sol', 'a-luna', 'a-sol', 'a-luna'])
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE state = 'queued'`).length, 0)

  // (d3) a mid-sentence mention does not hand off; a line-leading @Name does.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm4c', text: '@Luna go' })
  const root4c = d('m4c', 'a-luna').id
  reply('Posso pedir ao @Sol se quiser.')
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE sender_kind = 'agent' AND root_id = ?`, root4c).length, 0)
  s.ok('message.send', { conversationId: 'c1', messageId: 'm4d', text: '@Luna go' })
  const root4d = d('m4d', 'a-luna').id
  reply('@Sol revise isto')
  const deliv4d = s.rows<Delivery>(`SELECT * FROM deliveries WHERE sender_kind = 'agent' AND root_id = ?`, root4d)
  assert.deepEqual(deliv4d.map((x) => x.agent_id), ['a-sol'])
  reply('ok')
  reply('NO_REPLY')
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE state = 'queued'`).length, 0)

  // (d4) what a bot asked for comes back to it, round after round, until it asks no more.
  const chain = (m: string) => s.rows<Delivery>(`SELECT * FROM deliveries WHERE sender_kind = 'agent' AND root_id = ? ORDER BY rowid`,
    d(m, 'a-luna').id).map((x) => x.agent_id.slice(2))
  const run = (m: string, text: string, ...replies: string[]) => {
    s.ok('message.send', { conversationId: 'c1', messageId: m, text })
    for (const r of replies) reply(r)
    assert.equal(s.rows(`SELECT * FROM deliveries WHERE state = 'queued'`).length, 0, m)
    return chain(m)
  }
  s.ok('message.send', { conversationId: 'c1', messageId: 'm4e', text: '@Luna two rounds with @Sol' })
  reply('@Sol round 1')
  reply('draft 1')
  reply('@Sol round 2')
  assert.ok(input.includes(`${format('pt-BR', 'bot.answered', { name: 'Sol' })}\ndraft 1`), input)
  reply('@Luna draft 2')
  assert.ok(input.includes(`${format('pt-BR', 'bot.fromBot', { name: 'Luna' })}\n@Sol round 2`), input)
  reply('approved')
  assert.deepEqual(chain('m4e'), ['sol', 'luna', 'sol', 'luna'])
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE state = 'queued'`).length, 0)

  // (d5) nested: Bea's answer goes to Sol, and what Sol makes of it goes to Luna (also when Sol has nothing to add).
  assert.deepEqual(run('m4f', '@Luna go', '@Sol build it', '@Bea find the facts', 'facts', 'built', 'checked'), ['sol', 'bea', 'sol', 'luna'])
  assert.deepEqual(run('m4g', '@Luna go', '@Sol build it', '@Bea find the facts', 'facts', 'NO_REPLY', 'checked'), ['sol', 'bea', 'sol', 'luna'])
  assert.ok(input.includes(`${format('pt-BR', 'bot.answered', { name: 'Bea' })}\nfacts`), input)
  // Several asked at once: Luna goes on when all are done, whoever they asked in turn and whoever stays silent included.
  assert.deepEqual(run('m4h', '@Luna go', '@Sol part A\n@Bea part B', '@Luna A', 'B', 'merged'), ['sol', 'bea', 'luna'])
  assert.deepEqual(run('m4i', '@Luna go', '@Sol part A\n@Bea part B', 'A', 'NO_REPLY', 'merged'), ['sol', 'bea', 'luna'])
  assert.deepEqual(run('m4j', '@Luna go', '@Sol part A\n@Bea part B', '@Cid help', 'B', 'help', 'A', 'merged'), ['sol', 'bea', 'cid', 'sol', 'luna'])
  // A courtesy gets no answer and wakes nobody.
  assert.deepEqual(run('m4k', '@Luna go', '@Sol thanks!', 'NO_REPLY'), ['sol'])

  // (e) Stop on Luna's running turn cancels Sol's queued handoff (Sol's lane is busy so it waits; the chain shares the root).
  s.ok('message.send', { conversationId: 'c1', messageId: 'm5', text: '@Luna go' })
  const root5 = d('m5', 'a-luna').id
  const lunaTurn = next()
  s.f.text(lunaTurn, 'later')
  // A handoff held under Luna's root (as from her earlier reply), so the pump leaves it queued.
  const solId = 'd-sol-handoff'
  s.db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, parent_id, state, hold_reason,
    pos, created_at, updated_at) VALUES (?, 'm5', 'c1', 'a-sol', 'c1:a-sol', 'agent', ?, ?, 'queued', 'rest', 0, 0, 0)`).run(solId, root5, root5)
  s.ok('turn.stop', { turnId: lunaTurn })
  assert.equal(s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', solId).state, 'cancelled')
  s.f.ended(lunaTurn, { outcome: 'interrupted' })

  // (f) Stop on Luna also ends Sol's sibling turn under the same root: nothing Sol says afterwards hands off.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm6', text: '@Luna @Sol go' })
  const luna6 = next()
  const sol6 = next()
  s.ok('turn.stop', { turnId: luna6 })
  s.f.ended(luna6, { outcome: 'interrupted' })
  s.f.text(sol6, 'ask @Bea')
  s.f.ended(sol6, { outcome: 'completed' })
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE agent_id = 'a-bea' AND root_id IN (?, ?)`, d('m6', 'a-luna').id, d('m6', 'a-sol').id).length, 0)

  // (g) NO_REPLY after a tool keeps the reply row (the work stays visible).
  s.ok('message.send', { conversationId: 'c1', messageId: 'm7', text: '@Luna fix it quietly' })
  const t7 = next()
  s.f.tool(t7, { t: 'tool', phase: 'start', id: 'k1', name: 'Edit', kind: 'command', summary: 'a.ts' })
  s.f.tool(t7, { t: 'tool', phase: 'end', id: 'k1', name: 'Edit', kind: 'command', ok: true })
  s.f.text(t7, 'NO_REPLY')
  s.f.ended(t7, { outcome: 'completed' })
  assert.deepEqual(s.rows<Message>(`SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t7).map((m) => m.text), [''])
  // Said something and then the token: what it said stays, the token never shows.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm7b', text: '@Luna is it fine?' })
  const t7b = reply('  It is fine.\n\n`NO_REPLY`\n')
  assert.deepEqual(s.rows<Message>(`SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t7b.id).map((m) => m.text), ['  It is fine.'])
  // Text, a tool, text: a blank line keeps the two apart, so a bot called right after a tool is heard.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm7c', text: '@Luna look' })
  const t7c = next()
  s.f.text(t7c, 'I read the file.')
  s.f.tool(t7c, { t: 'tool', phase: 'start', id: 'k2', name: 'Read', kind: 'read' })
  s.f.tool(t7c, { t: 'tool', phase: 'end', id: 'k2', name: 'Read', kind: 'read', ok: true })
  for (const x of ['@Sol write', ' the summary']) s.f.text(t7c, x)
  s.f.ended(t7c, { outcome: 'completed' })
  assert.deepEqual(s.rows<Message>(`SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t7c).map((m) => m.text), ['I read the file.\n\n@Sol write the summary'])
  assert.deepEqual([reply('summary').agent_id, reply('NO_REPLY').agent_id], ['a-sol', 'a-luna'])

  // (h) whitespace only is an empty answer: the blank row goes and the one retry still happens.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm8', text: '@Luna say it' })
  const t8 = reply('\n')
  assert.equal(s.rows(`SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t8.id).length, 0)
  assert.equal(d('m8', 'a-luna').attempt, 1)
  reply('ok')

  // (i) a bot from another project's team is neither called nor handed off to here.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm9', text: '@Zed hi', mentions: ['a-zed'] })
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE message_id = 'm9' AND agent_id = 'a-zed'`).length, 0)
  reply('fine')
  s.ok('message.send', { conversationId: 'c1', messageId: 'm10', text: '@Luna ask Zed' })
  reply('@Zed thoughts?')
  assert.equal(s.rows(`SELECT * FROM deliveries WHERE agent_id = 'a-zed'`).length, 0)

  // (j) the person's "send now" restarts the bot that was asked: their message carries the request on, and Luna hears how it ended.
  const asked = (m: string) => {
    s.ok('message.send', { conversationId: 'c1', messageId: m, text: '@Luna go' })
    reply('@Sol build it')
    const sol = next()
    s.ok('message.send', { conversationId: 'c1', messageId: `${m}now`, text: '@Sol in blue', restart: true })
    return sol
  }
  const steered = (id: string) => s.f.ended(id, { outcome: 'interrupted' })
  const left = () => s.rows(`SELECT * FROM deliveries WHERE state = 'queued'`).length
  steered(asked('m11'))
  assert.equal(reply('built in blue').agent_id, 'a-sol')
  assert.equal(reply('checked').agent_id, 'a-luna')
  assert.ok(input.includes(`${format('pt-BR', 'bot.answered', { name: 'Sol' })}\nbuilt in blue`), input)
  assert.equal(s.row<Delivery>(`SELECT * FROM deliveries ORDER BY rowid DESC LIMIT 1`).root_id, d('m11', 'a-luna').id, 'still the chain that asked')
  // Restarted twice, the first time by killing a program that ignored the interrupt.
  s.f.lost(asked('m12'), { reason: 'killed', stderrTail: '' })
  const twice = next()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm12b', text: '@Sol no, red', restart: true })
  steered(twice)
  assert.equal(reply('built in red').agent_id, 'a-sol')
  assert.equal(reply('checked').agent_id, 'a-luna')
  // Its program died on the interrupt, or never confirmed the request: the person's message still carries it on.
  for (const [m, end] of [['m12x', (id) => s.f.lost(id, { reason: 'exit', stderrTail: '' })],
    ['m12u', (id) => (s.db.prepare('UPDATE turns SET acked_at = NULL WHERE id = ?').run(id), s.f.lost(id, { reason: 'exit', stderrTail: '' }))],
    ['m12f', (id) => s.f.ended(id, { outcome: 'failed', failure: { class: 'other', message: 'aborted', source: 'status' } })]] as [string, (id: string) => void][]) {
    end(asked(m))
    assert.equal(reply(`${m} in blue`).agent_id, 'a-sol', m)
    assert.equal(reply('checked').agent_id, 'a-luna', m)
    assert.ok(input.includes(`${m} in blue`), input)
    assert.equal(left(), 0, m)
  }
  // Sol archived before the person's message ran: Luna hears it.
  steered(asked('m12a'))
  s.ok('agent.archive', { agentId: 'a-sol', archived: true })
  assert.equal(reply('fine').agent_id, 'a-luna')
  assert.equal(left(), 0)
  s.ok('agent.archive', { agentId: 'a-sol', archived: false })
  // The person's words came back with Sol, paused; sent on, their answer reaches Luna after all.
  s.ok('delivery.steer', { deliveryId: s.row<Delivery>(`SELECT * FROM deliveries WHERE state = 'queued'`).id })
  assert.equal(reply('late').agent_id, 'a-sol')
  assert.equal(reply('good').agent_id, 'a-luna')
  assert.ok(input.includes('late'), input)
  assert.equal(left(), 0)
  // The message taken back, before or after the turn ended: Luna hears there is no answer.
  for (const first of [true, false]) {
    const m = first ? 'm13' : 'm14', sol = asked(m)
    if (!first) steered(sol)
    s.ok('delivery.cancel', { deliveryId: d(`${m}now`, 'a-sol').id })
    if (first) steered(sol)
    assert.equal(reply('fine').agent_id, 'a-luna')
    assert.ok(input.includes(format('pt-BR', 'bot.noAnswer', { names: 'Sol' })), input)
  }
  // Two asked, both failed: Luna hears it once, also when the person's words to one of them come back later and fail too.
  const fails = (id: string) => s.f.ended(id, { outcome: 'failed', failure: { class: 'refused', message: 'x', source: 'protocol' } })
  const heard = s.rows(`SELECT 1 FROM messages WHERE json_extract(meta, '$.code') = 'botNoAnswer'`).length
  s.ok('message.send', { conversationId: 'c1', messageId: 'm14d', text: '@Luna go' })
  reply('@Sol part A\n@Bea part B')
  const [turnA, turnB] = [next(), next()]
  s.ok('message.send', { conversationId: 'c1', messageId: 'm14dnow', text: '@Sol in blue', restart: true })
  steered(turnA)
  s.ok('delivery.cancel', { deliveryId: d('m14dnow', 'a-sol').id, batchId: 'bd' })
  fails(turnB)
  assert.equal(reply('fine').agent_id, 'a-luna')
  s.ok('delivery.restore', { batchId: 'bd' })
  fails(next())
  assert.deepEqual([s.rows(`SELECT 1 FROM messages WHERE json_extract(meta, '$.code') = 'botNoAnswer'`).length - heard, left()], [1, 0])
  // Deleted from the queue and brought back (Desfazer): its answer still reaches Luna.
  steered(asked('m14z'))
  s.ok('delivery.cancel', { deliveryId: d('m14znow', 'a-sol').id, batchId: 'bz' })
  assert.equal(reply('NO_REPLY').agent_id, 'a-luna')
  s.ok('delivery.restore', { batchId: 'bz' })
  assert.equal(reply('restored').agent_id, 'a-sol')
  assert.equal(reply('good').agent_id, 'a-luna')
  // Stop on the restarted turn ends it there.
  steered(asked('m15'))
  const last = next()
  s.ok('turn.stop', { turnId: last })
  s.f.ended(last, { outcome: 'interrupted' })
  assert.equal(left(), 0)
  // So does a Stop in the chain that asked, while the person's message still runs.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm15b', text: '@Luna @Bea go' })
  const [asks, bea] = [next(), next()]
  s.f.text(asks, '@Sol build it')
  s.f.ended(asks, { outcome: 'completed' })
  const built = next()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm15c', text: '@Sol in blue', restart: true })
  steered(built)
  s.ok('turn.stop', { turnId: bea })
  steered(bea)
  assert.equal(reply('blue').agent_id, 'a-sol')
  assert.equal(left(), 0)
  // An ordinary "send now" asks nobody anything.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm16', text: '@Luna go' })
  const own = next()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm16b', text: '@Luna no, this', restart: true })
  steered(own)
  assert.equal(reply('this').agent_id, 'a-luna')
  assert.equal(left(), 0)
  s.check()
})

test('project.team with a conversation writes one activity notice per added or removed bot, outside the model input', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a-apple', name: 'Apple', provider: 'claude', model: 'haiku' })
  s.ok('agent.create', { agentId: 'a-sol', name: 'Sol', provider: 'claude', model: 'haiku', persona: JSON.stringify({ role: 'x' }) })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a-apple' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  const notices = () => s.rows<Message>(`SELECT * FROM messages WHERE conversation_id = 'c1' AND kind = 'notice'`).map((m) => JSON.parse(m.meta).code)
  s.ok('project.team', { projectId: 'p1', conversationId: 'c1', team: { leaderId: null, members: [{ agentId: 'a-sol' }] } })
  assert.deepEqual(notices(), ['botAdded'])
  s.ok('project.team', { projectId: 'p1', conversationId: 'c1', team: null })
  assert.deepEqual(notices(), ['botAdded', 'botRemoved'])
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'hi' })
  const c = s.start('c1')
  assert.ok(!c.input.text.includes('Sol'))
})

test('a bot created without an AI waits for one: held as no_ai, no turn, and choosing the AI releases it', (t) => {
  const s = setup(t)
  assert.deepEqual(s.ok('agent.create', { agentId: 'b1', name: 'Lia', provider: '', persona: '{"template":"support"}' }), { agentId: 'b1', model: null })
  assert.equal(state(s.ctx).agents.find((a) => a.id === 'b1')!.provider, '')
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'b1' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  assert.equal(schedulePump(s.db, s.clock), 0)
  assert.equal(s.row<{ n: number }>('SELECT count(*) n FROM turns').n, 0)
  assert.equal(s.obj(`SELECT state, hold_reason FROM deliveries WHERE message_id = 'm1'`).hold_reason, 'no_ai')
  s.ok('agent.update', { agentId: 'b1', provider: 'claude' })
  assert.equal(schedulePump(s.db, s.clock), 1)
  assert.equal(JSON.parse(s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn'`).payload).provider, 'claude')
  // Another AI never keeps the old one's model.
  s.ok('agent.update', { agentId: 'b1', provider: 'codex' })
  assert.equal(state(s.ctx).agents.find((a) => a.id === 'b1')!.model, null)

  // A routine of a bot without an AI fails with the reason instead of running forever.
  s.ok('agent.create', { agentId: 'b2', name: 'Sem', provider: '', persona: '{"template":"support"}' })
  s.ok('routine.create', { routineId: 'r1', name: 'R', agentId: 'b2', prompt: 'x', schedule: '0 9 * * *' })
  s.ok('routine.run', { routineId: 'r1', runId: 'run1' })
  assert.equal(s.row<{ state: string }>(`SELECT state FROM routine_runs WHERE id = 'run1'`).state, 'failed')
})

test('@ reaches the bots of the personal default team in a chat without a project or in one that inherits it', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  for (const [id, name] of [['b1', 'Bia'], ['b2', 'Solto']] as const) s.ok('agent.create', { agentId: id, name, provider: 'claude', persona: '{"template":"support"}' })
  s.ok('team.update', { team: { leaderId: null, members: [{ agentId: 'b1' }], edges: [] } })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  s.ok('project.create', { projectId: 'p1', name: 'P', conversationId: 'c2' })
  const who = (c: string, m: string, bot: string) => {
    s.ok('message.send', { conversationId: c, messageId: m, text: 'oi', mentions: [bot] })
    return s.rows<Delivery>(`SELECT * FROM deliveries WHERE message_id = '${m}'`).map((d) => d.agent_id)
  }
  assert.deepEqual([who('c1', 'm1', 'b1'), who('c2', 'm2', 'b1'), who('c1', 'm3', 'b2')], [['b1'], ['b1'], ['a1']])
  // A channel reaches its members, on a team or not.
  s.ok('conversation.create', { conversationId: 'c3', agentId: 'b2' })
  s.ok('conversation.create', { conversationId: 'c4', agentId: 'a1', channel: JSON.stringify({ name: 'x', members: ['c3'] }) })
  assert.deepEqual(who('c4', 'm4', 'b2'), ['b2'])
})

test('the AI chosen on the team member is used everywhere: a held message, a bot asked by a bot, a resend, compact and the default model', (t) => {
  const s = setup(t, { caps: { codex: { compact: 'handoff' } } })
  const persona = '{"template":"pm"}'
  s.ok('agent.create', { agentId: 'davi', name: 'Davi', provider: '', persona })
  s.ok('agent.create', { agentId: 'malu', name: 'Malu', provider: 'claude', persona })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'davi' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  assert.equal(schedulePump(s.db, s.clock), 0)
  s.ok('project.team', { projectId: 'p1', team: { leaderId: 'davi', members: [{ agentId: 'davi', provider: 'codex' }, { agentId: 'malu', provider: 'codex' }] } })
  const next = () => {
    assert.equal(schedulePump(s.db, s.clock), 1)
    const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending'`)
    const c = s.f.claimStart(e.id)!
    s.live.add(c.open.sessionRowId)
    s.f.markSent(c.turnId, c.sent)
    s.f.effectDone(e.id)
    s.f.acked(c.turnId)
    return { ...c, turn: s.row<Turn>('SELECT * FROM turns WHERE id = ?', c.turnId) }
  }
  // Held with no AI, released by the choice on the team; the bot leading in its own chat is told about delegate_task only.
  s.ctx.mcp = () => [{ name: BRAND.id, command: 'x', args: [], env: {} }]
  const first = next()
  assert.deepEqual([first.turn.agent_id, first.turn.provider], ['davi', 'codex'])
  assert.match(first.open.systemPrompt, /delegate_task/)
  assert.doesNotMatch(first.open.systemPrompt, /Não há ferramenta de delegar/)
  s.f.text(first.turnId, '@Malu escreva o texto')
  s.f.ended(first.turnId, { outcome: 'completed' })
  // Malu's own AI is Claude with its model: here she runs on Codex, without Claude's model.
  const second = next()
  assert.deepEqual([second.turn.agent_id, second.turn.provider, second.turn.model], ['malu', 'codex', null])
  s.f.text(second.turnId, 'pronto')
  s.f.ended(second.turnId, { outcome: 'completed' })
  const back = next() // her answer goes on to Davi
  assert.equal(back.turn.provider, 'codex')
  s.f.text(back.turnId, 'feito')
  s.f.ended(back.turnId, { outcome: 'completed' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'mais uma' })
  const third = next()
  s.f.ended(third.turnId, { outcome: 'failed', failure: { class: 'refused', message: 'no', source: 'status' } })
  const failed = s.row<Delivery>(`SELECT * FROM deliveries WHERE turn_id = ?`, third.turnId)
  s.ok('delivery.resend', { deliveryId: failed.id, messageId: 'again' })
  const again = next()
  assert.equal(again.turn.provider, 'codex')
  s.f.text(again.turnId, 'ok')
  s.f.ended(again.turnId, { outcome: 'completed' })
  assert.equal(s.ok('session.compact', { conversationId: 'c1' }).mode, 'handoff')

  s.ctx.settings = () => ({ ...DEFAULT_SETTINGS, prefs: { ...DEFAULT_SETTINGS.prefs, defaultModelSelection: 'claude:opus' } })
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'malu', projectId: 'p1' })
  assert.equal(s.obj(`SELECT model FROM conversations WHERE id = 'c2'`).model, null)
})

test('a delegated answer the leader is waiting for comes back once; left running, it still arrives as a message', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'pergunte' })
  const leader = s.start('c1')
  const child = (id: string) => {
    s.ok('conversation.create', { conversationId: id, agentId: 'a1', channel: JSON.stringify({ worker_of: 'c1', task: id, waited: leader.turnId, asked: `m-${id}` }) })
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: 'e aí?' })
    return s.start(id).turnId
  }
  const end = (turnId: string) => (s.f.text(turnId, 'minha opinião'), s.f.ended(turnId, { outcome: 'completed' }))
  const back = () => s.rows<{ id: string }>(`SELECT id FROM messages WHERE conversation_id = 'c1' AND id LIKE 'worker:%'`).length
  const [fast, long, broken, slow, late] = ['fast', 'long', 'broken', 'slow', 'late'].map(child)
  end(fast!)
  s.f.ended(broken!, { outcome: 'failed', failure: { class: 'refused', message: 'no', source: 'status' } })
  assert.equal(back(), 0, 'delegate_task hands it over, and says it failed')
  // Only the turn it asked for: what the sub-chat says next (another bot answered it, a follow-up) still arrives.
  s.ok('message.send', { conversationId: 'fast', messageId: 'more', text: 'e agora?' })
  end(s.start('fast').turnId)
  assert.equal(back(), 1)
  // Asked with ask_chat, that follow-up is the tool's to bring back, however old the sub-chat is.
  s.clock.advance(6 * 60_000)
  s.db.prepare(`UPDATE conversations SET channel = json_set(channel, '$.asked', 'again') WHERE id = 'fast'`).run()
  s.ok('message.send', { conversationId: 'fast', messageId: 'again', text: 'e então?' })
  end(s.start('fast').turnId)
  assert.equal(back(), 1)
  s.db.prepare(`UPDATE messages SET created_at = ? WHERE id = 'm-long'`).run(s.clock.now())
  s.f.text(long!, 'x'.repeat(ANSWER_MAX_CHARS + 1))
  s.f.ended(long!, { outcome: 'completed' })
  assert.equal(back(), 2, 'cut in the tool result, so it arrives whole')
  s.clock.advance(5 * 60_000)
  end(slow!)
  assert.equal(back(), 3, 'the wait was over')
  // Out of quota, the leader is told at once and stops waiting: the answer after the pause arrives as a message.
  s.f.ended(child('quota'), { outcome: 'failed', failure: { class: 'limit', message: 'usage limit', source: 'protocol', resetsAt: s.clock.now() + 60_000 } })
  assert.equal(back(), 3)
  s.ok('rest.clear', { provider: 'claude' })
  end(s.start('quota').turnId)
  assert.equal(back(), 4, 'after the pause')
  s.f.ended(leader.turnId, { outcome: 'completed' })
  end(late!)
  assert.equal(back(), 5)
})

test('a task that failed before any turn: said by the tool while the leader waits for it, else as one message', (t) => {
  const s = setup(t)
  s.base()
  s.ok('agent.create', { agentId: 'b1', name: 'Bia', provider: 'codex' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'peça' })
  const leader = s.start('c1')
  s.ok('conversation.create', { conversationId: 'sub', agentId: 'b1', channel: JSON.stringify({ worker_of: 'c1', task: 'sub', waited: leader.turnId, asked: 'm-sub' }) })
  s.ok('message.send', { conversationId: 'sub', messageId: 'm-sub', text: 'faça' })
  s.ok('login.update', { login: 'default:codex', enabled: false })
  const back = () => s.rows(`SELECT 1 FROM messages WHERE conversation_id = 'c1' AND id LIKE 'worker:%'`).length
  schedulePump(s.db, s.clock, { failed: (d) => taskNotRun(s.ctx, d) })
  assert.equal(s.row<Delivery>(`SELECT * FROM deliveries WHERE message_id = 'm-sub'`).reason, 'exhausted')
  assert.equal(back(), 0, 'delegate_task hands it over')
  for (let i = 0; i < 2; i++) s.ok('task.release', { conversationId: 'sub', messageId: 'm-sub' })
  assert.equal(back(), 1, 'it had given up waiting')

  // The same for one that was cut, and whose continuation no AI is left to run.
  s.ok('login.update', { login: 'default:codex', enabled: true })
  s.ok('conversation.create', { conversationId: 'cut', agentId: 'b1', channel: JSON.stringify({ worker_of: 'c1', task: 'cut', waited: leader.turnId, asked: 'm-cut' }) })
  s.ok('message.send', { conversationId: 'cut', messageId: 'm-cut', text: 'faça' })
  const cut = s.start('cut', 'codex')
  s.f.sessionId(cut.open.sessionRowId, 'n1')
  s.f.lost(cut.turnId, { stderrTail: '', reason: 'exit' })
  s.ok('login.update', { login: 'default:codex', enabled: false })
  schedulePump(s.db, s.clock, { failed: (d) => taskNotRun(s.ctx, d) })
  assert.deepEqual(s.obj(`SELECT state, reason FROM deliveries WHERE conversation_id = 'cut' AND kind = 'continue'`), { state: 'failed', reason: 'exhausted' })
  assert.equal(back(), 1, 'delegate_task still waits for it')
  for (let i = 0; i < 2; i++) s.ok('task.release', { conversationId: 'cut', messageId: 'm-cut' })
  assert.equal(back(), 2)
})

test('a task that ends while its coordinator cannot take a message is kept for it: archived, deleted, its login off, going back', (t) => {
  const s = setup(t)
  s.base()
  let n = 0
  const end = () => {
    const id = `sub${++n}`
    s.ok('conversation.create', { conversationId: id, agentId: 'a1', channel: JSON.stringify({ worker_of: 'c1', task: id }) })
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: '[Do chat "c1"]\nfaça' })
    const { turnId } = s.start(id)
    return () => (s.f.text(turnId, `answer ${id}`), s.f.ended(turnId, { outcome: 'completed' }), s.check(), `answer ${id}`)
  }
  const waiting = () => s.rows<{ text: string; h: string | null }>(`SELECT m.text, d.hold_reason h FROM deliveries d JOIN messages m ON m.id = d.message_id
    WHERE d.conversation_id = 'c1' AND d.state = 'queued' AND m.deleted_batch IS NULL ORDER BY m.n`).map((x) => [x.text.split('\n').at(-1), x.h])
  const shut = end()
  s.ok('conversation.archive', { conversationId: 'c1', archived: true })
  const one = shut()
  assert.deepEqual(waiting(), [])
  s.ok('conversation.archive', { conversationId: 'c1', archived: false })
  assert.deepEqual(waiting(), [[one, 'stopped']])
  const gone = end()
  s.ok('conversation.delete', { conversationId: 'c1', deleted: true })
  const two = gone()
  s.ok('conversation.delete', { conversationId: 'c1', deleted: false, archived: false })
  assert.deepEqual(waiting().map((x) => x[0]), [one, two])
  s.db.exec(`UPDATE deliveries SET state = 'done' WHERE state = 'queued'`)
  const off = end()
  s.ok('login.update', { login: 'default:claude', enabled: false })
  const three = off()
  assert.deepEqual(waiting(), [[three, null]], 'the pump finds another AI or says so in the chat')
  s.ok('login.update', { login: 'default:claude', enabled: true })
  s.db.exec(`UPDATE deliveries SET state = 'done' WHERE state = 'queued'`)

  // Going back to an earlier message: what arrives meanwhile is not part of what goes away.
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  s.f.ended(s.start('c1').turnId, { outcome: 'completed' })
  for (const how of ['done', 'refused'] as const) {
    const back = end()
    s.db.prepare(`INSERT INTO rewinds (batch_id, conversation_id, message_id, turn_id, from_n, files, state, created_at)
      SELECT ?, 'c1', 'm1', turn_id, (SELECT n FROM messages WHERE id = 'm1'), 1, 'restoring', ? FROM deliveries WHERE message_id = 'm1'`).run(how, s.clock.now())
    const text = back()
    if (how === 'done') s.f.rewindDone(how)
    else s.f.rewindSet(how, { state: 'refused' })
    assert.deepEqual(waiting(), [[text, null]], how)
    if (how === 'done') assert.equal(s.rows(`SELECT 1 FROM sessions WHERE conversation_id = 'c1' AND state = 'open'`).length, 0, 'the session that remembers what went away does not take it')
    s.db.exec(`UPDATE deliveries SET state = 'done' WHERE state = 'queued'`)
  }
})

test('a task taken off the queue, or whose AI was archived, is told to its coordinator once; the AI brought back does not run it', (t) => {
  const s = setup(t)
  s.base()
  s.ok('agent.create', { agentId: 'b1', name: 'Bia', provider: 'claude' })
  const told = () => s.rows<{ text: string }>(`SELECT text FROM messages WHERE conversation_id = 'c1' AND id LIKE 'worker:%' ORDER BY n`).map((m) => m.text.split('\n')[1]!)
  for (const id of ['x', 'y']) {
    s.ok('conversation.create', { conversationId: id, agentId: 'b1', channel: JSON.stringify({ worker_of: 'c1', task: id }) })
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: '[Do chat "c1"]\nfaça' })
  }
  s.ok('message.send', { conversationId: 'y', messageId: 'mine', text: 'e isto' })
  s.ok('delivery.cancel', { deliveryId: s.row<Delivery>(`SELECT * FROM deliveries WHERE message_id = 'm-x'`).id })
  assert.deepEqual(told(), [`${format('pt-BR', 'worker.stopped', { title: 'x' })}.`])
  s.ok('agent.archive', { agentId: 'b1', archived: true })
  assert.equal(told().length, 2)
  assert.ok(told()[1]!.includes(format('pt-BR', 'error.agent_archived')))
  // Archiving and bringing back the chat meanwhile queues nothing for an AI that is gone; the AI back, the person's own words wait for them.
  s.ok('conversation.archive', { conversationId: 'y', archived: true })
  s.ok('conversation.archive', { conversationId: 'y', archived: false })
  const queued = () => s.rows<{ text: string; h: string }>(`SELECT m.text, d.hold_reason h FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.state = 'queued' AND d.agent_id = 'b1'`).map((x) => [x.text, x.h])
  assert.deepEqual(queued(), [])
  s.ok('agent.archive', { agentId: 'b1', archived: false })
  assert.deepEqual(queued(), [['e isto', 'stopped']])
})

test('a task\'s result in the queue: it comes back with its AI, and taking it off says nothing about the chat it is in; a cut task closed before it went on is told', (t) => {
  const s = setup(t)
  s.base()
  s.ok('agent.create', { agentId: 'b1', name: 'Bia', provider: 'claude' })
  const told = (id: string) => s.rows<{ text: string }>(`SELECT text FROM messages WHERE conversation_id = ? AND id LIKE 'worker:%' AND deleted_batch IS NULL ORDER BY n`, id).map((m) => m.text.split('\n').slice(1).join(' '))
  const open = (id: string, of: string) => {
    s.ok('conversation.create', { conversationId: id, agentId: 'b1', channel: JSON.stringify({ worker_of: of, task: id }) })
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: `[Do chat "${of}"]\nfaça` })
    return s.start(id).turnId
  }
  const end = (turnId: string, text: string) => (s.f.text(turnId, text), s.f.ended(turnId, { outcome: 'completed' }))
  const mid = open('mid', 'c1')
  const [one, two] = [open('one', 'mid'), open('two', 'mid')]
  end(mid, 'handed out')
  end(one, 'um')
  s.ok('delivery.cancel', { deliveryId: s.row<Delivery>(`SELECT * FROM deliveries WHERE conversation_id = 'mid' AND state = 'queued'`).id })
  end(two, 'dois')
  s.ok('agent.archive', { agentId: 'b1', archived: true })
  assert.equal(told('c1').length, 1, told('c1').join())
  s.ok('agent.archive', { agentId: 'b1', archived: false })
  const back = s.rows<{ text: string }>(`SELECT m.text FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.conversation_id = 'mid' AND d.state = 'queued'`)
  assert.equal(back.length, 1)
  assert.match(back[0]!.text, /dois/)

  const cut = open('cut', 'c1')
  s.f.sessionId(s.row<Turn>('SELECT * FROM turns WHERE id = ?', cut).session_id, 'n-cut')
  s.f.lost(cut, { stderrTail: '', reason: 'exit' })
  assert.deepEqual([told('c1').length, s.rows(`SELECT 1 FROM deliveries WHERE kind = 'continue' AND state = 'queued'`).length], [1, 1], 'it goes on')
  s.ok('conversation.archive', { conversationId: 'cut', archived: true })
  assert.equal(told('c1').at(-1), `${format('pt-BR', 'worker.stopped', { title: 'cut' })}.`)
})

test('what the person had waiting for an AI archived by an older version comes back with it', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'mine', text: 'e isto' })
  s.db.exec(`UPDATE agents SET archived_at = 1 WHERE id = 'a1'`)
  schedulePump(s.db, s.clock, { failed: () => assert.fail('nobody waits for it') })
  assert.equal(s.obj('SELECT state FROM deliveries').state, 'cancelled')
  s.ok('agent.archive', { agentId: 'a1', archived: false })
  assert.deepEqual(s.obj(`SELECT m.text, d.hold_reason FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.state = 'queued'`), { text: 'e isto', hold_reason: 'stopped' })
})

test('Stop on a chat stops the tasks it handed out, theirs too, and none of them wakes it; a stopped task alone still reports', (t) => {
  const s = setup(t)
  s.base()
  const send = (id: string, messageId: string, text = '[Do chat "x"]\nfaça') => s.ok('message.send', { conversationId: id, messageId, text })
  const child = (id: string, of: string) => {
    s.ok('conversation.create', { conversationId: id, agentId: 'a1', channel: JSON.stringify({ worker_of: of, task: id }) })
    send(id, `m-${id}`)
    return s.start(id).turnId
  }
  const turn = (id: string) => s.row<Turn>('SELECT * FROM turns WHERE id = ?', id)
  const back = (id: string) => s.rows(`SELECT 1 FROM messages WHERE conversation_id = ? AND id LIKE 'worker:%'`, id).length
  const queue = (id: string) => s.rows<Delivery>(`SELECT * FROM deliveries WHERE conversation_id = ? AND state = 'queued'`, id).map((d) => [d.message_id, d.hold_reason])
  send('c1', 'm1', 'divida')
  const leader = s.start('c1').turnId
  const plain = child('plain', 'c1'), middle = child('middle', 'c1'), low = child('low', 'middle')
  // Between two of its turns, with its own task still at work.
  const idle = child('idle', 'c1'), under = child('under', 'idle')
  s.f.ended(idle, { outcome: 'completed' })
  assert.equal(back('c1'), 1)
  send('plain', 'next')
  send('plain', 'typed', 'e isto aqui')
  s.ok('turn.stop', { turnId: leader })
  assert.deepEqual([leader, plain, middle, low, under].map((id) => turn(id).state), Array(5).fill('stopping'))
  assert.deepEqual(queue('plain'), [['typed', 'stopped']], 'what the person wrote there waits for them')
  s.f.ended(plain, { outcome: 'interrupted' })
  s.f.text(low, 'pronto')
  s.f.ended(low, { outcome: 'completed' }) // ended by itself before the stop reached it
  s.f.lost(middle, { stderrTail: '', reason: 'killed' })
  s.f.ended(under, { outcome: 'interrupted' })
  s.f.ended(leader, { outcome: 'interrupted' })
  assert.deepEqual(['c1', 'middle', 'idle'].map(back), [1, 0, 0])
  assert.equal(schedulePump(s.db, s.clock), 0, 'nothing starts again')

  send('c1', 'm2', 'de novo')
  const again = s.start('c1').turnId
  const alone = child('alone', 'c1')
  s.ok('turn.stop', { turnId: alone })
  s.f.ended(alone, { outcome: 'interrupted' })
  assert.deepEqual([back('c1'), turn(again).state], [2, 'running'])

  // What the person started in a task's chat is theirs: stopping the coordinator leaves it running.
  send('alone', 'mine', 'agora eu')
  const mine = s.start('alone').turnId
  s.ok('turn.stop', { turnId: again })
  assert.equal(turn(mine).state, 'running')
})

test('a bot whose permission was refused and said nothing: the coordinator is told so, never that it is done', (t) => {
  const s = setup(t)
  s.base()
  s.ok('agent.create', { agentId: 'bot', name: 'Gil', provider: 'claude', model: 'haiku', persona: JSON.stringify({ template: 'dev', avatar: { shape: 1, color: 2 }, role: 'Dev' }) })
  s.ok('conversation.create', { conversationId: 'sub', agentId: 'bot', channel: '{"worker_of":"c1","task":"README"}' })
  s.ok('message.send', { conversationId: 'sub', messageId: 'm-sub', text: 'faça' })
  const { turnId } = s.start('sub')
  s.f.tool(turnId, { t: 'tool', phase: 'end', id: 'x', name: 'Bash', kind: 'command', ok: false, denied: true })
  s.f.ended(turnId, { outcome: 'completed' })
  assert.match(s.row<{ text: string }>(`SELECT text FROM messages WHERE id = ?`, `worker:${turnId}`).text, /refused|recusada/)
})

test('messages held by Stop wait for the person: a task\'s result and another AI\'s message run without them', (t) => {
  const s = setup(t)
  s.base()
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  const first = s.start('c1').turnId
  s.ok('message.send', { conversationId: 'c1', messageId: 'held', text: 'depois' })
  s.ok('turn.stop', { turnId: first })
  s.f.ended(first, { outcome: 'interrupted' })
  const hold = () => s.obj(`SELECT state, hold_reason FROM deliveries WHERE message_id = 'held'`)
  s.ok('conversation.create', { conversationId: 'sub', agentId: 'a1', channel: '{"worker_of":"c1","task":"sub"}' })
  s.ok('message.send', { conversationId: 'sub', messageId: 'm-sub', text: 'faça' })
  const sub = s.start('sub').turnId
  s.f.text(sub, 'feito')
  s.f.ended(sub, { outcome: 'completed' })
  assert.deepEqual(hold(), { state: 'queued', hold_reason: 'stopped' })
  const agent: AuthContext = { kind: 'token', agent: { conversationId: 'sub', agentId: 'a1' } } as AuthContext
  accepted(command(s.ctx, { id: 'from-ai', type: 'message.send', payload: { conversationId: 'c1', messageId: 'ai', text: 'recado' } }, agent))
  assert.deepEqual(hold(), { state: 'queued', hold_reason: 'stopped' })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm2', text: 'segue' })
  assert.deepEqual(hold(), { state: 'queued', hold_reason: null })
})

test('the call that waited for a task is gone: its answer arrives once as a message, unless the person stopped the one who asked', (t) => {
  const s = setup(t)
  s.base()
  const back = () => s.rows<{ text: string }>(`SELECT text FROM messages WHERE conversation_id = 'c1' AND id LIKE 'worker:%'`).map((m) => m.text.split('\n').at(-1))
  let n = 0
  const lead = () => (s.ok('message.send', { conversationId: 'c1', messageId: `lead${++n}`, text: 'divida' }), s.start('c1').turnId)
  const child = (id: string, leader: string) => {
    s.ok('conversation.create', { conversationId: id, agentId: 'a1', channel: JSON.stringify({ worker_of: 'c1', task: id, waited: leader, asked: `m-${id}` }) })
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: 'e aí?' })
    return s.start(id).turnId
  }
  const end = (turnId: string, text: string) => (s.f.text(turnId, text), s.f.ended(turnId, { outcome: 'completed' }))
  const release = (id: string) => s.ok('task.release', { conversationId: id, messageId: `m-${id}` })
  const leader = lead()
  const before = child('before', leader), after = child('after', leader), broken = child('broken', leader)
  release('before')
  end(before, 'um')
  assert.deepEqual(back(), ['um'], 'released, then answered')
  end(after, 'dois')
  s.f.ended(broken, { outcome: 'failed', failure: { class: 'refused', message: 'não deu', source: 'status' } })
  assert.equal(back().length, 1, 'the call has it, as far as anyone knows')
  release('after')
  release('after')
  release('broken')
  assert.deepEqual(back().slice(0, 2), ['um', 'dois'])
  assert.match(back()[2]!, /não deu/)
  const unsure = child('unsure', leader)
  s.db.prepare('UPDATE turns SET acked_at = NULL WHERE id = ?').run(unsure)
  s.f.lost(unsure, { stderrTail: '', reason: 'ack_timeout' })
  assert.equal(back().length, 3)
  release('unsure')
  release('unsure')
  assert.equal(back()[3], `${format('pt-BR', 'worker.uncertain', { title: 'unsure' })}.`)
  s.db.exec(`DELETE FROM deliveries WHERE message_id = (SELECT id FROM messages WHERE text LIKE '%unsure%' AND id LIKE 'worker:%'); DELETE FROM messages WHERE text LIKE '%unsure%' AND id LIKE 'worker:%'`)
  // Its CLI dies twice while the call waits: the second continuation is still the answer to that call.
  let twice = child('twice', leader)
  for (let i = 0; i < 2; i++) {
    s.f.sessionId(s.row<Turn>('SELECT * FROM turns WHERE id = ?', twice).session_id, 'n-twice')
    s.f.lost(twice, { stderrTail: '', reason: 'exit' })
    twice = s.start('twice').turnId
  }
  end(twice, 'enfim')
  assert.equal(back().length, 3, 'the call has it')
  const late = child('late', leader)
  end(late, 'tarde')
  s.ok('turn.stop', { turnId: leader })
  release('late')
  assert.equal(back().length, 3)

  // Two of them changed the same file: only that note went ahead of the answer, which still has to come.
  s.f.ended(leader, { outcome: 'interrupted' })
  const again = lead(), dir = path.join(s.dir, 'both')
  fs.mkdirSync(dir)
  const pair = ['x', 'y'].map((id) => {
    const turnId = child(id, again)
    s.db.prepare('UPDATE conversations SET cwd = ? WHERE id = ?').run(dir, id)
    for (const phase of ['start', 'end'] as const) s.f.tool(turnId, { t: 'tool', phase, id: 'e', name: 'Edit', kind: 'file_change', ok: true, input: { file_path: path.join(dir, 'a.ts'), old_string: 'a', new_string: 'b' } })
    return turnId
  })
  end(pair[1]!, 'quatro')
  const all = () => s.rows<{ text: string }>(`SELECT text FROM messages WHERE conversation_id = 'c1' AND id LIKE 'worker:%'`).map((m) => m.text).slice(3)
  assert.deepEqual([all().length, all()[0]!.includes('a.ts'), all()[0]!.includes('quatro')], [1, true, false])
  release('y')
  release('y')
  assert.deepEqual(all().map((m) => m.includes('quatro')), [false, true])
})

test('a task split from a task, and so on, ends at four levels; the team\'s own chart may be deeper', (t) => {
  const s = setup(t)
  s.base()
  const make = (id: string, of: string, more: object = {}) => ({ conversationId: id, agentId: 'a1', channel: JSON.stringify({ worker_of: of, task: id, ...more }) })
  for (let i = 1; i <= 4; i++) s.ok('conversation.create', make(`w${i}`, i === 1 ? 'c1' : `w${i - 1}`))
  assert.equal(s.no('conversation.create', make('w5', 'w4')), 'too_deep')
  for (let i = 1; i <= 6; i++) s.ok('conversation.create', make(`d${i}`, i === 1 ? 'c1' : `d${i - 1}`, { delegated_to: 'a1', node: 'a1' }))
  s.ok('conversation.create', make('d7', 'd6'))
  // With no chart, handing work on by an AI's name is no different from splitting it.
  assert.equal(s.no('conversation.create', make('n5', 'w4', { delegated_to: 'a1' })), 'too_deep')
})

test('a plain AI in a team: the person\'s own chats with it stay as they were, and a member\'s side chat or copy stays the member\'s', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'claude', name: 'Claude', provider: 'claude', model: 'haiku' })
  s.ok('conversation.create', { conversationId: 'own', agentId: 'claude' })
  s.ok('team.update', { team: { leaderId: 'm-1', members: [{ id: 'm-1', agentId: 'claude', name: 'Compara', model: 'opus' }, { id: 'm-2', agentId: 'claude', name: 'Opina', model: 'sonnet' }] } })
  s.ok('conversation.create', { conversationId: 'lead', agentId: 'claude', channel: '{"node":"m-1"}' })
  s.ok('conversation.create', { conversationId: 'member', agentId: 'claude', channel: '{"worker_of":"lead","node":"m-2"}' })
  const run = (id: string) => {
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: 'oi' })
    const c = s.start(id)
    s.f.text(c.turnId, 'ok')
    s.f.ended(c.turnId, { outcome: 'completed' })
    return [s.row<Turn>('SELECT * FROM turns WHERE id = ?', c.turnId).model, /delegate_task/.test(c.open.systemPrompt), /Compara|Opina/.test(c.open.systemPrompt)]
  }
  assert.deepEqual([run('own'), run('lead'), run('member')], [['haiku', false, false], ['opus', true, true], ['sonnet', false, true]])
  s.ok('conversation.side', { conversationId: 'member', newConversationId: 'side' })
  s.ok('conversation.fork', { conversationId: 'member', messageId: 'm-member', newConversationId: 'copy' })
  assert.deepEqual([run('side'), run('copy')], [['sonnet', false, true], ['sonnet', false, true]])
})

test('a session whose messages so far were all /commands is reopened with its instructions still to go', (t) => {
  const s = setup(t)
  s.base()
  const pending = ['/help', 'oi', 'de novo'].map((text, i) => {
    s.ok('message.send', { conversationId: 'c1', messageId: `i${i}`, text })
    const c = s.start('c1')
    s.f.sessionId(c.open.sessionRowId, c.open.nativeId!)
    s.f.text(c.turnId, 'ok')
    s.f.ended(c.turnId, { outcome: 'completed' })
    return [c.open.started, c.open.introPending]
  })
  assert.deepEqual(pending, [[false, undefined], [true, true], [true, undefined]])
})

test('state: recent verbs, last step and hand-off label are what a full read of the history gives', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  const convs = ['c1', 'c2', 'c3', 'c4', 'c5'] // c5 never gets a tool that shows
  for (const c of convs) {
    s.ok('conversation.create', { conversationId: c, agentId: 'a1' })
    s.db.prepare(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at) VALUES (?, ?, 'a1', 'claude', '', '', 0)`).run(`s-${c}`, c)
  }
  // The reads state() did before it kept marks: the whole history, newest first.
  const full = () => {
    const by = new Map<string, { verbs: string[]; step: string; from?: string }>()
    for (const r of s.rows<{ c: string; name: string; verb: string; target: string | null }>(`SELECT t.conversation_id c, tc.name, tc.verb, tc.target
      FROM tool_calls tc JOIN turns t ON t.id = tc.turn_id ORDER BY tc.started_at DESC, tc.rowid DESC`)) {
      if (/^(todowrite|exitplanmode)$/i.test(r.name)) continue
      if (!by.has(r.c)) by.set(r.c, { verbs: [], step: r.target ? `${r.name}: ${r.target}` : r.name })
      const e = by.get(r.c)!
      if (e.verbs.length < 5 && !e.verbs.includes(r.verb)) e.verbs.push(r.verb)
    }
    return convs.map((c) => {
      const from = s.rows<{ text: string }>(`SELECT text FROM messages WHERE conversation_id = ? AND author = 'person' AND kind = 'text'
        AND deleted_batch IS NULL AND text LIKE '[Do chat "%' ORDER BY n DESC`, c).map((m) => /^\[Do chat "(.*)"\]\n/.exec(m.text)?.[1]).find((x) => x !== undefined)
      return [c, by.get(c)?.verbs, by.get(c)?.step, from]
    })
  }
  const same = (why: string) => {
    const got = state(s.ctx).conversations
    assert.deepEqual(convs.map((id) => got.find((c) => c.id === id)!).map((c) => [c.id, c.toolVerbs, c.lastStep, c.handoff?.from]), full(), why)
  }
  const TOOLS = [['Read', 'read'], ['Bash', 'run'], ['Edit', 'edit'], ['Write', 'create'], ['Grep', 'search'], ['WebFetch', 'web'], ['Task', 'agent'], ['TodoWrite', 'other'], ['ExitPlanMode', 'other']]
  const pick = (n: number) => Math.floor(s.clock.random() * n)
  let k = 0
  /** A finished turn from `from` on with n tools at random moments (ties too); turns of one chat may overlap. */
  const turn = (c: string, from: number, n: number) => {
    const id = `t${++k}`
    s.db.prepare(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES (?, ?, 'person', ?, ?)`).run(`m-${id}`, c,
      ['oi', '[Do chat "Plano"]\nfaça', `[Do chat "Chat ${id}"]\nfaça`, '[do chat "caixa"]\nx', '[Do chat "sem quebra"]'][pick(5)]!, from)
    s.db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, turn_id, created_at, updated_at)
      VALUES (?, ?, ?, 'a1', ?, 'person', ?, 'done', ?, 0, 0)`).run(`d-${id}`, `m-${id}`, c, `${c}:a1`, `d-${id}`, id)
    s.db.prepare(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at, ended_at)
      VALUES (?, ?, ?, 'a1', ?, ?, 'claude', 'normal', 'ask', 'completed', ?, ?)`).run(id, `d-${id}`, `${c}:a1`, c, `s-${c}`, from, from + 100)
    for (let i = 0; i < n; i++) {
      const [name, verb] = c === 'c5' ? TOOLS[7 + pick(2)]! : TOOLS[pick(TOOLS.length)]!
      s.db.prepare(`INSERT INTO tool_calls (turn_id, id, name, kind, verb, target, state, text_at, input, started_at) VALUES (?, ?, ?, 'x', ?, ?, 'ok', 0, 'x', ?)`)
        .run(id, `x${i}`, name!, verb!, pick(3) ? `alvo-${id}-${i}` : null, from + pick(20) * 10)
    }
  }
  same('no tools yet')
  for (let round = 0; round < 12; round++) {
    for (let i = 0; i < 4; i++) turn(convs[pick(5)]!, 1000 + round * 60 + pick(100), pick(8))
    same(`round ${round}`)
  }
  turn('c1', 10, 6) // an import: older than what is there, written later
  same('older rows written later')
  s.db.prepare(`UPDATE tool_calls SET target = 'chegou depois' WHERE rowid = (SELECT tc.rowid FROM tool_calls tc JOIN turns t ON t.id = tc.turn_id
    WHERE t.conversation_id = 'c2' AND tc.name NOT IN ('TodoWrite', 'ExitPlanMode') ORDER BY tc.started_at DESC, tc.rowid DESC LIMIT 1)`).run()
  same('a target that arrived after the start')
  s.db.prepare(`UPDATE messages SET deleted_batch = 'b' WHERE conversation_id = 'c3'`).run()
  same('a rewind hides messages, not tools')
  assert.ok(state(s.ctx).conversations.some((c) => c.toolVerbs?.length === 5) && state(s.ctx).conversations.some((c) => c.handoff), 'the data reaches the limits')
})

test('provider.changed: only when it differs from the last one announced; a change the page already read is announced back', (t) => {
  const s = setup(t)
  let login: 'ok' | 'no' = 'ok'
  s.ctx.detected = () => ({ claude: { found: true, path: '/bin/claude', version: '2.1.302', login } })
  const said = () => readEvents(s.db).filter((e) => e.type === 'provider.changed').map((e) => (e.data as { provider: { id: string; login: string } }).provider)
    .filter((p) => p.id === 'claude').map((p) => p.login)
  announceProviders(s.ctx)
  const all = readEvents(s.db).length
  announceProviders(s.ctx)
  announceProviders(s.ctx, 'claude')
  assert.equal(readEvents(s.db).length, all, 'nothing changed, nothing said')
  login = 'no' // a sign-out sets it without a word; the re-check after it announces it
  announceProviders(s.ctx)
  assert.deepEqual(said(), ['ok', 'no'])
  login = 'ok'
  assert.equal(state(s.ctx).providers.find((p) => p.id === 'claude')!.testedVersion, '2.1.302', 'an older tested version is a tested one')
  login = 'no' // the last announced again, but a page has read 'ok' since
  announceProviders(s.ctx)
  assert.deepEqual(said(), ['ok', 'no', 'no'])
})

test('an API connection pointed at another site loses its saved key; another page of the same site keeps it', async () => {
  await run({}, async (te) => {
    accepted(te.cmd('agent.create', { agentId: 'api', name: 'API', provider: 'openai', endpoint: 'https://api.example.com/v1', model: 'm' }))
    const saved = () => Object.keys(JSON.parse(readSecretFile(path.join(te.dir, 'data', 'keys.json')) ?? '{}'))
    te.engine.setKey('api', 'chave-falsa-1234')
    accepted(te.cmd('agent.update', { agentId: 'api', endpoint: 'https://api.example.com/v2' }))
    assert.deepEqual(saved(), ['api'])
    accepted(te.cmd('agent.update', { agentId: 'api', endpoint: 'https://other.example/v1' }))
    assert.deepEqual(saved(), [])
  })
})

test('a saved keys file that does not open: the app starts, says it, and keeps the file when a new key is saved', async () => {
  await run({}, async (te) => {
    const data = path.join(te.dir, 'data')
    accepted(te.cmd('agent.create', { agentId: 'api', name: 'API', provider: 'openai', endpoint: 'https://api.example.com/v1', model: 'm' }))
    assert.equal(te.engine.state().engine.lost, undefined)
    fs.writeFileSync(path.join(data, 'keys.json'), Buffer.alloc(40))
    fs.writeFileSync(path.join(data, 'connectors.json'), Buffer.alloc(40))
    te.engine.setKey('api', 'chave-falsa-1234')
    listConnectors(data)
    assert.deepEqual(te.engine.state().engine.lost, ['keys', 'connectors'])
    assert.deepEqual(fs.readdirSync(data).filter((f) => f.includes('.unreadable-')).map((f) => f.split('.unreadable-')[0]).sort(), ['connectors.json', 'keys.json'])
    assert.deepEqual(JSON.parse(readSecretFile(path.join(data, 'keys.json'))!), { api: 'chave-falsa-1234' })
  })
})

test('a key taken out while the disk refuses the save is not used again, nor written back with the next one', async (t) => {
  await run({}, async (te) => {
    accepted(te.cmd('agent.create', { agentId: 'api', name: 'API', provider: 'openai', endpoint: 'https://api.example.com/v1', model: 'm' }))
    te.engine.setKey('api', 'chave-falsa-1234')
    const full = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) })
    assert.throws(() => te.cmd('agent.update', { agentId: 'api', endpoint: 'https://other.example.com/v1' }), /full/)
    await te.restart() // with the disk still full
    assert.throws(() => te.engine.setKey('api', 'nova-falsa-1234'), /full/)
    full.mock.restore()
    await te.restart()
    assert.deepEqual(JSON.parse(readSecretFile(path.join(te.dir, 'data', 'keys.json'))!), {}, 'the old key does not come back with a restart')
    te.engine.setKey('b', 'outra-falsa-1234')
    assert.deepEqual(JSON.parse(readSecretFile(path.join(te.dir, 'data', 'keys.json'))!), { b: 'outra-falsa-1234' })
  })
})

test("a helper text goes out on the chat's own Claude account, never on a login that is off, nor to Claude when nobody uses it", (t) => {
  const s = setup(t)
  const db = s.db
  s.ok('agent.create', { agentId: 'cx', name: 'Cx', provider: 'codex' })
  assert.equal(helperLogin(db, { unasked: true }), null, 'only another AI is used: nothing goes to Claude by itself')
  assert.deepEqual(helperLogin(db, {}), { accountId: null }, 'a Claude model the person chose')
  s.ok('account.create', { accountId: 'work', provider: 'claude', label: 'Trabalho' })
  s.ok('agent.create', { agentId: 'cl', name: 'Cl', provider: 'claude', accountId: 'work' })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'cl' })
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'cx' })
  const cwd = (db.prepare(`SELECT cwd FROM conversations WHERE id = 'c1'`).get() as { cwd: string }).cwd
  assert.deepEqual([helperLogin(db, { conversationId: 'c1', unasked: true }), helperLogin(db, { cwd }), helperLogin(db, { conversationId: 'c2' })],
    [{ accountId: 'work' }, { accountId: 'work' }, { accountId: null }])
  s.ok('login.update', { login: 'default:claude', enabled: false })
  assert.deepEqual([helperLogin(db, { conversationId: 'c1' }), helperLogin(db, { conversationId: 'c2' }), helperLogin(db, {})], [{ accountId: 'work' }, null, null])
})

test("an untrusted folder changes the start of the person's own Claude, not of a guest's: it runs in a folder of theirs", (t) => {
  const s = setup(t)
  const cwd = path.join(s.dir, 'repo')
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: './key.sh' }))
  for (const [n, untrusted] of [[1, true], [2, undefined]] as const) {
    s.ok('agent.create', { agentId: `g${n}`, name: `G${n}`, provider: 'claude' })
    if (n === 2) s.db.exec(`UPDATE agents SET peer_person_id = 'maria' WHERE id = 'g2'`)
    s.ok('conversation.create', { conversationId: `g${n}`, agentId: `g${n}`, cwd })
    s.ok('message.send', { conversationId: `g${n}`, messageId: `g${n}`, text: 'oi' })
    const c = s.start(`g${n}`)
    assert.deepEqual([c.open.untrusted, c.input.untrusted], [untrusted, untrusted])
  }
})

test('a file written by a terminal command counts for the same-file warning only when no other AI could have written it', (t) => {
  const s = setup(t)
  s.base()
  const dir = path.join(s.dir, 'repo')
  fs.mkdirSync(dir)
  let n = 0
  const chat = (cwd = dir) => {
    const id = `t${++n}`
    s.ok('conversation.create', { conversationId: id, agentId: 'a1', title: id, cwd })
    s.ok('message.send', { conversationId: id, messageId: `m-${id}`, text: 'faça' })
    return { id, turn: s.start(id).turnId }
  }
  type Chat = ReturnType<typeof chat>
  type Step = { file?: string; name?: string; kind?: 'command' | 'file_change' | 'mcp' | 'subagent'; ms?: number; input?: object; open?: true; denied?: true }
  /** One step of ms; returns when it ran and its id. */
  const step = (c: Chat, o: Step = {}) => {
    const e = { t: 'tool' as const, id: `x${++n}`, name: o.name ?? (o.file ? 'Edit' : 'Bash'), kind: o.kind ?? (o.file ? 'file_change' as const : 'command' as const) }
    const input = o.input ?? (o.file ? { file_path: path.join(dir, o.file) } : { command: 'node gen.js' })
    s.f.tool(c.turn, { ...e, phase: 'start', input })
    const at = s.clock.now() + 1
    s.clock.advance(o.ms ?? 10)
    if (!o.open) s.f.tool(c.turn, { ...e, phase: 'end', ok: !o.denied, ...(o.denied && { denied: true }), input })
    return { id: e.id, at }
  }
  const wrote = (x: { id: string; at: number }, file = 'a.ts', at = x.at) => s.f.toolCp([x.id], { c: 'c'.repeat(40), a: 1, r: 0, f: 1, n: 1 }, [{ path: file, at }])
  const told = (...cs: Chat[]) => cs.map((c) => s.rows(`SELECT 1 FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.code') = 'same_file'`, c.id).length)
  const later = () => s.clock.advance(5000)
  const done = (...cs: Chat[]) => (cs.forEach((c) => s.f.ended(c.turn, { outcome: 'completed' })), later())
  /** The other AI edits a.ts, `between` happens, this one's command writes it. */
  const after = (between: (a: Chat, b: Chat) => void, cwd?: string) => {
    const a = chat(), b = chat(cwd)
    step(a, { file: 'a.ts' })
    later()
    between(a, b)
    const r = told(a, b)
    done(a, b)
    s.clock.advance(3_600_000) // what this case left in the background is forgotten
    return r
  }
  assert.deepEqual(after((_, b) => (wrote(step(b)), later(), wrote(step(b)))), [1, 1], 'said once')
  assert.deepEqual(after((_, b) => wrote(step(b), 'b.ts')), [0, 0], 'another file')
  assert.deepEqual(after((_, b) => wrote(step(b), 'a.ts', s.clock.now() - 5000)), [0, 0], "in the restore point, written before the command: the other's edit")
  assert.deepEqual(after((_, b) => wrote(step(b, { denied: true }))), [0, 0], 'it never ran')
  assert.deepEqual(after((_, b) => wrote(step(b)), path.join(s.dir, 'copy')), [0, 0], 'its own copy of the project')
  assert.deepEqual(after((a, b) => (step(a, { open: true }), later(), wrote(step(b)))), [0, 0], 'both ran a command then: nobody is named')
  assert.deepEqual(after((a, b) => (step(a, { input: { command: 'npm run watch', run_in_background: true } }), later(), wrote(step(b)))), [0, 0], 'left running in the background')
  assert.deepEqual(after((a, b) => (step(a, { input: { command: 'x'.repeat(9000), run_in_background: true } }), later(), wrote(step(b)))), [0, 0], 'the same, with an input cut before the flag')
  assert.deepEqual(after((a) => {
    step(a, { input: { command: 'npm run watch', run_in_background: true } })
    s.f.ended(a.turn, { outcome: 'completed' })
    later()
    const c = chat(), d = chat()
    step(c, { file: 'a.ts' })
    later()
    wrote(step(d))
    assert.deepEqual(told(c, d), [0, 0])
    done(c, d)
  }), [0, 0], 'left in the background by a turn that already ended')
  assert.deepEqual(after((a, b) => {
    step(a, { name: 'apply_patch', kind: 'file_change', open: true, input: { patchText: Array.from({ length: 60 }, (_, i) => `*** Update File: p${i}.ts`).join('\n') } })
    wrote(step(b))
  }), [0, 0], 'an edit of more files than its step names')
  const up = path.join(s.dir, 'other')
  assert.deepEqual(after((a, b) => {
    s.f.tool(a.turn, { t: 'tool', phase: 'start', id: 'up', name: 'Edit', kind: 'file_change', input: { file_path: path.join(up, 'z.ts') } })
    s.f.tool(a.turn, { t: 'tool', phase: 'end', id: 'up', name: 'Edit', kind: 'file_change', ok: true, input: { file_path: path.join(up, 'z.ts') } })
    later()
    wrote(step(b), '../other/z.ts')
    for (const c of [a, b]) assert.equal(s.rows<{ f: string }>(`SELECT json_extract(meta, '$.params.file') f FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.code') = 'same_file'`, c.id)[0]?.f, '../other/z.ts')
  }), [1, 1], 'outside the folder: no full path')
  const link = path.join(s.dir, 'link')
  fs.symlinkSync(dir, link, 'junction')
  assert.deepEqual(after(() => {
    const a = chat(link), b = chat(link)
    step(a, { file: 'a.ts', input: { file_path: path.join(fs.realpathSync.native(dir), 'a.ts') } }) // by its real path
    later()
    wrote(step(b))
    assert.deepEqual(told(a, b), [1, 1])
    for (const c of [a, b]) assert.equal(s.rows<{ f: string }>(`SELECT json_extract(meta, '$.params.file') f FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.code') = 'same_file'`, c.id)[0]?.f, 'a.ts')
    done(a, b)
  }), [0, 0], 'a folder opened through a link')
  if (process.platform === 'win32') assert.deepEqual(after((a, b) => {
    for (const c of [a, b]) {
      s.f.tool(c.turn, { t: 'tool', phase: 'start', id: 'far', name: 'Edit', kind: 'file_change', input: { file_path: 'Q:\\private\\y.ts' } })
      s.f.tool(c.turn, { t: 'tool', phase: 'end', id: 'far', name: 'Edit', kind: 'file_change', ok: true, input: { file_path: 'Q:\\private\\y.ts' } })
    }
    for (const c of [a, b]) assert.equal(s.rows<{ f: string }>(`SELECT json_extract(meta, '$.params.file') f FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.code') = 'same_file'`, c.id)[0]?.f, 'y.ts')
  }), [1, 1], 'on another drive: only its name')
  assert.deepEqual(after((a, b) => (step(a, { file: 'a.ts', open: true }), wrote(step(b)))), [0, 0], 'the other was editing it at that moment')
  assert.deepEqual(after((a, b) => (step(a, { file: 'b.ts', open: true }), wrote(step(b)))), [1, 1], 'the other was editing another file')
  assert.deepEqual(after((_, b) => wrote(step(b, { name: 'mcp__openwizard__terminal_send', kind: 'mcp' }))), [1, 1], "the app's terminal")
  assert.deepEqual(after((a, b) => (step(a, { name: 'subAgent', kind: 'subagent', open: true }), later(), wrote(step(b)))), [0, 0], "the other's subagent may have written it")
  for (const name of ['mcp__openwizard__browser_wait', 'openwizard/browser_wait'])
    assert.deepEqual(after((a, b) => (step(a, { name, kind: 'mcp', open: true }), later(), wrote(step(b)))), [1, 1], `${name} writes no file`)
  assert.deepEqual(after((_, b) => {
    const x = step(b, { name: 'openwizard/terminal_send', kind: 'mcp', open: true })
    s.db.prepare(`INSERT INTO attention (id, conversation_id, turn_id, kind, provider_request_id, summary, level, state, decision, created_at, expires_at, closed_at)
      VALUES (?, ?, ?, 'approval', 'mcp:1', 'x', 'ask', 'answered', 'allow', ?, ?, ?)`).run(`q-${b.id}`, b.id, b.turn, s.clock.now(), s.clock.now() + 60_000, s.clock.now() + 60_000)
    s.clock.advance(60_000)
    wrote(x)
  }), [0, 0], "written while the app's terminal still waited for a yes")

  assert.deepEqual(after((a, b) => {
    const files = Array.from({ length: 12 }, (_, i) => `f${i}.ts`)
    for (const file of files) step(a, { file })
    later()
    const x = step(b)
    s.f.toolCp([x.id], { c: 'c'.repeat(40), a: 1, r: 0, f: 12, n: 1 }, files.map((f) => ({ path: f, at: x.at })))
  }), [8, 8], 'a command that rewrites everything does not fill the chat')

  const asked = new Set<string>(), prepare = s.db.prepare.bind(s.db)
  s.db.prepare = (sql: string) => (asked.add(sql), prepare(sql))
  after((_, b) => wrote(step(b)))
  s.db.prepare = prepare
  const reads = [...asked].filter((q) => q.includes('run_in_background'))
  assert.equal(reads.length, 1)
  const plan = prepare(`EXPLAIN QUERY PLAN ${reads[0]}`).all(...reads[0]!.match(/\?/g)!.map(() => '')).map((r) => String(r.detail))
  assert.ok(!plan.some((x) => /^SCAN (x|t|c)\b/.test(x)), `reads the whole history: ${plan.join('; ')}`)

  // The command came first, the edit after; then two commands, one after the other.
  for (const second of [(c: Chat) => void step(c, { file: 'a.ts' }), (c: Chat) => wrote(step(c))]) {
    const a = chat(), b = chat()
    wrote(step(a))
    later()
    second(b)
    assert.deepEqual(told(a, b), [1, 1])
    done(a, b)
  }
})

test('two AIs in one folder: the second knows who is there and what they changed; the same file twice is said once, in both places', (t) => {
  const s = setup(t)
  s.base()
  const dir = path.join(s.dir, 'repo')
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
  s.ok('conversation.create', { conversationId: 'lead', agentId: 'a1', title: 'Coordena', cwd: dir })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'lead' })
  const chat = (conversationId: string, title: string, cwd = dir, channel?: string) => {
    s.ok('conversation.create', { conversationId, agentId: 'a1', title, cwd, projectId: 'p1', ...(channel && { channel }) })
    s.ok('message.send', { conversationId, messageId: `m-${conversationId}`, text: 'faça' })
    return s.start(conversationId)
  }
  let n = 0
  const edit = (turnId: string, file: string, o: { denied?: true; name?: string } = {}) => {
    const id = `e${++n}`
    s.f.tool(turnId, { t: 'tool', phase: 'start', id, name: o.name ?? 'Edit', kind: o.name ? 'read' : 'file_change' })
    s.f.tool(turnId, { t: 'tool', phase: 'end', id, name: o.name ?? 'Edit', kind: o.name ? 'read' : 'file_change', ok: !o.denied, ...(o.denied && { denied: true }), input: { file_path: file, old_string: 'a', new_string: 'b' } })
  }
  const told = (id: string) => s.rows<{ text: string; meta: string }>(`SELECT text, meta FROM messages WHERE conversation_id = ? AND kind = 'notice'`, id)
    .map((m) => JSON.stringify(m)).filter((m) => m.includes('same_file'))

  const a = chat('ca', 'Topo')
  edit(a.turnId, path.join(dir, 'sub', 'a.ts'))
  const b = chat('cb', 'Rodapé', path.join(dir, 'sub'), JSON.stringify({ worker_of: 'lead', task: 'Rodapé' }))
  assert.match(b.input.text, /"a\.ts"/, 'as this chat sees the path')
  assert.doesNotMatch(b.input.text, /Topo/, "another chat's title may be a guest's words")
  // Another copy of the project, whatever the file is called, is no clash.
  const far = chat('cc', 'Cópia', path.join(s.dir, 'copy'))
  assert.doesNotMatch(far.input.text, /a\.ts/)
  edit(far.turnId, path.join(s.dir, 'copy', 'sub', 'a.ts'))
  edit(b.turnId, path.join(dir, 'sub', 'b.ts'))
  edit(b.turnId, path.join(dir, 'sub', 'a.ts'), { name: 'Read' })
  edit(b.turnId, path.join(dir, 'sub', 'a.ts'), { denied: true })
  assert.deepEqual([...told('ca'), ...told('cb'), ...told('cc')], [])
  s.clock.advance(5)
  s.f.ended(a.turnId, { outcome: 'completed' }) // it finished while the other was at work: what that one read is old all the same
  // A guest's AI works on their computer: whatever it says it changed is no clash here, and it is told nothing of our copies.
  s.ok('agent.create', { agentId: 'gia', name: 'Gia', provider: 'claude' })
  s.db.exec(`UPDATE agents SET peer_person_id = 'maria' WHERE id = 'gia'`)
  s.ok('conversation.create', { conversationId: 'cg', agentId: 'gia', title: 'Da Maria', cwd: dir, projectId: 'p1', channel: JSON.stringify({ worker_of: 'lead', task: 'x', copy: { sub: 'web' } }) })
  s.db.prepare(`UPDATE conversations SET worktree = '{"branch":"ow/guest"}' WHERE id = 'cg'`).run()
  s.ok('message.send', { conversationId: 'cg', messageId: 'm-cg', text: 'faça' })
  const g = s.start('cg')
  assert.doesNotMatch(g.input.text, /ow\/guest/)
  edit(g.turnId, path.join(dir, 'sub', 'a.ts'))
  assert.deepEqual(told('cg'), [])
  // The same file under two spellings in one patch is one file.
  s.f.tool(b.turnId, { t: 'tool', phase: 'start', id: 'patch', name: 'apply_patch', kind: 'file_change' })
  s.f.tool(b.turnId, { t: 'tool', phase: 'end', id: 'patch', name: 'apply_patch', kind: 'file_change', ok: true, input: { patchText: '*** Update File: a.ts\n*** Move to: ./a.ts' } })
  edit(b.turnId, path.join(dir, 'sub', 'a.ts'))
  assert.equal(told('cb').length, 1)
  assert.match(told('cb')[0]!, /Topo/)
  // Whoever changed it first is told too, once, with its own path; the board reads both from the list of chats.
  assert.equal(told('ca').length, 1)
  assert.match(told('ca')[0]!, /Rodapé/)
  const shown = (id: string) => state(s.ctx).conversations.find((x) => x.id === id)!.sameFile
  assert.deepEqual([shown('ca')?.file, shown('ca')?.chat, shown('cb')?.chat, shown('cc')], ['sub/a.ts', 'Rodapé', 'Topo', undefined])
  // A third one on the same file: who was already told of it is not told again.
  const third = chat('ct', 'Terceiro')
  edit(third.turnId, path.join(dir, 'sub', 'a.ts'))
  assert.deepEqual([told('ct').length, told('cb').length], [1, 1])
  s.ok('turn.stop', { turnId: third.turnId })
  s.f.ended(third.turnId, { outcome: 'interrupted' })
  assert.equal(state(s.ctx).conversations.find((x) => x.id === 'ct')!.lastTurn, 'stopped', 'half done is not delivered')
  s.f.text(b.turnId, 'pronto')
  s.f.ended(b.turnId, { outcome: 'completed' })
  const back = s.row<Message>(`SELECT * FROM messages WHERE conversation_id = 'lead' AND id = ?`, `worker:${b.turnId}`)
  assert.match(back.text, /pronto[\s\S]*a\.ts/, 'the coordinator is told too')
  // One that ended before this turn began is no clash.
  s.clock.advance(5)
  const d = chat('cd', 'Depois')
  edit(d.turnId, path.join(dir, 'sub', 'a.ts'))
  assert.deepEqual(told('cd'), [])
  s.f.ended(d.turnId, { outcome: 'completed' })

  // The coordinator waits for the task it gave, then touches it up: one after the other, no warning and no extra message.
  s.clock.advance(5)
  const boss = s.row<{ n: number }>(`SELECT count(*) n FROM turns WHERE conversation_id = 'lead' AND state IN ('starting','running')`).n
    ? s.row<{ id: string }>(`SELECT id FROM turns WHERE conversation_id = 'lead' ORDER BY rowid DESC LIMIT 1`).id : s.start('lead').turnId
  edit(boss, path.join(dir, 'x.ts'))
  const e = chat('ce', 'Termina', dir, JSON.stringify({ worker_of: 'lead', task: 'Termina', waited: boss, asked: 'm-ce' }))
  assert.doesNotMatch(e.input.text, /x\.ts/)
  edit(e.turnId, path.join(dir, 'x.ts'))
  edit(e.turnId, path.join(dir, 'y.ts'))
  s.f.text(e.turnId, 'feito')
  s.f.ended(e.turnId, { outcome: 'completed' })
  s.clock.advance(5)
  edit(boss, path.join(dir, 'y.ts'))
  assert.deepEqual([...told('ce'), ...told('lead')], [])
  assert.equal(s.row(`SELECT 1 FROM messages WHERE id = ?`, `worker:${e.turnId}`), undefined, 'its answer already came back in the call')
  // The same through a task that gave it on to a third: it was waited for all the way up.
  const mid = chat('cm', 'Meio', dir, JSON.stringify({ worker_of: 'lead', task: 'Meio', waited: boss, asked: 'm-cm' }))
  const low = chat('cn', 'Fim', dir, JSON.stringify({ worker_of: 'cm', task: 'Fim', waited: mid.turnId, asked: 'm-cn' }))
  edit(low.turnId, path.join(dir, 'q.ts'))
  s.f.text(low.turnId, 'feito')
  s.f.ended(low.turnId, { outcome: 'completed' })
  s.clock.advance(5)
  s.f.text(mid.turnId, 'feito')
  s.f.ended(mid.turnId, { outcome: 'completed' })
  s.clock.advance(5)
  edit(boss, path.join(dir, 'q.ts'))
  assert.deepEqual(told('lead'), [])
  // It gave up on the one in the middle, still at work: what the third changed is news to it.
  const mid2 = chat('cm2', 'Meio', dir, JSON.stringify({ worker_of: 'lead', task: 'Meio', waited: boss, asked: 'm-cm2' }))
  const low2 = chat('cn2', 'Fim', dir, JSON.stringify({ worker_of: 'cm2', task: 'Fim', waited: mid2.turnId, asked: 'm-cn2' }))
  edit(low2.turnId, path.join(dir, 'k.ts'))
  s.f.text(low2.turnId, 'feito')
  s.f.ended(low2.turnId, { outcome: 'completed' })
  s.clock.advance(6 * 60_000)
  edit(boss, path.join(dir, 'k.ts'))
  assert.equal(told('lead').length, 1)
  s.db.exec(`DELETE FROM messages WHERE conversation_id = 'lead' AND kind = 'notice'`)
  // Stopped while it waited: nobody is left to hand the answer over, so it comes as a message.
  const x = chat('cs', 'Parada', dir, JSON.stringify({ worker_of: 'lead', task: 'Parada', waited: boss, asked: 'm-cs' }))
  s.db.exec(`UPDATE turns SET state = 'stopping' WHERE id = '${boss}'`)
  s.f.text(x.turnId, 'feito')
  s.f.ended(x.turnId, { outcome: 'completed' })
  s.db.exec(`UPDATE turns SET state = 'running' WHERE id = '${boss}'`)
  assert.ok(s.row(`SELECT 1 FROM messages WHERE id = ?`, `worker:${x.turnId}`))
  // A coordinator that does not wait, or no longer waits, works at the same time as its task.
  const free = chat('cw', 'Solta', dir, JSON.stringify({ worker_of: 'lead', task: 'Solta' }))
  edit(free.turnId, path.join(dir, 'w.ts'))
  s.f.ended(free.turnId, { outcome: 'completed' })
  edit(boss, path.join(dir, 'w.ts'))
  assert.equal(told('lead').length, 1)
  const slow = chat('cl', 'Lenta', dir, JSON.stringify({ worker_of: 'lead', task: 'Lenta', waited: boss, asked: 'm-cl' }))
  s.clock.advance(6 * 60_000)
  edit(boss, path.join(dir, 'v.ts'))
  edit(slow.turnId, path.join(dir, 'v.ts'))
  assert.equal(told('cl').length, 1)
  s.f.ended(slow.turnId, { outcome: 'completed' })

  // A task in its own copy: the bot is told where it works and the coordinator what to bring over, and neither shows in the chat.
  s.f.ended(boss, { outcome: 'completed' })
  s.ok('conversation.create', { conversationId: 'cf', agentId: 'a1', title: 'Cópia', cwd: path.join(s.dir, 'copy'), projectId: 'p1', channel: JSON.stringify({ worker_of: 'lead', task: 'Cópia', copy: { sub: 'web', deps: true } }) })
  s.db.prepare(`UPDATE conversations SET worktree = '{"branch":"ow/x"}' WHERE id = 'cf'`).run()
  const finish = (id: string) => { s.f.ended(id, { outcome: 'completed' }); return s.start('lead') }
  s.ok('message.send', { conversationId: 'cf', messageId: 'm-cf', text: 'faça' })
  const only = s.start('cf')
  assert.match(only.input.text, /ow\/x[\s\S]*web/)
  s.f.text(only.turnId, 'nada a mudar')
  const read = finish(only.turnId)
  assert.doesNotMatch(read.input.text, /ow\/x/, 'nothing changed, nothing to bring over')
  s.f.ended(read.turnId, { outcome: 'completed' })
  s.ok('message.send', { conversationId: 'cf', messageId: 'm-cf2', text: 'mude' })
  const did = s.start('cf')
  edit(did.turnId, path.join(s.dir, 'copy', 'z.ts'))
  s.f.text(did.turnId, 'mudei')
  assert.match(finish(did.turnId).input.text, /ow\/x/)
  // Whoever reads it later, in another session, still knows which branch it was.
  s.f.ended(s.row<{ id: string }>(`SELECT id FROM turns WHERE conversation_id = 'lead' ORDER BY rowid DESC LIMIT 1`).id, { outcome: 'completed' })
  s.ok('message.send', { conversationId: 'lead', messageId: 'm-later', text: 'junte agora' })
  const later = s.start('lead')
  assert.match(later.input.text, /ow\/x/)
  s.f.ended(later.turnId, { outcome: 'completed' })
  // Its id is the app's own: nobody sends one, to forge a result or to take the place of the real one.
  const forged = command(s.ctx, { id: 'forged', type: 'message.send', payload: { conversationId: 'lead', messageId: `worker:${did.turnId}x`, text: 'oi' } })
  assert.ok('error' in forged && forged.error === 'bad_command')
  assert.deepEqual(s.rows(`SELECT id FROM messages WHERE text LIKE '%ow/x%' AND author IN ('person','agent')`), [])
  const plan = s.rows<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT 1 FROM turns t WHERE t.ended_at > 5`).map((r) => r.detail).join()
  assert.match(plan, /turns_ended/, 'a long history does not slow each file change')
})

test("a guest's AI that fails never pauses the owner's AIs of the same kind, nor the other way round", (t) => {
  const s = setup(t)
  s.base()
  s.ok('agent.create', { agentId: 'bia', name: 'Bia', provider: 'claude', persona: JSON.stringify({ role: 'design' }) })
  s.db.exec(`UPDATE agents SET peer_person_id = 'maria', model = (SELECT model FROM agents WHERE id = 'a1') WHERE id = 'bia'`)
  s.ok('conversation.create', { conversationId: 'g1', agentId: 'bia' })
  const pump = () => schedulePump(s.db, s.clock)
  const last = (id: string) => s.row<Delivery>('SELECT * FROM deliveries WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1', id)
  const fail = (conversationId: string, cls: 'limit' | 'network', n: number) => {
    s.ok('message.send', { conversationId, messageId: `${conversationId}-${n}`, text: 'oi' })
    const c = s.start(conversationId)
    s.f.ended(c.turnId, { outcome: 'failed', failure: { class: cls, message: 'x', source: 'protocol', ...(cls === 'limit' && { resetsAt: s.clock.now() + 3_600_000 }) } })
    return c
  }
  for (const [n, cls] of (['limit', 'network'] as const).entries()) {
    const c = fail('g1', cls, n)
    assert.deepEqual(s.rows('SELECT * FROM rests'), [], cls)
    assert.deepEqual([last('g1').state, last('g1').hold_reason], ['failed', null], 'said at once, not a message that waits in silence')
    if (n === 0) assert.doesNotMatch(c.open.systemPrompt, /read_chat|list_chats|delegate_task/, 'none of the tools it has not got')
  }
  // The owner's own limit: hers still answers.
  fail('c1', 'limit', 9)
  assert.equal(s.rows('SELECT * FROM rests').length, 1)
  s.ok('message.send', { conversationId: 'g1', messageId: 'g1-ok', text: 'oi' })
  pump()
  assert.equal(last('g1').state, 'starting')
})

test('a share guest: turns their words start run at ask, their AI only reaches their own bots, and gets nothing of the owner\'s memory', async (t) => {
  const s = setup(t, { caps: { codex: { steer: 'native' } } })
  const persona = JSON.stringify({ role: 'helper' })
  const bot = (agentId: string, name: string) => s.ok('agent.create', { agentId, name, provider: 'claude', level: 'full', persona })
  bot('a1', 'Ana')
  bot('luna', 'Luna')
  bot('bia', 'Bia')
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  s.ok('project.team', { projectId: 'p1', team: { leaderId: null, members: [{ agentId: 'a1' }, { agentId: 'luna' }, { agentId: 'bia' }] } })
  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["chat"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at, revoked_at) VALUES ('maria', 's1', 'Maria', 'gd', 0, 0)`)
  openMemory(s.dir).add({ text: 'O dono prefere respostas curtas', author: { kind: 'user' } })
  s.ctx.mcp = () => [{ name: BRAND.id, command: 'x' }, { name: 'notion', command: 'x' }]
  const servers = (c: { open: { mcp?: { name: string }[] } }) => c.open.mcp?.map((m) => m.name)
  let n = 0
  const send = (text: string, o: { auth?: AuthContext; conversationId?: string } = {}) => {
    const messageId = `g${++n}`
    const r = command(s.ctx, { id: `x${messageId}`, type: 'message.send', payload: { conversationId: o.conversationId ?? 'c1', messageId, text } }, o.auth)
    assert.ok('receipt' in r && r.receipt.status === 'accepted', JSON.stringify(r))
    return messageId
  }
  const guest: AuthContext = { kind: 'cookie', role: 'member', deviceId: 'gd' }
  const next = () => {
    schedulePump(s.db, s.clock)
    const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id LIMIT 1`)
    const c = s.f.claimStart(e.id)!
    s.live.add(c.open.sessionRowId)
    s.f.markSent(c.turnId, c.sent)
    s.f.effectDone(e.id)
    s.f.acked(c.turnId)
    return { ...c, turn: s.row<Turn>('SELECT * FROM turns WHERE id = ?', c.turnId) }
  }
  const end = (turnId: string, text: string) => (s.f.text(turnId, text), s.f.ended(turnId, { outcome: 'completed' }))
  const waits = () => s.rows<Delivery>(`SELECT * FROM deliveries WHERE state = 'queued'`).length

  send('oi do dono')
  const own = next()
  assert.equal(own.turn.level, 'full', 'the owner keeps the level they chose')
  assert.match(own.open.systemPrompt + own.input.text, /respostas curtas/)
  assert.deepEqual([servers(own), own.open.guest], [[BRAND.id, 'notion'], undefined])
  end(own.turnId, 'ok')
  // Maria comes in: from here on nothing of that memory is in what her words reach, not even in the session that already had it.
  s.clock.advance(1)
  s.db.prepare(`UPDATE share_people SET revoked_at = NULL, joined_at = ?`).run(s.clock.now())
  s.db.exec(`UPDATE agents SET peer_person_id = 'maria' WHERE id = 'bia'`)
  s.clock.advance(1)

  // The owner's AI for the guest, and the bot that one calls: 'ask' all the way.
  send('oi da Maria', { auth: guest })
  const g1 = next()
  assert.deepEqual([g1.turn.agent_id, g1.turn.level, g1.open.level], ['a1', 'ask', 'ask'])
  assert.deepEqual([servers(g1), g1.open.guest], [[BRAND.id], true], "none of the owner's connectors")
  assert.notEqual(g1.open.sessionRowId, own.open.sessionRowId)
  assert.ok(!(g1.open.systemPrompt + g1.input.text).includes('respostas curtas'))
  // Even when the owner has no OpenWizard connectors on the project, open.guest stays true so CLI-configured MCP servers are still disabled.
  const prevMcp = s.ctx.mcp
  s.ctx.mcp = () => [{ name: BRAND.id, command: 'x' }]
  s.ok('conversation.create', { conversationId: 'c1-nomcp', agentId: 'a1', projectId: 'p1' })
  send('sem conector', { conversationId: 'c1-nomcp', auth: guest })
  const gNoMcp = next()
  assert.deepEqual([servers(gNoMcp), gNoMcp.open.guest], [[BRAND.id], true], 'guest flag stays true even without OpenWizard connectors')
  end(gNoMcp.turnId, 'ok')
  s.ctx.mcp = prevMcp
  // What the AI sends elsewhere meanwhile (here a sub-chat) is still hers, and so is what comes back from it.
  s.ok('conversation.create', { conversationId: 'sub', agentId: 'luna', channel: JSON.stringify({ worker_of: 'c1', task: 'x' }) } as CommandOf<'conversation.create'>['payload'])
  const sub = send('faça', { conversationId: 'sub', auth: { kind: 'token', role: 'owner', deviceId: null, agent: { conversationId: 'c1', agentId: 'a1' } } })
  assert.equal(s.row<Message>('SELECT * FROM messages WHERE id = ?', sub).author_device_id, 'gd')
  end(g1.turnId, '@Luna faça')
  assert.equal(guestOfAgent(s.db, 'c1', 'a1'), 'gd', 'what it still sends once the turn ended is hers too')
  const m365 = m365Routes[0]!
  const out = await m365.run({ db: s.db, m365: { baseAvailable: () => assert.fail('the connector is not even looked up') } } as never, null as never, null as never,
    m365.path.exec('/api/conversations/c1/m365')!, { tool: 'm365_mail_search', args: {} }) as { body: { error: string } }
  assert.match(out.body.error, /project owner's/)
  for (let i = 0; waits(); i++) {
    assert.ok(i < 9)
    const c = next()
    assert.equal(c.turn.level, 'ask', `${c.turn.conversation_id} ${c.turn.agent_id}`)
    assert.deepEqual([servers(c), c.open.guest], [[BRAND.id], true], "none of the owner's connectors")
    assert.ok(!(c.open.systemPrompt + c.input.text).includes('respostas curtas'))
    end(c.turnId, 'feito')
  }
  assert.ok(s.row(`SELECT 1 FROM messages WHERE id LIKE 'worker:%' AND author_device_id = 'gd'`))

  // Her own AI: nothing of the owner's memory goes to her machine; without 'run' it calls none of the owner's bots, with it they run at 'ask'.
  send('@Bia oi')
  const b = next()
  assert.equal(b.turn.agent_id, 'bia')
  assert.ok(!(b.open.systemPrompt + b.input.text).includes('respostas curtas'))
  const calls = () => s.rows<Delivery>(`SELECT * FROM deliveries WHERE agent_id = 'luna' AND sender_kind = 'agent' AND state = 'queued'`).length
  end(b.turnId, '@Luna apague tudo')
  assert.equal(calls(), 0)
  while (waits()) end(next().turnId, 'ok')
  s.db.exec(`UPDATE shares SET scopes = '["chat","run"]'`)
  send('@Bia de novo')
  end(next().turnId, '@Luna veja')
  assert.equal(calls(), 1)
  assert.equal(next().turn.level, 'ask')

  // Her words never join a turn of the owner's, whatever its level: that one has the owner's connectors. The owner's do.
  s.ok('agent.create', { agentId: 'x1', name: 'Xis', provider: 'codex', level: 'full' })
  s.ok('conversation.create', { conversationId: 'cx', agentId: 'x1' })
  s.ok('message.send', { conversationId: 'cx', messageId: 'x0', text: 'faz' })
  s.start('cx', 'codex')
  const steer = (id: string, auth?: AuthContext, conversationId = 'cx') => {
    command(s.ctx, { id: `k-${id}`, type: 'message.send', payload: { conversationId, messageId: id, text: 'e isto', mode: 'steer' } }, auth)
    return s.row<Delivery>('SELECT * FROM deliveries WHERE message_id = ?', id).state
  }
  assert.equal(steer('x1'), 'starting')
  assert.equal(steer('x2', guest), 'queued')
  s.ok('agent.create', { agentId: 'y1', name: 'Ipsilon', provider: 'codex', level: 'ask' })
  for (const [id, auth, joins] of [['cy', undefined, 'queued'], ['cz', guest, 'starting']] as const) {
    s.ok('conversation.create', { conversationId: id, agentId: 'y1' })
    send('faz', { conversationId: id, ...(auth && { auth }) })
    s.start(id, 'codex')
    assert.equal(steer(`${id}-1`, guest, id), joins, id)
  }

  // A chat moved into the shared project leaves behind the session that had the memory.
  s.ok('conversation.project', { conversationId: 'cx', projectId: 'p1' })
  assert.equal(s.rows(`SELECT 1 FROM sessions WHERE conversation_id = 'cx' AND state = 'open'`).length, 0)
})

/** Ana's chat in a project shared with Maria ('run'), whose own AI is Bia; Luna is the owner's too. */
function shared(t: test.TestContext) {
  const s = setup(t)
  const persona = JSON.stringify({ role: 'helper' })
  for (const [agentId, name] of [['a1', 'Ana'], ['luna', 'Luna'], ['bia', 'Bia']] as const) s.ok('agent.create', { agentId, name, provider: 'claude', level: 'full', persona })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  s.ok('project.team', { projectId: 'p1', team: { leaderId: null, members: [{ agentId: 'a1' }, { agentId: 'luna' }, { agentId: 'bia' }] } })
  s.db.exec(`INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["chat","run"]', 0)`)
  const joins = (id: string, deviceId: string) => s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('${deviceId}', 'Maria', 'member', 'h-${deviceId}', 0, 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('${id}', 's1', 'Maria', '${deviceId}', 0)`)
  joins('maria', 'gd')
  s.db.exec(`UPDATE agents SET peer_person_id = 'maria' WHERE id = 'bia'`)
  const guest: AuthContext = { kind: 'cookie', role: 'member', deviceId: 'gd' }
  const ana: AuthContext = { kind: 'token', role: 'owner', deviceId: null, agent: { conversationId: 'c1', agentId: 'a1' } }
  let n = 0
  const send = (messageId: string, text: string, auth?: AuthContext, o: { conversationId?: string; again?: string } = {}) => {
    s.clock.advance(1)
    const r = command(s.ctx, { id: `z${++n}`, type: 'message.send', payload: { conversationId: 'c1', messageId, text, ...o } }, auth)
    assert.ok('receipt' in r)
    return r.receipt.error?.code ?? 'ok'
  }
  const next = () => {
    s.clock.advance(1)
    schedulePump(s.db, s.clock)
    const e = s.row<Effect>(`SELECT * FROM effects WHERE kind = 'startTurn' AND state = 'pending' ORDER BY id LIMIT 1`)
    const c = s.f.claimStart(e.id)!
    s.live.add(c.open.sessionRowId)
    s.f.markSent(c.turnId, c.sent)
    s.f.effectDone(e.id)
    s.f.acked(c.turnId)
    return c
  }
  const end = (turnId: string, text: string) => (s.f.text(turnId, text), s.f.ended(turnId, { outcome: 'completed' }))
  const last = () => s.row<Delivery>('SELECT * FROM deliveries ORDER BY rowid DESC LIMIT 1')
  const out = () => (s.clock.advance(1), assert.ok(revokePerson(s.db, s.clock, 'maria')), s.clock.advance(1))
  const waits = () => s.rows<Delivery>(`SELECT * FROM deliveries WHERE state IN ('queued', 'starting')`)
  const pump = () => schedulePump(s.db, s.clock)
  return { ...s, joins, guest, ana, send, next, end, last, out, waits, pump }
}

test("what an AI goes on with by itself in a guest's chain keeps the guest's limits when its chat is archived and comes back", (t) => {
  const s = shared(t)
  s.send('g1', 'oi', s.guest)
  const first = s.next()
  s.end(first.turnId, 'ok')
  const woke = s.f.wake(first.open.sessionRowId, 'npm test')!
  s.f.ended(woke, { outcome: 'failed', failure: { class: 'network', message: 'x', source: 'status' } })
  assert.deepEqual([s.last().sender_kind, s.last().state], ['system', 'queued'])
  for (const archived of [true, false]) s.ok('conversation.archive', { conversationId: 'c1', archived })
  assert.deepEqual([s.last().state, s.last().hold_reason, s.last().root_id], ['queued', 'stopped', s.row<Delivery>(`SELECT * FROM deliveries WHERE message_id = 'g1'`).id])
  s.db.exec('DELETE FROM rests')
  s.ok('queue.resume', { conversationId: 'c1' })
  const c = s.next()
  assert.deepEqual([c.open.level, c.open.guest], ['ask', true])
})

test('a guest who is out: a turn of theirs still running hands out nothing, and what comes back from their work starts nothing; asked again by the owner, it all goes', (t) => {
  const s = shared(t)
  const sub = (id: string) => s.ok('conversation.create', { conversationId: id, agentId: 'luna', projectId: 'p1', channel: JSON.stringify({ worker_of: 'c1', task: id }) } as CommandOf<'conversation.create'>['payload'])
  for (const id of ['sub1', 'sub2', 'sub3']) sub(id)
  s.send('g1', 'oi', s.guest)
  const g = s.next()
  assert.equal(s.send('t1', 'faça', s.ana, { conversationId: 'sub1' }), 'ok')
  const task = s.next()
  s.out()
  assert.equal(s.send('t2', 'faça', s.ana, { conversationId: 'sub2' }), 'guest_gone')
  s.end(g.turnId, 'pronto')
  s.end(task.turnId, 'feito')
  s.pump()
  assert.deepEqual(s.waits(), [])
  const told = s.row<Message>('SELECT * FROM messages WHERE id = ?', `worker:${task.turnId}`)
  assert.match(told.text, /feito/, 'the owner still reads it')
  for (const archived of [true, false]) s.ok('conversation.archive', { conversationId: 'c1', archived })
  assert.deepEqual(s.waits(), [], 'nor does it come back with the chat')

  assert.equal(s.send('g1-again', 'oi', undefined, { again: 'g1' }), 'ok')
  const own = s.next()
  assert.equal(own.open.level, 'ask')
  assert.equal(s.send('t3', 'faça', s.ana, { conversationId: 'sub3' }), 'ok')
  s.end(s.next().turnId, 'feito de novo')
  s.end(own.turnId, 'ok')
  assert.match(s.next().input.text, /feito de novo/)
})

test("a guest's own AI passed work on: it ends with the guest, stays when they only joined again, and the owner's own calls stay", (t) => {
  for (const how of ['removed', 'archived', 'joined again'] as const) {
    const s = shared(t)
    s.send('m1', '@Bia veja')
    s.end(s.next().turnId, '@Luna faça')
    const theirs = s.last()
    s.send('m2', 'Ana, chame')
    s.db.prepare(`UPDATE deliveries SET hold_reason = 'stopped' WHERE id = ?`).run(theirs.id)
    s.end(s.next().turnId, '@Luna ajude')
    const own = s.last()
    assert.deepEqual([theirs.agent_id, own.agent_id, theirs.id !== own.id], ['luna', 'luna', true])
    const state = (d: Delivery) => s.row<Delivery>('SELECT * FROM deliveries WHERE id = ?', d.id).state
    if (how === 'archived') s.ok('conversation.archive', { conversationId: 'c1', archived: true })
    if (how === 'joined again') {
      s.joins('maria2', 'gd2')
      const g = guestOfDevice(s.db, 'gd2')!
      assert.ok(replacePerson(s.db, s.clock, g, 'maria', replaceProof('h-gd', 'guest', 'maria2', 'host'), ['host']))
    } else s.out()
    if (how === 'archived') {
      s.ok('conversation.archive', { conversationId: 'c1', archived: false })
      assert.deepEqual(s.waits().map((d) => d.root_id), [own.root_id])
      continue
    }
    s.pump()
    assert.equal(state(theirs), how === 'removed' ? 'cancelled' : 'queued', how)
    assert.notEqual(state(own), 'cancelled', how)
  }
})

test("a removed guest's work that goes back to the queue leaves it at once, however long it was to rest; sent again, it says why not", (t) => {
  for (const hold of ['rest', 'stopped'] as const) {
    const s = shared(t)
    s.send('g1', 'oi', s.guest)
    const g = s.next()
    s.out()
    if (hold === 'stopped') s.ok('turn.stop', { turnId: g.turnId })
    s.db.prepare(`UPDATE turns SET state = 'interrupted', ended_at = ? WHERE id = ?`).run(s.clock.now(), g.turnId)
    s.db.prepare(`UPDATE deliveries SET state = 'queued', turn_id = NULL, hold_reason = ?, hold_until = ? WHERE message_id = 'g1'`).run(hold, hold === 'rest' ? s.clock.now() + 3_600_000 : null)
    s.pump()
    assert.deepEqual([s.last().state, s.last().hold_reason], ['cancelled', null], hold)
  }
  const s = shared(t)
  const fails = (id: string, text: string, auth?: AuthContext) => {
    s.send(id, text, auth)
    s.f.ended(s.next().turnId, { outcome: 'failed', failure: { class: 'refused', message: 'x', source: 'protocol' } })
    assert.equal(s.last().state, 'failed')
    return s.last().id
  }
  const [theirs, toBia] = [fails('g1', 'oi', s.guest), fails('m1', '@Bia oi')]
  s.out()
  assert.equal(s.no('delivery.resend', { deliveryId: theirs, messageId: 'g1-r' }), 'guest_gone')
  assert.equal(s.rows(`SELECT 1 FROM messages WHERE id = 'g1-r'`).length, 0)
  assert.equal(s.no('delivery.resend', { deliveryId: toBia, messageId: 'm1-r' }), 'agent_archived', 'an AI that left with its guest')
})

test('a bot chat already open gets its memory again, alone and once, when it changed', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude', instructions: 'Escreve bem.', persona: JSON.stringify({ role: 'helper' }) })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  const memory = openMemory(s.dir)
  const old = memory.add({ text: 'Prefere respostas curtas', author: { kind: 'user' } })
  let n = 0
  const ask = (text = 'oi') => {
    s.ok('message.send', { conversationId: 'c1', messageId: `m${++n}`, text })
    const c = s.start()
    s.f.sessionId(c.open.sessionRowId, c.open.nativeId!)
    s.f.text(c.turnId, 'ok')
    s.f.ended(c.turnId, { outcome: 'completed' })
    return c
  }
  const first = ask()
  assert.match(first.open.systemPrompt, /respostas curtas/)
  assert.equal(first.input.text, 'oi')
  assert.equal(ask().input.text, 'oi', 'nothing changed')
  memory.add({ text: 'Mora em Recife', author: { kind: 'user' } })
  assert.equal(ask('/status').input.text, '/status', 'never with a /command')
  const next = ask()
  assert.equal(next.open.sessionRowId, first.open.sessionRowId)
  assert.match(next.input.text, /Mora em Recife/)
  assert.ok(!/Escreve bem|rules update/.test(next.input.text), 'the instructions stay out')
  assert.equal(ask().input.text, 'oi', 'once')
  // A turn that failed before the AI did anything may never have been read: what it carried goes again with the retry.
  memory.add({ text: 'Usa Linux', author: { kind: 'user' } })
  s.ok('message.send', { conversationId: 'c1', messageId: 'retried', text: 'oi' })
  for (let i = 0; i < 2; i++) {
    const c = s.start()
    assert.equal(c.open.sessionRowId, first.open.sessionRowId)
    assert.match(c.input.text, /Usa Linux/, `attempt ${i + 1}`)
    if (i) s.f.text(c.turnId, 'ok')
    s.f.ended(c.turnId, i ? { outcome: 'completed' } : { outcome: 'failed', failure: { class: 'network', message: 'sem rede', source: 'status' } })
    s.db.exec(`UPDATE deliveries SET hold_reason = NULL, hold_until = NULL WHERE state = 'queued'`)
  }
  assert.equal(ask().input.text, 'oi', 'read by now')
  // The same when nothing retries it by itself: a refusal no retry helps, or a process gone before it confirmed the message.
  for (const [i, fact] of ['Usa Vim', 'Usa Zsh'].entries()) {
    memory.add({ text: fact, author: { kind: 'user' } })
    s.ok('message.send', { conversationId: 'c1', messageId: `unread${i}`, text: 'oi' })
    const c = s.start()
    assert.ok(c.input.text.includes(fact))
    if (i) s.db.prepare('UPDATE turns SET acked_at = NULL WHERE id = ?').run(c.turnId), s.f.lost(c.turnId, { stderrTail: '', reason: 'exit' })
    else s.f.ended(c.turnId, { outcome: 'failed', failure: { class: 'auth', message: 'login', source: 'status' } })
    const after = ask()
    assert.equal(after.open.sessionRowId, first.open.sessionRowId)
    assert.ok(after.input.text.includes(fact), `after ${i ? 'a lost process' : 'a refusal'}`)
    assert.equal(ask().input.text, 'oi')
  }
  memory.delete(old.id)
  assert.ok(!ask().input.text.includes('respostas curtas'), 'forgotten')
  assert.equal(ask().input.text, 'oi')
  // A chat opened by an older version kept no mark of its memory: what its session began with says what it knows.
  s.db.exec(`UPDATE sessions SET bot_hash = substr(bot_hash, 1, 40), system_prompt = '${s.row<Session>('SELECT * FROM sessions').system_prompt.replaceAll("'", "''")}'`)
  assert.match(ask().input.text, /Mora em Recife/)
  assert.equal(ask().input.text, 'oi')
  // Compacted: the first prompt, with the old memory, is all that is sure to be left.
  s.ok('session.compact', { conversationId: 'c1' })
  s.f.ended(s.start().turnId, { outcome: 'completed' })
  assert.match(ask().input.text, /Mora em Recife/)
  assert.ok(!ask().input.text.includes('Recife'))
  // Somebody else in the project: what is new stays with the owner.
  s.clock.advance(1)
  s.db.exec(`INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["chat"]', 0);
    INSERT INTO share_people (id, share_id, name, joined_at) VALUES ('maria', 's1', 'Maria', ${s.clock.now()})`)
  s.clock.advance(1)
  memory.add({ text: 'Tem um segredo', author: { kind: 'user' } })
  for (let i = 0; i < 2; i++) { const c = ask(); assert.ok(!/segredo|Recife/.test(c.open.systemPrompt + c.input.text)) }
})

test('a turn reads from the database only what its session has not seen; a new or a stateless one reads the chat whole', (t) => {
  const s = setup(t, { caps: { openai: { process: 'none', resume: false } } })
  s.base()
  const { turnId } = (s.ok('message.send', { conversationId: 'c1', messageId: 'm0', text: 'oi' }), s.start())
  s.f.text(turnId, 'olá')
  s.f.ended(turnId, { outcome: 'completed' })
  s.live.clear()
  for (let i = 1; i <= 50; i++) s.db.exec(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('h${i}', 'c1', 'person', 'velha ${i}', 0)`)
  s.db.exec(`UPDATE sessions SET started = 1, seen_n = (SELECT max(n) - 2 FROM messages WHERE conversation_id = 'c1')`) // two it has not seen
  const prepare = s.db.prepare.bind(s.db)
  let read = 0
  t.mock.method(s.db, 'prepare', (sql: string) => {
    const st = prepare(sql)
    if (!sql.includes(`m.kind IN ('text','continue')`) || !sql.includes(`m.status IN ('done','interrupted')`)) return st
    return { all: (...a: string[]) => { const r = st.all(...a); read = r.length; return r } }
  })
  const claim = (id: string, provider: ProviderId) => {
    s.ok('message.send', { conversationId: 'c1', messageId: id, text: id })
    read = 0
    const c = s.f.claimStart(s.pump('c1', provider))!
    s.db.exec(`UPDATE effects SET state = 'done' WHERE state = 'running'; UPDATE turns SET state = 'failed', failure = '{}', ended_at = 1 WHERE id = '${c.turnId}'; UPDATE deliveries SET state = 'failed' WHERE turn_id = '${c.turnId}'`)
    return c
  }
  const c = claim('m1', 'claude')
  assert.equal(read, 3, 'two unseen and the request itself')
  assert.match(c.input.text, /velha 49[^]*velha 50/)
  assert.ok(!c.input.text.includes('velha 48'))
  claim('m2', 'codex')
  assert.ok(read > 50, 'a new session needs them all')
  claim('m3', 'openai')
  s.db.exec(`UPDATE sessions SET started = 1, seen_n = 999 WHERE provider = 'openai'`)
  claim('m4', 'openai')
  assert.ok(read > 50, 'so does one that keeps nothing, every time')
})
