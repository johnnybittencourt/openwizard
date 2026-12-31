// The UI store as one pure function: engine state, loaded conversations, optimistic sends, toasts.
// ui/src/store.ts owns the side effects (HTTP, SSE, storage) and feeds every result through reduce().
import { isLogEntryTool } from './logNudge.js'
import { steerOf } from './rows.js'
import { isNeutralTool, stepLabel } from './tools.js'
import { badEnd, isWorker, mainTurn, turnsAtWork } from '../threadState.js'
import {
  countsAsUnread, previewOf, type ActionView, type AnyEvent, type AttachmentView, type AttentionView, type ConversationEntry, type ConversationPrView, type MessageView, type ProviderId,
  type QueueItemView, type RewindView, type SessionView, type Snapshot, type StateView, type ToolDetail, type ToolKind, type ToolVerb, type ToolView, type TurnSummaryView,
  type TurnView,
} from '../views.js'

export type Pending = { messageId: string; commandId: string; text: string; attachments: AttachmentView[]
  state: 'sending' | 'failed' | 'unconfirmed'; error?: string /* receipt code */; at: number /* first try, ms */
  mode?: 'steer' | 'queue' /* sent while the agent worked: Guiar agora or Enfileirar */; plan?: true /* Plano chip on */
  restart?: true /* Reiniciar turno: mode steer, always restarts */
  mentions?: string[] /* bound @ bot ids */
  again?: string /* the message it repeats */
  create?: { agentId: string; projectId: string | null
    worktree?: { prefix?: string; base?: string; fromOrigin?: boolean } /* "Novo worktree": POST /api/worktrees runs first (idempotent, same conversation id) */ } /* first send of a new draft */ }
export type Conv = { id: string; loaded: boolean; seq: number; messages: MessageView[] /* by n, visible only */; hasMore: boolean
  queue: QueueItemView[]; turn: TurnView | null /* mainTurn of active */; active?: TurnView[]; attention: Record<string, AttentionView>; session: SessionView | null
  turns: Record<string, TurnSummaryView>; tools: Record<string /* turnId */, ToolView[]>
  details: Record<string /* turnId:toolId */, ToolDetail | 'missing'>; pending: Pending[]
  unreadFrom: number | null /* readN frozen at open, null until opened */; error: 'gone' | 'failed' | null /* last snapshot fetch */
  rewind: RewindView | null /* latest rewind, while open or still undoable */
  actions: Record<string /* name */, ActionView> /* project actions seen this session (action.changed hints; GET is the truth) */
  liveTool?: { turnId: string; kind: ToolKind; verb: ToolVerb; running: boolean; at: number; name?: string; target?: string | null } | null
  liveTurnStart?: { turnId: string; at: number } | null
  livePreview?: { id: string; text: string } | null
  lastStep?: { label: string; at: number } | null
  lastTurnTiming?: { startedAt: number; endedAt: number | null } | null }
/** text: already translated; else key + vars, translated when shown; code: a refusal code shown as error.<code>. */
export type Toast = { id: string; text?: string; key?: string | null; vars?: Record<string, string | number>; code?: string
  undo?: () => void; error?: string /* copied by "Copiar erro" */; open?: string /* conversation id: an "Abrir" button goes there */ }
export type AppState = { state: StateView | null; convs: Record<string, Conv>; seq: number; toasts: Toast[]; offline: boolean }
export type Action = { t: 'state'; state: StateView } | { t: 'snapshot'; snap: Snapshot; older?: boolean } | { t: 'event'; e: AnyEvent }
  | { t: 'pending'; convId: string; p: Pending }
  | { t: 'pendingDone'; convId: string; messageId: string; ok: boolean; error?: string; unconfirmed?: boolean }
  | { t: 'pendingRestore'; convId: string; list: Pending[] } | { t: 'pendingDrop'; convId: string; messageId: string }
  | { t: 'turn'; turnId: string; tools: ToolView[]; attention: AttentionView[] }
  | { t: 'detail'; turnId: string; toolId: string; d: ToolDetail | 'missing' }
  | { t: 'toast'; toast: Toast } | { t: 'toastGone'; id: string } | { t: 'offline'; on: boolean }
  | { t: 'unload'; convId: string } | { t: 'hold'; convId: string } /* left, but kept loaded for a while */ | { t: 'snapshotFailed'; convId: string; gone: boolean } | { t: 'reset'; seq: number }
  | { t: 'prs'; convId: string; prs: ConversationPrView[] }

export const initialState: AppState = { state: null, convs: {}, seq: 0, toasts: [], offline: false }
export const emptyConv = (id: string): Conv => ({ id, loaded: false, seq: 0, messages: [], hasMore: false, queue: [], turn: null,
  attention: {}, session: null, turns: {}, tools: {}, details: {}, pending: [], unreadFrom: null, error: null, rewind: null, actions: {} })

/** Receipt codes a retry can never fix: only "Editar" and "Dispensar". */
export const NO_RETRY = new Set(['too_long', 'empty', 'archived', 'agent_archived'])
export const RETRY_MS = 12 * 3600_000
export const canRetry = (p: Pending, now: number): boolean =>
  p.state !== 'sending' && now - p.at <= RETRY_MS && !(p.state === 'failed' && NO_RETRY.has(p.error ?? ''))
