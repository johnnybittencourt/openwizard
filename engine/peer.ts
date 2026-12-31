// Turns on another person's AI. Their app keeps a link open to the machine that hosts the share (peer mode: both machines on;
// host mode: the host is an always-on server). The host sends jobs down the link; their app runs them with its own adapter, its
// own login and tokens, and posts the provider events back. Nothing secret crosses: only the turn's text and its events.
//   hub    (host side): links by person, the adapter for their AIs, offline = a clear failure ("máquina de João desligada").
//   client (their side): links into other people's shares, runs the jobs, reconnects by itself (slower and slower) until refused.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type http from 'node:http'
import path from 'node:path'
import { isRelayBase, parseRelayBase } from '../shared/relay.js'
import { onSilence } from '../shared/silence.js'
import { askKind } from '../shared/share.js'
import { PROVIDERS, type Caps, type PeerLinkView, type ProviderId, type QuestionView, type ToolKind, type Usage } from '../shared/views.js'
import type { Clock } from './clock.js'
import { type Db, tx } from './db.js'
import { failure } from './failure.js'
import { MAX, MS, PROMPTS, type Agent, type Bin, type Failure, type OpenOpts, type ProviderAdapter, type ProviderEvent, type ProviderSession,
  type TurnInput } from './model.js'
import { hidePaths, knownSecrets } from './redact.js'
import { seal, unseal } from './secretFile.js'
import { isObj, many, one } from './rows.js'
import { guestPaths } from './shareApi.js'
import { peerPresence, personOfPeerToken, syncPeerAgents } from './shares.js'

export const PEER_HEADER = 'x-openwizard-peer'
const OPEN_MS = 90_000 // a CLI's first spawn can be slow
const JOB_MS = 30_000
const RECONNECT_MAX_MS = 300_000
const REPLY_EVENTS = 2_000 // in one upload; the host takes no more

type Job = { id: string; kind: 'open' | 'send' | 'steer' | 'compact' | 'interrupt' | 'answer' | 'close'; sid: string
  agentId?: string; open?: PeerOpen; input?: TurnInput; requestId?: string; d?: Parameters<ProviderSession['answer']>[1] }
type PeerOpen = { nativeId?: string; started: boolean; model?: string; effort?: string; level: OpenOpts['level']; systemPrompt: string
  plan?: true; introPending?: true }
type JobReply = { id: string; ok: boolean; failure?: Failure }

export const peerOffline = (name: string): Failure => ({ class: 'no_start', code: 'peer_offline', message: name, source: 'status' })

// --- host side ---------------------------------------------------------------------------------------------

export type PeerHub = {
  online(personId: string): boolean
  /** GET /api/peer/stream: the guest's app holds it; jobs go down it. Replaces an older link of the same person. While the owner
   *  has chat off it answers 202 and only waits: closing it (drop) is how their app knows to ask again. */
  attach(token: string, res: http.ServerResponse): boolean
  /** POST /api/peer/reply: job answers and provider events. */
  reply(token: string, body: unknown): boolean
  /** POST /api/peer/agents: the AIs their app offers. */
  agents(token: string, body: unknown): string[] | null
  /** The adapter for a guest's AI; undefined for this machine's own agents. */
  adapterFor(agentId: string): ProviderAdapter | undefined
  /** A person left, a share ended or takes AIs again: what they hold closes now (`waiting`: only a link that waits). */
  drop(personId: string, waiting?: boolean): void
  close(): void
}

type Link = { res: http.ServerResponse; name: string; jobs: Map<string, { ok(): void; fail(f: Failure): void; timer: NodeJS.Timeout }>
  sessions: Map<string, (e: ProviderEvent) => void>; ping: NodeJS.Timeout }

