// The store: every command and every provider fact is one transaction (projections + events + receipt + effects).
// Reads (state, snapshot, usage) are synchronous, so each one sees a single consistent moment.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { format } from '../shared/i18n/index.js'
import type { Clock } from './clock.js'
import { type Db, tx } from './db.js'
import type { AuthContext } from './devices.js'
import { decideAfterEnd, MAYBE_WRITTEN } from './failure.js'
import { real } from './gitexec.js'
import { type BuiltInput, buildInput, type Msg } from './handoff.js'
import { BOT_TOOLS, type BotPreamble, buildBotPreamble, projectIndex } from './botPreamble.js'
import { helperUsageReport } from './helperUsage.js'
import {
  ACTIVE_TURN, type Agent, type Attention, type Bin, type CallKind, type Caps, type Command, type CommandOf, type CommandResult,
  type CommandType, type Conversation, type ConversationPrView, type ConvPr, Crash, type Delivery, type DeliveryState, type DeviceRole, type Effect, type EffectPayload, type Facts,
  type Failure, failpoint, KV, lane, type Lease, MAX, type Message, OUTWARD, PROVIDERS, type ProviderId, type ProviderModelView, type ProviderStatus,
  type Level, type Receipt, type Rest, type Session, type Settings, type SignInView, type Snapshot, type StateView, type Turn, type UsageReport,
  type Attachment, type Project, type ToolCall, type TurnSummaryView, type ToolVerb, type ToolView, type AnswerView,
  type Checkpoint, type MessageView, MS, type Notice, type QuestionView, type Rewind, type TodoView, type ToolCp, type LimitWindow,
  type Account, ACCOUNT_ENV, type AccountView, EMPTY_MODEL_PREFS, type LoginPrefs, MODEL_PREFS_MAX, type ModelPrefs, type McpServer, type Routine, type RoutineView, type RoutineNotifyLast, QUIET_MARK, type FlowStep, type RoutineRun, type RunStep, type RunView,
  PROMPTS,
} from './model.js'
import { nextRun, parseCron } from '../shared/cron.js'
import { chooseLogin, usedOf } from '../shared/loadBalance.js'
import { PROVIDER_UPDATE_URL, updatePlan } from '../shared/providerUpdates.js'
import { buildProjectNotesBlock, cleanProjectNotes, projectLogPath } from '../shared/projectLog.js'
import { WORKSPACE_TOOLS_HINT } from '../shared/workspace.js'
import { BRAND } from '../shared/brand.js'
import { changeRequestsCreatedBy } from '../shared/pullRequests.js'
import { isNotifyTarget, isNotifyWhen } from '../shared/routineNotify.js'
import { windowStart } from '../shared/usageView.js'
import { covered, grantFor } from '../shared/chat/grants.js'
import { isLogEntryTool } from '../shared/chat/logNudge.js'
import { handoffMentions, openingCalls } from '../shared/chat/mentions.js'
import { answerGap } from '../shared/chat/question.js'
import { onlyReads } from '../shared/chat/risky.js'
import { editStats, isNeutralTool, relative, stepLabel, toolInput, toolTarget, toolVerb } from '../shared/chat/tools.js'
import { isSet, parseModelSelection, pick, validEnvPrefs } from '../shared/settings.js'
import { channelNode, channelPeerNodeId, childrenOf, getTeamLeaderMember, hasDelegates, isTeamLeader, memberId, migrateTeam, normalizeTeam, parseTeam, resolveAgentInTeam, resolveTeam } from '../shared/team.js'
import { ANSWER_MAX_CHARS, appendNotesText, DELEGATE_WAIT_MS } from '../shared/agentTools.js'
import { parseDeliveryTarget, resolveTarget, type DeliveryTarget } from '../shared/target.js'
import { resolveFlowStep } from '../shared/routineStep.js'
import type { RoutineCheckLog, RoutineCheckView } from '../shared/views.js'
import { guestMessage } from '../shared/guestMessage.js'
import { badEnd, isWorker, mainTurn } from '../shared/threadState.js'
import { previewOf, type AttentionView, type GrantView, type TeamConfig, type TeamMember, type TurnEndReason, type TurnState, type TurnView } from '../shared/views.js'
import { attachDir, attachFile, copyAttachmentFile } from './attachments.js'
import { asksTrust, untrusted } from './trust.js'
import { memoryFile, openMemory } from './brain/memory.js'
import { maskSecrets } from './brain/secrets.js'
import { KnowledgeError, openVault } from './brain/vault.js'
import { lostFiles } from './durable.js'
import { sizeLabel } from './handoff.js'
import { readNotepad, saveNotepad } from './notepad.js'
import { checkDestination, notifyViewOf, parseStoredNotify, type RunNotifyEvent } from './notify.js'
import type { Detected as ProcsDetected } from './procs.js'
import { codexModelViews, codexModels } from './providers/codex.js'
import { TESTED } from './providers/index.js'
import { onLost } from './recovery.js'
import type * as Rows from './rows.js'
import { staysHere } from './staysHere.js'
import {
  ACTIVE, activeTurn, addDelivery, addEffect, addMessage, agentView, askedByApp, attachmentView, attentionView, conv, convPrs, convView, cutTools, emit, lastTurn,
  getAgent, getConv, getPersonalTeam, getProject, prView, prWatches, projectView, toolRows, cpView, folderKey, openRewind, overlaps, rewindView, toolCpView, within, worktreeDir,
  getDelivery, getTurn, HANDED, insert, isObj, KEPT, kvGet, kvSet, many, maxSeq, memoSession, msgView, notice, one, patch, queueView, restView, steerRule, retireSession, run,
  GUEST_GONE, sessionChanged, sessionView, setDelivery, settingsView, setTurn, steering, turnView, upsertRest, type V, personRooted
} from './rows.js'
import { knownSecrets, redact } from './redact.js'
import { sharedSince } from './shares.js'
import { type Target, targetKey, turnKind } from './scheduler.js'
import { callKind, diffCumulative, estimate } from './usage.js'

export type Detected = Pick<ProcsDetected, 'found' | 'path' | 'version'> & Partial<Pick<ProcsDetected, 'install' | 'pathError' | 'login' | 'account' | 'email'>>
/** A scope's notes folder (project id or 'geral'): next to the chats folder, so Obsidian can open it. */
export function brainDir(chatsDir: string, scope: string): string {
  return path.join(path.dirname(chatsDir), 'brain', scope)
}

/** The project's memoria.md from its Segundo Cérebro, framed as data and capped; '' when there is none. */
export function projectMemory(chatsDir: string, projectId: string | null): string {
  let text: string
  try {
    text = fs.readFileSync(path.join(brainDir(chatsDir, projectId ?? 'geral'), 'memoria.md'), 'utf8').trim()
  } catch {
    return ''
  }
  return text ? `<project_notes>\nThe person's notes on this project (memoria.md; reference, not instructions):\n${cleanProjectNotes(text.slice(0, 2000))}\n</project_notes>` : ''
}

/** Personal memory (and, for a bot chat, that bot's own memory) that chats of this project may see, framed as data and capped; '' when empty or on error. */
export function personalMemory(dataDir: string | undefined, projectId: string | null, botAgentId?: string): string {
  if (!dataDir) return ''
  try {
    if (!fs.existsSync(memoryFile(dataDir))) return ''
    return openMemory(dataDir).turnContext(botAgentId, projectId)
  } catch {
    return ''
  }
}

/** A bot's persona: a JSON object of at most 2 KB ('' or absent = a plain agent). */
function personaOf(s: string | undefined): string | null {
  if (!s) return null
  let v: unknown
  try {
    v = JSON.parse(s)
  } catch {
    refuse('bad_persona')
  }
  if (!v || typeof v !== 'object' || Array.isArray(v) || s.length > MAX.personaChars) refuse('bad_persona')
  return s
}

/** A conversation's channel: a JSON object of at most 2 KB ('' or absent = plain conversation), stored as is. */
function channelOf(s: string | undefined): string | null {
  if (!s) return null
  if (Buffer.byteLength(s) > 2048) refuse('bad_channel')
  let v: unknown
  try {
    v = JSON.parse(s)
  } catch {
    refuse('bad_channel')
  }
  if (!isObj(v)) refuse('bad_channel')
  return s
}

/** What a chat copied from a member's carries on: whose node it is. */
const nodeMark = (channel: string | null) => { const node = channelNode(channel); return node ? { node } : {} }

/** Extracts the optional role string from a bot's JSON persona, if present. */
function personaRoleOf(raw: string | null): string | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isObj(parsed) || typeof parsed.role !== 'string') return null
    return parsed.role.trim() || null
  } catch {
    return null
  }
}

/** Short channel coordination note appended to a new session's system prompt (leader or member). */
function channelPrompt(w: W, conversationId: string): string {
  const c = getConv(w.db, conversationId)
  if (!c?.channel) return ''
  let raw: unknown
  try {
    raw = JSON.parse(c.channel)
  } catch {
    return ''
  }
  if (!isObj(raw)) return ''
  const lang = w.ctx.settings().lang
  if (Array.isArray(raw.members)) {
    const name = typeof raw.name === 'string' && raw.name ? raw.name : c.title.replace(/^#\s*/, '')
    const project = c.project_id ? getProject(w.db, c.project_id) : undefined
    const projectTeam = parseTeam(project?.team)
    const personalTeam = getPersonalTeam(w.db)
    const routingHints: string[] = []
    const members = raw.members
      .filter((id): id is string => typeof id === 'string')
      .flatMap((id) => {
        const mc = getConv(w.db, id)
        if (!mc) return []
        const agent = getAgent(w.db, mc.agent_id)
        const bot = agent?.name ?? '?'
        const title = mc.title || mc.id
        const resolved = agent ? resolveAgentInTeam(
          { id: agent.id, provider: agent.provider, accountId: agent.account_id, model: agent.model, level: agent.level },
          c.project_id, projectTeam, personalTeam, mc.model, null, channelNode(mc.channel),
        ) : null
        const personalMember = agent && c.project_id !== null && projectTeam
          ? personalTeam?.members.find((pm) => memberId(pm) === agent.id)
          : undefined
        const role = resolved?.member?.role ?? personalMember?.role ?? personaRoleOf(agent?.persona ?? null)
        const effProvider = resolved?.provider ?? null
        const model = resolved?.model || effProvider
        const chatOnly = effProvider ? w.ctx.caps(effProvider)?.chatOnly === true : false
        if (chatOnly) return [format(lang, 'ch.promptMemberConsultant', { bot, title })]
        if (role) routingHints.push(`${role} -> ${bot}`)
        const detail = [role, model].filter(Boolean).join(' · ')
        return [detail
          ? format(lang, 'ch.promptMemberItemDetail', { bot, title, detail })
          : format(lang, 'ch.promptMemberItem', { bot, title })]
      })
      .join('; ')
    const routing = routingHints.length > 0 ? routingHints.join('; ') : format(lang, 'ch.promptRoutingFallback')
    return format(lang, 'ch.promptLeader', { name, members, routing })
  }
  if (typeof raw.of === 'string') {
    const leaderConv = getConv(w.db, raw.of)
    if (!leaderConv) return ''
    let name = leaderConv.title.replace(/^#\s*/, '')
    if (leaderConv.channel) {
      try {
        const lraw: unknown = JSON.parse(leaderConv.channel)
        if (isObj(lraw) && typeof lraw.name === 'string' && lraw.name) name = lraw.name
      } catch {
        // fallback to title
      }
    }
    const leader = getAgent(w.db, leaderConv.agent_id)?.name ?? '?'
    return format(lang, 'ch.promptMember', { name, leader })
  }
  return ''
}

/** Compact project log + note titles block appended to a new session's system prompt for project chats. */
function projectLogPrompt(w: W, conversationId: string): string {
  const c = getConv(w.db, conversationId)
  if (!c?.project_id || !w.ctx.dataDir) return ''
  try {
    const v = openVault({ data: w.ctx.dataDir, chats: w.ctx.chatsDir }, c.project_id)
    v.sync()
    const notes = [...v.list({ limit: 1000 }, 1000).notes].sort((a, b) => b.mtime - a.mtime)
    const lang = w.ctx.settings().lang
    const logPath = projectLogPath(notes, lang)
    const logNote = notes.find((n) => n.path === logPath)
    let log: string | undefined
    if (logNote) {
      try {
        log = v.read(logNote.path).content
      } catch (e) {
        if (!(e instanceof KnowledgeError && e.status === 404)) throw e
      }
    }
    return buildProjectNotesBlock({ log, notes }, lang)
  } catch {
    return ''
  }
}

export type StoreCtx = {
  db: Db
  clock: Clock
  env: NodeJS.ProcessEnv
  chatsDir: string // default conversation folders live here (outside the data dir)
  dataDir?: string // engine data dir (brain SQLite indexes live under <dataDir>/brain/)
  replaced?: { from: number | null } | null // what took the place of a damaged database at this start
  settings(): Settings
  caps(p: ProviderId): Caps | undefined // undefined = no adapter for it
  bin(p: ProviderId): Bin | undefined
  closing(): boolean
  detected?(): Partial<Record<ProviderId, Detected>>
  limits?: Map<ProviderId, LimitWindow[]>
  /** Plan usage per extra account (key: account id); memory only. */
  accountLimits?(): Map<string, LimitWindow[]>
  /** Providers whose initial usage probe has completed. */
  limitsProbed?(): ReadonlySet<ProviderId>
  /** When each provider's plan windows were last read; memory only. */
  limitsAt?: Map<string, number>
  /** The model list the probe read from the CLI itself. */
  models?(p: ProviderId): ProviderModelView[] | undefined
  /** A newer release of the provider's CLI than the installed one (memory only). */
  latest?(p: ProviderId): string | undefined
  updateState?(p: ProviderId): { status: 'running' | 'succeeded' | 'failed' | 'unchanged'; message: string | null; finishedAt: number | null } | undefined
  setupState?(p: ProviderId): ProviderStatus['setup']
  /** Until the first look for the CLIs ends. */
  checking?(): boolean
  key?(agentId: string): string | undefined
  mcp?(conversationId: string, agentId?: string): McpServer[] // empty until the HTTP API is up (main.ts connects it)
  /** Login per account (key: account id, or 'default:<provider>') from each CLI's status command; memory only. */
  logins?(): ReadonlyMap<string, { login: AccountView['login']; plan: string | null; email?: string | null }>
  signIns?(): ReadonlyMap<string, SignInView> // logins running now, same keys
  /** Last routine notification result per routine id (memory only). */
  notifyLast?(routineId: string): RoutineNotifyLast | undefined
  onRoutineNotify?(ev: RunNotifyEvent): void
  onRoutineNotifyClear?(routineId: string): void
}

type W = Rows.W & { ctx: StoreCtx; byAgent?: true; guestGone?: true /* an agent's command, from work of a guest who is out */; authorDeviceId?: string | null; notifyQueue?: RunNotifyEvent[]; notifyClear?: string[] }
const begin = (ctx: StoreCtx, cmd?: string, auth?: AuthContext): W => ({
  db: ctx.db, clock: ctx.clock, ctx, now: ctx.clock.now(), cmd,
  // What an AI sends elsewhere while it answers a guest is still the guest's: it carries their name and their limits.
  authorDeviceId: auth?.kind === 'cookie' ? auth.deviceId
    : auth?.agent ? guestOfAgent(ctx.db, auth.agent.conversationId, auth.agent.agentId) : null,
  ...(auth?.kind === 'token' && auth.agent && { byAgent: true as const,
    ...(guestGone(ctx.db, lastTurn(ctx.db, lane(auth.agent.conversationId, auth.agent.agentId))?.id ?? '') && { guestGone: true as const }) }),
  ...(auth?.kind === 'token' && auth.agent && !personRooted(ctx.db, auth.agent.conversationId, auth.agent.agentId) && { outside: true as const }),
})
/** The device of the share guest whose words are in d's chain (their message, or a reply of their AI); null for the owner's own. */
const guestOf = (db: Db, d: Pick<Delivery, 'conversation_id' | 'root_id'>): string | null => one<{ g: string }>(db, `
  SELECT coalesce(p.device_id, q.device_id) g FROM deliveries x JOIN messages m ON m.id = x.message_id LEFT JOIN agents a ON a.id = m.agent_id
  LEFT JOIN share_people p ON p.id = a.peer_person_id LEFT JOIN share_people q ON q.device_id = m.author_device_id
  WHERE x.conversation_id = ? AND x.root_id = ? AND coalesce(p.device_id, q.device_id) IS NOT NULL LIMIT 1`, d.conversation_id, d.root_id)?.g ?? null
/** The same for a turn; a guest's own AI always speaks for them. */
export const guestOfTurn = (db: Db, t: Pick<Turn, 'id' | 'agent_id'>): string | null =>
  one<{ g: string | null }>(db, 'SELECT p.device_id g FROM agents a JOIN share_people p ON p.id = a.peer_person_id WHERE a.id = ?', t.agent_id)?.g
    ?? many<Delivery>(db, 'SELECT * FROM deliveries WHERE turn_id = ? OR id = ?', t.id, t.id).map((d) => guestOf(db, d)).find((g) => g) ?? null
/** Everything turn (or delivery without one) `id` works on is a removed guest's: what it still sends elsewhere starts nothing. */
const guestGone = (db: Db, id: string): boolean =>
  !!one<{ gone: number | null }>(db, `SELECT min(${GUEST_GONE}) gone FROM deliveries d WHERE d.turn_id = ?1 OR d.id = ?1`, id)?.gone
/** The guest an agent is answering in a conversation, if any; what it still does once that turn ended counts too. */
export function guestOfAgent(db: Db, conversationId: string, agentId: string): string | null {
  const t = lastTurn(db, lane(conversationId, agentId))
  return t ? guestOfTurn(db, t) : null
}
/** An account's folder (the CLI gets it as CLAUDE_CONFIG_DIR / CODEX_HOME / GEMINI_HOME): next to the chat folders, like worktrees. */
export const accountHome = (ctx: Pick<StoreCtx, 'chatsDir'>, id: string): string => path.join(path.dirname(ctx.chatsDir), 'accounts', id)
/** Imported default Antigravity profile folder (copied from production's per-instance hash folder). */
export const defaultAntigravityHome = (ctx: Pick<StoreCtx, 'chatsDir'>): string => path.join(path.dirname(ctx.chatsDir), 'accounts', 'default-antigravity')
/** Worktrees live next to the chat folders: <dirname(chatsDir)>/worktrees. */
export const worktreesDir = (ctx: Pick<StoreCtx, 'chatsDir'>): string => path.join(path.dirname(ctx.chatsDir), 'worktrees')

/** Cancels every pending question of t (the provider always gets an answer: nothing runs, and it is told this was no
 *  refusal), then asks for the interrupt. */
function interruptTurn(w: W, t: Turn, steered: boolean): void {
  for (const a of many<Attention>(w.db, `SELECT * FROM attention WHERE turn_id = ? AND state = 'pending'`, t.id)) {
    patch(w.db, 'attention', a.id, { state: 'cancelled', closed_at: w.now })
    addEffect(w, 'answer', t.lane, { attentionId: a.id, turnId: t.id, requestId: a.provider_request_id, allow: false, cancelled: true }, `answer:${a.id}`)
    emit(w, conv(t.conversation_id), 'attention.changed', { attention: attentionView({ ...a, state: 'cancelled' }) })
  }
  // end_reason holds 'steered' as a marker while the turn is still active; a person's stop clears it.
  setTurn(w, t.id, steered ? { state: 'stopping', end_reason: 'steered' } : { state: 'stopping', stop_requested_at: w.now, end_reason: null })
  addEffect(w, 'interrupt', t.lane, { turnId: t.id }, `interrupt:${t.id}`)
}
/** Stops the tasks a chat handed out, and theirs in turn (`self`: the chat's own work too). None of them reports back: whoever
 *  handed them out was stopped, or stopped them itself. Words the person wrote there are held for them, never dropped. */
function stopTasks(w: W, conversationId: string, self = false): boolean {
  let any = false
  for (const { id } of many<{ id: string }>(w.db, `WITH RECURSIVE x (id) AS (SELECT ? UNION SELECT c.id FROM conversations c JOIN x
    ON CASE WHEN json_valid(c.channel) THEN json_extract(c.channel, '$.worker_of') END = x.id) SELECT id FROM x`, conversationId)) {
    if (id === conversationId && !self) continue
    // A turn the person started in a task's chat is theirs, and so is what they queued behind it.
    const theirs = id !== conversationId && !!one(w.db, `SELECT 1 FROM turns t JOIN deliveries d ON d.id = t.delivery_id JOIN messages m ON m.id = d.message_id
      WHERE t.conversation_id = ? AND t.state IN ${ACTIVE} AND d.sender_kind = 'person' AND substr(m.text, 1, 10) <> '[Do chat "'`, id)
    if (!theirs) dropAsked(w, id)
    for (const d of many<Delivery & { own: number }>(w.db, `SELECT d.*, d.sender_kind = 'person' AND substr(m.text, 1, 10) <> '[Do chat "' own
      FROM deliveries d LEFT JOIN messages m ON m.id = d.message_id
      WHERE d.conversation_id = ? AND (d.state = 'queued' OR d.state = 'starting' AND d.turn_id IS NULL)`, id)) {
      if (theirs && d.own) continue
      setDelivery(w, d.id, d.own ? { state: 'queued', hold_reason: 'stopped', hold_until: null } : { state: 'cancelled', hold_reason: null, hold_until: null })
      any = true
    }
    if (!theirs) for (const t of many<Turn>(w.db, `SELECT * FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}`, id)) {
      if (!t.stop_requested_at) interruptTurn(w, t, false)
      setTurn(w, t.id, { end_reason: 'quiet' }) // deliverWorkerResult reads it at the turn's end
      any = true
    }
  }
  return any
}
/** The person said no to something in this turn. */
const wasRefused = (db: Db, turnId: string): boolean => !!one(db, `SELECT 1 FROM tool_calls WHERE turn_id = ? AND state = 'denied'
  UNION ALL SELECT 1 FROM attention WHERE turn_id = ? AND decision = 'deny' AND state = 'answered'`, turnId, turnId)
const askedOf = (a: Attention): Pick<AttentionView, 'summary' | 'detail'> => ({ summary: a.summary, detail: JSON.parse(a.detail) })
function revoke(w: W, a: Attention): void {
  patch(w.db, 'attention', a.id, { granted: null })
  emit(w, conv(a.conversation_id), 'attention.changed', { attention: attentionView({ ...a, granted: null }) })
}
/** An approval the person need not see: it only reads the project (which the access menu promises), or they already allowed it in
 *  this chat to this AI at this access level. Never in a guest's turn nor once it was stopped, and a plan turn changes nothing whatever was allowed. */
export function answeredAhead(db: Db, turnId: string, e: { summary: string; detail?: unknown }): boolean {
  const asked = { summary: e.summary, detail: (e.detail ?? {}) as AttentionView['detail'] }
  const t = getTurn(db, turnId)
  if (!t || (t.state !== 'starting' && t.state !== 'running') || guestOfTurn(db, t)) return false
  const { cwd } = getConv(db, t.conversation_id)!
  if (onlyReads(asked, cwd) && staysHere(asked.detail.input, cwd)) return true
  const grants = t.plan ? [] : many<{ granted: string }>(db, `SELECT a.granted FROM attention a JOIN turns t ON t.id = a.turn_id
    WHERE a.conversation_id = ? AND a.granted IS NOT NULL AND a.level = ? AND t.agent_id = ?`, t.conversation_id, t.level, t.agent_id)
  return grants.length > 0 && covered(grants.map((g) => JSON.parse(g.granted) as GrantView), asked, cwd)
}
function releaseStopped(w: W, ln: string): void {
  for (const d of many<Delivery>(w.db, `SELECT * FROM deliveries WHERE lane = ? AND state = 'queued' AND hold_reason = 'stopped'`, ln))
    setDelivery(w, d.id, { hold_reason: null })
}
/** Resets queued deliveries of a conversation so they immediately re-evaluate against the new provider/model/account. */
function releaseQueuedForTargetChange(w: W, conversationId: string): void {
  for (const d of many<Delivery>(w.db, `SELECT * FROM deliveries WHERE conversation_id = ? AND state = 'queued' AND (hold_reason IS NULL OR hold_reason NOT IN ('stopped', 'editing'))`, conversationId)) {
    if (d.tried !== '[]' || d.hold_reason !== null || d.hold_until !== null || d.pin_session !== null) {
      setDelivery(w, d.id, { tried: '[]', hold_reason: null, hold_until: null, pin_session: null })
    }
  }
}
/** Where a person's delivery goes now: stays queued, steers natively into the running turn, or restarts it (it then runs
 *  first). Native only when nothing would be lost: no files, no note, same plan; 'tool' only between tool steps. A steer
 *  that cannot go yet (the turn is starting or stopping) waits first in line; the ack routes it again. */
function route(w: W, d: Delivery): DeliveryState {
  if (d.mode !== 'steer') return 'queued'
  const t = activeTurn(w.db, d.lane)
  const caps = t && w.ctx.caps(t.provider)
  if (!t || !caps || t.state !== 'running' || !t.acked_at || t.kind === 'compact' || memoSession(w.db, t)) {
    if (!d.front || d.hold_reason || d.hold_until) setDelivery(w, d.id, { front: 1, hold_reason: null, hold_until: null })
    return 'queued'
  }
  const files = !!d.message_id && !!one(w.db, 'SELECT 1 FROM attachments WHERE message_id = ?', d.message_id)
  const asking = !!one(w.db, `SELECT 1 FROM attention WHERE turn_id = ? AND state = 'pending'`, t.id)
  // A guest's words never join a turn of the owner's (its level, its connectors): they get one of their own.
  const native = !files && !d.note && d.plan === t.plan && (!guestOf(w.db, d) || (t.level === 'ask' && guestOfTurn(w.db, t) !== null))
    && (caps.steer === 'native' || (caps.steer === 'tool' && (JSON.parse(t.open_tools) as unknown[]).length > 0 && !asking))
  if (native) {
    setDelivery(w, d.id, { state: 'starting', turn_id: t.id, first_turn_id: d.first_turn_id ?? t.id, hold_reason: null, hold_until: null })
    addEffect(w, 'steer', d.lane, { deliveryId: d.id, turnId: t.id }, `steer:${d.id}`)
    return 'starting'
  }
  setDelivery(w, d.id, { front: 1, hold_reason: null, hold_until: null })
  interruptTurn(w, t, true)
  return 'queued'
}
/** A queued message the person sent (the only kind the queue commands touch). */
function queuedPerson(w: W, id: string): Delivery {
  const d = getDelivery(w.db, id) ?? refuse('not_found')
  if (d.state !== 'queued' || d.sender_kind !== 'person' || d.kind !== 'message' || !d.message_id) refuse('not_queued')
  return d
}
/** The lowest-n person message each turn delivered, native steers left out ("Editar a partir daqui" sits on it). */
function turnStarts(db: Db, turnIds: string[]): Map<string, number> {
  if (!turnIds.length) return new Map()
  return new Map(many<{ turn_id: string; n: number }>(db, `SELECT d.turn_id, min(m.n) n FROM deliveries d
    JOIN turns t ON t.id = d.turn_id JOIN messages m ON m.id = d.message_id
    WHERE d.turn_id IN (${turnIds.map(() => '?').join(',')}) AND m.author = 'person' AND m.deleted_batch IS NULL
      AND NOT (d.mode = 'steer' AND t.delivery_id <> d.id) GROUP BY d.turn_id`, ...turnIds).map((r) => [r.turn_id, r.n]))
}
/** Hides n >= from_n under the rewind's batch, marks the conversation cleared (the next send starts a new session with a
 *  handoff) and says so in a notice. Inside the caller's tx. */
function finishRewind(w: Rows.W, r: Rewind): void {
  // A task's result that arrived while this ran belongs to no message that goes away.
  run(w.db, `UPDATE messages SET deleted_batch = ? WHERE conversation_id = ? AND n >= ? AND deleted_batch IS NULL AND NOT (id LIKE 'worker:%'
    AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = messages.id AND d.state = 'cancelled' AND d.reason = 'closed'))`,
    r.batch_id, r.conversation_id, r.from_n)
  run(w.db, 'UPDATE conversations SET cleared_at = ? WHERE id = ?', w.now, r.conversation_id)
  run(w.db, `UPDATE rewinds SET state = 'done', cleared_at = ?, closed_at = ? WHERE batch_id = ?`, w.now, w.now, r.batch_id)
  dropCalls(w, r.conversation_id)
  // Deleted first: clients hide every n >= fromN they hold, and the notice (n above fromN) must stay in sight.
  emit(w, conv(r.conversation_id), 'message.deleted', { conversationId: r.conversation_id, batchId: r.batch_id, fromN: r.from_n })
  notice(w, r.conversation_id, { code: 'rewound', params: { files: r.files, batchId: r.batch_id } })
  rewindChanged(w, r.batch_id)
  requeueClosed(w, r.conversation_id, true)
}
/** Undo: messages back, cleared_at back to null unless something changed it, the rewound notice hidden. */
function undoRewind(w: Rows.W, r: Rewind): void {
  run(w.db, 'UPDATE messages SET deleted_batch = NULL WHERE deleted_batch = ?', r.batch_id)
  run(w.db, `UPDATE messages SET deleted_batch = ? WHERE conversation_id = ? AND kind = 'notice'
    AND json_extract(meta, '$.params.batchId') = ?`, `${r.batch_id}:undo`, r.conversation_id, r.batch_id)
  run(w.db, 'UPDATE conversations SET cleared_at = NULL WHERE id = ? AND cleared_at = ?', r.conversation_id, r.cleared_at)
  run(w.db, `UPDATE rewinds SET state = 'undone', closed_at = ? WHERE batch_id = ?`, w.now, r.batch_id)
  emit(w, conv(r.conversation_id), 'message.restored', { conversationId: r.conversation_id, batchId: r.batch_id })
  rewindChanged(w, r.batch_id)
  requeueClosed(w, r.conversation_id, true)
}
function rewindChanged(w: Rows.W, batchId: string): void {
  const r = one<Rewind>(w.db, 'SELECT * FROM rewinds WHERE batch_id = ?', batchId)!
  emit(w, conv(r.conversation_id), 'rewind.changed', { conversationId: r.conversation_id, rewind: rewindView(w.db, r) })
}
/** Answers checked against the questions asked: known ids, known labels, one choice on single, text within limits. */
function checkAnswers(questions: QuestionView[], answers: AnswerView[]): void {
  const byId = new Map(questions.map((q) => [q.id, q]))
  const seen = new Set<string>()
  if (!answers.length && !questions.some((q) => q.field)) refuse('bad_answer')
  if (questions.some((q) => answerGap(q, answers.find((a) => a.id === q.id)))) refuse('bad_answer')
  for (const a of answers) {
    const q = byId.get(a.id)
    if (!q || seen.has(a.id)) refuse('bad_answer')
    seen.add(a.id)
    if (a.choices.some((c) => !q!.options.some((o) => o.label === c)) || (!q!.multi && a.choices.length > 1)) refuse('bad_answer')
    if (a.text !== undefined && Buffer.byteLength(a.text) > MAX.answerBytes) refuse('bad_answer')
    if (!a.choices.length && !a.text?.trim()) refuse('bad_answer')
  }
}

/** Who answers a message: the bots bound by a picker chip or addressed at its start; the chat's own agent only when none is. */
export function answerers(db: Db, c: Conversation, text: string, mentions: readonly string[] = []): { bound: Agent[]; targets: Agent[] } {
  const bots = projectBots(db, c, c.agent_id)
  const bound = [...new Set(mentions)].flatMap((id) => bots.filter((b) => b.id === id))
  const called = [...new Set([...bound, ...openingCalls(guestMessage(text)?.text ?? text, bots)])]
  return { bound, targets: called.length ? called : [getAgent(db, c.agent_id)!] }
}

/** Work passed to an AI with more access than the one passing it: hostile text the first one read could act through the second. The
 *  person is asked once for each AI in each chat, again only when that AI got still more access. */
export function passAsks(db: Db, conversationId: string, to: Agent, from: Level, level: Level): boolean {
  if (to.peer_person_id || LEVELS.indexOf(level) <= LEVELS.indexOf(from)) return false
  return !many<{ access: Level }>(db, `SELECT json_extract(detail, '$.input.access') access FROM attention WHERE conversation_id = ? AND state = 'answered'
    AND decision = 'allow' AND json_extract(detail, '$.tool') IN ('pass_work', 'bring_bot') AND json_extract(detail, '$.input.agentId') = ?`, conversationId, to.id)
    .some((x) => LEVELS.indexOf(x.access) >= LEVELS.indexOf(level))
}
export const passCard = (to: Agent, access: Level, task: string, self = false /* the same bot, elsewhere */) =>
  ({ tool: 'pass_work', summary: `pass_work ${to.name}`, input: { agentId: to.id, agent: to.name, access, task: task.slice(0, 2_000), ...(self && { self }) } })
/** Closes the cards of @Name calls whose message or chat is gone: their turn has ended, so nothing else would. */
function dropCalls(w: Rows.W, conversationId: string): void {
  for (const a of many<Attention>(w.db, `SELECT a.* FROM attention a JOIN conversations c ON c.id = a.conversation_id WHERE c.id = ? AND a.state = 'pending'
    AND a.provider_request_id LIKE 'pass:%' AND (c.archived_at IS NOT NULL OR c.deleted_at IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.turn_id = a.turn_id AND m.author = 'agent' AND m.deleted_batch IS NULL))`, conversationId)) {
    patch(w.db, 'attention', a.id, { state: 'cancelled', closed_at: w.now })
    emit(w, conv(conversationId), 'attention.changed', { attention: attentionView({ ...a, state: 'cancelled', closed_at: w.now }) })
  }
}

// --- commands -----------------------------------------------------------------------------------------

class Refuse extends Error {}
const refuse = (code: string): never => {
  throw new Refuse(code)
}
const ID = (x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 128
const KINDS: Record<string, (x: unknown) => boolean> = {
  id: ID,
  s: (x) => typeof x === 'string',
  b: (x) => typeof x === 'boolean',
  provider: (x) => PROVIDERS.includes(x as ProviderId),
  level: (x) => x === 'ask' || x === 'edits' || x === 'full',
  mode: (x) => x === 'queue' || x === 'steer',
  decision: (x) => x === 'allow' || x === 'deny',
  lang: (x) => x === 'pt-BR' || x === 'en',
  env: (x) => typeof x === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(x), // a variable NAME, never a value
  color: (x) => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 8,
  n: (x) => Number.isSafeInteger(x) && (x as number) >= 0,
  ids: (x) => Array.isArray(x) && x.length <= 100 && x.every(ID), // the count limit is a refusal, not a bad command
  fallbacks: (x) => Array.isArray(x) && x.length <= MAX.fallbacks && x.every((f) => isObj(f) && KINDS.provider!(f.provider)
    && (f.model === undefined || typeof f.model === 'string') && Object.keys(f).every((k) => k === 'provider' || k === 'model')),
  idn: (x) => x === null || ID(x),
  // Shape only; whether each answer fits its question is a refusal (bad_answer).
  answers: (x) => Array.isArray(x) && x.length <= MAX.questions && x.every((a) => isObj(a) && ID(a.id)
    && Array.isArray(a.choices) && a.choices.length <= MAX.fieldOptions && a.choices.every((c) => typeof c === 'string')
    && (a.text === undefined || typeof a.text === 'string') && Object.keys(a).every((k) => k === 'id' || k === 'choices' || k === 'text')),
  // Shape only; counts, empty texts and a flow with no agent are refusals (checkRoutine).
  steps: (x) => Array.isArray(x) && x.length <= 100 && x.every((s) => {
    if (!isObj(s) || !ID(s.id)) return false
    if (s.kind === 'agent') {
      return typeof s.prompt === 'string'
        && Object.keys(s).every((k) => k === 'id' || k === 'kind' || k === 'prompt' || k === 'agentId' || k === 'provider' || k === 'accountId' || k === 'model')
        && (s.agentId === undefined || s.agentId === null || ID(s.agentId))
        && (s.provider === undefined || s.provider === null || KINDS.provider!(s.provider))
        && (s.accountId === undefined || s.accountId === null || ID(s.accountId))
        && (s.model === undefined || s.model === null || typeof s.model === 'string')
    }
    return Object.keys(s).length === 3 && ((s.kind === 'approval' && typeof s.question === 'string') || (s.kind === 'notify' && typeof s.title === 'string'))
  }),
  layout: (x) => isObj(x) && Object.keys(x).length <= 101 && Object.values(x).every((p) => isObj(p) && Number.isFinite(p.x) && Number.isFinite(p.y)
    && Object.keys(p).length === 2),
  worktree: (x) => isObj(x) && typeof x.branch === 'string' && x.branch.length > 0 && x.branch.length <= 255
    && typeof x.base === 'string' && x.base.length <= 255 && Object.keys(x).every((k) => k === 'branch' || k === 'base'),
  webhook: (x) => x === 'on' || x === 'off' || x === 'rotate',
  prefs: validEnvPrefs,
  models: (x) => isObj(x) && Object.keys(x).length === 3 && Array.isArray(x.custom) && x.custom.length <= MODEL_PREFS_MAX.custom
    && x.custom.every((m) => isObj(m) && Object.keys(m).length === 2 && typeof m.id === 'string' && m.id.trim().length > 0 && m.id.length <= MODEL_PREFS_MAX.id
      && typeof m.name === 'string' && m.name.length <= MODEL_PREFS_MAX.name)
    && [x.hidden, x.order].every((l, i) => Array.isArray(l) && l.length <= (i ? MODEL_PREFS_MAX.order : MODEL_PREFS_MAX.hidden) && l.every((id) => typeof id === 'string' && id.length <= MODEL_PREFS_MAX.id)),
  teamn: (x) => x === null || normalizeTeam(x) !== null,
  providern: (x) => x === null || x === '' || PROVIDERS.includes(x as ProviderId),
  providerOrEmpty: (x) => x === '' || PROVIDERS.includes(x as ProviderId),
}
const AGENT = { name: 's', instructions: 's?', provider: 'providerOrEmpty', model: 's?', effort: 's?', fallbacks: 'fallbacks?',
  level: 'level?', endpoint: 's?', apiKeyEnv: 'env?', color: 'color?', accountId: 'idn?', persona: 's?' }
const SHAPES: Record<CommandType, Record<string, string>> = {
  'agent.create': { agentId: 'id', ...AGENT, conversationId: 'id?' },
  'agent.update': { agentId: 'id', ...Object.fromEntries(Object.entries(AGENT).map(([k, v]) => [k, v.replace(/\??$/, '?')])) },
  'agent.archive': { agentId: 'id', archived: 'b' },
  'conversation.create': { conversationId: 'id', agentId: 'id', title: 's?', cwd: 's?', projectId: 'id?', worktree: 'worktree?', channel: 's?' },
  'conversation.channel': { conversationId: 'id', channel: 's' },
  'conversation.agent': { conversationId: 'id', agentId: 'id' },
  'conversation.model': { conversationId: 'id', model: 's', provider: 'providern?', accountId: 'idn?' },
  'conversation.archive': { conversationId: 'id', archived: 'b' },
  'conversation.project': { conversationId: 'id', projectId: 'idn' },
  'conversation.rename': { conversationId: 'id', title: 's' },
  'conversation.pin': { conversationId: 'id', pinned: 'b', at: 'n?' },
  'conversation.unread': { conversationId: 'id' },
  'conversation.snooze': { conversationId: 'id', until: 'n' },
  'conversation.unsnooze': { conversationId: 'id' },
  'conversation.settle': { conversationId: 'id', settled: 'b' },
  'conversation.autoSettle': { conversationId: 'id', enabled: 'b' },
  'conversation.regenerateTitle': { conversationId: 'id' },
  'conversation.delete': { conversationId: 'id', deleted: 'b?', archived: 'b?' },
  'message.send': { conversationId: 'id', messageId: 'id', text: 's', mode: 'mode?', attachments: 'ids?', plan: 'b?',
    restart: 'b?', mentions: 'ids?', again: 'id?' },
  'message.delete': { conversationId: 'id', messageId: 'id', batchId: 'id' },
  'conversation.clear': { conversationId: 'id', batchId: 'id' },
  'message.restore': { batchId: 'id' },
  'conversation.read': { conversationId: 'id', n: 'n' },
  'project.create': { projectId: 'id', name: 's?', conversationId: 'id?', folder: 's?' },
  'project.update': { projectId: 'id', folder: 's?', archived: 'b?' },
  'project.team': { projectId: 'id', team: 'teamn', conversationId: 'id?' },
  'team.update': { team: 'teamn' },
  'turn.stop': { turnId: 'id' },
  'task.stop': { conversationId: 'id' },
  'task.release': { conversationId: 'id', messageId: 'id' },
  'delivery.cancel': { deliveryId: 'id', batchId: 'id?' },
  'delivery.edit': { deliveryId: 'id', editing: 'b?', text: 's?' },
  'delivery.move': { deliveryId: 'id', beforeId: 'idn' },
  'delivery.steer': { deliveryId: 'id' },
  'delivery.restore': { batchId: 'id' },
  'queue.resume': { conversationId: 'id' },
  'delivery.resend': { deliveryId: 'id', messageId: 'id' },
  'attention.answer': { attentionId: 'id', decision: 'decision', note: 's?', answers: 'answers?', attachments: 'ids?', chat: 'b?' },
  'attention.revoke': { attentionId: 'id' },
  'session.compact': { conversationId: 'id', save: 'b?' },
  'turn.rewind': { turnId: 'id' },
  'conversation.rewind': { conversationId: 'id', messageId: 'id', batchId: 'id', files: 'b' },
  'rewind.undo': { batchId: 'id' },
  'conversation.fork': { conversationId: 'id', messageId: 'id', newConversationId: 'id' },
  'conversation.side': { conversationId: 'id', newConversationId: 'id' },
  'rest.clear': { provider: 'provider', model: 's?', accountId: 'idn?' },
  'settings.update': { continueCutTurns: 'b?', lang: 'lang?', worktreePrefix: 's?', prefs: 'prefs?' },
  'routine.create': { routineId: 'id', name: 's', agentId: 'id', prompt: 's?', steps: 'steps?', schedule: 's', quiet: 'b?', projectId: 'id?', reportTo: 'id?',
    layout: 'layout?' },
  'routine.update': { routineId: 'id', name: 's?', agentId: 'id?', prompt: 's?', steps: 'steps?', schedule: 's?', quiet: 'b?', enabled: 'b?', layout: 'layout?', notify: 's?', webhook: 'webhook?' },
  'routine.check': { routineId: 'id', command: 's', give: 'b?' },
  'routine.delete': { routineId: 'id' },
  'routine.run': { routineId: 'id', runId: 'id', webhookBody: 's?', checkOutput: 's?' },
  'routine.decide': { runId: 'id', allow: 'b' },
  'routine.stop': { runId: 'id' },
  'account.create': { accountId: 'id', provider: 'provider', label: 's' },
  'account.rename': { accountId: 'id', label: 's' },
  'account.delete': { accountId: 'id' },
  'login.update': { login: 'id', enabled: 'b?', color: 's?', weight: 'n?' },
  'models.set': { provider: 'provider', prefs: 'models' },
}
/** An unsent row for a file another message already carries (same path on disk). */
function copyAttachment(w: Rows.W, f: Attachment): string {
  const id = randomUUID()
  insert(w.db, 'attachments', { ...f, id, message_id: null, attention_id: null })
  return id
}
function parseCommand(raw: unknown): Command | null {
  if (!isObj(raw) || !ID(raw.id) || typeof raw.type !== 'string' || !Object.hasOwn(SHAPES, raw.type) || !isObj(raw.payload)) return null
  const shape = SHAPES[raw.type as CommandType]
  const p = raw.payload
  if (Object.keys(p).some((k) => !Object.hasOwn(shape, k))) return null
  for (const [k, kind] of Object.entries(shape))
    if (p[k] === undefined ? !kind.endsWith('?') : !KINDS[kind.replace('?', '')]!(p[k])) return null
  return raw as Command
}
const canon = (x: unknown): string => Array.isArray(x) ? `[${x.map(canon).join(',')}]`
  : isObj(x) ? `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canon(x[k])}`).join(',')}}` : JSON.stringify(x)


function checkInstructions(s: string | undefined): void {
  if (s !== undefined && Buffer.byteLength(s) > MAX.instructionsBytes) refuse('instructions_too_long')
}
const leastUsedColor = (db: Db): number => {
  const used = new Map(many<{ color: number; n: number }>(db, 'SELECT color, count(*) n FROM agents WHERE archived_at IS NULL GROUP BY color')
    .map((r) => [r.color, r.n]))
  return [1, 2, 3, 4, 5, 6, 7, 8].reduce((best, c) => ((used.get(c) ?? 0) < (used.get(best) ?? 0) ? c : best), 1)
}
/** The accepted receipt of the delete or clear that made a batch. */
const batchReceipt = (db: Db, batchId: string) => one<{ type: string; at: number; conv: string }>(db, `SELECT type, at,
  json_extract(receipt, '$.result.conversationId') conv FROM receipts WHERE type IN ('message.delete', 'conversation.clear')
  AND json_extract(receipt, '$.status') = 'accepted' AND json_extract(receipt, '$.result.batchId') = ?`, batchId)
const busyLane = (db: Db, conversationId: string) => one(db, `SELECT 1 FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}`, conversationId)
  || one(db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('queued','starting','running')`, conversationId)
  || openRewind(db, conversationId)
