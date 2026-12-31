// One store for the chat UI: reduce() over engine state, snapshots and the event stream, plus every action the screens call.
import { guestMessage } from '../../shared/guestMessage.js'
import { useRef, useSyncExternalStore } from 'react'
import { addComment as withComment, drafts, newDraftKey, pendingStore, refill, type Draft, type DraftComment } from '../../shared/chat/drafts.js'
import { initialState, keep, needsState, reduce, retryOf, type Action, type AppState, type Conv, type Pending, type Toast } from '../../shared/chat/reduce.js'
import {
  MAX, PROVIDERS, type ActionView, type AnswerView, type AttachmentView, type AttentionView, type ConversationPrView, type ProviderId, type RewindView,
  type SearchHit, type Snapshot, type StateView, type ToolDetail, type ToolView, type RoutineView,
} from '../../shared/views.js'
import type { ChangesFocus, DiffScope } from './Changes.js'
import { api, asEvent, authHeader, command, download, enc, getJson, listen, postJson, unauthorized, type Result, type Stream } from './engine.js'
import type { ConversationEntry, TeamConfig } from '../../shared/views.js'
import { newThreadTarget } from '../../shared/sidebar.js'
import { turnsAtWork } from '../../shared/threadState.js'
import type { BrowserActionRequest } from '../../shared/browserControl.js'
import type { PanelAction } from '../../shared/workspace.js'

export type { Conv, Pending, Toast } from '../../shared/chat/reduce.js'

let s: AppState = initialState
const subs = new Set<() => void>()
let frame = 0
let frameTimer: ReturnType<typeof setTimeout> | undefined
function dispatch(a: Action): void {
  s = reduce(s, a)
  if (a.t !== 'event' || a.e.type !== 'message.delta') return notify()
  if (frame) return
  // Text chunks draw once per frame, whatever the number of AIs writing; a hidden window has no frames, so a timer covers it.
  frame = requestAnimationFrame(notify)
  frameTimer = setTimeout(notify, 100)
}
function notify(): void {
  cancelAnimationFrame(frame)
  clearTimeout(frameTimer)
  frame = 0
  subs.forEach((f) => f())
}

// --- hooks for other modules (voice subscribes stopReading here, so this file never imports voice) ---
type Fn = (convId?: string) => void
const hooks = { send: new Set<Fn>(), switch: new Set<Fn>(), turnStart: new Set<Fn>(), turnDone: new Set<Fn>() }
const seenCompletedTurns = new Set<string>()
const panelActionSubs = new Set<(action: PanelAction) => void>()
export const onWorkspacePanelAction = (fn: (action: PanelAction) => void): (() => void) => {
  panelActionSubs.add(fn)
  return () => {
    panelActionSubs.delete(fn)
  }
}
const browserActionSubs = new Set<(action: BrowserActionRequest) => void>()
export const onBrowserAction = (fn: (action: BrowserActionRequest) => void): (() => void) => {
  browserActionSubs.add(fn)
  return () => {
    browserActionSubs.delete(fn)
  }
}
const brainSubs = new Set<(scope: string) => void>()
export const onBrainChanged = (fn: (scope: string) => void): (() => void) => {
  brainSubs.add(fn)
  return () => {
    brainSubs.delete(fn)
  }
}
const hook = (set: Set<Fn>) => (fn: Fn) => (set.add(fn), () => void set.delete(fn))
export const onSend = hook(hooks.send)
export const onSwitch = hook(hooks.switch)
export const onTurnStart = hook(hooks.turnStart)
export const onTurnDone = hook(hooks.turnDone)
const fire = (set: Set<Fn>, convId?: string) => set.forEach((f) => f(convId))
/** useSyncExternalStore's subscribe for a plain listener set. */
const listenTo = (set: Set<() => void>) => (f: () => void) => (set.add(f), () => void set.delete(f))

// --- engine state and the event stream ---
let stream: Stream | null = null
let downTimer: ReturnType<typeof setTimeout> | undefined
let refreshing: Promise<void> | null = null
let again = false
const buffers = new Map<string, unknown[]>() // conversation id -> events that arrived while its snapshot loads

