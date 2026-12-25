// Tabs of a conversation's side panel: which are open, their order, the active one, the closed ones that Ctrl+Shift+T brings
// back, and the rule for opening one on the person's behalf. Pure: every function returns the next state.
export type PanelKind = 'task' | 'files' | 'notes' | 'changes' | 'browser' | 'terminal' | 'pr' | 'file' | 'graph' | 'kanban'
export const PANEL_KINDS: ReadonlySet<PanelKind> = new Set<PanelKind>(['task', 'files', 'notes', 'changes', 'browser', 'terminal', 'pr', 'file', 'graph', 'kanban'])
export const isPanelKind = (v: unknown): v is PanelKind => typeof v === 'string' && PANEL_KINDS.has(v as PanelKind)
/** `title` is the name the person gave the tab; `page` the title the page itself reports (browser tabs); a file tab's `url` is its project path. */
export type PanelTabItem = { id: string; kind: PanelKind; title?: string; url?: string; action?: string; icon?: string; page?: string; line?: number; lineSeq?: number; openSeq?: number; outside?: boolean; root?: boolean; turnId?: string }
export type PanelState = {
  tabs: PanelTabItem[]
  active: string | null
  closed: PanelTabItem[] /* newest first */
  rev: number /* counts the person's own choices; a proactive open made against an older rev is refused */
  offered: string[] /* turns whose changes were already offered */
  n: number /* last instance number */
}

/** Browsers, terminals, pull requests (one per link) and files (one per path) can be open several times; the rest once. */
export const MULTI: ReadonlySet<PanelKind> = new Set<PanelKind>(['browser', 'terminal', 'pr', 'file'])
const LEGACY_SINGLETONS: ReadonlySet<PanelKind> = new Set<PanelKind>(['task', 'files', 'notes', 'changes'])
const CLOSED_MAX = 20
const OFFERED_MAX = 50
export const MAX_LIVE_BROWSERS = 4

export const initial = (): PanelState => ({ tabs: [], active: null, closed: [], rev: 0, offered: [], n: 0 })

function sanitizeItem(raw: unknown): PanelTabItem | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || !o.id || !isPanelKind(o.kind)) return null
  return {
    id: o.id,
    kind: o.kind,
    ...(typeof o.title === 'string' ? { title: o.title } : {}),
    ...(typeof o.url === 'string' ? { url: o.url } : {}),
    ...(typeof o.action === 'string' ? { action: o.action } : {}),
    ...(typeof o.icon === 'string' ? { icon: o.icon } : {}),
    ...(typeof o.page === 'string' ? { page: o.page } : {}),
    ...(typeof o.line === 'number' && Number.isInteger(o.line) && o.line > 0 ? { line: o.line } : {}),
    ...(o.outside === true ? { outside: true } : {}),
    ...(o.root === true ? { root: true } : {}),
    ...(typeof o.turnId === 'string' && o.turnId ? { turnId: o.turnId } : {}),
  }
}

const hasContentState = (x: PanelTabItem): boolean => Boolean(x.title || x.url || x.action)

