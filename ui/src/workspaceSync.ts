// Collects compact UI surface details per conversation and pushes a debounced (~400 ms) workspace
// snapshot to the engine only when the window is visible, only for the focused conversation, and
// only when the snapshot actually changed. Zero polling; idle CPU stays at zero.
import { useEffect, useRef } from 'react'
import { drafts } from '../../shared/chat/drafts.js'
import * as P from '../../shared/panelTabs.js'
import { parsePullUrl } from '../../shared/pulls.js'
import {
  buildWorkspaceSnapshot,
  WORKSPACE_NOTES_MAX_CHARS,
  type OpenFileDescriptor,
  type WorkspaceActiveDetail,
  type WorkspaceSnapshot,
} from '../../shared/workspace.js'
import { enc, postJson } from './engine.js'
import { panelState, subscribePanelStore } from './panelStore.js'

const SYNC_DEBOUNCE_MS = 400

type ChangesDetail = {
  scope: 'last' | 'conversation' | 'uncommitted' | 'turn' | 'tool'
  turnNumber?: number
  turnId?: string
  selectedFile: string | null
}
type TerminalDetail = { action?: string; running: boolean; text: string }

const fileViews = new Map<string, OpenFileDescriptor>()
const changesViews = new Map<string, ChangesDetail>()
const notesViews = new Map<string, string>()
const terminalViews = new Map<string, TerminalDetail>()
const browserTitles = new Map<string, string>()
const lastSent = new Map<string, string>()
const surfaceSubs = new Set<() => void>()

const bump = () => {
  surfaceSubs.forEach((f) => f())
}
const tabKey = (convId: string, tabId: string) => `${convId}\0${tabId}`

export function reportFileView(convId: string, info: OpenFileDescriptor | null): void {
  if (!convId) return
  if (!info) {
    if (fileViews.delete(convId)) bump()
    return
  }
  const prev = fileViews.get(convId)
  if (prev && JSON.stringify(prev) === JSON.stringify(info)) return
  fileViews.set(convId, info)
  bump()
}

export function reportChangesView(convId: string, info: ChangesDetail | null): void {
  if (!convId) return
  if (!info) {
    if (changesViews.delete(convId)) bump()
    return
  }
  const prev = changesViews.get(convId)
  if (prev && prev.scope === info.scope && prev.turnNumber === info.turnNumber && prev.turnId === info.turnId && prev.selectedFile === info.selectedFile) return
  changesViews.set(convId, info)
  bump()
}

export function reportNotesView(convId: string, text: string | null): void {
  if (!convId) return
  if (text === null) {
    if (notesViews.delete(convId)) bump()
    return
  }
  // Keep one extra char beyond the cap so buildWorkspaceSnapshot knows when it was truncated.
  const clipped = text.slice(0, WORKSPACE_NOTES_MAX_CHARS + 1)
  if (notesViews.get(convId) === clipped) return
  notesViews.set(convId, clipped)
  bump()
}

export function reportTerminalView(convId: string, tabId: string, info: TerminalDetail | null): void {
  if (!convId || !tabId) return
  const key = tabKey(convId, tabId)
  if (!info) {
    if (terminalViews.delete(key)) bump()
    return
  }
  const prev = terminalViews.get(key)
  if (prev && prev.action === info.action && prev.running === info.running && prev.text === info.text) return
  terminalViews.set(key, info)
  bump()
}

export function reportBrowserTitle(convId: string, tabId: string, title: string): void {
  if (!convId || !tabId) return
  const key = tabKey(convId, tabId)
  if (browserTitles.get(key) === title) return
  browserTitles.set(key, title)
  bump()
}

