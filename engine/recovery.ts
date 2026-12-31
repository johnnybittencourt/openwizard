// Single-writer lease, boot recovery, and onLost: the one reading of "the process vanished without an end",
// used at boot and while running. Never resends on its own: unsent -> queue, sent unconfirmed -> uncertain,
// confirmed -> continue in the same session (anti-loop) or repeat once without acting twice.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BRAND } from '../shared/brand.js'
import { format, type Lang } from '../shared/i18n/index.js'
import type { Clock } from './clock.js'
import { sqliteCode, tx, type Db } from './db.js'
import { crashed, failpoint, KV, MAX, MS, type Attention, type Caps, type Checkpoint, type Conversation, type Delivery, type DeliveryReason,
  type EventData, type Failure, type Lease, type LostWhy, type Message, type NoticeCode, type ProviderId, type Rewind, type Session,
  type Settings, type Turn, type TurnEndReason } from './model.js'
import { redact } from './redact.js'
import { ACTIVE, addDelivery, addMessage, attentionView, conv, cpView, cutTools, emit, folderKey, HANDED, many, memoSession, notice, one, patch, retireSession, rewindView,
  run, setDelivery, setTurn, type W } from './rows.js'
import { sweepUnsent } from './attachments.js'
import { tell } from './say.js'

const json = <T>(s: string | null): T | null => (s ? (JSON.parse(s) as T) : null)
const uncertain = (w: W, d: Delivery) => {
  setDelivery(w, d.id, { state: 'interrupted', reason: 'uncertain' })
  notice(w, d.conversation_id, { code: 'uncertain', params: { deliveryId: d.id } })
}
function interruptMessages(w: W, where: string, ...a: string[]) { // agent text cut mid-stream
  for (const m of many<Message>(w.db, `SELECT * FROM messages WHERE status = 'streaming' ${where}`, ...a)) {
    run(w.db, `UPDATE messages SET status = 'interrupted', rev = rev + 1 WHERE n = ?`, m.n)
    emit(w, conv(m.conversation_id), 'message.done', { id: m.id, rev: m.rev + 1, status: 'interrupted' })
  }
}

/** "Cut while running: <tool> <summary>" lines for the turn's open tools (<= 10 lines of <= 160 chars); '' if none. */
export function cutNote(t: Pick<Turn, 'open_tools'>, lang: Lang = 'pt-BR'): string {
  const tools = JSON.parse(t.open_tools) as { name: string; summary?: string }[]
  return tools.slice(0, MAX.cutNoteItems)
    .map((x) => format(lang, 'continue.cutItem', { tool: [x.name, x.summary].filter(Boolean).join(' ') }).slice(0, MAX.cutNoteChars)).join('\n')
}

// --- onLost / cutDecision -------------------------------------------------------------------------

export type LostCtx = { clock: Clock; settings: Settings; caps: (p: ProviderId) => Caps | undefined }
/** Per-turn outcome counts (engine.recovered sums them). */
export type LostCounts = { neverSent: number; uncertain: number; cut: number; continued: number; repeated: number; notResumed: number }
const zero = (): LostCounts => ({ neverSent: 0, uncertain: 0, cut: 0, continued: 0, repeated: 0, notResumed: 0 })

/** Finalizes active turn T whose process is gone without an end, and decides each of its deliveries.
 *  Must run inside the caller's tx (Facts.lost or recover). A final or unknown turn is a no-op. */
