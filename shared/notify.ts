// Which system notices a state change deserves: a turn that ended (done or failed) and an agent that started waiting
// for the person. Never for the conversation already on screen in a focused window; a routine's run tells only when it
// waits (its end has its own result). At most one notice per conversation per change.
import type { ConversationEntry } from './views.js'

export type Notice = { convId: string; kind: 'done' | 'failed' | 'waiting'; title: string }
type Prev = Map<string, { working: boolean; waiting: boolean }>

export function snapshotOf(list: readonly ConversationEntry[]): Prev {
  return new Map(list.map((c) => [c.id, { working: !!c.activeTurn, waiting: c.pendingAttention > 0 }]))
}

export function notices(prev: Prev, list: readonly ConversationEntry[], o: { focusedConv: string | null; routines: ReadonlySet<string> }): Notice[] {
  const out: Notice[] = []
  for (const c of list) {
    const was = prev.get(c.id)
    if (!was || c.id === o.focusedConv) continue
    const title = c.title || ''
    if (!was.waiting && c.pendingAttention > 0) out.push({ convId: c.id, kind: 'waiting', title })
    else if (was.working && !c.activeTurn && !o.routines.has(c.id)) out.push({ convId: c.id, kind: c.lastTurn === 'failed' ? 'failed' : 'done', title })
  }
  return out
}