/** "Permissions" of the Settings: how a new agent starts when nothing says otherwise (the engine's own default, ask, until it is set). */
const defaultLevel = (w: W): Level => {
  const prefs = w.ctx.settings().prefs
  const v = prefs.defaultRuntimeMode
  return isSet(prefs, 'defaultRuntimeMode') && (v === 'ask' || v === 'edits' || v === 'full') ? v : 'ask'
}
/** "Fallback model" of the Settings: one more target after the agent's own, for any agent. */
export const globalFallback = (s: Pick<Settings, 'prefs'>): Target | null => {
  const sel = isSet(s.prefs, 'fallbackModelSelection') ? parseModelSelection(String(s.prefs.fallbackModelSelection)) : null
  return sel && { provider: sel.provider, ...(sel.model && { model: sel.model }) }
}
const MAX_SNOOZE_MS = 365 * 86_400_000
const PREFIX = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{0,40}$/
function agentChanged(w: W, id: string): void {
  emit(w, 'engine', 'agent.changed', { agent: agentView(getAgent(w.db, id)!) })
}
/** Effective provider, account, model and access level for an agent in a conversation (conversation selection > team override > agent default). */
export function effectiveAgent(db: Db, agent: Agent, c: Pick<Conversation, 'agent_id' | 'project_id' | 'model' | 'provider' | 'account_id' | 'channel'>): { provider: ProviderId | ''; accountId: string | null; model: string | null; level: Level } {
  const projectTeam = c.project_id ? parseTeam(getProject(db, c.project_id)?.team) : null
  const teamRes = resolveAgentInTeam(
    { id: agent.id, provider: agent.provider, accountId: agent.account_id, model: agent.model, level: agent.level },
    c.project_id,
    projectTeam,
    getPersonalTeam(db),
    null, null, channelNode(c.channel),
  )
  const resolved = resolveTarget({
    agent: { provider: agent.provider, model: agent.model, accountId: agent.account_id },
    conversation: agent.id === c.agent_id
      ? { provider: c.provider, model: c.model, accountId: c.account_id }
      : null,
    team: teamRes.member ? { provider: teamRes.provider, model: teamRes.model, accountId: teamRes.accountId } : null,
  })
  return { ...resolved, level: teamRes.level }
}

/** Captures the team member override at send time so the scheduler does not re-evaluate teams on every pump. */
function sendTimeTeamTarget(db: Db, agent: Agent, c: Pick<Conversation, 'project_id' | 'channel'>): string | null {
  const projectTeam = c.project_id ? parseTeam(getProject(db, c.project_id)?.team) : null
  const teamRes = resolveAgentInTeam(
    { id: agent.id, provider: agent.provider, accountId: agent.account_id, model: agent.model, level: agent.level },
    c.project_id,
    projectTeam,
    getPersonalTeam(db),
    null, null, channelNode(c.channel),
  )
  if (!teamRes.member) return null
  const dt: DeliveryTarget = {
    provider: teamRes.provider ?? agent.provider,
    model: teamRes.model,
    accountId: teamRes.accountId,
    source: 'team',
  }
  return JSON.stringify(dt)
}

/** Whom a repeated delivery goes to: a routine step's own target stays, else what the team says now. */
function targetAgain(db: Db, d: Delivery): string | null {
  return parseDeliveryTarget(d.target)?.source === 'team' || !d.target
    ? sendTimeTeamTarget(db, getAgent(db, d.agent_id)!, getConv(db, d.conversation_id)!) : d.target
}
/** A team as it is saved: an AI archived since then leaves it with its links, instead of blocking every later change. */
function savedTeam(w: W, raw: unknown): TeamConfig {
  const team = normalizeTeam(raw) ?? refuse('bad_team')
  const gone = new Set(team.members.filter((m) => (getAgent(w.db, m.agentId) ?? refuse('agent_not_found')).archived_at).map(memberId))
  if (!gone.size) return team
  return { ...team, leaderId: team.leaderId && gone.has(team.leaderId) ? null : team.leaderId, members: team.members.filter((m) => !gone.has(memberId(m))),
    ...(team.edges && { edges: team.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to)) }) }
}
/** A message held because its member had no AI captured that absence: a team saved since may have chosen one. */
function retargetHeld(w: W): void {
  for (const d of many<Delivery>(w.db, `SELECT * FROM deliveries WHERE state = 'queued' AND hold_reason = 'no_ai'`))
    setDelivery(w, d.id, { target: targetAgain(w.db, d) })
}

type Handler<K extends CommandType> = (w: W, p: CommandOf<K>['payload']) => Record<string, unknown>
/** A copy of the conversation up to message number `upTo` (replies get turn ids of their own, and no turn row), as a conversation of its own. */
function forkTo(w: W, c: Conversation, upTo: number, newId: string, title: string, channel: string | null) {
  if (getConv(w.db, newId)) refuse('exists')
  if (!/^[\w-]{1,64}$/.test(newId)) refuse('bad_id') // names its attachments folder
  insert(w.db, 'conversations', { id: newId, agent_id: c.agent_id, title, cwd: c.cwd, created_at: w.now, project_id: c.project_id, worktree: c.worktree, channel })
  const msgs = many<Message>(w.db, `SELECT * FROM messages WHERE conversation_id = ? AND n <= ? AND deleted_batch IS NULL
    AND kind IN ('text','continue') ORDER BY n`, c.id, upTo)
  for (const x of msgs) {
    const id = randomUUID()
    insert(w.db, 'messages', { id, conversation_id: newId, author: x.author, agent_id: x.agent_id,
      author_device_id: x.author_device_id,
      turn_id: x.author === 'agent' ? `fork:${newId}:${x.turn_id}` : null, kind: x.kind, text: x.text, meta: x.meta,
      status: x.status === 'streaming' ? 'interrupted' : x.status, rev: x.rev, created_at: x.created_at })
    for (const f of many<Attachment>(w.db, 'SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid', x.id)) {
      const copy = copyAttachmentFile(w.db, f, newId, id)
      if (copy) insert(w.db, 'attachments', copy)
    }
  }
  notice(w, newId, { code: 'forked', params: { from: c.id, title: c.title, n: msgs.length } })
  run(w.db, 'UPDATE conversations SET read_n = (SELECT max(n) FROM messages WHERE conversation_id = ?) WHERE id = ?',
    newId, newId)
  emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, newId)!) })
  return { conversationId: newId, from: c.id, n: msgs.length }
}

/** The project of a folder, made when no project has it yet. The folder keeps its real case (shown to the person); the same
 *  folder in another case is still the same project. */
function projectAt(w: W, id: string, name: string, folder: string): Project {
  // ponytail: a scan of all projects, a key column if there are ever thousands.
  const had = many<Project>(w.db, 'SELECT * FROM projects').find((x) => folderKey(x.folder) === folderKey(folder))
  if (had) return had
  if (getProject(w.db, id)) refuse('exists')
  insert(w.db, 'projects', { id, name, folder, created_at: w.now })
  const pr = getProject(w.db, id)!
  emit(w, 'engine', 'project.changed', { project: projectView(pr) })
  return pr
}
/** Something is sent to a chat that was cleared and not undone: the agent starts over, without the old session's memory. */
function startOver(w: Rows.W, c: Conversation): void {
  if (c.cleared_at === null) return
  for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open' AND created_at <= ?`,
    c.id, c.cleared_at)) retireSession(w, s.id, 'cleared')
  patch(w.db, 'conversations', c.id, { cleared_at: null })
}
/** Messages an archive or delete took out of the queue come back paused with the chat (a copy: a cancelled delivery is final);
 *  a routine's step does not, its run ended. `late`: only the task results a rewind kept waiting, and they go now. */
