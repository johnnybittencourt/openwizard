// Engine routes for agent workspace MCP tools:
// - file_read_open: reads the file open in the panel (visible range or requested range) with explorer SECRET rules
// - changes_read: reads the diff the person is reviewing (scope, files, capped patch of one file)
// - terminal_read: reads the last N <= 400 redacted lines of the conversation's terminal output
// - terminal_send: runs a command in the project terminal, gated by conversation access level
// - notes_read / notes_append: reads or proposes appending to the conversation's notepad
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  AI_BOTS_MAX,
  appendNotesText,
  BOT_CALL_REFUSAL,
  CHANGES_MAX_FILES,
  CHANGES_MAX_PATCH_BYTES,
  clampTerminalTimeout,
  NOTES_APPEND_MAX_CHARS,
  NOTES_READ_MAX_CHARS,
  requiresNotesAppendApproval,
  requiresTerminalApproval,
  sliceLinesCapped,
  stripAnsi,
  tailLinesCapped,
  TERMINAL_SEND_MAX_CMD_CHARS,
} from '../shared/agentTools.js'
import { isSystemBrowserCommand } from '../shared/browserControl.js'
import { norm, normMap } from '../shared/chat/find.js'
import { parse, plainText } from '../shared/chat/markdown.js'
import { fromChatMessage } from '../shared/chat/rows.js'
import {
  addTeamEdge,
  channelNode,
  channelPeerNodeId,
  childrenOf,
  isTeamLeader,
  MAX_TEAM_MEMBERS,
  memberId,
  migrateTeam,
  parseTeam,
  resolveAgentInTeam,
  resolveTeam,
} from '../shared/team.js'
import { isWorker } from '../shared/threadState.js'
import { type FlowStep, MAX, type TeamMember } from '../shared/views.js'
import type { Route, RouteCtx, RouteOut } from './api.js'
import { relTo } from './checkpoint.js'
import { listConnectors } from './connectors.js'
import { systemClock } from './clock.js'
import { type Db, onCommit, tx } from './db.js'
import { CAPS, readAgentChanges } from './diff.js'
import { isHiddenPath, MAX_NOTEPAD, readNotepad, resolveProjectRoot, writeNotepad } from './explorer.js'
import { ACTIVE_TURN, DEFAULT_SETTINGS, MS, KV, type Agent, type Attention, type Conversation, type Delivery, type Failure, type Level, type Message, type Settings, type Turn } from './model.js'
import { redact } from './redact.js'
import { ACTIVE, askingTurn, attentionView, callerTurn, conv, emit, getAgent, getConv, getPersonalTeam, getProject, insert, isObj, kvGet, many, one, within } from './rows.js'
import { peopleIn } from './shares.js'
import { answeredAhead, answerers, chatBots, effectiveAgent, guestOfAgent, looseBots, passAsks, passCard, projectBots } from './store.js'
import { buildInstructions, MAX_SKILL_CHARS, MAX_SKILLS } from '../shared/botExport.js'
import { say } from './say.js'
import { gitOut, repoAt } from './git.js'
import { create as createWorktree, discard } from './worktree.js'
import { format } from '../shared/i18n/index.js'

export function conversationLevel(c: RouteCtx, conversationId: string, agentId: string): Level {
  const turn = callerTurn(c.db, c.caller, conversationId)
  if (turn) return turn.level
  const agent = getAgent(c.db, agentId)
  if (!agent) return 'ask'
  const convRow = getConv(c.db, conversationId)
  const projectTeam = convRow?.project_id ? parseTeam(getProject(c.db, convRow.project_id)?.team) : null
  return resolveAgentInTeam(agent, convRow?.project_id ?? null, projectTeam, getPersonalTeam(c.db),
    null, null, channelNode(convRow?.channel)).level
}

/**
 * Inserts a pending `attention` approval row with `provider_request_id = "mcp:<id>"` and waits
 * until the person allows/denies it (or it expires/cancels). Never enqueues a provider `answer` effect.
 */
export async function requestMcpApproval(
  c: RouteCtx,
  conversationId: string,
  opts: { tool: string; summary: string; input: Record<string, unknown>; level: Level },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const turnId = askingTurn(c.db, c.caller, conversationId)?.id
  if (!turnId) return { ok: false, error: 'approval_unavailable' }
  if (answeredAhead(c.db, turnId, { summary: opts.summary, detail: { tool: opts.tool, input: opts.input } })) return { ok: true }

  const savedSettings = kvGet<Partial<Settings>>(c.db, KV.settings)
  const ttlMs = typeof savedSettings?.attentionTtlMs === 'number' && savedSettings.attentionTtlMs > 0
    ? savedSettings.attentionTtlMs
    : DEFAULT_SETTINGS.attentionTtlMs
  const now = c.now()
  const expiresAt = now + Math.min(ttlMs, MS.toolAsk)
  const id = randomUUID()

  tx(c.db, () => {
    insert(c.db, 'attention', {
      id,
      turn_id: turnId,
      conversation_id: conversationId,
      kind: 'approval',
      provider_request_id: `mcp:${id}`,
      summary: redact(opts.summary),
      options: '[]',
      detail: JSON.stringify(redact({ tool: opts.tool, input: opts.input })),
      level: opts.level,
      state: 'pending',
      expires_at: expiresAt,
      created_at: now,
      tool_id: null,
    })
    const row = one<Attention>(c.db, 'SELECT * FROM attention WHERE id = ?', id)!
    emit({ db: c.db, clock: c.engine.clock ?? systemClock, now }, conv(conversationId), 'attention.changed', {
      attention: attentionView(row),
    })
  })

  return new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
    let settled = false
    const finish = (res: { ok: true } | { ok: false; error: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      off()
      resolve(res)
    }
    const check = () => {
      let row: Pick<Attention, 'state' | 'decision'> | undefined
      try {
        row = one<Pick<Attention, 'state' | 'decision'>>(c.db, 'SELECT state, decision FROM attention WHERE id = ?', id)
      } catch {
        return finish({ ok: false, error: 'cancelled' })
      }
      if (!row) return finish({ ok: false, error: 'cancelled' })
      if (row.state === 'answered') {
        finish(row.decision === 'allow' ? { ok: true } : { ok: false, error: 'denied' })
      } else if (row.state === 'expired' || row.state === 'cancelled') {
        finish({ ok: false, error: row.state })
      }
    }
    const off = onCommit(c.db, check)
    const timer = setTimeout(() => {
      try {
        const curNow = c.now()
        tx(c.db, () => {
          const r = one<Attention>(c.db, 'SELECT * FROM attention WHERE id = ? AND state = ?', id, 'pending')
          if (!r) return
          c.db.prepare(`UPDATE attention SET state = 'expired', closed_at = ? WHERE id = ? AND state = 'pending'`).run(curNow, id)
          const updated = one<Attention>(c.db, 'SELECT * FROM attention WHERE id = ?', id)!
          emit({ db: c.db, clock: c.engine.clock ?? systemClock, now: curNow }, conv(conversationId), 'attention.changed', {
            attention: attentionView(updated),
          })
        })
      } catch {
        // db may already be closed
      }
      finish({ ok: false, error: 'expired' })
    }, Math.max(100, expiresAt - now))
    timer.unref?.()
    check()
  })
}

/** What a bot from outside brings into this chat's project that `from`, the AI calling it, does not have: connectors set only for that bot,
 *  and itself in front of the people the project is shared with. `access` is for this task; in a project the bot `stays`, with its own. Null for nothing, or when the person already let it in from this chat. */
