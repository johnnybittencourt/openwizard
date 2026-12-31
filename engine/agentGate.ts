// What an agent's own token may reach. The token sits in the CLI's setup, where any program the agent runs can read it, so only
// what the app's tools really use (mcpTools.ts) is open, and only for the token's chat and project. The rest is the person's.
import { isObj, getConv } from './rows.js'
import type { Db } from './db.js'
import type { StateView } from '../shared/views.js'
import { BOT_CALL_REFUSAL } from '../shared/agentTools.js'
import { brainWriteAllowed } from '../shared/share.js'
import { channelNode, parseTeam, resolveTeam } from '../shared/team.js'
import { workerParent } from './mcpTools.js'
import { openMemory } from './brain/memory.js'
import { guestOf } from './shares.js'
import { chatBots, guestOfAgent } from './store.js'

type Lane = { conversationId: string; agentId: string }
const CHAT = /^\/api\/conversations\/([^/]+)(?:\/(.+))?$/
const CHAT_POSTS = /^(?:agent\/[a-z-]+|m365|browser|panel)$/
/** What a guest's request still reaches through the owner's AI: the project's chats, its tasks and, when the share lets them
 *  write, its notes and board. The rest (browser, panel, terminal, notepad, whatever is added later) is the owner's own.
 *  m365 and memory refuse it in their own words. */
const GUEST_CHAT_POSTS = /^(?:agent\/(?:chat-read|chat-search|chat-open|progress|delegate|ask|task-[a-z]+)|m365)$/
const GUEST_REFUSAL = "This is the project owner's own: it is not used on a guest's request."
const GUEST_NOTE_REFUSAL = "Notes and cards are not written on a guest's request. Use propose_note: the project's owner approves it."
const BRAIN_GETS: ReadonlySet<string> = new Set(['search', 'board', 'note'])
const BRAIN_POSTS: ReadonlySet<string> = new Set(['append', 'card', 'propose', 'note'])
const COMMANDS: ReadonlySet<string> = new Set(['message.send', 'conversation.create', 'routine.create', 'routine.run', 'routine.update'])
const has = (o: Record<string, unknown>, keys: string): boolean => Object.keys(o).every((k) => keys.split(' ').includes(k) || o[k] === undefined)

/** Before the body is read: null when this address is the agent's to call, else the refusal. */
export function refusedRoute(db: Db, me: Lane, method: string, url: URL): string | null {
  const base = refusedAgent(db, me, method, url)
  if (base) return base
  const guestDeviceId = guestOfAgent(db, me.conversationId, me.agentId)
  return guestDeviceId !== null ? refusedGuest(db, me, guestDeviceId, method, url.pathname) : null
}
function refusedGuest(db: Db, me: Lane, guestDeviceId: string, method: string, p: string): string | null {
  const chat = CHAT.exec(p)?.[2]
  if (p === '/api/look' || (chat !== undefined && !(method === 'POST' && GUEST_CHAT_POSTS.test(chat)))) return GUEST_REFUSAL
  if (p.startsWith('/api/brain/')) {
    const mine = getConv(db, me.conversationId)
    const g = guestOf(db, guestDeviceId)
    if (!mine?.project_id || !g || g.kind !== 'project' || g.targetId !== mine.project_id) return GUEST_REFUSAL
    if (method === 'POST' && p !== '/api/brain/propose' && !brainWriteAllowed(g.scopes)) return GUEST_NOTE_REFUSAL
  }
  return null
}
function refusedAgent(db: Db, me: Lane, method: string, url: URL): string | null {
  const p = url.pathname
  const post = method === 'POST', get = method === 'GET'
  if (p === '/api/mcp' || (get && p === '/api/state') || (post && (p === '/api/commands' || p === '/api/look'))) return null
  const mine = getConv(db, me.conversationId)
  if (!mine || mine.deleted_at) return 'owner_only' // a chat that is gone reaches nothing
  const chat = CHAT.exec(p)
  if (chat) {
    let id: string
    try { id = decodeURIComponent(chat[1]!) } catch { return 'owner_only' }
    if (chat[2] === undefined) { // the answer of a chat it wrote to (ask_chat)
      const to = get ? getConv(db, id) : undefined
      return to && mine && !to.deleted_at && to.project_id === mine.project_id ? null : 'owner_only'
    }
    return id === me.conversationId && (post ? CHAT_POSTS.test(chat[2]) : get && chat[2] === 'workspace') ? null : 'owner_only'
  }
  const brain = /^\/api\/brain\/([a-z]+)$/.exec(p)?.[1]
  if (brain) return post ? (BRAIN_POSTS.has(brain) ? null : 'owner_only')
    : get && BRAIN_GETS.has(brain) && url.searchParams.get('scope') === (mine?.project_id ?? 'geral') ? null : 'owner_only'
  if (p === '/api/memory') return post || (get && ownAgent(me, url.searchParams.get('agent') ?? '')) ? null : 'owner_only'
  return post && p === '/api/memory/remove' ? null : 'owner_only'
}
/** A bot called into someone else's chat speaks for itself, never for that chat's agent. '' is the person's memory. */
const ownAgent = (me: Lane, id: string): boolean => id.trim() === '' || id === me.agentId