function activeDetailOf(convId: string, ps: P.PanelState, activeFilePath: string | null): WorkspaceActiveDetail | null {
  const item = ps.tabs.find((x) => x.id === ps.active)
  if (!item) return null
  if (item.kind === 'files' || item.kind === 'file') {
    const shown = item.kind === 'file' ? item.url ?? null : activeFilePath // the panel's own file tab is what the person looks at
    const fv = fileViews.get(convId)
    if (fv && (!shown || fv.path === shown)) {
      return { kind: 'files', path: fv.path, ...(fv.visibleLines ? { visibleLines: fv.visibleLines } : {}), ...(fv.selection ? { selection: fv.selection } : {}) }
    }
    return { kind: 'files', path: shown }
  }
  if (item.kind === 'changes') {
    const cv = changesViews.get(convId)
    return cv
      ? { kind: 'changes', scope: cv.scope, ...(cv.turnNumber !== undefined ? { turnNumber: cv.turnNumber } : {}), ...(cv.turnId ? { turnId: cv.turnId } : {}), selectedFile: cv.selectedFile }
      : { kind: 'changes', scope: 'last', selectedFile: null }
  }
  if (item.kind === 'notes') {
    return { kind: 'notes', text: notesViews.get(convId) ?? '' }
  }
  if (item.kind === 'terminal') {
    const tv = terminalViews.get(tabKey(convId, item.id))
    const rawLines = tv?.text ? tv.text.replace(/\r\n?/g, '\n').split('\n') : []
    if (rawLines.length > 1 && rawLines.at(-1) === '') rawLines.pop()
    return { kind: 'terminal', ...(tv?.action ? { action: tv.action } : item.action ? { action: item.action } : {}), running: tv?.running === true, lines: rawLines }
  }
  if (item.kind === 'browser') {
    const tabs = ps.tabs
      .filter((x) => x.kind === 'browser')
      .map((x) => ({
        id: x.id,
        url: x.url ?? '',
        title: browserTitles.get(tabKey(convId, x.id)) || x.title || '',
        active: x.id === ps.active,
      }))
    return { kind: 'browser', tabs }
  }
  if (item.kind === 'pr') {
    const parsed = item.url ? parsePullUrl(item.url) : null
    return { kind: 'pr', repo: parsed?.repo ?? '', number: parsed?.number ?? 0, ...(item.url ? { url: item.url } : {}) }
  }
  return { kind: 'task', ...(item.title ? { title: item.title } : {}) }
}

export function buildUiWorkspaceSnapshot(args: {
  convId: string
  route: string
  panelOpen: boolean
  activeFilePath: string | null
}): WorkspaceSnapshot {
  const { convId, route, panelOpen, activeFilePath } = args
  const ps = panelState(convId)
  const draftLength = drafts.get(convId)?.text.length ?? 0
  const tabs = ps.tabs.map((x) => ({
    id: x.id,
    kind: x.kind,
    title: x.title || (x.kind === 'browser' ? browserTitles.get(tabKey(convId, x.id)) || x.url || x.kind : x.kind === 'file' ? x.url || x.kind : x.kind),
    active: x.id === ps.active,
  }))
  const activeTab = panelOpen ? activeDetailOf(convId, ps, activeFilePath) : null
  const fv = activeFilePath ? fileViews.get(convId) : undefined
  const openFile = activeFilePath
    ? (fv && fv.path === activeFilePath ? fv : { path: activeFilePath })
    : null
  return buildWorkspaceSnapshot({
    conversationId: convId,
    route,
    panelOpen,
    rev: ps.rev,
    draftLength,
    openFile,
    tabs,
    activeTab,
  })
}

export function useWorkspaceSync(opts: {
  convId: string | null
  route: string
  panelOpen: boolean
  activeFilePath: string | null
}): void {
  const latest = useRef(opts)
  latest.current = opts
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    const clear = () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current)
        timerRef.current = undefined
      }
    }
    const pushNow = () => {
      timerRef.current = undefined
      const cur = latest.current
      if (!cur.convId) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      const snap = buildUiWorkspaceSnapshot({
        convId: cur.convId,
        route: cur.route,
        panelOpen: cur.panelOpen,
        activeFilePath: cur.activeFilePath,
      })
      const serialized = JSON.stringify(snap)
      if (lastSent.get(cur.convId) === serialized) return
      lastSent.set(cur.convId, serialized)
      void postJson(`/api/conversations/${enc(cur.convId)}/workspace`, snap)
    }
    const schedule = () => {
      clear()
      const cur = latest.current
      if (!cur.convId) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      timerRef.current = setTimeout(pushNow, SYNC_DEBOUNCE_MS)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') schedule()
      else clear()
    }

    const unsubPanel = subscribePanelStore(schedule)
    const unsubDraft = drafts.subscribe(schedule)
    surfaceSubs.add(schedule)
    document.addEventListener('visibilitychange', onVisibility)
    schedule()

    return () => {
      clear()
      unsubPanel()
      unsubDraft()
      surfaceSubs.delete(schedule)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [opts.convId, opts.route, opts.panelOpen, opts.activeFilePath])
}
