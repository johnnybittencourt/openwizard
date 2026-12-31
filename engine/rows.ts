// Rows shared by the store, recovery, the runtime and the scheduler: SQL helpers, the views the events carry,
// and the small writes that keep a projection and its event together (call them inside a transaction).
import { TYPED } from '../shared/agentTools.js'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import type { SQLInputValue } from 'node:sqlite'
import { normalizeTeam, parseTeam } from '../shared/team.js'
import type { Clock } from './clock.js'
import { appendEvent, type Db } from './db.js'
import type { AuthContext } from './devices.js'
import {
  ACTIVE_TURN, type Agent, type Attention, type AttentionView, type Conversation, type ConversationPrView, type ConversationView, type ConvPr, type Delivery,
  type DeliveryState, type EffectKind, type EffectPayload, type EventData, type EventStream, type EventType, KV, lane, MAX,
  type Message, type MessageAuthorDevice, type MessageView, MS, type Notice, type QueueItemView, type Rest, type RestView, type Session,
  type SessionRetiredReason, type SessionView, type Settings, type AgentView, type TeamConfig, type Turn, type TurnView, type Attachment,
  type AttachmentView, type Project, type ProjectView, type ToolCall, type ToolView, type Checkpoint, type CheckpointView,
  type Rewind, type RewindView, type ToolCp, type ViewSettings,
} from './model.js'

// --- folders ------------------------------------------------------------------------------------------

/** Folder identity: resolved, case-folded where the file system is (Windows). */
export const folderKey = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
/** a is b or inside b (folder keys). */
export function within(a: string, b: string): boolean {
  const [x, y] = [folderKey(a), folderKey(b)]
  return x === y || x.startsWith(y.endsWith(path.sep) ? y : y + path.sep)
}
/** One folder contains the other (or they are the same). */
export const overlaps = (a: string, b: string): boolean => within(a, b) || within(b, a)
/** A name as a branch/folder piece: NFKD, accents dropped, [a-z0-9-], at most 40; '' when nothing is left. */
export const slug = (s: string): string => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '')
/** Where a conversation's worktree lives: <worktreesDir>/<project slug>-<project id 8>/<conversation id>. The whole id
 *  (at most 128 of [\w-]): the folder is the worktree's identity, so two conversations never share one. */
export const worktreeDir = (worktreesDir: string, project: Pick<Project, 'id' | 'name'>, convId: string): string =>
  path.join(worktreesDir, `${slug(project.name) || 'projeto'}-${project.id.slice(0, 8)}`, convId)

// --- sql helpers --------------------------------------------------------------------------------------

export type V = SQLInputValue | undefined | boolean
export const sv = (x: V): SQLInputValue => (x === undefined ? null : typeof x === 'boolean' ? Number(x) : x)
export const one = <T>(db: Db, sql: string, ...a: V[]) => db.prepare(sql).get(...a.map(sv)) as T | undefined
export const many = <T>(db: Db, sql: string, ...a: V[]) => db.prepare(sql).all(...a.map(sv)) as T[]
export const run = (db: Db, sql: string, ...a: V[]) => db.prepare(sql).run(...a.map(sv))
export function insert(db: Db, table: string, row: Record<string, V>): void {
  const k = Object.keys(row)
  run(db, `INSERT INTO ${table} (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`, ...k.map((x) => row[x]))
}
export function patch(db: Db, table: string, id: string | number, p: Record<string, V>): void {
  const k = Object.keys(p)
  run(db, `UPDATE ${table} SET ${k.map((x) => `${x} = ?`).join(', ')} WHERE id = ?`, ...k.map((x) => p[x]), id)
}
/** SQL list of the active turn states (ACTIVE_TURN). */
export const ACTIVE = `(${[...ACTIVE_TURN].map((x) => `'${x}'`).join(',')})`
export const maxSeq = (db: Db) => one<{ s: number | null }>(db, 'SELECT max(seq) s FROM events')!.s ?? 0
export const kvGet = <T>(db: Db, key: string) => {
  const r = one<{ value: string }>(db, 'SELECT value FROM kv WHERE key = ?', key)
  return r ? (JSON.parse(r.value) as T) : undefined
}
export const kvSet = (db: Db, key: string, val: unknown): void =>
  void db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(val))
