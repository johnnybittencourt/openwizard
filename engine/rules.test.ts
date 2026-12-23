// The 17 rules the engine proves, end to end: real adapters driving fake CLIs that replay real recordings,
// the INLOG oracle (what the provider really received), a fixed clock, failpoint crashes, and the invariants
// checked after every step (testkit does that on every cmd/tick/idle/crash).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeApi } from './api.js'
import { fixedClock } from './clock.js'
import { decodeEvent, openDb, readEvents } from './db.js'
import { DEFAULT_SETTINGS, EVENT_TYPES, type TurnState } from './model.js'
import { claude, CLAUDE_PROMPT_FLAGS } from './providers/claude.js'
import { knownSecrets } from './redact.js'
import { startServer } from './server.js'
import { ACTIVE as ACTIVE_SQL } from './rows.js'
import { rmTemp, tempRepo } from './gitkit.js'
import { accepted, alive, chat, engineProcess, fakeFs, inLines, lastTurn, notices, refused, row, rows, run, scripted, spawns,
  until, userLines, type TestEngine } from './testkit.js'

const FIXTURES = fileURLToPath(new URL('../../engine/fixtures/', import.meta.url))
const ACTIVE = `state IN ${ACTIVE_SQL}`
const activeTurn = (te: TestEngine) => row(te, `SELECT * FROM turns WHERE ${ACTIVE}`)
// claude-interrupt plays its first text delta as output frame 27, then waits for our interrupt.
const INTERRUPT_TEXT_FRAME = '27'

test('rule 1: every non-final delivery has a live owner', { timeout: 300_000 }, async () => { // nine engine runs
  // Send, stop, limit -> wait, wake-up; invariants run after every step.
  await run({ recordings: { claude: ['claude-turn', 'claude-interrupt'] }, clock: fixedClock(new Date(2026, 10, 26, 12, 0).getTime()) }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' }))
    await te.idle()
    assert.equal(lastTurn(te).state, 'completed')
    await chat(te, { conversationId: 'c2', create: false }) // a new lane: its own process
    te.cmd('message.send', { conversationId: 'c2', messageId: 'm2', text: 'Conte de 1 a 300.' })
    await te.idle()
    accepted(te.cmd('turn.stop', { turnId: activeTurn(te).id }))
    await te.idle()
    assert.equal(lastTurn(te).state, 'interrupted')

    await chat(te, { agentId: 'x1', conversationId: 'cx', agent: { provider: 'codex', model: 'gpt-6-luna' } })
    te.push('codex', 'codex-limit')
    te.cmd('message.send', { conversationId: 'cx', messageId: 'x1', text: 'ok' })
    await te.idle()
    const held = row(te, `SELECT * FROM deliveries WHERE message_id = 'x1'`)
    assert.deepEqual([held.state, held.hold_reason], ['queued', 'rest'])
    te.push('codex', 'codex-limit')
    te.advance(held.hold_until - te.clock.now() + 1)
    await te.idle()
    assert.equal(inLines(te, /"turn\/start"/).length, 2, 'the held delivery woke up and ran')
  })
  // A crash at each failpoint of a turn, then recovery.
  for (const fp of ['cmd.after_commit', 'pump.after_commit', 'effect.claimed', 'turn.after_markSent', 'turn.after_write', 'turn.after_ack',
    'delta.before_flush', 'turn.end.before_commit'] as const)
    await run({ recordings: { claude: ['claude-turn', 'claude-resume', 'claude-turn'] } }, async (te) => {
      await chat(te)
      const fired = te.failAt(fp)
      try {
        te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
      } catch { /* cmd.after_commit / pump.after_commit throw from the command itself */ }
      assert.equal(await fired, fp)
      await te.crash()
      await te.idle()
      assert.equal(rows(te, `SELECT 1 FROM messages WHERE id = 'm1'`).length, 1, fp)
    })
})

test('rule 2: a delivery reaches a session at most once', async () => {
  for (const fp of [undefined, 'effect.claimed', 'turn.after_markSent', 'turn.after_write'] as const)
    await run({ recordings: { claude: ['claude-turn', 'claude-turn'] } }, async (te) => {
      await chat(te)
      const fired = fp && te.failAt(fp)
      accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'só uma vez' }, 'A'))
      const first = row(te, 'SELECT id FROM deliveries').id // another command with the same message id is the same message
      assert.equal(accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'só uma vez' }, 'B')).deliveryId, first)
      assert.ok('replayed' in te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'só uma vez' }, 'A'))
      if (fired) {
        await fired
        await te.crash()
      }
      await te.idle()
      const label = fp ?? 'no crash'
      assert.equal(rows(te, `SELECT 1 FROM messages WHERE author = 'person'`).length, 1, label)
      assert.equal(rows(te, 'SELECT 1 FROM deliveries').length, 1, label)
      assert.ok(rows(te, 'SELECT count(*) n FROM sends GROUP BY delivery_id, session_id').every((r) => r.n === 1), label)
      assert.ok(userLines(te).filter((u) => JSON.stringify(u).includes('só uma vez')).length <= 1, label)
      const s = row(te, 'SELECT * FROM sends')
      if (s) assert.throws(() => te.engine.db.prepare('INSERT INTO sends (delivery_id, session_id, turn_id, at) VALUES (?, ?, ?, 0)')
        .run(s.delivery_id, s.session_id, s.turn_id), /PRIMARYKEY|PRIMARY KEY|UNIQUE/)
    })
  // A steer (restart: interrupt, then a new turn first in the lane) also reaches the session once.
  await run({ recordings: { claude: ['claude-interrupt-then-send'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    await te.idle()
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Responda só: ok', mode: 'steer' }))
    await te.idle()
    assert.equal(userLines(te).filter((u) => JSON.stringify(u).includes('Responda só: ok')).length, 1)
    assert.equal(spawns(te).length, 1, 'the process survives the interrupt and takes the steer')
    assert.equal(row(te, `SELECT state FROM deliveries WHERE message_id = 'm2'`).state, 'done')
  })
})