export function onLost(db: Db, turnId: string, why: LostWhy, ctx: LostCtx, stderrTail = ''): LostCounts {
  const c = zero()
  const w: W = { db, clock: ctx.clock, now: ctx.clock.now() }
  const t = one<Turn>(db, `SELECT * FROM turns WHERE id = ? AND state IN ${ACTIVE}`, turnId)
  if (!t) return c
  const ds = many<Delivery>(db, `SELECT * FROM deliveries WHERE turn_id = ? AND state IN ('starting','running') ORDER BY created_at, rowid`, t.id)
  const sent: Delivery[] = []
  for (const d of ds) {
    if (!one(db, 'SELECT 1 FROM sends WHERE delivery_id = ? AND session_id = ?', d.id, t.session_id)) {
      const stopped = t.stop_requested_at !== null
      // The person stopped the turn's own message; a native steer that never went out comes back held with the lane.
      setDelivery(w, d.id, stopped && !(d.mode === 'steer' && d.id !== t.delivery_id) ? { state: 'interrupted', reason: 'stopped' }
        : { state: 'queued', front: 1, turn_id: null, hold_reason: stopped ? 'stopped' : null, hold_until: null }) // provably never arrived
    } else if (one(db, `SELECT 1 FROM effects WHERE dedupe_key = ? AND state <> 'done'`, `steer:${d.id}`)) uncertain(w, d) // a steer mid-write
    else sent.push(d)
  }

  // A "Guiar agora" restart whose CLI ignored the interrupt, died on it or went with the app: still a steer, never a cut turn to continue.
  const steered = t.end_reason === 'steered' && t.stop_requested_at === null
  // The turn's final state.
  let state: 'interrupted' | 'failed' = 'interrupted'
  let reason: TurnEndReason
  let failure: Failure | null = null
  if (!sent.length) reason = 'never_sent'
  else if (!t.acked_at || why === 'ack_timeout') reason = 'uncertain'
  else if (steered) reason = 'steered'
  else if (why === 'boot') reason = 'cut'
  else if (why === 'killed' || t.stop_requested_at !== null) reason = 'killed'
  else {
    state = 'failed'
    reason = 'lost'
    failure = { class: 'crashed', message: redact(stderrTail).slice(-MAX.failureMessage), source: 'status' }
  }
  setTurn(w, t.id, { state, end_reason: reason, failure: failure && JSON.stringify(failure), ended_at: w.now })
  cutTools(w, t.id, t.conversation_id)

  // Its open questions: the process is gone, nobody can answer them anymore.
  const asked = many<Attention>(db, `SELECT * FROM attention WHERE turn_id = ? AND state = 'pending'`, t.id)
  for (const a of asked) {
    const closed = { state: why === 'boot' ? 'expired' : 'cancelled', decision: why === 'boot' ? 'deny' : null, closed_at: w.now } as const
    patch(db, 'attention', a.id, closed)
    emit(w, conv(t.conversation_id), 'attention.changed', { attention: attentionView({ ...a, ...closed }) })
  }
  run(db, `UPDATE effects SET state = 'retired', updated_at = ? WHERE state = 'pending'
    AND (dedupe_key = ? OR json_extract(payload, '$.turnId') = ?)`, w.now, `interrupt:${t.id}`, t.id)
  interruptMessages(w, `AND turn_id = ? AND author = 'agent'`, t.id)

  if (!sent.length) return { ...c, neverSent: 1 }
  // A memo or a compaction never goes on or runs again by itself: the chat stays as it was, and the person asks again.
  if (t.kind === 'compact' || memoSession(db, t)) {
    const stopped = t.stop_requested_at !== null
    for (const d of sent) setDelivery(w, d.id, stopped ? { state: 'interrupted', reason: 'stopped' } : { state: 'failed', reason: null })
    if (!stopped) notice(w, t.conversation_id, { code: t.kind === 'compact' ? 'compact_failed' : 'compact_unsaved' })
    return { ...c, cut: stopped ? 0 : 1, notResumed: 1 }
  }
  if (!t.acked_at) { // written, never confirmed: the person decides ("Mandar de novo"), never us
    for (const d of sent) uncertain(w, d)
    return { ...c, uncertain: 1 }
  }
  if (steered) {
    for (const d of sent) setDelivery(w, d.id, { state: 'interrupted', reason: 'steered' })
    return c
  }
  return cutDecision(w, t, sent, asked.length > 0, ctx)
}

/** A routine step, a bot's request or a task: whoever waits follows this work, never the next message of the queue. */
function awaited(db: Db, d: Delivery): boolean {
  let head = d
  for (let p; head.kind === 'continue' && (p = one<Delivery>(db, 'SELECT * FROM deliveries WHERE id = ?', head.parent_id)); ) head = p
  return head.origin === 'routine' || head.sender_kind === 'agent' || !!one(db, `SELECT 1 FROM messages m WHERE m.id = ? AND ${HANDED}`, head.message_id)
}