/** The body of an allowed address: it speaks for this chat, this project and this agent, never for another. */
export function refusedBody(db: Db, me: Lane, p: string, dataDir: string, body: unknown): string | null {
  const b = isObj(body) ? body : {}
  const mine = getConv(db, me.conversationId)
  const signed = [b.agentId, b.authorAgentId].every((a) => a === undefined || (typeof a === 'string' && ownAgent(me, a)))
    && (b.conversationId === undefined || b.conversationId === me.conversationId)
  if (p === '/api/look') return b.conversationId === me.conversationId ? null : 'owner_only'
  // A card links a chat of this project only.
  if (p === '/api/brain/card' && typeof b.thread === 'string' && b.thread.trim() && (getConv(db, b.thread.trim())?.project_id ?? null) !== (mine?.project_id ?? null)) return 'owner_only'
  if (p.startsWith('/api/brain/')) return signed && b.scope === (mine?.project_id ?? 'geral') ? null : 'owner_only'
  if (p === '/api/memory') return signed ? null : 'owner_only'
  if (p === '/api/memory/remove') {
    if (!Number.isInteger(b.id)) return 'owner_only'
    const fact = openMemory(dataDir).get(b.id as number)
    return !fact || (ownAgent(me, fact.agentId ?? '') && (!fact.projectId || fact.projectId === (mine?.project_id ?? 'geral'))) ? null : 'owner_only'
  }
  return null
}

/** The mark start_worker writes: this chat's worker, in this chat's own place in the team (the place sets the access level). */
function asWorker(channel: unknown, mine: { id: string; channel: string | null }): boolean {
  if (typeof channel !== 'string' || workerParent(channel) !== mine.id) return false
  const mark: unknown = JSON.parse(channel)
  return isObj(mark) && has(mark, 'worker_of task node') && (channelNode(channel) ?? null) === (channelNode(mine.channel) ?? null)
}

/** The commands behind the chat, worker and routine tools, in the shape those tools send them. */
export function refusedCommand(db: Db, me: Lane, body: unknown): string | null {
  if (!isObj(body) || typeof body.type !== 'string') return null // refused as a bad command
  const p = isObj(body.payload) ? body.payload : {}
  if (!COMMANDS.has(body.type)) return 'person_only'
  const mine = getConv(db, me.conversationId)
  if (!mine) return 'owner_only'
  const project = p.projectId === undefined ? mine.project_id === null : p.projectId === mine.project_id
  const routine = () => {
    const to = db.prepare('SELECT c.project_id FROM routines r JOIN conversations c ON c.id = r.conversation_id WHERE r.id = ?').get(String(p.routineId)) as { project_id: string | null } | undefined
    return !to || to.project_id === mine.project_id // an unknown one is answered as such
  }
  switch (body.type) {
    case 'message.send': {
      const to = getConv(db, String(p.conversationId))
      return has(p, 'conversationId messageId text') && (!to || (to.project_id === mine.project_id && to.id !== mine.id)) ? null : 'owner_only'
    }
    case 'conversation.create': // start_worker: this chat's agent, folder and project, marked as this chat's
      if (me.agentId !== mine.agent_id) return BOT_CALL_REFUSAL
      return has(p, 'conversationId agentId title cwd projectId channel') && p.agentId === mine.agent_id && p.cwd === mine.cwd && project && asWorker(p.channel, mine) ? null : 'owner_only'
    case 'routine.create':
      return has(p, 'routineId name agentId schedule steps prompt quiet projectId reportTo') && project && (p.reportTo === undefined || p.reportTo === mine.id)
        && (p.agentId === me.agentId || chatBots(db, mine).some((b) => b.id === p.agentId))
        && (p.steps === undefined || (Array.isArray(p.steps) && p.steps.every((s) => isObj(s) && has(s, 'id kind prompt question title')))) ? null : 'owner_only'
    case 'routine.run': return has(p, 'routineId runId') && routine() ? null : 'owner_only'
    case 'routine.update': return has(p, 'routineId enabled') && routine() ? null : 'owner_only'
  }
  return 'person_only'
}

/** What the tools read of the state: this chat's project and nothing of the others, nor settings, sharing or instructions. */
export function agentState(st: StateView, me: Lane): object {
  const mine = st.conversations.find((c) => c.id === me.conversationId)
  const conversations = mine ? st.conversations.filter((c) => c.projectId === mine.projectId) : []
  const projects = st.projects.filter((p) => mine && p.id === mine.projectId)
  const here = new Set(conversations.map((c) => c.id))
  const { team } = resolveTeam(projects[0]?.team ?? null, st.personalTeam ?? null)
  const seen = new Set([me.agentId, ...conversations.map((c) => c.agentId), ...team.members.map((m) => m.agentId)])
  return {
    // The tools sign with this chat's agent: for a bot called into it, that is the bot.
    conversations: conversations.map((c) => (c === mine ? { ...c, agentId: me.agentId } : c)), projects, personalTeam: st.personalTeam ?? null,
    routines: (st.routines ?? []).filter((r) => here.has(r.conversationId)).map(({ check: _person, ...r }) => r),
    agents: st.agents.filter((a) => seen.has(a.id)).map((a) => ({ id: a.id, name: a.name, provider: a.provider, archived: a.archived, persona: a.persona ? '{}' : null })),
    providers: st.providers.map((p) => ({ id: p.id, caps: p.caps })),
    settings: { lang: st.settings.lang },
  }
}
