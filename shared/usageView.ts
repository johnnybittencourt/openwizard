// Usage page ordering and formatting: which quota to show first and how numbers read. Pure, no DOM.
import { type HelperUsageKind, type LimitWindow, PROVIDERS, type ProviderId, type UsageReport, type UsageTokens } from './views.js'

export const money = (n: number) => `US$ ${n < 10 ? n.toFixed(2) : Math.round(n).toLocaleString()}`
export const tokens = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)} B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${Math.round(n / 1e3)} k` : String(n)
export const left = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60)
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m % 60}m`
}
export type Tone = 'warn' | 'danger' | undefined
export const tone = (usedPercent: number): Tone => (usedPercent >= 95 ? 'danger' : usedPercent >= 80 ? 'warn' : undefined)

/** Depletion estimate when a window is above 80% and will run out before it resets; null if it cannot be derived. */
export function runsOutMs(w: LimitWindow, now: number): number | null {
  if (w.usedPercent <= 80 || w.usedPercent >= 100 || w.resetsAt === null || w.mins <= 0) return null
  const remMs = w.resetsAt - now
  const elapsedMs = w.mins * 60_000 - remMs
  if (remMs <= 0 || elapsedMs < 60_000) return null
  const est = (elapsedMs * (100 - w.usedPercent)) / w.usedPercent
  if (!Number.isFinite(est) || est < 60_000 || est >= remMs) return null
  return est
}

export type QuotaRow<P> = { p: P; ws: LimitWindow[]; binding: LimitWindow; leftPct: number }

/** Live windows per provider, the most-used one as headline; providers with least quota left come first, ties keep input order. */
export function quotaRows<P extends { limits?: LimitWindow[] }>(providers: readonly P[], now: number): QuotaRow<P>[] {
  return providers
    .flatMap((p) => {
      const ws = (p.limits ?? []).filter((w) => w.resetsAt === null || w.resetsAt > now)
      if (!ws.length) return []
      const binding = ws.reduce((a, w) => (w.usedPercent > a.usedPercent ? w : a))
      return [{ p, ws, binding, leftPct: Math.max(0, 100 - binding.usedPercent) }]
    })
    .sort((a, b) => a.leftPct - b.leftPct)
}

// --- Usage page (production's layout: hero + per-AI list, stacked chart, totals, tokens by type, breakdown by period) ---

export const USAGE_PROVIDERS = PROVIDERS
export type UsageMetric = 'cost' | 'tokens' | 'limits'
export const WINDOW_DAYS = [1, 7, 30, 90] as const
export type UsagePrefs = { metric: UsageMetric; windowDays: (typeof WINDOW_DAYS)[number]; hiddenProviders?: ProviderId[] }
const DEFAULT_PREFS: UsagePrefs = { metric: 'limits', windowDays: 30 }

/** Saved page choice; anything unreadable falls back to the default, so the next save replaces it. */
export function parseUsagePrefs(raw: string | null): UsagePrefs {
  try {
    const v = JSON.parse(raw ?? 'null') as Partial<UsagePrefs> | null
    if (!v || !['cost', 'tokens', 'limits'].includes(v.metric as string) || !WINDOW_DAYS.includes(v.windowDays as 1)) return DEFAULT_PREFS
    const hidden = Array.isArray(v.hiddenProviders) ? v.hiddenProviders.filter((p) => USAGE_PROVIDERS.includes(p)) : undefined
    return { metric: v.metric!, windowDays: v.windowDays!, ...(hidden && { hiddenProviders: hidden }) }
  } catch {
    return DEFAULT_PREFS
  }
}

export const totalTokens = (t: Pick<UsageTokens, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>) => t.input + t.output + t.cacheRead + t.cacheWrite
export const metricOf = (t: UsageTokens, metric: 'cost' | 'tokens') => (metric === 'cost' ? t.costUsd : totalTokens(t))

/** Providers with any tokens or cost, in the fixed provider order. */
export function providersWithUsage(totals: readonly ({ provider: ProviderId } & UsageTokens)[]): ProviderId[] {
  const active = new Set(totals.filter((t) => totalTokens(t) > 0 || t.costUsd > 0).map((t) => t.provider))
  return USAGE_PROVIDERS.filter((p) => active.has(p))
}

/** Highest first by the selected metric; ties keep input order; never mutates the input. */
export function rankProvidersByMetric(providers: readonly ProviderId[], totals: readonly ({ provider: ProviderId } & UsageTokens)[], metric: 'cost' | 'tokens'): ProviderId[] {
  const value = (p: ProviderId) => { const t = totals.find((x) => x.provider === p); return t ? metricOf(t, metric) : 0 }
  return [...providers].sort((a, b) => value(b) - value(a))
}

export type PeriodColumn = { period: string; bands: { provider: ProviderId; value: number }[]; total: number }

/** One column per period (empty ones included), one absolute (not cumulative) band per provider. */
export function buildPeriodColumns(periods: readonly string[], rows: NonNullable<UsageReport['byPeriod']>, metric: 'cost' | 'tokens'): PeriodColumn[] {
  return periods.map((period) => {
    const bands = USAGE_PROVIDERS.map((provider) => {
      const r = rows.find((x) => x.period === period && x.provider === provider)
      return { provider, value: r ? metricOf(r, metric) : 0 }
    })
    return { period, bands, total: bands.reduce((s, b) => s + b.value, 0) }
  })
}

/** Where a usage window starts: the first of the periods enumeratePeriods draws, so the totals match the chart.
 *  ponytail: one zone offset for the whole window; a clock change inside it can move one hour. */
export function windowStart(now: number, days: number, tzOffsetMin: number): number {
  const off = Math.trunc(tzOffsetMin) * 60_000
  const [unit, n] = days === 1 ? [3_600_000, 24] : [86_400_000, days]
  return Math.floor((now + off) / unit) * unit - (n - 1) * unit - off
}

/** What the app itself spent (titles, suggestions, commits): real calls only, null when there were none. */
export function helperSpend(h: UsageReport['helper']): { calls: number; tokens: number; costUsd: number; kinds: { kind: HelperUsageKind; calls: number }[] } | null {
  const calls = h ? h.totals.calls - h.totals.cached : 0
  if (!h || calls <= 0) return null
  return { calls, tokens: totalTokens(h.totals), costUsd: h.totals.costUsd,
    kinds: h.byKind.map((k) => ({ kind: k.kind, calls: k.calls - k.cached })).filter((k) => k.calls > 0) }
}

/** Local period keys ending at `now`: hours ("YYYY-MM-DDTHH") for the 24h window, else days, oldest first. */
export function enumeratePeriods(days: number, now: number): string[] {
  const pad = (n: number) => String(n).padStart(2, '0')
  const key = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  if (days === 1) return Array.from({ length: 24 }, (_, i) => { const d = new Date(now - (23 - i) * 3_600_000); return `${key(d)}T${pad(d.getHours())}` })
  return Array.from({ length: days }, (_, i) => key(new Date(now - (days - 1 - i) * 86_400_000)))
}

/** Percent of the window's time still left (where even spending would put the bar), or null without a reset. */
export function paceLeftPct(w: LimitWindow, now: number): number | null {
  if (w.resetsAt === null || w.mins <= 0) return null
  return Math.round(Math.min(100, Math.max(0, ((w.resetsAt - now) / (w.mins * 60_000)) * 100)))
}