function bringCard(c: RouteCtx, chat: Conversation, from: string, bot: Agent, access: Level, task?: string, guest = false, stays: Level = access): PassCard | null {
  if (bot.peer_person_id) return null
  const connectors = listConnectors(c.dirs.data).filter((x) => x.enabled && x.agents?.includes(bot.id) && !x.agents.includes(from)
    && (x.projects === null || (chat.project_id !== null && x.projects.includes(chat.project_id)))).map((x) => redact(x.account ? `${x.name} (${x.account})` : x.name))
  // A plain AI with nothing of the person's in it (instructions, an address or key they pay for) is only a way to reach a model; for a guest's request it is theirs to say all the same.
  const people = chat.project_id && (bot.persona || bot.instructions.trim() || bot.endpoint || bot.api_key_env || guest) ? peopleIn(c.db, chat.project_id).map((x) => redact(x)) : []
  if (!connectors.length && !people.length) return null
  const letIn = many<{ input: string }>(c.db, `SELECT json_extract(detail, '$.input') input FROM attention WHERE conversation_id = ? AND state = 'answered' AND decision = 'allow'
    AND json_extract(detail, '$.tool') = 'bring_bot' AND json_extract(detail, '$.input.agentId') = ?`, chat.id, bot.id).map((x) => JSON.parse(x.input) as { connectors?: string[]; people?: string[] })
  if (letIn.some((x) => connectors.every((n) => x.connectors?.includes(n)) && people.every((n) => x.people?.includes(n)))) return null
  return bringing(bot, access, { ...(chat.project_id && { stays }), ...(connectors.length && { connectors }), ...(people.length && { people }), ...(task && { task: task.slice(0, 2_000) }) })
}
type PassCard = { tool: string; summary: string; input: Record<string, unknown> }
const bringing = (bot: Agent, access: Level, more: Record<string, unknown> = {}): PassCard =>
  ({ tool: 'bring_bot', summary: `bring_bot ${bot.name}`, input: { agentId: bot.id, agent: bot.name, access, ...more } })
/** Already in this chat's project: its team has it, or someone opened a chat with it there. Chats without a project share nothing: there
 *  it is here once it worked in this chat, or in a task between the two. */
const isHere = (db: Db, chat: Conversation, bot: Agent): boolean => bot.id === chat.agent_id || projectBots(db, chat, '').some((b) => b.id === bot.id)
  || resolveTeam(parseTeam(chat.project_id ? getProject(db, chat.project_id)?.team : null), getPersonalTeam(db)).team.members.some((m) => m.agentId === bot.id)
  || (chat.project_id ? !!one(db, 'SELECT 1 FROM conversations WHERE project_id = ? AND agent_id = ? AND deleted_at IS NULL', chat.project_id, bot.id)
    : getConv(db, workerParentOf(chat.channel) ?? '')?.agent_id === bot.id || !!one(db, `SELECT 1 FROM turns WHERE conversation_id = ?1 AND agent_id = ?2
      UNION ALL SELECT 1 FROM conversations WHERE agent_id = ?2 AND project_id IS NULL AND CASE WHEN json_valid(channel) THEN json_extract(channel, '$.worker_of') END = ?1`, chat.id, bot.id))

/** Before this chat's AI hands `task` to others: null to go on, else why not. Asks only when one of them has more access (passAsks) or
 *  brings something the chat does not have (bringCard). */
export async function askPass(c: RouteCtx, conversationId: string, me: string, to: { agent: Agent; level: Level }[], task: string): Promise<string | null> {
  const from = conversationLevel(c, conversationId, me)
  const guest = guestOfAgent(c.db, conversationId, me) !== null // it runs at 'ask' there too, but which bots they reach is the owner's to say
  for (const { agent, level } of to) {
    const chat = getConv(c.db, conversationId)
    const card = (chat && agent.id !== me && !isHere(c.db, chat, agent) ? bringCard(c, chat, me, agent, guest ? 'ask' : level, task, guest, level) : null)
      ?? (!guest && passAsks(c.db, conversationId, agent, from, level) ? passCard(agent, level, task, agent.id === me) : null)
    if (!card) continue
    const said = await requestMcpApproval(c, conversationId, { ...card, level: from })
    if (!said.ok) return said.error
  }
  return null
}
/** The same for a command an AI's token sends: a message to another chat, or a routine made for another bot, run now or turned on (each step may have its own AI). */
export async function askPassCommand(c: RouteCtx, body: { type?: unknown; payload?: unknown }): Promise<string | null> {
  const p = isObj(body.payload) ? body.payload : {}, me = c.caller?.kind === 'token' ? c.caller.agent : undefined
  if (!me) return null
  if (body.type === 'routine.create') { // it runs at its bot's own access, which may be more than this chat gives that same bot
    const mine = getConv(c.db, me.conversationId), bot = getAgent(c.db, String(p.agentId))
    if (!mine || !bot) return null
    const level = effectiveAgent(c.db, bot, { ...mine, agent_id: bot.id, model: null, provider: null, account_id: null, channel: null }).level
    const text = [p.prompt, ...(Array.isArray(p.steps) ? p.steps.map((s) => (isObj(s) ? s.prompt : '')) : [])].filter((x) => typeof x === 'string' && x).join('\n\n')
    return askPass(c, me.conversationId, me.agentId, [{ agent: bot, level }], text)
  }
  const routine = body.type === 'routine.run' || (body.type === 'routine.update' && p.enabled === true)
    ? one<{ conversation_id: string; steps: string }>(c.db, 'SELECT conversation_id, steps FROM routines WHERE id = ?', String(p.routineId)) : undefined
  const to = getConv(c.db, body.type === 'message.send' ? String(p.conversationId) : routine?.conversation_id ?? '')
  if (!to) return null
  const steps = routine ? (JSON.parse(routine.steps) as FlowStep[]).flatMap((s) => (s.kind === 'agent' ? [s] : [])) : []
  const text = routine ? steps.map((s) => s.prompt).join('\n\n') : typeof p.text === 'string' ? p.text : ''
  const agents = routine ? [...new Map(steps.map((s) => {
    const a = s.agentId ? getAgent(c.db, s.agentId) : undefined
    return a && !a.archived_at ? a : getAgent(c.db, to.agent_id)!
  }).map((a) => [a.id, a])).values()] : answerers(c.db, to, text).targets
  return askPass(c, me.conversationId, me.agentId, agents.map((agent) => ({ agent, level: effectiveAgent(c.db, agent, to).level })), text)
}

/** Who runs the tool: the token says it; the body only for a caller that carries none. */
const callerOf = (c: RouteCtx, body: unknown, own: string): string => (c.caller?.kind === 'token' && c.caller.agent?.agentId)
  || (isObj(body) && typeof body.callerAgent === 'string' ? body.callerAgent : own)
const optStr = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined
  const s = v.trim().slice(0, max)
  return s || undefined
}

const VALID_SCOPES = new Set(['last', 'turn', 'tool', 'conversation', 'uncommitted'])
const CHAT_READ_DEFAULT_LIMIT = 30
const CHAT_READ_MAX_LIMIT = 100
const CHAT_READ_MAX_BYTES = 24 * 1024
const CHAT_READ_MSG_MAX_CHARS = 4_000
const CHAT_SEARCH_DEFAULT_LIMIT = 20
const CHAT_SEARCH_MAX_LIMIT = 50
const CHAT_SEARCH_SNIPPET_CHARS = 240
const TASK_REPLY_MAX_CHARS = 8_000

function workerParentOf(channel: string | null | undefined): string | null {
  if (!channel) return null
  try {
    const raw: unknown = JSON.parse(channel)
    if (isObj(raw) && typeof raw.worker_of === 'string' && raw.worker_of) return raw.worker_of
  } catch {
    // ignore invalid JSON
  }
  return null
}

function isReadOnlyAgent(c: RouteCtx, agentId: string): boolean {
  const agent = getAgent(c.db, agentId)
  if (!agent) return true
  const st = c.engine.state()
  const prov = st.providers.find((p) => p.id === agent.provider)
  return prov?.caps.chatOnly === true
}

