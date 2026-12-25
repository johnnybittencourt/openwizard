// Five-field cron (minute hour day-of-month month day-of-week) in the machine's local time: *, lists, ranges, steps.
// Day-of-month and day-of-week follow cron's rule: when both are restricted, either one matches. No names, no seconds.

type Field = Set<number>
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]]

function field(src: string, [lo, hi]: [number, number]): Field | null {
  const out: Field = new Set()
  for (const part of src.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (!m) return null
    const step = m[4] ? Number(m[4]) : 1
    const a = m[1] === '*' ? lo : Number(m[2])
    const b = m[1] === '*' ? hi : m[3] !== undefined ? Number(m[3]) : m[4] ? hi : a
    if (step < 1 || a < lo || b > hi || a > b) return null
    for (let v = a; v <= b; v += step) out.add(v === 7 && hi === 6 ? 0 : v)
  }
  return out
}

export type Cron = { f: Field[]; anyDom: boolean; anyDow: boolean }
/** null = not a valid five-field expression. Day-of-week accepts 7 for Sunday. */
export function parseCron(expr: string): Cron | null {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const f = parts.map((p, i) => field(p, i === 4 ? [0, 7] : RANGES[i]!))
  if (f.some((x) => !x)) return null
  const dow = new Set([...f[4]!].map((d) => d % 7))
  return { f: [f[0]!, f[1]!, f[2]!, f[3]!, dow], anyDom: parts[2] === '*', anyDow: parts[4] === '*' }
}

/** The first matching minute strictly after `after` (ms), or null within ~4 years (e.g. "0 0 31 2 *"). */
export function nextRun(c: Cron, after: number): number | null {
  const d = new Date(after)
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  const end = after + 4 * 366 * 86_400_000
  while (d.getTime() <= end) {
    if (!c.f[3]!.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0); continue }
    const dom = c.f[2]!.has(d.getDate()), dow = c.f[4]!.has(d.getDay())
    const day = c.anyDom && c.anyDow ? true : c.anyDom ? dow : c.anyDow ? dom : dom || dow
    if (!day) { d.setDate(d.getDate() + 1); d.setHours(0, 0); continue }
    if (!c.f[1]!.has(d.getHours())) { d.setHours(d.getHours() + 1, 0); continue }
    if (!c.f[0]!.has(d.getMinutes())) { d.setMinutes(d.getMinutes() + 1); continue }
    if (d.getTime() <= after) { d.setHours(d.getHours() + 1, 0); continue } // the hour that repeats when the clocks go back
    return d.getTime()
  }
  return null
}