function refresh(): Promise<void> {
  if (refreshing) return (again = true), refreshing
  refreshing = (async () => {
    const first = !s.state
    let got: boolean
    do {
      again = false
      const r = await getJson<StateView>('/api/state')
      got = !!r.body
      if (r.body) dispatch({ t: 'state', state: r.body })
      if (r.body && s.state && r.body.seq < s.state.seq) again = true // older than a conversation.changed we already applied
    } while (again)
    refreshing = null
    if (got) for (const id of first ? pendingStore.ids() : [...unsent]) {
      unsent.delete(id)
      const back = opened.has(id) ? undefined : unsentBack(id)
      if (first && back && /^#?\/?$/.test(location.hash)) setScope(back.projectId), (location.hash = '#/novo') // the app just opened: on what was left unsent
    }
  })()
  return refreshing
}
// The first failure starts the 3 s clock; the retries (every 2 s, refused at once outside Windows) must not restart it.
const goneOffline = () => void (downTimer ??= setTimeout(() => dispatch({ t: 'offline', on: true }), 3000))
const backOnline = () => (clearTimeout(downTimer), (downTimer = undefined))

function start(): void {
  goneOffline() // never connected within 3 s counts too
  stream = listen({
    onOpen(resumed) {
      backOnline()
      dispatch({ t: 'offline', on: false })
      void refresh()
      if (!resumed) dropHeld(), reloadLoaded() // the stream starts live: anything between our fetches and it is in the refetch
    },
    onDown: goneOffline,
    onEvent(raw) {
      if (raw.type === 'reset') {
        dropHeld()
        dispatch({ t: 'reset', seq: raw.seq })
        return void refresh().then(reloadLoaded)
      }
      if (raw.type === 'workspace.panel' && raw.data && typeof raw.data === 'object') {
        const action = raw.data as PanelAction
        panelActionSubs.forEach((f) => f(action))
        return
      }
      if (raw.type === 'brain.changed') {
        const sc = (raw.data as { scope?: unknown } | null)?.scope
        if (typeof sc === 'string') brainSubs.forEach((f) => f(sc))
        return
      }
      if (raw.type === 'browser.action' && raw.data && typeof raw.data === 'object') {
        const action = raw.data as BrowserActionRequest
        browserActionSubs.forEach((f) => f(action))
        return
      }
      const e = asEvent(raw)
      if (!e) return
      const id = e.stream.startsWith('conv:') ? e.stream.slice(5) : null
      if (id && buffers.has(id)) buffers.get(id)!.push(e)
      const before = id ? s.convs[id] : undefined
      const stale = needsState(s, e)
      dispatch({ t: 'event', e })
      if (stale) void refresh()
      if (e.type === 'routine.changed' && !e.data.deleted) notifyFlow(e.data.routine)
      if (!id) return
      if (before?.loaded && !s.convs[id]?.loaded && opened.has(id)) void load(id) // a clear or a restore: refetch the page
      if (e.type === 'turn.changed' && ['starting', 'running'].includes(e.data.turn.state) && !(before && turnsAtWork(before).some((x) => x.id === e.data.turn.id))) fire(hooks.turnStart, id)
      if (e.type === 'turn.changed' && e.data.turn.state === 'completed' && e.data.turn.kind !== 'compact' && !seenCompletedTurns.has(e.data.turn.id)) {
        seenCompletedTurns.add(e.data.turn.id)
        fire(hooks.turnDone, id)
      }
      if (e.type === 'checkpoint.changed') bumpGit(id)
      if (e.type === 'rewind.changed') rewound(e.data.rewind)
    },
  })
}
/** A flow's notification step just sent: the system notification, once per run and step, never for an old one seen on reconnect. */
const notified = new Set<string>()
function notifyFlow(r: RoutineView): void {
  const run = r.runs?.[0]
  run?.steps.forEach((st, i) => {
    const step = r.steps?.[i]
    const key = `${run.id}:${i}`
    if (step?.kind !== 'notify' || st.state !== 'sent' || notified.has(key)) return
    notified.add(key)
    if (Date.now() - (st.at ?? 0) > 60_000 || typeof Notification === 'undefined') return
    const show = () => new Notification(step.title, { body: st.result?.slice(0, 200) ?? r.name })
    if (Notification.permission === 'granted') show()
    else if (Notification.permission !== 'denied') void Notification.requestPermission().then((p) => p === 'granted' && show())
  })
}
function subscribe(fn: () => void): () => void {
  subs.add(fn)
  if (!stream) start()
  return () => {
    subs.delete(fn)
    if (!subs.size) stream?.close(), (stream = null), backOnline()
  }
}

/** A part of the store; the component draws again only when that part changes (compared by value). */
export function useStore<T>(pick: (app: AppState) => T): T {
  const last = useRef<T | undefined>(undefined)
  return useSyncExternalStore(subscribe, () => (last.current = keep(last.current, pick(s))))
}
/** The store as it is now, for handlers: reading it subscribes to nothing. */
export const appNow = (): AppState => s
/** The whole conversation, messages included: draws again on every text chunk. */
export const useConv = (id: string): Conv | undefined => useSyncExternalStore(subscribe, () => s.convs[id])
export type ConvMeta = Omit<Conv, 'messages' | 'seq'>
/** The conversation but its messages: a text chunk changes nothing here. */
export const useConvMeta = (id: string): ConvMeta | undefined => useStore((app) => {
  const c = app.convs[id]
  if (!c) return undefined
  const { messages: _, seq: __, ...meta } = c
  return meta
})
export const useEngineState = (): StateView | null => useSyncExternalStore(subscribe, () => s.state)
/** "Tentar de novo" on the offline band. */
export const reconnect = (): void => stream?.now()
/** Refreshes /api/state on demand (e.g. sidebar provider status refresh button). */
export const refreshState = (): Promise<void> => refresh()

// --- scope (project id or none), shared by the sidebar, the draft and the breadcrumb ---
const SCOPE = 'openwizard.scope'
let scope: string | null = (() => {
  try {
    const v = localStorage.getItem(SCOPE)
    return v && v !== 'none' ? v : null
  } catch {
    return null
  }
})()
const scopeSubs = new Set<() => void>()
export const useScope = (): string | null => useSyncExternalStore((f) => (scopeSubs.add(f), () => void scopeSubs.delete(f)), () => scope)
export function setScope(id: string | null): void {
  scope = id
  try {
    localStorage.setItem(SCOPE, id ?? 'none')
  } catch {
    // storage blocked: this page remembers it
  }
  scopeSubs.forEach((f) => f())
}

/** The AI a new chat carries from the chat open when it was started (production carries the model selection). */
let carriedAgent: string | null = null
export const carriedAgentId = (): string | null => carriedAgent
/** New chat, production's rule: lands in the open chat's project (else the current scope) and carries its AI. */
export function startNewThread(active: Pick<ConversationEntry, 'projectId' | 'agentId'> | undefined): void {
  const target = newThreadTarget(active, scope)
  carriedAgent = target.agentId
  setScope(target.projectId)
  location.hash = '#/novo'
}

// --- conversations ---
// Panes showing each conversation (a split shows two); its page stays loaded while any pane does.
const opened = new Map<string, number>()
let focused: string | null = null // the pane the person last opened or clicked: active split pane & window-focus Git refresh
const focusSubs = new Set<() => void>()
const subFocus = listenTo(focusSubs)
const emitFocus = () => focusSubs.forEach((f) => f())
export const useFocusedPane = (): string | null => useSyncExternalStore(subFocus, () => focused)
// Chats just left, oldest first: still loaded and following the stream, so going back paints at once.
const HELD_CHATS = 5
const held = new Set<string>()
function dropHeld(): void { // a gap in the stream: only open chats are fetched again
  const ids = [...held]
  held.clear()
  for (const id of ids) dispatch({ t: 'unload', convId: id })
}
const creating = new Set<string>() // first sends whose conversation.create is still on its way

async function load(id: string): Promise<void> {
  buffers.set(id, [])
  const r = await getJson<Snapshot>(`/api/conversations/${encodeURIComponent(id)}`)
  const buf = buffers.get(id) ?? []
  buffers.delete(id)
  if (!opened.has(id)) return // left before it arrived
  if (!r.body) return dispatch({ t: 'snapshotFailed', convId: id, gone: r.status === 404 })
  dispatch({ t: 'snapshot', snap: r.body })
  for (const e of buf) dispatch({ t: 'event', e: e as never }) // the reducer drops seq <= snapshot seq
  if (!s.convs[id]?.loaded && opened.has(id)) void load(id) // a replayed clear or restore: that page is old already
}
function reloadLoaded(): void {
  for (const id of opened.keys()) if (s.convs[id]?.loaded) void load(id)
}
/** Reloads a single open conversation snapshot (e.g. after restoring a deleted file). */
export const reloadConversation = (convId: string): void => {
  if (opened.has(convId)) void load(convId)
}

/** New chats nobody has open whose first message did not go. No answer is not a no: the engine may have made the chat, and giving
 *  the message back then would send it twice. So the list of chats is read again first (refresh). */
const unsent = new Set<string>()
const giveBack = (id: string) =>
  void (!opened.has(id) && s.convs[id]?.pending.some((p) => p.create && p.state !== 'sending') && (unsent.add(id), refresh()))
/** Leaving a new chat the engine never made, or starting the app after one: it has no row anywhere, so its message goes back to the new-chat box (same chat id).
 *  ponytail: a box already in use takes only the text; its files belong to the other chat id. */
function unsentBack(id: string): Pending['create'] {
  const lost = (s.convs[id]?.pending ?? pendingStore.load<Pending>(id)).filter((p) => p.create && p.state !== 'sending')
  const create = lost[0]?.create
  if (!create || !s.state || s.state.conversations.some((c) => c.id === id)) return undefined
  for (const p of lost) drop(id, p.messageId)
  const key = newDraftKey(create.projectId)
  const had = drafts.get(key)
  drafts.set(key, { ...(had ?? EMPTY_DRAFT), text: [...lost.map((p) => p.text), had?.text ?? ''].filter((x) => x.trim()).join('\n\n'),
    ...(drafts.has(key) ? {} : { convId: id, agentId: create.agentId, attachments: lost.flatMap((p) => p.attachments),
      ...(create.worktree && { where: 'worktree' as const, base: create.worktree.base, fromOrigin: create.worktree.fromOrigin }) }) })
  return create
}

/** A pane shows a conversation: the first one restores the persisted failed sends and loads the snapshot. Returns the
 *  release; the last release fires the switch hooks (draft flush, stop reading aloud) and holds the page for a quick way back. */
export function show(id: string): () => void {
  const n = opened.get(id) ?? 0
  opened.set(id, n + 1)
  held.delete(id)
  if (focused !== id) {
    focused = id
    emitFocus()
  }
  if (!n) {
    dispatch({ t: 'pendingRestore', convId: id, list: pendingStore.load<Pending>(id).map(({ expired: _, ...p }) => p) })
    if (!creating.has(id)) void load(id)
  }
  return () => {
    const left = (opened.get(id) ?? 1) - 1
    if (left > 0) return void opened.set(id, left)
    opened.delete(id)
    if (focused === id) {
      focused = [...opened.keys()].at(-1) ?? null
      emitFocus()
    }
    giveBack(id)
    fire(hooks.switch, id)
    if (!s.convs[id]?.loaded) return dispatch({ t: 'unload', convId: id })
    dispatch({ t: 'hold', convId: id })
    held.add(id)
    if (held.size > HELD_CHATS) {
      const oldest = held.values().next().value!
      held.delete(oldest)
      dispatch({ t: 'unload', convId: oldest })
    }
  }
}
export const focusPane = (id: string): void => {
  if (opened.has(id) && focused !== id) {
    focused = id
    emitFocus()
  }
}

/** The next older page; false when it failed (the timeline shows "Tentar de novo"). */
export async function loadOlder(convId: string): Promise<boolean> {
  const first = s.convs[convId]?.messages[0]
  if (!first) return true
  const r = await getJson<Snapshot>(`/api/conversations/${encodeURIComponent(convId)}?before=${first.n}`)
  // Left meanwhile, the page was cut to its newest messages: these no longer join it.
  if (r.body && s.convs[convId]?.messages[0]?.n === first.n) dispatch({ t: 'snapshot', snap: r.body, older: true })
  return !!r.body
}

// --- sending ---
const chains = new Map<string, Promise<unknown>>()
const fresh = new Map<string, NonNullable<Pending['create']>>() // conversations still to create on the engine
export const PROVIDER_NAMES: Record<ProviderId, string> = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', gemini: 'Gemini', openai: 'OpenAI',
  cursor: 'Cursor', copilot: 'Copilot', grok: 'Grok', kiro: 'Kiro', antigravity: 'Antigravity', qwen: 'Qwen Code', goose: 'Goose', auggie: 'Auggie',
  droid: 'Droid' }
