// Sidebar decisions kept out of React so they can be tested: row order, project order, where to go when the open chat
// leaves the list, and stepping between chats.
import type { Values } from './settings.js'
import { effectiveSettled, effectiveSnoozed, isWorker } from './threadState.js'
import type { ConversationEntry, ProjectView } from './views.js'

type Ordered = Pick<ConversationEntry, 'pinnedAt' | 'lastMessageAt'>

/** Pinned first (newest pin first), then latest activity. */
export function compareConvOrder(a: Ordered, b: Ordered): number {
  const ap = a.pinnedAt ?? null
  const bp = b.pinnedAt ?? null
  if (ap !== null && bp === null) return -1
  if (ap === null && bp !== null) return 1
  if (ap !== null && bp !== null && ap !== bp) return bp - ap
  return (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0)
}

type ProjectConv = Pick<ConversationEntry, 'projectId' | 'lastMessageAt' | 'archived' | 'channel'>

/** "updated_at": newest activity of a project's open chats (archived chats and workers never count), ties by name.
 *  Manual: the saved drag order; projects missing from it keep their given (creation) order after it. */
export function orderProjects<P extends { id: string; name: string }>(projects: readonly P[], convs: readonly ProjectConv[], mode: 'updated_at' | 'manual', manual: readonly string[]): P[] {
  if (mode === 'updated_at') {
    const last = new Map<string, number>()
    for (const c of convs) {
      if (c.archived || c.projectId === null || isWorker(c)) continue
      last.set(c.projectId, Math.max(last.get(c.projectId) ?? 0, c.lastMessageAt ?? 0))
    }
    return [...projects].sort((a, b) => (last.get(b.id) ?? 0) - (last.get(a.id) ?? 0) || a.name.localeCompare(b.name))
  }
  const rank = new Map(manual.map((id, i) => [id, i]))
  return [...projects].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || 0)
}

/** The chat to open after `goneId` leaves the list (deleted, archived, settled, snoozed): the top visible chat of the
 *  same project, skipping chats leaving in the same action. null = nothing left there. */
export function fallbackAfterLeave(convs: readonly ConversationEntry[], goneId: string, leaving: ReadonlySet<string>, prefs: Values | undefined, now: number): string | null {
  const gone = convs.find((c) => c.id === goneId)
  if (!gone) return null
  const next = convs
    .filter((c) => c.projectId === gone.projectId && c.id !== goneId && !leaving.has(c.id) && !c.archived && !isWorker(c)
      && !effectiveSnoozed(c, now) && !effectiveSettled(c, prefs, now))
    .sort(compareConvOrder)[0]
  return next?.id ?? null
}

/** Whether parking the open chat takes it out of the list (so the view moves on). A raised hand keeps a snoozed chat. */
export function leavesAfterPark(action: 'settle' | 'snooze', id: string, currentId: string | null, after: Pick<ConversationEntry, 'settledAt' | 'snoozedUntil' | 'pendingAttention'> | null, now: number): boolean {
  if (id !== currentId || after === null) return false
  return action === 'settle' ? after.settledAt != null : effectiveSnoozed(after, now)
}

/** Previous/next in the sidebar order. No wrap at the ends; nothing open starts from the matching end. */
export function adjacentConv<T>(ids: readonly T[], current: T | null, dir: -1 | 1): T | null {
  if (ids.length === 0) return null
  if (current === null) return (dir < 0 ? ids.at(-1) : ids[0]) ?? null
  const i = ids.indexOf(current)
  if (i < 0) return null
  return ids[i + dir] ?? null
}

/** After the open chat is settled or snoozed: the next card in the whole sidebar order (every project), wrapping around,
 *  skipping parked chats and chats parking in the same action. null = open a new chat in the parked chat's project. */
export function nextAfterPark(ordered: readonly string[], current: string, parked: ReadonlySet<string>): string | null {
  const i = ordered.indexOf(current)
  if (i < 0) return null
  return [...ordered.slice(i + 1), ...ordered.slice(0, i)].find((id) => !parked.has(id)) ?? null
}

/** Where a dragged chat lands. Projects take a chat (null = "Sem projeto"); a pinned row takes a pinned chat for reordering.
 *  ponytail: Stage 2 adds `{ kind: 'bot'; agentId }` here and one branch in the drop handler. */
export type DropTarget = { kind: 'project'; projectId: string | null } | { kind: 'pin'; id: string; pos: 'before' | 'after' } | { kind: 'bot'; agentId: string }

/** `ids` with `moved` placed before/after `over`. Unchanged when either is missing or they are the same. */
export function reorderIds(ids: readonly string[], moved: string, over: string, pos: 'before' | 'after'): string[] {
  if (moved === over || !ids.includes(moved) || !ids.includes(over)) return [...ids]
  const out = ids.filter((id) => id !== moved)
  out.splice(out.indexOf(over) + (pos === 'after' ? 1 : 0), 0, moved)
  return out
}

