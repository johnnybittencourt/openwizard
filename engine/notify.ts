// Posts a routine's result to Slack, Teams or a generic webhook when its run settles or first waits for approval.
// Every send resolves DNS to confirm public addresses, uses a 10 s timeout, never follows redirects,
// records errors instead of throwing, and never logs or returns the destination URL.
import { lookup } from 'node:dns/promises'
import {
  destinationProblem, isNotifyTarget, isNotifyWhen, isPublicHost, noticeBody, notifyHost, shouldNotify,
  type NotifyTarget, type NotifyWhen, type RoutineNotice, type RoutineOutcome,
} from '../shared/routineNotify.js'
import { say, sayLang } from './say.js'
import type { RoutineNotifyLast, RoutineNotifyView } from '../shared/views.js'

const SEND_TIMEOUT_MS = 10_000
const MAX_REMEMBERED_RUNS = 500

export type StoredNotify = { target: NotifyTarget; url: string; on: NotifyWhen }
export type NotifyResult = { ok: boolean; detail?: string }

export type RunNotifyEvent = {
  routineId: string
  routineName: string
  conversationId: string
  notifyRaw: string | null
  runId: string
  state: 'done' | 'failed' | 'stopped' | 'waiting'
  at: number
  text?: string
}

/** Override for address validation & DNS checking in tests (null = allowed; string = pt-BR error). */
export type AddressCheck = (url: URL) => Promise<string | null> | string | null

let customAddressCheck: AddressCheck | null = null

/** Tests only: replace the host/DNS address check (e.g. to allow 127.0.0.1). Pass null to restore. */
export function setAddressCheck(fn: AddressCheck | null): void {
  customAddressCheck = fn
}

/** Synchronous destination check (uses destinationProblem unless a test address check is installed). */
export function checkDestination(target: NotifyTarget, url: string): string | null {
  if (!customAddressCheck) return destinationProblem(target, url, sayLang())
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return say('say.dest.bad')
  }
  if (parsed.username !== '' || parsed.password !== '') return say('say.dest.login')
  const checked = customAddressCheck(parsed)
  if (typeof checked === 'string') return checked
  if (checked === null) return null
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? null : say('say.dest.https')
}