/** Validates stored panel state, quietly dropping removed kinds (such as 'about') and untouched legacy default tabs. */
export function sanitize(raw: unknown): PanelState {
  if (typeof raw !== 'object' || raw === null) return initial()
  const o = raw as Record<string, unknown>
  const rawTabs = Array.isArray(o.tabs) ? o.tabs : null
  if (!rawTabs) return initial()
  const seen = new Set<string>()
  const parsed: PanelTabItem[] = []
  for (const x of rawTabs) {
    const item = sanitizeItem(x)
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    parsed.push(item)
  }
  const rawClosed = Array.isArray(o.closed) ? o.closed : []
  const closed: PanelTabItem[] = []
  for (const x of rawClosed) {
    const item = sanitizeItem(x)
    if (item && closed.length < CLOSED_MAX) closed.push(item)
  }
  const rawActive = typeof o.active === 'string' ? o.active : null
  const rev = typeof o.rev === 'number' && Number.isFinite(o.rev) ? o.rev : 0
  const offered = Array.isArray(o.offered) ? o.offered.filter((x): x is string => typeof x === 'string').slice(-OFFERED_MAX) : []
  const n = typeof o.n === 'number' && Number.isFinite(o.n) ? o.n : 0
  // New code always assigns 'browser:<n>' to browser tabs; a bare id === 'browser' only existed in the old 5-tab default.
  const hasLegacyDefault = parsed.some((x) => x.id === 'browser' && x.kind === 'browser')
  const tabs = hasLegacyDefault
    ? parsed.filter((x) => {
        if (x.id === rawActive || hasContentState(x)) return true
        if (x.id === 'browser' && x.kind === 'browser') return false
        return !(LEGACY_SINGLETONS.has(x.kind) && x.id === x.kind)
      })
    : parsed
  const active = rawActive === null ? null : tabs.some((x) => x.id === rawActive) ? rawActive : (tabs[0]?.id ?? null)
  return { tabs, active, closed, rev, offered, n }
}

/** LRU list of live browser tab keys (newest last), capped at `max`. */
export function touchLiveBrowser(live: readonly string[], key: string, max = MAX_LIVE_BROWSERS): string[] {
  if (max <= 0) return []
  if (live.at(-1) === key && live.length <= max) return live as string[]
  const next = live.filter((k) => k !== key)
  next.push(key)
  return next.length > max ? next.slice(next.length - max) : next
}

/** Drops live browser keys whose tabs have been closed. */
export function pruneLiveBrowsers(live: readonly string[], openKeys: ReadonlySet<string>): string[] {
  const next = live.filter((k) => openKeys.has(k))
  return next.length === live.length ? (live as string[]) : next
}
export const activeKind = (s: PanelState): PanelKind | null => s.tabs.find((x) => x.id === s.active)?.kind ?? null
type Opts = { fresh?: boolean; url?: string; action?: string; line?: number; outside?: boolean; root?: boolean; turnId?: string }

const add = (s: PanelState, kind: PanelKind, o: Opts): PanelState => {
  const n = s.n + 1
  const item: PanelTabItem = {
    id: MULTI.has(kind) ? `${kind}:${n}` : kind,
    kind,
    ...(o.url ? { url: o.url } : {}),
    ...(o.action ? { action: o.action } : {}),
    ...(o.line ? { line: o.line, lineSeq: 1 } : {}),
    ...(o.outside ? { outside: true } : {}),
    ...(o.root ? { root: true } : {}),
    ...(o.turnId ? { turnId: o.turnId } : {}),
  }
  return { ...s, tabs: [...s.tabs, item], active: item.id, n }
}

/** The person opens a surface: the open one is shown, else a new tab; `fresh` always makes another browser or terminal. */
export function open(s: PanelState, kind: PanelKind, o: Opts = {}): PanelState {
  const have = s.tabs.find((x) => x.kind === kind)
  const next = have && !(o.fresh && MULTI.has(kind)) ? { ...s, active: have.id } : add(s, kind, o)
  return { ...next, rev: s.rev + 1 }
}

/** A pull request opens in a tab of its own: the one already open for this link is shown, else a new tab. Not offered by "+". */
export function openPull(s: PanelState, url: string): PanelState {
  const have = s.tabs.find((x) => x.kind === 'pr' && x.url === url)
  return { ...(have ? { ...s, active: have.id } : add(s, 'pr', { url })), rev: s.rev + 1 }
}

