import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectiveSettled, isWorker, listed } from './threadState.js'

test('listed drops subagent workers and keeps chats, channels, side chats and broken channel JSON', () => {
  const convs = [
    { id: 'chat', channel: null },
    { id: 'w1', channel: JSON.stringify({ worker_of: 'chat', task: 'A' }) },
    { id: 'w2', channel: JSON.stringify({ worker_of: 'chat', task: 'B' }) },
    { id: 'channel', channel: JSON.stringify({ name: 'equipe', members: ['a'] }) },
    { id: 'side', channel: JSON.stringify({ side: 'chat' }) },
    { id: 'empty', channel: JSON.stringify({ worker_of: '' }) },
    { id: 'broken', channel: '{oops' },
  ]
  assert.deepEqual(listed(convs).map((c) => c.id), ['chat', 'channel', 'side', 'empty', 'broken'])
  assert.equal(isWorker(convs[1]!), true)
  assert.equal(isWorker({ channel: undefined }), false)
})

test('effectiveSettled respects explicit settle, new activity, and autoSettle opt-out', () => {
  const now = 100 * 86_400_000
  const base = {
    snoozedUntil: null,
    pendingAttention: 0,
    pinnedAt: null,
    activeTurn: undefined,
    lastMessageAt: now - 30 * 86_400_000,
    prs: [],
    queued: 0,
    importedAt: null,
    settledAt: null as number | null,
    autoSettle: true,
  }
  // Explicit settle holds until new activity arrives.
  assert.equal(effectiveSettled({ ...base, lastMessageAt: now - 1000, settledAt: now }, undefined, now), true)
  assert.equal(effectiveSettled({ ...base, lastMessageAt: now, settledAt: now - 1000 }, undefined, now), false)
  // Auto-settle triggers on idle when enabled, and respects autoSettle === false opt-out.
  assert.equal(effectiveSettled(base, { sidebarAutoSettleEnabled: true, sidebarAutoSettleAfterDays: 7 }, now), true)
  assert.equal(effectiveSettled({ ...base, autoSettle: false }, { sidebarAutoSettleEnabled: true, sidebarAutoSettleAfterDays: 7 }, now), false)
})
