// The thread details card: which items it shows, and the plan-limit maths its Usage rows read. Pure.
// Ids are stored per device, so never rename one. Usage and Context follow the "threadDetailsUsageEnabled" setting until the
// person chooses them in the card's own menu.
export const DETAIL_ITEMS = [
  { id: 'environment', on: true },
  { id: 'scripts', on: true },
  { id: 'openIn', on: true },
  { id: 'servers', on: true },
  { id: 'branch', on: true },
  { id: 'gitActions', on: true },
  { id: 'changes', on: true },
  { id: 'automations', on: true },
  { id: 'lineage', on: true },
  { id: 'sideChats', on: true },
  { id: 'usage', on: false },
  { id: 'context', on: false },
] as const
export type DetailId = (typeof DETAIL_ITEMS)[number]['id']
export type DetailChoices = Partial<Record<DetailId, boolean>>
export type DetailVisibility = Record<DetailId, boolean>

const ids = new Set<string>(DETAIL_ITEMS.map((i) => i.id))
/** Reads the stored choices, dropping anything that is not a known id with a boolean. */
export function parseDetailChoices(raw: unknown): DetailChoices {
  if (typeof raw !== 'object' || !raw) return {}
  return Object.fromEntries(Object.entries(raw).filter(([k, v]) => ids.has(k) && typeof v === 'boolean'))
}

const usageItem = (id: DetailId): boolean => id === 'usage' || id === 'context'
const defaultOn = (id: DetailId, usageOn: boolean): boolean => (usageItem(id) ? usageOn : DETAIL_ITEMS.find((i) => i.id === id)!.on)

export function resolveDetails(choices: DetailChoices, usageOn: boolean): DetailVisibility {
  return Object.fromEntries(DETAIL_ITEMS.map((i) => [i.id, choices[i.id] ?? defaultOn(i.id, usageOn)])) as DetailVisibility
}
/** Stores only the choices that differ from the default, so a later default change still reaches everyone else. */
export function setDetail(choices: DetailChoices, id: DetailId, visible: boolean, usageOn: boolean): DetailChoices {
  const { [id]: _, ...rest } = choices
  return visible === defaultOn(id, usageOn) ? rest : { ...rest, [id]: visible }
}
/** True when the card shows what it shows with no choices at all (the menu's reset is then off). */
export const isDefaultDetails = (v: DetailVisibility): boolean => DETAIL_ITEMS.every((i) => v[i.id] === i.on)

export type Pace = 'ahead' | 'on' | 'under'
/** Share of the plan window still left, 0-100. */
export const leftPercent = (usedPercent: number): number => Math.round(100 - Math.max(0, Math.min(100, usedPercent)))
/** Is use running ahead of, level with or under the time that has passed in the window? (5 points of slack either way.) */
export function paceOf(w: { mins: number; usedPercent: number; resetsAt: number | null }, now: number): Pace | null {
  if (w.resetsAt === null || w.mins <= 0) return null
  const length = w.mins * 60_000
  const elapsed = Math.max(0, Math.min(1, (length - (w.resetsAt - now)) / length))
  const gap = w.usedPercent - elapsed * 100
  return gap > 5 ? 'ahead' : gap < -5 ? 'under' : 'on'
}
/** The bar colour of a row that reads as room left. */
export const leftTone = (left: number): 'error' | 'warning' | null => (left <= 10 ? 'error' : left <= 20 ? 'warning' : null)
/** Where auto-compaction starts, as a share of the context window. */
export const AUTO_COMPACT_PCT = 80

const SAVE_AT = 200_000
const SAVE_AGAIN = 50_000
/** The "Guardar e resumir" banner: from 200k tokens or 60% of the window, whichever is smaller. Closed at `closedAt`
 *  tokens, it comes back once the context has grown by 50k. */
export const offerSummary = (tokens: number | null | undefined, window: number | null | undefined, closedAt?: number | null): boolean =>
  !!tokens && tokens >= Math.min(SAVE_AT, window ? window * 0.6 : SAVE_AT) && (!closedAt || tokens - closedAt >= SAVE_AGAIN)
