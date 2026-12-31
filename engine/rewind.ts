// "Editar a partir daqui" with files: every check before any write, a backup capture, exact bytes written only for
// the paths the rewound turns touched, byte-for-byte verify, roll back from the backup on failure, and undo while the
// files are still what we wrote. One conversation at a time, holding the folder's root lock throughout.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Route } from './api.js'
import { capture, cpRow, LIMITS, lstat, parseJson as parse, rawOf, relTo, retryGitBusy, rowRepo, zsplit, type BigFile } from './checkpoint.js'
import type { Db } from './db.js'
import { GitError, real, repoEnv, type Git, type Repo } from './gitexec.js'
import { ACTIVE_TURN, type Checkpoint, Crash, failpoint, type Facts, type Rewind, type RewindPreview } from './model.js'
import { forLog } from './redact.js'
import { folderKey, many, one, overlaps, within } from './rows.js'

export type RewindPath = { path: string; blob: string | null; mode: string; wrote: string | null }
type RewindError = { code: string; paths?: string[] }
type RewindFacts = Pick<Facts, 'rewindSet' | 'rewindDone' | 'rewindUndone' | 'cpRaw'>
type Blocker = RewindPreview['blockers'][number]
type NotTracked = RewindPreview['notTracked'][number]
export type Rewinder = { kick(): void /* after a committed conversation.rewind / rewind.undo, and at boot */; idle(): Promise<void> }

/** Every file-system call of a restore goes through here, so tests can make a path busy on any OS. */
export type Io = {
  lstat(p: string): Promise<fs.Stats>
  unlink(p: string): Promise<void>
  readFile(p: string): Promise<Buffer>
  writeFile(p: string, b: Buffer): Promise<void>
  rename(a: string, b: string): Promise<void>
  mkdir(p: string): Promise<unknown>
  chmod(p: string, mode: number): Promise<void>
  realpath(p: string): Promise<string>
}
export const fsIo: Io = { lstat: (p) => fs.promises.lstat(p), unlink: (p) => fs.promises.unlink(p), readFile: (p) => fs.promises.readFile(p),
  writeFile: (p, b) => fs.promises.writeFile(p, b), rename: (a, b) => fs.promises.rename(a, b),
  mkdir: (p) => fs.promises.mkdir(p, { recursive: true }), chmod: (p, m) => fs.promises.chmod(p, m), realpath: (p) => fs.promises.realpath(p) }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const busyErr = (e: unknown) => ['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException)?.code ?? '')
/** Real EBUSY/EPERM (an editor or antivirus holding the file) get 3 more tries, 100 ms apart. */
async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++)
    try {
      return await fn()
    } catch (e) {
      if (i >= 3 || !busyErr(e)) throw e
      await sleep(100)
    }
}
class RestoreError extends Error {
  constructor(readonly code: 'locked' | 'io', readonly paths: string[]) {
    super(code)
  }
}
const stat = (p: string) => fs.statSync(p, { throwIfNoEntry: false })

type Entry = { mode: string; blob: string }
/** path -> {mode, blob} of a whole tree. ponytail: full listing; a pathspec list when A is small would be faster on huge repos. */
async function treeMap(git: Git, repo: Repo, commit: string): Promise<Map<string, Entry>> {
  const m = new Map<string, Entry>()
  for (const e of zsplit((await retryGitBusy(() => git.run(['ls-tree', '-r', '-z', '--full-tree', commit], { cwd: repo.root, env: repoEnv(repo) }))).stdout)) {
    const x = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(e)
    if (x) m.set(x[3]!, { mode: x[1]!, blob: x[2]! })
  }
  return m
}
/** Current clean blob id of each path (filters on, as Git would store it), null when absent. Writes no object. */
async function currentIds(git: Git, repo: Repo, paths: string[], raw = false): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>()
  const files = paths.filter((p) => lstat(path.join(repo.root, p))?.isFile())
  for (const p of paths) out.set(p, null)
  if (files.length) {
    const ids = (await retryGitBusy(() => git.run(['hash-object', ...(raw ? ['--no-filters'] : []), '--stdin-paths'], { cwd: repo.root, env: repoEnv(repo),
      input: files.join('\n') + '\n' }))).stdout.toString().trim().split(/\r?\n/)
    files.forEach((p, i) => out.set(p, ids[i] ?? null))
  }
  return out
}