function cutDecision(w: W, t: Turn, sent: Delivery[], hadAttention: boolean, ctx: LostCtx): LostCounts {
  const c = zero()
  const { db } = w
  const { settings } = ctx
  const say = (code: NoticeCode, params?: Record<string, string | number>) => notice(w, t.conversation_id, params ? { code, params } : { code })
  const end = (reason: DeliveryReason) => sent.forEach((d) => setDelivery(w, d.id, { state: 'interrupted', reason }))
  const stop = (reason: DeliveryReason, code?: NoticeCode, params?: Record<string, string | number>) => {
    end(reason)
    if (code) say(code, params)
    // A reply cut mid-answer counts as cut (the recovery band says so) even when it does not continue.
    return { ...c, cut: reason === 'stopped' || reason === 'closed' ? 0 : 1, notResumed: 1 }
  }
  if (one<Conversation>(db, 'SELECT * FROM conversations WHERE id = ?', t.conversation_id)?.archived_at) return stop('closed')
  if (t.stop_requested_at !== null) return stop('stopped')
  if (hadAttention) return stop('cut', 'cut_attention')
  if (!settings.continueCutTurns) return stop('cut', 'cut_off')

  const s = one<Session>(db, 'SELECT * FROM sessions WHERE id = ?', t.session_id)
  if (ctx.caps(t.provider)?.resume && s?.state === 'open' && s.started) {
    const q = one<Delivery>(db, `SELECT * FROM deliveries WHERE lane = ? AND state = 'queued' AND kind <> 'compact' AND hold_reason IS NOT 'stopped'
      ORDER BY (sender_kind IN ('person','system')) DESC, front DESC, pos, rowid LIMIT 1`, t.lane)
    if (q && !awaited(db, sent[0]!)) { // the next delivery carries the note: zero extra calls
      end('cut')
      const note = [q.note, cutNote(t, settings.lang) || format(settings.lang, 'continue.cut')].filter(Boolean).join('\n').split('\n').slice(-MAX.cutNoteItems).join('\n')
      setDelivery(w, q.id, { note })
      return { ...c, cut: 1 }
    }
    const recent = one<{ n: number }>(db, `SELECT count(*) n FROM turns WHERE lane = ? AND kind = 'continue' AND created_at >= ?`,
      t.lane, w.now - MS.continueWindow)!.n
    if (recent >= MAX.continues) return stop('continue_limit', 'continue_limit', { n: MAX.continues, min: MS.continueWindow / 60_000 })
    end('cut')
    const head = sent[0]!
    const text = [format(settings.lang, 'continue.text'), cutNote(t, settings.lang)].filter(Boolean).join('\n')
    const m = addMessage(w, { conversation_id: t.conversation_id, author: 'system', agent_id: t.agent_id, kind: 'continue', text })
    addDelivery(w, { message_id: m.id, conversation_id: t.conversation_id, agent_id: t.agent_id, kind: 'continue', sender_kind: 'system',
      origin: head.origin, root_id: head.root_id, parent_id: head.id, front: 1, pin_session: t.session_id, plan: head.plan, target: head.target })
    return { ...c, cut: 1, continued: 1 }
  }

  // No session to resume: repeat once, never after acting outward. A repeat needs a fresh session (sends PK).
  const codes = new Set<NoticeCode>()
  for (const d of sent) {
    if (d.attempt === 1) setDelivery(w, d.id, { state: 'interrupted', reason: 'retry_spent' }), codes.add('retry_spent')
    else if (t.acted_outward) setDelivery(w, d.id, { state: 'interrupted', reason: 'acted' }), codes.add('acted')
    else setDelivery(w, d.id, { state: 'queued', attempt: 1, front: 1, turn_id: null, hold_reason: null, hold_until: null }), c.repeated = 1
  }
  for (const code of codes) say(code)
  if (c.repeated && s?.state === 'open') retireSession(w, s.id, 'stateless_repeat')
  return { ...c, notResumed: codes.size ? 1 : 0 }
}

// --- recover() -------------------------------------------------------------------------------------

