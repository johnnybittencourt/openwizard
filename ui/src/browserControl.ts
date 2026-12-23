// UI bridge for agent browser control: receives `browser.action` SSE requests from the engine,
// resolves the conversation's open panel browser tab, marks it as agent-controlled ("IA controlando"),
// forwards the operation to the desktop main process via CDP, and posts the result back to the engine.
import { listBrowserTabs, type BrowserActionRequest, type BrowserActionResult } from '../../shared/browserControl.js'
import * as P from '../../shared/panelTabs.js'
import { postJson } from './engine.js'
import { PANEL_OPEN, isFocusedWorkspaceConv, panelDo, panelState, touchLiveBrowserTab } from './panelStore.js'

export type BrowserTabHandle = {
  getWebContentsId(): number | null
  getUrl(): string
  navigateTo(url: string): void
  setAgentActive(active: boolean, agentName?: string): void
}

const handles = new Map<string, BrowserTabHandle>()
const agentTabs = new Map<string, string>() // `${convId}\0${agentId}` -> tabId
const pausedTabs = new Set<string>() // `${convId}\0${tabId}`
const resumeWaiters = new Map<string, Set<() => void>>()
const keyOf = (convId: string, tabId: string) => `${convId}\0${tabId}`
const agentTabKey = (convId: string, agentId?: string) => `${convId}\0${agentId || ''}`

export function registerBrowserTab(convId: string, tabId: string, handle: BrowserTabHandle): () => void {
  const k = keyOf(convId, tabId)
  handles.set(k, handle)
  return () => {
    if (handles.get(k) === handle) handles.delete(k)
    pausedTabs.delete(k)
  }
}

export function interruptBrowserTab(webContentsId: number): void {
  window.desktop?.browserInterrupt?.(webContentsId)
}

export function pauseBrowserTab(convId: string, tabId: string, webContentsId?: number | null): void {
  pausedTabs.add(keyOf(convId, tabId))
  if (typeof webContentsId === 'number') interruptBrowserTab(webContentsId)
}

export function resumeBrowserTab(convId: string, tabId: string): void {
  const k = keyOf(convId, tabId)
  pausedTabs.delete(k)
  const waiters = resumeWaiters.get(k)
  if (waiters) {
    resumeWaiters.delete(k)
    for (const fn of waiters) fn()
  }
}

export function stopBrowserTab(convId: string, tabId: string, webContentsId?: number | null): void {
  const k = keyOf(convId, tabId)
  pausedTabs.delete(k)
  const waiters = resumeWaiters.get(k)
  if (waiters) {
    resumeWaiters.delete(k)
    for (const fn of waiters) fn()
  }
  if (typeof webContentsId === 'number') interruptBrowserTab(webContentsId)
}

function waitUntilResumed(convId: string, tabId: string, timeoutMs = 20_000): Promise<boolean> {
  const k = keyOf(convId, tabId)
  if (!pausedTabs.has(k)) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const onResume = () => {
      clearTimeout(timer)
      resolve(!pausedTabs.has(k))
    }
    const timer = setTimeout(() => {
      resumeWaiters.get(k)?.delete(onResume)
      resolve(false)
    }, timeoutMs)
    let set = resumeWaiters.get(k)
    if (!set) {
      set = new Set()
      resumeWaiters.set(k, set)
    }
    set.add(onResume)
  })
}

function isDesktopWebviewAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.desktop?.browserCdp) && Boolean(customElements.get('webview'))
}

async function waitFor<T>(fn: () => T | null, timeoutMs: number): Promise<T | null> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const val = fn()
    if (val !== null) return val
    await new Promise((r) => setTimeout(r, 80))
  }
  return fn()
}

async function reply(id: string, res: BrowserActionResult): Promise<void> {
  await postJson('/api/browser/result', { id, ...res })
}