/** The send to make for "Tentar de novo": unconfirmed keeps both ids (rule 17 replays the receipt); refused keeps the message id. */
export const retryOf = (p: Pending, now: number, newCommandId: string): Pending | null =>
  canRetry(p, now) ? { ...p, state: 'sending', error: undefined, commandId: p.state === 'failed' ? newCommandId : p.commandId } : null

const ACTIVE = new Set(['starting', 'running', 'stopping'])
const HELD_MESSAGES = 50 // the engine's page
const byN = (a: MessageView, b: MessageView) => a.n - b.n
const index = <T extends { id: string }>(l: T[]) => Object.fromEntries(l.map((x) => [x.id, x]))
const group = (tools: ToolView[]) => tools.reduce<Record<string, ToolView[]>>((g, x) => ((g[x.turnId] ??= []).push(x), g), {})

/** The turn's counts from its tools (live turns have every tool loaded). */
function summarize(t: TurnSummaryView, tools: ToolView[]): TurnSummaryView {
  const work = tools.filter((x) => !isNeutralTool(x.name))
  const counts: TurnSummaryView['counts'] = {}
  for (const x of work) if (x.state !== 'denied' && x.state !== 'cut') counts[x.verb] = (counts[x.verb] ?? 0) + 1 // as summaries()
  const files = work.filter((x) => x.state === 'ok' && (x.verb === 'edit' || x.verb === 'create') && x.target).map((x) => x.target!)
  return { ...t, counts, steps: work.length, failed: work.filter((x) => x.state === 'failed').length,
    denied: work.filter((x) => x.state === 'denied').length, lastTextAt: tools.length ? Math.max(...tools.map((x) => x.textAt)) : null,
    changedFiles: [...new Set(files)].slice(0, 10),
    logged: tools.some((x) => x.state === 'ok' && isLogEntryTool(x.name)) }
}
const newSummary = (turn: TurnView, at: number): TurnSummaryView => ({ id: turn.id, provider: turn.provider, model: turn.model, kind: turn.kind,
  ...(turn.agentId && { agentId: turn.agentId }), anchorN: null, state: turn.state, endReason: null,
  failure: null, startedAt: at, endedAt: null, counts: {}, failed: 0, denied: 0, steps: 0, lastTextAt: null, changedFiles: [] })

function withEntry(s: AppState, id: string, fn: (c: ConversationEntry) => ConversationEntry): AppState {
  const c = s.state?.conversations.find((x) => x.id === id)
  const next = c && fn(c)
  if (!s.state || next === c) return s
  return { ...s, state: { ...s.state, conversations: s.state.conversations.map((x) => (x === c ? next! : x)) } }
}
/** The list now holds this event: an /api/state read before it must not replace it (the store reads again). */
const upTo = (s: AppState, seq: number): AppState => (s.state ? { ...s, state: { ...s.state, seq } } : s)
const unreadOf = (c: Conv, readN: number) => c.messages.filter((m) => countsAsUnread(m) && m.n > readN).length
/** The loaded page reaches back to everything unread; past it, only the engine's count (plus what arrived since) is right. */
const countable = (c: Conv | undefined, readN: number): c is Conv => !!c?.loaded && (!c.hasMore || (c.messages[0]?.n ?? Infinity) <= readN + 1)
/** A completed turn's steps as last loaded still stand when nothing the engine says about them changed. */
const sameSteps = (a: TurnSummaryView | undefined, b: TurnSummaryView): boolean =>
  !!a && a.state === b.state && a.steps === b.steps && a.failed === b.failed && a.denied === b.denied && keep(a.cp ?? null, b.cp ?? null) === (a.cp ?? null)

/** `next`, with every part that equals `prev`'s replaced by prev's own object: memoized screens redraw only what changed. */
export function keep<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return next
  const list = Array.isArray(next)
  if (list ? !Array.isArray(prev) : [prev, next].some((x) => Object.getPrototypeOf(x) !== Object.prototype)) return next
  const a = prev as Record<string, unknown>, b = next as Record<string, unknown>
  const keys = Object.keys(b)
  const out = (list ? [] : {}) as Record<string, unknown>
  let equal = keys.length === Object.keys(a).length
  for (const k of keys) {
    out[k] = keep(a[k], b[k])
    if (!(k in a) || !Object.is(out[k], a[k])) equal = false
  }
  return (equal ? prev : out) as T
}

const REFETCH = new Set(['agent.changed', 'rest.changed', 'settings.changed', 'engine.recovered', 'project.changed',
  'team.changed', 'routine.changed', 'account.changed', 'message.deleted', 'message.restored' /* the sidebar preview */, 'share.changed'])
