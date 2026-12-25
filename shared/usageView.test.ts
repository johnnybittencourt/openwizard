import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPeriodColumns, enumeratePeriods, helperSpend, left, money, paceLeftPct, parseUsagePrefs, quotaRows, rankProvidersByMetric, runsOutMs, tokens, tone } from './usageView.js'

test('quotaRows drops expired windows and puts the tightest provider first', () => {
  const now = 1_000_000
  const rows = quotaRows([
    { id: 'a', limits: [{ mins: 300, usedPercent: 20, resetsAt: now + 1 }, { mins: 10080, usedPercent: 50, resetsAt: null }] },
    { id: 'b', limits: [{ mins: 300, usedPercent: 99, resetsAt: now - 1 }] },
    { id: 'c', limits: [{ mins: 300, usedPercent: 90, resetsAt: now + 1 }] },
    { id: 'd' },
  ], now)
  assert.deepEqual(rows.map((r) => [r.p.id, r.leftPct, r.binding.mins]), [['c', 10, 300], ['a', 50, 10080]])
})

test('helperSpend counts only real calls, and is null when there were none', () => {
  const totals = { calls: 3, cached: 3, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }
  assert.equal(helperSpend(undefined), null)
  assert.equal(helperSpend({ byDay: [], byKind: [], totals }), null)
  const real = { ...totals, calls: 4, input: 100, output: 10, cacheRead: 5, costUsd: 0.02 }
  assert.deepEqual(helperSpend({ byDay: [], byKind: [{ kind: 'title', ...real }, { kind: 'commit', ...totals }], totals: real }),
    { calls: 1, tokens: 115, costUsd: 0.02, kinds: [{ kind: 'title', calls: 1 }] })
})

test('formatting and tones', () => {
  assert.equal(money(1.234), 'US$ 1.23')
  assert.equal(tokens(1500), '2 k')
  assert.equal(tokens(2_500_000), '2.5 M')
  assert.equal(left(90 * 60000), '1h 30m')
  assert.equal(left(26 * 3600000), '1d 2h')
  assert.deepEqual([tone(50), tone(80), tone(95)], [undefined, 'warn', 'danger'])
})

test('runsOutMs only when it will run out before reset', () => {
  const now = 0
  // 5h window, 4h left, 1h elapsed at 90% -> ~6.7 min more
  assert.ok(runsOutMs({ mins: 300, usedPercent: 90, resetsAt: 4 * 3600000 }, now)! > 0)
  assert.equal(runsOutMs({ mins: 300, usedPercent: 50, resetsAt: 4 * 3600000 }, now), null)
  assert.equal(runsOutMs({ mins: 300, usedPercent: 90, resetsAt: null }, now), null)
})

// Ported from production's usageProviders / UsageProviderChart / usagePagePreferences tests.
const tk = (input: number, costUsd: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, costUsd })

test('rankProvidersByMetric ranks by the selected metric, highest first', () => {
  const totals = [{ provider: 'codex' as const, ...tk(100, 20) }, { provider: 'claude' as const, ...tk(200, 10) }]
  assert.deepEqual(rankProvidersByMetric(['codex', 'claude'], totals, 'tokens'), ['claude', 'codex'])
  assert.deepEqual(rankProvidersByMetric(['codex', 'claude'], totals, 'cost'), ['codex', 'claude'])
})

test('rankProvidersByMetric keeps ties in input order without reordering the list', () => {
  const totals = [{ provider: 'codex' as const, ...tk(10, 1) }, { provider: 'claude' as const, ...tk(10, 1) }, { provider: 'gemini' as const, ...tk(20, 2) }]
  const providers = ['claude', 'codex', 'gemini'] as const
  assert.deepEqual(rankProvidersByMetric(providers, totals, 'tokens'), ['gemini', 'claude', 'codex'])
  assert.deepEqual(providers, ['claude', 'codex', 'gemini'])
})

test('buildPeriodColumns keeps band values absolute rather than cumulative', () => {
  const rows = [
    { period: '2026-08-01', provider: 'codex' as const, ...tk(100, 10) },
    { period: '2026-08-01', provider: 'claude' as const, ...tk(200, 20) },
    { period: '2026-08-01', provider: 'openai' as const, ...tk(50, 5) },
    { period: '2026-08-03', provider: 'claude' as const, ...tk(50, 5) },
  ]
  const cols = buildPeriodColumns(['2026-08-01', '2026-08-02', '2026-08-03'], rows, 'cost')
  assert.equal(cols[0]!.bands.length, 14, 'one band per provider, zeros included')
  assert.deepEqual(cols[0]!.bands.filter((b) => b.value > 0), [{ provider: 'claude', value: 20 }, { provider: 'codex', value: 10 }, { provider: 'openai', value: 5 }])
  assert.deepEqual(cols.map((c) => c.total), [35, 0, 5])
})

test('usage page preferences: round-trip hidden providers, older saves, invalid ones replaced', () => {
  assert.deepEqual(parseUsagePrefs(JSON.stringify({ metric: 'cost', windowDays: 7, hiddenProviders: ['codex'] })).hiddenProviders, ['codex'])
  assert.deepEqual(parseUsagePrefs('{"metric":"tokens","windowDays":30}'), { metric: 'tokens', windowDays: 30 })
  for (const bad of [null, 'not-json', '{"metric":"unknown","windowDays":7}', '{"metric":"cost","windowDays":365}'])
    assert.deepEqual(parseUsagePrefs(bad), { metric: 'limits', windowDays: 30 })
})

test('enumeratePeriods and pace', () => {
  const now = new Date(2026, 0, 10, 15, 30).getTime()
  assert.deepEqual(enumeratePeriods(7, now).slice(-2), ['2026-01-09', '2026-01-10'])
  const h = enumeratePeriods(1, now)
  assert.deepEqual([h.length, h[23]], [24, '2026-01-10T15'])
  assert.equal(paceLeftPct({ mins: 300, usedPercent: 10, resetsAt: now + 150 * 60_000 }, now), 50)
  assert.equal(paceLeftPct({ mins: 300, usedPercent: 10, resetsAt: null }, now), null)
})