export const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

// --- views --------------------------------------------------------------------------------------------

export const msgView = (m: Message, attachments: AttachmentView[] = [], authorDevice?: MessageAuthorDevice): MessageView => ({ n: m.n, id: m.id, author: m.author,
  agentId: m.agent_id, kind: m.kind, text: m.text, meta: JSON.parse(m.meta), status: m.status, rev: m.rev, turnId: m.turn_id,
  createdAt: m.created_at, attachments, ...(authorDevice && { authorDevice }) })
export const attachmentView = (a: Attachment, missing = false): AttachmentView => ({ id: a.id, name: a.name, size: a.size, mime: a.mime,
  messageId: a.message_id, createdAt: a.created_at, ...(missing && { missing: true as const }) })
export const projectView = (p: Project): ProjectView => ({ id: p.id, name: p.name, folder: p.folder, archived: p.archived_at !== null,
  team: parseTeam(p.team) })
export const toolCpView = (cp: ToolCp): NonNullable<ToolView['cp']> => ({ files: cp.f, added: cp.a, removed: cp.r, coalesced: cp.n })
export const toolView = (t: ToolCall & { attention_id?: string | null }): ToolView => ({ id: t.id, turnId: t.turn_id, name: t.name,
  kind: t.kind, verb: t.verb, target: t.target, state: t.state, textAt: t.text_at, startedAt: t.started_at, endedAt: t.ended_at,
  added: t.added, removed: t.removed, attentionId: t.attention_id ?? null, ...(t.cp && { cp: toolCpView(JSON.parse(t.cp)) }),
  // ponytail: input is the stored <= 8 KiB redacted copy; two huge inputs equal in their first 8 KiB share a sig
  // a finished call counts its output too: re-reading a page that changes (polling) is progress, not a loop
  // typed text is hidden, so two different ones would look the same: such a call has no sig
  ...(t.input !== null && !t.input.includes(TYPED) && { sig: createHash('sha1').update(`${t.name}\0${sigInput(t.kind, t.input)}\0${t.state === 'running' ? '' : t.output ?? ''}`).digest('hex').slice(0, 12) }) })
/** What a call runs, for the loop check: a command's `description` (Claude and OpenCode rewrite it on every call) and its
 *  `timeout` (it does not change what runs) do not count. Codex commands carry only {command, cwd}. An input cut at 8 KiB
 *  is not JSON and counts whole. */
function sigInput(kind: string, input: string): string {
  if (kind !== 'command') return input
  try {
    const x = JSON.parse(input) as unknown
    if (!x || typeof x !== 'object' || Array.isArray(x)) return input
    const { description: _, timeout: __, ...run } = x as Record<string, unknown>
    return JSON.stringify(run)
  } catch { return input }
}
/** Tool rows of the given turns with the id of the approval that asked for each, by start. */
export const toolRows = (db: Db, turnIds: string[], toolId?: string): ToolView[] => !turnIds.length ? [] : many<ToolCall & { attention_id: string | null }>(db,
  `SELECT c.*, (SELECT a.id FROM attention a WHERE a.turn_id = c.turn_id AND a.tool_id = c.id ORDER BY a.created_at DESC LIMIT 1) attention_id
   FROM tool_calls c WHERE c.turn_id IN (${turnIds.map(() => '?').join(',')}) ${toolId === undefined ? '' : 'AND c.id = ?'}
   ORDER BY c.started_at, c.rowid`, ...turnIds, ...(toolId === undefined ? [] : [toolId])).map(toolView)
/** How a person's steer went in: joined a turn another delivery opened (native), or opened the turn that followed a
 *  steered stop (restart). `head` is its turn's delivery_id, `prev` the end_reason of the lane's turn before it. */
export const steerRule = (d: Pick<Delivery, 'id' | 'mode'>, head: string | null, prev: string | null): 'native' | 'restart' | undefined =>
  d.mode !== 'steer' || !head ? undefined : head !== d.id ? 'native' : prev === 'steered' ? 'restart' : undefined
