// The reply of a plan turn: PLANO badge, its title, the plan (collapsed when long) and, on the latest plan with nothing sent
// since, Implementar / Refinar / Cancelar. After a choice a seal says what happened.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { drafts } from '../../shared/chat/drafts.js'
import type { TurnRow } from '../../shared/chat/rows.js'
import { en, pt } from '../../shared/i18n/e3/timeline.js'
import type { AgentView } from '../../shared/views.js'
import { Pop } from './App.js'
import { useT } from './i18n.js'
import { CheckIcon, ListChecksIcon, MoreIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { focusComposer, forkFrom } from './RewindDialog.js'
import { appNow, copyText, send, setPlan, useStore } from './store.js'

const LONG = 20 // lines before the card collapses
const COUNT = 10 // s, "Implementar · 8 s" (setting "Mostrar o plano antes de tarefas longas")
const IMPLEMENT = new Set([pt['plan.implementText'], en['plan.implementText']])
const HEADING = /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m

// Cancelar leaves nothing in the engine: remembered on this device (ponytail: last 50 plan turns).
const KEY = 'openwizard.planCancelled'
const cancelled: string[] = (() => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
})()
function cancel(turnId: string): void {
  cancelled.push(turnId)
  cancelled.splice(0, cancelled.length - 50)
  try {
    localStorage.setItem(KEY, JSON.stringify(cancelled))
  } catch {
    // storage blocked: this page remembers it
  }
}

type Seal = 'sealDone' | 'sealRefined' | 'sealCancelled'

