// Discreet GitHub star prompt: observes cleanly finished turns, waits for an idle quiet window
// (never on first launch, never mid-task), checks star state once via `gh` when available, and hides permanently once starred.
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  canShowStarPrompt,
  isStarPromptEligible,
  isStarPromptTerminal,
  parseStarPromptState,
  quietWindowRemainingMs,
  recordCompletedTurn,
  recordNeverShow,
  recordPlainDismiss,
  recordSessionLaunch,
  recordStarred,
  STAR_QUIET_WINDOW_MS,
  STAR_REPO_URL,
  STAR_STORAGE_KEY,
  type StarPromptState,
} from '../../shared/starPrompt.js'
import { getJson, postJson } from './engine.js'
import { external } from './GitChip.js'
import { useT } from './i18n.js'
import { ExternalLinkIcon, StarIcon, XIcon } from './icons.js'
import { onTurnDone, toast, useEngineState } from './store.js'
import './starPrompt.css'

type StarMode = 'gh' | 'web' | 'web-fallback'
type StarCheckResponse = { status: 'starred' | 'unstarred' | 'unknown'; canStarDirect: boolean }

const MODIFIER_KEYS = new Set(['Alt', 'Control', 'Meta', 'Shift'])

let sessionRecorded = false

function readState(): StarPromptState {
  try {
    return parseStarPromptState(localStorage.getItem(STAR_STORAGE_KEY))
  } catch {
    return parseStarPromptState(null)
  }
}

