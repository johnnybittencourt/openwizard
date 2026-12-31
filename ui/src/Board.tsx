// Quadro (Kanban) of the Segundo Cérebro: four columns, one note per card under kanban/. Native drag and drop (no
// library); a drop rewrites only the moved card. Agents move the same cards through our MCP tools.
import { memo, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from 'react'
import { drafts, newDraftKey, withText } from '../../shared/chat/drafts.js'
import { cardShortId, chatLives, columnView, COLUMNS, dropBefore, groupByStatus, shownLive, type Card, type CardLive, type CardStatus } from '../../shared/kanban.js'
import { brainWriteAllowed } from '../../shared/share.js'
import type { AgentView } from '../../shared/views.js'
import { Avatar } from './Avatar.js'
import { BotAvatar, parsePersona } from './BotAvatar.js'
import { once } from '../../shared/once.js'
import { Conflict } from './Conflict.js'
import { enc, getJson, postBrain } from './engine.js'
import { useT } from './i18n.js'
import { AlertIcon, FolderIcon, PlusIcon, XIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { SelectMenu } from './SelectMenu.js'
import { StatusMark } from './Sidebar.js'
import { setExtra, useExtra } from './settingsStore.js'
import { errorKey, left, useTime } from './status.js'
import { onBrainChanged, setScope, useStore } from './store.js'
import { useNow } from './ToolRows.js'
import './board.css'

export type FullCard = Card & { description: string }
type Full = FullCard

/** Finished cards shown before "show all"; the choice is remembered on this device. */
const DONE_SHOWN = 6
const asBool = (raw: unknown): boolean => raw === true
const MARK = { waiting: 'waiting', failed: 'failed', stuck: 'waiting', stopped: 'waiting', resting: 'resting', queued: 'resting', working: 'working', ready: 'done' } as const

/** What the card's chat is doing, and the file another AI of the project changed at the same time. */
function CardState({ live, now }: { live: CardLive; now: number }) {
  const t = useT()
  const time = useTime()
  const { state, at, sameFile: f } = live
  const mins = at === undefined ? 0 : Math.floor((now - at) / 60_000)
  const text = !state ? '' : state === 'resting' ? t('board.live.resting', { time: time(at!) })
    : state === 'stuck' || (state === 'working' && mins > 0) ? t(state === 'stuck' ? 'board.live.stuck' : 'board.live.workingFor', { time: left(Math.max(1, mins) * 60_000) })
    : t(`board.live.${state}`)
  return (
    <>
      {state && <span className="board-card-live" data-live={state} data-testid="board-live"><StatusMark status={MARK[state]} /><span>{text}</span></span>}
      {f && (
        <span className="board-card-live" data-live="same" data-testid="board-same-file" title={t('notice.same_file', { name: f.name, chat: f.chat, file: f.file })}>
          <AlertIcon size={14} /><span>{t('board.sameFile', { name: f.name, file: f.file })}</span>
        </span>
      )}
    </>
  )
}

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
  afterCards,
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
  afterCards?: ReactNode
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
      {afterCards}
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
  live,
  testId,
  canDrag = true,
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
  live?: ReactNode
  testId?: string
  canDrag?: boolean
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
      draggable={canDrag}
      data-dragging={dragging || undefined}
      data-before={before || undefined}
      onClick={onClick}
      onDragStart={canDrag ? onDragStart : undefined}
      onDragEnd={canDrag ? onDragEnd : undefined}
      onDragOver={canDrag ? onDragOver : undefined}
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
      {live}
      {Number.isFinite(createdAt) && createdAt > 0 && (
        <span className="board-card-date">{sinceLabel}</span>
      )}
    </button>
  )
}

type CardActs = { open(c: Full): void; start(c: Full): void; end(): void; over(c: Full, status: CardStatus): void }
/** One card of the board. It draws again only when something of its own changes: dragging over 300 cards touches two of them. */
const BoardItem = memo(function BoardItem({ c, status, live, agents, now, canWrite, dragging, before, act }: {
  c: Full; status: CardStatus; live: CardLive | undefined; agents: readonly AgentView[]; now: number; canWrite: boolean; dragging: boolean; before: boolean; act: { readonly current: CardActs }
}) {
  const t = useT()
  const { lang } = usePrefs()
  return (
    <BoardCard
      id={cardShortId(c.path)}
      title={c.title}
      assignee={c.assignee}
      agents={agents}
      createdAt={c.createdAt}
      sinceLabel={Number.isFinite(c.createdAt) && c.createdAt > 0 ? t('board.since', { date: shortDate(c.createdAt, lang) }) : ''}
      live={<CardState live={shownLive(status, live)} now={now} />}
      canDrag={canWrite}
      dragging={dragging}
      before={before}
      onClick={() => act.current.open(c)}
      onDragStart={(e) => (e.dataTransfer.effectAllowed = 'move', act.current.start(c))}
      onDragEnd={() => act.current.end()}
      onDragOver={(e) => (e.preventDefault(), e.stopPropagation(), act.current.over(c, status))}
    />
  )
})
const NO_AGENTS: readonly AgentView[] = []