export function PlanCard({ r, convId, agent, children }: { r: TurnRow; convId: string; agent: AgentView | null; children(row: TurnRow): ReactNode }) {
  const t = useT()
  const { planFirst, resolvedMotion } = usePrefs()
  const [open, setOpen] = useState(false)
  const [, bump] = useState(0)
  const [left, setLeft] = useState<number | null>(null) // countdown seconds
  const text = r.m?.text ?? ''
  const head = HEADING.exec(text)
  const title = head?.[1]?.replace(/[*_`]+/g, '') || t('plan.title')
  // The heading became the title: the body leaves it out once.
  let cut = !!head
  const row = cut ? { ...r, items: r.items.map((i) => (cut && i.k === 'text' && i.text.includes(head![0]) ? ((cut = false), { ...i, text: i.text.replace(head![0], '') }) : i)) } : r

  // What happened next: the person's next message after the plan, or the next turn.
  const n = r.m?.n ?? Infinity
  const nextPerson = useStore(({ convs: { [convId]: c } }) => c?.messages.find((x) => x.author === 'person' && x.n > n)?.text ?? c?.pending[0]?.text)
  const start = r.sum?.startedAt ?? r.at
  const nextTurn = useStore((app) => Object.values(app.convs[convId]?.turns ?? {}).filter((x) => x.startedAt > start).sort((a, b) => a.startedAt - b.startedAt)[0])
  const working = useStore((app) => !!app.convs[convId]?.turn)
  const seal: Seal | null = cancelled.includes(r.id) ? 'sealCancelled' : nextPerson !== undefined && IMPLEMENT.has(nextPerson.trim()) ? 'sealDone'
    : nextTurn?.plan ? 'sealRefined' : null
  const done = !r.active && !!r.m && r.m.status !== 'streaming'
  const footer = done && r.sum?.state !== 'failed' && nextPerson === undefined && !nextTurn && !seal && !working

  const implement = () => {
    setLeft(null)
    setPlan(convId, false)
    void send({ convId, agentId: agent?.id ?? '', text: t('plan.implementText'), attachments: [] })
  }
  const refine = () => (setLeft(null), setPlan(convId, true), focusComposer())
  // Cancelar: the request goes back to the box (before what it had), planning off.
  const back = () => {
    setLeft(null)
    const anchor = r.sum?.anchorN ?? n
    const before = (appNow().convs[convId]?.messages ?? []).filter((x) => x.n <= anchor && x.id !== r.m?.id) // live summaries have no anchor: skip the plan itself
    let i = before.length
    while (i > 0 && before[i - 1]!.author === 'person') i--
    const request = before.slice(i).map((x) => x.text).join('\n\n')
    setPlan(convId, false, [request, drafts.get(convId)?.text ?? ''].filter((x) => x.trim()).join('\n\n'))
    cancel(r.id)
    bump((k) => k + 1)
    focusComposer()
  }
  const elsewhere = async () => {
    if (!r.m) return
    const id = await forkFrom(convId, r.m.id)
    if (id) void send({ convId: id, agentId: agent?.id ?? '', text: t('plan.implementText'), attachments: [] })
  }
  const copy = () => copyText(text)
  const download = () => {
    const href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
    Object.assign(document.createElement('a'), { href, download: `${t('plan.file')}.md` }).click()
    setTimeout(() => URL.revokeObjectURL(href), 60_000)
  }

  // "Implementar · 8 s": only for a plan that just arrived here, with the setting on, while the window is visible; any touch stops it.
  const sawWork = useRef(r.active || Date.now() - (r.sum?.endedAt ?? 0) < 5000) // or it ended just now (the card came with the end)
  useEffect(() => void (r.active && (sawWork.current = true)), [r.active])
  useEffect(() => void (footer && planFirst && sawWork.current && ((sawWork.current = false), setLeft(COUNT))), [footer, planFirst])
  const counting = left !== null
  useEffect(() => {
    if (!counting) return
    const tick = setInterval(() => document.visibilityState === 'visible' && setLeft((s) => (s === null ? null : s - 1)), 1000)
    const stop = () => setLeft(null)
    const evs = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const
    for (const e of evs) addEventListener(e, stop, { capture: true, passive: true })
    return () => (clearInterval(tick), evs.forEach((e) => removeEventListener(e, stop, { capture: true })))
  }, [counting])
  useEffect(() => void (left !== null && left <= 0 && implement()), [left])
  useEffect(() => void (!footer && setLeft(null)), [footer])

  const long = text.split('\n').length > LONG
  const shut = long && !open && !r.active
  return (
    <div className="tl-card plan" data-testid="plan-card" data-wide data-seal={seal ?? undefined}>
      <div className="plan-head">
        <span className="plan-icon" aria-hidden="true"><ListChecksIcon size={14} /></span>
        <div className="plan-head-text">
          <span className="plan-badge">{t('plan.badge')}</span>
          <span className="plan-title">{title}</span>
        </div>
        {seal && <span className="plan-seal" data-seal={seal}>{seal === 'sealDone' && <CheckIcon size={12} />}{t(`plan.${seal}`)}</span>}
        {done && (
          <Pop className="tl-act plan-more" testid="plan-menu" label={t('plan.menu')} button={<MoreIcon size={16} />} width={260}>
            {(close) => (
              <div className="menu" role="menu" aria-label={t('plan.menu')}>
                <button type="button" className="menu-item" role="menuitem" onClick={() => (close(), void copy())}>{t('common.copy')}</button>
                <button type="button" className="menu-item" role="menuitem" onClick={() => (close(), download())}>{t('plan.download')}</button>
                <button type="button" className="menu-item" role="menuitem" onClick={() => (close(), void elsewhere())}>{t('plan.newConv')}</button>
              </div>
            )}
          </Pop>
        )}
      </div>
      <div className="plan-body" data-shut={shut || undefined}>{children(row)}</div>
      {long && !r.active && (
        <button type="button" className="tl-more plan-expand" aria-expanded={!shut} onClick={() => setOpen(!open)}>{t(shut ? 'plan.expand' : 'plan.collapse')}</button>
      )}
      {footer && (
        <div className="plan-foot">
          <button type="button" className="btn ghost plan-cancel-btn" data-testid="plan-cancel" onClick={back}>{t('common.cancel')}</button>
          <div className="plan-foot-main">
            <button type="button" className="btn" data-testid="refine" onClick={refine}>{t('plan.refine')}</button>
            <button type="button" className="btn primary plan-go" data-testid="implement" data-counting={counting || undefined}
              onClick={implement}>
              {counting && resolvedMotion !== 'reduce' && <span className="plan-fill" aria-hidden="true" style={{ width: `${((COUNT - left) / COUNT) * 100}%` }} />}
              <span>{counting ? t('plan.implementIn', { s: left }) : t('plan.implement')}</span>
            </button>
          </div>
          <span className="tl-sr" role="status">{left === COUNT ? t('plan.implementIn', { s: COUNT }) : ''}</span>
        </div>
      )}
    </div>
  )
}