/** How many messages of an unloaded chat wait after this change; null = the event cannot tell (which ones wait is unknown). */
function queuedAfter(s: AppState, id: string, d: QueueItemView): number | null {
  const n = s.state?.conversations.find((c) => c.id === id)?.queued
  if (n === undefined || s.convs[id]?.loaded) return n ?? 0
  if (!n) return d.state === 'queued' ? 1 : 0
  return d.state === 'starting' && !d.turnId ? n - 1 : null // the scheduler takes it from the queue; its turn id comes with a second event
}
/** The event (judged against the state before it) leaves /api/state behind: the store fetches it again. A conversation new to us
 * may already have messages (a fork): only the engine knows its row's time and preview. */
export const needsState = (s: AppState, e: AnyEvent): boolean => REFETCH.has(e.type)
  || (e.type === 'provider.changed' && !s.state) // applied in place, but the first fetch may be older than it
  || (e.type === 'delivery.changed' && !!s.state && e.seq > s.state.seq && queuedAfter(s, e.stream.slice(5), e.data.delivery) === null)
  || (e.type === 'conversation.changed' && !!s.state && (() => {
    const prev = s.state.conversations.find((c) => c.id === e.data.conversation.id)
    if (!prev) return !e.data.conversation.deleted
    return e.data.conversation.readN < prev.readN
  })())

export function reduce(s: AppState, a: Action): AppState {
  const conv = (id: string) => s.convs[id] ?? emptyConv(id)
  const put = (c: Conv, base: AppState = s): AppState => ({ ...base, convs: { ...base.convs, [c.id]: c } })
  switch (a.t) {
    case 'state': // older than a conversation.changed already applied: the store fetches again
      return s.state && a.state.seq < s.state.seq ? s : { ...s, state: a.state }
    case 'reset': // the stream restarted from the top (maybe another database): accept its numbering everywhere
      return { ...s, seq: a.seq, state: s.state && { ...s.state, seq: 0 },
        convs: Object.fromEntries(Object.entries(s.convs).map(([k, c]) => [k, { ...c, seq: 0, livePreview: null }])) }
    case 'snapshot': {
      const { snap } = a
      const prev = conv(snap.conversation.id)
      const tools = group(snap.tools)
      if (a.older) {
        const known = new Set(prev.messages.map((m) => m.id))
        return put({ ...prev, messages: [...snap.messages.filter((m) => !known.has(m.id)), ...prev.messages].sort(byN), hasMore: snap.hasMore,
          turns: { ...index(snap.turns), ...prev.turns }, tools: { ...tools, ...prev.tools }, attention: { ...index(snap.attention), ...prev.attention } })
      }
      // The engine sends the steps of active and failed turns only: an open fold must not empty and load again.
      for (const t of snap.turns) if (!tools[t.id] && prev.tools[t.id] && sameSteps(prev.turns[t.id], t)) tools[t.id] = prev.tools[t.id]!
      const ids = new Set(snap.messages.map((m) => m.id))
      // Nothing unread at open: replies that arrive while the person watches get no NOVAS line.
      const readN = snap.conversation.readN
      const from = snap.messages.some((m) => countsAsUnread(m) && m.n > readN) ? readN : Infinity
      if (prev.loaded && snap.seq < prev.seq) return prev.unreadFrom === null ? put({ ...prev, unreadFrom: from }) : s // a reload that raced newer events
      const activeTools = snap.turn ? (tools[snap.turn.id] ?? []) : []
      const lastTool = activeTools.at(-1)
      const turnSummary = snap.turn ? snap.turns.find((t) => t.id === snap.turn!.id) : undefined
      const latestTurn = snap.turns.at(-1)
      const latestSnapTool = snap.tools.at(-1)
      const snapLastStep = latestSnapTool
        ? { label: stepLabel(latestSnapTool.name, latestSnapTool.target), at: latestSnapTool.endedAt ?? latestSnapTool.startedAt }
        : prev.lastStep ?? null
      const snapTiming = turnSummary
        ? { startedAt: turnSummary.startedAt, endedAt: turnSummary.endedAt }
        : latestTurn
          ? { startedAt: latestTurn.startedAt, endedAt: latestTurn.endedAt }
          : prev.lastTurnTiming ?? null
      return put({ ...prev, loaded: true, error: null, seq: snap.seq, messages: [...snap.messages].sort(byN), hasMore: snap.hasMore,
        queue: snap.queue, turn: snap.turn, active: turnsAtWork(snap), attention: index(snap.attention), session: snap.session, turns: index(snap.turns), tools,
        rewind: snap.rewind ?? null, pending: prev.pending.filter((p) => !ids.has(p.messageId)), unreadFrom: prev.unreadFrom ?? from,
        liveTurnStart: snap.turn ? { turnId: snap.turn.id, at: turnSummary?.startedAt ?? prev.liveTurnStart?.at ?? Date.now() } : null,
        livePreview: null,
        liveTool: snap.turn && lastTool ? { turnId: lastTool.turnId, kind: lastTool.kind, verb: lastTool.verb, running: lastTool.state === 'running', at: lastTool.startedAt, name: lastTool.name, target: lastTool.target } : null,
        lastStep: snapLastStep,
        lastTurnTiming: snapTiming })
    }
    case 'snapshotFailed':
      return put(a.gone ? { ...emptyConv(a.convId), pending: conv(a.convId).pending, error: 'gone' } : { ...conv(a.convId), error: 'failed' })
    case 'hold': {
      const c = s.convs[a.convId]
      if (!c) return s
      const messages = c.messages.slice(-HELD_MESSAGES)
      const first = messages[0]
      const cut = messages.length < c.messages.length
      const replied = new Set(messages.map((m) => m.turnId))
      const stays = (id: string) => {
        const t = c.turns[id]
        return !cut || replied.has(id) || turnsAtWork(c).some((x) => x.id === id) || (!!t && (t.anchorN !== null ? t.anchorN >= first!.n : t.startedAt >= first!.createdAt))
      }
      const only = <T,>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).filter(([k]) => stays(k)))
      return put({ ...c, messages, hasMore: c.hasMore || cut, turns: only(c.turns), tools: only(c.tools), details: {}, unreadFrom: null })
    }
    case 'unload': {
      const c = s.convs[a.convId]
      if (!c) return s
      const last = c.messages.at(-1)
      const livePreview = last?.author === 'agent' && last.status === 'streaming' ? { id: last.id, text: last.text.slice(0, 1000) } : c.livePreview
      return put({ ...emptyConv(a.convId), pending: c.pending, actions: c.actions, liveTool: c.liveTool, liveTurnStart: c.liveTurnStart, livePreview, lastStep: c.lastStep, lastTurnTiming: c.lastTurnTiming })
    }
    case 'pending': {
      const c = conv(a.convId)
      const rest = c.pending.filter((p) => p.messageId !== a.p.messageId)
      return put({ ...c, pending: [...rest, a.p] })
    }
    case 'pendingDone': {
      const c = conv(a.convId)
      const arrived = c.messages.some((m) => m.id === a.messageId)
      const pending = c.pending.flatMap((p): Pending[] => p.messageId !== a.messageId ? [p]
        : a.ok ? (arrived ? [] : [p]) // stays "sending" until message.created replaces it
        : [{ ...p, state: a.unconfirmed ? 'unconfirmed' : 'failed', error: a.error }])
      return put({ ...c, pending })
    }
    case 'pendingRestore': {
      const c = conv(a.convId)
      const known = new Set([...c.pending.map((p) => p.messageId), ...c.messages.map((m) => m.id)])
      return put({ ...c, pending: [...c.pending, ...a.list.filter((p) => !known.has(p.messageId))] })
    }
    case 'pendingDrop': {
      const c = conv(a.convId)
      return put({ ...c, pending: c.pending.filter((p) => p.messageId !== a.messageId) })
    }
    case 'turn': {
      const c = Object.values(s.convs).find((x) => x.turns[a.turnId] || x.tools[a.turnId])
      return c ? put({ ...c, tools: { ...c.tools, [a.turnId]: a.tools }, attention: { ...c.attention, ...index(a.attention) } }) : s
    }
    case 'detail': {
      const c = Object.values(s.convs).find((x) => x.turns[a.turnId] || x.tools[a.turnId])
      return c ? put({ ...c, details: { ...c.details, [`${a.turnId}:${a.toolId}`]: a.d } }) : s
    }
    case 'toast': { // at most 3, but an Undo is never dropped before its 8 s: it waits off screen (Toasts shows the last 3)
      const all = [...s.toasts.filter((x) => x.id !== a.toast.id), a.toast]
      for (let i = 0; all.length > 3 && i < all.length - 1; ) all[i]!.undo ? i++ : all.splice(i, 1)
      return { ...s, toasts: all }
    }
    case 'toastGone':
      return { ...s, toasts: s.toasts.filter((x) => x.id !== a.id) }
    case 'offline':
      return s.offline === a.on ? s : { ...s, offline: a.on }
    case 'prs':
      return withEntry(s, a.convId, (c) => ({ ...c, prs: a.prs }))
    case 'event':
      return event(s, a.e)
  }
}

