// Invariants checked after every step of every engine test. Each finding is one readable line; [] = healthy.
// Not valid right after close()/abandon(): turns stay active on purpose until the next boot recovers them.
import type { Db } from './db.js'
import { MS } from './model.js'
import { ACTIVE } from './rows.js'

export function checkInvariants(db: Db, live: { has(sessionRowId: string): boolean }): string[] {
  const out: string[] = []
  const rows = (sql: string) => db.prepare(sql).all() as Record<string, any>[]
  const add = (code: string, sql: string, fmt: (r: Record<string, any>) => string) => {
    for (const r of rows(sql)) out.push(`${code} ${fmt(r)}`)
  }

  // I1 every starting/running delivery has an owner.
  add('I1', `SELECT d.id, d.state FROM deliveries d WHERE d.state = 'starting'
      AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = d.turn_id AND t.state IN ${ACTIVE})
      AND NOT EXISTS (SELECT 1 FROM effects e WHERE e.state IN ('pending','running') AND e.kind IN ('startTurn','steer')
        AND (json_extract(e.payload,'$.deliveryId') = d.id
             OR EXISTS (SELECT 1 FROM json_each(e.payload,'$.deliveryIds') j WHERE j.value = d.id)))`,
    (r) => `delivery ${r.id} starting without an effect or active turn`)
  for (const r of rows(`SELECT d.id, t.session_id, t.state FROM deliveries d LEFT JOIN turns t ON t.id = d.turn_id WHERE d.state = 'running'`))
    if (!r.state || !['running', 'stopping', 'starting'].includes(r.state) || !live.has(r.session_id))
      out.push(`I1 delivery ${r.id} running without an active turn in a live session`)

  // I2 queued deliveries belong to a live conversation and agent; a rest hold has a wake-up time.
  add('I2', `SELECT d.id FROM deliveries d JOIN conversations c ON c.id = d.conversation_id JOIN agents a ON a.id = d.agent_id
      WHERE d.state = 'queued' AND (c.archived_at IS NOT NULL OR a.archived_at IS NOT NULL)`, (r) => `delivery ${r.id} queued in an archived conversation or agent`)
  add('I2', `SELECT id FROM deliveries WHERE state = 'queued' AND hold_reason = 'rest' AND hold_until IS NULL`,
    (r) => `delivery ${r.id} resting without hold_until`)
  // ponytail: "runnable now" is pump()'s job and is covered by the scheduler tests.

  // I3 at most one active turn per lane.
  add('I3', `SELECT lane, count(*) n FROM turns WHERE state IN ${ACTIVE} GROUP BY lane HAVING n > 1`, (r) => `lane ${r.lane} has ${r.n} active turns`)

  // I4 a final turn has no pending attention, and its deliveries are final or back in the queue
  // (except a native steer whose write is still in flight: its effect decides it).
  add('I4', `SELECT q.id, q.turn_id FROM attention q JOIN turns t ON t.id = q.turn_id WHERE q.state = 'pending' AND t.state NOT IN ${ACTIVE}
      AND q.provider_request_id NOT LIKE 'pass:%'`, // a bot this turn's reply calls: the person says whether it may run
    (r) => `attention ${r.id} pending on final turn ${r.turn_id}`)
  add('I4', `SELECT d.id, d.state, d.turn_id FROM deliveries d JOIN turns t ON t.id = d.turn_id
      WHERE t.state NOT IN ${ACTIVE} AND d.state IN ('starting','running') AND NOT (d.state = 'starting'
        AND EXISTS (SELECT 1 FROM effects e WHERE e.dedupe_key = 'steer:' || d.id AND e.state IN ('pending','running')))`, (r) => `delivery ${r.id} ${r.state} on final turn ${r.turn_id}`)

  // I5 every send has its turn; an acked turn sent something (unless it failed and its deliveries went back to the queue).
  add('I5', `SELECT s.delivery_id, s.turn_id FROM sends s LEFT JOIN turns t ON t.id = s.turn_id WHERE t.id IS NULL`,
    (r) => `send ${r.delivery_id} without turn ${r.turn_id}`)
  add('I5', `SELECT id FROM turns t WHERE acked_at IS NOT NULL AND state <> 'failed' AND NOT EXISTS (SELECT 1 FROM sends s WHERE s.turn_id = t.id)`,
    (r) => `turn ${r.id} acked without sends`)

  // I6 no running turn or running effect without a live session.
  for (const r of rows(`SELECT id, session_id FROM turns WHERE state IN ('running','stopping')`))
    if (!live.has(r.session_id)) out.push(`I6 turn ${r.id} running without live session ${r.session_id}`)
  for (const r of rows(`SELECT e.id, e.lane, t.session_id FROM effects e LEFT JOIN turns t ON t.lane = e.lane AND t.state IN ${ACTIVE}
      WHERE e.state = 'running'`))
    if (!r.session_id || !live.has(r.session_id)) out.push(`I6 effect ${r.id} running in lane ${r.lane} without a live session`)

  // I7 a streaming message belongs to an active turn.
  add('I7', `SELECT m.id FROM messages m LEFT JOIN turns t ON t.id = m.turn_id WHERE m.status = 'streaming'
      AND (t.id IS NULL OR t.state NOT IN ${ACTIVE})`, (r) => `message ${r.id} streaming outside an active turn`)

  // I9 E3 queue, restore points and rewinds.
  add('I9', `SELECT id FROM deliveries WHERE state = 'queued' AND hold_reason = 'editing' AND hold_until IS NULL`,
    (r) => `delivery ${r.id} editing without hold_until`)
  add('I9', `SELECT d.id, e.id e FROM deliveries d JOIN turns t ON t.id = d.turn_id JOIN deliveries e ON e.lane = d.lane
      WHERE d.state IN ('starting','running') AND NOT (d.mode = 'steer' AND t.delivery_id <> d.id) AND e.state = 'queued' AND e.hold_reason = 'editing'
        AND e.pos < d.pos AND t.created_at < e.hold_until AND t.created_at >= e.hold_until - ${MS.editHold}`,
    (r) => `delivery ${r.id} started while ${r.e}, ahead of it, was being edited`)
  add('I9', `SELECT conversation_id, count(*) n FROM rewinds WHERE state IN ('checking','restoring','undoing') GROUP BY conversation_id
      HAVING n > 1`, (r) => `conversation ${r.conversation_id} has ${r.n} open rewinds`)
  add('I9', `SELECT turn_id FROM checkpoints WHERE state = 'ok' AND before IS NULL`, (r) => `checkpoint ${r.turn_id} ok without before`)

  // I8 every event a command wrote has that command's receipt.
  add('I8', `SELECT seq, json_extract(data,'$.commandId') c FROM events WHERE json_extract(data,'$.commandId') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.command_id = json_extract(events.data,'$.commandId'))`,
    (r) => `event ${r.seq} names command ${r.c} without a receipt`)
  return out
}
