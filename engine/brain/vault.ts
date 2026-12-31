// Second Brain core: a folder of Markdown notes (the source of truth, Obsidian-compatible) plus a per-project
// SQLite index (node:sqlite, ADR-006) with links, tags, FTS5 and the revision history used for provenance and rollback.
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { deflateSync, inflateSync } from 'node:zlib'
import { writeDurable } from '../durable.js'
import { findSecrets, type Finding, isInside, pastedSecret } from './secrets.js'
import { noteKeys, parseNote, renameLinks } from './markdown.js'
import { forLog } from '../redact.js'

/** user: through the local API (UI/CLI). agent: only with evidence from a recorded action. external: changed on disk by
 *  something else (Obsidian, an editor, an agent's own tools). unknown: already there when the folder was first indexed. */
/** A note an agent proposed. Written to the vault, as an 'agent' revision, only once approved. */
export interface KnowledgeProposal {
  id: number
  path: string
  content: string
  baseHash: string | null // the note's hash when proposed (an edit), or null (a new note)
  agentId: string
  taskId?: string
  conversationId?: string
  messageId?: string
  /** The agent's one line for the reviewer. */
  summary?: string
  status: 'pending' | 'approved' | 'rejected'
  createdAt: number
  decidedAt?: number
  reason?: string
}

export type AuthorKind = 'user' | 'agent' | 'external' | 'unknown'
export interface Author {
  kind: AuthorKind
  /** Display name of a shared-project member who wrote this revision (absent for the owner's own writes). */
  name?: string
  agentId?: string
  taskId?: string
  commitSha?: string
  /** The approved proposal that is the evidence for an 'agent' revision (it holds the conversation and message). */
  proposalId?: number
}
export type Action = 'import' | 'create' | 'edit' | 'rename' | 'delete' | 'rollback'

export class KnowledgeError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

/** Bigger files are left out of the index (a log or a dump in the vault is not a note). */
export const MAX_NOTE = 1024 * 1024