/** A file from the chat (a chip, a link) opens in its own tab beside it: the one already open for this path is shown. */
export function openFile(s: PanelState, path: string, o: { line?: number; outside?: boolean; root?: boolean; turnId?: string } = {}): PanelState {
  const have = s.tabs.find((x) => x.kind === 'file' && x.url === path && Boolean(x.root) === Boolean(o.root))
  if (have) {
    const nextTabs = s.tabs.map((x) => (x.id === have.id
      ? {
          ...x,
          openSeq: (x.openSeq ?? 0) + 1,
          ...(o.line ? { line: o.line, lineSeq: (x.lineSeq ?? 0) + 1 } : {}),
          ...(o.outside !== undefined ? { outside: o.outside || undefined } : {}),
          ...(o.turnId ? { turnId: o.turnId } : {}),
        }
      : x))
    return { ...s, tabs: nextTabs, active: have.id, rev: s.rev + 1 }
  }
  return { ...add(s, 'file', { url: path, ...(o.line ? { line: o.line } : {}), ...(o.outside ? { outside: true } : {}), ...(o.root ? { root: true } : {}), ...(o.turnId ? { turnId: o.turnId } : {}) }), rev: s.rev + 1 }
}

/**
 * A path the agent wrote (absolute, or relative to its folder `cwd`) as the project path the file routes read, with
 * forward slashes; null when it points outside the folder. Windows drive paths compare without case.
 */
export function projectPath(target: string, cwd: string): string | null {
  const norm = (p: string) => p.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  let p = norm(target)
  const base = norm(cwd)
  if (/^([a-z]:)?\//i.test(p)) {
    const inside = /^[a-z]:/i.test(base) ? p.toLowerCase().startsWith(`${base.toLowerCase()}/`) : p.startsWith(`${base}/`)
    if (!base || !inside) return null
    p = p.slice(base.length + 1)
  }
  p = p.replace(/^(\.\/)+/, '')
  return p && !/^[a-z]:/i.test(p) && !p.split('/').includes('..') ? p : null
}

export const activate = (s: PanelState, id: string): PanelState => (s.tabs.some((x) => x.id === id) ? { ...s, active: id, rev: s.rev + 1 } : s)
/** The chooser: nothing active. */
export const deselect = (s: PanelState): PanelState => ({ ...s, active: null, rev: s.rev + 1 })

function drop(s: PanelState, ids: ReadonlySet<string>, keep: string | null): PanelState {
  const gone = s.tabs.filter((x) => ids.has(x.id))
  if (!gone.length) return s
  const tabs = s.tabs.filter((x) => !ids.has(x.id))
  let active = s.active
  if (active && ids.has(active)) {
    const i = s.tabs.findIndex((x) => x.id === active)
    active = keep ?? s.tabs.slice(i + 1).find((x) => !ids.has(x.id))?.id ?? tabs.at(-1)?.id ?? null
  }
  // A terminal's process is gone with its tab: nothing to bring back.
  const back = gone.filter((x) => x.kind !== 'terminal').reverse()
  const closed = [...back, ...s.closed.filter((c) => !back.some((b) => b.id === c.id))].slice(0, CLOSED_MAX)
  return { ...s, tabs, active, closed, rev: s.rev + 1 }
}
export const close = (s: PanelState, id: string): PanelState => drop(s, new Set([id]), null)
export const closeOthers = (s: PanelState, id: string): PanelState => drop(s, new Set(s.tabs.filter((x) => x.id !== id).map((x) => x.id)), id)
export function closeRight(s: PanelState, id: string): PanelState {
  const i = s.tabs.findIndex((x) => x.id === id)
  return i < 0 ? s : drop(s, new Set(s.tabs.slice(i + 1).map((x) => x.id)), id)
}
export const closeAll = (s: PanelState): PanelState => drop(s, new Set(s.tabs.map((x) => x.id)), null)

/** Ctrl+Shift+T: the last closed tab comes back at the end and is shown. */
export function reopen(s: PanelState): PanelState {
  const i = s.closed.findIndex((c) => !s.tabs.some((x) => x.id === c.id || (!MULTI.has(c.kind) && x.kind === c.kind)))
  if (i < 0) return s
  const item = s.closed[i]!
  return { ...s, tabs: [...s.tabs, item], active: item.id, closed: s.closed.filter((_, j) => j !== i), rev: s.rev + 1 }
}

