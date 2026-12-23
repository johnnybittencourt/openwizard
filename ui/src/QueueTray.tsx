// The queue above the composer: queued person messages in run order, with steer, edit, delete, move and the stopped state.
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { hhmm } from '../../shared/chat/rows.js'
import type { Key } from '../../shared/i18n/index.js'
import type { QueueItemView } from '../../shared/views.js'
import { useT } from './i18n.js'
import { ChevronDownIcon, GripIcon, PaperclipIcon, RoutinesIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { cancelQueued, moveQueued, resumeQueue, steerQueued, useStore } from './store.js'

const SHOWN = 3
const key = (convId: string) => `openwizard.queue.collapsed.${convId}`
function readCollapsed(convId: string): boolean {
  try {
    return localStorage.getItem(key(convId)) === '1'
  } catch {
    return false
  }
}
function writeCollapsed(convId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(key(convId), '1')
    else localStorage.removeItem(key(convId))
  } catch {} // storage blocked: this page remembers it
}

export type QueueRow = { q: QueueItemView; text: string; files: number }

const front = (q: QueueItemView) => (q.front ? 1 : 0)
/** "Guiar agora" waiting first in line while the turn stops (restart) or starts: it is not waiting for the turn to end. */
export const isSteeringRow = (q: QueueItemView): boolean => q.mode === 'steer' && (!q.holdReason || q.holdReason === 'lane_busy')
const steering = isSteeringRow

/** Queued person messages in the order they will run (front first, then position). */
export function useQueueRows(convId: string): QueueRow[] {
  return useStore((app) => {
    const c = app.convs[convId]
    return (c?.queue ?? [])
      .filter((q) => q.kind === 'message' && q.state === 'queued' && q.messageId)
      .map((q) => {
        const m = c!.messages.find((x) => x.id === q.messageId)
        return { q, text: (m?.text ?? '').replace(/^\[Do chat ".*"\]\n/, ''), files: m?.attachments.length ?? 0 }
      })
      .sort((a, b) => front(b.q) - front(a.q) || a.q.pos - b.q.pos)
  })
}