/** Versioned, append-only. Never edit a shipped entry: add the next one. */
export const MIGRATIONS: string[] = [
  `CREATE TABLE notes (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    hash TEXT NOT NULL,
    mtime INTEGER NOT NULL,
    size INTEGER NOT NULL,
    frontmatter TEXT NOT NULL DEFAULT '{}',
    deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX notes_path ON notes(path) WHERE deleted = 0;
  CREATE INDEX notes_name ON notes(name);
  CREATE INDEX notes_key ON notes(key);
  CREATE TABLE links (src INTEGER NOT NULL REFERENCES notes(id), dst TEXT NOT NULL, anchor TEXT, alias TEXT);
  CREATE INDEX links_src ON links(src);
  CREATE INDEX links_dst ON links(dst);
  CREATE TABLE tags (note_id INTEGER NOT NULL REFERENCES notes(id), tag TEXT NOT NULL, PRIMARY KEY (note_id, tag)) WITHOUT ROWID;
  CREATE INDEX tags_tag ON tags(tag);
  CREATE TABLE revisions (
    note_id INTEGER NOT NULL REFERENCES notes(id),
    rev INTEGER NOT NULL,
    path TEXT NOT NULL,
    hash TEXT,
    action TEXT NOT NULL,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'agent', 'external', 'unknown')),
    agent_id TEXT,
    task_id TEXT,
    commit_sha TEXT,
    created_at INTEGER NOT NULL,
    content BLOB,
    PRIMARY KEY (note_id, rev)
  );
  CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2');`,
  // 2: notes agents propose at the end of a turn; nothing reaches the vault before the user approves.
  `CREATE TABLE proposals (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL,
    content TEXT NOT NULL,
    base_hash TEXT,
    agent_id TEXT NOT NULL,
    task_id TEXT,
    conversation_id TEXT,
    message_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    reason TEXT
  );
  CREATE INDEX proposals_status ON proposals(status, id);
  ALTER TABLE revisions ADD COLUMN proposal_id INTEGER REFERENCES proposals(id);`,
  // 3: set once the first scan of the vault finished, so later files are 'external' even if that scan found none.
  // An index that already holds revisions has been scanned.
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  INSERT INTO meta SELECT 'scanned', '1' WHERE EXISTS (SELECT 1 FROM revisions);`,
  // 4: the agent's one line for the reviewer (what changed and why).
  `ALTER TABLE proposals ADD COLUMN summary TEXT;`,
]

/** Uploaded images live in attachments/: png, jpg, gif, webp (no svg: it can carry script), 5 MB decoded. */
export const MAX_ATTACHMENT = 5 * 1024 * 1024
export const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as const
type ImageExt = keyof typeof IMAGE_MIME

/** The image type by its first bytes (never by the name), or undefined. */
export function sniffImage(b: Buffer): ImageExt | undefined {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.length > 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'gif'
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return undefined
}

/** The note a [[target]] resolves to, as read() shows it: exact path key first, then the first note with that name by path. */
// Outer refs only in WHERE: the SQLite in Node 22 rejects them inside a subquery's ORDER BY ("no such column").
// Each '?' is its own parameter: pass the value once per occurrence (Node 22.16's node:sqlite rejects a reused ?1).
const RESOLVE = (dst: string) =>
  `COALESCE((SELECT r.id FROM notes r WHERE r.deleted = 0 AND r.key = ${dst} ORDER BY r.path LIMIT 1), (SELECT r.id FROM notes r WHERE r.deleted = 0 AND r.name = ${dst} ORDER BY r.path LIMIT 1))`

/** Brings the index to the latest schema, one transaction per step. Refuses an index written by a newer app. */
export function migrate(db: DatabaseSync, migrations: string[] = MIGRATIONS, label = 'knowledge index'): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
  const row = db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined
  if (!row) db.exec('INSERT INTO schema_version VALUES (0)')
  let v = row?.version ?? 0
  if (v > migrations.length) throw new Error(`${label}: schema version ${v} is newer than this app knows (${migrations.length}); update the app`)
  for (; v < migrations.length; v++) {
    db.exec('BEGIN')
    try {
      db.exec(migrations[v]!)
      db.prepare('UPDATE schema_version SET version = ?').run(v + 1)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return v
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

/**
 * The index file of a picked vault folder: one per folder, so two vaults' histories never mix. Case is folded only where
 * the disk folds it (Windows, macOS); elsewhere Notes/ and notes/ are two folders. An index named by the folded path
 * (older versions folded everywhere) is taken over by the first folder that opens it, so its history is not left behind.
 */
export function indexFile(dataDir: string, vault: string, platform = process.platform): string {
  const name = (p: string): string => path.join(dataDir, `knowledge-${createHash('sha256').update(p).digest('hex').slice(0, 12)}.sqlite`)
  const folded = name(path.resolve(vault).toLowerCase())
  if (platform === 'win32' || platform === 'darwin') return folded
  const file = name(path.resolve(vault))
  // A lowercase folder that exists may be the folded index's own vault (its name folds to itself): never take that over.
  if (file !== folded && !fs.existsSync(file) && fs.existsSync(folded) && !fs.existsSync(path.resolve(vault).toLowerCase())) for (const ext of ['', '-wal', '-shm']) if (fs.existsSync(folded + ext)) fs.renameSync(folded + ext, file + ext)
  return file
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
/** The file's text, or undefined when it is not UTF-8 (a Latin-1 note): writing it back would turn every accent into U+FFFD. */
function utf8(abs: string): string | undefined {
  try {
    return UTF8.decode(fs.readFileSync(abs))
  } catch {
    return undefined
  }
}

interface Row {
  id: number
  path: string
  hash: string
  mtime: number
  size: number
}

export interface NoteSummary {
  path: string
  title: string
  mtime: number
  tags: string[]
}

export interface SyncResult {
  added: number
  changed: number
  removed: number
  renamed: number
}

export interface Revision {
  rev: number
  path: string
  hash: string | null
  action: Action
  author: Author
  createdAt: number
}

/** Unsafe or unindexed names: hidden folders (.obsidian, .trash, .git), parents, Windows-reserved characters. */
function checkRel(rel: unknown): string {
  if (typeof rel !== 'string') throw new KnowledgeError('note path required', 400, { code: 'brain_path' })
  const r = rel.trim().replace(/\\/g, '/')
  const segs = r.split('/')
  if (!r.endsWith('.md') || r.length > 240 || /[<>:"|?*\x00-\x1f]/.test(r) || segs.some((s) => !s || s.startsWith('.') || /[. ]$/.test(s) || s === 'node_modules')) {
    throw new KnowledgeError(`invalid note path "${r.slice(0, 80)}": use a relative path like folder/name.md`, 400, { code: 'brain_path' })
  }
  return r
}

const changeSubs = new Set<(scope: string) => void>()
const changing = new Set<string>()

/** Tells open screens that a vault (its folder's name) or the memory ('memory') changed. A burst of writes is told once. */
export function announceChange(scope: string): void {
  if (changing.has(scope)) return
  changing.add(scope)
  setImmediate(() => {
    changing.delete(scope)
    for (const f of changeSubs) f(scope)
  })
}

export function onVaultChange(fn: (scope: string) => void): () => void {
  changeSubs.add(fn)
  return () => {
    changeSubs.delete(fn)
  }
}

export class Vault {
  readonly db: DatabaseSync
  private watcher?: fs.FSWatcher
  private timer?: NodeJS.Timeout

  constructor(
    readonly dir: string,
    dbFile: string,
  ) {
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    this.db = new DatabaseSync(dbFile)
    // journal_size_limit: a checkpoint shrinks the WAL back to 4 MB (it otherwise stays as big as the largest transaction).
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = 4194304')
    migrate(this.db)
    // Who of a shared project wrote a revision. Added outside MIGRATIONS: a newer version number would make the app before
    // this one refuse the whole vault, and an extra column is something it never notices.
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('revisions') WHERE name = 'author_name'").get()) this.db.exec('ALTER TABLE revisions ADD COLUMN author_name TEXT')
  }

  close(): void {
    this.watcher?.close()
    clearTimeout(this.timer)
    this.db.close()
  }

  // ---- disk ----

  /** Absolute path of a checked note path. A symlinked folder pointing out of the vault is refused. */
  private abs(rel: string): string {
    const abs = path.join(this.dir, ...rel.split('/'))
    let p = path.dirname(abs)
    while (!fs.existsSync(p)) p = path.dirname(p)
    if (!isInside(fs.realpathSync.native(p), fs.realpathSync.native(this.dir))) throw new KnowledgeError('note path leaves the vault', 400, { code: 'brain_path' })
    return abs
  }

  /** A written note's path as the disk spells it: on a case-insensitive disk 'Ideas/x.md' lands in the existing ideas/. */
  private onDisk(abs: string): string {
    return path.relative(fs.realpathSync.native(this.dir), fs.realpathSync.native(abs)).split(path.sep).join('/')
  }

  /** Every .md under the vault, skipping hidden folders, node_modules and links (never followed out of the vault). */
  private walk(): Map<string, fs.Stats> {
    const out = new Map<string, fs.Stats>()
    const visit = (d: string, prefix: string): void => {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(d, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue
        const full = path.join(d, e.name)
        if (e.isDirectory()) visit(full, `${prefix}${e.name}/`)
        else if (e.isFile() && e.name.endsWith('.md')) {
          try {
            out.set(prefix + e.name, fs.statSync(full))
          } catch {
            // gone between readdir and stat
          }
        }
      }
    }
    visit(this.dir, '')
    return out
  }

  /** Whole and on the disk (durable.ts): readers (Obsidian, the watcher) never see half a note. */
  private writeFile(abs: string, text: string): fs.Stats {
    writeDurable(abs, text)
    return fs.statSync(abs)
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN')
    try {
      const r = fn()
      this.db.exec('COMMIT')
      return r
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  // ---- index ----

  private live(rel: string): Row | undefined {
    return this.db.prepare('SELECT id, path, hash, mtime, size FROM notes WHERE path = ? AND deleted = 0').get(rel) as Row | undefined
  }

  /** The live note at that path, else the last one deleted there (its history is kept for rollback). */
  private anyRow(rel: string): (Row & { deleted: number }) | undefined {
    return this.db.prepare('SELECT id, path, hash, mtime, size, deleted FROM notes WHERE path = ? ORDER BY deleted ASC, id DESC LIMIT 1').get(rel) as (Row & { deleted: number }) | undefined
  }

  private mustLive(rel: string): Row {
    const row = this.live(rel)
    if (!row) throw new KnowledgeError(`no note at ${rel}`, 404)
    return row
  }

  /** Index one version of a note and record it as a revision. `id` undefined: a new note (or one deleted at that path). */
  private record(id: number | undefined, rel: string, text: string, st: fs.Stats, author: Author, action: Action): number {
    announceChange(path.basename(this.dir))
    const p = parseNote(text, rel)
    const { name, key } = noteKeys(rel)
    const hash = sha(text)
    const values = [rel, name, key, p.title, hash, Math.trunc(st.mtimeMs), st.size, JSON.stringify(p.frontmatter)] as const
    const reuse = id ?? (this.db.prepare('SELECT id FROM notes WHERE path = ? AND deleted = 1 ORDER BY id DESC LIMIT 1').get(rel) as { id: number } | undefined)?.id
    if (reuse !== undefined) this.db.prepare('UPDATE notes SET path = ?, name = ?, key = ?, title = ?, hash = ?, mtime = ?, size = ?, frontmatter = ?, deleted = 0 WHERE id = ?').run(...values, reuse)
    const noteId = reuse ?? Number(this.db.prepare('INSERT INTO notes (path, name, key, title, hash, mtime, size, frontmatter) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(...values).lastInsertRowid)
    this.unindex(noteId)
    const link = this.db.prepare('INSERT INTO links (src, dst, anchor, alias) VALUES (?, ?, ?, ?)')
    for (const l of p.links) link.run(noteId, l.target, l.anchor ?? null, l.alias ?? null)
    const tag = this.db.prepare('INSERT OR IGNORE INTO tags (note_id, tag) VALUES (?, ?)')
    for (const t of p.tags) tag.run(noteId, t)
    this.db.prepare('INSERT INTO notes_fts (rowid, title, body) VALUES (?, ?, ?)').run(noteId, p.title, p.body)
    this.revision(noteId, rel, hash, action, author, deflateSync(text))
    return noteId
  }

  private unindex(id: number): void {
    this.db.prepare('DELETE FROM links WHERE src = ?').run(id)
    this.db.prepare('DELETE FROM tags WHERE note_id = ?').run(id)
    this.db.prepare('DELETE FROM notes_fts WHERE rowid = ?').run(id)
  }

  private revision(id: number, rel: string, hash: string | null, action: Action, a: Author, content: Uint8Array | null): void {
    const { n } = this.db.prepare('SELECT COALESCE(MAX(rev), 0) AS n FROM revisions WHERE note_id = ?').get(id) as { n: number }
    this.db
      .prepare('INSERT INTO revisions (note_id, rev, path, hash, action, author_kind, author_name, agent_id, task_id, commit_sha, proposal_id, created_at, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, n + 1, rel, hash, action, a.kind, a.name ?? null, a.agentId ?? null, a.taskId ?? null, a.commitSha ?? null, a.proposalId ?? null, Date.now(), content)
  }

  private markDeleted(row: Row, author: Author): void {
    announceChange(path.basename(this.dir))
    this.db.prepare('UPDATE notes SET deleted = 1 WHERE id = ?').run(row.id)
    this.unindex(row.id)
    this.revision(row.id, row.path, null, 'delete', author, null)
  }

  /**
   * Incremental reindex against the disk: unchanged mtime+size is skipped, then the hash decides. Changes the app did not
   * make become 'external' revisions (never attributed to an agent); files found by a brand-new index are 'unknown'.
   * A file that vanished while another with the same content appeared is a rename, so its history follows it.
   */
  sync(): SyncResult {
    const disk = this.walk()
    const known = new Map((this.db.prepare('SELECT id, path, hash, mtime, size FROM notes WHERE deleted = 0').all() as unknown as Row[]).map((r) => [r.path, r]))
    const fresh = !this.db.prepare("SELECT 1 FROM meta WHERE key = 'scanned' UNION ALL SELECT 1 FROM revisions LIMIT 1").get()
    const author: Author = { kind: fresh ? 'unknown' : 'external' }
    const res: SyncResult = { added: 0, changed: 0, removed: 0, renamed: 0 }
    const created: { rel: string; text: string; hash: string; st: fs.Stats }[] = []
    this.tx(() => {
      for (const [rel, st] of disk) {
        const row = known.get(rel)
        known.delete(rel)
        if (st.size > MAX_NOTE) {
          // Grew past the limit: out of the index (history kept), like any other over-limit file.
          if (row) (this.markDeleted(row, author), res.removed++)
          continue
        }
        if (row && row.mtime === Math.trunc(st.mtimeMs) && row.size === st.size) continue
        let text: string
        try {
          text = fs.readFileSync(path.join(this.dir, ...rel.split('/')), 'utf8')
        } catch {
          continue
        }
        const hash = sha(text)
        if (row?.hash === hash) this.db.prepare('UPDATE notes SET mtime = ?, size = ? WHERE id = ?').run(Math.trunc(st.mtimeMs), st.size, row.id)
        else if (row) {
          this.record(row.id, rel, text, st, author, 'edit')
          res.changed++
        } else created.push({ rel, text, hash, st })
      }
      for (const row of known.values()) {
        const i = created.findIndex((c) => c.hash === row.hash)
        if (i >= 0) {
          const [c] = created.splice(i, 1)
          this.record(row.id, c!.rel, c!.text, c!.st, author, 'rename')
          res.renamed++
        } else {
          this.markDeleted(row, author)
          res.removed++
        }
      }
      for (const c of created) {
        this.record(undefined, c.rel, c.text, c.st, author, fresh ? 'import' : 'create')
        res.added++
      }
      this.db.exec("INSERT OR IGNORE INTO meta VALUES ('scanned', '1')")
    })
    // Only after changes. Criterion 11: the first scan of 10,000 notes left a 136 MB WAL next to a 147 MB index. Fold it in and empty it.
    if (res.added || res.changed || res.removed || res.renamed) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return res
  }

  /** Reindex shortly after the folder changes (Obsidian, an editor). The app's own writes are already indexed: no-ops. */
  watch(): void {
    const later = (ms: number): void => {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        try {
          this.sync()
        } catch (err) {
          console.warn(`[knowledge] reindex failed: ${forLog(err instanceof Error ? err.message : err)}`)
        }
      }, ms)
    }
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, (_e, file) => {
        if (file && /(^|[\\/])\.|\.tmp$/.test(String(file))) return
        later(200)
      })
      this.watcher.on('error', (err) => console.warn(`[knowledge] watcher stopped: ${forLog(err.message)}`))
      // macOS FSEvents goes live a moment after fs.watch returns; one catch-up scan covers edits made in that gap.
      later(1000)
    } catch (err) {
      console.warn(`[knowledge] no watcher (${forLog(err instanceof Error ? err.message : err)}); changes show up on the next reindex`)
    }
  }

  // ---- writes (each first records an outside change to the notes it touches, so nobody's text is lost unrecorded) ----

  /** Hashes the note on disk and records an outside edit or deletion of it. One file, not a vault scan. */
  private refresh(rel: string): void {
    const row = this.live(rel)
    if (!row) return
    const abs = path.join(this.dir, ...rel.split('/'))
    // A link that replaced the file is gone, as walk() sees it: never read through it (it may point out of the vault).
    const st = fs.lstatSync(abs, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size > MAX_NOTE) return this.tx(() => this.markDeleted(row, { kind: 'external' }))
    const text = fs.readFileSync(abs, 'utf8')
    if (sha(text) !== row.hash) this.tx(() => this.record(row.id, rel, text, st, { kind: 'external' }, 'edit'))
  }

  /** block findings always refuse; warn findings refuse unless forced. Nothing is logged or stored. */
  private guard(text: string, rel: string, force: boolean): void {
    if (Buffer.byteLength(text) > MAX_NOTE) throw new KnowledgeError(`note too large (max ${MAX_NOTE / 1024} KB)`, 413)
    const findings: Finding[] = findSecrets(text, rel)
    const blocked = findings.filter((f) => f.level === 'block' || !force)
    if (blocked.length > 0) throw new KnowledgeError('the note holds secret-looking text; remove it before saving', 422, { code: 'brain_secret', findings, canForce: blocked.every((f) => f.level === 'warn') })
  }

  create(relIn: unknown, text: string, author: Author = { kind: 'user' }, force = false): NoteSummary & { hash: string } {
    const rel = checkRel(relIn)
    this.guard(text, rel, force)
    const abs = this.abs(rel)
    this.refresh(rel)
    if (fs.existsSync(abs) || this.live(rel)) throw new KnowledgeError(`a note already exists at ${rel}`, 409, { code: 'brain_exists' })
    const st = this.writeFile(abs, text)
    const disk = this.onDisk(abs)
    this.tx(() => this.record(undefined, disk, text, st, author, 'create'))
    return this.summary(disk)
  }

  /** Saves only if the note on disk still has `expectedHash`; otherwise 409 with the current hash (nothing written). */
  edit(relIn: unknown, text: string, expectedHash: unknown, author: Author = { kind: 'user' }, force = false): NoteSummary & { hash: string } {
    const rel = checkRel(relIn)
    this.guard(text, rel, force)
    const abs = this.abs(rel)
    this.refresh(rel)
    const row = this.mustLive(rel)
    // ponytail: check-then-rename leaves a millisecond window for another program's write; a lock file would close it.
    if (row.hash !== expectedHash) throw new KnowledgeError(`${rel} changed since it was opened`, 409, { conflict: true, currentHash: row.hash })
    if (sha(text) !== row.hash) {
      if (utf8(abs) === undefined) throw new KnowledgeError(`${rel} is not UTF-8 text: save it as UTF-8 in your editor first, or its accents are lost`, 415, { code: 'brain_not_utf8' })
      const st = this.writeFile(abs, text)
      this.tx(() => this.record(row.id, rel, text, st, author, 'edit'))
    }
    return this.summary(rel)
  }

  /** Moves the note and rewrites [[links]] to it in other notes (each rewrite is a revision of that note). */
  rename(fromIn: unknown, toIn: unknown, author: Author = { kind: 'user' }): { path: string; updated: string[] } {
    const from = checkRel(fromIn)
    let to = checkRel(toIn)
    const fromAbs = this.abs(from)
    const toAbs = this.abs(to)
    this.refresh(from)
    const row = this.mustLive(from)
    if (from === to) return { path: to, updated: [] }
    // The file already at `to` may only be this note itself (a case-only rename on a case-insensitive disk).
    if (this.live(to) || (fs.existsSync(toAbs) && fs.realpathSync.native(toAbs) !== fs.realpathSync.native(fromAbs))) throw new KnowledgeError(`a note already exists at ${to}`, 409, { code: 'brain_exists' })
    const old = noteKeys(from)
    const resolve = (t: string): number | null => (this.db.prepare(`SELECT ${RESOLVE('?')} AS id`).get(t, t) as { id: number | null }).id
    // A plain [[name]] that resolves to another note with the same name (an earlier folder) is not ours to rewrite.
    const nameIsOurs = resolve(old.name) === row.id
    // The plain [[new name]] links of another note with that name: if the move sorts ours ahead of it, they get its path.
    const newName = noteKeys(to).name
    const owner = resolve(newName)
    const ownerRow = owner !== null && owner !== row.id ? (this.db.prepare('SELECT path FROM notes WHERE id = ?').get(owner) as { path: string }) : undefined
    const sources = [...this.backlinkRows({ id: row.id, ...old }), ...(owner !== null && ownerRow ? this.backlinkRows({ id: owner, name: newName, key: newName }) : [])].filter((s, i, all) => all.findIndex((o) => o.id === s.id) === i)
    for (const s of sources) if (s.id !== row.id) this.refresh(s.path)
    fs.mkdirSync(path.dirname(toAbs), { recursive: true })
    fs.renameSync(fromAbs, toAbs)
    to = this.onDisk(toAbs)
    const updated: string[] = []
    this.tx(() => {
      this.record(row.id, to, fs.readFileSync(toAbs, 'utf8'), fs.statSync(toAbs), author, 'rename')
      // Path-style links ([[folder/name]]) stay path-style; plain [[name]] links get the new file name, or the path when
      // that name now resolves to another note (moved behind a same-named note in an earlier folder).
      const pathStyle = to.replace(/\.md$/, '')
      const ours = resolve(newName) === row.id
      const plain = ours ? pathStyle.slice(pathStyle.lastIndexOf('/') + 1) : pathStyle
      const stolen = ours && ownerRow ? ownerRow.path.replace(/\.md$/, '') : undefined
      // One pass: a second one would match the rewritten [[folder/New]] again on a case-only rename (targets are lowercased).
      const replace = (t: string): string | undefined => (stolen && t === newName ? stolen : t === old.key && t.includes('/') ? pathStyle : t === old.key || (nameIsOurs && t === old.name) ? plain : undefined)
      for (const s of sources) {
        if (s.id !== row.id && !this.live(s.path)) continue // turned into a symlink or gone: never read through it
        const srcRel = s.id === row.id ? to : s.path
        const srcAbs = path.join(this.dir, ...srcRel.split('/'))
        const text = utf8(srcAbs)
        if (text === undefined) continue // gone, or not UTF-8: its links stay as they are rather than its accents being lost
        const next = renameLinks(text, replace)
        if (next === text) continue
        this.record(s.id, srcRel, next, this.writeFile(srcAbs, next), author, 'edit')
        updated.push(srcRel)
      }
    })
    return { path: to, updated }
  }

  /** Needs confirm === path. The file goes; its last content stays in the history, so rollback brings it back. */
  remove(relIn: unknown, confirm: unknown, author: Author = { kind: 'user' }): void {
    const rel = checkRel(relIn)
    if (confirm !== rel) throw new KnowledgeError('confirm by sending the note path')
    const abs = this.abs(rel)
    this.refresh(rel)
    const row = this.mustLive(rel)
    fs.rmSync(abs, { force: true })
    this.tx(() => this.markDeleted(row, author))
  }

  /** Writes revision `rev` back as a new revision (also restores a deleted note). Never rewrites history. */
  rollback(relIn: unknown, rev: number, expectedHash?: unknown, author: Author = { kind: 'user' }, force = false): NoteSummary & { hash: string } {
    const rel = checkRel(relIn)
    const abs = this.abs(rel)
    this.refresh(rel)
    const row = this.anyRow(rel)
    if (!row) throw new KnowledgeError(`no note at ${rel}`, 404)
    const r = this.db.prepare('SELECT content FROM revisions WHERE note_id = ? AND rev = ?').get(row.id, rev) as { content: Uint8Array | null } | undefined
    if (!r?.content) throw new KnowledgeError(`revision ${rev} of ${rel} has no content (missing or a deletion)`, 404)
    if (row.deleted ? fs.existsSync(abs) : expectedHash !== undefined && expectedHash !== row.hash) throw new KnowledgeError(`${rel} changed since it was opened`, 409, { conflict: true, currentHash: row.deleted ? null : row.hash })
    const text = inflateSync(r.content).toString('utf8')
    this.guard(text, rel, force) // an old revision may hold a secret the user has since removed
    const st = this.writeFile(abs, text)
    this.tx(() => this.record(row.id, rel, text, st, author, 'rollback'))
    return this.summary(rel)
  }

  // ---- reads ----

  private tagsOf(id: number): string[] {
    return (this.db.prepare('SELECT tag FROM tags WHERE note_id = ? ORDER BY tag').all(id) as { tag: string }[]).map((t) => t.tag)
  }

  private summary(rel: string): NoteSummary & { hash: string } {
    const r = this.db.prepare('SELECT id, path, title, mtime, hash FROM notes WHERE path = ? AND deleted = 0').get(rel) as { id: number; path: string; title: string; mtime: number; hash: string }
    return { path: r.path, title: r.title, mtime: r.mtime, hash: r.hash, tags: this.tagsOf(r.id) }
  }

  list(opts: { folder?: string; tag?: string; limit?: number; offset?: number } = {}, max = 200): { total: number; notes: NoteSummary[] } {
    const where = ['n.deleted = 0']
    const args: (string | number)[] = []
    if (opts.folder) {
      where.push("n.path LIKE ? ESCAPE '\\'")
      args.push(`${opts.folder.replace(/\\/g, '/').replace(/\/+$/, '').replace(/[%_\\]/g, '\\$&')}/%`)
    }
    if (opts.tag) {
      where.push('n.id IN (SELECT note_id FROM tags WHERE tag = ?)')
      args.push(opts.tag.replace(/^#/, '').toLowerCase())
    }
    const sql = `FROM notes n WHERE ${where.join(' AND ')}`
    const { total } = this.db.prepare(`SELECT count(*) AS total ${sql}`).get(...args) as { total: number }
    const rows = this.db.prepare(`SELECT n.id, n.path, n.title, n.mtime ${sql} ORDER BY n.path LIMIT ? OFFSET ?`).all(...args, page(opts.limit, max, max), Math.max(0, opts.offset ?? 0)) as { id: number; path: string; title: string; mtime: number }[]
    return { total, notes: rows.map((r) => ({ path: r.path, title: r.title, mtime: r.mtime, tags: this.tagsOf(r.id) })) }
  }

  /** The notes under `folder` as the last sync() left them in the index. Opening each file takes most of a second with hundreds of them. */
  indexed(folder: string): { path: string; title: string; mtime: number; hash: string; frontmatter: Record<string, unknown>; body: string }[] {
    const rows = this.db.prepare("SELECT n.path, n.title, n.mtime, n.hash, n.frontmatter, f.body FROM notes n JOIN notes_fts f ON f.rowid = n.id WHERE n.deleted = 0 AND n.path LIKE ? || '/%' ORDER BY n.path LIMIT 1000")
      .all(folder) as { path: string; title: string; mtime: number; hash: string; frontmatter: string; body: string }[]
    return rows.map((r) => ({ ...r, frontmatter: JSON.parse(r.frontmatter) as Record<string, unknown> }))
  }

  /** Notes with a [[link]] that resolves to `t` (same rule as read()). */
  private backlinkRows(t: { id: number; name: string; key: string }, except?: number): { id: number; path: string; title: string }[] {
    return this.db
      .prepare(`SELECT DISTINCT n.id, n.path, n.title FROM links l JOIN notes n ON n.id = l.src WHERE n.deleted = 0 AND l.dst IN (?, ?) AND n.id != ? AND ${RESOLVE('l.dst')} = ? ORDER BY n.path`)
      .all(t.name, t.key, except ?? -1, t.id) as { id: number; path: string; title: string }[]
  }

  /** Content from disk (the truth) and its hash, which the next edit must send back. */
  read(relIn: unknown) {
    const rel = checkRel(relIn)
    const abs = this.abs(rel)
    this.refresh(rel) // deleted or changed outside since the last scan: record it, so what is shown matches the index
    const row = this.mustLive(rel)
    const text = fs.readFileSync(abs, 'utf8')
    const { frontmatter } = this.db.prepare('SELECT frontmatter FROM notes WHERE id = ?').get(row.id) as { frontmatter: string }
    const resolve = this.db.prepare('SELECT path FROM notes WHERE deleted = 0 AND (key = ? OR name = ?) ORDER BY (key = ?) DESC, path LIMIT 1')
    const links = (this.db.prepare('SELECT dst, anchor, alias FROM links WHERE src = ?').all(row.id) as { dst: string; anchor: string | null; alias: string | null }[]).map((l) => ({
      target: l.dst,
      ...(l.anchor ? { anchor: l.anchor } : {}),
      ...(l.alias !== null ? { alias: l.alias } : {}),
      path: (resolve.get(l.dst, l.dst, l.dst) as { path: string } | undefined)?.path ?? null,
    }))
    return { ...this.summary(rel), hash: sha(text), content: text, frontmatter: JSON.parse(frontmatter) as Record<string, unknown>, links, backlinks: this.backlinkRows({ id: row.id, ...noteKeys(rel) }, row.id).map(({ path: p, title }) => ({ path: p, title })) }
  }

  backlinks(relIn: unknown): { path: string; title: string }[] {
    const rel = checkRel(relIn)
    const id = this.mustLive(rel).id
    return this.backlinkRows({ id, ...noteKeys(rel) }, id).map(({ path: p, title }) => ({ path: p, title }))
  }

  /** Words of `q` (operators stripped, each a prefix, all required), best first; snippets mark hits with « ». */
  search(q: string, opts: { limit?: number; offset?: number } = {}): { total: number; results: { path: string; title: string; snippet: string }[] } {
    const terms = q.match(/[\p{L}\p{N}_]+/gu) ?? []
    if (terms.length === 0) return { total: 0, results: [] }
    const match = terms.slice(0, 16).map((t) => `"${t}"*`).join(' ')
    const { total } = this.db.prepare('SELECT count(*) AS total FROM notes_fts WHERE notes_fts MATCH ?').get(match) as { total: number }
    const results = this.db
      .prepare("SELECT n.path, n.title, snippet(notes_fts, 1, '«', '»', '…', 16) AS snippet FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid WHERE notes_fts MATCH ? ORDER BY bm25(notes_fts, 5.0, 1.0) LIMIT ? OFFSET ?")
      .all(match, page(opts.limit, 20), Math.max(0, opts.offset ?? 0)) as { path: string; title: string; snippet: string }[]
    return { total, results }
  }

  /** History of the note at that path (live, or the last deleted there), newest first. */
  revisions(relIn: unknown): Revision[] {
    const rel = checkRel(relIn)
    const row = this.anyRow(rel)
    if (!row) throw new KnowledgeError(`no note at ${rel}`, 404)
    const rows = this.db.prepare('SELECT rev, path, hash, action, author_kind, author_name, agent_id, task_id, commit_sha, proposal_id, created_at FROM revisions WHERE note_id = ? ORDER BY rev DESC').all(row.id) as Record<string, string | number | null>[]
    return rows.map((r) => ({
      rev: Number(r.rev),
      path: String(r.path),
      hash: r.hash === null ? null : String(r.hash),
      action: r.action as Action,
      author: { kind: r.author_kind as AuthorKind, ...(r.author_name ? { name: String(r.author_name) } : {}), ...(r.agent_id ? { agentId: String(r.agent_id) } : {}), ...(r.task_id ? { taskId: String(r.task_id) } : {}), ...(r.commit_sha ? { commitSha: String(r.commit_sha) } : {}), ...(r.proposal_id ? { proposalId: Number(r.proposal_id) } : {}) },
      createdAt: Number(r.created_at),
    }))
  }

  /** The history a member of a shared project reads: of a note that is there, and nothing from before it was deleted, unless the
   *  owner brought that very note back. */
  memberRevisions(relIn: unknown): Revision[] {
    const rel = checkRel(relIn)
    this.abs(rel)
    this.refresh(rel)
    this.mustLive(rel)
    const all = this.revisions(rel)
    const cut = all.findIndex((r, i) => r.action === 'delete' && all[i - 1]?.action !== 'rollback')
    return cut < 0 ? all : all.slice(0, cut)
  }

  /** One version of it: not one that holds what looks like a password or key, which the owner may have taken out since. */
  memberRevisionContent(relIn: unknown, rev: number): string {
    if (!this.memberRevisions(relIn).some((r) => r.rev === rev)) throw new KnowledgeError(`no revision ${rev} of this note`, 404)
    const text = this.revisionContent(relIn, rev)
    // Looser than what refuses a save (DB_PASSWORD=…, "a senha é …"), line by line; the version that is live now they read anyway.
    const live = sha(text) === this.mustLive(checkRel(relIn)).hash
    if (!live && (findSecrets(text, checkRel(relIn)).length || text.split('\n').some((l) => pastedSecret(l) !== null))) throw new KnowledgeError('that version holds secret-looking text: only the owner sees it', 403, { code: 'brain_old_secret' })
    return text
  }

  revisionContent(relIn: unknown, rev: number): string {
    const rel = checkRel(relIn)
    const row = this.anyRow(rel)
    const r = row && (this.db.prepare('SELECT content FROM revisions WHERE note_id = ? AND rev = ?').get(row.id, rev) as { content: Uint8Array | null } | undefined)
    if (!r?.content) throw new KnowledgeError(`revision ${rev} of ${rel} has no content`, 404)
    return inflateSync(r.content).toString('utf8')
  }

  /** Notes and resolved [[links]] between them; `missing` adds links to notes that do not exist yet. Derived, no model. */
  graph(opts: { folder?: string; tag?: string; missing?: boolean; limit?: number } = {}) {
    const { notes, total } = this.list(opts, 5000)
    const ids = new Map((this.db.prepare('SELECT id, path FROM notes WHERE deleted = 0').all() as { id: number; path: string }[]).map((r) => [r.path, r.id]))
    const keep = new Set(notes.map((n) => ids.get(n.path)!))
    const nodes: { id: string; path?: string; title: string; tags?: string[]; missing?: true }[] = notes.map((n) => ({ id: String(ids.get(n.path)), path: n.path, title: n.title, tags: n.tags }))
    const edges = new Set<string>()
    const rows = this.db
      .prepare(`SELECT DISTINCT l.src AS src, ${RESOLVE('l.dst')} AS dst FROM links l`)
      .all() as { src: number; dst: number | null }[]
    for (const r of rows) if (r.dst !== null && keep.has(r.src) && keep.has(r.dst) && r.src !== r.dst) edges.add(`${r.src}>${r.dst}`)
    if (opts.missing) {
      const miss = this.db
        .prepare('SELECT DISTINCT l.src AS src, l.dst AS dst FROM links l JOIN notes s ON s.id = l.src AND s.deleted = 0 WHERE NOT EXISTS (SELECT 1 FROM notes n WHERE n.deleted = 0 AND (n.key = l.dst OR n.name = l.dst))')
        .all() as { src: number; dst: string }[]
      const seen = new Set<string>()
      for (const m of miss) {
        if (!keep.has(m.src)) continue
        if (!seen.has(m.dst)) nodes.push({ id: `missing:${m.dst}`, title: m.dst, missing: true })
        seen.add(m.dst)
        edges.add(`${m.src}>missing:${m.dst}`)
      }
    }
    return { nodes, edges: [...edges].map((e) => ({ source: e.slice(0, e.indexOf('>')), target: e.slice(e.indexOf('>') + 1) })), truncated: total > notes.length }
  }

  /**
   * Up to `k` short snippets for an agent's prompt (ADR-019): any word of 4+ letters matches, best first. Never whole
   * notes, never the vault. Same FTS index as search(), so outside edits are in once the watcher has run. A note whose
   * text looks like it holds a secret (any level, e.g. written from outside the app) is never quoted.
   */
  context(q: string, k = 3): { path: string; title: string; snippet: string }[] {
    const terms = [...new Set((q.match(/[\p{L}\p{N}_]{4,}/gu) ?? []).map((t) => t.toLowerCase()))].slice(0, 12)
    if (terms.length === 0) return []
    const rows = this.db
      .prepare("SELECT n.path, n.title, notes_fts.title || '\n' || notes_fts.body AS text, snippet(notes_fts, 1, '', '', '…', 12) AS snippet FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid WHERE notes_fts MATCH ? ORDER BY bm25(notes_fts, 5.0, 1.0) LIMIT ?")
      .all(terms.map((t) => `"${t}"*`).join(' OR '), k * 4) as { path: string; title: string; text: string; snippet: string }[]
    return rows.filter((r) => findSecrets(r.text, r.path).length === 0).slice(0, k).map(({ path: p, title, snippet }) => ({ path: p, title, snippet }))
  }

  /** path → hash of every live note: what the agent could have seen when its turn started (base of its edit proposals). */
  hashes(): Map<string, string> {
    return new Map((this.db.prepare('SELECT path, hash FROM notes WHERE deleted = 0').all() as { path: string; hash: string }[]).map((r) => [r.path, r.hash]))
  }

  // ---- proposals: an agent's note waits here until the user approves it; only then is it written as an 'agent' revision ----

  /** Refuses secret-looking text (even warn-level: a proposal cannot be forced), a no-op and a duplicate pending one. */
  /**
   * `seen`: hashes() taken when the turn started. The base is the version the agent could have seen then, so a change
   * made while it worked (or a note that appeared meanwhile) makes the approval 409 instead of overwriting it.
   */
  propose(input: { path: unknown; content: string; agentId: string; taskId?: string; conversationId?: string; messageId?: string; summary?: string; seen?: Map<string, string> }): KnowledgeProposal {
    const rel = checkRel(input.path)
    this.guard(input.content, rel, false)
    this.abs(rel)
    this.refresh(rel)
    const live = this.live(rel)
    if (live?.hash === sha(input.content)) throw new KnowledgeError(`${rel} already has this content`, 409)
    if (this.db.prepare("SELECT 1 FROM proposals WHERE status = 'pending' AND path = ? AND content = ?").get(rel, input.content)) throw new KnowledgeError(`the same note is already waiting for approval (${rel})`, 409)
    const id = this.db
      .prepare('INSERT INTO proposals (path, content, base_hash, agent_id, task_id, conversation_id, message_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(rel, input.content, (input.seen ? input.seen.get(rel) : live?.hash) ?? null, input.agentId, input.taskId ?? null, input.conversationId ?? null, input.messageId ?? null,
        input.summary?.trim().slice(0, 500) || null, Date.now()).lastInsertRowid
    announceChange(path.basename(this.dir))
    return this.proposal(Number(id))
  }

  proposal(id: number): KnowledgeProposal {
    const r = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as Record<string, string | number | null> | undefined
    if (!r) throw new KnowledgeError(`no proposal ${id}`, 404)
    const opt = (k: string, v: string | number | null | undefined) => (v === null || v === undefined ? {} : { [k]: v })
    return {
      id: Number(r.id),
      path: String(r.path),
      content: String(r.content),
      baseHash: r.base_hash === null ? null : String(r.base_hash),
      agentId: String(r.agent_id),
      status: r.status as KnowledgeProposal['status'],
      createdAt: Number(r.created_at),
      ...opt('taskId', r.task_id),
      ...opt('conversationId', r.conversation_id),
      ...opt('messageId', r.message_id),
      ...opt('summary', r.summary),
      ...opt('decidedAt', r.decided_at),
      ...opt('reason', r.reason),
    }
  }

  /** Newest first, pending ones before decided ones (or only one status). */
  proposals(status?: string, limit = 100): KnowledgeProposal[] {
    const rows = (status
      ? this.db.prepare('SELECT id FROM proposals WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, page(limit, 100))
      : this.db.prepare("SELECT id FROM proposals ORDER BY status != 'pending', id DESC LIMIT ?").all(page(limit, 100))) as { id: number }[]
    return rows.map((r) => this.proposal(r.id))
  }

  private pending(id: number): KnowledgeProposal {
    const p = this.proposal(id)
    if (p.status !== 'pending') throw new KnowledgeError(`proposal ${id} was already ${p.status}`, 409, { code: 'brain_done' })
    return p
  }

  /**
   * Writes the proposal exactly as proposed (the user edits it afterwards as their own revision), attributed to the agent
   * with the proposal as evidence. A new note is refused if one appeared at that path; an edit, if the note changed since.
   */
  /** `content`: the person's edit of the proposed text, saved right after as their own revision (the agent's stays in the history). */
  approve(id: number, force = false, content?: string): { proposal: KnowledgeProposal; note: NoteSummary & { hash: string } } {
    const p = this.pending(id)
    if (content !== undefined) this.guard(content, p.path, force) // refuse before anything is written
    const author: Author = { kind: 'agent', agentId: p.agentId, proposalId: p.id, ...(p.taskId ? { taskId: p.taskId } : {}) }
    let note = p.baseHash === null ? this.create(p.path, p.content, author, force) : this.edit(p.path, p.content, p.baseHash, author, force)
    this.db.prepare("UPDATE proposals SET status = 'approved', decided_at = ? WHERE id = ?").run(Date.now(), id)
    if (content !== undefined && content !== p.content) note = this.edit(note.path, content, note.hash, { kind: 'user' }, force)
    return { proposal: this.proposal(id), note }
  }

  // ---- attachments: images for notes and cards, under attachments/ (not notes: never indexed) ----

  /** Saves an image with a unique name; the type comes from its bytes and must match the name's extension. */
  writeAttachment(nameIn: unknown, base64: unknown): { path: string } {
    if (typeof nameIn !== 'string' || typeof base64 !== 'string') throw new KnowledgeError('file name and content required')
    if (base64.length > Math.ceil(MAX_ATTACHMENT / 3) * 4) throw new KnowledgeError('image is larger than 5 MB', 413, { code: 'brain_image' })
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new KnowledgeError('content is not base64')
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.length > MAX_ATTACHMENT) throw new KnowledgeError('image is larger than 5 MB', 413, { code: 'brain_image' })
    const kind = sniffImage(bytes)
    if (!kind) throw new KnowledgeError('only png, jpg, gif and webp images are accepted', 415, { code: 'brain_image' })
    const base = nameIn.replace(/\\/g, '/').split('/').pop() ?? ''
    const dot = base.lastIndexOf('.')
    const claimed = dot < 0 ? '' : base.slice(dot + 1).toLowerCase().replace('jpeg', 'jpg')
    if (claimed !== '' && claimed !== kind) throw new KnowledgeError(`file content is ${kind}, not .${claimed}`, 415, { code: 'brain_image' })
    // Letters, digits, dash and underscore only; the unique prefix also rules out device names and hidden files.
    const stem = (dot < 0 ? base : base.slice(0, dot)).replace(/[^\w-]+/g, '-').slice(0, 60) || 'image'
    const rel = `attachments/${Date.now().toString(36)}-${randomBytes(4).toString('hex')}-${stem}.${kind}`
    const abs = path.join(this.dir, ...rel.split('/'))
    const dir = path.dirname(abs)
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new KnowledgeError('attachments folder is a link')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(abs, bytes, { flag: 'wx', flush: true })
    return { path: rel }
  }

  /** A checked attachment path: attachments/<one safe name>.<image ext>, a real file (not a link) inside the vault. */
  private attachmentAbs(relIn: unknown): { abs: string; ext: ImageExt; size: number } {
    const rel = typeof relIn === 'string' ? relIn.trim().replace(/\\/g, '/') : ''
    const m = /^attachments\/([\w-][\w.-]*)\.(png|jpg|gif|webp)$/.exec(rel)
    if (!m || m[1]!.includes('..') || rel.length > 240 || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(m[1]!)) throw new KnowledgeError(`invalid attachment path "${rel.slice(0, 80)}"`)
    const abs = path.join(this.dir, ...rel.split('/'))
    const st = fs.lstatSync(abs, { throwIfNoEntry: false })
    if (st?.isSymbolicLink()) throw new KnowledgeError('attachment is a link')
    if (!st?.isFile()) throw new KnowledgeError(`no attachment at ${rel}`, 404)
    return { abs, ext: m[2] as ImageExt, size: st.size }
  }

  /** `member`: someone the project is shared with. A folder the owner linked elsewhere is theirs to look into, not a member's. */
  readAttachment(relIn: unknown, member = false): { base64: string; mime: string } {
    const dir = path.join(this.dir, 'attachments')
    // Before the file is looked for: the answer never tells a member which names are in there.
    if (member && fs.existsSync(dir) && !isInside(fs.realpathSync.native(dir), fs.realpathSync.native(this.dir))) throw new KnowledgeError('attachments folder is a link')
    const { abs, ext, size } = this.attachmentAbs(relIn)
    // A file put there outside the app can be any size: never load it whole (it stays deletable).
    if (size > MAX_ATTACHMENT) throw new KnowledgeError('image is larger than 5 MB', 413)
    return { base64: fs.readFileSync(abs).toString('base64'), mime: IMAGE_MIME[ext] }
  }

  deleteAttachment(relIn: unknown): void {
    fs.rmSync(this.attachmentAbs(relIn).abs, { force: true })
  }

  /** Live note paths whose title (or file name) is `title`, case ignored: how "save to the brain" finds a note by name. */
  findByTitle(title: string): string[] {
    const t = title.trim().toLowerCase()
    if (!t) return []
    return (this.db.prepare('SELECT path FROM notes WHERE deleted = 0 AND (lower(title) = ? OR name = ?) ORDER BY path').all(t, t) as { path: string }[]).map((r) => r.path)
  }

  reject(id: number, reason?: unknown): KnowledgeProposal {
    this.pending(id)
    this.db.prepare("UPDATE proposals SET status = 'rejected', decided_at = ?, reason = ? WHERE id = ?").run(Date.now(), typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : null, id)
    announceChange(path.basename(this.dir))
    return this.proposal(id)
  }

  stats(): { notes: number; links: number; tags: number; revisions: number; pending: number; dbBytes: number } {
    const one = (sql: string): number => Number((this.db.prepare(sql).get() as { n: number }).n)
    return {
      notes: one('SELECT count(*) AS n FROM notes WHERE deleted = 0'),
      links: one('SELECT count(*) AS n FROM links'),
      tags: one('SELECT count(DISTINCT tag) AS n FROM tags'),
      revisions: one('SELECT count(*) AS n FROM revisions'),
      pending: one("SELECT count(*) AS n FROM proposals WHERE status = 'pending'"),
      dbBytes: one('SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()'),
    }
  }
}

function page(v: number | undefined, def: number, max = 200): number {
  return Number.isFinite(v) && v! > 0 ? Math.min(max, Math.trunc(v!)) : def
}

const openVaults = new Map<string, Vault>()

/** Opens or reuses the cached Vault for a scope (`<dirname(chats)>/brain/<scope>` + `<data>/brain/<scope>.sqlite`). */
export function openVault(dirs: { data: string; chats: string }, scope: string): Vault {
  const key = `${dirs.data}\0${scope}`
  let v = openVaults.get(key)
  if (!v) {
    v = new Vault(path.join(path.dirname(dirs.chats), 'brain', scope), path.join(dirs.data, 'brain', `${scope}.sqlite`))
    v.sync()
    v.watch()
    openVaults.set(key, v)
  }
  return v
}

/** Closes cached vaults (all of them, or only those opened under `dataDir`). */
export function closeVaults(dataDir?: string): void {
  const prefix = dataDir === undefined ? undefined : `${dataDir}\0`
  for (const [k, v] of openVaults) {
    if (prefix === undefined || k.startsWith(prefix)) {
      v.close()
      openVaults.delete(k)
    }
  }
}
