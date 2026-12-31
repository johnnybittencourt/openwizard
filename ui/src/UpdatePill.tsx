// The update notice: one line of its own above the sidebar's bottom row, only while there is something to update. It
// opens "Atualizar tudo" (app + provider CLIs + servers in one run) and shows release notes on hover.
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { BRAND } from '../../shared/brand.js'
import { parseReleaseNotes, releaseUrl } from '../../shared/releaseNotes.js'
import { external } from './GitChip.js'
import { useT } from './i18n.js'
import { CheckIcon, CircleArrowUpIcon, ExternalLinkIcon } from './icons.js'
import type { DesktopUpdate } from './prefs.js'
import { toast, useEngineState } from './store.js'
import { UpdateEverythingDialog } from './UpdateEverythingDialog.js'
import './update.css'

const fmtVersion = (version: string): string => (version ? (version.startsWith('v') ? version : `v${version}`) : '')

// The updater replays only a found update: the rest is kept here for whoever mounts later (the foot of the Settings menu).
let lastSeen: DesktopUpdate | null = null
/** The desktop app's update, live (null until the updater says something; always null in a browser). */
export function useAppUpdate(): DesktopUpdate | null {
  const [u, setU] = useState(lastSeen)
  useEffect(() => {
    const off = window.desktop?.onUpdate?.((x) => setU((prev) => (lastSeen = x.state === 'error' && prev?.state === 'downloaded' ? prev : x)))
    return () => {
      off?.()
    }
  }, [])
  return u
}

export function UpdatePill() {
  const t = useT()
  const providers = useEngineState()?.providers ?? []
  const seen = useAppUpdate()
  const u: DesktopUpdate = !seen || seen.state === 'error' ? { state: 'idle' } : seen
  const [checking, setChecking] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const latest = useRef(u)
  latest.current = u

  const behindProviders = providers.filter((p) => p.found && p.latest)
  const runningProviders = providers.filter((p) => p.update?.status === 'running')

  const version = 'version' in u ? u.version : ''
  const vTag = fmtVersion(version)
  const notes = 'notes' in u ? parseReleaseNotes(u.notes) : { items: [], omitted: 0 }
  const appHasUpdate = u.state === 'available' || u.state === 'downloading' || u.state === 'downloaded'
  const updateCount = (appHasUpdate ? 1 : 0) + behindProviders.length
  const isDownloading = u.state === 'downloading'
  const isRunningProviders = runningProviders.length > 0
  const isReady = u.state === 'downloaded'
  const isChecking = checking || u.state === 'checking'
  const hasUpdates = updateCount > 0 || isRunningProviders

  if (!hasUpdates && !dialogOpen) return null

  const checkApp = async () => {
    if (!window.desktop?.checkUpdate || checking) return
    setChecking(true)
    const r = await window.desktop.checkUpdate().catch(() => ({ checked: false }))
    setChecking(false)
    if (!r.checked) toast({ text: t('upd.checkFailed') })
    else if (latest.current.state === 'refused') toast({ text: t(`upd.refused.${latest.current.reason}`, { version: latest.current.version }) })
    else if (latest.current.state === 'idle' || latest.current.state === 'checking') {
      toast({ text: t('upd.upToDate') })
    }
  }

  const label =
    isDownloading ? t('upd.downloading', { version, pct: u.percent })
    : isRunningProviders ? t('upd.all.running')
    : isReady ? t('upd.ready', { version })
    : updateCount > 0 ? t(appHasUpdate ? 'upd.all.summary' : 'upd.all.summaryAi', { n: updateCount })
    : isChecking ? t('upd.checking')
    : t('upd.all.title')

  const url = version ? releaseUrl(BRAND.releases) : null
  const subtitle =
    'releasedAt' in u && u.releasedAt && !Number.isNaN(Date.parse(u.releasedAt))
      ? `${vTag} · ${new Date(u.releasedAt).toLocaleDateString()}`
      : undefined
  const showNotes = appHasUpdate && (notes.items.length > 0 || !!url) && !dialogOpen

  const action = isReady ? t('upd.app.restart') : isDownloading || isRunningProviders ? null : t('upd.prov.run')

  const state =
    isReady ? 'ready'
    : isDownloading || isRunningProviders ? 'running'
    : hasUpdates ? 'available'
    : isChecking ? 'checking'
    : 'idle'

  return (
    <>
      {hasUpdates && (
        <span
          className="updn side-upd"
          data-state={state}
          data-testid="update-pill-wrap"
        >
          <button
            type="button"
            className="side-upd-btn"
            data-testid="update-pill"
            aria-label={label}
            aria-busy={isChecking || isDownloading || isRunningProviders || undefined}
            title={showNotes ? undefined : label}
            onClick={() => setDialogOpen(true)}
          >
            {isDownloading ? (
              <span
                className="updn-ring updn-pct"
                style={{ '--pct': `${Math.max(0, Math.min(100, Math.round(u.percent)))}%`, width: 15, height: 15 } as CSSProperties}
                aria-hidden="true"
              />
            ) : isChecking || isRunningProviders ? (
              <span className="updn-ring updn-spin" style={{ width: 15, height: 15 }} aria-hidden="true" />
            ) : isReady ? (
              <CheckIcon size={15} />
            ) : (
              <CircleArrowUpIcon size={16} />
            )}
            <span className="side-upd-text">{isReady ? t('update.ready', { version }) : label}</span>
            {action && <b>{action}</b>}
          </button>

          {showNotes && (
            <div className="updn-notes" role="tooltip" data-testid="update-notes">
              <p className="updn-notes-title">{label}</p>
              {subtitle && <p className="updn-notes-sub">{subtitle}</p>}
              {notes.items.length > 0 && (
                <>
                  <h3 className="updn-notes-head">{t('upd.notes')}</h3>
                  <ul>{notes.items.map((item, i) => <li key={i}>{item}</li>)}</ul>
                </>
              )}
              {url && (
                <a
                  className="updn-notes-link"
                  href={url}
                  onClick={(e) => {
                    e.preventDefault()
                    external(url)
                  }}
                >
                  {notes.omitted > 0 ? t('upd.more', { n: notes.omitted }) : t('upd.viewRelease')}
                  <ExternalLinkIcon size={11} />
                </a>
              )}
            </div>
          )}
        </span>
      )}

      <UpdateEverythingDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        desktopUpdate={u}
        checkingApp={checking}
        onCheckApp={checkApp}
      />
    </>
  )
}
