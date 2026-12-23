import assert from 'node:assert/strict'
import test from 'node:test'
import type { AttentionView, ToolView } from '../views.js'
import { computeTimeSplit } from './timeSplit.js'

const mkTool = (overrides: Partial<ToolView> & { id: string; startedAt: number; endedAt: number | null }): ToolView => ({
  turnId: 't1',
  kind: 'command',
  verb: 'command',
  name: 'Bash',
  target: 'echo hi',
  state: 'ok',
  textAt: 0,
  added: null,
  removed: null,
  attentionId: null,
  ...overrides,
})

const mkAttention = (overrides: Partial<AttentionView> & { id: string }): AttentionView => ({
  turnId: 't1',
  toolId: null,
  kind: 'approval',
  state: 'answered',
  summary: 'echo hi',
  options: ['allow', 'deny'],
  detail: {},
  expiresAt: 999_999,
  decision: 'allow',
  decidedBy: 'person',
  note: null,
  closedAt: null,
  ...overrides,
})

test('computeTimeSplit: merges overlapping tools and separates waiting for approval', () => {
  const split = computeTimeSplit(
    { id: 't1', startedAt: 0, endedAt: 10_000, steps: 3 },
    [
      // Parallel reads overlapping [1000..3000] and [2000..4000] => 3000 ms tool time
      mkTool({ id: 'a', verb: 'read', kind: 'read', startedAt: 1000, endedAt: 3000 }),
      mkTool({ id: 'b', verb: 'read', kind: 'read', startedAt: 2000, endedAt: 4000 }),
      // Approval waited [5000..8000] (3000 ms waiting), then ran [8000..9000] (1000 ms tool)
      mkTool({ id: 'c', startedAt: 5000, endedAt: 9000, attentionId: 'att1' }),
    ],
    [mkAttention({ id: 'att1', toolId: 'c', closedAt: 8000 })],
  )
  assert.ok(split)
  assert.equal(split.detailed, true)
  assert.equal(split.totalMs, 10_000)
  assert.equal(split.waitingMs, 3000)
  assert.equal(split.toolsMs, 4000)
  assert.equal(split.workingMs, 3000)
  assert.equal(split.workingPct + split.toolsPct + split.waitingPct, 100)
})

test('computeTimeSplit: a call that waited its turn before asking did not wait for the person', () => {
  // The CLI runs the second delegation after the first one: it was announced at 1000, asked at 7000 and allowed at 7500.
  const split = computeTimeSplit(
    { id: 't1', startedAt: 0, endedAt: 10_000, steps: 1 },
    [mkTool({ id: 'c', startedAt: 1000, endedAt: 9000, attentionId: 'att1' })],
    [mkAttention({ id: 'att1', toolId: 'c', createdAt: 7000, closedAt: 7500 })],
  )
  assert.deepEqual([split?.waitingMs, split?.toolsMs, split?.workingMs], [500, 7500, 2000])
})

test('computeTimeSplit: returns detailed 100% working for pure text turns and non-detailed when tools are unloaded', () => {
  const textOnly = computeTimeSplit({ id: 't2', startedAt: 100, endedAt: 2100, steps: 0 })
  assert.ok(textOnly)
  assert.equal(textOnly.detailed, true)
  assert.equal(textOnly.workingMs, 2000)
  assert.equal(textOnly.toolsMs, 0)
  assert.equal(textOnly.waitingMs, 0)

  const unloaded = computeTimeSplit({ id: 't3', startedAt: 100, endedAt: 5100, steps: 4 }, [])
  assert.ok(unloaded)
  assert.equal(unloaded.detailed, false)
  assert.equal(computeTimeSplit({ id: 't4', startedAt: 100, endedAt: null, steps: 0 }), null)
})

test('computeTimeSplit: denied tool counts as waiting, not tool execution', () => {
  const split = computeTimeSplit(
    { id: 't1', startedAt: 0, endedAt: 10_000, steps: 1 },
    [mkTool({ id: 'c', startedAt: 2000, endedAt: 6000, state: 'denied', attentionId: 'att1' })],
    [mkAttention({ id: 'att1', toolId: 'c', decision: 'deny', closedAt: 6000 })],
  )
  assert.ok(split)
  assert.equal(split.waitingMs, 4000)
  assert.equal(split.toolsMs, 0)
  assert.equal(split.workingMs, 6000)
})
