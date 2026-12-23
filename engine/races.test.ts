// Races between the person, the runtime and the provider, on the real store + runtime with a scripted adapter:
// a steer that loses its turn, a write that never resolves, a stop while the CLI is still opening.
import assert from 'node:assert/strict'
import test from 'node:test'
import { MS } from './model.js'
import { accepted, CAPS, chat, openTestEngine, row, rows, scripted, until, type TestEngine } from './testkit.js'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const ack = { send: (s: { emit(e: object): void }) => void setImmediate(() => s.emit({ t: 'ack' })) }
const msgs = (te: TestEngine) => rows(te, `SELECT m.text, d.state, d.reason, d.hold_reason FROM deliveries d
  JOIN messages m ON m.id = d.message_id ORDER BY d.created_at, d.rowid`)
const notices = (te: TestEngine) => rows(te, `SELECT meta FROM messages WHERE kind = 'notice'`).map((m) => JSON.parse(m.meta).code)

async function run(a: ReturnType<typeof scripted>, fn: (te: TestEngine) => Promise<void>) {
  const te = await openTestEngine({ adapters: { codex: a.adapter } })
  try {
    await chat(te, { agent: { provider: 'codex', model: 'm' } })
    await fn(te)
  } finally {
    await te.close()
  }
}
const send = (te: TestEngine, id: string, text: string, mode?: 'steer') =>
  accepted(te.cmd('message.send', { conversationId: 'c1', messageId: id, text, ...(mode && { mode }) }))

test('a native steer refused because the turn just ended goes out again, once', async () => {
  const a = scripted(CAPS, { ...ack, steer: (s) => new Promise((_, no) => {
    s.emit({ t: 'end', outcome: 'completed' }) // the end was already in the pipe
    setTimeout(() => no({ class: 'protocol', message: 'no active turn to steer', source: 'protocol' }), 20)
  }) })
  await run(a, async (te) => {
    send(te, 'm1', 'first')
    await te.idle()
    send(te, 'm2', 'steer text', 'steer')
    await until(() => row(te, `SELECT state FROM effects WHERE kind = 'steer'`).state === 'failed', 'steer refused')
    await te.idle()
    assert.deepEqual(a.got(), ['first', 'steer text', 'steer text'], 'refused once, then sent as its own turn')
    assert.equal(a.sessions.flatMap((s) => s.sent).at(-1)!.text, 'steer text')
    assert.notEqual(msgs(te)[1]!.state, 'done', 'never done without an answer')
  })
})

test('a crash after a steer was marked sent, before its write: uncertain with a notice, never folded into the cut', async () => {
  const a = scripted(CAPS, ack)
  await run(a, async (te) => {
    send(te, 'm1', 'first')
    await te.idle()
    const fired = te.failAt('steer.after_markSent')
    send(te, 'm2', 'STEER TEXT', 'steer')
    await fired
    await te.crash()
    await te.idle()
    assert.deepEqual(msgs(te).find((m) => m.text === 'STEER TEXT'), { text: 'STEER TEXT', state: 'interrupted', reason: 'uncertain', hold_reason: null })
    assert.ok(notices(te).includes('uncertain'))
  })
})

test('a crash before a steer was marked sent: back in the queue, sent exactly once', async () => {
  const a = scripted(CAPS, ack)
  await run(a, async (te) => {
    send(te, 'm1', 'first')
    await te.idle()
    const fired = te.failAt('effect.claimed')
    send(te, 'm2', 'STEER TEXT', 'steer')
    await fired
    await te.crash()
    assert.equal(rows(te, `SELECT 1 FROM sends s JOIN deliveries d ON d.id = s.delivery_id WHERE d.message_id = 'm2'`).length, 0)
    await te.idle()
    assert.equal(a.got().filter((t) => t.includes('STEER TEXT')).length, 1)
  })
})

test('a write that never resolves ends the turn as uncertain after the ready deadline and frees the lane', async () => {
  let hang = true
  const a = scripted(CAPS, { send: (s) => (hang ? new Promise(() => {}) : void setImmediate(() => s.emit({ t: 'ack' }))) })
  await run(a, async (te) => {
    send(te, 'm1', 'x'.repeat(1000))
    await until(() => a.sessions[0]?.sent.length === 1, 'written')
    te.advance(MS.ready)
    assert.deepEqual([row(te, 'SELECT state, end_reason FROM turns').state, msgs(te)[0]!.reason], ['interrupted', 'uncertain'])
    hang = false
    send(te, 'm2', 'next')
    await until(() => a.got().some((t) => t.includes('next')), 'the next message starts')
  })
})

test('a stop while the CLI is still opening: the message never goes out, the lane stays usable', async () => {
  let release = () => {}
  const gate = new Promise<void>((ok) => (release = ok))
  let first = true
  const a = scripted({ ...CAPS, steer: 'restart' }, { ...ack, open: async () => void (first && ((first = false), await gate)) })
  await run(a, async (te) => {
    send(te, 'm1', 'please stop me')
    await until(() => rows(te, 'SELECT 1 FROM turns').length === 1, 'turn starting')
    accepted(te.cmd('turn.stop', { turnId: row(te, 'SELECT id FROM turns').id }))
    te.advance(MS.stopGrace)
    release()
    await sleep(50)
    assert.deepEqual(rows(te, `SELECT state FROM effects WHERE kind = 'startTurn'`).map((e) => e.state), ['done'])
    send(te, 'm2', 'hello again')
    await te.idle()
    assert.deepEqual(msgs(te).map((m) => [m.state, m.reason]), [['interrupted', 'stopped'], ['running', null]])
    assert.ok(!a.sessions.flatMap((s) => s.sent).some((i) => i.text === 'please stop me'))
  })
})

