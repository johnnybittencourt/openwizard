// Agent team org-chart configuration, graph validation (DAG / no cycles), migration, and inheritance resolution.
import { PROVIDERS, TEAM_ICONS, type Level, type ProviderId, type TeamConfig, type TeamEdge, type TeamIconId, type TeamLayout, type TeamMember } from './views.js'

export const MAX_TEAM_MEMBERS = 32
export const MAX_TEAM_EDGES = 128
export const LOCAL_OWNER = 'local'
export const MAX_TEAM_NAME = 80
const MAX_ID_LEN = 128
const MAX_NAME_LEN = 120
const MAX_MODEL_LEN = 200
const MAX_ROLE_LEN = 120
const MAX_OWNER_LEN = 120
const PROVIDER_SET = new Set<string>(PROVIDERS)

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const isLevel = (x: unknown): x is Level => x === 'ask' || x === 'edits' || x === 'full'
export const isTeamIcon = (x: unknown): x is TeamIconId => (TEAM_ICONS as readonly unknown[]).includes(x)
const isProvider = (x: unknown): x is ProviderId => typeof x === 'string' && PROVIDER_SET.has(x)

/** True when the member belongs to the local person (not a guest). */
export const isLocalOwner = (owner?: string | null): boolean => !owner || owner === LOCAL_OWNER

/** Canonical node id of a team member (its own `id`, or `agentId` for legacy entries). */
export const memberId = (m: Pick<TeamMember, 'id' | 'agentId'>): string => m.id || m.agentId

/** True when the directed edge list contains any cycle (including self-loops). */
export function hasCycle(edges: readonly TeamEdge[]): boolean {
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    if (e.from === e.to) return true
    let list = adj.get(e.from)
    if (!list) {
      list = []
      adj.set(e.from, list)
    }
    list.push(e.to)
  }
  const color = new Map<string, 1 | 2>() // 1 = visiting, 2 = visited
  const dfs = (u: string): boolean => {
    color.set(u, 1)
    for (const v of adj.get(u) ?? []) {
      const c = color.get(v)
      if (c === 1) return true
      if (!c && dfs(v)) return true
    }
    color.set(u, 2)
    return false
  }
  for (const u of adj.keys()) {
    if (!color.has(u) && dfs(u)) return true
  }
  return false
}

const ALLOWED_TEAM_KEYS = new Set(['leaderId', 'members', 'edges', 'layout', 'name', 'icon'])
const ALLOWED_MEMBER_KEYS = new Set(['id', 'agentId', 'name', 'provider', 'accountId', 'model', 'level', 'role', 'owner'])