test('rule 3: every approval or question ends answered or cancelled', async () => {
  const pending = async (te: TestEngine, rec = 'claude-approval-deny') => {
    await chat(te)
    te.push('claude', rec)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' })
    await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
    return row(te, `SELECT * FROM attention`)
  }
  const done = (te: TestEngine, state: string) => {
    assert.equal(row(te, 'SELECT state FROM attention').state, state)
    assert.equal(rows(te, `SELECT 1 FROM attention a JOIN turns t ON t.id = a.turn_id WHERE a.state = 'pending' AND t.state NOT IN ('starting','running','stopping')`).length, 0)
  }
  const answers = (te: TestEngine) => inLines(te, /"control_response"/).length
  await run({}, async (te) => { // allow
    const a = await pending(te, 'claude-approval-allow')
    accepted(te.cmd('attention.answer', { attentionId: a.id, decision: 'allow' }))
    await te.idle()
    done(te, 'answered')
    assert.equal(answers(te), 1)
    assert.equal(lastTurn(te).state, 'completed')
    assert.equal(lastTurn(te).acted_outward, 1)
  })
  await run({}, async (te) => { // deny
    const a = await pending(te)
    accepted(te.cmd('attention.answer', { attentionId: a.id, decision: 'deny' }))
    await te.idle()
    done(te, 'answered')
    assert.equal(answers(te), 1)
  })
  await run({}, async (te) => { // stop with the question pending: deny first, then the interrupt
    await pending(te)
    accepted(te.cmd('turn.stop', { turnId: activeTurn(te).id }))
    await te.idle()
    await until(() => !activeTurn(te), 'turn ended')
    done(te, 'cancelled')
    const ins = te.inlog().filter((e) => e.kind === 'in').map((e) => (e as { line: string }).line)
    const deny = ins.findIndex((l) => l.includes('"deny"'))
    const stop = ins.findIndex((l) => l.includes('"interrupt"'))
    assert.ok(deny >= 0 && (stop < 0 || deny < stop), 'deny reaches the provider before the interrupt')
    assert.equal(answers(te), 1)
  })
  await run({}, async (te) => { // the provider process goes away
    await pending(te)
    process.kill(te.inlog().find((e) => e.kind === 'spawn')!.pid)
    await until(() => !activeTurn(te), 'turn ended')
    await te.idle()
    done(te, 'cancelled')
  })
  await run({}, async (te) => { // the engine crashes
    await pending(te)
    await te.crash()
    done(te, 'expired')
  })
  await run({}, async (te) => { // nobody answers in time
    await pending(te)
    te.advance(DEFAULT_SETTINGS.attentionTtlMs + 1)
    await te.idle()
    done(te, 'expired')
    assert.equal(answers(te), 1, 'the live provider got exactly one deny')
    assert.ok(inLines(te, /"deny"/).length === 1)
  })
})