/** The turns at work after one of them changed: each keeps its place, a new one goes last. */
const withTurn = (list: TurnView[], t: TurnView, active: boolean): TurnView[] =>
  !active ? list.filter((x) => x.id !== t.id) : list.some((x) => x.id === t.id) ? list.map((x) => (x.id === t.id ? t : x)) : [...list, t]

function event(s0: AppState, e: AnyEvent): AppState {
  // A replay (store.load buffers events while a snapshot loads) skips the sidebar but still reaches the conversation, guarded by its own seq.
  const fresh = e.seq > s0.seq
  const s = fresh ? { ...s0, seq: e.seq } : s0
  const convId = e.stream.startsWith('conv:') ? e.stream.slice(5) : null
  if (e.type === 'agent.changed') {
    if (!fresh || !s.state || e.seq <= s.state.seq) return s
    const v = e.data.agent
    const exists = s.state.agents.some((a) => a.id === v.id)
    const agents = exists ? s.state.agents.map((a) => (a.id === v.id ? v : a)) : [...s.state.agents, v]
    return { ...s, state: { ...s.state, seq: e.seq, agents } }
  }
  if (e.type === 'provider.changed') {
    if (!fresh || !s.state || e.seq <= s.state.seq) return s
    const v = e.data.provider
    const exists = s.state.providers.some((p) => p.id === v.id)
    const providers = exists ? s.state.providers.map((p) => (p.id === v.id ? v : p)) : [...s.state.providers, v]
    return { ...s, state: { ...s.state, seq: e.seq, providers } }
  }
  if (e.type === 'project.changed') {
    if (!fresh || !s.state || e.seq <= s.state.seq) return s
    const v = e.data.project
    const exists = s.state.projects.some((p) => p.id === v.id)
    const projects = exists ? s.state.projects.map((p) => (p.id === v.id ? v : p)) : [...s.state.projects, v]
    return { ...s, state: { ...s.state, seq: e.seq, projects } }
  }
  if (e.type === 'team.changed') {
    if (!fresh || !s.state || e.seq <= s.state.seq) return s
    return { ...s, state: { ...s.state, seq: e.seq, personalTeam: e.data.team } }
  }
  if (e.type === 'conversation.changed') {
    if (!fresh) return s
    const v = e.data.conversation
    const known = s.state?.conversations.some((c) => c.id === v.id)
    const loaded = s.convs[v.id]
    if (!s.state || e.seq <= s.state.seq) return s
    if (v.deleted) {
      if (!known) return { ...s, state: { ...s.state, seq: e.seq } }
      return { ...s, state: { ...s.state, seq: e.seq, conversations: s.state.conversations.filter((c) => c.id !== v.id) } }
    }
    if (!known)
      return { ...s, state: { ...s.state, seq: e.seq, conversations: [...s.state.conversations, { ...v, lastMessageAt: null, queued: 0, unread: 0,
        preview: '', previewAuthor: null, pendingAttention: 0, lastTurn: null, prs: [] }] } }
    // ponytail: an unloaded conversation read elsewhere drops to 0 unread (reads always mark up to the newest message);
    // marking unread lowers readN, so show at least 1 immediately while /api/state refreshes the exact count.
    // A hand-off to another agent: the provider it leaves joins the row's earlier ones, the one it reaches leaves them.
    const provider = (id: string) => s.state!.agents.find((a) => a.id === id)?.provider
    const prior = (c: ConversationEntry): ProviderId[] | undefined => {
      if (c.agentId === v.agentId) return c.prior
      const left = provider(c.agentId), now = provider(v.agentId)
      const next = [...(c.prior ?? []).filter((x) => x !== left && x !== now), ...(left && left !== now ? [left] : [])]
      return next.length ? next : undefined
    }
    return upTo(withEntry(s, v.id, (c) => ({ ...c, ...v, prior: prior(c), unread: countable(loaded, v.readN) ? unreadOf(loaded, v.readN) : v.readN > c.readN ? 0 : v.readN < c.readN ? Math.max(1, c.unread) : c.unread })), e.seq)
  }
  if (!convId) return s // engine-level events: the store refetches /api/state
  if (e.type === 'action.changed') { // kept loaded or not: the Terminal tab shows once an action ran this session
    const c = s.convs[convId] ?? emptyConv(convId)
    return { ...s, convs: { ...s.convs, [convId]: { ...c, actions: { ...c.actions, [e.data.action.name]: e.data.action } } } }
  }
  let s1 = s
  if (fresh && !s.convs[convId]?.loaded) {
    if (e.type === 'message.created' && e.data.message.kind === 'text') {
      const m = e.data.message
      const livePreview = m.author === 'agent' && m.status === 'streaming' ? { id: m.id, text: m.text.slice(0, 1000) } : null
      if (livePreview || s.convs[convId]?.livePreview) {
        const base = s.convs[convId] ?? emptyConv(convId)
        s1 = { ...s, convs: { ...s.convs, [convId]: { ...base, livePreview } } }
      }
    } else if (e.type === 'message.delta') {
      const lp = s.convs[convId]?.livePreview
      const same = !!lp && lp.id === e.data.id
      const entry = same || !s.state || e.seq <= s.state.seq ? null : s.state.conversations.find((c) => c.id === convId)
      const baseText = same ? lp.text : entry?.previewAuthor === 'agent' ? entry.preview : null
      if (baseText !== null) {
        const text = baseText.length < 1000 ? (baseText + e.data.append).slice(0, 1000) : baseText
        if (!same || text !== lp.text) {
          const base = s.convs[convId] ?? emptyConv(convId)
          s1 = { ...s, convs: { ...s.convs, [convId]: { ...base, livePreview: { id: e.data.id, text } } } }
        }
      }
    } else if (e.type === 'message.done' && s.convs[convId]?.livePreview?.id === e.data.id) {
      s1 = { ...s, convs: { ...s.convs, [convId]: { ...s.convs[convId]!, livePreview: null } } }
    }
  }
  let out = fresh ? sidebar(s1, convId, e) : s1
  // Not for text chunks and tool steps: they come so often that a list read during a turn would never be recent enough.
  if (out.state !== s1.state && e.type !== 'message.delta' && e.type !== 'tool.changed') out = upTo(out, e.seq)
  // Keep lightweight live turn/tool hints updated for unloaded conversations too (used by channel activity lanes and execution tree).
  if (fresh && (e.type === 'turn.changed' || e.type === 'tool.changed')) {
    const base = out.convs[convId] ?? emptyConv(convId)
    if (e.type === 'turn.changed') {
      const t = e.data.turn
      const active = ACTIVE.has(t.state)
      const liveTurnStart = active
        ? (base.liveTurnStart?.turnId === t.id ? base.liveTurnStart : { turnId: t.id, at: e.at })
        : (base.liveTurnStart?.turnId === t.id ? null : base.liveTurnStart)
      const liveTool = active
        ? (base.liveTool?.turnId === t.id ? base.liveTool : null)
        : (base.liveTool?.turnId === t.id ? null : base.liveTool)
      const lastTurnTiming = active
        ? { startedAt: liveTurnStart?.at ?? e.at, endedAt: null }
        : { startedAt: base.lastTurnTiming?.startedAt ?? base.liveTurnStart?.at ?? e.at, endedAt: e.at }
      out = { ...out, convs: { ...out.convs, [convId]: { ...base, liveTurnStart, liveTool, lastTurnTiming } } }
    } else if (e.data.view) {
      const v = e.data.view
      const label = stepLabel(v.name, v.target)
      out = { ...out, convs: { ...out.convs, [convId]: { ...base, liveTool: { turnId: v.turnId, kind: v.kind, verb: v.verb, running: v.state === 'running', at: e.at, name: v.name, target: v.target }, lastStep: { label, at: e.at } } } }
    }
  }
  const c0 = out.convs[convId]
  if (!c0?.loaded || e.seq <= c0.seq) return out
  const c: typeof c0 = { ...c0, seq: e.seq }
  const put = (x: typeof c0) => ({ ...out, convs: { ...out.convs, [convId]: x } })
  const atWork = (x: typeof c0, active: TurnView[]) => ({ ...x, active, turn: mainTurn(active, out.state?.conversations.find((v) => v.id === convId)?.agentId) })
  switch (e.type) {
    case 'message.created': {
      const m = e.data.message
      const next = { ...c, messages: [...c.messages.filter((x) => x.id !== m.id), m].sort(byN), pending: c.pending.filter((p) => p.messageId !== m.id) }
      out = withEntry(out, convId, (x) => (countable(next, x.readN) ? { ...x, unread: unreadOf(next, x.readN) } : x))
      return put(next)
    }
    case 'message.delta':
      return put({ ...c, messages: c.messages.map((m) => (m.id === e.data.id ? { ...m, text: m.text + e.data.append, rev: e.data.rev } : m)) })
    case 'message.done':
      return put({ ...c, messages: c.messages.map((m) => (m.id === e.data.id ? { ...m, status: e.data.status, rev: e.data.rev } : m)) })
    case 'message.edited': // a queued message's new text
      return put({ ...c, messages: c.messages.map((m) => (m.id === e.data.id ? { ...m, text: e.data.text, rev: e.data.rev } : m)) })
    case 'delivery.changed': {
      const d = e.data.delivery
      const queue = c.queue.filter((q) => q.deliveryId !== d.deliveryId)
      const queued = queue.filter((q) => q.state === 'queued').length + (d.state === 'queued' ? 1 : 0)
      out = withEntry(out, convId, (x) => (x.queued === queued ? x : { ...x, queued }))
      if (d.state === 'cancelled') return put({ ...c, queue })
      if (d.state !== 'done') return put({ ...c, queue: [...queue, d] })
      // A finished delivery leaves the queue: keep its position and how it steered on its message, as the snapshot does.
      const messages = c.messages.map((m) => {
        if (m.id !== d.messageId) return m
        const how = steerOf(m, d)
        return { ...m, qpos: d.pos, ...(how && { steered: how }), ...((d.firstTurnId ?? d.turnId) && { deliveredIn: (d.firstTurnId ?? d.turnId)! }) }
      })
      return put({ ...c, queue, messages })
    }
    case 'turn.changed': {
      const t = e.data.turn
      const active = ACTIVE.has(t.state)
      const prev = c.turns[t.id] ?? newSummary(t, e.at)
      const sum = { ...prev, provider: t.provider ?? prev.provider, model: t.model !== undefined ? t.model : prev.model,
        ...(t.agentId ? { agentId: t.agentId } : {}), state: t.state, endReason: t.endReason ?? prev.endReason, failure: t.failure ?? prev.failure,
        endedAt: active ? null : (prev.endedAt ?? e.at), plan: t.plan ?? prev.plan, todos: t.todos !== undefined ? t.todos : prev.todos }
      return put({ ...atWork(c, withTurn(turnsAtWork(c), t, active)), turns: { ...c.turns, [t.id]: sum } })
    }
    case 'turn.slow':
    case 'turn.quiet': { // turn.changed may drop it: any change of a running turn comes from a frame, which clears it anyway
      const more = e.type === 'turn.slow' ? { slow: true } : { quietSince: e.data.since }
      return put(atWork(c, turnsAtWork(c).map((x) => (x.id === e.data.turnId ? { ...x, ...more } : x))))
    }
    case 'tool.changed': {
      const v = e.data.view
      if (!v) return put(c) // old event shape: no view to show
      const list = [...(c.tools[v.turnId] ?? []).filter((x) => x.id !== v.id), v].sort((a, b) => a.startedAt - b.startedAt)
      const sum = c.turns[v.turnId]
      return put({ ...c, tools: { ...c.tools, [v.turnId]: list }, turns: sum ? { ...c.turns, [v.turnId]: summarize(sum, list) } : c.turns })
    }
    case 'attention.changed': // questions and answers ride on the view
      return put({ ...c, attention: { ...c.attention, [e.data.attention.id]: e.data.attention } })
    case 'checkpoint.changed': { // the turn's restore point (Mudanças, turn header) and its tools' numbers
      const { turnId, cp, tools, changedFiles, deletedFiles } = e.data
      const sum = c.turns[turnId]
      const byId = new Map((tools ?? []).map((x) => [x.id, x.cp]))
      const list = c.tools[turnId]
      return put({ ...c, turns: sum ? { ...c.turns, [turnId]: { ...sum, cp, ...(changedFiles !== undefined && { changedFiles }), ...(deletedFiles !== undefined && { deletedFiles }) } } : c.turns,
        tools: list && byId.size ? { ...c.tools, [turnId]: list.map((x) => (byId.has(x.id) ? { ...x, cp: byId.get(x.id) } : x)) } : c.tools })
    }
    case 'rewind.changed':
      return put({ ...c, rewind: e.data.rewind })
    case 'session.changed':
      return put({ ...c, session: e.data.session })
    case 'message.deleted': {
      if (e.data.all) return put({ ...c, loaded: false }) // the store refetches the snapshot
      // A rewind hides every message from fromN on, with the turns they delivered or answered.
      const ids = new Set(e.data.ids ?? [])
      const from = e.data.fromN ?? Infinity
      const hidden = (m: MessageView) => ids.has(m.id) || m.n >= from
      const gone = new Set(c.messages.filter((m) => hidden(m) && m.author === 'agent' && m.turnId).map((m) => m.turnId!))
      for (const t of Object.values(c.turns)) if (t.anchorN !== null && t.anchorN >= from) gone.add(t.id)
      const drop = <T,>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).filter(([k]) => !gone.has(k)))
      return put({ ...c, messages: c.messages.filter((m) => !hidden(m)), turns: drop(c.turns), tools: drop(c.tools) })
    }
    case 'message.restored':
      return put({ ...c, loaded: false })
    default:
      return put(c)
  }
}

