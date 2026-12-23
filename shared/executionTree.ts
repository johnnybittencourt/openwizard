// Pure execution tree builder for channel conversations (leader + member bots + worker sub-chats).
// No DOM, no timers, no Node APIs: safe to import from both shared tests and ui/.
import type { Conv } from './chat/reduce.js'
import { isNeutralTool, stepLabel } from './chat/tools.js'
import { previewOf, type AgentView, type ConversationEntry, type ProviderId, type ToolVerb } from './views.js'

export type ChannelMeta = {
  name?: string
  members?: string[]
  of?: string
  worker_of?: string
  task?: string
  side?: string
}

export type TreeNodeRole = 'leader' | 'member' | 'worker'
export type TreeNodeStatus = 'working' | 'waiting' | 'done' | 'failed'

export type ExecutionTreeNode = {
  convId: string
  role: TreeNodeRole
  title: string
  agentId: string
  agentName: string
  provider: ProviderId | null
  model: string | null
  status: TreeNodeStatus
  pendingAttention: number
  elapsedMs: number | null
  lastStep: string | null
  contextTokens: number | null
  contextWindow: number | null
  toolVerbs: ToolVerb[]
  handoff: string | null
  handoffFrom: string | null
  costUsd: number | null
  children: ExecutionTreeNode[]
}

export type ExecutionTreeStats = {
  total: number
  working: number
  waiting: number
  failed: number
  costUsd: number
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

export function formatElapsed(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`
  const hours = Math.floor(mins / 60)
  return `${hours}h ${String(mins % 60).padStart(2, '0')}m`
}

export function formatTokens(n: number | null): string {
  if (n === null || !Number.isFinite(n) || n < 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(Math.round(n))
}

export function formatCost(usd: number | null): string | null {
  if (usd === null || !Number.isFinite(usd) || usd <= 0) return null
  return usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`
}

function pendingCountOf(entry: ConversationEntry, conv: Conv | undefined): number {
  if (conv?.loaded) return Object.values(conv.attention).filter((a) => a.state === 'pending').length
  return entry.pendingAttention
}

function statusOf(entry: ConversationEntry, conv: Conv | undefined): TreeNodeStatus {
  if (pendingCountOf(entry, conv) > 0) return 'waiting'
  if (conv?.turn || entry.activeTurn) return 'working'
  if (entry.lastTurn === 'failed') return 'failed'
  return 'done'
}

function elapsedOf(entry: ConversationEntry, conv: Conv | undefined, now: number): number | null {
  const active = conv?.turn ?? entry.activeTurn ?? null
  if (active) {
    const startedAt = conv?.turns[active.id]?.startedAt
      ?? (conv?.liveTurnStart?.turnId === active.id ? conv.liveTurnStart.at : null)
      ?? (conv?.lastTurnTiming?.endedAt === null ? conv.lastTurnTiming.startedAt : null)
      ?? entry.turnStartedAt
      ?? null
    if (startedAt !== null) return Math.max(0, now - startedAt)
    return null
  }
  if (conv?.lastTurnTiming && conv.lastTurnTiming.endedAt !== null) {
    return Math.max(0, conv.lastTurnTiming.endedAt - conv.lastTurnTiming.startedAt)
  }
  if (conv?.loaded) {
    const turns = Object.values(conv.turns)
    if (turns.length) {
      const latest = turns.reduce((best, t) => (t.startedAt >= best.startedAt ? t : best))
      if (latest.endedAt !== null) return Math.max(0, latest.endedAt - latest.startedAt)
    }
  }
  if (entry.lastTurnMs != null && Number.isFinite(entry.lastTurnMs)) return Math.max(0, entry.lastTurnMs)
  return null
}

function lastStepOf(entry: ConversationEntry, conv: Conv | undefined): string | null {
  if (conv?.loaded) {
    const activeId = conv.turn?.id
    if (activeId) {
      const last = conv.tools[activeId]?.at(-1)
      if (last && !isNeutralTool(last.name)) return stepLabel(last.name, last.target)
    }
    let latestTool: { label: string; at: number } | null = null
    for (const list of Object.values(conv.tools)) {
      const last = list.at(-1)
      if (!last || isNeutralTool(last.name)) continue
      const at = last.endedAt ?? last.startedAt
      if (!latestTool || at >= latestTool.at) {
        latestTool = { label: stepLabel(last.name, last.target), at }
      }
    }
    if (latestTool) return latestTool.label
  }
  if (conv?.lastStep?.label) return conv.lastStep.label
  if (conv?.liveTool?.name && !isNeutralTool(conv.liveTool.name)) {
    return stepLabel(conv.liveTool.name, conv.liveTool.target)
  }
  if (entry.lastStep) return entry.lastStep
  if (entry.preview) return entry.preview
  return null
}

function toolVerbsOf(entry: ConversationEntry, conv: Conv | undefined): ToolVerb[] {
  const out: ToolVerb[] = []
  const push = (v: ToolVerb) => {
    if (out.length < 5 && !out.includes(v)) out.push(v)
  }
  if (conv?.liveTool?.verb && (!conv.liveTool.name || !isNeutralTool(conv.liveTool.name))) {
    push(conv.liveTool.verb)
  }
  if (conv?.loaded) {
    const allTools = Object.values(conv.tools).flat().sort((a, b) => b.startedAt - a.startedAt)
    for (const tl of allTools) {
      if (!isNeutralTool(tl.name)) push(tl.verb)
    }
  }
  for (const v of entry.toolVerbs ?? []) push(v)
  return out
}

function handoffOf(entry: ConversationEntry, conv: Conv | undefined, meta: ChannelMeta | null, role: TreeNodeRole): { summary: string | null; from: string | null } {
  if (conv?.loaded) {
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      const m = conv.messages[i]
      if (!m || m.author !== 'person' || m.kind !== 'text') continue
      const hit = /^\[Do chat "(.*)"\]\n/.exec(m.text)
      if (hit) {
        const body = previewOf(m.text.slice(hit[0].length)).slice(0, 90)
        return { summary: body || null, from: hit[1] || null }
      }
    }
  }
  if (entry.handoff?.summary) return { summary: entry.handoff.summary, from: entry.handoff.from || null }
  if (role === 'worker' && meta?.task?.trim()) return { summary: meta.task.trim().slice(0, 90), from: null }
  return { summary: null, from: null }
}