const steerOf = (db: Db, d: Delivery) => {
  if (d.mode !== 'steer' || !d.turn_id) return undefined
  const t = one<{ head: string | null; prev: string | null }>(db, `SELECT t.delivery_id head, (SELECT p.end_reason FROM turns p
    WHERE p.lane = t.lane AND p.rowid < t.rowid ORDER BY p.rowid DESC LIMIT 1) prev FROM turns t WHERE t.id = ?`, d.turn_id)
  return t && steerRule(d, t.head, t.prev)
}
export const queueView = (d: Delivery, db: Db): QueueItemView => {
  const steered = steerOf(db, d)
  return { deliveryId: d.id, messageId: d.message_id, agentId: d.agent_id, kind: d.kind, state: d.state,
    holdReason: d.hold_reason, holdUntil: d.hold_until, reason: d.reason, turnId: d.turn_id, mode: d.mode, pos: d.pos, plan: d.plan === 1,
    ...(d.front === 1 && { front: true as const }), ...(steered && { steered }),
    ...(d.first_turn_id && d.first_turn_id !== d.turn_id && { firstTurnId: d.first_turn_id }) }
}
export const turnView = (t: Turn, now: number): TurnView => ({ id: t.id, state: t.state, provider: t.provider, model: t.model, agentId: t.agent_id,
  kind: t.kind, level: t.level, endReason: t.end_reason, failure: t.failure ? JSON.parse(t.failure) : null,
  slow: !!t.acked_at && !t.first_output_at && ACTIVE_TURN.has(t.state) && now - t.acked_at >= MS.firstReply,
  plan: t.plan === 1, todos: t.todos ? JSON.parse(t.todos) : null })
/** What the app itself asks (an AI wants the owner's bots, terminal, notes or browser), not the AI's own program: only the owner answers. */
export const askedByApp = (a: Pick<Attention, 'provider_request_id'>): boolean => /^(?:browser|mcp|pass):/.test(a.provider_request_id)
export const attentionView = (a: Attention): AttentionView => {
  const questions = a.kind === 'question' ? (JSON.parse(a.detail) as { questions?: unknown }).questions : undefined
  return { id: a.id, turnId: a.turn_id, kind: a.kind, summary: a.summary,
    options: JSON.parse(a.options), state: a.state, decision: a.decision, expiresAt: a.expires_at, note: a.note ?? null,
    decidedBy: a.decided_by ?? null, createdAt: a.created_at, closedAt: a.closed_at, level: a.level, toolId: a.tool_id ?? null, detail: attentionDetail(a.detail),
    ...(askedByApp(a) && { ownerOnly: true as const }), ...(Array.isArray(questions) && { questions }), ...(a.answers && { answers: JSON.parse(a.answers) }), ...(a.granted && { grant: JSON.parse(a.granted) }) }
}
export const cpView = (c: Checkpoint): CheckpointView => ({ state: c.state, ...(c.skip && { skip: c.skip }), files: c.files ?? 0,
  added: c.added ?? 0, removed: c.removed ?? 0, notTracked: JSON.parse(c.big).length + JSON.parse(c.secret).length })
/** Undo is offered while nothing was sent since the rewind (the conversation still carries its cleared_at), or after a failed roll back. */
export function rewindView(db: Db, r: Rewind): RewindView {
  const error = r.error ? (JSON.parse(r.error) as RewindView['error']) : undefined
  const cleared = one<{ cleared_at: number | null }>(db, 'SELECT cleared_at FROM conversations WHERE id = ?', r.conversation_id)?.cleared_at
  const undoable = (r.state === 'done' && r.cleared_at !== null && cleared === r.cleared_at)
    || (r.state === 'failed' && error?.code === 'rollback_failed')
  return { batchId: r.batch_id, messageId: r.message_id, state: r.state, files: r.files === 1,
    paths: r.paths ? (JSON.parse(r.paths) as unknown[]).length : 0, undoable, ...(error && { error }) }
}
export const OPEN_REWIND = `('checking','restoring','undoing')`
export const openRewind = (db: Db, conversationId: string) =>
  one<Rewind>(db, `SELECT * FROM rewinds WHERE conversation_id = ? AND state IN ${OPEN_REWIND}`, conversationId)
