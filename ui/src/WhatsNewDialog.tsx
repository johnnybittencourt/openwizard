// "Novidades" dialog: shown once after the app restarts on a new version, using the release notes
// from the update feed the desktop updater already reads. No notes for this version -> no dialog.
import { useEffect, useState } from 'react'
import { BRAND } from '../../shared/brand.js'
import type { ImportStatus } from '../../shared/import.js'
import { embeddedReleaseNotes, parseReleaseNotes, releaseUrl } from '../../shared/releaseNotes.js'
import { getJson } from './engine.js'
import { external } from './GitChip.js'
import { useT } from './i18n.js'
import { ExternalLinkIcon, XIcon } from './icons.js'
import { ONBOARDING_DONE_EVENT } from './Onboarding.js'
import { openBrowserTab, openLinkInApp } from './panelStore.js'
import { usePrefs, type WhatsNewInfo } from './prefs.js'
import { useEngineState } from './store.js'
import './update.css'

const SEEN_KEY = `${BRAND.id}.whatsNew.seen`
const PENDING_KEY = `${BRAND.id}.whatsNew.pending`

const normVersion = (v: string): string => v.trim().replace(/^v/i, '')

/** Saves release notes before restarting into a downloaded update so the next launch can show them once. */
export function savePendingWhatsNew(info: WhatsNewInfo): void {
  if (!info.version || !info.notes.trim()) return
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(info))
  } catch {}
}

function readPendingLocal(): WhatsNewInfo | null {
  try {
    const raw = localStorage.getItem(PENDING_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as { version?: unknown }).version === 'string' &&
      typeof (parsed as { notes?: unknown }).notes === 'string'
    ) {
      const p = parsed as { version: string; notes: string; releasedAt?: unknown }
      return {
        version: p.version,
        notes: p.notes,
        ...(typeof p.releasedAt === 'string' ? { releasedAt: p.releasedAt } : {}),
      }
    }
  } catch {}
  return null
}

function readSeenVersion(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY)
  } catch {
    return null
  }
}

function writeSeenVersion(version: string): void {
  try {
    localStorage.setItem(SEEN_KEY, normVersion(version))
    localStorage.removeItem(PENDING_KEY)
  } catch {}
}

let dismissedThisSession = false

function isOnboardingPending(): boolean {
  try {
    return localStorage.getItem(`${BRAND.id}.onboarded`) !== '1'
  } catch {
    return false
  }
}

export function WhatsNewDialog() {
  const t = useT()
  const prefs = usePrefs()
  const state = useEngineState()
  const currentVersion = state?.engine.version ?? null
  const [entry, setEntry] = useState<{ version: string; items: string[]; omitted: number; releasedAt?: string } | null>(null)
  const [fresh, setFresh] = useState(false)
  const [readyAfterOnboarding, setReadyAfterOnboarding] = useState(() => !isOnboardingPending())

  useEffect(() => {
    if (readyAfterOnboarding) return
    const onDone = (e: Event) => {
      setFresh(e instanceof CustomEvent && e.detail?.fresh === true)
      setReadyAfterOnboarding(true)
    }
    addEventListener(ONBOARDING_DONE_EVENT, onDone)
    return () => {
      removeEventListener(ONBOARDING_DONE_EVENT, onDone)
    }
  }, [readyAfterOnboarding])

  useEffect(() => {
    if (!currentVersion || !readyAfterOnboarding || dismissedThisSession) return
    const cur = normVersion(currentVersion)
    if (!cur) return
    if (fresh) return writeSeenVersion(cur)
    const seen = readSeenVersion()
    if (seen === cur) return

    let cancelled = false
    const resolve = async () => {
      // Wait if a background import is still running so the dialog appears after import finishes.
      const imp = await getJson<ImportStatus>('/api/import/status').catch(() => null)
      if (cancelled) return
      if (imp?.body?.phase === 'running') {
        setTimeout(() => {
          if (!cancelled) void resolve()
        }, 600)
        return
      }
      const fromDesktop = (await window.desktop?.whatsNew?.().catch(() => null)) ?? null
      const pending = fromDesktop ?? readPendingLocal()
      const candidate =
        pending && normVersion(pending.version) === cur
          ? pending
          : embeddedReleaseNotes(cur, prefs.lang)
      if (cancelled) return
      if (!candidate || normVersion(candidate.version) !== cur) {
        writeSeenVersion(cur)
        return
      }
      const parsed = parseReleaseNotes(candidate.notes)
      if (parsed.items.length === 0) {
        writeSeenVersion(cur)
        window.desktop?.dismissWhatsNew?.()
        return
      }
      setEntry({
        version: cur,
        items: parsed.items,
        omitted: parsed.omitted,
        releasedAt: candidate.releasedAt,
      })
    }
    void resolve()
    return () => {
      cancelled = true
    }
  }, [currentVersion, readyAfterOnboarding, fresh, prefs.lang])

  useEffect(() => {
    if (!entry) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    }
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('keydown', onKey)
    }
  }, [entry])

  const close = () => {
    dismissedThisSession = true
    if (entry) writeSeenVersion(entry.version)
    else if (currentVersion) writeSeenVersion(currentVersion)
    window.desktop?.dismissWhatsNew?.()
    setEntry(null)
  }

  if (!entry) return null

  const vTag = `v${entry.version}`
  const url = releaseUrl(BRAND.releases, entry.version)
  const date =
    entry.releasedAt && !Number.isNaN(Date.parse(entry.releasedAt))
      ? new Date(entry.releasedAt).toLocaleDateString()
      : null

  return (
    <div
      className="updn-backdrop"
      data-testid="whats-new-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="whats-new-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="updn-modal updn-modal-sm">
        <header className="updn-modal-head">
          <div>
            <h2 id="whats-new-title" className="updn-modal-title">
              {t('upd.whatsNew.title', { version: vTag })}
            </h2>
            {date && <p className="updn-modal-sub">{date}</p>}
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('upd.all.close')}
            onClick={close}
          >
            <XIcon size={15} />
          </button>
        </header>
        <div className="updn-modal-body">
          <ul className="updn-whats-list">
            {entry.items.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
          <a
            className="updn-notes-link"
            href={url}
            onClick={(e) => {
              e.preventDefault()
              const firstConvId = state?.conversations.find((c) => !c.deleted && !c.archived)?.id
              const openedInApp = openLinkInApp(url) || (firstConvId ? openBrowserTab(firstConvId, url) : false)
              if (!openedInApp) external(url)
              close()
            }}
          >
            {entry.omitted > 0 ? t('upd.more', { n: entry.omitted }) : t('upd.viewRelease')}
            <ExternalLinkIcon size={11} />
          </a>
        </div>
        <footer className="updn-modal-foot">
          <button type="button" className="btn primary" data-testid="whats-new-close" onClick={close}>
            {t('upd.whatsNew.gotIt')}
          </button>
        </footer>
      </div>
    </div>
  )
}
