import assert from 'node:assert/strict'
import test from 'node:test'
import { parseDeliveryTarget, resolveTarget } from './target.js'

test('resolveTarget: conversation selection > team member override > agent default', () => {
  const agent = { provider: 'claude' as const, model: 'sonnet', accountId: 'acc-1' }

  // 1. Agent default only
  assert.deepEqual(resolveTarget({ agent }), {
    provider: 'claude',
    model: 'sonnet',
    accountId: 'acc-1',
  })

  // 2. Team override wins over agent default
  assert.deepEqual(resolveTarget({
    agent,
    team: { provider: 'claude', model: 'opus', accountId: 'acc-team' },
  }), {
    provider: 'claude',
    model: 'opus',
    accountId: 'acc-team',
  })

  // 3. Team override switching provider does not carry over agent model/accountId
  assert.deepEqual(resolveTarget({
    agent,
    team: { provider: 'codex', model: null, accountId: null },
  }), {
    provider: 'codex',
    model: null,
    accountId: null,
  })

  // 4. Conversation selection wins over team override and agent default
  assert.deepEqual(resolveTarget({
    agent,
    team: { provider: 'claude', model: 'opus', accountId: 'acc-team' },
    conversation: { provider: 'gemini', model: 'pro' },
  }), {
    provider: 'gemini',
    model: 'pro',
    accountId: null,
  })

  // 5. Conversation model-only override keeps base provider and accountId
  assert.deepEqual(resolveTarget({
    agent,
    team: { provider: 'claude', model: 'opus', accountId: 'acc-team' },
    conversation: { model: 'haiku' },
  }), {
    provider: 'claude',
    model: 'haiku',
    accountId: 'acc-team',
  })

  // 6. Conversation explicit empty accountId selects default login (null)
  assert.deepEqual(resolveTarget({
    agent,
    conversation: { accountId: '' },
  }), {
    provider: 'claude',
    model: 'sonnet',
    accountId: null,
  })
})

test('resolveTarget: send-time team target yields to conversation selection; routine step target wins', () => {
  const agent = { provider: 'claude' as const, model: 'sonnet', accountId: null }

  // Send-time team target is used when conversation has no selection
  assert.deepEqual(resolveTarget({
    agent,
    step: { provider: 'codex', model: 'gpt', accountId: null, source: 'team' },
  }), {
    provider: 'codex',
    model: 'gpt',
    accountId: null,
  })

  // Conversation selection wins over send-time team target
  assert.deepEqual(resolveTarget({
    agent,
    conversation: { provider: 'gemini', model: 'flash' },
    step: { provider: 'codex', model: 'gpt', accountId: null, source: 'team' },
  }), {
    provider: 'gemini',
    model: 'flash',
    accountId: null,
  })

  // Explicit routine step target wins over conversation
  assert.deepEqual(resolveTarget({
    agent,
    conversation: { provider: 'gemini', model: 'flash' },
    step: { provider: 'codex', model: 'gpt', accountId: 'acc-2', source: 'step' },
  }), {
    provider: 'codex',
    model: 'gpt',
    accountId: 'acc-2',
  })
})

test('parseDeliveryTarget handles null, invalid JSON, and valid targets', () => {
  assert.equal(parseDeliveryTarget(null), null)
  assert.equal(parseDeliveryTarget(''), null)
  assert.equal(parseDeliveryTarget('not-json'), null)
  assert.deepEqual(parseDeliveryTarget(JSON.stringify({ provider: 'codex', model: 'gpt', accountId: null, source: 'team' })), {
    provider: 'codex',
    model: 'gpt',
    accountId: null,
    source: 'team',
  })
})
