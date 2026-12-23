// Quadro (Kanban) of the Segundo Cérebro: four columns, one note per card under kanban/. Native drag and drop (no
// library); a drop rewrites only the moved card. Agents move the same cards through our MCP tools.
import { useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from 'react'
import { drafts, newDraftKey, withText } from '../../shared/chat/drafts.js'
import { cardShortId, COLUMNS, groupByStatus, type Card, type CardStatus } from '../../shared/kanban.js'
import type { AgentView } from '../../shared/views.js'
import { Avatar } from './Avatar.js'
import { BotAvatar, parsePersona } from './BotAvatar.js'
import { once } from '../../shared/once.js'
import { enc, getJson, postBrain } from './engine.js'
import { useT } from './i18n.js'
import { FolderIcon, PlusIcon, XIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { SelectMenu } from './SelectMenu.js'
import { errorKey } from './status.js'
import { onBrainChanged, setScope, useEngineState } from './store.js'
import './board.css'

export type FullCard = Card & { description: string }
type Full = FullCard

/** Stable 1..8 palette index for an assignee name without a matching agent. */
function assigneeColor(name: string): number {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0
  return (Math.abs(h) % 8) + 1
}

/** Short localized date like "14 set" (pt-BR) or "14 Sep" (en). */
export function shortDate(ts: number, lang: string): string {
  const date = new Date(ts)
  const parts = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short' }).formatToParts(date)
  const day = parts.find((p) => p.type === 'day')?.value ?? ''
  const month = (parts.find((p) => p.type === 'month')?.value ?? '').replace(/\.$/, '')
  return day && month ? `${day} ${month}` : new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short' }).format(date)
}

export function CardAssignee({ assignee, agents }: { assignee: string; agents: readonly AgentView[] }) {
  const who = assignee.trim()
  if (!who) return null
  const lower = who.toLowerCase()
  const matched = agents.find((a) => a.id.toLowerCase() === lower || a.name.toLowerCase() === lower)
  const persona = parsePersona(matched?.persona)
  const label = matched?.name ?? who
  return (
    <span className="board-card-avatar" title={label}>
      {matched && persona ? (
        <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={20} expr={persona.expr} label={matched.name} />
      ) : (
        <Avatar name={label} color={matched?.color ?? assigneeColor(who)} size={20} />
      )}
    </span>
  )
}

function ColumnGlyph({ status }: { status: CardStatus }) {
  return (
    <span className="board-col-glyph" data-status={status} aria-hidden="true">
      <svg width={13} height={13} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
        {status === 'backlog' && <circle cx="8" cy="8" r="5.5" strokeDasharray="2.5 2.5" />}
        {status === 'doing' && (
          <>
            <circle cx="8" cy="8" r="5.5" />
            <path d="M8 2.5A5.5 5.5 0 0 1 8 13.5Z" fill="currentColor" stroke="none" />
          </>
        )}
        {status === 'review' && (
          <>
            <circle cx="8" cy="8" r="5.5" />
            <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
          </>
        )}
        {status === 'done' && (
          <>
            <circle cx="8" cy="8" r="5.5" />
            <path d="m5.5 8.2 1.7 1.7 3.3-3.5" />
          </>
        )}
      </svg>
    </span>
  )
}

export function BoardColumn({
  status,
  name,
  count,
  over,
  emptyText,
  headAction,
  beforeCards,
  onDragOver,
  onDrop,
  children,
}: {
  status: CardStatus
  name: string
  count: number
  over?: boolean
  emptyText?: string
  headAction?: ReactNode
  beforeCards?: ReactNode
  onDragOver(e: DragEvent<HTMLElement>): void
  onDrop(e: DragEvent<HTMLElement>): void
  children: ReactNode
}) {
  return (
    <section
      className="board-col"
      data-status={status}
      data-over={over || undefined}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <header className="board-col-head">
        <ColumnGlyph status={status} />
        <span className="board-col-name">{name}</span>
        <span className="board-count">{count}</span>
        {headAction}
      </header>
      {beforeCards}
      <div className="board-cards">
        {count === 0 && !beforeCards && emptyText ? (
          <div className="board-empty" data-testid={`board-empty-${status}`}>
            <span>{emptyText}</span>
          </div>
        ) : children}
      </div>
    </section>
  )
}

export function BoardCard({
  id,
  title,
  assignee,
  agents,
  scopeName,
  createdAt,
  sinceLabel,
  badge,
  testId,
  dragging,
  before,
  onClick,
  onDragStart,
  onDragEnd,
  onDragOver,
}: {
  id: string
  title: string
  assignee: string
  agents: readonly AgentView[]
  scopeName?: string
  createdAt: number
  sinceLabel: string
  badge?: ReactNode
  testId?: string
  dragging?: boolean
  before?: boolean
  onClick(): void
  onDragStart(e: DragEvent<HTMLButtonElement>): void
  onDragEnd(): void
  onDragOver(e: DragEvent<HTMLButtonElement>): void
}) {
  return (
    <button
      type="button"
      className="board-card"
      data-testid={testId}
      draggable
      data-dragging={dragging || undefined}
      data-before={before || undefined}
      onClick={onClick}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
    >
      <span className="board-card-top">
        <span className="board-card-id">{id}</span>
        <span className="board-card-right">
          {badge}
          <CardAssignee assignee={assignee} agents={agents} />
        </span>
      </span>
      {scopeName && (
        <span className="board-card-chips">
          <span className="board-card-scope">
            <FolderIcon size={12} />
            <span>{scopeName}</span>
          </span>
        </span>
      )}
      <span className="board-card-title">{title}</span>
      {Number.isFinite(createdAt) && createdAt > 0 && (
        <span className="board-card-date">{sinceLabel}</span>
      )}
    </button>
  )
}

export function Board({ scope }: { scope: string }) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const agents = s?.agents ?? []
  const [cards, setCards] = useState<Full[] | null>(null)
  const [n, reload] = useState(0)
  const [adding, setAdding] = useState<CardStatus | null>(null)
  const [title, setTitle] = useState('')
  const [open, setOpen] = useState<Full | null>(null)
  const [drag, setDrag] = useState<string | null>(null)
  const [over, setOver] = useState<{ status: CardStatus; before: string | null } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const busy = useRef(false)
  const missed = useRef(false)
  const moving = useRef(0) // dragend fires right after drop, while the move is still in flight
  useEffect(() => {
    let live = true
    void getJson<{ cards: Full[] }>(`/api/brain/board?scope=${enc(scope)}`).then((r) => live && setCards(r.body?.cards ?? []))
    return () => void (live = false)
  }, [scope, n])
  useEffect(() => onBrainChanged((sc) => {
    if (sc !== scope) return
    if (busy.current) missed.current = true
    else reload((x) => x + 1)
  }), [scope])
  // A refusal reads the board again too: what was shown before the answer goes back to what is true.
  const done = (r: { ok: boolean; error?: string }) => (setErr(r.ok ? null : r.error ?? 'error'), reload((x) => x + 1))
  const add = async (e: FormEvent, status: CardStatus) => {
    e.preventDefault()
    if (!title.trim()) return setAdding(null)
    await once('card', async () => {
      const r = await postBrain('/api/brain/card', { scope, title, status })
      done(r)
      if (!r.ok) return // what was typed stays for another try
      setTitle('')
      setAdding(null)
    })
  }
  const drop = async (e: DragEvent) => {
    e.preventDefault()
    const path = drag, to = over
    setDrag(null), setOver(null)
    if (!path || !to || to.before === path) return
    // Optimistic: the card moves at once; the next read settles its order.
    busy.current = true
    setCards((cs) => cs?.map((c) => (c.path === path ? { ...c, status: to.status, order: Number.MAX_SAFE_INTEGER } : c)) ?? cs)
    moving.current++
    const r = await postBrain('/api/brain/card/move', { scope, path, status: to.status, before: to.before })
    moving.current--
    busy.current = false
    missed.current = false
    done(r)
  }
  const groups = groupByStatus(cards ?? []) as Record<CardStatus, Full[]>
  return (
    <div className="board" data-testid="board">
      {err && <p className="pop-error board-err" role="alert">{t(errorKey(err))}</p>}
      <div className="board-cols">
        {COLUMNS.map((col) => (
          <BoardColumn
            key={col.status}
            status={col.status}
            name={t(`board.${col.status}`)}
            count={groups[col.status].length}
            over={over?.status === col.status}
            emptyText={t('board.emptyCol')}
            onDragOver={(e) => (e.preventDefault(), over?.status !== col.status && setOver({ status: col.status, before: null }))}
            onDrop={drop}
            headAction={
              <button type="button" className="icon-btn board-col-add" data-testid={`board-add-${col.status}`}
                aria-label={t('board.add')} title={t('board.add')} onClick={() => (setTitle(''), setAdding(col.status))}>
                <PlusIcon size={14} />
              </button>
            }
            beforeCards={
              adding === col.status ? (
                <form className="board-add" onSubmit={(e) => void add(e, col.status)}>
                  <input autoFocus value={title} placeholder={t('board.cardTitle')} aria-label={t('board.cardTitle')} data-testid="board-title"
                    onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setAdding(null)} onBlur={() => !title.trim() && setAdding(null)} />
                </form>
              ) : null
            }
          >
            {groups[col.status].map((c) => (
              <BoardCard
                key={c.path}
                id={cardShortId(c.path)}
                title={c.title}
                assignee={c.assignee}
                agents={agents}
                createdAt={c.createdAt}
                sinceLabel={Number.isFinite(c.createdAt) && c.createdAt > 0 ? t('board.since', { date: shortDate(c.createdAt, lang) }) : ''}
                dragging={drag === c.path}
                before={over?.before === c.path}
                onClick={() => setOpen(c)}
                onDragStart={(e) => (e.dataTransfer.effectAllowed = 'move', busy.current = true, setDrag(c.path))}
                onDragEnd={() => {
                  if (!moving.current) busy.current = false
                  setDrag(null)
                  setOver(null)
                  if (missed.current && !moving.current) {
                    missed.current = false
                    reload((x) => x + 1)
                  }
                }}
                onDragOver={(e) => (e.preventDefault(), e.stopPropagation(), over?.before !== c.path && setOver({ status: col.status, before: c.path }))}
              />
            ))}
          </BoardColumn>
        ))}
      </div>
      {open && <CardDialog scope={scope} card={open} onClose={() => setOpen(null)} onSaved={() => (setOpen(null), reload((x) => x + 1))} />}
    </div>
  )
}