// A huge input (a whole file to write) rides without its long texts, so the card still names the file; the full one stays in the row.
function attentionDetail(s: string): AttentionView['detail'] {
  const d = JSON.parse(s) as AttentionView['detail']
  const brief = (x: unknown): unknown => typeof x === 'string' ? (x.length > MAX.toolInput / 2 ? undefined : x)
    : Array.isArray(x) ? x.slice(0, 50).map(brief) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, brief(v)])) : x
  return s.length <= MAX.toolInput ? d : { ...(typeof d.tool === 'string' && { tool: d.tool }), input: brief(d.input) }
}
export const settingsView = (s: Settings, worktreesDir: string): ViewSettings => ({ continueCutTurns: s.continueCutTurns, lang: s.lang,
  worktreePrefix: s.worktreePrefix, worktreesDir, prefs: s.prefs })
export const restView = (r: Rest): RestView => ({ provider: r.provider, accountId: r.account_id || null, model: r.model, reason: r.reason, until: r.until })
export const agentView = (a: Agent & { peer_name?: string | null }): AgentView => ({ id: a.id, name: a.name, instructions: a.instructions, provider: a.provider,
  model: a.model, effort: a.effort, level: a.level, fallbacks: JSON.parse(a.fallbacks), endpoint: a.endpoint,
  apiKeyEnv: a.api_key_env, archived: a.archived_at !== null, color: a.color ?? 1, accountId: a.account_id ?? null,
  persona: a.persona ?? null, peer: a.peer_person_id ? { personId: a.peer_person_id, name: a.peer_name ?? '' } : null })
export const convView = (c: Conversation): ConversationView => ({ id: c.id, agentId: c.agent_id, title: c.title, cwd: c.cwd,
  archived: c.archived_at !== null, projectId: c.project_id ?? null, readN: c.read_n ?? 0, worktree: c.worktree ? JSON.parse(c.worktree) : null,
  channel: c.channel ?? null, pinnedAt: c.pinned_at ?? null, deleted: c.deleted_at !== null, model: c.model ?? null, provider: c.provider ?? null, accountId: c.account_id ?? null,
  snoozedUntil: c.snoozed_until ?? null, snoozedAt: c.snoozed_at ?? null, importedAt: c.imported_at ?? null, settledAt: c.settled_at ?? null,
  autoSettle: (c.auto_settle ?? 1) === 1, titlePending: c.title_pending === 1 })
/** What a chat that wakes by its linked pull requests knows of them (engine/prWatch.ts), per link. `look`: the last read; `told`: what woke it
 *  or was there from the start; `base`: linked when it was turned on and not read since. */
export type PrLook = { head: string | null; number: number; title: string; url: string; failed: string[]; conflict: boolean
  remarks: { id: string; by: string; at: string; text: string; review?: string; file?: string; line?: number }[] /* not told yet */ }
export type PrWatch = { since: number; wakes: number; at: number /* the last wake */; paused?: true; base: string[]
  told: Record<string, { head: string | null; failed: string[]; conflict: boolean; ids: string[] }>; look: Record<string, PrLook> }
export const prWatchKey = (conversationId: string) => `pr.watch:${conversationId}`
export const prWatches = (db: Db): Map<string, PrWatch> => new Map(many<{ key: string; value: string }>(db, `SELECT key, value FROM kv WHERE key > 'pr.watch:' AND key < 'pr.watch;'`)
  .map((r) => [r.key.slice('pr.watch:'.length), JSON.parse(r.value) as PrWatch]))
export const prView = (r: ConvPr, watch?: PrWatch): ConversationPrView => ({ ...(watch && { wake: watch.paused ? 'paused' as const : 'on' as const }), url: r.url, number: r.number, repo: r.repo, title: r.title, state: r.state, draft: r.draft === 1,
  review: r.review, checks: r.checks, headSha: r.head_sha, updatedAt: r.updated_at, syncedAt: r.synced_at })