const persist = (convId: string) => pendingStore.save(convId, (s.convs[convId]?.pending ?? []).filter((p) => p.state !== 'sending'))
const okOr = (r: Result | null, ...fine: string[]) => !!r && (r.ok || fine.includes(r.code ?? ''))

/** What a new chat needs before its first message: the agent row of a provider never used here, and the chat. */
const newAgent = (id: string) => (s.state?.agents.some((a) => a.id === id) || !PROVIDERS.includes(id as ProviderId) ? null
  : { agentId: id, name: PROVIDER_NAMES[id as ProviderId], provider: id })
const newChat = (convId: string, nc: { agentId: string; projectId: string | null }) =>
  ({ conversationId: convId, agentId: nc.agentId, ...(nc.projectId ? { projectId: nc.projectId } : {}) })

/** The agent behind a plain AI in a team: the provider's own, never a bot or one with instructions. Made when missing. */
export async function plainAgentOf(provider: ProviderId): Promise<{ id: string } | { code: string }> {
  const agents = s.state?.agents ?? []
  const plain = agents.filter((a) => a.provider === provider && !a.archived && !a.persona && !a.peer)
  const has = plain.find((a) => a.id === provider) ?? plain.find((a) => !a.instructions.trim())
  if (has) return { id: has.id }
  const agentId = agents.some((a) => a.id === provider) ? crypto.randomUUID() : provider
  const r = await command('agent.create', { agentId, name: PROVIDER_NAMES[provider], provider })
  return okOr(r, 'exists') ? { id: agentId } : { code: r?.code ?? 'offline' }
}

