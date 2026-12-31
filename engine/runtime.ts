// Live provider sessions, the effect worker (one effect per lane), delta coalescing and the 1 s tick:
// watchdog (silence is not an end), first-reply, ack and ready deadlines, attention expiry, idle close, compact chip.
// Adapters only emit normalized events; every fact goes through Facts (one transaction each).
import { stat } from 'node:fs/promises'
import type { Clock } from './clock.js'
import { onCommit, sqliteCode, tx, type Db } from './db.js'
import type { Checkpoints } from './checkpoint.js'
import { ACTIVE_TURN, Crash, crashed, failpoint, MAX, MS, OUTWARD, type Attention, type Bin, type Effect, type EffectPayload,
  type Facts, type Failure, type FailureClass, type LiveSession, type OpenOpts, type ProviderAdapter, type ProviderEvent, type ProviderId,
  type ProviderModelView, type ProviderSession, type Session, type Settings, type Turn, type TurnEndReason } from './model.js'
import { addEffect, attentionView, conv, emit, sessionView, turnView, type W } from './rows.js'
import { failure, MAYBE_WRITTEN } from './failure.js'
import type { CliRoot, Listener } from './localtools.js'
import { forLog, knownSecrets, redact, redactEvent } from './redact.js'
import { hideFieldValues, hideTyped, hideTypedRequest, OPEN_TOOLS, ownToolAsked, readsFields, typedName, typesText } from '../shared/agentTools.js'

/** Coalesces text deltas: one flush per `ms` window or as soon as `max` bytes pile up. A timed flush keeps the
 *  trailing word back for one more window, so a secret (never containing whitespace) is never split between two
 *  flushes, where per-flush redaction could not see it whole. */
export class Coalescer {
  private buf = ''
  private bytes = 0
  private fresh = false // text arrived since the last timed flush
  private timer: NodeJS.Timeout | undefined
  private refused = false // out threw: only the timer tries again, not every piece that arrives
  constructor(private out: (chunk: string) => void, private ms: number = MS.flush, private max: number = MAX.flushBytes) {}
  get pending(): boolean {
    return this.buf.length > 0
  }
  push(s: string): void {
    this.buf += s
    this.bytes += Buffer.byteLength(s)
    this.fresh = true
    if (this.bytes >= this.max && !this.refused) this.flush(true)
    else this.timer ??= setTimeout(() => this.tick(), this.ms)
  }
  /** Everything now; keepWord holds back the trailing partial word (all of it when the buffer has no whitespace).
   *  When out throws, the text stays here and is tried again in a second: false. */
  flush(keepWord = false): boolean {
    this.cancelTimer()
    const cut = keepWord ? this.buf.search(/\s\S*$/) + 1 || (this.bytes >= this.max ? this.buf.length : 0) : this.buf.length
    if (!cut) return true
    try {
      this.out(this.buf.slice(0, cut))
    } catch {
      this.refused = true
      this.timer = setTimeout(() => this.tick(), MS.tick)
      return false
    }
    this.refused = false
    this.buf = this.buf.slice(cut)
    this.bytes = Buffer.byteLength(this.buf)
    return true
  }
  cancel(): void {
    this.cancelTimer()
    this.buf = ''
    this.bytes = 0
  }
  private tick() {
    this.timer = undefined
    const keep = this.fresh
    this.fresh = false
    this.flush(keep) // a quiet window flushes the held word too
    if (this.buf) this.timer ??= setTimeout(() => this.tick(), this.ms)
  }
  private cancelTimer() {
    clearTimeout(this.timer)
    this.timer = undefined
  }
}

// In-memory state of the turn a live session is running (all times by Clock; shifted on a sleep jump).
type Cur = { id: string; lastFrame: number; tools: Set<string>; typing?: Set<string> /* calls that type into a page */; reading?: Set<string> /* and that read its fields */; sendAt?: number; writtenAt?: number; ackedAt?: number; firstOut?: boolean
  slowSent?: boolean; stopAt?: number; stallAt?: number; retry?: { n: number; at: number /* of the last one */; failure: Failure }
  resetsAt?: number; waitAck?: (acked: boolean) => void; done?: boolean; quietSent?: boolean /* turn.quiet told, until a frame */
  pendingEnd?(): void /* its end could not be saved: tried again at every tick, before any deadline */
  parked?: number /* interrupt effect waiting on the ack */; start?: number /* startTurn effect waiting on open() or the write */
  before?: Promise<void> /* the checkpoint of before the write, saved: the later captures wait for it */
  gone: Promise<undefined>; release(): void /* finish() resolves gone: an open or a write nobody waits for anymore */ }
type Live = LiveSession & { sid: string; detached: boolean; looking?: true /* for servers, before it closes */; exited?: string; guest?: true /* OpenOpts.guest */; gotLine: boolean; lastActivity: number
  real: number /* performance.now() of the last activity, for idle() */; text: Coalescer; cur?: Cur }

/** Full, or a disk that fails for a moment: the transaction rolled back whole, so the same write can be tried again. */
const canRetry = (e: unknown) => [5, 10, 13].includes(sqliteCode(e) ?? 0) // BUSY, IOERR, FULL