export const convPrs = (db: Db, conversationId: string): ConversationPrView[] => {
  const watch = kvGet<PrWatch>(db, prWatchKey(conversationId))
  return many<ConvPr>(db, 'SELECT * FROM conv_prs WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC', conversationId).map((r) => prView(r, watch))
}
export function sessionView(db: Db, s: Session, now: number): SessionView {
  const ln = lane(s.conversation_id, s.agent_id)
  const quiet = !one(db, `SELECT 1 FROM turns WHERE lane = ? AND state IN ${ACTIVE}`, ln)
    && !one(db, `SELECT 1 FROM deliveries WHERE lane = ? AND state IN ('queued','starting','running')`, ln)
  const chip = s.state === 'open' && quiet && s.cache_expires_at !== null && now > s.cache_expires_at
    && (s.context_tokens ?? 0) >= MAX.compactChipTokens
  return { id: s.id, provider: s.provider, model: s.model, state: s.state, contextTokens: s.context_tokens,
    contextWindow: s.context_window, compactChip: chip ? { tokens: s.context_tokens! } : null }
}

// --- writing inside a transaction ---------------------------------------------------------------------

/** A write context: one transaction, one clock reading; cmd = the command whose receipt its events name. */
export type W = { db: Db; clock: Clock; now: number; cmd?: string
  outside?: true /* an agent's own command, sent from a turn no person started: what it queues is not the person's request */ }

export const conv = (id: string): EventStream => `conv:${id}`
export function emit<K extends EventType>(w: W, stream: EventStream, type: K, data: EventData[K]): void {
  appendEvent(w.db, w.clock, { stream, type, data: w.cmd ? { ...data, commandId: w.cmd } : data })
}
/** The agent's running turn in this chat was started by a person: every delivery in it, and the request each comes from. A routine's
 *  or a webhook's text, or a message an agent sent from such a turn, is not. */
export const personRooted = (db: Db, conversationId: string, agentId: string): boolean => {
  const from = many<{ ok: number }>(db, `SELECT r.sender_kind = 'person' AND r.origin = 'chat' AND d.origin = 'chat' ok FROM turns t
    JOIN deliveries d ON d.turn_id = t.id JOIN deliveries r ON r.id = d.root_id WHERE t.lane = ? AND t.state IN ('starting','running')`, `${conversationId}:${agentId}`)
  return from.length > 0 && from.every((x) => x.ok)
}
export const getTurn = (db: Db, id: string) => one<Turn>(db, 'SELECT * FROM turns WHERE id = ?', id)
export const getDelivery = (db: Db, id: string) => one<Delivery>(db, 'SELECT * FROM deliveries WHERE id = ?', id)
export const getConv = (db: Db, id: string) => one<Conversation>(db, 'SELECT * FROM conversations WHERE id = ?', id)
export const getAgent = (db: Db, id: string) => one<Agent>(db, 'SELECT * FROM agents WHERE id = ?', id)
export const getProject = (db: Db, id: string) => one<Project>(db, 'SELECT * FROM projects WHERE id = ?', id)
export const getPersonalTeam = (db: Db): TeamConfig | null => {
  const raw = kvGet<unknown>(db, KV.personalTeam)
  return raw === undefined || raw === null ? null : normalizeTeam(raw)
}
/** A native steer whose effect has not finished: its write may or may not have reached the provider. */
export const steering = (db: Db, deliveryId: string) =>
  !!one(db, `SELECT 1 FROM effects WHERE dedupe_key = ? AND state IN ('pending','running')`, `steer:${deliveryId}`)
/** The session a "Guardar e resumir" memo turn was asked in; undefined for every other turn. */
export const memoSession = (db: Db, t: Pick<Turn, 'delivery_id'>): string | undefined => one<{ s: string | null }>(db, `SELECT json_extract(m.meta, '$.memo') s
  FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.id = ?`, t.delivery_id)?.s ?? undefined
