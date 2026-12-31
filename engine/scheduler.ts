// The scheduler: which queued delivery starts now, on which target, or why it waits.
// Synchronous SQL; the writes of one pump() land in one transaction. Nothing to change = no transaction (no commit
// listeners fire), so wiring pump() to onCommit cannot loop.
import { parseDeliveryTarget, resolveTarget } from '../shared/target.js'
import type { Clock } from './clock.js'
import { tx, type Db } from './db.js'
import { failpoint, KV, type Delivery, type DeliveryReason, type DeliveryState, type HoldReason, type Notice, type ProviderId,
  type Rest, type TurnKind } from './model.js'
import { ACTIVE, conv, emit, GUEST_GONE, KEPT, kvGet, notice, OPEN_REWIND, overlaps, queueView, type W } from './rows.js'

export type Target = { provider: ProviderId; model?: string | null; accountId?: string | null }
export const targetKey = (t: Target): string => `${t.provider}/${t.model ?? ''}`

/** When the target's rest ends; 0 = not resting. A rest on model '' rests the whole provider account. */
export function restUntil(t: Target, rests: readonly Pick<Rest, 'provider' | 'account_id' | 'model' | 'until'>[], now: number): number {
  const acc = t.accountId ?? ''
  let until = 0
  for (const r of rests)
    if (r.provider === t.provider && (r.account_id ?? '') === acc && (r.model === '' || r.model === (t.model ?? '')) && r.until > now)
      until = Math.max(until, r.until)
  return until
}

/** First candidate not yet tried and not resting; else wait for the earliest rest; else (all tried, none resting:
 *  the rests that held the delivery are over) the first candidate again. null = no candidate at all. */
export function pickTarget(cands: readonly Target[], tried: readonly string[], rests: readonly Rest[], now: number):
  { target: Target } | { wait: number } | null {
  const free = cands.filter((c) => !restUntil(c, rests, now))
  const fresh = free.find((c) => !tried.includes(targetKey(c)))
  if (fresh) return { target: fresh }
  const waits = cands.map((c) => restUntil(c, rests, now)).filter(Boolean)
  if (waits.length) return { wait: Math.min(...waits) }
  return free[0] ? { target: free[0] } : null
}

/** The turn kind the claim records for a delivery; a target it already tried (after a rest) is a retry, not a fallback. */
export const turnKind = (d: Pick<Delivery, 'kind' | 'attempt' | 'tried'>, target?: string): TurnKind =>
  d.kind === 'continue' ? 'continue' : d.kind === 'compact' ? 'compact' : d.attempt ? 'retry'
    : d.tried === '[]' ? 'normal' : target && (JSON.parse(d.tried) as string[]).includes(target) ? 'retry' : 'fallback'

type Row = Delivery & { a_archived: number | null; kept: number | null; a_provider: ProviderId | ''; a_model: string | null; a_account_id: string | null; c_agent_id: string; c_account_id: string | null; peer_person_id: string | null; c_model: string | null; c_provider: ProviderId | null; fallbacks: string; memo: string | null; gone: number }

/** Starts what can start (delivery -> 'starting' + a pending startTurn effect), records why the rest waits.
 *  Priority: person and system first, then front, then age. Returns how many turns it queued to start. */
