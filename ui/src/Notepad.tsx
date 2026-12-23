// Private per-conversation notepad: Markdown stored on disk by the engine, never sent to agents.
// Renders formatted text by default with a small Edit toggle to switch to the auto-saving textarea.
import { useCallback, useEffect, useRef, useState } from 'react'
import { EmptyState } from './EmptyState.js'
import { enc, getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { NoteIcon, PencilIcon } from './icons.js'
import { Markdown } from './Markdown.js'
import { reportNotesView } from './workspaceSync.js'

type SaveState = 'idle' | 'saving' | 'saved' | 'error'

function extractTitle(md: string): string | null {
  for (const line of md.split(/\r?\n/)) {
    const m = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (m && m[1]?.trim()) return m[1].trim()
  }
  return null
}

export function Notepad({ convId }: { convId: string }) {
  const t = useT()
  const [text, setText] = useState('')
  const [state, setState] = useState<SaveState>('idle')
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false) // never read: nothing is shown as empty nor saved over it
  const [tries, setTries] = useState(0)
  const [editing, setEditing] = useState(false)

  const convRef = useRef(convId)
  const textRef = useRef('')
  const savedRef = useRef('')
  const sentRef = useRef('')
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const seqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const persist = useCallback((targetId: string, value: string, updateUi: boolean) => {
    sentRef.current = value
    const seq = ++seqRef.current
    if (updateUi) setState('saving')
    void postJson<{ ok: boolean }>(`/api/conversations/${enc(targetId)}/notepad`, { text: value }).then((r) => {
      if (!mountedRef.current || convRef.current !== targetId || seq !== seqRef.current) return
      if (r.body?.ok) {
        savedRef.current = value
        setState(textRef.current === value ? 'saved' : 'saving')
      } else {
        sentRef.current = savedRef.current
        setState('error')
      }
    })
  }, [])

  useEffect(() => {
    convRef.current = convId
    textRef.current = ''
    savedRef.current = ''
    sentRef.current = ''
    seqRef.current++
    setText('')
    setState('idle')
    setLoaded(false)
    setFailed(false)
    setEditing(false)

    let live = true
    void getJson<{ text: string }>(`/api/conversations/${enc(convId)}/notepad`).then((r) => {
      if (!live) return
      if (r.body) {
        setLoaded(true)
        const loadedText = r.body.text
        if (textRef.current === savedRef.current) {
          textRef.current = loadedText
          savedRef.current = loadedText
          sentRef.current = loadedText
          setText(loadedText)
        }
      } else setFailed(true)
    })

    return () => {
      live = false
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current)
        timerRef.current = undefined
      }
      if (textRef.current !== sentRef.current) {
        persist(convId, textRef.current, false)
      }
    }
  }, [convId, persist, tries])

  const onChange = (next: string) => {
    setText(next)
    textRef.current = next
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    if (next === savedRef.current && next === sentRef.current) {
      setState('idle')
      return
    }
    setState('saving')
    const id = convId
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined
      if (textRef.current !== sentRef.current) persist(id, textRef.current, true)
    }, 600)
  }

  const flush = () => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    if (textRef.current !== sentRef.current) persist(convId, textRef.current, true)
  }

  const label = state === 'saving' ? t('notes.saving') : state === 'saved' ? t('notes.saved') : state === 'error' ? t('notes.error') : ''
  const title = extractTitle(text) ?? t('notes.defaultTitle')
  const hasContent = text.trim().length > 0

  useEffect(() => {
    reportNotesView(convId, text)
  }, [convId, text])

  return (
    <div className="notepad">
      <header className="notepad-head">
        <div className="notepad-heading">
          <h3 className="notepad-title" title={title}>{title}</h3>
          <span className="notepad-priv" title={t('notes.emptyHint')}>{t('notes.private')}</span>
        </div>
        <span className="notepad-status" role="status" data-state={state} data-testid="notepad-status">
          {label}
        </span>
        {(editing || hasContent) && (
          <button
            type="button"
            className="btn notepad-toggle"
            data-testid="notepad-edit"
            onClick={() => {
              if (editing) {
                flush()
                setEditing(false)
              } else {
                setEditing(true)
              }
            }}
          >
            {editing ? t('notes.done') : <><PencilIcon size={13} />{t('brain.edit')}</>}
          </button>
        )}
      </header>
      {editing ? (
        <textarea
          className="notepad-input"
          data-testid="notepad"
          autoFocus
          value={text}
          placeholder={t('notes.placeholder')}
          aria-label={t('panel.notes')}
          onChange={(e) => onChange(e.target.value)}
          onBlur={flush}
        />
      ) : hasContent ? (
        <div className="notepad-read" data-testid="notepad-view" onDoubleClick={() => setEditing(true)}>
          <Markdown text={text} />
        </div>
      ) : failed ? (
        <div className="notepad-empty">
          <EmptyState compact icon={<NoteIcon size={16} />} title={t('notes.loadError')} variant="error" onAction={() => setTries((n) => n + 1)} actionTestId="notepad-retry" />
        </div>
      ) : loaded ? (
        <div className="notepad-empty">
          <EmptyState
            compact
            icon={<NoteIcon size={16} />}
            title={t('notes.emptyTitle')}
            hint={t('notes.emptyHint')}
            actionLabel={t('notes.start')}
            onAction={() => setEditing(true)}
            actionTestId="notepad-edit"
            variant="first-use"
          />
        </div>
      ) : null}
    </div>
  )
}
