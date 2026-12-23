// Home screen below the new-chat composer, once there is a chat: the 52-week activity heatmap, then recent chats, Segundo Cérebro and this month.
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { activityWeeks, monthDelta, type ActivityCell } from '../../shared/home.js'
import { listed } from '../../shared/threadState.js'
import { enc, getJson } from './engine.js'
import { useT } from './i18n.js'
import { usePrefs } from './prefs.js'
import { ago } from './Sidebar.js'
import { onBrainChanged, useEngineState } from './store.js'
import './home.css'

type NoteSummary = { path: string; title: string; mtime: number; tags: string[] }

function formatDayKey(ts: number): string {
  const d = new Date(ts)
  const y = String(d.getFullYear()).padStart(4, '0')
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function formatDayLabel(dayKey: string, lang: string): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  if (!y || !m || !d) return dayKey
  return new Date(y, m - 1, d).toLocaleDateString(lang, { day: 'numeric', month: 'short', year: 'numeric' })
}

function formatDelta(d: { current: number; percent: number | null }, newLabel: string): string {
  if (d.percent === null) return d.current > 0 ? newLabel : ''
  return `${d.percent > 0 ? '+' : ''}${d.percent}%`
}

function heatLevel(count: number, peak: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || peak <= 0) return 0
  const r = count / peak
  if (r <= 0.25) return 1
  if (r <= 0.5) return 2
  if (r <= 0.75) return 3
  return 4
}

