// Task sheet in the right panel: shows the Kanban card linked to the open chat (or its parent for a worker sub-chat)
// like a ticket, with status, "Pronto quando", linked sub-chats, metadata, and note revision activity.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { COLUMNS, type Card, type CardStatus } from '../../shared/kanban.js'
import { brainWriteAllowed } from '../../shared/share.js'
import type { AgentView, ConversationEntry } from '../../shared/views.js'
import { Avatar } from './Avatar.js'
import { BotAvatar, parseChannel, parsePersona } from './BotAvatar.js'
import { Conflict } from './Conflict.js'
import { EmptyState } from './EmptyState.js'
import { enc, getJson, postBrain as post } from './engine.js'
import { useT } from './i18n.js'
import { ChevronDownIcon, ListChecksIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { ago } from './Sidebar.js'
import { errorKey } from './status.js'
import { onBrainChanged, useEngineState } from './store.js'
import { keptTexts } from './unsaved.js'
import './task.css'

/** "Pronto quando" typed and not saved yet, by card; rev = what the card said when it was opened. */
const typed = keptTexts('done')

type FullCard = Card & { description: string }
type RevisionAction = 'import' | 'create' | 'edit' | 'rename' | 'delete' | 'rollback'
type Revision = {
  rev: number
  hash: string | null
  action: RevisionAction
  author: { kind: 'user' | 'agent' | 'external' | 'unknown'; name?: string; agentId?: string }
  createdAt: number
}
type WorkerStatus = 'waiting' | 'working' | 'failed' | 'resting' | 'done' | 'idle'

/** Short stable 4-hex-char id derived from the card's immutable path (same derivation as Board.tsx). */
function cardShortId(path: string): string {
  let h = 2166136261
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `#${((h >>> 0) % 0x10000).toString(16).padStart(4, '0')}`
}

/** Stable 1..8 palette index for an assignee name without a matching agent. */
function assigneeColor(name: string): number {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0
  return (Math.abs(h) % 8) + 1
}

function AssigneeValue({ assignee, agents }: { assignee: string; agents: readonly AgentView[] }) {
  const t = useT()
  const who = assignee.trim()
  if (!who) return <span className="muted">{t('task.unassigned')}</span>
  const lower = who.toLowerCase()
  const matched = agents.find((a) => a.id.toLowerCase() === lower || a.name.toLowerCase() === lower)
  const persona = parsePersona(matched?.persona)
  const label = matched?.name ?? who
  return (
    <span className="task-assignee">
      {matched && persona ? (
        <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={18} expr={persona.expr} label={matched.name} />
      ) : (
        <Avatar name={label} color={matched?.color ?? assigneeColor(who)} size={18} />
      )}
      <span className="task-assignee-name">{label}</span>
    </span>
  )
}

export function TaskSheet({ entry }: { entry: ConversationEntry }) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const agents = s?.agents ?? []
  const guest = s?.caller?.guest ?? null
  const canWrite = !guest || brainWriteAllowed(guest.scopes)
  const scope = entry.projectId ?? 'geral'
  const ch = parseChannel(entry.channel)
  const parentId = ch?.worker_of || null

  const [cards, setCards] = useState<FullCard[] | null>(null)
  const [revs, setRevs] = useState<Revision[]>([])
  const [n, reload] = useState(0)
  const [err, setErr] = useState<string | null>(null)

  const [creating, setCreating] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newDone, setNewDone] = useState('')
  const [saving, setSaving] = useState(false)

  // `was`: what the editor opened with. `theirs`: what someone else saved meanwhile; nothing is written until the person picks one.
  const [edit, setEdit] = useState<{ path: string; text: string; was: string; theirs?: string; back?: true /* not opened by a click: takes no focus */ } | null>(null)
  const doneCommittedRef = useRef(false)
  const shown = useRef<string | null>(null) // the card on screen when an answer arrives

  useEffect(() => onBrainChanged((sc) => sc === scope && reload((x) => x + 1)), [scope])

  useEffect(() => {
    let live = true
    void getJson<{ cards: FullCard[] }>(`/api/brain/board?scope=${enc(scope)}`).then((r) => {
      if (live) setCards(r.body?.cards ?? [])
    })
    return () => { live = false }
  }, [scope, entry.id, parentId, entry.lastMessageAt, n])

  const card = cards
    ? (cards.find((c) => c.threadId === entry.id) ?? (parentId ? cards.find((c) => c.threadId === parentId) : undefined) ?? null)
    : null

  const cardPath = card?.path ?? null
  const cardHash = card?.hash ?? null
  useEffect(() => {
    if (!cardPath) {
      setRevs([])
      return
    }
    let live = true
    void getJson<{ revisions: Revision[] }>(`/api/brain/revisions?scope=${enc(scope)}&path=${enc(cardPath)}`).then((r) => {
      if (live) setRevs(r.body?.revisions ?? [])
    })
    return () => { live = false }
  }, [scope, cardPath, cardHash, entry.lastMessageAt, n])

  const createTask = async (e: FormEvent) => {
    e.preventDefault()
    const title = newTitle.trim()
    if (!canWrite || !title || saving) return
    setSaving(true)
    const r = await post('/api/brain/card', { scope, title, done: newDone.trim(), thread: entry.id, status: 'doing' })
    setSaving(false)
    if (!r.ok) {
      setErr(r.error ?? 'error')
      return
    }
    setErr(null)
    setNewTitle('')
    setNewDone('')
    setCreating(false)
    reload((x) => x + 1)
  }

  const moveStatus = async (status: CardStatus) => {
    if (!canWrite || !card || card.status === status) return
    setCards((cs) => cs?.map((c) => (c.path === card.path ? { ...c, status } : c)) ?? cs)
    const r = await post('/api/brain/card/move', { scope, path: card.path, status, before: null, was: { status: card.status } })
    if (!r.ok) {
      setErr(r.error ?? 'error')
      reload((x) => x + 1)
      return
    }
    setErr(null)
    reload((x) => x + 1)
  }

  const keyOf = (path: string) => `${scope}\0${path}`
  shown.current = cardPath
  // Text typed on this card that was never saved comes back with it.
  useEffect(() => {
    const d = cardPath ? typed.get(keyOf(cardPath)) : undefined
    const now = (card?.done ?? '').trim(), was = d?.rev ?? ''
    doneCommittedRef.current = false
    setEdit(d && cardPath ? { path: cardPath, text: d.text, was, back: true, ...(now !== was && now !== d.text.trim() && { theirs: now }) } : null)
  }, [scope, cardPath])

  const startEditDone = () => {
    if (!canWrite || !card) return
    doneCommittedRef.current = false
    setEdit({ path: card.path, text: card.done ?? '', was: (card.done ?? '').trim() })
  }

  const closeDone = () => {
    doneCommittedRef.current = true
    if (edit) typed.delete(keyOf(edit.path))
    setEdit(null)
  }

  const saveDone = async (over = false) => {
    if (!canWrite || doneCommittedRef.current || !card || edit?.path !== card.path || (edit.theirs !== undefined && !over)) return
    const { path, text } = edit
    const next = text.trim(), was = edit.theirs ?? edit.was
    setErr(null)
    if (next === was) return closeDone()
    doneCommittedRef.current = true
    typed.set(keyOf(path), { text, rev: was })
    setEdit(null)
    setCards((cs) => cs?.map((c) => (c.path === path ? { ...c, done: next || undefined } : c)) ?? cs)
    const r = await post<{ card?: Card }>('/api/brain/card', { scope, path, done: next, was: { done: was } })
    reload((x) => x + 1)
    if (r.ok) return typed.delete(keyOf(path))
    if (shown.current !== path) return // it waits for them on its own card
    doneCommittedRef.current = false
    setErr(r.card ? null : r.error ?? 'error')
    setEdit((e) => e ?? { path, text, was, back: true, ...(r.card && { theirs: (r.card.done ?? '').trim() }) })
  }

  const onDoneKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeDone()
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void saveDone()
    }
  }

  if (cards === null) {
    return (
      <div className="task-sheet" data-testid="task-sheet">
        <p className="muted">{t('common.loading')}</p>
      </div>
    )
  }

  if (!card) {
    return (
      <div className="task-sheet" data-testid="task-sheet">
        {creating ? (
          <form className="task-form" onSubmit={(e) => void createTask(e)}>
            <label className="task-field">
              <span className="label">{t('task.title')}</span>
              <input
                autoFocus
                className="task-input"
                data-testid="task-create-title"
                value={newTitle}
                placeholder={t('task.titlePh')}
                onChange={(e) => setNewTitle(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setCreating(false))}
              />
            </label>
            <label className="task-field">
              <span className="label">{t('task.done')}</span>
              <textarea
                rows={2}
                className="task-textarea"
                data-testid="task-create-done"
                value={newDone}
                placeholder={t('task.donePh')}
                onChange={(e) => setNewDone(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setCreating(false))}
              />
            </label>
            {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}
            <div className="task-form-actions">
              <button type="submit" className="btn primary" disabled={!newTitle.trim() || saving}>{t('common.create')}</button>
              <button type="button" className="btn" onClick={() => (setErr(null), setCreating(false))}>{t('common.cancel')}</button>
            </div>
          </form>
        ) : (
          <div className="task-empty">
            <EmptyState
              compact
              icon={<ListChecksIcon size={16} />}
              title={t('task.empty')}
              action={canWrite ? (
                <button
                  type="button"
                  className="btn"
                  data-testid="task-create"
                  onClick={() => (setErr(null), setNewTitle(''), setNewDone(''), setCreating(true))}
                >
                  {t('task.create')}
                </button>
              ) : undefined}
            />
          </div>
        )}
      </div>
    )
  }

  const now = Date.now()
  const ownerConvId = card.threadId || entry.id
  const workers = (s?.conversations ?? [])
    .filter((c) => !c.archived && parseChannel(c.channel)?.worker_of === ownerConvId)
    .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))

  const workerStatusOf = (w: ConversationEntry): WorkerStatus => {
    const agent = agents.find((a) => a.id === w.agentId)
    const resting = !!s?.providers.find((p) => p.id === agent?.provider)?.rests.some((r) => r.until > now)
    if (w.pendingAttention > 0) return 'waiting'
    if (w.activeTurn || w.queued > 0) return 'working'
    if (w.lastTurn === 'failed') return 'failed'
    if (resting) return 'resting'
    return w.lastMessageAt ? 'done' : 'idle'
  }

  return (
    <div className="task-sheet" data-testid="task-sheet">
      <header className="task-head">
        <span className="task-id">{cardShortId(card.path)}</span>
        <h2 className="task-title">{card.title}</h2>
      </header>

      {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}

      <div className="task-status-row">
        <span className="task-status-wrap" data-status={card.status}>
          <span className="task-status-dot" data-status={card.status} aria-hidden="true" />
          <select
            className="task-status-select"
            data-testid="task-status"
            aria-label={t('board.status')}
            value={card.status}
            disabled={!canWrite}
            onChange={(e) => void moveStatus(e.target.value as CardStatus)}
          >
            {COLUMNS.map((col) => (
              <option key={col.status} value={col.status}>{t(`board.${col.status}`)}</option>
            ))}
          </select>
          <ChevronDownIcon size={12} />
        </span>
        {entry.pendingAttention > 0 && (
          <span className="task-attn" data-testid="task-attn">
            <span className="task-attn-dot" aria-hidden="true" />
            {t('task.needsYou')}
          </span>
        )}
      </div>

      {workers.length > 0 && (
        <section className="task-section">
          <h3 className="task-section-label">{t('task.workers')}</h3>
          <div className="task-chips">
            {workers.map((w) => {
              const wch = parseChannel(w.channel)
              const st = workerStatusOf(w)
              const label = wch?.task || w.title || t('chat.newTitle')
              return (
                <a
                  key={w.id}
                  className="task-chip"
                  data-testid="task-worker"
                  data-active={w.id === entry.id || undefined}
                  href={`#/c/${enc(w.id)}`}
                  title={label}
                >
                  <span className="task-chip-dot" data-status={st} aria-hidden="true" />
                  <span className="task-chip-name">{label}</span>
                </a>
              )
            })}
          </div>
        </section>
      )}

      <dl className="task-kv">
        <div className="task-kv-row">
          <dt className="task-kv-label">{t('task.chat')}</dt>
          <dd className="task-kv-value">{entry.title || t('chat.newTitle')}</dd>
        </div>
        <div className="task-kv-row task-kv-done">
          <dt className="task-kv-label">{t('task.done')}</dt>
          <dd className="task-kv-value">
            {edit?.path === card.path && canWrite ? (
              <textarea
                autoFocus={!edit.back}
                rows={2}
                className="task-textarea task-done-edit"
                data-testid="task-done-input"
                aria-label={t('task.done')}
                placeholder={t('task.donePh')}
                value={edit.text}
                onChange={(e) => (typed.set(keyOf(edit.path), { text: e.target.value, rev: edit.was }), setEdit({ ...edit, text: e.target.value }))}
                onKeyDown={onDoneKeyDown}
                onBlur={() => void saveDone()}
              />
            ) : canWrite ? (
              <button
                type="button"
                className="task-done-btn"
                data-testid="task-done"
                data-empty={!card.done || undefined}
                onClick={startEditDone}
              >
                {card.done || t('task.doneEmpty')}
              </button>
            ) : (
              <span className="task-done-btn" data-testid="task-done" data-empty={!card.done || undefined}>
                {card.done || t('task.doneEmpty')}
              </span>
            )}
          </dd>
        </div>
        <div className="task-kv-row">
          <dt className="task-kv-label">{t('task.assignee')}</dt>
          <dd className="task-kv-value">
            <AssigneeValue assignee={card.assignee} agents={agents} />
          </dd>
        </div>
      </dl>
      {edit?.path === card.path && edit.theirs !== undefined && canWrite && (
        <Conflict theirs={edit.theirs} testids={['task-done-theirs', 'task-done-mine']} onTheirs={closeDone} onMine={() => void saveDone(true)} />
      )}

      <section className="task-section task-activity">
        <h3 className="task-section-label">{t('task.activity')}</h3>
        {revs.length === 0 ? (
          <p className="muted task-activity-empty">{t('task.noActivity')}</p>
        ) : (
          <ol className="task-timeline">
            {revs.map((r) => {
              const authorName = r.author.kind === 'agent'
                ? (agents.find((a) => a.id === r.author.agentId)?.name ?? r.author.agentId ?? t('task.you'))
                : r.author.kind === 'user' && r.author.name
                  ? r.author.name
                  : r.author.kind === 'user' && guest
                    ? (guest.owner || t('share.owner'))
                    : t('task.you')
              return (
                <li key={r.rev} className="task-act-row">
                  <span className="task-act-dot" data-action={r.action} aria-hidden="true" />
                  <span className="task-act-text">
                    <span className="task-act-author">{authorName}</span> {t(`task.act.${r.action}`)}
                  </span>
                  <span className="task-act-time">{ago(r.createdAt, now, lang)}</span>
                </li>
              )
            })}
          </ol>
        )}
      </section>
    </div>
  )
}