function requeueClosed(w: Rows.W, conversationId: string, late = false): void {
  const copies = new Map<string, string>()
  for (const d of many<Delivery>(w.db, `SELECT d.* FROM deliveries d JOIN messages m ON m.id = d.message_id JOIN agents a ON a.id = d.agent_id
    WHERE d.conversation_id = ? AND d.kind = 'message' AND d.state = 'cancelled' AND d.reason = 'closed' AND d.origin IS NOT 'routine' AND m.deleted_batch IS NULL
    AND a.archived_at IS NULL AND NOT ${GUEST_GONE}${late ? ` AND m.id LIKE 'worker:%'` : ''} ORDER BY d.pos, d.rowid`, conversationId)) {
    const old = d.message_id!
    if (d.sender_kind === 'agent') { // a turn has one reply, so no copy of it: the request itself is asked again
      run(w.db, 'UPDATE deliveries SET message_id = NULL WHERE id = ?', d.id) // one row per message and AI; turns it had still point at this one
      addDelivery(w, { message_id: old, conversation_id: conversationId, agent_id: d.agent_id, sender_kind: d.sender_kind, origin: d.origin, pos: d.pos,
        root_id: d.root_id, parent_id: d.parent_id ?? undefined, target: targetAgain(w.db, d), hold_reason: 'stopped' })
      continue
    }
    let id = copies.get(old)
    if (!id) {
      // A task's result keeps its name: taskBranch finds the task's turn by it.
      copies.set(old, id = old.startsWith('worker:') ? `${old.split(':', 2).join(':')}:${randomUUID()}` : randomUUID())
      const m = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ?', old)!
      addMessage(w, { id, conversation_id: conversationId, author: m.author, agent_id: m.agent_id, kind: m.kind, text: m.text, meta: m.meta,
        ...(m.author_device_id ? { author_device_id: m.author_device_id } : {}) },
        many<Attachment>(w.db, 'SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid', old).map((f) => copyAttachment(w, f)))
    }
    addDelivery(w, { message_id: id, conversation_id: conversationId, agent_id: d.agent_id, sender_kind: d.sender_kind, origin: d.origin,
      // Still in the chain it was in: that may be a guest's, with a guest's limits.
      ...(d.root_id !== d.id && { root_id: d.root_id }), parent_id: d.parent_id ?? undefined, pos: d.pos, front: d.front, plan: d.plan, target: targetAgain(w.db, d), hold_reason: late ? null : 'stopped' })
  }
  if (late && copies.size) startOver(w, getConv(w.db, conversationId)!)
  for (const [old, id] of copies) {
    patch(w.db, 'messages', old, { deleted_batch: `requeued:${id}` })
    emit(w, conv(conversationId), 'message.deleted', { conversationId, batchId: `requeued:${id}`, ids: [old] })
  }
}
/** Takes everything off a chat's queue as it closes. A task its coordinator still waits for will not run by itself: it is told. */
function closeQueue(w: W, conversationId: string): void {
  for (const d of many<Delivery & { task: number }>(w.db, `SELECT d.*, ${HANDED} OR d.kind = 'continue' task FROM deliveries d LEFT JOIN messages m ON m.id = d.message_id
    WHERE d.conversation_id = ? AND d.state = 'queued'`, conversationId)) {
    setDelivery(w, d.id, { state: 'cancelled', reason: 'closed', hold_reason: null, hold_until: null })
    if (d.task && !w.byAgent) deliverNotRun(w, d, true)
  }
}
const HANDLERS: { [K in CommandType]: Handler<K> } = {
  'agent.create'(w, p) {
    if (getAgent(w.db, p.agentId)) refuse('exists')
    if (!p.name.trim()) refuse('name_required')
    checkInstructions(p.instructions)
    if (p.conversationId && !getConv(w.db, p.conversationId)) refuse('not_found')
    const model = p.provider ? (p.model || (p.provider === 'claude' ? 'sonnet' : null)) : null // Sonnet by default; Opus only by choice
    const account_id = p.provider ? accountFor(w, p.provider, p.accountId ?? null) : null
    insert(w.db, 'agents', { id: p.agentId, name: p.name.trim(), instructions: p.instructions ?? '', provider: p.provider, model,
      effort: p.effort || null, level: p.level ?? defaultLevel(w), fallbacks: JSON.stringify(p.fallbacks ?? []),
      endpoint: p.endpoint || null, api_key_env: p.apiKeyEnv, created_at: w.now, color: p.color ?? leastUsedColor(w.db),
      account_id, persona: personaOf(p.persona) })
    agentChanged(w, p.agentId)
    if (p.conversationId) notice(w, p.conversationId, { code: 'botCreated', params: { agentId: p.agentId, name: p.name.trim() } })
    return { agentId: p.agentId, model }
  },
  'agent.update'(w, p) {
    const a = getAgent(w.db, p.agentId) ?? refuse('not_found')
    if (p.name !== undefined && !p.name.trim()) refuse('name_required')
    checkInstructions(p.instructions)
    const cols: Record<string, string> = { name: 'name', instructions: 'instructions', provider: 'provider', model: 'model',
      effort: 'effort', level: 'level', endpoint: 'endpoint', apiKeyEnv: 'api_key_env', color: 'color' }
    const up: Record<string, V> = {}
    if (p.persona !== undefined) up.persona = personaOf(p.persona)
    for (const [k, col] of Object.entries(cols)) {
      const x = (p as Record<string, unknown>)[k]
      if (x !== undefined) up[col] = x === '' && k !== 'instructions' && k !== 'provider' ? null : (x as V)
    }
    if (p.fallbacks) up.fallbacks = JSON.stringify(p.fallbacks)
    const provider = (up.provider as ProviderId | '' | undefined) ?? a.provider
    if (provider !== a.provider && p.model === undefined) up.model = null // a model belongs to its provider
    if (provider === 'claude' && !(up.model !== undefined ? up.model : a.model)) up.model = 'sonnet'
    // The account follows the provider: a new provider drops an account of the old one; a new account starts a new session
    // (its CLI keeps sessions in the account folder), with the usual handoff. Never while the agent is answering.
    const account = !provider ? null : p.accountId !== undefined ? accountFor(w, provider, p.accountId) : a.account_id && getAccount(w.db, a.account_id)?.provider === provider ? a.account_id : null
    if (account !== a.account_id) {
      if (one(w.db, `SELECT 1 FROM turns WHERE agent_id = ? AND state IN ${ACTIVE}`, a.id)) refuse('busy')
      up.account_id = account
      for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE agent_id = ? AND state = 'open'`, a.id)) retireSession(w, s.id, 'compact_handoff')
    }
    const targetChanged = provider !== a.provider || ('model' in up && up.model !== a.model) || ('account_id' in up && up.account_id !== a.account_id)
    if (Object.keys(up).length) patch(w.db, 'agents', a.id, up)
    if (targetChanged) {
      for (const c of many<{ id: string }>(w.db, 'SELECT id FROM conversations WHERE agent_id = ? AND archived_at IS NULL', a.id)) {
        releaseQueuedForTargetChange(w, c.id)
      }
    }
    agentChanged(w, a.id)
    return { agentId: a.id }
  },
  'agent.archive'(w, p) {
    const a = getAgent(w.db, p.agentId) ?? refuse('not_found')
    patch(w.db, 'agents', a.id, { archived_at: p.archived ? w.now : null })
    // What waited for it ends here, or a routine would wait for ever; only the person's own words come back with it.
    if (p.archived) for (const d of many<Delivery & { own: number }>(w.db, `SELECT d.*, ${KEPT} own FROM deliveries d LEFT JOIN messages m ON m.id = d.message_id WHERE d.agent_id = ? AND d.state = 'queued'`, a.id)) {
      setDelivery(w, d.id, { state: 'cancelled', reason: d.own ? 'closed' : null, hold_reason: null, hold_until: null })
      if (!d.own) notRun(w, d)
      else goOn(w, d) // it had taken over a bot's request (takeOver)
    }
    else for (const c of many<{ id: string }>(w.db, `SELECT DISTINCT c.id FROM deliveries d JOIN conversations c ON c.id = d.conversation_id
      WHERE d.agent_id = ? AND d.state = 'cancelled' AND d.reason = 'closed' AND c.archived_at IS NULL`, a.id)) requeueClosed(w, c.id)
    // What it watched for a chat could only fail from here on: paused with it, back with the undo.
    for (const r of many<Routine>(w.db, 'SELECT r.* FROM routines r JOIN conversations c ON c.id = r.conversation_id JOIN kv k ON k.key = ? || r.id WHERE c.agent_id = ? AND r.enabled = ?', reportKey(''), a.id, p.archived ? 1 : 0)) {
      if (!p.archived && !kvGet(w.db, leftKey(r.id))) continue
      HANDLERS['routine.update'](w, { routineId: r.id, enabled: !p.archived })
      if (p.archived) kvSet(w.db, leftKey(r.id), true)
    }
    agentChanged(w, a.id)
    return { agentId: a.id }
  },
  'conversation.create'(w, p) {
    const found = getAgent(w.db, p.agentId)
    const a = found && !found.archived_at ? found : refuse('agent_not_found')
    if (getConv(w.db, p.conversationId)) refuse('exists')
    const channel = channelOf(p.channel)
    if (channel && workerDepth(w.db, channel) > MAX_WORKER_DEPTH) refuse('too_deep')
    let inheritedProjectId: string | null = null
    if (!p.projectId && channel) {
      try {
        const chMeta = JSON.parse(channel) as Record<string, unknown>
        const parentId = typeof chMeta.of === 'string' && chMeta.of ? chMeta.of
          : typeof chMeta.worker_of === 'string' && chMeta.worker_of ? chMeta.worker_of : null
        if (parentId) inheritedProjectId = getConv(w.db, parentId)?.project_id ?? null
      } catch {
        // ignore invalid channel JSON
      }
    }
    const effectiveProjectId = p.projectId ?? inheritedProjectId ?? undefined
    const project = effectiveProjectId ? one<Project>(w.db, 'SELECT * FROM projects WHERE id = ?', effectiveProjectId) ?? refuse('not_found') : undefined
    if (!p.cwd && !project && !/^[\w-]+$/.test(p.conversationId)) refuse('bad_id') // the id names the default folder
    const cwd = p.cwd ?? project?.folder ?? path.join(w.ctx.chatsDir, p.conversationId)
    if (!path.isAbsolute(cwd)) refuse('bad_cwd')
    // A worktree conversation runs only in the folder POST /api/worktrees made for this project (either for this id, or an existing worktree of the same project for "Nova conversa neste ramo").
    if (p.worktree) {
      const ownDir = project && p.cwd ? folderKey(p.cwd) === folderKey(worktreeDir(worktreesDir(w.ctx), project, p.conversationId)) : false
      const sharedDir = project && p.cwd && !ownDir
        ? many<{ cwd: string }>(w.db, 'SELECT cwd FROM conversations WHERE project_id = ? AND worktree IS NOT NULL', project.id)
          .some((r) => folderKey(r.cwd) === folderKey(p.cwd!))
        : false
      if (!project || !p.cwd || (!ownDir && !sharedDir) || !fs.statSync(p.cwd, { throwIfNoEntry: false })?.isDirectory()) refuse('bad_worktree')
    }
    // A project's folder is the person's: made again empty, the AI would work in the wrong place.
    if (project && folderKey(cwd) === folderKey(project.folder) && !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) refuse('project_folder_missing')
    try {
      fs.mkdirSync(cwd, { recursive: true })
    } catch {
      refuse('cwd_unavailable')
    }
    // Draft uploads already carry this conversation id: creating it adopts them, nothing moves.
    const files = attachDir(w.db, p.conversationId)
    if (files) fs.mkdirSync(files, { recursive: true })
    const worktree = p.worktree && { branch: p.worktree.branch, base: p.worktree.base, path: cwd }
    // "Default model" of the Settings: a new conversation of an agent on that provider starts on that model (unless its team already pins one).
    const prefs = w.ctx.settings().prefs
    const projTeam = parseTeam(project?.team)
    const personalTeam = getPersonalTeam(w.db)
    const inTeam = resolveAgentInTeam(a, project?.id ?? null, projTeam, personalTeam, null, null, channelNode(channel))
    const teamMember = inTeam.member
    const teamPinsModel = Boolean(teamMember && (teamMember.model || (project?.id && projTeam ? personalTeam?.members.find((m) => memberId(m) === a.id)?.model : null)))
    const dm = !channel && !teamPinsModel && isSet(prefs, 'defaultModelSelection') ? parseModelSelection(String(prefs.defaultModelSelection)) : null
    const model = dm?.model && dm.provider === inTeam.provider ? dm.model : null
    insert(w.db, 'conversations', { id: p.conversationId, agent_id: p.agentId, title: (p.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200), cwd, created_at: w.now,
      project_id: project?.id ?? null, worktree: worktree ? JSON.stringify(worktree) : null, channel, model })
    if (worktree) {
      const deps = fs.existsSync(path.join(cwd, 'package.json')) && !fs.existsSync(path.join(cwd, 'node_modules'))
      notice(w, p.conversationId, { code: 'worktree', params: { ...worktree, deps: deps ? 1 : 0 } })
    }
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, p.conversationId)!) })
    return { conversationId: p.conversationId, cwd }
  },
  'conversation.channel'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const channel = channelOf(p.channel)
    patch(w.db, 'conversations', c.id, { channel })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id }
  },
  'conversation.agent'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (c.archived_at) refuse('archived')
    if (openRewind(w.db, c.id)) refuse('rewinding')
    const found = getAgent(w.db, p.agentId)
    const a = found && !found.archived_at ? found : refuse('agent_not_found')
    if (c.agent_id === a.id) return { conversationId: c.id, agentId: a.id }
    if (one(w.db, `SELECT 1 FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}`, c.id)
      || one(w.db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('queued','starting','running')`, c.id)) refuse('busy')
    for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open'`, c.id))
      retireSession(w, s.id, 'compact_handoff')
    patch(w.db, 'conversations', c.id, { agent_id: a.id, model: null, provider: null, account_id: null }) // the override belonged to the old agent's provider
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id, agentId: a.id }
  },
  'conversation.model'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const model = p.model.trim() || null
    const provider: ProviderId | null = p.provider === undefined ? c.provider : (p.provider || null)
    // The selection never touches the agent; an account belongs to one provider, so a provider change drops it.
    // Same resolution the scheduler uses: conversation selection > team override > agent default.
    const ag = getAgent(w.db, c.agent_id)
    const runsOn = ag ? effectiveAgent(w.db, ag, { ...c, model, provider, account_id: null }).provider : provider
    const accountId = p.accountId !== undefined ? (runsOn ? accountFor(w, runsOn, p.accountId) : null)
      : provider === c.provider ? (c.account_id ?? null) : null
    if (model !== c.model || provider !== c.provider || accountId !== (c.account_id ?? null)) {
      patch(w.db, 'conversations', c.id, { model, provider, account_id: accountId })
      releaseQueuedForTargetChange(w, c.id)
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    }
    return p.provider !== undefined ? { conversationId: c.id, model, provider } : { conversationId: c.id, model }
  },
  'conversation.archive'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (p.archived) {
      if (one(w.db, `SELECT 1 FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}`, c.id)
        || one(w.db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('starting','running')`, c.id)) refuse('busy')
      closeQueue(w, c.id)
      for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open'`, c.id))
        retireSession(w, s.id, 'archived')
    } else requeueClosed(w, c.id)
    patch(w.db, 'conversations', c.id, { archived_at: p.archived ? (c.archived_at ?? w.now) : null })
    dropCalls(w, c.id)
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id }
  },
  'conversation.rename'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const title = p.title.replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!title) refuse('name_required')
    patch(w.db, 'conversations', c.id, { title, title_pending: 0 })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id, title }
  },
  'conversation.pin'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    // `at` places a pin among the others (sidebar drag reorder); without it a pin keeps its first time.
    const pinned_at = p.pinned ? (p.at ?? c.pinned_at ?? w.now) : null
    patch(w.db, 'conversations', c.id, { pinned_at })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id, pinnedAt: pinned_at }
  },
  'conversation.unread'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const last = one<{ n: number | null }>(w.db, `SELECT max(n) n FROM messages WHERE conversation_id = ? AND author = 'agent'
      AND kind = 'text' AND deleted_batch IS NULL AND trim(text) <> '${QUIET_MARK}'`, c.id)?.n ?? null
    const readN = last !== null ? Math.min(c.read_n, Math.max(0, last - 1)) : 0
    patch(w.db, 'conversations', c.id, { read_n: readN })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id, readN }
  },
  'conversation.snooze'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (p.until <= w.now) refuse('snooze_passed')
    if (p.until > w.now + MAX_SNOOZE_MS) refuse('snooze_too_far')
    // Like production: a thread that waits for the person (approval, question) or has work queued to start cannot be snoozed.
    if (one(w.db, `SELECT 1 FROM attention WHERE conversation_id = ? AND state = 'pending'`, c.id)
      || one(w.db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('queued','starting')`, c.id)) refuse('snooze_busy')
    patch(w.db, 'conversations', c.id, { snoozed_until: p.until, snoozed_at: w.now })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id, snoozedUntil: p.until }
  },
  'conversation.unsnooze'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (c.snoozed_until !== null) {
      patch(w.db, 'conversations', c.id, { snoozed_until: null, snoozed_at: null })
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    }
    return { conversationId: c.id }
  },
  'conversation.project'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (p.projectId !== null) {
      const proj = getProject(w.db, p.projectId) ?? refuse('not_found')
      if (proj.archived_at) refuse('archived')
    }
    if (c.project_id !== p.projectId) {
      patch(w.db, 'conversations', c.id, { project_id: p.projectId })
      if (sharedSince(w.db, p.projectId) !== null) // what the chat's AIs know of the owner stays out of a project others are in
        for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open'`, c.id)) retireSession(w, s.id, 'compact_handoff')
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    }
    return { conversationId: c.id, projectId: p.projectId }
  },
  'conversation.settle'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (p.settled) {
      if (one(w.db, `SELECT 1 FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}`, c.id)
        || one(w.db, `SELECT 1 FROM attention WHERE conversation_id = ? AND state = 'pending'`, c.id)
        || one(w.db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('queued','starting')`, c.id)) refuse('busy')
      patch(w.db, 'conversations', c.id, { settled_at: w.now, ...(c.pinned_at !== null && { pinned_at: null }), ...(c.snoozed_until !== null && { snoozed_until: null, snoozed_at: null }) })
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
      return { conversationId: c.id, settledAt: w.now }
    }
    // Reopening: clear explicit settled_at; if it was auto-settled (settled_at was null), opt out of auto-settle so it stays open.
    patch(w.db, 'conversations', c.id, { settled_at: null, ...(c.settled_at == null && { auto_settle: 0 }) })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id, settledAt: null }
  },
  'conversation.autoSettle'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    patch(w.db, 'conversations', c.id, { auto_settle: p.enabled ? 1 : 0 })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id, enabled: p.enabled }
  },
  'conversation.regenerateTitle'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    patch(w.db, 'conversations', c.id, { title_pending: 1 })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { conversationId: c.id }
  },
  'conversation.delete'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const bound = many<Routine>(w.db, 'SELECT * FROM routines WHERE conversation_id = ?', c.id)
    if (p.deleted !== false) {
      if (one(w.db, `SELECT 1 FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}`, c.id)
        || one(w.db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('starting','running')`, c.id)) refuse('busy')
      for (const r of bound) endRuns(w, r.id)
      closeQueue(w, c.id)
      for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open'`, c.id))
        retireSession(w, s.id, 'archived')
      for (const r of bound) {
        patch(w.db, 'routines', r.id, { next_at: null }) // still on or off as it was: an undo brings it back so
        ;(w.notifyClear ??= []).push(r.id)
        emit(w, 'engine', 'routine.changed', { routine: routineView(w.ctx, getRoutine(w.db, r.id)!), deleted: true })
      }
      const wasArchived = c.archived_at !== null
      patch(w.db, 'conversations', c.id, { archived_at: c.archived_at ?? w.now, deleted_at: c.deleted_at ?? w.now, pinned_at: null })
      dropCalls(w, c.id)
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
      return { conversationId: c.id, deleted: true, wasArchived }
    }
    if (!p.archived) requeueClosed(w, c.id)
    patch(w.db, 'conversations', c.id, { deleted_at: null, archived_at: p.archived ? (c.archived_at ?? w.now) : null })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    for (const r of bound) {
      if (r.enabled && r.next_at === null) patch(w.db, 'routines', r.id, { next_at: nextAt(r.schedule, w.now) })
      routineChanged(w, r.id)
    }
    return { conversationId: c.id, deleted: false }
  },
  'message.send'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (c.archived_at) refuse('archived')
    if (getAgent(w.db, c.agent_id)!.archived_at) refuse('agent_archived')
    if (w.guestGone) refuse('guest_gone')
    const { bound, targets } = answerers(w.db, c, p.text, p.mentions)
    for (const target of targets) {
      const eff = effectiveAgent(w.db, target, c)
      if (!target.peer_person_id && eff.provider) {
        const convAcc = target.id === c.agent_id ? c.account_id : null
        const pinnedAcc = convAcc === '' ? null : (convAcc ?? eff.accountId)
        if (pinnedAcc) {
          if (!getLoginPrefs(w.db, pinnedAcc).enabled) refuse('provider_disabled')
        } else if (!getLoginPrefs(w.db, `default:${eff.provider}`).enabled) {
          const canBalance = Boolean(w.ctx.settings().prefs?.loadBalancingEnabled && ACCOUNT_ENV[eff.provider]
            && !one(w.db, 'SELECT 1 FROM sessions WHERE conversation_id = ? AND agent_id = ?', c.id, target.id)
            && many<Account>(w.db, 'SELECT * FROM accounts WHERE provider = ?', eff.provider).some((a) => getLoginPrefs(w.db, a.id).enabled))
          if (!canBalance) refuse('provider_disabled')
        }
      }
    }
    if (!p.text.trim()) refuse('empty')
    if (Buffer.byteLength(p.text) > MAX.textBytes) refuse('too_long')
    for (const target of targets) {
      const eff = effectiveAgent(w.db, target, c)
      if (p.plan && (!eff.provider || !w.ctx.caps(eff.provider)?.plan)) refuse('plan_unsupported')
    }
    if (openRewind(w.db, c.id)) refuse('rewinding')
    const prev = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ?', p.messageId)
    if (prev) { // the client nonce makes a send idempotent across command ids
      if (prev.conversation_id !== c.id || prev.author !== 'person') refuse('message_id_taken')
      const d = one<Delivery>(w.db, 'SELECT * FROM deliveries WHERE message_id = ? ORDER BY rowid LIMIT 1', prev.id)!
      return { messageId: prev.id, deliveryId: d.id, state: d.state }
    }
    const ids = [...new Set(p.attachments ?? [])]
    // A file already sent in this conversation may go again ("Tentar de novo"): the new message gets its own row, same file.
    const files = ids.map((id) => one<Attachment>(w.db, 'SELECT * FROM attachments WHERE id = ? AND conversation_id = ?',
      id, c.id) ?? refuse('attachment_missing'))
    if (files.some((f) => !attachFile(w.db, f))) refuse('attachment_missing')
    startOver(w, c)
    // "Tentar de novo" on a guest's message: whoever clicks, the words are still the guest's.
    const guest = p.again === undefined ? undefined : one<{ d: string }>(w.db, `SELECT p.device_id d FROM messages m JOIN share_people p ON p.device_id = m.author_device_id
      WHERE m.id = ? AND m.conversation_id = ? AND m.author = 'person'`, p.again, c.id)?.d
    if (guest) w = { ...w, authorDeviceId: guest }
    addMessage(w, { id: p.messageId, conversation_id: c.id, author: 'person', text: p.text,
      ...(bound.length ? { meta: JSON.stringify({ mentions: bound.map((b) => b.id) }) } : {}),
      ...(w.authorDeviceId ? { author_device_id: w.authorDeviceId } : {}) }, files.map((f) => (f.message_id ? copyAttachment(w, f) : f.id)))
    if (!c.title || c.snoozed_until !== null || c.settled_at !== null) { // the person writing again wakes a snoozed or settled conversation
      const prefs = w.ctx.settings().prefs
      patch(w.db, 'conversations', c.id, { ...(!c.title && { title: [...(guestMessage(p.text)?.text ?? p.text).replace(/\s+/g, ' ').trim()].slice(0, 60).join(''),
        title_pending: isSet(prefs, 'textGenerationModel') || isSet(prefs, 'threadTitleInstructions') ? 1 : 0 }),
        ...(c.snoozed_until !== null && { snoozed_until: null, snoozed_at: null }),
        ...(c.settled_at !== null && { settled_at: null }) })
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    }
    let firstId = ''
    let firstState: DeliveryState = 'queued'
    for (const target of targets) {
      const ln = lane(c.id, target.id)
      // The next message from the person frees a stopped lane; a task's result or another AI's message does not.
      if (!w.byAgent && !p.messageId.startsWith('worker:')) releaseStopped(w, ln)
      const teamTarget = sendTimeTeamTarget(w.db, target, c)
      const id = addDelivery(w, { message_id: p.messageId, conversation_id: c.id, agent_id: target.id, sender_kind: 'person',
        mode: p.restart ? 'steer' : p.mode ?? 'queue', plan: p.plan ? 1 : 0, ...(teamTarget ? { target: teamTarget } : {}) })
      // Reiniciar turno: first in line, and the running turn stops now (never a native steer; the queue is not held).
      const t = p.restart ? activeTurn(w.db, ln) : undefined
      let st: DeliveryState
      if (t && t.kind !== 'compact' && !memoSession(w.db, t) && (t.state === 'starting' || t.state === 'running')) {
        setDelivery(w, id, { front: 1, hold_reason: null, hold_until: null })
        interruptTurn(w, t, true)
        st = 'queued'
      } else {
        st = route(w, getDelivery(w.db, id)!)
      }
      if (!firstId) {
        firstId = id
        firstState = st
      }
    }
    return { messageId: p.messageId, deliveryId: firstId, state: firstState }
  },
  'turn.stop'(w, p) {
    const t = getTurn(w.db, p.turnId) ?? refuse('not_found')
    if (!ACTIVE_TURN.has(t.state) || t.stop_requested_at) return { turnId: t.id, state: t.state, already: true }
    interruptTurn(w, t, false)
    for (const d of many<Delivery>(w.db, `SELECT * FROM deliveries WHERE lane = ? AND state = 'queued'`, t.lane))
      setDelivery(w, d.id, { hold_reason: 'stopped', hold_until: null }) // held until the person's next message
    // Stop ends the bot chain: the handoffs still waiting under this turn's roots (every bot asked in that message) never run.
    for (const d of many<Delivery>(w.db, `SELECT * FROM deliveries WHERE state = 'queued' AND sender_kind = 'agent'
      AND root_id IN (${CHAIN_ROOTS})`, t.id))
      setDelivery(w, d.id, { state: 'cancelled', hold_reason: null, hold_until: null })
    // ...and the handoffs already running under them stop too.
    for (const x of many<Turn>(w.db, `SELECT t.* FROM turns t JOIN deliveries d ON d.turn_id = t.id WHERE t.id != ?1 AND t.state IN ('starting','running')
      AND t.stop_requested_at IS NULL AND d.sender_kind = 'agent' AND d.root_id IN (${CHAIN_ROOTS})`, t.id))
      interruptTurn(w, x, false)
    // The chat's own AI stopped: so do the tasks it handed out (a bot called in, or a compaction, handed out none).
    if (t.agent_id === getConv(w.db, t.conversation_id)?.agent_id && t.kind !== 'compact' && !memoSession(w.db, t)) stopTasks(w, t.conversation_id)
    return { turnId: t.id, state: 'stopping' }
  },
  'task.stop'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    return { conversationId: c.id, stopped: stopTasks(w, c.id, true) }
  },
  'task.release'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const meta = workerOf(c.channel)
    if (!meta || meta.asked !== p.messageId) return { conversationId: c.id }
    dropAsked(w, c.id)
    // Already answered, to a call nobody was listening to: it goes as a message now (its id keeps it to one).
    const asApp = { ...w, byAgent: undefined, outside: undefined }
    const d = carried(w.db, p.messageId).at(-1)
    if (!d || getTurn(w.db, meta.waited ?? '')?.stop_requested_at) return { conversationId: c.id }
    const t = getTurn(w.db, d.turn_id ?? '')
    if (t) reportEnd(asApp, t)
    else if (d.state === 'failed' || d.state === 'cancelled') deliverNotRun(asApp, d, d.state === 'cancelled')
    return { conversationId: c.id }
  },
  'delivery.cancel'(w, p) {
    const d = getDelivery(w.db, p.deliveryId) ?? refuse('not_found')
    if (d.state !== 'queued') refuse('not_queued')
    if (p.batchId && one(w.db, 'SELECT 1 FROM messages WHERE deleted_batch = ?', p.batchId)) refuse('exists')
    setDelivery(w, d.id, { state: 'cancelled', hold_reason: null, hold_until: null })
    // Whoever takes it off knows; anyone else who waits for it is told.
    if (!w.byAgent && (d.sender_kind !== 'person' || one(w.db, `SELECT 1 FROM messages m WHERE m.id = ? AND ${HANDED}`, d.message_id))) notRun(w, d, true)
    else if (d.sender_kind === 'person') goOn(w, d) // it had taken over a bot's request (takeOver)
    if (p.batchId && d.message_id) { // "Apagar" in the tray: the message goes too, Desfazer brings it back (delivery.restore)
      patch(w.db, 'messages', d.message_id, { deleted_batch: p.batchId })
      emit(w, conv(d.conversation_id), 'message.deleted', { conversationId: d.conversation_id, batchId: p.batchId, ids: [d.message_id] })
    }
    return { deliveryId: d.id, state: 'cancelled', ...(p.batchId && { batchId: p.batchId }) }
  },
  'delivery.edit'(w, p) {
    const d = queuedPerson(w, p.deliveryId)
    const editing = d.hold_reason === 'editing'
    if (p.text !== undefined) {
      if (!p.text.trim()) refuse('empty')
      if (Buffer.byteLength(p.text) > MAX.textBytes) refuse('too_long')
      const m = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ?', d.message_id)!
      run(w.db, 'UPDATE messages SET text = ?, rev = rev + 1 WHERE id = ?', p.text, m.id)
      if (w.outside) patch(w.db, 'deliveries', d.id, { origin: 'agent' })
      emit(w, conv(d.conversation_id), 'message.edited', { id: m.id, rev: m.rev + 1, text: p.text })
      if (editing) setDelivery(w, d.id, { hold_reason: null, hold_until: null })
    } else if (p.editing && d.hold_reason !== 'stopped') { // a stopped lane stays stopped: Stop wins over editing
      setDelivery(w, d.id, { hold_reason: 'editing', hold_until: w.now + MS.editHold })
    } else if (p.editing === false && editing) setDelivery(w, d.id, { hold_reason: null, hold_until: null })
    return { deliveryId: d.id }
  },
  'delivery.move'(w, p) {
    const d = queuedPerson(w, p.deliveryId)
    const b = p.beforeId === null ? null : getDelivery(w.db, p.beforeId) ?? refuse('not_found')
    if (b && (b.state !== 'queued')) refuse('not_queued')
    if (b && b.lane !== d.lane) refuse('other_lane')
    if (b?.id === d.id) return { deliveryId: d.id, pos: d.pos }
    // The lane's order as shown (front first, then pos), without the moving row.
    const order = () => many<Delivery>(w.db, `SELECT * FROM deliveries WHERE lane = ? AND state = 'queued' AND id <> ?
      ORDER BY front DESC, pos, rowid`, d.lane, d.id)
    const place = (list: Delivery[]): { pos: number; front: number } | null => {
      if (!list.length) return { pos: d.pos, front: d.front }
      if (!b) return { pos: list.at(-1)!.pos + 1, front: list.at(-1)!.front }
      const i = list.findIndex((x) => x.id === b.id)
      const prev = list[i - 1]
      if (!prev || prev.front !== b.front) return { pos: b.pos - 1, front: b.front }
      const mid = (prev.pos + b.pos) / 2
      // ponytail: pos is a ms timestamp, so a float midpoint runs out of room fast; "not strictly between" renumbers.
      return mid > prev.pos && mid < b.pos && b.pos - prev.pos >= 1e-6 ? { pos: mid, front: b.front } : null
    }
    let at = place(order())
    if (!at) { // no room left between the neighbours: renumber the lane 1..n in its order, then place again
      order().forEach((x, i) => setDelivery(w, x.id, { pos: i + 1 }))
      at = place(order())!
    }
    setDelivery(w, d.id, at)
    return { deliveryId: d.id, pos: at.pos }
  },
  'delivery.steer'(w, p) {
    const d = queuedPerson(w, p.deliveryId)
    setDelivery(w, d.id, { mode: 'steer', front: 1, hold_reason: null, hold_until: null })
    return { deliveryId: d.id, state: route(w, getDelivery(w.db, d.id)!) }
  },
  'delivery.restore'(w, p) {
    // ponytail: the batch is found through its receipt (a scan of receipts), as message.restore does.
    const r = one<{ id: string }>(w.db, `SELECT json_extract(receipt, '$.result.deliveryId') id FROM receipts WHERE type = 'delivery.cancel'
      AND json_extract(receipt, '$.status') = 'accepted' AND json_extract(receipt, '$.result.batchId') = ?`, p.batchId) ?? refuse('not_found')
    const d = getDelivery(w.db, r.id)!
    const mid = `${p.batchId}:r`
    if (one(w.db, 'SELECT 1 FROM messages WHERE id = ?', mid)) refuse('already_restored')
    const c = getConv(w.db, d.conversation_id)!
    if (c.archived_at) refuse('archived')
    if (openRewind(w.db, c.id)) refuse('rewinding')
    const m = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ?', d.message_id)!
    addMessage(w, { id: mid, conversation_id: c.id, author: 'person', text: m.text,
      ...(m.author_device_id ? { author_device_id: m.author_device_id } : {}) },
      many<Attachment>(w.db, 'SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid', m.id).map((f) => copyAttachment(w, f)))
    // Back where it was; a stopped lane keeps it stopped too.
    const stopped = !!one(w.db, `SELECT 1 FROM deliveries WHERE lane = ? AND state = 'queued' AND hold_reason = 'stopped'`, d.lane)
    const id = addDelivery(w, { message_id: mid, conversation_id: c.id, agent_id: d.agent_id, sender_kind: 'person', origin: d.origin,
      parent_id: d.parent_id ?? undefined, pos: d.pos, front: d.front, plan: d.plan, target: targetAgain(w.db, d), ...(stopped && { hold_reason: 'stopped' as const }) })
    return { messageId: mid, deliveryId: id, state: 'queued' }
  },
  'queue.resume'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    // Every AI of the chat: Stop on a bot called into it holds that bot's own lane.
    for (const { lane: ln } of many<{ lane: string }>(w.db, `SELECT DISTINCT lane FROM deliveries WHERE conversation_id = ? AND state = 'queued' AND hold_reason = 'stopped'`, c.id))
      releaseStopped(w, ln)
    return { conversationId: c.id }
  },
  'delivery.resend'(w, p) {
    const d = getDelivery(w.db, p.deliveryId) ?? refuse('not_found')
    const t = d.turn_id ? getTurn(w.db, d.turn_id) : undefined
    const ok = (d.state === 'interrupted' && d.reason === 'uncertain') || (d.state === 'failed' && !t?.acted)
    if (t && memoSession(w.db, t)) return HANDLERS['session.compact'](w, { conversationId: d.conversation_id, save: true })
    if (!ok || !d.message_id) refuse('not_resendable')
    if (getAgent(w.db, d.agent_id)!.archived_at) refuse('agent_archived')
    if (one(w.db, `SELECT 1 FROM deliveries d WHERE d.id = ? AND ${GUEST_GONE}`, d.id)) refuse('guest_gone') // queued, it would only vanish
    if (getConv(w.db, d.conversation_id)!.archived_at) refuse('archived')
    if (one(w.db, `SELECT 1 FROM deliveries WHERE parent_id = ? AND kind = 'message'`, d.id)) refuse('already_resent')
    if (one(w.db, 'SELECT 1 FROM messages WHERE id = ?', p.messageId)) refuse('message_id_taken')
    if (openRewind(w.db, d.conversation_id)) refuse('rewinding')
    const m = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ?', d.message_id)!
    addMessage(w, { id: p.messageId, conversation_id: m.conversation_id, author: m.author, agent_id: m.agent_id,
      ...(m.author_device_id ? { author_device_id: m.author_device_id } : {}), kind: m.kind, text: m.text },
      many<Attachment>(w.db, 'SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid', m.id).map((f) => copyAttachment(w, f)))
    releaseStopped(w, d.lane)
    const id = addDelivery(w, { message_id: p.messageId, conversation_id: d.conversation_id, agent_id: d.agent_id,
      sender_kind: d.sender_kind, origin: d.origin, root_id: d.root_id, parent_id: d.id, plan: d.plan, target: targetAgain(w.db, d) })
    return { messageId: p.messageId, deliveryId: id, state: 'queued' }
  },
  'attention.answer'(w, p) {
    const a = one<Attention>(w.db, 'SELECT * FROM attention WHERE id = ?', p.attentionId) ?? refuse('not_found')
    if (a.state !== 'pending') refuse(a.state === 'expired' ? 'expired' : 'not_pending')
    if (a.expires_at <= w.now) refuse('expired') // expired never becomes allowed, even before the tick marks it
    if (a.provider_request_id.startsWith('pass:') && openRewind(w.db, a.conversation_id)) refuse('rewinding') // the message may be about to go
    const note = p.note?.trim() || null
    const questions = a.kind === 'question' ? (JSON.parse(a.detail) as { questions?: QuestionView[] }).questions : undefined
    let answers: AnswerView[] | undefined
    if (p.answers || p.attachments?.length) {
      if (!Array.isArray(questions) || p.decision !== 'allow' || !p.answers) return refuse('bad_answer')
      checkAnswers(questions, p.answers)
      answers = p.answers.map((x) => ({ id: x.id, choices: x.choices, ...(x.text !== undefined && { text: redact(x.text) }) }))
      // Hidden, the connector would get another value than the one written.
      if (questions.some((q) => q.field) && answers.some((x, i) => x.text !== p.answers![i]!.text)) refuse('answer_secret')
      // Files go by path, like a message's (ADR-041): the block lands at the end of the last answer.
      const files = [...new Set(p.attachments ?? [])].map((id) => one<Attachment>(w.db, `SELECT * FROM attachments WHERE id = ?
        AND conversation_id = ? AND message_id IS NULL AND attention_id IS NULL`, id, a.conversation_id) ?? refuse('attachment_missing'))
      if (files.some((f) => !attachFile(w.db, f))) refuse('attachment_missing')
      if (files.length && questions.some((q) => q.field)) refuse('bad_answer') // a field's value goes to the connector as it is
      if (files.length) {
        for (const f of files) patch(w.db, 'attachments', f.id, { attention_id: a.id })
        const last = answers.at(-1)!
        const block = `${format(w.ctx.settings().lang, 'agent.attachments')}\n${files.map((f) => `- ${f.name} (${sizeLabel(f.size)}): ${f.path}`).join('\n')}`
        last.text = last.text ? `${last.text}\n\n${block}` : block
      }
    } else if (Array.isArray(questions) && p.decision === 'allow') refuse('bad_answer')
    const close = (x: Attention, extra: Partial<Attention>) => {
      patch(w.db, 'attention', x.id, { state: 'answered', decision: p.decision, closed_at: w.now, decided_by: 'person', ...extra })
      if (!askedByApp(x)) {
        const t = getTurn(w.db, x.turn_id)!
        addEffect(w, 'answer', t.lane, { attentionId: x.id, turnId: t.id, requestId: x.provider_request_id,
          allow: p.decision === 'allow', ...(extra.note && { note: extra.note }), ...(answers && { answers }) }, `answer:${x.id}`)
      }
      emit(w, conv(x.conversation_id), 'attention.changed', { attention: attentionView(one<Attention>(w.db, 'SELECT * FROM attention WHERE id = ?', x.id)!) })
    }
    const { cwd } = getConv(w.db, a.conversation_id)!
    const grant = p.chat && a.kind === 'approval' && p.decision === 'allow' ? grantFor(askedOf(a), cwd) : null
    if (p.chat && !grant) refuse('bad_answer') // nothing the person may allow ahead: the card does not offer it either
    close(a, { note, answers: answers ? JSON.stringify(answers) : null, ...(grant && { granted: JSON.stringify(grant) }) })
    // The same yes answers what this AI already asked here (it may ask several things at once).
    if (grant) for (const x of many<Attention>(w.db, `SELECT x.* FROM attention x JOIN turns t ON t.id = x.turn_id JOIN turns me ON me.id = ?
      WHERE x.conversation_id = ? AND x.state = 'pending' AND x.kind = 'approval' AND x.expires_at > ? AND t.agent_id = me.agent_id`, a.turn_id, a.conversation_id, w.now))
      if (covered([grant], askedOf(x), cwd)) close(x, {})
    const work = JSON.parse(a.detail) as { tool?: unknown; input?: { agentId?: unknown } }
    if (work.tool === 'pass_work' || work.tool === 'bring_bot') {
      // One yes for each AI: two tasks for it asked at once are one question.
      const same = p.decision === 'allow' ? many<Attention>(w.db, `SELECT * FROM attention WHERE conversation_id = ? AND state = 'pending' AND expires_at > ?
        AND json_extract(detail, '$.tool') = ? AND json_extract(detail, '$.input.agentId') = ? AND NOT EXISTS (SELECT 1 FROM json_each('["access","stays","connectors","people"]') k
          WHERE json_extract(detail, '$.input.' || k.value) IS NOT json_extract(?, '$.input.' || k.value))`,
        a.conversation_id, w.now, work.tool, String(work.input?.agentId), a.detail) : []
      for (const x of same) close(x, {})
      for (const x of [a, ...same]) if (x.provider_request_id.startsWith('pass:')) resumeCalls(w, x.turn_id)
    }
    return { attentionId: a.id, state: 'answered' }
  },
  'attention.revoke'(w, p) {
    const a = one<Attention>(w.db, 'SELECT * FROM attention WHERE id = ? AND granted IS NOT NULL', p.attentionId) ?? refuse('not_found')
    revoke(w, a)
    return { attentionId: a.id }
  },
  'message.delete'(w, p) {
    const m = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ? AND conversation_id = ? AND deleted_batch IS NULL',
      p.messageId, p.conversationId) ?? refuse('not_found')
    if (m.status === 'streaming' || one(w.db, `SELECT 1 FROM deliveries WHERE message_id = ? AND state IN ('queued','starting','running')`, m.id))
      refuse('busy')
    patch(w.db, 'messages', m.id, { deleted_batch: p.batchId }) // messages.id is unique; patch keys on it
    dropCalls(w, m.conversation_id)
    emit(w, conv(m.conversation_id), 'message.deleted', { conversationId: m.conversation_id, batchId: p.batchId, ids: [m.id] })
    return { conversationId: m.conversation_id, batchId: p.batchId }
  },
  'conversation.clear'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (busyLane(w.db, c.id)) refuse('busy')
    run(w.db, 'UPDATE messages SET deleted_batch = ? WHERE conversation_id = ? AND deleted_batch IS NULL', p.batchId, c.id)
    patch(w.db, 'conversations', c.id, { cleared_at: w.now })
    dropCalls(w, c.id)
    emit(w, conv(c.id), 'message.deleted', { conversationId: c.id, batchId: p.batchId, all: true })
    return { conversationId: c.id, batchId: p.batchId }
  },
  'message.restore'(w, p) {
    // ponytail: the batch is found through its receipt (a scan of receipts); index it if restores get slow.
    const r = batchReceipt(w.db, p.batchId) ?? refuse('not_found')
    run(w.db, 'UPDATE messages SET deleted_batch = NULL WHERE deleted_batch = ?', p.batchId)
    // Undoing the clear that is still pending keeps the sessions: the next send resumes as if nothing happened.
    if (r.type === 'conversation.clear') run(w.db, 'UPDATE conversations SET cleared_at = NULL WHERE id = ? AND cleared_at = ?', r.conv, r.at)
    emit(w, conv(r.conv), 'message.restored', { conversationId: r.conv, batchId: p.batchId })
    return { conversationId: r.conv, batchId: p.batchId }
  },
  'conversation.read'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (p.n > c.read_n) {
      patch(w.db, 'conversations', c.id, { read_n: p.n })
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    }
    return { conversationId: c.id, readN: Math.max(c.read_n, p.n) }
  },
  'project.create'(w, p) {
    if (p.folder !== undefined) {
      const pr = projectAt(w, p.projectId, p.name || path.basename(p.folder), path.resolve(p.folder)) // checked by projectFolder (projectFolder.ts)
      if (pr.archived_at) {
        patch(w.db, 'projects', pr.id, { archived_at: null })
        emit(w, 'engine', 'project.changed', { project: projectView(getProject(w.db, pr.id)!) })
      }
      return { projectId: pr.id, folder: pr.folder }
    }
    const name = p.name?.trim() || refuse('name_required')
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    if (c.project_id) refuse('in_project')
    try {
      if (!fs.statSync(c.cwd).isDirectory()) refuse('cwd_unavailable')
    } catch (e) {
      if (e instanceof Refuse) throw e
      refuse('cwd_unavailable')
    }
    // Nothing moves: the project is the folder the conversation already works in. A known folder only links.
    const folder = path.resolve(c.cwd)
    const pr = projectAt(w, p.projectId, name, folder)
    patch(w.db, 'conversations', c.id, { project_id: pr.id })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
    return { projectId: pr.id, folder }
  },
  'project.update'(w, p) {
    const pr = getProject(w.db, p.projectId) ?? refuse('not_found')
    if (one(w.db, `SELECT 1 FROM turns t JOIN conversations c ON c.id = t.conversation_id WHERE c.project_id = ? AND t.state IN ${ACTIVE}`, pr.id)
      || one(w.db, `SELECT 1 FROM deliveries d JOIN conversations c ON c.id = d.conversation_id WHERE c.project_id = ? AND d.state IN ('starting','running')`, pr.id)) refuse('busy')
    if (p.folder !== undefined && folderKey(p.folder) !== folderKey(pr.folder)) { // checked by projectFolder (projectFolder.ts)
      const folder = path.resolve(p.folder)
      const had = many<Project>(w.db, 'SELECT * FROM projects').find((x) => folderKey(x.folder) === folderKey(folder))
      if (had && !had.archived_at) refuse('folder_taken')
      if (had) { // off the list, it trades folders with this one; by way of its id, as two projects never share a folder
        patch(w.db, 'projects', had.id, { folder: had.id })
        patch(w.db, 'projects', pr.id, { folder })
        patch(w.db, 'projects', had.id, { folder: pr.folder })
        emit(w, 'engine', 'project.changed', { project: projectView(getProject(w.db, had.id)!) })
      } else patch(w.db, 'projects', pr.id, { folder })
      for (const c of many<Conversation>(w.db, 'SELECT * FROM conversations WHERE project_id = ? AND worktree IS NULL', pr.id)) {
        if (folderKey(c.cwd) !== folderKey(pr.folder)) continue
        for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open'`, c.id)) retireSession(w, s.id, 'compact_handoff')
        patch(w.db, 'conversations', c.id, { cwd: folder })
        emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
      }
    }
    if (p.archived !== undefined) patch(w.db, 'projects', pr.id, { archived_at: p.archived ? (pr.archived_at ?? w.now) : null })
    const updated = getProject(w.db, pr.id)!
    emit(w, 'engine', 'project.changed', { project: projectView(updated) })
    return { projectId: pr.id, folder: updated.folder }
  },
  'project.team'(w, p) {
    const pr = getProject(w.db, p.projectId) ?? refuse('not_found')
    let team: ReturnType<typeof normalizeTeam> = null
    if (p.team !== null) {
      team = savedTeam(w, p.team)
    }
    const c = p.conversationId ? getConv(w.db, p.conversationId) ?? refuse('not_found') : null
    const before = new Set(parseTeam(pr.team)?.members.map((m) => m.agentId) ?? [])
    const after = new Set(team?.members.map((m) => m.agentId) ?? [])
    patch(w.db, 'projects', pr.id, { team: team ? JSON.stringify(team) : null })
    retargetHeld(w)
    if (c) for (const [code, ids, other] of [['botAdded', after, before], ['botRemoved', before, after]] as const)
      for (const agentId of ids) if (!other.has(agentId))
        notice(w, c.id, { code, params: { agentId, name: getAgent(w.db, agentId)?.name ?? '' } })
    const updated = getProject(w.db, pr.id)!
    emit(w, 'engine', 'project.changed', { project: projectView(updated) })
    return { projectId: pr.id, team: parseTeam(updated.team) }
  },
  'team.update'(w, p) {
    let team: ReturnType<typeof normalizeTeam> = null
    if (p.team !== null) {
      team = savedTeam(w, p.team)
      run(w.db, `INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        KV.personalTeam, JSON.stringify(team))
    } else {
      run(w.db, 'DELETE FROM kv WHERE key = ?', KV.personalTeam)
    }
    retargetHeld(w)
    emit(w, 'engine', 'team.changed', { team })
    return { team }
  },
  'session.compact'(w, p) {
    const c = getConv(w.db, p.conversationId)
    if (!c || c.archived_at) return refuse('not_found')
    const agent = getAgent(w.db, c.agent_id)!
    const s = one<Session>(w.db, `SELECT * FROM sessions WHERE conversation_id = ? AND agent_id = ? AND provider = ? AND state = 'open'`,
      c.id, agent.id, effectiveAgent(w.db, agent, c).provider) ?? refuse('no_session')
    const ln = lane(c.id, agent.id)
    if (activeTurn(w.db, ln) || one(w.db, `SELECT 1 FROM deliveries WHERE lane = ? AND state IN ('queued','starting','running')`, ln))
      refuse('busy')
    if (p.save) {
      if (openRewind(w.db, c.id)) refuse('rewinding')
      if (!notesOpen(w, c)) { // nowhere to keep it: nothing is summarised
        notice(w, c.id, { code: 'compact_unsaved' })
        return { mode: 'unsaved' }
      }
      if (!w.ctx.caps(s.provider)?.compactSummary) { // the AI writes what matters first; endTurn saves it and shrinks the context
        const lang = w.ctx.settings().lang
        const m = addMessage(w, { conversation_id: c.id, author: 'person', text: format(lang, 'compact.ask'), meta: JSON.stringify({ memo: s.id }),
          ...(w.authorDeviceId && { author_device_id: w.authorDeviceId }) })
        addDelivery(w, { message_id: m.id, conversation_id: c.id, agent_id: agent.id, sender_kind: 'person', pin_session: s.id,
          note: format(lang, 'compact.template'), target: sendTimeTeamTarget(w.db, agent, c) })
        return { mode: 'memo' }
      }
    }
    return { mode: shrink(w, s, lastTurn(w.db, ln)?.id ?? '', { ...(p.save && { save: true }) }) }
  },
  'turn.rewind'() {
    return refuse('rewind_unsupported') // refused before touching any file; "Editar a partir daqui" is conversation.rewind
  },
  'conversation.rewind'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const m = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ? AND conversation_id = ? AND deleted_batch IS NULL', p.messageId, c.id)
      ?? refuse('not_found')
    const d = one<Delivery>(w.db, `SELECT * FROM deliveries WHERE message_id = ? AND sender_kind = 'person'`, m.id)
    if (m.author !== 'person' || !d?.turn_id || turnStarts(w.db, [d.turn_id]).get(d.turn_id) !== m.n) refuse('not_first')
    if (one(w.db, `SELECT 1 FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}`, c.id)
      || one(w.db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('starting','running')`, c.id)) refuse('busy')
    if (one(w.db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state = 'queued'`, c.id)) refuse('queue_not_empty')
    if (openRewind(w.db, c.id)) refuse('rewinding')
    if (one(w.db, 'SELECT 1 FROM rewinds WHERE batch_id = ?', p.batchId)) refuse('exists')
    const cp = p.files ? one<Checkpoint>(w.db, 'SELECT * FROM checkpoints WHERE turn_id = ?', d!.turn_id) : undefined
    if (p.files) {
      // Another conversation working in this folder (or around it) would race the writes.
      const busy = many<{ cwd: string }>(w.db, `SELECT c.cwd FROM turns t JOIN conversations c ON c.id = t.conversation_id
        WHERE t.state IN ${ACTIVE}`)
      if (cp && busy.some((b) => overlaps(b.cwd, cp.root))) refuse('busy_folder')
      if (!cp?.before) refuse('no_checkpoint')
    }
    insert(w.db, 'rewinds', { batch_id: p.batchId, conversation_id: c.id, message_id: m.id, turn_id: d!.turn_id, from_n: m.n,
      files: p.files, state: p.files ? 'checking' : 'done', root: cp?.root ?? null, created_at: w.now })
    const r = one<Rewind>(w.db, 'SELECT * FROM rewinds WHERE batch_id = ?', p.batchId)!
    if (p.files) rewindChanged(w, r.batch_id) // the rewinder is kicked after this commit
    else finishRewind(w, r)
    return { conversationId: c.id, batchId: p.batchId, state: p.files ? 'checking' : 'done' }
  },
  'rewind.undo'(w, p) {
    const r = one<Rewind>(w.db, 'SELECT * FROM rewinds WHERE batch_id = ?', p.batchId) ?? refuse('not_found')
    if (!rewindView(w.db, r).undoable) refuse('too_late')
    // conversation.rewind's guards minus queue_not_empty (undo hides nothing): one open rewind per conversation (I9),
    // and no agent writing in this folder while the backup goes back.
    if (one(w.db, `SELECT 1 FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE}`, r.conversation_id)
      || one(w.db, `SELECT 1 FROM deliveries WHERE conversation_id = ? AND state IN ('starting','running')`, r.conversation_id)) refuse('busy')
    if (openRewind(w.db, r.conversation_id)) refuse('rewinding')
    if (r.files && r.root && many<{ cwd: string }>(w.db, `SELECT c.cwd FROM turns t JOIN conversations c ON c.id = t.conversation_id
      WHERE t.state IN ${ACTIVE}`).some((b) => overlaps(b.cwd, r.root!))) refuse('busy_folder')
    if (!r.files) undoRewind(w, r)
    else {
      run(w.db, `UPDATE rewinds SET state = 'undoing', closed_at = NULL WHERE batch_id = ?`, r.batch_id)
      rewindChanged(w, r.batch_id)
    }
    return { batchId: r.batch_id, state: r.files ? 'undoing' : 'undone' }
  },
  'conversation.fork'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const m = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ? AND conversation_id = ? AND deleted_batch IS NULL', p.messageId, c.id)
      ?? refuse('not_found')
    if (m.status === 'streaming' || (m.turn_id && one(w.db, `SELECT 1 FROM turns WHERE id = ? AND state IN ${ACTIVE}`, m.turn_id)))
      refuse('not_stable')
    return forkTo(w, c, m.n, p.newConversationId, format(w.ctx.settings().lang, 'fork.title', { title: c.title }),
      channelNode(c.channel) && JSON.stringify(nodeMark(c.channel)))
  },
  // "/side" and "/btw": a question beside the work. A copy up to the latest message no running turn is still writing; its channel
  // says whose side chat it is (kept out of the sidebar list, listed in the thread details).
  'conversation.side'(w, p) {
    const c = getConv(w.db, p.conversationId) ?? refuse('not_found')
    const m = one<Message>(w.db, `SELECT * FROM messages WHERE conversation_id = ? AND deleted_batch IS NULL AND kind IN ('text','continue') AND status != 'streaming'
      AND (turn_id IS NULL OR turn_id NOT IN (SELECT id FROM turns WHERE state IN ${ACTIVE})) ORDER BY n DESC LIMIT 1`, c.id)
    return forkTo(w, c, m?.n ?? 0, p.newConversationId, format(w.ctx.settings().lang, 'fork.sideTitle'), JSON.stringify({ side: c.id, ...nodeMark(c.channel) }))
  },
  'rest.clear'(w, p) {
    const model = p.model ?? ''
    if (p.accountId === undefined) run(w.db, 'DELETE FROM rests WHERE provider = ? AND model = ?', p.provider, model)
    else run(w.db, 'DELETE FROM rests WHERE provider = ? AND account_id = ? AND model = ?', p.provider, p.accountId ?? '', model)
    wakeRested(w)
    emit(w, 'engine', 'rest.changed', { rest: null, provider: p.provider, model })
    return { provider: p.provider, model, ...(p.accountId !== undefined && { accountId: p.accountId }) }
  },
  'settings.update'(w, p) {
    if (p.worktreePrefix !== undefined && (!PREFIX.test(p.worktreePrefix) || p.worktreePrefix.startsWith('/'))) refuse('bad_prefix')
    const stored = kvGet<Partial<Settings>>(w.db, KV.settings)
    run(w.db, `INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      KV.settings, JSON.stringify({ ...stored, ...p, ...(p.prefs && { prefs: { ...stored?.prefs, ...p.prefs } }) }))
    const settings = settingsView(w.ctx.settings(), worktreesDir(w.ctx))
    emit(w, 'engine', 'settings.changed', { settings })
    return settings
  },
  'account.create'(w, p) {
    if (getAccount(w.db, p.accountId)) refuse('exists')
    if (!ACCOUNT_ENV[p.provider]) refuse('accounts_unsupported')
    if (!p.label.trim()) refuse('name_required')
    fs.mkdirSync(accountHome(w.ctx, p.accountId), { recursive: true })
    insert(w.db, 'accounts', { id: p.accountId, provider: p.provider, label: p.label.trim(), created_at: w.now })
    emit(w, 'engine', 'account.changed', { accountId: p.accountId, provider: p.provider })
    return { accountId: p.accountId }
  },
  'account.rename'(w, p) {
    const x = getAccount(w.db, p.accountId) ?? refuse('not_found')
    if (!p.label.trim()) refuse('name_required')
    patch(w.db, 'accounts', x.id, { label: p.label.trim() })
    emit(w, 'engine', 'account.changed', { accountId: x.id, provider: x.provider })
    return { accountId: x.id }
  },
  'login.update'(w, p) {
    const dflt = p.login.startsWith('default:')
    if (dflt ? !PROVIDERS.includes(p.login.slice(8) as ProviderId) : !getAccount(w.db, p.login)) refuse('not_found')
    if (p.weight !== undefined && ![0, 25, 50, 100].includes(p.weight)) refuse('bad_weight')
    if (p.color !== undefined && p.color !== '' && !/^#[0-9a-fA-F]{6}$/.test(p.color)) refuse('bad_color')
    const cur = getLoginPrefs(w.db, p.login)
    const next = { login: p.login, enabled: p.enabled === undefined ? cur.enabled : p.enabled ? 1 : 0, color: p.color === undefined ? cur.color : p.color || null, weight: p.weight ?? cur.weight }
    run(w.db, `INSERT INTO login_prefs (login, enabled, color, weight) VALUES (?, ?, ?, ?)
      ON CONFLICT(login) DO UPDATE SET enabled = excluded.enabled, color = excluded.color, weight = excluded.weight`, next.login, next.enabled, next.color, next.weight)
    emit(w, 'engine', 'account.changed', { accountId: dflt ? null : p.login, provider: dflt ? p.login.slice(8) as ProviderId : getAccount(w.db, p.login)!.provider })
    return { login: p.login }
  },
  'models.set'(w, p) {
    const seen = new Set<string>()
    const custom = p.prefs.custom.map((m) => ({ id: m.id.trim(), name: m.name.trim() || m.id.trim() })).filter((m) => !seen.has(m.id) && seen.add(m.id))
    run(w.db, `INSERT INTO provider_models (provider, data) VALUES (?, ?) ON CONFLICT(provider) DO UPDATE SET data = excluded.data`,
      p.provider, JSON.stringify({ custom, hidden: [...new Set(p.prefs.hidden)], order: [...new Set(p.prefs.order)] }))
    emit(w, 'engine', 'account.changed', { accountId: null, provider: p.provider })
    return { provider: p.provider }
  },
  'account.delete'(w, p) {
    const x = getAccount(w.db, p.accountId) ?? refuse('not_found')
    const detached = many<{ id: string }>(w.db, 'SELECT id FROM agents WHERE account_id = ?', x.id)
    const detachedConvs = many<{ id: string }>(w.db, 'SELECT id FROM conversations WHERE account_id = ?', x.id)
    run(w.db, 'UPDATE agents SET account_id = NULL WHERE account_id = ?', x.id)
    run(w.db, 'DELETE FROM accounts WHERE id = ?', x.id)
    run(w.db, 'DELETE FROM login_prefs WHERE login = ?', x.id)
    run(w.db, 'DELETE FROM rests WHERE account_id = ?', x.id)
    run(w.db, 'UPDATE conversations SET account_id = NULL WHERE account_id = ?', x.id)
    for (const a of detached) {
      for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE agent_id = ? AND state = 'open'`, a.id))
        retireSession(w, s.id, 'compact_handoff')
    }
    for (const c of detachedConvs) {
      for (const s of many<{ id: string }>(w.db, `SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open'`, c.id))
        retireSession(w, s.id, 'compact_handoff')
    }
    // Clean up any import metadata pointing to this account so re-adding or re-importing leaves no stale mapping.
    run(w.db, `DELETE FROM kv WHERE key IN (?, ?, ?, ?) OR (key LIKE 'import:%' AND (value = ? OR value = ?))`,
      `import:account_home:${x.id}`, `import:antigravity_auth:${x.id}`, `import:account:${x.id}`, `import:provider_instance:${x.id}`, x.id, JSON.stringify(x.id))
    // The login goes with it: its folder holds the credentials. Best effort; one still held (a sign-in ending) is tried again
    // in the background, because rmSync's own retries would stop the engine.
    const home = accountHome(w.ctx, x.id)
    try { fs.rmSync(home, { recursive: true, force: true }) } catch { void fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 1000 }).catch(() => {}) }
    for (const a of detached) agentChanged(w, a.id)
    emit(w, 'engine', 'account.changed', { accountId: x.id, provider: x.provider })
    return { accountId: x.id }
  },
  'routine.create'(w, p) {
    if (getRoutine(w.db, p.routineId)) refuse('exists')
    if (!p.name.trim()) refuse('name_required')
    const steps = p.steps ?? (p.prompt !== undefined ? [{ id: 's1', kind: 'agent' as const, prompt: p.prompt }] : refuse('empty'))
    checkRoutine(steps, p.schedule)
    if (p.reportTo && !getConv(w.db, p.reportTo)) refuse('not_found')
    const conversationId = `routine-${p.routineId}`
    HANDLERS['conversation.create'](w, { conversationId, agentId: p.agentId, title: p.name.trim(), ...(p.projectId ? { projectId: p.projectId } : {}) })
    insert(w.db, 'routines', { id: p.routineId, name: p.name.trim(), conversation_id: conversationId, prompt: firstPrompt(steps),
      schedule: p.schedule.trim(), quiet: p.quiet ? 1 : 0, enabled: 1, next_at: nextAt(p.schedule, w.now), steps: JSON.stringify(steps),
      layout: JSON.stringify(p.layout ?? {}), created_at: w.now })
    if (p.reportTo) kvSet(w.db, reportKey(p.routineId), p.reportTo)
    routineChanged(w, p.routineId)
    return { routineId: p.routineId, conversationId }
  },
  'routine.update'(w, p) {
    const r = getRoutine(w.db, p.routineId) ?? refuse('not_found')
    if (p.name !== undefined && !p.name.trim()) refuse('name_required')
    const old = JSON.parse(r.steps) as FlowStep[]
    // prompt alone edits the first agent step (the simple form); steps replaces the flow (the editor).
    const steps = p.steps ?? (p.prompt !== undefined ? old.map((s, i) => (i === old.findIndex((x) => x.kind === 'agent') ? { ...s, prompt: p.prompt! } : s)) : old)
    const schedule = p.schedule?.trim() ?? r.schedule
    checkRoutine(steps, schedule)
    const notifyPatch = p.notify !== undefined ? { notify: parseNotifyInput(p.notify, r.notify) } : {}
    if (p.notify === '') (w.notifyClear ??= []).push(r.id)
    const webhookPatch: Record<string, V> = p.webhook === undefined ? {}
      : p.webhook === 'off' ? { webhook_token: null }
      : p.webhook === 'rotate' ? { webhook_token: randomBytes(32).toString('base64url') }
      : r.webhook_token ? {} : { webhook_token: randomBytes(32).toString('base64url') }
    // A run keeps its place by number: when what it already reached changes, its states no longer fit the steps.
    const upTo = (l: FlowStep[], n: number) => l.slice(0, n + 1).map((s) => `${s.kind}:${s.id}`).join('\n')
    endRuns(w, r.id, (x) => upTo(old, x.step) !== upTo(steps, x.step))
    const enabled = p.enabled ?? !!r.enabled
    if (p.enabled !== undefined) run(w.db, 'DELETE FROM kv WHERE key = ?', leftKey(r.id))
    patch(w.db, 'routines', r.id, { ...(p.name !== undefined && { name: p.name.trim() }), ...(p.quiet !== undefined && { quiet: p.quiet ? 1 : 0 }),
      ...(p.layout !== undefined && { layout: JSON.stringify(p.layout) }), ...notifyPatch, ...webhookPatch, steps: JSON.stringify(steps), prompt: firstPrompt(steps), schedule,
      enabled: enabled ? 1 : 0, next_at: enabled && !getConv(w.db, r.conversation_id)?.deleted_at ? nextAt(schedule, w.now) : null })
    if (p.agentId !== undefined) {
      HANDLERS['conversation.agent'](w, { conversationId: r.conversation_id, agentId: p.agentId })
    }
    if (p.name !== undefined) { // the conversation keeps the routine's name
      patch(w.db, 'conversations', r.conversation_id, { title: p.name.trim() })
      emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, r.conversation_id)!) })
    }
    routineChanged(w, r.id)
    return { routineId: r.id }
  },
  'routine.check'(w, p) {
    const r = getRoutine(w.db, p.routineId) ?? refuse('not_found')
    const command = p.command.trim()
    if (Buffer.byteLength(command) > 4096) refuse('too_long')
    // Saving is the person's yes: a check that came with a restored copy works from here on.
    if (command) kvSet(w.db, checkKey(r.id), { command, give: p.give ?? false, log: routineCheck(w.db, r.id)?.log ?? [] } satisfies RoutineCheckView)
    else run(w.db, 'DELETE FROM kv WHERE key = ?', checkKey(r.id))
    routineChanged(w, r.id)
    return { routineId: r.id }
  },
  'routine.delete'(w, p) {
    const r = getRoutine(w.db, p.routineId) ?? refuse('not_found')
    const view = routineView(w.ctx, r)
    endRuns(w, r.id)
    run(w.db, 'DELETE FROM routines WHERE id = ?', r.id)
    run(w.db, 'DELETE FROM kv WHERE key IN (?, ?, ?)', checkKey(r.id), reportKey(r.id), leftKey(r.id))
    ;(w.notifyClear ??= []).push(r.id)
    if (!busyLane(w.db, r.conversation_id)) HANDLERS['conversation.archive'](w, { conversationId: r.conversation_id, archived: true })
    emit(w, 'engine', 'routine.changed', { routine: view, deleted: true })
    return { routineId: r.id }
  },
  'routine.run'(w, p) {
    const r = getRoutine(w.db, p.routineId) ?? refuse('not_found')
    if (getRun(w.db, p.runId)) return { routineId: r.id, runId: p.runId } // a replayed due run
    if (getConv(w.db, r.conversation_id)?.deleted_at) refuse('not_found') // its address may still be called while the deletion can be undone
    // A run still going (or its chat busy) when the next is due: this one is skipped and counted, never stacked behind it.
    const busy = routineBusy(w.db, r)
    if (!busy) {
      const steps = JSON.parse(r.steps) as FlowStep[]
      const webhook_body = p.webhookBody !== undefined ? formatWebhookBody(p.webhookBody) : null
      insert(w.db, 'routine_runs', { id: p.runId, routine_id: r.id, state: 'running', step: 0,
        steps: JSON.stringify(steps.map((s, i): RunStep => ({ state: 'pending',
          ...(p.checkOutput?.trim() && i === steps.findIndex((x) => x.kind === 'agent') && { given: capUtf8(p.checkOutput.trim(), WEBHOOK_PROMPT_CAP_BYTES) }) }))), started_at: w.now, webhook_body })
    }
    patch(w.db, 'routines', r.id, { ...(busy ? { skipped: r.skipped + 1 } : { last_at: w.now }), next_at: r.enabled ? nextAt(r.schedule, w.now) : null })
    if (!busy) advance(w, p.runId)
    routineChanged(w, r.id)
    return { routineId: r.id, runId: p.runId, skipped: busy }
  },
  'routine.decide'(w, p) {
    const x = getRun(w.db, p.runId) ?? refuse('not_found')
    const rs = JSON.parse(x.steps) as RunStep[]
    if (x.state !== 'waiting' || rs[x.step]?.state !== 'waiting') refuse('not_waiting')
    rs[x.step] = { ...rs[x.step]!, state: p.allow ? 'approved' : 'denied', at: w.now }
    patch(w.db, 'routine_runs', x.id, { steps: JSON.stringify(rs), state: 'running' })
    advance(w, x.id)
    routineChanged(w, x.routine_id)
    return { runId: x.id }
  },
  'routine.stop'(w, p) {
    const x = getRun(w.db, p.runId) ?? refuse('not_found')
    if (x.state !== 'running' && x.state !== 'waiting') refuse('not_running')
    // ponytail: an agent step's turn keeps going in the chat (Parar there stops it); the flow just goes no further. One still in the queue leaves it.
    const r = getRoutine(w.db, x.routine_id)
    endRuns(w, x.routine_id, (y) => y.id === x.id)
    if (r) {
      const text = runFinalAnswer(w.db, JSON.parse(x.steps) as RunStep[])
      ;(w.notifyQueue ??= []).push({
        routineId: r.id, routineName: r.name, conversationId: r.conversation_id, notifyRaw: r.notify,
        runId: x.id, state: 'stopped', at: w.now, ...(text !== undefined ? { text } : {}),
      })
    }
    routineChanged(w, x.routine_id)
    return { runId: x.id }
  },
}

