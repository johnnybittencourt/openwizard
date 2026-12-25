// The Navegador settings, as pure rules: what the address bar does with a search, the viewport sizes, the webview session.
import { toUrl } from './url.js'

export const SEARCH_TEMPLATES: Record<string, string> = {
  duckduckgo: 'https://duckduckgo.com/?q=%s',
  google: 'https://www.google.com/search?q=%s',
  bing: 'https://www.bing.com/search?q=%s',
  brave: 'https://search.brave.com/search?q=%s',
  kagi: 'https://kagi.com/search?q=%s',
  ecosia: 'https://www.ecosia.org/search?q=%s',
}
const fill = (template: string, q: string) => template.replaceAll('%s', encodeURIComponent(q))

/** A custom search URL is http(s) with %s where the query goes; %s in the host would send the query to another host. */
export function validSearchTemplate(template: string): boolean {
  if (!template.includes('%s')) return false
  try {
    const a = new URL(fill(template, 'a')), b = new URL(fill(template, 'b'))
    return (a.protocol === 'http:' || a.protocol === 'https:') && `${a.username}:${a.password}@${a.host}` === `${b.username}:${b.password}@${b.host}`
  } catch {
    return false
  }
}

export function searchTemplate(engine: string, custom: string): string {
  if (engine !== 'custom') return SEARCH_TEMPLATES[engine] ?? SEARCH_TEMPLATES.duckduckgo!
  return validSearchTemplate(custom.trim()) ? custom.trim() : SEARCH_TEMPLATES.duckduckgo!
}

/** Address bar: a URL or host opens, anything else is searched with the chosen engine. */
export function addressTarget(raw: string, template: string): string | null {
  const s = raw.trim()
  if (!s) return null
  return toUrl(s) ?? fill(template, s)
}

/** Device sizes (CSS pixels), Chrome's own list. */
export const VIEWPORTS: Record<string, { w: number; h: number }> = {
  'iphone-se': { w: 375, h: 667 }, 'iphone-14-pro-max': { w: 430, h: 932 }, 'pixel-7': { w: 412, h: 915 }, 'ipad-mini': { w: 768, h: 1024 },
  'ipad-pro': { w: 1024, h: 1366 }, 'surface-pro-7': { w: 912, h: 1368 }, 'nest-hub': { w: 1024, h: 600 },
}

/** The webview session of a profile: the default one is the app's own; others keep their own cookies; the private one lives in
 *  memory only (no `persist:`), so it is gone when the app closes. */
export const INCOGNITO_PROFILE = 'incognito'
export function browserPartition(profileId: string): string {
  const id = profileId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  if (id === INCOGNITO_PROFILE) return 'browser-incognito'
  return !id || id === 'default' ? 'persist:browser' : `persist:browser-${id}`
}
export const PARTITION_OK = /^(persist:browser(-[a-z0-9_-]{1,40})?|browser-incognito)$/

/** Profiles the person made (the default one and the private one are always there, not listed). */
export type BrowserProfile = { id: string; name: string }
export const PROFILE_MAX = 24, PROFILE_NAME_MAX = 48
export function parseProfiles(raw: unknown): BrowserProfile[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set(['default', INCOGNITO_PROFILE]), out: BrowserProfile[] = []
  for (const p of raw) {
    if (typeof p !== 'object' || p === null) continue
    const { id, name } = p as Record<string, unknown>
    if (typeof id !== 'string' || typeof name !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(id) || seen.has(id) || !name.trim()) continue
    seen.add(id)
    out.push({ id, name: name.trim().slice(0, PROFILE_NAME_MAX) })
    if (out.length === PROFILE_MAX) break
  }
  return out
}
/** "Novo perfil", "Novo perfil 2"…: the first name nobody has. */
export function freeProfileName(base: string, taken: readonly string[]): string {
  let name = base
  for (let i = 2; taken.includes(name); i++) name = `${base} ${i}`
  return name
}

/** Pages seen, newest first, per project: the empty tab offers them again. */
export type HistoryEntry = { url: string; at: number; title?: string }
export const HISTORY_MAX = 50, HISTORY_PROJECTS_MAX = 20
/** A web address without credentials, or null (other schemes and very long ones are not kept). */
export function historyUrl(raw: string): string | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    u.username = u.password = ''
    return u.href.length > 2048 ? null : u.href
  } catch {
    return null
  }
}
export function pushHistory(list: readonly HistoryEntry[], rawUrl: string, at: number, title?: string): HistoryEntry[] {
  const url = historyUrl(rawUrl)
  if (!url) return [...list]
  const key = (u: string) => u.replace(/\/$/, '')
  const old = list.find((e) => key(e.url) === key(url))
  const entry: HistoryEntry = { url, at, ...((title?.trim() || old?.title) && { title: (title?.trim() || old?.title)!.slice(0, 200) }) }
  return [entry, ...list.filter((e) => e !== old)].slice(0, HISTORY_MAX)
}
export function parseHistory(raw: unknown): Record<string, HistoryEntry[]> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: Record<string, HistoryEntry[]> = {}
  for (const [k, v] of Object.entries(raw).slice(0, HISTORY_PROJECTS_MAX)) {
    if (!Array.isArray(v)) continue
    out[k] = v.filter((e): e is HistoryEntry => typeof e === 'object' && e !== null && typeof e.url === 'string' && !!historyUrl(e.url) && Number.isFinite(e.at) && (e.title === undefined || typeof e.title === 'string')).slice(0, HISTORY_MAX)
  }
  return out
}