export function QueueTray(p: { convId: string; agent: string; provider: string; editingId: string | null; onEdit(row: QueueRow): void
  onDone(): void /* focus back to the field */ }) {
  const t = useT()
  const { lang } = usePrefs()
  const rows = useQueueRows(p.convId)
  const [collapsed, setCollapsed] = useState(() => readCollapsed(p.convId))
  const [all, setAll] = useState(false)
  const [live, setLive] = useState('')
  const [drag, setDrag] = useState<{ id: string; before: string | null } | null>(null)
  const list = useRef<HTMLUListElement>(null)
  const refocus = useRef<string | null>(null)
  const n = rows.length
  const last = useRef(n)
  useEffect(() => { // "{n} na fila" when the count changes (not on mount)
    if (n !== last.current && n) setLive(t('queue.count', { n }))
    last.current = n
  }, [n])
  useEffect(() => { // keep the focus on a row the keyboard just moved
    if (!refocus.current) return
    list.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(refocus.current)}"]`)?.focus()
    refocus.current = null
  })
  if (!n) return null

  const stopped = rows.some((r) => r.q.holdReason === 'stopped')
  const shown = all || n <= SHOWN ? rows : rows.slice(0, SHOWN)
  const toggle = () => (setCollapsed(!collapsed), writeCollapsed(p.convId, !collapsed))
  const move = async (id: string, before: string | null, pos: number) => {
    if ((await moveQueued(id, before))?.ok) setLive(t('queue.moved', { pos, n }))
  }
  const onRowKey = (e: KeyboardEvent<HTMLLIElement>, i: number) => {
    if (e.target !== e.currentTarget) return
    const id = rows[i]!.q.deliveryId
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      const to = e.key === 'ArrowUp' ? i - 1 : i + 1
      if (to < 0 || to >= n) return
      refocus.current = id
      if (to >= SHOWN) setAll(true)
      // before = the row that will follow it: the one above for up, two below for down (null = last).
      return void move(id, e.key === 'ArrowUp' ? rows[to]!.q.deliveryId : (rows[to + 1]?.q.deliveryId ?? null), to + 1)
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const sib = e.key === 'ArrowUp' ? e.currentTarget.previousElementSibling : e.currentTarget.nextElementSibling
      ;(sib as HTMLElement | null)?.focus()
    }
  }
  const onDragOver = (e: DragEvent<HTMLLIElement>, i: number) => {
    if (!drag) return
    e.preventDefault()
    const r = e.currentTarget.getBoundingClientRect()
    const below = e.clientY > r.top + r.height / 2
    const before = below ? (rows[i + 1]?.q.deliveryId ?? null) : rows[i]!.q.deliveryId
    if (before !== drag.before) setDrag({ ...drag, before })
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    if (!drag) return
    const from = rows.findIndex((r) => r.q.deliveryId === drag.id)
    const at = drag.before === null ? n : rows.findIndex((r) => r.q.deliveryId === drag.before)
    setDrag(null)
    if (drag.before === drag.id || at === from + 1) return // dropped where it already is
    void move(drag.id, drag.before, at > from ? at : at + 1)
  }
  const why = (q: QueueItemView) => {
    if (q.deliveryId === p.editingId || q.holdReason === 'editing') return t('queue.why.editing', { agent: p.agent })
    if (steering(q)) return t('queue.why.steering')
    if (!q.holdReason) return t('queue.why.lane_busy', { agent: p.agent })
    return t(`queue.why.${q.holdReason}` as Key, { agent: p.agent, provider: p.provider, time: q.holdUntil ? hhmm(q.holdUntil, lang) : '' })
  }

  return (
    <section className="qt" data-testid="queue-tray" aria-label={t('queue.title')}>
      <span className="tl-sr" role="status" aria-live="polite">{live}</span>
      <div className="qt-head">
        <RoutinesIcon size={14} />
        <span className="qt-title">{t('queue.title')}</span>
        <span className="qt-count">{n}</span>
        <span className="cmp-gap" />
        <button type="button" className="icon-btn qt-fold" aria-expanded={!collapsed} aria-label={t(collapsed ? 'queue.expand' : 'queue.collapse')}
          title={t(collapsed ? 'queue.expand' : 'queue.collapse')} onClick={toggle}>
          <ChevronDownIcon size={14} />
        </button>
      </div>
      {stopped && (
        <div className="qt-stopped">
          <span className="qt-dot" aria-hidden="true" />
          <span>{t('queue.stopped', { agent: p.agent })}</span>
          <button type="button" className="btn primary qt-resume" data-testid="queue-resume"
            onClick={() => void resumeQueue(p.convId).then(p.onDone)}>
            {t('queue.resume')}
          </button>
        </div>
      )}
      {!collapsed && (
        <ul className="qt-list" ref={list} onDragOver={(e) => drag && e.preventDefault()} onDrop={onDrop}>
          {shown.map((r, i) => { const mine = p.editingId === r.q.deliveryId; return (
            <li key={r.q.deliveryId} className="qt-row" data-testid="queue-row" data-id={r.q.deliveryId} tabIndex={0}
              data-editing={mine || undefined} data-steering={steering(r.q) || undefined}
              data-drop={drag && drag.before === r.q.deliveryId && drag.id !== r.q.deliveryId ? 'before' : undefined}
              data-dragging={drag?.id === r.q.deliveryId || undefined}
              aria-label={t('queue.row', { pos: i + 1, n, text: r.text })} title={t('queue.moveHint')}
              draggable onDragStart={(e) => (e.dataTransfer.setData('text/plain', r.q.deliveryId), (e.dataTransfer.effectAllowed = 'move'),
                setDrag({ id: r.q.deliveryId, before: rows[i + 1]?.q.deliveryId ?? null }))}
              onDragEnd={() => setDrag(null)} onDragOver={(e) => onDragOver(e, i)} onKeyDown={(e) => onRowKey(e, i)}>
              <span className="qt-grip" aria-hidden="true"><GripIcon size={14} /></span>
              <span className="qt-text">{r.text}</span>
              {r.q.plan && <span className="qt-badge" data-testid="queue-plan-badge">{t('queue.plan')}</span>}
              {r.files > 0 && <span className="qt-files" role="img" aria-label={t('queue.files', { n: r.files })}><PaperclipIcon size={12} /> {r.files}</span>}
              <span className="qt-why" data-steering={steering(r.q) || undefined}>{why(r.q)}</span>
              <span className="qt-acts">
                {!steering(r.q) && (
                  <button type="button" className="qt-act" data-testid="queue-steer" disabled={mine}
                    onClick={() => void steerQueued(r.q.deliveryId).then(p.onDone)}>
                    {t('steer.now')}
                  </button>
                )}
                <button type="button" className="qt-act" data-testid="queue-edit" disabled={mine} onClick={() => p.onEdit(r)}>
                  {t('common.edit')}
                </button>
                <button type="button" className="qt-act" data-testid="queue-delete" disabled={mine} onClick={() => void cancelQueued(r.q.deliveryId).then(p.onDone)}>
                  {t('queue.delete')}
                </button>
              </span>
            </li>
          ) })}
          {drag && drag.before === null && <li className="qt-end" data-drop="before" aria-hidden="true" />}
        </ul>
      )}
      {!collapsed && n > SHOWN && (
        <button type="button" className="qt-more" data-testid="queue-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t('queue.less') : t('queue.more', { n })}
        </button>
      )}
    </section>
  )
}