/**
 * Builds the execution tree rooted at the channel leader (or top parent conversation for worker sub-chats).
 * Returns null if the conversation is neither part of a channel nor connected to any worker sub-chat.
 */
export function buildExecutionTree(
  current: ConversationEntry,
  conversations: readonly ConversationEntry[],
  agents: readonly AgentView[],
  convs: Readonly<Record<string, Conv>>,
  now: number,
): ExecutionTreeNode | null {
  const convsById = new Map<string, ConversationEntry>()
  const metaById = new Map<string, ChannelMeta | null>()
  const workersByParent = new Map<string, ConversationEntry[]>()
  const membersByLeader = new Map<string, ConversationEntry[]>()

  for (const c of conversations) {
    if (c.deleted || c.archived) continue
    convsById.set(c.id, c)
    const meta = parseChannelMeta(c.channel)
    metaById.set(c.id, meta)
    if (meta?.worker_of) {
      const list = workersByParent.get(meta.worker_of)
      if (list) list.push(c)
      else workersByParent.set(meta.worker_of, [c])
    }
    if (meta?.of) {
      const list = membersByLeader.get(meta.of)
      if (list) list.push(c)
      else membersByLeader.set(meta.of, [c])
    }
  }

  // Ensure current is always indexed even if archived.
  if (!convsById.has(current.id)) {
    convsById.set(current.id, current)
    metaById.set(current.id, parseChannelMeta(current.channel))
  }

  // Walk up worker_of / of links to find the root of this execution tree (with cycle guard).
  let root = current
  const walkSeen = new Set<string>([root.id])
  while (true) {
    const meta = metaById.get(root.id) ?? parseChannelMeta(root.channel)
    const parentId = meta?.worker_of || meta?.of
    if (!parentId || walkSeen.has(parentId)) break
    const parent = convsById.get(parentId)
    if (!parent) break
    walkSeen.add(parent.id)
    root = parent
  }

  const rootMeta = metaById.get(root.id) ?? parseChannelMeta(root.channel)
  const isChannel = Array.isArray(rootMeta?.members) || (membersByLeader.get(root.id)?.length ?? 0) > 0
  const hasWorkers = (workersByParent.get(root.id)?.length ?? 0) > 0
  if (!isChannel && !hasWorkers) return null

  const agentsById = new Map<string, AgentView>(agents.map((a) => [a.id, a]))
  const visited = new Set<string>()

  const buildNode = (c: ConversationEntry, role: TreeNodeRole): ExecutionTreeNode => {
    visited.add(c.id)
    const meta = metaById.get(c.id) ?? parseChannelMeta(c.channel)
    const agent = agentsById.get(c.agentId)
    const conv = convs[c.id]
    const children: ExecutionTreeNode[] = []

    if (role === 'leader') {
      const memberIds = new Set<string>()
      for (const mid of meta?.members ?? []) {
        if (visited.has(mid) || memberIds.has(mid)) continue
        const mc = convsById.get(mid)
        if (mc) {
          memberIds.add(mid)
          children.push(buildNode(mc, 'member'))
        }
      }
      for (const mc of membersByLeader.get(c.id) ?? []) {
        if (visited.has(mc.id) || memberIds.has(mc.id)) continue
        memberIds.add(mc.id)
        children.push(buildNode(mc, 'member'))
      }
    }

    const workers = [...(workersByParent.get(c.id) ?? [])].sort(
      (a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0) || a.id.localeCompare(b.id),
    )
    for (const w of workers) {
      if (visited.has(w.id)) continue
      children.push(buildNode(w, 'worker'))
    }

    const title = role === 'worker'
      ? (meta?.task?.trim() || c.title || agent?.name || c.id)
      : role === 'leader'
        ? (meta?.name ? `# ${meta.name}` : (c.title || agent?.name || c.id))
        : (agent?.name || c.title || c.id)

    const contextTokens = conv?.session?.contextTokens ?? c.contextTokens ?? null
    const contextWindow = conv?.session?.contextWindow ?? c.contextWindow ?? null
    const model = conv?.session?.model ?? conv?.turn?.model ?? c.activeTurn?.model ?? c.model ?? agent?.model ?? null
    const h = handoffOf(c, conv, meta, role)

    return {
      convId: c.id,
      role,
      title,
      agentId: c.agentId,
      agentName: agent?.name ?? '',
      provider: agent?.provider || null,
      model,
      status: statusOf(c, conv),
      pendingAttention: pendingCountOf(c, conv),
      elapsedMs: elapsedOf(c, conv, now),
      lastStep: lastStepOf(c, conv),
      contextTokens,
      contextWindow,
      toolVerbs: toolVerbsOf(c, conv),
      handoff: h.summary,
      handoffFrom: h.from,
      costUsd: c.costUsd && c.costUsd > 0 ? c.costUsd : null,
      children,
    }
  }

  return buildNode(root, 'leader')
}

export function countTreeNodes(root: ExecutionTreeNode | null): number {
  if (!root) return 0
  let total = 1
  for (const child of root.children) total += countTreeNodes(child)
  return total
}

export function treeStats(root: ExecutionTreeNode | null): ExecutionTreeStats {
  const out: ExecutionTreeStats = { total: 0, working: 0, waiting: 0, failed: 0, costUsd: 0 }
  const walk = (n: ExecutionTreeNode | null) => {
    if (!n) return
    out.total += 1
    if (n.status === 'working') out.working += 1
    else if (n.status === 'waiting') out.waiting += 1
    else if (n.status === 'failed') out.failed += 1
    if (n.costUsd) out.costUsd += n.costUsd
    for (const c of n.children) walk(c)
  }
  walk(root)
  return out
}
