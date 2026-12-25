import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fixedClock } from './clock.js'
import { appendEvent, decodeEvent, onCommit, openDb, readEvents, SCHEMA_VERSION, trimDeltas, tx } from './db.js'
import { armFailpoint, Crash, EVENT_TYPES, failpoint } from './model.js'
import { estimate } from './usage.js'

const DROP_GRANTED = 'DROP INDEX messages_last; DROP INDEX turns_ended; ALTER TABLE share_requests DROP COLUMN mentions; DROP INDEX attention_granted; ALTER TABLE attention DROP COLUMN granted;'
/** Undoes the last migrations: a test that goes back to an older version starts here. */
const DROP_CONV_INDEXES = DROP_GRANTED + ['turns_conv', 'deliveries_conv', 'attention_conv', 'tool_calls_recent', 'messages_do_chat'].map((x) => ` DROP INDEX ${x};`).join('')
const version = (db: DatabaseSync): number => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version

test('fresh :memory: db migrates', () => {
  const db = openDb(':memory:')
  assert.equal(version(db), SCHEMA_VERSION)
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1)
  db.close()
})

test('file db: reopen keeps data, newer schema refused', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'engine.db')
  let db = openDb(file)
  assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal')
  db.prepare('INSERT INTO kv VALUES (?, ?)').run('a', '1')
  db.close()
  db = openDb(file)
  assert.equal(version(db), SCHEMA_VERSION)
  assert.deepEqual({ ...db.prepare('SELECT value FROM kv WHERE key = ?').get('a') }, { value: '1' })
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
  db.close()
  assert.throws(() => openDb(file), /newer than this app knows/)
})

test('the newest date of a chat comes from an index, never from its texts', () => {
  const db = openDb(':memory:')
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT max(created_at) FROM messages m WHERE m.conversation_id = 'c' AND m.kind = 'text' AND m.deleted_batch IS NULL`).all()
  assert.match(JSON.stringify(plan), /USING INDEX messages_last/)
  db.close()
})

test('opening says when it is going to take long: an older schema or the one-time clean-up, not a new or a current database', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'engine.db')
  const opening = () => {
    let slow = 0
    const db = openDb(file, () => slow++)
    return { db, slow }
  }
  const first = opening()
  assert.equal(first.slow, 0, 'new')
  first.db.close()
  const same = opening()
  assert.equal(same.slow, 0, 'current')
  same.db.exec(`DELETE FROM kv WHERE key = 'typed.hidden'`)
  same.db.close()
  const typed = opening()
  assert.ok(typed.slow > 0, 'clean-up of a current database')
  typed.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`)
  typed.db.close()
  const old = opening()
  assert.ok(old.slow > 0, 'older schema')
  old.db.close()
})

test('tx commits, rolls back on throw, refuses nesting', () => {
  const db = openDb(':memory:')
  tx(db, () => db.prepare('INSERT INTO kv VALUES (?, ?)').run('ok', '1'))
  assert.throws(() =>
    tx(db, () => {
      db.prepare('INSERT INTO kv VALUES (?, ?)').run('gone', '1')
      throw new Error('boom')
    }),
  )
  assert.throws(() => tx(db, () => tx(db, () => 0)), /nested/)
  assert.equal(db.isTransaction, false)
  assert.deepEqual(db.prepare('SELECT key FROM kv ORDER BY key').all().map((r) => r.key), ['ok', 'typed.hidden'])
  db.close()
})

test('events roundtrip with a fixed clock; data must be JSON', () => {
  const db = openDb(':memory:')
  const clock = fixedClock(1000)
  assert.equal(appendEvent(db, clock, { stream: 'chat:1', type: 'created', data: { title: 'oi' } }), 1)
  clock.advance(5)
  appendEvent(db, clock, { stream: 'chat:2', type: 'created', data: null })
  clock.advance(5)
  appendEvent(db, clock, { stream: 'chat:1', type: 'renamed', data: { title: 'olá' } })
  assert.deepEqual(readEvents(db, { stream: 'chat:1' }), [
    { seq: 1, stream: 'chat:1', type: 'created', at: 1000, data: { title: 'oi' } },
    { seq: 3, stream: 'chat:1', type: 'renamed', at: 1010, data: { title: 'olá' } },
  ])
  assert.deepEqual(readEvents(db, { afterSeq: 1, limit: 1 }).map((e) => e.seq), [2])
  assert.equal(readEvents(db).length, 3)
  assert.throws(() => db.prepare("INSERT INTO events (stream, type, at, data) VALUES ('s', 't', 0, 'not json')").run(), /CHECK/)
  db.close()
})

