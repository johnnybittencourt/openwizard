// Browser navigation history, stored per project in its own store so writes never bump settingsStore's global version.
// Persistence is deferred to an idle callback and coalesced.
import { useSyncExternalStore } from 'react'
import { BRAND } from '../../shared/brand.js'
import { HISTORY_PROJECTS_MAX, parseHistory, pushHistory, type HistoryEntry } from '../../shared/browserPrefs.js'

const STORAGE_KEY = `${BRAND.id}.settings.browserHistory`
const EMPTY: readonly HistoryEntry[] = []

function readStored(): Record<string, HistoryEntry[]> {
  try {
    return parseHistory(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'))
  } catch {
    return {}
  }
}

let all: Record<string, HistoryEntry[]> = readStored()
const listeners = new Set<() => void>()
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn))

let writeScheduled = false
function scheduleWrite(): void {
  if (writeScheduled) return
  writeScheduled = true
  const run = () => {
    writeScheduled = false
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(all))
    } catch {} // blocked storage: history still lives for this session
  }
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback
  if (typeof ric === 'function') ric(run, { timeout: 2000 })
  else setTimeout(run, 0)
}

export function useBrowserHistory(project: string): readonly HistoryEntry[] {
  return useSyncExternalStore(subscribe, () => all[project] ?? EMPTY)
}

export function recordBrowserHistory(project: string, url: string, title?: string): void {
  const prev = all[project] ?? []
  const nextList = pushHistory(prev, url, Date.now(), title)
  const rest = Object.entries(all).filter(([k]) => k !== project).slice(0, HISTORY_PROJECTS_MAX - 1)
  all = { [project]: nextList, ...Object.fromEntries(rest) }
  scheduleWrite()
  listeners.forEach((f) => f())
}

export function forgetBrowserHistory(project: string, url: string): void {
  const prev = all[project]
  if (!prev) return
  const nextList = prev.filter((e) => e.url !== url)
  if (nextList.length === prev.length) return
  all = { ...all, [project]: nextList }
  scheduleWrite()
  listeners.forEach((f) => f())
}
