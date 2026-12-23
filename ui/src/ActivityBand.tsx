// "Trabalhando" band above the queue: the turn's task list, running subagents and commands, running project actions.
// Shown only when one of those exists; the list opens on click, the task list on the pill.
import { useEffect, useState } from 'react'
import { clock } from '../../shared/chat/rows.js'
import type { ActionView, TodoView } from '../../shared/views.js'
import { getJson } from './engine.js'
import { useT } from './i18n.js'
import { StopIcon, TerminalIcon } from './icons.js'
import { runAction, useConvMeta } from './store.js'
import { DotWave, useNow } from './ToolRows.js'

const ACTIVE = ['starting', 'running', 'stopping']
const path = (convId: string) => `/api/conversations/${encodeURIComponent(convId)}/actions`

/** Running project actions: read on mount, on focus/visibility and whenever the store receives action.changed (zero polling). */
function useRunning(convId: string, on: boolean, hint: unknown): [ActionView[], () => void] {
  const [list, setList] = useState<ActionView[]>([])
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!on) return // still being created: no route yet
    let live = true
    const get = () => {
      if (document.visibilityState !== 'visible') return
      void getJson<ActionView[]>(path(convId)).then((r) => live && r.body && setList(r.body))
    }
    get()
    addEventListener('focus', get)
    document.addEventListener('visibilitychange', get)
    return () => {
      live = false
      removeEventListener('focus', get)
      document.removeEventListener('visibilitychange', get)
    }
  }, [convId, tick, on, hint])
  return [list.filter((a) => a.state === 'running'), () => setTick((n) => n + 1)]
}

export function ActivityBand({ convId }: { convId: string }) {
  const t = useT()
  const c = useConvMeta(convId)
  const [actions, reread] = useRunning(convId, !!c?.loaded, c?.actions)
  const [open, setOpen] = useState<'items' | 'todos' | null>(null)
  const turn = c?.turn && ACTIVE.includes(c.turn.state) ? c.turn : null
  const todos: TodoView[] = turn?.todos ?? []
  const now = useNow(1000, open === 'items' && actions.length > 0) // timers show only in the open project-actions list
  // Running turn commands and subagents live on the turn's own group header; the band only shows when todos or project actions exist.
  if (!todos.length && !actions.length) return null

  const stopping = turn?.state === 'stopping'
  const done = todos.filter((x) => x.state === 'done').length
  const left = Math.max(0, todos.length - done)
  const parts = actions.map((a) => a.command).filter(Boolean)
  const items = actions.map((a) => ({ key: `a:${a.name}`, action: a }))
  const stopAction = (a: ActionView) => void runAction(convId, a.name, 'stop').then(reread)

  return (
    <section className="ab" data-testid="activity-band" aria-label={t('act.working')}>
      <div className="ab-head">
        {turn && <DotWave className="ab-dotgrid" />}
        {turn && <span className="ab-label">{t('act.working')}</span>}
        {todos.length > 0 && (
          <button type="button" className="ab-pill" data-testid="todo-pill" aria-expanded={open === 'todos'} onClick={() => setOpen(open === 'todos' ? null : 'todos')}>
            <Ring done={done} n={todos.length} />
            {t('act.todos', { done, n: todos.length })}
          </button>
        )}
        {parts.length > 0 && (
          <button type="button" className="ab-more" aria-expanded={open === 'items'} title={t('act.show')} onClick={() => setOpen(open === 'items' ? null : 'items')}>
            <span aria-hidden="true">· </span>{parts.join(' · ')}
          </button>
        )}
      </div>
      {open === 'items' && items.length > 0 && (
        <ul className="ab-list" aria-label={t('act.list')}>
          {items.map(({ key, action }) => (
            <li key={key} className="ab-item" data-testid="activity-item">
              <TerminalIcon size={14} />
              <span className="ab-name">{action.command}</span>
              <span className="ab-time">{clock(now - (action.startedAt ?? now))}</span>
              <button type="button" className="btn ab-stop" data-testid="activity-stop" aria-label={t('act.stopName', { name: action.command })} onClick={() => stopAction(action)}>
                <StopIcon size={12} /> {t('common.stop')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {open === 'todos' && todos.length > 0 && (
        <div className="ab-todos">
          <div className="ab-todos-head">
            <Ring done={done} n={todos.length} size={16} />
            <span className="ab-todos-title">{t('act.remaining', { n: left })}</span>
            <button type="button" className="ab-todos-min" aria-label={t('common.close')} title={t('common.close')} onClick={() => setOpen(null)}>
              <span aria-hidden="true" />
            </button>
          </div>
          <ul className="ab-list" data-testid="todo-list" aria-label={t('act.todoList')}>
            {todos.map((x, i) => {
              const cut = stopping && x.state !== 'done'
              const state = cut ? 'cut' : x.state
              return (
                <li key={i} className="ab-todo" data-state={state}>
                  <span className="ab-mark" aria-hidden="true"><TodoMark state={state} /></span>
                  <span className="tl-sr">{t(cut ? 'act.interrupted' : x.state === 'done' ? 'act.done' : x.state === 'active' ? 'act.active' : 'act.pending')}: </span>
                  <span className="ab-name">{x.text}</span>
                  {cut && <span className="ab-cut" aria-hidden="true">{t('act.interrupted')}</span>}
                </li>
              )
            })}
          </ul>
          <p className="ab-foot">{t('act.footer', { done, n: todos.length })}</p>
        </div>
      )}
    </section>
  )
}

/** Progress ring: done / n of the circle (static, no animation). */
function Ring({ done, n, size = 14 }: { done: number; n: number; size?: number }) {
  const r = 5.5
  const c = 2 * Math.PI * r
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden="true" className="ab-ring">
      <circle cx="7" cy="7" r={r} fill="none" stroke="var(--border-strong)" strokeWidth="2" />
      <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
        strokeDasharray={`${n ? (c * done) / n : 0} ${c}`} transform="rotate(-90 7 7)" />
    </svg>
  )
}

function TodoMark({ state }: { state: TodoView['state'] | 'cut' }) {
  if (state === 'done') return (
    <svg width={15} height={15} viewBox="0 0 16 16" aria-hidden="true" className="ab-mark-svg ab-mark-done">
      <circle cx="8" cy="8" r="6.5" fill="currentColor" />
      <path d="M5.2 8.2 7.1 10.1 10.9 6.2" fill="none" stroke="var(--surface)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
  if (state === 'active') return (
    <svg width={15} height={15} viewBox="0 0 16 16" aria-hidden="true" className="ab-mark-svg ab-mark-active">
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="var(--border-strong)" strokeWidth="1.6" />
      <path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" aria-hidden="true" className="ab-mark-svg ab-mark-pending">
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.2 2.2" />
    </svg>
  )
}