/** The chats a drop onto a project moves: the whole selection when the dragged chat is part of it, else just that chat.
 *  Chats already there are left out; `from` is what Undo puts back. */
export function planProjectMove(dragId: string, selected: ReadonlySet<string>, convs: readonly Pick<ConversationEntry, 'id' | 'projectId'>[], to: string | null): { id: string; from: string | null }[] {
  const ids = selected.has(dragId) ? selected : new Set([dragId])
  return convs.filter((c) => ids.has(c.id) && c.projectId !== to).map((c) => ({ id: c.id, from: c.projectId }))
}

/** New pinnedAt values that put `moved` at its place in `order` (the pinned rows as shown, newest pin first).
 *  Usually one write: a value strictly between its neighbours, avoiding `reserved` (pins of hidden rows). With no room it
 *  renumbers the shown pins with gaps, skipping reserved values. */
export function planPinOrder(order: readonly { id: string; pinnedAt: number }[], moved: string, reserved: ReadonlySet<number> = new Set()): { id: string; at: number }[] {
  const i = order.findIndex((p) => p.id === moved)
  if (i < 0 || order.length < 2) return []
  const above = order[i - 1]?.pinnedAt
  const below = order[i + 1]?.pinnedAt
  const STEP = 1000
  const hi = above ?? (below ?? 0) + 2 * STEP
  const lo = below ?? hi - 2 * STEP
  for (let at = Math.floor((hi + lo) / 2), d = 0; at > lo && at < hi; d = d <= 0 ? 1 - d : -d, at = Math.floor((hi + lo) / 2) + d) {
    if (!reserved.has(at)) return at === order[i]!.pinnedAt ? [] : [{ id: moved, at }]
  }
  // ponytail: no room between neighbours -> renumber the shown pins from the top one down; O(n) writes, rare.
  let at = Math.max(order[0]!.pinnedAt, ...reserved) + STEP
  return order.flatMap((p) => {
    do at -= STEP; while (reserved.has(at))
    return p.pinnedAt === at ? [] : [{ id: p.id, at }]
  })
}

/** The row's status pill, production's order: waiting on you, working, an unseen failure, an unseen finished reply. */
export function convStatusPill(c: Pick<ConversationEntry, 'pendingAttention' | 'activeTurn' | 'lastTurn' | 'unread'>): 'approval' | 'working' | 'failed' | 'done' | null {
  if (c.pendingAttention > 0) return 'approval'
  if (c.activeTurn) return 'working'
  if (c.unread > 0) return c.lastTurn === 'failed' ? 'failed' : 'done'
  return null
}

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/** Sidebar search: chats whose title holds every word of the query. Empty query: all of them. */
export function filterConvsByTitle<T extends Pick<ConversationEntry, 'title'>>(convs: readonly T[], query: string): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return [...convs]
  return convs.filter((c) => { const t = fold(c.title ?? ''); return words.every((w) => t.includes(w)) })
}

/** The projects each bot is in, the one it talked in last first: those of its chats, then those whose team has it. */
export function botProjects(
  convs: readonly Pick<ConversationEntry, 'agentId' | 'projectId' | 'archived' | 'lastMessageAt'>[],
  projects: readonly Pick<ProjectView, 'id' | 'team'>[],
): Map<string, string[]> {
  const known = new Set(projects.map((p) => p.id))
  const out = new Map<string, string[]>()
  const add = (agentId: string, projectId: string) => {
    const ids = out.get(agentId)
    if (!ids) out.set(agentId, [projectId])
    else if (!ids.includes(projectId)) ids.push(projectId)
  }
  for (const c of convs.filter((c) => !c.archived && c.projectId && known.has(c.projectId)).sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))) add(c.agentId, c.projectId!)
  for (const p of projects) for (const m of p.team?.members ?? []) add(m.agentId, p.id)
  return out
}

/** Where a new chat lands: the open chat's project (else the sidebar scope), carrying the open chat's AI. */
export function newThreadTarget(active: Pick<ConversationEntry, 'projectId' | 'agentId'> | undefined, scope: string | null): { projectId: string | null; agentId: string | null } {
  return active ? { projectId: active.projectId, agentId: active.agentId } : { projectId: scope, agentId: null }
}

/** A bot's chats with the tasks they handed out (and theirs), whichever AI does them; tasks: by the chat that asked. */
export function withTasks<T extends { id: string }>(convs: readonly T[], tasks: ReadonlyMap<string, readonly T[]>): T[] {
  const all = new Map(convs.map((c) => [c.id, c]))
  for (const c of all.values()) for (const x of tasks.get(c.id) ?? []) all.set(x.id, x) // a Map also visits what is added on the way
  return [...all.values()]
}
