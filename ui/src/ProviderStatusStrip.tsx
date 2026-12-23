// Sidebar provider status strip: one circular ring per installed provider above the footer, plus a refresh button.
// Zero idle CPU: no polling timer, no continuous animation; updates ride the SSE state and on-demand refresh.
import { useState } from 'react'
import { liveWindows } from '../../shared/usage.js'
import type { ProviderStatus } from '../../shared/views.js'
import { useT } from './i18n.js'
import { ProviderMark, RefreshIcon } from './icons.js'
import { left, name, windowLabel } from './status.js'
import { refreshState, useEngineState } from './store.js'

const MAX_ICONS = 5
const RING_RADIUS = 9.5
const RING_LENGTH = 2 * Math.PI * RING_RADIUS

function providerTone(p: ProviderStatus, maxPercent: number | null, now: number): 'danger' | 'warn' | 'ok' {
  if (p.status === 'needs_login') return 'warn'
  if (p.rests.some((r) => r.until > now)) return 'warn'
  if (maxPercent !== null && maxPercent >= 95) return 'danger'
  if (maxPercent !== null && maxPercent >= 80) return 'warn'
  return 'ok'
}

export function ProviderStatusStrip({ onNavigate }: { onNavigate?(): void }) {
  const t = useT()
  const s = useEngineState()
  const [refreshing, setRefreshing] = useState(false)
  const now = Date.now()

  const providers = (s?.providers ?? []).filter((p) => p.found && p.enabled !== false && p.id !== 'openai')
  if (providers.length === 0) return null

  const shown = providers.slice(0, MAX_ICONS)
  const hidden = providers.length - shown.length

  const handleRefresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await refreshState()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <div className="provider-strip" data-testid="provider-strip" role="region" aria-label={t('side.providerStrip')}>
      <div className="provider-strip-list">
        {shown.map((p) => {
          const ws = liveWindows(p.limits, now)
          const maxPercent = ws.length > 0 ? Math.max(...ws.map((w) => w.usedPercent)) : null
          const pct = maxPercent === null ? 0 : Math.min(100, Math.max(0, maxPercent))
          const tone = providerTone(p, maxPercent, now)
          const displayName = name(p.id)
          const statusLine = p.status !== 'ok' ? t(`providers.${p.status}`) : null
          const windowLines = ws.map((w) =>
            `${windowLabel(t, w)}: ${w.usedPercent}%${w.resetsAt !== null ? ` · ${t('usage.resetsIn', { left: left(w.resetsAt - now) })}` : ''}`,
          )
          const tip = [
            displayName,
            statusLine,
            ...(windowLines.length > 0 ? windowLines : [t('side.noLimitData')]),
          ].filter(Boolean).join('\n')
          const href = p.status === 'needs_login' ? '#/configuracoes/provedores' : '#/uso'
          return (
            <a
              key={p.id}
              className="provider-strip-item"
              data-testid={`provider-strip-${p.id}`}
              data-tone={tone}
              href={href}
              aria-label={t('side.providerUsage', { name: displayName })}
              title={tip}
              onClick={onNavigate}
            >
              <span className="provider-ring">
                <svg viewBox="0 0 24 24" className="provider-ring-svg" aria-hidden="true">
                  <circle cx="12" cy="12" r={RING_RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.22} strokeWidth={1.8} />
                  {pct > 0 && (
                    <circle
                      cx="12"
                      cy="12"
                      r={RING_RADIUS}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.8}
                      strokeLinecap="round"
                      strokeDasharray={RING_LENGTH}
                      strokeDashoffset={RING_LENGTH * (1 - pct / 100)}
                    />
                  )}
                </svg>
                <ProviderMark provider={p.id} size={11} />
              </span>
            </a>
          )
        })}
        {hidden > 0 && (
          <a
            className="provider-strip-more"
            href="#/uso"
            aria-label={t('use.title')}
            title={t('use.title')}
            onClick={onNavigate}
          >
            +{hidden}
          </a>
        )}
      </div>
      <button
        type="button"
        className="icon-btn provider-strip-refresh"
        data-testid="provider-strip-refresh"
        aria-label={t('side.refreshProviders')}
        title={t('side.refreshProviders')}
        disabled={refreshing}
        onClick={() => void handleRefresh()}
      >
        <RefreshIcon size={13} />
      </button>
    </div>
  )
}
