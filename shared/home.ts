// Pure date-aggregation helpers for the empty new-chat summary cards (no DOM, local calendar time).

export type ActivityCell = { day: string; count: number }

function formatDay(d: Date): string {
  const y = String(d.getFullYear()).padStart(4, '0')
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Columns of 7 days (Sunday..Saturday, local time); the last column is the current week, future days are null. */
export function activityWeeks(times: readonly number[], weeks: number, now: number): (ActivityCell | null)[][] {
  const count = Math.max(0, Math.floor(weeks))
  if (count === 0) return []
  const byDay = new Map<string, number>()
  for (const t of times) {
    if (!Number.isFinite(t)) continue
    const key = formatDay(new Date(t))
    byDay.set(key, (byDay.get(key) ?? 0) + 1)
  }
  const today = new Date(now)
  const y = today.getFullYear()
  const m = today.getMonth()
  const d = today.getDate()
  const dow = today.getDay()
  const grid: (ActivityCell | null)[][] = []
  for (let w = 0; w < count; w++) {
    const col: (ActivityCell | null)[] = []
    const offset = (count - 1 - w) * 7
    for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek++) {
      if (w === count - 1 && dayOfWeek > dow) {
        col.push(null)
      } else {
        const key = formatDay(new Date(y, m, d - dow - offset + dayOfWeek))
        col.push({ day: key, count: byDay.get(key) ?? 0 })
      }
    }
    grid.push(col)
  }
  return grid
}

/** Items in the current calendar month vs the previous month; percent is null when the previous month had 0. */
export function monthDelta(times: readonly number[], now: number): { current: number; percent: number | null } {
  const today = new Date(now)
  const curY = today.getFullYear()
  const curM = today.getMonth()
  const prevY = curM === 0 ? curY - 1 : curY
  const prevM = curM === 0 ? 11 : curM - 1
  let current = 0
  let previous = 0
  for (const t of times) {
    if (!Number.isFinite(t)) continue
    const dt = new Date(t)
    const y = dt.getFullYear()
    const m = dt.getMonth()
    if (y === curY && m === curM) current++
    else if (y === prevY && m === prevM) previous++
  }
  const percent = previous === 0 ? null : Math.round(((current - previous) / previous) * 100)
  return { current, percent }
}
