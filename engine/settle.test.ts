import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { effectiveSettled } from '../shared/threadState.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { DEFAULT_SETTINGS, type Caps } from './model.js'
import { command, state, type StoreCtx } from './store.js'

const CAPS: Caps = {
  verified: true, resume: true, steer: 'native', interruptAck: true, approvals: true,
  compact: 'native', usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: [],
}

function makeCtx(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-settle-'))
  const db = openDb(path.join(dir, 'engine.db'))
  const clock = fixedClock(1_700_000_000_000)
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const ctx: StoreCtx = {
    db, clock, env: {}, chatsDir: path.join(dir, 'chats'), dataDir: dir,
    settings: () => DEFAULT_SETTINGS, caps: () => CAPS, bin: () => undefined, closing: () => false,
  }
  command(ctx, { id: 'a1', type: 'agent.create', payload: { agentId: 'a1', name: 'Ana', provider: 'claude' } })
  command(ctx, { id: 'c1', type: 'conversation.create', payload: { conversationId: 'c1', agentId: 'a1', title: 'Teste' } })
  return { ctx, clock }
}

test('conversation.settle sets and clears settledAt and effectiveSettled follows it', (t) => {
  const { ctx, clock } = makeCtx(t)
  const get = () => state(ctx).conversations.find((c) => c.id === 'c1')!

  assert.equal(get().settledAt, null)
  assert.equal(effectiveSettled(get(), undefined, clock.now()), false)

  const r1 = command(ctx, { id: 's1', type: 'conversation.settle', payload: { conversationId: 'c1', settled: true } })
  assert.ok('receipt' in r1 && r1.receipt.status === 'accepted')
  assert.equal(get().settledAt, clock.now())
  assert.equal(effectiveSettled(get(), undefined, clock.now()), true)

  const r2 = command(ctx, { id: 's2', type: 'conversation.settle', payload: { conversationId: 'c1', settled: false } })
  assert.ok('receipt' in r2 && r2.receipt.status === 'accepted')
  assert.equal(get().settledAt, null)
  assert.equal(effectiveSettled(get(), undefined, clock.now()), false)
})

test('conversation.autoSettle opts out of idle auto-settle while explicit settle still works', (t) => {
  const { ctx, clock } = makeCtx(t)
  const get = () => state(ctx).conversations.find((c) => c.id === 'c1')!

  // Simulate an old message so auto-settle would normally trigger after 30 days.
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m1', 'c1', 'person', 'oi', ?)`).run(clock.now() - 30 * 86_400_000)
  assert.equal(get().autoSettle, true)
  assert.equal(effectiveSettled(get(), { sidebarAutoSettleEnabled: true, sidebarAutoSettleAfterDays: 7 }, clock.now()), true)

  const r = command(ctx, { id: 'as1', type: 'conversation.autoSettle', payload: { conversationId: 'c1', enabled: false } })
  assert.ok('receipt' in r && r.receipt.status === 'accepted')
  assert.equal(get().autoSettle, false)
  assert.equal(effectiveSettled(get(), { sidebarAutoSettleEnabled: true, sidebarAutoSettleAfterDays: 7 }, clock.now()), false)

  // Explicit settle still works even when autoSettle is false.
  command(ctx, { id: 's3', type: 'conversation.settle', payload: { conversationId: 'c1', settled: true } })
  assert.equal(effectiveSettled(get(), { sidebarAutoSettleEnabled: true, sidebarAutoSettleAfterDays: 7 }, clock.now()), true)
})

test('conversation.regenerateTitle marks titlePending', (t) => {
  const { ctx } = makeCtx(t)
  const get = () => state(ctx).conversations.find((c) => c.id === 'c1')!
  assert.equal(get().titlePending, false)
  const r = command(ctx, { id: 'rt1', type: 'conversation.regenerateTitle', payload: { conversationId: 'c1' } })
  assert.ok('receipt' in r && r.receipt.status === 'accepted')
  assert.equal(get().titlePending, true)
})
