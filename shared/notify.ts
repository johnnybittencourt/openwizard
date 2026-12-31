// Which system notices a state change deserves: a turn that ended (done or failed) and an agent that started waiting
// for the person. Never for the conversation already on screen in a focused window; a routine's run tells only when it
// waits (its end has its own result), and so does a task another chat handed over: that chat gets the result and tells, and
// while it is on screen it shows the task's request too.
// At most one notice per conversation per change.
import { handedBy, parseChannelMeta } from './executionTree.js'
import type { ConversationEntry } from './views.js'

export type Notice = { convId: string; kind: 'done' | 'failed' | 'waiting'; title: string }
type Prev = Map<string, { working: boolean; waiting: boolean }>

export function snapshotOf(list: readonly ConversationEntry[]): Prev {
  return new Map(list.map((c) => [c.id, { working: !!c.activeTurn, waiting: c.pendingAttention > 0 }]))
}

export function notices(prev: Prev, list: readonly ConversationEntry[], o: { focusedConv: string | null; routines: ReadonlySet<string> }): Notice[] {
  const out: Notice[] = []
  const told = (c: ConversationEntry) => {
    const boss = parseChannelMeta(c.channel)?.worker_of
    return !!boss && boss !== c.id && list.some((x) => x.id === boss && !x.archived)
  }
  for (const c of list) {
    const was = prev.get(c.id)
    if (!was || c.id === o.focusedConv) continue
    const title = c.title || ''
    if (!was.waiting && c.pendingAttention > 0) {
      if (!o.focusedConv || !handedBy(c, o.focusedConv, list)) out.push({ convId: c.id, kind: 'waiting', title })
    }
    else if (was.working && !c.activeTurn && !o.routines.has(c.id) && !told(c)) {
      if (c.lastTurn === 'failed') out.push({ convId: c.id, kind: 'failed', title })
      else if (!c.queued) out.push({ convId: c.id, kind: 'done', title }) // with a queue, it goes straight on
    }
  }
  return out
}