/** One transaction at boot, under the lease, before HTTP and the worker. */
export function recover(db: Db, ctx: LostCtx & { prevClean: boolean
  after?(cut: Turn[], rewinds: string[]): void /* the turns as they were, and the chats whose rewind was refused here; before the commit */ }): EventData['engine.recovered'] {
  return tx(db, () => {
    const w: W = { db, clock: ctx.clock, now: ctx.clock.now() }
    // a. Effects bound to a dead process never run again; a pending startTurn touched nothing and stays.
    const retired = run(db, `UPDATE effects SET state = 'retired', updated_at = ? WHERE state = 'running'
      OR (state = 'pending' AND kind <> 'startTurn')`, w.now)
    const out: EventData['engine.recovered'] = { ...zero(), attentionExpired: 0, effectsRetired: Number(retired.changes), clean: ctx.prevClean }
    // b. Every active turn.
    const cut = many<Turn>(db, `SELECT * FROM turns WHERE state IN ${ACTIVE} ORDER BY created_at, rowid`)
    for (const { id } of cut) {
      const n = onLost(db, id, 'boot', ctx)
      for (const k of Object.keys(n) as (keyof LostCounts)[]) out[k] += n[k]
    }
    failpoint('recover.mid')
    // c. Questions left open. One about calling a bot waits in the database alone, so it stays.
    for (const a of many<Attention>(db, `SELECT * FROM attention WHERE state = 'pending' AND provider_request_id NOT LIKE 'pass:%'`)) {
      const closed = { state: 'expired', decision: 'deny', closed_at: w.now } as const
      patch(db, 'attention', a.id, closed)
      emit(w, conv(a.conversation_id), 'attention.changed', { attention: attentionView({ ...a, ...closed }) })
      out.attentionExpired++
    }
    // d. Starting deliveries nobody owns anymore. One already sent (a steer whose turn ended mid-write) is uncertain.
    for (const d of many<Delivery>(db, `SELECT * FROM deliveries d WHERE d.state = 'starting'
        AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = d.turn_id AND t.state IN ${ACTIVE})
        AND NOT EXISTS (SELECT 1 FROM effects e, json_each(e.payload, '$.deliveryIds') j
          WHERE e.kind = 'startTurn' AND e.state = 'pending' AND j.value = d.id)`)) {
      if (d.turn_id && one(db, 'SELECT 1 FROM sends WHERE delivery_id = ? AND turn_id = ?', d.id, d.turn_id)) uncertain(w, d)
      else setDelivery(w, d.id, { state: 'queued', turn_id: null })
    }
    // e. Agent text cut mid-stream (onLost covered its turns; this is the safety net).
    interruptMessages(w, '')
    // e2. Restore points left half-way (SQL only, no Git at boot). A turn that never sent anything changed nothing after
    // its "before": that is its "after" too. Any other is unknown: skipped, late.
    for (const c of many<Checkpoint>(db, `SELECT * FROM checkpoints WHERE state = 'pending'`)) {
      const quiet = c.before !== null && !one(db, 'SELECT 1 FROM sends WHERE turn_id = ?', c.turn_id)
      run(db, `UPDATE checkpoints SET state = ?, after = ?, skip = ?, files = ?, added = ?, removed = ? WHERE turn_id = ?`,
        quiet ? 'ok' : 'skipped', quiet ? c.before : c.after, quiet ? null : 'late', quiet ? 0 : c.files, quiet ? 0 : c.added,
        quiet ? 0 : c.removed, c.turn_id)
      const t = one<{ conversation_id: string }>(db, 'SELECT conversation_id FROM turns WHERE id = ?', c.turn_id)!
      emit(w, conv(t.conversation_id), 'checkpoint.changed', { conversationId: t.conversation_id, turnId: c.turn_id,
        cp: cpView(one<Checkpoint>(db, 'SELECT * FROM checkpoints WHERE turn_id = ?', c.turn_id)!) })
    }
    // A rewind still checking wrote nothing: refused. One restoring or undoing resumes in the rewinder (it holds the backup).
    const refused = many<Rewind>(db, `SELECT * FROM rewinds WHERE state = 'checking'`)
    for (const r of refused) {
      run(db, `UPDATE rewinds SET state = 'refused', error = ?, closed_at = ? WHERE batch_id = ?`, JSON.stringify({ code: 'interrupted' }),
        w.now, r.batch_id)
      emit(w, conv(r.conversation_id), 'rewind.changed', { conversationId: r.conversation_id,
        rewind: rewindView(db, one<Rewind>(db, 'SELECT * FROM rewinds WHERE batch_id = ?', r.batch_id)!) })
    }
    // f. "A restart clears it": provider-error rests.
    for (const r of many<{ provider: ProviderId; model: string }>(db, `DELETE FROM rests WHERE reason = 'provider' RETURNING provider, model`))
      emit(w, 'engine', 'rest.changed', { rest: null, provider: r.provider, model: r.model })
    // g. Uploads never sent within a week.
    sweepUnsent(db, w.now)
    ctx.after?.(cut, refused.map((r) => r.conversation_id))
    emit(w, 'engine', 'engine.recovered', out)
    return out
  })
}

/** Boot: a chat without a project works in <chats folder>/<its id>. In a database restored from another computer (or profile) that is a
 *  folder of the other one: here it is this one's own (runtime makes it when a turn starts). Without a restore, only when the old one is gone. */