export async function handleBrowserAction(req: BrowserActionRequest): Promise<void> {
  // Every connected client gets the action; one without the webview must pass on all of them, tabs included.
  const cdp = isDesktopWebviewAvailable() ? window.desktop?.browserCdp : undefined
  if (!cdp) {
    await reply(req.id, { ok: false, error: 'unsupported' })
    return
  }

  if (req.op === 'tabs') {
    const ps = panelState(req.conversationId)
    await reply(req.id, { ok: true, data: { tabs: listBrowserTabs(ps.tabs, ps.active) } })
    return
  }
  if (req.op === 'new_tab') {
    const convId = req.conversationId
    panelDo(convId, (s) => P.open(s, 'browser', { fresh: true, ...(req.url ? { url: req.url } : {}) }))
    if (isFocusedWorkspaceConv(convId)) dispatchEvent(new Event(PANEL_OPEN))
    const ps = panelState(convId)
    const tab = ps.tabs.find((x) => x.id === ps.active && x.kind === 'browser')
      ?? [...ps.tabs].reverse().find((x) => x.kind === 'browser')
    if (!tab) {
      await reply(req.id, { ok: false, error: 'no_tab' })
      return
    }
    if (req.agent?.id) agentTabs.set(agentTabKey(convId, req.agent.id), tab.id)
    touchLiveBrowserTab(convId, tab.id)
    await reply(req.id, { ok: true, data: { tabId: tab.id, url: req.url ?? '' } })
    return
  }

  if (req.op === 'close_tab') {
    const convId = req.conversationId
    const ps = panelState(convId)
    const tab = req.tabId
      ? ps.tabs.find((x) => x.id === req.tabId && x.kind === 'browser')
      : ps.tabs.find((x) => x.id === ps.active && x.kind === 'browser')
        ?? [...ps.tabs].reverse().find((x) => x.kind === 'browser')
    if (!tab) {
      await reply(req.id, { ok: false, error: 'tab_not_found' })
      return
    }
    panelDo(convId, (s) => P.close(s, tab.id))
    await reply(req.id, { ok: true, data: { closed: tab.id } })
    return
  }

  const convId = req.conversationId
  const agKey = req.agent?.id ? agentTabKey(convId, req.agent.id) : null
  const ownedTabId = agKey ? agentTabs.get(agKey) : undefined
  let ps = panelState(convId)
  let tab = req.tabId
    ? ps.tabs.find((x) => x.id === req.tabId && x.kind === 'browser')
    : (ownedTabId ? ps.tabs.find((x) => x.id === ownedTabId && x.kind === 'browser') : undefined)
      ?? ps.tabs.find((x) => x.id === ps.active && x.kind === 'browser')
      ?? [...ps.tabs].reverse().find((x) => x.kind === 'browser')

  if (!tab) {
    if (req.op !== 'navigate') {
      await reply(req.id, { ok: false, error: req.tabId ? 'tab_not_found' : 'no_tab' })
      return
    }
    if (req.tabId) {
      await reply(req.id, { ok: false, error: 'tab_not_found' })
      return
    }
    panelDo(convId, (s) => P.open(s, 'browser', { fresh: true, url: req.url }))
    if (isFocusedWorkspaceConv(convId)) dispatchEvent(new Event(PANEL_OPEN))
    ps = panelState(convId)
    tab = ps.tabs.find((x) => x.id === ps.active && x.kind === 'browser')
      ?? [...ps.tabs].reverse().find((x) => x.kind === 'browser')
    if (!tab) {
      await reply(req.id, { ok: false, error: 'no_tab' })
      return
    }
    if (agKey) agentTabs.set(agKey, tab.id)
    touchLiveBrowserTab(convId, tab.id)
    const tabId = tab.id
    const handle = await waitFor(() => handles.get(keyOf(convId, tabId)) ?? null, 4_000)
    const wcId = handle ? await waitFor(() => handle.getWebContentsId(), 4_000) : null
    if (!handle || wcId === null) {
      await reply(req.id, { ok: false, error: 'tab_not_ready' })
      return
    }
    handle.setAgentActive(true, req.agent?.name)
    try {
      const res = await cdp(wcId, { ...req, mounted: true })
      if (res.ok) {
        await reply(req.id, { ok: true, data: { tabId, ...res.data } })
      } else {
        await reply(req.id, res)
      }
    } catch (err) {
      await reply(req.id, { ok: false, error: err instanceof Error ? err.message : 'failed' })
    } finally {
      handle.setAgentActive(false)
    }
    return
  }

  const tabId = tab.id
  if (agKey) agentTabs.set(agKey, tabId)
  // Bring the tab the agent drives to the front in the side panel.
  if (ps.active !== tabId && isFocusedWorkspaceConv(convId)) {
    panelDo(convId, (s) => P.activate(s, tabId))
  }
  touchLiveBrowserTab(convId, tabId)
  const handle = await waitFor(() => handles.get(keyOf(convId, tabId)) ?? null, 2_000)
  if (!handle) {
    await reply(req.id, { ok: false, error: 'tab_not_ready' })
    return
  }

  if (pausedTabs.has(keyOf(convId, tabId))) {
    const resumed = await waitUntilResumed(convId, tabId)
    if (!resumed) {
      await reply(req.id, { ok: false, error: 'interrupted' })
      return
    }
  }

  let wcTimeout = 2_000, mounted = false
  if (req.op === 'navigate' && !handle.getUrl()) {
    handle.navigateTo(req.url)
    wcTimeout = 4_000
    mounted = true
  }
  const wcId = await waitFor(() => handle.getWebContentsId(), wcTimeout)
  if (wcId === null) {
    await reply(req.id, { ok: false, error: 'tab_not_ready' })
    return
  }

  handle.setAgentActive(true, req.agent?.name)
  try {
    const res = await cdp(wcId, req.op === 'navigate' ? { ...req, mounted } : req)
    if (res.ok) {
      await reply(req.id, { ok: true, data: { tabId, ...res.data } })
    } else {
      await reply(req.id, res)
    }
  } catch (err) {
    await reply(req.id, { ok: false, error: err instanceof Error ? err.message : 'failed' })
  } finally {
    handle.setAgentActive(false)
  }
}
