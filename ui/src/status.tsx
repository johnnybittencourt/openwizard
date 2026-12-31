// E1 status UI: untested-version and recovery bands, rest lines with "Back now", and the providers list.
import { clockStyle } from '../../shared/chat/rows.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Pop } from './App.js'
import { CheckIcon, MoonIcon, ProviderMark } from './icons.js'
import type { Key, Vars } from '../../shared/i18n/index.js'
import { ptBR } from '../../shared/i18n/pt-BR.js'
import { liveWindows, urgent, weekly } from '../../shared/usage.js'
import { USAGE_PROBE_PROVIDERS, type ProviderId, type ProviderStatus, type LimitWindow } from '../../shared/views.js'
import { command, postJson, useNeedsToken } from './engine.js'
import { useT } from './i18n.js'
import { usePrefs, type AwakeMode, type AwakeState } from './prefs.js'
import { PROVIDER_NAMES, reconnect, refreshState, useEngineState, useStore } from './store.js'
import './usage-pop.css'

export { PROVIDER_NAMES }
/** The error.<code> text for a refusal or HTTP code; the fallback when there is none. */
export const errorKey = (code: string): Key => (`error.${code}` in ptBR ? `error.${code}` : 'error.fallback') as Key
export const name = (p: unknown): string => PROVIDER_NAMES[p as ProviderId] ?? String(p)
/** A folder as people read it: a Windows drive in upper case and forward slashes, as the panel shows it.
 *  (Projects made before E3 keep a lower-cased folder on Windows: only the drive is put back.) */
export const showPath = (p: string): string => (/^[a-z]:[\\/]/i.test(p) ? p[0]!.toUpperCase() + p.slice(1).replace(/\\/g, '/') : p)
type T = (k: Key, v?: Vars) => string

/** "15:00" today, "26 nov., 14:25" on another day, in the app language. */
export function useTime(): (ms: number) => string {
  const { lang } = usePrefs()
  return (ms) => {
    const d = new Date(ms)
    const today = d.toDateString() === new Date().toDateString()
    return d.toLocaleString(lang, { ...(today ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), hour12: clockStyle.hour12 })
  }
}

/** "38m", "2h 48m", "6d 17h": time until a reset. */
export const left = (ms: number): string => {
  const m = Math.max(0, Math.ceil(ms / 60_000))
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), r = m % 60
  return d ? `${d}d ${h}h` : h ? `${h}h ${r}m` : `${r}m`
}

/** The footer: per provider, the fullest plan window the provider last reported ("28% 38m"); all windows in the tooltip.
 *  A 1-minute tick keeps the countdown honest; nothing else repaints. */
const AWAKE_MODES: readonly AwakeMode[] = ['work', 'always', 'off']

/** Footer, right: desktop keep-awake ("Não dormir") chip and popover. Shown only when the desktop bridge exposes it. */
function AwakeChip() {
  const t = useT()
  const api = window.desktop?.awake
  const [awake, setAwake] = useState<AwakeState>({ mode: 'work', wanted: false, active: false, screen: false })
  useEffect(() => {
    if (!api) return
    let alive = true
    const off = api.on((next) => {
      if (alive && next) setAwake(next)
    })
    void api.get().then((cur) => {
      if (alive && cur) setAwake(cur)
    }).catch(() => {})
    return () => {
      alive = false
      off()
    }
  }, [api])
  if (!api) return null
  const modeLabel = t(`awake.mode.${awake.mode}`)
  const refused = awake.wanted && !awake.active
  const now = t(refused ? 'awake.now.refused' : awake.active ? (awake.screen ? 'awake.now.screen' : 'awake.now.active') : awake.mode === 'off' ? 'awake.now.off' : 'awake.now.idle')
  const title = t('awake.chipTitle', { mode: modeLabel, state: now })
  return (
    <Pop
      className={awake.active ? 'awake-chip awake-on' : 'awake-chip'}
      popClassName="footer-pop"
      testid="awake"
      label={title}
      title={title}
      up
      width={268}
      button={<><MoonIcon size={12} />{(awake.active || refused) && <span className="awake-dot" data-refused={refused || undefined} aria-hidden="true" />}<span>{modeLabel}</span></>}
    >
      {(close) => (
        <div className="menu awake-menu" role="menu" aria-label={t('awake.title')}>
          <p className="awake-now" role="status" data-testid="awake-now">{now}</p>
          {AWAKE_MODES.map((m) => (
            <button
              key={m}
              type="button"
              className="menu-item awake-item"
              role="menuitemradio"
              aria-checked={awake.mode === m}
              data-testid={`awake-${m}`}
              onClick={() => (api.set(m), close())}
            >
              <span className="awake-item-text">
                <span className="awake-item-label">{t(`awake.mode.${m}`)}</span>
                <span className="awake-item-desc">{t(`awake.desc.${m}`)}</span>
              </span>
              <span className="menu-check" aria-hidden="true">
                {awake.mode === m && <CheckIcon size={14} />}
              </span>
            </button>
          ))}
          <p className="awake-foot">{t(awake.screen ? 'awake.lidNoteWin' : 'awake.lidNote')}</p>
        </div>
      )}
    </Pop>
  )
}

