// Side-panel tabs per conversation, in memory for as long as the app runs (shared/panelTabs.ts holds the rules).
// The side panel opens only when the person asks for it (or via an explicit MCP panel_open action).
import { useSyncExternalStore } from 'react'
import * as P from '../../shared/panelTabs.js'
import { parsePullUrl } from '../../shared/pulls.js'
import { enqueuePanelAction, type PanelAction } from '../../shared/workspace.js'
import { requestFolderFocus } from './Explorer.js'
import { getClientSetting } from './settingsStore.js'

const states = new Map<string, P.PanelState>()
const subs = new Set<() => void>()
const EMPTY = P.initial()
const subscribe = (f: () => void) => (subs.add(f), () => void subs.delete(f))
export const subscribePanelStore = subscribe
const browserKey = (convId: string, tabId: string) => `${convId}\0${tabId}`

export type LiveBrowserRef = { key: string; convId: string; tabId: string; url?: string }
let liveBrowsers: string[] = [] // LRU order (newest last) used only for eviction
const liveOrder = new Map<string, number>() // monotonic creation order so DOM nodes never reorder on tab switch
let nextLiveSeq = 0
let liveSnapshot: readonly LiveBrowserRef[] = []

function syncLiveOrder(): void {
  const keep = new Set(liveBrowsers)
  for (const k of liveOrder.keys()) if (!keep.has(k)) liveOrder.delete(k)
  for (const k of liveBrowsers) if (!liveOrder.has(k)) liveOrder.set(k, ++nextLiveSeq)
}

function rebuildLiveSnapshot(): boolean {
  syncLiveOrder()
  const next: LiveBrowserRef[] = []
  for (const key of liveBrowsers) {
    const sep = key.indexOf('\0')
    const convId = key.slice(0, sep), tabId = key.slice(sep + 1)
    const item = (states.get(convId) ?? EMPTY).tabs.find((x) => x.id === tabId && x.kind === 'browser')
    if (item) next.push({ key, convId, tabId, url: item.url })
  }
  // Keep DOM order stable by creation order; Electron reloads a <webview> if its element is moved in the DOM.
  next.sort((a, b) => (liveOrder.get(a.key) ?? 0) - (liveOrder.get(b.key) ?? 0))
  if (next.length === liveSnapshot.length && next.every((x, i) => x.key === liveSnapshot[i]?.key && x.url === liveSnapshot[i]?.url)) return false
  liveSnapshot = next
  return true
}

export const usePanelState = (convId: string): P.PanelState => useSyncExternalStore(subscribe, () => states.get(convId) ?? EMPTY)
export const useLiveBrowsers = (): readonly LiveBrowserRef[] => useSyncExternalStore(subscribe, () => liveSnapshot)
export const panelState = (convId: string): P.PanelState => states.get(convId) ?? EMPTY
export const panelRev = (convId: string): number => (states.get(convId) ?? EMPTY).rev

/** Marks a browser tab as most recently used (LRU cap of 4 live instances). */
export function touchLiveBrowserTab(convId: string, tabId: string): void {
  const st = states.get(convId) ?? EMPTY
  if (!st.tabs.some((x) => x.id === tabId && x.kind === 'browser')) return
  const key = browserKey(convId, tabId)
  const next = P.touchLiveBrowser(liveBrowsers, key)
  if (next === liveBrowsers && liveSnapshot.some((x) => x.key === key)) return
  liveBrowsers = next
  if (rebuildLiveSnapshot()) subs.forEach((s) => s())
}

/** Applies a pure transition; true when anything changed. */
export function panelDo(convId: string, f: (s: P.PanelState) => P.PanelState): boolean {
  const before = states.get(convId) ?? EMPTY
  const after = f(before)
  if (after === before) return false
  states.set(convId, after)
  if (liveBrowsers.length) {
    const prefix = `${convId}\0`
    const openHere = new Set(after.tabs.filter((x) => x.kind === 'browser').map((x) => browserKey(convId, x.id)))
    const openKeys = new Set(liveBrowsers.filter((k) => !k.startsWith(prefix) || openHere.has(k)))
    liveBrowsers = P.pruneLiveBrowsers(liveBrowsers, openKeys)
    rebuildLiveSnapshot()
  }
  subs.forEach((s) => s())
  return true
}