/** The exact bytes of `p` in `commit`: the raw record, else the clean blob or its smudged form by the index size rule. */
export async function bytesFor(git: Git, db: Db, repo: Repo, commit: string, p: string, blob: string): Promise<Buffer> {
  const o = { cwd: repo.root, env: repoEnv(repo) }
  const raw = one<{ blob: string }>(db, 'SELECT blob FROM cp_raw WHERE commit_id = ? AND path = ?', commit, p)
  if (raw) return (await retryGitBusy(() => git.run(['cat-file', 'blob', raw.blob], o))).stdout
  const plain = (await retryGitBusy(() => git.run(['cat-file', 'blob', blob], o))).stdout
  if (repo.shadow) return plain // shadow trees store the bytes as they were
  const filtered = (await retryGitBusy(() => git.run(['cat-file', '--filters', `${commit}:${p}`], o))).stdout
  if (plain.equals(filtered)) return plain
  // "LF committed, LF on disk, autocrlf=true": the real index saw the plain size for this very blob.
  // ponytail: one ls-files per path; batch when A > 200 is measured slow.
  const dbg = (await retryGitBusy(() => git.run(['ls-files', '-z', '-s', '--debug', '--', p], o))).stdout.toString('utf8')
  const m = /^\d+ ([0-9a-f]+) \d\t[^\0]*\0[\s\S]*?size: (\d+)/.exec(dbg)
  return m && m[1] === blob && Number(m[2]) === plain.length && Number(m[2]) !== filtered.length ? plain : filtered
}

type Turn = { id: string; conversation_id: string; created_at: number; rowid: number; cwd: string }
type Analysis = { turn: Turn; repo: Repo | null; rows: Checkpoint[]; A: string[]; before: Map<string, Entry>; now: Map<string, string | null>[]
  notTracked: NotTracked[]; blockers: Blocker[] }

/** Which of `paths` Git ignored under the rules of `tree`: its .gitignore files, written to a temp folder, plus info/exclude
 *  and core.excludesFile as they are now. ponytail: an agent's edit of info/exclude is not seen; snapshot it if that shows up. */
