import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diffCumulative, estimate, usageRow } from './usage.js'

test('estimate prices by resolved id, picks the cache-write duration and the long-context card', () => {
  const r = estimate('claude-haiku-5-5', { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 })
  assert.ok(r && Math.abs(r.costUsd - (0.5 + 2.5 + 0.05 + 0.625)) < 1e-9, 'over 100K prompt: long card') // 3M prompt tokens
  const s = estimate('claude-haiku-5-5', { input: 10_000, output: 1_000, cacheWrite: 10_000, cacheTtlMs: 3_600_000 })
  assert.ok(s && Math.abs(s.costUsd - (0.001 + 0.0005 + 0.002)) < 1e-12)
  assert.equal(s?.ref, 'prices.json@2026-10-29:claude-haiku-5-5')
  assert.equal(estimate('haiku', { input: 1 }), null, 'aliases are never priced')
  assert.equal(estimate('claude-opus-5-5', {}), null, 'no token counts')
  assert.equal(estimate(null, { input: 1 }), null)
})

test('cumulative counters: diff against the mark; a counter that went down restarted', () => {
  assert.deepEqual(diffCumulative({ input: 150, output: 30, contextTokens: 900 }, { input: 100, output: 10 }), { input: 50, output: 20, contextTokens: 900 })
  assert.deepEqual(diffCumulative({ input: 20, output: 5 }, { input: 100, output: 10 }), { input: 20, output: 5 })
  assert.deepEqual(diffCumulative({ input: 7 }, null), { input: 7 })
  assert.equal(diffCumulative({ output: 3 }, { input: 1 }).input, undefined, 'unknown stays unknown')
})

test('usage row: reported cost wins, else estimated, else unknown; call kind from the turn kind', () => {
  const t = { id: 't1', agent_id: 'a', conversation_id: 'c', session_id: 's', provider: 'claude' as const, model: 'haiku', kind: 'normal' as const }
  const rep = usageRow(t, { input: 3, output: 2, cacheRead: 2877, costUsd: 0.01, costBasis: 'reported' }, 5, 'claude-haiku-5-5')
  assert.deepEqual([rep.call_kind, rep.cost_usd, rep.cost_basis, rep.price_ref, rep.model, rep.cache_read, rep.reasoning], ['agent', 0.01, 'reported', null, 'claude-haiku-5-5', 2877, null])
  const est = usageRow({ ...t, kind: 'continue' }, { input: 1000, output: 100 }, 5, 'claude-haiku-5-5')
  assert.deepEqual([est.call_kind, est.cost_basis, est.price_ref], ['continue', 'estimated', 'prices.json@2026-10-29:claude-haiku-5-5'])
  const none = usageRow({ ...t, kind: 'fallback', provider: 'codex', model: 'gpt-x' }, { input: 1 }, 5)
  assert.deepEqual([none.call_kind, none.cost_usd, none.cost_basis], ['fallback', null, null])
  const local = usageRow(t, { input: 10, output: 1, costUsd: 0, costBasis: 'local' }, 5)
  assert.deepEqual([local.cost_usd, local.cost_basis], [0, 'local'])
})