/** Drag: `id` takes the place of `onto`. */
export function move(s: PanelState, id: string, onto: string): PanelState {
  const from = s.tabs.findIndex((x) => x.id === id)
  const to = s.tabs.findIndex((x) => x.id === onto)
  if (from < 0 || to < 0 || from === to) return s
  const tabs = [...s.tabs]
  tabs.splice(to, 0, tabs.splice(from, 1)[0]!)
  return { ...s, tabs }
}

/**
 * A new browser tab right after `after` ("+" of the browser, Ctrl+T, a link that opens a new window). Shown unless `background`
 * (a middle-clicked link): a background tab has no page element until it is first shown.
 */
export function openBrowserAfter(s: PanelState, after: string, o: { url?: string; background?: boolean } = {}): PanelState {
  const n = s.n + 1
  const item: PanelTabItem = { id: `browser:${n}`, kind: 'browser', ...(o.url ? { url: o.url } : {}) }
  const i = s.tabs.findIndex((x) => x.id === after)
  const tabs = [...s.tabs]
  tabs.splice(i < 0 ? tabs.length : i + 1, 0, item)
  return { ...s, tabs, n, active: o.background ? s.active : item.id, rev: s.rev + 1 }
}

/** Ctrl+W in the browser: the tab closes; the last browser tab is replaced by an empty one (the start page) in its place. */
export function closeBrowser(s: PanelState, id: string): PanelState {
  const i = s.tabs.findIndex((x) => x.id === id)
  if (i < 0) return s
  if (s.tabs.some((x) => x.kind === 'browser' && x.id !== id)) return close(s, id)
  const d = drop(s, new Set([id]), null)
  const n = d.n + 1
  const item: PanelTabItem = { id: `browser:${n}`, kind: 'browser' }
  const tabs = [...d.tabs]
  tabs.splice(i, 0, item)
  return { ...d, tabs, n, active: item.id }
}

export const patch = (s: PanelState, id: string, p: Partial<Pick<PanelTabItem, 'title' | 'url' | 'action' | 'icon' | 'page'>>): PanelState => {
  const cur = s.tabs.find((x) => x.id === id)
  if (!cur || (Object.keys(p) as (keyof typeof p)[]).every((k) => cur[k] === p[k])) return s
  return { ...s, tabs: s.tabs.map((x) => (x.id === id ? { ...x, ...p } : x)) }
}

/**
 * The app opens a surface (turn changes, a page the agent looked at, a local server). Refused once the person chose anything
 * since `rev` was read. Mudanças: once per turn, never over itself. A browser: only into one that has no page yet.
 */
export function openProactive(s: PanelState, kind: 'changes' | 'browser', rev: number, o: { turn?: string; url?: string } = {}): { state: PanelState; opened: boolean } {
  const fresh = rev === s.rev
  if (kind === 'changes') {
    if (o.turn && s.offered.includes(o.turn)) return { state: s, opened: false }
    const opened = fresh && activeKind(s) !== 'changes'
    const offered = o.turn ? [...s.offered, o.turn].slice(-OFFERED_MAX) : s.offered
    if (!opened) return { state: { ...s, offered }, opened }
    const have = s.tabs.find((x) => x.kind === 'changes')
    const next = have ? { ...s, active: have.id } : add(s, 'changes', {})
    return { state: { ...next, offered }, opened }
  }
  if (!fresh || !o.url) return { state: s, opened: false }
  const empty = s.tabs.find((x) => x.kind === 'browser' && !x.url)
  if (empty) return { state: { ...s, tabs: s.tabs.map((x) => (x === empty ? { ...x, url: o.url } : x)), active: empty.id }, opened: true }
  if (s.tabs.some((x) => x.kind === 'browser')) return { state: s, opened: false }
  return { state: add(s, 'browser', { url: o.url }), opened: true }
}

