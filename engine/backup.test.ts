import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { backupAtStart, backupIfDue, backupRoot, createBackup, freshBackup, listBackups, pendingRestore, stageRestore, writeBackupSettings } from './backup.js'

test('backup: a copy leaves keys, logins and the database\'s secrets out; a staged restore applies at the next start after a safety copy; old copies are pruned', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'))
  const src = { data: path.join(dir, 'data'), brain: path.join(dir, 'brain') }
  const root = path.join(dir, 'copias')
  try {
    fs.mkdirSync(path.join(src.data, 'accounts', 'a1'), { recursive: true })
    fs.mkdirSync(src.brain, { recursive: true })
    const db = new DatabaseSync(path.join(src.data, 'engine.db'))
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('antes')")
    // Secrets that live in the database (relay identity and invites, links into others' shares, webhooks): never in a copy.
    db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE peer_links (id TEXT PRIMARY KEY, token TEXT NOT NULL);
      CREATE TABLE joined_shares (id TEXT PRIMARY KEY, session TEXT NOT NULL); CREATE TABLE routines (id TEXT PRIMARY KEY, webhook_token TEXT, notify TEXT);
      INSERT INTO kv VALUES ('relay.identity', 'identidade-relay-secreta'), ('relay.invite:ab', 'convite-relay-secreto'), ('settings', '{"lang":"pt-BR"}');
      INSERT INTO peer_links VALUES ('l1', 'link-secreto-1234'); INSERT INTO joined_shares VALUES ('j1', 'sessao-secreta-1234');
      INSERT INTO routines VALUES ('r1', 'webhook-secreto-1234', '{"url":"https://hooks.exemplo.invalid/segredo"}')`)
    // Who has access: these three are taken away after the copy; 'novo' joins after it, 'velho' is forgotten here meanwhile.
    db.exec(`CREATE TABLE devices (id TEXT PRIMARY KEY, revoked_at INTEGER); CREATE TABLE shares (id TEXT PRIMARY KEY, scopes TEXT, revoked_at INTEGER);
      CREATE TABLE share_people (id TEXT PRIMARY KEY, peer_hash TEXT, peer_code_hash TEXT, revoked_at INTEGER); CREATE TABLE pairing_codes (id TEXT, used_at INTEGER);
      CREATE TABLE share_invites (id TEXT, used_at INTEGER); CREATE TABLE agents (id TEXT, peer_person_id TEXT, archived_at INTEGER);
      INSERT INTO devices VALUES ('fica', NULL), ('sai', NULL), ('velho', NULL); INSERT INTO shares VALUES ('fica', '["view","run"]', NULL), ('sai', '["view"]', NULL);
      INSERT INTO share_people VALUES ('fica', 'h1', NULL, NULL), ('sai', 'h2', 'c2', NULL); INSERT INTO agents VALUES ('ia', 'sai', NULL), ('minha', NULL, NULL);
      INSERT INTO pairing_codes VALUES ('p', NULL); INSERT INTO share_invites VALUES ('i', NULL)`)
    const SECRETS = ['identidade-relay-secreta', 'convite-relay-secreto', 'link-secreto-1234', 'sessao-secreta-1234', 'webhook-secreto-1234', 'hooks.exemplo.invalid']
    fs.writeFileSync(path.join(src.data, 'keys.json'), '{"x":"sk-segredo"}')
    fs.writeFileSync(path.join(src.data, 'accounts', 'a1', 'cred.json'), 'login')
    fs.writeFileSync(path.join(src.brain, 'memoria.md'), 'versão 1')
    writeBackupSettings(src.data, { enabled: true, folder: root, keep: 2 })
    const at = (s: number) => new Date(2026, 10, 26, 9, 0, s)

    const first = await createBackup({ src, root, appVersion: '1.0.0', reason: 'manual', now: at(1), keep: 2 })
    const copy = path.join(root, first.name)
    const mode = () => fs.statSync(copy).mode & 0o777
    const posix = process.platform !== 'win32'
    if (posix) assert.equal(mode(), 0o700, 'private to this user')
    if (posix) fs.chmodSync(copy, 0o755) // a copy of an older version
    assert.ok(fs.existsSync(path.join(copy, 'data', 'engine.db')), 'the database, read consistently while open')
    assert.ok(!fs.existsSync(path.join(copy, 'data', 'keys.json')) && !fs.existsSync(path.join(copy, 'data', 'accounts')), 'no keys, no logins')
    assert.equal(fs.readFileSync(path.join(copy, 'brain', 'memoria.md'), 'utf8'), 'versão 1')
    const copied = fs.readdirSync(path.join(copy, 'data')).filter((f) => f.startsWith('engine.db'))
      .map((f) => fs.readFileSync(path.join(copy, 'data', f)).toString('latin1')).join('')
    for (const s of SECRETS) assert.ok(!copied.includes(s), `no ${s} in a copy, not even in free pages`)
    assert.ok(copied.includes('pt-BR'), 'the rest of the database is all there')

    // Things change; the restore waits for the next start.
    db.exec("UPDATE t SET v = 'depois'; UPDATE peer_links SET token = 'link-novo-1234'")
    db.exec(`UPDATE devices SET revoked_at = 5 WHERE id = 'sai'; UPDATE shares SET revoked_at = 5 WHERE id = 'sai'; UPDATE shares SET scopes = '["view"]' WHERE id = 'fica';
      UPDATE share_people SET revoked_at = 5, peer_hash = NULL WHERE id = 'sai'; DELETE FROM devices WHERE id = 'velho'`)
    db.close()
    fs.writeFileSync(path.join(src.brain, 'memoria.md'), 'versão 2')
    stageRestore(src.data, root, first.name)
    assert.equal(pendingRestore(src.data), first.name)
    assert.throws(() => stageRestore(src.data, root, '2020-01-01_000000'))

    assert.deepEqual(await backupAtStart({ src, dataDir: src.data, appVersion: '1.0.0', now: at(2) }), { restored: first.name })
    if (posix) assert.equal(mode(), 0o700, 'an older copy becomes private at start')
    const back = new DatabaseSync(path.join(src.data, 'engine.db'))
    assert.equal((back.prepare('SELECT v FROM t').get() as { v: string }).v, 'antes')
    const one = (q: string) => Object.values(back.prepare(q).get() ?? {})
    assert.deepEqual(one(`SELECT value FROM kv WHERE key = 'relay.identity'`), ['identidade-relay-secreta'], 'this machine\'s secrets go back in')
    assert.deepEqual(one(`SELECT token FROM peer_links WHERE id = 'l1'`), ['link-novo-1234'], 'as they are now, not as copied')
    assert.deepEqual(one(`SELECT session FROM joined_shares WHERE id = 'j1'`), ['sessao-secreta-1234'])
    assert.deepEqual(one(`SELECT webhook_token, notify FROM routines WHERE id = 'r1'`), ['webhook-secreto-1234', '{"url":"https://hooks.exemplo.invalid/segredo"}'])
    // An old copy gives nobody their access back, nor a wider one.
    const all = (db: DatabaseSync, q: string) => db.prepare(q).all().map((r) => Object.values(r))
    assert.deepEqual(all(back, 'SELECT id, revoked_at FROM devices ORDER BY id'), [['fica', null], ['sai', 5], ['velho', at(2).getTime()]])
    assert.deepEqual(all(back, 'SELECT id, scopes, revoked_at FROM shares ORDER BY id'), [['fica', '["view"]', null], ['sai', '["view"]', 5]])
    assert.deepEqual(all(back, 'SELECT id, peer_hash, peer_code_hash, revoked_at FROM share_people ORDER BY id'), [['fica', 'h1', null, null], ['sai', null, null, 5]])
    assert.deepEqual(all(back, `SELECT id FROM agents WHERE archived_at IS NOT NULL`), [['ia']])
    assert.deepEqual([...all(back, 'SELECT used_at FROM pairing_codes'), ...all(back, 'SELECT used_at FROM share_invites')], [[at(2).getTime()], [at(2).getTime()]])
    back.close()
    // On a new computer nobody is in: it never gave anyone access.
    const other = path.join(dir, 'outro-pc')
    fs.mkdirSync(other)
    writeBackupSettings(other, { enabled: true, folder: root, keep: 5 })
    stageRestore(other, root, first.name)
    await backupAtStart({ src: { data: other, brain: path.join(dir, 'outro-brain') }, dataDir: other, appVersion: '1.0.0', now: at(2) })
    const moved = new DatabaseSync(path.join(other, 'engine.db'))
    for (const table of ['devices', 'shares', 'share_people']) assert.deepEqual(all(moved, `SELECT id FROM ${table} WHERE revoked_at IS NULL`), [], table)
    moved.close()
    assert.equal(fs.readFileSync(path.join(src.brain, 'memoria.md'), 'utf8'), 'versão 1')
    assert.equal(fs.readFileSync(path.join(src.data, 'keys.json'), 'utf8'), '{"x":"sk-segredo"}', 'keys stay')
    assert.ok(fs.existsSync(path.join(src.data, 'accounts', 'a1', 'cred.json')), 'logins stay')
    assert.equal(pendingRestore(src.data), undefined, 'one attempt only')
    assert.deepEqual(listBackups(root).map((b) => b.reason), ['before-restore', 'manual'], 'what it replaced is itself a copy')

    // Daily: not again within a day; after a day, one more, and only `keep` remain.
    assert.equal(await backupIfDue({ src, dataDir: src.data, appVersion: '1.0.0', now: at(3) }), undefined)
    const next = await backupIfDue({ src, dataDir: src.data, appVersion: '1.0.0', now: new Date(2026, 10, 27, 10, 0, 0) })
    assert.equal(next?.reason, 'daily')
    assert.deepEqual(listBackups(root).map((b) => b.reason), ['daily', 'before-restore'])
    // No copy yet, but there is data: the first start makes one, or the update before any daily copy has no way back.
    const none = path.join(dir, 'sem-copias')
    writeBackupSettings(src.data, { enabled: true, folder: none, keep: 2 })
    await backupAtStart({ src: { data: path.join(dir, 'novo'), brain: src.brain }, dataDir: src.data, appVersion: '1.0.0', now: at(4) })
    assert.deepEqual(listBackups(none), [], 'a new installation has nothing to copy')
    await backupAtStart({ src, dataDir: src.data, appVersion: '1.0.0', now: at(4) })
    assert.deepEqual(listBackups(none).map((b) => b.reason), ['before-update'])
    writeBackupSettings(src.data, { enabled: true, folder: root, keep: 2 })
    // An app update: a copy at start, of the data as the old version left it.
    // It says so before it begins, and clears copies a kill left half done, except one another engine may still be writing.
    // One that cannot be deleted (held by another program) stops neither the copy nor the clearing of the others.
    let held = '.incompleto-2026-11-25_090000'
    const rm = fs.rmSync
    t.mock.method(fs, 'rmSync', (p: string, o?: fs.RmOptions) => {
      if (path.basename(p) === held) throw new Error('EPERM')
      rm(p, o)
    })
    for (const n of [held, '.incompleto-2026-11-26_090000', '.incompleto-2026-11-27_105900', '.incompleto-minha']) fs.mkdirSync(path.join(root, n))
    let said = 0
    await backupAtStart({ src, dataDir: src.data, appVersion: '1.1.0', now: new Date(2026, 10, 27, 11, 0, 0), onCopy: () => void (said = 1 + listBackups(root).filter((b) => b.reason === 'before-update').length) })
    assert.equal(listBackups(root)[0]!.reason, 'before-update')
    assert.equal(said, 1)
    assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith('.')).sort(), [held, '.incompleto-2026-11-27_105900', '.incompleto-minha'])
    await backupAtStart({ src, dataDir: src.data, appVersion: '1.1.0', now: new Date(2026, 10, 27, 12, 0, 0), onCopy: () => assert.fail('nothing to copy') })
    // The same for an old complete copy past `keep`: the new one is made, so nothing failed.
    held = listBackups(root).at(-1)!.name
    assert.deepEqual(await backupAtStart({ src, dataDir: src.data, appVersion: '1.2.0', now: new Date(2026, 10, 27, 13, 0, 0) }), {})
    assert.equal(listBackups(root)[0]!.appVersion, '1.2.0')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the copy waiting to be restored is never pruned; one that is gone or empty is an error, not a restore', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'))
  const src = { data: path.join(dir, 'data'), brain: path.join(dir, 'brain') }
  const root = path.join(dir, 'copias')
  const at = (s: number) => new Date(2026, 10, 26, 9, 0, s)
  const note = path.join(src.brain, 'memoria.md')
  const copy = (s: number, keep: number) => createBackup({ src, root, appVersion: '1', reason: 'manual', now: at(s), keep })
  const start = (s: number) => backupAtStart({ src, dataDir: src.data, appVersion: '1', now: at(s) })
  try {
    fs.mkdirSync(src.data, { recursive: true })
    fs.mkdirSync(src.brain)
    fs.writeFileSync(note, 'antiga')
    writeBackupSettings(src.data, { enabled: true, folder: root, keep: 2 })
    const first = await copy(1, 14)
    for (const s of [2, 3, 4, 5]) await copy(s, 14)
    fs.writeFileSync(note, 'hoje')
    stageRestore(src.data, root, first.name)
    for (const s of [6, 7]) await copy(s, 2) // more copies before the restart
    assert.ok(listBackups(root).some((b) => b.name === first.name))
    assert.deepEqual(await start(8), { restored: first.name })
    assert.equal(fs.readFileSync(note, 'utf8'), 'antiga')

    const last = await copy(9, 2)
    fs.rmSync(path.join(root, last.name, 'brain'), { recursive: true })
    fs.rmSync(path.join(root, last.name, 'data'), { recursive: true, force: true })
    stageRestore(src.data, root, last.name)
    assert.deepEqual(await start(10), { error: 'restore_gone' })
    const gone = await copy(11, 2)
    stageRestore(src.data, root, gone.name)
    fs.rmSync(path.join(root, gone.name), { recursive: true })
    assert.deepEqual(await start(12), { error: 'restore_gone' })
    assert.equal(fs.readFileSync(note, 'utf8'), 'antiga')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('backup: before the app rewrites rows the copy is of this database now, and a rewrite that goes on keeps the one it made', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const src = { data: path.join(dir, 'data'), brain: path.join(dir, 'brain') }
  fs.mkdirSync(src.data)
  const at = (s: number) => new Date(2026, 10, 26, 9, 0, s)
  const root = path.join(dir, 'backups')
  const daily = await createBackup({ src, root, appVersion: '1', reason: 'daily', now: at(1), keep: 7 }) // maybe another computer's
  const o = { src, dataDir: src.data, appVersion: '1' }
  const made = await freshBackup({ ...o, now: at(2) })
  assert.notEqual(made.name, daily.name)
  assert.equal((await freshBackup({ ...o, now: at(3), had: made.name })).name, made.name)
  fs.rmSync(path.join(root, made.name), { recursive: true })
  assert.notEqual((await freshBackup({ ...o, now: at(4), had: made.name })).name, made.name, 'gone: another is made')
})

test('backup: a folder inside what is copied would copy itself until the disk is full, so the default one is used', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const src = { data: path.join(dir, 'data'), brain: path.join(dir, 'brain') }
  const rootFor = (folder: string) => backupRoot({ enabled: true, folder, keep: 7 }, src)
  const fallback = path.join(dir, 'backups')
  for (const bad of [src.brain, path.join(src.brain, 'bk'), path.join(src.data, 'attachments', 'bk')]) assert.equal(rootFor(bad), fallback, bad)
  for (const ok of [path.join(dir, 'brain-copias'), path.join(src.data, 'copias')]) assert.equal(rootFor(ok), ok)
})