export type HistoryTimer = { set(fn: () => void, ms: number): unknown; clear(id: unknown): void }
export type HistoryRecorder = {
  navigate(project: string, url: string): void
  title(project: string, url: string, title: string): void
  flush(): void
  cancel(): void
}
const defaultTimer: HistoryTimer = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>) }

/** Coalesces a navigation and its subsequent title update into one trailing write (default 500 ms). */
export function createHistoryRecorder(
  commit: (project: string, url: string, title?: string) => void,
  timer: HistoryTimer = defaultTimer,
  delayMs = 500,
): HistoryRecorder {
  let pending: { project: string; url: string; title?: string } | null = null
  let handle: unknown = null
  const clearHandle = () => {
    if (handle !== null) {
      timer.clear(handle)
      handle = null
    }
  }
  const flush = () => {
    clearHandle()
    if (!pending) return
    const item = pending
    pending = null
    commit(item.project, item.url, item.title)
  }
  const arm = () => {
    clearHandle()
    handle = timer.set(flush, delayMs)
  }
  return {
    navigate(project, rawUrl) {
      const url = historyUrl(rawUrl)
      if (!url) return
      if (pending && (pending.project !== project || pending.url !== url)) flush()
      pending = { project, url, title: pending?.title }
      arm()
    },
    title(project, rawUrl, rawTitle) {
      const url = historyUrl(rawUrl)
      const title = rawTitle.trim()
      if (!url || !title) return
      if (pending && pending.project === project && pending.url === url) {
        pending.title = title
        arm()
        return
      }
      if (pending) flush()
      pending = { project, url, title }
      arm()
    },
    flush,
    cancel() {
      clearHandle()
      pending = null
    },
  }
}

/** Zoom steps of the "Zoom" control (the same ones the default-zoom setting offers). */
export const ZOOM_STEPS = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2]
export function stepZoom(z: number, dir: 1 | -1): number {
  const i = ZOOM_STEPS.findIndex((s) => s >= z - 0.001)
  const at = i < 0 ? ZOOM_STEPS.length - 1 : i
  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, dir === 1 ? (ZOOM_STEPS[at]! > z + 0.001 ? at : at + 1) : at - 1))]!
}

/** Device toolbar limits (CSS pixels). */
export const VIEWPORT_MIN = 240, VIEWPORT_MAX = 3840, VIEWPORT_MAX_AREA = 3840 * 2160
export function validViewport(w: number, h: number): boolean {
  return Number.isInteger(w) && Number.isInteger(h) && w >= VIEWPORT_MIN && w <= VIEWPORT_MAX && h >= VIEWPORT_MIN && h <= VIEWPORT_MAX && w * h <= VIEWPORT_MAX_AREA
}

/** What a failed page load means to the person: the text key suffix (br.err.<kind>) for Chromium's ERR_ name. */
export function loadErrorKind(description: string): 'refused' | 'dns' | 'timeout' | 'reset' | 'cert' | 'offline' | 'crashed' | 'other' {
  const d = description.toUpperCase()
  if (d.includes('CONNECTION_REFUSED')) return 'refused'
  if (d.includes('NAME_NOT_RESOLVED') || d.includes('ADDRESS_NOT_FOUND')) return 'dns'
  if (d.includes('TIMED_OUT')) return 'timeout'
  if (d.includes('CONNECTION_RESET') || d.includes('CONNECTION_CLOSED') || d.includes('EMPTY_RESPONSE')) return 'reset'
  if (d.includes('CERT') || d.includes('SSL')) return 'cert'
  if (d.includes('INTERNET_DISCONNECTED') || d.includes('NETWORK_CHANGED')) return 'offline'
  if (d.includes('PAGE_CRASHED')) return 'crashed'
  return 'other'
}

/** Asks `read` again every time while coalescing concurrent calls; a failed or undefined read keeps the last value. */
export function latest<T>(read: () => Promise<T | undefined>): { last(): T | null; ask(): Promise<T | null> } {
  let value: T | null = null
  let pending: Promise<T | null> | null = null
  return {
    last: () => value,
    ask() {
      if (!pending) {
        pending = Promise.resolve()
          .then(read)
          .then(
            (v) => {
              pending = null
              if (v !== undefined) value = v
              return value
            },
            () => {
              pending = null
              return value
            },
          )
      }
      return pending
    },
  }
}
