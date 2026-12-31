import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { backupAtStart, backupIfDue, backupRoot, createBackup, freshBackup, listBackups, pendingRestore, stageRestore, writeBackupSettings, replaceDamaged, roomFor } from './backup.js'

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
      INSERT INTO kv VALUES ('relay.identity', 'identidade-relay-secreta'), ('relay.invite:ab', 'convite-relay-secreto'), ('joined.left:j1', 'sessao-anterior-1234'), ('keys.removed', '["velha"]'), ('settings', '{"lang":"pt-BR"}'),
        ('routine.check:r1', '{"command":"velho"}'), ('routine.check:r2', '{"command":"so na copia"}'), ('pr.watch:c1', 'velho'), ('pr.watch:c2', 'so na copia');
      CREATE TABLE conversations (id TEXT PRIMARY KEY); INSERT INTO conversations VALUES ('c1'), ('c2');
      INSERT INTO peer_links VALUES ('l1', 'link-secreto-1234'); INSERT INTO joined_shares VALUES ('j1', 'sessao-secreta-1234');
      INSERT INTO routines VALUES ('r1', 'webhook-secreto-1234', '{"url":"https://hooks.exemplo.invalid/segredo"}')`)
    // Who has access: these three are taken away after the copy; 'novo' joins after it, 'velho' is forgotten here meanwhile.
    db.exec(`CREATE TABLE devices (id TEXT PRIMARY KEY, revoked_at INTEGER); CREATE TABLE shares (id TEXT PRIMARY KEY, scopes TEXT, revoked_at INTEGER);
      CREATE TABLE share_people (id TEXT PRIMARY KEY, peer_hash TEXT, peer_code_hash TEXT, revoked_at INTEGER); CREATE TABLE pairing_codes (id TEXT, used_at INTEGER);
      CREATE TABLE share_invites (id TEXT, used_at INTEGER); CREATE TABLE agents (id TEXT, peer_person_id TEXT, archived_at INTEGER);
      INSERT INTO devices VALUES ('fica', NULL), ('sai', NULL), ('velho', NULL); INSERT INTO shares VALUES ('fica', '["view","run"]', NULL), ('sai', '["view"]', NULL);
      INSERT INTO share_people VALUES ('fica', 'h1', NULL, NULL), ('sai', 'h2', 'c2', NULL); INSERT INTO agents VALUES ('ia', 'sai', NULL), ('minha', NULL, NULL);
      INSERT INTO pairing_codes VALUES ('p', NULL); INSERT INTO share_invites VALUES ('i', NULL)`)
    const SECRETS = ['identidade-relay-secreta', 'convite-relay-secreto', 'link-secreto-1234', 'sessao-secreta-1234', 'sessao-anterior-1234', 'keys.removed', 'webhook-secreto-1234', 'hooks.exemplo.invalid']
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
    db.exec("UPDATE t SET v = 'depois'; UPDATE peer_links SET token = 'link-novo-1234'; UPDATE kv SET value = '{\"command\":\"novo\"}' WHERE key = 'routine.check:r1'; DELETE FROM kv WHERE key = 'routine.check:r2'; UPDATE kv SET value = 'novo' WHERE key = 'pr.watch:c1'; DELETE FROM kv WHERE key = 'pr.watch:c2'")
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
    assert.deepEqual([one(`SELECT value FROM kv WHERE key = 'joined.left:j1'`), one(`SELECT value FROM kv WHERE key = 'keys.removed'`)], [['sessao-anterior-1234'], ['["velha"]']])
    assert.deepEqual(one(`SELECT webhook_token, notify FROM routines WHERE id = 'r1'`), ['webhook-secreto-1234', '{"url":"https://hooks.exemplo.invalid/segredo"}'])
    // An old copy gives nobody their access back, nor a wider one.
    const all = (db: DatabaseSync, q: string) => db.prepare(q).all().map((r) => Object.values(r))
    assert.deepEqual(all(back, 'SELECT id, revoked_at FROM devices ORDER BY id'), [['fica', null], ['sai', 5], ['velho', at(2).getTime()]])
    assert.deepEqual(all(back, 'SELECT id, scopes, revoked_at FROM shares ORDER BY id'), [['fica', '["view"]', null], ['sai', '["view"]', 5]])
    assert.deepEqual(all(back, 'SELECT id, peer_hash, peer_code_hash, revoked_at FROM share_people ORDER BY id'), [['fica', 'h1', null, null], ['sai', null, null, 5]])
    assert.deepEqual(all(back, `SELECT id FROM agents WHERE archived_at IS NOT NULL`), [['ia']])
    assert.deepEqual([...all(back, 'SELECT used_at FROM pairing_codes'), ...all(back, 'SELECT used_at FROM share_invites')], [[at(2).getTime()], [at(2).getTime()]])
    // Commands that run alone: this machine's own as they are now; one only the copy has waits for the person.
    const checks = (db: DatabaseSync) => all(db, `SELECT json_extract(value, '$.command'), json_extract(value, '$.off') FROM kv WHERE key LIKE 'routine.check:%' ORDER BY key`)
    assert.deepEqual(checks(back), [['novo', null], ['so na copia', at(2).getTime()]])
    assert.deepEqual(all(back, `SELECT key, value FROM kv WHERE key LIKE 'pr.watch:%'`), [['pr.watch:c1', 'novo']], 'a chat wakes by its pull request only as it does here')
    back.close()
    // On a new computer nobody is in: it never gave anyone access.
    const other = path.join(dir, 'outro-pc')
    fs.mkdirSync(other)
    writeBackupSettings(other, { enabled: true, folder: root, keep: 5 })
    stageRestore(other, root, first.name)
    await backupAtStart({ src: { data: other, brain: path.join(dir, 'outro-brain') }, dataDir: other, appVersion: '1.0.0', now: at(2) })
    const moved = new DatabaseSync(path.join(other, 'engine.db'))
    for (const table of ['devices', 'shares', 'share_people']) assert.deepEqual(all(moved, `SELECT id FROM ${table} WHERE revoked_at IS NULL`), [], table)
    assert.deepEqual(checks(moved).map((r) => r[1]), [at(2).getTime(), at(2).getTime()], 'no command of a copy runs alone on another computer')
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
    assert.deepEqual(listBackups(root).map((b) => b.reason), ['daily', 'before-restore', 'manual'], 'the middle one is the other computer\'s (same second)')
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

/** A data folder with one chat database ('antes' in its copy, 'hoje' now), an attachment and a note. */
async function home(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const src = { data: path.join(dir, 'data'), brain: path.join(dir, 'brain') }
  const root = path.join(dir, 'copias')
  const file = path.join(src.data, 'engine.db')
  const sql = (q: string) => {
    const db = new DatabaseSync(file)
    try { db.exec(q) } finally { db.close() }
  }
  const put = (v: string) => {
    fs.writeFileSync(path.join(src.data, 'attachments', 'a.txt'), v)
    fs.writeFileSync(path.join(src.brain, 'nota.md'), v)
  }
  const now = () => {
    const db = new DatabaseSync(file)
    const one = (q: string) => Object.values(db.prepare(q).get() ?? {})[0]
    try {
      return [one('SELECT v FROM t'), one('SELECT value FROM kv'), one('SELECT webhook_token FROM routines'),
        fs.readFileSync(path.join(src.data, 'attachments', 'a.txt'), 'utf8'), fs.readFileSync(path.join(src.brain, 'nota.md'), 'utf8')]
    } finally {
      db.close()
    }
  }
  const at = (s: number) => new Date(2026, 10, 26, 9, 0, s)
  fs.mkdirSync(path.join(src.data, 'attachments'), { recursive: true })
  fs.mkdirSync(src.brain)
  sql(`PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('antes'); CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO kv VALUES ('relay.identity', 'eu'); CREATE TABLE routines (id TEXT, webhook_token TEXT, notify TEXT); INSERT INTO routines VALUES ('r', 'wh', NULL)`)
  put('antes')
  writeBackupSettings(src.data, { enabled: true, folder: root, keep: 7 })
  const copy = await createBackup({ src, root, appVersion: '1', reason: 'manual', now: at(1), keep: 7 })
  sql(`UPDATE t SET v = 'hoje'`)
  put('hoje')
  const start = (s: number) => backupAtStart({ src, dataDir: src.data, appVersion: '1', now: at(s) })
  const left = () => [...fs.readdirSync(src.data), ...fs.readdirSync(dir)].filter((f) => /\.restore-|restore-pending/.test(f))
  return { src, root, file, copy, start, now, left, at, sql }
}

test('a restore that fails changes nothing, wherever it fails; it is tried once', async (t) => {
  const h = await home(t)
  const { cpSync, renameSync } = fs
  const full = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }) }
  for (const [i, where] of ['copying', 'the last rename'].entries()) {
    stageRestore(h.src.data, h.root, h.copy.name)
    const m = where === 'copying'
      ? t.mock.method(fs, 'cpSync', (a: string, b: string, o?: fs.CopySyncOptions) => (a.includes('attachments') ? full() : cpSync(a, b, o)))
      : t.mock.method(fs, 'renameSync', (a: string, b: string) => (b === h.src.brain && a.endsWith('.restore-new') ? full() : renameSync(a, b)))
    assert.deepEqual(await h.start(2 + i), { error: 'ENOSPC' }, where)
    m.mock.restore()
    assert.deepEqual([h.now(), h.left()], [['hoje', 'eu', 'wh', 'hoje', 'hoje'], []], where)
  }
})

test('a restore brings no link: what a copy edited by hand points at outside stays outside', async (t) => {
  const h = await home(t)
  const inside = path.join(h.src.data, 'attachments', 'fora')
  fs.symlinkSync(h.src.brain, path.join(h.root, h.copy.name, 'data', 'attachments', 'fora'), 'junction')
  stageRestore(h.src.data, h.root, h.copy.name)
  assert.deepEqual(await h.start(2), { restored: h.copy.name })
  assert.deepEqual([h.now(), fs.lstatSync(inside, { throwIfNoEntry: false })], [['antes', 'eu', 'wh', 'antes', 'antes'], undefined])
})

test('a file named like a database that is not one (Windows leaves Thumbs.db in folders) is copied as it is, and comes back', async (t) => {
  const h = await home(t)
  const files = [path.join(h.src.brain, 'Thumbs.db'), path.join(h.src.data, 'attachments', 'senhas.sqlite')]
  for (const f of files) fs.writeFileSync(f, 'not a database, or one with a password')
  const b = await createBackup({ src: h.src, root: h.root, appVersion: '1', reason: 'manual', now: h.at(3), keep: 7 })
  for (const f of files) fs.rmSync(f)
  stageRestore(h.src.data, h.root, b.name)
  assert.deepEqual(await h.start(4), { restored: b.name })
  assert.deepEqual(files.map((f) => fs.readFileSync(f, 'utf8')), files.map(() => 'not a database, or one with a password'))
})

test('two copies asked for at once into one folder take turns, and both are whole; one that fails holds nobody', async (t) => {
  const h = await home(t)
  const make = (s: number, root = h.root) => createBackup({ src: h.src, root, appVersion: '1', reason: 'manual', now: h.at(s), keep: 7 })
  const whole = (name: string) => ['data/engine.db', 'data/attachments/a.txt', 'brain/nota.md', 'backup.json'].every((f) => fs.existsSync(path.join(h.root, name, f)))
  const made = await Promise.all([make(5), make(5)])
  assert.deepEqual(made.map((b) => whole(b.name)), [true, true])
  const { copyFile } = fs.promises
  let n = 0
  const m = t.mock.method(fs.promises, 'copyFile', (a: string, b: string) => (n++ ? copyFile(a, b) : Promise.reject(new Error('cut'))))
  const [cut, next] = await Promise.allSettled([make(6), make(7)])
  m.mock.restore()
  assert.deepEqual([cut.status, next.status], ['rejected', 'fulfilled'])
  assert.deepEqual(fs.readdirSync(h.root).filter((f) => f.startsWith('.')), [])
})

test('the power goes in the middle of a restore: the next start puts all back and does it whole', async (t) => {
  const h = await home(t)
  stageRestore(h.src.data, h.root, h.copy.name)
  const { renameSync } = fs
  let n = 0
  // From the fifth rename on nothing works, as if the computer were off: not even putting back.
  const m = t.mock.method(fs, 'renameSync', (a: string, b: string) => {
    if (/[\\/]copias[\\/]/.test(b)) return renameSync(a, b)
    if (++n > 4) throw new Error('off')
    renameSync(a, b)
  })
  await assert.rejects(h.start(2), /off/)
  m.mock.restore()
  assert.ok(h.left().some((f) => f.endsWith('.restore-old')))
  assert.deepEqual(await h.start(3), { restored: h.copy.name })
  assert.deepEqual([h.now(), h.left()], [['antes', 'eu', 'wh', 'antes', 'antes'], []])
  // Left over after a finished one (another program held it): never mistaken for a cut one.
  fs.writeFileSync(`${h.file}.restore-old`, 'velho')
  stageRestore(h.src.data, h.root, h.copy.name)
  assert.deepEqual(await h.start(4), { restored: h.copy.name })
  assert.deepEqual([h.now()[0], h.left()], ['antes', []])
})

test('a staged restore goes on over a damaged database, which is kept whole', async (t) => {
  const h = await home(t)
  fs.writeFileSync(h.file, Buffer.alloc(8192, 7))
  stageRestore(h.src.data, h.root, h.copy.name)
  assert.deepEqual(await h.start(2), { restored: h.copy.name })
  assert.equal(h.now()[0], 'antes')
  const kept = fs.readdirSync(h.src.data).filter((f) => /^engine\.db\.damaged-[^-]+-[^-]+-[^-]+$/.test(f))
  assert.deepEqual(kept.map((f) => fs.readFileSync(path.join(h.src.data, f))[0]), [7])
})

test('in a folder two computers use, the other one\'s copies stop none of ours and are never removed', async (t) => {
  const h = await home(t)
  const other = '2026-11-26_235959'
  fs.cpSync(path.join(h.root, h.copy.name), path.join(h.root, other), { recursive: true })
  fs.writeFileSync(path.join(h.root, other, 'backup.json'), JSON.stringify({ ...h.copy, name: other, createdAt: h.at(0).getTime() + 15 * 3600_000, appVersion: '2', machine: 'outro' }))
  writeBackupSettings(h.src.data, { enabled: true, folder: h.root, keep: 1 })
  const o = { src: h.src, dataDir: h.src.data }
  assert.equal(await backupIfDue({ ...o, appVersion: '1', now: h.at(3600) }), undefined, 'ours is an hour old')
  assert.equal((await backupIfDue({ ...o, appVersion: '1', now: h.at(25 * 3600) }))?.reason, 'daily')
  await backupAtStart({ ...o, appVersion: '2', now: h.at(26 * 3600) })
  assert.deepEqual(listBackups(h.root).map((b) => [b.reason, b.machine === 'outro']), [['before-update', false], ['manual', true]])
})

test('the power goes while a damaged database is replaced: the next start does it again, never opening an empty one', async (t) => {
  const h = await home(t)
  fs.writeFileSync(h.file, Buffer.alloc(8192, 7))
  fs.writeFileSync(path.join(h.src.data, 'machine-id'), '') // cut while it was written: a new one, not none
  const { renameSync } = fs
  let n = 0
  const m = t.mock.method(fs, 'renameSync', (a: string, b: string) => {
    if (++n > 1) throw new Error('off')
    renameSync(a, b)
  })
  const replace = (s: number) => replaceDamaged({ src: h.src, dataDir: h.src.data, now: h.at(s) })
  // The copy is from before copies had a computer's name.
  const file = path.join(h.root, h.copy.name, 'backup.json')
  fs.writeFileSync(file, JSON.stringify({ ...h.copy, machine: undefined }))
  assert.throws(() => replace(2), /off/)
  m.mock.restore()
  assert.ok(!fs.existsSync(h.file))
  await h.start(3)
  assert.equal(fs.readFileSync(h.file)[0], 7, 'the damaged file is back')
  assert.equal(replace(4), h.copy.createdAt)
  assert.deepEqual([h.now()[0], h.left()], ['antes', []])
  assert.ok(fs.readFileSync(path.join(h.src.data, 'machine-id'), 'utf8'))
})

test('undoing a cut restore never takes a leftover of an older one for what is live', async (t) => {
  const h = await home(t)
  fs.rmSync(path.join(h.root, h.copy.name, 'brain'), { recursive: true }) // a copy without notes
  const old = `${h.src.brain}.restore-old`
  fs.mkdirSync(old)
  fs.writeFileSync(path.join(old, 'nota.md'), 'velha')
  stageRestore(h.src.data, h.root, h.copy.name)
  const { renameSync, rmSync } = fs
  let held = 1, n = 0 // the first clean-up finds it held by another program
  const rm = t.mock.method(fs, 'rmSync', (f: string, o?: fs.RmOptions) => {
    if (f === old && held-- > 0) throw new Error('EBUSY')
    rmSync(f, o)
  })
  const mv = t.mock.method(fs, 'renameSync', (a: string, b: string) => {
    if (/[\\/]copias[\\/]/.test(b)) return renameSync(a, b)
    if (++n > 1) throw new Error('off')
    renameSync(a, b)
  })
  await assert.rejects(h.start(2), /off/)
  rm.mock.restore()
  mv.mock.restore()
  await h.start(3)
  assert.deepEqual([h.now()[0], h.now()[4]], ['antes', 'hoje'])
})

/** An installation whose database holds one secret, and what a sync program would find in the backup folder meanwhile. */
function secretHome(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'))
  const src = { data: path.join(dir, 'data'), brain: path.join(dir, 'brain') }, root = path.join(dir, 'sincronizada')
  fs.mkdirSync(src.data)
  const db = new DatabaseSync(path.join(src.data, 'engine.db'))
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO kv VALUES ('relay.identity', 'identidade-secreta'), ('settings', 'fica')`)
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const files = (d: string): string[] => fs.existsSync(d) ? fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : []
  const leaked = () => files(root).some((f) => { try { return fs.readFileSync(f).includes('identidade-secreta') } catch { return false } })
  const make = (s = 1) => createBackup({ src, root, appVersion: '1', reason: 'manual', now: new Date(2026, 10, 26, 9, 0, s), keep: 7 })
  const left = () => [...fs.readdirSync(src.data).filter((n) => !/^(?:engine\.db(?:-wal|-shm)?|machine-id|backup-settings\.json)$/.test(n)), ...(fs.existsSync(root) ? fs.readdirSync(root).filter((n) => n.startsWith('.')) : [])]
  return { src, root, db, leaked, make, left }
}

