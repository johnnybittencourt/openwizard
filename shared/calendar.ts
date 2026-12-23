// Routine calendar: what ran and what will run, per day, for a week or a month grid. Past runs come from the routine's
// run history; future ones from its cron (only while it is on). Repeats of one routine in a day fold into one item
// ("09:00–12:30 ×8"), so an every-30-minutes routine is one line, not sixteen. Local time, like the engine's schedule.
import { nextRun, parseCron } from './cron.js'
import type { RoutineView, RunView } from './views.js'

export type CalItem = { routineId: string; name: string; at: number; end: number; count: number; state: RunView['state'] | 'planned' }
export type CalDay = { start: number; date: number; inPeriod: boolean; isToday: boolean; items: CalItem[] }
const MAX_PER_ROUTINE = 400 // ponytail: planned slots per routine per grid; an every-minute routine is cut (and still folds to one line a day)

const midnight = (at: number) => {
  const d = new Date(at)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
const addDays = (at: number, n: number) => {
  const d = new Date(at)
  d.setDate(d.getDate() + n)
  return d.getTime()
}
/** Midnight (local) of the Monday of at's week. */
export function weekStart(at: number): number {
  const d = new Date(midnight(at))
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return d.getTime()
}

/** The days of the grid offset periods away from now: one week, or the weeks covering a month (Monday first). */
export function grid(now: number, view: 'week' | 'month', offset: number): { days: { start: number; inPeriod: boolean }[]; anchor: number } {
  if (view === 'week') {
    const start = addDays(weekStart(now), 7 * offset)
    return { anchor: start, days: Array.from({ length: 7 }, (_, i) => ({ start: addDays(start, i), inPeriod: true })) }
  }
  const first = new Date(now)
  first.setHours(0, 0, 0, 0)
  first.setDate(1)
  first.setMonth(first.getMonth() + offset)
  const month = first.getMonth()
  const start = weekStart(first.getTime())
  const days: { start: number; inPeriod: boolean }[] = []
  for (let at = start; days.length < 42 && (days.length % 7 !== 0 || new Date(at).getMonth() === month || days.length === 0); at = addDays(at, 1))
    days.push({ start: at, inPeriod: new Date(at).getMonth() === month })
  return { anchor: first.getTime(), days }
}

/** Items per day of the given days, sorted by time, repeats folded. */
export function calendar(routines: readonly RoutineView[], days: readonly { start: number; inPeriod: boolean }[], now: number): CalDay[] {
  if (!days.length) return []
  const from = days[0]!.start, to = addDays(days.at(-1)!.start, 1)
  const raw = new Map<number, CalItem[]>()
  const put = (it: Omit<CalItem, 'end' | 'count'>) => {
    if (it.at < from || it.at >= to) return
    const k = midnight(it.at)
    raw.set(k, [...(raw.get(k) ?? []), { ...it, end: it.at, count: 1 }])
  }
  for (const r of routines) {
    for (const run of r.runs ?? []) put({ routineId: r.id, name: r.name, at: run.startedAt, state: run.state })
    const cron = r.enabled ? parseCron(r.schedule) : null
    let at = Math.max(now, from - 60_000)
    for (let i = 0; cron && i < MAX_PER_ROUTINE; i++) {
      const next = nextRun(cron, at)
      if (next === null || next >= to) break
      put({ routineId: r.id, name: r.name, at: next, state: 'planned' })
      at = next
    }
  }
  const today = midnight(now)
  return days.map((d) => {
    const list = (raw.get(d.start) ?? []).sort((a, b) => a.at - b.at)
    const folded: CalItem[] = []
    for (const it of list) {
      const prev = [...folded].reverse().find((f) => f.routineId === it.routineId && f.state === 'planned')
      if (it.state === 'planned' && prev) prev.end = it.at, prev.count++
      else folded.push(it)
    }
    return { start: d.start, date: new Date(d.start).getDate(), inPeriod: d.inPeriod, isToday: d.start === today, items: folded }
  })
}