test('a second process opening during a migration waits and does not migrate again', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'engine.db')
  // Another opener mid-migration: holds the write lock with the schema created but not committed.
  const other = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1])
    db.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; CREATE TABLE events (seq INTEGER); PRAGMA user_version = ${SCHEMA_VERSION}')
    console.log('held')
    setTimeout(() => db.exec('COMMIT'), 500)`, file])
  await new Promise((ok) => other.stdout.once('data', ok))
  const db = openDb(file)
  assert.equal(version(db), SCHEMA_VERSION)
  db.close()
  await new Promise((ok) => other.once('exit', ok))
})

test('migration 2: a v1 db keeps its events; E1 tables, triggers and FULL sync are in place', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  const file = path.join(dir, 'engine.db')
  // A v1 (E0) database with one event.
  const v1 = new DatabaseSync(file)
  v1.exec(`CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data))); CREATE INDEX events_stream ON events (stream, seq);
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO events (stream, type, at, data) VALUES ('s', 'old', 1, '{}');
    PRAGMA user_version = 1;`)
  v1.close()
  const db = openDb(file)
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  assert.equal(version(db), SCHEMA_VERSION)
  assert.equal((db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous, 2)
  assert.equal(readEvents(db)[0]?.type, 'old')
  assert.throws(() => db.exec('UPDATE events SET type = 1'), /events_append_only/)
  assert.throws(() => db.exec('DELETE FROM events'), /events_append_only/)
  db.exec(`INSERT INTO events (stream, type, at, data) VALUES ('s', 'message.delta', 1, '{}')`)
  db.exec(`DELETE FROM events WHERE type = 'message.delta'`) // the one kind that may go: its text is in the message
  assert.deepEqual(readEvents(db).map((e) => e.type), ['old'])

  db.exec(`INSERT INTO receipts VALUES ('c1', 'message.send', 'h', '{}', 0);
    INSERT INTO agents (id, name, provider, created_at) VALUES ('a1', 'A', 'claude', 0);
    INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES ('c1', 'a1', '/x', 0);
    INSERT INTO messages (id, conversation_id, author, created_at) VALUES ('m1', 'c1', 'person', 0);
    INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, created_at, updated_at)
      VALUES ('d1', 'm1', 'c1', 'a1', 'c1:a1', 'person', 'd1', 0, 0);
    INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at)
      VALUES ('s1', 'c1', 'a1', 'claude', '', '', 0);
    INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
      VALUES ('t1', 'd1', 'c1:a1', 'a1', 'c1', 's1', 'claude', 'normal', 'ask', 'starting', 0);
    INSERT INTO sends VALUES ('d1', 's1', 't1', 0);
    INSERT INTO effects (kind, lane, payload, state, created_at, updated_at) VALUES ('startTurn', 'c1:a1', '{}', 'running', 0, 0);`)
  assert.throws(() => db.exec(`UPDATE receipts SET at = 1`), /receipt_immutable/)
  assert.throws(() => db.exec(`INSERT INTO sends VALUES ('d1', 's1', 't1', 1)`), /PRIMARY KEY|UNIQUE/)
  assert.throws(() => db.exec(`UPDATE effects SET state = 'pending'`), /effect_runs_once/)
  assert.doesNotThrow(() => db.exec(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
    VALUES ('t2', 'd1', 'c1:other', 'a1', 'c1', 's1', 'claude', 'normal', 'ask', 'starting', 0)`))
  db.exec(`UPDATE turns SET state = 'interrupted', ended_at = 1 WHERE id = 't1'`)
  assert.throws(() => db.exec(`UPDATE turns SET state = 'running', ended_at = NULL WHERE id = 't1'`), /turn_final/)
  db.exec(`INSERT INTO attention (id, turn_id, conversation_id, kind, provider_request_id, summary, level, state, decision, expires_at, created_at, closed_at)
    VALUES ('q1', 't1', 'c1', 'approval', 'req-a', 's', 'ask', 'expired', 'deny', 10, 0, 11)`)
  assert.throws(() => db.exec(`UPDATE attention SET state = 'answered', decision = 'allow' WHERE id = 'q1'`), /attention_final/)
})

