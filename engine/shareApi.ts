// What a share guest's session sees and may do. A guest is shut in one share: a fixed set of reads, their share's
// conversations only, and a few commands gated by scope. Everything else answers 403 (engine/api.ts asks these helpers).
import { askKind, guestMustWait, guestNeed, guestRunsNow, shareCovers } from '../shared/share.js'
import { openingCalls } from '../shared/chat/mentions.js'
import { guestMessageText } from '../shared/guestMessage.js'
import { memberId, normalizeTeam } from '../shared/team.js'
import type { AgentView, AnyEvent, AttentionKind, AttentionView, ConversationView, Level, MessageView, QuestionView, ShareVia, Snapshot, StateView, TeamConfig, TeamMember } from '../shared/views.js'
import type { Db } from './db.js'
import { hidePaths } from './redact.js'
import { askedByApp, getConv, getPersonalTeam, getProject, isObj, one } from './rows.js'
import { dismissedOf, type Guest, guestSeesConv, shareOwnerName } from './shares.js'
import { projectBots } from './store.js'

/** Never a path of this machine, nor a secret's name, in what a guest reads. */
const plainConv = <C extends ConversationView & { asks?: AttentionView[] }>(c: C): C => ({ ...c, cwd: '', worktree: null, ...(c.asks && { asks: c.asks.map(plainAsk) }) })
/** What an AI was handed when it took a conversation over is the owner's context (their personal memory is in it), not a message. */
const plainMsg = (m: MessageView): MessageView => (m.kind === 'handoff' ? { ...m, text: '' } : m)
const plainAgent = (a: AgentView): AgentView => ({ ...a, instructions: '', endpoint: null, apiKeyEnv: null, accountId: null, fallbacks: [] })

/** A conversation's folders on this machine (its own, its worktree's, its project's): a guest reads each as ".", and the
 *  owner's home as "~" (hidePaths), in messages, tools and requests alike. */
function foldersOf(cwd: string | null | undefined, worktree: string | null | undefined, project: string | null | undefined): Record<string, string> {
  return Object.fromEntries([cwd, worktree, project].filter((p): p is string => !!p).map((p) => [p, '.']))
}
function convFolders(db: Db, conversationId: string): Record<string, string> {
  const c = getConv(db, conversationId)
  if (!c) return {}
  let wt: unknown = null
  try {
    wt = c.worktree ? (JSON.parse(c.worktree) as { path?: unknown }).path : null
  } catch { /* none */ }
  return foldersOf(c.cwd, typeof wt === 'string' ? wt : null, c.project_id ? getProject(db, c.project_id)?.folder : null)
}
/** The link a connector asks the owner to open may sign in whoever opens it: a guest reads only which site it is. Which of the
 *  owner's accounts a bot would bring is the owner's to read. */
export function plainAsk(a: AttentionView): AttentionView {
  if (a.detail?.tool === 'bring_bot') {
    const { connectors: _theirs, ...input } = a.detail.input as Record<string, unknown>
    return { ...a, detail: { ...a.detail, input } }
  }
  if (a.detail?.tool !== 'connector_link') return a
  const input = a.detail.input as { url?: unknown }
  return { ...a, detail: { ...a.detail, input: { ...input, url: URL.canParse(String(input.url)) ? `${new URL(String(input.url)).origin}/` : '' } } }
}
/** Anything a guest reads from one conversation (tool details, requests), without a path of this machine. */
export const guestPaths = <T>(db: Db, conversationId: string, v: T): T => hidePaths(v, convFolders(db, conversationId))

/** The team a shared project runs with: its own, else the owner's personal default. */
function projectTeam(db: Db, projectId: string): TeamConfig | null {
  const p = getProject(db, projectId)
  if (!p) return null
  return (p.team ? normalizeTeam(JSON.parse(p.team)) : null) ?? getPersonalTeam(db)
}

/** /api/state for a guest: their share's conversations, its project (no folder), the agents those use, no settings of the owner.
 *  `via`: how this request reached here (through the relay, or straight), for the "Conectado via internet" line. */
