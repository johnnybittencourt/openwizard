import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { checkInvariants } from './invariants.js'
import { type Caps, type CommandOf, type CommandType, DEFAULT_SETTINGS, type Effect, type ProviderId, type Turn } from './model.js'
import { pump } from './scheduler.js'
import { advanceRuns, command, facts, state, type StoreCtx } from './store.js'

const CAPS: Caps = {
  verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true, compact: 'native',
  usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: [],
}

function setup(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-routines-'))
  const db = openDb(path.join(dir, 'engine.db'))
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  const clock = fixedClock(1_700_000_000_000)
  const ctx: StoreCtx = {
    db, clock, env: {}, chatsDir: path.join(dir, 'chats'), dataDir: dir, settings: () => DEFAULT_SETTINGS,
    caps: () => CAPS, bin: () => undefined, closing: () => false,
    detected: () => ({
      claude: { found: true, path: '/bin/claude', version: '2.1.302' },
      codex: { found: true, path: '/bin/codex', version: '0.166.0' },
    }),
  }
  const f = facts(ctx)
  let n = 0
  const ok = <K extends CommandType>(type: K, payload: CommandOf<K>['payload']) => {
    const r = command(ctx, { id: `cmd${++n}`, type, payload })
    assert.ok('receipt' in r && r.receipt.status === 'accepted', JSON.stringify(r))
    assert.deepEqual(checkInvariants(db, new Set()), [])
    return r.receipt.result as Record<string, unknown>
  }
  const completeNextTurn = (replyText: string) => {
    assert.equal(pump(db, clock), 1)
    const eff = db.prepare(`SELECT * FROM effects WHERE state = 'pending' AND kind = 'startTurn' ORDER BY id DESC LIMIT 1`).get() as Effect
    const claimed = f.claimStart(eff.id)
    assert.ok(claimed)
    f.markSent(claimed.turnId, claimed.sent)
    f.effectDone(eff.id)
    f.acked(claimed.turnId)
    f.text(claimed.turnId, replyText)
    f.ended(claimed.turnId, { outcome: 'completed' })
    const turn = db.prepare('SELECT * FROM turns WHERE id = ?').get(claimed.turnId) as Turn
    return { turn, claimed }
  }
  return { db, clock, ctx, ok, completeNextTurn }
}

test('routine steps: Claude step then Codex step each run on their own provider and pass results', (t) => {
  const { ctx, ok, completeNextTurn } = setup(t)
  ok('agent.create', { agentId: 'a-claude', name: 'Ana', provider: 'claude', model: 'sonnet' })
  ok('routine.create', {
    routineId: 'rt-1',
    name: 'Multi-IA',
    agentId: 'a-claude',
    schedule: '0 9 * * *',
    steps: [
      { id: 's1', kind: 'agent', prompt: 'Analise com Claude' },
      { id: 's2', kind: 'agent', prompt: 'Revise com Codex', provider: 'codex', model: 'gpt-6.1-sol' },
    ],
  })
  ok('routine.run', { routineId: 'rt-1', runId: 'run-1' })

  // Step 1 runs on Claude (routine default)
  const step1 = completeNextTurn('Resultado do passo 1')
  assert.equal(step1.turn.provider, 'claude')
  assert.equal(step1.turn.model, 'sonnet')

  // Advance moves to Step 2 on Codex with previous step's result
  advanceRuns(ctx)
  const step2 = completeNextTurn('Revisão do Codex pronta')
  assert.equal(step2.turn.provider, 'codex')
  assert.equal(step2.turn.model, 'gpt-6.1-sol')
  assert.ok(step2.claimed.input.text.includes('Resultado do passo 1'))

  advanceRuns(ctx)
  const rt = state(ctx).routines!.find((r) => r.id === 'rt-1')!
  assert.equal(rt.runs![0]!.state, 'done')
  assert.equal(rt.runs![0]!.steps[0]!.state, 'done')
  assert.equal(rt.runs![0]!.steps[1]!.state, 'done')
})

test('routine step with disabled provider fails that step clearly instead of falling back', (t) => {
  const { ctx, ok, completeNextTurn } = setup(t)
  ok('agent.create', { agentId: 'a-claude', name: 'Ana', provider: 'claude', model: 'sonnet' })
  ok('login.update', { login: 'default:codex', enabled: false })
  ok('routine.create', {
    routineId: 'rt-dis',
    name: 'Com Codex desligado',
    agentId: 'a-claude',
    schedule: '0 9 * * *',
    steps: [
      { id: 's1', kind: 'agent', prompt: 'Passo 1' },
      { id: 's2', kind: 'agent', prompt: 'Passo 2', provider: 'codex' },
    ],
  })
  ok('routine.run', { routineId: 'rt-dis', runId: 'run-dis' })

  const step1 = completeNextTurn('Ok passo 1')
  assert.equal(step1.turn.provider, 'claude')

  advanceRuns(ctx)
  const rt = state(ctx).routines!.find((r) => r.id === 'rt-dis')!
  assert.equal(rt.runs![0]!.state, 'failed')
  assert.equal(rt.runs![0]!.steps[1]!.state, 'failed')
  assert.ok(rt.runs![0]!.steps[1]!.result && rt.runs![0]!.steps[1]!.result.length > 0)
})

test('routine.update changes main agent while keeping conversation history and next run uses new agent', (t) => {
  const { db, ctx, ok, completeNextTurn } = setup(t)
  ok('agent.create', { agentId: 'a-claude', name: 'Ana', provider: 'claude', model: 'sonnet' })
  ok('agent.create', { agentId: 'a-codex', name: 'Rex', provider: 'codex', model: 'gpt-6.1-sol' })
  const created = ok('routine.create', {
    routineId: 'rt-swap',
    name: 'Troca de agente',
    agentId: 'a-claude',
    prompt: 'Verifique tudo',
    schedule: '0 9 * * *',
  })
  const convId = String(created.conversationId)

  // First run uses Claude
  ok('routine.run', { routineId: 'rt-swap', runId: 'run-a' })
  const first = completeNextTurn('Feito com Claude')
  assert.equal(first.turn.provider, 'claude')
  advanceRuns(ctx)

  // Change routine's main agent to Codex
  ok('routine.update', { routineId: 'rt-swap', agentId: 'a-codex' })
  const msgCount = (db.prepare('SELECT count(*) n FROM messages WHERE conversation_id = ?').get(convId) as { n: number }).n
  assert.ok(msgCount >= 2, 'conversation history must stay')

  // Next run uses Codex
  ok('routine.run', { routineId: 'rt-swap', runId: 'run-b' })
  const second = completeNextTurn('Feito com Codex')
  assert.equal(second.turn.provider, 'codex')
  assert.equal(second.turn.agent_id, 'a-codex')
  advanceRuns(ctx)
})