/** Validates and normalizes a raw TeamConfig; returns null if invalid or cyclic. */
export function normalizeTeam(raw: unknown): TeamConfig | null {
  if (!isObj(raw)) return null
  if (Object.keys(raw).some((k) => !ALLOWED_TEAM_KEYS.has(k))) return null
  if (!Array.isArray(raw.members) || raw.members.length > MAX_TEAM_MEMBERS) return null
  if (raw.leaderId !== null && (typeof raw.leaderId !== 'string' || !raw.leaderId || raw.leaderId.length > MAX_ID_LEN)) return null

  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length > MAX_TEAM_NAME)) return null
  if (raw.icon !== undefined && !isTeamIcon(raw.icon)) return null
  const teamName = raw.name?.trim()

  const seen = new Set<string>()
  const members: TeamMember[] = []
  for (const item of raw.members) {
    if (!isObj(item)) return null
    if (Object.keys(item).some((k) => !ALLOWED_MEMBER_KEYS.has(k))) return null
    if (typeof item.agentId !== 'string' || !item.agentId || item.agentId.length > MAX_ID_LEN) return null

    let id: string | undefined
    if (item.id !== undefined) {
      if (typeof item.id !== 'string' || !item.id.trim() || item.id.length > MAX_ID_LEN) return null
      id = item.id.trim()
    }
    const key = id ?? item.agentId
    if (seen.has(key)) return null
    seen.add(key)

    let name: string | null | undefined
    if (item.name !== undefined && item.name !== null) {
      if (typeof item.name !== 'string' || item.name.length > MAX_NAME_LEN) return null
      name = item.name.trim() || null
    }

    let provider: ProviderId | null | undefined
    if (item.provider !== undefined && item.provider !== null) {
      if (!isProvider(item.provider)) return null
      provider = item.provider
    }

    let accountId: string | null | undefined
    if (item.accountId !== undefined && item.accountId !== null) {
      if (typeof item.accountId !== 'string' || item.accountId.length > MAX_ID_LEN) return null
      accountId = item.accountId.trim() || null
    }

    let model: string | null = null
    if (item.model !== undefined && item.model !== null) {
      if (typeof item.model !== 'string' || item.model.length > MAX_MODEL_LEN) return null
      model = item.model.trim() || null
    }

    let level: Level | null = null
    if (item.level !== undefined && item.level !== null) {
      if (!isLevel(item.level)) return null
      level = item.level
    }

    let role: string | null | undefined
    if (item.role !== undefined && item.role !== null) {
      if (typeof item.role !== 'string' || item.role.length > MAX_ROLE_LEN) return null
      role = item.role.trim() || null
    }

    let owner: string | null | undefined
    if (item.owner !== undefined && item.owner !== null) {
      if (typeof item.owner !== 'string' || item.owner.length > MAX_OWNER_LEN) return null
      owner = item.owner.trim() || null
    }

    members.push({
      ...(id ? { id } : {}),
      agentId: item.agentId,
      ...(name ? { name } : {}),
      ...(provider ? { provider } : {}),
      ...(accountId ? { accountId } : {}),
      model,
      level,
      ...(role ? { role } : {}),
      ...(owner ? { owner } : {}),
    })
  }

  const leaderId = raw.leaderId
  if (leaderId !== null && !seen.has(leaderId)) return null

  let edges: TeamEdge[] | undefined
  if (raw.edges !== undefined) {
    if (!Array.isArray(raw.edges) || raw.edges.length > MAX_TEAM_EDGES) return null
    const edgeSeen = new Set<string>()
    edges = []
    for (const e of raw.edges) {
      if (!isObj(e)) return null
      if (Object.keys(e).some((k) => k !== 'from' && k !== 'to')) return null
      if (typeof e.from !== 'string' || typeof e.to !== 'string' || !e.from || !e.to) return null
      if (!seen.has(e.from) || !seen.has(e.to) || e.from === e.to) return null
      const k = `${e.from}\0${e.to}`
      if (edgeSeen.has(k)) continue
      edgeSeen.add(k)
      edges.push({ from: e.from, to: e.to })
    }
    if (hasCycle(edges)) return null
  }

  let layout: TeamLayout | undefined
  if (raw.layout !== undefined) {
    if (!isObj(raw.layout)) return null
    layout = {}
    for (const [k, v] of Object.entries(raw.layout)) {
      if (!seen.has(k)) continue
      if (!isObj(v) || typeof v.x !== 'number' || typeof v.y !== 'number' || !Number.isFinite(v.x) || !Number.isFinite(v.y)) return null
      layout[k] = { x: Math.round(v.x), y: Math.round(v.y) }
    }
  }

  return {
    leaderId,
    members,
    ...(edges !== undefined ? { edges } : {}),
    ...(layout !== undefined ? { layout } : {}),
    ...(teamName ? { name: teamName } : {}),
    ...(raw.icon ? { icon: raw.icon } : {}),
  }
}

/** Migrates a legacy flat team (leader + members without edges) into an org-chart graph (leader -> every other member). */
export function migrateTeam(team: TeamConfig): TeamConfig {
  const members = team.members.map((m) => (m.id ? m : { ...m, id: m.agentId }))
  if (team.edges !== undefined) return { ...team, members }
  const leader = team.leaderId && members.some((m) => memberId(m) === team.leaderId)
    ? team.leaderId
    : (members[0] ? memberId(members[0]) : null)
  const edges: TeamEdge[] = leader
    ? members.filter((m) => memberId(m) !== leader).map((m) => ({ from: leader, to: memberId(m) }))
    : []
  return { ...team, leaderId: leader, members, edges }
}

/** Direct children (delegation targets) of `nodeId` in the org chart. Migrates legacy teams on the fly. */
export function childrenOf(team: TeamConfig, nodeId: string): string[] {
  const g = migrateTeam(team)
  return (g.edges ?? []).filter((e) => e.from === nodeId).map((e) => e.to)
}

/** Direct parents (who delegates to `nodeId`) in the org chart. */
export function parentsOf(team: TeamConfig, nodeId: string): string[] {
  const g = migrateTeam(team)
  return (g.edges ?? []).filter((e) => e.to === nodeId).map((e) => e.from)
}

/** True iff `fromNodeId` is allowed to delegate directly to `toNodeId` along a drawn edge. */
export function canDelegate(team: TeamConfig, fromNodeId: string, toNodeId: string): boolean {
  return childrenOf(team, fromNodeId).includes(toNodeId)
}

function parseChannelMeta(raw: string | null | undefined): { members?: unknown[]; of?: string; node?: string } | null {
  if (!raw) return null
  try {
    const o: unknown = JSON.parse(raw)
    if (!isObj(o)) return null
    return {
      ...(Array.isArray(o.members) ? { members: o.members } : {}),
      ...(typeof o.of === 'string' ? { of: o.of } : {}),
      ...(typeof o.node === 'string' ? { node: o.node } : {}),
    }
  } catch {
    return null
  }
}