const REWARM_MS = 20_000
let warmed = { key: '', at: 0 }
/** The person is typing: the engine opens the AI this message will go to, so its answer starts sooner. Nothing is sent. */
export function warm(o: { convId: string; agentId: string; newConv?: { projectId: string | null }; plan?: boolean; mentions?: string[] }): void {
  const key = JSON.stringify(o)
  if (s.state?.caller?.guest || (key === warmed.key && Date.now() - warmed.at < REWARM_MS)) return
  warmed = { key, at: Date.now() }
  const agent = o.newConv && newAgent(o.agentId)
  const commands = [...(agent ? [['agent.create', agent]] : []),
    ...(o.newConv ? [['conversation.create', newChat(o.convId, { ...o.newConv, agentId: o.agentId })]] : []),
    ['message.send', { conversationId: o.convId, messageId: crypto.randomUUID(), text: '…', ...(o.plan && { plan: true }), ...(o.mentions?.length && { mentions: o.mentions }) }]]
  void postJson('/api/warm', { commands: commands.map(([type, payload]) => ({ id: crypto.randomUUID(), type, payload })) })
}

async function deliver(convId: string, p: Pending): Promise<Result | null> {
  // p.create survives a reload, so "Tentar de novo" still creates the conversation the first send could not.
  const nc = fresh.get(convId) ?? (p.create && !s.state?.conversations.some((c) => c.id === convId) ? p.create : undefined)
  let r: Result | null
  if (nc) {
    creating.add(convId)
    const agent = newAgent(nc.agentId)
    r = agent && await command('agent.create', agent)
    if (s.state?.agents.some((a) => a.id === nc.agentId) || okOr(r, 'exists')) {
      // "Novo worktree": the folder first (the same id makes a retry find it), then the conversation inside it.
      const wt = nc.worktree && nc.projectId
        ? await postJson<{ cwd: string; branch: string; base: string }>('/api/worktrees', { projectId: nc.projectId, conversationId: convId, text: p.text, ...nc.worktree })
        : null
      r = wt && !wt.body ? (wt.status ? { ok: false, code: wt.code, receipt: null, status: wt.status } : null)
        : await command('conversation.create', { ...newChat(convId, nc),
          ...(wt?.body && { cwd: wt.body.cwd, worktree: { branch: wt.body.branch, base: wt.body.base } }) })
    }
    creating.delete(convId)
    if (!okOr(r, 'exists')) {
      dispatch({ t: 'pendingDone', convId, messageId: p.messageId, ok: false, error: r?.code ?? undefined, unconfirmed: !r })
      dispatch({ t: 'snapshotFailed', convId, gone: false }) // nothing to load: the timeline shows the failed bubble alone
      return persist(convId), giveBack(convId), r
    }
    fresh.delete(convId)
    if (opened.has(convId)) void load(convId)
  }
  r = await command('message.send', { conversationId: convId, messageId: p.messageId, text: p.text,
    ...(p.attachments.length ? { attachments: p.attachments.map((a) => a.id) } : {}), ...(p.mode && { mode: p.mode }), ...(p.restart && { restart: true }), ...(p.plan && { plan: true }), ...(p.mentions?.length && { mentions: p.mentions }), ...(p.again && { again: p.again }) },
  p.commandId)
  dispatch({ t: 'pendingDone', convId, messageId: p.messageId, ok: !!r?.ok, error: r?.code ?? undefined, unconfirmed: !r })
  persist(convId)
  giveBack(convId)
  return r
}
function enqueue(convId: string, p: Pending): Promise<Result | null> {
  dispatch({ t: 'pending', convId, p })
  const run = (chains.get(convId) ?? Promise.resolve()).then(() => deliver(convId, p))
  chains.set(convId, run.catch(() => {}))
  return run
}

/** Optimistic send, serialized per conversation. A new draft (newConv) creates its agent and conversation first (in a new worktree
 * when asked). mode: what the person chose while the agent works (Guiar agora / Enfileirar); restart: Reiniciar turno (with mode
 * 'steer'); plan: the Plano chip. */
export async function send(o: { convId: string; newConv?: { projectId: string | null; worktree?: boolean; base?: string; fromOrigin?: boolean }; agentId: string; text: string
  attachments: AttachmentView[]; mode?: 'steer' | 'queue'; restart?: boolean; plan?: boolean; mentions?: string[]; again?: string }): Promise<Result | null> {
  if (new TextEncoder().encode(o.text).length > MAX.textBytes) return { ok: false, code: 'too_long', receipt: null, status: 0 }
  const create = o.newConv && { agentId: o.agentId, projectId: o.newConv.projectId, ...(o.newConv.worktree && o.newConv.projectId && { worktree: { ...(o.newConv.base && { base: o.newConv.base }), ...(o.newConv.fromOrigin !== undefined && { fromOrigin: o.newConv.fromOrigin }) } }) }
  if (create) {
    fresh.set(o.convId, create)
    creating.add(o.convId)
    location.hash = `#/c/${o.convId}`
  }
  fire(hooks.send, o.convId)
  return enqueue(o.convId, { messageId: crypto.randomUUID(), commandId: crypto.randomUUID(), text: o.text, attachments: o.attachments,
    state: 'sending', at: Date.now(), ...(o.mode && { mode: o.mode }), ...(o.restart && { restart: true as const }), ...(o.plan && { plan: true as const }), ...(o.mentions?.length && { mentions: o.mentions }), ...(o.again && { again: o.again }), ...(create && { create }) })
}
export function retry(convId: string, messageId: string): Promise<Result | null> | null {
  const p = s.convs[convId]?.pending.find((x) => x.messageId === messageId)
  const next = p && retryOf(p, Date.now(), crypto.randomUUID())
  return next ? enqueue(convId, next) : null
}
function drop(convId: string, messageId: string): Pending | undefined {
  const p = s.convs[convId]?.pending.find((x) => x.messageId === messageId)
  dispatch({ t: 'pendingDrop', convId, messageId })
  persist(convId)
  return p
}
/** "Editar": the text goes back to the composer; the next send is a new message. */
export function edit(convId: string, messageId: string): { text: string; attachments: AttachmentView[] } | null {
  const p = drop(convId, messageId)
  return p ? { text: p.text, attachments: p.attachments } : null
}
export const dismiss = (convId: string, messageId: string): void => void drop(convId, messageId)

// --- other commands ---
export const stop = (turnId: string) => command('turn.stop', { turnId })
export const answer = (attentionId: string, decision: 'allow' | 'deny', note?: string, chat?: boolean) =>
  command('attention.answer', { attentionId, decision, ...(note ? { note } : {}), ...(chat && { chat }) })