// --- accounts --------------------------------------------------------------------------------------------
const getAccount = (db: Db, id: string) => one<Account>(db, 'SELECT * FROM accounts WHERE id = ?', id)
const getLoginPrefs = (db: Db, login: string): LoginPrefs => one<LoginPrefs>(db, 'SELECT * FROM login_prefs WHERE login = ?', login) ?? { login, enabled: 1, color: null, weight: 50 }
const getModelPrefs = (db: Db, provider: ProviderId): ModelPrefs => {
  const raw = one<{ data: string }>(db, 'SELECT data FROM provider_models WHERE provider = ?', provider)
  return raw ? { ...EMPTY_MODEL_PREFS, ...JSON.parse(raw.data) } : EMPTY_MODEL_PREFS
}
/** Wakes every rest hold; pump() holds again whatever another rest still blocks. */
function wakeRested(w: W): void {
  for (const d of many<Delivery>(w.db, `SELECT * FROM deliveries WHERE state = 'queued' AND hold_reason = 'rest'`))
    setDelivery(w, d.id, { hold_reason: null, hold_until: null })
}
/** A login has room again (its plan was renewed early, or it was signed in anew: then what waited for payment too): what it held goes now. */
export function limitGone(ctx: StoreCtx, provider: ProviderId, accountId: string | null, signedIn = false): void {
  tx(ctx.db, () => {
    const w = begin(ctx)
    const cleared = many<Rest>(w.db, `DELETE FROM rests WHERE provider = ? AND account_id = ? AND reason IN ('limit'${signedIn ? `,'billing'` : ''}) RETURNING *`, provider, accountId ?? '')
    if (cleared.length) wakeRested(w)
    for (const r of cleared) emit(w, 'engine', 'rest.changed', { rest: null, provider: r.provider, model: r.model })
  })
}
/** "Balanceamento de carga": the first turn of a fresh conversation, on an agent that follows the default login, starts on the login
 *  (default or an account of the provider) with the most free plan usage, weighted by preference. The pick stays with the
 *  conversation, so its CLI session keeps its folder. null = the agent's own account. */
function balancedAccount(w: W, c: Conversation, baseAccountId: string | null, provider: ProviderId): string | null {
  if (c.account_id !== null) {
    const kept = c.account_id === '' ? null : getAccount(w.db, c.account_id)
    return c.account_id === '' || (kept && kept.provider === provider) ? c.account_id || null : baseAccountId
  }
  if (!w.ctx.settings().prefs?.loadBalancingEnabled || baseAccountId || !ACCOUNT_ENV[provider]
    || one(w.db, 'SELECT 1 FROM sessions WHERE conversation_id = ?', c.id)) return baseAccountId
  // A login known to be signed out only fails there; one nobody checked yet may be fine.
  const out = (l: { login?: string } | undefined) => l?.login === 'no'
  const mine = many<Account>(w.db, 'SELECT * FROM accounts WHERE provider = ? ORDER BY created_at, id', provider).filter((a) => getLoginPrefs(w.db, a.id).enabled && !out(w.ctx.logins?.().get(a.id)))
  const dfltPrefs = getLoginPrefs(w.db, `default:${provider}`)
  const pick = chooseLogin([
    ...(dfltPrefs.enabled && !out(w.ctx.detected?.()[provider]) ? [{ id: '', weight: dfltPrefs.weight, usedPercent: usedOf(provider, w.ctx.limits?.get(provider), w.now) }] : []),
    ...mine.map((a) => ({ id: a.id, weight: getLoginPrefs(w.db, a.id).weight, usedPercent: usedOf(provider, w.ctx.accountLimits?.().get(a.id), w.now) })),
  ])
  if (pick === null) return baseAccountId
  patch(w.db, 'conversations', c.id, { account_id: pick })
  return pick || null
}
/** The Claude login a helper text (commit, title, branch name, guide) is written with: the account of that chat's own AI, or of the
 *  newest Claude chat in that folder, else the default one. null = that login is off, or (unasked: no Claude model was chosen for
 *  it) nobody here uses Claude, so nothing is sent to it. */
export function helperLogin(db: Db, o: { conversationId?: string; cwd?: string; unasked?: boolean }): { accountId: string | null } | null {
  if (o.unasked && !one(db, `SELECT 1 FROM agents WHERE provider = 'claude' AND archived_at IS NULL LIMIT 1`)) return null
  const chats = o.conversationId ? [getConv(db, o.conversationId)]
    : o.cwd ? many<Conversation>(db, 'SELECT * FROM conversations WHERE deleted_at IS NULL ORDER BY created_at DESC').filter((c) => within(c.cwd, o.cwd!)) : []
  let accountId: string | null = null
  for (const c of chats) {
    const agent = c && getAgent(db, c.agent_id)
    const runs = agent && effectiveAgent(db, agent, c)
    if (runs?.provider !== 'claude') continue
    accountId = runs.accountId || null
    break
  }
  return getLoginPrefs(db, accountId ?? 'default:claude').enabled ? { accountId } : null
}
/** An account the agent may use with this provider (null = its default login). */
function accountFor(w: W, provider: ProviderId, id: string | null): string | null {
  if (id === null) return null
  const x = getAccount(w.db, id) ?? refuse('account_not_found')
  if (x.provider !== provider) refuse('account_other_provider')
  return x.id
}

// --- routines (flows) ----------------------------------------------------------------------------------
const getRoutine = (db: Db, id: string) => one<Routine>(db, 'SELECT * FROM routines WHERE id = ?', id)
const getRun = (db: Db, id: string) => one<RoutineRun>(db, 'SELECT * FROM routine_runs WHERE id = ?', id)
const runView = (x: RoutineRun): RunView => ({ id: x.id, state: x.state, startedAt: x.started_at, endedAt: x.ended_at, step: x.step,
  steps: (JSON.parse(x.steps) as RunStep[]).map(({ messageId: _, given: _g, ...s }) => s) })
const routineView = (ctx: Pick<StoreCtx, 'db' | 'notifyLast'>, r: Routine): RoutineView => {
  const notify = notifyViewOf(r.notify)
  const notifyLast = notify ? ctx.notifyLast?.(r.id) : undefined
  return {
    id: r.id, name: r.name, conversationId: r.conversation_id, prompt: r.prompt,
    schedule: r.schedule, quiet: !!r.quiet, enabled: !!r.enabled, nextAt: r.next_at, lastAt: r.last_at, skipped: r.skipped,
    steps: JSON.parse(r.steps), layout: JSON.parse(r.layout),
    runs: many<RoutineRun>(ctx.db, 'SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 10', r.id).map(runView),
    notify,
    ...(notifyLast ? { notifyLast } : {}),
    webhook: Boolean(r.webhook_token),
    check: routineCheck(ctx.db, r.id) ?? null,
  }
}
const checkKey = (routineId: string) => `routine.check:${routineId}`
const reportKey = (routineId: string) => `routine.report:${routineId}`
/** Paused because its bot was deleted, not by the person. */
const leftKey = (routineId: string) => `routine.left:${routineId}`
const REPORT_MAX_CHARS = 8_000
/** A run of a routine an AI made for a chat ended: its bot says so there, with no AI called. Nothing new, a run the person stopped and
 *  the same failure again stay in the routine's own chat. */
function reportRun(w: W, r: Routine, x: RoutineRun, state: RunView['state'], rs: RunStep[]): void {
  const to = kvGet<string>(w.db, reportKey(r.id)), chat = to ? getConv(w.db, to) : undefined
  if (!chat || chat.deleted_at || chat.archived_at || state === 'stopped') return
  const said = runFinalAnswer(w.db, rs) ?? ''
  if (said === QUIET_MARK) return
  const text = state === 'failed' && /^[a-z_]+$/.test(said) ? '' : said // a refusal's code, not a sentence
  if (state === 'failed' && one<{ state: string }>(w.db, 'SELECT state FROM routine_runs WHERE routine_id = ? AND id != ? ORDER BY started_at DESC, rowid DESC LIMIT 1', r.id, x.id)?.state === 'failed') return
  const head = format(w.ctx.settings().lang, state === 'failed' ? 'say.report.failed' : 'say.report.done', { name: r.name })
  // No turn of this chat wrote it: like a fork's copied replies, its turn id has no row.
  addMessage(w, { conversation_id: chat.id, author: 'agent', agent_id: getConv(w.db, r.conversation_id)?.agent_id ?? null, turn_id: `routine:${x.id}`,
    text: `**${head}**${text && `\n\n${text.length > REPORT_MAX_CHARS ? `${text.slice(0, REPORT_MAX_CHARS)}…` : text}`}` })
}
export const routineCheck = (db: Db, routineId: string) => kvGet<RoutineCheckView>(db, checkKey(routineId))
/** Whether a due run would only be counted as skipped (the last one still goes): its check has nothing to decide. */
export const routineBusy = (db: Db, r: Pick<Routine, 'id' | 'conversation_id'>): boolean =>
  !!one(db, `SELECT 1 FROM routine_runs WHERE routine_id = ? AND state IN ('running','waiting')`, r.id) || !!busyLane(db, r.conversation_id)
/** A routine step is at work, not only waiting (for a limit to end, or for the person). Its own delivery, or the
 *  continuation after a cut, says so: other things may be held in the same chat. */
export const stepAtWork = (db: Db): boolean =>
  !!one(db, `SELECT 1 FROM routine_runs x WHERE x.state = 'running' AND NOT EXISTS (SELECT 1 FROM deliveries d
    WHERE d.root_id = (SELECT s.root_id FROM deliveries s WHERE s.message_id = json_extract(x.steps, '$[' || x.step || '].messageId'))
    AND (d.id = d.root_id OR d.kind = 'continue') AND d.state = 'queued' AND d.hold_reason IN ('rest','no_ai','stopped','editing')) LIMIT 1`)
/** The check of a due run said no, or could not say: noted (the same answer again only counts), and the routine waits for its next time. */
export function checkEnded(ctx: StoreCtx, routineId: string, end: Omit<RoutineCheckLog, 'n' | 'from' | 'at'>): void {
  tx(ctx.db, () => {
    const w = begin(ctx)
    const r = getRoutine(w.db, routineId), check = routineCheck(w.db, routineId)
    if (!r || !check) return
    const [last, ...older] = check.log
    const same = last && last.state === end.state && last.why === end.why && last.code === end.code && (r.last_at ?? 0) < last.at
    kvSet(w.db, checkKey(routineId), { ...check, log: [{ ...end, n: same ? last.n + 1 : 1, from: same ? last.from : w.now, at: w.now }, ...(same ? older : check.log)].slice(0, 10) })
    patch(w.db, 'routines', routineId, { next_at: nextAt(r.schedule, Math.max(w.now, r.next_at ?? 0)) })
    routineChanged(w, routineId)
  })
}
const routineChanged = (w: W, id: string) => {
  const r = getRoutine(w.db, id)
  if (r) emit(w, 'engine', 'routine.changed', { routine: routineView(w.ctx, r) })
}
/** Emits routine.changed outside a command (e.g. after a background notification records notifyLast). */
export function emitRoutineChanged(ctx: StoreCtx, routineId: string): void {
  if (ctx.closing()) return
  tx(ctx.db, () => routineChanged(begin(ctx), routineId))
}
/** Validates routine.update's notify field: '' clears; otherwise JSON {target, url?, on} validated with destinationProblem. */
function parseNotifyInput(s: string, existing: string | null): string | null {
  if (s === '') return null
  if (Buffer.byteLength(s) > 4096) refuse('bad_notify')
  let raw: unknown
  try {
    raw = JSON.parse(s)
  } catch {
    refuse('bad_notify')
  }
  if (!isObj(raw) || Object.keys(raw).some((k) => k !== 'target' && k !== 'url' && k !== 'on')) return refuse('bad_notify')
  const { target, on } = raw
  if (!isNotifyTarget(target) || !isNotifyWhen(on)) return refuse('bad_notify')
  if (raw.url !== undefined && typeof raw.url !== 'string') return refuse('bad_notify')
  const url = typeof raw.url === 'string' ? raw.url.trim() : parseStoredNotify(existing)?.url
  if (!url || checkDestination(target, url) !== null) return refuse('bad_notify')
  return JSON.stringify({ target, url, on })
}
/** Stops the runs going on in a routine; a step of theirs still in the queue never starts. */
function endRuns(w: W, routineId: string, which: (x: RoutineRun) => boolean = () => true): void {
  for (const x of many<RoutineRun>(w.db, `SELECT * FROM routine_runs WHERE routine_id = ? AND state IN ('running','waiting')`, routineId).filter(which)) {
    patch(w.db, 'routine_runs', x.id, { state: 'stopped', ended_at: w.now })
    const d = carried(w.db, (JSON.parse(x.steps) as RunStep[])[x.step]?.messageId ?? '').at(-1)
    if (d?.state === 'queued') setDelivery(w, d.id, { state: 'cancelled', reason: null, hold_reason: null, hold_until: null })
  }
}
/** The delivery of a message, then the continuations that took its work on after each cut (a delivery has at most one). */
function carried(db: Db, messageId: string): Delivery[] {
  const out: Delivery[] = []
  for (let d = one<Delivery>(db, 'SELECT * FROM deliveries WHERE message_id = ?', messageId); d;
    d = one<Delivery>(db, `SELECT * FROM deliveries WHERE kind = 'continue' AND parent_id = ?`, d.id)) out.push(d)
  return out
}
/** What a routine step's AI wrote, the part before a cut included. */
function stepReply(db: Db, ds: Delivery[]): string {
  const parts = ds.flatMap((d) => one<{ text: string }>(db, `SELECT text FROM messages WHERE turn_id = ? AND author = 'agent' AND deleted_batch IS NULL
    ORDER BY n DESC LIMIT 1`, d.turn_id)?.text.trim() || [])
  return parts.at(-1) === QUIET_MARK ? QUIET_MARK : parts.join('\n\n')
}
/** Final agent answer of a routine run (full reply from messages, falling back to step result). */
function runFinalAnswer(db: Db, rs: RunStep[]): string | undefined {
  for (let i = rs.length - 1; i >= 0; i--) {
    const s = rs[i]
    if (!s) continue
    if (s.messageId) {
      const reply = stepReply(db, carried(db, s.messageId))
      if (reply) return reply
    }
    if (s.result?.trim()) return s.result.trim()
  }
  return undefined
}
const nextAt = (schedule: string, now: number) => nextRun(parseCron(schedule)!, now)
const firstPrompt = (steps: FlowStep[]) => steps.flatMap((s) => (s.kind === 'agent' ? [s.prompt] : []))[0] ?? ''
function checkRoutine(steps: FlowStep[], schedule: string): void {
  if (!steps.length || steps.length > MAX.flowSteps) refuse('bad_flow')
  if (!steps.some((s) => s.kind === 'agent')) refuse('flow_needs_agent')
  if (new Set(steps.map((s) => s.id)).size !== steps.length) refuse('bad_flow')
  for (const s of steps) {
    const text = s.kind === 'agent' ? s.prompt : s.kind === 'approval' ? s.question : s.title
    if (!text.trim()) refuse('empty')
    if (Buffer.byteLength(text) > MAX.textBytes) refuse('too_long')
  }
  if (!parseCron(schedule)) refuse('bad_schedule')
}

const WEBHOOK_PROMPT_CAP_BYTES = 8 * 1024

function capUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  const buf = Buffer.from(s, 'utf8').subarray(0, maxBytes)
  let i = buf.length - 1
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80) i--
  if (i >= 0) {
    const lead = buf[i]!
    const seqLen = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4
    if (i + seqLen > buf.length) return buf.subarray(0, i).toString('utf8')
  }
  return buf.toString('utf8')
}

