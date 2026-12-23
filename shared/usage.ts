// The footer usage list: which window of an AI is the urgent one, and the order of the rows.
import type { LimitWindow } from './views.js'

/** Windows that still count (not yet reset), shortest first. */
export const liveWindows = (ws: readonly LimitWindow[] | undefined, now: number): LimitWindow[] =>
  (ws ?? []).filter((w) => w.resetsAt === null || w.resetsAt > now).sort((a, b) => a.mins - b.mins || (a.label ?? '').localeCompare(b.label ?? ''))

/** The window to watch: the fullest one; on a tie the one that resets first. */
export const urgent = (ws: readonly LimitWindow[]): LimitWindow | undefined =>
  [...ws].sort((a, b) => b.usedPercent - a.usedPercent || (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0]

/** The plain weekly window (no label of its own). */
export const weekly = (ws: readonly LimitWindow[]): LimitWindow | undefined => ws.find((w) => w.mins >= 1440 && !w.label)