async function ignoredIn(git: Git, repo: Repo, tree: Map<string, Entry>, paths: string[]): Promise<string[]> {
  const tmp = path.join(git.dirs.checkpoints, 'tmp', randomUUID())
  fs.mkdirSync(tmp, { recursive: true })
  try {
    const rules = [...tree].filter(([p, e]) => path.posix.basename(p) === '.gitignore' && e.mode.startsWith('100'))
    if (rules.length) { // "<id> blob <size>\n<bytes>\n" per file
      const out = (await retryGitBusy(() => git.run(['cat-file', '--batch'], { cwd: repo.root, env: repoEnv(repo), input: rules.map(([, e]) => e.blob).join('\n') + '\n' }))).stdout
      let at = 0
      for (const [p] of rules) {
        const nl = out.indexOf(10, at)
        const size = Number(/ blob (\d+)$/.exec(out.subarray(at, nl).toString())?.[1] ?? NaN)
        if (nl < 0 || !(size >= 0)) throw new Error('cat-file --batch')
        fs.mkdirSync(path.join(tmp, path.dirname(p)), { recursive: true })
        fs.writeFileSync(path.join(tmp, p), out.subarray(nl + 1, nl + 1 + size))
        at = nl + 2 + size
      }
    }
    // check-ignore refuses literal pathspecs; a name starting with ':' fails the call, so the rewind is refused (safe).
    const r = await retryGitBusy(() => git.run(['check-ignore', '--no-index', '--stdin', '-z'], { cwd: tmp, env: { GIT_DIR: repo.gitDir, GIT_WORK_TREE: tmp },
      input: paths.join('\0') + '\0', ok: [0, 1], magic: true }))
    return zsplit(r.stdout)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

/** What a rewind from turnId would rewrite and everything that stops it. Writes nothing to the repo, no objects. */
export async function analyze(db: Db, git: Git, turnId: string): Promise<Analysis> {
  const turn = one<Turn>(db, 'SELECT t.id, t.conversation_id, t.created_at, t.rowid, c.cwd FROM turns t JOIN conversations c ON c.id = t.conversation_id WHERE t.id = ?', turnId)
  if (!turn) throw new Error('no turn')
  const U = many<{ id: string }>(db, `SELECT id FROM turns WHERE conversation_id = ? AND kind <> 'compact' AND rowid >= ? ORDER BY rowid`, turn.conversation_id, turn.rowid)
  const rows = U.map((u) => cpRow(db, u.id))
  const a: Analysis = { turn, repo: null, rows: [], A: [], before: new Map(), now: [], notTracked: [], blockers: [] }
  // From the previous app: its snapshots also hold what the person changed between two turns, so going back could lose it.
  if (rows.some((r) => r?.skip === 'imported')) return { ...a, blockers: [{ path: '', why: 'imported' }] }
  const bad = rows.find((r) => !r || r.state !== 'ok' || !r.before || !r.after)
  if (bad !== undefined || !rows.length) return { ...a, blockers: [{ path: '', why: 'no_checkpoint' }] }
  const ok = rows as Checkpoint[]
  const repo = rowRepo(ok[0]!)
  const root = repo.root
  // The project changed folder since (or in the middle): these files are the old folder's.
  const at = await git.repoOf(turn.cwd)
  const here = repo.shadow || 'skip' in at ? real(turn.cwd) : at.root
  if ((repo.shadow || !('skip' in at) ? folderKey(here) !== folderKey(root) : !within(here, real(root))) || ok.some((r) => folderKey(r.root) !== folderKey(root)))
    return { ...a, blockers: [{ path: '', why: 'folder_changed' }] }
  const ids = U.map((u) => u.id)
  const q = ids.map(() => '?').join(',')
  const tf = many<{ path: string; old_path: string | null }>(db, `SELECT path, old_path FROM turn_files WHERE turn_id IN (${q})`, ...ids)
  const A = [...new Set(tf.flatMap((f) => (f.old_path ? [f.path, f.old_path] : [f.path])))].sort()
  // Edit/create targets the checkpoints never saw (ignored by Git): listed, never touched.
  const targets = many<{ target: string }>(db, `SELECT target FROM tool_calls WHERE turn_id IN (${q}) AND verb IN ('edit','create') AND target IS NOT NULL`, ...ids)
    .flatMap((t) => t.target.split(', ')).map((t) => relTo(root, path.resolve(real(turn.cwd), t))).filter((p): p is string => !!p)
  const big = ok.flatMap((r) => parse<BigFile[]>(r.big, []))
  const secret = [...new Set(ok.flatMap((r) => parse<string[]>(r.secret, [])))]
  const inA = new Set(A)
  const nt = new Map<string, NotTracked['why']>()
  for (const b of big) nt.set(b.path, 'big')
  for (const s of secret) if (!nt.has(s)) nt.set(s, 'secret')
  for (const t of targets) if (!inA.has(t) && !nt.has(t)) nt.set(t, 'ignored')
  const notTracked = [...nt].map(([p, why]) => ({ path: p, why }))
  const blockers: Blocker[] = []
  const seen = new Set<string>()
  const block = (why: string, ps: Iterable<string>) => {
    for (const p of ps) {
      const k = `${why}\0${p}`
      if (!seen.has(k)) {
        seen.add(k)
        blockers.push({ path: p, why })
      }
    }
  }
  const res = { ...a, repo, rows: ok, A, notTracked, blockers }
  if (!A.length) return res

  // big: inside A or a tool target, or a big file whose size/mtime changed across the rewound captures.
  const sizes = new Map<string, Set<string>>()
  for (const b of big) sizes.set(b.path, (sizes.get(b.path) ?? new Set()).add(`${b.size}:${b.mtimeMs}`))
  const targetSet = new Set(targets)
  block('big', big.map((b) => b.path).filter((p) => inA.has(p) || targetSet.has(p) || sizes.get(p)!.size > 1))

  const before = await treeMap(git, repo, ok[0]!.before!)
  const after = await treeMap(git, repo, ok.at(-1)!.after!)
  res.before = before
  block('gitlink', A.filter((p) => before.get(p)?.mode === '160000' || after.get(p)?.mode === '160000'))
  block('symlink', A.filter((p) => before.get(p)?.mode === '120000' || after.get(p)?.mode === '120000' || lstat(path.join(root, p))?.isSymbolicLink()))
  // On disk, absent from "before" because Git ignored it then (a turn dropped the rule, or ran add -f): it may predate the
  // turns and no restore point has its bytes, so deleting it could lose the person's file.
  const fresh = A.filter((p) => !before.has(p) && lstat(path.join(root, p)))
  if (fresh.length) block('ignored', await ignoredIn(git, repo, before, fresh))

  // Two names that differ only in case (in A or next to it in the trees) are one file on Windows and macOS:
  // deleting one would delete the other.
  const byCase = new Map<string, Set<string>>()
  for (const p of [...A, ...before.keys(), ...after.keys()]) byCase.set(p.toLowerCase(), (byCase.get(p.toLowerCase()) ?? new Set()).add(p))
  block('case_rename', A.filter((p) => byCase.get(p.toLowerCase())!.size > 1))

  const realRoot = real(root)
  const inWay: string[] = [], outside: string[] = []
  for (const p of A) {
    const full = path.join(root, p)
    const st = lstat(full)
    const wantFile = before.has(p)
    if (st?.isDirectory()) inWay.push(p) // a folder where a file goes, or a folder we would have to delete
    if (wantFile) for (let d = path.dirname(full); within(d, root) && folderKey(d) !== folderKey(root); d = path.dirname(d)) {
      const s = stat(d)
      if (s && !s.isDirectory()) inWay.push(p)
    }
    let d = path.dirname(full)
    while (!stat(d) && within(d, root)) d = path.dirname(d)
    if (!stat(d) || !within(real(d), realRoot)) outside.push(p)
  }
  block('dir_in_way', inWay)
  block('outside', outside)

  for (let k = 0; k + 1 < ok.length; k++) {
    const between = zsplit((await retryGitBusy(() => git.run(['diff-tree', '-r', '--name-only', '-z', ok[k]!.after!, ok[k + 1]!.before!], { cwd: root, env: repoEnv(repo) }))).stdout)
    block('changed_between', between.filter((p) => inA.has(p)))
  }

  // changed_after: what is on disk now vs what the last rewound turn left.
  // A restore point holds the bytes as they are for a file whose filter was off (gitexec.ts filtersOff), else as Git stores them.
  res.now = [await currentIds(git, repo, A), await currentIds(git, repo, A, true)]
  const afterIds = new Map(A.map((p) => [p, after.get(p)?.blob ?? null]))
  block('changed_after', A.filter((p) => !res.now.some((ids) => ids.get(p) === afterIds.get(p)) && !lstat(path.join(root, p))?.isDirectory()))

  const others = many<{ id: string; root: string }>(db, `SELECT t.id, cp.root FROM turns t JOIN checkpoints cp ON cp.turn_id = t.id
    WHERE t.conversation_id <> ? AND (t.ended_at >= ? OR t.state IN (${[...ACTIVE_TURN].map((s) => `'${s}'`).join(',')}))`, turn.conversation_id, turn.created_at)
  for (const o of others.filter((o) => o.root && overlaps(o.root, root)))
    block('other_conversation', many<{ path: string; old_path: string | null }>(db, 'SELECT path, old_path FROM turn_files WHERE turn_id = ?', o.id)
      .flatMap((f) => (f.old_path ? [f.path, f.old_path] : [f.path])).map((p) => relTo(root, path.resolve(o.root, p))).filter((p): p is string => !!p && inA.has(p)))

  const active = many<{ cwd: string }>(db, `SELECT c.cwd FROM turns t JOIN conversations c ON c.id = t.conversation_id
    WHERE t.state IN (${[...ACTIVE_TURN].map((s) => `'${s}'`).join(',')})`)
  if (active.some((x) => overlaps(real(x.cwd), root))) blockers.push({ path: '', why: 'busy_folder' })
  return res
}

/** Writes each path to its target (deletes first, files and links only), then verifies byte for byte. Idempotent. */
async function restore(git: Git, db: Db, io: Io, repo: Repo, commit: string, targets: RewindPath[]): Promise<RewindPath[]> {
  const root = repo.root
  const realRoot = await io.realpath(root)
  const failed: string[] = []
  let locked = false
  const step = async (p: string, fn: () => Promise<void>) => {
    try {
      await retry(fn)
    } catch (e) {
      if (e instanceof Crash) throw e
      failed.push(p)
      locked ||= busyErr(e)
    }
  }
  const parentInside = async (full: string) => {
    let d = path.dirname(full)
    for (;;) {
      try {
        return within(await io.realpath(d), realRoot)
      } catch {
        if (!within(path.dirname(d), root) || path.dirname(d) === d) return false
        d = path.dirname(d)
      }
    }
  }
  const bytes = new Map<string, Buffer>()
  for (const t of targets) if (t.blob) bytes.set(t.path, await bytesFor(git, db, repo, commit, t.path, t.blob))
  let ops = 0
  const mid = () => { if (++ops === 1) failpoint('rewind.mid_restore') }
  for (const t of targets.filter((x) => !x.blob)) {
    const full = path.join(root, t.path)
    await step(t.path, async () => {
      const st = await io.lstat(full).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e })
      if (!st) return
      if (st.isDirectory() || !(await parentInside(full))) throw Object.assign(new Error('not a file'), { code: 'EISDIR' })
      await io.unlink(full)
    })
    mid()
  }
  for (const t of targets.filter((x) => x.blob)) {
    const full = path.join(root, t.path)
    await step(t.path, async () => {
      if (!(await parentInside(full))) throw Object.assign(new Error('outside'), { code: 'EOUTSIDE' })
      await io.mkdir(path.dirname(full))
      const tmp = path.join(path.dirname(full), `.${path.basename(full)}.${randomUUID().slice(0, 8)}.tmp`)
      await io.writeFile(tmp, bytes.get(t.path)!)
      if (process.platform !== 'win32') await io.chmod(tmp, t.mode === '100755' ? 0o755 : 0o644)
      try {
        await io.rename(tmp, full)
      } catch (e) {
        await fs.promises.rm(tmp, { force: true })
        throw e
      }
    })
    mid()
  }
  // Verify: exact bytes where we wrote, nothing where we deleted.
  for (const t of targets) {
    if (failed.includes(t.path)) continue
    const full = path.join(root, t.path)
    const now = await io.readFile(full).catch(() => null)
    if (t.blob ? !now || !now.equals(bytes.get(t.path)!) : now !== null || !!lstat(full)) failed.push(t.path)
  }
  if (failed.length) throw new RestoreError(locked ? 'locked' : 'io', failed.sort())
  const written = targets.filter((t) => t.blob).map((t) => t.path)
  const ids = written.length ? (await retryGitBusy(() => git.run(['hash-object', '-w', '--no-filters', '--stdin-paths'], { cwd: root, env: repoEnv(repo),
    input: written.join('\n') + '\n' }))).stdout.toString().trim().split(/\r?\n/) : []
  const wrote = new Map(written.map((p, i) => [p, ids[i] ?? null]))
  return targets.map((t) => ({ ...t, wrote: t.blob ? wrote.get(t.path) ?? null : null }))
}

