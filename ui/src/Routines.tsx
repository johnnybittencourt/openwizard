// Rotinas: scheduled prompts, each into its own conversation. Presets write the cron; "Personalizado" takes one as is.
import { clockStyle } from '../../shared/chat/rows.js'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { nextRun, parseCron } from '../../shared/cron.js'
import type { Key } from '../../shared/i18n/index.js'
import { destinationProblem, type NotifyTarget, type NotifyWhen } from '../../shared/routineNotify.js'
import { once } from '../../shared/once.js'
import type { RoutineCheckLog, RoutineCheckResult, RoutineView, StateView } from '../../shared/views.js'
import { command, enc, getJson, make, postJson } from './engine.js'
import { useT } from './i18n.js'
import { Pop } from './App.js'
import { ChatIcon, ChevronRightIcon, MoreIcon, PlayIcon, PlusIcon, ProviderMark, RoutinesIcon } from './icons.js'
import { Switch } from './Settings.js'
import { usePrefs } from './prefs.js'
import { calendar, grid, type CalItem } from '../../shared/calendar.js'
import { errorKey, useTime } from './status.js'
import { PROVIDER_NAMES, runRoutine, useEngineState } from './store.js'
import './routines.css'

export type Kind = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom'
export type Plan = { kind: Kind; hh: number; mm: number; dow: number; cron: string }
const pad = (n: number) => String(n).padStart(2, '0')

/** Preset -> cron, and back (a cron no preset writes reads as custom). */
export function toCron(p: Plan): string {
  if (p.kind === 'hourly') return `${p.mm} * * * *`
  if (p.kind === 'daily') return `${p.mm} ${p.hh} * * *`
  if (p.kind === 'weekdays') return `${p.mm} ${p.hh} * * 1-5`
  if (p.kind === 'weekly') return `${p.mm} ${p.hh} * * ${p.dow}`
  return p.cron.trim()
}
export function fromCron(cron: string): Plan {
  const base = { hh: 9, mm: 0, dow: 1, cron }
  const m = /^(\d{1,2}) (\*|\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(cron.trim())
  if (!m) return { ...base, kind: 'custom' }
  const mm = Number(m[1]), hh = m[2] === '*' ? 9 : Number(m[2])
  if (mm > 59 || hh > 23) return { ...base, kind: 'custom' }
  if (m[2] === '*') return m[3] === '*' ? { ...base, kind: 'hourly', mm } : { ...base, kind: 'custom' }
  return { ...base, hh, mm, kind: m[3] === '*' ? 'daily' : m[3] === '1-5' ? 'weekdays' : 'weekly', dow: m[3] === '*' || m[3] === '1-5' ? 1 : Number(m[3]) }
}

type RoutineInitial = { name: string; prompt: string; plan: Plan }
type TemplateSpec = { id: 'morning' | 'review' | 'deps' | 'release'; title: Key; desc: Key; prompt: Key; plan: Plan }
const TEMPLATES: readonly TemplateSpec[] = [
  { id: 'morning', title: 'rt.tpl.morning.title', desc: 'rt.tpl.morning.desc', prompt: 'rt.tpl.morning.prompt',
    plan: { kind: 'weekdays', hh: 9, mm: 0, dow: 1, cron: '0 9 * * 1-5' } },
  { id: 'review', title: 'rt.tpl.review.title', desc: 'rt.tpl.review.desc', prompt: 'rt.tpl.review.prompt',
    plan: { kind: 'daily', hh: 18, mm: 0, dow: 1, cron: '0 18 * * *' } },
  { id: 'deps', title: 'rt.tpl.deps.title', desc: 'rt.tpl.deps.desc', prompt: 'rt.tpl.deps.prompt',
    plan: { kind: 'weekly', hh: 10, mm: 0, dow: 1, cron: '0 10 * * 1' } },
  { id: 'release', title: 'rt.tpl.release.title', desc: 'rt.tpl.release.desc', prompt: 'rt.tpl.release.prompt',
    plan: { kind: 'weekly', hh: 16, mm: 0, dow: 5, cron: '0 16 * * 5' } },
]

export function Routines() {
  const t = useT()
  const s = useEngineState()
  const [editing, setEditing] = useState<string | null>(null) // routine id, or 'new'
  const [initial, setInitial] = useState<RoutineInitial | undefined>(undefined)
  const [view, setView] = useState<'list' | 'week' | 'month'>('list')
  const list = s?.routines ?? []
  const closeEditor = () => (setEditing(null), setInitial(undefined))
  const startNew = (tpl?: RoutineInitial) => (setInitial(tpl), setEditing('new'))
  const editRoutine = (id: string) => (setInitial(undefined), setEditing(id))
  const runningCount = list.filter((r) => r.runs?.[0]?.state === 'running' || r.runs?.[0]?.state === 'waiting').length
  const activeCount = list.filter((r) => r.enabled).length
  const pausedCount = list.length - activeCount
  const summaryParts = [
    ...(runningCount > 0 ? [t('rt.summary.running', { n: runningCount })] : []),
    t('rt.summary.active', { n: activeCount }),
    ...(pausedCount > 0 ? [t('rt.summary.paused', { n: pausedCount })] : []),
  ]
  return (
    <div className="body content-body" data-testid="routines">
      <div className="content">
        <div className="page-head">
          <div className="rt-head-left">
            <h2 className="page-title">{t('rt.title')}</h2>
            {list.length > 0 && (
              <span className="rt-summary" data-testid="rt-summary">{summaryParts.join(' · ')}</span>
            )}
          </div>
          <div className="page-head-actions">
            {list.length > 0 && editing === null && (
              <div className="seg" role="group" aria-label={t('rt.title')}>
                <button type="button" className="seg-opt" aria-pressed={view === 'list'} onClick={() => setView('list')}>{t('rt.viewList')}</button>
                <button type="button" className="seg-opt" aria-pressed={view === 'week'} data-testid="rt-view-week" onClick={() => setView('week')}>{t('rt.week')}</button>
                <button type="button" className="seg-opt" aria-pressed={view === 'month'} data-testid="rt-view-month" onClick={() => setView('month')}>{t('rt.month')}</button>
              </div>
            )}
            {editing !== 'new' && (
              <button className="btn primary" type="button" data-testid="routine-new" onClick={() => startNew()}><PlusIcon size={14} />{t('rt.new')}</button>
            )}
          </div>
        </div>
        <p className="muted page-desc">{t('rt.desc')}</p>
        {view !== 'list' && editing === null ? <Week key={view} list={list} mode={view} onEdit={editRoutine} /> : <>
        {editing === 'new' && <RoutineForm key={initial?.name ?? 'blank'} s={s} initial={initial} done={closeEditor} />}
        {!list.length && editing === null && (
          <section className="rt-tpl-sec" aria-label={t('rt.tpl.heading')}>
            <h3 className="rt-tpl-heading">{t('rt.tpl.heading')}</h3>
            <div className="rt-tpl-grid">
              {TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className="rt-tpl-card"
                  data-testid={`routine-tpl-${tpl.id}`}
                  onClick={() => startNew({ name: t(tpl.title), prompt: t(tpl.prompt), plan: tpl.plan })}
                >
                  <span className="rt-tpl-title">{t(tpl.title)}</span>
                  <span className="rt-tpl-desc">{t(tpl.desc)}</span>
                  <span className="rt-tpl-pill">{describe(toCron(tpl.plan), t)}</span>
                </button>
              ))}
              <button
                type="button"
                className="rt-tpl-card"
                data-blank=""
                data-testid="routine-tpl-blank"
                onClick={() => startNew()}
              >
                <span className="rt-tpl-title"><PlusIcon size={14} />{t('rt.tpl.blank.title')}</span>
                <span className="rt-tpl-desc">{t('rt.tpl.blank.desc')}</span>
              </button>
            </div>
          </section>
        )}
        {list.length > 0 && (
          <div className="rt-list">
            {list.map((r) => editing === r.id
              ? <RoutineForm key={r.id} s={s} routine={r} done={closeEditor} />
              : <RoutineCard key={r.id} r={r} s={s} onEdit={() => editRoutine(r.id)} />)}
          </div>
        )}
        </>}
      </div>
    </div>
  )
}