export function guestState(db: Db, st: StateView, g: Guest, via: ShareVia = 'direct'): StateView {
  // Never the owner's spending (costUsd), nor a path in a preview or a step label.
  const conversations = st.conversations.filter((c) => !c.deleted && shareCovers(g, c))
    .map(({ costUsd: _cost, ...c }) => plainConv(guestPaths(db, c.id, c)))
  const project = g.kind === 'project' ? st.projects.find((p) => p.id === g.targetId) ?? null : null
  const team = project ? (project.team ?? st.personalTeam ?? null) : null
  const ids = new Set([...conversations.map((c) => c.agentId), ...(team?.members.map((m) => m.agentId) ?? [])])
  const { replaced: _replaced, lost: _lost, ...engine } = st.engine // the owner's damaged files: theirs to read
  return {
    engine,
    settings: { continueCutTurns: st.settings.continueCutTurns, lang: st.settings.lang },
    agents: st.agents.filter((a) => ids.has(a.id) || a.peer?.personId === g.personId).map(plainAgent),
    providers: [],
    projects: project ? [{ ...project, folder: '' }] : [],
    conversations,
    seq: st.seq,
    routines: [],
    accounts: [],
    defaultSignIn: {},
    personalTeam: project && !project.team ? (st.personalTeam ?? null) : null,
    sharing: st.sharing ? { mode: st.sharing.mode, people: st.sharing.people.filter((p) => p.shareId === g.shareId), pending: [], dismissed: dismissedOf(db, g.personId) } : undefined,
    caller: { role: 'member', deviceId: g.deviceId, guest: { personId: g.personId, name: g.name, shareId: g.shareId, kind: g.kind,
      targetId: g.targetId, title: g.title, scopes: g.scopes, owner: shareOwnerName(db, g.shareId), via } },
  }
}

export function guestSnapshot(s: Snapshot): Snapshot {
  const hidden = hidePaths(s, foldersOf(s.conversation.cwd, s.conversation.worktree?.path, s.project?.folder))
  return { ...hidden, messages: hidden.messages.map(plainMsg), attention: hidden.attention.map(plainAsk), conversation: plainConv(hidden.conversation), project: hidden.project ? { ...hidden.project, folder: '' } : null }
}

/** One event of the stream, as a guest may see it (null: not theirs). Conversation streams of their share; from the engine
 *  stream only the share's own changes and the engine's life. */
export function guestEvent(db: Db, g: Guest, seen: Map<string, boolean>, e: AnyEvent): AnyEvent | null {
  if (e.stream.startsWith('conv:')) {
    const id = e.stream.slice(5)
    let ok = seen.get(id)
    if (ok === undefined) seen.set(id, (ok = guestSeesConv(db, g, id)))
    if (!ok || e.type === 'usage.recorded') return null // the owner's spending
    if (e.type === 'message.created' || e.type === 'message.delta' || e.type === 'message.edited') {
      // A stream picked up from an older point never brings back what was deleted since.
      const m = e.type === 'message.created' ? e.data.message.id : e.data.id
      if (!one(db, 'SELECT 1 FROM messages WHERE id = ? AND deleted_batch IS NULL', m)) return null
    }
    if (e.type === 'attention.changed') return guestPaths(db, id, { ...e, data: { ...e.data, attention: plainAsk(e.data.attention) } })
    return guestPaths(db, id, e.type === 'message.created' ? { ...e, data: { ...e.data, message: plainMsg(e.data.message) } } : e)
  }
  switch (e.type) {
    case 'engine.closing':
    case 'engine.recovered':
      return e
    // Only their own share's: another project's share (its people, its invites) is none of theirs.
    case 'share.changed':
      return e.data.shareId === g.shareId ? e : null
    case 'project.changed':
      return g.kind === 'project' && e.data.project.id === g.targetId ? { ...e, data: { ...e.data, project: { ...e.data.project, folder: '' } } } : null
    case 'conversation.changed': {
      const c = e.data.conversation
      const ok = shareCovers(g, c)
      seen.set(c.id, ok && !c.deleted) // also when it leaves the project: its stream ends for them here
      if (!ok) return null
      return { ...e, data: { ...e.data, conversation: plainConv(guestPaths(db, c.id, c)) } }
    }
    default:
      return null
  }
}