test('first_turn_id migration: an older retried delivery keeps the earliest turn it headed or was sent in', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  const file = path.join(dir, 'engine.db')
  let db = openDb(file)
  const turn = (id: string, d: string, at: number) => `INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id,
    provider, kind, level, state, failure, created_at, ended_at) VALUES ('${id}', '${d}', 'c1:a1', 'a1', 'c1', 's1', 'claude', 'normal',
    'ask', 'failed', '{}', ${at}, ${at});`
  const del = (id: string, turnId: string | null) => `INSERT INTO messages (id, conversation_id, author, created_at) VALUES ('m${id}', 'c1', 'person', 0);
    INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, turn_id, state, created_at, updated_at)
    VALUES ('${id}', 'm${id}', 'c1', 'a1', 'c1:a1', 'person', '${id}', ${turnId ? `'${turnId}', 'done'` : "NULL, 'queued'"}, 0, 0);`
  db.exec(`INSERT INTO agents (id, name, provider, created_at) VALUES ('a1', 'A', 'claude', 0);
    INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES ('c1', 'a1', '/x', 0);
    INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at) VALUES ('s1', 'c1', 'a1', 'claude', '', '', 0);
    ${del('d1', 't2')} ${del('d2', 't2')} ${del('d3', 't3')} ${del('d4', null)}
    ${turn('t1', 'd1', 1)} ${turn('t2', 'd1', 2)} ${turn('t3', 'd3', 3)}
    INSERT INTO sends VALUES ('d2', 's1', 't1', 1);
    INSERT INTO kv (key, value) VALUES ('import:chat:th1', '"c1"');
    ${DROP_CONV_INDEXES} ALTER TABLE agents ADD COLUMN slots INTEGER NOT NULL DEFAULT 1;
    CREATE TRIGGER turns_slot_limit BEFORE INSERT ON turns WHEN (SELECT count(*) FROM turns WHERE agent_id = NEW.agent_id AND state IN ('starting','running','stopping')) >= (SELECT slots FROM agents WHERE id = NEW.agent_id) BEGIN SELECT RAISE(ABORT,'no_free_slot'); END;
    ALTER TABLE sessions DROP COLUMN bot_hash; ALTER TABLE conversations DROP COLUMN provider;
    DROP TABLE rests;
    CREATE TABLE rests (provider TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL, until INTEGER NOT NULL, strikes INTEGER NOT NULL DEFAULT 1, detail TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, PRIMARY KEY (provider, model));
    ALTER TABLE deliveries DROP COLUMN target; ALTER TABLE conversations DROP COLUMN auto_settle; ALTER TABLE conversations DROP COLUMN settled_at; ALTER TABLE conversations DROP COLUMN imported_at;
    DROP TABLE joined_shares; ALTER TABLE shares DROP COLUMN owner_name;
    ALTER TABLE agents DROP COLUMN peer_person_id; DROP TABLE peer_links; DROP TABLE share_audit; DROP TABLE share_requests; DROP TABLE share_people; DROP TABLE share_invites; DROP TABLE shares;
    DROP TABLE helper_usage; ALTER TABLE projects DROP COLUMN team; ALTER TABLE conversations DROP COLUMN account_id; DROP TABLE provider_models; DROP TABLE login_prefs; DROP INDEX conversations_title_pending; ALTER TABLE conversations DROP COLUMN title_pending; ALTER TABLE conversations DROP COLUMN snoozed_at; ALTER TABLE conversations DROP COLUMN snoozed_until; ALTER TABLE conversations DROP COLUMN model; ALTER TABLE conversations DROP COLUMN deleted_at; ALTER TABLE conversations DROP COLUMN pinned_at; ALTER TABLE messages DROP COLUMN author_device_id; DROP TABLE pairing_codes; DROP TABLE devices; DROP TABLE pr_viewed; DROP TABLE pr_review_guides; DROP TABLE conv_prs; ALTER TABLE conversations DROP COLUMN channel; ALTER TABLE agents DROP COLUMN persona; ALTER TABLE agents DROP COLUMN account_id; DROP TABLE accounts; DROP TABLE routine_runs; DROP TABLE routines; ALTER TABLE deliveries DROP COLUMN first_turn_id; PRAGMA user_version = ${SCHEMA_VERSION - 35};`) // back before it and the later ones
  db.close()
  db = openDb(file)
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  assert.deepEqual(db.prepare('SELECT id, first_turn_id FROM deliveries ORDER BY id').all().map((r) => ({ ...r })), [
    { id: 'd1', first_turn_id: 't1' }, { id: 'd2', first_turn_id: 't1' }, { id: 'd3', first_turn_id: 't3' }, { id: 'd4', first_turn_id: null }])
  assert.equal((db.prepare("SELECT author_device_id FROM messages WHERE id = 'md1'").get() as { author_device_id: string | null }).author_device_id, null)
  assert.deepEqual({ ...(db.prepare("SELECT pinned_at, deleted_at FROM conversations WHERE id = 'c1'").get() as { pinned_at: number | null; deleted_at: number | null }) }, { pinned_at: null, deleted_at: null })
  const imp = db.prepare("SELECT imported_at, settled_at FROM conversations WHERE id = 'c1'").get() as { imported_at: number | null; settled_at: number | null }
  assert.ok(imp.imported_at !== null && imp.imported_at > 1_600_000_000_000, 'a chat imported before the column counts as imported now')
  assert.equal(imp.settled_at, null)
  db.exec(`INSERT INTO projects (id, name, folder, created_at) VALUES ('p1', 'Site', '/tmp/site', 0)`)
  assert.equal((db.prepare("SELECT team FROM projects WHERE id = 'p1'").get() as { team: string | null }).team, null)
  assert.throws(() => db.exec(`UPDATE projects SET team = 'not-json' WHERE id = 'p1'`), /CHECK/)
  db.exec(`INSERT INTO helper_usage (kind, provider, model, input, output, at) VALUES ('title', 'claude', 'haiku', 120, 12, 1000)`)
  assert.equal((db.prepare('SELECT count(*) n FROM helper_usage').get() as { n: number }).n, 1)
  // Sharing: shares with checked kinds and JSON scopes, unique peer tokens, the guest AI column on agents.
  db.exec(`INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('sh1', 'project', 'p1', '["view"]', 0)`)
  assert.throws(() => db.exec(`INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('sh2', 'folder', 'p1', '[]', 0)`), /CHECK/)
  assert.throws(() => db.exec(`INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('sh3', 'project', 'p1', 'x', 0)`), /CHECK/)
  db.exec(`INSERT INTO share_people (id, share_id, name, peer_hash, joined_at) VALUES ('pp1', 'sh1', 'Maria', 'h', 0)`)
  assert.throws(() => db.exec(`INSERT INTO share_people (id, share_id, name, peer_hash, joined_at) VALUES ('pp2', 'sh1', 'Rui', 'h', 0)`), /UNIQUE/)
  assert.equal((db.prepare("SELECT peer_person_id FROM agents WHERE id = 'a1'").get() as { peer_person_id: string | null }).peer_person_id, null)
  // Joining from the app: the owner's name on shares (empty before), one row per joined share and host.
  assert.equal((db.prepare("SELECT owner_name FROM shares WHERE id = 'sh1'").get() as { owner_name: string }).owner_name, '')
  const joined = `INSERT INTO joined_shares (id, base, share_id, person_id, kind, title, scopes, owner_name, person_name, session, created_at)
    VALUES (?, 'http://h', 'sh1', 'pp1', 'project', 'Site', '["view"]', 'João', 'Maria', 's', 0)`
  db.prepare(joined).run('j1')
  assert.throws(() => db.prepare(joined).run('j2'), /UNIQUE/)
})