function routineConvIds(c: RouteCtx): Set<string> {
  const rows = many<{ conversation_id: string }>(c.db, 'SELECT conversation_id FROM routines')
  return new Set(rows.map((r) => r.conversation_id))
}

function findProjectChat(c: RouteCtx, me: Conversation, key: string): { ok: true; chat: Conversation } | { ok: false; status: number; error: string } {
  const trimmed = key.trim()
  if (!trimmed) return { ok: false, status: 400, error: 'bad_request' }
  if (trimmed.toLowerCase() === 'this' || trimmed === me.id) return { ok: true, chat: me }
  const routines = routineConvIds(c)
  const byId = getConv(c.db, trimmed)
  if (byId && !byId.deleted_at && !byId.archived_at && !routines.has(byId.id)) {
    if (byId.project_id !== me.project_id) return { ok: false, status: 403, error: 'that chat is outside your project' }
    return { ok: true, chat: byId }
  }
  const sameProject = me.project_id !== null
    ? many<Conversation>(c.db, 'SELECT * FROM conversations WHERE project_id = ? AND archived_at IS NULL AND deleted_at IS NULL', me.project_id)
    : many<Conversation>(c.db, 'SELECT * FROM conversations WHERE project_id IS NULL AND archived_at IS NULL AND deleted_at IS NULL')
  const lower = trimmed.toLowerCase()
  const byTitle = sameProject.find((x) => !routines.has(x.id) && x.title.toLowerCase() === lower)
  if (byTitle) return { ok: true, chat: byTitle }
  // The agent reads this: with the real titles in hand it asks again for the right one.
  const others = sameProject.filter((x) => x.id !== me.id && !routines.has(x.id)).slice(0, 20).map((x) => `"${x.title}" [id ${x.id}]`)
  return { ok: false, status: 404, error: `no chat "${trimmed.slice(0, 80)}" in this project${others.length ? `; it has ${others.join(', ')}` : ''}` }
}

function resolveActiveAgent(c: RouteCtx, key: string): Agent | null {
  const trimmed = key.trim()
  if (!trimmed) return null
  const byId = getAgent(c.db, trimmed)
  if (byId && !byId.archived_at) return byId
  const all = many<Agent>(c.db, 'SELECT * FROM agents WHERE archived_at IS NULL')
  const lower = trimmed.toLowerCase()
  return all.find((a) => a.name.toLowerCase() === lower) ?? null
}

export type MessageSearchHit = { chatId: string; chatTitle: string; n: number; author: string; snippet: string; createdAt: number; find: string }

const SEARCH_PAGE = 50
const SEARCH_SLICE_MS = 10 // then streaming and the other requests get their turn
const SEARCH_LANG = 'en' // folding is the same in every language of the app