export const activeTurn = (db: Db, ln: string) => one<Turn>(db, `SELECT * FROM turns WHERE lane = ? AND state IN ${ACTIVE}`, ln)
/** The last turn of a lane, running or not. */
export const lastTurn = (db: Db, ln: string) => one<Turn>(db, 'SELECT * FROM turns WHERE lane = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', ln)
/** The turn a tool call belongs to. A calling AI (its token says which) answers for its own last turn, never for another one's in the
 *  same chat: their levels differ. Without one, the chat's newest running turn. */
export const callerTurn = (db: Db, caller: AuthContext | undefined, conversationId: string): Turn | undefined =>
  caller?.kind === 'token' && caller.agent ? lastTurn(db, lane(caller.agent.conversationId, caller.agent.agentId))
    : one<Turn>(db, `SELECT * FROM turns WHERE conversation_id = ? AND state IN ${ACTIVE} ORDER BY created_at DESC LIMIT 1`, conversationId)
/** The turn what an AI asks the owner sits in: its own (one that never had a turn asks for nothing); for a caller that names no AI, the last of
 *  the chat's own AI. Never another one's: whose turn it is says who may answer. */
export const askingTurn = (db: Db, caller: AuthContext | undefined, conversationId: string): Turn | undefined => callerTurn(db, caller, conversationId)
  ?? (caller?.kind === 'token' && caller.agent ? undefined
    : one<Turn>(db, `SELECT t.* FROM turns t JOIN conversations c ON c.id = t.conversation_id AND c.agent_id = t.agent_id WHERE c.id = ?
      ORDER BY t.created_at DESC LIMIT 1`, conversationId))

export function setDelivery(w: W, id: string, p: Record<string, V>): void {
  patch(w.db, 'deliveries', id, { ...p, updated_at: w.now })
  const d = getDelivery(w.db, id)!
  emit(w, conv(d.conversation_id), 'delivery.changed', { delivery: queueView(d, w.db) })
}
export function setTurn(w: W, id: string, p: Record<string, V>): void {
  patch(w.db, 'turns', id, p)
  const t = getTurn(w.db, id)!
  emit(w, conv(t.conversation_id), 'turn.changed', { turn: turnView(t, w.now) })
}
export function sessionChanged(w: W, id: string): void {
  const s = one<Session>(w.db, 'SELECT * FROM sessions WHERE id = ?', id)!
  emit(w, conv(s.conversation_id), 'session.changed', { session: sessionView(w.db, s, w.now) })
}
export function retireSession(w: W, id: string, reason: SessionRetiredReason): void {
  run(w.db, `UPDATE sessions SET state = 'retired', retired_reason = ? WHERE id = ? AND state = 'open'`, reason, id)
  sessionChanged(w, id)
}
export function addMessage(w: W, m: { conversation_id: string; author: Message['author']; id?: string; agent_id?: string | null
  author_device_id?: string | null; turn_id?: string; kind?: Message['kind']; text?: string; meta?: string; status?: Message['status'] }, attach: string[] = []): Message {
  const id = m.id ?? randomUUID()
  insert(w.db, 'messages', { kind: 'text', text: '', meta: '{}', status: 'done', ...m, id, created_at: w.now })
  for (const a of attach) run(w.db, 'UPDATE attachments SET message_id = ? WHERE id = ?', id, a)
  const row = one<Message>(w.db, 'SELECT * FROM messages WHERE id = ?', id)!
  const atts = attach.length ? many<Attachment>(w.db, 'SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid', id) : []
  const authorDevice = row.author_device_id
    ? one<MessageAuthorDevice>(w.db, 'SELECT id, name, role FROM devices WHERE id = ?', row.author_device_id)
    : undefined
  emit(w, conv(row.conversation_id), 'message.created', { message: msgView(row, atts.map((a) => attachmentView(a)), authorDevice) })
  return row
}
/** Running tools of a turn that just ended become 'cut' (it ended under them). */
export function cutTools(w: W, turnId: string, conversationId: string): void {
  const cut = new Set(many<{ id: string }>(w.db, `UPDATE tool_calls SET state = 'cut', ended_at = ? WHERE turn_id = ? AND state = 'running'
    RETURNING id`, w.now, turnId).map((r) => r.id))
  for (const v of cut.size ? toolRows(w.db, [turnId]) : []) if (cut.has(v.id))
    emit(w, conv(conversationId), 'tool.changed', { turnId, tool: { phase: 'end', id: v.id, name: v.name, kind: v.kind }, view: v })
}
export const notice = (w: W, conversationId: string, n: Notice) =>
  addMessage(w, { conversation_id: conversationId, author: 'system', kind: 'notice', meta: JSON.stringify(n) })