export function createPeerHub(o: { db: Db; clock: Clock; caps(p: ProviderId): Caps | undefined }): PeerHub {
  const links = new Map<string, Link>()
  const waits = new Map<string, () => void>() // people whose link waits for the owner to turn chat back on: how to close it
  let n = 0

  const job = (personId: string, j: Omit<Job, 'id'>, ms: number): Promise<void> => {
    const link = links.get(personId)
    const name = link?.name ?? one<{ name: string }>(o.db, 'SELECT name FROM share_people WHERE id = ?', personId)?.name ?? ''
    if (!link || link.res.destroyed) return Promise.reject(peerOffline(name))
    const id = `j${++n}`
    return new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => {
        link.jobs.delete(id)
        fail(failure('network', `peer timeout (${j.kind})`, { code: 'peer_timeout', source: 'status' }))
      }, ms)
      link.jobs.set(id, { ok: () => (clearTimeout(timer), ok()), fail: (f) => (clearTimeout(timer), fail(f)), timer })
      link.res.write(`event: job\ndata: ${JSON.stringify({ ...j, id })}\n\n`)
    })
  }

  const detach = (personId: string, link: Link) => {
    if (links.get(personId) !== link) return
    links.delete(personId)
    clearInterval(link.ping)
    const f = peerOffline(link.name)
    for (const [, j] of link.jobs) j.fail(f)
    link.jobs.clear()
    // A turn running over the link ends now, with the reason people can read; its session is gone with the link.
    for (const [, emit] of link.sessions) {
      emit({ t: 'end', outcome: 'failed', failure: f })
      emit({ t: 'exit', code: null, signal: null, stderrTail: '' })
    }
    link.sessions.clear()
    if (!link.res.destroyed) link.res.end()
    try {
      peerPresence(o.db, o.clock, personId, false)
    } catch { /* closing db: nothing to log */ }
  }

  function adapter(personId: string, remoteId: string, provider: ProviderId): ProviderAdapter {
    const caps = o.caps(provider) ?? o.caps('claude')!
    return {
      id: provider,
      caps,
      async open(oo, emit) {
        const link = links.get(personId)
        const sid = oo.sessionRowId
        // Their machine reads no path (nor user name) of this one, in the prompt or in a turn's text.
        const conv = one<{ c: string }>(o.db, 'SELECT conversation_id c FROM sessions WHERE id = ?', sid)?.c ?? ''
        const clean = <T>(v: T): T => guestPaths(o.db, conv, v)
        link?.sessions.set(sid, emit)
        const open: PeerOpen = { started: oo.started, level: oo.level, systemPrompt: clean(oo.systemPrompt), ...(oo.nativeId && { nativeId: oo.nativeId }),
          ...(oo.model && { model: oo.model }), ...(oo.effort && { effort: oo.effort }), ...(oo.plan && { plan: true as const }),
          ...(oo.introPending && { introPending: true as const }) }
        try {
          await job(personId, { kind: 'open', sid, agentId: remoteId, open }, OPEN_MS)
        } catch (e) {
          link?.sessions.delete(sid)
          throw e
        }
        const call = (j: Omit<Job, 'id' | 'sid'>) => job(personId, { ...j, sid }, JOB_MS)
        const session: ProviderSession = {
          spawned: { level: oo.level, ...(oo.model && { model: oo.model }), ...(oo.effort && { effort: oo.effort }), ...(oo.plan && { plan: true as const }) },
          send: (input) => call({ kind: 'send', input: clean(input) }),
          interrupt: () => call({ kind: 'interrupt' }),
          answer: (requestId, d) => call({ kind: 'answer', requestId, d }),
          ...(caps.steer !== 'restart' && { steer: (input: TurnInput) => call({ kind: 'steer', input: clean(input) }) }),
          ...(caps.compact === 'native' && { compact: (input: TurnInput) => call({ kind: 'compact', input: clean(input) }) }),
          close: async () => {
            const l = links.get(personId)
            l?.sessions.delete(sid)
            if (l) await call({ kind: 'close' }).catch(() => undefined)
          },
        }
        return session
      },
    }
  }

  return {
    online: (personId) => links.has(personId),
    attach(token, res) {
      const who = personOfPeerToken(o.db, token)
      const off = who ? null : personOfPeerToken(o.db, token, true)
      if (!who && !off) return false
      const { personId } = (who ?? off)!
      const prev = links.get(personId)
      if (prev) detach(personId, prev)
      waits.get(personId)?.()
      res.writeHead(who ? 200 : 202, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
      res.write('retry: 5000\n\n')
      if (!who) {
        const ping = setInterval(() => res.write(': ping\n\n'), MS.ssePing)
        const end = () => {
          if (waits.get(personId) === end) waits.delete(personId)
          clearInterval(ping)
          if (!res.destroyed) res.end()
        }
        waits.set(personId, end)
        res.on('close', end)
        return true
      }
      // ponytail: the same keep-alive the UI's event stream has; a dead TCP link is noticed at the next ping.
      const link: Link = { res, name: who.name, jobs: new Map(), sessions: new Map(), ping: setInterval(() => res.write(': ping\n\n'), MS.ssePing) }
      links.set(who.personId, link)
      res.on('close', () => detach(who.personId, link))
      peerPresence(o.db, o.clock, who.personId, true)
      return true
    },
    reply(token, body) {
      const who = personOfPeerToken(o.db, token)
      const link = who && links.get(who.personId)
      if (!link || !isObj(body)) return false
      for (const r of Array.isArray(body.jobs) ? body.jobs : []) {
        if (!isObj(r) || typeof r.id !== 'string') continue
        const j = link.jobs.get(r.id)
        if (!j) continue
        link.jobs.delete(r.id)
        if (r.ok === true) j.ok()
        else j.fail(cleanFailure(r.failure))
      }
      for (const x of Array.isArray(body.events) ? body.events.slice(0, REPLY_EVENTS) : []) {
        if (!isObj(x) || typeof x.sid !== 'string') continue
        const e = cleanEvent(x.e)
        if (e) link.sessions.get(x.sid)?.(e)
      }
      return true
    },
    agents(token, body) {
      const who = personOfPeerToken(o.db, token)
      if (!who || !isObj(body) || !Array.isArray(body.agents)) return null
      const list = body.agents.flatMap((a) => isObj(a) && typeof a.id === 'string' && a.id && a.id.length <= 64 && typeof a.name === 'string'
        && typeof a.provider === 'string' ? [{ id: a.id, name: a.name.trim() || a.id, provider: a.provider,
          model: typeof a.model === 'string' ? a.model.slice(0, 200) : null, persona: typeof a.persona === 'string' ? a.persona.slice(0, 4000) : null,
          color: typeof a.color === 'number' ? a.color : 1 }] : [])
      return syncPeerAgents(o.db, o.clock, who.personId, list, PROVIDERS)
    },
    adapterFor(agentId) {
      const a = one<Pick<Agent, 'provider' | 'peer_person_id'>>(o.db, 'SELECT provider, peer_person_id FROM agents WHERE id = ?', agentId)
      if (!a?.peer_person_id || !a.provider) return undefined
      const prefix = `peer:${a.peer_person_id}:`
      return adapter(a.peer_person_id, agentId.startsWith(prefix) ? agentId.slice(prefix.length) : agentId, a.provider)
    },
    drop(personId, waiting = false) {
      waits.get(personId)?.()
      const link = links.get(personId)
      if (link && !waiting) detach(personId, link)
    },
    close() {
      for (const end of [...waits.values()]) end()
      for (const [id, link] of [...links]) detach(id, link)
    },
  }
}