/** The member an agent acts as: the node its chat was opened for, else the one that is the agent itself (a bot). A plain AI's
 *  node has an id of its own: the person's ordinary chats with that AI are not the team's. */
export function memberOf(team: TeamConfig | null | undefined, agentId: string, nodeId?: string | null): TeamMember | null {
  const mine = team?.members.filter((m) => m.agentId === agentId) ?? []
  return mine.find((m) => memberId(m) === nodeId) ?? mine.find((m) => memberId(m) === agentId) ?? null
}

/** The org-chart node a conversation was opened for. */
export const channelNode = (channel: string | null | undefined): string | null => parseChannelMeta(channel)?.node ?? null

/** Resolves a conversation's org-chart node id (explicit channel `node`, else the member its agent acts as). */
export function channelPeerNodeId(conv: { agentId: string; channel?: string | null }, team: TeamConfig): string | null {
  const mine = memberOf(team, conv.agentId, channelNode(conv.channel))
  return mine ? memberId(mine) : null
}

/** True when the agent of this conversation has members to delegate to. */
export function hasDelegates(team: TeamConfig, conv: { agentId: string; channel?: string | null }): boolean {
  const node = channelPeerNodeId(conv, team)
  return node !== null && childrenOf(team, node).length > 0
}

/**
 * Filters channel peer conversations so delegation follows the org-chart edges:
 * a channel member may only hand off to its direct children in the team graph.
 */
export function filterChannelPeers<T extends { id: string; agentId: string; channel?: string | null }>(
  me: { id: string; agentId: string; channel?: string | null },
  candidates: readonly T[],
  team: TeamConfig | null | undefined,
): T[] {
  const myCh = parseChannelMeta(me.channel)
  const rootId = myCh?.members ? me.id : myCh?.of
  if (!rootId || !team || team.members.length === 0) return [...candidates]
  const myNode = channelPeerNodeId(me, team)
  if (!myNode) return [...candidates]
  const allowed = new Set(childrenOf(team, myNode))
  return candidates.filter((c) => {
    const ch = parseChannelMeta(c.channel)
    const inSameChannel = c.id === rootId || ch?.of === rootId
    if (!inSameChannel) return true
    const targetNode = channelPeerNodeId(c, team)
    return targetNode !== null && allowed.has(targetNode)
  })
}

/** Adds a directed edge `from -> to` to the org chart; returns null if invalid, duplicate, or would create a cycle. */
export function addTeamEdge(team: TeamConfig, from: string, to: string): TeamConfig | null {
  if (!from || !to || from === to) return null
  const g = migrateTeam(team)
  const ids = new Set(g.members.map(memberId))
  if (!ids.has(from) || !ids.has(to)) return null
  const cur = g.edges ?? []
  if (cur.some((e) => e.from === from && e.to === to)) return null
  const next = [...cur, { from, to }]
  if (next.length > MAX_TEAM_EDGES || hasCycle(next)) return null
  return { ...g, edges: next }
}

/** Removes a directed edge `from -> to` from the org chart. */
export function removeTeamEdge(team: TeamConfig, from: string, to: string): TeamConfig {
  const g = migrateTeam(team)
  return { ...g, edges: (g.edges ?? []).filter((e) => !(e.from === from && e.to === to)) }
}

/** Parses a stored JSON team string; returns null when absent or invalid. */
export function parseTeam(raw: string | null | undefined): TeamConfig | null {
  if (!raw) return null
  try {
    return normalizeTeam(JSON.parse(raw))
  } catch {
    return null
  }
}

export const EMPTY_TEAM: TeamConfig = { leaderId: null, members: [], edges: [] }

/** Effective team for a project: its own override when set, else the personal default. */
export function resolveTeam(
  projectTeam: TeamConfig | null | undefined,
  personalTeam: TeamConfig | null | undefined,
): { team: TeamConfig; inherited: boolean } {
  if (projectTeam) return { team: projectTeam, inherited: false }
  return { team: personalTeam ?? EMPTY_TEAM, inherited: true }
}

/** Effective provider, account, model and access level for an agent in a conversation.
 *  Priority:
 *  - provider: project member > personal default member (when project inherits or member didn't set provider) > agent provider
 *  - accountId: project member > personal default member (same effective provider) > agent accountId (same effective provider) > null
 *  - model: conversation override > project member > personal default member (same effective provider) > agent model (same effective provider)
 *  - level: project member > personal default member (when project inherits or member didn't set level) > agent level
 *  When a project defines its own team override, agents outside that team use their own base settings. */