test('per-project sharing migration: whole-app member grants and conversation shares become nothing; project guests stay', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  const file = path.join(dir, 'engine.db')
  let db = openDb(file)
  const dev = (id: string, role: string) => `INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('${id}', '${id}', '${role}', 'h-${id}', 0, 0);`
  db.exec(`${dev('own', 'owner')} ${dev('member', 'member')} ${dev('guestP', 'member')} ${dev('guestC', 'member')}
    INSERT INTO pairing_codes (code_hash, role, expires_at) VALUES ('cm', 'member', 9e15), ('co', 'owner', 9e15);
    INSERT INTO agents (id, name, provider, created_at, peer_person_id) VALUES ('peerC', 'B', 'claude', 0, 'pc');
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('sp', 'project', 'p1', '["view"]', 0), ('sc', 'conversation', 'c1', '["view"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, peer_hash, joined_at) VALUES ('pp', 'sp', 'Maria', 'guestP', NULL, 0), ('pc', 'sc', 'Rui', 'guestC', 'ph', 0);
    INSERT INTO share_invites (code_hash, share_id, created_at, expires_at) VALUES ('ic', 'sc', 0, 9e15), ('ip', 'sp', 0, 9e15);
    ${DROP_CONV_INDEXES} ALTER TABLE agents ADD COLUMN slots INTEGER NOT NULL DEFAULT 1;
    CREATE TRIGGER turns_slot_limit BEFORE INSERT ON turns WHEN (SELECT count(*) FROM turns WHERE agent_id = NEW.agent_id AND state IN ('starting','running','stopping')) >= (SELECT slots FROM agents WHERE id = NEW.agent_id) BEGIN SELECT RAISE(ABORT,'no_free_slot'); END;
    ALTER TABLE sessions DROP COLUMN bot_hash; ALTER TABLE conversations DROP COLUMN provider;
    DROP TABLE rests;
    CREATE TABLE rests (provider TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL, until INTEGER NOT NULL, strikes INTEGER NOT NULL DEFAULT 1, detail TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, PRIMARY KEY (provider, model));
    ALTER TABLE deliveries DROP COLUMN target;
    ALTER TABLE conversations DROP COLUMN auto_settle;
    PRAGMA user_version = ${SCHEMA_VERSION - 14};`)
  db.close()
  db = openDb(file)
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  const revoked = (sql: string) => db.prepare(sql).all().map((r) => String(Object.values(r)[0]))
  assert.deepEqual(revoked('SELECT id FROM devices WHERE revoked_at IS NOT NULL ORDER BY id'), ['guestC', 'member'])
  assert.deepEqual(revoked('SELECT code_hash FROM pairing_codes'), ['co'], 'an unused whole-app link is gone')
  assert.deepEqual(revoked('SELECT id FROM shares WHERE revoked_at IS NOT NULL'), ['sc'])
  assert.deepEqual(revoked('SELECT id FROM share_people WHERE revoked_at IS NOT NULL'), ['pc'])
  assert.equal((db.prepare("SELECT peer_hash FROM share_people WHERE id = 'pc'").get() as { peer_hash: string | null }).peer_hash, null)
  assert.deepEqual(revoked('SELECT code_hash FROM share_invites WHERE used_at IS NOT NULL'), ['ic'])
  assert.notEqual((db.prepare("SELECT archived_at FROM agents WHERE id = 'peerC'").get() as { archived_at: number | null }).archived_at, null)
})