const FAILURE_CLASSES = new Set(['limit', 'billing', 'rate', 'auth', 'network', 'no_start', 'model_missing', 'context_overflow',
  'too_many_files', 'session_lost', 'stalled', 'crashed', 'provider', 'refused', 'protocol', 'other'])
/** A failure from the other machine: only known classes, capped strings. */
function cleanFailure(raw: unknown): Failure {
  if (!isObj(raw) || typeof raw.class !== 'string' || !FAILURE_CLASSES.has(raw.class)) return failure('provider', 'peer failure')
  return failure(raw.class as Failure['class'], typeof raw.message === 'string' ? raw.message : '', {
    ...(typeof raw.code === 'string' && { code: raw.code.slice(0, 128) }), ...(typeof raw.resetsAt === 'number' && { resetsAt: raw.resetsAt }),
    source: 'status' })
}

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined)
/** A provider event from the other machine, checked like any input from outside: known kinds, typed fields, capped text.
 *  Plan-usage windows are theirs, not this machine's: dropped. */
export function cleanEvent(raw: unknown): ProviderEvent | null {
  if (!isObj(raw) || typeof raw.t !== 'string') return null
  switch (raw.t) {
    case 'session': return typeof raw.id === 'string' ? { t: 'session', id: raw.id.slice(0, 200) } : null
    case 'ack': return { t: 'ack', ...(typeof raw.providerTurnId === 'string' && { providerTurnId: raw.providerTurnId.slice(0, 200) }) }
    case 'signal': return { t: 'signal' }
    case 'interruptAck': return { t: 'interruptAck' }
    case 'text': return typeof raw.delta === 'string' ? { t: 'text', delta: raw.delta.slice(0, MAX.textBytes) } : null
    case 'retract': return typeof raw.text === 'string' ? { t: 'retract', text: raw.text.slice(0, MAX.textBytes) } : null
    case 'tool': {
      if ((raw.phase !== 'start' && raw.phase !== 'end') || typeof raw.id !== 'string' || typeof raw.name !== 'string') return null
      const kinds: readonly ToolKind[] = ['read', 'command', 'file_change', 'mcp', 'subagent', 'other']
      return { t: 'tool', phase: raw.phase, id: raw.id.slice(0, 200), name: raw.name.slice(0, 200),
        kind: kinds.find((k) => k === raw.kind) ?? 'other', ...(typeof raw.summary === 'string' && { summary: raw.summary.slice(0, 500) }),
        ...(typeof raw.ok === 'boolean' && { ok: raw.ok }), ...(raw.undoOutward === true && { undoOutward: true as const }),
        ...(raw.denied === true && { denied: true as const }), ...(raw.input !== undefined && { input: raw.input }),
        ...(typeof raw.output === 'string' && { output: raw.output.slice(-MAX.toolOutput) }) }
    }
    case 'request': {
      if (typeof raw.id !== 'string' || (raw.kind !== 'approval' && raw.kind !== 'question') || typeof raw.summary !== 'string') return null
      return { t: 'request', id: raw.id.slice(0, 200), kind: raw.kind, summary: raw.summary.slice(0, 2_000),
        ...(Array.isArray(raw.options) && { options: raw.options.filter((x): x is string => typeof x === 'string').slice(0, 9) }),
        ...(raw.detail !== undefined && { detail: raw.detail }), ...(typeof raw.toolId === 'string' && { toolId: raw.toolId.slice(0, 200) }),
        ...(Array.isArray(raw.questions) && { questions: raw.questions.slice(0, MAX.questions).filter((q): q is QuestionView => isObj(q)
          && typeof q.id === 'string' && typeof q.text === 'string' && Array.isArray(q.options) && typeof q.multi === 'boolean') }) }
    }
    case 'requestGone': return typeof raw.id === 'string' ? { t: 'requestGone', id: raw.id.slice(0, 200) } : null
    case 'todos': return Array.isArray(raw.items) ? { t: 'todos', items: raw.items.slice(0, MAX.todos).flatMap((x) => isObj(x) && typeof x.text === 'string'
      && (x.state === 'pending' || x.state === 'active' || x.state === 'done') ? [{ text: x.text.slice(0, 500), state: x.state }] : []) } : null
    case 'steerRefused': return Array.isArray(raw.deliveryIds) ? { t: 'steerRefused', deliveryIds: raw.deliveryIds.filter((x): x is string => typeof x === 'string') } : null
    case 'retrying': return typeof raw.attempt === 'number' ? { t: 'retrying', attempt: raw.attempt, failure: cleanFailure(raw.failure) } : null
    case 'usage': {
      const r = raw.usage
      if (!isObj(r)) return null
      const num = (k: string): number | undefined => { const v = r[k]; return typeof v === 'number' && Number.isFinite(v) ? v : undefined }
      const u: Usage = {}
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'costUsd', 'contextTokens', 'contextWindow', 'cacheTtlMs'] as const) {
        const v = num(k)
        if (v !== undefined) u[k] = v
      }
      if (r.costBasis === 'reported' || r.costBasis === 'estimated' || r.costBasis === 'local') u.costBasis = r.costBasis
      if (typeof r.model === 'string') u.model = r.model.slice(0, 200)
      return { t: 'usage', usage: u, ...(raw.cumulative === true && { cumulative: true }) }
    }
    case 'end': {
      if (raw.outcome !== 'completed' && raw.outcome !== 'interrupted' && raw.outcome !== 'failed') return null
      return { t: 'end', outcome: raw.outcome, ...(raw.failure !== undefined && { failure: cleanFailure(raw.failure) }),
        ...(typeof raw.permissionDenials === 'number' && { permissionDenials: raw.permissionDenials }),
        ...(typeof raw.summary === 'string' && { summary: raw.summary.slice(0, 60_000) }) }
    }
    case 'exit': return { t: 'exit', code: typeof raw.code === 'number' ? raw.code : null, signal: str(raw.signal, 40) ?? null,
      stderrTail: str(raw.stderrTail, MAX.stderrTail) ?? '' }
    default: return null
  }
}

