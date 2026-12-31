// What a conversation is in the sidebar besides open: snoozed (out of the list until a time) or settled (finished, out of the way).
// Both are derived from the entry and the environment settings, so the way back is the same everywhere: any new activity
// (a message, a question waiting for the person, a new pull request state) brings the conversation back.
import { pick, type Values } from './settings.js'
import type { ConversationEntry, TurnEndReason, TurnState, TurnView } from './views.js'

const DAY_MS = 86_400_000

/** The turn that stands for a chat where several AIs may be at work (its state, what Stop stops first): the chat's own AI's, else the first. */
export const mainTurn = <T extends { agentId?: string }>(active: readonly T[], own: string | undefined): T | null =>
  active.find((t) => own !== undefined && t.agentId === own) ?? active[0] ?? null
/** Every turn at work in a loaded chat or snapshot; an older host only tells one. */
export const turnsAtWork = (c: { turn?: TurnView | null; active?: TurnView[] }): TurnView[] => c.active ?? (c.turn ? [c.turn] : [])
/** How a chat's last turn ended badly: with an error, or half done (the person stopped it, the app closed). */
export const badEnd = (state: TurnState, reason: TurnEndReason | null | undefined): ConversationEntry['lastTurn'] =>
  state === 'failed' ? 'failed' : state === 'interrupted' || reason === 'stopped' ? 'stopped' : null
type Shell = Pick<ConversationEntry, 'snoozedUntil' | 'pendingAttention' | 'pinnedAt' | 'activeTurn' | 'lastMessageAt' | 'prs' | 'queued' | 'importedAt' | 'settledAt' | 'autoSettle'>

/** A subagent worker sub-chat (channel.worker_of set). Like production, it is reached only from its parent (nested rows, agent
 *  tree): never a row of its own in a list, never counted. */
export function isWorker(c: Pick<ConversationEntry, 'channel'>): boolean {
  if (!c.channel) return false
  try {
    const raw: unknown = JSON.parse(c.channel)
    return typeof raw === 'object' && raw !== null && typeof (raw as { worker_of?: unknown }).worker_of === 'string' && (raw as { worker_of: string }).worker_of !== ''
  } catch {
    return false
  }
}

/** The conversations a list or a count shows: workers left out. */
export const listed = <T extends Pick<ConversationEntry, 'channel'>>(list: readonly T[]): T[] => list.filter((c) => !isWorker(c))

/** Snoozed until a time still ahead; a question or approval waiting for the person ends it early (like production: only a raised hand does). */
export function effectiveSnoozed(c: Pick<Shell, 'snoozedUntil' | 'pendingAttention'>, now: number): boolean {
  return c.snoozedUntil != null && c.snoozedUntil > now && c.pendingAttention === 0
}

/** The moments settling can come from: an explicit settle carried over from production (until new activity), and per the
 *  "Auto-settle" settings a pull request that merged (or closed) after the last activity, or no activity for the chosen days.
 *  Idle time of an imported chat counts from the import at the earliest, so a fresh import does not settle everything at once.
 *  Pinned, running, waiting, queued and snoozed conversations never settle. */
export function effectiveSettled(c: Shell, prefs: Values | undefined, now: number): boolean {
  if (c.pinnedAt != null || c.activeTurn || c.pendingAttention > 0 || c.queued > 0 || effectiveSnoozed(c, now)) return false
  const last = c.lastMessageAt ?? 0
  if (c.settledAt != null && c.settledAt >= last) return true
  if (c.autoSettle === false) return false
  const closedAfterActivity = (state: string) => c.prs.some((p) => p.state === state && (p.updatedAt ?? 0) >= last)
  if (closedAfterActivity('closed') || (pick(prefs, 'sidebarAutoSettleOnMerge') === true && closedAfterActivity('merged'))) return true
  if (pick(prefs, 'sidebarAutoSettleEnabled') !== true || c.lastMessageAt == null) return false
  if (pick(prefs, 'sidebarAutoSettleKeepPullRequests') === true && c.prs.length > 0) return false
  return now - Math.max(last, c.importedAt ?? 0) >= Number(pick(prefs, 'sidebarAutoSettleAfterDays')) * DAY_MS
}