/** Resolves `url.hostname` via DNS (all records) and confirms every address is public. Returns an error in the person's language or null. */
export async function verifyPublicAddress(url: URL, timeoutMs = SEND_TIMEOUT_MS): Promise<string | null> {
  if (customAddressCheck) return await customAddressCheck(url)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!isPublicHost(host)) return say('say.dest.private')
  let timer: ReturnType<typeof setTimeout> | undefined
  let entries: { address: string }[]
  try {
    entries = await Promise.race([
      lookup(host, { all: true }).then((rows) => rows, () => [] as { address: string }[]),
      new Promise<{ address: string }[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  if (entries.length === 0) return say('say.dest.notFound')
  if (!entries.every((entry) => isPublicHost(entry.address))) return say('say.dest.private')
  return null
}

async function verifyAddress(url: URL): Promise<string | null> {
  return verifyPublicAddress(url, SEND_TIMEOUT_MS)
}

/** Parses the JSON stored in routines.notify; null when absent or unreadable. */
export function parseStoredNotify(raw: string | null | undefined): StoredNotify | null {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const rec = v as Record<string, unknown>
    if (!isNotifyTarget(rec.target) || !isNotifyWhen(rec.on) || typeof rec.url !== 'string' || !rec.url) return null
    return { target: rec.target, url: rec.url, on: rec.on }
  } catch {
    return null
  }
}

/** Safe view for RoutineView: target, on and host only — NEVER the URL. */
export function notifyViewOf(raw: string | null | undefined): RoutineNotifyView | null {
  const stored = parseStoredNotify(raw)
  return stored ? { target: stored.target, on: stored.on, host: notifyHost(stored.url) } : null
}

/** One POST, no retry, no redirects, 10 s timeout, DNS public-address check. Never throws or echoes the URL. */
export async function deliverNotice(
  dest: Pick<StoredNotify, 'target' | 'url'>,
  notice: RoutineNotice,
  closeSignal?: AbortSignal,
): Promise<NotifyResult> {
  const problem = checkDestination(dest.target, dest.url)
  if (problem !== null) return { ok: false, detail: problem }
  const parsed = new URL(dest.url)
  const addrProblem = await verifyAddress(parsed)
  if (addrProblem !== null) return { ok: false, detail: addrProblem }
  const timeout = AbortSignal.timeout(SEND_TIMEOUT_MS)
  const signal = closeSignal ? AbortSignal.any([timeout, closeSignal]) : timeout
  try {
    const res = await fetch(dest.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(noticeBody(dest.target, notice, sayLang())),
      redirect: 'manual',
      signal,
    })
    await res.body?.cancel().catch(() => {})
    if (res.status >= 200 && res.status < 300) return { ok: true }
    return { ok: false, detail: say('say.dest.status', { status: res.status }) }
  } catch {
    if (timeout.aborted) return { ok: false, detail: say('say.dest.late') }
    return { ok: false, detail: say('say.dest.unreachable') }
  }
}

const STATE_TO_OUTCOME: Record<RunNotifyEvent['state'], RoutineOutcome> = {
  done: 'succeeded',
  failed: 'failed',
  stopped: 'cancelled',
  waiting: 'needs_approval',
}

export type RoutineNotifier = {
  lastOf(routineId: string): RoutineNotifyLast | undefined
  clear(routineId: string): void
  onRunState(ev: RunNotifyEvent): void
  sendTest(routine: { id: string; name: string; notify: string | null }): Promise<NotifyResult>
  drain(): Promise<void>
  close(): void
}

export function createRoutineNotifier(opts: { now(): number; onChanged(routineId: string): void }): RoutineNotifier {
  const last = new Map<string, RoutineNotifyLast>()
  const posted = new Map<string, { final: boolean; approval: boolean }>()
  const inflight = new Set<Promise<void>>()
  const ac = new AbortController()

  const record = (routineId: string, res: NotifyResult): void => {
    if (ac.signal.aborted) return
    last.set(routineId, { at: opts.now(), ok: res.ok, ...(res.detail !== undefined ? { detail: res.detail } : {}) })
    opts.onChanged(routineId)
  }

  return {
    lastOf: (routineId) => last.get(routineId),
    clear: (routineId) => void last.delete(routineId),
    onRunState(ev) {
      if (ac.signal.aborted) return
      const dest = parseStoredNotify(ev.notifyRaw)
      if (!dest) return
      const outcome = STATE_TO_OUTCOME[ev.state]
      if (!shouldNotify(dest.on, outcome)) return
      let entry = posted.get(ev.runId)
      if (!entry) {
        entry = { final: false, approval: false }
        posted.set(ev.runId, entry)
        if (posted.size > MAX_REMEMBERED_RUNS) {
          const oldest = posted.keys().next().value
          if (oldest !== undefined) posted.delete(oldest)
        }
      }
      const kind = outcome === 'needs_approval' ? 'approval' : 'final'
      if (entry[kind]) return
      entry[kind] = true
      const notice: RoutineNotice = {
        routineId: ev.routineId,
        routine: ev.routineName,
        outcome,
        finishedAt: new Date(ev.at).toISOString(),
        threadId: ev.conversationId,
        runId: ev.runId,
        ...(dest.on === 'always' && outcome !== 'needs_approval' && ev.text ? { text: ev.text } : {}),
      }
      const p = (async () => {
        const res = await deliverNotice(dest, notice, ac.signal)
        record(ev.routineId, res)
      })().catch(() => {})
      inflight.add(p)
      void p.finally(() => inflight.delete(p))
    },
    async sendTest(routine) {
      const dest = parseStoredNotify(routine.notify)
      if (!dest) return { ok: false, detail: say('say.dest.saveFirst') }
      const res = await deliverNotice(
        dest,
        {
          routineId: routine.id,
          routine: routine.name,
          outcome: 'test',
          finishedAt: new Date(opts.now()).toISOString(),
          threadId: null,
          runId: null,
        },
        ac.signal,
      )
      record(routine.id, res)
      return res
    },
    async drain() {
      while (inflight.size > 0) await Promise.all([...inflight])
    },
    close() {
      ac.abort()
    },
  }
}