/** save: "Guardar e resumir", the notes first. */
export const compact = async (convId: string, save = false) => {
  const r = await command('session.compact', { conversationId: convId, ...(save && { save }) })
  if (!r?.ok) failed(r)
}
/** "Rodar agora": says so when the routine or its chat is still busy and this run was skipped. */
export async function runRoutine(routineId: string): Promise<void> {
  const r = await command('routine.run', { routineId, runId: crypto.randomUUID() })
  if (!r?.ok) failed(r)
  else if (r.receipt?.result?.skipped) toast({ key: 'rt.busy' })
}
export const resend = (deliveryId: string) => command('delivery.resend', { deliveryId, messageId: crypto.randomUUID() })

/** A failed command as a toast: what to do, plus the code to copy. */
export function failed(r: Result | null, key: 'toast.undoFailed' | 'toast.downloadFailed' | null = null): void {
  const code = r?.code ?? 'offline'
  toast({ key, code, error: `${code}${r?.receipt?.error?.message ? `: ${r.receipt.error.message}` : ''}` })
}
async function undoable(type: string, payload: Record<string, unknown> & { batchId: string }, text: 'toast.deleted' | 'toast.cleared'): Promise<Result | null> {
  const r = await command(type, payload)
  if (!r?.ok) return failed(r), r
  toast({ key: text, undo: () => void restore(payload.batchId) })
  return r
}
async function restore(batchId: string): Promise<void> {
  const r = await command('message.restore', { batchId })
  if (!r?.ok) failed(r, 'toast.undoFailed')
}
export const deleteMessage = (convId: string, messageId: string) =>
  undoable('message.delete', { conversationId: convId, messageId, batchId: crypto.randomUUID() }, 'toast.deleted')
export const clearConversation = (convId: string) => undoable('conversation.clear', { conversationId: convId, batchId: crypto.randomUUID() }, 'toast.cleared')

export async function makeProject(convId: string, name: string): Promise<Result | null> {
  const r = await command('project.create', { projectId: crypto.randomUUID(), name, conversationId: convId })
  if (r?.ok) toast({ key: 'proj.done', vars: { name } })
  return r
}

/** Opens an existing folder as a project and lands on a new chat in it; what was typed on the new-chat screen goes along. */
export async function openFolderProject(folder: string): Promise<Result | null> {
  const r = await command('project.create', { projectId: crypto.randomUUID(), folder })
  const id = r?.ok ? r.receipt?.result?.projectId : null
  if (typeof id === 'string') {
    if (document.querySelector('.draft')) drafts.move(newDraftKey(scope), newDraftKey(id))
    setScope(id)
    location.hash = '#/novo'
  }
  return r
}

/** The project's folder moved: its chats, notes and team follow it to the new place. */
export const moveProject = (projectId: string, folder: string): Promise<Result | null> => command('project.update', { projectId, folder })

// A fold re-renders while its steps load: one request per turn at a time.
const turnLoads = new Map<string, Promise<boolean>>()
export function openTurn(turnId: string): Promise<boolean> {
  const busy = turnLoads.get(turnId)
  if (busy) return busy
  const p = getJson<{ tools: ToolView[]; attention: AttentionView[] }>(`/api/turns/${encodeURIComponent(turnId)}`).then((r) => {
    if (r.body) dispatch({ t: 'turn', turnId, ...r.body })
    return !!r.body
  }).finally(() => turnLoads.delete(turnId))
  turnLoads.set(turnId, p)
  return p
}
export async function openTool(turnId: string, toolId: string): Promise<boolean> {
  const r = await getJson<ToolDetail>(`/api/turns/${encodeURIComponent(turnId)}/tools/${encodeURIComponent(toolId)}`)
  if (r.body || r.status === 404) dispatch({ t: 'detail', turnId, toolId, d: r.body ?? 'missing' })
  return !!r.body
}

export async function search(convId: string, q: string): Promise<{ hits: SearchHit[]; total: number } | null> {
  const lang = document.documentElement.lang || 'pt-BR'
  return (await getJson<{ hits: SearchHit[]; total: number }>(`/api/conversations/${encodeURIComponent(convId)}/search?q=${encodeURIComponent(q)}&lang=${encodeURIComponent(lang)}`)).body
}

/** conversation.read 500 ms after the newest message is visible, only while the window has focus. */
let readTimer: ReturnType<typeof setTimeout> | undefined
export function markRead(convId: string, n: number): void {
  clearTimeout(readTimer)
  readTimer = setTimeout(() => {
    const entry = s.state?.conversations.find((c) => c.id === convId)
    if (!entry || n <= entry.readN || !opened.has(convId)) return
    if (!document.hasFocus()) return void addEventListener('focus', () => markRead(convId, n), { once: true })
    void command('conversation.read', { conversationId: convId, n })
  }, 500)
}

/** Upload with progress (XHR: fetch has no upload progress). Rejects with Error(code); 'abort' when cancelled. */
export async function upload(convId: string, file: File, o: { draft?: boolean; signal?: AbortSignal; onProgress?(p: number): void } = {}): Promise<AttachmentView> {
  const headers = await authHeader()
  return new Promise((ok, fail) => {
    const x = new XMLHttpRequest()
    x.open('POST', `/api/attachments?conversation=${encodeURIComponent(convId)}&name=${encodeURIComponent(file.name)}${o.draft ? '&draft=1' : ''}`)
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v)
    x.setRequestHeader('X-OpenWizard', '1')
    x.setRequestHeader('content-type', 'application/octet-stream')
    x.upload.onprogress = (e) => e.lengthComputable && o.onProgress?.(e.loaded / e.total)
    x.onload = () => {
      if (x.status === 401) unauthorized()
      if (x.status === 200) return ok(JSON.parse(x.responseText) as AttachmentView)
      let code = String(x.status)
      try {
        code = (JSON.parse(x.responseText) as { error?: string }).error ?? code
      } catch {
        // not JSON: the status is the code
      }
      fail(new Error(code))
    }
    x.onerror = () => fail(new Error('offline'))
    x.onabort = () => fail(new Error('abort'))
    o.signal?.addEventListener('abort', () => x.abort(), { once: true })
    x.send(file)
  })
}

/** Saves a sent file; a failure says what to do in a toast. */
export async function downloadAttachment(f: AttachmentView): Promise<void> {
  const code = f.missing ? 'missing' : await download(`/api/attachments/${encodeURIComponent(f.id)}`, f.name)
  if (code) failed({ ok: false, code, receipt: null, status: 0 }, 'toast.downloadFailed')
}