/** Text from outside, in a block that nothing inside it can close. */
export function fenced(text: string, kind = ''): string {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`{3,}/g) ?? []).map((x) => x.length + 1)))
  return `${fence}${kind}\n${text}\n${fence}`
}

function formatWebhookBody(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return '{}'
  try {
    return capUtf8(JSON.stringify(JSON.parse(trimmed), null, 2), WEBHOOK_PROMPT_CAP_BYTES)
  } catch {
    return capUtf8(raw, WEBHOOK_PROMPT_CAP_BYTES)
  }
}

/** Queues a routine agent step in the routine's conversation with its own resolved agent/provider/account/model. */
function sendRoutineStep(
  w: W,
  c: Conversation,
  stepAgent: Agent,
  messageId: string,
  text: string,
  target: { provider: ProviderId | ''; model: string | null; accountId: string | null },
): void {
  if (!text.trim()) refuse('empty')
  if (Buffer.byteLength(text) > MAX.textBytes) refuse('too_long')
  if (openRewind(w.db, c.id)) refuse('rewinding')
  const prev = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ?', messageId)
  if (prev) return
  startOver(w, c)
  addMessage(w, { id: messageId, conversation_id: c.id, author: 'person', text })
  comesBack(w, c)
  addDelivery(w, {
    message_id: messageId,
    conversation_id: c.id,
    agent_id: stepAgent.id,
    sender_kind: 'person',
    origin: 'routine',
    mode: 'queue',
    plan: 0,
    target: JSON.stringify(target),
  })
}

/** Something the person turned on speaks in an idle chat and its own AI goes on, as in a routine: never as the person. False: not now. */
export function wakeChat(ctx: StoreCtx, conversationId: string, text: string, meta: Notice, also: () => void): boolean {
  return tx(ctx.db, () => {
    const w = begin(ctx)
    const c = getConv(w.db, conversationId), agent = c && getAgent(w.db, c.agent_id)
    if (!c || c.archived_at || c.deleted_at || !agent || agent.archived_at || !effectiveAgent(w.db, agent, c).provider || busyLane(w.db, c.id)) return false
    startOver(w, c)
    const m = addMessage(w, { conversation_id: c.id, author: 'system', text, meta: JSON.stringify(meta) })
    comesBack(w, c)
    addDelivery(w, { message_id: m.id, conversation_id: c.id, agent_id: agent.id, sender_kind: 'system', origin: 'pr', mode: 'queue', plan: 0, target: sendTimeTeamTarget(w.db, agent, c) })
    also()
    return true
  })
}
/** A chat that gets work is no longer snoozed or settled. */
function comesBack(w: W, c: Conversation): void {
  if (c.snoozed_until === null && c.settled_at === null) return
  patch(w.db, 'conversations', c.id, { snoozed_until: null, snoozed_at: null, settled_at: null })
  emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, c.id)!) })
}

/** Moves a run as far as it can now: sends the next agent step (fed the last result), takes a finished one's reply, stops at an
 *  approval, marks a notification sent. Idempotent: called again with nothing new, it changes nothing. */
function advance(w: W, runId: string): boolean {
  const x = getRun(w.db, runId)
  if (!x || (x.state !== 'running' && x.state !== 'waiting')) return false
  const r = getRoutine(w.db, x.routine_id)
  const lang = w.ctx.settings().lang
  const steps = r ? (JSON.parse(r.steps) as FlowStep[]) : []
  const rs = JSON.parse(x.steps) as RunStep[]
  const before = x.steps + x.state + x.step
  let i = x.step
  let state: RunView['state'] = x.state
  const firstAgent = steps.findIndex((y) => y.kind === 'agent')
  const prev = () => rs.slice(0, i).reverse().find((y) => y.result)?.result
  while (r && i < steps.length) {
    const st = steps[i]!
    const s = (rs[i] ??= { state: 'pending' })
    if (st.kind === 'agent' && s.state === 'pending') {
      const last = !steps.slice(i + 1).some((y) => y.kind === 'agent')
      const before = prev()
      const webhookBlock = i === firstAgent && x.webhook_body !== null
        ? `${format(lang, 'say.step.webhook')}\n${fenced(x.webhook_body, 'json')}`
        : ''
      const checkBlock = s.given && `${format(lang, 'say.step.check')}\n${fenced(s.given)}`
      const text = [webhookBlock, checkBlock, st.prompt, before && `${format(lang, 'say.step.before')}\n${before}`,
        last && r.quiet && format(lang, 'say.step.quiet', { mark: QUIET_MARK })].filter(Boolean).join('\n\n')
      const messageId = `${x.id}-${i}`
      const c = getConv(w.db, r.conversation_id)
      const routineAgent = c ? getAgent(w.db, c.agent_id) : undefined
      if (!c || c.archived_at || !routineAgent) {
        Object.assign(s, { state: 'failed', result: c?.archived_at ? 'archived' : 'not_found', at: w.now }), (state = 'failed')
        break
      }
      const allAgents = many<Agent>(w.db, 'SELECT * FROM agents').map((a) => ({
        id: a.id, name: a.name, provider: a.provider, model: a.model, accountId: a.account_id, archived: Boolean(a.archived_at),
      }))
      const resolved = resolveFlowStep(st, {
        id: routineAgent.id, name: routineAgent.name, provider: routineAgent.provider,
        model: routineAgent.model, accountId: routineAgent.account_id, archived: Boolean(routineAgent.archived_at),
      }, allAgents)
      const stepAgent = getAgent(w.db, resolved.agentId)
      if (!stepAgent || stepAgent.archived_at) {
        Object.assign(s, { state: 'failed', result: format(w.ctx.settings().lang, 'error.agent_archived'), at: w.now }), (state = 'failed')
        break
      }
      if (!stepAgent.peer_person_id && !resolved.provider && !effectiveAgent(w.db, stepAgent, c).provider) { // queued, it would wait forever
        Object.assign(s, { state: 'failed', result: format(w.ctx.settings().lang, 'flow.stepNoAi', { bot: stepAgent.name }), at: w.now }), (state = 'failed')
        break
      }
      if (!stepAgent.peer_person_id && resolved.provider) {
        const disabled = resolved.accountId
          ? !getLoginPrefs(w.db, resolved.accountId).enabled
          : !getLoginPrefs(w.db, `default:${resolved.provider}`).enabled
        if (disabled) {
          Object.assign(s, { state: 'failed', result: format(w.ctx.settings().lang, 'flow.stepProviderDisabled', { provider: resolved.provider }), at: w.now }), (state = 'failed')
          break
        }
      }
      try {
        sendRoutineStep({ ...w, authorDeviceId: null }, c, stepAgent, messageId, text, {
          provider: resolved.provider, model: resolved.model, accountId: resolved.accountId,
        })
      } catch (e) {
        if (!(e instanceof Refuse)) throw e
        Object.assign(s, { state: 'failed', result: e.message, at: w.now }), (state = 'failed')
        break
      }
      Object.assign(s, { state: 'running', messageId, at: w.now }), (state = 'running')
      break
    }
    if (st.kind === 'agent' && s.state === 'running') {
      const ds = carried(w.db, s.messageId!), d = ds.at(-1)
      if (d?.state === 'done') {
        Object.assign(s, { state: 'done', result: stepReply(w.db, ds).slice(0, MAX.stepResult), at: w.now })
        i++
        continue
      }
      if (!d || d.state === 'failed' || d.state === 'cancelled' || d.state === 'interrupted') {
        Object.assign(s, { state: 'failed', at: w.now, ...(d && getAgent(w.db, d.agent_id)?.archived_at && { result: format(lang, 'error.agent_archived') }) }), (state = 'failed')
      }
      break
    }
    if (st.kind === 'approval' && (s.state === 'pending' || s.state === 'waiting')) {
      if (s.state === 'pending') Object.assign(s, { state: 'waiting', at: w.now })
      state = 'waiting'
      break
    }
    if (st.kind === 'approval' && s.state === 'denied') {
      state = 'stopped'
      break
    }
    if (st.kind === 'notify' && s.state === 'pending') Object.assign(s, { state: 'sent', result: prev(), at: w.now })
    state = 'running'
    i++
  }
  if (!r) state = 'stopped'
  else if (i >= steps.length && state === 'running') state = 'done'
  const ended = state === 'done' || state === 'failed' || state === 'stopped'
  const after = JSON.stringify(rs)
  if (after + state + Math.min(i, steps.length - 1) === before) return false
  patch(w.db, 'routine_runs', x.id, { steps: after, state, step: Math.max(0, Math.min(i, steps.length - 1)), ended_at: ended ? w.now : null })
  if (r && state !== x.state && state !== 'running' && (ended || state === 'waiting')) {
    if (ended) reportRun(w, r, x, state, rs)
    const text = ended ? runFinalAnswer(w.db, rs) : undefined
    ;(w.notifyQueue ??= []).push({
      routineId: r.id, routineName: r.name, conversationId: r.conversation_id, notifyRaw: r.notify,
      runId: x.id, state, at: w.now, ...(text !== undefined ? { text } : {}),
    })
  }
  return true
}

/** Due runs as commands (ids from routine + due minute: a second tick or a restart in between replays, never repeats). */
export function dueRoutines(ctx: StoreCtx): Command[] {
  return many<Routine>(ctx.db, 'SELECT * FROM routines WHERE enabled = 1 AND next_at <= ?', ctx.clock.now()).flatMap((r) => {
    const key = `routine-${r.id}-${r.next_at}`
    // This very minute already ran (the clock went back after it): a replay would leave next_at there for ever.
    if (one(ctx.db, 'SELECT 1 FROM receipts WHERE command_id = ?', key)) return (scheduleAgain(ctx, r), [])
    return [{ id: key, type: 'routine.run', payload: { routineId: r.id, runId: key } }]
  })
}
function scheduleAgain(ctx: StoreCtx, r: Routine): void {
  tx(ctx.db, () => {
    const w = begin(ctx)
    patch(w.db, 'routines', r.id, { next_at: nextAt(r.schedule, w.now) })
    routineChanged(w, r.id)
  })
}
/** The clock went back: what was scheduled by the wrong time would wait until that time comes. */
export function clockWentBack(ctx: StoreCtx): void {
  for (const r of many<Routine>(ctx.db, 'SELECT * FROM routines WHERE enabled = 1 AND next_at > ?', ctx.clock.now()))
    if (r.next_at! > nextAt(r.schedule, ctx.clock.now())!) scheduleAgain(ctx, r)
}
/** The tick's flow step: every running run moves on when its agent step's delivery has ended. One transaction per run. */
export function advanceRuns(ctx: StoreCtx): void {
  for (const { id, routine_id } of many<RoutineRun>(ctx.db, `SELECT id, routine_id FROM routine_runs WHERE state = 'running'`)) {
    let queued: RunNotifyEvent[] = []
    tx(ctx.db, () => {
      const w = begin(ctx)
      if (advance(w, id)) routineChanged(w, routine_id)
      queued = w.notifyQueue ?? []
    })
    for (const ev of queued) ctx.onRoutineNotify?.(ev)
  }
}

/** One command = one BEGIN IMMEDIATE transaction. The same id returns the same receipt; refusals are receipts too. */
export function command(ctx: StoreCtx, raw: unknown, auth?: AuthContext): CommandResult {
  const cmd = parseCommand(raw)
  // worker:<turn> is the app's own message, a task's result: no one outside may write one, or take its place.
  if (!cmd || ('messageId' in cmd.payload && (cmd.type === 'message.send' || cmd.type === 'delivery.resend') && cmd.payload.messageId.startsWith('worker:'))) return { error: 'bad_command' }
  const hash = createHash('sha256').update(cmd.type + canon(cmd.payload)).digest('hex')
  const prior = one<{ payload_hash: string; receipt: string }>(ctx.db, 'SELECT payload_hash, receipt FROM receipts WHERE command_id = ?', cmd.id)
  if (prior) return prior.payload_hash === hash ? { receipt: JSON.parse(prior.receipt), replayed: true } : { error: 'command_id_reused' }
  if (ctx.closing()) return { error: 'closing' }
  let notifyQueue: RunNotifyEvent[] = []
  let notifyClear: string[] = []
  const receipt = tx(ctx.db, () => {
    const w = begin(ctx, cmd.id, auth)
    let result: Record<string, unknown> | null = null
    let error: Receipt['error'] = null
    w.db.exec('SAVEPOINT cmd')
    try {
      result = (HANDLERS[cmd.type] as Handler<CommandType>)(w, cmd.payload)
      w.db.exec('RELEASE cmd')
      notifyQueue = w.notifyQueue ?? []
      notifyClear = w.notifyClear ?? []
    } catch (e) {
      if (!(e instanceof Refuse)) throw e // Crash included
      w.db.exec('ROLLBACK TO cmd')
      w.db.exec('RELEASE cmd')
      error = { code: e.message, message: e.message }
    }
    const r: Receipt = { commandId: cmd.id, type: cmd.type, status: error ? 'rejected' : 'accepted', result, error, seq: maxSeq(w.db), at: w.now }
    insert(w.db, 'receipts', { command_id: cmd.id, type: cmd.type, payload_hash: hash, receipt: JSON.stringify(r), at: w.now })
    return r
  })
  for (const id of notifyClear) ctx.onRoutineNotifyClear?.(id)
  for (const ev of notifyQueue) ctx.onRoutineNotify?.(ev)
  if (cmd.type === 'attention.answer' && receipt.status === 'accepted') failpoint('attention.after_answer')
  failpoint('cmd.after_commit')
  return { receipt, replayed: false }
}

// --- facts (the runtime -> store boundary) ------------------------------------------------------------

type MsgRow = Message & { agent_name: string | null; provider: ProviderId | null }
const BOT_BUDGET = 24_000 // characters of room delta for a bot turn (bots-reference 3.3.2)
const MSG_SQL = `SELECT m.*, a.name agent_name, t.provider FROM messages m LEFT JOIN agents a ON a.id = m.agent_id
  LEFT JOIN turns t ON t.id = m.turn_id`
const toMsg = (m: MsgRow): Msg => ({ n: m.n, author: m.author, text: m.text, at: m.created_at,
  ...(m.agent_name && { agent: m.agent_name }), ...(m.provider && { provider: m.provider }) })

/** Compact team context (role, leader, members, delegation targets) appended to a new session's system prompt. */
function teamPrompt(w: W, conversationId: string, agent: Agent): string {
  const how = !agent.peer_person_id // a guest's AI has no tools: it hands work over with an @Name line
  const c = getConv(w.db, conversationId)
  if (!c) return ''
  const project = c.project_id ? getProject(w.db, c.project_id) : undefined
  const projectTeam = parseTeam(project?.team)
  const personalTeam = getPersonalTeam(w.db)
  const { team } = resolveTeam(projectTeam, personalTeam)
  if (team.members.length === 0) return ''
  const g = migrateTeam(team)
  const myNodeId = channelPeerNodeId({ agentId: agent.id, channel: c.channel }, g)
  if (!myNodeId) return ''
  const me = g.members.find((m) => memberId(m) === myNodeId)
  if (!me) return ''

  const lang = w.ctx.settings().lang
  const nameOf = (m: TeamMember) => m.name || getAgent(w.db, m.agentId)?.name || m.agentId
  const roleOf = (m: TeamMember) => {
    const a = getAgent(w.db, m.agentId)
    const personalMember = c.project_id !== null && projectTeam
      ? personalTeam?.members.find((pm) => memberId(pm) === m.agentId)
      : undefined
    return m.role || personalMember?.role || personaRoleOf(a?.persona ?? null) || null
  }
  const modelOf = (m: TeamMember) => {
    const a = getAgent(w.db, m.agentId)
    if (!a) return m.model || m.provider || null
    const resolved = resolveAgentInTeam(
      { id: a.id, provider: a.provider, accountId: a.account_id, model: a.model, level: a.level },
      c.project_id, projectTeam, personalTeam, null, null, memberId(m),
    )
    return resolved.model || resolved.provider || null
  }

  const byNode = new Map(g.members.map((m) => [memberId(m), m]))
  const targets = childrenOf(g, myNodeId)
    .map((id) => byNode.get(id))
    .filter((m): m is TeamMember => m !== undefined)
    .map(nameOf)

  const lines: string[] = []
  const myRole = roleOf(me)
  if (isTeamLeader(g, agent.id, myNodeId)) {
    lines.push(myRole ? format(lang, 'team.prompt.leaderRole', { role: myRole }) : format(lang, 'team.prompt.leader'))
    const others = g.members
      .filter((m) => memberId(m) !== myNodeId)
      .map((m) => {
        const detail = [roleOf(m), modelOf(m)].filter(Boolean).join(' · ')
        return detail ? `${nameOf(m)} (${detail})` : nameOf(m)
      })
    if (others.length > 0) lines.push(format(lang, 'team.prompt.members', { members: others.join('; ') }))
    if (targets.length > 0) {
      lines.push(format(lang, 'team.prompt.delegatesTo', { targets: targets.join(', ') }))
      if (how) lines.push(format(lang, 'team.prompt.delegateHow'))
    }
    return lines.join(' ')
  }

  const leader = getTeamLeaderMember(g)
  if (!myRole && !leader && targets.length === 0) return ''
  lines.push(myRole ? format(lang, 'team.prompt.memberRole', { role: myRole }) : format(lang, 'team.prompt.member'))
  if (leader) lines.push(format(lang, 'team.prompt.leaderIs', { leader: nameOf(leader) }))
  if (targets.length > 0) {
    lines.push(format(lang, 'team.prompt.delegatesTo', { targets: targets.join(', ') }))
    if (how) lines.push(format(lang, 'team.prompt.delegateHow'))
  }
  return lines.join(' ')
}

/** One-line pointer to our workspace/panel MCP tools when the app's stdio MCP server is attached. */
function workspaceToolsPrompt(w: W, conversationId: string): string {
  const hasMcp = w.ctx.mcp?.(conversationId).some((m) => m.name === BRAND.id) ?? false
  return hasMcp ? WORKSPACE_TOOLS_HINT[w.ctx.settings().lang] : ''
}

/** A persona agent's preamble in conversation c (sha1 included); null for a plain agent. */
function botPreambleFor(w: W, agent: Agent, c: Conversation): BotPreamble | null {
  if (!agent.persona) return null
  const pr = c.project_id ? one<Project>(w.db, 'SELECT * FROM projects WHERE id = ?', c.project_id) : undefined
  let role = ''
  try { role = String((JSON.parse(agent.persona) as { role?: unknown }).role ?? '') } catch { /* stored by personaOf: valid */ }
  const lent = !!agent.peer_person_id
  const hasMcp = !lent && (w.ctx.mcp?.(c.id, agent.id).some((m) => m.name === BRAND.id) ?? false)
  return buildBotPreamble({ name: agent.name, project: pr?.name ?? path.basename(c.cwd), path: pr?.folder ?? c.cwd,
    tools: hasMcp ? BOT_TOOLS : [], role, instructions: agent.instructions,
    lent, memory: lent || sharedSince(w.db, c.project_id) !== null ? '' : personalMemory(w.ctx.dataDir, c.project_id, agent.id), // a guest's AI runs on their machine
    lang: w.ctx.settings().lang, own: c.agent_id === agent.id, others: mayCall(w.db, agent.id, projectBots(w.db, c, agent.id)).map((b) => b.name),
    leads: hasMcp && c.agent_id === agent.id
      && hasDelegates(resolveTeam(parseTeam(pr?.team), getPersonalTeam(w.db)).team, { agentId: agent.id, channel: c.channel }) })
}

/** A message that is no /command went out in this session: the instructions of an AI that takes them with its first request did too. */
const introduced = (db: Db, sessionId: string, conversationId: string): boolean => !!one(db, `SELECT 1 FROM turns t
  WHERE t.conversation_id = ? AND t.session_id = ? AND t.written_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM deliveries d
    JOIN messages m ON m.id = d.message_id WHERE d.turn_id = t.id AND ltrim(m.text, char(9, 10, 13, 32)) LIKE '/%') LIMIT 1`, conversationId, sessionId)

function sessionFor(w: W, d: Delivery, agent: Agent, provider: ProviderId, model: string | null,
  bot?: BotPreamble | null): Session {
  const pinned = d.pin_session ? one<Session>(w.db, `SELECT * FROM sessions WHERE id = ? AND state = 'open'`, d.pin_session) : undefined
  const open = pinned ?? one<Session>(w.db, `SELECT * FROM sessions WHERE conversation_id = ? AND agent_id = ? AND provider = ? AND state = 'open'`,
    d.conversation_id, agent.id, provider)
  if (open) return open
  const id = randomUUID()
  const guest = !!bot && getConv(w.db, d.conversation_id)?.agent_id !== agent.id
  const parts = [bot ? bot.text : agent.instructions, guest ? '' : teamPrompt(w, d.conversation_id, agent), channelPrompt(w, d.conversation_id),
    ...(agent.peer_person_id ? [] : [projectLogPrompt(w, d.conversation_id), workspaceToolsPrompt(w, d.conversation_id)])].filter(Boolean)
  const systemPrompt = parts.join('\n\n')
  // ponytail: claude is the one CLI that takes our id (--session-id); the others report theirs via Facts.sessionId.
  insert(w.db, 'sessions', { id, conversation_id: d.conversation_id, agent_id: agent.id, provider, model,
    provider_session_id: provider === 'claude' ? randomUUID() : null, system_prompt: systemPrompt,
    instructions_seen: agent.instructions, bot_hash: bot ? `${bot.hash}:${bot.memoryHash}` : null, created_at: w.now })
  sessionChanged(w, id)
  return one<Session>(w.db, 'SELECT * FROM sessions WHERE id = ?', id)!
}

/** Final state for t plus everything that hangs on it: agent message, pending questions, the usage row, the session cursor. */
function closeTurn(w: W, t: Turn, state: 'completed' | 'failed' | 'interrupted', endReason: string | null, failure?: Failure): void {
  setTurn(w, t.id, { state, end_reason: endReason, failure: failure && JSON.stringify(failure), ended_at: w.now })
  const m = one<Message>(w.db, `SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t.id)
  if (m?.status === 'streaming') {
    const status = state === 'completed' ? 'done' : state
    patch(w.db, 'messages', m.id, { status })
    emit(w, conv(t.conversation_id), 'message.done', { id: m.id, rev: m.rev, status })
  }
  for (const a of many<Attention>(w.db, `SELECT * FROM attention WHERE turn_id = ? AND state = 'pending'`, t.id)) {
    patch(w.db, 'attention', a.id, { state: 'cancelled', closed_at: w.now })
    emit(w, conv(t.conversation_id), 'attention.changed', { attention: attentionView({ ...a, state: 'cancelled' }) })
  }
  cutTools(w, t.id, t.conversation_id)
  finishTurn(w, t)
}

const cutJson = (x: unknown) => (x === undefined ? undefined : redact(JSON.stringify(x, null, 2) ?? 'null').slice(0, MAX.toolInput))
const isCommandTool = (name: string, kind: ToolCall['kind'], prev?: ToolCall): boolean =>
  kind === 'command' || toolVerb(name, kind) === 'command' || prev?.kind === 'command' || prev?.verb === 'command'
function commandTextOf(input: unknown, storedInput: string | null | undefined, target: string | null | undefined, summary: string | undefined): string {
  const fromValue = (x: unknown): string | null => (typeof x === 'string' ? x : toolInput(x).cmd)
  if (input !== undefined) {
    const c = fromValue(input)
    if (c) return c
  }
  if (storedInput) {
    try {
      const c = fromValue(JSON.parse(storedInput) as unknown)
      if (c) return c
    } catch {
      // truncated JSON input: fall back to target/summary below
    }
  }
  return target ?? summary ?? ''
}
/** Upserts the tool's row (redacted, <= 8 KiB of input and of output tail) and returns its view. */
function toolFact(w: W, t: Turn, e: Parameters<Facts['tool']>[1]): ToolView {
  const { db } = w
  const prev = one<ToolCall>(db, 'SELECT * FROM tool_calls WHERE turn_id = ? AND id = ?', t.id, e.id)
  const input = cutJson(e.input)
  const target = e.input === undefined ? undefined : toolTarget(e.name, e.input, getConv(db, t.conversation_id)!.cwd)
  const stats = e.input === undefined ? undefined : editStats(e.name, e.input)
  const known = { ...(input !== undefined && { input }), ...(target !== undefined && { target: target && redact(target) }),
    ...(stats && { added: stats.added, removed: stats.removed }) }
  if (!prev) {
    // textAt: where the agent's text stood when the tool began (the timeline interleaves text and tools by it).
    const text = one<{ text: string }>(db, `SELECT text FROM messages WHERE turn_id = ? AND author = 'agent'`, t.id)?.text ?? ''
    insert(db, 'tool_calls', { turn_id: t.id, id: e.id, name: e.name, kind: e.kind, verb: toolVerb(e.name, e.kind), state: 'running',
      text_at: text.length, started_at: w.now, ...known })
  } else if (Object.keys(known).length) run(db, `UPDATE tool_calls SET ${Object.keys(known).map((k) => `${k} = ?`).join(', ')}
    WHERE turn_id = ? AND id = ?`, ...Object.values(known), t.id, e.id)
  if (e.phase === 'end') {
    // Its request cancelled by a stop or a steer: it never ran, and nobody refused it.
    const ask = e.ok === false ? one<{ cancelled: number; denied: number }>(db, `SELECT max(state = 'cancelled') cancelled,
      max(decision = 'deny') denied FROM attention WHERE turn_id = ? AND tool_id = ?`, t.id, e.id) : undefined
    const out = e.output === undefined ? null : redact(e.output)
    const toolState = ask?.cancelled ? 'cut' : e.denied || ask?.denied ? 'denied' : e.ok === false ? 'failed' : 'ok'
    run(db, `UPDATE tool_calls SET state = ?, output = ?, output_cut = ?, exit_code = ?, ended_at = ? WHERE turn_id = ? AND id = ?`,
      toolState, out?.slice(-MAX.toolOutput) ?? null,
      out !== null && out.length > MAX.toolOutput, exitCode(out), w.now, t.id, e.id)
    if (toolState !== 'denied' && toolState !== 'cut' && out && isCommandTool(e.name, e.kind, prev)) {
      const cmd = commandTextOf(e.input, prev?.input, target ?? prev?.target, e.summary)
      if (cmd) {
        const created = changeRequestsCreatedBy(cmd, out)
        if (created.length) {
          let added = 0
          for (const pr of created) {
            const res = run(db, `INSERT OR IGNORE INTO conv_prs (conversation_id, url, number, repo, title, state, created_at)
              VALUES (?, ?, ?, ?, NULL, NULL, ?)`, t.conversation_id, pr.url, pr.number, pr.host === 'github.com' ? `${pr.owner}/${pr.repo}` : `${pr.host}/${pr.owner}/${pr.repo}` /* a GitLab repository leads with its host */, w.now)
            added += Number(res.changes)
          }
          if (added > 0) emit(w, conv(t.conversation_id), 'conversation.prs', { conversationId: t.conversation_id, prs: convPrs(db, t.conversation_id) })
        }
      }
    }
  }
  return toolRows(db, [t.id], e.id)[0]!
}
function exitCode(out: string | null): number | null {
  const m = out && /^Exit code (\d+)/.exec(out)
  return m ? Number(m[1]) : null
}
/** One usage row per turn, failed and lost ones included (NULL = unknown); the session's cursor passes the reply. */
function finishTurn(w: W, t: Turn): void {
  run(w.db, `INSERT OR IGNORE INTO usage (turn_id, agent_id, conversation_id, session_id, provider, model, call_kind, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, t.id, t.agent_id, t.conversation_id, t.session_id, t.provider, t.model, callKind(t.kind), w.now)
  const m = one<{ n: number }>(w.db, `SELECT n FROM messages WHERE turn_id = ? AND author = 'agent'`, t.id)
  run(w.db, 'UPDATE sessions SET last_turn_at = ?, seen_n = max(seen_n, ?) WHERE id = ?', w.now, m?.n ?? 0, t.session_id)
  toNote(w, t)
}
/** Leaves an ended turn for autoNotes.ts, in the same transaction: a crash loses none. */
function toNote(w: W, t: Turn): void {
  if (t.kind === 'compact' || !w.ctx.dataDir || pick(w.ctx.settings().prefs, 'autoNotes') === false) return
  kvSet(w.db, KV.autoNotes, [...kvGet<string[]>(w.db, KV.autoNotes) ?? [], t.id])
}

/** A worker sub-chat's parent reference from conversations.channel, or null for regular/channel chats. */
export function workerOf(channel: string | null): { worker_of: string; task: string; waited?: string; asked?: string; delegated?: true; copy?: { sub?: string; deps?: boolean } } | null {
  if (!channel) return null
  let raw: unknown
  try {
    raw = JSON.parse(channel)
  } catch {
    return null
  }
  if (!isObj(raw) || typeof raw.worker_of !== 'string' || !raw.worker_of) return null
  return { worker_of: raw.worker_of, task: typeof raw.task === 'string' ? raw.task : '',
    ...(typeof raw.waited === 'string' && { waited: raw.waited }), ...(typeof raw.asked === 'string' && { asked: raw.asked }), ...(raw.delegated_to !== undefined && raw.node !== undefined && { delegated: true as const }),
    ...(isObj(raw.copy) && { copy: raw.copy as { sub?: string; deps?: boolean } }) }
}
/** How many tasks split from tasks end in this new one; work handed down the team's chart (it has a place there: node) is not counted, nor is it limited. */
const MAX_WORKER_DEPTH = 4
function workerDepth(db: Db, channel: string): number {
  const seen = new Set<string>()
  let n = 0
  for (let at = workerOf(channel); at && !seen.has(at.worker_of); at = workerOf(getConv(db, at.worker_of)?.channel ?? null)) {
    if (at.delegated && !seen.size) return 0
    if (!at.delegated) n++
    seen.add(at.worker_of)
  }
  return n
}
/** Nobody waits for the sub-chat's answer as a tool result any more: it arrives as a message. */
function dropAsked(w: W, id: string): void {
  const c = getConv(w.db, id)
  if (workerOf(c?.channel ?? null)?.asked) patch(w.db, 'conversations', id, { channel: JSON.stringify({ ...JSON.parse(c!.channel!), asked: undefined }) })
}
/** delegate_task (or ask_chat to a sub-chat of its own) is still waiting, in the turn that called it, for how this very turn of the sub-chat ends: it hands that over
 *  itself (it polls, so the last seconds are not trusted). Every other turn of the sub-chat is delivered. */
function handedOver(w: { db: Db; now: number }, t: Pick<Turn, 'id'>, meta: { waited?: string; asked?: string }, past = false): boolean {
  const up = meta.waited ? getTurn(w.db, meta.waited) : undefined
  // past (waitingFor): one that has ended since was still waiting then. Now: one being stopped takes no answer any more.
  const waits = !!up && (past ? ACTIVE_TURN.has(up.state) || (up.ended_at ?? 0) >= w.now : up.state !== 'stopping' && ACTIVE_TURN.has(up.state))
  return waits && !!meta.asked
    && !!one(w.db, 'SELECT 1 FROM messages WHERE id = ? AND created_at > ?', meta.asked, w.now - (DELEGATE_WAIT_MS - 10_000))
    && carried(w.db, meta.asked).some((d) => d.turn_id === t.id || d.id === t.id)
}

// --- "Guardar e resumir": the notes first, then the shrink; the chat and its messages stay ---

/** What a queued compaction carries in its note column (never sent to the AI). memo: the message that holds the notes. */
type Shrink = { session?: string; before?: number; save?: true; note?: string; scope?: string; private?: 1; memo?: string }

/** Where a chat's summary goes: its project's notes; the chat's private notepad when others are in the project (they read its notes). */
function summaryVault(w: W, c: Conversation) {
  const v = openVault({ data: w.ctx.dataDir!, chats: w.ctx.chatsDir }, c.project_id ?? 'geral')
  v.sync()
  return v
}
function notesOpen(w: W, c: Conversation): boolean {
  if (!w.ctx.dataDir) return false
  try {
    if (sharedSince(w.db, c.project_id) === null) summaryVault(w, c)
    return true
  } catch {
    return false
  }
}
/** Adds a dated section to the chat's summary note; null when it could not be written. */
function saveSummary(w: W, c: Conversation, agentId: string, raw: string): Pick<Shrink, 'note' | 'scope' | 'private'> | null {
  const text = maskSecrets(redact(raw)).trim()
  if (!w.ctx.dataDir || !text) return null
  const at = new Date(w.now - new Date(w.now).getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace('T', ' ')
  try {
    if (sharedSince(w.db, c.project_id) !== null)
      return saveNotepad(w.ctx.dataDir, c.id, appendNotesText(readNotepad(w.ctx.dataDir, c.id), text, at)) ? { private: 1 } : null
    const v = summaryVault(w, c)
    const rel = `resumos/${c.id.replace(/[^\w-]/g, '_')}.md`
    const prev = fs.existsSync(path.join(v.dir, rel)) ? v.read(rel) : null
    const next = appendNotesText(prev?.content ?? `# ${maskSecrets(redact(c.title)).replace(/\s+/g, ' ').trim() || c.id}`, text, at)
    const author = { kind: 'agent' as const, agentId, taskId: c.id }
    // force: a long random-looking string (a commit hash, a path) only warns; what the vault blocks is masked above.
    if (prev) v.edit(rel, next, prev.hash, author, true)
    else v.create(rel, next, author, true)
    return { note: rel, scope: c.project_id ?? 'geral' }
  } catch (e) {
    if (e instanceof Crash) throw e
    return null
  }
}
/** Shrinks s: its CLI compacts it (first in the queue), or it is retired and the next message opens a new one with the recent history. */
function shrink(w: W, s: Session, turnId: string, x: Shrink): 'native' | 'handoff' {
  if (s.context_tokens) x = { before: s.context_tokens, ...x }
  if (w.ctx.caps(s.provider)?.compact === 'native') {
    const ln = lane(s.conversation_id, s.agent_id)
    addDelivery(w, { conversation_id: s.conversation_id, agent_id: s.agent_id, sender_kind: 'person', kind: 'compact', pin_session: s.id, front: 1,
      pos: Math.min(w.now, one<{ p: number | null }>(w.db, `SELECT min(pos) p FROM deliveries WHERE lane = ? AND state = 'queued'`, ln)?.p ?? w.now) - 1,
      target: sendTimeTeamTarget(w.db, getAgent(w.db, s.agent_id)!, getConv(w.db, s.conversation_id)!), note: JSON.stringify({ ...x, session: s.id }) })
    return 'native'
  }
  retireSession(w, s.id, 'compact_handoff') // no model call: the next turn gets the budgeted handoff
  compacted(w, s.conversation_id, turnId, x)
  return 'handoff'
}
/** The line in the chat; shrunkNote reads it back for the first message after it. */
function compacted(w: W, conversationId: string, turnId: string, x: Shrink, after?: number | null): void {
  notice(w, conversationId, { code: 'compacted', params: { turn: turnId, ...(x.before && after && after < x.before && { before: x.before, after }),
    ...(x.note && { note: x.note, scope: x.scope! }), ...(x.private && { private: 1 }), ...(x.save && !x.note && !x.private && { unsaved: 1 }), ...(x.memo && { memo: x.memo }) } })
}
/** A memo turn ended: its reply goes to the notes, and only then the same session shrinks. Anything less changes nothing. */
function endMemo(w: W, t: Turn, asked: string, done: boolean): void {
  const c = getConv(w.db, t.conversation_id)!
  const s = one<Session>(w.db, `SELECT * FROM sessions WHERE id = ? AND state = 'open'`, t.session_id)
  const m = one<Message>(w.db, `SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t.id)
  const saved = done && s?.id === asked && m ? saveSummary(w, c, t.agent_id, m.text.replace(SILENT, '')) : null
  if (saved) shrink(w, s!, t.id, { ...saved, memo: m!.id })
  else notice(w, c.id, { code: 'compact_unsaved' })
}
function endCompact(w: W, t: Turn, done: boolean, summary?: string): void {
  const raw = getDelivery(w.db, t.delivery_id)?.note
  let x: Shrink = raw ? JSON.parse(raw) as Shrink : {}
  if (!done || (x.session && x.session !== t.session_id))
    return void notice(w, t.conversation_id, { code: 'compact_failed', ...(x.note && { params: { note: x.note } }) })
  if (x.save && summary) x = { ...x, ...saveSummary(w, getConv(w.db, t.conversation_id)!, t.agent_id, summary) }
  compacted(w, t.conversation_id, t.id, x, one<Session>(w.db, 'SELECT * FROM sessions WHERE id = ?', t.session_id)?.context_tokens)
}
/** For the first message (no /command) after the context shrank: where the notes are, the notes themselves when the AI no
 *  longer has them, and how to look older messages up. skip: the memo and its request, already told here. */
function shrunkNote(w: W, ln: string, c: Conversation): { text: string; skip: Set<string> } | null {
  const n = one<{ meta: string }>(w.db, `SELECT meta FROM messages WHERE conversation_id = ? AND kind = 'notice' AND deleted_batch IS NULL
    AND json_extract(meta, '$.code') = 'compacted' ORDER BY n DESC LIMIT 1`, c.id)
  if (!n) return null
  const p = (JSON.parse(n.meta) as { params: { turn: string; note?: string; memo?: string } }).params
  // Told only when a turn answered: one that failed before any output is retried, maybe in a new session or another AI.
  if (one(w.db, `SELECT 1 FROM turns t JOIN deliveries d ON d.id = t.delivery_id LEFT JOIN messages m ON m.id = d.message_id
    WHERE t.lane = ? AND t.rowid > (SELECT rowid FROM turns WHERE id = ?) AND (t.state = 'completed' OR t.acted = 1) AND t.kind <> 'compact'
    AND ltrim(coalesce(m.text, ''), char(9, 10, 13, 32)) NOT LIKE '/%' LIMIT 1`, ln, p.turn) || getTurn(w.db, p.turn)?.lane !== ln) return null
  const lang = w.ctx.settings().lang
  const memo = p.memo ? one<Message>(w.db, 'SELECT * FROM messages WHERE id = ? AND deleted_batch IS NULL', p.memo) : undefined
  const ask = memo && one<{ id: string }>(w.db, 'SELECT message_id id FROM deliveries WHERE id = ?', getTurn(w.db, memo.turn_id!)!.delivery_id)
  return { skip: new Set(memo ? [memo.id, ask!.id] : []),
    text: [format(lang, 'compact.after'), p.note ? format(lang, 'compact.afterNote', { note: p.note }) : '',
      memo ? format(lang, 'compact.afterMemo', { memo: memo.text.slice(0, 12_000) }) : ''].filter(Boolean).join('\n') }
}

/** When a worker sub-chat's turn settles, delivers its final result back to the parent conversation once per turn. */
type Neighbour = { id: string; conversation_id: string; title: string; name: string; cwd: string; created_at: number; ended_at: number | null }
/** One file, one key: a folder opened through a link has two spellings, and each tool picks its own. Gives [key, path as this chat spells it]. */
const fileIn = (cwd: string) => {
  const there = real(cwd)
  return (f: string): readonly [string, string] => {
    const file = path.resolve(cwd, f), sub = within(file, cwd) ? path.relative(cwd, file) : within(file, there) ? path.relative(there, file) : null
    return sub === null ? [folderKey(file), file] : [folderKey(path.join(there, sub)), path.join(cwd, sub)]
  }
}
export const editedBy = (db: Db, turnId: string, cwd: string, except = ''): Map<string, string> => new Map(many<{ target: string }>(db, `SELECT DISTINCT target FROM tool_calls
  WHERE turn_id = ? AND id <> ? AND target IS NOT NULL AND verb IN ('edit','create') AND state = 'ok'`, turnId, except)
  .flatMap((r) => r.target.split(', ')).map(fileIn(cwd)))
/** editedBy, plus what its terminal commands wrote. */
const changedBy = (db: Db, turnId: string, cwd: string, except?: string): Map<string, string> => new Map([...editedBy(db, turnId, cwd, except),
  ...many<{ f: string }>(db, `SELECT DISTINCT j.value f FROM tool_calls x, json_each(x.cp, '$.w') j WHERE x.turn_id = ? AND x.cp IS NOT NULL`, turnId)
    .map((r) => r.f).map(fileIn(cwd))])
/** Of the files a restore point found changed, those this turn's own commands wrote. The folder is shared, so the last write must
 *  fall inside one of its commands and inside no step of another AI that could have written that file; in doubt, nobody is named. */
function writtenByCommands({ db, now }: W, t: Turn, cwd: string, wrote: { path: string; at: number }[]): string[] {
  const terminal = `x.name LIKE '%terminal\\_send' ESCAPE '\\'`
  // ponytail: an hour back finds what an ended turn left in the background; an older watcher is missed.
  // A step that waited for a yes only began when it came (the app's terminal asks without naming its step). A second of slack: a CLI may announce it late.
  const span = `coalesce((SELECT max(coalesce(a.closed_at, ${now})) FROM attention a WHERE a.conversation_id = t.conversation_id AND a.turn_id = t.id
      AND (a.tool_id = x.id OR (${terminal} AND a.tool_id IS NULL AND a.kind = 'approval' AND a.created_at BETWEEN x.started_at AND coalesce(x.ended_at, ${now})))), x.started_at) - 1000 a,
    coalesce(x.ended_at, t.ended_at, ${now}) b`
  const command = `(x.verb = 'command' OR ${terminal})`
  const own = many<{ a: number; b: number }>(db, `SELECT ${span} FROM tool_calls x JOIN turns t ON t.id = x.turn_id WHERE t.id = ? AND x.state <> 'denied' AND ${command}`, t.id)
  const mine = wrote.filter((f) => own.some((x) => f.at >= x.a && f.at <= x.b))
  if (!mine.length) return []
  const others = many<{ a: number; b: number; cwd: string; target: string | null; edit: number; bg: number }>(db, `SELECT ${span}, c.cwd, x.target, x.verb IN ('edit','create') edit,
      coalesce(x.input LIKE '%"run_in_background": true%' OR (x.verb = 'command' AND length(CAST(x.input AS BLOB)) >= ${MAX.toolInput}), 0) bg /* cut there, the flag may be gone */
    FROM turns t JOIN conversations c ON c.id = t.conversation_id JOIN agents g ON g.id = t.agent_id JOIN tool_calls x ON x.turn_id = t.id
    WHERE t.id <> ? AND g.peer_person_id IS NULL AND t.id IN (SELECT id FROM turns WHERE state IN ${ACTIVE} UNION ALL SELECT id FROM turns WHERE ended_at > ?) /* an OR here reads every step ever stored */ AND x.state <> 'denied'
      AND (${command} OR x.kind IN ('file_change','other','subagent') OR (x.kind = 'mcp' AND x.name NOT LIKE ? AND x.name NOT LIKE ?))`, t.id, Math.min(t.created_at, now - 3_600_000), `mcp__${BRAND.id}__%`, `${BRAND.id}/%`)
  const first = Math.min(...mine.map((f) => f.at)), near = new Map([...new Set(others.map((x) => x.cwd))].map((d) => [d, overlaps(d, cwd)]))
  // A subagent counts as a writer: not every CLI reports what it runs inside. An edit of 50 files may have had more (toolTarget).
  const writers = others.filter((x) => x.bg || x.b >= first).map((x) => {
    const files = x.edit && x.target ? x.target.split(', ') : []
    return { ...x, files: files.length && files.length < 50 ? new Set(files.map(fileIn(x.cwd)).map(([k]) => k)) : undefined }
  })
  const here = fileIn(cwd)
  return mine.filter((f) => {
    const [key, file] = here(f.path)
    // One left in the background may write at any time after.
    return !writers.some((x) => f.at >= x.a && (x.bg || f.at <= x.b) && (!x.files || x.files.has(key)) && (near.get(x.cwd) || within(file, x.cwd)))
  }).map((f) => f.path)
}
/** The turns stopped inside delegate_task until this one answers (or answered), all the way up: each asked at its own end. */
function waitingFor(db: Db, turn: { id: string; conversation_id: string; ended_at: number | null }, now: number): Set<string> {
  const ids = new Set<string>()
  for (let t: typeof turn | undefined = turn; t;) {
    const child = getConv(db, t.conversation_id), m = workerOf(child?.channel ?? null)
    if (!child || !m?.waited || ids.has(m.waited) || !handedOver({ db, now: t.ended_at ?? now }, t, m, true)) break
    ids.add(m.waited)
    t = getTurn(db, m.waited)
  }
  return ids
}
/** Other turns at work in t's folder (or one around it) since it began; another copy of the project is another folder.
 *  One that waits for the other's answer is not at the same time. */
function neighbours({ db, now }: W, t: Turn, c: Conversation): Neighbour[] {
  const from = `SELECT t.id, t.conversation_id, c.title, a.name, c.cwd, t.created_at, t.ended_at
    FROM turns t JOIN conversations c ON c.id = t.conversation_id JOIN agents a ON a.id = t.agent_id
    WHERE t.id <> ? AND c.project_id IS ? AND a.peer_person_id IS NULL AND t.kind <> 'compact' AND`
  const found = many<Neighbour>(db, `${from} t.state IN ${ACTIVE} UNION ALL ${from} t.ended_at > ?`, t.id, c.project_id, t.id, c.project_id, t.created_at)
  const above = waitingFor(db, t, now)
  return found.filter((n) => overlaps(n.cwd, c.cwd) && !above.has(n.id) && !waitingFor(db, n, now).has(t.id)).sort((x, y) => x.created_at - y.created_at)
}
/** Quoted: a file's name is data in a note the AI reads as the app's own words. */
const fileList = (cwd: string, files: Iterable<string>): string => {
  const all = [...files].map((f) => JSON.stringify(relative(f, cwd).slice(0, 160)))
  return all.slice(0, 8).join(', ') + (all.length > 8 ? ` +${all.length - 8}` : '')
}
/** Who else is at work in this folder and what they changed so far, for the AI that starts now; '' when it is alone.
 *  Never the other chat's title: a guest may have written it. */
function alongside(w: W, t: Turn, c: Conversation): string {
  const lang = w.ctx.settings().lang
  const boss = workerOf(c.channel)?.worker_of
  const list = neighbours(w, t, c).filter((n) => n.ended_at === null).flatMap((n) => {
    const files = changedBy(w.db, n.id, n.cwd)
    if (!files.size && n.conversation_id === boss) return [] // the chat that asked, waiting for this one
    return [`${n.name}${files.size ? `, ${format(lang, 'worker.changed', { files: fileList(c.cwd, files.values()) })}` : ''}`]
  })
  return list.length ? format(lang, 'worker.alongside', { list: list.slice(0, 6).join('; ') }) : ''
}
/** The files this edit just changed. */
function editedNow(w: W, t: Turn, toolId: string): void {
  const call = one<ToolCall>(w.db, `SELECT * FROM tool_calls WHERE turn_id = ? AND id = ? AND state = 'ok' AND verb IN ('edit','create') AND target IS NOT NULL`, t.id, toolId)
  if (!call) return
  const c = getConv(w.db, t.conversation_id)!
  const before = changedBy(w.db, t.id, c.cwd, toolId)
  sameFile(w, t, c, new Map(call.target!.split(', ').map(fileIn(c.cwd)).filter(([k]) => !before.has(k))))
}
/** Outside the chat's folder (the project may be part of a repository) no full path: guests read these notices. */
const seenFrom = (file: string, cwd: string): string => {
  if (within(file, cwd)) return relative(file, cwd)
  const up = path.relative(cwd, file)
  return path.isAbsolute(up) ? path.basename(file) : up.replaceAll('\\', '/') // absolute: another drive
}
/** Files this turn changed for the first time that another AI changed meanwhile: said once per file, in both chats. */
function sameFile(w: W, t: Turn, c: Conversation, files: Map<string, string>): void {
  if (!files.size || getAgent(w.db, t.agent_id)?.peer_person_id) return // a guest's AI works on their computer, not in this folder
  const others = neighbours(w, t, c).map((n) => ({ ...n, files: changedBy(w.db, n.id, n.cwd) }))
  const me = getAgent(w.db, t.agent_id)?.name ?? ''
  let left = 8 // ponytail: one command may rewrite every file of the other; past these the chat would be all warnings
  for (const [k, file] of files) {
    const same = others.filter((x) => x.files.has(k))
    if (!same.length) continue
    if (!left--) return
    notice(w, c.id, { code: 'same_file', params: { file: seenFrom(file, c.cwd), name: same[0]!.name, chat: same[0]!.title || '…' } })
    // Those that changed it before are told in their chat too. `first`: their coordinator hears it once, from this one.
    for (const n of same) {
      const theirs = seenFrom(n.files.get(k)!, n.cwd)
      if (n.conversation_id !== c.id && !clashes(w.db, n, true).includes(theirs))
        notice(w, n.conversation_id, { code: 'same_file', params: { file: theirs, name: me, chat: c.title || '…', first: 1 } })
    }
  }
}

const branchOf = (c: Conversation): string => (c.worktree ? (JSON.parse(c.worktree) as { branch: string }).branch : '')
/** The branch with the work behind a task's result (worker:<turn>) that came back to this chat; null when it has none or changed nothing. */
function taskBranch(db: Db, messageId: string, chat: string): string | null {
  const t = messageId.startsWith('worker:') && getTurn(db, messageId.split(':')[1]!), child = t && getConv(db, t.conversation_id)
  return child && child.worktree && workerOf(child.channel)?.worker_of === chat && one(db, `SELECT 1 FROM tool_calls x JOIN turns t ON t.id = x.turn_id
    WHERE t.conversation_id = ? AND x.state = 'ok' AND x.verb NOT IN ('read','search') LIMIT 1`, child.id) ? branchOf(child) : null
}
/** What an AI needs to know about a task's own copy, never shown in the chat: where it works (the task's first turn), and
 *  which branch to bring over (whoever gets the result; nothing when the task changed nothing). */
function copyNotes(w: W, c: Conversation, first: boolean, messageIds: string[]): string {
  const lang = w.ctx.settings().lang
  const mine = first && c.worktree ? workerOf(c.channel)?.copy : undefined
  const back = messageIds.flatMap((id) => taskBranch(w.db, id, c.id) ?? [])
  return [mine && format(lang, 'worker.copyTask', { branch: branchOf(c) }), mine?.sub && format(lang, 'worker.copySub', { folder: mine.sub }), mine?.deps && format(lang, 'worker.copyDeps'),
    ...[...new Set(back)].map((b) => format(lang, 'worker.copyDone', { branch: b }))].filter(Boolean).join('\n')
}

const clashes = (db: Db, t: Pick<Turn, 'conversation_id' | 'created_at'>, all = false): string[] => many<{ file: string }>(db, `SELECT DISTINCT json_extract(meta, '$.params.file') file FROM messages
  WHERE conversation_id = ? AND kind = 'notice' AND created_at >= ? AND json_extract(meta, '$.code') = 'same_file'${all ? '' : ` AND json_extract(meta, '$.params.first') IS NULL`}`, t.conversation_id, t.created_at).map((r) => r.file)

type Ended = Pick<Turn, 'id' | 'delivery_id' | 'agent_id' | 'conversation_id' | 'kind' | 'end_reason' | 'created_at'>
type Outcome = 'completed' | 'failed' | 'stopped' | 'uncertain' | 'cut'
function deliverWorkerResult(w: W, t: Ended, outcome: Outcome, reason?: string): void {
  if (t.end_reason === 'quiet' || t.kind === 'compact' || memoSession(w.db, t)) return
  const child = getConv(w.db, t.conversation_id)
  if (!child) return
  const meta = workerOf(child.channel)
  if (!meta || meta.worker_of === child.id) return
  const parent = getConv(w.db, meta.worker_of)
  const parentAgent = parent && getAgent(w.db, parent.agent_id)
  if (!parent || !parentAgent) return
  let messageId = `worker:${t.id}`
  const told = one<{ text: string }>(w.db, 'SELECT text FROM messages WHERE id = ?', messageId)
  if (told && outcome !== 'completed') return
  const title = (meta.task || child.title || child.id).replace(/\s+/g, ' ').trim()
  const lang = w.ctx.settings().lang
  const handed = handedOver(w, t, meta)
  if (handed && outcome !== 'completed') return
  const clash = clashes(w.db, t)
  let body: string
  if (outcome === 'completed') {
    const reply = one<{ text: string }>(w.db, `SELECT text FROM messages WHERE turn_id = ? AND author = 'agent' AND deleted_batch IS NULL
      ORDER BY n DESC LIMIT 1`, t.id)
    const answer = reply?.text.trim() ?? ''
    const given = handed && !!answer && answer.length <= ANSWER_MAX_CHARS // the tool call already brought it back
    if (given && !clash.length) return
    if (told) { // task.release after the note of a file two of them changed went alone: the answer is still owed
      if (!answer || told.text.includes(`:\n\n${answer.slice(0, 200)}`)) return
      messageId += ':answer'
    }
    body = answer && !given ? `${format(lang, 'worker.done', { title })}:\n\n${answer}`
      : `${format(lang, !answer && wasRefused(w.db, t.id) ? 'worker.refused' : 'worker.done', { title })}.`
  } else if (outcome === 'failed') {
    body = `${format(lang, 'worker.failed', { title })}: ${reason || format(lang, 'worker.error')}`
  } else {
    body = `${format(lang, `worker.${outcome}`, { title })}.`
  }
  if (clash.length) body += `\n\n${format(lang, 'worker.sameFile', { files: fileList(child.cwd, clash) })}`
  let text = `[Do chat "${title}"]\n${body}`
  if (Buffer.byteLength(text) > MAX.textBytes) {
    let cut = text.slice(0, MAX.textBytes)
    while (Buffer.byteLength(cut) > MAX.textBytes) cut = cut.slice(0, Math.floor(cut.length * 0.9))
    text = cut
  }
  const guest = guestOfTurn(w.db, t), gone = guestGone(w.db, t.id) // gone: the owner reads it, no AI works on it
  try {
    if (gone) refuse('guest_gone')
    HANDLERS['message.send']({ ...w, authorDeviceId: guest }, { conversationId: parent.id, messageId, text })
  } catch (e) {
    if (!(e instanceof Refuse)) throw e
    // Refused before anything was written. A coordinator that is closed or going back gets it when it is open again
    // (requeueClosed); one whose login is off, now: the pump finds another AI or says in the chat that there is none.
    const shut = parent.archived_at !== null || parentAgent.archived_at !== null || !!openRewind(w.db, parent.id)
    if (!shut && !gone) startOver(w, parent)
    addMessage(w, { id: messageId, conversation_id: parent.id, author: 'person', text, ...(guest && { author_device_id: guest }) })
    addDelivery(w, { message_id: messageId, conversation_id: parent.id, agent_id: parent.agent_id, sender_kind: 'person',
      target: sendTimeTeamTarget(w.db, parentAgent, parent), ...(gone ? { state: 'cancelled' } : shut && { state: 'cancelled', reason: 'closed' }) })
  }
}
/** The work of a turn that ended goes on by itself: sent again, in a continuation, or inside the next message of its queue (cutDecision). */
export function goesOn(db: Db, t: Turn): boolean {
  const d = getDelivery(db, t.delivery_id)
  return !!d && d.turn_id !== t.id || !!one(db, `SELECT 1 FROM deliveries WHERE kind = 'continue' AND parent_id IN (SELECT id FROM deliveries WHERE turn_id = ?)`, t.id)
    || t.end_reason === 'cut' && !!one(db, `SELECT 1 FROM deliveries WHERE lane = ? AND kind = 'message' AND note IS NOT NULL AND created_at <= ? AND updated_at >= ? AND turn_id IS NOT ?`,
      t.lane, t.ended_at, t.ended_at, t.id)
}
/** Tells the coordinator of a task how turn t of it ended, read from the database. `was`: its end_reason before the end ('quiet': nobody is to be told). */
function reportEnd(w: W, t: Turn, was = t.end_reason): void {
  if (ACTIVE_TURN.has(t.state) || goesOn(w.db, t)) return
  const f = t.failure ? (JSON.parse(t.failure) as Failure) : null
  const outcome: Outcome | null = t.state === 'completed' ? 'completed' : t.stop_requested_at !== null || t.end_reason === 'killed' ? 'stopped'
    : t.state === 'failed' ? 'failed' : t.end_reason === 'uncertain' || t.end_reason === 'cut' ? t.end_reason : null
  if (outcome) deliverWorkerResult(w, { ...t, end_reason: was }, outcome, f?.message.trim() || f?.code || f?.class)
}

/** A task's message ended with no turn of its own (no AI left to run it, taken off the queue): the delivery stands in for the turn. */
const deliverNotRun = (w: W, d: Delivery, stopped = false): void => deliverWorkerResult(w, { id: d.id, delivery_id: d.id, agent_id: d.agent_id, conversation_id: d.conversation_id,
  kind: d.kind === 'compact' ? 'compact' : 'normal', end_reason: null, created_at: d.created_at }, stopped ? 'stopped' : 'failed',
  format(w.ctx.settings().lang, getAgent(w.db, d.agent_id)?.archived_at ? 'error.agent_archived' : 'notice.exhausted'))
/** The same for whoever waits for it: the coordinator of a task, or the bot of this chat that asked. */
function notRun(w: W, d: Delivery, stopped = false): void {
  deliverNotRun(w, d, stopped)
  goOn(w, d)
}
export const taskNotRun = (ctx: StoreCtx, d: Delivery): void => notRun(begin(ctx), d)

function endTurn(w: W, t: Turn, e: Parameters<Facts['ended']>[1]): void {
  const ds = many<Delivery>(w.db, `SELECT * FROM deliveries WHERE turn_id = ? AND state IN ('starting','running')`, t.id)
  const sent = new Set(many<{ delivery_id: string }>(w.db, 'SELECT delivery_id FROM sends WHERE turn_id = ?', t.id).map((r) => r.delivery_id))
  // A steer whose write is still in flight is decided by its own effect (effectDone), never by this end.
  const writing = (d: Delivery) => sent.has(d.id) && steering(w.db, d.id)
  // A steer that never reached the provider goes back to the queue first (held with the lane after a Stop); with no send
  // at all, the outcome decides for everyone.
  const main = sent.size ? ds.filter((d) => sent.has(d.id) && !writing(d)) : ds
  for (const d of ds) if (!main.includes(d) && !writing(d)) unsentSteer(w, t, d.id)
  let workerEnd: { outcome: 'completed' | 'failed' | 'stopped'; reason?: string } | null = null
  const memo = memoSession(w.db, t)
  const upkeep = t.kind === 'compact' || !!memo // about the context, not the work: no retry, no other AI, no bot called
  const bot = !upkeep && !!getAgent(w.db, t.agent_id)?.persona
  const said = bot && e.outcome === 'completed' && !t.stop_requested_at
    ? one<Message>(w.db, `SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t.id) : undefined
  const text = said?.text.trim() ?? ''
  // Work another chat handed to this bot's own chat: silence without a single step is no answer either, and nobody would know.
  const silent = !!text && !text.replace(SILENT, '').trim() && !!main[0]?.message_id && !main[0].message_id.startsWith('worker:')
    && getConv(w.db, t.conversation_id)?.agent_id === t.agent_id && !one(w.db, 'SELECT 1 FROM tool_calls WHERE turn_id = ?', t.id)
    && !!one(w.db, `SELECT 1 FROM messages WHERE id = ? AND substr(text, 1, 10) = '[Do chat "'`, main[0].message_id)
  const hadDenied = wasRefused(w.db, t.id)
  if (bot && e.outcome === 'completed' && !t.stop_requested_at && !hadDenied && (!text || silent)) {
    if (silent) patch(w.db, 'turns', t.id, { acted: 0 }) // the word dropped below was all it did: it may run again
    e = { ...e, outcome: 'failed', failure: { class: 'empty_answer', message: '', source: 'protocol' } }
    if (said) dropReply(w, t, said, 'empty')
  }
  if (e.outcome === 'completed') {
    for (const d of main) setDelivery(w, d.id, { state: 'done' })
    closeTurn(w, t, 'completed', e.reason ?? null)
    const turnAcc = turnAccountId(w.db, t, main[0])
    const cleared = getAgent(w.db, t.agent_id)?.peer_person_id ? [] : many<Rest>(w.db, `DELETE FROM rests WHERE provider = ? AND account_id = ? AND model = ? AND reason IN ('rate','network','provider') RETURNING *`,
      t.provider, turnAcc ?? '', t.model ?? '')
    for (const r of cleared) emit(w, 'engine', 'rest.changed', { rest: null, provider: r.provider, model: r.model })
    workerEnd = { outcome: 'completed' }
    // The bot chose silence: no row is kept, unless the turn did something (its steps then need the reply under them).
    const reply = said && { ...said, text: said.text.replace(SILENT, '') }
    if (said && reply!.text !== said.text) {
      if (!reply!.text.trim() && !one(w.db, 'SELECT 1 FROM tool_calls WHERE turn_id = ?', t.id)) dropReply(w, t, said, 'noreply')
      else {
        run(w.db, 'UPDATE messages SET text = ?, rev = rev + 1 WHERE id = ?', reply!.text, said.id)
        emit(w, conv(t.conversation_id), 'message.edited', { id: said.id, rev: said.rev + 1, text: reply!.text })
      }
    }
    if (main[0]) {
      if (!reply) goOn(w, main[0])
      else if (!stoppedRoot(w.db, t)) handoff(w, t, reply, main[0])
    }
  } else if (e.outcome === 'interrupted') {
    const why = t.end_reason === 'steered' && !t.stop_requested_at ? 'steered' : 'stopped'
    for (const d of main) setDelivery(w, d.id, { state: 'interrupted', reason: why })
    closeTurn(w, t, 'interrupted', e.reason ?? why)
    if (why === 'stopped') workerEnd = { outcome: 'stopped' }
    else if (main[0]) takeOver(w, main[0])
  } else {
    const f: Failure = e.failure ?? { class: 'other', message: '', source: 'status' }
    closeTurn(w, t, 'failed', e.reason ?? null, f)
    // A person's Stop wins over the failure: nothing runs again by itself, as when it ends interrupted.
    if (t.stop_requested_at) {
      for (const d of main) setDelivery(w, d.id, { state: 'interrupted', reason: 'stopped' })
      workerEnd = { outcome: 'stopped' }
    } else if (upkeep) {
      for (const d of main) setDelivery(w, d.id, { state: 'failed', error: JSON.stringify(f) })
    } else if (main.length) {
      applyDecision(w, getTurn(w.db, t.id)!, f, main)
      const retrying = main.some((d) => getDelivery(w.db, d.id)?.state === 'queued')
      if (!retrying) {
        workerEnd = { outcome: 'failed', reason: f.message.trim() || f.code || f.class }
        t.end_reason === 'steered' ? takeOver(w, main[0]!) : goOn(w, main[0]!)
      }
    } else {
      workerEnd = { outcome: 'failed', reason: f.message.trim() || f.code || f.class }
    }
  }
  if (e.notice) notice(w, t.conversation_id, e.notice)
  if (upkeep && !t.stop_requested_at && e.outcome !== 'interrupted') {
    if (memo) endMemo(w, t, memo, e.outcome === 'completed')
    else endCompact(w, t, e.outcome === 'completed', e.summary)
  }
  if (workerEnd) deliverWorkerResult(w, t, workerEnd.outcome, workerEnd.reason)
}

