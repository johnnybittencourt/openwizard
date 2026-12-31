// Uso, production's page in our look: header (AIs filter, period, Cost/Tokens/Limits, refresh); Limits = quota left per
// AI with a pace tick; Cost/Tokens = hero + per-AI list beside a stacked chart, totals, tokens by type, breakdown per period.
// Static: nothing repaints on its own; "now" moves only when a report arrives, on refresh or on a metric switch.
import { useEffect, useState } from 'react'
import type { ProviderId, ProviderStatus, UsageReport } from '../../shared/views.js'
import { EmptyState } from './EmptyState.js'
import { getJson } from './engine.js'
import { useT } from './i18n.js'
import { ChartIcon, ProviderMark } from './icons.js'
import { useReadUsage, windowLabel } from './status.js'
import { PROVIDER_NAMES, useEngineState } from './store.js'
import {
  buildPeriodColumns, enumeratePeriods, helperSpend, left, money, paceLeftPct, parseUsagePrefs, providersWithUsage, quotaRows,
  rankProvidersByMetric, runsOutMs, tokens, tone, totalTokens, USAGE_PROVIDERS, type UsageMetric, type UsagePrefs, WINDOW_DAYS,
} from '../../shared/usageView.js'
import './usage.css'

const PREFS_KEY = 'ow:usage-page:v1'
const PALETTE = ['var(--agent-3)', 'var(--agent-5)', 'var(--agent-2)', 'var(--agent-1)', 'var(--agent-6)', 'var(--agent-4)', 'var(--accent)']
const COLOR = (p: ProviderId) => PALETTE[USAGE_PROVIDERS.indexOf(p) % PALETTE.length]
const pct = (n: number) => `${Math.round(n * 100)}%`

export function Usage() {
  const t = useT()
  const s = useEngineState()
  const [prefs, setPrefs] = useState<UsagePrefs>(() => parseUsagePrefs(localStorage.getItem(PREFS_KEY)))
  const [r, setR] = useState<UsageReport | null>(null)
  const [now, setNow] = useState(Date.now)
  const [reload, setReload] = useState(0)
  const { metric, windowDays: days } = prefs
  const hidden = new Set(prefs.hiddenProviders ?? [])
  const update = (patch: Partial<UsagePrefs>) => {
    const next = { ...prefs, ...patch }
    setPrefs(next)
    localStorage.setItem(PREFS_KEY, JSON.stringify(next))
  }
  useEffect(() => {
    let live = true
    void getJson<UsageReport>(`/api/usage?days=${days}&tzOffsetMin=${-new Date().getTimezoneOffset()}${days === 1 ? '&hourly=1' : ''}`).then((x) => {
      if (live) setR(x.body), setNow(Date.now())
    })
    return () => {
      live = false
    }
  }, [days, reload])
  const [reading, read] = useReadUsage()
  const refresh = async () => {
    if (metric === 'limits') await read()
    setNow(Date.now())
    setReload((n) => n + 1)
  }

  const visible = USAGE_PROVIDERS.filter((p) => !hidden.has(p))
  const filterLabel = visible.length === USAGE_PROVIDERS.length ? t('use.allProviders')
    : visible.length === 0 ? t('use.noProviders') : visible.length === 1 ? PROVIDER_NAMES[visible[0]!] : t('use.nProviders', { n: visible.length })

  return (
    <div className="body content-body" data-testid="usage">
      <div className="content usage">
        <header className="use-top">
          <h2 className="page-title">{t('use.title')}</h2>
          <details className="use-filter" data-testid="use-providers">
            <summary className="btn ghost">{filterLabel}</summary>
            <div className="card use-filter-pop">
              <label><input type="checkbox" checked={hidden.size === 0} onChange={(e) => update({ hiddenProviders: e.target.checked ? [] : [...USAGE_PROVIDERS] })} />{t('use.allProviders')}</label>
              {USAGE_PROVIDERS.filter((p) => hidden.has(p) || s?.providers.some((x) => x.id === p && x.status !== 'missing')).map((p) => (
                <label key={p}>
                  <input type="checkbox" checked={!hidden.has(p)}
                    onChange={(e) => update({ hiddenProviders: USAGE_PROVIDERS.filter((x) => (x === p ? !e.target.checked : hidden.has(x))) })} />
                  <ProviderMark provider={p} size={14} />{PROVIDER_NAMES[p]}
                </label>
              ))}
            </div>
          </details>
          <div className="use-controls">
            {metric !== 'limits' && (
              <div className="seg" role="group" aria-label={t('use.period')}>
                {WINDOW_DAYS.map((n) => (
                  <button key={n} type="button" className="seg-opt" aria-pressed={days === n} data-testid={`use-days-${n}`} onClick={() => update({ windowDays: n })}>
                    {n === 1 ? t('use.past24h') : t('use.days', { n })}
                  </button>
                ))}
              </div>
            )}
            <div className="seg" role="group" aria-label={t('use.metricLabel')}>
              {(['cost', 'tokens', 'limits'] as const).map((m) => (
                <button key={m} type="button" className="seg-opt" aria-pressed={metric === m} data-testid={`use-metric-${m}`}
                  onClick={() => { if (m === 'limits') setNow(Date.now()); update({ metric: m }) }}>
                  {t(m === 'cost' ? 'use.cost' : m === 'tokens' ? 'use.tokens' : 'use.limits')}
                </button>
              ))}
            </div>
            <button type="button" className="btn ghost" data-testid="use-refresh" disabled={reading} aria-busy={reading} onClick={() => void refresh()}>{t(reading ? 'usage.reading' : 'use.refresh')}</button>
          </div>
        </header>
        {metric === 'limits'
          ? <Limits providers={(s?.providers ?? []).filter((p) => !hidden.has(p.id))} now={now} />
          : r !== null && <Overview r={r} metric={metric} days={days} now={now} hidden={hidden} />}
      </div>
    </div>
  )
}

