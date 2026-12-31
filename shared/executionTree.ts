// Pure channel-metadata, task-ask, and token-format helpers.
// No DOM, no timers, no Node APIs: safe to import from both shared tests and ui/.
import type { AttentionView, ConversationEntry } from './views.js'

export type ChannelMeta = {
  name?: string
  members?: string[]
  of?: string
  worker_of?: string
  task?: string
  side?: string
}

export function parseChannelMeta(raw: string | null | undefined): ChannelMeta | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const o = parsed as Record<string, unknown>
    const out: ChannelMeta = {}
    if (typeof o.name === 'string') out.name = o.name
    if (Array.isArray(o.members)) out.members = o.members.filter((x): x is string => typeof x === 'string')
    if (typeof o.of === 'string') out.of = o.of
    if (typeof o.worker_of === 'string') out.worker_of = o.worker_of
    if (typeof o.task === 'string') out.task = o.task
    if (typeof o.side === 'string') out.side = o.side
    if (
      out.name === undefined
      && out.members === undefined
      && out.of === undefined
      && out.worker_of === undefined
      && out.task === undefined
      && out.side === undefined
    ) return null
    return out
  } catch {
    return null
  }
}

/** Task `c` was handed out by chat `boss`, straight or through other tasks. */
export function handedBy(c: Pick<ConversationEntry, 'id' | 'channel'>, boss: string, list: readonly Pick<ConversationEntry, 'id' | 'channel'>[]): boolean {
  const seen = new Set<string>()
  for (let at: typeof c | undefined = c; at && !seen.has(at.id); ) {
    seen.add(at.id)
    const up: string | undefined = parseChannelMeta(at.channel)?.worker_of
    if (up === boss) return c.id !== boss
    at = up ? list.find((x) => x.id === up) : undefined
  }
  return false
}

/** What the tasks of a chat wait for the person to answer, at any depth, oldest first. */
export const tasksAsking = (list: readonly ConversationEntry[], convId: string): { task: ConversationEntry; a: AttentionView }[] =>
  list.filter((c) => c.asks?.length && handedBy(c, convId, list)).flatMap((task) => task.asks!.map((a) => ({ task, a })))
    .sort((x, y) => (x.a.createdAt ?? 0) - (y.a.createdAt ?? 0))

export function formatTokens(n: number | null): string {
  if (n === null || !Number.isFinite(n) || n < 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(Math.round(n))
}