export function ownChatFolders(db: Db, chatsDir: string, restored: boolean): void {
  const rows = many<Conversation>(db, 'SELECT * FROM conversations WHERE project_id IS NULL AND worktree IS NULL')
  const split = (cwd: string) => /^(.+)[\\/]([\w-]+)$/.exec(cwd)
  // Known by the chats that gave a folder its name; a fork works in the folder of the chat it came from.
  const old = new Set(rows.flatMap((c) => { const m = split(c.cwd); return m && m[2] === c.id && folderKey(m[1]!) !== folderKey(chatsDir) ? [m[1]!] : [] }))
  const moved = old.size ? rows.flatMap((c) => {
    const m = split(c.cwd)
    return m && old.has(m[1]!) && (restored || !fs.existsSync(c.cwd)) ? [{ id: c.id, cwd: path.join(chatsDir, m[2]!) }] : []
  }) : []
  if (moved.length) tx(db, () => {
    for (const c of moved) {
      patch(db, 'conversations', c.id, { cwd: c.cwd })
      run(db, `UPDATE sessions SET state = 'retired', retired_reason = 'compact_handoff' WHERE conversation_id = ? AND state = 'open'`, c.id) // it knows the old folder
    }
  })
}

// --- lease (one writer per data dir) -------------------------------------------------------------

/** Another live engine holds this data dir. */
export class LeaseHeld extends Error {}
export type LeaseHandle = { runId: string; prevClean: boolean; beat(): void; release(clean: boolean): void }

const mine = new Set<string>() // runIds alive in this process (tests run several engines in one process)
const alive = (pid: number) => {
  try {
    process.kill(pid, 0) // signal 0: existence check only
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const heldBy = (l: Lease, clock: Clock) => clock.now() - l.heartbeatAt < MS.leaseStale && (l.pid === process.pid ? mine.has(l.runId) : alive(l.pid))
const refused = () => new LeaseHeld(tell('engine.leaseHeld', { env: `${BRAND.envPrefix}_HOME` }))

/** This data folder is ours until the returned call, or until the process dies: the system lets go of the lock by itself, so a crash leaves
 *  nothing stale. It covers what the lease cannot, inside the database: the time before it opens, and one that cannot be read. */
export function holdFolder(dataDir: string, clock: Clock): () => void {
  const lock = new DatabaseSync(path.join(dataDir, 'engine.lock'))
  try {
    lock.exec('PRAGMA busy_timeout = 3000; BEGIN EXCLUSIVE') // the one before may still be closing
  } catch (e) {
    lock.close()
    throw sqliteCode(e) === 5 /* BUSY */ ? refused() : e
  }
  let held = true
  const letGo = () => {
    if (held) lock.close()
    held = false
  }
  // An engine from before this lock has only its lease.
  const file = path.join(dataDir, 'engine.db')
  let lease: Lease | null = null
  try {
    if (fs.existsSync(file)) {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        db.exec('PRAGMA busy_timeout = 3000')
        lease = json<Lease>((db.prepare('SELECT value FROM kv WHERE key = ?').get(KV.lease) as { value: string } | undefined)?.value ?? null)
      } finally { db.close() }
    }
  } catch (e) {
    if (sqliteCode(e) === 5) { // somebody is at work in it; anything else: damaged, or not made yet
      letGo()
      throw refused()
    }
  }
  if (lease && !lease.clean && heldBy(lease, clock)) {
    letGo()
    throw refused()
  }
  return letGo
}

export function acquireLease(db: Db, clock: Clock): LeaseHandle {
  const runId = randomUUID()
  const read = () => json<Lease>(one<{ value: string }>(db, 'SELECT value FROM kv WHERE key = ?', KV.lease)?.value ?? null)
  const write = (l: Lease) => db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(KV.lease, JSON.stringify(l))
  let prevClean = true
  tx(db, () => {
    const prev = read()
    if (prev && heldBy(prev, clock)) throw refused()
    prevClean = prev?.clean ?? true
    write({ runId, pid: process.pid, heartbeatAt: clock.now(), clean: false })
  })
  mine.add(runId)
  let last = clock.now()
  // One guarded statement, not a tx(): a heartbeat must not wake the commit listeners.
  const ours = (clean: boolean) => {
    if (!crashed()) db.prepare(`UPDATE kv SET value = ? WHERE key = ? AND json_extract(value, '$.runId') = ?`)
      .run(JSON.stringify({ runId, pid: process.pid, heartbeatAt: clock.now(), clean } satisfies Lease), KV.lease, runId)
  }
  return {
    runId,
    prevClean,
    beat() {
      if (!mine.has(runId) || clock.now() - last < MS.leaseBeat) return
      last = clock.now()
      ours(false)
    },
    /** clean=true on a clean shutdown (writes the flag); false = abandon (memory only, like a crash). */
    release(clean) {
      mine.delete(runId)
      if (clean) ours(true)
    },
  }
}