function Limits({ providers, now }: { providers: readonly ProviderStatus[]; now: number }) {
  const t = useT()
  const plans = quotaRows(providers, now)
  if (!plans.length)
    return (
      <EmptyState compact icon={<ChartIcon size={16} />} title={t('use.noPlans')} variant="first-use" className="use-empty-card"
        action={<a className="btn" href="#/configuracoes/provedores">{t('band.seeProviders')}</a>} />
    )
  return (
    <div className="card use-quota" data-testid="use-plans">
      {plans.map(({ p, ws, binding, leftPct }) => (
        <div key={p.id} className="use-quota-row" data-provider={p.id}>
          <div className="use-quota-head">
            <span className="use-plan-name"><ProviderMark provider={p.id} size={16} /><span>{PROVIDER_NAMES[p.id]}</span></span>
            <span className="use-quota-left" data-tone={tone(binding.usedPercent)}>{t('use.leftPct', { pct: leftPct })}</span>
            <span className="muted use-quota-reset">
              {binding.resetsAt !== null ? t('usage.resets', { left: left(binding.resetsAt - now) }) : windowLabel(t, binding)}
            </span>
          </div>
          <div className="use-plan">
            {ws.map((w) => {
              const outMs = runsOutMs(w, now)
              const wTone = tone(w.usedPercent)
              const remaining = Math.max(0, 100 - w.usedPercent)
              const pace = paceLeftPct(w, now)
              return (
                <div key={`${w.mins}:${w.label ?? ''}`} className="use-meter-row">
                  <div className="use-meter-top">
                    <span className="use-meter-label">{windowLabel(t, w)}</span>
                    <span className="use-meter-meta">
                      {w.resetsAt !== null && <span className="muted use-meter-reset">{t('usage.resets', { left: left(w.resetsAt - now) })}</span>}
                      <span className="use-meter-val" data-tone={wTone}>{t('use.leftPct', { pct: remaining })}</span>
                    </span>
                  </div>
                  <span className="use-meter-track" data-tone={wTone} role="meter" aria-valuenow={remaining} aria-valuemin={0} aria-valuemax={100}
                    aria-label={`${PROVIDER_NAMES[p.id]} ${windowLabel(t, w)}`} title={pace === null ? undefined : t('use.paceHint', { pct: pace })}>
                    <span className="use-meter-fill" style={{ width: `${remaining}%` }} />
                    {pace !== null && <span className="use-meter-pace" style={{ left: `clamp(2px, ${pace}%, calc(100% - 2px))` }} aria-hidden="true" />}
                  </span>
                  {outMs !== null && <p className="use-meter-deplete">{t('use.runsOut', { left: left(outMs) })}</p>}
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

function Overview({ r, metric, days, now, hidden }: { r: UsageReport; metric: Exclude<UsageMetric, 'limits'>; days: number; now: number; hidden: ReadonlySet<ProviderId> }) {
  const t = useT()
  const hourly = days === 1
  const byProvider = (r.byProvider ?? []).filter((p) => !hidden.has(p.provider))
  const byPeriod = (r.byPeriod ?? []).filter((p) => !hidden.has(p.provider))
  const sum = byProvider.reduce((a, p) => ({ input: a.input + p.input, output: a.output + p.output, cacheRead: a.cacheRead + p.cacheRead,
    cacheWrite: a.cacheWrite + p.cacheWrite, costUsd: a.costUsd + p.costUsd, sessions: a.sessions + p.sessions, unknown: a.unknown + p.unknownCost }),
  { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, sessions: 0, unknown: 0 })
  const total = totalTokens(sum)
  if (total === 0 && sum.costUsd === 0)
    return <EmptyState icon={<ChartIcon size={18} />} title={t('use.none')} variant="no-results" className="use-empty-card" action={<a className="btn" href="#/">{t('empty.newChat')}</a>} />
  const fmt = metric === 'cost' ? money : tokens
  const active = rankProvidersByMetric(providersWithUsage(byProvider), byProvider, metric)
  const periods = enumeratePeriods(days, now)
  const columns = buildPeriodColumns(periods, byPeriod, metric)
  const helper = helperSpend(r.helper)
  const peak = Math.max(...columns.map((c) => c.total), 0)
  const periodLabel = (k: string) => {
    const [y, m, d, h] = k.split(/[-T]/).map(Number)
    const date = new Date(y!, m! - 1, d!, h ?? 0)
    return hourly ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' })
  }
  const types = [
    { label: t('use.in'), value: sum.input, color: 'color-mix(in oklab, var(--accent) 60%, var(--bg-app))' },
    { label: t('use.cacheRead'), value: sum.cacheRead, color: 'color-mix(in oklab, var(--accent) 30%, var(--bg-app))' },
    { label: t('use.cacheWrite'), value: sum.cacheWrite, color: 'color-mix(in oklab, var(--accent) 78%, var(--bg-app))' },
    { label: t('use.out'), value: sum.output, color: 'var(--accent)' },
  ].filter((x) => x.value > 0)
  const rows = [...periods].reverse().flatMap((period) => {
    const mine = byPeriod.filter((x) => x.period === period)
    return mine.length ? [{ period, mine }] : []
  })

  return (
    <div className="use-overview">
      <section className="use-hero">
        <div className="use-hero-side">
          <div className="use-hero-total">
            <strong>{fmt(metric === 'cost' ? sum.costUsd : total)}</strong>
            <span className="muted">
              {t('use.sessions', { n: hidden.size ? sum.sessions : (r.sessions ?? sum.sessions) })}{metric === 'cost' && ` · ${t('use.apiEstimate')}`}
              {metric === 'cost' && sum.unknown > 0 && <span title={t('use.unknownCost')}> +?</span>}
            </span>
          </div>
          {active.map((p) => {
            const x = byProvider.find((e) => e.provider === p)!
            const share = metric === 'cost' ? (sum.costUsd > 0 ? x.costUsd / sum.costUsd : 0) : totalTokens(x) / total
            return (
              <div key={p} className="use-prov" data-provider={p}>
                <div className="use-prov-top">
                  <span className="use-prov-name">
                    <span className="use-dot" style={{ background: COLOR(p) }} />
                    <ProviderMark provider={p} size={14} />{PROVIDER_NAMES[p]}
                    <span className="muted use-prov-sessions">{t('use.sessions', { n: x.sessions })}</span>
                  </span>
                  <span className="use-num use-prov-val">{metric === 'cost' ? money(x.costUsd) : tokens(totalTokens(x))}</span>
                </div>
                <span className="muted use-prov-share">
                  {metric === 'cost' ? t('use.shareCost', { pct: pct(share), tok: tokens(totalTokens(x)) }) : t('use.shareTokens', { pct: pct(share), cost: money(x.costUsd) })}
                </span>
              </div>
            )
          })}
        </div>
        <div className="card use-chart" data-testid="use-chart" role="img" aria-label={t('use.chartLabel')}>
          <div className="use-chart-head">
            <span className="use-chart-title">{t(hourly ? (metric === 'cost' ? 'use.hourlyCost' : 'use.hourlyTokens') : metric === 'cost' ? 'use.dailyCost' : 'use.dailyTokens')}</span>
            <span className="muted use-max">{fmt(peak)}</span>
          </div>
          <div className="use-bars">
            {columns.map((c) => (
              <div key={c.period} className="use-bar"
                title={[periodLabel(c.period), ...c.bands.filter((b) => b.value > 0).map((b) => `${PROVIDER_NAMES[b.provider]} ${fmt(b.value)}`)].join(' · ')}>
                {c.bands.filter((b) => b.value > 0).map((b) => (
                  <div key={b.provider} className="use-bar-seg" style={{ height: `${(b.value / (peak || 1)) * 100}%`, background: COLOR(b.provider) }} />
                ))}
              </div>
            ))}
          </div>
          <div className="use-axis muted"><span>{periodLabel(periods[0]!)}</span><span>{periodLabel(periods.at(-1)!)}</span></div>
        </div>
      </section>

      <section>
        <h3 className="group-title">{t('use.totals')}</h3>
        <dl className="card use-totals">
          <div><dt className="muted">{t('use.processed')}</dt><dd>{tokens(total)}</dd></div>
          <div><dt className="muted">{t('use.cachedIn')}</dt><dd>{tokens(sum.cacheRead)}</dd></div>
          <div><dt className="muted">{t('use.uncachedIn')}</dt><dd>{tokens(sum.input)}</dd></div>
          <div><dt className="muted">{t('use.out')}</dt><dd>{tokens(sum.output)}</dd></div>
        </dl>
        {helper && (
          <p className="muted use-helper" data-testid="use-helper" title={helper.kinds.map((k) => `${t(`use.helper.${k.kind}`)}: ${k.calls}`).join(' · ')}>
            {t('use.helper', { n: helper.calls, tok: tokens(helper.tokens) })}{helper.costUsd > 0 && ` · ${money(helper.costUsd)}`}
          </p>
        )}
      </section>

      {types.length > 0 && (
        <section className="use-share">
          <h3 className="group-title">{t('use.byType')}</h3>
          <div className="use-share-bar" role="img" aria-label={types.map((x) => `${x.label} ${tokens(x.value)}`).join(', ')}>
            {types.map((x) => <span key={x.label} style={{ flex: `${x.value} 1 0`, background: x.color }} title={`${x.label} · ${tokens(x.value)} · ${pct(x.value / total)}`} />)}
          </div>
          <div className="use-legend">
            {types.map((x) => (
              <span key={x.label} className="use-legend-item"><span className="use-dot" style={{ background: x.color }} />{x.label} <strong className="use-num">{tokens(x.value)}</strong></span>
            ))}
          </div>
        </section>
      )}

      <section data-testid="use-breakdown">
        <h3 className="group-title">{t('use.breakdown')}</h3>
        <div className="card use-table-wrap">
          <table className="use-table">
            <thead>
              <tr>
                <th>{t(hourly ? 'use.hour' : 'use.day')}</th>
                {active.map((p) => <th key={p}>{PROVIDER_NAMES[p]}</th>)}
                <th>{t('use.total')}</th>
                <th>{t('use.tokens')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ period, mine }) => (
                <tr key={period}>
                  <td>{periodLabel(period)}</td>
                  {active.map((p) => <td key={p} className="muted">{money(mine.find((x) => x.provider === p)?.costUsd ?? 0)}</td>)}
                  <td>{money(mine.reduce((a, x) => a + x.costUsd, 0))}</td>
                  <td className="muted">{tokens(mine.reduce((a, x) => a + totalTokens(x), 0))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