// What a host sends that ends in an argv: never something a CLI could read as a flag.
const plainId = (v: unknown): boolean => v === undefined || (typeof v === 'string' && /^[A-Za-z0-9][\w-]{0,199}$/.test(v))
const plainName = (v: unknown): boolean => v === undefined || (typeof v === 'string' && v.length <= 200 && !v.trimStart().startsWith('-'))
const plainOpen = (p: PeerOpen): boolean => plainId(p.nativeId) && plainName(p.model) && plainName(p.effort) && typeof p.systemPrompt === 'string'
const plainInput = (i: TurnInput): boolean => typeof i.text === 'string' && plainName(i.model) && plainName(i.effort)

// --- their side -------------------------------------------------------------------------------------------

export type PeerClient = {
  /** `held`: the owner has chat off, and the link waits for it. */
  list(): (PeerLinkView & { held?: true })[]
  /** Pastes the link the host's guest page gave (`<base>/peer#<code>`): trades it for a token and connects. */
  add(url: string): Promise<{ ok: true; id: string } | { ok: false; error: string }>
  remove(id: string): boolean
  /** Connect now (after "Reconectar" or at start). */
  connect(id: string): void
  close(): void
}

type PeerLinkRow = { id: string; base: string; token: string; title: string; person_name: string; created_at: number }
type ClientLink = { row: PeerLinkRow; state: PeerLinkView['state']; ac: AbortController | null; tries: number; refused?: boolean; held?: boolean; retry?: NodeJS.Timeout
  sessions: Map<string, { s: ProviderSession; questions: Set<string> }>; out: { jobs: JobReply[]; events: { sid: string; e: ProviderEvent }[] }; flushing: boolean }