test('rule 4: expired never becomes allowed', async () => {
  await run({ recordings: { claude: ['claude-approval-deny'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' })
    await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
    const a = row(te, 'SELECT * FROM attention')
    te.advance(DEFAULT_SETTINGS.attentionTtlMs + 1)
    await te.idle()
    assert.equal(refused(te.cmd('attention.answer', { attentionId: a.id, decision: 'allow' })), 'expired')
    await te.idle()
    assert.equal(inLines(te, /"behavior":"allow"/).length, 0)
    assert.equal(inLines(te, /"deny"/).length, 1)
    assert.throws(() => te.engine.db.prepare(`UPDATE attention SET state = 'answered', decision = 'allow' WHERE id = ?`).run(a.id), /attention_final/)
  })
  // Answer and expiry at the same instant, both orders: one wins and the provider hears that one.
  for (const answerFirst of [true, false])
    await run({ recordings: { claude: ['claude-approval-deny'] } }, async (te) => {
      await chat(te)
      te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' })
      await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
      const a = row(te, 'SELECT * FROM attention')
      te.clock.advance(a.expires_at - te.clock.now() - 1)
      if (answerFirst) te.cmd('attention.answer', { attentionId: a.id, decision: 'deny', note: 'não' })
      te.clock.advance(1)
      te.tick()
      if (!answerFirst) te.cmd('attention.answer', { attentionId: a.id, decision: 'allow' })
      await te.idle()
      const end = row(te, 'SELECT state, decision FROM attention')
      assert.equal(end.state, answerFirst ? 'answered' : 'expired')
      assert.equal(inLines(te, /"control_response"/).length, 1)
      assert.equal(inLines(te, /"behavior":"allow"/).length, 0)
    })
})

test('rule 5: a cut turn continues at most 3 times in 5 minutes, visibly, in the same session', async () => {
  await run({ recordings: { claude: ['claude-turn'] } }, async (te) => {
    await chat(te)
    const cut = async () => {
      const fired = te.failAt('delta.before_flush')
      await fired
      await te.crash()
    }
    const c1 = cut()
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await c1
    const sessionId = row(te, 'SELECT provider_session_id FROM sessions').provider_session_id
    for (let i = 1; i <= 3; i++) {
      assert.equal(rows(te, `SELECT 1 FROM messages WHERE kind = 'continue'`).length, i, `continuation ${i} is visible`)
      te.push('claude', 'claude-resume')
      const c = cut()
      te.advance(60_000)
      await c
    }
    const before = spawns(te).length
    assert.ok(notices(te).includes('continue_limit'), 'the 4th cut stops with a notice')
    await te.idle()
    assert.equal(spawns(te).length, before, 'no spawn after the limit')
    const resumed = spawns(te).slice(1)
    assert.ok(resumed.every((s) => s.argv.includes('--resume') && s.argv.includes(sessionId)), 'continuations resume the same session')
    assert.ok(userLines(te).slice(1).every((u) => JSON.stringify(u).includes('Continue de onde parou.')))

    // After the window, a new cut continues again.
    te.clock.advance(300_001)
    te.push('claude', 'claude-resume')
    const c5 = cut()
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'de novo' })
    await c5
    te.push('claude', 'claude-resume')
    await te.idle()
    assert.equal(lastTurn(te).kind, 'continue')
    assert.equal(lastTurn(te).state, 'completed')
  })
  // A person's message waiting in the lane carries the cut note instead of a continuation.
  await run({ recordings: { claude: ['claude-interrupt', 'claude-resume'] } }, async (te) => {
    await chat(te)
    const fired = te.failAt('delta.before_flush')
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'e agora?' })
    await fired
    await te.crash()
    await te.idle()
    assert.equal(rows(te, `SELECT 1 FROM messages WHERE kind = 'continue'`).length, 0)
    const last = userLines(te).at(-1)!
    assert.match(JSON.stringify(last), /e agora\?/)
    assert.match(JSON.stringify(last), /cortada/)
  })
})

test('rule 5: without a resumable session, repeat once, never after acting outward', async () => {
  const adapters = { claude: { ...claude, caps: { ...claude.caps, resume: false } } }
  await run({ adapters, recordings: { claude: ['claude-turn', 'claude-turn'] } }, async (te) => {
    await chat(te)
    for (let i = 0; i < 2; i++) {
      const fired = te.failAt('turn.after_ack')
      if (i === 0) te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
      await fired
      await te.crash()
    }
    await te.idle()
    assert.deepEqual(rows(te, 'SELECT kind FROM turns ORDER BY created_at, rowid').map((t) => t.kind), ['normal', 'retry'])
    assert.deepEqual(row(te, 'SELECT state, reason, attempt FROM deliveries'), { state: 'interrupted', reason: 'retry_spent', attempt: 1 })
    assert.equal(row(te, 'SELECT first_turn_id FROM deliveries').first_turn_id, rows(te, 'SELECT id FROM turns ORDER BY created_at, rowid')[0]!.id, 'a repeat keeps the first turn')
    assert.ok(notices(te).includes('retry_spent'))
    assert.equal(spawns(te).length, 2)
  })
  await run({ adapters, recordings: { claude: ['claude-approval-allow'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' })
    await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
    const fired = te.failAt('delta.before_flush')
    te.cmd('attention.answer', { attentionId: row(te, 'SELECT id FROM attention').id, decision: 'allow' })
    await fired
    await te.crash()
    await te.idle()
    assert.equal(row(te, 'SELECT acted_outward FROM turns').acted_outward, 1)
    assert.deepEqual(row(te, 'SELECT state, reason FROM deliveries'), { state: 'interrupted', reason: 'acted' })
    assert.ok(notices(te).includes('acted'))
    assert.equal(userLines(te).length, 1, 'never sent again')
  })
})

test('rule 6: a turn that acted never runs on another model', async () => {
  // Text, then the process dies: failed(crashed), continued in the SAME claude session, codex never spawned.
  const agent = { provider: 'claude' as const, model: 'haiku', fallbacks: [{ provider: 'codex' as const, model: 'gpt-6-luna' }] }
  await run({ recordings: { claude: [{ recording: 'claude-turn', env: { EXIT_AT: '12' } }, 'claude-resume'], codex: ['codex-limit'] } }, async (te) => {
    await chat(te, { agent })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await te.idle()
    await until(() => rows(te, 'SELECT 1 FROM turns').length === 2 && !activeTurn(te), 'continuation done')
    const [first, second] = rows(te, 'SELECT * FROM turns ORDER BY created_at, rowid')
    assert.deepEqual([first!.acted, first!.state, JSON.parse(first!.failure).class], [1, 'failed', 'crashed'])
    assert.deepEqual([second!.kind, second!.provider, second!.session_id], ['continue', 'claude', first!.session_id])
    assert.equal(spawns(te, 'app-server').length, 0)
    const sid = row(te, 'SELECT provider_session_id FROM sessions').provider_session_id
    assert.ok(spawns(te)[1]!.argv.includes('--resume') && spawns(te)[1]!.argv.includes(sid))
  })
  // Text, then a limit (the case a fallback exists for): failed where it is, codex never spawned, nothing tried.
  const acts = scripted({ ...claude.caps }, { send: (s) => void setImmediate(() => {
    s.emit({ t: 'ack' })
    s.emit({ t: 'text', delta: 'half an answer ' })
    s.emit({ t: 'end', outcome: 'failed', failure: { class: 'limit', message: 'usage limit', source: 'status' } })
  }) })
  await run({ adapters: { claude: acts.adapter }, recordings: { codex: ['codex-limit'] } }, async (te) => {
    await chat(te, { agent })
    accepted(te.cmd('settings.update', { prefs: { autoFallback: true } }))
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await te.idle()
    const d = row(te, 'SELECT state, tried FROM deliveries')
    assert.deepEqual([d.state, JSON.parse(d.tried)], ['failed', []])
    assert.equal(rows(te, 'SELECT 1 FROM turns').length, 1)
    assert.equal(spawns(te, 'app-server').length, 0)
  })
  // Control: codex primary hits its limit before acting -> claude takes over once (with autoFallback enabled).
  await run({ recordings: { codex: ['codex-limit'], claude: ['claude-turn'] } }, async (te) => {
    await chat(te, { agent: { provider: 'codex', model: 'gpt-6-luna', fallbacks: [{ provider: 'claude', model: 'haiku' }] } })
    accepted(te.cmd('settings.update', { prefs: { autoFallback: true } }))
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'ok' })
    await te.idle()
    await until(() => row(te, 'SELECT state FROM deliveries').state === 'done', 'fallback done')
    assert.equal(lastTurn(te).kind, 'fallback')
    assert.deepEqual(JSON.parse(row(te, 'SELECT tried FROM deliveries').tried), ['codex/gpt-6-luna'])
    assert.equal(spawns(te).filter((s) => !s.argv.includes('app-server')).length, 1)
    assert.ok(notices(te).includes('fallback'))
    // The message reads before the failed try, not before the fallback that took it later.
    const [first, second] = rows(te, 'SELECT id FROM turns ORDER BY created_at, rowid').map((t) => t.id)
    assert.deepEqual(row(te, 'SELECT turn_id, first_turn_id FROM deliveries'), { turn_id: second, first_turn_id: first })
    assert.equal(te.engine.snapshot('c1')!.messages.find((m) => m.id === 'm1')!.deliveredIn, first)
  })
})