/** The conversation's sent files, newest first; null when it failed. */
export const listFiles = async (convId: string) => (await getJson<AttachmentView[]>(`/api/conversations/${encodeURIComponent(convId)}/attachments`)).body

// --- E3: queue, questions, rewind, fork, draft comments and plan, Mudanças, Git, project actions ---
/** A refusal as a toast; the result passes through. */
export const shown = (r: Result | null): Result | null => (r?.ok || failed(r), r)

/** Editar on a queued row: editing holds its lane; text saves it. Refusals come back to the caller (not_queued keeps the text). */
export const editQueued = (deliveryId: string, o: { editing?: boolean; text?: string }) => command('delivery.edit', { deliveryId, ...o })
/** beforeId null = after the last queued row. */
export const moveQueued = (deliveryId: string, beforeId: string | null) => command('delivery.move', { deliveryId, beforeId }).then(shown)
export const steerQueued = (deliveryId: string) => command('delivery.steer', { deliveryId }).then(shown)
/** "Retomar fila" after Parar. */
export const resumeQueue = (convId: string) => command('queue.resume', { conversationId: convId }).then(shown)
export async function restoreQueued(batchId: string): Promise<Result | null> {
  const r = await command('delivery.restore', { batchId })
  if (!r?.ok) failed(r, 'toast.undoFailed')
  return r
}
/** Apagar: cancels and hides in one batch; Desfazer puts it back at the same place. */
export async function cancelQueued(deliveryId: string): Promise<Result | null> {
  const batchId = crypto.randomUUID()
  const r = await command('delivery.cancel', { deliveryId, batchId })
  if (!r?.ok) return failed(r), r
  toast({ key: 'queue.deleted', undo: () => void restoreQueued(batchId) })
  return r
}
/** A question's answers (allow) or Pular (deny); attachments = draft uploads bound to the answer. */
export const answerQuestion = (attentionId: string, decision: 'allow' | 'deny', answers?: AnswerView[], attachments?: string[]) =>
  command('attention.answer', { attentionId, decision, ...(answers && { answers }), ...(attachments?.length && { attachments }) }).then(shown)

const EMPTY_DRAFT: Draft = { text: '', attachments: [] }
const rewinds = new Map<string, { convId: string; text: string; attachments: AttachmentView[] }>() // ours, until done: the draft refill
const refilled = new Map<string, { convId: string; before: Draft | null; text: string }>() // what undo puts back
/** "Editar a partir daqui" (files: the folder too). The dialog follows Conv.rewind for batchId and shows refusals itself. */
export async function rewind(convId: string, messageId: string, files: boolean): Promise<{ r: Result | null; batchId: string }> {
  const batchId = crypto.randomUUID()
  const m = s.convs[convId]?.messages.find((x) => x.id === messageId)
  // A guest's message comes back as the owner's own words: without the line that says who wrote it.
  rewinds.set(batchId, { convId, text: m ? guestMessage(m.text)?.text ?? m.text : '', attachments: m?.attachments ?? [] }) // before the command: its event may come first
  const r = await command('conversation.rewind', { conversationId: convId, messageId, batchId, files })
  if (!r?.ok) rewinds.delete(batchId)
  return { r, batchId }
}
/** Our rewind is done: its message goes back to the box (after what the box had) with Desfazer. */
function rewound(v: RewindView): void {
  const mine = rewinds.get(v.batchId)
  if (!mine || !['done', 'refused', 'failed'].includes(v.state)) return
  rewinds.delete(v.batchId)
  if (v.state !== 'done') return
  const before = drafts.get(mine.convId)
  const cur = before ?? EMPTY_DRAFT
  const next = refill(cur, mine.text) // a line comment comes back as its chip, not as the text it was sent as
  drafts.set(mine.convId, { ...next, attachments: [...mine.attachments, ...cur.attachments.filter((a) => !mine.attachments.some((x) => x.id === a.id))] })
  refilled.set(v.batchId, { convId: mine.convId, before, text: next.text })
  toast({ key: v.files ? 'rew.doneFiles' : 'rew.done', vars: { n: v.paths }, undo: () => void undoRewind(v.batchId) })
}
/** Desfazer (toast or the rewound row): until the next send. The refilled box goes back to what it had, unless the person typed. */
export async function undoRewind(batchId: string): Promise<Result | null> {
  const r = await command('rewind.undo', { batchId })
  if (!r?.ok) return failed(r, 'toast.undoFailed'), r
  const back = refilled.get(batchId)
  refilled.delete(batchId)
  if (back && drafts.get(back.convId)?.text === back.text) drafts.set(back.convId, back.before ?? EMPTY_DRAFT)
  return r
}
/** "Bifurcar daqui": a copy up to messageId opens with its draft. */
export async function fork(convId: string, messageId: string): Promise<{ r: Result | null; convId: string }> {
  const id = crypto.randomUUID()
  const r = await command('conversation.fork', { conversationId: convId, messageId, newConversationId: id })
  if (!r?.ok) return failed(r), { r, convId: id }
  location.hash = `#/c/${enc(id)}`
  toast({ key: 'fork.done' })
  return { r, convId: id }
}

/** "/side" and "/btw": a copy of the conversation up to its latest stable message, with `prompt` sent in it; the id, or null when refused. */
export async function sideChat(convId: string, agentId: string, prompt: string): Promise<string | null> {
  const id = crypto.randomUUID()
  const r = await command('conversation.side', { conversationId: convId, newConversationId: id })
  if (!r?.ok) return failed(r), null
  if (prompt) await send({ convId: id, agentId, text: prompt, attachments: [] })
  return id
}
/** The App opens the side chat beside the conversation (a split pane). */
export const SIDE_OPEN = 'openwizard:side-open'

/** The Plano chip of a draft (key = conversation id or new-draft key); text replaces the field (Cancelar on a plan card). */
export function setPlan(key: string, on: boolean, text?: string): void {
  drafts.set(key, { ...(drafts.get(key) ?? EMPTY_DRAFT), plan: on, ...(text !== undefined && { text }) })
}
/** A line comment from Mudanças into the draft; false when it already has MAX.comments. */
export function addComment(key: string, c: DraftComment): boolean {
  const next = withComment(drafts.get(key) ?? EMPTY_DRAFT, c)
  if (next) drafts.set(key, next)
  return !!next
}
export function removeComment(key: string, id: string): void {
  const d = drafts.get(key)
  if (d?.comments) drafts.set(key, { ...d, comments: d.comments.filter((x) => x.id !== id) })
}