test('a stop while opening, then a crash: the stopped message is not run at boot', async () => {
  let first = true
  const a = scripted({ ...CAPS, steer: 'restart' }, { ...ack, open: () => (first ? ((first = false), new Promise<void>(() => {})) : undefined) })
  await run(a, async (te) => {
    send(te, 'm1', 'STOPPED MESSAGE')
    await until(() => rows(te, 'SELECT 1 FROM turns').length === 1, 'turn starting')
    accepted(te.cmd('turn.stop', { turnId: row(te, 'SELECT id FROM turns').id }))
    await te.crash()
    await te.idle()
    assert.deepEqual(a.got(), [])
    assert.deepEqual([msgs(te)[0]!.state, msgs(te)[0]!.reason], ['interrupted', 'stopped'])
  })
})

test('a stop on a starting turn, before the write: nothing is written', async () => {
  const a = scripted(CAPS, { ...ack, open: () => sleep(30) })
  await run(a, async (te) => {
    send(te, 'm1', 'stopped before it was written')
    await until(() => rows(te, 'SELECT 1 FROM turns').length === 1, 'turn starting')
    accepted(te.cmd('turn.stop', { turnId: row(te, 'SELECT id FROM turns').id }))
    await te.idle()
    assert.deepEqual(a.got(), [])
    assert.deepEqual([row(te, 'SELECT state, end_reason FROM turns').end_reason, msgs(te)[0]!.state], ['stopped', 'interrupted'])
  })
})

test('a native compact calls compact(), never sends an empty prompt', async () => {
  const a = scripted({ ...CAPS, steer: 'restart' }, { send: (s) => void setImmediate(() => (s.emit({ t: 'ack' }), s.emit({ t: 'end', outcome: 'completed' }))) })
  await run(a, async (te) => {
    send(te, 'm1', 'hi')
    await te.idle()
    assert.deepEqual(accepted(te.cmd('session.compact', { conversationId: 'c1' })), { mode: 'native' })
    await te.idle()
    assert.deepEqual(a.sessions.flatMap((s) => s.sent).map((i) => i.text), ['hi'])
    assert.equal(a.sessions.flatMap((s) => s.compacts).length, 1)
    assert.deepEqual(rows(te, 'SELECT kind, state FROM turns ORDER BY rowid').map((t) => t.kind + ':' + t.state), ['normal:completed', 'compact:completed'])
  })
})

test('what was left in the background does not go on by itself once the person stopped it or gave the agent less access', async () => {
  const caps = { ...CAPS, wakes: true as const }
  const left = async (te: TestEngine, a: ReturnType<typeof scripted>, busy: boolean) => {
    send(te, 'm1', 'go')
    await te.idle()
    a.sessions[0]!.busy = () => busy
    return a.sessions[0]!
  }
  const turns = (te: TestEngine) => rows(te, 'SELECT state FROM turns').map((t) => t.state)
  for (const busy of [true, false]) { // false: the provider had not listed the work yet
    const a = scripted(caps, { ...ack, interrupt: (s) => s.emit({ t: 'end', outcome: 'interrupted' }) })
    await run(a, async (te) => {
      const s = await left(te, a, busy)
      accepted(te.cmd('turn.stop', { turnId: row(te, 'SELECT id FROM turns').id }))
      await te.idle()
      assert.equal(s.closed, busy, 'the work ends with the turn')
      s.emit({ t: 'wake', what: 'sleep 20' })
      s.emit({ t: 'text', delta: 'going on' })
      await te.idle()
      assert.deepEqual([turns(te), notices(te), s.closed], [['interrupted'], [], true])
    })
    const b = scripted(caps, ack)
    await run(b, async (te) => {
      const s = await left(te, b, busy)
      s.emit({ t: 'end', outcome: 'completed' })
      await te.idle()
      accepted(te.cmd('agent.update', { agentId: 'a1', level: 'edits' }))
      await te.idle()
      assert.equal(s.closed, false, 'more access: the work goes on as it was')
      accepted(te.cmd('agent.update', { agentId: 'a1', level: 'ask' }))
      await te.idle()
      assert.equal(s.closed, false, 'back to the access it runs with')
    })
    const c = scripted(caps, ack)
    await run(c, async (te) => {
      accepted(te.cmd('agent.update', { agentId: 'a1', level: 'full' }))
      const s = await left(te, c, busy)
      accepted(te.cmd('agent.update', { agentId: 'a1', level: 'ask' })) // while it answers: that turn ends as it began
      await te.idle()
      assert.equal(s.closed, false)
      s.emit({ t: 'end', outcome: 'completed' })
      await te.idle()
      s.emit({ t: 'wake', what: 'sleep 20' })
      await te.idle()
      assert.deepEqual([turns(te), notices(te), s.closed], [['completed'], ['backgroundCut'], true])
    })
  }
})