test('rests per-account migration: keeps existing rows as default login and allows independent rests per account', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  const file = path.join(dir, 'engine.db')
  let db = openDb(file)
  db.exec(`${DROP_CONV_INDEXES} ALTER TABLE agents ADD COLUMN slots INTEGER NOT NULL DEFAULT 1;
    CREATE TRIGGER turns_slot_limit BEFORE INSERT ON turns WHEN (SELECT count(*) FROM turns WHERE agent_id = NEW.agent_id AND state IN ('starting','running','stopping')) >= (SELECT slots FROM agents WHERE id = NEW.agent_id) BEGIN SELECT RAISE(ABORT,'no_free_slot'); END;
    ALTER TABLE sessions DROP COLUMN bot_hash; ALTER TABLE conversations DROP COLUMN provider;
    DROP TABLE rests;
    CREATE TABLE rests (provider TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL, until INTEGER NOT NULL,
      strikes INTEGER NOT NULL DEFAULT 1, detail TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, PRIMARY KEY (provider, model));
    INSERT INTO rests (provider, model, reason, until, strikes, detail, at) VALUES ('codex', '', 'limit', 999999, 2, 'cap', 100);
    PRAGMA user_version = ${SCHEMA_VERSION - 11};`)
  db.close()
  db = openDb(file)
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  assert.deepEqual(
    db.prepare('SELECT provider, account_id, model, reason, until, strikes, detail, at FROM rests').all().map((r) => ({ ...r })),
    [{ provider: 'codex', account_id: '', model: '', reason: 'limit', until: 999999, strikes: 2, detail: 'cap', at: 100 }],
  )
  db.prepare(`INSERT INTO rests (provider, account_id, model, reason, until, at) VALUES ('codex', 'acc-2', '', 'limit', 888888, 200)`).run()
  assert.equal((db.prepare('SELECT count(*) n FROM rests').get() as { n: number }).n, 2)
})