/** "Trabalhar nisso": a new conversation in the card's project with the card as its first message, ready to send. */
function startChat(scope: string, c: { title: string; description: string }) {
  const projectId = scope === 'geral' ? null : scope
  const key = newDraftKey(projectId)
  drafts.set(key, withText(drafts.get(key), `${c.title}\n\n${c.description}`.trim()))
  setScope(projectId)
  location.hash = '#/novo'
}

/** One card image, read once from the vault as a data URL (no polling). */
function CardImage({ scope, path, onRemove }: { scope: string; path: string; onRemove(): void }) {
  const t = useT()
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void getJson<{ base64: string; mime: string }>(`/api/brain/attachment?scope=${enc(scope)}&path=${enc(path)}`)
      .then((r) => live && r.body && setSrc(`data:${r.body.mime};base64,${r.body.base64}`))
    return () => void (live = false)
  }, [scope, path])
  const name = path.slice(path.lastIndexOf('/') + 1)
  return (
    <figure className="board-img" data-testid="board-image">
      {src ? <a href={src} target="_blank" rel="noreferrer"><img src={src} alt={name} /></a> : <span className="board-img-ph" aria-label={name} />}
      <button type="button" className="icon-btn board-img-x" aria-label={t('brain.removeImage')} title={t('brain.removeImage')} onClick={onRemove}><XIcon size={12} /></button>
    </figure>
  )
}