test('the backup folder never holds a secret, not even while the copy is made, and nothing is left beside the live data', async (t) => {
  const h = secretHome(t)
  let going = true, seen = false
  const watch = () => { seen ||= h.leaked(); if (going) setImmediate(watch) }
  watch()
  const made = await h.make().finally(() => (going = false))
  assert.equal(seen, false)
  assert.deepEqual(h.left(), [])
  const copy = new DatabaseSync(path.join(h.root, made.name, 'data', 'engine.db'), { readOnly: true })
  assert.deepEqual(copy.prepare('SELECT key, value FROM kv').all().map((r) => ({ ...r })), [{ key: 'settings', value: 'fica' }])
  copy.close()
  // A secret that cannot be taken out: no copy, instead of one that has it.
  h.db.exec(`CREATE TRIGGER t BEFORE DELETE ON kv BEGIN SELECT RAISE(ABORT, 'no'); END`)
  await assert.rejects(h.make(2))
  assert.equal(listBackups(h.root).length, 1)
  assert.deepEqual(h.left(), [])
})

test('what a killed copy left beside the live data goes at the next start, even with copies off; one another engine is making stays', async (t) => {
  const h = secretHome(t)
  writeBackupSettings(h.src.data, { enabled: false, folder: h.root, keep: 7 })
  const dead = spawnSync(process.execPath, ['-v']).pid
  for (const pid of [dead, process.pid, process.ppid]) {
    fs.mkdirSync(path.join(h.src.data, `.backup-tmp-${pid}-x`))
    fs.writeFileSync(path.join(h.src.data, `.backup-tmp-${pid}-x`, 'engine.db'), 'identidade-secreta')
  }
  assert.deepEqual(await backupAtStart({ src: h.src, dataDir: h.src.data, appVersion: '1', now: new Date() }), {})
  assert.deepEqual(h.left(), [`.backup-tmp-${process.ppid}-x`])
  // A day later that number is just some other program's.
  const old = new Date(Date.now() - 25 * 3_600_000)
  fs.utimesSync(path.join(h.src.data, `.backup-tmp-${process.ppid}-x`), old, old)
  await backupAtStart({ src: h.src, dataDir: h.src.data, appVersion: '1', now: new Date() })
  assert.deepEqual(h.left(), [])
})

test('little room beside the live data: no copy is begun, and it says the disk is full', async (t) => {
  const h = secretHome(t)
  t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }))
  await assert.rejects(h.make(), { code: 'ENOSPC' })
  assert.deepEqual(h.left(), [])
  assert.equal(h.db.prepare('SELECT count(*) n FROM kv').get()!.n, 2)
  // Both copies are made on the live data's drive only when the backup folder is there too.
  assert.deepEqual([roomFor(4e9, true), roomFor(4e9, false), roomFor(1e6, false)], [8e9, 4e9 + 256 * 1024 ** 2, 2e6])
})