const targetsOf = (tree: Map<string, Entry>, A: string[]): RewindPath[] =>
  A.map((p) => ({ path: p, blob: tree.get(p)?.blob ?? null, mode: tree.get(p)?.mode ?? '100644', wrote: null }))

export function createRewinder(d: { db: Db; facts: RewindFacts; git: Git; io?: Io }): Rewinder {
  const { db, facts, git } = d
  const io = d.io ?? fsIo
  let running: Promise<void> | null = null
  let again = false

  async function rollback(row: Rewind, repo: Repo, A: string[], err: RestoreError) {
    try {
      await restore(git, db, io, repo, row.backup!, targetsOf(await treeMap(git, repo, row.backup!), A))
      facts.rewindSet(row.batch_id, { state: 'failed', error: { code: err.code, paths: err.paths } })
    } catch (e) {
      if (e instanceof Crash) throw e
      facts.rewindSet(row.batch_id, { state: 'failed', error: { code: 'rollback_failed', paths: e instanceof RestoreError ? e.paths : err.paths } })
    }
  }

  async function finish(row: Rewind, repo: Repo, before: string, targets: RewindPath[]) {
    try {
      const done = await restore(git, db, io, repo, before, targets)
      facts.rewindSet(row.batch_id, { state: 'restoring', paths: done })
    } catch (e) {
      if (!(e instanceof RestoreError)) throw e
      return rollback(row, repo, targets.map((t) => t.path), e)
    }
    failpoint('rewind.before_done')
    facts.rewindDone(row.batch_id)
  }

  async function check(row: Rewind) {
    let a: Analysis
    try {
      a = await analyze(db, git, row.turn_id)
    } catch (e) {
      if (e instanceof Crash) throw e
      return facts.rewindSet(row.batch_id, { state: 'refused', error: { code: e instanceof GitError && e.code === 'untrusted' ? 'untrusted' : 'error' } })
    }
    if (a.blockers.length) {
      const code = a.blockers[0]!.why
      return facts.rewindSet(row.batch_id, { state: 'refused', error: { code, paths: a.blockers.filter((b) => b.why === code && b.path).map((b) => b.path) } })
    }
    if (!a.A.length || !a.repo) {
      facts.rewindSet(row.batch_id, { state: 'restoring', paths: [] })
      failpoint('rewind.before_done')
      return facts.rewindDone(row.batch_id)
    }
    const repo = a.repo
    const cap = await capture(git, repo, { parentFromRef: {}, ref: a.turn.conversation_id, budgetMs: LIMITS.otherMs * 3,
      rawOf: (c) => rawOf(db, c) })
    if ('skip' in cap) return facts.rewindSet(row.batch_id, { state: 'refused', error: { code: 'no_backup' } })
    if (!cap.reused && cap.raw.length) facts.cpRaw(cap.commit, cap.raw)
    // The backup must hold every path exactly as checked (an ignore rule added since would leave one out).
    const backup = await treeMap(git, repo, cap.commit)
    const lost = a.A.filter((p) => !a.now.some((ids) => ids.get(p) === (backup.get(p)?.blob ?? null)))
    if (lost.length) return facts.rewindSet(row.batch_id, { state: 'refused', error: { code: 'changed_after', paths: lost } })
    failpoint('cp.after_backup')
    const targets = targetsOf(a.before, a.A)
    facts.rewindSet(row.batch_id, { state: 'restoring', backup: cap.commit, paths: targets })
    await finish({ ...row, backup: cap.commit }, repo, a.rows[0]!.before!, targets)
  }

  async function resume(row: Rewind) { // boot: a restore cut mid-way runs again (idempotent)
    const cp = cpRow(db, row.turn_id)
    if (!cp?.before || !row.backup) return facts.rewindSet(row.batch_id, { state: 'failed', error: { code: 'rollback_failed' } })
    await finish(row, rowRepo(cp), cp.before, parse<RewindPath[]>(row.paths, []).map((t) => ({ ...t, wrote: null })))
  }

  async function undo(row: Rewind) {
    const cp = cpRow(db, row.turn_id)
    const paths = parse<RewindPath[]>(row.paths, [])
    if (!cp || !row.backup) return facts.rewindSet(row.batch_id, { state: 'failed', error: { code: 'rollback_failed' } })
    const repo = rowRepo(cp)
    const back = targetsOf(await treeMap(git, repo, row.backup), paths.map((p) => p.path))
    // Every path must still be ours: what the rewind wrote, what it meant to write (a failed one may have stopped before
    // or after any path), or the backup (an undo cut mid-way, or a roll back that did put it back). Anything else is the
    // person's or an agent's later work, and the undo touches nothing.
    const failed = parse<RewindError | null>(row.error, null)?.code === 'rollback_failed'
    const cur = await currentIds(git, repo, paths.map((p) => p.path), true)
    const changed: string[] = []
    for (const [i, p] of paths.entries()) {
      if (p.wrote && cur.get(p.path) === p.wrote) continue
      const full = path.join(repo.root, p.path), now = await io.readFile(full).catch(() => null)
      const is = async (commit: string | null, blob: string | null) =>
        blob ? !!commit && !!now?.equals(await bytesFor(git, db, repo, commit, p.path, blob)) : now === null && !lstat(full)
      if (!(await is(row.backup, back[i]!.blob)) && (p.wrote || !(await is(cp.before, p.blob)))) changed.push(p.path)
    }
    if (changed.length) return facts.rewindSet(row.batch_id, { state: failed ? 'failed' : 'done', error: { code: 'changed_after_rewind', paths: changed } })
    try {
      await restore(git, db, io, repo, row.backup, back)
    } catch (e) {
      if (!(e instanceof RestoreError)) throw e
      return facts.rewindSet(row.batch_id, { state: 'failed', error: { code: 'rollback_failed', paths: e.paths } })
    }
    facts.rewindUndone(row.batch_id)
  }

  async function step(batchId: string) {
    const r0 = one<Rewind>(db, 'SELECT * FROM rewinds WHERE batch_id = ?', batchId)
    if (!r0) return
    await git.locked(`root:${folderKey(r0.root ?? '')}`, async () => {
      const row = one<Rewind>(db, 'SELECT * FROM rewinds WHERE batch_id = ?', batchId)!
      try {
        if (row.state === 'checking') await check(row)
        else if (row.state === 'restoring') await resume(row)
        else if (row.state === 'undoing') await undo(row)
      } catch (e) {
        if (e instanceof Crash) throw e
        console.error('[rewind]', forLog(e))
        const now = one<Rewind>(db, 'SELECT * FROM rewinds WHERE batch_id = ?', batchId)!
        facts.rewindSet(batchId, now.state === 'checking' ? { state: 'refused', error: { code: 'error' } } : { state: 'failed', error: { code: 'rollback_failed' } })
      }
    })
  }

  async function loop() {
    try {
      do {
        again = false
        const open = many<{ batch_id: string }>(db, `SELECT batch_id FROM rewinds WHERE state IN ('checking','restoring','undoing') ORDER BY created_at, rowid`)
        for (const r of open) await step(r.batch_id) // one conversation at a time
      } while (again)
    } catch (e) {
      if (!(e instanceof Crash)) console.error('[rewind]', forLog(e))
    } finally {
      running = null
    }
  }

  return {
    kick() {
      if (running) return void (again = true)
      running = git.track(Promise.resolve().then(loop)) // async start: `running` is set before loop's finally clears it
    },
    idle: async () => { while (running) await running },
  }
}