/** What the agent types into a page never reaches the store, the events or the screen: not the input, nor a result that echoes the fields. */
function withoutTyped<E extends ProviderEvent>(c: Cur, e: E): E {
  if (e.t === 'request') return hideTypedRequest(e) as E
  if (e.t !== 'tool') return e
  if (typesText(e.name, e.input)) (c.typing ??= new Set()).add(e.id)
  else if (readsFields(e.name, e.input)) (c.reading ??= new Set()).add(e.id)
  if (c.reading?.has(e.id) && e.output !== undefined) return { ...e, output: hideFieldValues(e.output) }
  if (!c.typing?.has(e.id)) return e
  const { summary: _, output, ...rest } = e
  return { ...rest, name: typedName(e.name), ...(e.input !== undefined && { input: hideTyped(e.input) }), ...(output !== undefined && e.ok === false && { output }) } as E
}

/** An AI opened while the person still types. It belongs to no turn yet: its events wait for the one that takes it. */
export type WarmOpts = { lane: string; agentId: string; provider: ProviderId; open: OpenOpts; unused?(): void /* closed without a turn */ }
type Warm = Pick<WarmOpts, 'lane' | 'provider' | 'unused'> & { key: string; at: number; held: ProviderEvent[]; to?: (ev: ProviderEvent) => void
  opening: Promise<ProviderSession> }
/** Two opens are the same when only a session nobody has used yet tells them apart. */
const openKey = (provider: ProviderId, o: OpenOpts) =>
  JSON.stringify([provider, { ...o, secrets: 0, introPending: 0, ...(!o.started && { sessionRowId: 0, nativeId: 0 }) }])

export type RuntimeDeps = { db: Db; clock: Clock; facts: Facts; adapters: Partial<Record<ProviderId, ProviderAdapter>>
  settings(): Settings; bins?: Partial<Record<ProviderId, Bin>>; env?: NodeJS.ProcessEnv; sleepGapMs?: number
  pump?: () => void; lease?: { beat(): void }
  adapterFor?(agentId: string): ProviderAdapter | undefined /* a share guest's AI runs on their machine (engine/peer.ts) */
  folder?(conversationId: string): undefined | Promise<undefined | 'back' | Failure> /* the chat's folder, made again when the app took it (worktree.ts chatFolder) */
  delegates?(turnId: string): boolean /* the person put others under this turn's AI: handing them work is not asked about */
  servers?: { of(root: CliRoot): Promise<Listener[]>; stop(list: Listener[]): void } /* what an open AI started and still listens (localtools.ts) */
  onModels?(provider: ProviderId, models: ProviderModelView[]): void /* live model list + per-model effort levels from an open session */
  onWork?(provider: ProviderId, accountId: string | null, working: boolean, answered?: boolean): void /* a turn of that login began or ended (the plan usage is read again) */
  cp?: Checkpoints /* restore points: before each turn's write, after outward tools, after each end; never fail a turn */ }
export type Runtime = { readonly live: ReadonlyMap<string, LiveSession>; wake(): void; tick(): void; idle(): Promise<void>
  warm(o: WarmOpts): void /* opens it now; the lane's next turn takes it when it would open the very same thing */
  relogin(provider: ProviderId, accountId: string | null): void /* that login changed: what is open still holds the old one */
  detach(): void; close(): Promise<void>; abandon(): void
  quiet(turnId: string): number | undefined /* the last provider frame while turn.quiet holds, for the snapshot */ }

const noop = () => {}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref())
// idle(): an active turn counts as settled after this long without provider output (a fresh spawn gets longer).
const QUIET_MS = 150
const SPAWN_QUIET_MS = 8_000 // a fake CLI on a loaded test machine can take seconds to print its first line

export function toFailure(err: unknown, cls: FailureClass = 'other'): Failure {
  const f = err as Partial<Failure> | null
  if (f && typeof f === 'object' && typeof f.class === 'string' && typeof f.message === 'string')
    return redact({ ...(f as Failure), message: f.message.slice(0, MAX.failureMessage) })
  return { class: cls, message: redact(String((err as Error)?.message ?? err)).slice(0, MAX.failureMessage), source: 'status' }
}