function writeState(next: StarPromptState): void {
  try {
    localStorage.setItem(STAR_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // storage blocked: ignore
  }
}

function hasBlockingDialog(): boolean {
  return !!document.querySelector('dialog[open], [data-testid="onboarding"], [data-testid="whats-new-dialog"], [role="dialog"]')
}

function hasOpenPopover(): boolean {
  return !!document.querySelector(':popover-open')
}

export function StarPrompt({ modalOpen }: { modalOpen: boolean }) {
  const t = useT()
  const engineState = useEngineState()
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<StarMode>('web')

  const mountedRef = useRef(true)
  const pendingRef = useRef(false)
  const promptedThisSessionRef = useRef(false)
  const lastTypingAtRef = useRef(0)
  const timerRef = useRef<number | null>(null)

  const isGuest = !!engineState?.caller?.guest
  const hasActiveTurn = !!engineState?.conversations.some((c) => !!c.activeTurn)
  const hasPendingAttention = !!engineState?.conversations.some((c) => c.pendingAttention > 0)

  const liveRef = useRef({ modalOpen, isGuest, hasActiveTurn, hasPendingAttention })
  liveRef.current = { modalOpen, isGuest, hasActiveTurn, hasPendingAttention }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  // Count this launch once per page load (StrictMode-safe).
  useEffect(() => {
    if (sessionRecorded || isGuest) return
    sessionRecorded = true
    const current = readState()
    if (!isStarPromptTerminal(current)) {
      writeState(recordSessionLaunch(current))
    }
  }, [isGuest])

  const attemptShow = useCallback(() => {
    if (!pendingRef.current || promptedThisSessionRef.current) return
    const live = liveRef.current
    const now = Date.now()
    const current = readState()
    if (!isStarPromptEligible(current, now)) {
      pendingRef.current = false
      return
    }
    if (live.isGuest || live.modalOpen || live.hasActiveTurn || live.hasPendingAttention || hasBlockingDialog()) {
      return
    }
    const waitMs = quietWindowRemainingMs(lastTypingAtRef.current, now)
    if (waitMs > 0) {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        attemptShow()
      }, waitMs)
      return
    }
    if (
      !canShowStarPrompt(current, {
        now,
        promptedThisSession: promptedThisSessionRef.current,
        hasActiveTurn: live.hasActiveTurn,
        hasPendingAttention: live.hasPendingAttention,
        modalOpen: live.modalOpen,
        isGuest: live.isGuest,
        lastTypingAt: lastTypingAtRef.current,
      })
    ) {
      return
    }

    pendingRef.current = false
    promptedThisSessionRef.current = true

    void getJson<StarCheckResponse>('/api/github/star')
      .then((res) => {
        if (!mountedRef.current) return
        const status = res.body?.status ?? 'unknown'
        if (status === 'starred') {
          writeState(recordStarred(readState()))
          return
        }
        const latest = liveRef.current
        if (latest.isGuest || latest.modalOpen || latest.hasActiveTurn || latest.hasPendingAttention || hasBlockingDialog()) {
          return
        }
        setMode(status === 'unstarred' && res.body?.canStarDirect ? 'gh' : 'web')
        setVisible(true)
      })
      .catch(() => {
        // On transient engine error, do not nag.
      })
  }, [])

  const scheduleCheck = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      attemptShow()
    }, STAR_QUIET_WINDOW_MS)
  }, [attemptShow])

  // Track recent typing so the card never appears while the person is composing a follow-up.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!MODIFIER_KEYS.has(e.key)) lastTypingAtRef.current = Date.now()
    }
    const onInput = () => {
      lastTypingAtRef.current = Date.now()
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('input', onInput, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('input', onInput, true)
    }
  }, [])

  // Observe cleanly completed agent turns as value moments.
  useEffect(() => {
    const off = onTurnDone(() => {
      if (liveRef.current.isGuest) return
      const current = readState()
      if (isStarPromptTerminal(current)) return
      const next = recordCompletedTurn(current)
      writeState(next)
      if (!promptedThisSessionRef.current && isStarPromptEligible(next, Date.now())) {
        pendingRef.current = true
        scheduleCheck()
      }
    })
    return () => {
      off()
    }
  }, [scheduleCheck])

  // If a value moment was queued while another turn or modal was open, retry once idle.
  useEffect(() => {
    if (!pendingRef.current || promptedThisSessionRef.current) return
    if (!modalOpen && !isGuest && !hasActiveTurn && !hasPendingAttention) {
      scheduleCheck()
    }
  }, [modalOpen, isGuest, hasActiveTurn, hasPendingAttention, scheduleCheck])

  const handleDismiss = useCallback(() => {
    if (busy) return
    setVisible(false)
    writeState(recordPlainDismiss(readState(), Date.now()))
  }, [busy])

  const handleNever = useCallback(() => {
    if (busy) return
    setVisible(false)
    writeState(recordNeverShow(readState()))
  }, [busy])

  const handleStar = useCallback(() => {
    if (busy) return
    if (mode !== 'gh') {
      external(STAR_REPO_URL)
      writeState(recordStarred(readState()))
      setVisible(false)
      return
    }
    setBusy(true)
    void postJson<{ ok: boolean }>('/api/github/star', {})
      .then((res) => {
        if (!mountedRef.current) return
        if (res.body?.ok) {
          writeState(recordStarred(readState()))
          setVisible(false)
          toast({ key: 'star.thanks' })
        } else {
          setMode('web-fallback')
        }
      })
      .catch(() => {
        if (mountedRef.current) setMode('web-fallback')
      })
      .finally(() => {
        if (mountedRef.current) setBusy(false)
      })
  }, [busy, mode])

  useEffect(() => {
    if (!visible) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      // Never intercept Escape while a modal dialog, Settings, or a native popover is open above the card.
      if (liveRef.current.modalOpen || hasBlockingDialog() || hasOpenPopover()) return
      e.preventDefault()
      handleDismiss()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [visible, handleDismiss])

  if (!visible) return null

  const ctaLabel = busy
    ? t('star.starring')
    : mode === 'web-fallback'
      ? t('star.openGithub')
      : t('star.cta')

  return (
    <aside
      className="star-card"
      data-testid="star-prompt"
      role="complementary"
      aria-labelledby="star-prompt-title"
    >
      <div className="star-card-head">
        <span className="star-card-icon" aria-hidden="true">
          <StarIcon size={15} filled />
        </span>
        <h3 id="star-prompt-title" className="star-card-title">
          {t('star.title')}
        </h3>
        <button
          type="button"
          className="icon-btn star-card-close"
          data-testid="star-prompt-close"
          aria-label={t('star.dismiss')}
          title={t('star.dismiss')}
          disabled={busy}
          onClick={handleDismiss}
        >
          <XIcon size={14} />
        </button>
      </div>
      <p className="star-card-body">{t('star.body')}</p>
      <div className="star-card-actions">
        <button
          type="button"
          className="star-card-cta"
          data-testid="star-prompt-cta"
          disabled={busy}
          onClick={handleStar}
        >
          {mode === 'gh' ? <StarIcon size={13} /> : <ExternalLinkIcon size={13} />}
          <span>{ctaLabel}</span>
        </button>
        <button
          type="button"
          className="star-card-never"
          data-testid="star-prompt-never"
          disabled={busy}
          onClick={handleNever}
        >
          {t('star.never')}
        </button>
      </div>
    </aside>
  )
}
