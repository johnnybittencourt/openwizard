// Helper model token usage store: tracks tokens spent by internal helper calls (titles, prompt suggestions,
// branch names, commit/PR writing, review guides) separately from conversation usage.
import type { HelperUsageByKind, HelperUsageDay, HelperUsageKind, HelperUsageSummary } from '../shared/views.js'
import { windowStart } from '../shared/usageView.js'
import type { Db } from './db.js'
import { many } from './rows.js'

export type HelperUsageRecord = {
  kind: HelperUsageKind
  provider: string
  model: string | null
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  costUsd?: number | null
  cached?: boolean
  at: number
}

export type ParsedHelperUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUsd: number | null
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)

/** Extracts token usage from Claude CLI `--output-format json` stdout, falling back to a conservative char estimate (~4 chars/token). */
export function parseClaudeHelperUsage(rawOut: string, prompt: string, answer: string | null): ParsedHelperUsage {
  try {
    const j = JSON.parse(rawOut) as {
      usage?: Record<string, unknown>
      total_cost_usd?: unknown
      cost_usd?: unknown
    }
    if (j && typeof j === 'object' && j.usage && typeof j.usage === 'object') {
      const input = num(j.usage.input_tokens)
      const output = num(j.usage.output_tokens)
      if (input !== null || output !== null) {
        return {
          input: Math.round(input ?? 0),
          output: Math.round(output ?? 0),
          cacheRead: Math.round(num(j.usage.cache_read_input_tokens) ?? 0),
          cacheWrite: Math.round(num(j.usage.cache_creation_input_tokens) ?? 0),
          costUsd: num(j.total_cost_usd) ?? num(j.cost_usd) ?? null,
        }
      }
    }
  } catch { /* plain text output: fall back to estimate */ }
  return {
    input: Math.ceil(prompt.length / 4),
    output: Math.ceil((answer ?? '').length / 4),
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: null,
  }
}

/** Inserts one helper call row into `helper_usage` (separate from conversation `usage`). */
export function recordHelperUsage(db: Db, entry: HelperUsageRecord): void {
  db.prepare(
    `INSERT INTO helper_usage (kind, provider, model, input, output, cache_read, cache_write, cost_usd, cached, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.kind,
    entry.provider,
    entry.model ?? null,
    Math.max(0, Math.round(entry.input)),
    Math.max(0, Math.round(entry.output)),
    Math.max(0, Math.round(entry.cacheRead ?? 0)),
    Math.max(0, Math.round(entry.cacheWrite ?? 0)),
    entry.costUsd ?? null,
    entry.cached ? 1 : 0,
    Math.round(entry.at),
  )
}

/** Daily and per-kind helper token totals over the last `days`, grouped in the viewer's timezone. */
export function helperUsageReport(db: Db, q: { now: number; days: number; tzOffsetMin: number }): HelperUsageSummary {
  const since = windowStart(q.now, q.days, q.tzOffsetMin)
  const day = `strftime('%Y-%m-%d', (at + ${Math.trunc(q.tzOffsetMin) * 60_000}) / 1000, 'unixepoch')`
  const byDay = many<HelperUsageDay>(
    db,
    `SELECT ${day} day, count(*) calls, coalesce(sum(cached), 0) cached,
       coalesce(sum(input), 0) input, coalesce(sum(output), 0) output,
       coalesce(sum(cache_read), 0) cacheRead, coalesce(sum(cache_write), 0) cacheWrite,
       coalesce(sum(cost_usd), 0) costUsd
     FROM helper_usage WHERE at >= ? GROUP BY day ORDER BY day`,
    since,
  ).map((r) => ({ ...r }))
  const byKind = many<HelperUsageByKind>(
    db,
    `SELECT kind, count(*) calls, coalesce(sum(cached), 0) cached,
       coalesce(sum(input), 0) input, coalesce(sum(output), 0) output,
       coalesce(sum(cache_read), 0) cacheRead, coalesce(sum(cache_write), 0) cacheWrite,
       coalesce(sum(cost_usd), 0) costUsd
     FROM helper_usage WHERE at >= ? GROUP BY kind ORDER BY (input + output) DESC, calls DESC, kind`,
    since,
  ).map((r) => ({ ...r }))
  const totals = byDay.reduce(
    (acc, d) => ({
      calls: acc.calls + d.calls,
      cached: acc.cached + d.cached,
      input: acc.input + d.input,
      output: acc.output + d.output,
      cacheRead: acc.cacheRead + d.cacheRead,
      cacheWrite: acc.cacheWrite + d.cacheWrite,
      costUsd: acc.costUsd + d.costUsd,
    }),
    { calls: 0, cached: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
  )
  return { byDay, byKind, totals }
}
