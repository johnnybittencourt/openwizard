// The snooze menu: the "Snooze options" setting (shared/settings.ts parseSnoozePresets) resolved against the clock into choices
// with their wake time. Labels follow the real day gap (a Monday option on a Sunday reads "Tomorrow"), like production.
import type { Key } from './i18n/index.js'
import { parseSnoozePresets, pick, type SnoozePreset, type Values } from './settings.js'

export type SnoozeChoice = { id: string; label: Key; n: number; day: string; until: number }
const WEEKDAY = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 } as const
export const DEFAULT_SNOOZE_PRESETS = '60m, 180m, today 18:00, tomorrow 09:00, monday 09:00'

function daysAhead(day: string, now: Date): number {
  if (day === 'today') return 0
  if (day === 'tomorrow') return 1
  return (WEEKDAY[day as keyof typeof WEEKDAY] - now.getDay() + 7) % 7 || 7
}

function resolve(p: SnoozePreset, now: Date): SnoozeChoice | null {
  if (p.kind === 'after') {
    const [n, label]: [number, Key] = p.minutes % 1440 === 0 ? [p.minutes / 1440, 'snooze.in.d'] : p.minutes % 60 === 0 ? [p.minutes / 60, 'snooze.in.h'] : [p.minutes, 'snooze.in.m']
    return { id: `after:${p.minutes}`, label, n, day: '', until: now.getTime() + p.minutes * 60_000 }
  }
  const ahead = daysAhead(p.day, now)
  const wake = new Date(now)
  wake.setDate(wake.getDate() + ahead)
  wake.setHours(Number(p.time.slice(0, 2)), Number(p.time.slice(3)), 0, 0)
  if (wake.getTime() <= now.getTime()) return null // a "today" whose time passed waits for tomorrow
  const hour = Number(p.time.slice(0, 2))
  const label: Key = ahead === 0 ? (hour < 12 ? 'snooze.morning' : hour < 17 ? 'snooze.afternoon' : 'snooze.evening')
    : ahead === 1 ? 'snooze.tomorrow' : p.day === 'monday' ? 'snooze.nextWeek' : ahead === 7 ? 'snooze.nextDay' : 'snooze.day'
  return { id: `at:${p.day}:${p.time}`, label, n: 0, day: p.day, until: wake.getTime() }
}

/** Soonest first, one row per wake minute. An unreadable setting falls back to the default list. */
export function snoozeChoices(prefs: Values | undefined, now: Date): SnoozeChoice[] {
  const presets = parseSnoozePresets(String(pick(prefs, 'snoozePresets'))) ?? parseSnoozePresets(DEFAULT_SNOOZE_PRESETS) ?? []
  const seen = new Set<number>()
  return presets.flatMap((p) => resolve(p, now) ?? []).sort((a, b) => a.until - b.until).filter((c) => {
    const minute = Math.floor(c.until / 60_000)
    return !seen.has(minute) && !!seen.add(minute)
  })
}