export function Board({ scope }: { scope: string }) {
  const t = useT()
  const agents = useStore((app) => app.state?.agents) ?? NO_AGENTS
  const guest = useStore((app) => app.state?.caller?.guest ?? null)
  const canWrite = !guest || brainWriteAllowed(guest.scopes)
  const noop = () => {}
  const [cards, setCards] = useState<Full[] | null>(null)
  const linked = useMemo(() => (cards ?? []).flatMap((c) => c.threadId || []), [cards])
  const lives = useStore((app): Record<string, CardLive> => (app.state && linked.length ? chatLives(linked, app.state, Date.now()) : {}))
  const now = useNow(60_000, Object.values(lives).some((x) => x.at !== undefined))
  const allDone = useExtra('boardAllDone', asBool)
  const cols = useRef<HTMLDivElement | null>(null)
  const [inView, setInView] = useState<readonly string[]>([])
  useEffect(() => { // which columns the narrow board shows now, for the row of names above it
    const io = new IntersectionObserver((es) => setInView((was) => {
      const seen = new Set(was)
      for (const e of es) seen[e.intersectionRatio >= 0.6 ? 'add' : 'delete']((e.target as HTMLElement).dataset.status!)
      return [...seen]
    }), { root: cols.current, threshold: 0.6 })
    for (const c of cols.current?.children ?? []) io.observe(c)
    return () => io.disconnect()
  }, [])
  const goTo = (i: number) => {
    const box = cols.current, col = box?.children[i] as HTMLElement | undefined
    if (box && col) box.scrollTo({ left: box.scrollLeft + col.getBoundingClientRect().left - box.getBoundingClientRect().left,
      behavior: document.documentElement.dataset.motion === 'reduce' ? 'auto' : 'smooth' })
  }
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
    if (!canWrite) return
    const path = drag, to = over
    setDrag(null), setOver(null)
    if (!path || !to || to.before === path) return
    const moved = cards?.find((c) => c.path === path)
    // Optimistic: the card moves at once; the next read settles its order.
    busy.current = true
    setCards((cs) => cs?.map((c) => (c.path === path ? { ...c, status: to.status, order: Number.MAX_SAFE_INTEGER } : c)) ?? cs)
    moving.current++
    const before = dropBefore(shown[to.status], to.status, path, to.before)
    const r = await postBrain('/api/brain/card/move', { scope, path, status: to.status, before, ...(moved && { was: { status: moved.status } }) })
    moving.current--
    busy.current = false
    missed.current = false
    done(r)
  }
  const shown = useMemo(() => {
    const groups = groupByStatus(cards ?? []) as Record<CardStatus, Full[]>
    return Object.fromEntries(COLUMNS.map(({ status }) => [status, columnView(groups[status], status, lives)])) as Record<CardStatus, Full[]>
  }, [cards, lives])
  const acts: CardActs = {
    open: setOpen,
    start: (c) => (busy.current = true, setDrag(c.path)),
    end: () => {
      if (!moving.current) busy.current = false
      setDrag(null)
      setOver(null)
      if (missed.current && !moving.current) {
        missed.current = false
        reload((x) => x + 1)
      }
    },
    over: (c, status) => over?.before !== c.path && setOver({ status, before: c.path }),
  }
  const act = useRef(acts)
  act.current = acts
  const overCol = (status: CardStatus) => (e: DragEvent) => (e.preventDefault(), over?.status !== status && setOver({ status, before: null }))
  return (
    <div className="board" data-testid="board">
      {err && <p className="pop-error board-err" role="alert">{t(errorKey(err))}</p>}
      <div className="board-frame">
      <nav className="board-nav" aria-label={t('board.columns')} data-testid="board-nav">
        {COLUMNS.map((col, i) => {
          const waiting = shown[col.status].filter((c) => lives[c.threadId]?.state === 'waiting').length
          return (
            <button key={col.status} type="button" className="board-nav-btn" data-testid={`board-nav-${col.status}`} data-on={inView.includes(col.status) || undefined}
              data-over={over?.status === col.status || undefined} onClick={() => goTo(i)} onDragOver={canWrite ? overCol(col.status) : noop} onDrop={canWrite ? drop : noop}>
              <span className="board-nav-name">{t(`board.${col.status}`)}</span>
              <span className="board-count">{shown[col.status].length}</span>
              {waiting > 0 && <span className="board-nav-dot" role="img" aria-label={`${t('board.live.waiting')}: ${waiting}`} title={`${t('board.live.waiting')}: ${waiting}`} />}
            </button>
          )
        })}
      </nav>
      <div className="board-cols" ref={cols}>
        {COLUMNS.map((col) => (
          <BoardColumn
            key={col.status}
            status={col.status}
            name={t(`board.${col.status}`)}
            count={shown[col.status].length}
            over={over?.status === col.status}
            emptyText={!canWrite ? undefined : COLUMNS.some((x) => shown[x.status].length) ? t('board.emptyCol') : col.status === 'backlog' ? t('board.emptyFirst') : undefined}
            onDragOver={canWrite ? overCol(col.status) : noop}
            onDrop={canWrite ? drop : noop}
            headAction={canWrite ? (
              <button type="button" className="icon-btn board-col-add" data-testid={`board-add-${col.status}`}
                aria-label={t('board.add')} title={t('board.add')} onClick={() => (setTitle(''), setAdding(col.status))}>
                <PlusIcon size={14} />
              </button>
            ) : undefined}
            beforeCards={
              canWrite && adding === col.status ? (
                <form className="board-add" onSubmit={(e) => void add(e, col.status)}>
                  <input autoFocus value={title} placeholder={t('board.cardTitle')} aria-label={t('board.cardTitle')} data-testid="board-title"
                    onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setAdding(null)} onBlur={() => !title.trim() && setAdding(null)} />
                </form>
              ) : null
            }
            afterCards={
              col.status === 'done' && shown.done.length > DONE_SHOWN ? (
                <button type="button" className="btn ghost board-more" data-testid="board-done-all" aria-expanded={allDone} onClick={() => setExtra('boardAllDone', !allDone, asBool)}>
                  {allDone ? t('board.doneRecent') : t('side.showAll', { n: shown.done.length })}
                </button>
              ) : null
            }
          >
            {(col.status === 'done' && !allDone ? shown.done.filter((c, i) => i < DONE_SHOWN || lives[c.threadId]?.state === 'waiting') : shown[col.status]).map((c) => (
              <BoardItem key={c.path} c={c} status={col.status} live={lives[c.threadId]} agents={agents} now={now} canWrite={canWrite} act={act}
                dragging={drag === c.path} before={over?.before === c.path} />
            ))}
          </BoardColumn>
        ))}
      </div>
      </div>
      {open && <CardDialog scope={scope} card={open} onClose={() => setOpen(null)} onSaved={() => (setOpen(null), reload((x) => x + 1))}
        {...(open.threadId in lives && { onOpenChat: () => void (location.hash = `#/c/${enc(open.threadId)}`) })} />}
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
function CardImage({ scope, path, canEdit = true, onRemove }: { scope: string; path: string; canEdit?: boolean; onRemove(): void }) {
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
      {canEdit && <button type="button" className="icon-btn board-img-x" aria-label={t('brain.removeImage')} title={t('brain.removeImage')} onClick={onRemove}><XIcon size={12} /></button>}
    </figure>
  )
}