test('rule 7: a person never waits behind a routine or a peer', async () => {
  // c1 and c2 spawn together and take recordings in boot order: both get the one c1 needs (two turns).
  await run({ recordings: { claude: ['claude-interrupt', 'claude-two-turns', 'claude-two-turns'] } }, async (te) => {
    await chat(te)
    await chat(te, { conversationId: 'c2', create: false })
    await chat(te, { conversationId: 'c3', create: false })
    te.cmd('message.send', { conversationId: 'c3', messageId: 'busy', text: 'Conte de 1 a 300.' })
    await te.idle()
    const t0 = te.clock.now()
    queueRaw(te, 'routine', 'c1', 'routine', t0 + 1, 1) // re-queued routine, front=1
    queueRaw(te, 'peer', 'c2', 'agent', t0 + 2, 0)
    te.clock.advance(10)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'person', text: 'Responda só: ok' })
    accepted(te.cmd('turn.stop', { turnId: activeTurn(te).id }))
    await te.idle()
    await until(() => rows(te, `SELECT 1 FROM deliveries WHERE state = 'done'`).length === 3, 'all three ran')
    const order = rows(te, `SELECT d.id, d.message_id FROM turns t JOIN deliveries d ON d.id = t.delivery_id ORDER BY t.created_at, t.rowid`)
      .map((r) => r.message_id)
    // The peer has its own chat and waits for nobody; in c1 the person goes before the routine queued first.
    assert.deepEqual(order.filter((id) => id !== 'peer'), ['busy', 'person', 'routine'])
  })
  // A routine running in another chat of the same agent: the person's turn starts in the same pump.
  await run({ recordings: { claude: ['claude-interrupt', 'claude-turn'] } }, async (te) => {
    await chat(te)
    await chat(te, { conversationId: 'c2', create: false })
    queueRaw(te, 'routine', 'c2', 'routine', te.clock.now(), 0, 'Conte de 1 a 300.')
    te.tick()
    await te.idle()
    te.cmd('message.send', { conversationId: 'c1', messageId: 'person', text: 'Responda só: ok' })
    assert.equal(row(te, `SELECT state FROM deliveries WHERE message_id = 'person'`).state, 'starting')
  })
})

function queueRaw(te: TestEngine, id: string, conv: string, sender: string, at: number, front: 0 | 1, text = 'Responda só: ok') {
  const db = te.engine.db
  db.prepare(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES (?, ?, 'system', ?, ?)`).run(id, conv, text, at)
  db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, front, created_at, updated_at)
    VALUES (?, ?, ?, 'a1', ?, ?, ?, ?, ?, ?)`).run(`d-${id}`, id, conv, `${conv}:a1`, sender, `d-${id}`, front, at, at)
}