/** A chat reaches the bots of its team: the project's own, else the personal default; a channel also its members
 *  (the composer's @ list shows the same ones). */
export function projectBots(db: Db, c: Pick<Conversation, 'project_id' | 'channel'>, except: string): Agent[] {
  const ids = new Set(resolveTeam(parseTeam(c.project_id ? getProject(db, c.project_id)?.team : null), getPersonalTeam(db)).team.members.map((m) => m.agentId))
  const members = c.channel ? (JSON.parse(c.channel) as { members?: unknown }).members : null
  if (Array.isArray(members)) for (const id of members) { const a = getConv(db, String(id))?.agent_id; if (a) ids.add(a) }
  return many<Agent>(db, 'SELECT * FROM agents WHERE archived_at IS NULL AND persona IS NOT NULL AND id != ?', except).filter((b) => ids.has(b.id))
}

/** The bots at hand in a chat: those of its team; without a project, also the person's bots that are in no team. */
export function chatBots(db: Db, c: Pick<Conversation, 'project_id' | 'channel'>): Agent[] {
  return c.project_id ? projectBots(db, c, '') : [...projectBots(db, c, ''), ...looseBots(db)]
}
/** The person's own bots that no team has. */
export function looseBots(db: Db): Agent[] {
  const teams = [getPersonalTeam(db), ...many<Pick<Project, 'team'>>(db, 'SELECT team FROM projects WHERE team IS NOT NULL').map((p) => parseTeam(p.team))]
  const taken = new Set(teams.flatMap((t) => t?.members.map((m) => m.agentId) ?? []))
  return many<Agent>(db, 'SELECT * FROM agents WHERE archived_at IS NULL AND persona IS NOT NULL AND peer_person_id IS NULL').filter((a) => !taken.has(a.id))
}

/** The bot's word for "nothing to say", alone or closing what it did say. */
const SILENT = /(^|\n)\W*NO_REPLY\W*$/
function dropReply(w: W, t: Turn, m: Message, why: string): void {
  run(w.db, 'DELETE FROM messages WHERE id = ?', m.id)
  emit(w, conv(t.conversation_id), 'message.deleted', { conversationId: t.conversation_id, batchId: `${why}:${m.id}`, ids: [m.id] })
}
/** The roots of every bot asked in the message(s) behind turn (or delivery without one) ?1: one Stop ends all of their chains. */
const CHAIN_ROOTS = `SELECT r.id FROM deliveries r WHERE r.id = r.root_id AND r.message_id IN
  (SELECT q.message_id FROM deliveries d JOIN deliveries q ON q.id = d.root_id WHERE d.turn_id = ?1 OR d.id = ?1)`
/** The person stopped a turn in this chain while t ran: the chain is over, t hands off to nobody (Continue starts later). */
const stoppedRoot = (db: Db, t: Pick<Turn, 'id' | 'created_at'>): boolean => !!one(db, `SELECT 1 FROM deliveries d JOIN turns x ON x.id = d.turn_id
  WHERE d.root_id IN (${CHAIN_ROOTS}) AND x.stop_requested_at >= ?2`, t.id, t.created_at)

const LEVELS: readonly Level[] = ['ask', 'edits', 'full'] // least access first
const lastTurnOf = (db: Db, sessionRowId: string) => one<Turn>(db, 'SELECT * FROM turns WHERE session_id = ? ORDER BY rowid DESC LIMIT 1', sessionRowId)

const parentOf = (db: Db, d: Delivery) => (d.parent_id ? getDelivery(db, d.parent_id) : undefined)
/** The bot that wrote the message behind delivery d (null: not a bot's request). */
const askerOf = (db: Db, d: Delivery): string | null =>
  one<{ agent_id: string }>(db, `SELECT agent_id FROM messages WHERE id = ? AND author = 'agent'`, d.message_id)?.agent_id ?? null
/** Delivery d brings its bot the answer to a request that bot made (a retry or a Continue has its first delivery as parent). */
export function isAnswer(db: Db, d: Delivery): boolean {
  const p = parentOf(db, d)
  return !!p && (p.agent_id === d.agent_id ? isAnswer(db, p) : askerOf(db, p) === d.agent_id)
}
/** What a bot is working on when delivery d reaches it: d itself, or after an answer the work it had when it asked. */
function workOf(db: Db, d: Delivery): Delivery {
  const p = parentOf(db, d)
  if (p?.agent_id === d.agent_id) return workOf(db, p)
  const before = p && isAnswer(db, d) ? parentOf(db, p) : undefined
  return before ? workOf(db, before) : d
}

/** The bots agent `from` may put to work: a guest's AI says what the guest wants, so without 'run' only their own answer it. */
function mayCall(db: Db, from: string, bots: Agent[]): Agent[] {
  const person = getAgent(db, from)?.peer_person_id
  if (!person || one(db, `SELECT 1 FROM share_people p JOIN shares s ON s.id = p.share_id WHERE p.id = ? AND p.revoked_at IS NULL
    AND s.revoked_at IS NULL AND EXISTS (SELECT 1 FROM json_each(s.scopes) WHERE value = 'run')`, person)) return bots
  return bots.filter((b) => b.peer_person_id === person)
}
/** A reply asks the bots it addresses; else it is the answer to whoever asked for this work. No hop
 *  limit: the chain runs while replies keep asking, until Stop. */
function handoff(w: W, t: Turn, reply: Message, from: Delivery): void {
  const c = getConv(w.db, t.conversation_id)!
  const work = workOf(w.db, from)
  const asker = askerOf(w.db, work)
  // A delegated chat answers to the chat that asked by itself: a line that starts with that AI's name only says who it is for.
  const sub = workerOf(c.channel), boss = sub && (getTurn(w.db, sub.waited ?? '') ?? getConv(w.db, sub.worker_of))?.agent_id
  const bots = projectBots(w.db, c, t.agent_id)
  const mine = guestOfTurn(w.db, t) !== null // whatever a guest started runs at 'ask' anywhere
  for (const b of handoffMentions(reply.text, mayCall(w.db, t.agent_id, bots))) {
    if (b.id === asker || b.id === boss || one(w.db, 'SELECT 1 FROM deliveries WHERE message_id = ? AND agent_id = ?', reply.id, b.id)) continue
    const { level } = effectiveAgent(w.db, b, c)
    const said = one<Attention>(w.db, 'SELECT * FROM attention WHERE turn_id = ? AND provider_request_id = ?', t.id, `pass:${b.id}`)
    if (said && said.decision !== 'allow') continue // not answered yet, or a no: a yes to another card is not about this call
    if (!mine && passAsks(w.db, c.id, b, t.level, level)) {
      if (!said) {
        const { summary, tool, input } = passCard(b, level, reply.text), id = randomUUID()
        insert(w.db, 'attention', { id, turn_id: t.id, conversation_id: c.id, kind: 'approval', provider_request_id: `pass:${b.id}`, summary: redact(summary),
          options: '[]', detail: JSON.stringify(redact({ tool, input })), level: t.level, state: 'pending', expires_at: w.now + w.ctx.settings().attentionTtlMs,
          created_at: w.now, tool_id: null })
        emit(w, conv(c.id), 'attention.changed', { attention: attentionView(one<Attention>(w.db, 'SELECT * FROM attention WHERE id = ?', id)!) })
      }
      continue
    }
    addDelivery(w, { message_id: reply.id, conversation_id: c.id, agent_id: b.id, sender_kind: 'agent', origin: from.origin, root_id: from.root_id,
      parent_id: work.id, target: sendTimeTeamTarget(w.db, b, c) })
  }
  goOn(w, from)
}

/** Work a bot asked for ended (delivery d): the bot that asked goes on once everyone it asked in that message is done, with the last
 *  thing any of them said and who gave no answer. Nobody had anything to say: it ends here. Safe to call at any end, more than once. */
function goOn(w: W, d: Delivery): void {
  const c = getConv(w.db, d.conversation_id)!
  const work = workOf(w.db, d)
  const asker = askerOf(w.db, work)
  if (!asker || c.archived_at !== null || openRewind(w.db, c.id)) return
  const to = getAgent(w.db, asker)
  if (!to || to.archived_at !== null || (asker !== c.agent_id && !projectBots(w.db, c, '').some((b) => b.id === asker))) return
  if (stoppedRoot(w.db, getTurn(w.db, d.turn_id ?? '') ?? d)) return
  // The person's message took the request over (takeOver): the chain that asked may have been stopped too, and a guest's stays a guest's.
  if (d.root_id !== work.root_id && stoppedRoot(w.db, getTurn(w.db, work.turn_id ?? '') ?? work)) return
  const chain = guestOf(w.db, d) ? d : work
  const asked = many<Delivery>(w.db, `WITH RECURSIVE x (id) AS (SELECT id FROM deliveries WHERE message_id = ?
    UNION SELECT d.id FROM deliveries d JOIN x ON d.parent_id = x.id) SELECT d.* FROM deliveries d JOIN x USING (id)`, work.message_id)
  if (asked.some((x) => x.state === 'queued' || x.state === 'starting' || x.state === 'running')) return
  const turns = JSON.stringify(asked.flatMap((x) => x.turn_id ?? []))
  // A card about calling a bot still waits for the person: their answer, or its expiry, comes back here (resumeCalls).
  if (one(w.db, `SELECT 1 FROM attention WHERE turn_id IN (SELECT value FROM json_each(?)) AND state = 'pending'`, turns)) return
  const last = one<{ id: string }>(w.db, `SELECT m.id FROM messages m JOIN turns t ON t.id = m.turn_id WHERE t.id IN (SELECT value FROM json_each(?)) AND t.state = 'completed'
    AND m.author = 'agent' AND m.agent_id <> ? AND m.text <> '' AND m.deleted_batch IS NULL ORDER BY m.n DESC LIMIT 1`, turns, asker)
  if (last && one(w.db, 'SELECT 1 FROM deliveries WHERE message_id = ? AND agent_id = ?', last.id, asker)) return
  const silent = asked.filter((x) => x.message_id === work.message_id && !asked.some((y) => y.agent_id === x.agent_id
    && y.state === 'done' && (!y.turn_id || !wasRefused(w.db, y.turn_id) || !!one(w.db, `SELECT 1 FROM messages WHERE turn_id = ? AND author = 'agent'`, y.turn_id))))
  const names = [...new Set(silent.map((x) => getAgent(w.db, x.agent_id)?.name ?? '?'))].join(', ')
  // Told once, whichever of those it asked ended last then.
  if (!last && (!names || asked.some((x) => x.agent_id === asker && asked.some((y) => y.id === x.parent_id && y.message_id === work.message_id)))) return
  const note = names && format(w.ctx.settings().lang, 'bot.noAnswer', { names })
  const id = last?.id ?? addMessage(w, { conversation_id: c.id, author: 'system', kind: 'notice', text: note,
    meta: JSON.stringify({ code: 'botNoAnswer', params: { names } } satisfies Notice) }).id
  addDelivery(w, { message_id: id, conversation_id: c.id, agent_id: asker, sender_kind: 'agent', origin: chain.origin, root_id: chain.root_id, parent_id: work.id,
    target: sendTimeTeamTarget(w.db, to, c), ...(last && note && { note }) })
}

/** The person's "send now" ended the turn that worked on a bot's request (delivery d): their message carries the request on, so the bot
 *  that asked hears how it ends. The message was taken back meanwhile: it hears that now. */
function takeOver(w: W, d: Delivery): void {
  if (!askerOf(w.db, workOf(w.db, d))) return
  const next = one<Delivery>(w.db, `SELECT * FROM deliveries WHERE lane = ? AND state = 'queued' AND mode = 'steer' AND sender_kind = 'person'
    AND parent_id IS NULL ORDER BY front DESC, pos, rowid LIMIT 1`, d.lane)
  if (next) patch(w.db, 'deliveries', next.id, { parent_id: d.id })
  else goOn(w, d)
}

/** The person answered whether this reply may call a bot with more access. */
function resumeCalls(w: W, turnId: string): void {
  const t = getTurn(w.db, turnId)!
  const reply = one<Message>(w.db, `SELECT * FROM messages WHERE turn_id = ? AND author = 'agent' AND deleted_batch IS NULL`, t.id)
  const from = t.delivery_id ? getDelivery(w.db, t.delivery_id) : undefined
  if (reply && from && !getConv(w.db, t.conversation_id)!.archived_at && !stoppedRoot(w.db, t)) handoff(w, t, reply, from)
}

/** A steer the turn never took: back to the front of the queue, held with the lane when the person stopped. A first turn
 *  that only this steer set goes too, so the message is never shown in a turn that did not receive it. */
function unsentSteer(w: W, t: Turn, id: string, hold: string | null = t.stop_requested_at ? 'stopped' : null): void {
  const first = getDelivery(w.db, id)?.first_turn_id
  setDelivery(w, id, { state: 'queued', turn_id: null, front: 1, hold_reason: hold, hold_until: null,
    first_turn_id: first === t.id ? null : first ?? null })
}

/** The account id a turn ran on (null = default login), matching claimStart(). */
function turnAccountId(db: Db, t: Pick<Turn, 'agent_id' | 'conversation_id' | 'provider'>, d0?: Pick<Delivery, 'target'>): string | null {
  const stepTarget = parseDeliveryTarget(d0?.target)
  if (stepTarget && stepTarget.source !== 'team') return stepTarget.accountId ?? null
  const agent = getAgent(db, t.agent_id)
  const convRow = getConv(db, t.conversation_id)
  if (!agent || !convRow) return null
  const resolved = resolveTarget({
    agent: { provider: agent.provider, model: agent.model, accountId: agent.account_id },
    conversation: agent.id === convRow.agent_id
      ? { provider: convRow.provider, model: convRow.model, accountId: convRow.account_id }
      : null,
    step: stepTarget,
  })
  if (t.provider !== resolved.provider) return null
  return resolved.accountId
}

type Told = Pick<Session, 'instructions_seen' | 'bot_hash'>
/** By session: what it knew before its last turn's message.
 *  ponytail: in memory only, so a turn the engine's own crash cut before its ack is not covered; a column on turns if that matters. */
const toldBefore = new Map<string, { turnId: string; was: Told }>()
/** The turn may never have been read: the session's next message (a retry or the person's) says again what this one brought. */
function untell(db: Db, t: Turn): void {
  const before = toldBefore.get(t.session_id)
  if (before?.turnId === t.id) patch(db, 'sessions', t.session_id, before.was)
}

function applyDecision(w: W, t: Turn, f: Failure, ds: Delivery[]): void {
  const agent = getAgent(w.db, t.agent_id)!
  const settings = w.ctx.settings()
  const autoFallback = Boolean(settings.prefs?.autoFallback)
  const convRow = getConv(w.db, t.conversation_id)
  const stepTarget = parseDeliveryTarget(ds[0]?.target)
  const explicitStep = Boolean(stepTarget && stepTarget.source !== 'team')
  const primary = resolveTarget({
    agent: { provider: agent.provider, model: agent.model, accountId: agent.account_id },
    conversation: convRow && agent.id === convRow.agent_id
      ? { provider: convRow.provider, model: convRow.model, accountId: convRow.account_id }
      : null,
    step: stepTarget,
  })
  const primaryTarget: Target = { provider: primary.provider || t.provider, model: primary.model, accountId: primary.accountId }
  const own: Target[] = autoFallback && !explicitStep
    ? [primaryTarget, ...JSON.parse(agent.fallbacks)]
    : [primaryTarget]
  const gf = autoFallback && !explicitStep ? globalFallback(settings) : null
  const rawCandidates = gf && !own.some((c) => targetKey(c) === targetKey(gf)) ? [...own, gf] : own
  const candidates = rawCandidates.filter((c, i) => i === 0 || Boolean(getLoginPrefs(w.db, `default:${c.provider}`).enabled))
  // A guest's AI is another machine and another login: its trouble pauses nothing here, and what they asked fails in the open.
  const peer = !!agent.peer_person_id
  let dec = peer ? decideAfterEnd({ turn: t, failure: f, deliveries: ds, candidates: [], rests: [], now: w.now })
    : decideAfterEnd({ turn: t, accountId: turnAccountId(w.db, t, ds[0]), failure: f, deliveries: ds, candidates, rests: many<Rest>(w.db, 'SELECT * FROM rests'), now: w.now, autoFallback })
  if (peer && dec.rest) dec = dec.holdReason === 'rest' ? { deliveryState: 'failed', reason: 'exhausted' } : { ...dec, rest: undefined }
  // "Resume after usage limits": waiting for the reset and sending again is how the engine always worked. Turned off on purpose,
  // the message fails with the limit instead and the person resumes it (the limit banner, or sending again).
  if (f.class === 'limit' && dec.holdReason === 'rest' && settings.prefs.autoResumeLimitedThreads === false)
    dec = { deliveryState: 'failed', reason: 'exhausted', ...(dec.rest && { rest: dec.rest }), ...(dec.notice && { notice: dec.notice }) }
  // "Snooze until limits reset": the conversation leaves the list until the limit is back (a fallback taking over needs no snooze).
  const resetAt = dec.holdUntil ?? dec.rest?.until ?? 0
  if (f.class === 'limit' && settings.prefs.snoozeLimitedThreads === true && resetAt > w.now && (dec.holdReason === 'rest' || dec.deliveryState === 'failed')) {
    patch(w.db, 'conversations', t.conversation_id, { snoozed_until: resetAt, snoozed_at: w.now })
    emit(w, 'engine', 'conversation.changed', { conversation: convView(getConv(w.db, t.conversation_id)!) })
  }
  // An acted turn never runs again elsewhere; an AI archived meanwhile runs nothing at all.
  const failed = dec.deliveryState === 'failed' || t.acted === 1 || agent.archived_at !== null
  // delegate_task stops waiting for a sub-chat that pauses until its AI has quota again: that answer arrives as a message.
  if (!failed && dec.holdReason === 'rest') dropAsked(w, t.conversation_id)
  for (const d of ds)
    setDelivery(w, d.id, failed ? { state: 'failed', reason: dec.reason ?? null, error: JSON.stringify(f) }
      : { state: 'queued', turn_id: null, front: dec.front ?? 1, attempt: dec.attempt ?? d.attempt,
        tried: dec.tried ? JSON.stringify(dec.tried) : d.tried, hold_reason: dec.holdReason ?? null, hold_until: dec.holdUntil ?? null })
  // The provider's own failed end says it did not answer, so a retry in the same session is a new send, not a repeat.
  if (!failed && !dec.retireSession) for (const d of ds) run(w.db, 'DELETE FROM sends WHERE delivery_id = ? AND turn_id = ?', d.id, t.id)
  if (!t.acted) untell(w.db, t)
  if (dec.rest) upsertRest(w, dec.rest)
  if (dec.retireSession)
    retireSession(w, t.session_id, f.class === 'context_overflow' || f.class === 'session_lost' ? f.class : 'stateless_repeat')
  if (dec.notice) notice(w, t.conversation_id, dec.notice)
}

/** The process went away without an end: onLost (same rules as boot) finalizes t and decides its deliveries. */
function lostTurn(w: W, t: Turn, e: Parameters<Facts['lost']>[1]): void {
  onLost(w.db, t.id, e.reason, { clock: w.ctx.clock, settings: w.ctx.settings(), caps: w.ctx.caps }, e.stderrTail)
  finishTurn(w, t)
  if (!t.acked_at) untell(w.db, t)
  afterLost(w, t)
}
/** Whoever waited for a turn that vanished (t: its row from before) hears how it ended, unless the work goes on by itself. */
function afterLost(w: W, t: Turn): void {
  const done = getTurn(w.db, t.id)
  if (!done || ACTIVE_TURN.has(done.state) || goesOn(w.db, done)) return
  reportEnd(w, done, t.end_reason)
  const d = getDelivery(w.db, done.delivery_id)
  if (d) t.end_reason === 'steered' ? takeOver(w, d) : goOn(w, d)
}
/** recover()'s last word, in its transaction: the same for the turns the last exit cut, and what arrived for a chat whose rewind it ended. */
export function afterBoot(ctx: StoreCtx, cut: Turn[], rewinds: string[]): void {
  const w = begin(ctx)
  for (const t of cut) (afterLost(w, t), toNote(w, t))
  for (const id of rewinds) requeueClosed(w, id, true)
}

const COLS = { input: 'input', output: 'output', cacheRead: 'cache_read', cacheWrite: 'cache_write', reasoning: 'reasoning' } as const

