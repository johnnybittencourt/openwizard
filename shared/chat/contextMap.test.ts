import assert from 'node:assert/strict'
import test from 'node:test'
import type { MessageView, TurnSummaryView } from '../views.js'
import { computeContextMap } from './contextMap.js'

const msg = (id: string, n: number, text: string, size = 0): MessageView => ({
  id,
  n,
  author: n % 2 ? 'person' : 'agent',
  agentId: n % 2 ? null : 'a1',
  kind: 'text',
  text,
  attachments: size ? [{ id: `a${n}`, name: 'spec.md', mime: 'text/markdown', size, messageId: id, createdAt: n * 1000 }] : [],
  meta: {},
  status: 'done',
  rev: 1,
  turnId: n % 2 ? null : 't1',
  createdAt: n * 1000,
})

const turn = (id: string, counts: TurnSummaryView['counts'], changedFiles: string[]): TurnSummaryView => ({
  id,
  anchorN: 1,
  state: 'completed',
  startedAt: 1000,
  endedAt: 5000,
  steps: Object.values(counts).reduce((a, b) => a + (b ?? 0), 0),
  counts,
  changedFiles,
  failed: 0,
  denied: 0,
  lastTextAt: 0,
  endReason: null,
  failure: null,
  plan: false,
  cp: null,
})

test('computeContextMap: allocates system, history, files, tools and free summing exactly to used', () => {
  const res = computeContextMap({
    used: 40_000,
    total: 200_000,
    instructionsText: 'Always write concise TypeScript with strict mode.',
    messages: [msg('m1', 1, 'Read README and update app', 4000), msg('m2', 2, 'Updated app and verified tests.')],
    turns: [turn('t1', { read: 2, edit: 1, command: 2 }, ['ui/src/App.tsx'])],
  })
  assert.equal(res.estimated, true)
  const byKey = Object.fromEntries(res.rows.map((r) => [r.key, r]))
  assert.ok(byKey.instructions!.tokens > 0)
  assert.ok(byKey.messages!.tokens > 0)
  assert.ok(byKey.files!.tokens > 0)
  assert.ok(byKey.tools!.tokens > 0)
  assert.equal(byKey.free!.tokens, 160_000)
  const usedSum = byKey.instructions!.tokens + byKey.messages!.tokens + byKey.files!.tokens + byKey.tools!.tokens
  assert.equal(usedSum, 40_000)
})

test('computeContextMap: honors explicit engine breakdown when provided', () => {
  const res = computeContextMap({
    used: 50_000,
    total: 100_000,
    rawBreakdown: { instructions: 5000, messages: 25_000, files: 12_000, tools: 8000 },
  })
  assert.equal(res.estimated, false)
  const byKey = Object.fromEntries(res.rows.map((r) => [r.key, r.tokens]))
  assert.deepEqual(byKey, { instructions: 5000, messages: 25_000, files: 12_000, tools: 8000, free: 50_000 })
})

test('computeContextMap: handles zero used cleanly', () => {
  const res = computeContextMap({ used: 0, total: 200_000 })
  assert.equal(res.rows.find((r) => r.key === 'free')?.tokens, 200_000)
  assert.equal(res.rows.filter((r) => !r.isFree).reduce((a, r) => a + r.tokens, 0), 0)
})