export function HomeCards({ scope }: { scope: string | null }) {
  const t = useT()
  const { lang } = usePrefs()
  const state = useEngineState()
  const sc = scope ?? 'geral'

  const [notes, setNotes] = useState<NoteSummary[]>([])
  const [brainTick, setBrainTick] = useState(0)
  const [activeDay, setActiveDay] = useState<string | null>(null)

  useEffect(() => onBrainChanged((x) => x === sc && setBrainTick((k) => k + 1)), [sc])

  useEffect(() => {
    let live = true
    void getJson<{ notes: NoteSummary[] }>(`/api/brain/notes?scope=${enc(sc)}`).then((r) => {
      if (live) setNotes(r.body?.notes ?? [])
    })
    return () => {
      live = false
    }
  }, [sc, brainTick])

  const allConvs = useMemo(
    () => listed((state?.conversations ?? []).filter((c) => !c.archived)), // workers count with their parent, not on their own
    [state?.conversations],
  )
  const convs = useMemo(
    () => allConvs.filter((c) => scope === null || c.projectId === scope),
    [allConvs, scope],
  )
  const sorted = useMemo(
    () => [...convs].sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0)),
    [convs],
  )
  const recent = sorted.slice(0, 3)

  const [now] = useState(Date.now)
  const convTimes = useMemo(
    () => convs.map((c) => c.lastMessageAt).filter((ts): ts is number => ts !== null),
    [convs],
  )
  const noteTimes = useMemo(() => notes.map((n) => n.mtime), [notes])

  const weeks = useMemo(() => activityWeeks(convTimes, 52, now), [convTimes, now])
  const peak = useMemo(() => {
    let max = 0
    for (const col of weeks) {
      for (const cell of col) {
        if (cell && cell.count > max) max = cell.count
      }
    }
    return max
  }, [weeks])

  // Per-day distinct projects from the conversations already in state.
  const projectsByDay = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const c of convs) {
      if (c.lastMessageAt === null || !c.projectId) continue
      const key = formatDayKey(c.lastMessageAt)
      let set = map.get(key)
      if (!set) {
        set = new Set<string>()
        map.set(key, set)
      }
      set.add(c.projectId)
    }
    return map
  }, [convs])

  // Month labels along the top of the 52-week grid.
  const monthLabels = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(lang, { month: 'short' })
    const out: { col: number; label: string }[] = []
    let lastMonth = -1
    for (let wi = 0; wi < weeks.length; wi++) {
      const first = weeks[wi]?.find((c): c is ActivityCell => c !== null)
      if (!first) continue
      const [y, m, d] = first.day.split('-').map(Number)
      if (!y || !m || !d) continue
      if (m !== lastMonth) {
        // Avoid crowding the first label if month changes on column 1.
        if (out.length === 1 && wi - out[0]!.col < 3) out.pop()
        const raw = fmt.format(new Date(y, m - 1, d)).replace(/\.$/, '')
        const label = raw.charAt(0).toUpperCase() + raw.slice(1)
        out.push({ col: wi, label })
        lastMonth = m
      }
    }
    return out
  }, [weeks, lang])

  const cellByDay = useMemo(() => {
    const map = new Map<string, ActivityCell>()
    for (const col of weeks) {
      for (const cell of col) {
        if (cell) map.set(cell.day, cell)
      }
    }
    return map
  }, [weeks])

  const chatMonth = useMemo(() => monthDelta(convTimes, now), [convTimes, now])
  const noteMonth = useMemo(() => monthDelta(noteTimes, now), [noteTimes, now])

  const hasData = convs.length > 0 || notes.length > 0
  const chatSummary = t('home.chatCount', { n: convs.length })
  const noteSummary = t('home.noteCount', { n: notes.length })
  const newLabel = t('home.new')
  const chatDelta = formatDelta(chatMonth, newLabel)
  const noteDelta = formatDelta(noteMonth, newLabel)

  const hoveredCell = activeDay ? cellByDay.get(activeDay) ?? null : null
  const hoveredProjects = activeDay ? (projectsByDay.get(activeDay)?.size ?? 0) : 0

  // Roving focus inside the heatmap: keep a single Tab stop on the most recent non-null day.
  const latestDay = useMemo(() => {
    for (let wi = weeks.length - 1; wi >= 0; wi--) {
      const col = weeks[wi]!
      for (let di = col.length - 1; di >= 0; di--) {
        if (col[di]) return col[di]!.day
      }
    }
    return null
  }, [weeks])

  const onGridKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']
    if (!keys.includes(e.key)) return
    const target = e.target as HTMLElement | null
    const day = target?.dataset.day
    if (!day) return
    let curW = -1
    let curD = -1
    for (let wi = 0; wi < weeks.length; wi++) {
      const di = weeks[wi]!.findIndex((c) => c?.day === day)
      if (di >= 0) {
        curW = wi
        curD = di
        break
      }
    }
    if (curW < 0) return
    const nextW = curW + (e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0)
    const nextD = curD + (e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0)
    const next = weeks[nextW]?.[nextD]
    if (!next) return
    e.preventDefault()
    setActiveDay(next.day)
    const el = e.currentTarget.querySelector<HTMLElement>(`[data-day="${next.day}"]`)
    el?.focus()
  }

  const dayDetailText = (cell: ActivityCell, projCount: number): string => {
    if (cell.count === 0) return t('home.dayEmpty')
    const convText = t('home.dayConvs', { n: cell.count })
    return projCount > 0 ? `${convText} · ${t('home.dayProjects', { n: projCount })}` : convText
  }

  return (
    <div className="home-cards" data-testid="home-cards">
      {convs.length > 0 && <section className="home-surface home-activity" data-testid="home-activity" data-empty={peak === 0 || undefined}>
        <header className="home-head">
          <div className="home-head-left">
            <h3 className="home-title">{t('home.activity')}</h3>
            <span className="home-aside">{`${chatSummary} · ${noteSummary}`}</span>
          </div>
          {peak > 0 && (hoveredCell ? (
            <div className="home-day-card" data-testid="home-day-card" role="status" aria-live="polite">
              <span className="home-day-date">{formatDayLabel(hoveredCell.day, lang)}</span>
              <span className="home-day-sep" aria-hidden="true">·</span>
              <span className="home-day-detail">{dayDetailText(hoveredCell, hoveredProjects)}</span>
            </div>
          ) : (
            <div className="home-legend" aria-hidden="true">
              <span className="home-legend-label">{t('home.less')}</span>
              {([0, 1, 2, 3, 4] as const).map((lv) => (
                <span key={lv} className="home-swatch" data-level={lv} />
              ))}
              <span className="home-legend-label">{t('home.moreLevel')}</span>
            </div>
          ))}
        </header>

        {peak === 0 ? (
          <p className="home-activity-empty">{t('home.recentEmpty')}</p>
        ) : (
        <div className="home-heatmap-scroll">
          <div
            className="home-heatmap-wrap"
            onMouseLeave={() => setActiveDay(null)}
            onKeyDown={onGridKeyDown}
          >
            <div className="home-months" aria-hidden="true">
              {monthLabels.map((m) => (
                <span key={`${m.col}-${m.label}`} className="home-month" style={{ gridColumnStart: m.col + 1 }}>
                  {m.label}
                </span>
              ))}
            </div>
            <div className="home-heatmap-body">
              <div className="home-weekdays" aria-hidden="true">
                <span className="home-wd" style={{ gridRowStart: 2 }}>{t('home.wd.mon')}</span>
                <span className="home-wd" style={{ gridRowStart: 4 }}>{t('home.wd.wed')}</span>
                <span className="home-wd" style={{ gridRowStart: 6 }}>{t('home.wd.fri')}</span>
              </div>
              <div
                className="home-heatmap"
                role="grid"
                aria-label={t('home.activityAria', { chats: chatSummary, notes: noteSummary })}
              >
                {weeks.map((week, wi) => (
                  <div key={wi} className="home-week" role="row">
                    {week.map((cell, di) => {
                      if (cell === null) {
                        return <span key={di} className="home-cell home-cell-future" aria-hidden="true" />
                      }
                      const lv = heatLevel(cell.count, peak)
                      const projCount = projectsByDay.get(cell.day)?.size ?? 0
                      const label = `${formatDayLabel(cell.day, lang)}: ${dayDetailText(cell, projCount)}`
                      const isTabStop = (activeDay ?? latestDay) === cell.day
                      return (
                        <button
                          key={cell.day}
                          type="button"
                          className="home-cell"
                          data-day={cell.day}
                          data-level={lv}
                          data-active={activeDay === cell.day || undefined}
                          tabIndex={isTabStop ? 0 : -1}
                          aria-label={label}
                          title={label}
                          onMouseEnter={() => setActiveDay(cell.day)}
                          onFocus={() => setActiveDay(cell.day)}
                          onBlur={(e) => {
                            if (!e.currentTarget.closest('.home-heatmap-wrap')?.contains(e.relatedTarget as Node | null)) {
                              setActiveDay(null)
                            }
                          }}
                        />
                      )
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
        )}
      </section>}

      {hasData && (
        <div className="home-row">
          <section className="home-surface home-mini" data-testid="home-recent">
            <header className="home-head">
              <h3 className="home-title">{t('home.recent')}</h3>
              {sorted.length > recent.length && (
                <span className="home-aside">{t('home.more', { n: sorted.length - recent.length })}</span>
              )}
            </header>
            {recent.length === 0 ? (
              <p className="home-activity-empty">{t('home.recentEmpty')}</p>
            ) : (
              <ul className="home-recent">
                {recent.map((c) => (
                  <li key={c.id}>
                    <a className="home-recent-link" href={`#/c/${encodeURIComponent(c.id)}`} title={c.title || t('chat.newTitle')}>
                      <span className="home-recent-title">{c.title || t('chat.newTitle')}</span>
                      {c.lastMessageAt !== null && (
                        <span className="home-recent-time">{ago(c.lastMessageAt, now, lang)}</span>
                      )}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="home-surface home-mini" data-testid="home-brain">
            <header className="home-head">
              <h3 className="home-title">{t('home.brain')}</h3>
              <a className="home-open" href="#/cerebro">{t('home.open')}</a>
            </header>
            <BrainMini notes={notes} empty={t('home.brainEmpty')} />
          </section>

          <section className="home-surface home-mini" data-testid="home-stats">
            <header className="home-head">
              <h3 className="home-title">{t('home.thisMonth')}</h3>
            </header>
            <dl className="home-month-list">
              <div className="home-month-row">
                <dt>{t('home.chats')}</dt>
                <dd><strong>{chatMonth.current}</strong>{chatDelta && <span className="home-stat-delta">{chatDelta}</span>}</dd>
              </div>
              <div className="home-month-row">
                <dt>{t('home.notes')}</dt>
                <dd><strong>{noteMonth.current}</strong>{noteDelta && <span className="home-stat-delta">{noteDelta}</span>}</dd>
              </div>
            </dl>
          </section>
        </div>
      )}
    </div>
  )
}

/** Small static graph of the latest notes: one dot per note, a line between notes that share a tag. */
function BrainMini({ notes, empty }: { notes: NoteSummary[]; empty: string }) {
  const shown = useMemo(() => [...notes].sort((a, b) => b.mtime - a.mtime).slice(0, 12), [notes])
  if (shown.length === 0) return <p className="home-activity-empty home-brain-empty">{empty}</p>
  // ponytail: positions from a path hash, stable between renders; a real layout lives on the Cérebro page.
  const pos = shown.map((n) => {
    let h = 0
    for (let i = 0; i < n.path.length; i++) h = (h * 31 + n.path.charCodeAt(i)) >>> 0
    return { x: 12 + (h % 176), y: 10 + ((h >>> 8) % 44) }
  })
  if (shown.length === 1) pos[0] = { x: 100, y: 32 }
  const links: [number, number][] = []
  for (let i = 0; i < shown.length; i++) {
    for (let j = i + 1; j < shown.length; j++) {
      if (shown[i]!.tags.some((tg) => shown[j]!.tags.includes(tg))) links.push([i, j])
    }
  }
  return (
    <a className="home-brain" href="#/cerebro" title={shown[0]!.title}>
      <svg className="home-brain-graph" viewBox="0 0 200 64" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        {links.map(([a, b]) => (
          <line key={`${a}-${b}`} x1={pos[a]!.x} y1={pos[a]!.y} x2={pos[b]!.x} y2={pos[b]!.y} />
        ))}
        {pos.map((p, i) => (
          <circle key={shown[i]!.path} cx={p.x} cy={p.y} r={i === 0 ? 3.5 : 2.5} data-latest={i === 0 || undefined} />
        ))}
      </svg>
      <span className="home-brain-title">{shown[0]!.title}</span>
    </a>
  )
}