/** Dominant status dot for a month-view day cell. */
function dayDotState(items: readonly CalItem[]): CalItem['state'] {
  if (items.some((it) => it.state === 'failed' || it.state === 'stopped')) return 'failed'
  if (items.some((it) => it.state === 'running' || it.state === 'waiting')) return 'running'
  if (items.some((it) => it.state === 'done')) return 'done'
  return 'planned'
}

/** Calendário: one connected grid, subtle surface, today as a filled dot. Week view shows chips; month view shows up to 2 concise routine rows with +N overflow across all active days and a day popover on click. */
function Week({ list, mode, onEdit }: { list: RoutineView[]; mode: 'week' | 'month'; onEdit(id: string): void }) {
  const t = useT()
  const { lang } = usePrefs()
  const [offset, setOffset] = useState(0)
  const now = Date.now()
  const g = grid(now, mode, offset)
  const days = calendar(list, g.days, now)
  const hhmm = (at: number) => new Date(at).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hour12: clockStyle.hour12 })
  const timeRange = (it: CalItem) => `${hhmm(it.at)}${it.count > 1 ? `–${hhmm(it.end)} ×${it.count}` : ''}`
  const label = (it: CalItem) => `${timeRange(it)} ${it.name}`
  const weekdays = days.slice(0, 7).map((d) => new Date(d.start).toLocaleDateString(lang, { weekday: 'short' }).replace('.', ''))
  const title = mode === 'month' ? new Date(g.anchor).toLocaleDateString(lang, { month: 'long', year: 'numeric' })
    : `${new Date(days[0]!.start).toLocaleDateString(lang, { day: 'numeric', month: 'short' })} – ${new Date(days[6]!.start).toLocaleDateString(lang, { day: 'numeric', month: 'short' })}`
  const max = 12
  const monthMax = 2
  return (
    <div className="cal" data-testid="rt-week">
      <div className="cal-bar">
        <button type="button" className="icon-btn" aria-label={t('rt.prevWeek')} onClick={() => setOffset(offset - 1)}><ChevronLeft /></button>
        <button type="button" className="btn cal-today" onClick={() => setOffset(0)}>{t('rt.today')}</button>
        <button type="button" className="icon-btn" aria-label={t('rt.nextWeek')} onClick={() => setOffset(offset + 1)}><ChevronRight /></button>
        <span className="cal-range">{title}</span>
      </div>
      <div className="cal-grid" data-view={mode}>
        {weekdays.map((w) => <div key={w} className="cal-wd">{w}</div>)}
        {days.map((d) => {
          if (mode === 'month') {
            const totalRuns = d.items.reduce((sum, it) => sum + it.count, 0)
            const dayTitle = new Date(d.start).toLocaleDateString(lang, { weekday: 'short', day: 'numeric', month: 'short' })
            if (!d.items.length) {
              return (
                <section key={d.start} className="cal-day" data-out={!d.inPeriod || undefined}>
                  <span className="cal-date" data-today={d.isToday || undefined} aria-current={d.isToday ? 'date' : undefined}>{d.date}</span>
                </section>
              )
            }
            const dotState = dayDotState(d.items)
            const shown = d.items.slice(0, monthMax)
            const extra = totalRuns - shown.reduce((sum, it) => sum + it.count, 0)
            return (
              <section key={d.start} className="cal-day cal-day-has" data-out={!d.inPeriod || undefined}>
                <Pop
                  className="cal-day-btn"
                  align="left"
                  width={260}
                  label={`${dayTitle} · ${t('rt.calRuns', { n: totalRuns })}`}
                  title={`${dayTitle} · ${t('rt.calRuns', { n: totalRuns })}`}
                  button={
                    <>
                      <span className="cal-day-head">
                        <span className="cal-date" data-today={d.isToday || undefined} aria-current={d.isToday ? 'date' : undefined}>{d.date}</span>
                        {totalRuns > 1 && (
                          <span className="cal-day-summary">
                            <span className="cal-day-dot" data-state={dotState} aria-hidden="true" />
                            <span className="cal-day-count">{totalRuns}</span>
                          </span>
                        )}
                      </span>
                      <span className="cal-month-rows">
                        {shown.map((it) => (
                          <span key={`${it.routineId}-${it.at}-${it.state}`} className="cal-month-row">
                            <span className="cal-day-dot" data-state={it.state} aria-hidden="true" />
                            <span className="cal-month-time">{hhmm(it.at)}</span>
                            <span className="cal-month-name">{it.name}</span>
                          </span>
                        ))}
                        {extra > 0 && <span className="cal-more">+{extra}</span>}
                      </span>
                    </>
                  }
                >
                  {(close) => (
                    <div className="cal-pop" data-testid="rt-day-pop">
                      <p className="cal-pop-title">{dayTitle}</p>
                      <ul className="cal-pop-list">
                        {d.items.map((it) => (
                          <li key={`${it.routineId}-${it.at}-${it.state}`}>
                            <button type="button" className="cal-pop-item" onClick={() => (close(), onEdit(it.routineId))}>
                              <span className="cal-day-dot" data-state={it.state} aria-hidden="true" />
                              <span className="cal-pop-time">{timeRange(it)}</span>
                              <span className="cal-pop-name">{it.name}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </Pop>
              </section>
            )
          }
          return (
            <section key={d.start} className="cal-day" data-out={!d.inPeriod || undefined}>
              <span className="cal-date" data-today={d.isToday || undefined} aria-current={d.isToday ? 'date' : undefined}>{d.date}</span>
              {d.items.slice(0, max).map((it) => (
                <button key={`${it.routineId}-${it.at}`} type="button" className="cal-chip" data-state={it.state} title={label(it)} onClick={() => onEdit(it.routineId)}>
                  {label(it)}
                </button>
              ))}
              {d.items.length > max && <span className="cal-more" title={d.items.slice(max).map(label).join('\n')}>{t('rt.more', { n: d.items.length - max })}</span>}
            </section>
          )
        })}
      </div>
      <p className="muted cal-note">
        <span className="cal-note-dots" aria-hidden="true">
          <span className="cal-day-dot" data-state="planned" />
          <span className="cal-day-dot" data-state="done" />
          <span className="cal-day-dot" data-state="failed" />
        </span>
        <span>{t('rt.calNote')}</span>
      </p>
    </div>
  )
}
const ChevronLeft = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round"><path d="m15 6-6 6 6 6" /></svg>
const ChevronRight = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round"><path d="m9 6 6 6-6 6" /></svg>

type Tr = (k: Key, v?: Record<string, string | number>) => string
/** How a check that did not start the AI ended, in the person's words. */
export function checkText(l: Pick<RoutineCheckLog, 'why' | 'code'> & { n?: number }, t: Tr): string {
  return `${t(l.why ? `rt.check.${l.why}` : 'rt.check.skipped', { code: l.code ?? '?' })}${(l.n ?? 1) > 1 ? ` · ${l.n}×` : ''}`
}

function RoutineCard({ r, s, onEdit }: { r: RoutineView; s: StateView | null; onEdit(): void }) {
  const t = useT()
  const time = useTime()
  const conv = s?.conversations.find((c) => c.id === r.conversationId)
  const agent = s?.agents.find((a) => a.id === conv?.agentId)
  const latestRun = r.runs?.[0]
  const failed = conv?.lastTurn === 'failed' || latestRun?.state === 'failed'
  const why = latestRun?.state === 'failed' ? latestRun.steps.find((x) => x.state === 'failed')?.result : undefined // a sentence, or a code of old runs
  const check = r.check?.log[0] && (r.lastAt ?? 0) < r.check.log[0].at ? r.check.log[0] : undefined // the AI has not run since
  const [err, setErr] = useState<string | null>(null)
  const act = async (type: string, payload: Record<string, unknown>) => {
    const res = await command(type, { routineId: r.id, ...payload })
    setErr(res?.ok ? null : res?.code ?? 'offline')
    return res
  }
  const project = s?.projects.find((p) => p.id === conv?.projectId)
  const model = agent?.model?.split('/').pop() || (agent?.provider ? PROVIDER_NAMES[agent.provider] : undefined)
  const isRunning = latestRun?.state === 'running' || latestRun?.state === 'waiting'
  const recentRuns = (r.runs ?? []).slice(0, 12).reverse()
  const padSlots = Math.max(0, 12 - recentRuns.length)
  const chatHref = `#/c/${encodeURIComponent(r.conversationId)}`
  const waiting = !!conv?.pendingAttention
  const statusKind = waiting ? 'waiting' : isRunning ? 'running' : failed ? 'failed' : r.enabled ? 'active' : 'paused'
  const statusLabel = waiting ? t('side.waiting') : isRunning
    ? t('rt.runningNow')
    : r.enabled
      ? (r.nextAt ? time(r.nextAt) : t('rt.never'))
      : t('rt.paused')
  return (
    <article className="rt-card" data-testid="routine" data-off={!r.enabled || undefined}>
      <div className="rt-row">
        <div className="rt-icon" aria-hidden="true">
          {agent ? <ProviderMark provider={agent.provider} size={16} /> : <RoutinesIcon size={16} />}
        </div>
        <div className="rt-main">
          <div className="rt-title-line">
            <button type="button" className="rt-name" title={r.prompt} onClick={onEdit}>{r.name}</button>
            {r.quiet && <span className="rt-badge">{t('rt.quiet')}</span>}
            {failed && <span className="rt-badge" data-state="failed">{t('rt.failed')}</span>}
          </div>
          <div className="rt-meta">
            <span className="rt-meta-item">{describe(r.schedule, t)}</span>
            {agent?.persona && (
              <>
                <span className="rt-sep" aria-hidden="true">·</span>
                <span className="rt-meta-item">{agent.name}</span>
              </>
            )}
            {model && (
              <>
                <span className="rt-sep" aria-hidden="true">·</span>
                <span className="rt-meta-item">{model}</span>
              </>
            )}
            {project && (
              <>
                <span className="rt-sep" aria-hidden="true">·</span>
                <span className="rt-meta-item">{project.name}</span>
              </>
            )}
          </div>
        </div>
        <div className="rt-right">
          <div className="rt-runs" aria-label={t('flow.runs')}>
            {Array.from({ length: padSlots }, (_, idx) => (
              <span key={`empty-${idx}`} className="rt-run-tick" data-empty="" aria-hidden="true" />
            ))}
            {recentRuns.map((x) => (
              <span
                key={x.id}
                className="rt-run-tick"
                data-state={x.state}
                title={`${t(`flow.run.${x.state}` as Key)} · ${time(x.startedAt)}`}
              />
            ))}
          </div>
          <span className="rt-status" data-state={statusKind} title={r.enabled && r.nextAt ? t('rt.next', { time: time(r.nextAt) }) : statusLabel}>
            <span className="rt-status-dot" aria-hidden="true" />
            {waiting ? <a className="rt-status-text" href={chatHref}>{statusLabel}</a> : <span className="rt-status-text">{statusLabel}</span>}
          </span>
          <button
            className="btn rt-run-pill"
            type="button"
            data-testid="routine-run"
            aria-label={t('rt.runNow')}
            title={t('rt.runNow')}
            onClick={() => void runRoutine(r.id)}
          >
            <PlayIcon size={12} />
            <span>{t('rt.runNow')}</span>
          </button>
          <Switch testid="routine-enabled" label={t('rt.enabled')} on={r.enabled} onChange={(v) => void act('routine.update', { enabled: v })} />
          <div className="rt-actions">
            <a
              className="icon-btn"
              href={`#/rotinas/${encodeURIComponent(r.id)}`}
              data-testid="routine-open"
              aria-label={t('rt.flow')}
              title={t('rt.flow')}
            >
              <ChevronRightIcon size={16} />
            </a>
            {conv && <a className="icon-btn" href={chatHref} data-testid="routine-chat" aria-label={t('rt.openChat')} title={t('rt.openChat')}><ChatIcon size={16} /></a>}
            <Pop className="icon-btn" label={t('hdr.menu')} width={180} button={<MoreIcon size={16} />}>
              {(close) => (
                <div className="menu">
                  {conv && <a className="menu-item" href={chatHref} onClick={close}>{t('rt.openChat')}</a>}
                  <button className="menu-item" type="button" onClick={() => (close(), onEdit())}>{t('common.edit')}</button>
                  <button className="menu-item danger" type="button" onClick={() => (close(), confirm(t('rt.deleteAsk', { name: r.name })) && void act('routine.delete', {}))}>
                    {t('common.delete')}
                  </button>
                </div>
              )}
            </Pop>
          </div>
        </div>
      </div>
      {(r.skipped > 0 || err || check || why?.includes(' ')) && (
        <div className="rt-card-foot">
          {why?.includes(' ') && <span className="muted" data-testid="routine-why">{why}</span>}
          {check && <span className={check.state === 'failed' ? 'pop-error' : 'muted'} data-testid="routine-check-last" title={check.text}>{t('rt.check.last', { time: time(check.at), end: checkText(check, t) })}</span>}
          {r.skipped > 0 && <span className="muted">{t('rt.skipped', { n: r.skipped })}</span>}
          {err && <span className="pop-error" role="alert">{t(errorKey(err))}</span>}
        </div>
      )}
    </article>
  )
}

const DAYS = [0, 1, 2, 3, 4, 5, 6]

/** "Quando": a preset (hour, day, weekdays, week) or a five-field cron, with the next run live. */
/** Quando: cadence as buttons, weekly as day chips, a time, or a cron; the next runs underneath. */
export function ScheduleField({ plan, put }: { plan: Plan; put(p: Partial<Plan>): void }) {
  const t = useT()
  const time = useTime()
  const cron = toCron(plan)
  const parsed = parseCron(cron)
  const upcoming: number[] = []
  for (let at = Date.now(), i = 0; parsed && i < 3; i++) {
    const n = nextRun(parsed, at)
    if (!n) break
    upcoming.push(n)
    at = n
  }
  return (
    <fieldset className="rt-when">
      <legend className="rt-side-label">{t('rt.when')}</legend>
      <div className="rt-cadence" role="group">
        {(['hourly', 'daily', 'weekdays', 'weekly', 'custom'] as const).map((k) => (
          <button key={k} type="button" className="rt-chip" aria-pressed={plan.kind === k} data-testid={`routine-kind-${k}`} onClick={() => put({ kind: k, cron })}>
            {t(`rt.kind.${k}`)}
          </button>
        ))}
      </div>
      {plan.kind === 'weekly' && (
        <div className="rt-days" role="group" aria-label={t('rt.day')}>
          {DAYS.map((d) => (
            <button key={d} type="button" className="rt-day" aria-pressed={plan.dow === d} onClick={() => put({ dow: d })}>{t(`rt.dow.${d}` as Key).slice(0, 3)}</button>
          ))}
        </div>
      )}
      {plan.kind === 'hourly' && (
        <label className="rt-inline">{t('rt.atMinute')}
          <input type="number" min={0} max={59} value={plan.mm} onChange={(e) => put({ mm: Math.min(59, Math.max(0, Number(e.target.value) || 0)) })} />
        </label>
      )}
      {(plan.kind === 'daily' || plan.kind === 'weekdays' || plan.kind === 'weekly') && (
        <label className="rt-inline">{t('rt.at')}
          <input type="time" value={`${pad(plan.hh)}:${pad(plan.mm)}`}
            onChange={(e) => { const [h, m] = e.target.value.split(':').map(Number); put({ hh: h || 0, mm: m || 0 }) }} />
        </label>
      )}
      {plan.kind === 'custom' && (
        <input className="rt-cron" data-testid="routine-cron" value={plan.cron} spellCheck={false} placeholder="*/30 9-18 * * 1-5" aria-invalid={!parsed || undefined}
          aria-label={t('rt.kind.custom')} onChange={(e) => put({ cron: e.target.value })} />
      )}
      {parsed ? (
        <ul className="rt-upcoming" role="status" aria-label={t('rt.upcoming')}>
          {upcoming.length ? upcoming.map((n) => <li key={n}>{time(n)}</li>) : <li>{t('rt.never')}</li>}
        </ul>
      ) : <p className="pop-error rt-when-next" role="status">{t('error.bad_schedule')}</p>}
    </fieldset>
  )
}

export function describe(cron: string, t: (k: Key, v?: Record<string, string | number>) => string): string {
  const p = fromCron(cron)
  const at = `${pad(p.hh)}:${pad(p.mm)}`
  if (p.kind === 'hourly') return t('rt.desc.hourly', { mm: pad(p.mm) })
  if (p.kind === 'daily') return t('rt.desc.daily', { at })
  if (p.kind === 'weekdays') return t('rt.desc.weekdays', { at })
  if (p.kind === 'weekly') return t('rt.desc.weekly', { day: t(`rt.dow.${p.dow}` as Key), at })
  // "*/30 9-18 * * 1-5" -> "a cada 30 min, 9h–18h, dias úteis"; any other cron is shown as written.
  const m = /^\*\/(\d+) (\*|(\d+)-(\d+)) \* \* (\*|1-5)$/.exec(cron.trim())
  if (!m) return cron
  return [t('rt.desc.every', { n: Number(m[1]) }), m[3] && t('rt.desc.between', { a: m[3], b: m[4]! }), m[5] === '1-5' && t('rt.desc.onWeekdays')]
    .filter(Boolean).join(', ')
}

/** Editing a routine: a big name and the task in the middle, a side column with who runs it,
 *  where, when, and how it reports. */
type TargetChoice = 'off' | NotifyTarget

function RoutineForm({ s, routine, initial, done }: { s: StateView | null; routine?: RoutineView; initial?: RoutineInitial; done(): void }) {
  const t = useT()
  const { lang } = usePrefs()
  const time = useTime()
  const conv = routine && s?.conversations.find((c) => c.id === routine.conversationId)
  const agents = (s?.agents ?? []).filter((a) => {
    if (a.archived) return false
    if (routine && a.id === conv?.agentId) return true
    const acc = a.accountId ? s?.accounts?.find((x) => x.id === a.accountId) : null
    if (acc) return acc.enabled !== false
    return s?.providers.find((p) => p.id === a.provider)?.enabled !== false
  })
  const savedNotify = routine?.notify ?? null
  const [name, setName] = useState(routine?.name ?? initial?.name ?? '')
  const [prompt, setPrompt] = useState(routine?.prompt ?? initial?.prompt ?? '')
  const [agentId, setAgentId] = useState(routine ? (agents.find((a) => a.id === conv?.agentId)?.id ?? '') : agents[0]?.id ?? '') // a deleted bot leaves the choice open
  const [projectId, setProjectId] = useState('')
  const [quiet, setQuiet] = useState(routine?.quiet ?? false)
  const [plan, setPlan] = useState<Plan>(() => (routine ? fromCron(routine.schedule) : initial?.plan ?? { kind: 'daily', hh: 9, mm: 0, dow: 1, cron: '0 9 * * *' }))
  const [notifyTarget, setNotifyTarget] = useState<TargetChoice>(savedNotify?.target ?? 'off')
  const [notifyWhen, setNotifyWhen] = useState<NotifyWhen>(savedNotify?.on ?? 'failures')
  const [notifyUrl, setNotifyUrl] = useState('')
  const [changingUrl, setChangingUrl] = useState(!savedNotify)
  const [testing, setTesting] = useState(false)
  const [testRes, setTestRes] = useState<{ at: number; ok: boolean; detail?: string } | null>(null)
  const savedCheck = routine?.check ?? null
  const [checkCmd, setCheckCmd] = useState(savedCheck?.command ?? '')
  const [checkGive, setCheckGive] = useState(savedCheck?.give ?? false)
  const [checkBusy, setCheckBusy] = useState(false)
  const [checkRes, setCheckRes] = useState<RoutineCheckResult | null>(null)
  const checkDirty = checkCmd.trim() !== (savedCheck?.command ?? '') || (!!checkCmd.trim() && checkGive !== (savedCheck?.give ?? false))
  const saveCheck = (routineId: string) => command('routine.check', { routineId, command: checkCmd, give: checkGive })
  const testCheck = async () => {
    if (!routine || checkBusy) return
    setCheckBusy(true)
    const r = await postJson<RoutineCheckResult>(`/api/routines/${enc(routine.id)}/check-test`, {})
    setCheckBusy(false)
    setCheckRes(r.body?.state ? r.body : { state: 'failed', why: 'start', text: '' })
  }
  const [webhookOn, setWebhookOn] = useState(Boolean(routine?.webhook))
  const [webhookUrl, setWebhookUrl] = useState<string | null>(null)
  const [webhookBusy, setWebhookBusy] = useState(false)
  const [webhookCopied, setWebhookCopied] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const cron = toCron(plan)
  const parsed = parseCron(cron)
  const put = (p: Partial<Plan>) => setPlan((x) => ({ ...x, ...p }))
  const agent = s?.agents.find((a) => a.id === agentId)

  const trimmedUrl = notifyUrl.trim()
  const keepingSaved = !!savedNotify && !changingUrl && trimmedUrl === ''
  const urlProblem = notifyTarget !== 'off' && trimmedUrl !== '' ? destinationProblem(notifyTarget, trimmedUrl, lang) : null
  const notifyInvalid = notifyTarget !== 'off' && (trimmedUrl !== '' ? urlProblem !== null : !keepingSaved)
  const notifyDirty = savedNotify
    ? notifyTarget !== savedNotify.target || notifyWhen !== savedNotify.on || trimmedUrl !== ''
    : notifyTarget !== 'off'
  const canTest = !!routine && !!savedNotify && !notifyDirty && !testing
  const lastResult = testRes && (!routine?.notifyLast || testRes.at >= routine.notifyLast.at)
    ? testRes
    : routine?.notifyLast ?? null

  const onTargetChange = (next: TargetChoice) => {
    setNotifyTarget(next)
    setTestRes(null)
    if (next === 'slack' && savedNotify && savedNotify.host !== 'hooks.slack.com' && savedNotify.host !== 'hooks.slack-gov.com') {
      setChangingUrl(true)
    }
  }
  const buildNotify = (): string | undefined => {
    if (notifyTarget === 'off') return savedNotify ? '' : undefined
    if (trimmedUrl !== '') return JSON.stringify({ target: notifyTarget, url: trimmedUrl, on: notifyWhen })
    if (savedNotify && (notifyTarget !== savedNotify.target || notifyWhen !== savedNotify.on))
      return JSON.stringify({ target: notifyTarget, on: notifyWhen })
    return undefined
  }
  const sendTest = async () => {
    if (!routine || !canTest) return
    setTesting(true)
    const r = await postJson<{ ok: boolean; detail?: string }>(`/api/routines/${enc(routine.id)}/notify-test`, {})
    setTesting(false)
    if (r.body) setTestRes({ at: Date.now(), ok: r.body.ok, ...(r.body.detail ? { detail: r.body.detail } : {}) })
    else setTestRes({ at: Date.now(), ok: false, detail: t(errorKey(r.code ?? 'offline')) })
  }

  const loadWebhookUrl = async (id: string): Promise<string | null> => {
    const r = await getJson<{ url: string | null }>(`/api/routines/${enc(id)}/webhook`)
    return r.body?.url ?? null
  }
  useEffect(() => {
    setWebhookOn(Boolean(routine?.webhook))
  }, [routine?.webhook])
  useEffect(() => {
    if (!routine || !routine.webhook) {
      setWebhookUrl(null)
      return
    }
    let cancelled = false
    void loadWebhookUrl(routine.id).then((url) => {
      if (!cancelled) setWebhookUrl(url)
    })
    return () => {
      cancelled = true
    }
  }, [routine?.id, routine?.webhook])

  const toggleWebhook = async (next: boolean) => {
    setWebhookCopied(false)
    if (!routine) {
      setWebhookOn(next)
      return
    }
    if (webhookBusy) return
    setWebhookBusy(true)
    setErr(null)
    const r = await command('routine.update', { routineId: routine.id, webhook: next ? 'on' : 'off' })
    if (!r?.ok) {
      setWebhookBusy(false)
      setErr(r?.code ?? 'offline')
      return
    }
    setWebhookOn(next)
    setWebhookUrl(next ? await loadWebhookUrl(routine.id) : null)
    setWebhookBusy(false)
  }
  const rotateWebhook = async () => {
    if (!routine || webhookBusy) return
    if (!confirm(t('rt.webhook.rotateAsk'))) return
    setWebhookCopied(false)
    setWebhookBusy(true)
    setErr(null)
    const r = await command('routine.update', { routineId: routine.id, webhook: 'rotate' })
    if (!r?.ok) {
      setWebhookBusy(false)
      setErr(r?.code ?? 'offline')
      return
    }
    setWebhookUrl(await loadWebhookUrl(routine.id))
    setWebhookBusy(false)
  }
  const copyWebhook = () => {
    if (!webhookUrl) return
    void navigator.clipboard.writeText(webhookUrl).then(
      () => {
        setWebhookCopied(true)
        setTimeout(() => setWebhookCopied(false), 1500)
      },
      () => {},
    )
  }

  const made = useRef<{ id: string; projectId: string } | null>(null) // the last try: Salvar again finishes that one
  const save = async () => {
    const notify = buildNotify()
    if (routine) {
      const r = await command('routine.update', {
        routineId: routine.id, name, prompt, schedule: cron, quiet,
        ...(agentId && agentId !== conv?.agentId ? { agentId } : {}),
        ...(notify !== undefined ? { notify } : {}),
      })
      const c = r?.ok && checkDirty ? await saveCheck(routine.id) : r
      if (c?.ok) return done()
      setErr(c?.code ?? 'offline')
      return
    }
    if (made.current && made.current.projectId !== projectId) { // a routine stays in the project it was made in: what that try may have made goes
      const gone = await command('routine.delete', { routineId: made.current.id })
      if (!gone?.ok && gone?.code !== 'not_found') return setErr(gone?.code ?? 'offline')
      made.current = null
    }
    const { id: newId } = (made.current ??= { id: crypto.randomUUID(), projectId })
    const r = await make('routine', { routineId: newId, name, prompt, schedule: cron, quiet, agentId }, projectId ? { projectId } : {})
    if (!r?.ok) return setErr(r?.code ?? 'offline')
    if (notify || webhookOn) {
      const u = await command('routine.update', {
        routineId: newId,
        ...(notify ? { notify } : {}),
        ...(webhookOn ? { webhook: 'on' } : {}),
      })
      if (!u?.ok) return setErr(u?.code ?? 'offline')
    }
    if (checkCmd.trim()) {
      const c = await saveCheck(newId)
      if (!c?.ok) return setErr(c?.code ?? 'offline')
    }
    location.hash = `#/rotinas/${encodeURIComponent(newId)}` // straight into its flow
  }
  return (
    <form className="card rt-editor" data-testid="routine-form" onSubmit={(e: FormEvent) => (e.preventDefault(), void once('routine', save))} onKeyDown={(e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        done()
      }
    }}>
      <div className="rt-ed-main">
        <input className="rt-ed-name" autoFocus required value={name} placeholder={t('rt.namePh')} aria-label={t('rt.name')} onChange={(e) => setName(e.target.value)} />
        <label className="rt-ed-prompt">
          <span className="rt-side-label">{t('rt.prompt')}</span>
          <textarea required value={prompt} placeholder={t('rt.promptPh')} onChange={(e) => setPrompt(e.target.value)} />
          <span className="muted rt-ed-hint">{t('rt.promptHint')}</span>
        </label>
      </div>
      <aside className="rt-ed-side">
        <div className="rt-side-block">
          <span className="rt-side-label">{t('rt.agent')}</span>
          <span className="rt-select">
            {agent && <ProviderMark provider={agent.provider} size={14} />}
            <select data-testid="routine-agent" value={agentId} onChange={(e) => setAgentId(e.target.value)} required aria-label={t('rt.agent')}>
              {!agentId && <option value="" disabled>{t('rt.pickAgent')}</option>}
              {agents.map((a) => <option key={a.id} value={a.id}>{a.provider ? `${a.name} · ${PROVIDER_NAMES[a.provider]}` : a.name}</option>)}
            </select>
          </span>
        </div>
        {!routine && (
          <div className="rt-side-block">
            <span className="rt-side-label">{t('rt.project')}</span>
            <span className="rt-select">
              <select value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label={t('rt.project')}>
                <option value="">{t('side.noProject')}</option>
                {(s?.projects ?? []).filter((p) => !p.archived).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </span>
          </div>
        )}
        <div className="rt-side-block"><ScheduleField plan={plan} put={put} /></div>
        <div className="rt-side-block rt-quiet">
          <span>
            <span className="rt-quiet-title">{t('rt.quiet')}</span>
            <span className="muted">{t('rt.quietDesc')}</span>
          </span>
          <Switch testid="routine-quiet" label={t('rt.quiet')} on={quiet} onChange={setQuiet} />
        </div>
        <div className="rt-side-block" data-testid="routine-check">
          <span className="rt-side-label">{t('rt.check.title')}</span>
          <input className="rt-notify-url" type="text" spellCheck={false} autoComplete="off" value={checkCmd} placeholder={t('rt.check.ph')} aria-label={t('rt.check.command')}
            data-testid="routine-check-command" onChange={(e) => (setCheckCmd(e.target.value), setCheckRes(null))} />
          <span className="muted rt-notify-hint">{t('rt.check.hint')}</span>
          {savedCheck?.off && !checkDirty && (
            <div className="rt-check-off" role="note">
              <span>{t('rt.check.off')}</span>
              <button type="button" className="btn" data-testid="routine-check-allow" onClick={() => void saveCheck(routine!.id).then((r) => setErr(r?.ok ? null : r?.code ?? 'offline'))}>{t('rt.check.allow')}</button>
            </div>
          )}
          {!!checkCmd.trim() && (
            <>
              <div className="rt-webhook-toggle">
                <span className="rt-quiet-title">{t('rt.check.give')}</span>
                <Switch testid="routine-check-give" label={t('rt.check.give')} on={checkGive} onChange={setCheckGive} />
              </div>
              <div className="rt-notify-actions">
                <button type="button" className="btn" data-testid="routine-check-test" disabled={!savedCheck || checkDirty || checkBusy}
                  title={!savedCheck || checkDirty ? t('rt.notify.saveFirst') : undefined} onClick={() => void testCheck()}>
                  {t(checkBusy ? 'rt.check.testing' : 'rt.check.test')}
                </button>
              </div>
              {checkRes && (
                <div role="status" data-testid="routine-check-result">
                  <p className={checkRes.state === 'failed' ? 'pop-error rt-notify-last' : 'muted rt-notify-last'}>{checkRes.state === 'passed' ? t('rt.check.passed') : checkText(checkRes, t)}</p>
                  {checkRes.text && <pre className="rt-webhook-curl rt-check-out">{checkRes.text}</pre>}
                </div>
              )}
            </>
          )}
        </div>
        <div className="rt-side-block rt-notify" data-testid="routine-notify">
          <span className="rt-side-label">{t('rt.notify.title')}</span>
          <span className="rt-select">
            <select aria-label={t('rt.notify.target')} value={notifyTarget} onChange={(e) => onTargetChange(e.target.value as TargetChoice)}>
              <option value="off">{t('rt.notify.none')}</option>
              <option value="slack">{t('rt.notify.slack')}</option>
              <option value="teams">{t('rt.notify.teams')}</option>
              <option value="webhook">{t('rt.notify.webhook')}</option>
            </select>
          </span>
          {notifyTarget !== 'off' && (
            <>
              {keepingSaved && savedNotify ? (
                <div className="rt-notify-saved">
                  <code className="rt-notify-host">{savedNotify.host}</code>
                  <button type="button" className="link-btn" onClick={() => setChangingUrl(true)}>
                    {t('rt.notify.changeUrl')}
                  </button>
                </div>
              ) : (
                <div className="rt-notify-url-wrap">
                  <input
                    className="rt-notify-url"
                    type="password"
                    autoComplete="off"
                    value={notifyUrl}
                    placeholder="https://"
                    aria-label={t('rt.notify.url')}
                    aria-invalid={!!urlProblem || undefined}
                    onChange={(e) => setNotifyUrl(e.target.value)}
                  />
                  {savedNotify && (
                    <button type="button" className="link-btn" onClick={() => (setNotifyUrl(''), setChangingUrl(false))}>
                      {t('rt.notify.keepUrl')}
                    </button>
                  )}
                </div>
              )}
              {urlProblem && <p className="pop-error rt-notify-err" role="alert">{urlProblem}</p>}
              <span className="muted rt-notify-hint">{t(`rt.notify.hint.${notifyTarget}`)}</span>
              <label className="rt-notify-when">
                <span className="rt-side-label">{t('rt.notify.when')}</span>
                <span className="rt-select">
                  <select
                    aria-label={t('rt.notify.when')}
                    value={notifyWhen}
                    onChange={(e) => setNotifyWhen(e.target.value === 'always' ? 'always' : 'failures')}
                  >
                    <option value="failures">{t('rt.notify.failures')}</option>
                    <option value="always">{t('rt.notify.always')}</option>
                  </select>
                </span>
              </label>
              <div className="rt-notify-actions">
                <button
                  type="button"
                  className="btn"
                  data-testid="routine-notify-test"
                  disabled={!canTest}
                  title={!canTest && !testing ? t('rt.notify.saveFirst') : undefined}
                  onClick={() => void sendTest()}
                >
                  {t(testing ? 'rt.notify.testing' : 'rt.notify.test')}
                </button>
              </div>
              {lastResult && (
                <p className={lastResult.ok ? 'muted rt-notify-last' : 'pop-error rt-notify-last'} role="status">
                  {lastResult.ok
                    ? t('rt.notify.lastOk', { time: time(lastResult.at) })
                    : t('rt.notify.lastFail', { time: time(lastResult.at), detail: lastResult.detail ?? t('rt.notify.testFail') })}
                </p>
              )}
            </>
          )}
        </div>
        <div className="rt-side-block rt-webhook" data-testid="routine-webhook">
          <span className="rt-side-label">{t('rt.webhook.title')}</span>
          <div className="rt-webhook-toggle">
            <span className="rt-quiet-title">{t('rt.webhook.enable')}</span>
            <Switch testid="routine-webhook-enabled" label={t('rt.webhook.enable')} on={webhookOn} onChange={(v) => void toggleWebhook(v)} />
          </div>
          {webhookOn && (
            routine ? (
              <>
                <div className="rt-webhook-url-row">
                  <input
                    className="rt-webhook-url"
                    type="text"
                    readOnly
                    value={webhookUrl ?? ''}
                    placeholder={t('common.loading')}
                    aria-label={t('rt.webhook.url')}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className="btn"
                    data-testid="routine-webhook-copy"
                    disabled={!webhookUrl}
                    onClick={copyWebhook}
                    aria-live="polite"
                  >
                    {t(webhookCopied ? 'common.copied' : 'common.copy')}
                  </button>
                </div>
                <div className="rt-webhook-actions">
                  <button
                    type="button"
                    className="link-btn"
                    data-testid="routine-webhook-rotate"
                    disabled={webhookBusy}
                    onClick={() => void rotateWebhook()}
                  >
                    {t('rt.webhook.rotate')}
                  </button>
                </div>
                {webhookUrl && (
                  <pre className="rt-webhook-curl" aria-label={t('rt.webhook.example')}>
                    <code>{`curl -X POST -H "content-type: application/json" -d '{"exemplo":1}' ${webhookUrl}`}</code>
                  </pre>
                )}
              </>
            ) : (
              <span className="muted rt-webhook-note">{t('rt.webhook.saveFirst')}</span>
            )
          )}
          {webhookOn && <span className="muted rt-webhook-note">{t('rt.webhook.note')}</span>}
        </div>
      </aside>
      <footer className="rt-ed-foot">
        {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}
        <span className="rt-gap" />
        <button className="btn ghost" type="button" onClick={done}>{t('common.cancel')}</button>
        <button className="btn primary" type="submit" data-testid="routine-save" disabled={!parsed || notifyInvalid || !agentId}>{t(routine ? 'common.save' : 'rt.create')}</button>
      </footer>
    </form>
  )
}