test('rule 8: no agent waits on another holding a slot', async () => {
  await run({ recordings: { claude: ['claude-approval-deny', 'claude-turn'] } }, async (te) => {
    await chat(te)
    await chat(te, { agentId: 'b1', conversationId: 'c2' })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' })
    await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'A waits on the person')
    te.cmd('message.send', { conversationId: 'c2', messageId: 'm2', text: 'Responda só: ok' })
    await te.idle()
    assert.equal(row(te, `SELECT state FROM deliveries WHERE message_id = 'm2'`).state, 'done', 'B ran without the clock moving')
  })
  await run({ recordings: { claude: ['claude-interrupt', 'claude-interrupt', 'claude-interrupt'] } }, async (te) => {
    for (const n of [1, 2, 3]) await chat(te, { agentId: `a${n}`, conversationId: `c${n}` })
    for (const n of [1, 2, 3]) te.cmd('message.send', { conversationId: `c${n}`, messageId: `m${n}`, text: 'Conte de 1 a 300.' })
    assert.equal(rows(te, `SELECT 1 FROM deliveries WHERE state = 'starting'`).length, 3, 'no global cap')
    await te.idle()
  })
  // No peer-wait turn state exists: this map breaks the build if one is added.
  const states: Record<TurnState, true> = { starting: true, running: true, stopping: true, completed: true, failed: true, interrupted: true }
  assert.equal(Object.keys(states).length, 6)
})

test('rule 9: the recorded level is the level used', async () => {
  await run({ recordings: { claude: ['claude-approval-deny', 'claude-resume'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' })
    await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
    const t = activeTurn(te)
    assert.equal(t.level, 'ask')
    assert.equal(row(te, 'SELECT level FROM attention').level, t.level)
    const argv = spawns(te)[0]!.argv
    assert.deepEqual(argv.slice(argv.indexOf('--permission-mode'), argv.indexOf('--permission-mode') + 2), ['--permission-mode', 'manual'])
    for (const f of CLAUDE_PROMPT_FLAGS) assert.ok(argv.includes(f))
    assert.ok(!argv.includes('bypassPermissions'))
    te.cmd('attention.answer', { attentionId: row(te, 'SELECT id FROM attention').id, decision: 'deny' })
    await te.idle()
    // The level changes after this message was queued and before its turn is claimed: the turn records what it used.
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'de novo' })
    accepted(te.cmd('agent.update', { agentId: 'a1', level: 'full' }))
    await te.idle()
    const t2 = lastTurn(te)
    const argv2 = spawns(te)[1]!.argv
    assert.equal(t2.level, 'full')
    assert.ok(argv2.includes('bypassPermissions') && argv2.includes('--resume'), 'respawned with --resume at the new level')
  })
  await run({ recordings: { codex: ['codex-limit'] } }, async (te) => {
    await chat(te, { agent: { provider: 'codex', model: 'gpt-6-luna' } })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'ok' })
    await te.idle()
    const start = inLines(te, /"thread\/start"/)[0] as { line: string }
    const turn = inLines(te, /"turn\/start"/)[0] as { line: string }
    assert.equal(JSON.parse(start.line).params.approvalPolicy, 'untrusted')
    assert.equal(JSON.parse(turn.line).params.approvalPolicy, 'untrusted')
    assert.equal(lastTurn(te).level, 'ask')
  })
})

test('rule 9: codex: a level change reaches the next turn/start without a respawn', async () => {
  await run({ recordings: { codex: ['codex-two-turns'] } }, async (te) => {
    await chat(te, { agent: { provider: 'codex', model: 'gpt-5.6-luna' } })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: um' })
    await te.idle()
    accepted(te.cmd('agent.update', { agentId: 'a1', level: 'full' }))
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Responda só: dois' })
    await until(() => rows(te, `SELECT 1 FROM turns WHERE state = 'completed'`).length === 2, 'two turns completed')
    await te.idle()
    const starts = inLines(te, /"turn\/start"/).map((l) => JSON.parse((l as { line: string }).line).params)
    assert.deepEqual(starts.map((p) => [p.approvalPolicy, p.sandboxPolicy.type]), [['untrusted', 'workspaceWrite'], ['never', 'dangerFullAccess']])
    assert.equal(spawns(te).length, 1, 'the same app-server process')
    assert.deepEqual(rows(te, `SELECT level FROM turns ORDER BY rowid`).map((t) => t.level), ['ask', 'full'])
    assert.deepEqual(rows(te, `SELECT text FROM messages WHERE author = 'agent' ORDER BY n`).map((m) => m.text), ['um', 'dois'])
  })
})

