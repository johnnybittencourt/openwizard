// Show/hide policy for the discreet GitHub star prompt.
// Pure logic (no DOM, no Node): persisted on the device, never shown on first launch or mid-task.
import { BRAND } from './brand.js'

export const STAR_REPO = `${BRAND.releases.owner}/${BRAND.releases.repo}`
export const STAR_REPO_URL = `https://github.com/${STAR_REPO}`
export const STAR_STORAGE_KEY = `${BRAND.id}.starPrompt.v1`

/** Minimum separate app launches before the prompt can ever appear (never on first launch). */
export const STAR_MIN_SESSIONS = 2
/** Minimum cleanly finished agent turns before the prompt can appear (value moment). */
export const STAR_MIN_TURNS = 3
/** Minimum wait after a plain dismiss before asking again (7 days). */
export const STAR_DISMISS_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000
/** Maximum number of plain dismisses before stopping permanently. */
export const STAR_MAX_DISMISSALS = 3
/** Quiet pause after the last keystroke/input so the card never interrupts follow-up typing. */
export const STAR_QUIET_WINDOW_MS = 1200

export type StarPromptState = {
  /** Number of launches observed on this device. */
  sessions: number
  /** Cleanly completed agent turns observed on this device. */
  completedTurns: number
  /** True once the user starred (detected via gh, starred directly, or opened GitHub from the card). */
  starred: boolean
  /** True once the user chose "Don't show again". */
  neverShow: boolean
  /** Number of times the user dismissed the card with close / Escape. */
  dismissCount: number
  /** Epoch ms of the most recent plain dismiss, or null if never dismissed. */
  dismissedAt: number | null
}

export type StarPromptContext = {
  now: number
  promptedThisSession: boolean
  hasActiveTurn: boolean
  hasPendingAttention: boolean
  modalOpen: boolean
  isGuest: boolean
  lastTypingAt: number
}

export const INITIAL_STAR_PROMPT_STATE: StarPromptState = {
  sessions: 0,
  completedTurns: 0,
  starred: false,
  neverShow: false,
  dismissCount: 0,
  dismissedAt: null,
}

const nonNegInt = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0

/** Parses persisted JSON into a valid StarPromptState, falling back safely on missing or corrupt data. */
export function parseStarPromptState(raw: string | null | undefined): StarPromptState {
  if (!raw) return { ...INITIAL_STAR_PROMPT_STATE }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...INITIAL_STAR_PROMPT_STATE }
    }
    const o = parsed as Record<string, unknown>
    const dismissedAt =
      typeof o.dismissedAt === 'number' && Number.isFinite(o.dismissedAt) && o.dismissedAt > 0
        ? Math.floor(o.dismissedAt)
        : null
    return {
      sessions: nonNegInt(o.sessions),
      completedTurns: nonNegInt(o.completedTurns),
      starred: o.starred === true,
      neverShow: o.neverShow === true,
      dismissCount: nonNegInt(o.dismissCount),
      dismissedAt,
    }
  } catch {
    return { ...INITIAL_STAR_PROMPT_STATE }
  }
}

/** True once the device should never be prompted again (starred, opted out, or dismissed too many times). */
export function isStarPromptTerminal(state: StarPromptState): boolean {
  return state.starred || state.neverShow || state.dismissCount >= STAR_MAX_DISMISSALS
}

/** True when persistent eligibility rules allow showing the prompt at `now` (ignoring live UI activity). */
export function isStarPromptEligible(state: StarPromptState, now: number): boolean {
  if (isStarPromptTerminal(state)) return false
  if (state.sessions < STAR_MIN_SESSIONS) return false
  if (state.completedTurns < STAR_MIN_TURNS) return false
  if (state.dismissedAt !== null && now - state.dismissedAt < STAR_DISMISS_COOLDOWN_MS) {
    return false
  }
  return true
}

/** Remaining ms until the typing quiet window clears (0 when already quiet). */
export function quietWindowRemainingMs(lastTypingAt: number, now: number): number {
  if (lastTypingAt <= 0) return 0
  return Math.max(0, STAR_QUIET_WINDOW_MS - (now - lastTypingAt))
}

/** True only when both persistent eligibility AND live value-moment conditions are satisfied. */
export function canShowStarPrompt(state: StarPromptState, ctx: StarPromptContext): boolean {
  if (ctx.isGuest || ctx.promptedThisSession || ctx.modalOpen) return false
  if (ctx.hasActiveTurn || ctx.hasPendingAttention) return false
  if (!isStarPromptEligible(state, ctx.now)) return false
  if (quietWindowRemainingMs(ctx.lastTypingAt, ctx.now) > 0) return false
  return true
}

export function recordSessionLaunch(state: StarPromptState): StarPromptState {
  if (isStarPromptTerminal(state)) return state
  return { ...state, sessions: state.sessions + 1 }
}

export function recordCompletedTurn(state: StarPromptState): StarPromptState {
  if (isStarPromptTerminal(state)) return state
  return { ...state, completedTurns: state.completedTurns + 1 }
}

export function recordPlainDismiss(state: StarPromptState, now: number): StarPromptState {
  return {
    ...state,
    dismissCount: state.dismissCount + 1,
    dismissedAt: Math.floor(now),
  }
}

export function recordNeverShow(state: StarPromptState): StarPromptState {
  return { ...state, neverShow: true }
}

export function recordStarred(state: StarPromptState): StarPromptState {
  return { ...state, starred: true }
}