export function createRuntime(d: RuntimeDeps): Runtime {
  const { db, clock, facts } = d
  const live = new Map<string, Live>()
  const warmed = new Map<string, Warm>() // by lane
  const lanes = new Set<string>() // lanes with a handler in flight
  const waiting = new Set<string>() // of those, handlers parked on an ack (idle() does not wait for them)
  let scheduled = false
  let stopped = false
  let lastTick = clock.now()
  const unsub = onCommit(db, () => wake())

  const guard = (fn: () => void) => {
    try {
      fn()
    } catch (e) {
      fail(e)
    }
  }
  function fail(e: unknown) {
    if (e instanceof Crash || crashed()) return // the engine is dead; the next boot recovers
    console.error('[runtime]', forLog(e))
  }
  const one = <T>(sql: string, ...a: (string | number)[]) => db.prepare(sql).get(...a) as T | undefined
  const at = (now: number): W => ({ db, clock, now })
  const liveFor = (turnId: string) => [...live.values()].find((l) => l.cur?.id === turnId && !l.cur.done && !l.cur.pendingEnd)
  const ownToolOpen = (turnId: string, tool: string | null) => tool !== null && (OPEN_TOOLS.has(tool) || (tool === 'delegate_task' && !!d.delegates?.(turnId)))

  // --- live sessions ---------------------------------------------------------------------------

  const closing = new Map<string, Promise<unknown>>()
  const openCli = (a: ProviderAdapter, provider: ProviderId, o: OpenOpts, on: (ev: ProviderEvent) => void): Promise<ProviderSession> => {
    const start = async () => {
      // Started in a folder that is gone, a CLI fails as if it were not installed. A guest's AI has the folder on their machine.
      if (a === d.adapters[provider] && a.caps.process !== 'none' && !(await stat(o.cwd).catch(() => null))?.isDirectory())
        throw { class: 'other', code: 'cwd_unavailable', message: '', source: 'status' } satisfies Failure
      if (stopped) throw failure('no_start', 'closing')
      return a.open({ ...o, bin: d.bins?.[provider] ?? o.bin, env: d.env ?? o.env, secrets: knownSecrets }, on)
    }
    const old = closing.get(o.sessionRowId)
    if (!old) return start()
    return old.then(() => {
      if (stopped) throw failure('no_start', 'closing')
      return start()
    })
  }

  const closeAfter = (p: ProviderId) => Math.min(d.settings().idleCloseMs, d.adapters[p]?.caps.process === 'per_folder_level' ? MS.serverIdle : Infinity)

  function warm(o: WarmOpts) {
    const adapter = d.adapterFor?.(o.agentId) ? undefined : d.adapters[o.provider] // a guest's AI opens on their machine
    if (stopped || !adapter || adapter.caps.process === 'none' || live.has(o.open.sessionRowId) || lanes.has(o.lane)) return o.unused?.()
    const key = openKey(o.provider, o.open)
    const old = warmed.get(o.lane)
    if (old?.key === key) return void (old.at = clock.now())
    if (old) cool(old)
    for (const w of warmed.values()) if (warmed.size >= MAX.warm) cool(w) // the oldest
    const w = { lane: o.lane, provider: o.provider, key, at: clock.now(), held: [], unused: o.unused } as unknown as Warm
    warmed.set(o.lane, w)
    w.opening = openCli(adapter, o.provider, o.open, (ev) => {
      if (w.to) return w.to(ev)
      w.held.push(ev)
      if (ev.t === 'exit') cool(w)
    })
    w.opening.catch(() => cool(w)) // the turn opens it again and says what is wrong
  }
  function cool(w: Warm) {
    if (warmed.get(w.lane) !== w) return
    warmed.delete(w.lane)
    void Promise.resolve(w.opening).then((s) => s?.close()).catch(noop).then(() => w.unused?.())
  }
  function relogin(provider: ProviderId, accountId: string | null) {
    for (const l of live.values()) if (l.provider === provider && (l.account ?? null) === accountId) l.stale = true
    for (const w of [...warmed.values()]) if (w.provider === provider) cool(w)
  }
  function newLive(sid: string, provider: ProviderId, lane: string): Live {
    const l: Live = { sid, provider, lane, state: 'opening', detached: false, gotLine: false, lastActivity: clock.now(),
      real: performance.now(), text: new Coalescer((chunk) => {
        const c = l.cur
        if (!c || c.done || l.detached) return
        try {
          failpoint('delta.before_flush')
          facts.text(c.id, redact(chunk))
        } catch (e) {
          fail(e)
          if (canRetry(e)) throw e
        }
      }) }
    return l
  }
  function curOf(id: string): Cur {
    let release = noop
    return { id, lastFrame: clock.now(), tools: new Set(), release: () => release(),
      gone: new Promise<undefined>((ok) => void (release = () => ok(undefined))) }
  }
  const leftWork = (l: Live) => !!d.adapters[l.provider]?.caps.wakes && !!l.session?.busy?.()
  /** The provider went on by itself: that run gets a turn of its own, already written and confirmed. */
  function wakeUp(l: Live, what?: string) {
    const id = facts.cut(l.sid) ? null : facts.wake(l.sid, what && redact(what))
    if (!id) return kill(l) // the CLI is already on it: only closing it keeps it from acting
    const c = l.cur = curOf(id)
    c.sendAt = c.writtenAt = c.ackedAt = clock.now()
    l.turnId = id
    l.kept = undefined
    l.state = 'busy'
    d.onWork?.(l.provider, l.account ?? null, true)
    c.before = d.cp?.beforeTurn(id, noop).catch(noop) // ponytail: the CLI does not wait for it; an edit in its first instants may be missed
  }
  function finish(l: Live, c: Cur, answered = false) {
    c.done = true
    c.release()
    c.waitAck?.(false)
    for (const k of ['parked', 'start'] as const) { // same step as the end: never a running effect without its live session
      const id = c[k]
      c[k] = undefined
      if (id !== undefined) facts.effectDone(id)
    }
    l.turnId = undefined
    if (l.state !== 'closing') l.state = 'idle'
    l.lastActivity = clock.now()
    d.onWork?.(l.provider, l.account ?? null, false, answered)
    // Every end passes here, after its fact (ended, lost, or the effect that never sent): the after capture, off the path.
    void (c.before ?? Promise.resolve()).then(() => d.cp?.afterTurn(c.id)).catch(noop)
  }
  /** Drops the session from memory (no more facts from it) and closes the process: polite, then killTree. */
  function kill(l: Live) {
    l.detached = true
    l.text.cancel()
    l.state = 'closing'
    if (live.get(l.sid) === l) live.delete(l.sid)
    const shut = l.session?.close().catch(noop)
    if (shut) {
      // Something the CLI started may hold its pipes for hours: past the grace the next session opens anyway.
      const p = Promise.race([shut, sleep(MS.closeGrace + 1_000)])
      closing.set(l.sid, p)
      void p.finally(() => { if (closing.get(l.sid) === p) closing.delete(l.sid) })
    }
  }
  /** Its chat was deleted; archived counts only when nothing but a server keeps it open (background work goes on). */
  const chatGone = (l: Live) => !!one(`SELECT 1 FROM sessions s JOIN conversations c ON c.id = s.conversation_id
    WHERE s.id = ? AND (c.deleted_at IS NOT NULL OR (c.archived_at IS NOT NULL AND ?))`, l.sid, l.kept ? 1 : 0)
  /** Closes an idle CLI. Closing takes a server its AI started with it (a dev server the person is looking at), so one that still has
   *  one stays, and is looked at again now and then; `drop` closes it anyway and stops the server too. */
  function rest(l: Live, drop: boolean) {
    const pid = l.session?.pid
    if (!d.servers || !pid || !l.toolAt) return kill(l)
    if (l.looking) return
    l.looking = true
    const since = l.lastActivity
    void d.servers.of({ id: l.sid, pid, since: l.toolAt }).catch(() => null /* the system took too long to tell: not the same as none */).then((found) => guard(() => {
      l.looking = undefined
      if (stopped || live.get(l.sid) !== l || l.state !== 'idle' || l.lastActivity !== since || (l.cur && !l.cur.done)) return // back to work meanwhile
      if ((!found || found.length) && !drop && !chatGone(l)) {
        l.kept = clock.now() + (found ? MS.keptCheck : MS.keptRetry)
        const kept = [...live.values()].filter((x) => x.kept).sort((a, b) => a.lastActivity - b.lastActivity)
        if (kept.length > MAX.keptServers) rest(kept[0]!, true)
        return
      }
      // A process two chats share goes on for the other one, and so does what it started.
      if (found?.length && ![...live.values()].some((x) => x !== l && x.session?.pid === pid)) d.servers!.stop(found)
      kill(l)
    }))
  }
  function lostNow(l: Live, c: Cur, reason: 'exit' | 'ack_timeout' | 'killed', stderrTail = '') {
    l.text.flush()
    facts.lost(c.id, { stderrTail: redact(stderrTail).slice(-MAX.stderrTail), reason })
    finish(l, c)
  }
  /** The end of a turn: one the disk refuses is tried again at every tick, after its last words. */
  function settle(l: Live, c: Cur, end: () => void) {
    c.pendingEnd = () => settle(l, c, end)
    if (!l.text.flush()) return
    try {
      end()
    } catch (e) {
      if (!canRetry(e)) c.pendingEnd = undefined
      throw e
    }
  }
  function endNow(l: Live, c: Cur, failure: Failure, reason?: TurnEndReason) {
    l.text.flush()
    facts.ended(c.id, { outcome: 'failed', failure, reason })
    finish(l, c)
    void l.session?.interrupt().catch(noop)
    kill(l) // the provider may still emit for that turn; a fresh process cannot confuse it with the next one
  }

  function ingest(l: Live, raw: ProviderEvent) {
    const now = clock.now()
    l.gotLine = true
    l.real = performance.now()
    l.lastActivity = now
    const c = l.cur && !l.cur.done ? l.cur : undefined
    if (c) {
      c.lastFrame = now
      if (c.quietSent) { c.quietSent = false; facts.quiet(c.id, null) } // any frame clears the notice
    }
    if (raw.t === 'exit') {
      if (l.state === 'opening') return void (l.exited = raw.stderrTail || `exit ${raw.code ?? raw.signal}`)
      if (c?.pendingEnd) return void (l.exited = 'ended') // it had finished: only the saving is late
      if (!c) return kill(l)
      return settle(l, c, () => { // gone without an end: never an end
        lostNow(l, c, 'exit', raw.stderrTail)
        kill(l)
      })
    }
    if (raw.t === 'session') return facts.sessionId(l.sid, raw.id)
    if (raw.t === 'models' && raw.models.length) return void d.onModels?.(l.provider, raw.models)
    if (raw.t === 'limitInfo' && raw.windows?.length && !l.stale) facts.limits(l.provider, raw.windows, l.account) // plan usage: not tied to a turn; a stale one runs on the login of before
    if (raw.t === 'wake') return c ? undefined : wakeUp(l, raw.what) // a turn is opening: that run is told in it
    if (raw.t === 'finished') return facts.finished(l.sid, redact(raw.what), raw.failed)
    if (!c) return
    if (raw.t === 'text' || raw.t === 'tool' || raw.t === 'usage') c.retry = undefined // working again
    if (raw.t === 'text') {
      c.firstOut = true
      return l.text.push(raw.delta)
    }
    if (raw.t === 'signal' || raw.t === 'interruptAck') return // proof of life only; an interrupt ack is not an end
    const e = withoutTyped(c, redactEvent(raw))
    l.text.flush() // text before any other event
    switch (e.t) {
      case 'ack':
        if (c.ackedAt !== undefined) return
        c.ackedAt = now
        facts.acked(c.id, e.providerTurnId)
        c.waitAck?.(true)
        return failpoint('turn.after_ack')
      case 'tool':
        l.toolAt ??= Date.now()
        if (e.phase === 'start') c.tools.add(e.id), (c.firstOut = true)
        else c.tools.delete(e.id)
        facts.tool(c.id, e)
        if (e.phase === 'end' && OUTWARD.has(e.kind) && !e.denied) void (c.before ?? Promise.resolve()).then(() => d.cp?.afterTool(c.id, e.id)).catch(noop) // coalesced
        return
      case 'todos':
        return facts.todos(c.id, e.items)
      case 'steerRefused':
        return facts.steerRefused(c.id, e.deliveryIds)
      case 'retract':
        return facts.retract?.(c.id, e.text)
      case 'request':
        // Never once the turn is stopping: that request goes on to the store, which refuses it.
        if (e.kind === 'approval' && one(`SELECT 1 FROM turns WHERE id = ? AND state IN ('starting','running')`, c.id)
          && (ownToolOpen(c.id, ownToolAsked(e.detail)) || facts.answeredAhead(c.id, e)))
          return void l.session?.answer(e.id, { allow: true }).catch(noop)
        return void facts.request(c.id, e)
      case 'requestGone':
        return facts.requestGone(c.id, e.id)
      case 'usage':
        return facts.usage(c.id, e.usage, !!e.cumulative)
      case 'limitInfo':
        if (e.status === 'rejected') c.resetsAt = e.resetsAt
        return
      case 'retrying': { // quota: give up now; otherwise 3 attempts in a row, or the window with nothing after it (tick)
        if (e.failure.class === 'limit' || e.failure.class === 'billing') return endNow(l, c, e.failure)
        c.retry = { n: (c.retry?.n ?? 0) + 1, at: now, failure: e.failure }
        if (c.retry.n >= MAX.retrying) endNow(l, c, e.failure)
        return
      }
      case 'end': {
        if (c.sendAt === undefined) return c.firstOut ? l.text.push('\n\n') : undefined // our message is still to go: a run of the provider's own ended
        let { outcome, failure } = e
        if (c.stallAt !== undefined && outcome !== 'completed') // our watchdog stopped it: the provider's truth still wins on success
          outcome = 'failed', failure = { class: 'stalled', message: '', source: 'status' }
        if (outcome === 'failed') failure ??= { class: 'other', message: '', source: 'status' }
        if (failure?.class === 'limit' && c.resetsAt !== undefined && (failure.resetsAt === undefined || c.resetsAt > now)) failure = { ...failure, resetsAt: c.resetsAt }
        const reason = c.stallAt !== undefined && outcome === 'failed' ? 'stalled' : undefined
        settle(l, c, () => {
          facts.ended(c.id, { outcome, failure, reason, permissionDenials: e.permissionDenials, notice: e.notice, summary: e.summary })
          finish(l, c, outcome === 'completed' && !!c.firstOut)
          // A person's Stop also ends what the turn left in the background: the CLI would go on by itself when that ends.
          if (c.stallAt !== undefined || (leftWork(l) && one('SELECT 1 FROM turns WHERE id = ? AND stop_requested_at IS NOT NULL', c.id))) kill(l)
        })
      }
    }
  }

  // --- effect worker ---------------------------------------------------------------------------

  function wake() {
    if (scheduled || stopped) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      guard(run)
    })
  }
  const NEXT = `SELECT * FROM effects e WHERE e.state = 'pending'
    AND e.id = (SELECT min(id) FROM effects p WHERE p.lane = e.lane AND p.state IN ('pending','running')) ORDER BY e.id`
  function run() {
    if (stopped || crashed()) return
    for (const l of live.values()) if (l.cur?.done && leftWork(l) && facts.cut(l.sid)) kill(l)
    for (const e of db.prepare(NEXT).all() as Effect[]) {
      if (lanes.size >= MAX.runningEffects) break
      if (lanes.has(e.lane)) continue
      lanes.add(e.lane)
      void handle(e).catch((err) => {
        if (stopped || err instanceof Crash || crashed()) return
        fail(err)
        guard(() => facts.effectDone(e.id, toFailure(err))) // never leave a lane blocked behind a running effect
      }).finally(() => {
        lanes.delete(e.lane)
        wake()
      })
    }
  }
  const claim = (id: number) => tx(db, () =>
    Number(db.prepare(`UPDATE effects SET state = 'running', updated_at = ? WHERE id = ? AND state = 'pending'`).run(clock.now(), id).changes) === 1)

  async function handle(e: Effect): Promise<void> {
    if (e.kind === 'startTurn') return startTurn(e)
    if (!claim(e.id)) return
    failpoint('effect.claimed')
    if (e.kind === 'interrupt') return interrupt(e, JSON.parse(e.payload) as EffectPayload['interrupt'])
    if (e.kind === 'answer') {
      const p = JSON.parse(e.payload) as EffectPayload['answer']
      const l = liveFor(p.turnId)
      if (!l?.session) return facts.effectDone(e.id) // its turn or process is gone: nothing to answer
      await l.session.answer(p.requestId, { allow: p.allow, note: p.note, ...(p.answers && { answers: p.answers }), ...(p.cancelled && { cancelled: true }) })
      if (stopped) return
      l.cur!.lastFrame = clock.now() // silence counts again from the answer
      failpoint('turn.after_write')
      return facts.effectDone(e.id)
    }
    // steer: markSent before the write, so a crash can never deliver it twice.
    const p = JSON.parse(e.payload) as EffectPayload['steer']
    const l = liveFor(p.turnId)
    const t = one<Turn>('SELECT * FROM turns WHERE id = ?', p.turnId)
    const m = one<{ n: number; text: string }>(`SELECT m.n, m.text FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.id = ?`, p.deliveryId)
    if (!l?.session?.steer || !t || !m) return facts.effectDone(e.id, { class: 'protocol', code: 'steer_unavailable', message: '', source: 'status' })
    if (!facts.markSent(p.turnId, { deliveryIds: [p.deliveryId], seenN: m.n }))
      return facts.effectDone(e.id, { class: 'protocol', code: 'duplicate_send', message: '', source: 'status' })
    failpoint('steer.after_markSent')
    await l.session.steer({ turnId: t.id, deliveryIds: [p.deliveryId], text: m.text, level: t.level,
      model: t.model ?? undefined, effort: t.effort ?? undefined })
    if (stopped) return
    failpoint('turn.after_write')
    facts.effectDone(e.id)
  }

  async function startTurn(e: Effect) {
    const { provider, deliveryIds } = JSON.parse(e.payload) as EffectPayload['startTurn']
    // Before the claim: what it reads of the folder (may its settings be trusted?) must be of the one the AI will open.
    const to = d.folder && one<{ conversation_id: string; agent_id: string }>('SELECT conversation_id, agent_id FROM deliveries WHERE id = ?', deliveryIds[0]!)
    const making = to && d.adapters[provider]?.caps.process !== 'none' && !d.adapterFor?.(to.agent_id) ? d.folder!(to.conversation_id) : undefined
    // Thrown before the claim, an error would run this effect again at once, forever: the turn goes on and says what the folder lacks.
    const folder = making && await making.catch((err) => void (stopped || fail(err)))
    if (stopped) return
    const c = facts.claimStart(e.id)
    if (!c) return
    const agentId = d.adapterFor && one<{ agent_id: string }>('SELECT agent_id FROM turns WHERE id = ?', c.turnId)?.agent_id
    const adapter = (agentId && d.adapterFor?.(agentId)) || d.adapters[provider]
    const sid = c.open.sessionRowId
    let l = live.get(sid)
    const spawned = l?.session?.spawned
    if (l && (folder === 'back' || l.exited || l.stale || (l.account ?? null) !== (c.account ?? null) || l.guest !== c.open.guest || l.state === 'closing' || (spawned && adapter?.caps.respawnOn.some((k) => spawned[k] !== c.input[k])))) {
      kill(l) // model, level or effort fixed at spawn changed, or its login, or the connectors it may use: close and resume
      l = undefined
    }
    if (!l) { // before any await: the running effect has a live owner
      live.set(sid, (l = newLive(sid, provider, e.lane)))
      l.account = c.account ?? null
      l.guest = c.open.guest
    }
    const cur = curOf(c.turnId)
    const L = l
    L.cur = cur
    L.turnId = c.turnId
    L.kept = undefined
    L.real = performance.now()
    failpoint('effect.claimed')
    // The before capture runs while the CLI opens; the write waits until it has read the folder (its own budget, never a failure).
    let folderRead = noop
    const read = new Promise<void>((ok) => (folderRead = ok))
    cur.before = c.input.compact || !d.cp ? undefined : d.cp.beforeTurn(c.turnId, folderRead).catch(noop).finally(folderRead)
    const gone = (f: Failure) => { // failed before anything was sent
      finish(L, cur)
      kill(L)
      facts.effectDone(e.id, f)
    }
    if (typeof folder === 'object') return gone(folder)
    if (!adapter) return gone({ class: 'no_start', code: 'no_adapter', message: provider, source: 'status' })
    const ready = warmed.get(e.lane)
    const same = !L.session && folder !== 'back' && ready?.key === openKey(provider, c.open)
    if (ready && !same) cool(ready)
    if (!L.session) {
      try {
        const on = (ev: ProviderEvent) => guard(() => { if (!L.detached) ingest(L, ev) })
        let opening: Promise<ProviderSession>
        if (ready && same) {
          warmed.delete(e.lane)
          ready.to = on
          ready.held.forEach(on)
          opening = ready.opening
        } else opening = openCli(adapter, provider, c.open, on)
        cur.start = e.id
        const s = await Promise.race([opening, cur.gone]).finally(() => (cur.start = undefined))
        if (stopped) return void s?.close().catch(noop)
        if (!s || L.detached) { // the turn was given up while opening (a stop past its grace): the effect ends with it
          void opening.then((x) => x.close(), noop).catch(noop)
          return facts.effectDone(e.id)
        }
        L.session = s
      } catch (err) {
        if (err instanceof Crash) throw err
        if (stopped) return
        return gone(toFailure(err, 'no_start'))
      }
      if (L.exited) return gone({ class: 'no_start', message: redact(L.exited).slice(-MAX.failureMessage), source: 'status' })
    }
    L.state = 'busy'
    d.onWork?.(provider, L.account ?? null, true)
    if (cur.before) await Promise.race([read, cur.gone])
    if (stopped) return
    if (cur.done) return facts.effectDone(e.id) // lost while opening
    if (!facts.markSent(c.turnId, c.sent)) {
      finish(L, cur)
      return facts.effectDone(e.id, { class: 'protocol', code: 'duplicate_send', message: '', source: 'status' })
    }
    failpoint('turn.after_markSent')
    cur.sendAt = clock.now() // the write deadline counts from here (a CLI that never reads stdin never resolves it)
    try {
      const s = L.session!
      const write = c.input.compact ? s.compact?.(c.input) ?? Promise.reject(failure('protocol', 'compact unsupported'))
        : s.send(c.input)
      cur.start = e.id
      await Promise.race([write, cur.gone]).finally(() => (cur.start = undefined))
      if (cur.done && !stopped) return facts.effectDone(e.id) // given up on (deadline or stop): the turn is already final
    } catch (err) {
      if (err instanceof Crash) throw err
      if (stopped) return
      const f = toFailure(err)
      // A classified refusal (HTTP status, "already running", drain timeout...) proves the provider did not take it;
      // anything else (a broken pipe, a dropped connection) may have been written: uncertain, never resent.
      const refused = typeof (err as Partial<Failure>)?.class === 'string' && !MAYBE_WRITTEN.has(f.class)
      if (!cur.done && refused) {
        L.text.flush()
        facts.ended(cur.id, { outcome: 'failed', failure: f })
        finish(L, cur)
      } else if (!cur.done) { lostNow(L, cur, 'exit', String((err as Error)?.message ?? err)); kill(L) }
      return facts.effectDone(e.id, f)
    }
    if (stopped) return
    cur.writtenAt ??= clock.now()
    L.real = performance.now()
    failpoint('turn.after_write')
    facts.effectDone(e.id)
  }

  async function interrupt(e: Effect, p: EffectPayload['interrupt']) {
    const t = one<Turn>('SELECT * FROM turns WHERE id = ?', p.turnId)
    const l = liveFor(p.turnId)
    const cur = l?.cur
    // Re-check: an old interrupt must never hit the next turn.
    if (!t || !l?.session || !cur || !ACTIVE_TURN.has(t.state) || cur.writtenAt === undefined) return facts.effectDone(e.id)
    if (cur.ackedAt === undefined) { // stop between write and ack: wait for the ack, up to the stop grace (tick)
      waiting.add(e.lane)
      cur.parked = e.id
      const acked = await new Promise<boolean>((ok) => void (cur.waitAck = ok)).finally(() => waiting.delete(e.lane))
      cur.waitAck = undefined
      if (stopped || cur.parked !== e.id) return // finish() already closed the effect with the turn
      cur.parked = undefined
      if (!acked) return facts.effectDone(e.id)
    }
    await l.session.interrupt()
    if (stopped) return
    failpoint('turn.after_write')
    facts.effectDone(e.id)
  }

  // --- tick ------------------------------------------------------------------------------------

  function tick() {
    if (stopped || crashed()) return
    const now = clock.now()
    const prev = lastTick
    if (now - prev > (d.sleepGapMs ?? 30_000)) { // the computer slept: in-memory deadlines move by the jump
      const gap = now - prev
      for (const l of live.values()) {
        l.lastActivity += gap
        const c = l.cur
        if (!c) continue
        c.lastFrame += gap
        if (c.quietSent && !c.done) facts.quiet(c.id, c.lastFrame) // the shown time never counts the sleep
        for (const k of ['sendAt', 'writtenAt', 'ackedAt', 'stopAt', 'stallAt'] as const) if (c[k] !== undefined) c[k] += gap
        if (c.retry) c.retry.at += gap
      }
    }
    lastTick = now
    for (const l of [...live.values()]) guard(() => watch(l, now))
    for (const w of [...warmed.values()]) if (now - w.at >= Math.min(MS.warm, closeAfter(w.provider))) cool(w)
    guard(() => expireAttention(now))
    guard(() => compactChips(prev, now))
    guard(() => d.lease?.beat())
    guard(() => d.pump?.())
    wake()
  }

  function watch(l: Live, now: number) {
    const c = l.cur
    if (!c || c.done || l.detached) {
      // Memory only. What a queue Stop holds waits for a person, and a rest for the clock (an hour without login), not
      // this CLI: the next try spawns afresh, so a login made meanwhile counts.
      if (l.state === 'idle' && (l.kept || l.session?.busy?.()) && chatGone(l)) return rest(l, true)
      if (l.state === 'idle' && now >= (l.kept ?? 0) && now - l.lastActivity >= (l.session?.busy?.() ? MS.idlePin : closeAfter(l.provider))
        && !one(`SELECT 1 FROM deliveries WHERE lane = ? AND state IN ('queued','starting')
          AND hold_reason IS NOT 'stopped' AND hold_reason IS NOT 'no_ai' AND NOT (hold_reason IS 'rest' AND hold_until > ?)`, l.lane, now)) rest(l, false)
      return
    }
    if (c.pendingEnd) return c.pendingEnd()
    const t = one<Turn>('SELECT * FROM turns WHERE id = ?', c.id)
    if (!t || !ACTIVE_TURN.has(t.state)) return
    if (t.acked_at !== null) c.ackedAt ??= t.acked_at
    if (c.stallAt !== undefined) {
      if (now - c.stallAt >= MS.stopGrace) endNow(l, c, { class: 'stalled', message: '', source: 'status' }, 'stalled')
      return
    }
    if (t.stop_requested_at !== null || t.state === 'stopping') { // person stop or steer-restart: the end must come in time
      c.stopAt ??= t.stop_requested_at ?? now
      if (now - c.stopAt >= MS.stopGrace) { lostNow(l, c, 'killed'); kill(l) }
      return
    }
    if (c.sendAt !== undefined && c.writtenAt === undefined) { // sent, the write never resolved: maybe written
      if (now - c.sendAt >= MS.ready) { lostNow(l, c, 'ack_timeout'); kill(l) }
      return
    }
    if (c.writtenAt !== undefined && c.ackedAt === undefined) {
      if (!l.gotLine && now - c.writtenAt >= MS.ready) // spawned, written, not a single line: it never started
        return endNow(l, c, { class: 'no_start', code: 'ready_timeout', message: '', source: 'status' })
      if (now - c.writtenAt >= MS.ack) { lostNow(l, c, 'ack_timeout'); kill(l) } // never resent
      return
    }
    if (c.ackedAt === undefined) return
    if (!c.firstOut && !c.slowSent && now - c.ackedAt >= MS.firstReply) {
      c.slowSent = true
      facts.slow(c.id)
    }
    if (c.retry && c.lastFrame <= c.retry.at && now - c.retry.at >= MS.retryingWindow) return endNow(l, c, c.retry.failure)
    if (t.state !== 'running') return
    if (one(`SELECT 1 FROM attention WHERE turn_id = ? AND state = 'pending'`, c.id)) return void (c.lastFrame = now) // waiting on the person
    const answered = one<{ at: number | null }>(`SELECT max(closed_at) at FROM attention WHERE turn_id = ?`, c.id)?.at
    if (answered && answered > c.lastFrame) c.lastFrame = answered // silence counts again from the answer, even before its effect runs
    if (!c.quietSent && now - c.lastFrame >= MS.quiet) { // a notice only, open tool or not: the interrupt below is unchanged
      c.quietSent = true
      facts.quiet(c.id, c.lastFrame)
    }
    if (now - c.lastFrame >= (c.tools.size ? MS.toolSilence : MS.silence)) { // silence is not an end: interrupt, then stalled
      c.stallAt = now
      void l.session?.interrupt().catch(noop)
      tx(db, () => {
        if (db.prepare(`UPDATE turns SET state = 'stopping' WHERE id = ? AND state = 'running'`).run(c.id).changes)
          emit(at(now), conv(t.conversation_id), 'turn.changed', { turn: turnView({ ...t, state: 'stopping' }, now) })
      })
    }
  }

  function expireAttention(now: number) {
    const rows = db.prepare(`SELECT a.*, t.lane FROM attention a JOIN turns t ON t.id = a.turn_id
      WHERE a.state = 'pending' AND a.expires_at <= ?`).all(now) as (Attention & { lane: string })[]
    for (const a of rows) if (facts.passExpired && a.provider_request_id.startsWith('pass:')) facts.passExpired(a.id)
    else tx(db, () => {
      if (!db.prepare(`UPDATE attention SET state = 'expired', decision = 'deny', closed_at = ? WHERE id = ? AND state = 'pending'`).run(now, a.id).changes) return
      const w = at(now)
      if (liveFor(a.turn_id)) // the provider still waits: it gets a deny
        addEffect(w, 'answer', a.lane, { attentionId: a.id, turnId: a.turn_id, requestId: a.provider_request_id, allow: false }, `answer:${a.id}`)
      const { lane: _, ...row } = a
      emit(w, conv(a.conversation_id), 'attention.changed', { attention: attentionView({ ...row, state: 'expired', decision: 'deny', closed_at: now }) })
    })
  }

  function compactChips(prev: number, now: number) { // once per idle period: when the prompt cache expires (the view decides)
    const rows = db.prepare(`SELECT * FROM sessions WHERE state = 'open' AND cache_expires_at >= ? AND cache_expires_at < ?`).all(prev, now) as Session[]
    for (const s of rows) {
      const session = sessionView(db, s, now)
      if (session.compactChip) tx(db, () => emit(at(now), conv(s.conversation_id), 'session.changed', { session }))
    }
  }

  // --- quiet and shutdown ------------------------------------------------------------------------

  const claimable = () => !!db.prepare(`SELECT 1 FROM effects e WHERE e.state = 'pending'
    AND NOT EXISTS (SELECT 1 FROM effects r WHERE r.lane = e.lane AND r.state = 'running') LIMIT 1`).get()
  const busy = () => scheduled || lanes.size > waiting.size || claimable() || [...live.values()].some((l) =>
    l.text.pending || l.state === 'opening' || (l.cur && !l.cur.done && performance.now() - l.real < (l.gotLine ? QUIET_MS : SPAWN_QUIET_MS)))

  function detach(flush = true) { // from here on no fact is written: turns stay active for the next boot
    if (flush && !stopped) for (const l of live.values()) l.text.flush() // the last words: the session believes they were delivered
    stopped = true
    unsub()
    for (const l of live.values()) {
      l.detached = true
      l.text.cancel()
      l.cur?.waitAck?.(false)
    }
  }

  return {
    live,
    warm,
    relogin,
    wake,
    tick,
    async idle() {
      // ponytail: "quiet" is a real-time heuristic (no provider output for QUIET_MS); a deterministic signal
      // from the fake would be exact, add it if tests flake on slow CI.
      for (let calm = 0; calm < 2 && !stopped && !crashed();) {
        await new Promise((r) => setTimeout(r, 10)) // ref'd: whoever awaits idle() must stay alive (node 22 exits otherwise)
        calm = busy() ? 0 : calm + 1
      }
    },
    detach,
    quiet(turnId) {
      const c = liveFor(turnId)?.cur
      return c?.quietSent ? c.lastFrame : undefined
    },
    async close() {
      detach()
      const all = [...[...live.values()].map((l) => l.session), ...[...warmed.values()].map((w) => w.opening)]
      live.clear()
      warmed.clear()
      await Promise.race([Promise.allSettled(all.map(async (s) => (await s)?.close())), sleep(MS.shutdownCap)])
    },
    abandon() {
      detach(false)
      for (const l of live.values()) void l.session?.close().catch(noop) // the reaper does this after a real crash
      live.clear()
      for (const w of warmed.values()) cool(w)
    },
  }
}