test('repair on open: a built-in agent moved to another AI is its own AI again; bots untouched', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  const file = path.join(dir, 'engine.db')
  let db = openDb(file)
  db.exec(`INSERT INTO agents (id, name, provider, model, created_at) VALUES ('codex', 'Codex', 'claude', 'sonnet', 1), ('claude', 'Claude', 'claude', 'sonnet', 1);
    INSERT INTO agents (id, name, provider, model, persona, created_at) VALUES ('bot-x', 'Atlas', 'claude', 'sonnet', '{}', 1);`)
  db.close()
  db = openDb(file)
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  assert.deepEqual(db.prepare('SELECT id, provider, model FROM agents ORDER BY id').all().map((r) => ({ ...r })), [
    { id: 'bot-x', provider: 'claude', model: 'sonnet' },
    { id: 'claude', provider: 'claude', model: 'sonnet' },
    { id: 'codex', provider: 'codex', model: null },
  ])
})

test('reopening keeps a chat with its own AI when a bot called by @ gave the first answer', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  const file = path.join(dir, 'engine.db')
  let db = openDb(file)
  db.exec(`PRAGMA foreign_keys = OFF;
    INSERT INTO agents (id, name, provider, persona, created_at) VALUES ('claude', 'Claude', 'claude', NULL, 1), ('bot-x', 'Atlas', 'claude', '{}', 1);
    INSERT INTO conversations (id, title, agent_id, model, provider, cwd, created_at) VALUES ('c1', 'Chat', 'claude', 'opus', 'claude', '/w', 1);
    INSERT INTO messages (id, conversation_id, n, author, agent_id, turn_id, text, created_at) VALUES ('m1', 'c1', 1, 'person', NULL, NULL, '@Atlas oi', 1), ('m2', 'c1', 2, 'agent', 'bot-x', 't1', 'Oi', 2)`)
  db.close()
  db = openDb(file)
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  assert.deepEqual({ ...db.prepare('SELECT agent_id, model, provider FROM conversations').get() }, { agent_id: 'claude', model: 'opus', provider: 'claude' })
})