/** One line around `needle` (normalized), `lead` characters before it. */
function snippetAround(text: string, needle: string, lead: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= CHAT_SEARCH_SNIPPET_CHARS) return clean
  const { s, map } = normMap(clean, SEARCH_LANG)
  const start = Math.max(0, (map[s.indexOf(needle)] ?? 0) - lead)
  const end = Math.min(clean.length, start + CHAT_SEARCH_SNIPPET_CHARS)
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`
}

/** Messages with every word of the query, in any order, case and accents ignored; newest first. For an agent (`me`: its chat):
 *  its own project, as read_chat gives the text. For the person: the chats their lists show, one hit each, in the text as shown
 *  (what Find can highlight). Chats go by last activity, so it stops as soon as no older chat can hold a newer hit. */
export async function searchMessages(db: Db, query: string, limit: number, stopped: () => boolean, me?: Pick<Conversation, 'id' | 'project_id'>): Promise<MessageSearchHit[]> {
  const fold = (x: string) => norm(x, SEARCH_LANG)
  const phrase = fold(query).trim()
  if (!phrase) return [] // nothing but accents
  const words = [...new Set(phrase.split(' '))].slice(0, 12) // every word, in any order
  const longest = query.trim().split(/\s+/).slice(0, 12).reduce((a, b) => (b.length > a.length ? b : a))
  const hasAll = (hay: string) => words.every((w) => hay.includes(w))
  const chats = many<{ id: string; title: string; channel: string | null; last: number | null }>(db,
    `SELECT c.id, c.title, c.channel, (SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id AND m.kind = 'text' AND m.deleted_batch IS NULL) last
     FROM conversations c WHERE c.archived_at IS NULL AND c.deleted_at IS NULL ${me ? 'AND c.project_id IS ?' : ''}
       AND (c.id IS ? OR c.id NOT IN (SELECT conversation_id FROM routines)) ORDER BY last DESC`, ...(me ? [me.project_id, me.id] : [null]))
  const hits: MessageSearchHit[] = []
  const tooOld = (at: number) => hits.length === limit && at < hits.at(-1)!.createdAt
  let since = performance.now()
  for (const c of chats) {
    if (c.last === null || tooOld(c.last)) break
    if (!me && isWorker(c)) continue
    let from = { created_at: c.last + 1, n: 0 }
    chat: for (;;) {
      const page = many<Pick<Message, 'n' | 'author' | 'text' | 'created_at'>>(db, `SELECT n, author, text, created_at FROM messages
        WHERE conversation_id = ? AND kind = 'text' AND deleted_batch IS NULL AND (created_at, n) < (?, ?) ORDER BY created_at DESC, n DESC LIMIT ?`,
        c.id, from.created_at, from.n, SEARCH_PAGE)
      for (const m of page) {
        if (performance.now() - since > SEARCH_SLICE_MS) {
          await new Promise((r) => setImmediate(r))
          if (stopped()) return []
          since = performance.now()
        }
        if (tooOld(m.created_at)) break chat
        if (!hasAll(fold(m.text))) continue
        const text = me ? m.text : plainText(parse(fromChatMessage(m.text)?.text ?? m.text))
        const hay = fold(text)
        if (!hasAll(hay)) continue
        const find = hay.includes(phrase) ? query.trim() : longest
        hits.push({ chatId: c.id, chatTitle: c.title, n: m.n, author: m.author, snippet: snippetAround(text, fold(find), me ? CHAT_SEARCH_SNIPPET_CHARS / 2 : 24), createdAt: m.created_at, find })
        hits.sort((a, b) => b.createdAt - a.createdAt || b.n - a.n).splice(limit)
        if (!me) break chat
      }
      if (page.length < SEARCH_PAGE) break
      from = page.at(-1)!
    }
  }
  return hits
}

function execCommand(c: RouteCtx, type: string, payload: Record<string, unknown>): { ok: true; result: Record<string, unknown> } | { ok: false; error: string } {
  const res = c.engine.command({ id: randomUUID(), type, payload }, c.caller) // with who asks: a guest's request stays a guest's
  if ('receipt' in res && res.receipt.status === 'accepted') {
    return { ok: true, result: res.receipt.result ?? {} }
  }
  const code = 'receipt' in res ? (res.receipt.error?.code ?? 'failed') : res.error
  return { ok: false, error: code }
}

type Copy = { cwd: string; branch: string; base: string; deps: boolean; dirty: boolean; sub: string; made?: string }
/** A delegated task's own copy of the project (git worktree), from where the coordinator's folder is now; else why there is none. */
async function ownCopy(c: RouteCtx, me: Conversation, conversationId: string, title: string): Promise<Copy | string> {
  const folder = me.project_id && getProject(c.db, me.project_id)?.folder
  if (!folder) return 'not_repo'
  const ask = async (cwd: string, ...args: string[]) => { const r = await gitOut(c, cwd, args); return r.code === 0 ? r.out.trim() : '' }
  const name = await ask(me.cwd, 'symbolic-ref', '-q', '--short', 'HEAD')
  const on = /^[\w.][\w./@+-]*$/.test(name) ? name : await ask(me.cwd, 'rev-parse', '-q', '--verify', 'HEAD^{commit}')
  // No helper AI to name the branch, no fetch: the same project the coordinator sees.
  const made = await createWorktree({ ...c, write: undefined } as RouteCtx, { projectId: me.project_id, conversationId, text: title, fromOrigin: false, ...(on && { base: on }) })
  if (made.status !== 200) return String((made.body as { error?: string }).error ?? 'other')
  const repo = await repoAt(c, me.cwd)
  const st = await gitOut(c, me.cwd, ['status', '--porcelain', '--ignore-submodules=dirty'], { maxBytes: 4096, noFilters: repo && !repo.shadow ? repo : undefined })
  const sub = await ask(me.cwd, 'rev-parse', '--show-prefix') || await ask(folder, 'rev-parse', '--show-prefix')
  const body = made.body as Omit<Copy, 'dirty' | 'sub'>
  return { ...body, ...(on !== name && { base: `${name || 'HEAD'}@${on.slice(0, 7)}` }), dirty: st.out.trim() !== '', sub: sub.replace(/\/$/, '') }
}

/** The turn that is waiting for the answer as its tool result: the sub-chat's end must not deliver it a second time. */
function waitingTurn(c: RouteCtx, me: Conversation): Turn | undefined {
  const t = callerTurn(c.db, c.caller, me.id)
  return t && t.state !== 'stopping' && ACTIVE_TURN.has(t.state) ? t : undefined
}
/** A sub-chat this chat started, by id. */
function taskOf(c: RouteCtx, me: Conversation, taskId: string): Conversation | undefined {
  const target = getConv(c.db, taskId)
  return target && !target.deleted_at && workerParentOf(target.channel) === me.id && target.project_id === me.project_id ? target : undefined
}

function summarizeTask(c: RouteCtx, row: Conversation): Record<string, unknown> {
  const active = one<Turn>(c.db, `SELECT * FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE} ORDER BY created_at DESC LIMIT 1`, row.id)
  // What the person stopped waits for them alone: not work going on.
  const open = one<Pick<Delivery, 'hold_reason' | 'hold_until'>>(c.db, `SELECT hold_reason, hold_until FROM deliveries WHERE conversation_id = ?
    AND state IN ('queued','starting','running') AND hold_reason IS NOT 'stopped' ORDER BY hold_reason IS 'rest' LIMIT 1`, row.id)
  const lastTurn = one<Pick<Turn, 'state' | 'end_reason' | 'failure' | 'stop_requested_at'>>(c.db, 'SELECT state, end_reason, failure, stop_requested_at FROM turns WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', row.id)
  // What was sent last may end without a turn (no AI left to run it, taken off the queue).
  const last = one<Pick<Delivery, 'state' | 'reason' | 'error'>>(c.db, 'SELECT state, reason, error FROM deliveries WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1', row.id)
  const resting = !active && open?.hold_reason === 'rest'
  const state = one(c.db, `SELECT 1 FROM attention WHERE conversation_id = ? AND state = 'pending'`, row.id)
    ? 'waiting_person'
    : active || open
      ? (resting ? 'waiting_quota' : 'working')
      : lastTurn?.state === 'failed' || last?.state === 'failed'
        ? 'failed'
        : lastTurn?.state === 'interrupted' && (lastTurn.end_reason === 'uncertain' || lastTurn.end_reason === 'cut') && !lastTurn.stop_requested_at
          ? 'interrupted' // nobody stopped it: it may have done part of the work
        : lastTurn?.state === 'interrupted' || lastTurn?.end_reason === 'stopped' || (!lastTurn && last)
          ? 'cancelled'
          : 'done'
  const raw = state === 'failed' ? (lastTurn?.state === 'failed' ? lastTurn.failure : null) ?? last?.error : null
  const why = raw ? (JSON.parse(raw) as Failure) : null
  const error = state === 'failed' ? why?.message.trim() || why?.code || why?.class || last?.reason : state === 'interrupted' ? lastTurn?.end_reason : null
  const lastReply = one<Pick<Message, 'text' | 'n'>>(
    c.db,
    `SELECT text, n FROM messages WHERE conversation_id = ? AND author = 'agent' AND kind = 'text' AND status = 'done' AND deleted_batch IS NULL ORDER BY n DESC LIMIT 1`,
    row.id,
  )
  const ag = getAgent(c.db, row.agent_id)
  return {
    taskId: row.id,
    title: row.title,
    agentId: row.agent_id,
    agentName: ag?.name ?? row.agent_id,
    projectId: row.project_id,
    state,
    ...(resting && open.hold_until && { until: new Date(open.hold_until).toLocaleString('sv') }),
    ...(error && { error }),
    reply: lastReply ? lastReply.text.slice(0, TASK_REPLY_MAX_CHARS) : null,
    ...(lastReply && lastReply.text.length > TASK_REPLY_MAX_CHARS && { cut: lastReply.text.length - TASK_REPLY_MAX_CHARS }),
  }
}

export const agentToolRoutes: Route[] = [
  // --- file_read_open ---------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/file-open$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      if (!getConv(c.db, id)) return { status: 404, body: { error: 'not_found' } }
      const b = isObj(body) ? body : {}

      const snap = c.workspace?.getSnapshot(id) ?? null
      const activeFiles = snap?.activeTab?.kind === 'files' ? snap.activeTab : null
      const openDesc = activeFiles?.path ? activeFiles : snap?.openFile ?? null
      if (!openDesc?.path) {
        return { status: 200, body: { open: false } }
      }

      const rel = openDesc.path.replace(/\\/g, '/').replace(/^\/+/, '')
      if (!rel || path.isAbsolute(openDesc.path) || rel.split('/').includes('..')) {
        return { status: 400, body: { error: 'bad_path' } }
      }
      // Explorer SECRET rules: secret files and .git are never returned.
      if (isHiddenPath(rel)) return { status: 403, body: { error: 'secret' } }

      const top = await resolveProjectRoot(c, id)
      if (typeof top !== 'string') return top

      let file: string
      try {
        file = fs.realpathSync.native(path.join(top, rel))
      } catch {
        return { status: 404, body: { error: 'missing' } }
      }
      if (!within(file, top)) return { status: 400, body: { error: 'bad_path' } }
      const resolvedRel = relTo(top, file) ?? ''
      if (isHiddenPath(resolvedRel)) return { status: 403, body: { error: 'secret' } }

      const st = fs.statSync(file)
      if (!st.isFile()) return { status: 404, body: { error: 'missing' } }
      if (st.size > CAPS.file) return { status: 413, body: { error: 'too_big' } }

      const buf = fs.readFileSync(file)
      if (buf.subarray(0, CAPS.binarySniff).includes(0)) return { status: 415, body: { error: 'binary' } }

      const sliced = sliceLinesCapped(buf.toString('utf8'), {
        startLine: b.startLine,
        endLine: b.endLine,
        fallbackRange: openDesc.visibleLines ?? null,
      })

      return {
        status: 200,
        body: {
          open: true,
          path: rel,
          ...sliced,
          ...(openDesc.visibleLines ? { visibleLines: openDesc.visibleLines } : {}),
          ...(openDesc.selection ? { selection: openDesc.selection } : {}),
        },
      }
    },
  },

  // --- changes_read -----------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/changes$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      const conversation = getConv(c.db, id)
      if (!conversation) return { status: 404, body: { error: 'not_found' } }
      const b = isObj(body) ? body : {}

      const snap = c.workspace?.getSnapshot(id) ?? null
      const activeChanges = snap?.activeTab?.kind === 'changes' ? snap.activeTab : null

      const rawScope = optStr(b.scope, 32)
      if (rawScope && !VALID_SCOPES.has(rawScope)) return { status: 400, body: { error: 'bad_query' } }
      const scope = (rawScope ?? activeChanges?.scope ?? 'uncommitted') as 'last' | 'turn' | 'tool' | 'conversation' | 'uncommitted'
      const turnId = optStr(b.turnId, 128) ?? (rawScope ? undefined : activeChanges?.turnId)
      const toolId = optStr(b.toolId, 128)
      const requestedPath = b.path === null ? undefined : (optStr(b.path, 400) ?? (b.path === undefined ? activeChanges?.selectedFile ?? undefined : undefined))
      const ws = b.ws === true

      const res = await readAgentChanges(c, { id: conversation.id, cwd: conversation.cwd }, {
        scope,
        turnId,
        toolId,
        path: requestedPath,
        ws,
        maxFiles: CHANGES_MAX_FILES,
        maxPatchBytes: CHANGES_MAX_PATCH_BYTES,
      })
      if ('status' in res) return res
      return {
        status: 200,
        body: {
          ...res,
          selectedFile: requestedPath ?? null,
        },
      }
    },
  },

  // --- terminal_read ----------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/terminal-read$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      if (!getConv(c.db, id)) return { status: 404, body: { error: 'not_found' } }
      const b = isObj(body) ? body : {}
      const requestedAction = optStr(b.action, 64)
      const snap = c.workspace?.getSnapshot(id) ?? null
      const activeTerm = snap?.activeTab?.kind === 'terminal' ? snap.activeTab : null

      let live = c.actions?.latestOutput(id, requestedAction ?? activeTerm?.action) ?? null
      if (!live && !requestedAction && activeTerm?.action) {
        live = c.actions?.latestOutput(id) ?? null
      }

      if (live) {
        const tailed = tailLinesCapped(redact(stripAnsi(live.text)), b.lines)
        return {
          status: 200,
          body: {
            available: true,
            source: live.source,
            ...(live.action ? { action: live.action } : {}),
            command: redact(live.command),
            running: live.running,
            code: live.code,
            ...tailed,
          },
        }
      }

      if (activeTerm && activeTerm.lines.length > 0) {
        const tailed = tailLinesCapped(redact(stripAnsi(activeTerm.lines.join('\n'))), b.lines)
        return {
          status: 200,
          body: {
            available: true,
            source: 'snapshot',
            ...(activeTerm.action ? { action: activeTerm.action } : {}),
            running: activeTerm.running,
            ...tailed,
          },
        }
      }

      return {
        status: 200,
        body: { available: false, lines: [], totalLines: 0, truncated: false },
      }
    },
  },

  // --- terminal_send ----------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/terminal-send$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      const conversation = getConv(c.db, id)
      if (!conversation) return { status: 404, body: { error: 'not_found' } }
      if (!c.actions) return { status: 503, body: { error: 'unavailable' } }
      if (isReadOnlyAgent(c, callerOf(c, body, conversation.agent_id))) return { status: 403, body: { error: 'read_only' } }
      if (!isObj(body) || typeof body.command !== 'string') return { status: 400, body: { error: 'bad_request' } }

      const command = body.command.trim()
      if (!command || command.length > TERMINAL_SEND_MAX_CMD_CHARS) {
        return { status: 400, body: { error: 'bad_request' } }
      }
      if (isSystemBrowserCommand(command)) {
        return { status: 200, body: { ok: false, error: 'use_in_app_browser' } }
      }
      try {
        if (!fs.statSync(conversation.cwd).isDirectory()) return { status: 400, body: { error: 'cwd_unavailable' } }
      } catch {
        return { status: 400, body: { error: 'cwd_unavailable' } }
      }

      const level = conversationLevel(c, id, callerOf(c, body, conversation.agent_id))
      if (requiresTerminalApproval(level)) {
        const approval = await requestMcpApproval(c, id, {
          tool: 'terminal_send',
          summary: command.slice(0, 200),
          input: { command, cwd: conversation.cwd },
          level,
        })
        if (!approval.ok) return { status: 200, body: { ok: false, error: approval.error } }
      }

      const timeoutMs = clampTerminalTimeout(body.timeoutMs)
      const run = await c.actions.runCommand(id, conversation.cwd, command, { timeoutMs })
      if ('error' in run) return { status: 200, body: { ok: false, error: run.error } }

      const tailed = tailLinesCapped(run.output, 400)
      return {
        status: 200,
        body: {
          ok: true,
          command: run.command,
          state: run.state,
          code: run.code,
          timedOut: run.timedOut,
          output: tailed.lines.join('\n'),
          truncated: run.truncated || tailed.truncated,
        },
      }
    },
  },

  // --- notes_read -------------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/notes-read$/,
    async run(c, _req, _url, m) {
      const id = m[1]!
      if (!getConv(c.db, id)) return { status: 404, body: { error: 'not_found' } }
      const full = readNotepad(c.dirs.data, id)
      const truncated = full.length > NOTES_READ_MAX_CHARS
      return {
        status: 200,
        body: {
          text: truncated ? full.slice(0, NOTES_READ_MAX_CHARS) : full,
          totalChars: full.length,
          truncated,
        },
      }
    },
  },

  // --- notes_append -----------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/notes-append$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      const conversation = getConv(c.db, id)
      if (!conversation) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body) || typeof body.text !== 'string') return { status: 400, body: { error: 'bad_request' } }

      const text = body.text.trim()
      if (!text) return { status: 400, body: { error: 'empty' } }
      if (text.length > NOTES_APPEND_MAX_CHARS) return { status: 413, body: { error: 'too_large' } }
      const heading = optStr(body.heading, 200)

      const previewNext = appendNotesText(readNotepad(c.dirs.data, id), text, heading)
      if (Buffer.byteLength(previewNext, 'utf8') > MAX_NOTEPAD) {
        return { status: 413, body: { error: 'too_large' } }
      }

      const level = conversationLevel(c, id, callerOf(c, body, conversation.agent_id))
      if (requiresNotesAppendApproval(level)) {
        const approval = await requestMcpApproval(c, id, {
          tool: 'notes_append',
          summary: heading ? say('say.ask.note', { name: heading }) : say('say.ask.noteInChat'),
          input: { ...(heading ? { heading } : {}), text: text.slice(0, 1_000) },
          level,
        })
        if (!approval.ok) return { status: 200, body: { ok: false, error: approval.error } }
      }

      const latest = readNotepad(c.dirs.data, id)
      const next = appendNotesText(latest, text, heading)
      writeNotepad(c.dirs.data, id, next)
      return {
        status: 200,
        body: { ok: true, appended: true, chars: next.length },
      }
    },
  },

  // --- read_chat --------------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/chat-read$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      const me = getConv(c.db, id)
      if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body) || typeof body.chat !== 'string') return { status: 400, body: { error: 'bad_request' } }

      const found = findProjectChat(c, me, body.chat)
      if (!found.ok) return { status: found.status, body: { error: found.error } }
      const target = found.chat

      const rawLimit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? Math.floor(body.limit) : CHAT_READ_DEFAULT_LIMIT
      const limit = Math.max(1, Math.min(CHAT_READ_MAX_LIMIT, rawLimit))
      const before = typeof body.before === 'number' && Number.isFinite(body.before) ? Math.floor(body.before) : null

      const rows = before !== null
        ? many<Message>(
            c.db,
            `SELECT * FROM messages WHERE conversation_id = ? AND deleted_batch IS NULL AND kind = 'text' AND n < ? ORDER BY n DESC LIMIT ?`,
            target.id, before, limit + 1,
          )
        : many<Message>(
            c.db,
            `SELECT * FROM messages WHERE conversation_id = ? AND deleted_batch IS NULL AND kind = 'text' ORDER BY n DESC LIMIT ?`,
            target.id, limit + 1,
          )

      const hasMore = rows.length > limit
      const pageDesc = hasMore ? rows.slice(0, limit) : rows
      const agentNames = new Map<string, string>(
        many<Pick<Agent, 'id' | 'name'>>(c.db, 'SELECT id, name FROM agents').map((a) => [a.id, a.name]),
      )

      const keptDesc: { n: number; id: string; author: string; agentId: string | null; agentName: string | null; text: string; createdAt: number }[] = []
      let usedBytes = 0
      let truncated = false
      for (const msg of pageDesc) {
        const text = msg.text.length > CHAT_READ_MSG_MAX_CHARS ? `${msg.text.slice(0, CHAT_READ_MSG_MAX_CHARS)}…` : msg.text
        const bytes = Buffer.byteLength(text, 'utf8')
        if (keptDesc.length > 0 && usedBytes + bytes > CHAT_READ_MAX_BYTES) {
          truncated = true
          break
        }
        usedBytes += bytes
        if (msg.text.length > CHAT_READ_MSG_MAX_CHARS) truncated = true
        keptDesc.push({
          n: msg.n,
          id: msg.id,
          author: msg.author,
          agentId: msg.agent_id,
          agentName: msg.agent_id ? (agentNames.get(msg.agent_id) ?? null) : null,
          text,
          createdAt: msg.created_at,
        })
      }
      const messages = keptDesc.reverse()
      const nextBefore = hasMore && messages.length > 0 ? messages[0]!.n : null

      return {
        status: 200,
        body: {
          chat: {
            id: target.id,
            title: target.title,
            agentId: target.agent_id,
            agentName: agentNames.get(target.agent_id) ?? target.agent_id,
            projectId: target.project_id,
          },
          ...(target.id !== me.id && { cite: `Name this chat in your reply: (from \u201c${target.title}\u201d)` }),
          messages,
          hasMore,
          nextBefore,
          truncated,
        },
      }
    },
  },

  // --- search_chats -----------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/chat-search$/,
    async run(c, req, _url, m, body) {
      const id = m[1]!
      const me = getConv(c.db, id)
      if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body) || typeof body.query !== 'string') return { status: 400, body: { error: 'bad_request' } }

      const query = body.query.trim()
      if (!query) return { status: 400, body: { error: 'bad_request' } }
      const rawLimit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? Math.floor(body.limit) : CHAT_SEARCH_DEFAULT_LIMIT
      const limit = Math.max(1, Math.min(CHAT_SEARCH_MAX_LIMIT, rawLimit))
      const hits = (await searchMessages(c.db, query, limit, () => req.socket.destroyed, me)).map(({ find: _, ...h }) => h)

      return { status: 200, body: { query, hits } }
    },
  },

  // --- post_progress: the text shows as the tool step in the bot's bubble; no extra message row --------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/progress$/,
    async run(_c, _req, _url, _m, body) {
      const text = isObj(body) && typeof body.text === 'string' ? body.text.trim() : ''
      if (!text || text.length > 500) return { status: 400, body: { error: 'text must be 1 to 500 characters' } }
      return { status: 200, body: { ok: true } }
    },
  },

  // --- open_chat --------------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/chat-open$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      const me = getConv(c.db, id)
      if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
      if (isReadOnlyAgent(c, me.agent_id)) return { status: 403, body: { error: 'read_only' } }
      if (callerOf(c, body, me.agent_id) !== me.agent_id) {
        return { status: 403, body: { error: BOT_CALL_REFUSAL } }
      }
      if (!isObj(body) || typeof body.agent !== 'string' || typeof body.message !== 'string') {
        return { status: 400, body: { error: 'bad_request' } }
      }

      const message = body.message.trim()
      if (!message) return { status: 400, body: { error: 'empty' } }
      const targetAgent = resolveActiveAgent(c, body.agent)
      if (!targetAgent) return { status: 404, body: { error: 'agent_not_found' } }

      // Its first words may call other bots (@Name): those are the ones that would run. The one the chat is opened with comes in all the same.
      const to = { ...me, agent_id: targetAgent.id, model: null, provider: null, account_id: null, channel: null }
      const no = await askPass(c, me.id, me.agent_id, [...new Map([...(isHere(c.db, me, targetAgent) ? [] : [targetAgent]), ...answerers(c.db, to, message).targets].map((a) => [a.id, a])).values()].map((agent) => ({ agent, level: effectiveAgent(c.db, agent, to).level })), message)
      if (no) return { status: 200, body: { ok: false, error: no } }

      const title = optStr(body.title, 200) ?? targetAgent.name
      const conversationId = randomUUID()
      const created = execCommand(c, 'conversation.create', {
        conversationId,
        agentId: targetAgent.id,
        title,
        ...(me.project_id ? { projectId: me.project_id } : { cwd: me.cwd }),
      })
      if (!created.ok) return { status: 400, body: { error: created.error } }

      const messageId = randomUUID()
      const sent = execCommand(c, 'message.send', {
        conversationId,
        messageId,
        text: message,
      })
      if (!sent.ok) {
        execCommand(c, 'conversation.delete', { conversationId }) // nothing will ever run there
        return { status: 400, body: { error: sent.error } }
      }

      return {
        status: 200,
        body: {
          ok: true,
          conversationId,
          title,
          agentId: targetAgent.id,
          agentName: targetAgent.name,
          projectId: me.project_id,
          messageId,
        },
      }
    },
  },

  // --- create_bot: a bot as the person would make it, in this chat's project -------------------------
  // Nothing waits once the person answered (if asked at all): two calls at once cannot make or bring the same bot twice.
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/bot-create$/,
    async run(c, _req, _url, m, body) {
      const chat = (): Conversation | RouteOut => {
        const me = getConv(c.db, m[1]!)
        if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
        if (isReadOnlyAgent(c, me.agent_id)) return { status: 403, body: { error: 'read_only' } }
        if (callerOf(c, body, me.agent_id) !== me.agent_id) return { status: 403, body: { error: BOT_CALL_REFUSAL } }
        if (guestOfAgent(c.db, me.id, me.agent_id) !== null) return { status: 403, body: { error: 'person_only' } }
        if (callerTurn(c.db, c.caller, me.id)?.plan) return { status: 409, body: { error: 'This is a plan: say in it which bot you would create, and create it once the person approves.' } }
        return me
      }
      let at = chat()
      if ('status' in at) return at
      const b = isObj(body) ? body : {}
      const name = optStr(typeof b.name === 'string' ? b.name.replace(/\s+/g, ' ').trim().replace(/^@/, '') : '', 80)
      const instructions = typeof b.instructions === 'string' ? b.instructions.trim() : ''
      if (!name || !instructions) return { status: 400, body: { error: 'name and instructions are required' } }

      const named = (a: Agent) => a.name.trim().toLowerCase() === name.toLowerCase()
      // One of the person's own bots comes with its access, its connectors and, in a shared project, others who see it: they say so first.
      for (let yes = ''; ;) {
        const bot = chatBots(c.db, at).some(named) ? undefined : looseBots(c.db).find(named)
        const from = conversationLevel(c, at.id, at.agent_id)
        const card = bot && (bringCard(c, at, at.agent_id, bot, bot.level) ?? (passAsks(c.db, at.id, bot, from, bot.level) ? bringing(bot, bot.level, { ...(at.project_id && { stays: bot.level }) }) : null))
        if (!card || JSON.stringify(card) === yes) break
        const said = await requestMcpApproval(c, at.id, { ...card, level: from })
        if (!said.ok) return { status: 403, body: { error: said.error } }
        yes = JSON.stringify(card)
        at = chat()
        if ('status' in at) return at
      }
      const me = at
      const project = me.project_id ? getProject(c.db, me.project_id) : undefined
      const { team } = resolveTeam(parseTeam(project?.team), getPersonalTeam(c.db))
      const myNode = channelPeerNodeId({ agentId: me.agent_id, channel: me.channel }, team)
      const reach = (id: string) => { // what delegate_task will allow this chat
        const now = resolveTeam(parseTeam(me.project_id ? getProject(c.db, me.project_id)?.team : null), getPersonalTeam(c.db)).team
        return myNode === null || !now.members.some((x) => x.agentId === id) || childrenOf(now, myNode).includes(id)
      }
      const here = chatBots(c.db, me).find(named)
      if (here) return { status: 200, body: { ok: true, was: 'here', agentId: here.id, name: here.name, delegate: reach(here.id) } }

      if (project && team.members.length >= MAX_TEAM_MEMBERS) return { status: 409, body: { error: `this project's team is full (${MAX_TEAM_MEMBERS}): ask the person to remove a bot in Bots` } }
      const join = (agentId: string, notice: boolean): string | null => {
        if (!project) return null
        const next = migrateTeam(team)
        next.members = [...next.members, { id: agentId, agentId, model: null, level: null }]
        const r = execCommand(c, 'project.team', { projectId: project.id, team: (myNode && addTeamEdge(next, myNode, agentId)) || next, ...(notice && { conversationId: me.id }) })
        return r.ok ? null : r.error
      }
      const home = (agentId: string, title: string) => execCommand(c, 'conversation.create', { conversationId: randomUUID(), agentId, title, ...(project && { projectId: project.id }) })

      const loose = looseBots(c.db).find(named)
      if (loose) {
        const no = join(loose.id, true)
        if (no) return { status: 409, body: { error: no } }
        home(loose.id, loose.name)
        return { status: 200, body: { ok: true, was: 'joined', agentId: loose.id, name: loose.name, delegate: reach(loose.id) } }
      }

      const made = many<Pick<Agent, 'name'>>(c.db, `SELECT name FROM agents WHERE archived_at IS NULL AND json_extract(persona, '$.madeIn') = ?`, me.project_id ?? '')
      if (made.length >= AI_BOTS_MAX) return { status: 409, body: { error: `AIs already made ${made.length} bots here: use one of them (${made.map((x) => x.name).join(', ')}) or ask the person to remove some in Bots` } }

      const mine = effectiveAgent(c.db, getAgent(c.db, me.agent_id)!, me)
      const want = optStr(b.ai, 40)?.toLowerCase()
      const ready = c.engine.state().providers.filter((p) => p.found && p.enabled !== false && p.id !== 'openai' && (p.status === 'ok' || p.status === 'unverified')).map((p) => p.id)
      const other = want && want !== mine.provider ? ready.find((p) => p === want) : undefined
      if (want && want !== mine.provider && !other) return { status: 400, body: { error: `no AI "${want}" ready here: leave ai out, or use one of ${ready.join(', ')}` } }
      const model = optStr(b.model, 200) ?? (other ? undefined : mine.model ?? undefined)
      const role = optStr(b.role, 80), agentId = randomUUID()
      const skills: string[] = []
      for (const x of Array.isArray(b.skills) ? b.skills : []) {
        const skill = typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, MAX_SKILL_CHARS).trim() : ''
        if (skill && skills.length < MAX_SKILLS && !skills.some((y) => y.toLowerCase() === skill.toLowerCase())) skills.push(skill)
      }
      const n = one<{ n: number }>(c.db, 'SELECT count(*) n FROM agents WHERE persona IS NOT NULL')!.n
      const created = execCommand(c, 'agent.create', {
        agentId, name, instructions: buildInstructions(instructions, skills, say('bots.skillsHeader')), provider: other ?? mine.provider, ...(model && { model }), ...(!other && mine.accountId && { accountId: mine.accountId }),
        level: conversationLevel(c, me.id, me.agent_id), // never more access than the AI that makes it
        persona: JSON.stringify({ template: '', avatar: { shape: n % 9 + 1, color: n % 8 + 1 }, expr: 'feliz', skills, ...(role && { role }), madeIn: me.project_id ?? '' }),
        conversationId: me.id,
      })
      if (!created.ok) return { status: 400, body: { error: created.error } }
      const no = join(agentId, false)
      if (no) {
        execCommand(c, 'agent.archive', { agentId, archived: true })
        return { status: 409, body: { error: no } }
      }
      home(agentId, name)
      return { status: 200, body: { ok: true, was: 'new', agentId, name, delegate: reach(agentId) } }
    },
  },

  // --- delegate_task ----------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/delegate$/, maxBody: MAX.bodyBytes,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      const me = getConv(c.db, id)
      if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
      if (isReadOnlyAgent(c, me.agent_id)) return { status: 403, body: { error: 'read_only' } }
      if (callerOf(c, body, me.agent_id) !== me.agent_id) {
        return { status: 403, body: { error: BOT_CALL_REFUSAL } }
      }
      // self: start_worker, this chat's own AI in this chat's own place in the team.
      const self = isObj(body) && body.self === true
      if (!isObj(body) || (!self && typeof body.agent !== 'string') || typeof body.task !== 'string') {
        return { status: 400, body: { error: 'bad_request' } }
      }

      const task = body.task.trim()
      if (!task) return { status: 400, body: { error: 'empty' } }
      const targetKey = self ? me.agent_id : String(body.agent).trim()
      if (!targetKey) return { status: 400, body: { error: 'bad_request' } }

      const projTeam = me.project_id ? parseTeam(getProject(c.db, me.project_id)?.team) : null
      const { team } = resolveTeam(projTeam, getPersonalTeam(c.db))
      const myNode = team.members.length > 0 ? channelPeerNodeId({ agentId: me.agent_id, channel: me.channel }, team) : null
      const enforceEdges = myNode !== null && (isTeamLeader(team, me.agent_id, myNode) || team.members.length > 0)

      let targetAgent: Agent | null = null
      let targetMember: TeamMember | undefined
      if (self) {
        targetAgent = getAgent(c.db, me.agent_id) ?? null
      } else if (enforceEdges && myNode !== null) {
        const lower = targetKey.toLowerCase()
        const allowed = childrenOf(team, myNode)
        const mine = team.members.filter((mem) => allowed.includes(memberId(mem)))
        // The member's own id or name first: several members can share one agent.
        targetMember = mine.find((mem) => memberId(mem) === targetKey) ?? mine.find((mem) => mem.name?.toLowerCase() === lower)
          ?? mine.find((mem) => mem.agentId === targetKey || getAgent(c.db, mem.agentId)?.name.toLowerCase() === lower)
        // Without a project, a bot in no team is on nobody's chart.
        const loose = !targetMember && !me.project_id && looseBots(c.db).find((a) => a.id === targetKey || a.name.toLowerCase() === lower)
        if (loose) targetAgent = loose
        else if (!targetMember) {
          return {
            status: 403,
            body: {
              error: 'delegation_not_allowed',
              message: `Cannot delegate to "${targetKey}": not on your "Delega para" edges.`,
            },
          }
        }
        else {
          const ag = getAgent(c.db, targetMember.agentId)
          targetAgent = ag && !ag.archived_at ? ag : null
        }
      } else { // two projects may each have a bot of this name: this one's first
        targetAgent = chatBots(c.db, me).find((a) => a.name.toLowerCase() === targetKey.toLowerCase()) ?? resolveActiveAgent(c, targetKey)
      }

      if (!targetAgent) return { status: 404, body: { error: 'agent_not_found' } }

      const targetName = targetMember?.name || targetAgent.name
      const node = self ? channelNode(me.channel) : targetMember && memberId(targetMember)
      const ai = resolveAgentInTeam(targetAgent, me.project_id, projTeam, getPersonalTeam(c.db), null, null, node)
      if (!ai.provider) {
        return { status: 409, body: { error: 'member_no_ai', message: `"${targetName}" has no AI chosen yet: ask the person to pick one on the Team page.` } }
      }

      const no = await askPass(c, me.id, me.agent_id, [{ agent: targetAgent, level: ai.level }], task)
      if (no) return { status: 200, body: { ok: false, error: no } }

      const title = optStr(body.title, 200) ?? `${targetName}: ${task.replace(/\s+/g, ' ').slice(0, 60)}`
      const conversationId = randomUUID()
      const messageId = randomUUID()
      const asked = callerTurn(c.db, c.caller, me.id)
      const waiting = body.wait === true ? waitingTurn(c, me) : undefined
      const lang = c.engine.state().settings.lang
      // A copy writes to the owner's disk and runs their Git filters, with no question asked: never for a guest.
      if (body.ownCopy === true && (targetAgent.peer_person_id || guestOfAgent(c.db, me.id, me.agent_id) !== null))
        return { status: 409, body: { error: 'no_copy', message: format(lang, 'worker.copyGuest') } }
      const copy = body.ownCopy === true ? await ownCopy(c, me, conversationId, title) : undefined
      if (typeof copy === 'string') return { status: 409, body: { error: 'no_copy', message: copy === 'not_repo' || copy === 'no_commits' ? format(lang, 'worker.noCopy') : format(lang, 'worker.copyFailed', { reason: copy }) } }
      const drop = () => copy && discard(c, getProject(c.db, me.project_id!)!.folder, copy.cwd, copy.branch, copy.made)
      // Making the copy takes seconds. Whose request this is comes from the chat's last turn: if that is another one by now, or it was
      // stopped, going on would hand a guest's task to the owner's name and permissions.
      const now = callerTurn(c.db, c.caller, me.id)
      if (copy && (asked?.id !== now?.id || now && (now.state === 'stopping' || !ACTIVE_TURN.has(now.state)) || getConv(c.db, me.id)?.archived_at)) {
        await drop()
        return { status: 409, body: { error: 'turn_ended', message: format(lang, 'worker.copyLate') } }
      }
      const created = execCommand(c, 'conversation.create', {
        conversationId,
        agentId: targetAgent.id,
        title,
        cwd: copy?.cwd ?? me.cwd,
        ...(copy && { worktree: { branch: copy.branch, base: copy.base } }),
        ...(me.project_id && { projectId: me.project_id }),
        channel: JSON.stringify({ worker_of: me.id, task: title, ...(!self && { delegated_to: targetAgent.id }), ...(node && { node }), ...(copy && { copy: { sub: copy.sub, deps: copy.deps } }), ...(waiting && { waited: waiting.id, asked: messageId }) }),
      })
      if (!created.ok) {
        await drop()
        return { status: 400, body: { error: created.error, ...(created.error === 'too_deep' && { message: 'This task is already four levels down: finish it here instead of starting another.' }) } }
      }

      const sent = execCommand(c, 'message.send', {
        conversationId,
        messageId,
        text: `[Do chat "${me.title || me.id}"]\n${task}`,
      })
      if (!sent.ok) {
        execCommand(c, 'conversation.delete', { conversationId }) // nothing will ever run there
        await drop()
        return { status: 400, body: { error: sent.error } }
      }

      return {
        status: 200,
        body: {
          ok: true,
          ...(copy && { branch: copy.branch, note: [format(lang, 'worker.copyDone', { branch: copy.branch }), copy.dirty && format(lang, 'worker.copyDirty')].filter(Boolean).join(' ') }),
          taskId: conversationId,
          messageId,
          title,
          agentId: targetAgent.id,
          agentName: targetName,
          projectId: me.project_id,
        },
      }
    },
  },

  // --- task_status ------------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/task-status$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      const me = getConv(c.db, id)
      if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
      const b = isObj(body) ? body : {}
      const taskId = optStr(b.taskId, 128)

      if (taskId) {
        const target = taskOf(c, me, taskId)
        if (!target) return { status: 404, body: { error: 'not_found' } }
        return { status: 200, body: summarizeTask(c, target) }
      }

      const candidates = me.project_id !== null
        ? many<Conversation>(c.db, 'SELECT * FROM conversations WHERE project_id = ? AND archived_at IS NULL AND deleted_at IS NULL ORDER BY created_at DESC', me.project_id)
        : many<Conversation>(c.db, 'SELECT * FROM conversations WHERE project_id IS NULL AND archived_at IS NULL AND deleted_at IS NULL ORDER BY created_at DESC')
      const tasks = candidates.filter((row) => workerParentOf(row.channel) === me.id).map((row) => summarizeTask(c, row))
      return { status: 200, body: { tasks } }
    },
  },

  // --- task_cancel ------------------------------------------------------------------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/task-cancel$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      const me = getConv(c.db, id)
      if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
      if (isReadOnlyAgent(c, me.agent_id)) return { status: 403, body: { error: 'read_only' } }
      if (!isObj(body) || typeof body.taskId !== 'string' || !body.taskId.trim()) {
        return { status: 400, body: { error: 'bad_request' } }
      }

      const taskId = body.taskId.trim()
      if (!taskOf(c, me, taskId)) return { status: 404, body: { error: 'not_found' } }

      let stopped = false
      const queued = many<{ id: string }>(c.db, `SELECT id FROM deliveries WHERE conversation_id = ? AND state = 'queued'`, taskId)
      for (const q of queued) {
        const res = execCommand(c, 'delivery.cancel', { deliveryId: q.id, batchId: randomUUID() })
        if (res.ok) stopped = true
      }
      const res = execCommand(c, 'task.stop', { conversationId: taskId })
      if (res.ok && res.result.stopped) stopped = true

      return { status: 200, body: { ok: true, taskId, stopped } }
    },
  },

  // --- ask_chat to a sub-chat of this chat: the tool brings its answer, so its end does not send it again ---------------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/ask$/, maxBody: MAX.bodyBytes,
    async run(c, _req, _url, m, body) {
      const me = getConv(c.db, m[1]!)
      if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body) || typeof body.taskId !== 'string' || typeof body.message !== 'string') return { status: 400, body: { error: 'bad_request' } }
      if (!body.message.trim()) return { status: 400, body: { error: 'empty' } }
      const caller = callerOf(c, body, me.agent_id)
      if (isReadOnlyAgent(c, caller)) return { status: 403, body: { error: 'read_only' } }
      if (!taskOf(c, me, body.taskId)) return { status: 404, body: { error: 'not_found' } }
      const text = `[Do chat "${me.title || me.id}"]\n${body.message}`
      const no = await askPassCommand(c, { type: 'message.send', payload: { conversationId: body.taskId, text } })
      if (no) return { status: 200, body: { ok: false, error: no } }
      const target = taskOf(c, me, body.taskId) // the person may have taken minutes to answer
      if (!target) return { status: 404, body: { error: 'not_found' } }
      const messageId = randomUUID()
      const waiting = caller === me.agent_id ? waitingTurn(c, me) : undefined
      const mark = (channel: string) => c.db.prepare('UPDATE conversations SET channel = ? WHERE id = ?').run(channel, target.id)
      if (waiting) mark(JSON.stringify({ ...JSON.parse(target.channel!), waited: waiting.id, asked: messageId }))
      const sent = execCommand(c, 'message.send', { conversationId: target.id, messageId, text })
      if (!sent.ok) {
        if (waiting) mark(target.channel!)
        return { status: 400, body: { error: sent.error } }
      }
      return { status: 200, body: { ok: true, messageId } }
    },
  },

  // --- the tool call that waited for a task's answer ended without it: the answer comes as a message instead -----------------
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/agent\/task-release$/,
    async run(c, _req, _url, m, body) {
      const me = getConv(c.db, m[1]!)
      if (!me || me.archived_at || me.deleted_at) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body) || typeof body.taskId !== 'string' || typeof body.messageId !== 'string') return { status: 400, body: { error: 'bad_request' } }
      if (!taskOf(c, me, body.taskId)) return { status: 404, body: { error: 'not_found' } }
      const res = execCommand(c, 'task.release', { conversationId: body.taskId, messageId: body.messageId })
      return res.ok ? { status: 200, body: { ok: true } } : { status: 400, body: { error: res.error } }
    },
  },
]