test('rule 10: a usage limit is not a transient error', async () => {
  const start = new Date(2026, 9, 30, 22, 35).getTime() // the recorded limit says "try again at Oct 31st, 2026 1:00 AM" (local)
  await run({ clock: fixedClock(start), recordings: { codex: ['codex-limit'] } }, async (te) => {
    await chat(te, { agent: { provider: 'codex', model: 'gpt-6-luna' } })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'ok' })
    await te.idle()
    const f = JSON.parse(lastTurn(te).failure)
    assert.equal(f.class, 'limit')
    assert.equal(f.resetsAt, new Date(2026, 9, 31, 1, 0).getTime())
    const rest = row(te, 'SELECT * FROM rests')
    assert.deepEqual([rest.provider, rest.model, rest.until], ['codex', '', f.resetsAt + 30_000])
    const d = row(te, 'SELECT * FROM deliveries')
    assert.deepEqual([d.state, d.hold_reason, d.hold_until], ['queued', 'rest', rest.until])
    assert.ok(notices(te).includes('limit'))
    te.push('codex', 'codex-resume') // the idle CLI closed during the rest: the try after it resumes the thread in a new one
    const tries = () => inLines(te, /"turn\/start"/).length
    te.advance(rest.until - te.clock.now() - 1_000)
    await te.idle()
    assert.equal(tries(), 1, 'still resting')
    te.advance(2_000)
    await te.idle()
    assert.equal(tries(), 2, 'exactly one try after the rest')
  })
  await run({ recordings: { opencode: ['opencode-serve-limit'] } }, async (te) => {
    await chat(te, { agent: { provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' } })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'ok' })
    await until(() => !activeTurn(te) && rows(te, 'SELECT 1 FROM turns').length > 0, 'turn ended')
    await te.idle()
    const t = lastTurn(te)
    assert.deepEqual([t.state, JSON.parse(t.failure).class], ['failed', 'limit'])
    assert.equal(te.inlog().filter((e) => e.kind === 'req' && /\/abort$/.test(e.path)).length, 1)
    assert.ok(notices(te).includes('limit'))
  })
})

test('rule 11: secrets never appear', async () => {
  const canary = 'sk-canary-0123456789abcdefABCDEF'
  process.env.CANARY_API_KEY = canary
  // An OpenAI-compatible endpoint that echoes the key back in its error.
  const echo = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `bad key: ${req.headers.authorization}` } }))
  })
  await new Promise<void>((ok) => echo.listen(0, '127.0.0.1', ok))
  const port = (echo.address() as { port: number }).port
  // The engine's own log lines count too (in process here: every console write).
  const logged: string[] = []
  const orig = { log: console.log, error: console.error, warn: console.warn }
  for (const k of ['log', 'error', 'warn'] as const) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(' '))
  try {
    await run({ recordings: { opencode: ['opencode-serve-limit'] } }, async (te) => {
      await chat(te, { agent: { provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' } })
      await chat(te, { agentId: 'o1', conversationId: 'c2', agent: { provider: 'openai', model: 'qualquer', endpoint: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'CANARY_API_KEY' } })
      te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'ok' })
      te.cmd('message.send', { conversationId: 'c2', messageId: 'm2', text: 'ok' })
      await until(() => rows(te, `SELECT 1 FROM turns WHERE state = 'failed'`).length === 2, 'both turns failed').catch((e: Error) => {
        throw new Error(e.message + JSON.stringify(rows(te, 'SELECT provider, state, failure FROM turns'))
          + JSON.stringify(rows(te, 'SELECT conversation_id, state, hold_reason, error FROM deliveries')))
      })
      await te.idle()
      const secrets = [...knownSecrets, canary, Buffer.from(canary).toString('base64')]
      assert.ok(secrets.length >= 4, 'the opencode password and its Basic form are known')
      const dump = dumpDb(te)
      for (const s of secrets) assert.ok(!dump.includes(s), `a secret leaked into the db (${s.length} chars)`)
      for (const s of secrets) assert.ok(!logged.join(' ').includes(s), `a secret leaked into the log (${s.length} chars)`)
      assert.match(dump, /\\?"class\\?":\\?"auth\\?"/, 'the echoed key really came back as a failure')
    })
  } finally {
    Object.assign(console, orig)
    echo.close()
    delete process.env.CANARY_API_KEY
  }
})

/** Every cell of every table (events = the SSE source, receipts, failures, messages...). */
function dumpDb(te: TestEngine): string {
  const db = te.engine.db
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
    .map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all())).join('\n')
}