test('what agents typed into pages before 1.1.1 leaves the file, once; everything else stays', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  const file = path.join(dir, 'engine.db')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let db = openDb(file)
  db.exec('PRAGMA foreign_keys = OFF')
  const call = db.prepare(`INSERT INTO tool_calls (turn_id, id, name, kind, verb, state, text_at, started_at, input, output) VALUES ('t1', ?, ?, 'mcp', 'mcp', 'ok', 0, 1, ?, ?)`)
  call.run('u1', 'mcp__openwizard__browser_fill', JSON.stringify({ fields: [{ ref: 'e1', value: 'S3GREDO' }] }), 'values S3GREDO')
  call.run('u2', 'openwizard/browser_type', '{"ref":"e1","text":"S3GREDO cut', null)
  call.run('u3', 'execute', JSON.stringify({ ServerName: 'openwizard', ToolName: 'browser_type', Arguments: { ref: 'e1', text: 'S3GREDO' } }), null)
  call.run('u4', 'Bash', JSON.stringify({ command: 'grep browser_type' }), 'kept')
  call.run('u5', 'browser_type(ref: e1, text: S3GREDO)', null, null)
  call.run('u6', 'mcp__openwizard__browser_read', '{}', '- [e1] input (value="S3GREDO")')
  call.run('u7', 'preview_act', JSON.stringify({ action: 'type', text: 'S3GREDO' }), 'S3GREDO')
  db.prepare(`INSERT INTO events (stream, type, at, data) VALUES ('conv:c1', 'tool.changed', 1, ?)`).run(JSON.stringify({ tool: { name: 'browser_type(text: S3GREDO)', summary: 'S3GREDO' }, view: { name: 'browser_type(text: S3GREDO)' } }))
  const detail = { tool: 'browser_type', input: { ref: 'e1', text: 'S3GREDO' }, site: 'https://a.example' }
  db.prepare(`INSERT INTO attention (id, turn_id, conversation_id, kind, provider_request_id, summary, options, detail, level, state, closed_at, expires_at, created_at)
    VALUES ('a1', 't1', 'c1', 'approval', 'p1', 'browser_type e1', '[]', ?, 'ask', 'expired', 2, 2, 1)`).run(JSON.stringify(detail))
  db.prepare(`INSERT INTO events (stream, type, at, data) VALUES ('conv:c1', 'attention.changed', 1, ?)`).run(JSON.stringify({ attention: { id: 'a1', summary: 'browser_type e1', detail } }))
  db.exec(`DELETE FROM kv WHERE key = 'typed.hidden'`)
  db.close()
  db = openDb(file)
  const kept = db.prepare('SELECT id, name, input, output FROM tool_calls ORDER BY id').all().map((r) => ({ ...r }))
  const shown = JSON.parse((db.prepare('SELECT detail FROM attention').get() as { detail: string }).detail)
  assert.throws(() => db.exec('UPDATE events SET at = 2'), /events_append_only/)
  db.close()
  assert.deepEqual(shown, { ...detail, input: { ref: 'e1', text: '••••' } })
  assert.deepEqual([kept[4]!.name, kept[5]!.output], ['browser_type', '- [e1] input (value="••••")'])
  assert.deepEqual([kept[1], kept[3]].map(({ name: _, ...r }: any) => r), [{ id: 'u2', input: null, output: null }, { id: 'u4', input: '{"command":"grep browser_type"}', output: 'kept' }])
  for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f)).includes('S3GREDO'), f)
})

test('tx: onCommit runs after COMMIT only; a fired failpoint makes tx refuse', async () => {
  const db = openDb(':memory:')
  let n = 0
  const off = onCommit(db, () => n++)
  tx(db, () => db.prepare('INSERT INTO kv VALUES (?, ?)').run('a', '1'))
  assert.throws(() => tx(db, () => { throw new Error('boom') }))
  assert.equal(n, 1)
  off()
  tx(db, () => 0)
  assert.equal(n, 1)

  const fired = armFailpoint('recover.mid')
  failpoint('cmd.after_commit') // not armed: no-op
  assert.throws(() => tx(db, () => failpoint('recover.mid')), Crash)
  assert.equal(await fired, 'recover.mid')
  assert.throws(() => tx(db, () => 0), Crash)
  void armFailpoint(undefined)
  assert.equal(tx(db, () => 7), 7)
  db.close()
})

test('decodeEvent: every catalog type decodes; unknown types are skipped, not fatal', () => {
  const db = openDb(':memory:')
  const clock = fixedClock()
  for (const type of EVENT_TYPES) appendEvent(db, clock, { stream: 'engine', type, data: { x: 1 } })
  appendEvent(db, clock, { stream: 'engine', type: 'from.the.future', data: {} })
  const out = readEvents(db).map(decodeEvent)
  assert.deepEqual(out.slice(0, -1).map((e) => e?.type), [...EVENT_TYPES])
  assert.equal(out.at(-1), null)
  db.close()
})