/** "Open Mudanças here": the workspace opens the panel on that tab; n changes on every call so the same place re-applies. */
export type ChangesRequest = { convId: string; focus: ChangesFocus; n: number }
let changesReq: ChangesRequest | null = null
const changesSubs = new Set<() => void>()
const subChanges = listenTo(changesSubs)
export const useChangesRequest = (): ChangesRequest | null => useSyncExternalStore(subChanges, () => changesReq)
/** Without scope: the tool's call (turnId + toolId), else the turn (turnId), else the tab's current scope. */
export function openChanges(convId: string, o: { scope?: DiffScope; turnId?: string; toolId?: string; path?: string; line?: number } = {}): void {
  const scope: DiffScope | undefined = o.scope ?? (o.turnId && o.toolId ? { kind: 'tool', turnId: o.turnId, toolId: o.toolId }
    : o.turnId ? { kind: 'turn', turnId: o.turnId } : undefined)
  changesReq = { convId, n: (changesReq?.n ?? 0) + 1,
    focus: { ...(scope && { scope }), ...(o.path && { path: o.path }), ...(o.line && { line: o.line }) } }
  changesSubs.forEach((f) => f())
}

/** Command-palette and sidebar intents for Bots: opens the new-bot dialog or the new-channel form on #/bots. */
export type BotsIntent = {
  kind: 'new-bot' | 'new-channel'
  projectId?: string | null
  suggestedName?: string
  n: number
}
let botsSeq = 0
let botsIntent: BotsIntent | null = null
const botsSubs = new Set<() => void>()
const subBots = listenTo(botsSubs)
export const useBotsIntent = (): BotsIntent | null => useSyncExternalStore(subBots, () => botsIntent)
export function startBotsAction(
  kind: 'new-bot' | 'new-channel',
  opts?: { projectId?: string | null; suggestedName?: string },
): void {
  botsIntent = {
    kind,
    ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
    ...(opts?.suggestedName !== undefined ? { suggestedName: opts.suggestedName } : {}),
    n: ++botsSeq,
  }
  botsSubs.forEach((f) => f())
  if (kind === 'new-channel') location.hash = '#/bots/canais'
  else if (!location.hash.startsWith('#/bots')) location.hash = '#/bots'
}
export function clearBotsIntent(n: number): void {
  if (botsIntent?.n !== n) return
  botsIntent = null
  botsSubs.forEach((f) => f())
}

const gitTicks = new Map<string, number>()
const gitSubs = new Set<() => void>()
const subGit = listenTo(gitSubs)
/** Read Git again: after our own commit, push, PR or action. */
export function bumpGit(convId: string): void {
  gitTicks.set(convId, (gitTicks.get(convId) ?? 0) + 1)
  gitSubs.forEach((f) => f())
}
/** Changes when the Git status may have changed (no Git event): checkpoint.changed, window focus >= 10 s apart, bumpGit(). */
export const useGitTick = (convId: string): number => useSyncExternalStore(subGit, () => gitTicks.get(convId) ?? 0)
let gitFocusAt = 0
addEventListener('focus', () => {
  if (!focused || Date.now() - gitFocusAt < 10_000) return
  gitFocusAt = Date.now()
  bumpGit(focused)
})

/** Runs (or stops) a project action; a refusal says what to do. Its output: GET .../actions/:name/output (Terminal). */
export async function runAction(convId: string, name: string, op: 'run' | 'stop' = 'run'): Promise<ActionView | null> {
  const r = await postJson<ActionView>(`/api/conversations/${enc(convId)}/actions/${enc(name)}/${op}`)
  if (r.code) toast({ code: r.code, error: r.text ? `${r.code}: ${r.text}` : r.code })
  bumpGit(convId)
  return r.body
}

/** Refreshes title/state of the pull requests recorded for a conversation (called once when the sidebar popover opens). */
export async function refreshPrs(convId: string): Promise<ConversationPrView[] | null> {
  const r = await getJson<ConversationPrView[]>(`/api/conversations/${enc(convId)}/prs?refresh=1`)
  if (r.body) dispatch({ t: 'prs', convId, prs: r.body })
  return r.body
}

// --- toasts ---
let toastN = 0
export function toast(o: Omit<Toast, 'id'>): void {
  dispatch({ t: 'toast', toast: { ...o, id: `t${++toastN}` } })
}
export const toastGone = (id: string): void => dispatch({ t: 'toastGone', id })
/** Every copy button: the clipboard, then a toast either way. */
export const copyText = (text: string, key = 'common.copied'): void =>
  void navigator.clipboard.writeText(text).then(() => toast({ key }), () => toast({ key: 'common.copyFailed' }))

// --- conversation actions (rename, pin, unread, archive, undoable soft-delete) ---
export const renameConversation = (convId: string, title: string): Promise<Result | null> =>
  command('conversation.rename', { conversationId: convId, title }).then(shown)

export const moveConversationProject = (convId: string, projectId: string | null): Promise<Result | null> =>
  command('conversation.project', { conversationId: convId, projectId }).then(shown)

/** Hands a chat to a bot (drag onto it); Undo hands it back to the agent it had. A busy chat refuses with the usual toast. */
export async function moveChatToBot(convId: string, agentId: string, name: string): Promise<void> {
  const was = s.state?.conversations.find((c) => c.id === convId)
  const prev = was?.agentId
  if (!prev || prev === agentId) return
  const r = await command('conversation.agent', { conversationId: convId, agentId })
  if (!r?.ok) return void failed(r)
  toast({ key: 'toast.movedToBot', vars: { name }, undo: () => void command('conversation.agent', { conversationId: convId, agentId: prev })
    .then((u) => (!u?.ok || !(was.model || was.provider || was.accountId) ? u : command('conversation.model', { conversationId: convId, model: was.model ?? '',
      provider: was.provider ?? '', ...(was.accountId !== null && was.accountId !== undefined && { accountId: was.accountId }) })))
    .then((u) => u?.ok || failed(u, 'toast.undoFailed')) })
}

