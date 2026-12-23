import assert from 'node:assert/strict'
import test from 'node:test'
import { openDb } from './db.js'
import { helperUsageReport, parseClaudeHelperUsage, recordHelperUsage } from './helperUsage.js'

test('parseClaudeHelperUsage: reads exact Claude JSON usage and cost', () => {
  const out = JSON.stringify({
    result: 'fix-login-timeout',
    usage: {
      input_tokens: 180,
      output_tokens: 14,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 10,
    },
    total_cost_usd: 0.00042,
  })
  assert.deepEqual(parseClaudeHelperUsage(out, 'prompt text', 'fix-login-timeout'), {
    input: 180,
    output: 14,
    cacheRead: 40,
    cacheWrite: 10,
    costUsd: 0.00042,
  })
})

test('parseClaudeHelperUsage: falls back to char estimate for plain text output', () => {
  assert.deepEqual(parseClaudeHelperUsage('plain title', '12345678', 'plain title'), {
    input: 2,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: null,
  })
})

test('helperUsageReport: groups by day and kind, tracks cache hits, stays separate from conversation usage', () => {
  const db = openDb(':memory:')
  const day1 = Date.UTC(2026, 4, 10, 12, 0, 0)
  const day2 = Date.UTC(2026, 4, 11, 15, 0, 0)
  const old = Date.UTC(2026, 3, 1, 12, 0, 0)

  recordHelperUsage(db, { kind: 'title', provider: 'claude', model: 'haiku', input: 100, output: 10, costUsd: 0.0001, at: day1 })
  recordHelperUsage(db, { kind: 'suggest', provider: 'claude', model: 'haiku', input: 200, output: 20, cacheRead: 50, costUsd: 0.0002, at: day2 })
  recordHelperUsage(db, { kind: 'suggest', provider: 'claude', model: 'haiku', input: 0, output: 0, cached: true, costUsd: 0, at: day2 + 1000 })
  recordHelperUsage(db, { kind: 'commit', provider: 'claude', model: 'haiku', input: 999, output: 99, costUsd: 0.01, at: old })

  const report = helperUsageReport(db, { now: day2 + 60_000, days: 7, tzOffsetMin: 0 })
  assert.equal(report.byDay.length, 2)
  assert.deepEqual(report.byDay[0], { day: '2026-05-10', calls: 1, cached: 0, input: 100, output: 10, cacheRead: 0, cacheWrite: 0, costUsd: 0.0001 })
  assert.deepEqual(report.byDay[1], { day: '2026-05-11', calls: 2, cached: 1, input: 200, output: 20, cacheRead: 50, cacheWrite: 0, costUsd: 0.0002 })
  assert.equal(report.totals.calls, 3)
  assert.equal(report.totals.cached, 1)
  assert.equal(report.totals.input, 300)
  assert.equal(report.totals.output, 30)
  assert.equal(report.totals.cacheRead, 50)
  assert.deepEqual(report.byKind.map((k) => [k.kind, k.calls, k.cached]), [
    ['suggest', 2, 1],
    ['title', 1, 0],
  ])

  // Conversation `usage` table must remain untouched.
  const convRows = (db.prepare('SELECT count(*) n FROM usage').get() as { n: number }).n
  assert.equal(convRows, 0)
  db.close()
})