const toBase64 = (file: File): Promise<string> => new Promise((ok, fail) => {
  const r = new FileReader()
  r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ''))
  r.onerror = () => fail(r.error)
  r.readAsDataURL(file)
})

export function CardDialog({
  scope,
  card,
  onClose,
  onSaved,
  testid = 'board-dialog',
  onOpenChat,
  onOpenInBrain,
}: {
  scope: string
  card: Full
  onClose(): void
  onSaved(): void
  testid?: string
  onOpenChat?(): void
  onOpenInBrain?(): void
}) {
  const t = useT()
  const [base, setBase] = useState({ title: card.title, description: card.description, assignee: card.assignee, status: card.status, images: [...card.images] })
  const [f, setF] = useState(base)
  useEffect(() => {
    if (!card.hash) return
    const late = (prev: typeof base) => ({
      ...prev,
      description: prev.description || card.description,
      images: prev.images.length ? prev.images : [...card.images],
    })
    setF(late)
    setBase(late)
  }, [card.hash, card.description, card.images])
  const addImages = async (files: FileList | null) => {
    for (const file of files ? [...files] : []) {
      try {
        const r = await postBrain<{ path: string }>('/api/brain/attachment', { scope, name: file.name, base64: await toBase64(file) })
        if (!r.ok || !r.path) return setErr(r.error ?? 'error')
        const p = r.path
        setF((x) => ({ ...x, images: [...x.images, p] }))
      } catch {
        return setErr('error') // the file could not be read
      }
    }
  }
  // ponytail: taking an image off a card keeps its file in attachments/ (a note may embed it too); delete by path if that ever matters.
  const [err, setErr] = useState<string | null>(null)
  const [theirs, setTheirs] = useState<string | null>(null) // the description someone else wrote while this was open
  // Only what the person changed is sent: an agent may have written the other fields meanwhile.
  const edits = Object.fromEntries(Object.entries(f).filter(([k, v]) => String(v) !== String(base[k as keyof typeof base])))
  const dirty = Object.keys(edits).length > 0
  const close = () => {
    if (!dirty || confirm(t('board.discard'))) onClose()
  }
  const closeNow = useRef(close)
  closeNow.current = close
  const statusOptions = useMemo(() => COLUMNS.map((c) => ({ value: c.status, label: t(`board.${c.status}`) })), [t])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (document.querySelector(':popover-open')) return
      e.preventDefault()
      closeNow.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [])
  const save = async (force = false) => {
    if (!dirty) return onClose()
    const r = await postBrain<{ description: string }>('/api/brain/card', { scope, path: card.path, ...edits, ...(!force && { was: base.description }) })
    if (r.ok) return onSaved()
    setTheirs(r.description ?? null)
    setErr(r.error ?? 'error')
  }
  const remove = async () => {
    if (!confirm(t('board.deleteAsk', { title: card.title }))) return
    const r = await postBrain('/api/brain/remove', { scope, path: card.path })
    if (!r.ok) return setErr(r.error ?? 'error')
    onSaved()
  }
  return (
    <div className="board-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form className="card board-dialog" role="dialog" aria-label={card.title} onSubmit={(e) => (e.preventDefault(), void save())} data-testid={testid}>
        <header className="board-dialog-head">
          <input className="board-dialog-title" value={f.title} aria-label={t('board.cardTitle')} onChange={(e) => setF({ ...f, title: e.target.value })} />
          <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={close}><XIcon size={14} /></button>
        </header>
        <div className="board-dialog-row">
          <SelectMenu
            value={f.status}
            options={statusOptions}
            onChange={(status) => setF({ ...f, status })}
            label={t('board.status')}
            className="board-dialog-status"
            width={180}
          />
          <input value={f.assignee} placeholder={t('board.assignee')} aria-label={t('board.assignee')} onChange={(e) => setF({ ...f, assignee: e.target.value })} />
        </div>
        <textarea rows={8} value={f.description} placeholder={t('board.description')} aria-label={t('board.description')}
          onChange={(e) => setF({ ...f, description: e.target.value })} />
        <div className="board-imgs" aria-label={t('brain.images')}>
          {f.images.map((p) => <CardImage key={p} scope={scope} path={p} onRemove={() => setF((x) => ({ ...x, images: x.images.filter((i) => i !== p) }))} />)}
          <label className="btn board-img-add" data-testid="board-image-add">
            <PlusIcon size={14} />{t('brain.addImage')}
            <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden data-testid="board-image-input"
              onChange={(e) => (void addImages(e.target.files), e.target.value = '')} />
          </label>
        </div>
        {err && (
          <p className="pop-error" role="alert">
            {t(errorKey(err))}
            {theirs !== null && (
              <>
                {' '}<button type="button" className="link-btn" data-testid="board-theirs" onClick={() => (setBase({ ...base, description: theirs }), setF({ ...f, description: theirs }), setTheirs(null), setErr(null))}>{t('preview.reload')}</button>
                {' · '}<button type="button" className="link-btn" data-testid="board-mine" onClick={() => void save(true)}>{t('preview.overwrite')}</button>
              </>
            )}
          </p>
        )}
        <footer className="board-dialog-foot">
          <button className="btn primary" type="submit">{t('brain.save')}</button>
          <button className="btn ghost" type="button" onClick={onClose}>{t('common.cancel')}</button>
          <button className="btn ghost" type="button" data-testid="board-delete" onClick={() => void remove()}>{t('common.delete')}</button>
          <span className="rt-gap" />
          {onOpenInBrain && (
            <button className="btn ghost" type="button" data-testid="task-open-in-brain" onClick={onOpenInBrain}>
              {t('tasks.openInBrain')}
            </button>
          )}
          <button className="btn" type="button" data-testid="board-chat" onClick={() => (onOpenChat ? onOpenChat() : startChat(scope, f))}>
            {t(onOpenChat ? 'rt.openChat' : 'board.chat')}
          </button>
        </footer>
      </form>
    </div>
  )
}
