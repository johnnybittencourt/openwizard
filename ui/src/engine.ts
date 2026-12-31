// The engine over HTTP: token, fetch, the event stream, commands and downloads. State lives in store.ts.
import { useSyncExternalStore } from 'react'
import { untilAnswered, waitsFor } from '../../shared/once.js'
import { onSilence } from '../../shared/silence.js'
import type { AnyEvent } from '../../shared/views.js'

export type { ProviderId, ProviderStatus, RestView, StateView } from '../../shared/views.js'
// Settings.tsx and status.tsx read engine state from here; store.ts holds it (cyclic import, used only at call time).
export { useEngineState } from './store.js'

export type Receipt = { commandId: string; type: string; status: 'accepted' | 'rejected'; result: Record<string, unknown> | null
  error: { code: string; message: string } | null; seq: number; at: number }
/** ok = accepted receipt. code = the refusal code, or the HTTP error / status; null when accepted. */
export type Result = { ok: boolean; code: string | null; receipt: Receipt | null; status: number }

// Per-launch API token (ADR-039). Desktop: asked from the shell. Browser: the engine prints a URL with #token=...;
// it moves to sessionStorage (survives a reload of this tab only) and leaves the address bar before anything renders.
const KEY = 'openwizard.apiToken'
const fromUrl = /^#token=([\w-]+)$/.exec(location.hash)?.[1]
if (fromUrl) history.replaceState(null, '', location.pathname + location.search)
const stored = (): string | null => {
  try {
    if (fromUrl) sessionStorage.setItem(KEY, fromUrl)
    return sessionStorage.getItem(KEY) ?? fromUrl ?? null
  } catch {
    return fromUrl ?? null // storage blocked: this page load still works
  }
}
const shell = window.desktop as { token?: () => Promise<string | null> } | undefined
let token: Promise<string | null> | null = null
let needsToken = false // a 401: this page has no token, or one from an earlier launch
const tokenSubs = new Set<() => void>()

export async function authHeader(): Promise<Record<string, string>> {
  const t = await (token ??= shell?.token ? shell.token().catch(() => null) : Promise.resolve(stored()))
  return t ? { authorization: `Bearer ${t}` } : {}
}
export function unauthorized(): void {
  if (needsToken) return
  needsToken = true
  tokenSubs.forEach((f) => f())
}
export const useNeedsToken = (): boolean =>
  useSyncExternalStore((f) => (tokenSubs.add(f), () => void tokenSubs.delete(f)), () => needsToken)

/** fetch with the API token (desktop / #token) or same-origin device cookie, plus CSRF header. */
export async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: { 'X-OpenWizard': '1', ...(init.headers as Record<string, string>), ...(await authHeader()) },
  })
  if (r.status === 401) unauthorized()
  return r
}

/** GET as JSON; null on any failure (the caller shows its own line). */
/** Path segment escape for route URLs. */
export const enc = encodeURIComponent
export async function getJson<T>(path: string, signal?: AbortSignal): Promise<{ status: number; body: T | null }> {
  try {
    const r = await api(path, { signal })
    return { status: r.status, body: r.ok ? ((await r.json()) as T) : null }
  } catch {
    return { status: 0, body: null }
  }
}

/** POST JSON to a route (Git, worktree, project actions). code = the route's error code, or the status; 'offline' with no answer.
 * text = the route's redacted detail, for "Copiar erro". */
export async function postJson<T>(path: string, body: unknown = {}): Promise<{ status: number; body: T | null; code: string | null; text?: string }> {
  try {
    const r = await api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const b = (await r.json().catch(() => null)) as { error?: unknown; code?: unknown; text?: unknown } | null
    if (r.ok) return { status: r.status, body: b as T | null, code: null }
    return { status: r.status, body: null, code: typeof b?.code === 'string' ? b.code : typeof b?.error === 'string' ? b.error : String(r.status), ...(typeof b?.text === 'string' && { text: b.text }) }
  } catch {
    return { status: 0, body: null, code: 'offline' }
  }
}

/** POST to a brain route. On a refusal `error` is its code, for errorKey(); the other fields come as sent. */
export async function postBrain<T extends object = object>(path: string, body: unknown): Promise<{ ok: boolean; error?: string } & Partial<T>> {
  try {
    const r = await api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const b = (await r.json().catch(() => ({}))) as { error?: string; code?: string } & Partial<T>
    return { ...b, ok: r.ok, ...(!r.ok && { error: b.code ?? b.error ?? 'error' }) }
  } catch {
    return { ok: false, error: 'offline' } as { ok: boolean; error?: string } & Partial<T>
  }
}