/** Shows a GitHub/GitLab pull request in a tab of this conversation's panel, going to the conversation and opening the panel. False for any other link. */
export function openPullTab(convId: string, url: string, opts: { force?: boolean } = {}): boolean {
  if (!parsePullUrl(url)) return false
  if (!opts.force && getClientSetting('pullRequestLinksOpenInApp') === false) return false // Configurações → Diffs
  panelDo(convId, (s) => P.openPull(s, url))
  if (location.hash !== `#/c/${convId}`) location.hash = `#/c/${convId}`
  dispatchEvent(new Event(PANEL_OPEN))
  return true
}
/** The chat's private notepad, beside the chat. */
export function openNotesTab(convId: string): void {
  panelDo(convId, (s) => P.open(s, 'notes'))
  dispatchEvent(new Event(PANEL_OPEN))
}
/** A file of the conversation's project (or outside, read-only) opens beside the chat in its own tab, optionally scrolled to `line` or bound to a turn checkpoint. */
export function openFileTab(convId: string, path: string, opts: { line?: number; outside?: boolean; root?: boolean; turnId?: string } = {}): void {
  panelDo(convId, (s) => P.openFile(s, path, opts))
  if (location.hash !== `#/c/${convId}`) location.hash = `#/c/${convId}`
  dispatchEvent(new Event(PANEL_OPEN))
}
/** Opens the side panel's file explorer (Arquivos → Projeto) focused on `dir` (empty string = project root). */
export function openFolderTab(convId: string, dir: string): void {
  requestFolderFocus(convId, dir)
  panelDo(convId, (s) => P.open(s, 'files'))
  if (location.hash !== `#/c/${convId}`) location.hash = `#/c/${convId}`
  dispatchEvent(new Event(PANEL_OPEN))
}
/** Routes an http(s) link from a conversation into the side panel (PR panel for PR/MR links, in-app browser for other URLs). */
export function openLinkInApp(url: string, _e?: { metaKey?: boolean; ctrlKey?: boolean; button?: number }): boolean {
  const convId = /^#\/c\/([^/?]+)/.exec(location.hash)?.[1]
  if (!convId || !/^https?:\/\//i.test(url)) return false
  const id = decodeURIComponent(convId)
  if (parsePullUrl(url)) return openPullTab(id, url, { force: true })
  return openBrowserTab(id, url)
}
/** Shows a page in a new Navegador tab of the conversation's panel (works in desktop, web, and remote). */
export function openBrowserTab(convId: string, url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false
  panelDo(convId, (s) => P.open(s, 'browser', { fresh: true, url }))
  if (location.hash !== `#/c/${convId}`) location.hash = `#/c/${convId}`
  dispatchEvent(new Event(PANEL_OPEN))
  return true
}
export const PANEL_OPEN = 'openwizard:panel-open'

export type AgentPanelHooks = {
  openPanel(): void
  openFile(convId: string, path: string): void
  openChanges(convId: string, path?: string): void
  resolvePullUrl(convId: string, target: string): string | null
}

let focusedWorkspaceConv: string | null = null
let agentHooks: AgentPanelHooks | null = null
const queuedAgentActions = new Map<string, PanelAction[]>()

function applyAgentPanelAction(action: PanelAction): void {
  const convId = action.conversationId
  const expectedRev = action.baseRev ?? 0
  if (action.op === 'open') {
    let url: string | undefined
    if (action.kind === 'browser' && action.target && /^https?:\/\//i.test(action.target)) {
      url = action.target
    } else if (action.kind === 'pr' && action.target) {
      url = agentHooks?.resolvePullUrl(convId, action.target) ?? undefined
    }
    let applied = false
    panelDo(convId, (s) => {
      const r = P.agentOpen(s, action.kind, expectedRev, { url })
      applied = r.applied
      return r.state
    })
    if (!applied) return
    if (agentHooks) agentHooks.openPanel()
    else dispatchEvent(new Event(PANEL_OPEN))
    if (action.kind === 'files' && action.target) agentHooks?.openFile(convId, action.target)
    if (action.kind === 'changes' && action.target) agentHooks?.openChanges(convId, action.target)
    return
  }
  if (action.op === 'focus') {
    let applied = false
    panelDo(convId, (s) => {
      const r = P.agentFocus(s, { id: action.tabId, kind: action.kind }, expectedRev)
      applied = r.applied
      return r.state
    })
    if (!applied) return
    if (agentHooks) agentHooks.openPanel()
    else dispatchEvent(new Event(PANEL_OPEN))
    return
  }
  panelDo(convId, (s) => P.agentClose(s, { id: action.tabId, kind: action.kind }, expectedRev).state)
}

export function isFocusedWorkspaceConv(convId: string): boolean {
  return convId === focusedWorkspaceConv
}

/** Called by Workspace whenever the focused conversation changes; drains any queued agent actions for it. */
export function setFocusedWorkspaceConv(convId: string | null, hooks: AgentPanelHooks | null): void {
  focusedWorkspaceConv = convId
  agentHooks = hooks
  if (!convId) return
  const pending = queuedAgentActions.get(convId)
  if (!pending?.length) return
  queuedAgentActions.delete(convId)
  for (const action of pending) applyAgentPanelAction(action)
}

/** Handles a `workspace.panel` SSE event: applies now if focused, else queues up to the last 5 for that conversation. */
export function receiveAgentPanelAction(action: PanelAction): void {
  if (!action?.conversationId) return
  if (action.conversationId === focusedWorkspaceConv) {
    applyAgentPanelAction(action)
    return
  }
  const prev = queuedAgentActions.get(action.conversationId) ?? []
  queuedAgentActions.set(action.conversationId, enqueuePanelAction(prev, action))
}