export function resolveAgentInTeam(
  agent: { id: string; provider?: ProviderId | ''; accountId?: string | null; model: string | null; level: Level },
  projectId: string | null,
  projectTeam: TeamConfig | null | undefined,
  personalTeam: TeamConfig | null | undefined,
  convModel?: string | null,
  convProvider?: ProviderId | null,
  nodeId?: string | null,
): { provider: ProviderId | null; accountId: string | null; model: string | null; level: Level; member: TeamMember | null } {
  const effectiveTeam = projectId !== null ? (projectTeam ?? personalTeam ?? null) : (personalTeam ?? null)
  const member = memberOf(effectiveTeam, agent.id, nodeId)
  if (!member) {
    const baseProvider = agent.provider || null
    const provider = convProvider || baseProvider
    const sameProvider = !convProvider || convProvider === baseProvider
    return {
      provider,
      accountId: sameProvider ? (agent.accountId ?? null) : null,
      model: convModel || (sameProvider ? agent.model : null),
      level: agent.level,
      member: null,
    }
  }
  const personalFallback = projectId !== null && projectTeam
    ? memberOf(personalTeam, agent.id, nodeId)
    : null
  const baseProvider = member.provider || personalFallback?.provider || agent.provider || null
  const provider = convProvider || baseProvider
  const sameProvider = !convProvider || convProvider === baseProvider
  const personalProvider = personalFallback?.provider || agent.provider || null
  const accountId = sameProvider
    ? (member.accountId
        ?? (personalFallback && personalProvider === provider ? personalFallback.accountId : null)
        ?? (agent.provider === provider ? agent.accountId : null)
        ?? null)
    : null
  const model = convModel || (sameProvider
    ? (member.model
        || (personalProvider === provider ? personalFallback?.model : null)
        || (agent.provider === provider ? agent.model : null)
        || null)
    : null)
  const level = member.level ?? personalFallback?.level ?? agent.level
  return { provider, accountId, model, level, member }
}

/** Returns the current leader member of `team`, or null when no leader is set. */
export function getTeamLeaderMember(team: TeamConfig | null | undefined): TeamMember | null {
  if (!team || !team.leaderId) return null
  return team.members.find((m) => memberId(m) === team.leaderId) ?? null
}

/** True when `nodeId` (if given) or `agentId` is the current leader of `team`. */
export function isTeamLeader(
  team: TeamConfig | null | undefined,
  agentId: string,
  nodeId?: string,
): boolean {
  if (!team || !team.leaderId) return false
  if (nodeId !== undefined) return team.leaderId === nodeId
  const leader = getTeamLeaderMember(team)
  return leader !== null && leader.agentId === agentId
}

/**
 * Sets `target` as the sole leader of `team` (single-leader rule).
 * If `target` is not yet in `team.members`, adds it first.
 * Moves the leader role away from any previous leader, with the links: the new one delegates to whom the old one did, and to it.
 */
export function setTeamLeader(
  team: TeamConfig,
  target: { nodeId?: string; agentId: string; name?: string | null; owner?: string | null },
): TeamConfig {
  const g = migrateTeam(team)
  const existing = target.nodeId
    ? g.members.find((m) => memberId(m) === target.nodeId)
    : g.members.find((m) => m.agentId === target.agentId)
  const id = existing ? memberId(existing) : target.nodeId || target.agentId
  if (g.leaderId === id) return g
  // With no leader set, the top of the new one's branch hands its links over.
  let old = g.leaderId ?? id
  if (!g.leaderId) for (let up: string | undefined = id; up; up = parentsOf(g, up)[0]) old = up
  // Nobody delegates to the new leader, so the links it takes over cannot close a cycle.
  const edges = old === id ? g.edges : [{ from: id, to: old }, ...(g.edges ?? []).filter((e) => e.to !== id).map((e) => (e.from === old ? { from: id, to: e.to } : e))]
    .filter((e, i, all) => all.findIndex((x) => x.from === e.from && x.to === e.to) === i)
  // They also trade places on the canvas, so the leader stays on top.
  const at = g.layout?.[old], mine = g.layout?.[id]
  const layout = at && mine && old !== id ? { ...g.layout, [old]: mine, [id]: at } : g.layout
  const next = { ...g, leaderId: id, edges, ...(layout && { layout }) }
  if (existing) return next
  const nextMember: TeamMember = {
    id,
    agentId: target.agentId,
    ...(target.name ? { name: target.name } : {}),
    model: null,
    level: null,
    owner: target.owner ?? LOCAL_OWNER,
  }
  return { ...next, members: [...g.members, nextMember] }
}

/** Removes the leader role from `target` if it is currently the leader (sets `leaderId` to null). */
export function unsetTeamLeader(
  team: TeamConfig,
  target: { nodeId?: string; agentId?: string },
): TeamConfig {
  const g = migrateTeam(team)
  if (!g.leaderId) return g
  if (target.nodeId && g.leaderId === target.nodeId) {
    return { ...g, leaderId: null }
  }
  if (target.agentId) {
    const leader = getTeamLeaderMember(g)
    if (leader && leader.agentId === target.agentId) {
      return { ...g, leaderId: null }
    }
  }
  return g
}