export type GuestCommand =
  | { kind: 'pass'; body: { id: string; type: string; payload: Record<string, unknown> }; audit?: string }
  | { kind: 'hold'; conversationId: string; messageId: string; text: string; mentions: string[] }
  | { kind: 'deny'; status: number; error: string }

const deny = (error: string, status = 403): GuestCommand => ({ kind: 'deny', status, error })
const convOf = (db: Db, sql: string, id: unknown): string | null =>
  typeof id === 'string' ? one<{ c: string }>(db, sql, id)?.c ?? null : null
/** Their own AI answers them even without 'run' (it runs on their machine, with their login). */
const agentPeer = (db: Db, conversationId: string): string | null => peerOf(db, 'SELECT agent_id FROM conversations WHERE id = ?', conversationId)
/** Whose AI a row belongs to (sql: the row's agent id); a bot called into a chat is not the chat's own AI. */
const peerOf = (db: Db, sql: string, id: string): string | null =>
  one<{ p: string | null }>(db, `SELECT peer_person_id p FROM agents WHERE id = (${sql})`, id)?.p ?? null

/** Checks one command body from a guest; what passes is rewritten to stay inside the share. */
export function checkGuestCommand(db: Db, g: Guest, raw: unknown, lang: string): GuestCommand {
  if (!isObj(raw) || typeof raw.id !== 'string' || typeof raw.type !== 'string' || !isObj(raw.payload)) return deny('bad_command', 400)
  const need = guestNeed(raw.type)
  if (!need) return deny('guest_forbidden')
  const p = raw.payload
  const body = { id: raw.id, type: raw.type, payload: { ...p } }
  if (need.target === 'project') {
    if (g.kind !== 'project' || p.projectId !== g.targetId || !g.scopes.includes(need.scope)) return deny('guest_forbidden')
    const team = projectTeam(db, g.targetId)
    const mine = (agentId: unknown) => typeof agentId === 'string'
      && !!one(db, 'SELECT 1 FROM agents WHERE id = ? AND peer_person_id = ? AND archived_at IS NULL', agentId, g.personId)
    const inTeam = (agentId: unknown) => team?.members.some((m) => m.agentId === agentId) ?? false
    if (raw.type === 'conversation.create') {
      if (!inTeam(p.agentId) && !mine(p.agentId)) return deny('guest_forbidden')
      body.payload = { conversationId: p.conversationId, agentId: p.agentId, projectId: g.targetId, ...(typeof p.title === 'string' && { title: p.title }) }
      return { kind: 'pass', body }
    }
    // project.team: from the guest come only the arrows, the positions and which of their own AIs are in it. All the rest (the
    // others' members with their level, account, model, name and role, the leader, any other field) is the team as it is now.
    if (p.team === null) return deny('guest_forbidden')
    const next = normalizeTeam(p.team)
    if (!next) return deny('bad_team', 400)
    if (next.members.some((m) => !inTeam(m.agentId) && !mine(m.agentId))) return deny('guest_forbidden')
    const cur = team ?? { leaderId: null, members: [] }
    const had = new Set(cur.members.map(memberId))
    const wants = new Set(next.members.map(memberId))
    const members = [...cur.members.filter((m) => !mine(m.agentId) || wants.has(memberId(m))),
      ...next.members.filter((m) => !had.has(memberId(m)) && mine(m.agentId))
        .map((m): TeamMember => ({ ...(m.id && { id: m.id }), agentId: m.agentId, model: null, level: null, owner: g.name }))]
    const ids = new Set(members.map(memberId))
    const { edges: _edges, layout: _layout, ...kept } = cur
    body.payload = { projectId: g.targetId, team: { ...kept, members, leaderId: cur.leaderId && ids.has(cur.leaderId) ? cur.leaderId : null,
      ...(next.edges && { edges: next.edges.filter((e) => ids.has(e.from) && ids.has(e.to)) }), ...(next.layout && { layout: next.layout }) } }
    return { kind: 'pass', body, audit: 'team' }
  }
  const conversationId = need.target === 'conversation' ? (typeof p.conversationId === 'string' ? p.conversationId : null)
    : need.target === 'turn' ? convOf(db, 'SELECT conversation_id c FROM turns WHERE id = ?', p.turnId)
      : need.target === 'attention' ? convOf(db, 'SELECT conversation_id c FROM attention WHERE id = ?', p.attentionId)
        : convOf(db, 'SELECT conversation_id c FROM deliveries WHERE id = ?', p.deliveryId)
  if (!conversationId || !guestSeesConv(db, g, conversationId)) return deny('guest_forbidden')
  if (raw.type !== 'message.send') {
    // Whose AI this very row is about, not the chat's: a bot of the owner may have been called into a guest's chat.
    const by = need.target === 'turn' ? peerOf(db, 'SELECT agent_id FROM turns WHERE id = ?', String(p.turnId))
      : need.target === 'delivery' ? peerOf(db, 'SELECT agent_id FROM deliveries WHERE id = ?', String(p.deliveryId))
        : peerOf(db, 'SELECT t.agent_id FROM attention a JOIN turns t ON t.id = a.turn_id WHERE a.id = ?', String(p.attentionId))
    if (!guestRunsNow(g.scopes, by, g.personId)) return deny('guest_forbidden')
    if (raw.type === 'attention.answer') {
      const a = one<{ kind: AttentionKind; level: Level; detail: string; provider_request_id: string }>(db, 'SELECT a.kind, a.detail, a.provider_request_id, t.level FROM attention a JOIN turns t ON t.id = a.turn_id WHERE a.id = ?', String(p.attentionId))
      const kind = a && askKind({ kind: a.kind, questions: (JSON.parse(a.detail) as { questions?: QuestionView[] }).questions })
      if (a && askedByApp(a)) return deny('guest_owner_approves') // whoever's turn it sits in, it is about the owner's things
      if (guestMustWait(g, by, kind, a?.level)) return deny(kind === 'question' ? 'guest_owner_answers' : 'guest_owner_approves')
      if (Array.isArray(p.attachments) && p.attachments.length) return deny('guest_no_files')
      if (p.chat) return deny('guest_forbidden') // a guest answers this one request, never the next ones
      // The owner's AI must not take their words for the owner's: they go with their name, like a message.
      const named = (v: unknown) => (typeof v === 'string' && v.trim() ? guestMessageText(lang, g.name, v, false) : v)
      if (by !== g.personId) Object.assign(body.payload, { ...('note' in p && { note: named(p.note) }),
        ...(Array.isArray(p.answers) && { answers: p.answers.map((x: unknown) => (isObj(x) && 'text' in x ? { ...x, text: named(x.text) } : x)) }) })
    }
    return { kind: 'pass', body }
  }
  const runs = guestRunsNow(g.scopes, agentPeer(db, conversationId), g.personId)
  if (!g.scopes.includes('chat')) return deny('guest_forbidden')
  if (Array.isArray(p.attachments) && p.attachments.length) return deny('guest_no_files')
  if (typeof p.messageId !== 'string' || typeof p.text !== 'string' || p.messageId.startsWith('worker:')) return deny('bad_command', 400)
  // A bot called with @ is judged like the chat's own AI: calling one of the owner's from a chat of theirs is no way around 'run'.
  const conv = getConv(db, conversationId)
  const bots = conv ? projectBots(db, conv, conv.agent_id) : []
  const mentions = Array.isArray(p.mentions) ? bots.filter((b) => (p.mentions as unknown[]).includes(b.id)) : []
  const called = [...mentions, ...openingCalls(p.text, bots)]
  if (!runs || !called.every((b) => guestRunsNow(g.scopes, b.peer_person_id, g.personId))) return { kind: 'hold', conversationId, messageId: p.messageId, text: p.text, mentions: mentions.map((b) => b.id) }
  body.payload = { conversationId, messageId: p.messageId, text: guestMessageText(lang, g.name, p.text, false),
    ...(p.mode === 'queue' || p.mode === 'steer' ? { mode: p.mode } : {}), ...(mentions.length && { mentions: mentions.map((b) => b.id) }) }
  return { kind: 'pass', body, audit: 'ran' }
}