/** Reads every AI's plan numbers now; they show as each one answers. */
export function useReadUsage(): [boolean, () => Promise<void>] {
  const [reading, setReading] = useState(false)
  return [reading, async () => {
    setReading(true)
    await postJson('/api/providers/refresh', { usage: true })
    await refreshState()
    setReading(false)
  }]
}

const FIRST_PROBE_GRACE_MS = 22_000
const FOOTER_ITEM_EST_PX = 92
const FOOTER_MORE_PX = 36

/** "Semana", "Sessão (5 h)", with the plan's own name for it when it has one ("Semana · opus"). */
export const windowLabel = (t: T, w: LimitWindow): string => t(w.mins > 10_080 ? 'usage.month' : w.mins >= 1440 ? 'usage.week' : 'usage.session') + (w.label ? ` · ${w.label}` : '')

/** Until the CLIs are looked for, the ones with a saved reading: the bar is not empty when the app opens. */
export const shownInBar = (p: ProviderStatus): boolean => (p.found || !!(p.checking && p.limits?.length)) && p.enabled !== false && p.id !== 'openai'

type Row = {
  key: string
  provider: ProviderId
  accountId: string | null
  label: string
  initial: string | null
  ws: LimitWindow[]
  limitsAt?: number
  pending: boolean
}

const initialOf = (s: string | null | undefined): string => {
  const ch = (s ?? '').trim().charAt(0)
  return ch ? ch.toUpperCase() : '•'
}