/** Dev-server ports listening after a turn that were absent from both the turn-start baseline and its retry. */
export function newPorts(before: readonly number[], retry: readonly number[], after: readonly number[]): number[] {
  const baseline = new Set<number>([...before, ...retry])
  return after.filter((p) => !baseline.has(p))
}

/**
 * Agent-requested panel actions (MCP panel_open / panel_focus / panel_close). They honour `rev`:
 * if the person made any choice since `rev` was captured, the action is refused. Applying one never
 * increments `rev` so consecutive agent actions succeed while any subsequent human choice still wins.
 */
export function agentOpen(s: PanelState, kind: PanelKind, rev: number, o: { url?: string } = {}): { state: PanelState; applied: boolean; tabId: string | null } {
  // A file tab needs its path: only the person opens one (agents are offered AGENT_PANEL_KINDS, which has no 'file').
  if (rev !== s.rev || kind === 'file') return { state: s, applied: false, tabId: null }
  if (kind === 'pr') {
    const have = o.url ? s.tabs.find((x) => x.kind === 'pr' && x.url === o.url) : s.tabs.find((x) => x.kind === 'pr')
    const next = have ? (s.active === have.id ? s : { ...s, active: have.id }) : add(s, 'pr', o.url ? { url: o.url } : {})
    return { state: next, applied: true, tabId: next.active }
  }
  if (kind === 'browser') {
    if (o.url) {
      const same = s.tabs.find((x) => x.kind === 'browser' && x.url === o.url)
      if (same) return { state: s.active === same.id ? s : { ...s, active: same.id }, applied: true, tabId: same.id }
      const empty = s.tabs.find((x) => x.kind === 'browser' && !x.url)
      if (empty) {
        const next = { ...s, tabs: s.tabs.map((x) => (x === empty ? { ...x, url: o.url } : x)), active: empty.id }
        return { state: next, applied: true, tabId: empty.id }
      }
      const next = add(s, 'browser', { url: o.url })
      return { state: next, applied: true, tabId: next.active }
    }
    const have = s.tabs.find((x) => x.kind === 'browser')
    const next = have ? (s.active === have.id ? s : { ...s, active: have.id }) : add(s, 'browser', {})
    return { state: next, applied: true, tabId: next.active }
  }
  const have = s.tabs.find((x) => x.kind === kind)
  const next = have ? (s.active === have.id ? s : { ...s, active: have.id }) : add(s, kind, {})
  return { state: next, applied: true, tabId: next.active }
}

export function agentFocus(s: PanelState, target: { id?: string; kind?: PanelKind }, rev: number): { state: PanelState; applied: boolean; tabId: string | null } {
  if (rev !== s.rev) return { state: s, applied: false, tabId: null }
  const found = (target.id ? s.tabs.find((x) => x.id === target.id) : undefined)
    ?? (target.kind ? s.tabs.find((x) => x.kind === target.kind) : undefined)
  if (!found) return { state: s, applied: false, tabId: null }
  return { state: s.active === found.id ? s : { ...s, active: found.id }, applied: true, tabId: found.id }
}

export function agentClose(s: PanelState, target: { id?: string; kind?: PanelKind }, rev: number): { state: PanelState; applied: boolean; tabId: string | null } {
  if (rev !== s.rev) return { state: s, applied: false, tabId: null }
  const found = (target.id ? s.tabs.find((x) => x.id === target.id) : undefined)
    ?? (target.kind ? s.tabs.find((x) => x.kind === target.kind) : undefined)
    ?? (s.active ? s.tabs.find((x) => x.id === s.active) : undefined)
  if (!found) return { state: s, applied: false, tabId: null }
  const next = drop(s, new Set([found.id]), null)
  return { state: { ...next, rev: s.rev }, applied: true, tabId: found.id }
}
