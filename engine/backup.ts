// Copies of the person's own data (conversations database, attachments, Segundo Cérebro), kept in a folder they can
// point at a synced drive. Stored keys, account logins, logs and leases are left out (from the first OpenWizard).
//   <root>/<YYYY-MM-DD_HHmmss>/   one complete copy      backup.json   what it holds
// A restore is only staged here; it is applied at the next start, before the database is opened.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { backup as sqliteBackup, DatabaseSync, type StatementSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { sqliteCode } from './db.js'
import { writeDurable } from './durable.js'
import { folderKey, within } from './rows.js'

/** What a copy holds, by name: the engine's data dir and the notes folder (next to the chats folder). */
export type Sources = { data: string; brain: string }
const SKIP = /\.(sqlite|db)-(wal|shm|journal)$/ // a database is copied whole through copyDb
// What a copy takes from the data dir: the database, attachments and the notes' index. Never the rest (stored keys,
// the browser profile and its caches, ports, settings).
const DATA = ['engine.db', 'attachments', 'brain']
const MANIFEST = 'backup.json'
const PENDING = 'restore-pending.json'
const NAME = /^\d{4}-\d{2}-\d{2}_\d{6}$/

export interface BackupInfo {
  name: string
  createdAt: number
  appVersion: string
  reason: 'daily' | 'manual' | 'before-update' | 'before-restore'
  bytes: number
  machine?: string // the computer that made it; none in older copies, which count as this one's
}
export interface BackupSettings {
  enabled: boolean // a copy by itself once a day and after each app update
  folder: string // '' = the default folder
  keep: number
}
export const DEFAULT_BACKUP: BackupSettings = { enabled: true, folder: '', keep: 7 }
const DAY = 24 * 60 * 60 * 1000