test('imported usage migration: cache tokens leave the input once, estimated cost follows, native rows stay', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-db-'))
  const file = path.join(dir, 'engine.db')
  let db = openDb(file)
  const add = (turnId: string, input: number | null, read: number | null, write: number | null, cost: number | null, basis: string | null, model = 'claude-haiku-5-5') =>
    db.prepare(`INSERT INTO usage (turn_id, provider, model, call_kind, input, output, cache_read, cache_write, cost_usd, cost_basis, price_ref, at)
      VALUES (?, 'claude', ?, 'agent', ?, 10, ?, ?, ?, ?, ?, 0)`).run(turnId, model, input, read, write, cost, basis, basis === 'estimated' ? 'old' : null)
  add('import:pt:est', 1000, 700, 200, 9, 'estimated')
  add('import:pt:rep', 1000, 700, null, 9, 'reported')
  add('import:pt:odd', 100, 700, null, 9, 'reported') // less than its own cache: not a total, nothing to take out
  add('import:pt:none', null, 700, null, null, null)
  add('import:pt:unpriced', 1000, 700, null, 9, 'estimated', 'gone-model') // no price anymore: unknown, not the old cost
  add('6f1d-native', 1000, 700, 200, 9, 'estimated')
  const rows = () => db.prepare('SELECT turn_id id, input, cost_usd cost, cost_basis basis, price_ref ref FROM usage ORDER BY id').all().map((r) => ({ ...r }))
  const est = estimate('claude-haiku-5-5', { input: 100, output: 10, cacheRead: 700, cacheWrite: 200 })!
  const want = [
    { id: '6f1d-native', input: 1000, cost: 9, basis: 'estimated', ref: 'old' },
    { id: 'import:pt:est', input: 100, cost: est.costUsd, basis: 'estimated', ref: est.ref },
    { id: 'import:pt:none', input: null, cost: null, basis: null, ref: null },
    { id: 'import:pt:odd', input: 100, cost: 9, basis: 'reported', ref: null },
    { id: 'import:pt:rep', input: 300, cost: 9, basis: 'reported', ref: null },
    { id: 'import:pt:unpriced', input: 300, cost: null, basis: null, ref: null },
  ]
  const before = rows()
  db.exec(`${DROP_GRANTED} PRAGMA user_version = ${SCHEMA_VERSION - 6}`)
  db.prepare("INSERT INTO kv (key, value) VALUES ('settings', ?)").run('{"lang":"en","attentionTtlMs":600000}') // the next migration: the old default was saved
  // Interrupted: a failure half way leaves every row as it was, and the next opening does it all.
  db.exec(`CREATE TRIGGER stop_here BEFORE UPDATE ON usage WHEN OLD.turn_id = 'import:pt:rep' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
  db.close()
  assert.throws(() => openDb(file), /stop/)
  db = new DatabaseSync(file)
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  assert.deepEqual(rows(), before)
  db.exec('DROP TRIGGER stop_here')
  for (let i = 0; i < 2; i++) {
    db.close()
    db = openDb(file)
    assert.deepEqual(rows(), want)
  }
})

test('trimDeltas: cut halfway and called again it still removes every old text chunk, and nothing else', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const add = db.prepare('INSERT INTO events (stream, type, at, data) VALUES (?, ?, 0, ?)')
  tx(db, () => { for (let i = 1; i <= 7_000; i++) add.run('conv:c1', i % 1_000 ? 'message.delta' : 'turn.slow', '{}') })
  const left = () => ({ ...db.prepare(`SELECT sum(type = 'message.delta') chunks, sum(type <> 'message.delta') others FROM events`).get() })
  let batches = 1
  await trimDeltas(db, 500, () => batches-- > 0)
  assert.deepEqual(left(), { chunks: 4_995, others: 7 })
  await trimDeltas(db, 500, () => true)
  assert.deepEqual(left(), { chunks: 499, others: 7 })
})
