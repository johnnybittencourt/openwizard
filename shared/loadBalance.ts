// "Balanceamento de carga" across a provider's logins: a new conversation starts on the login with the most free plan usage,
// weighted by each login's preference. Pure; the engine feeds it the limits it already reads.
import { liveWindows } from './usage.js'
import type { LimitWindow, ProviderId } from './views.js'

export const LOAD_WEIGHTS = [100, 50, 25, 0] as const // Preferir, Normal, Menos vezes, Só manual
export type LoadCandidate = { id: string /* account id; '' = the CLI's default login */; weight: number; usedPercent: number | null }

/** The login to start on, or null when none can take it (every weight 0, or every plan used up): the agent's own choice stands. */
export function chooseLogin(candidates: readonly LoadCandidate[]): string | null {
  let best: string | null = null, top = 0
  for (const c of candidates) {
    // No reading yet counts as half used: neither favoured nor starved.
    const score = (c.weight * (100 - Math.min(100, Math.max(0, c.usedPercent ?? 50)))) / 100
    if (score > top) (best = c.id, top = score)
  }
  return best
}

/** The share of the plan used: its most used window that has not reset yet. Antigravity's named groups are allowances apart from
 *  Gemini's: a used-up one does not stop the login. */
export const usedOf = (provider: ProviderId, windows: readonly LimitWindow[] | undefined, now = Date.now()): number | null =>
  windows?.length ? Math.max(0, ...liveWindows(windows, now).filter((w) => provider !== 'antigravity' || !w.label).map((w) => w.usedPercent)) : null
