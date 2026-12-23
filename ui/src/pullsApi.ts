// Pull request reads and writes over the engine's /api/pulls routes: one fetch per key, kept while the page lives and shown at once
// on the next visit (stale-while-revalidate), refreshed when the window comes back and after every write. The review comments a
// person has written but not yet sent are kept per pull request, so leaving a tab never loses them.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { pullKey, type GuideResult, type PullDetail, type PullList, type ReviewDraft, type ViewedState } from '../../shared/pulls.js'
import { api, enc, postJson } from './engine.js'

export type Ref = { repo: string; number: number }
export const refQuery = (r: Ref): string => `repo=${enc(r.repo)}&number=${r.number}`
/** A failed call: the engine's refusal code ('gh_login', 'not_found'...), or null while all is well. */
export type Failure = { code: string; text?: string }

function useSource<T>(key: string, load: () => Promise<Read<T>>, o: { every?: number } = {}) {
  const [, bump] = useState(0)
  const entry = useRef<{ key: string; data: T | null; error: Failure | null; at: number; busy: boolean }>({ key: '', data: null, error: null, at: 0, busy: false })
  const cache = useRef(new Map<string, T>())
  const fresh = useRef(load)
  fresh.current = load
  if (entry.current.key !== key) entry.current = { key, data: cache.current.get(key) ?? null, error: null, at: 0, busy: false }
  const run = useCallback(async () => {
    const mine = entry.current
    if (mine.busy) return
    mine.busy = true
    bump((n) => n + 1)
    const r = await fresh.current()
    mine.busy = false
    if (entry.current !== mine) return
    if (r.body) (mine.data = r.body, (mine.error = null), (mine.at = Date.now()), cache.current.set(key, r.body))
    else mine.error = { code: r.code ?? (r.status === 0 ? 'offline' : String(r.status)), ...(r.text ? { text: r.text } : {}) }
    bump((n) => n + 1)
  }, [key])
  useEffect(() => {
    void run()
    let timer: ReturnType<typeof setInterval> | null = null
    const startTimer = () => {
      if (!o.every || timer !== null || document.visibilityState !== 'visible') return
      timer = setInterval(() => {
        if (document.visibilityState === 'visible') void run()
      }, o.every)
    }
    const stopTimer = () => {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    }
    const onFocus = () => {
      if (document.visibilityState === 'visible') {
        startTimer()
        if (Date.now() - entry.current.at > 10_000) void run()
      } else {
        stopTimer()
      }
    }
    startTimer()
    addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      stopTimer()
      removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [run, o.every])
  return { data: entry.current.data, error: entry.current.error, busy: entry.current.busy, at: entry.current.at, refresh: run }
}

type Read<T> = { body: T | null; status: number; code: string | null; text?: string }
/** GET with the engine's refusal kept: its code ('gh_login', 'not_found'...) and redacted detail, 'offline' with no answer. */
async function read<T>(path: string): Promise<Read<T>> {
  try {
    const r = await api(path)
    const b = (await r.json().catch(() => null)) as (T & { error?: unknown; text?: unknown }) | null
    if (r.ok) return { body: b, status: r.status, code: null }
    return { body: null, status: r.status, code: typeof b?.error === 'string' ? b.error : String(r.status), ...(typeof b?.text === 'string' && b.text ? { text: b.text } : {}) }
  } catch {
    return { body: null, status: 0, code: 'offline' }
  }
}

/** One pull request in full; refreshes on mount, focus, visibility and after every write (no idle background poll). */
export const usePull = (r: Ref) => useSource<PullDetail>(`d:${pullKey(r)}`, () => read<PullDetail>(`/api/pulls/detail?${refQuery(r)}`))

export type FilePatchView = { path: string; oldPath: string | null; status: 'added' | 'deleted' | 'renamed' | 'modified'; binary: boolean; additions: number; deletions: number; patch: string }
export type PatchView = { files: FilePatchView[]; truncated: boolean; tooLarge: boolean }
export const usePatch = (r: Ref, commit: string | null, headSha: string | null) =>
  useSource<PatchView>(`p:${pullKey(r)}:${commit ?? ''}:${headSha ?? ''}`, () => read<PatchView>(`/api/pulls/patch?${refQuery(r)}${commit ? `&commit=${commit}` : ''}`))
export type ViewedAnswer = { files: { path: string; state: ViewedState }[]; truncated: boolean }
export const useViewed = (r: Ref) => useSource<ViewedAnswer>(`v:${pullKey(r)}`, () => read<ViewedAnswer>(`/api/pulls/viewed?${refQuery(r)}`))

export async function write(path: string, body: unknown): Promise<Failure | null> {
  const r = await postJson<unknown>(`/api/pulls/${path}`, body)
  return r.body !== null || r.status === 200 ? null : { code: r.code ?? 'other', ...(r.text ? { text: r.text } : {}) }
}

// --- pending review comments --------------------------------------------------------------------------------

const typed = new Map<string, string>()
export const hasTyped = (key: string) => typed.has(key)
/** Text being written in a pull request, kept while the app runs: changing tab or page unmounts its box. */
export function useTyped(key: string, initial = ''): [string, (text: string) => void] {
  const [text, setText] = useState(() => typed.get(key) ?? initial)
  return [text, (next) => (next === initial ? typed.delete(key) : typed.set(key, next), setText(next))]
}

export type PendingComment = ReviewDraft & { id: number }
const drafts = new Map<string, PendingComment[]>()
const subs = new Set<() => void>()
const NONE: PendingComment[] = []
let nextId = 1
const emit = () => subs.forEach((f) => f())
export const usePending = (r: Ref): PendingComment[] => useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => drafts.get(pullKey(r)) ?? NONE)
export function addPending(r: Ref, c: ReviewDraft): void {
  drafts.set(pullKey(r), [...(drafts.get(pullKey(r)) ?? []), { ...c, id: nextId++ }])
  emit()
}
export function removePending(r: Ref, id: number): void {
  drafts.set(pullKey(r), (drafts.get(pullKey(r)) ?? []).filter((c) => c.id !== id))
  emit()
}
export const clearPending = (r: Ref): void => void (drafts.delete(pullKey(r)), emit())

export type PullListQuery = { state: string; involvement: string; q: string; draft: string; review: string; checks: string; labels: string[]; author: string; pages: number }
export const listPath = (f: PullListQuery): string => {
  const p = new URLSearchParams({ state: f.state, involvement: f.involvement, pages: String(f.pages) })
  if (f.q.trim()) p.set('q', f.q.trim())
  for (const k of ['draft', 'review', 'checks', 'author'] as const) if (f[k]) p.set(k, f[k])
  if (f.labels.length) p.set('labels', f.labels.join(','))
  return `/api/pulls/list?${p}`
}
export const useList = (f: PullListQuery) => useSource<PullList>(`l:${listPath(f)}`, () => read<PullList>(listPath(f)))

/** The review guide of a pull request; read every few seconds while one is being written. */
export const useGuideResult = (r: Ref, fast: boolean) => useSource<GuideResult>(`g:${pullKey(r)}`, () => read<GuideResult>(`/api/pulls/guide?${refQuery(r)}`), fast ? { every: 4_000 } : {})