/** Deletes a bot for good (a bot lives in its project): it leaves every team; its chats stay where they are. Undo puts both back. */
export async function deleteBot(projects: { id: string; team?: TeamConfig | null }[], agentId: string): Promise<void> {
  const r = await command('agent.archive', { agentId, archived: true })
  if (!r?.ok) return void failed(r)
  const without = (team: TeamConfig): TeamConfig => {
    const removed = new Set(team.members.filter((m) => m.agentId === agentId).map((m) => m.id || m.agentId))
    return {
      ...team,
      leaderId: team.leaderId && removed.has(team.leaderId) ? null : team.leaderId,
      members: team.members.filter((m) => m.agentId !== agentId),
      edges: (team.edges ?? []).filter((e) => !removed.has(e.from) && !removed.has(e.to)),
    }
  }
  const teams = projects.filter((p) => p.team?.members.some((m) => m.agentId === agentId)).map((p) => ({ projectId: p.id, team: p.team! }))
  const personal = s.state?.personalTeam?.members.some((m) => m.agentId === agentId) ? s.state.personalTeam : null
  for (const { projectId, team } of teams) void command('project.team', { projectId, team: without(team) })
  if (personal) {
    const team = without(personal)
    void command('team.update', { team: team.members.length ? team : null })
  }
  toast({ key: 'toast.botDeleted', undo: () => {
    void command('agent.archive', { agentId, archived: false }).then((u) => {
      if (!u?.ok) return void failed(u)
      for (const x of teams) void command('project.team', x)
      if (personal) void command('team.update', { team: personal })
    })
  } })
}

export const pinConversation = (convId: string, pinned: boolean, at?: number): Promise<Result | null> =>
  command('conversation.pin', { conversationId: convId, pinned, ...(at !== undefined && { at }) }).then(shown)

export async function snoozeConversation(convId: string, until: number): Promise<Result | null> {
  const r = await command('conversation.snooze', { conversationId: convId, until })
  if (!r?.ok) return failed(r), r
  toast({ key: 'toast.convSnoozed', undo: () => void unsnoozeConversation(convId, false) })
  return r
}

export async function unsnoozeConversation(convId: string, announce = true): Promise<Result | null> {
  const r = await command('conversation.unsnooze', { conversationId: convId })
  if (!r?.ok) return failed(r), r
  if (announce) toast({ key: 'toast.convWoken' })
  return r
}

export const markUnread = (convId: string): Promise<Result | null> =>
  command('conversation.unread', { conversationId: convId }).then(shown)

export async function archiveConversation(convId: string, archived: boolean): Promise<Result | null> {
  const r = await command('conversation.archive', { conversationId: convId, archived })
  if (!r?.ok) return failed(r), r
  toast(archived
    ? { key: 'toast.convArchived', undo: () => void archiveConversation(convId, false) }
    : { key: 'toast.convRestored' })
  return r
}

export async function undoDeleteConversation(convId: string, archived = false): Promise<Result | null> {
  const r = await command('conversation.delete', { conversationId: convId, deleted: false, archived })
  if (!r?.ok) failed(r, 'toast.undoFailed')
  return r
}

/** Deleting and settling take the pin off: Undo puts it back in its place. */
const pinOf = (convId: string): number | null => s.state?.conversations.find((c) => c.id === convId)?.pinnedAt ?? null

export async function deleteConversation(convId: string): Promise<Result | null> {
  const pin = pinOf(convId)
  const r = await command('conversation.delete', { conversationId: convId, deleted: true })
  if (!r?.ok) return failed(r), r
  const wasArchived = Boolean(r.receipt?.result?.wasArchived)
  toast({ key: 'toast.convDeleted', undo: () => void undoDeleteConversation(convId, wasArchived).then((u) => (u?.ok && pin !== null ? pinConversation(convId, true, pin) : u)) })
  return r
}

export async function settleConversation(convId: string, settled: boolean, announce = true): Promise<Result | null> {
  const pin = pinOf(convId)
  const r = await command('conversation.settle', { conversationId: convId, settled })
  if (!r?.ok) return failed(r), r
  if (announce) {
    toast(settled
      ? { key: 'toast.convSettled', undo: () => void settleConversation(convId, false, false).then((u) => (u?.ok && pin !== null ? pinConversation(convId, true, pin) : u)) }
      : { key: 'toast.convReopened' })
  }
  return r
}

export const setAutoSettle = (convId: string, enabled: boolean): Promise<Result | null> =>
  command('conversation.autoSettle', { conversationId: convId, enabled }).then(shown)

export const regenerateTitle = (convId: string): Promise<Result | null> =>
  command('conversation.regenerateTitle', { conversationId: convId }).then(shown)

/** Copies the conversation transcript as Markdown. */
export async function copyThreadMarkdown(convId: string, youLabel: string): Promise<void> {
  const loaded = s.convs[convId]?.loaded ? s.convs[convId] : null
  const snap = loaded ? null : (await getJson<Snapshot>(`/api/conversations/${enc(convId)}`)).body
  let messages = loaded?.messages ?? snap?.messages ?? []
  let more = loaded?.hasMore ?? snap?.hasMore ?? false
  while (more && messages[0]) {
    const older = (await getJson<Snapshot>(`/api/conversations/${enc(convId)}?before=${messages[0].n}`)).body
    if (!older) return toast({ key: 'common.copyFailed' }) // never half a chat as if it were all
    messages = [...older.messages, ...messages]
    more = older.hasMore && older.messages.length > 0
  }
  const entry = s.state?.conversations.find((c) => c.id === convId)
  const agents = new Map((s.state?.agents ?? []).map((a) => [a.id, a.name]))
  const lines: string[] = []
  if (entry?.title) lines.push(`# ${entry.title}`, '')
  for (const m of messages) {
    if (m.kind !== 'text' || !m.text.trim()) continue
    const guest = m.author === 'person' ? guestMessage(m.text) : null
    const who = guest ? guest.name : m.author === 'person' ? youLabel : (m.agentId ? agents.get(m.agentId) : null) || 'Agent'
    lines.push(`## ${who}`, '', (guest?.text ?? m.text).trim(), '')
  }
  copyText(lines.join('\n').trim())
}

/** Creates a new conversation in the same worktree/branch and opens it. */
export async function newThreadOnBranch(entry: { agentId: string; cwd: string; projectId: string | null; worktree?: { branch: string; base: string; path: string } | null }): Promise<void> {
  if (!entry.worktree) return
  const id = crypto.randomUUID()
  const r = await command('conversation.create', {
    conversationId: id,
    agentId: entry.agentId,
    cwd: entry.cwd,
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    worktree: { branch: entry.worktree.branch, base: entry.worktree.base },
  })
  if (!r?.ok) return void failed(r)
  location.hash = `#/c/${enc(id)}`
}