/** Sidebar fields every conversation keeps live without a refetch (loaded or not). */
function sidebar(s: AppState, id: string, e: AnyEvent): AppState {
  if (!s.state || e.seq <= s.state.seq) return s
  const loaded = s.convs[id]?.loaded
  switch (e.type) {
    case 'message.created': {
      const m = e.data.message
      const note = m.meta as { code?: string; params?: { file: string; name: string; chat: string } } | null
      if (m.kind === 'notice' && note?.code === 'same_file' && note.params) {
        const { file, name, chat } = note.params
        return withEntry(s, id, (c) => ({ ...c, sameFile: { file, name, chat } }))
      }
      if (m.kind !== 'text') return s
      const fromMatch = m.author === 'person' ? /^\[Do chat "(.*)"\]\n/.exec(m.text) : null
      const handoff = fromMatch ? { from: fromMatch[1]!, summary: previewOf(m.text.slice(fromMatch[0].length)).slice(0, 90), at: m.createdAt } : undefined
      return withEntry(s, id, (c) => ({ ...c, lastMessageAt: m.createdAt, preview: previewOf(m.text), previewAuthor: m.author,
        ...(handoff ? { handoff } : {}),
        unread: !countable(s.convs[id], c.readN) && countsAsUnread(m) && m.n > c.readN ? c.unread + 1 : c.unread }))
    }
    case 'delivery.changed': {
      const queued = queuedAfter(s, id, e.data.delivery)
      return withEntry(s, id, (c) => (queued === null || c.queued === queued ? c : { ...c, queued }))
    }
    case 'message.delta': { // the streamed reply is the newest message: its preview grows with it
      const m = s.convs[id]?.messages.find((x) => x.id === e.data.id)
      if (loaded && (!m || m !== s.convs[id]!.messages.at(-1))) return s
      const lp = s.convs[id]?.livePreview
      return withEntry(s, id, (c) => {
        if (c.previewAuthor !== 'agent') return c
        const text = m ? m.text + e.data.append : lp?.id === e.data.id ? lp.text : c.preview + e.data.append
        const preview = previewOf(text)
        return preview === c.preview ? c : { ...c, preview }
      })
    }
    case 'turn.changed': {
      const t = e.data.turn
      const active = ACTIVE.has(t.state)
      return withEntry(s, id, (c) => {
        const { activeTurns, sameFile, ...rest } = c
        const was = activeTurns ?? (c.activeTurn ? [{ turn: c.activeTurn, at: c.turnStartedAt ?? e.at }] : [])
        const since = was.find((x) => x.turn.id === t.id)?.at ?? null
        const now = withTurn(was.map((x) => x.turn), t, active).map((turn) => ({ turn, at: was.find((x) => x.turn.id === turn.id)?.at ?? e.at }))
        const main = mainTurn(now.map((x) => x.turn), c.agentId)
        const hint = s.convs[id]?.liveTurnStart
        const started = since ?? (hint && (hint.turnId === t.id || !was.length) ? hint.at : null)
        return {
          ...rest,
          ...(sameFile && (!active || since !== null) && { sameFile }), // a new turn starts clean
          ...(now.length > 1 && { activeTurns: now }),
          activeTurn: main ?? undefined,
          turnStartedAt: now.find((x) => x.turn === main)?.at ?? null,
          ...(active ? {} : started !== null ? { lastTurnMs: Math.max(0, e.at - started) } : {}),
          lastTurn: active ? c.lastTurn : badEnd(t.state, t.endReason),
        }
      })
    }
    case 'turn.quiet':
      return withEntry(s, id, (c) => (c.activeTurn?.id === e.data.turnId ? { ...c, activeTurn: { ...c.activeTurn, quietSince: e.data.since } } : c))
    case 'tool.changed': {
      const v = e.data.view
      if (!v || isNeutralTool(v.name)) return s
      return withEntry(s, id, (c) => {
        const prev = c.toolVerbs ?? []
        const nextVerbs = prev.includes(v.verb) ? prev : [v.verb, ...prev].slice(0, 5)
        return { ...c, lastStep: stepLabel(v.name, v.target), toolVerbs: nextVerbs }
      })
    }
    case 'session.changed': {
      const sess = e.data.session
      if (sess.contextTokens === null && sess.contextWindow === null) return s
      return withEntry(s, id, (c) => ({
        ...c,
        contextTokens: sess.contextTokens ?? c.contextTokens ?? null,
        contextWindow: sess.contextWindow ?? c.contextWindow ?? null,
      }))
    }
    case 'usage.recorded': {
      const cost = e.data.usage.costUsd
      if (cost === undefined || cost <= 0) return s
      return withEntry(s, id, (c) => ({ ...c, costUsd: (c.costUsd ?? 0) + cost }))
    }
    case 'attention.changed': {
      const a = e.data.attention
      s = withEntry(s, id, (c) => { // a task's requests show in the chat that handed it out too
        if (!isWorker(c) || (a.state !== 'pending' && !c.asks?.some((x) => x.id === a.id))) return c
        const { asks = [], ...rest } = c
        const next = [...asks.filter((x) => x.id !== a.id), ...(a.state === 'pending' ? [a] : [])]
        return { ...rest, ...(next.length && { asks: next }) }
      })
      const was = s.convs[id]?.attention[a.id]?.state
      if (loaded && was === a.state) return s
      // ponytail: unloaded conversations count transitions; the next /api/state fetch corrects any drift.
      const delta = a.state === 'pending' ? (was === 'pending' ? 0 : 1) : loaded && was !== 'pending' ? 0 : -1
      return withEntry(s, id, (c) => ({ ...c, pendingAttention: Math.max(0, c.pendingAttention + delta) }))
    }
    case 'conversation.prs':
      return withEntry(s, id, (c) => ({ ...c, prs: e.data.prs }))
    default:
      return s
  }
}