export type StreamEvent = { seq: number; type: string; data: unknown }
export type Stream = { close(): void; now(): void /* reconnect without waiting */ }

/** The engine's event stream, read with fetch (EventSource cannot send the token). Reconnects with Last-Event-ID; a 401 ends it.
 * onOpen(resumed): resumed = the server continues after the last event this page saw. */
export function listen(h: { onOpen(resumed: boolean): void; onEvent(e: StreamEvent): void; onDown(): void }): Stream {
  let ended = false
  let ac = new AbortController() // of this try
  let last: number | null = null
  let wake = () => {}
  void (async () => {
    while (!ended) {
      const mine = ac = new AbortController()
      const quiet = onSilence(() => mine.abort()) // the engine pings: silence is a dead connection
      try {
        const r = await api('/api/events', { signal: ac.signal, headers: last === null ? {} : { 'last-event-id': String(last) } })
        if (r.status === 401) return // ponytail: a token from an earlier launch; the new URL (or desktop reload) brings a fresh one
        if (r.ok && r.body) {
          quiet.heard()
          h.onOpen(last !== null)
          const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
          let buf = ''
          for (let c = await reader.read(); !c.done; c = await reader.read()) {
            quiet.heard()
            buf += c.value
            for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
              const frame = buf.slice(0, i)
              buf = buf.slice(i + 2)
              const type = /^event: (.*)$/m.exec(frame)?.[1]
              const id = /^id: (\d+)$/m.exec(frame)?.[1]
              const data = frame.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n')
              if (!type) continue
              const parsed = data ? (JSON.parse(data) as unknown) : null
              if (id) last = Number(id)
              if (type === 'reset') last = (parsed as { seq: number }).seq
              h.onEvent({ seq: id ? Number(id) : last ?? 0, type, data: parsed })
            }
          }
        }
      } catch {
        // engine away or aborted: retry below, unless closed
      } finally {
        quiet.stop()
      }
      if (ended) return
      h.onDown()
      await new Promise<void>((ok) => {
        const t = setTimeout(ok, 2000)
        wake = () => (clearTimeout(t), ok())
      })
    }
  })()
  return { close: () => ((ended = true), ac.abort()), now: () => wake() }
}

/** An SSE event as the reducer reads it: the server sends the whole decoded event as data. */
export const asEvent = (e: StreamEvent): AnyEvent | null =>
  e.data && typeof e.data === 'object' && 'type' in e.data && 'seq' in e.data ? (e.data as AnyEvent) : null

/** Sends one command; null = no answer, for what makes something even asking again under the same id (the caller treats it as unconfirmed). */
export function command(type: string, payload: Record<string, unknown>, id: string = crypto.randomUUID()): Promise<Result | null> {
  return untilAnswered(async () => {
    const r = await api('/api/commands', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, type, payload }) })
    const body = (await r.json().catch(() => null)) as { receipt?: Receipt; error?: string } | null
    const receipt = body?.receipt ?? null
    if (!receipt && (r.ok || r.status === 502 || r.status === 504)) throw new Error('cut') // the answer was cut, or the relay lost the engine
    const ok = receipt?.status === 'accepted'
    return { ok, receipt, status: r.status, code: ok ? null : receipt?.error?.code ?? String(r.status) }
  }, waitsFor(type))
}
/** Makes what a form makes, under the id the form keeps. An earlier try that already made it (a later step failed, or only its
 *  answer was lost) turns this one into an update: never two. `first`: what only the creation takes. */
export async function make(kind: 'agent' | 'routine', payload: Record<string, unknown>, first: Record<string, unknown> = {}): Promise<Result | null> {
  const r = await command(`${kind}.create`, { ...payload, ...first })
  return r?.code === 'exists' ? command(`${kind}.update`, payload) : r
}
/** The same for a chat, which has nothing to update. */
export async function makeChat(payload: Record<string, unknown> & { conversationId: string }): Promise<Result | null> {
  const r = await command('conversation.create', payload)
  return r?.code === 'exists' ? { ...r, ok: true, code: null } : r
}

/** Saves an engine file (GET with the token) through a blob link; resolves with an error code or null. */
export async function download(url: string, name: string): Promise<string | null> {
  try {
    const r = await api(url)
    if (!r.ok) return r.status === 404 ? 'missing' : String(r.status)
    const href = URL.createObjectURL(await r.blob())
    const a = Object.assign(document.createElement('a'), { href, download: name })
    a.click()
    setTimeout(() => URL.revokeObjectURL(href), 60_000)
    return null
  } catch {
    return 'offline'
  }
}