/** SQL over message m: work another chat handed to this one (not a task's result, which has the same header). */
export const HANDED = `(substr(m.text, 1, 10) = '[Do chat "' AND m.id NOT LIKE 'worker:%')`
/** SQL over delivery d and its message m: the person's own words, or a task's result. An AI that is archived gets them when it is back. */
export const KEPT = `(d.sender_kind = 'person' AND d.origin IS NOT 'routine' AND NOT ${HANDED})`
/** SQL over delivery d: work of a guest who is out. Their message started it before they left (what the owner asks again later is the
 *  owner's), or an AI of theirs passed it on. Someone who joined again took their work along (replacePerson). */
export const GUEST_GONE = `(EXISTS (SELECT 1 FROM deliveries r JOIN messages rm ON rm.id = r.message_id JOIN share_people rp ON rp.device_id = rm.author_device_id
    WHERE r.id = d.root_id AND rp.revoked_at >= r.created_at)
  OR EXISTS (WITH RECURSIVE up (id) AS (SELECT d.id UNION SELECT b.id FROM up JOIN deliveries a ON a.id = up.id JOIN deliveries b ON b.id = a.parent_id AND b.root_id = a.root_id)
    SELECT 1 FROM up JOIN deliveries x ON x.id = up.id JOIN messages xm ON xm.id = x.message_id JOIN agents xa ON xa.id = xm.agent_id
    JOIN share_people xp ON xp.id = xa.peer_person_id WHERE xp.revoked_at IS NOT NULL))`
export function addDelivery(w: W, d: { conversation_id: string; agent_id: string; sender_kind: Delivery['sender_kind']
  message_id?: string | null; kind?: Delivery['kind']; state?: DeliveryState; reason?: Delivery['reason']; mode?: Delivery['mode']; front?: number
  note?: string; turn_id?: string | null; root_id?: string; parent_id?: string; pin_session?: string; origin?: string
  pos?: number /* default now: the end of the queue */; plan?: number; hold_reason?: Delivery['hold_reason']; target?: string | null }): string {
  const id = randomUUID()
  insert(w.db, 'deliveries', { pos: w.now, ...d, ...(w.outside && { origin: 'agent' }), id, root_id: d.root_id ?? id, lane: lane(d.conversation_id, d.agent_id),
    created_at: w.now, updated_at: w.now })
  emit(w, conv(d.conversation_id), 'delivery.changed', { delivery: queueView(getDelivery(w.db, id)!, w.db) })
  return id
}
export function addEffect<K extends EffectKind>(w: W, kind: K, laneId: string, payload: EffectPayload[K], dedupe?: string): void {
  run(w.db, 'INSERT OR IGNORE INTO effects (kind, lane, dedupe_key, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    kind, laneId, dedupe, JSON.stringify(payload), w.now, w.now)
}
export function upsertRest(w: W, row: Rest): void {
  const accountId = row.account_id ?? ''
  run(w.db, `INSERT INTO rests (provider, account_id, model, reason, until, strikes, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (provider, account_id, model) DO UPDATE SET reason = excluded.reason, until = excluded.until, strikes = excluded.strikes,
    detail = excluded.detail, at = excluded.at`, row.provider, accountId, row.model, row.reason, row.until, row.strikes, row.detail, row.at)
  emit(w, 'engine', 'rest.changed', { rest: restView({ ...row, account_id: accountId }), provider: row.provider, model: row.model })
}