test('rule 12: close kills only our children', async () => {
  const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' })
  try {
    await run({ recordings: { claude: [{ recording: 'claude-interrupt', env: { SPAWN_CHILD: '1' } }], opencode: ['opencode-serve-limit'] } }, async (te) => {
      await chat(te)
      await chat(te, { agentId: 'o1', conversationId: 'c2', agent: { provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' } })
      te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
      te.cmd('message.send', { conversationId: 'c2', messageId: 'm2', text: 'ok' })
      await te.idle()
      await until(() => te.inlog().some((e) => e.kind === 'child'), 'grandchild started')
      const ours = [...te.inlog().filter((e) => e.kind === 'spawn').map((e) => e.pid), ...te.inlog().flatMap((e) => (e.kind === 'child' ? [e.child] : []))]
      assert.ok(ours.length >= 3 && ours.every(alive))
      await te.engine.close()
      await until(() => !ours.some(alive), 'our processes gone', 5_000)
      assert.ok(alive(foreign.pid!), 'a process we did not start is untouched')
    })
  } finally {
    foreign.kill()
  }
})

test('rule 12: an engine crash leaves no child (out of process, the reaper)', async () => {
  const ep = engineProcess()
  const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' })
  try {
    ep.push('claude', { recording: 'claude-interrupt', env: { SPAWN_CHILD: '1' } })
    ep.push('opencode', 'opencode-serve-limit')
    await ep.start()
    const cwd = path.join(ep.dir, 'work')
    fs.mkdirSync(cwd)
    await ep.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude', model: 'haiku' })
    await ep.cmd('agent.create', { agentId: 'o1', name: 'Oto', provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' })
    await ep.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1', cwd })
    await ep.cmd('conversation.create', { conversationId: 'c2', agentId: 'o1', cwd })
    await ep.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    await ep.cmd('message.send', { conversationId: 'c2', messageId: 'm2', text: 'ok' })
    await until(() => ep.inlog().some((e) => e.kind === 'child') && ep.inlog().filter((e) => e.kind === 'spawn').length === 2, 'both CLIs and the grandchild up')
    const clis = ep.inlog().flatMap((e) => (e.kind === 'spawn' ? [e.pid] : []))
    const grandchild = ep.inlog().flatMap((e) => (e.kind === 'child' ? [e.child] : []))
    assert.ok([...clis, ...grandchild].every(alive))
    await ep.hardKill()
    await until(() => !clis.some(alive), 'the CLIs gone after the engine died', 5_000)
    // Windows: the fake starts the grandchild detached (out of every job); the reaper finds it by its dead parent's pid.
    await until(() => !grandchild.some(alive), 'the grandchild gone', 5_000)
    assert.ok(alive(foreign.pid!), 'a process we did not start is untouched')
  } finally {
    foreign.kill()
    await ep.cleanup()
  }
})

test('rule 13: silence is not an end', async () => {
  await run({ recordings: { claude: [{ recording: 'claude-interrupt', env: { STALL_AT: INTERRUPT_TEXT_FRAME } }] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    await te.idle()
    const pid = spawns(te)[0]!.pid
    te.advance(299_000)
    assert.equal(lastTurn(te).state, 'running')
    te.advance(2_000)
    await te.idle()
    assert.equal(lastTurn(te).state, 'stopping')
    assert.equal(inLines(te, /"interrupt"/).length, 1)
    te.advance(10_001)
    await te.idle()
    const t = lastTurn(te)
    assert.deepEqual([t.state, JSON.parse(t.failure).class], ['failed', 'stalled'])
    await until(() => !alive(pid), 'tree killed', 5_000)
  })
  await run({ recordings: { claude: [{ recording: 'claude-turn', env: { EXIT_AT: '17' } }, 'claude-resume'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await until(() => rows(te, 'SELECT 1 FROM turns').length === 2 || !!row(te, `SELECT 1 FROM turns WHERE state = 'failed'`), 'exit seen')
    const first = rows(te, 'SELECT * FROM turns ORDER BY created_at, rowid')[0]!
    assert.equal(first.state, 'failed', 'an exit without a result is never completed')
    assert.equal(JSON.parse(first.failure).class, 'crashed')
    await te.idle()
  })
  // Written but never acknowledged for ACK_MS: uncertain, never resent.
  await run({ recordings: { claude: [{ recording: 'claude-turn', env: { STALL_AT: '4' } }] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await te.idle()
    assert.equal(lastTurn(te).state, 'starting')
    te.advance(300_001)
    await te.idle()
    assert.deepEqual([lastTurn(te).state, lastTurn(te).end_reason], ['interrupted', 'uncertain'])
    assert.deepEqual(row(te, 'SELECT state, reason FROM deliveries'), { state: 'interrupted', reason: 'uncertain' })
    assert.ok(notices(te).includes('uncertain'))
    assert.equal(userLines(te).length, 1)
  })
})

test('rule 14: an interrupt ack is not an end', async () => {
  // Paused right after the CLI acknowledged the interrupt: still stopping, delivery still running.
  await run({ recordings: { claude: [{ recording: 'claude-interrupt', env: { STALL_AT: '28' } }] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    await te.idle()
    const id = activeTurn(te).id
    accepted(te.cmd('turn.stop', { turnId: id }))
    assert.deepEqual(accepted(te.cmd('turn.stop', { turnId: id })).already, true)
    await te.idle()
    assert.equal(inLines(te, /"interrupt"/).length, 1)
    assert.equal(lastTurn(te).state, 'stopping')
    assert.equal(row(te, 'SELECT state FROM deliveries').state, 'running')
  })
  // With the result: stopping -> interrupted, in that order; the next turn is untouched.
  await run({ recordings: { claude: ['claude-interrupt-then-send'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    await te.idle()
    te.cmd('turn.stop', { turnId: activeTurn(te).id })
    await te.idle()
    const states = readEvents(te.engine.db).filter((e) => e.type === 'turn.changed').map((e) => (e.data as { turn: { state: string } }).turn.state)
    assert.ok(states.indexOf('stopping') < states.lastIndexOf('interrupted'))
    assert.equal(lastTurn(te).end_reason, 'stopped')
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Responda só: ok' })
    await te.idle()
    assert.equal(lastTurn(te).state, 'completed')
    assert.equal(inLines(te, /"interrupt"/).length, 1)
  })
})

test('rule 15: rewind refuses before touching files', async () => {
  await run({}, async (te) => {
    const cwd = await chat(te)
    const file = path.join(cwd, 'a.txt')
    fs.writeFileSync(file, 'oi')
    const before = [createHash('sha256').update(fs.readFileSync(file)).digest('hex'), fs.statSync(file).mtimeMs]
    const effects = rows(te, 'SELECT 1 FROM effects').length
    const events = rows(te, 'SELECT 1 FROM events').length
    assert.equal(refused(te.cmd('turn.rewind', { turnId: 'qualquer' })), 'rewind_unsupported')
    assert.deepEqual([createHash('sha256').update(fs.readFileSync(file)).digest('hex'), fs.statSync(file).mtimeMs], before)
    assert.equal(rows(te, 'SELECT 1 FROM effects').length, effects)
    assert.equal(rows(te, 'SELECT 1 FROM events').length, events)
  })
  // The real file rewind: the person changed a.txt after the turn, so the rewinder refuses and touches nothing.
  const dir = tempRepo({ files: { 'README.md': 'ok\n' }, commit: true })
  try {
    const spawn = { recording: 'claude-edit-file', env: { FS: fakeFs([{ at: 22, write: { 'a.txt': 'oi' } }]) } }
    await run({ recordings: { claude: [spawn] } }, async (te) => {
      accepted(te.cmd('agent.create', { agentId: 'ana', name: 'Ana', provider: 'claude', model: 'haiku', level: 'edits' }))
      accepted(te.cmd('conversation.create', { conversationId: 'c1', agentId: 'ana', cwd: dir }))
      accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Crie a.txt com o texto oi.' }))
      await te.idle()
      await te.engine.kit!.git.drain()
      assert.equal(row(te, 'SELECT state FROM checkpoints').state, 'ok')
      const file = path.join(dir, 'a.txt')
      fs.writeFileSync(file, 'mudei depois')
      const stamp = () => [createHash('sha256').update(fs.readFileSync(file)).digest('hex'), fs.statSync(file).mtimeMs]
      const rest = () => JSON.stringify(['messages', 'deliveries', 'turns', 'checkpoints', 'turn_files'].map((t) => rows(te, `SELECT * FROM ${t}`)))
      const before = [stamp(), rest()]
      accepted(te.cmd('conversation.rewind', { conversationId: 'c1', messageId: 'm1', batchId: 'b1', files: true }))
      await te.engine.kit!.rewinder.idle()
      const r = row(te, `SELECT state, error FROM rewinds WHERE batch_id = 'b1'`)
      assert.deepEqual([r.state, JSON.parse(r.error).code], ['refused', 'changed_after'])
      assert.deepEqual([stamp(), rest()], before)
    })
  } finally { rmTemp(dir) }
})

test('rule 16: old events are always readable', async () => {
  // A database written by the first schema migrates, and every stored event decodes.
  const dir = fs.mkdtempSync(path.join(fileURLToPath(new URL('.', import.meta.url)), 'r16-'))
  try {
    const file = path.join(dir, 'engine.db')
    const { DatabaseSync } = await import('node:sqlite')
    const old = new DatabaseSync(file)
    old.exec(fs.readFileSync(path.join(FIXTURES, 'schema-v1.sql'), 'utf8'))
    const before = (old.prepare('SELECT count(*) n FROM events').get() as { n: number }).n
    old.close()
    const db = openDb(file)
    const evs = readEvents(db)
    assert.ok(evs.length > 0)
    assert.equal(evs.length, before, 'migration keeps every event')
    const known = new Set<string>(EVENT_TYPES)
    for (const e of evs) if (known.has(e.type)) assert.ok(decodeEvent(e), `event ${e.seq} (${e.type}) still decodes`)
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  // One stored line per event type in today's catalog; each decodes to today's shape.
  const lines = fs.readFileSync(path.join(FIXTURES, 'events-v2.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.deepEqual([...new Set(lines.map((l) => l.type))].sort(), [...EVENT_TYPES].sort(), 'every event type has a fixture line')
  for (const l of lines) {
    const d = decodeEvent(l)
    assert.ok(d && d.data && typeof d.data === 'object', l.type)
  }
  assert.equal(decodeEvent({ seq: 1, stream: 'engine', type: 'from.the.future', at: 0, data: {} }), null, 'unknown types are skipped')
})

test('rule 17: the same command returns the same receipt and never redoes an effect', async () => {
  await run({ recordings: { claude: ['claude-turn'] } }, async (te) => {
    await chat(te)
    const api = makeApi(te.engine)
    const { server, port } = await startServer({ port: 0, api: api.handle })
    try {
      const body = { id: 'X', type: 'message.send', payload: { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' } }
      const post = (b: unknown) => fetch(`http://127.0.0.1:${port}/api/commands`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, json: await r.json() as { receipt: unknown; replayed: boolean } }))
      const [a, b] = await Promise.all([post(body), post(body)])
      assert.equal((await post({ ...body, payload: { ...body.payload, text: 'outro' } })).status, 409)
      await te.idle()
      const c = await post(body)
      assert.equal(lastTurn(te).state, 'completed')
      await te.crash()
      const d = (te.engine.command(body) as { receipt: unknown; replayed: boolean })
      for (const r of [b.json, c.json, d]) assert.deepEqual(r.receipt, a.json.receipt)
      assert.deepEqual([a.json.replayed, b.json.replayed, c.json.replayed, d.replayed].filter(Boolean).length, 3)
      assert.equal(rows(te, `SELECT 1 FROM effects WHERE kind = 'startTurn'`).length, 1)
      assert.equal(spawns(te).length, 1)
      assert.equal(userLines(te).length, 1)
    } finally {
      api.close()
      server.close()
      server.closeAllConnections()
    }
    const r1 = te.cmd('turn.rewind', { turnId: 't' }, 'R')
    const r2 = te.cmd('turn.rewind', { turnId: 't' }, 'R')
    assert.deepEqual((r2 as { receipt: unknown }).receipt, (r1 as { receipt: unknown }).receipt)
  })
})
