// Up to 3 stacked toasts, newest at the bottom: 8 s with a bottom depletion bar (hover/focus pauses both timer and bar), Undo, Ctrl/Cmd+Z, "Copiar erro".
import { useEffect, useRef, useState } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { matchChord, resolveChords } from '../../shared/keybindings.js'
import { editable, inEditorOrTerminal } from './App.js'
import { useT } from './i18n.js'
import { errorKey } from './status.js'
import { XIcon } from './icons.js'
import { useExtra } from './settingsStore.js'
import { toast, toastGone, useStore, type Toast } from './store.js'

const LIFE = 8000

export function Toasts() {
  const toasts = useStore((app) => app.toasts.slice(-3))
  const chords = useExtra('keys', resolveChords)
  const [stackPaused, setStackPaused] = useState(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !matchChord(e, chords.undo)) return
      if (editable(e.target) || editable(document.activeElement) || inEditorOrTerminal(e.target) || inEditorOrTerminal(document.activeElement)) return
      if (document.querySelector('[data-testid="settings"]')) return
      const last = [...toasts].reverse().find((x) => x.undo)
      if (!last) return
      e.preventDefault()
      last.undo!()
      toastGone(last.id)
    }
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('keydown', onKey)
    }
  }, [toasts, chords.undo])
  useEffect(() => {
    if (!toasts.length && stackPaused) setStackPaused(false)
  }, [toasts.length, stackPaused])
  return (
    <div
      className="toasts"
      role="status"
      aria-live="polite"
      data-stacked={toasts.length > 1 || undefined}
      onMouseEnter={() => setStackPaused(true)}
      onMouseLeave={() => setStackPaused(false)}
      onFocus={() => setStackPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setStackPaused(false)
      }}
    >
      {toasts.map((x, i) => (
        <Item key={x.id} toast={x} depth={toasts.length - 1 - i} stackPaused={stackPaused} />
      ))}
    </div>
  )
}

function Item({ toast: x, depth, stackPaused }: { toast: Toast; depth: number; stackPaused: boolean }) {
  const t = useT()
  const remaining = useRef(LIFE)
  const started = useRef(0)
  const [selfPaused, setSelfPaused] = useState(false)
  const paused = stackPaused || selfPaused

  useEffect(() => {
    if (paused) return
    if (remaining.current <= 0) {
      toastGone(x.id)
      return
    }
    started.current = Date.now()
    const id = window.setTimeout(() => {
      remaining.current = 0
      toastGone(x.id)
    }, remaining.current)
    return () => {
      clearTimeout(id)
      remaining.current = Math.max(0, remaining.current - (Date.now() - started.current))
    }
  }, [paused, x.id])

  const err = x.code ? t(errorKey(x.code)) : ''
  const text = x.text ?? (x.key ? t(x.key as Key, { ...x.vars, reason: err }) : err)
  const close = () => toastGone(x.id)

  return (
    <div
      className="toast"
      data-testid="toast"
      data-depth={depth}
      data-error={x.error ? true : undefined}
      onMouseEnter={() => setSelfPaused(true)}
      onMouseLeave={() => setSelfPaused(false)}
      onFocus={() => setSelfPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSelfPaused(false)
      }}
    >
      <span className="toast-text">{text}</span>
      {x.undo && (
        <button className="toast-act" type="button" data-testid="toast-undo" onClick={() => (x.undo!(), close())}>
          {t('common.undo')}
        </button>
      )}
      {x.open && (
        <button className="toast-act" type="button" data-testid="toast-open" onClick={() => ((location.hash = `#/c/${encodeURIComponent(x.open!)}`), close())}>
          {t('common.open')}
        </button>
      )}
      {x.error && (
        <button className="toast-act" type="button" onClick={() => void navigator.clipboard.writeText(x.error!).then(close, () => toast({ key: 'common.copyFailed' }))}>
          {t('toast.copyError')}
        </button>
      )}
      <button className="icon-btn toast-x" type="button" data-testid="toast-close" aria-label={t('common.close')} title={t('common.close')} onClick={close}>
        <XIcon size={14} />
      </button>
      <span className="toast-bar" data-testid="toast-bar" style={{ animationDuration: `${LIFE}ms` }} aria-hidden="true" />
    </div>
  )
}