const pad = (n: number) => String(n).padStart(2, '0')
const nameOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`

/** A consistent copy of a database that may be in use, without its write-ahead files. */
async function copyDb(from: string, to: string): Promise<void> {
  const db = new DatabaseSync(from, { readOnly: true })
  try {
    // One snapshot held to the end: without it every write of a working AI starts the copy over. Only WAL: elsewhere it would block them.
    if ((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode === 'wal') db.exec('BEGIN; SELECT 1 FROM sqlite_master')
    await sqliteBackup(db, to)
  } finally {
    db.close()
  }
}

// Secrets inside engine.db that never go into a copy (a synced drive is someone else's computer): this host's relay identity and invite
// keys, links into other people's shares, which keys were taken out of this machine's keys.json, routine webhook tokens and notice
// destinations. They are blanked in a private copy beside the live data, and only what is left goes to the backup folder, without its free
// pages: a sync program uploads a file as soon as it is there. A restore puts back this machine's current ones. A table an older copy lacks
// is skipped.
const DB_SECRETS = [
  { read: `SELECT key, value FROM kv WHERE key = 'relay.identity' OR key LIKE 'relay.invite:%' OR key LIKE 'joined.left:%' OR key = 'keys.removed'`,
    blank: `DELETE FROM kv WHERE key = 'relay.identity' OR key LIKE 'relay.invite:%' OR key LIKE 'joined.left:%' OR key = 'keys.removed'`, put: 'INSERT OR REPLACE INTO kv (key, value) VALUES (:key, :value)' },
  { read: 'SELECT id, token FROM peer_links', blank: `UPDATE peer_links SET token = ''`, put: 'UPDATE peer_links SET token = :token WHERE id = :id' },
  { read: 'SELECT id, session FROM joined_shares', blank: `UPDATE joined_shares SET session = ''`, put: 'UPDATE joined_shares SET session = :session WHERE id = :id' },
  { read: 'SELECT id, webhook_token, notify FROM routines', blank: 'UPDATE routines SET webhook_token = NULL, notify = NULL',
    put: 'UPDATE routines SET webhook_token = :webhook_token, notify = :notify WHERE id = :id' },
]
type Kept = { put: string; rows: ReturnType<StatementSync['all']> }[]

/** In a thread of its own: with a lot of data the VACUUM takes long, and the person may be using the app. */
const BLANK = `const { file, to, blank } = require('node:worker_threads').workerData
const fs = require('node:fs')
fs.accessSync(file) // opening one that is gone would make an empty copy
const db = new (require('node:sqlite').DatabaseSync)(file)
try {
  db.exec('PRAGMA secure_delete = ON')
  for (const q of blank) try { db.exec(q) } catch (e) { if (!/no such (table|column)/.test(e.message)) throw e /* else: not in this version */ }
  db.prepare('VACUUM INTO ?').run(to)
} finally {
  db.close()
}
const fd = fs.openSync(to, 'r+')
fs.fsyncSync(fd) // VACUUM INTO does not
fs.closeSync(fd)`
const TMP = /^\.backup-tmp-(\d+)-/
const making = new Set<string>()
/** Private copies a kill left behind. Not one in the making, here or in an engine being replaced. */
function sweepPrivate(dataDir: string): void {
  let names: string[] = []
  try { names = fs.readdirSync(dataDir) } catch { /* no data folder yet */ }
  for (const n of names) {
    const pid = Number(TMP.exec(n)?.[1])
    const at = path.join(dataDir, n)
    if (!pid || making.has(at)) continue
    const mtime = fs.statSync(at, { throwIfNoEntry: false })?.mtimeMs ?? 0
    if (pid !== process.pid && alive(pid) && Date.now() - mtime < DAY) continue
    try { remove(at) } catch { /* held by another program: the next one tries again */ }
  }
}
function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
const SPARE = 256 * 1024 ** 2
/** Free bytes the live data's drive needs for a copy of a database of `size`: the private one is as big as it, and the one without secrets
 *  goes to the same drive or not. Either way the live database must still be able to write. */
export const roomFor = (size: number, sameDrive: boolean) => size + (sameDrive ? size : Math.min(size, SPARE))
/** The live database without its secrets, at `to`. */
async function copyBlanked(live: string, to: string): Promise<void> {
  const size = [live, `${live}-wal`].reduce((n, f) => n + (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0)
  let free = Infinity
  try { const d = fs.statfsSync(path.dirname(live)); free = d.bavail * d.bsize } catch { /* a drive that does not say */ }
  if (free < roomFor(size, fs.statSync(path.dirname(live)).dev === fs.statSync(path.dirname(to)).dev)) throw Object.assign(new Error('no room for the private copy of the database'), { code: 'ENOSPC' })
  const dir = fs.mkdtempSync(path.join(path.dirname(live), `.backup-tmp-${process.pid}-`)) // private to this user
  making.add(dir)
  try {
    const file = path.join(dir, 'engine.db')
    await copyDb(live, file)
    await new Promise<void>((ok, no) => {
      new Worker(BLANK, { eval: true, workerData: { file, to, blank: DB_SECRETS.map((s) => s.blank) } })
        .once('error', no).once('exit', (code) => (code ? no(new Error(`copy worker exited with ${code}`)) : ok()))
    })
  } finally {
    making.delete(dir)
    try { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* held by another program: the next copy or start removes it */ }
  }
}
function keepSecrets(file: string): Kept {
  if (!fs.existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return DB_SECRETS.flatMap((s) => { try { return [{ put: s.put, rows: db.prepare(s.read).all() }] } catch { return [] } })
  } finally {
    db.close()
  }
}
function putSecrets(file: string, kept: Kept): void {
  if (!kept.length || !fs.existsSync(file)) return
  const db = new DatabaseSync(file)
  try {
    for (const k of kept) try {
      const st = db.prepare(k.put)
      for (const row of k.rows) st.run(row)
    } catch { /* not in this version */ }
  } finally {
    db.close()
  }
}

/** Who still has access is decided by this machine as it is now, never by an old copy: a device, share or guest removed since stays
 *  out, and so does one this machine does not know (all of them on a new computer). Runs on the restored file, before it is opened. */
const ACCESS = [
  { read: 'SELECT id, revoked_at FROM devices', shut: 'UPDATE devices SET revoked_at = coalesce(revoked_at, :now)',
    put: 'UPDATE devices SET revoked_at = :revoked_at WHERE id = :id' },
  { read: 'SELECT id, revoked_at, scopes FROM shares', shut: 'UPDATE shares SET revoked_at = coalesce(revoked_at, :now)',
    put: 'UPDATE shares SET revoked_at = :revoked_at, scopes = :scopes WHERE id = :id' },
  { read: 'SELECT id, revoked_at, peer_hash FROM share_people',
    shut: 'UPDATE share_people SET revoked_at = coalesce(revoked_at, :now), peer_hash = NULL, peer_code_hash = NULL',
    put: 'UPDATE share_people SET revoked_at = :revoked_at, peer_hash = :peer_hash WHERE id = :id' },
  // Commands that run by themselves (a routine's check): the ones this machine has now; one only the copy has waits for the person's yes.
  { read: `SELECT key, value FROM kv WHERE key LIKE 'routine.check:%'`, shut: `UPDATE kv SET value = json_set(value, '$.off', :now) WHERE key LIKE 'routine.check:%'`,
    put: `INSERT OR REPLACE INTO kv (key, value) SELECT :key, :value WHERE EXISTS (SELECT 1 FROM routines WHERE 'routine.check:' || id = :key)` },
  // A chat that wakes by its pull request: as it is here. An old copy would tell the AI the same news again, a second computer would do the work twice.
  { read: `SELECT key, value FROM kv WHERE key LIKE 'pr.watch:%'`, shut: `DELETE FROM kv WHERE key LIKE 'pr.watch:%' AND :now > 0`,
    put: `INSERT OR REPLACE INTO kv (key, value) SELECT :key, :value WHERE EXISTS (SELECT 1 FROM conversations WHERE 'pr.watch:' || id = :key)` },
]
/** One-use codes of the copy are spent, and the AIs of guests who are out leave with them (as in shares.ts endPerson). */
const SPENT = ['UPDATE pairing_codes SET used_at = :now WHERE used_at IS NULL', 'UPDATE share_invites SET used_at = :now WHERE used_at IS NULL',
  `UPDATE agents SET archived_at = :now WHERE archived_at IS NULL AND peer_person_id IN (SELECT id FROM share_people WHERE revoked_at IS NOT NULL)`]
function readAccess(file: string): Kept {
  if (!fs.existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return ACCESS.flatMap((a) => { try { return [{ put: a.put, rows: db.prepare(a.read).all() }] } catch { return [] } })
  } finally {
    db.close()
  }
}
function putAccess(file: string, current: Kept, now: number): void {
  if (!fs.existsSync(file)) return
  const db = new DatabaseSync(file)
  const run = (sql: string, ...rows: Parameters<StatementSync['run']>[0][]) => {
    try {
      const st = db.prepare(sql)
      for (const r of rows) st.run(r)
    } catch { /* not in this version */ }
  }
  try {
    for (const a of ACCESS) run(a.shut, { now })
    for (const k of current) run(k.put, ...k.rows)
    for (const q of SPENT) run(q, { now })
  } finally {
    db.close()
  }
}

async function copyFolder(from: string, to: string): Promise<void> {
  fs.mkdirSync(to, { recursive: true })
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, e.name), t = path.join(to, e.name)
    if (e.isDirectory()) await copyFolder(s, t)
    else if (!e.isFile() || SKIP.test(e.name)) continue
    else if (/\.(sqlite|db)$/.test(e.name)) await copyDb(s, t).catch((e) => {
      if (!isDamaged(e)) throw e
      fs.rmSync(t, { force: true })
      return fs.promises.copyFile(s, t) // only named like one (Thumbs.db), with a password, or damaged: as it is, or no copy would ever be made
    })
    else await fs.promises.copyFile(s, t)
  }
}

function bytes(dir: string): number {
  let n = 0
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? bytes(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size
  return n
}

function manifest(dir: string): BackupInfo | undefined {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8')) as Partial<BackupInfo>
    const name = path.basename(dir)
    if (!NAME.test(name) || typeof m.createdAt !== 'number') return undefined
    return { name, createdAt: m.createdAt, appVersion: String(m.appVersion ?? ''), reason: m.reason ?? 'manual', bytes: Number(m.bytes) || 0,
      ...(typeof m.machine === 'string' && { machine: m.machine }) }
  } catch {
    return undefined
  }
}

/** Complete copies in root, newest first (one cut short is never listed: it is built under another name). */
export function listBackups(root: string): BackupInfo[] {
  let names: string[]
  try {
    names = fs.readdirSync(root)
  } catch {
    return []
  }
  return names.map((n) => manifest(path.join(root, n))).filter((x): x is BackupInfo => !!x).sort((a, b) => b.name.localeCompare(a.name))
}

/** This computer's name in a folder it shares with another one: random, never the real one. */
function machineId(dataDir: string): string | undefined {
  const file = path.join(dataDir, 'machine-id')
  try {
    const id = fs.readFileSync(file, 'utf8').trim()
    if (id) return id // empty: the power went while it was written
  } catch {}
  try {
    const id = randomUUID()
    fs.writeFileSync(file, id)
    return id
  } catch {
    return undefined // no data folder yet
  }
}
/** The copies this computer made, newest first: another one's in the same synced folder say nothing about this one, and are not ours to remove. */
function ownBackups(root: string, dataDir: string): BackupInfo[] {
  const id = machineId(dataDir)
  return listBackups(root).filter((b) => !b.machine || b.machine === id)
}

type NewCopy = { src: Sources; root: string; appVersion: string; reason: BackupInfo['reason']; now: Date; keep: number; hold?: string }
const lastIn = new Map<string, Promise<unknown>>()
/** One at a time per folder: two of the same second ("back up now" and the daily one) have the same name, and would build over each other. */
export function createBackup(o: NewCopy): Promise<BackupInfo> {
  const key = folderKey(o.root)
  const p = (lastIn.get(key) ?? Promise.resolve()).then(() => makeBackup(o))
  const end = p.then(() => {}, () => {}).then(() => { if (lastIn.get(key) === end) lastIn.delete(key) })
  lastIn.set(key, end)
  return p
}
async function makeBackup(o: NewCopy): Promise<BackupInfo> {
  const name = nameOf(o.now)
  const final = path.join(o.root, name)
  const staging = path.join(o.root, `.incompleto-${name}`)
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 }) // every conversation is in it: private to this user
  // Copies cut short by a kill. Only from a day ago or more: a newer one may still be in the making (an engine being replaced,
  // another computer on the same synced folder).
  const old = `.incompleto-${nameOf(new Date(o.now.getTime() - DAY))}`
  try {
    sweepPrivate(o.src.data)
    for (const n of fs.readdirSync(o.root)) if (/^\.incompleto-\d{4}-\d{2}-\d{2}_\d{6}$/.test(n) && n < old) {
      try { fs.rmSync(path.join(o.root, n), { recursive: true, force: true }) } catch { /* held by another program: the next copy tries again */ }
    }
    for (const [k, dir] of Object.entries(o.src)) {
      if (!fs.existsSync(dir)) continue
      if (k !== 'data') await copyFolder(dir, path.join(staging, k))
      else for (const item of DATA) {
        const s = path.join(dir, item), t = path.join(staging, k, item)
        if (!fs.existsSync(s)) continue
        fs.mkdirSync(path.dirname(t), { recursive: true })
        if (fs.statSync(s).isDirectory()) await copyFolder(s, t)
        else await copyBlanked(s, t) // engine.db, the only file in DATA
      }
    }
    const machine = machineId(o.src.data)
    const info: BackupInfo = { name, createdAt: o.now.getTime(), appVersion: o.appVersion, reason: o.reason, bytes: bytes(staging), ...(machine && { machine }) }
    fs.writeFileSync(path.join(staging, MANIFEST), JSON.stringify(info, null, 2))
    fs.rmSync(final, { recursive: true, force: true })
    fs.renameSync(staging, final)
    const hold = o.hold ?? pendingRestore(o.src.data ?? '') // the copy waiting to be restored never goes
    for (const old of ownBackups(o.root, o.src.data).slice(Math.max(1, o.keep))) {
      if (old.name === hold) continue
      try { fs.rmSync(path.join(o.root, old.name), { recursive: true, force: true }) } catch { /* the new copy is made; the next one tries again */ }
    }
    return info
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw e
  }
}

export function readBackupSettings(dataDir: string): BackupSettings {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dataDir, 'backup-settings.json'), 'utf8')) as Partial<BackupSettings>
    return { enabled: r.enabled !== false, folder: typeof r.folder === 'string' ? r.folder.trim() : '',
      keep: Number.isInteger(r.keep) && r.keep! >= 1 && r.keep! <= 60 ? r.keep! : DEFAULT_BACKUP.keep }
  } catch {
    return DEFAULT_BACKUP
  }
}
export function writeBackupSettings(dataDir: string, s: BackupSettings): void {
  writeDurable(path.join(dataDir, 'backup-settings.json'), JSON.stringify(s, null, 2))
}
/** Where copies go: the chosen folder (a synced drive, say), else `backups` beside the notes and chats. */
export const backupRoot = (s: BackupSettings, src: Sources) => (s.folder && !insideCopied(s.folder, src) ? s.folder : path.join(path.dirname(src.brain), 'backups'))
/** In a folder that is itself copied, a copy would hold itself, over and over, until the disk is full. */
const insideCopied = (folder: string, src: Sources) => [src.brain, ...DATA.map((d) => path.join(src.data, d))].some((d) => within(folder, d))

/** Asks for `name` to be restored at the next start. Nothing changes until then. */
export function stageRestore(dataDir: string, root: string, name: string): void {
  if (!NAME.test(name) || !manifest(path.join(root, name))) throw new Error(`no backup named ${name}`)
  fs.writeFileSync(path.join(dataDir, PENDING), JSON.stringify({ root, name }))
}
export const cancelRestore = (dataDir: string) => fs.rmSync(path.join(dataDir, PENDING), { force: true })
export function pendingRestore(dataDir: string): string | undefined {
  try {
    const n = (JSON.parse(fs.readFileSync(path.join(dataDir, PENDING), 'utf8')) as { name?: unknown }).name
    return typeof n === 'string' && NAME.test(n) ? n : undefined
  } catch {
    return undefined
  }
}

// --- putting copies in place: everything new is written beside the live data first, then only renames ---
const NEW = '.restore-new'
const OLD = '.restore-old'
const DB = ['engine.db', 'engine.db-wal', 'engine.db-shm']
const damagedMark = (now: Date) => `.damaged-${nameOf(now)}`
/** Where a live file waits, or stays, once replaced: engine.db<mark>, engine.db<mark>-wal. */
const aside = (live: string, mark: string) => live.replace(/(-wal|-shm)?$/, `${mark}$1`)
const remove = (f: string) => fs.rmSync(f, { recursive: true, force: true })
/** Everything a restore may replace. */
const livesOf = (src: Sources) => [...new Set([...DATA, ...DB])].map((f) => path.join(src.data, f)).concat(src.brain)

/** The live files go aside and their <live>.restore-new come in; a failure puts everything back. */
function swap(lives: string[], mark: string): void {
  const placed: string[] = []
  try {
    for (const l of lives) if (fs.existsSync(l)) fs.renameSync(l, aside(l, mark))
    for (const l of lives) if (fs.existsSync(l + NEW)) {
      fs.renameSync(l + NEW, l)
      placed.push(l)
    }
  } catch (e) {
    for (const l of placed) remove(l)
    unswap(lives, mark)
    throw e
  }
}
/** Undoes a swap that was cut, from what is on the disk. */
function unswap(lives: string[], mark: string): void {
  for (const l of lives) if (fs.existsSync(aside(l, mark))) {
    remove(l)
    fs.renameSync(aside(l, mark), l)
  }
}
/** The restored database, before it goes in: access and secrets as this machine has them now (from `live`, when it can be read). */
function adopt(file: string, live: string, now: number): void {
  const from = (read: (f: string) => Kept): Kept => { try { return read(live) } catch { return [] } }
  putAccess(file, from(readAccess), now)
  putSecrets(file, from(keepSecrets))
}
export const isDamaged = (e: unknown) => [11, 26].includes(sqliteCode(e) ?? 0) // CORRUPT, NOTADB: never busy, locked, full, no permission

/** The database cannot be opened: this computer's newest copy that is whole takes its place, or an empty one when it has none. Attachments
 *  and notes on the disk are newer and stay. The damaged file is kept as engine.db.damaged-<date>. The copy's date, null without one. */
export function replaceDamaged(o: { src: Sources; dataDir: string; now: Date }): number | null {
  const root = backupRoot(readBackupSettings(o.dataDir), o.src)
  const live = path.join(o.src.data, 'engine.db')
  let used: BackupInfo | undefined
  for (const b of ownBackups(root, o.dataDir)) {
    const from = path.join(root, b.name, 'data', 'engine.db')
    remove(live + NEW)
    if (!fs.existsSync(from)) continue
    fs.copyFileSync(from, live + NEW)
    if (!whole(live + NEW)) continue
    used = b
    break
  }
  if (!used) {
    remove(live + NEW)
    if (readBackupSettings(o.dataDir).folder && !fs.existsSync(root)) throw new Error('the backup folder is away') // a drive to plug in: not the same as having no copy
  } else adopt(live + NEW, live, o.now.getTime())
  let mark = damagedMark(o.now)
  while (fs.existsSync(aside(live, mark))) mark += '-2' // a restore put this one in a moment ago
  // Cut between the renames, the next start puts the damaged file back and comes here again, instead of opening an empty database.
  const marker = path.join(o.dataDir, PENDING)
  fs.writeFileSync(marker, JSON.stringify({ swapping: mark }), { flush: true })
  swap(DB.map((f) => path.join(o.src.data, f)), mark)
  fs.rmSync(marker, { force: true })
  failed(used ? 'db_replaced' : 'db_lost', true)
  return used?.createdAt ?? null
}
function whole(file: string): boolean {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file)
    return Object.values(db.prepare('PRAGMA quick_check(1)').get() ?? {})[0] === 'ok'
  } catch (e) {
    if (isDamaged(e)) return false
    throw e
  } finally {
    db?.close()
  }
}

/** What went wrong in a copy nobody was watching (at start, or the daily one), for the Backup page. */
let problem: { code: string; restore: boolean } | null = null
const failed = (code: string, restore: boolean) => ((problem = { code, restore }), { error: code })
const codeOf = (e: unknown): string => {
  const code = (e as NodeJS.ErrnoException).code
  return code === 'ENOSPC' || sqliteCode(e) === 13 /* FULL */ ? 'disk_full' : code && ['ENOENT', 'EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EEXIST', 'EINVAL'].includes(code) ? 'folder_unusable' : 'failed'
}

/** Before the database opens: a staged restore (after a safety copy of what it replaces, so it can be undone), else a
 *  copy when the app was updated since the last one (the data as the old version left it) or there is no copy yet. onCopy: a copy, which can take
 *  minutes, begins. Throws only when a restore cut halfway cannot be undone now: opening would then start an empty database. */
export async function backupAtStart(o: { src: Sources; dataDir: string; appVersion: string; now: Date; onCopy?(): void }): Promise<{ restored?: string; error?: string }> {
  sweepPrivate(o.src.data)
  let restoring = false
  let mark = OLD
  let swapping = false
  const marker = path.join(o.dataDir, PENDING)
  let staged: { root?: unknown; name?: unknown; swapping?: unknown } | undefined
  try {
    staged = JSON.parse(fs.readFileSync(marker, 'utf8'))
  } catch {}
  // The power went during the swap: back to how it was, and the restore runs again. Without that mark what is aside is only left over.
  if (typeof staged?.swapping === 'string') unswap(livesOf(o.src), staged.swapping)
  else for (const l of livesOf(o.src)) try { remove(aside(l, OLD)) } catch { /* held by another program: the next start tries again */ }
  try {
    const s = readBackupSettings(o.dataDir)
    // Copies made before they were private to this user.
    if (process.platform !== 'win32') for (const b of listBackups(backupRoot(s, o.src))) try { fs.chmodSync(path.join(backupRoot(s, o.src), b.name), 0o700) } catch { /* a drive without permissions */ }
    if (staged) {
      restoring = true
      const { root, name } = staged
      if (typeof root !== 'string' || typeof name !== 'string' || !NAME.test(name) || !manifest(path.join(root, name))
        || !Object.keys(o.src).some((k) => fs.existsSync(path.join(root, name, k)))) {
        fs.rmSync(marker, { force: true })
        return failed('restore_gone', true)
      }
      o.onCopy?.()
      try {
        await createBackup({ src: o.src, root, appVersion: o.appVersion, reason: 'before-restore', now: o.now, keep: s.keep + 1, hold: name })
      } catch (e) {
        if (!isDamaged(e)) throw e
        mark = damagedMark(o.now) // no copy can be made of a damaged file: what is replaced stays beside it, whole
      }
      const copy = path.join(root, name)
      for (const l of livesOf(o.src)) remove(aside(l, mark)) // all of them: undoing a cut swap would take an old leftover for the live one
      const lives = livesOf(o.src).filter((l) => fs.existsSync(path.join(copy, l === o.src.brain ? 'brain' : 'data')))
      for (const l of lives) {
        const from = l === o.src.brain ? path.join(copy, 'brain') : path.join(copy, 'data', path.basename(l))
        remove(l + NEW)
        if (fs.existsSync(from)) fs.cpSync(from, l + NEW, { recursive: true, filter: (s) => !fs.lstatSync(s).isSymbolicLink() }) // a copy has none; one edited by hand could lead anywhere
      }
      const db = path.join(o.src.data, 'engine.db')
      adopt(db + NEW, db, o.now.getTime())
      fs.writeFileSync(marker, JSON.stringify({ root, name, swapping: mark }), { flush: true })
      swapping = true
      swap(lives, mark)
      fs.rmSync(marker, { force: true })
      if (mark === OLD) for (const l of lives) try { remove(aside(l, OLD)) } catch { /* the next start tries again */ }
      return { restored: name }
    }
    if (!s.enabled) return {}
    const root = backupRoot(s, o.src)
    const latest = ownBackups(root, o.dataDir)[0]
    if (latest ? latest.appVersion !== o.appVersion : fs.existsSync(path.join(o.src.data!, 'engine.db'))) {
      o.onCopy?.()
      await createBackup({ src: o.src, root, appVersion: o.appVersion, reason: 'before-update', now: o.now, keep: s.keep })
    }
    return {}
  } catch (e) {
    failed(codeOf(e), restoring)
    if (restoring) {
      if (swapping && livesOf(o.src).some((l) => fs.existsSync(aside(l, mark)))) throw e // not all of it could be put back: the next start does
      fs.rmSync(marker, { force: true }) // one attempt: a restore that fails must not run on every start
      for (const l of livesOf(o.src)) try { remove(l + NEW) } catch { /* the next restore removes it */ }
    }
    return { error: (e as Error).message }
  }
}

/** Before the app rewrites rows by itself: a copy made now, even with the automatic ones off, or `had`, the one this rewrite made before it
 *  was cut short. Never just the newest: in a synced folder it may be another computer's. Throws without one. */
export async function freshBackup(o: { src: Sources; dataDir: string; appVersion: string; now: Date; had?: string }): Promise<BackupInfo> {
  const s = readBackupSettings(o.dataDir)
  const root = backupRoot(s, o.src)
  return listBackups(root).find((b) => b.name === o.had) ?? createBackup({ src: o.src, root, appVersion: o.appVersion, reason: 'before-update', now: o.now, keep: s.keep })
}

/** The daily copy, when it is on and due (none yet, or the newest is a day old). */
export async function backupIfDue(o: { src: Sources; dataDir: string; appVersion: string; now: Date }): Promise<BackupInfo | undefined> {
  const s = readBackupSettings(o.dataDir)
  if (!s.enabled) return undefined
  const root = backupRoot(s, o.src)
  const latest = ownBackups(root, o.dataDir)[0]
  if (latest && o.now.getTime() - latest.createdAt < DAY) return undefined
  try {
    const made = await createBackup({ src: o.src, root, appVersion: o.appVersion, reason: 'daily', now: o.now, keep: s.keep })
    if (!problem?.restore) problem = null
    return made
  } catch (e) {
    failed(codeOf(e), problem?.restore ?? false)
    throw e
  }
}

// --- local API: Configurações → Backup ------------------------------------------------------------
import type { Route } from './api.js'
import pkg from '../package.json' with { type: 'json' }

const srcOf = (dirs: { data: string; chats: string }): Sources => ({ data: dirs.data, brain: path.join(path.dirname(dirs.chats), 'brain') })
const view = (dirs: { data: string; chats: string }) => {
  const settings = readBackupSettings(dirs.data)
  const root = backupRoot(settings, srcOf(dirs))
  return { settings, root, backups: listBackups(root), pending: pendingRestore(dirs.data) ?? null, problem: problem?.code ?? null }
}
export const backupRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/backups$/, run: async (c) => ({ status: 200, body: view(c.dirs) }) },
  // { action: 'now' } | { action: 'settings', enabled, folder, keep } | { action: 'restore', name } | { action: 'cancel' }
  { method: 'POST', path: /^\/api\/backups$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as { action?: unknown; enabled?: unknown; folder?: unknown; keep?: unknown; name?: unknown }
    const { settings, root } = view(c.dirs)
    try {
      if (b.action === 'now') await createBackup({ src: srcOf(c.dirs), root, appVersion: pkg.version, reason: 'manual', now: new Date(), keep: settings.keep })
      else if (b.action === 'settings') {
        const folder = typeof b.folder === 'string' ? b.folder.trim() : settings.folder
        if (folder && !path.isAbsolute(folder)) return { status: 400, body: { error: 'folder_not_absolute' } }
        if (folder && insideCopied(folder, srcOf(c.dirs))) return { status: 400, body: { error: 'folder_inside_data' } }
        if (folder && folder !== settings.folder) {
          const probe = path.join(folder, `.teste-${process.pid}`)
          try {
            fs.mkdirSync(folder, { recursive: true })
            fs.writeFileSync(probe, '')
            fs.rmSync(probe)
          } catch {
            return { status: 400, body: { error: 'folder_unusable' } }
          }
        }
        writeBackupSettings(c.dirs.data, { enabled: typeof b.enabled === 'boolean' ? b.enabled : settings.enabled, folder,
          keep: Number.isInteger(b.keep) && (b.keep as number) >= 1 && (b.keep as number) <= 60 ? (b.keep as number) : settings.keep })
      } else if (b.action === 'restore' && typeof b.name === 'string') stageRestore(c.dirs.data, root, b.name)
      else if (b.action === 'cancel') cancelRestore(c.dirs.data)
      else return { status: 400, body: { error: 'bad_action' } }
    } catch (e) {
      return { status: 400, body: { error: codeOf(e) } }
    }
    problem = null
    return { status: 200, body: view(c.dirs) }
  } },
]