export type PeerClientOpts = { db: Db; clock: Clock; dataDir: string; adapters: Partial<Record<ProviderId, ProviderAdapter>>
  bin(p: ProviderId): Bin | undefined; env: NodeJS.ProcessEnv; key(agentId: string): string | undefined
  fetch?: typeof fetch; onChange?(): void }

export function createPeerClient(o: PeerClientOpts): PeerClient {
  const doFetch = o.fetch ?? fetch
  const links = new Map<string, ClientLink>()
  let closed = false
  const changed = () => o.onChange?.()

  const flush = async (l: ClientLink) => {
    if (l.flushing || (!l.out.jobs.length && !l.out.events.length)) return
    l.flushing = true
    const ac = l.ac
    const body = { jobs: l.out.jobs, events: l.out.events.slice(0, REPLY_EVENTS) }
    l.out = { jobs: [], events: l.out.events.slice(REPLY_EVENTS) }
    const ok = await doFetch(`${l.row.base}/api/peer/reply`, { redirect: 'error', method: 'POST', headers: { 'content-type': 'application/json', [PEER_HEADER]: l.row.token },
      body: JSON.stringify(body) }).then((r) => r.ok, () => false)
    // Lost, and never sent twice (it may have arrived): the link drops and comes back, so the host ends the turn now, not after a long silence.
    if (!ok && ac && l.ac === ac) {
      l.out = { jobs: [], events: [] }
      ac.abort()
    }
    l.flushing = false
    if (l.out.jobs.length || l.out.events.length) void flush(l)
  }
  const queue = (l: ClientLink, part: { job?: JobReply; event?: { sid: string; e: ProviderEvent } }) => {
    if (part.job) l.out.jobs.push(part.job)
    if (part.event) l.out.events.push(part.event)
    setImmediate(() => void flush(l))
  }

  const offered = () => many<Agent>(o.db, 'SELECT * FROM agents WHERE archived_at IS NULL AND peer_person_id IS NULL ORDER BY created_at, id')
    .filter((a) => a.provider && o.adapters[a.provider]?.lends).map((a) => ({ id: a.id, name: a.name, provider: a.provider, model: a.model, persona: a.persona, color: a.color }))

  async function run(l: ClientLink, j: Job): Promise<void> {
    const reply = (ok: boolean, f?: unknown) => queue(l, { job: { id: j.id, ok, ...(f !== undefined && { failure: toFail(f) }) } })
    try {
      if (j.kind === 'open') {
        const a = j.agentId ? one<Agent>(o.db, 'SELECT * FROM agents WHERE id = ? AND archived_at IS NULL AND peer_person_id IS NULL', j.agentId) : undefined
        const provider = a?.provider || null
        const adapter = provider ? o.adapters[provider] : undefined
        if (!a || !provider || !adapter?.lends || !j.open) return reply(false, failure('no_start', 'agent not offered', { code: 'peer_agent_missing', source: 'status' }))
        if (!plainOpen(j.open)) return reply(false, failure('protocol', 'bad open job', { source: 'status' }))
        const cwd = path.join(o.dataDir, 'peer', l.row.id)
        fs.mkdirSync(cwd, { recursive: true })
        // Their turns answer and discuss, nothing else: no tools (lent), in a folder of their own. An approval that still comes up is
        // refused here and the host never hears of it: whoever drives the session must not be the one who allows it.
        const questions = new Set<string>()
        const { ac } = l
        const gone = () => !ac || ac.signal.aborted || l.ac !== ac
        const onEvent = (e: ProviderEvent) => {
          if (gone()) return
          if (e.t === 'request' && askKind(e) === 'approval')
            return void setImmediate(() => void opening.then((s) => s.answer(e.id, { allow: false })).catch(() => undefined))
          if (e.t === 'request') questions.add(e.id)
          queue(l, { event: { sid: j.sid, e: hidePaths(e, { [cwd]: '.' }) } }) // without this machine's folders or user name
        }
        const opts: OpenOpts = { sessionRowId: `peer-${l.row.id}-${j.sid}`, started: j.open.started, cwd, level: 'ask',
          systemPrompt: [j.open.systemPrompt, a.instructions].filter((x) => x.trim()).join('\n\n'), // the bot stays itself: the host only knows its name and role
          env: o.env, bin: o.bin(provider) ?? { command: provider, args: [] }, secrets: knownSecrets, mcp: [], lent: true, promptDir: path.join(o.dataDir, PROMPTS),
          ...(j.open.nativeId && { nativeId: j.open.nativeId }), ...(j.open.model && { model: j.open.model }), ...(j.open.effort && { effort: j.open.effort }),
          ...(j.open.plan && { plan: true as const }), ...(j.open.introPending && { introPending: true as const }),
          ...(a.endpoint && { api: { base: a.endpoint, ...(a.api_key_env && { keyEnv: a.api_key_env }), ...(o.key(a.id) && { key: o.key(a.id) }) } }) }
        const opening = adapter.open(opts, onEvent)
        const s = await opening
        if (gone()) return void s.close().catch(() => undefined) // the link it was for ended while it opened: nobody would close it
        l.sessions.set(j.sid, { s, questions })
        return reply(true)
      }
      const live = l.sessions.get(j.sid)
      if (!live) return reply(j.kind === 'close', failure('session_lost', 'no session', { source: 'status' }))
      const { s, questions } = live
      const input = j.input && plainInput(j.input) ? { ...j.input, level: 'ask' as const } : undefined
      if (j.kind === 'send' && input) await s.send(input)
      else if (j.kind === 'steer' && input && s.steer) await s.steer(input)
      else if (j.kind === 'compact' && input && s.compact) await s.compact(input)
      else if (j.kind === 'interrupt') await s.interrupt()
      else if (j.kind === 'answer' && j.requestId && j.d && questions.delete(j.requestId)) await s.answer(j.requestId, j.d)
      else if (j.kind === 'close') {
        l.sessions.delete(j.sid)
        await s.close()
      } else return reply(false, failure('protocol', `bad job ${j.kind}`, { source: 'status' }))
      reply(true)
    } catch (e) {
      reply(false, e)
    }
  }

  function closeSessions(l: ClientLink) {
    for (const { s } of l.sessions.values()) void s.close().catch(() => undefined)
    l.sessions.clear()
  }

  async function connect(l: ClientLink): Promise<void> {
    if (closed || l.state !== 'offline') return
    clearTimeout(l.retry)
    l.state = 'connecting'
    changed()
    const ac = new AbortController()
    l.ac = ac
    let opened = false
    const quiet = onSilence(() => ac.abort()) // the host pings: silence is a dead connection
    try {
      const r = await doFetch(`${l.row.base}/api/peer/stream`, { redirect: 'error', headers: { [PEER_HEADER]: l.row.token }, signal: ac.signal })
      l.refused = r.status === 401 || r.status === 403 // revoked: no point retrying
      if (r.ok && r.body) {
        opened = true
        quiet.heard()
        if (isRelayBase(l.row.base)) quiet.stop() // the tunnel watches itself: there a big file may hold the pings back
        l.tries = 0
        // 202: the owner has chat off, and the host ends this answer when it is back on. The link stays 'connecting' until then.
        l.held = r.status === 202
        if (!l.held) l.state = 'online'
        changed()
        if (!l.held) {
          void doFetch(`${l.row.base}/api/peer/agents`, { redirect: 'error', method: 'POST', headers: { 'content-type': 'application/json', [PEER_HEADER]: l.row.token },
            body: JSON.stringify({ agents: offered() }) }).catch(() => undefined)
        }
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
        let buf = ''
        for (let c = await reader.read(); !c.done; c = await reader.read()) {
          quiet.heard()
          buf += c.value
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            const frame = buf.slice(0, i)
            buf = buf.slice(i + 2)
            if (!/^event: job$/m.test(frame)) continue
            const data = frame.split('\n').filter((x) => x.startsWith('data: ')).map((x) => x.slice(6)).join('\n')
            try {
              const j = JSON.parse(data) as Job
              if (typeof j.id === 'string' && typeof j.sid === 'string') void run(l, j)
            } catch { /* a bad frame is skipped */ }
          }
        }
      }
    } catch { /* host away or aborted */ }
    quiet.stop()
    l.ac = null
    l.held = false
    l.out = { jobs: [], events: [] }
    closeSessions(l)
    l.state = 'offline'
    changed()
    if (closed || !links.has(l.row.id)) return
    if (!opened) l.tries++
    if (l.refused) return // until "Reconectar" or the next start
    // The other computer may sleep for hours: the wait grows to one small request every 5 minutes.
    l.retry = setTimeout(() => void connect(l), Math.min(RECONNECT_MAX_MS, 2_000 * 2 ** l.tries))
    l.retry.unref?.()
  }

  const load = () => {
    // The token is sealed at rest when the desktop has a key (secretFile.ts); one this engine cannot open links nothing.
    for (const sealed of many<PeerLinkRow>(o.db, 'SELECT * FROM peer_links ORDER BY created_at, id'))
      if (!links.has(sealed.id)) links.set(sealed.id, { row: { ...sealed, token: unseal(sealed.token) ?? '' }, state: 'offline', ac: null, tries: 0, sessions: new Map(), out: { jobs: [], events: [] }, flushing: false })
  }
  load()
  for (const l of links.values()) void connect(l)

  return {
    list: () => [...links.values()].map((l) => ({ id: l.row.id, base: l.row.base, title: l.row.title, personName: l.row.person_name,
      state: l.state, createdAt: l.row.created_at, ...(l.held && { held: true as const }) })),
    async add(url) {
      // A host behind the relay (engine/relay.ts) has no address: its link is the relay base the join kept, then /peer#code.
      const relayed = /^(owrelay:\/\/[^#]+)\/peer#([\w-]+)$/.exec(url.trim())
      let base: string
      let code: string
      if (relayed && parseRelayBase(relayed[1]!)?.path === '/') [base, code] = [relayed[1]!, relayed[2]!]
      else {
        let u: URL
        try {
          u = new URL(url.trim())
        } catch {
          return { ok: false, error: 'bad_link' }
        }
        code = u.hash.slice(1)
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !code || !u.pathname.endsWith('/peer')) return { ok: false, error: 'bad_link' }
        base = `${u.origin}${u.pathname.slice(0, -'/peer'.length)}`.replace(/\/+$/, '')
      }
      let body: unknown
      try {
        const r = await doFetch(`${base}/api/peer/redeem`, { redirect: 'error', method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
        body = await r.json().catch(() => null)
        if (!r.ok) return { ok: false, error: isObj(body) && typeof body.error === 'string' ? body.error : 'invalid_code' }
      } catch {
        return { ok: false, error: 'host_offline' }
      }
      if (!isObj(body) || typeof body.token !== 'string' || typeof body.name !== 'string') return { ok: false, error: 'invalid_code' }
      const row: PeerLinkRow = { id: randomUUID(), base, token: body.token, title: typeof body.title === 'string' ? body.title.slice(0, 200) : '',
        person_name: body.name.slice(0, 80), created_at: o.clock.now() }
      tx(o.db, () => o.db.prepare('INSERT INTO peer_links (id, base, token, title, person_name, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(row.id, row.base, seal(row.token), row.title, row.person_name, row.created_at))
      load()
      void connect(links.get(row.id)!)
      return { ok: true, id: row.id }
    },
    remove(id) {
      const l = links.get(id)
      if (!l) return false
      links.delete(id)
      clearTimeout(l.retry)
      l.ac?.abort()
      closeSessions(l)
      tx(o.db, () => o.db.prepare('DELETE FROM peer_links WHERE id = ?').run(id))
      changed()
      return true
    },
    connect(id) {
      const l = links.get(id)
      if (!l) return
      l.tries = 0
      l.refused = false
      void connect(l)
    },
    close() {
      closed = true
      for (const l of links.values()) {
        clearTimeout(l.retry)
        l.ac?.abort()
        closeSessions(l)
      }
    },
  }
}

const toFail = (e: unknown): Failure => (isObj(e) && typeof e.class === 'string' && typeof e.message === 'string' ? cleanFailure(e)
  : failure('other', String((e as Error)?.message ?? e), { source: 'status' }))