export function pump(db: Db, clock: Clock, o: { closing?: boolean; fallback?: Target | null; autoFallback?: boolean
  failed?(d: Delivery): void /* in the same transaction: no AI is left to run it */ } = {}): number {
  if (o.closing) return 0
  const now = clock.now()
  const w: W = { db, clock, now }
  const all = <T>(sql: string, ...p: (string | number)[]) => db.prepare(sql).all(...p) as T[]
  // Editing rows come too (whatever their hold_until): an unexpired one keeps its whole lane waiting.
  const rows = all<Row & { cwd: string }>(`SELECT d.*, a.archived_at a_archived, ${KEPT} kept, a.provider a_provider, a.model a_model, a.account_id a_account_id, c.agent_id c_agent_id, c.account_id c_account_id, a.peer_person_id, c.model c_model, c.provider c_provider, a.fallbacks, c.cwd,
      (SELECT json_extract(m.meta, '$.memo') FROM messages m WHERE m.id = d.message_id) memo,
      ${GUEST_GONE} gone FROM deliveries d
      JOIN conversations c ON c.id = d.conversation_id JOIN agents a ON a.id = d.agent_id
      LEFT JOIN messages m ON m.id = d.message_id WHERE d.state = 'queued' AND c.archived_at IS NULL AND (a.archived_at IS NOT NULL OR d.hold_reason IS NOT 'stopped'
        AND (d.hold_until IS NULL OR d.hold_until <= ? OR d.hold_reason = 'editing') OR ${GUEST_GONE})
      ORDER BY d.sender_kind IN ('person','system') DESC, d.front DESC, d.pos, d.rowid`, now)
  if (!rows.length) return 0
  const disabledLogins = new Set(all<{ login: string }>('SELECT login FROM login_prefs WHERE enabled = 0').map((r) => r.login))
  const autoFallback = o.autoFallback ?? Boolean(kvGet<{ prefs?: { autoFallback?: boolean } }>(db, KV.settings)?.prefs?.autoFallback)
  const busy = new Set(all<{ lane: string }>(`SELECT lane FROM turns WHERE state IN ${ACTIVE}
      UNION SELECT lane FROM deliveries WHERE state = 'starting'`).map((r) => r.lane))
  const editing = (d: Delivery) => d.hold_reason === 'editing' && (d.hold_until ?? 0) > now
  const edited = new Set(rows.filter(editing).map((d) => d.lane))
  // A folder being rewound: nothing starts in it, or around it, until the rewind is over.
  const roots = all<{ root: string }>(`SELECT root FROM rewinds WHERE state IN ${OPEN_REWIND} AND root IS NOT NULL`).map((r) => r.root)
  const allRests = all<Rest>('SELECT * FROM rests')
  const superseded = db.prepare(`SELECT 1 FROM turns t WHERE t.lane = ? AND t.delivery_id <> ?
      AND t.rowid > (SELECT c.rowid FROM deliveries p JOIN turns c ON c.id = p.turn_id WHERE p.id = ?) LIMIT 1`)
  const pinned = db.prepare('SELECT provider, model FROM sessions WHERE id = ?')
  const lastTurn = db.prepare('SELECT provider, model FROM turns WHERE lane = ? ORDER BY rowid DESC LIMIT 1')

  const writes: (() => void)[] = []
  const done = new Set<string>()
  const set = (d: Delivery, change: Partial<Pick<Delivery, 'state' | 'hold_reason' | 'hold_until' | 'reason'>>) =>
    writes.push(() => {
      const next = { ...d, ...change, updated_at: now }
      db.prepare('UPDATE deliveries SET state = ?, hold_reason = ?, hold_until = ?, reason = ?, updated_at = ? WHERE id = ?')
        .run(next.state, next.hold_reason, next.hold_until, next.reason, now, d.id)
      emit(w, conv(d.conversation_id), 'delivery.changed', { delivery: queueView(next, w.db) })
    })
  const hold = (d: Delivery, reason: HoldReason, until: number | null) => {
    if (d.hold_reason !== reason || d.hold_until !== until) set(d, { hold_reason: reason, hold_until: until })
  }
  const end = (d: Delivery, state: DeliveryState, reason: DeliveryReason | null, n?: Notice) => {
    set(d, { state, reason, hold_reason: null, hold_until: null })
    if (n) writes.push(() => notice(w, d.conversation_id, n))
  }

  let started = 0
  for (const d of rows) {
    if (done.has(d.id)) continue
    if (d.a_archived !== null) { // came back to the queue after its AI was archived, or an older version left it there
      end(d, 'cancelled', d.kept ? 'closed' : null)
      if (!d.kept) writes.push(() => o.failed?.(d))
      continue
    }
    if (d.kind === 'continue' && d.parent_id && superseded.get(d.lane, d.id, d.parent_id)) {
      end(d, 'cancelled', 'superseded')
      continue
    }
    if (d.gone) { // back in the queue, or passed on, after the guest who asked for it was out (endPerson in shares.ts)
      set(d, { state: 'cancelled', hold_reason: null, hold_until: null })
      continue
    }
    if (editing(d)) continue // its own hold says why
    if (busy.has(d.lane) || (roots.length && roots.some((r) => overlaps(d.cwd, r)))) { hold(d, 'lane_busy', null); continue }
    if (edited.has(d.lane)) continue
    const stepTarget = parseDeliveryTarget(d.target)
    const explicitStep = Boolean(stepTarget && stepTarget.source !== 'team')
    const primary = resolveTarget({
      agent: { provider: d.a_provider, model: d.a_model, accountId: d.a_account_id },
      conversation: d.agent_id === d.c_agent_id
        ? { provider: d.c_provider, model: d.c_model, accountId: d.c_account_id }
        : null,
      step: stepTarget,
    })
    if (!primary.provider) { hold(d, 'no_ai', null); continue }
    const primaryTarget: Target = { provider: primary.provider, model: primary.model, accountId: primary.accountId }
    const primaryEnabled = Boolean(d.peer_person_id) || (primary.accountId
      ? !disabledLogins.has(primary.accountId)
      : !disabledLogins.has(`default:${primary.provider}`))
    const allowFallbacks = (autoFallback || !primaryEnabled) && !explicitStep && !d.peer_person_id
    const rests = d.peer_person_id ? [] : allRests // a guest's AI has its own login: the owner's limits are not its limits
    const own: Target[] = allowFallbacks
      ? [primaryTarget, ...(JSON.parse(d.fallbacks) as Target[])]
      : [primaryTarget]
    const rawCands = allowFallbacks && o.fallback && !own.some((c) => targetKey(c) === targetKey(o.fallback!))
      ? [...own, o.fallback]
      : own
    const cands = rawCands.filter((c, i) => (i === 0 ? primaryEnabled : !disabledLogins.has(`default:${c.provider}`)))
    const pinRaw = d.pin_session ? (pinned.get(d.pin_session) as Target | undefined) : undefined
    const pin = pinRaw ? { ...pinRaw, accountId: pinRaw.provider === primary.provider ? primary.accountId : null } : undefined
    const pinEnabled = !pin || (pin.provider === primary.provider ? primaryEnabled : !disabledLogins.has(`default:${pin.provider}`))
    const pick = pin ? (!pinEnabled ? null : restUntil(pin, rests, now) ? { wait: restUntil(pin, rests, now) } : { target: pin }) // a continuation respects rests
      : pickTarget(cands, JSON.parse(d.tried) as string[], rests, now)
    if (!pick) {
      end(d, 'failed', 'exhausted', { code: 'exhausted' })
      writes.push(() => o.failed?.(d))
      continue
    }
    if ('wait' in pick) { hold(d, 'rest', pick.wait); continue }

    // Waiting person messages in the same lane go together: one call instead of N, never mixing plan turns. rows are in
    // the order the tray shows (front, then pos), and the request keeps it. A memo request goes alone: its answer is a note.
    const batch = d.kind === 'message' && d.sender_kind === 'person' && d.mode === 'queue' && !d.memo
      ? rows.filter((x) => x.lane === d.lane && x.kind === 'message' && x.sender_kind === 'person' && x.mode === 'queue'
        && x.tried === d.tried && x.attempt === d.attempt && x.plan === d.plan && !x.memo && !x.gone && !editing(x) && !done.has(x.id))
      : [d]
    for (const x of batch) {
      done.add(x.id)
      set(x, { state: 'starting', hold_reason: null, hold_until: null })
    }
    const target = pick.target
    // Back on the primary after the lane ran on a fallback.
    const last = lastTurn.get(d.lane) as Target | undefined
    if (!pin && last && targetKey(target) === targetKey(cands[0]!) && cands.slice(1).some((c) => targetKey(c) === targetKey(last)))
      writes.push(() => notice(w, d.conversation_id, { code: 'back', params: { provider: target.provider, model: target.model ?? '' } }))
    const payload = { deliveryIds: batch.map((x) => x.id), provider: target.provider, ...(target.model ? { model: target.model } : {}),
      ...(d.pin_session ? { pinSession: d.pin_session } : {}) }
    writes.push(() => void db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, ?, ?)`)
      .run(d.lane, JSON.stringify(payload), now, now))
    busy.add(d.lane)
    started++
  }
  if (!writes.length) return 0
  tx(db, () => writes.forEach((w) => w()))
  failpoint('pump.after_commit')
  return started
}