// --- route: the preview -----------------------------------------------------------------------------------

type Out = { status: number; body?: unknown; headers?: Record<string, string> }

export async function preview(db: Db, git: Git, conversationId: string, messageId: string): Promise<Out> {
  const d = one<{ turn_id: string }>(db, `SELECT turn_id FROM deliveries WHERE conversation_id = ? AND message_id = ? AND turn_id IS NOT NULL
    ORDER BY created_at DESC, rowid DESC LIMIT 1`, conversationId, messageId)
  if (!d) return { status: 404, body: { error: 'not_found' } }
  let a: Analysis
  try {
    a = await analyze(db, git, d.turn_id)
  } catch (e) {
    if (e instanceof Crash) throw e
    return { status: 200, body: { turnId: d.turn_id, files: [], notTracked: [], canFiles: false, why: 'error', blockers: [] } satisfies RewindPreview }
  }
  const body: RewindPreview = { turnId: d.turn_id, files: a.A, notTracked: a.notTracked, canFiles: !a.blockers.length,
    ...(a.blockers[0] && { why: a.blockers[0].why }), blockers: a.blockers }
  return { status: 200, body }
}

export const rewindRoutes: Route[] = [{
  method: 'GET',
  path: /^\/api\/conversations\/([^/]+)\/rewind$/,
  async run(c, _req, url, m) {
    const id = m[1]!
    const messageId = url.searchParams.get('messageId')
    if (!messageId) return { status: 400, body: { error: 'bad_query' } }
    if (!one(c.db, 'SELECT 1 FROM conversations WHERE id = ?', id)) return { status: 404, body: { error: 'not_found' } }
    return preview(c.db, c.git, id, messageId)
  },
}]
