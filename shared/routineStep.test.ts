import assert from 'node:assert/strict'
import test from 'node:test'
import { disabledLoginOfStep, resolveFlowStep, type RoutineAgentLike } from './routineStep.js'

const claude: RoutineAgentLike = { id: 'a-claude', name: 'Ana', provider: 'claude', model: 'sonnet', accountId: null }
const codex: RoutineAgentLike = { id: 'a-codex', name: 'Rex', provider: 'codex', model: 'gpt-6.1-sol', accountId: 'acc-1' }
const archivedBot: RoutineAgentLike = { id: 'a-old', name: 'Old', provider: 'gemini', model: 'flash', archived: true }
const agents = [claude, codex, archivedBot]

test('resolveFlowStep: defaults to routine agent when no override is set', () => {
  const r = resolveFlowStep({}, claude, agents)
  assert.deepEqual(r, {
    agentId: 'a-claude',
    agentName: 'Ana',
    provider: 'claude',
    accountId: null,
    model: 'sonnet',
    isOverride: false,
  })
})

test('resolveFlowStep: provider override clears inherited model and account from old provider', () => {
  const r = resolveFlowStep({ provider: 'codex' }, claude, agents)
  assert.deepEqual(r, {
    agentId: 'a-claude',
    agentName: 'Ana',
    provider: 'codex',
    accountId: null,
    model: null,
    isOverride: true,
  })
})

test('resolveFlowStep: provider + account + model override', () => {
  const r = resolveFlowStep({ provider: 'codex', accountId: 'acc-1', model: 'gpt-6-luna' }, claude, agents)
  assert.deepEqual(r, {
    agentId: 'a-claude',
    agentName: 'Ana',
    provider: 'codex',
    accountId: 'acc-1',
    model: 'gpt-6-luna',
    isOverride: true,
  })
})

test('resolveFlowStep: bot/agent override inherits its provider, account, and model', () => {
  const r = resolveFlowStep({ agentId: 'a-codex' }, claude, agents)
  assert.deepEqual(r, {
    agentId: 'a-codex',
    agentName: 'Rex',
    provider: 'codex',
    accountId: 'acc-1',
    model: 'gpt-6.1-sol',
    isOverride: true,
  })
})

test('resolveFlowStep: archived agentId falls back to routine agent', () => {
  const r = resolveFlowStep({ agentId: 'a-old' }, claude, agents)
  assert.equal(r.agentId, 'a-claude')
  assert.equal(r.provider, 'claude')
})

test('disabledLoginOfStep: detects disabled default provider or disabled account', () => {
  const providers = [
    { id: 'claude' as const, enabled: true },
    { id: 'codex' as const, enabled: false },
  ]
  const accounts = [
    { id: 'acc-1', enabled: false },
    { id: 'acc-2', enabled: true },
  ]
  assert.equal(disabledLoginOfStep({ provider: 'claude', accountId: null }, providers, accounts), null)
  assert.equal(disabledLoginOfStep({ provider: 'codex', accountId: null }, providers, accounts), 'default:codex')
  assert.equal(disabledLoginOfStep({ provider: 'claude', accountId: 'acc-1' }, providers, accounts), 'acc-1')
  assert.equal(disabledLoginOfStep({ provider: 'codex', accountId: 'acc-2' }, providers, accounts), null)
})