const toBase64 = (file: File): Promise<string> => new Promise((ok, fail) => {
  const r = new FileReader()
  r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ''))
  r.onerror = () => fail(r.error)
  r.readAsDataURL(file)
})

/** What the dialog edits of a card. */
const shape = (c: Full) => ({ title: c.title, description: c.description, assignee: c.assignee, status: c.status, images: [...c.images] })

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
  const guest = useStore((app) => app.state?.caller?.guest ?? null)
  const canWrite = !guest || brainWriteAllowed(guest.scopes)
  const canDelete = !guest
  const canChat = !guest || guest.scopes.includes('chat')
  const [base, setBase] = useState(() => shape(card))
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
    if (!canWrite) return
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
  const [theirs, setTheirs] = useState<Full | null>(null) // the card as someone else left it while this was open
  // Only what the person changed is sent: an agent may have written the other fields meanwhile.
  const edits = Object.fromEntries(Object.entries(f).filter(([k, v]) => String(v) !== String(base[k as keyof typeof base])))
  const dirty = canWrite && Object.keys(edits).length > 0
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
  /** `over`: the card as the conflict showed it. Only what the person has seen is written over. */
  const save = async (over: Full | null = null) => {
    if (!canWrite) return
    if (!dirty) return onClose()
    const r = await postBrain<{ card?: Full }>('/api/brain/card', { scope, path: card.path, ...edits, was: over ? shape(over) : base })
    if (r.ok) return onSaved()
    setTheirs(r.card ?? null)
    setErr(r.card ? null : r.error ?? 'error')
  }
  const changed = theirs ? Object.entries(shape(theirs)).filter(([k, v]) => String(v) !== String(base[k as keyof typeof base])) : []
  const said = (k: string, v: unknown) => k === 'status' ? `${t('board.status')}: ${t(`board.${v as CardStatus}`)}`
    : k === 'images' ? `${t('brain.images')}: ${(v as string[]).length}` : `${t(k === 'title' ? 'board.cardTitle' : k === 'assignee' ? 'board.assignee' : 'board.description')}: ${String(v).trim() || t('conflict.empty')}`
  // Theirs comes in only where they changed it: what was typed in the other fields stays.
  const takeTheirs = () => {
    if (!theirs) return
    setF({ ...f, ...Object.fromEntries(changed) })
    setBase(shape(theirs))
    setTheirs(null)
    setErr(null)
  }
  const remove = async () => {
    if (!canDelete) return
    if (!confirm(t('board.deleteAsk', { title: card.title }))) return
    const r = await postBrain('/api/brain/remove', { scope, path: card.path })
    if (!r.ok) return setErr(r.error ?? 'error')
    onSaved()
  }
  return (
    <div className="board-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form className="card board-dialog" role="dialog" aria-label={card.title} onSubmit={(e) => (e.preventDefault(), void save())} data-testid={testid}>
        <header className="board-dialog-head">
          <input className="board-dialog-title" value={f.title} readOnly={!canWrite} aria-label={t('board.cardTitle')} onChange={(e) => canWrite && setF({ ...f, title: e.target.value })} />
          <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={close}><XIcon size={14} /></button>
        </header>
        <div className="board-dialog-row">
          {canWrite ? (
            <SelectMenu
              value={f.status}
              options={statusOptions}
              onChange={(status) => setF({ ...f, status })}
              label={t('board.status')}
              className="board-dialog-status"
              width={180}
            />
          ) : (
            <span className="btn board-dialog-status" aria-label={t('board.status')}>{t(`board.${f.status}`)}</span>
          )}
          <input value={f.assignee} readOnly={!canWrite} placeholder={t('board.assignee')} aria-label={t('board.assignee')} onChange={(e) => canWrite && setF({ ...f, assignee: e.target.value })} />
        </div>
        <textarea rows={8} value={f.description} readOnly={!canWrite} placeholder={t('board.description')} aria-label={t('board.description')}
          onChange={(e) => canWrite && setF({ ...f, description: e.target.value })} />
        {(canWrite || f.images.length > 0) && (
          <div className="board-imgs" aria-label={t('brain.images')}>
            {f.images.map((p) => <CardImage key={p} scope={scope} path={p} canEdit={canWrite} onRemove={() => setF((x) => ({ ...x, images: x.images.filter((i) => i !== p) }))} />)}
            {canWrite && (
              <label className="btn board-img-add" data-testid="board-image-add">
                <PlusIcon size={14} />{t('brain.addImage')}
                <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden data-testid="board-image-input"
                  onChange={(e) => (void addImages(e.target.files), e.target.value = '')} />
              </label>
            )}
          </div>
        )}
        {err && (
          <p className="pop-error" role="alert">
            {t(errorKey(err))}
          </p>
        )}
        {theirs && <Conflict theirs={changed.map(([k, v]) => said(k, v)).join('\n')} testids={['board-theirs', 'board-mine']} onTheirs={takeTheirs} onMine={() => void save(theirs)} />}
        {canWrite && !canDelete && <p className="muted" data-testid="board-delete-owner-only">{t('brain.ownerDeletes')}</p>}
        <footer className="board-dialog-foot">
          {canWrite && <button className="btn primary" type="submit">{t('brain.save')}</button>}
          <button className="btn ghost" type="button" onClick={onClose}>{t(canWrite ? 'common.cancel' : 'common.close')}</button>
          {canWrite && canDelete && <button className="btn ghost" type="button" data-testid="board-delete" onClick={() => void remove()}>{t('common.delete')}</button>}
          <span className="rt-gap" />
          {onOpenInBrain && (
            <button className="btn ghost" type="button" data-testid="task-open-in-brain" onClick={onOpenInBrain}>
              {t('tasks.openInBrain')}
            </button>
          )}
          {(onOpenChat || canChat) && (
            <button className="btn" type="button" data-testid="board-chat" onClick={() => (onOpenChat ? onOpenChat() : startChat(scope, f))}>
              {t(onOpenChat ? 'rt.openChat' : 'board.chat')}
            </button>
          )}
        </footer>
      </form>
    </div>
  )
}