/** data-testid values of the E3 screens, for the smokes. */
export const TESTIDS = ['queue-tray', 'queue-row', 'queue-steer', 'queue-edit', 'queue-delete', 'queue-more', 'queue-resume', 'queue-editing',
  'queue-plan-badge', 'enqueue', 'steer-hint', 'stop-composer', 'activity-band', 'activity-item', 'activity-stop', 'todo-pill', 'todo-list',
  'question', 'question-option', 'question-next', 'question-skip', 'question-review', 'plan-toggle', 'plan-card', 'implement', 'refine',
  'plan-cancel', 'plan-menu', 'msg-rewind', 'msg-fork', 'rewind-dialog', 'rewind-files', 'rewind-convo', 'rewind-reason', 'rewind-undo',
  'rewound-undo', 'worktree-card', 'where-chip', 'where-worktree', 'panel-tab-changes', 'panel-add', 'diff-scope', 'diff-file', 'diff-line',
  'diff-comment-add', 'diff-comment-box', 'diff-comment-save', 'diff-reviewed', 'diff-layout', 'diff-tree', 'diff-fullscreen',
  'diff-nottracked', 'file-preview', 'comment-chip', 'git-chip', 'git-next', 'git-popover', 'commit-dialog', 'commit-file', 'commit-submit',
  'push-dialog', 'push-confirm', 'pr-open', 'actions-list', 'panel-tab-terminal', 'terminal-out', 'terminal-stop', 'set-enter-mode',
  'set-plan-first', 'set-wt-prefix', 'set-wt-folder', 'set-continue-cut', 'msg-comment', 'changed-file', 'git-why',
  'send-menu', 'send-menu-steer', 'send-menu-queue', 'send-menu-restart', 'loop-notice', 'loop-stop', 'loop-steer', 'loop-dismiss',
  'turn-partial'] as const