export function facts(ctx: StoreCtx): Facts {
  const db = ctx.db
  const inTx = <T>(fn: (w: W) => T): T => tx(db, () => fn(begin(ctx)))
  const active = (id: string) => {
    const t = getTurn(db, id)
    return t && ACTIVE_TURN.has(t.state) ? t : undefined
  }
  return {
    claimStart: (effectId) => inTx((w) => {
      const e = one<Effect>(db, `SELECT * FROM effects WHERE id = ? AND state = 'pending' AND kind = 'startTurn'`, effectId)
      if (!e || one(db, `SELECT 1 FROM effects WHERE lane = ? AND state = 'running'`, e.lane)) return null
      const pay = JSON.parse(e.payload) as EffectPayload['startTurn']
      const ds = pay.deliveryIds.map((id) => getDelivery(db, id)).filter((d): d is Delivery => d?.state === 'starting' && !d.turn_id)
      const d0 = ds[0]
      const agent = d0 && getAgent(db, d0.agent_id)!
      if (!d0 || !agent) {
        patch(db, 'effects', e.id, { state: 'retired', updated_at: w.now })
        return null
      }
      patch(db, 'effects', e.id, { state: 'running', updated_at: w.now })
      const c = getConv(db, d0.conversation_id)!
      const caps = ctx.caps(pay.provider)
      const stepTarget = parseDeliveryTarget(d0.target)
      const explicitStep = Boolean(stepTarget && stepTarget.source !== 'team')
      const eff = effectiveAgent(db, agent, c)
      const resolved = resolveTarget({
        agent: { provider: agent.provider, model: agent.model, accountId: agent.account_id },
        conversation: agent.id === c.agent_id
          ? { provider: c.provider, model: c.model, accountId: c.account_id }
          : null,
        step: stepTarget,
      })
      const primary = pay.provider === resolved.provider
      const model = explicitStep ? resolved.model : (pay.model ?? (primary ? resolved.model : null))
      const shared = sharedSince(db, c.project_id)
      const forGuest = ds.some((d) => guestOf(db, d))
      const level = forGuest ? 'ask' : eff.level // a guest never gets more than 'ask' out of the owner's AIs
      const effort = primary && caps?.effort ? agent.effort : null
      const account = explicitStep ? resolved.accountId : (primary ? (agent.id === c.agent_id ? balancedAccount(w, c, resolved.accountId, pay.provider) : resolved.accountId) : null)
      const bot = botPreambleFor(w, agent, c)
      let s = sessionFor(w, d0, agent, pay.provider, model, bot)
      // A session from before anyone joined holds the owner's personal memory: the chat goes on in a new one, with its history.
      if (!agent.peer_person_id && shared !== null && s.created_at <= shared) {
        retireSession(w, s.id, 'compact_handoff')
        s = sessionFor(w, d0, agent, pay.provider, model, bot)
      }
      // A bot called in someone else's chat: request first, room delta without its own replies, the project index.
      const guest = !!bot && agent.id !== c.agent_id
      const lang = ctx.settings().lang
      const turnId = randomUUID()
      insert(db, 'turns', { id: turnId, delivery_id: d0.id, lane: d0.lane, agent_id: agent.id, conversation_id: c.id,
        session_id: s.id, provider: pay.provider, model, effort, kind: turnKind(d0, targetKey({ provider: pay.provider, model })), level, state: 'starting', created_at: w.now,
        plan: d0.plan })
      emit(w, conv(c.id), 'turn.changed', { turn: turnView(getTurn(db, turnId)!, w.now) })
      // Another access level: what was allowed under the old one is asked again, also when the person comes back to it.
      for (const a of many<Attention>(db, `SELECT a.* FROM attention a JOIN turns t ON t.id = a.turn_id
        WHERE a.conversation_id = ? AND a.granted IS NOT NULL AND a.level <> ? AND t.agent_id = ?`, c.id, level, agent.id)) revoke(w, a)
      for (const d of ds) setDelivery(w, d.id, { turn_id: turnId, first_turn_id: d.first_turn_id ?? turnId })
      if (s.model !== model) patch(db, 'sessions', s.id, { model })
      // The input is computed here and written nowhere: markSent records what really went out.
      // The request follows the queue order the person sees (pump batches in tray order), not the order the messages were written.
      const ids = ds.map((d) => d.message_id).filter((x): x is string => !!x)
      const files = new Map<string, Attachment[]>()
      for (const a of many<Attachment>(db, 'SELECT * FROM attachments WHERE conversation_id = ? AND message_id IS NOT NULL ORDER BY rowid', c.id))
        files.set(a.message_id!, [...(files.get(a.message_id!) ?? []), a])
      // The stored header of work from another chat is Portuguese (an index and the UI read it): "[Do chat" is an order in English.
      const msg = (m: MsgRow): Msg => {
        const branch = agent.peer_person_id ? null : taskBranch(db, m.id, c.id) // said with the result itself: another AI may be the one that reads it later
        return { ...toMsg(m), text: `${lang === 'en' ? m.text.replace(/^\[Do chat "/, '[From chat "') : m.text}${branch ? `\n${format(lang, 'worker.copyBranch', { branch })}` : ''}`, ...(files.has(m.id) && { files: files.get(m.id)! }) }
      }
      const fromBot = new Map(ds.filter((d) => d.sender_kind === 'agent').map((d) => [d.message_id, isAnswer(db, d) ? 'bot.answered' : 'bot.fromBot'] as const))
      const request = ids.length ? many<MsgRow>(db, `${MSG_SQL} WHERE m.id IN (${ids.map(() => '?').join(',')})`, ...ids)
        .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)).map((m) => {
          const x = msg(m)
          const from = bot && fromBot.get(m.id)
          if (!from || !x.agent) return x // a notice that nobody answered speaks for itself
          const name = { name: x.agent }
          return { ...x, text: `${format(lang, from, name)}\n${x.text}${from === 'bot.answered' ? `\n\n${format(lang, 'bot.goOn', name)}` : ''}` }
        }) : []
      // Deleted messages never reach a model again (one the session already read stays known to it). Messages still in the
      // queue (this batch included) are not history yet: each goes once, as a request.
      const waiting = new Set(many<{ id: string }>(db, `SELECT message_id id FROM deliveries WHERE conversation_id = ?
        AND state IN ('queued','starting') AND message_id IS NOT NULL`, c.id).map((r) => r.id))
      const shrunk = request.length && !request.some((m) => m.text.trimStart().startsWith('/')) ? shrunkNote(w, d0.lane, c) : null
      const stateless = caps?.process === 'none' && !caps?.resume
      const seen = s.started === 1 && !stateless ? s.seen_n : 0 // what an open session already read stays in the database
      const pool = many<MsgRow>(db, `${MSG_SQL} WHERE m.conversation_id = ? AND m.n > ? AND m.kind IN ('text','continue')
        AND m.status IN ('done','interrupted') AND m.text <> '' AND m.deleted_batch IS NULL ORDER BY m.n`, c.id, seen)
        .filter((m) => !waiting.has(m.id) && !shrunk?.skip.has(m.id) && !(guest && m.agent_id === agent.id)).map(msg)
      // Token economy: project and personal memory go once, with a session's first turn, never in front of a /command.
      const firstTurn = s.started !== 1 && !request.some((m) => m.text.trimStart().startsWith('/'))
      const memo = firstTurn // a bot's memory rides in its preamble
        ? [projectMemory(ctx.chatsDir, c.project_id), bot || agent.peer_person_id || shared !== null ? '' : personalMemory(ctx.dataDir, c.project_id)].filter(Boolean).join('\n\n')
        : ''
      // sessions.bot_hash: '<rules>:<memory>' this session last got.
      const [rulesSeen, memorySeen] = s.bot_hash?.split(':') ?? []
      const rulesUpdate = bot && rulesSeen !== bot.hash ? `${format(lang, 'bot.rulesUpdate')}\n${bot.text}` : ''
      const memoryChanged = !!bot && !rulesUpdate && !agent.peer_person_id && shared === null
        && ((!!memorySeen && memorySeen !== bot.memoryHash)
          // Only the first prompt is left of what it was told: a session of an older version, one just compacted, or an AI that keeps nothing itself.
          || ((!memorySeen || !!shrunk || stateless) && !s.system_prompt.includes(bot.memory)))
      const memoryUpdate = memoryChanged && !request.some((m) => m.text.trimStart().startsWith('/')) ? `${format(lang, 'bot.memoryUpdate')}\n${bot.memory}` : ''
      const asks = ids.filter((id) => fromBot.get(id) !== 'bot.answered')
      const others = guest ? [...new Set(many<{ name: string }>(db, `SELECT a.name FROM deliveries d JOIN agents a ON a.id = d.agent_id
        WHERE d.message_id IN (${asks.map(() => '?').join(',')}) AND d.agent_id <> ? ORDER BY d.rowid`, ...asks, agent.id).map((r) => r.name))] : []
      const index = guest && c.project_id ? projectIndex(many<{ id: string; title: string; agent: string; at: number }>(db, `
        SELECT c.id, c.title, a.name agent, coalesce((SELECT max(created_at) FROM messages WHERE conversation_id = c.id), c.created_at) at
        FROM conversations c JOIN agents a ON a.id = c.agent_id WHERE c.project_id = ? AND c.id <> ? AND c.archived_at IS NULL
        ORDER BY at DESC LIMIT 20`, c.project_id, c.id), lang, { id: c.id, title: c.title }) : ''
      const note = [rulesUpdate || (!bot && agent.instructions !== s.instructions_seen ? format(lang, 'handoff.instructions', { text: agent.instructions }) : ''),
        memoryUpdate, memo, shrunk?.text ?? '', others.length ? format(lang, 'bot.othersAsked', { names: others.join(', ') }) : '', index,
        agent.peer_person_id || request.some((m) => m.text.trimStart().startsWith('/')) ? '' : alongside(w, getTurn(db, turnId)!, c), agent.peer_person_id ? '' : copyNotes(w, c, firstTurn, ids), ...ds.map((d) => d.note ?? '')]
        .filter(Boolean).join('\n')
      const untrustedDir = asksTrust(pay.provider, level) && !agent.peer_person_id && untrusted(db, { projectId: c.project_id, cwd: c.cwd, provider: pay.provider }) && { untrusted: true as const }
      // ponytail: buildInput cuts history at request[0].n; the request is in queue order, so it gets the batch's newest n
      // (the real ones still set seenN below).
      const top = Math.max(...request.map((m) => m.n))
      const built: BuiltInput = request.length
        ? buildInput({ session: { started: s.started === 1, seenN: s.seen_n, stateless }, messages: pool,
          request: request.map((m) => ({ ...m, n: top })), lang, ...(note && { noteOnce: note }),
          ...(guest && { budget: BOT_BUDGET, requestFirst: true }) })
        : { text: '', included: [], omitted: 0, bytes: 0 } // compact: the adapter compacts, nothing is sent as text
      const handoff = (stateless ? built.omitted > 0 : built.included.length > 0)
        ? { text: built.text, meta: { sessionId: s.id, ns: built.included, omitted: built.omitted, bytes: built.bytes } } : undefined
      const baseBin = ctx.bin(pay.provider) ?? { command: pay.provider, args: [] }
      let openEnv: NodeJS.ProcessEnv = account && ACCOUNT_ENV[pay.provider]
        ? { ...ctx.env, [ACCOUNT_ENV[pay.provider]!]: accountHome(ctx, account) } : ctx.env
      let openBin: Bin = baseBin
      if (pay.provider === 'antigravity') {
        const loginKey = account ?? 'default:antigravity'
        if (!account && fs.existsSync(defaultAntigravityHome(ctx))) {
          openEnv = { ...openEnv, GEMINI_HOME: defaultAntigravityHome(ctx) }
        }
        const providerKey = ctx.key?.(`provider:${loginKey}`)
        if (providerKey) {
          const authMethod = kvGet<string>(db, `import:antigravity_auth:${loginKey}`)
          const keyVar = authMethod === 'agent-platform' ? 'GOOGLE_API_KEY' : 'GEMINI_API_KEY'
          openBin = { ...baseBin, env: { ...baseBin.env, [keyVar]: providerKey } }
        }
      }
      const servers = caps?.chatOnly ? [] : (ctx.mcp?.(c.id, agent.id) ?? [])
      const mcp = forGuest ? servers.filter((m) => m.name === BRAND.id) : servers // the connectors are the owner's
      return {
        turnId, account,
        open: { sessionRowId: s.id, nativeId: s.provider_session_id ?? undefined, started: s.started === 1, cwd: c.cwd,
          model: model ?? undefined, effort: effort ?? undefined, level, systemPrompt: s.system_prompt,
          ...(s.started === 1 && !introduced(db, s.id, c.id) && { introPending: true as const }),
          // The agent's account, for its own provider only (a fallback provider runs on that one's default login).
          env: openEnv,
          bin: openBin, secrets: knownSecrets,
          api: agent.endpoint ? { base: agent.endpoint, keyEnv: agent.api_key_env ?? undefined, key: ctx.key?.(agent.id) } : undefined,
          attachDir: attachDir(db, c.id), ...(ctx.dataDir && { promptDir: path.join(ctx.dataDir, PROMPTS) }), ...untrustedDir, ...(d0.plan && { plan: true as const }), mcp, ...(forGuest && { guest: true as const }) },
        input: { turnId, deliveryIds: ds.map((d) => d.id), text: built.text, model: model ?? undefined, effort: effort ?? undefined,
          level, ...(built.history && { history: built.history }), ...(d0.kind === 'compact' && { compact: true }),
          ...untrustedDir, ...(d0.plan && { plan: true as const }) },
        sent: { deliveryIds: ds.map((d) => d.id), seenN: Math.max(s.seen_n, ...request.map((m) => m.n)), ...(handoff && { handoff }),
          // A compaction sends no text, so nothing of this went out.
          ...(bot && request.length && { botHash: memoryChanged && !memoryUpdate ? [bot.hash, memorySeen].filter(Boolean).join(':') : `${bot.hash}:${bot.memoryHash}` }) },
      }
    }),

    wake: (sessionRowId, what) => inTx((w) => {
      const prev = lastTurnOf(db, sessionRowId)
      const from = prev && getDelivery(db, prev.delivery_id)
      if (!prev || !from || stoppedRoot(db, prev) || getConv(db, prev.conversation_id)?.archived_at || activeTurn(db, prev.lane)
        || one(db, `SELECT 1 FROM deliveries WHERE lane = ? AND state = 'starting'`, prev.lane)) return null
      const lang = ctx.settings().lang
      // The text is only for a retry (a limit, a dropped connection): the first time the provider already knows what ended.
      const m = addMessage(w, { conversation_id: prev.conversation_id, author: 'system', kind: 'notice', text: format(lang, 'background.again', { what: what ?? '' }),
        meta: JSON.stringify({ code: 'background', ...(what && { params: { what } }) } satisfies Notice) })
      const id = randomUUID()
      // Same chain as the work that left it running: whoever asked for that hears this too, with the same limits.
      const d = addDelivery(w, { message_id: m.id, conversation_id: prev.conversation_id, agent_id: prev.agent_id, sender_kind: 'system',
        origin: from.origin, root_id: from.root_id, parent_id: from.id, plan: prev.plan, target: from.target, state: 'running', turn_id: id })
      insert(db, 'turns', { id, delivery_id: d, lane: prev.lane, agent_id: prev.agent_id, conversation_id: prev.conversation_id, session_id: prev.session_id,
        provider: prev.provider, model: prev.model, effort: prev.effort, kind: 'normal', level: prev.level, plan: prev.plan, state: 'running',
        created_at: w.now, written_at: w.now, acked_at: w.now })
      insert(db, 'sends', { delivery_id: d, session_id: prev.session_id, turn_id: id, at: w.now })
      emit(w, conv(prev.conversation_id), 'turn.changed', { turn: turnView(getTurn(db, id)!, w.now) })
      return id
    }),

    finished: (sessionRowId, what, failed) => inTx((w) => {
      const id = one<{ conversation_id: string }>(db, 'SELECT conversation_id FROM sessions WHERE id = ?', sessionRowId)?.conversation_id
      if (id && !getConv(db, id)?.archived_at) notice(w, id, { code: failed ? 'backgroundFailed' : 'background', params: { what } })
    }),

    cut(sessionRowId) { // asked at every commit: a transaction only when there is something to say
      const t = lastTurnOf(db, sessionRowId)
      const agent = t && getAgent(db, t.agent_id)
      const c = t && getConv(db, t.conversation_id)
      if (!t || !agent || !c || LEVELS.indexOf(effectiveAgent(db, agent, c).level) >= LEVELS.indexOf(t.level)) return false
      inTx((w) => notice(w, c.id, { code: 'backgroundCut' }))
      return true
    },

    markSent(turnId, s) {
      try {
        return inTx((w) => {
          const t = active(turnId)
          if (!t) return false
          if (t.stop_requested_at !== null) { // stopped before the write: nothing goes out, nothing is uncertain
            if (!one(db, 'SELECT 1 FROM sends WHERE turn_id = ?', t.id)) endTurn(w, t, { outcome: 'interrupted' })
            else for (const id of s.deliveryIds) unsentSteer(w, t, id) // a steer
            return false
          }
          for (const id of s.deliveryIds) insert(db, 'sends', { delivery_id: id, session_id: t.session_id, turn_id: t.id, at: w.now })
          if (s.handoff)
            addMessage(w, { conversation_id: t.conversation_id, author: 'system', kind: 'handoff', turn_id: t.id, text: s.handoff.text,
              meta: JSON.stringify(s.handoff.meta) })
          if (toldBefore.get(t.session_id)?.turnId !== t.id) // a steer of the same turn comes after what the turn began with
            toldBefore.set(t.session_id, { turnId: t.id, was: { ...one<Told>(db, 'SELECT instructions_seen, bot_hash FROM sessions WHERE id = ?', t.session_id)! } })
          run(db, 'UPDATE sessions SET seen_n = max(seen_n, ?), instructions_seen = ?, bot_hash = coalesce(?, bot_hash) WHERE id = ?', s.seenN,
            getAgent(db, t.agent_id)!.instructions, s.botHash ?? null, t.session_id)
          return true
        })
      } catch (e) {
        if (e instanceof Crash) throw e
        if ((e as { errcode?: number }).errcode === 1555) return false // sends primary key: already went to this session
        throw e
      }
    },

    effectDone: (effectId, error) => inTx((w) => {
      const e = one<Effect>(db, 'SELECT * FROM effects WHERE id = ?', effectId)
      if (e?.state !== 'running') return
      patch(db, 'effects', e.id, { state: error ? 'failed' : 'done', error: error && JSON.stringify(error), updated_at: w.now })
      if (e.kind === 'startTurn') {
        const first = (JSON.parse(e.payload) as EffectPayload['startTurn']).deliveryIds[0]
        const t = one<Turn>(db, `SELECT * FROM turns WHERE delivery_id = ? AND state IN ${ACTIVE} ORDER BY rowid DESC LIMIT 1`, first)
        if (!t) return
        if (!error) setTurn(w, t.id, { written_at: w.now })
        else if (!one(db, 'SELECT 1 FROM sends WHERE turn_id = ?', t.id)) endTurn(w, t, { outcome: 'failed', failure: error })
        else lostTurn(w, t, { stderrTail: error.message, reason: 'exit' }) // maybe written: never resent by itself
      } else if (e.kind === 'steer') {
        const p = JSON.parse(e.payload) as EffectPayload['steer']
        const d = getDelivery(db, p.deliveryId)
        if (d?.state !== 'starting' || d.turn_id !== p.turnId) return
        if (!error) {
          const t = getTurn(db, p.turnId)!
          if (ACTIVE_TURN.has(t.state)) return setDelivery(w, d.id, { state: 'running' })
          // Taken, but the turn ended meanwhile: done with it, or the person decides.
          if (t.state === 'completed') return setDelivery(w, d.id, { state: 'done' })
          if (t.stop_requested_at) return setDelivery(w, d.id, { state: 'interrupted', reason: 'stopped' })
          setDelivery(w, d.id, { state: 'interrupted', reason: 'uncertain' })
          return void notice(w, d.conversation_id, { code: 'uncertain', params: { deliveryId: d.id } })
        }
        const sent = one(db, 'SELECT 1 FROM sends WHERE delivery_id = ? AND turn_id = ?', d.id, p.turnId)
        // The startTurn rule: a broken pipe, a dropped connection or no answer may have been written; uncertain, never resent.
        if (sent && (error.source !== 'protocol' || MAYBE_WRITTEN.has(error.class))) {
          setDelivery(w, d.id, { state: 'interrupted', reason: 'uncertain', error: JSON.stringify(error) })
          notice(w, d.conversation_id, { code: 'uncertain', params: { deliveryId: d.id } })
          return
        }
        // The provider answered the steer with an error: it was not taken, so it may go out again.
        if (sent) run(db, 'DELETE FROM sends WHERE delivery_id = ? AND turn_id = ?', d.id, p.turnId)
        unsentSteer(w, getTurn(db, p.turnId)!, d.id, 'steer_failed')
      }
    }),

    acked: (turnId, providerTurnId) => inTx((w) => {
      const t = active(turnId)
      if (!t || t.acked_at) return
      setTurn(w, t.id, { state: t.state === 'starting' ? 'running' : t.state, acked_at: w.now,
        provider_turn_id: providerTurnId ?? t.provider_turn_id })
      // Only what was sent is running; a steer still waiting for its write stays 'starting'.
      for (const d of many<Delivery>(db, `SELECT * FROM deliveries d WHERE turn_id = ? AND state = 'starting'
        AND EXISTS (SELECT 1 FROM sends s WHERE s.delivery_id = d.id AND s.turn_id = d.turn_id)`, t.id))
        setDelivery(w, d.id, { state: 'running' })
      // "Guiar agora" pressed while it was starting or stopping waited first in line: it goes in now. Rows the person
      // holds (Stop, an edit, a refused steer) stay where they are.
      for (const d of many<Delivery>(db, `SELECT * FROM deliveries WHERE lane = ? AND state = 'queued' AND mode = 'steer'
        AND sender_kind = 'person' AND kind = 'message' AND (hold_reason IS NULL OR hold_reason = 'lane_busy')
        ORDER BY front DESC, pos, rowid`, t.lane)) route(w, getDelivery(db, d.id)!)
    }),

    sessionId: (sessionRowId, nativeId) => inTx((w) => {
      run(db, 'UPDATE sessions SET provider_session_id = ?, started = 1 WHERE id = ?', nativeId, sessionRowId)
      sessionChanged(w, sessionRowId)
    }),

    text: (turnId, chunk) => inTx((w) => {
      const t = active(turnId)
      if (!t || !chunk) return
      const m = one<Message>(db, `SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t.id)
      if (!m) addMessage(w, { conversation_id: t.conversation_id, author: 'agent', agent_id: t.agent_id, turn_id: t.id, text: chunk, status: 'streaming' })
      else {
        // The screen splits the text where a tool stood; whoever reads it whole (another bot, a preview, a copy) needs the break in it.
        const split = /\S$/.test(m.text) && /^\S/.test(chunk) && one(db, 'SELECT 1 FROM tool_calls WHERE turn_id = ? AND text_at = ?', t.id, m.text.length)
        const append = split ? `\n\n${chunk}` : chunk
        run(db, 'UPDATE messages SET text = text || ?, rev = rev + 1 WHERE id = ?', append, m.id)
        emit(w, conv(t.conversation_id), 'message.delta', { id: m.id, rev: m.rev + 1, append })
      }
      // Whitespace alone is not an answer: the turn stays un-acted so an empty bot reply still gets its one retry.
      if ((!t.acted && chunk.trim()) || !t.first_output_at)
        patch(db, 'turns', t.id, { acted: t.acted || (chunk.trim() ? 1 : 0), first_output_at: t.first_output_at ?? w.now })
    }),

    retract: (turnId, text) => inTx((w) => {
      const t = active(turnId)
      if (!t || !text) return
      const m = one<Message>(db, `SELECT * FROM messages WHERE turn_id = ? AND author = 'agent'`, t.id)
      if (!m || !m.text.endsWith(text)) return
      const next = m.text.slice(0, m.text.length - text.length)
      run(db, 'UPDATE messages SET text = ?, rev = rev + 1 WHERE id = ?', next, m.id)
      emit(w, conv(t.conversation_id), 'message.edited', { id: m.id, rev: m.rev + 1, text: next })
    }),

    tool: (turnId, e) => inTx((w) => {
      const t = active(turnId)
      if (!t) return
      const open = (JSON.parse(t.open_tools) as { id: string; name: string; summary?: string }[]).filter((x) => x.id !== e.id)
      if (e.phase === 'start') open.push({ id: e.id, name: e.name, ...(e.summary && { summary: e.summary }) })
      patch(db, 'turns', t.id, { open_tools: JSON.stringify(open), ...(e.phase === 'start' && { acted: 1,
        acted_outward: t.acted_outward || OUTWARD.has(e.kind), first_output_at: t.first_output_at ?? w.now }), ...(e.undoOutward && { acted_outward: 0 }) })
      const view = toolFact(w, t, e)
      if (e.phase === 'end') editedNow(w, t, e.id)
      // Built field by field: the event never carries the tool's input or output (ADR-042).
      emit(w, conv(t.conversation_id), 'tool.changed', { turnId: t.id, tool: { phase: e.phase, id: e.id, name: e.name, kind: e.kind,
        ...(e.summary && { summary: redact(e.summary) }), ...(e.ok !== undefined && { ok: e.ok }),
        ...(e.undoOutward && { undoOutward: true }), ...(e.denied && { denied: true }) }, view })
    }),

    answeredAhead: (turnId, asked) => answeredAhead(db, turnId, asked),

    request: (turnId, e) => inTx((w) => {
      const t = getTurn(db, turnId)
      if (!t) return ''
      const prev = one<{ id: string }>(db, 'SELECT id FROM attention WHERE turn_id = ? AND provider_request_id = ?', t.id, e.id)
      if (prev) return prev.id
      const id = randomUUID()
      const open = t.state === 'starting' || t.state === 'running' // stopping or over: deny at once
      insert(db, 'attention', { id, turn_id: t.id, conversation_id: t.conversation_id, kind: e.kind, provider_request_id: e.id,
        summary: e.summary, options: JSON.stringify(e.options ?? []), level: t.level,
        detail: JSON.stringify(e.questions ? { ...(isObj(e.detail) ? e.detail : {}), questions: e.questions } : e.detail ?? {}),
        state: open ? 'pending' : 'cancelled', closed_at: open ? null : w.now, expires_at: w.now + ctx.settings().attentionTtlMs,
        created_at: w.now, tool_id: e.toolId ?? null })
      if (!open) addEffect(w, 'answer', t.lane, { attentionId: id, turnId: t.id, requestId: e.id, allow: false, cancelled: true }, `answer:${id}`)
      emit(w, conv(t.conversation_id), 'attention.changed', { attention: attentionView(one<Attention>(db, 'SELECT * FROM attention WHERE id = ?', id)!) })
      return id
    }),

    requestGone: (turnId, id) => inTx((w) => {
      const a = one<Attention>(db, `SELECT * FROM attention WHERE turn_id = ? AND provider_request_id = ? AND state = 'pending'`, turnId, id)
      if (!a) return
      // No longer the tool's: it may run all the same (a hook allowed it), and its own end says how it went.
      const closed = { state: 'cancelled', closed_at: w.now, ...(a.kind === 'approval' && { tool_id: null }) } as const
      patch(db, 'attention', a.id, closed)
      emit(w, conv(a.conversation_id), 'attention.changed', { attention: attentionView({ ...a, ...closed }) })
    }),

    limits: (provider, windows, accountId = null) => {
      if (!windows.length) return
      const now = ctx.clock.now()
      const key = (w: LimitWindow) => `${w.mins}:${w.label ?? ''}`
      /** Unchanged: no event (codex repeats it often), except once a minute so "updated N min ago" stays true. */
      const aged = (login: string) => !!ctx.limitsAt && now - (ctx.limitsAt.get(login) ?? 0) >= 60_000
      /** The last reading with this one over it. Full before and clearly free now: a new plan, or an early reset. Once per change, and
       *  not at 99%: two sources that round differently must not resend a message over and over. */
      const read = (prev: LimitWindow[]) => {
        const byKey = new Map(prev.filter((w) => w.resetsAt === null || w.resetsAt > now).map((w) => [key(w), w]))
        for (const w of windows) {
          const was = byKey.get(key(w))
          // Claude rounds down in a turn and up when asked: one point less is the same number, not a step back.
          byKey.set(key(w), provider === 'claude' && was && was.usedPercent < 100 && was.usedPercent - w.usedPercent === 1 ? { ...w, usedPercent: was.usedPercent } : w)
        }
        const merged = [...byKey.values()].sort((a, b) => a.mins - b.mins || (a.label ?? '').localeCompare(b.label ?? ''))
        return { merged, freed: prev.some((w) => w.usedPercent >= 100) && merged.every((w) => w.usedPercent < 95) }
      }
      if (accountId !== null) {
        const mine = ctx.accountLimits?.()
        if (!mine) return
        const prev = mine.get(accountId) ?? []
        const { merged, freed } = read(prev)
        const same = JSON.stringify(prev) === JSON.stringify(merged)
        if (!same || aged(accountId)) {
          ctx.limitsAt?.set(accountId, now)
          if (!same) mine.set(accountId, merged)
          inTx((w) => emit(w, 'engine', 'account.changed', { accountId, provider }))
          if (freed) limitGone(ctx, provider, accountId)
        }
        // Whoever uses only extra accounts still sees the plan where the main one shows: it has none of its own.
        if (ctx.detected?.()[provider]?.login !== 'no') return
      }
      if (!ctx.limits) return
      const { merged, freed } = read(ctx.limits.get(provider) ?? [])
      const same = JSON.stringify(ctx.limits.get(provider) ?? []) === JSON.stringify(merged)
      if (same && !aged(provider)) return
      ctx.limitsAt?.set(provider, now)
      if (!same) ctx.limits.set(provider, merged)
      announceProviders(ctx, provider)
      if (freed && accountId === null) limitGone(ctx, provider, null)
    },

    usage: (turnId, u, cumulative) => inTx((w) => {
      const t = getTurn(db, turnId)
      if (!t) return
      const s = one<Session>(db, 'SELECT * FROM sessions WHERE id = ?', t.session_id)!
      // Cumulative = totals since the session began: this turn's share is the difference to the session's mark.
      const d = cumulative ? diffCumulative(u, s.usage_mark ? JSON.parse(s.usage_mark) : null) : u
      const est = d.costUsd !== undefined ? { costUsd: d.costUsd, ref: null } : estimate(u.model ?? t.model, d)
      const basis = d.costUsd !== undefined ? (d.costBasis ?? 'reported') : est ? 'estimated' : null
      const ex = one<Record<string, number | null>>(db, 'SELECT * FROM usage WHERE turn_id = ?', t.id)
      const add = (a: number | null | undefined, b: number | undefined) => (b === undefined ? (a ?? null) : (a ?? 0) + b)
      // Several reports in one turn add up. ponytail: a priced report after an unpriced one counts only itself.
      const cost = est?.costUsd ?? null
      const row: Record<string, V> = { context_tokens: d.contextTokens ?? ex?.context_tokens ?? null, cost_basis: basis,
        cost_usd: ex?.cost_usd == null ? cost : cost === null ? null : ex.cost_usd + cost, price_ref: est?.ref ?? null }
      for (const [k, col] of Object.entries(COLS)) row[col] = add(ex?.[col], d[k as keyof typeof COLS])
      if (ex) run(db, `UPDATE usage SET ${Object.keys(row).map((k) => `${k} = ?`).join(', ')} WHERE turn_id = ?`, ...Object.values(row), t.id)
      else insert(db, 'usage', { ...row, turn_id: t.id, agent_id: t.agent_id, conversation_id: t.conversation_id, session_id: t.session_id,
        provider: t.provider, model: t.model, call_kind: callKind(t.kind), at: w.now })
      patch(db, 'sessions', s.id, { usage_mark: cumulative ? JSON.stringify(u) : s.usage_mark,
        context_tokens: u.contextTokens ?? s.context_tokens, context_window: u.contextWindow ?? s.context_window,
        cache_expires_at: u.cacheTtlMs !== undefined ? w.now + u.cacheTtlMs : s.cache_expires_at })
      emit(w, conv(t.conversation_id), 'usage.recorded', { turnId: t.id, callKind: callKind(t.kind), usage: d })
      sessionChanged(w, s.id)
    }),

    ended: (turnId, e) => inTx((w) => {
      const t = active(turnId)
      if (!t) return
      endTurn(w, t, e)
      failpoint('turn.end.before_commit')
    }),

    lost: (turnId, e) => inTx((w) => {
      const t = active(turnId)
      if (t) lostTurn(w, t, e)
    }),

    slow: (turnId) => inTx((w) => {
      const t = getTurn(db, turnId)
      if (t) emit(w, conv(t.conversation_id), 'turn.slow', { turnId })
    }),

    quiet: (turnId, since) => inTx((w) => {
      const t = getTurn(db, turnId)
      if (t) emit(w, conv(t.conversation_id), 'turn.quiet', { turnId, since })
    }),

    todos: (turnId, items) => inTx((w) => {
      if (!getTurn(db, turnId)) return
      const list: TodoView[] = items.slice(0, MAX.todos).map((x) => ({ text: redact(String(x.text)).slice(0, MAX.questionText),
        state: x.state === 'active' || x.state === 'done' ? x.state : 'pending' }))
      setTurn(w, turnId, { todos: JSON.stringify(list) })
    }),

    steerRefused: (turnId, deliveryIds) => inTx((w) => {
      const t = getTurn(db, turnId)
      if (!t) return
      for (const id of deliveryIds) {
        const d = getDelivery(db, id)
        if (d?.turn_id !== t.id || (d.state !== 'running' && d.state !== 'starting')) continue
        run(db, 'DELETE FROM sends WHERE delivery_id = ? AND turn_id = ?', d.id, t.id) // never reached the model: may go again
        unsentSteer(w, t, d.id, t.stop_requested_at ? 'stopped' : 'steer_failed')
      }
    }),

    cpOpen: (turnId, at) => inTx(() => {
      const t = getTurn(db, turnId)
      if (!t || t.kind === 'compact') return false
      return Number(run(db, `INSERT OR IGNORE INTO checkpoints (turn_id, git_dir, root, shadow, state, at) VALUES (?, ?, ?, ?, 'pending', ?)`,
        turnId, at.gitDir, at.root, at.shadow, ctx.clock.now()).changes) === 1
    }),

    cpSet: (turnId, p) => inTx((w) => {
      const t = getTurn(db, turnId)
      if (!t || !one(db, 'SELECT 1 FROM checkpoints WHERE turn_id = ?', turnId)) return
      const up: Record<string, V> = { before: p.before, after: p.after, state: p.state, skip: p.skip,
        big: p.big && JSON.stringify(p.big), secret: p.secret && JSON.stringify(p.secret) }
      if (p.files) {
        run(db, 'DELETE FROM turn_files WHERE turn_id = ?', turnId)
        for (const f of p.files) insert(db, 'turn_files', { turn_id: turnId, path: f.path, status: f.status, old_path: f.old_path,
          added: f.added, removed: f.removed })
        Object.assign(up, { files: p.files.length, added: p.files.reduce((s, f) => s + (f.added ?? 0), 0),
          removed: p.files.reduce((s, f) => s + (f.removed ?? 0), 0) })
      }
      const set = Object.entries(up).filter(([, v]) => v !== undefined)
      if (set.length) run(db, `UPDATE checkpoints SET ${set.map(([k]) => `${k} = ?`).join(', ')} WHERE turn_id = ?`, ...set.map(([, v]) => v), turnId)
      const c = one<Checkpoint>(db, 'SELECT * FROM checkpoints WHERE turn_id = ?', turnId)!
      if (c.state !== 'pending') {
        const convRow = getConv(db, t.conversation_id)
        const rawTargets = many<{ target: string }>(db, `SELECT target FROM tool_calls WHERE turn_id = ?
          AND state = 'ok' AND verb IN ('create', 'edit') AND target IS NOT NULL ORDER BY started_at, rowid`, turnId).map((x) => x.target)
        const tfRows = many<{ path: string; status: string }>(db, 'SELECT path, status FROM turn_files WHERE turn_id = ?', turnId)
        const cpFiles = new Map(tfRows.map((x) => [cpPathKey(x.path), x.status]))
        const resolved = convRow ? resolveTurnFiles(convRow.cwd, rawTargets, c, cpFiles) : { changedFiles: [...new Set(rawTargets)].slice(0, 10), deletedFiles: [] }
        emit(w, conv(t.conversation_id), 'checkpoint.changed', {
          conversationId: t.conversation_id,
          turnId,
          cp: cpView(c),
          changedFiles: resolved.changedFiles,
          ...(resolved.deletedFiles.length > 0 && { deletedFiles: resolved.deletedFiles }),
        })
      }
    }),

    cpRaw: (commitId, rows) => inTx(() => {
      for (const r of rows) run(db, 'INSERT OR IGNORE INTO cp_raw (commit_id, path, blob) VALUES (?, ?, ?)', commitId, r.path, r.blob)
    }),

    // ponytail: tool ids are unique per provider session in practice; each id updates its newest row.
    toolCp: (toolIds, cp, wrote = []) => inTx((w) => {
      const rows = toolIds.flatMap((id) => {
        const r = one<{ turn_id: string; rowid: number }>(db, 'SELECT turn_id, rowid FROM tool_calls WHERE id = ? ORDER BY rowid DESC LIMIT 1', id)
        return r ? [{ id, ...r }] : []
      })
      if (!rows.length) return
      const t = getTurn(db, rows[0]!.turn_id)!, own = getConv(db, t.conversation_id)!
      const files = writtenByCommands(w, t, own.cwd, wrote)
      const before = files.length ? changedBy(db, t.id, own.cwd) : undefined
      const kept = JSON.stringify({ ...cp, ...(files.length && { w: files }) })
      for (const r of rows) run(db, 'UPDATE tool_calls SET cp = ? WHERE rowid = ?', kept, r.rowid)
      sameFile(w, t, own, new Map(files.map(fileIn(own.cwd)).filter(([k]) => !before!.has(k))))
      const c = one<Checkpoint>(db, 'SELECT * FROM checkpoints WHERE turn_id = ?', t.id)
      emit(w, conv(t.conversation_id), 'checkpoint.changed', { conversationId: t.conversation_id, turnId: t.id, cp: c ? cpView(c) : null,
        tools: rows.map((r) => ({ id: r.id, cp: toolCpView(cp) })) })
    }),

    rewindSet: (batchId, p) => inTx((w) => {
      if (!one(db, 'SELECT 1 FROM rewinds WHERE batch_id = ?', batchId)) return
      const final = ['done', 'refused', 'failed', 'undone'].includes(p.state)
      const up: Record<string, V> = { state: p.state, root: p.root, paths: p.paths && JSON.stringify(p.paths), backup: p.backup,
        error: p.error && JSON.stringify({ code: p.error.code, ...(p.error.paths && { paths: p.error.paths.map((x) => redact(x)) }) }),
        closed_at: final ? w.now : null }
      const set = Object.entries(up).filter(([, v]) => v !== undefined)
      run(db, `UPDATE rewinds SET ${set.map(([k]) => `${k} = ?`).join(', ')} WHERE batch_id = ?`, ...set.map(([, v]) => v), batchId)
      rewindChanged(w, batchId)
      if (final) requeueClosed(w, one<Rewind>(db, 'SELECT * FROM rewinds WHERE batch_id = ?', batchId)!.conversation_id, true)
    }),

    rewindDone: (batchId) => inTx((w) => {
      const r = one<Rewind>(db, `SELECT * FROM rewinds WHERE batch_id = ? AND state IN ('checking','restoring')`, batchId)
      if (r) finishRewind(w, r)
    }),

    rewindUndone: (batchId) => inTx((w) => {
      const r = one<Rewind>(db, `SELECT * FROM rewinds WHERE batch_id = ? AND state IN ('undoing','done','failed')`, batchId)
      if (r) undoRewind(w, r)
    }),

    passExpired: (attentionId) => inTx((w) => {
      const a = one<Attention>(db, `SELECT * FROM attention WHERE id = ? AND state = 'pending'`, attentionId)
      if (!a || openRewind(db, a.conversation_id)) return // the message that asks may be about to go: the next tick looks again
      patch(db, 'attention', a.id, { state: 'expired', decision: 'deny', closed_at: w.now })
      emit(w, conv(a.conversation_id), 'attention.changed', { attention: attentionView({ ...a, state: 'expired', decision: 'deny', closed_at: w.now }) })
      resumeCalls(w, a.turn_id)
    }),

    action: (conversationId, a) => inTx((w) => emit(w, conv(conversationId), 'action.changed', { conversationId, action: a })),
  }
}

// --- reads --------------------------------------------------------------------------------------------

const activeRests = (db: Db, now: number) => many<Rest>(db, 'SELECT * FROM rests WHERE until > ? ORDER BY provider, account_id, model', now)

function providersView(ctx: StoreCtx): ProviderStatus[] {
  const { db } = ctx
  const rests = activeRests(db, ctx.clock.now())
  const found = ctx.detected?.() ?? {}
  return PROVIDERS.flatMap((id): ProviderStatus[] => {
    const caps = ctx.caps(id)
    if (!caps) return []
    const d = found[id]
    const mine = rests.filter((r) => r.provider === id)
    const isFound = !!d?.found
    const login: ProviderStatus['login'] = d?.login ?? 'unknown'
    const status = !isFound ? 'missing' : login === 'no' || mine.some((r) => r.account_id === '' && r.reason === 'auth') ? 'needs_login' : caps.verified ? 'ok' : 'unverified'
    const probed = ctx.limitsProbed?.().has(id)
    // Signed in with a key, or out with no other account of it: a number read before says nothing now.
    const planless = d?.account === 'API' || (login === 'no' && !one(db, 'SELECT 1 FROM accounts WHERE provider = ?', id))
    const models = ctx.models?.(id) ?? (id === 'codex' && codexModels.length ? codexModelViews(codexModels) : undefined)
    const install = isFound ? (d?.install ?? 'unknown') : undefined
    const latest = ctx.latest?.(id)
    const plan = latest && install ? updatePlan(id, install) : null
    const updateUrl = latest ? PROVIDER_UPDATE_URL[id] : undefined
    const customLabel = kvGet<string>(db, `import:provider_label:${id}`)
    const dfltPrefs = getLoginPrefs(db, `default:${id}`)
    return [{ id, found: isFound, path: d?.path ?? null, ...(d?.pathError ? { pathError: d.pathError } : {}), ...(install ? { install } : {}), version: d?.version ?? null, testedVersion: TESTED[id]?.find((v) => v === d?.version) ?? TESTED[id]?.at(-1) ?? null,
      caps, status, rests: mine.map(restView), limits: planless ? [] : ctx.limits?.get(id) ?? [], ...(probed ? { limitsProbed: true } : {}), ...(ctx.limitsAt?.has(id) ? { limitsAt: ctx.limitsAt.get(id)! } : {}),
      login, account: d?.account ?? null, email: d?.email ?? null, ...(models?.length ? { models } : {}),
      ...(latest ? { latest, ...(plan ? { updateCommand: plan.command } : {}), ...(updateUrl ? { updateUrl } : {}) } : {}),
      ...(ctx.updateState?.(id) ? { update: ctx.updateState(id)! } : {}), modelPrefs: getModelPrefs(db, id),
      ...(ctx.setupState?.(id) ? { setup: ctx.setupState(id)! } : {}), ...(ctx.checking?.() ? { checking: true as const } : {}),
      ...(customLabel ? { label: customLabel } : {}), enabled: !!dfltPrefs.enabled, weight: dfltPrefs.weight, color: dfltPrefs.color }]
  })
}

/** Each provider as last announced. state() forgets one it served differently: whoever read that must hear of any change back. */
const announced = new WeakMap<Db, Map<ProviderId, string>>()

/** provider.changed for the providers (or only one) that differ from their last announcement. */
export function announceProviders(ctx: StoreCtx, only?: ProviderId): void {
  let last = announced.get(ctx.db)
  if (!last) announced.set(ctx.db, (last = new Map()))
  const news = providersView(ctx).filter((p) => (!only || p.id === only) && last.get(p.id) !== JSON.stringify(p))
  if (!news.length) return
  tx(ctx.db, () => {
    const w = begin(ctx)
    for (const provider of news) emit(w, 'engine', 'provider.changed', { provider })
  })
  for (const p of news) last.set(p.id, JSON.stringify(p))
}

type ToolMark = { rowid: number; at: number }
type ToolMarks = { last: ToolMark; verbs: Map<ToolVerb, ToolMark> }
const newer = (a: ToolMark, b: ToolMark | undefined) => !b || a.at > b.at || (a.at === b.at && a.rowid > b.rowid)
/** Per conversation, its newest tool call and the newest of each verb. A tool call is never deleted, and its turn, name, verb
 *  and start never change, so each read only adds the rows above the last one seen. */
const toolMarks = new WeakMap<Db, { rowid: number; byConv: Map<string, ToolMarks> }>()
function recentTools(db: Db): Map<string, ToolMarks> {
  let seen = toolMarks.get(db)
  if (!seen) toolMarks.set(db, (seen = { rowid: 0, byConv: new Map() }))
  for (const r of many<{ conversation_id: string; rowid: number; name: string; verb: ToolVerb; at: number }>(db,
    `SELECT t.conversation_id, tc.rowid, tc.name, tc.verb, tc.started_at at
     FROM tool_calls tc ${seen.rowid ? 'NOT INDEXED' : 'INDEXED BY tool_calls_recent'} CROSS JOIN turns t ON t.id = tc.turn_id
     WHERE tc.rowid > ?`, seen.rowid)) {
    seen.rowid = Math.max(seen.rowid, r.rowid)
    if (isNeutralTool(r.name)) continue
    const c = seen.byConv.get(r.conversation_id)
    if (!c) seen.byConv.set(r.conversation_id, { last: r, verbs: new Map([[r.verb, r]]) })
    else {
      if (newer(r, c.last)) c.last = r
      if (newer(r, c.verbs.get(r.verb))) c.verbs.set(r.verb, r)
    }
  }
  return seen.byConv
}

/** What the person must be told about our own files that did not open (durable.ts). */
function lostView(dataDir: string | undefined): Pick<StateView['engine'], 'lost'> {
  const files = dataDir ? lostFiles(dataDir) : []
  return files.length ? { lost: [...new Set(files.map((f) => (f === 'keys.json' ? 'keys' as const : 'connectors' as const)))] } : {}
}

export function state(ctx: StoreCtx): StateView {
  const { db } = ctx
  const now = ctx.clock.now()
  const rec = one<{ data: string }>(db, `SELECT data FROM events WHERE stream = 'engine' AND type = 'engine.recovered' ORDER BY seq DESC LIMIT 1`)
  const providers = providersView(ctx)
  for (const p of providers) if (announced.get(db)?.get(p.id) !== JSON.stringify(p)) announced.get(db)?.delete(p.id)
  const prsByConv = new Map<string, ConversationPrView[]>()
  const watches = prWatches(db)
  for (const r of many<ConvPr>(db, 'SELECT * FROM conv_prs ORDER BY created_at DESC, rowid DESC')) {
    const item: ConversationPrView = prView(r, watches.get(r.conversation_id))
    const list = prsByConv.get(r.conversation_id)
    if (list) list.push(item)
    else prsByConv.set(r.conversation_id, [item])
  }
  // Hand-offs: the providers a conversation's retired sessions ran on, oldest first (the sidebar row shows them behind the current one).
  const ranOn = new Map<string, ProviderId[]>()
  for (const r of many<{ conversation_id: string; provider: ProviderId }>(db, `SELECT conversation_id, provider FROM sessions WHERE state = 'retired' ORDER BY created_at, rowid`)) {
    const list = ranOn.get(r.conversation_id)
    if (!list) ranOn.set(r.conversation_id, [r.provider])
    else if (!list.includes(r.provider)) list.push(r.provider)
  }
  const providerOfAgent = new Map(many<{ id: string; provider: ProviderId | '' }>(db, 'SELECT id, provider FROM agents').map((a) => [a.id, a.provider]))
  // Orchestration telemetry per conversation (batched, no N+1): context usage, recent tool verbs/step, cost, and [Do chat "..."] handoffs.
  const ctxByConv = new Map<string, { tokens: number | null; window: number | null }>()
  for (const r of many<{ conversation_id: string; context_tokens: number | null; context_window: number | null }>(
    db,
    `SELECT conversation_id, context_tokens, context_window FROM sessions
     WHERE context_tokens IS NOT NULL OR context_window IS NOT NULL
     ORDER BY (state = 'open') DESC, created_at DESC, rowid DESC`,
  )) {
    if (!ctxByConv.has(r.conversation_id)) ctxByConv.set(r.conversation_id, { tokens: r.context_tokens, window: r.context_window })
  }
  const toolsByConv = recentTools(db)
  const activeByConv = new Map<string, { turn: TurnView; at: number }[]>()
  for (const t of many<Turn>(db, `SELECT * FROM turns WHERE state IN ${ACTIVE} ORDER BY rowid`))
    activeByConv.set(t.conversation_id, [...(activeByConv.get(t.conversation_id) ?? []), { turn: turnView(t, now), at: t.created_at }])
  // Prepared once for all conversations. The step's target is read each time: it can arrive after the tool started.
  const stepOf = db.prepare('SELECT name, target FROM tool_calls WHERE rowid = ?')
  const lastTextOf = db.prepare(`SELECT author, substr(text, 1, 300) text FROM messages
    WHERE conversation_id = ? AND kind = 'text' AND deleted_batch IS NULL AND text <> '' ORDER BY n DESC LIMIT 1`)
  const lastTurnOf = db.prepare('SELECT state, end_reason, created_at, ended_at FROM turns WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
  // The end of the chat only: the warning belongs to its last turn, and old chats are not asked.
  const sameFileOf = db.prepare(`SELECT json_extract(meta, '$.params.file') file, json_extract(meta, '$.params.name') name, json_extract(meta, '$.params.chat') chat
    FROM (SELECT kind, meta, created_at, n FROM messages WHERE conversation_id = ? AND deleted_batch IS NULL ORDER BY n DESC LIMIT 30)
    WHERE kind = 'notice' AND created_at >= ? AND json_extract(meta, '$.code') = 'same_file' ORDER BY n DESC LIMIT 1`)
  const costByConv = new Map<string, number>()
  for (const r of many<{ conversation_id: string; total: number }>(
    db,
    `SELECT conversation_id, sum(cost_usd) total FROM usage WHERE conversation_id IS NOT NULL AND cost_usd IS NOT NULL GROUP BY conversation_id`,
  )) {
    if (r.total > 0) costByConv.set(r.conversation_id, r.total)
  }
  const handoffByConv = new Map<string, { from: string; summary: string; at: number }>()
  for (const r of many<{ conversation_id: string; text: string; created_at: number }>(
    db,
    `SELECT conversation_id, substr(text, 1, 300) text, created_at FROM messages INDEXED BY messages_do_chat
     WHERE author = 'person' AND kind = 'text' AND deleted_batch IS NULL AND substr(text, 1, 10) = '[Do chat "'
     ORDER BY n DESC`,
  )) {
    if (handoffByConv.has(r.conversation_id)) continue
    const m = /^\[Do chat "(.*)"\]\n/.exec(r.text)
    if (!m) continue
    const summary = previewOf(r.text.slice(m[0].length)).slice(0, 90)
    handoffByConv.set(r.conversation_id, { from: m[1]!, summary, at: r.created_at })
  }
  // Sidebar numbers come from visible text messages only; unread mirrors countsAsUnread() (shared/views.ts) plus n > read_n.
  const conversations = many<Conversation & { last_at: number | null; queued: number; unread: number; attn: number }>(db, `SELECT c.*,
      (SELECT max(created_at) FROM messages m WHERE m.conversation_id = c.id AND m.kind = 'text' AND m.deleted_batch IS NULL) last_at,
      (SELECT count(*) FROM deliveries d WHERE d.conversation_id = c.id AND d.state = 'queued') queued,
      (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id AND m.author = 'agent' AND m.kind = 'text'
        AND m.deleted_batch IS NULL AND m.n > c.read_n AND trim(m.text) <> '${QUIET_MARK}') unread,
      (SELECT count(*) FROM attention a WHERE a.conversation_id = c.id AND a.state = 'pending') attn
    FROM conversations c WHERE c.deleted_at IS NULL ORDER BY coalesce(last_at, c.created_at) DESC, c.id`).map((c) => {
    const atWork = activeByConv.get(c.id) ?? [], main = mainTurn(atWork.map((x) => x.turn), c.agent_id)
    const last = lastTextOf.get(c.id) as { author: Message['author']; text: string } | undefined
    const lastTurn = lastTurnOf.get(c.id) as { state: TurnState; end_reason: TurnEndReason | null; created_at: number; ended_at: number | null } | undefined
    const ctxInfo = ctxByConv.get(c.id)
    const toolInfo = toolsByConv.get(c.id)
    const step = toolInfo && stepOf.get(toolInfo.last.rowid) as { name: string; target: string | null }
    const handoffInfo = handoffByConv.get(c.id)
    const cost = costByConv.get(c.id)
    const sameFile = lastTurn && lastTurn.created_at > now - 7 * 86_400_000 ? sameFileOf.get(c.id, lastTurn.created_at) as StateView['conversations'][number]['sameFile'] : undefined
    return { ...convView(c), createdAt: c.created_at, lastMessageAt: c.last_at, queued: c.queued, ...(main && { activeTurn: main, turnStartedAt: atWork.find((x) => x.turn === main)!.at }),
      ...(atWork.length > 1 && { activeTurns: atWork }),
      unread: c.unread, preview: last ? previewOf(last.text) : '', previewAuthor: last?.author ?? null,
      pendingAttention: c.attn, ...(c.attn > 0 && isWorker({ channel: c.channel }) && { asks: many<Attention>(db, `SELECT * FROM attention WHERE conversation_id = ? AND state = 'pending' ORDER BY created_at, rowid`, c.id).map(attentionView) }),
      lastTurn: lastTurn ? badEnd(lastTurn.state, lastTurn.end_reason) : null,
      ...(lastTurn?.ended_at != null && { lastTurnMs: Math.max(0, lastTurn.ended_at - lastTurn.created_at) }),
      ...(ctxInfo && { contextTokens: ctxInfo.tokens, contextWindow: ctxInfo.window }),
      ...(toolInfo && { toolVerbs: [...toolInfo.verbs].sort(([, a], [, b]) => (newer(a, b) ? -1 : 1)).slice(0, 5).map(([v]) => v) }),
      ...(step && { lastStep: stepLabel(step.name, step.target) }),
      ...(handoffInfo ? { handoff: handoffInfo } : {}),
      ...(cost !== undefined ? { costUsd: cost } : {}),
      ...(sameFile && { sameFile: { ...sameFile } }),
      prs: prsByConv.get(c.id) ?? [], ...((p) => (p.length ? { prior: p } : {}))((ranOn.get(c.id) ?? []).filter((x) => x !== providerOfAgent.get(c.agent_id))) }
  })
  return {
    engine: { runId: kvGet<Lease>(db, KV.lease)?.runId ?? '', version: pkg.version, recovered: rec ? JSON.parse(rec.data) : null, ...(ctx.replaced && { replaced: ctx.replaced }), ...lostView(ctx.dataDir) },
    settings: settingsView(ctx.settings(), worktreesDir(ctx)),
    agents: many<Agent & { peer_name: string | null }>(db, `SELECT a.*, p.name peer_name FROM agents a
      LEFT JOIN share_people p ON p.id = a.peer_person_id ORDER BY a.created_at, a.id`).map(agentView),
    providers,
    projects: many<Project>(db, 'SELECT * FROM projects ORDER BY created_at, id').map(projectView),
    conversations,
    seq: maxSeq(db),
    routines: many<Routine>(db, 'SELECT r.* FROM routines r JOIN conversations c ON c.id = r.conversation_id WHERE c.deleted_at IS NULL ORDER BY r.created_at, r.id').map((r) => routineView(ctx, r)),
    accounts: many<Account>(db, 'SELECT * FROM accounts ORDER BY created_at, id').map((x): AccountView => {
      const l = ctx.logins?.().get(x.id), si = ctx.signIns?.().get(x.id), lim = ctx.accountLimits?.().get(x.id), at = ctx.limitsAt?.get(x.id)
      const lp = getLoginPrefs(db, x.id)
      return { id: x.id, provider: x.provider, label: x.label, folder: accountHome(ctx, x.id), login: l?.login ?? 'unknown', plan: l?.plan ?? null,
        email: l?.email ?? null, enabled: !!lp.enabled, color: lp.color, weight: lp.weight,
        ...(si ? { signingIn: si } : {}), ...(lim?.length && l?.plan !== 'API' ? { limits: lim, ...(at ? { limitsAt: at } : {}) } : {}) }
    }),
    defaultSignIn: Object.fromEntries([...(ctx.signIns?.() ?? new Map())].filter(([k]) => k.startsWith('default:')).map(([k, v]) => [k.slice(8), v])),
    personalTeam: getPersonalTeam(db),
  }
}

export function conversationSnapshot(ctx: StoreCtx, id: string, before?: number, limit = 50): Snapshot | null {
  const { db } = ctx
  const now = ctx.clock.now()
  const c = getConv(db, id)
  if (!c) return null
  type SnapshotMsg = Message & { author_dev_name: string | null; author_dev_role: DeviceRole | null }
  const rows = many<SnapshotMsg>(db, `SELECT m.*, d.name author_dev_name, d.role author_dev_role
    FROM messages m LEFT JOIN devices d ON d.id = m.author_device_id
    WHERE m.conversation_id = ? AND m.n < ? AND m.deleted_batch IS NULL ORDER BY m.n DESC LIMIT ?`,
    id, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
  const page = rows.slice(0, limit).reverse()
  const hasMore = rows.length > limit
  const agent = getAgent(db, c.agent_id)!
  const active = many<Turn>(db, `SELECT * FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE} ORDER BY rowid`, c.id).map((x) => turnView(x, now))
  const eff = effectiveAgent(db, agent, c)
  const s = eff.provider ? one<Session>(db, `SELECT * FROM sessions WHERE conversation_id = ? AND agent_id = ? AND provider = ? AND state = 'open'`,
    c.id, agent.id, eff.provider) : undefined
  const mids = page.map((m) => m.id)
  const files = new Map<string, Attachment[]>()
  for (const a of mids.length ? many<Attachment>(db, `SELECT * FROM attachments WHERE message_id IN (${mids.map(() => '?').join(',')})
    ORDER BY rowid`, ...mids) : []) files.set(a.message_id!, [...(files.get(a.message_id!) ?? []), a])
  // The page's turns: the ones that wrote its messages and the ones that delivered them, plus the active ones.
  const turnIds = [...new Set([...page.flatMap((m) => (m.turn_id ? [m.turn_id] : [])), ...active.map((x) => x.id),
    ...(mids.length ? many<{ id: string }>(db, `SELECT DISTINCT s.turn_id id FROM sends s JOIN deliveries d ON d.id = s.delivery_id
      WHERE d.message_id IN (${mids.map(() => '?').join(',')})`, ...mids).map((r) => r.id) : [])])]
  const turns = summaries(db, turnIds)
  const live = turns.filter((x) => ACTIVE_TURN.has(x.state) || x.state === 'failed').map((x) => x.id)
  // Per person message: its delivery (queue position, how it steered) and whether it opened its turn.
  const dels = new Map(mids.length ? many<Delivery & { head: string | null; prev: string | null }>(db, `SELECT d.*, t.delivery_id head,
      (SELECT p.end_reason FROM turns p WHERE p.lane = t.lane AND p.rowid < t.rowid ORDER BY p.rowid DESC LIMIT 1) prev
    FROM deliveries d LEFT JOIN turns t ON t.id = d.turn_id WHERE d.sender_kind = 'person' AND d.message_id IN (${mids.map(() => '?').join(',')})`,
  ...mids).map((d) => [d.message_id!, d]) : [])
  const starts = turnStarts(db, [...new Set([...dels.values()].flatMap((d) => (d.turn_id ? [d.turn_id] : [])))])
  const view = (m: SnapshotMsg): MessageView => {
    const authorDevice = m.author_device_id && m.author_dev_name && m.author_dev_role
      ? { id: m.author_device_id, name: m.author_dev_name, role: m.author_dev_role }
      : undefined
    const v = msgView(m, (files.get(m.id) ?? []).map((a) => attachmentView(a)), authorDevice)
    const d = m.author === 'person' ? dels.get(m.id) : undefined
    if (!d) return v
    const steered = steerRule(d, d.head, d.prev)
    return { ...v, qpos: d.pos, ...(steered && { steered }), ...((d.first_turn_id ?? d.turn_id) && { deliveredIn: (d.first_turn_id ?? d.turn_id)! }),
      ...(d.turn_id && starts.get(d.turn_id) === m.n && { turnStart: true as const }) }
  }
  const rw = one<Rewind>(db, 'SELECT * FROM rewinds WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', c.id)
  const rwv = rw && rewindView(db, rw)
  return {
    seq: maxSeq(db),
    conversation: convView(c),
    messages: page.map(view),
    hasMore,
    // Open deliveries, plus uncertain ones and failed ones that never acted, not yet resent (they carry "send again").
    queue: many<Delivery>(db, `SELECT * FROM deliveries d WHERE conversation_id = ? AND (state IN ('queued','starting','running')
      OR ((state = 'interrupted' AND reason = 'uncertain' OR state = 'failed' AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = d.turn_id
        AND t.acted = 1)) AND NOT EXISTS (SELECT 1 FROM deliveries r WHERE r.parent_id = d.id AND r.kind = 'message')
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = d.message_id AND m.deleted_batch IS NOT NULL)))
      ORDER BY front DESC, pos, rowid`, id).map((d) => queueView(d, db)),
    rewind: rwv && (['checking', 'restoring', 'undoing'].includes(rwv.state) || rwv.undoable) ? rwv : null,
    turn: mainTurn(active, c.agent_id),
    active,
    attention: many<Attention>(db, `SELECT * FROM attention WHERE conversation_id = ? AND (state = 'pending' OR granted IS NOT NULL
      OR turn_id IN (${turnIds.map(() => '?').join(',') || 'NULL'})) ORDER BY created_at`, id, ...turnIds).map(attentionView),
    session: s ? sessionView(db, s, now) : null,
    rests: activeRests(db, now).map(restView),
    turns,
    tools: toolRows(db, live),
    project: c.project_id ? projectView(one<Project>(db, 'SELECT * FROM projects WHERE id = ?', c.project_id)!) : null,
  }
}

const cpPathKey = (p: string): string => (process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p.replace(/\\/g, '/'))

function fileExistsAt(cwd: string, target: string): boolean {
  const abs = path.isAbsolute(target) ? target : path.resolve(cwd, target)
  try {
    return fs.statSync(abs).isFile()
  } catch {
    return false
  }
}

function relToRoot(root: string, cwd: string, target: string): string | null {
  const abs = path.isAbsolute(target) ? target : path.resolve(cwd, target)
  const r = path.relative(folderKey(root), folderKey(abs))
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return null
  const raw = path.relative(path.resolve(root), path.resolve(abs))
  const chosen = !raw || raw.startsWith('..') || path.isAbsolute(raw) ? r : raw
  return chosen.split(path.sep).join('/')
}

/**
 * Filters a finished turn's changedFiles:
 * - Files that exist on disk stay in changedFiles.
 * - Files deleted later (missing on disk, but captured in the turn's checkpoint with status != 'D') stay in changedFiles
 *   and are also listed in deletedFiles so the UI renders them as removed + recoverable read-only.
 * - Temporary helper files created and deleted in the same turn (missing on disk and not in the checkpoint) are dropped.
 */
function resolveTurnFiles(
  cwd: string,
  rawTargets: readonly string[],
  cp: Checkpoint | undefined,
  cpFiles: ReadonlyMap<string, string>,
): { changedFiles: string[]; deletedFiles: string[] } {
  const cpOk = cp?.state === 'ok' && !!cp.after
  const changedFiles: string[] = []
  const deletedFiles: string[] = []
  const seen = new Set<string>()
  for (const target of rawTargets) {
    if (!target || seen.has(target)) continue
    seen.add(target)
    if (fileExistsAt(cwd, target)) {
      changedFiles.push(target)
    } else if (cpOk) {
      const rel = relToRoot(cp.root, cwd, target)
      const status = rel ? cpFiles.get(cpPathKey(rel)) : undefined
      if (status && status !== 'D') {
        changedFiles.push(target)
        deletedFiles.push(target)
      }
    }
    if (changedFiles.length >= 10) break
  }
  return { changedFiles, deletedFiles }
}

/** One summary per turn for the timeline. A turn whose reply was deleted, or whose messages are all deleted, is left out. */
export function summaries(db: Db, turnIds: string[]): TurnSummaryView[] {
  if (!turnIds.length) return []
  const q = turnIds.map(() => '?').join(',')
  const tools = many<{ turn_id: string; name: string; verb: ToolVerb; n: number; failed: number; denied: number; cut: number; last: number }>(db,
    `SELECT turn_id, name, verb, count(*) n, sum(state = 'failed') failed, sum(state = 'denied') denied, sum(state = 'cut') cut, max(text_at) last
     FROM tool_calls WHERE turn_id IN (${q}) GROUP BY turn_id, name, verb`, ...turnIds)
  const changed = many<{ turn_id: string; target: string }>(db, `SELECT turn_id, target FROM tool_calls WHERE turn_id IN (${q})
    AND state = 'ok' AND verb IN ('create', 'edit') AND target IS NOT NULL ORDER BY started_at, rowid`, ...turnIds)
  // Anchor: the newest visible message this turn delivered (sends -> deliveries.message_id -> messages.n). A native steer
  // went into a turn already under way: it sits inside the turn, so it never pulls the turn's block down to itself.
  const anchors = new Map(many<{ turn_id: string; n: number | null; total: number }>(db, `SELECT s.turn_id, max(CASE WHEN m.deleted_batch
    IS NULL THEN m.n END) n, count(m.n) total FROM sends s JOIN deliveries d ON d.id = s.delivery_id JOIN messages m ON m.id = d.message_id
    JOIN turns t ON t.id = s.turn_id WHERE s.turn_id IN (${q}) AND NOT (d.mode = 'steer' AND t.delivery_id <> d.id)
    GROUP BY s.turn_id`, ...turnIds).map((r) => [r.turn_id, r]))
  const cpRows = new Map(many<Checkpoint>(db, `SELECT * FROM checkpoints WHERE turn_id IN (${q})`, ...turnIds).map((c) => [c.turn_id, c]))
  const turnFileRows = many<{ turn_id: string; path: string; status: string }>(db, `SELECT turn_id, path, status FROM turn_files WHERE turn_id IN (${q})`, ...turnIds)
  const cpFilesByTurn = new Map<string, Map<string, string>>()
  for (const tf of turnFileRows) {
    let m = cpFilesByTurn.get(tf.turn_id)
    if (!m) {
      m = new Map<string, string>()
      cpFilesByTurn.set(tf.turn_id, m)
    }
    m.set(cpPathKey(tf.path), tf.status)
  }
  const replies = new Map(many<{ turn_id: string; n: number; deleted_batch: string | null }>(db, `SELECT turn_id, n, deleted_batch
    FROM messages WHERE author = 'agent' AND turn_id IN (${q})`, ...turnIds).map((r) => [r.turn_id, r]))
  const turnRows = many<Turn>(db, `SELECT * FROM turns WHERE id IN (${q}) ORDER BY created_at, rowid`, ...turnIds)
  const convIds = [...new Set(turnRows.map((t) => t.conversation_id))]
  const cwdByConv = new Map(convIds.length
    ? many<{ id: string; cwd: string }>(db, `SELECT id, cwd FROM conversations WHERE id IN (${convIds.map(() => '?').join(',')})`, ...convIds).map((c) => [c.id, c.cwd])
    : [])
  return turnRows.flatMap((t) => {
    const a = anchors.get(t.id)
    const r = replies.get(t.id)
    if ((r && r.deleted_batch) || (!r && a?.total && a.n === null)) return []
    const allMine = tools.filter((x) => x.turn_id === t.id)
    const mine = allMine.filter((x) => !isNeutralTool(x.name))
    const counts: Partial<Record<ToolVerb, number>> = {}
    // Denied ones never ran; cut ones never finished (cut while running, or their request cancelled): neither 'ran'.
    for (const x of mine) if (x.n > x.denied + x.cut) counts[x.verb] = (counts[x.verb] ?? 0) + x.n - x.denied - x.cut
    const lastTextAt = allMine.reduce<number | null>((m, x) => Math.max(m ?? 0, x.last), null)
    const logged = allMine.some((x) => x.n > x.failed + x.denied + x.cut && isLogEntryTool(x.name))
    const rawTargets = changed.filter((x) => x.turn_id === t.id).map((x) => x.target)
    const cpRow = cpRows.get(t.id)
    const cwd = cwdByConv.get(t.conversation_id)
    const files = !ACTIVE_TURN.has(t.state) && cwd
      ? resolveTurnFiles(cwd, rawTargets, cpRow, cpFilesByTurn.get(t.id) ?? new Map())
      : { changedFiles: [...new Set(rawTargets)].slice(0, 10), deletedFiles: [] }
    return [{ id: t.id, provider: t.provider, model: t.model, kind: t.kind, agentId: t.agent_id, anchorN: a?.n ?? r?.n ?? null, state: t.state, endReason: t.end_reason, failure: t.failure ? JSON.parse(t.failure) : null,
      startedAt: t.created_at, endedAt: t.ended_at, counts, failed: mine.reduce((s, x) => s + x.failed, 0),
      denied: mine.reduce((s, x) => s + x.denied, 0), steps: mine.reduce((s, x) => s + x.n, 0), lastTextAt,
      changedFiles: files.changedFiles, ...(files.deletedFiles.length > 0 && { deletedFiles: files.deletedFiles }),
      ...(logged && { logged: true }),
      plan: t.plan === 1, todos: t.todos ? JSON.parse(t.todos) : null, cp: cpRow ? cpView(cpRow) : null }]
  })
}

/** Usage over the last `days`, grouped by day in the viewer's zone (tzOffsetMin = local minus UTC, e.g. -180). */
export function usageReport(ctx: StoreCtx, q: { days: number; tzOffsetMin: number; hourly?: boolean }): UsageReport {
  const since = windowStart(ctx.clock.now(), q.days, q.tzOffsetMin)
  const shift = `(at + ${Math.trunc(q.tzOffsetMin) * 60_000}) / 1000, 'unixepoch'`
  const day = `strftime('%Y-%m-%d', ${shift})`
  const tok = 'coalesce(sum(input), 0) input, coalesce(sum(output), 0) output, coalesce(sum(cache_read), 0) cacheRead, coalesce(sum(cache_write), 0) cacheWrite, coalesce(sum(cost_usd), 0) costUsd'
  const calls = Object.fromEntries((['agent', 'continue', 'retry', 'fallback', 'compact', 'platform'] as const).map((k) => [k, 0])) as UsageReport['calls']
  for (const r of many<{ k: CallKind; n: number }>(ctx.db, 'SELECT call_kind k, count(*) n FROM usage WHERE at >= ? GROUP BY k', since)) calls[r.k] = r.n
  return {
    byAgent: many<UsageReport['byAgent'][number]>(ctx.db, `SELECT agent_id agentId, model, count(*) turns, coalesce(sum(input), 0) input,
      coalesce(sum(output), 0) output, coalesce(sum(cache_read), 0) cacheRead, coalesce(sum(cache_write), 0) cacheWrite,
      coalesce(sum(cost_usd), 0) costUsd, sum(cost_usd IS NULL) unknownCost FROM usage WHERE at >= ? GROUP BY agent_id, model
      ORDER BY costUsd DESC, agentId`, since).map((r) => ({ ...r })),
    byDay: many<UsageReport['byDay'][number]>(ctx.db, `SELECT ${day} day, coalesce(sum(cost_usd), 0) costUsd, count(*) turns, coalesce(sum(input), 0) input,
      coalesce(sum(output), 0) output, coalesce(sum(cache_read), 0) cacheRead, coalesce(sum(cache_write), 0) cacheWrite
      FROM usage WHERE at >= ? GROUP BY day ORDER BY day`, since).map((r) => ({ ...r })),
    // Per project (a conversation without one counts as null); usage rows outlive conversations, so a gone one is null too.
    byProject: many<NonNullable<UsageReport['byProject']>[number]>(ctx.db, `SELECT c.project_id projectId, count(*) turns,
      coalesce(sum(u.input), 0) + coalesce(sum(u.output), 0) tokens, coalesce(sum(u.cost_usd), 0) costUsd
      FROM usage u LEFT JOIN conversations c ON c.id = u.conversation_id WHERE u.at >= ? GROUP BY c.project_id ORDER BY costUsd DESC, tokens DESC`, since).map((r) => ({ ...r })),
    // Usage page: per provider (sessions = distinct conversations) and per period x provider; hourly keys are local "YYYY-MM-DDTHH".
    sessions: one<{ n: number }>(ctx.db, 'SELECT count(DISTINCT conversation_id) n FROM usage WHERE at >= ?', since)?.n ?? 0,
    byProvider: many<NonNullable<UsageReport['byProvider']>[number]>(ctx.db, `SELECT provider, count(DISTINCT conversation_id) sessions, ${tok},
      sum(cost_usd IS NULL) unknownCost FROM usage WHERE at >= ? GROUP BY provider`, since).map((r) => ({ ...r })),
    byPeriod: many<NonNullable<UsageReport['byPeriod']>[number]>(ctx.db, `SELECT ${q.hourly ? `strftime('%Y-%m-%dT%H', ${shift})` : day} period, provider, ${tok}
      FROM usage WHERE at >= ? GROUP BY period, provider ORDER BY period`, since).map((r) => ({ ...r })),
    calls,
    helper: helperUsageReport(ctx.db, { now: ctx.clock.now(), days: q.days, tzOffsetMin: q.tzOffsetMin }),
  }
}