/** Footer: compact per-provider/account usage (icon + mini bar + session % + muted weekly %); full detail in hover tooltip and popover. */
export function UsageBar() {
  const t = useT()
  const time = useTime()
  const s = useEngineState()
  const [now, setNow] = useState(Date.now)
  const [probing, setProbing] = useState(true)
  const barRef = useRef<HTMLElement | null>(null)
  const rightRef = useRef<HTMLSpanElement | null>(null)
  const [maxVisible, setMaxVisible] = useState<number>(Infinity)
  const openedPop = useCallback((open: boolean) => { if (open) setNow(Date.now()) }, []) // "updated N min ago" as of now

  useEffect(() => {
    const grace = setTimeout(() => setProbing(false), FIRST_PROBE_GRACE_MS)
    return () => clearTimeout(grace)
  }, [])

  const hasCountdown =
    (s?.providers ?? []).some((p) => shownInBar(p) && (p.limits ?? []).some((w) => w.resetsAt !== null && w.resetsAt > now)) ||
    (s?.accounts ?? []).some((a) => a.enabled !== false && (a.limits ?? []).some((w) => w.resetsAt !== null && w.resetsAt > now))

  useEffect(() => {
    if (!hasCountdown) return
    let id: ReturnType<typeof setInterval> | null = null
    const start = () => {
      if (id !== null || document.visibilityState !== 'visible') return
      setNow(Date.now())
      id = setInterval(() => setNow(Date.now()), 60_000)
    }
    const stop = () => {
      if (id === null) return
      clearInterval(id)
      id = null
    }
    const onVis = () => {
      if (document.visibilityState === 'visible') start()
      else stop()
    }
    start()
    addEventListener('focus', onVis)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      stop()
      removeEventListener('focus', onVis)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [hasCountdown])

  useEffect(() => {
    const bar = barRef.current
    if (!bar || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const rightW = rightRef.current?.getBoundingClientRect().width ?? 0
      const avail = Math.max(0, bar.clientWidth - rightW - 32)
      const next = Math.max(1, Math.floor((avail - FOOTER_MORE_PX) / FOOTER_ITEM_EST_PX))
      setMaxVisible(next)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(bar)
    return () => ro.disconnect()
  }, [])

  const providers = (s?.providers ?? []).filter(shownInBar)
  const accounts = (s?.accounts ?? []).filter((a) => a.enabled !== false && a.login !== 'no')

  const rawRows: Omit<Row, 'initial'>[] = []
  for (const p of providers) {
    const pPending = probing && !p.limitsProbed && USAGE_PROBE_PROVIDERS.includes(p.id) && p.login !== 'no'
    const pWs = liveWindows(p.limits, now)
    const pExtras = accounts.filter((a) => a.provider === p.id)
    const pName = name(p.id)
    const defaultLabel = pExtras.length > 0 ? `${pName} · ${p.label || t('acc.default')}` : pName
    rawRows.push({
      key: `${p.id}:default`,
      provider: p.id,
      accountId: null,
      label: defaultLabel,
      ws: pWs,
      limitsAt: p.limitsAt,
      pending: pPending,
    })
    for (const a of pExtras) {
      rawRows.push({
        key: `${p.id}:${a.id}`,
        provider: p.id,
        accountId: a.id,
        label: `${pName} · ${a.label}`,
        ws: liveWindows(a.limits, now),
        limitsAt: a.limitsAt,
        pending: false,
      })
    }
  }

  const shownRaw = rawRows.filter((r) => r.ws.length > 0 || r.pending)
  const countByProvider = new Map<ProviderId, number>()
  for (const r of shownRaw) countByProvider.set(r.provider, (countByProvider.get(r.provider) ?? 0) + 1)

  const defaultInitial = (pId: ProviderId): string => {
    const p = providers.find((x) => x.id === pId)
    return initialOf(p?.label || p?.email || t('acc.default'))
  }
  const accountInitial = (accId: string): string => {
    const a = accounts.find((x) => x.id === accId)
    return initialOf(a?.label || a?.email)
  }

  const attachInitial = (r: Omit<Row, 'initial'>): Row => ({
    ...r,
    initial: (countByProvider.get(r.provider) ?? 0) > 1
      ? (r.accountId ? accountInitial(r.accountId) : defaultInitial(r.provider))
      : null,
  })

  const rows: Row[] = rawRows.map(attachInitial)
  const shown: Row[] = shownRaw.map(attachInitial)
  const visible = shown.length > maxVisible ? shown.slice(0, maxVisible) : shown
  const overflow = shown.length - visible.length

  const itemTooltip = (r: Row): string => {
    if (!r.ws.length) return r.label
    const lines = r.ws.map((w) => {
      const reset = w.resetsAt !== null ? ` · ${t('usage.resetsIn', { left: left(w.resetsAt - now) })} (${time(w.resetsAt)})` : ''
      return `${windowLabel(t, w)}: ${w.usedPercent}%${reset}`
    })
    return `${r.label}\n${lines.join('\n')}`
  }

  return (
    <footer className="usage-bar" data-testid="usage-bar" ref={barRef}>
      {shown.length > 0 && (
        <Pop className="usage-trigger" testid="usage-pop" label={t('usage.list')} title={t('usage.list')} up align="left" width={280} popClassName="usage-pop-wrap footer-pop" onOpenChange={openedPop}
          button={<>
            {visible.map((r) => {
              const main = urgent(r.ws)
              const wk = weekly(r.ws)
              return main ? (
                <span key={r.key} className="usage-item" data-testid="usage-item" data-provider={r.provider} data-warn={r.ws.some((w) => w.usedPercent >= 80) || undefined} title={itemTooltip(r)}>
                  <span className="usage-icon">
                    <ProviderMark provider={r.provider} size={12} />
                    {r.initial && <span className="usage-initial" aria-hidden="true">{r.initial}</span>}
                  </span>
                  <span className="usage-mini" aria-hidden="true"><i style={{ width: `${main.usedPercent}%` }} /></span>
                  <span className="usage-session">{main.usedPercent}%</span>
                  {wk && wk !== main && <span className="usage-wk">{wk.usedPercent}%</span>}
                </span>
              ) : (
                <span key={r.key} className="usage-item usage-pending" data-testid="usage-item" data-provider={r.provider} title={r.label}>
                  <span className="usage-icon">
                    <ProviderMark provider={r.provider} size={12} />
                    {r.initial && <span className="usage-initial" aria-hidden="true">{r.initial}</span>}
                  </span>
                  <span className="usage-left">–</span>
                </span>
              )
            })}
            {overflow > 0 && <span className="usage-more" data-testid="usage-more">+{overflow}</span>}
          </>}>
          {(close) => <UsagePop rows={rows} now={now} close={close} />}
        </Pop>
      )}
      <span className="usage-right" ref={rightRef}>
        <AwakeChip />
      </span>
    </footer>
  )
}

/** One row per AI/account (its urgent window). Hovering (or focusing, or clicking) a row expands its windows inline below,
 *  staying anchored above the footer and never overlapping the composer. */
function UsagePop({ rows, now }: { rows: Row[]; now: number; close(): void }) {
  const t = useT()
  const time = useTime()
  const [open, setOpen] = useState<string | null>(null)
  const [reading, read] = useReadUsage()
  const sorted = [...rows].sort((a, b) => Number(!!b.ws.length) - Number(!!a.ws.length))
  const side = open ? rows.find((r) => r.key === open) : undefined
  return (
    <div className="usage-pop" role="group" aria-label={t('usage.list')} data-testid="usage-popover" onPointerLeave={() => setOpen(null)}>
      <ul className="usage-rows" data-testid="usage-rows">
        {sorted.map((r) => {
          const main = urgent(r.ws)
          return (
            <li key={r.key}>
              <button type="button" className="usage-row" data-testid="usage-row" data-warn={(main?.usedPercent ?? 0) >= 80 || undefined}
                aria-expanded={open === r.key} onPointerEnter={main ? () => setOpen(r.key) : undefined} onFocus={main ? () => setOpen(r.key) : undefined} onClick={main ? () => setOpen(r.key) : undefined}>
                <span className="usage-row-top">
                  <span className="usage-icon">
                    <ProviderMark provider={r.provider} size={14} />
                    {r.initial && <span className="usage-initial" aria-hidden="true">{r.initial}</span>}
                  </span>
                  <span className="usage-row-name">{r.label}</span>
                  {main ? (
                    <span className="usage-pct">{t('usage.usedPct', { pct: main.usedPercent })}</span>
                  ) : <span className="usage-left">{t('usage.noReading')}</span>}
                </span>
                {main && (
                  <span className="usage-row-bar">
                    <span className="usage-track" role="img" aria-label={`${windowLabel(t, main)}: ${main.usedPercent}%`}><i style={{ width: `${main.usedPercent}%` }} /></span>
                    {main.resetsAt !== null && <span className="usage-left">{t('usage.resetsIn', { left: left(main.resetsAt - now) })}</span>}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
      <button type="button" className="btn ghost usage-refresh" data-testid="usage-refresh" disabled={reading} aria-busy={reading} onClick={() => void read()}>
        {t(reading ? 'usage.reading' : 'use.refresh')}
      </button>
      {open && side && (
        <div className="usage-side" role="group" aria-label={t('usage.windows', { name: side.label })} data-testid="usage-side">
          <p className="usage-side-title">{t('usage.windows', { name: side.label })}</p>
          {side.ws.map((w) => (
            <div key={`${w.mins}:${w.label ?? ''}`} className="usage-win" data-warn={w.usedPercent >= 80 || undefined}>
              <span className="usage-win-top"><span>{windowLabel(t, w)}</span><span className="usage-pct">{t('usage.usedPct', { pct: w.usedPercent })}</span></span>
              <span className="usage-track" role="img" aria-label={`${windowLabel(t, w)}: ${w.usedPercent}%`}><i style={{ width: `${w.usedPercent}%` }} /></span>
              {w.resetsAt !== null && <span className="usage-left">{t('usage.resetsIn', { left: left(w.resetsAt - now) })} · {time(w.resetsAt)}</span>}
            </div>
          ))}
          {side.limitsAt !== undefined && (
            <p className="usage-left usage-side-foot">{(() => {
              const n = Math.floor((now - side.limitsAt) / 60_000)
              return n < 1 ? t('usage.updatedNow') : t('usage.updated', { n })
            })()}</p>
          )}
        </div>
      )}
    </div>
  )
}

const LOST = 'openwizard.lostSeen:'
const seenLost = (k: string): string | null => {
  try { return localStorage.getItem(LOST + k) } catch { return null }
}
const closeLost = (item: string, runId: string): void => {
  if (item.startsWith('lost-')) try { localStorage.setItem(LOST + item.slice(5), runId) } catch { /* closed for this visit only */ }
}

/** Calm bands over the conversation: a CLI version the app was not tested with, and what the last restart cut. */
export function Bands({ showRecovered = true }: { showRecovered?: boolean } = {}) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const needsToken = useNeedsToken()
  const [closed, setClosed] = useState<string[]>([])
  if (needsToken) return <div className="bands"><div className="band" role="alert" data-testid="band-token">{t('error.401')}</div></div>
  if (!s) return null
  // Untested CLI versions are not a band: the providers page says it.
  const items: [string, string][] = []
  const r = showRecovered ? s.engine.recovered : null
  if (r && (r.cut || r.uncertain))
    items.push(['recovered', [r.cut && t('notice.recovered', { n: r.cut }), r.continued && t('notice.recoveredContinued', { n: r.continued }),
      r.uncertain && t('notice.recoveredUncertain', { n: r.uncertain })].filter(Boolean).join(' ')])
  if (s.engine.replaced) {
    const at = s.engine.replaced.from
    items.push(['replaced', at === null ? t('notice.dbLost') : t('notice.dbReplaced', { date: new Date(at).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }) })])
  }
  // Told once: closed, it does not come back with a reload.
  for (const k of s.engine.lost ?? []) if (seenLost(k) !== s.engine.runId) items.push([`lost-${k}`, t(`notice.lost.${k}`)])
  const open = items.filter(([k]) => !closed.includes(k))
  if (!open.length) return null
  return (
    <div className="bands">
      {open.map(([k, text]) => (
        <div key={k} className="band" role="status" data-testid={`band-${k}`}>
          <span>{text}</span>
          <button className="icon-btn" type="button" aria-label={t('common.close')} title={t('common.close')} onClick={() => (closeLost(k, s.engine.runId), setClosed([...closed, k]))}>
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

const REFUSED = 'openwizard.updateRefused' // the version whose refusal the person closed
/** Desktop only: an update the shell downloaded, with a restart the user chooses; or one it refused, told once per version (it is
 *  refused again at every check, a few hours apart). */
export function UpdateBand() {
  const t = useT()
  const [version, setVersion] = useState<string | null>(null)
  const [closed, setClosed] = useState(false)
  const [manual, setManual] = useState(false)
  const [refused, setRefused] = useState<{ version: string; text: string } | null>(null)
  useEffect(() => window.desktop?.onUpdate?.((u) => {
    if (u.state === 'downloaded') (setVersion(u.version), setManual(!!u.manual), setRefused(null), setClosed(false))
    else if (u.state === 'refused' && localStorage.getItem(REFUSED) !== u.version)
      (setRefused({ version: u.version, text: t(`upd.refused.${u.reason}`, { version: u.version }) }), setClosed(false))
  }), [t])
  if (closed || !(version || refused)) return null
  if (refused)
    return (
      <div className="bands">
        <div className="band" role="alert" data-testid="update-refused">
          <span>{refused.text}</span>
          <button className="icon-btn" type="button" aria-label={t('common.close')} title={t('common.close')} onClick={() => (localStorage.setItem(REFUSED, refused.version), setClosed(true))}>
            ×
          </button>
        </div>
      </div>
    )
  return (
    <div className="bands">
      <div className="band" role="status" data-testid="update-band">
        <span>{t('update.ready', { version: version! })}</span>
        <button className="btn band-btn" type="button" onClick={() => window.desktop?.installUpdate?.()}>{t(manual ? 'update.download' : 'update.restart')}</button>
        <button className="icon-btn" type="button" aria-label={t('common.close')} title={t('common.close')} onClick={() => setClosed(true)}>
          ×
        </button>
      </div>
    </div>
  )
}

/** The conversation agent's CLI is not logged in or not installed. */
export function ProviderBand({ provider }: { provider: ProviderId | null }) {
  const t = useT()
  const p = useEngineState()?.providers.find((x) => x.id === provider)
  if (!p || p.checking || (p.status !== 'needs_login' && p.status !== 'missing')) return null
  return (
    <div className="bands">
      <div className="band" role="status" data-testid="provider-band">
        <span>{t(p.status === 'missing' ? 'band.missing' : 'band.needsLogin', { provider: name(p.id) })}</span>
        <a className="btn band-btn" href="#/configuracoes/provedores">{t('band.seeProviders')}</a>
      </div>
    </div>
  )
}

/** The event stream is down for more than 3 s. */
export function OfflineBand() {
  const t = useT()
  const guest = !!useEngineState()?.caller?.guest
  if (!useStore((app) => app.offline)) return null
  return (
    <div className="bands">
      <div className="band" role="alert" data-testid="offline-band">
        <span>{t(guest ? 'share.ownerAway' : 'error.offline')}</span>
        <button className="btn band-btn" type="button" onClick={reconnect}>{t('common.retry')}</button>
      </div>
    </div>
  )
}

/** Each CLI's official sign-in, typed by the person in their own terminal. */
export const LOGIN_CMD: Partial<Record<ProviderId, string>> = { claude: 'claude auth login', codex: 'codex login', opencode: 'opencode auth login', gemini: 'gemini',
  cursor: 'cursor-agent login', copilot: 'copilot login', grok: 'grok login', kiro: 'kiro-cli login', antigravity: 'agy', qwen: 'qwen → /auth',
  goose: 'goose configure', auggie: 'auggie auth login', droid: 'droid → /login' }
