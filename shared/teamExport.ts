// Portable team file, also the shape of a ready-made team: members, roles and links. Accounts, access levels, owners and ids stay behind.
import { readBotExport, botExportOf, type BotExport } from './botExport.js'
import { hasCycle, isTeamIcon, LOCAL_OWNER, MAX_TEAM_EDGES, MAX_TEAM_MEMBERS, MAX_TEAM_NAME, memberId, migrateTeam } from './team.js'
import { PROVIDERS, type AgentView, type ProviderId, type TeamConfig, type TeamEdge, type TeamIconId, type TeamMember } from './views.js'

/** A bot member carries its bot; a plain AI has none, and always has a name. */
export type TeamExportMember = { key: string; name: string; role: string; provider: ProviderId | ''; model: string | null; bot?: BotExport }
export type TeamExport = {
  format: 'openwizard-team'; v: 1; name: string; icon?: TeamIconId
  leader: string | null; members: TeamExportMember[]; edges: TeamEdge[]
}
/** The AI chosen for one member; an empty provider leaves it to be decided. */
export type AiPick = { provider: ProviderId | ''; accountId: string | null; model: string | null }

type AgentLike = Pick<AgentView, 'id' | 'name' | 'instructions' | 'provider' | 'model' | 'persona' | 'peer' | 'archived'>

const obj = (x: unknown): Record<string, unknown> | null => typeof x === 'object' && x !== null && !Array.isArray(x) ? x as Record<string, unknown> : null
const str = (x: unknown, max: number) => typeof x === 'string' ? x.slice(0, max).trim() : ''

/** Someone else's AIs (a guest's) are not ours to hand out, and a deleted bot is gone: both are left out, with their links. */
export function teamExportOf(team: TeamConfig, agents: readonly AgentLike[], fallbackName: string): TeamExport {
  const g = migrateTeam(team)
  const keys = new Map<string, string>()
  const members = g.members.flatMap((m): TeamExportMember[] => {
    const a = agents.find((x) => x.id === m.agentId)
    if (!a || a.peer || a.archived) return []
    const key = `m${keys.size + 1}`
    keys.set(memberId(m), key)
    const provider = m.provider || (a.persona ? '' : a.provider)
    const model = provider ? m.model || (!a.persona && a.provider === provider ? a.model : null) || null : null
    return [{ key, name: m.name?.trim() || (a.persona ? '' : a.name), role: m.role?.trim() || '', provider, model, ...(a.persona && { bot: botExportOf(a) }) }]
  })
  return { format: 'openwizard-team', v: 1, name: g.name ?? fallbackName, ...(g.icon && { icon: g.icon }),
    leader: g.leaderId ? keys.get(g.leaderId) ?? null : null, members,
    edges: (g.edges ?? []).flatMap((e) => { const from = keys.get(e.from), to = keys.get(e.to); return from && to ? [{ from, to }] : [] }) }
}

export function parseTeamExport(json: string): TeamExport | null {
  let o: Record<string, unknown> | null
  try { o = obj(JSON.parse(json)) } catch { return null }
  if (!o || o.format !== 'openwizard-team' || o.v !== 1) return null
  const name = str(o.name, MAX_TEAM_NAME)
  if (!name || !Array.isArray(o.members) || !o.members.length || o.members.length > MAX_TEAM_MEMBERS) return null
  const members: TeamExportMember[] = []
  const keys = new Set<string>()
  for (const raw of o.members) {
    const m = obj(raw)
    const key = str(m?.key, 64)
    if (!m || !key || keys.has(key)) return null
    keys.add(key)
    const bot = m.bot === undefined ? undefined : readBotExport(m.bot)
    if (bot === null) return null
    const provider = PROVIDERS.includes(m.provider as ProviderId) ? m.provider as ProviderId : ''
    members.push({ key, name: str(m.name, 120) || (bot ? '' : key), role: str(m.role, 120), provider,
      model: (provider && str(m.model, 200)) || null, ...(bot && { bot }) })
  }
  if (o.leader !== null && !keys.has(o.leader as string)) return null
  const edges: TeamEdge[] = []
  if (!Array.isArray(o.edges) || o.edges.length > MAX_TEAM_EDGES) return null
  for (const raw of o.edges) {
    const e = obj(raw)
    if (!e || !keys.has(e.from as string) || !keys.has(e.to as string)) return null
    edges.push({ from: e.from as string, to: e.to as string })
  }
  if (hasCycle(edges)) return null
  return { format: 'openwizard-team', v: 1, name, ...(isTeamIcon(o.icon) && { icon: o.icon }), leader: o.leader as string | null, members, edges }
}

const templateOf = (persona: string | null | undefined): string | null => {
  try { return String(obj(JSON.parse(persona ?? 'null'))?.template ?? '') || null } catch { return null }
}
/** The bot the person already has for this member: from the library, any bot of that template; from a file, only the very same bot. */
export function botAlreadyHere<A extends AgentLike>(bot: BotExport, agents: readonly A[], library: boolean): A | undefined {
  return agents.find((a) => !a.archived && !a.peer && !!a.persona && (library ? templateOf(a.persona) === bot.persona.template
    : a.name === bot.name && a.instructions === bot.instructions && (templateOf(a.persona) ?? '') === bot.persona.template))
}

/** The team to save, once every member has its agent. */
export function teamOfExport(t: TeamExport, agentOf: ReadonlyMap<string, string>, picks: ReadonlyMap<string, AiPick>, newId: () => string): TeamConfig {
  const ids = new Map<string, string>()
  const members = t.members.map((m): TeamMember => {
    const agentId = agentOf.get(m.key)!
    const pick = picks.get(m.key)
    // Plain AIs of one provider share an agent, so each node needs its own id; a bot keeps its agent's, as when added by hand.
    const id = m.bot && ![...ids.values()].includes(agentId) ? agentId : newId()
    ids.set(m.key, id)
    return { id, agentId, ...(m.name && { name: m.name }), ...(pick?.provider && { provider: pick.provider }),
      ...(pick?.provider && pick.accountId && { accountId: pick.accountId }), model: (pick?.provider && pick.model) || null, level: null,
      ...(m.role && { role: m.role }), owner: LOCAL_OWNER }
  })
  return { leaderId: t.leader && ids.get(t.leader)!, members, name: t.name, ...(t.icon && { icon: t.icon }),
    edges: t.edges.map((e) => ({ from: ids.get(e.from)!, to: ids.get(e.to)! })) }
}
