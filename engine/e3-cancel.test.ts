// A steer or a stop with an approval card open cancels the request: the provider hears a cancel (never a refusal),
// the tool ends cut (not "Recusado por você"), and the turn's summary neither says it ran nor that the person refused.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ProviderEvent } from './model.js'
import { accepted, CAPS, chat, openTestEngine, row, rows, scripted, until, type TestEngine } from './testkit.js'

const QUESTION: ProviderEvent[] = [{ t: 'ack' }, { t: 'tool', phase: 'start', id: 'q1', name: 'question', kind: 'read' },
  { t: 'request', id: 'r1', kind: 'question', summary: 'Cor?', questions: [{ id: '0', text: 'Cor?', options: [{ label: 'Verde' }], multi: false }], toolId: 'q1' }]
const ASK: ProviderEvent[] = [{ t: 'ack' }, { t: 'tool', phase: 'start', id: 'u1', name: 'bash', kind: 'command', input: { command: 'sleep 6 && echo a' } },
  { t: 'request', id: 'r1', kind: 'approval', summary: 'bash: sleep 6 && echo a', detail: { tool: 'bash', input: { command: 'sleep 6 && echo a' } }, toolId: 'u1' }]

async function setup(fn: (te: TestEngine, p: ReturnType<typeof provider>) => Promise<void>, ask = ASK) {
  const p = provider(ask)
  const te = await openTestEngine({ adapters: { codex: p.adapter } })
  try {
    await chat(te, { agent: { provider: 'codex', model: 'm' } })
    await fn(te, p)
  } finally {
    await te.close()
  }
}
/** The first send asks; every later one just answers. Records the answers the engine gives. */
function provider(ask: ProviderEvent[]) {
  const answers: { requestId: string; allow: boolean; note?: string; cancelled?: true }[] = []
  let first = true
  const a = scripted({ ...CAPS, steer: 'restart' }, {
    send: (s) => {
      s.answer = async (requestId, d) => void answers.push({ requestId, ...d })
      const evs: ProviderEvent[] = first ? ask : [{ t: 'ack' }, { t: 'text', delta: 'ok' }, { t: 'end', outcome: 'completed' }]
      first = false
      setImmediate(() => { for (const e of evs) s.emit(e) })
    },
  })
  return { ...a, answers }
}
const send = (te: TestEngine, id: string, text: string, mode?: 'steer') =>
  accepted(te.cmd('message.send', { conversationId: 'c1', messageId: id, text, ...(mode && { mode }) }))
const asked = (te: TestEngine) => until(() => !!rows(te, `SELECT 1 FROM attention WHERE state = 'pending'`).length, 'asked')
async function settle(te: TestEngine) {
  await until(() => !rows(te, `SELECT 1 FROM turns WHERE state IN ('starting','running','stopping')
    UNION ALL SELECT 1 FROM deliveries WHERE state IN ('queued','starting','running')`).length, 'lanes settled')
  await te.idle()
}

test('a steer with the card open: the provider hears a cancel, the tool ends cut, the summary says nothing ran or was refused', () =>
  setup(async (te, p) => {
    send(te, 'm1', 'rode')
    await asked(te)
    send(te, 'm2', 'na verdade, não', 'steer')
    await until(() => p.answers.length === 1, 'answered')
    assert.deepEqual(p.answers[0], { requestId: 'r1', allow: false, note: undefined, cancelled: true })
    const s = p.sessions[0]!
    s.emit({ t: 'tool', phase: 'end', id: 'u1', name: 'bash', kind: 'command', ok: false, output: 'not run' })
    s.emit({ t: 'end', outcome: 'interrupted' })
    await settle(te)
    assert.deepEqual({ ...row(te, `SELECT state, decision, decided_by FROM attention`) }, { state: 'cancelled', decision: null, decided_by: null })
    assert.equal(row(te, `SELECT state FROM tool_calls WHERE id = 'u1'`).state, 'cut')
    const first = te.engine.snapshot('c1')!.turns[0]!
    assert.deepEqual([first.endReason, first.counts, first.denied, first.steps], ['steered', {}, 0, 1])
  }))

test('a stop with the card open: cancel too, even when the adapter reports the call denied; a late request is cancelled', () =>
  setup(async (te, p) => {
    send(te, 'm1', 'rode')
    await asked(te)
    accepted(te.cmd('turn.stop', { turnId: row(te, 'SELECT id FROM turns').id }))
    await until(() => p.answers.length === 1, 'answered')
    assert.equal(p.answers[0]!.cancelled, true)
    const s = p.sessions[0]!
    s.emit({ t: 'request', id: 'r2', kind: 'approval', summary: 'bash: ls', toolId: 'u2' }) // asked while stopping
    await until(() => p.answers.length === 2, 'late request answered')
    assert.deepEqual([p.answers[1]!.requestId, p.answers[1]!.cancelled], ['r2', true])
    s.emit({ t: 'tool', phase: 'end', id: 'u1', name: 'bash', kind: 'command', ok: false, denied: true })
    s.emit({ t: 'end', outcome: 'interrupted' })
    await settle(te)
    assert.equal(row(te, `SELECT state FROM tool_calls WHERE id = 'u1'`).state, 'cut')
    const first = te.engine.snapshot('c1')!.turns[0]!
    assert.deepEqual([first.endReason, first.counts, first.denied], ['stopped', {}, 0])
  }))

// A question open is cancelled the same way: never a skip the model would read as "go on".
for (const how of ['steered', 'stopped'] as const)
  test(`a ${how === 'steered' ? 'steer' : 'stop'} with a question open: cancelled, the question tool ends cut, nothing refused`, () =>
    setup(async (te, p) => {
      send(te, 'm1', 'pergunte')
      await asked(te)
      if (how === 'steered') send(te, 'm2', 'deixa, use verde', 'steer')
      else accepted(te.cmd('turn.stop', { turnId: row(te, 'SELECT id FROM turns').id }))
      await until(() => p.answers.length === 1, 'answered')
      assert.deepEqual([p.answers[0]!.requestId, p.answers[0]!.allow, p.answers[0]!.cancelled], ['r1', false, true])
      const s = p.sessions[0]!
      s.emit({ t: 'tool', phase: 'end', id: 'q1', name: 'question', kind: 'read', ok: false, output: 'aborted' })
      s.emit({ t: 'end', outcome: 'interrupted' })
      await settle(te)
      assert.deepEqual({ ...row(te, `SELECT state, decision FROM attention`) }, { state: 'cancelled', decision: null })
      assert.equal(row(te, `SELECT state FROM tool_calls WHERE id = 'q1'`).state, 'cut')
      const first = te.engine.snapshot('c1')!.turns[0]!
      assert.deepEqual([first.endReason, first.denied], [how, 0])
    }, QUESTION))
