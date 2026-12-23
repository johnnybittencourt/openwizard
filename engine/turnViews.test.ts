import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { openDb } from './db.js'
import { queueView, turnView } from './rows.js'
import { summaries } from './store.js'
import type { Delivery, Turn } from './model.js'

describe('turn and queue views carry per-turn provider, model, and agentId', () => {
  it('summaries(), turnView(), and queueView() include provider, model, and agentId', () => {
    const db = openDb(':memory:')
    const now = 1_700_000_000_000
    const run = (sql: string, ...p: (string | number | null)[]) => db.prepare(sql).run(...p)

    run(`INSERT INTO agents (id, name, provider, model, created_at) VALUES ('a1', 'Claude', 'claude', 'sonnet', ?)`, now)
    run(`INSERT INTO agents (id, name, provider, model, created_at) VALUES ('a2', 'Codex', 'codex', 'gpt-5.4', ?)`, now)
    run(`INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES ('c1', 'a2', '/tmp', ?)`, now)
    run(`INSERT INTO sessions (id, conversation_id, agent_id, provider, model, system_prompt, instructions_seen, created_at)
      VALUES ('s1', 'c1', 'a1', 'claude', 'sonnet', '', '', ?)`, now)
    run(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m1', 'c1', 'person', 'hi', ?)`, now)
    run(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, turn_id, created_at, updated_at)
      VALUES ('d1', 'm1', 'c1', 'a1', 'c1:a1', 'person', 'd1', 'done', 't1', ?, ?)`, now, now)
    run(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, model, kind, level, state, created_at, ended_at)
      VALUES ('t1', 'd1', 'c1:a1', 'a1', 'c1', 's1', 'claude', 'sonnet', 'normal', 'ask', 'completed', ?, ?)`, now, now + 500)
    run(`INSERT INTO sends (delivery_id, session_id, turn_id, at) VALUES ('d1', 's1', 't1', ?)`, now)
    run(`INSERT INTO messages (id, conversation_id, author, agent_id, turn_id, text, created_at) VALUES ('m2', 'c1', 'agent', 'a1', 't1', 'hello', ?)`, now + 500)

    const sums = summaries(db, ['t1'])
    assert.equal(sums.length, 1)
    assert.equal(sums[0]!.provider, 'claude')
    assert.equal(sums[0]!.model, 'sonnet')
    assert.equal(sums[0]!.agentId, 'a1')

    const tRow = db.prepare('SELECT * FROM turns WHERE id = ?').get('t1') as Turn
    const tv = turnView(tRow, now + 500)
    assert.equal(tv.provider, 'claude')
    assert.equal(tv.model, 'sonnet')
    assert.equal(tv.agentId, 'a1')

    const dRow = db.prepare('SELECT * FROM deliveries WHERE id = ?').get('d1') as Delivery
    const qv = queueView(dRow, db)
    assert.equal(qv.agentId, 'a1')

    db.close()
  })
})
