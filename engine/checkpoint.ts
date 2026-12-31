// Restore points: the folder's tree before and after each turn (and after outward tools) as commits on one hidden ref
// per conversation, through a temp copy of the real index. The person's index, HEAD, branches, stash and config are
// never touched; only objects and refs/<brand>/cp/* are written. A checkpoint never fails a turn: problems become skips.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BRAND } from '../shared/brand.js'
import type { Clock } from './clock.js'
import type { Db } from './db.js'
import { GitError, real, repoEnv, type Git, type Repo } from './gitexec.js'
import { type Checkpoint, Crash, type Facts, type TurnFileRow } from './model.js'
import { forLog } from './redact.js'
import { folderKey, many, one } from './rows.js'

export type Checkpoints = {
  /** After claimStart, before the write (not compact). onRead: the folder's files are safe, so the write may go; the rest is ours. */
  beforeTurn(turnId: string, onRead?: () => void): Promise<void>
  afterTool(turnId: string, toolId: string): void // outward tool end: async, coalesced
  afterTurn(turnId: string): Promise<void> // any outcome
}
export const LIMITS = { paths: 5000, bigBytes: 25 * 1024 * 1024, bigList: 50, totalBytes: 100 * 1024 * 1024, beforeMs: 5000, otherMs: 10_000, slowRuns: 2 }
export const REF_PREFIX = `refs/${BRAND.id}/cp/`
const EMAIL = `checkpoint@${BRAND.id}.invalid`
const IDENTITY = { GIT_AUTHOR_NAME: BRAND.name, GIT_AUTHOR_EMAIL: EMAIL, GIT_COMMITTER_NAME: BRAND.name, GIT_COMMITTER_EMAIL: EMAIL }
// Untracked files that look like credentials are never captured (so never restored), and the file preview never shows one.
export const SECRET = new RegExp(String.raw`(^|/)(\.env[^/]*|id_(rsa|ed25519)[^/]*|\.npmrc|\.git-credentials|[._]netrc|\.pypirc|kubeconfig`
  + String.raw`|[^/]*\.(pem|key|p12|pfx|jks|keystore)|[^/]*\.tfstate(\.[^/]*)?|[^/]*(credentials|service[-_]account)[^/]*\.json`
  + String.raw`|secrets?\.(json|ya?ml|toml)|\.docker/config\.json)$|(^|/)\.(ssh|aws|kube|gnupg)/`, 'i')

export type BigFile = { path: string; size: number; mtimeMs: number }
export type RawRow = { path: string; blob: string }
export type CpSkip = 'no_git' | 'untrusted' | 'too_many' | 'too_big' | 'slow' | 'error'
export type Captured = { commit: string; tree: string; big: BigFile[]; secret: string[]; raw: RawRow[]; reused: boolean }
type CpFacts = Pick<Facts, 'cpOpen' | 'cpSet' | 'cpRaw' | 'toolCp'>

export const zsplit = (b: Buffer): string[] => b.toString('utf8').split('\0').filter((s) => s !== '')
/** Stats without following a link; undefined when nothing is there. */
export const lstat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })
/** p relative to root with '/' separators; null when outside root or root itself. */
export function relTo(root: string, p: string): string | null {
  const r = path.relative(root, p)
  return !r || r.startsWith('..') || path.isAbsolute(r) ? null : r.split(path.sep).join('/')
}
const sameRaw = (a: RawRow[], b: RawRow[]) => {
  const k = (x: RawRow[]) => x.map((r) => `${r.path}\0${r.blob}`).sort().join('\n')
  return k(a) === k(b)
}
export const rawOf = (db: Db, commit: string): RawRow[] => many<RawRow>(db, 'SELECT path, blob FROM cp_raw WHERE commit_id = ?', commit)
export const cpRow = (db: Db, turnId: string): Checkpoint | undefined => one<Checkpoint>(db, 'SELECT * FROM checkpoints WHERE turn_id = ?', turnId)
/** The Repo a checkpoint row was taken in. */
export function rowRepo(r: Pick<Checkpoint, 'git_dir' | 'root' | 'shadow'>): Repo {
  let commonDir = r.git_dir // a linked worktree's git dir names the shared one in "commondir"
  try {
    commonDir = path.resolve(r.git_dir, fs.readFileSync(path.join(r.git_dir, 'commondir'), 'utf8').trim())
  } catch {}
  return { root: r.root, gitDir: r.git_dir, commonDir, shadow: r.shadow === 1 }
}
export function refName(conversationId: string): string {
  if (!/^[\w-][\w.-]*$/.test(conversationId) || conversationId.includes('..') || conversationId.endsWith('.lock')) throw new Error('bad ref id')
  return REF_PREFIX + conversationId
}
const opts = (repo: Repo, more: Record<string, string> = {}) => ({ cwd: repo.root, env: { ...repoEnv(repo), ...more } })
const LOCK_ERR_RE = /\.lock\b|unable to create.*lock|another git process|cannot lock ref|could not lock|permission denied|resource busy|resource temporarily unavailable/i
const FS_BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN'])
const LOCK_BACKOFF_MS = [50, 100, 200, 400, 800] as const
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref())

/** True when a Git call or index copy failed due to transient lock contention (index.lock, ref lock, Windows EBUSY/EPERM). */
export function isGitBusy(e: unknown): boolean {
  if (e instanceof GitError) return e.code === 'failed' && LOCK_ERR_RE.test(e.stderr)
  const code = (e as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && FS_BUSY_CODES.has(code)
}

/** Retries a Git/index operation on transient lock contention with exponential backoff, bounded by `leftMs()`. */
export async function retryGitBusy<T>(fn: () => Promise<T> | T, leftMs?: () => number): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (i >= LOCK_BACKOFF_MS.length || !isGitBusy(e)) throw e
      const delay = LOCK_BACKOFF_MS[i]!
      if (leftMs && leftMs() <= delay) throw e
      await sleep(delay)
    }
  }
}

/** Copies an index with its time: Git trusts a file's stat only when the file is older than the index, so a copy stamped
 *  now (Linux) would hide a same-size edit made in the second of the last index write. */
function copyIndex(from: string, to: string): void {
  fs.copyFileSync(from, to)
  const st = fs.statSync(from)
  // Floor to whole ms so sub-ms rounding never stamps the copy later than the original.
  fs.utimesSync(to, new Date(Math.floor(st.atimeMs)), new Date(Math.floor(st.mtimeMs)))
}

const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/
/** Tip of the conversation's chain, or null. Read from disk when it is there: each Git process costs up to 150 ms on Windows. */
export async function tip(git: Git, repo: Repo, conversationId: string, left?: () => number): Promise<string | null> {
  try {
    const id = fs.readFileSync(path.join(repo.commonDir, refName(conversationId)), 'utf8').trim()
    if (COMMIT.test(id)) return id
  } catch {} // packed, another ref format, or no ref yet: Git knows
  const r = await retryGitBusy(() => git.run(['rev-parse', '--verify', '-q', `${refName(conversationId)}^{commit}`], { ...opts(repo), timeoutMs: left?.(), ok: [0, 1] }), left)
  return r.code === 0 ? r.stdout.toString().trim() : null
}

/** Two Git calls at once. Both end before a failure goes on: the temp index cannot be removed under a running one. */
async function both<A, B>(a: A, b: B): Promise<[Awaited<A>, Awaited<B>]> {
  const r = await Promise.allSettled([a, b])
  for (const x of r) if (x.status === 'rejected') throw x.reason
  return Promise.all([a, b])
}

const trees = new Map<string, string>() // commit -> tree of the last captures (never changes)
function keepTree(commit: string, tree: string): string {
  if (trees.size >= 500) trees.delete(trees.keys().next().value!)
  trees.set(commit, tree)
  return tree
}

/** An index that may list a repository inside this one: its mode (160000) in the file, or the entries kept in another file. */
const MAY_NEST = /\0\0\xe0\0|link/
/** One snapshot of the working tree: list, size/secret filter, add into a temp index, write-tree, raw blobs, commit + ref.
 *  Serialized per common dir; the budget starts once the lock is held. raw: false skips the exact-bytes records (display-only captures).
 *  onRead: called once every file of the folder was read; nothing after it looks at the folder. */
export function capture(git: Git, repo: Repo, o: { parent?: string | null; parentFromRef?: { fallback?: string | null }; ref?: string; budgetMs: number; raw?: boolean; onRead?: () => void
  rawOf?: (commit: string) => RawRow[] }): Promise<Captured | { skip: CpSkip }> {
  return git.locked(`cp:${folderKey(repo.commonDir)}`, async () => {
    const deadline = Date.now() + o.budgetMs
    const rem = () => deadline - Date.now()
    const left = () => {
      const t = rem()
      if (t <= 0) throw new GitError('timeout')
      return t
    }
    const tmp = path.join(git.dirs.checkpoints, 'tmp')
    fs.mkdirSync(tmp, { recursive: true })
    const index = path.join(tmp, `${randomUUID()}.index`)
    const g = (args: string[], x: { input?: string; magic?: boolean; ok?: number[]; env?: Record<string, string>; noFilters?: Repo } = {}) =>
      retryGitBusy(() => git.run(args, { ...opts(repo, { GIT_INDEX_FILE: index, ...x.env }), timeoutMs: left(), input: x.input, magic: x.magic, ok: x.ok, noFilters: x.noFilters }), rem)
    const noFilters = repo.shadow ? undefined : repo
    const out = async (args: string[], x?: Parameters<typeof g>[1]) => (await g(args, x)).stdout.toString().trim()
    try {
      const real = path.join(repo.gitDir, 'index')
      await retryGitBusy(() => {
        if (fs.existsSync(real)) copyIndex(real, index)
        else if (fs.existsSync(`${real}.lock`)) throw Object.assign(new Error('index.lock'), { code: 'EBUSY' })
      }, rem)
      // Our own data folders inside the root are never part of a restore point.
      const ours = [...new Set([git.dirs.data, git.dirs.chats, git.dirs.worktrees, git.dirs.checkpoints].map((d) => relTo(repo.root, d))
        .filter((d): d is string => !!d))]
      const mine = (p: string) => ours.some((d) => p === d || p.startsWith(d + '/'))
      // Changed ("C ", deleted included) and untracked ("? ") paths in one call.
      const [last, ls] = await both(o.parentFromRef && o.ref ? tip(git, repo, o.ref, left) : null,
        g(['ls-files', '-z', '-t', '-m', '-o', '--exclude-standard'], { noFilters }))
      let parent = o.parent !== undefined ? o.parent : last ?? o.parentFromRef?.fallback ?? null
      const listed = zsplit(ls.stdout).map((e) => [e[0], e.slice(2)] as const)
        .filter(([, p]) => !mine(p))
      const changed = new Set(listed.map(([, p]) => p))
      if (changed.size > LIMITS.paths) return { skip: 'too_many' as const }
      const big: BigFile[] = [], secret: string[] = [], kept: string[] = []
      const isUntracked = new Set(listed.filter(([t]) => t === '?').map(([, p]) => p))
      let total = 0
      for (const p of changed) {
        const st = lstat(path.join(repo.root, p))
        if (!st?.isFile()) continue // deleted, a link, a nested repo: Git records them as they are
        if (st.size > LIMITS.bigBytes) big.push({ path: p, size: st.size, mtimeMs: Math.floor(st.mtimeMs) })
        else if (isUntracked.has(p) && SECRET.test(p)) secret.push(p)
        else (kept.push(p), (total += st.size))
      }
      if (big.length > LIMITS.bigList || total > LIMITS.totalBytes) return { skip: 'too_big' as const }
      // `add` looks inside a repository within this one, where that one's own filters would run; where it stands only matters when it moved.
      const still = noFilters && changed.size && fs.existsSync(index) && MAY_NEST.test(fs.readFileSync(index, 'latin1')) ? zsplit((await g(['ls-files', '-s', '-z'])).stdout).filter((e) => e.startsWith('160000 '))
        .map((e) => e.slice(e.indexOf('\t') + 1)).filter((p) => !changed.has(p)) : []
      const specs = ['.', ...[...big.map((b) => b.path), ...secret, ...ours, ...still].map((p) => `:(exclude,literal)${p}`)]
      const adding = changed.size
        ? g(['-c', 'core.safecrlf=false', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: specs.join('\0'), magic: true, noFilters }) : null
      // Exact bytes of every changed file: EOL conversion and filters make Git's clean blob differ from the disk, and even an
      // LF file equal to its clean blob would come back CRLF through autocrlf. A restore writes these; files unchanged since
      // the real index follow the index size rule (rewind.ts bytesFor).
      // ponytail: one row per changed file per capture, also when raw == clean (no guessing which smudge applies);
      // a path with a newline cannot go through --stdin-paths and keeps only the clean blob.
      const hashable = kept.filter((p) => !/[\r\n]/.test(p))
      const [, ids] = await both(adding, o.raw !== false && !repo.shadow && hashable.length
        ? out(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: hashable.join('\n') + '\n' }) : null)
      const blobs = ids?.split(/\r?\n/)
      const raw: RawRow[] = blobs ? hashable.map((p, i) => ({ path: p, blob: blobs[i]! })) : []
      o.onRead?.()
      const tree = await out(['write-tree'], { noFilters }) // it reads again a file as new as the index
      if (repo.shadow) await retryGitBusy(() => copyIndex(index, real), rem) // our own index: the next capture only re-reads what changed
      if (parent && !trees.has(parent)) {
        const r = await g(['rev-parse', '--verify', '-q', `${parent}^{tree}`], { ok: [0, 1] })
        if (r.code === 0) keepTree(parent, r.stdout.toString().trim())
        else parent = null // the ref outlived its commit: a new chain
      }
      if (parent && trees.get(parent) === tree && sameRaw(raw, o.rawOf?.(parent) ?? [])) {
        if (o.ref && parent !== last) await g(['update-ref', refName(o.ref), parent])
        return { commit: parent, tree, big, secret, raw, reused: true }
      }
      const parents = parent ? ['-p', parent] : []
      if (raw.length) { // the raw blobs hang off a second parent, so gc keeps them with the chain
        const rawTree = await out(['mktree', '-z'], { input: raw.map((r, i) => `100644 blob ${r.blob}\t${i}\0`).join('') })
        parents.push('-p', await out(['commit-tree', rawTree, '-m', 'raw'], { env: IDENTITY }))
      }
      const commit = await out(['commit-tree', tree, ...parents, '-m', 'checkpoint'], { env: IDENTITY })
      if (o.ref) await g(['update-ref', refName(o.ref), commit])
      keepTree(commit, tree)
      return { commit, tree, big, secret, raw, reused: false }
    } catch (e) {
      if (e instanceof GitError) {
        return { skip: e.code === 'timeout' ? 'slow' as const : e.code === 'untrusted' ? 'untrusted' as const : e.code === 'missing' ? 'no_git' as const : 'error' as const }
      }
      if (isGitBusy(e)) return { skip: 'error' as const }
      throw e
    } finally {
      for (const f of [index, `${index}.lock`]) fs.rmSync(f, { force: true })
    }
  })
}

export type Change = TurnFileRow & { blob: string | null; mode: string }
/** What differs between two commits or trees: status, rename source, +/- (null = binary), new blob and mode. */
export async function changes(git: Git, repo: Repo, a: string, b: string, timeoutMs = 30_000): Promise<Change[]> {
  const o = { ...opts(repo), timeoutMs }
  const [raw, num] = await Promise.all([
    retryGitBusy(() => git.run(['diff-tree', '-r', '-M', '-z', '--raw', a, b], o)),
    retryGitBusy(() => git.run(['diff-tree', '-r', '-M', '-z', '--numstat', a, b], o)),
  ])
  const stats = new Map<string, [number | null, number | null]>()
  const nt = zsplit(num.stdout)
  for (let i = 0; i < nt.length; i++) {
    const [ad, rm, p] = nt[i]!.split('\t')
    const file = p || nt[(i += 2)]! // a rename prints "a\tr\t" then the old and the new path
    stats.set(file, [ad === '-' ? null : Number(ad), rm === '-' ? null : Number(rm)])
  }
  const list: Change[] = []
  const rt = zsplit(raw.stdout)
  for (let i = 0; i < rt.length; i++) {
    const m = /^:(\d+) (\d+) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(rt[i]!)
    if (!m) continue
    const renamed = m[4] === 'R' || m[4] === 'C'
    const first = rt[++i]!
    const p = renamed ? rt[++i]! : first
    const status = (m[4] === 'C' ? 'A' : m[4]) as TurnFileRow['status']
    const [added, removed] = stats.get(p) ?? [null, null]
    list.push({ path: p, status, old_path: m[4] === 'R' ? first : null, added, removed, blob: status === 'D' ? null : m[3]!,
      mode: status === 'D' ? m[1]! : m[2]! })
  }
  return list
}
export const sum = (ch: Change[]) => ({ f: ch.length, a: ch.reduce((s, x) => s + (x.added ?? 0), 0), r: ch.reduce((s, x) => s + (x.removed ?? 0), 0) })

export const parseJson = <T>(s: string | null | undefined, dflt: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : dflt
  } catch {
    return dflt
  }
}
const mergeBig = (a: BigFile[], b: BigFile[]) => [...new Map([...a, ...b].map((x) => [`${x.path}\0${x.size}\0${x.mtimeMs}`, x])).values()]

/** Test-only override for capture time budgets (`<BRAND>_CHECKPOINT_BUDGET_MS`), defaulting to LIMITS. */
function budgetOverride(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[`${BRAND.envPrefix}_CHECKPOINT_BUDGET_MS`]
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export function createCheckpoints(d: { db: Db; facts: CpFacts; clock: Clock; git: Git; env?: NodeJS.ProcessEnv }): Checkpoints {
  const { db, facts, git } = d
  const overrideMs = budgetOverride(d.env ?? process.env)
  const beforeBudget = () => overrideMs ?? LIMITS.beforeMs
  const otherBudget = () => overrideMs ?? LIMITS.otherMs
  const slow = new Map<string, number>() // folder -> consecutive slow "before" captures, this app run
  const tools = new Map<string, { run: Promise<void>; queued: string[] | null }>()
  // Shutting down (Git killed, or the DB closed by an abandon): a capture stops quietly and writes nothing; the next boot settles it.
  const gone = () => git.closed || !db.isOpen
  const quiet = (where: string, e: unknown) => {
    if (!(e instanceof Crash) && !gone()) console.error(`[checkpoint] ${where}`, forLog(e))
  }
  const turnOf = (turnId: string) => one<{ kind: string; conversation_id: string; acted_outward: number; cwd: string }>(db,
    'SELECT t.kind, t.conversation_id, t.acted_outward, c.cwd FROM turns t JOIN conversations c ON c.id = t.conversation_id WHERE t.id = ?', turnId)
  const giveUp = (where: string, turnId: string, e: unknown) => {
    if (gone()) return
    quiet(where, e)
    try {
      if (cpRow(db, turnId)?.state === 'pending') facts.cpSet(turnId, { state: 'skipped', skip: 'error' })
    } catch (e2) {
      quiet(where, e2)
    }
  }
  const keepRaw = (r: Captured) => { if (!r.reused && r.raw.length) facts.cpRaw(r.commit, r.raw) }

  async function toolCapture(turnId: string, ids: string[]) {
    const row = cpRow(db, turnId)
    const t = turnOf(turnId)
    if (!row || !t || row.state !== 'pending' || !row.before) return
    const repo = rowRepo(row)
    const prev = (await tip(git, repo, t.conversation_id)) ?? row.before
    const r = await capture(git, repo, { parent: prev, ref: t.conversation_id, budgetMs: otherBudget(), rawOf: (c) => rawOf(db, c) })
    if ('skip' in r || gone()) return
    const ch = await changes(git, repo, prev, r.commit)
    if (gone()) return
    keepRaw(r)
    const cwd = real(t.cwd)
    // ponytail: the first 500 files of one step; a branch switch may change more.
    const wrote = ch.slice(0, 500).flatMap((x) => {
      const file = path.join(repo.root, x.path), st = x.status === 'D' ? undefined : lstat(file)
      return st ? [{ path: path.relative(cwd, file), at: st.mtimeMs }] : []
    })
    facts.toolCp(ids, { c: r.commit, ...sum(ch), n: ids.length }, wrote)
  }

  // Tracked, so the engine's idle() (git.drain) waits for every capture, not only the tool ones.
  return {
    beforeTurn: (turnId, onRead) => git.track((async () => {
      try {
        const t = turnOf(turnId)
        if (!t || t.kind === 'compact') return
        // Finding the repo has the budget too: a slow Git must not hold the person's message.
        const found = await Promise.race([git.repoOf(t.cwd), sleep(beforeBudget()).then(() => ({ skip: 'slow' as const }))])
        if (gone()) return
        // After a `git init` this chat stays on the private store it began in: a diff or a rewind across two stores is impossible.
        const last = 'skip' in found || found.shadow ? undefined : one<Checkpoint>(db, `SELECT c.* FROM checkpoints c JOIN turns t ON t.id = c.turn_id
          WHERE t.conversation_id = ? AND c.state = 'ok' ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1`, t.conversation_id)
        const repo = last?.shadow === 1 && folderKey(last.root) === folderKey(real(t.cwd)) && fs.existsSync(path.join(last.git_dir, 'HEAD')) ? rowRepo(last) : found
        const at = 'skip' in repo ? { gitDir: '', root: real(t.cwd), shadow: false } : { gitDir: repo.gitDir, root: repo.root, shadow: repo.shadow }
        if (!facts.cpOpen(turnId, at)) return
        if ('skip' in repo) return facts.cpSet(turnId, { state: 'skipped', skip: repo.skip })
        const k = folderKey(repo.root)
        if ((slow.get(k) ?? 0) >= LIMITS.slowRuns) return facts.cpSet(turnId, { state: 'skipped', skip: 'slow' })
        const r = await capture(git, repo, { parentFromRef: {}, ref: t.conversation_id, budgetMs: beforeBudget(), onRead,
          rawOf: (c) => rawOf(db, c) })
        if (gone()) return
        slow.set(k, 'skip' in r && r.skip === 'slow' ? (slow.get(k) ?? 0) + 1 : 0)
        if ('skip' in r) return facts.cpSet(turnId, { state: 'skipped', skip: r.skip })
        keepRaw(r)
        facts.cpSet(turnId, { before: r.commit, big: r.big, secret: r.secret })
      } catch (e) {
        giveUp('before', turnId, e)
      }
    })()),
    afterTool(turnId, toolId) {
      const s = tools.get(turnId)
      if (s) return void (s.queued = [...(s.queued ?? []), toolId]) // coalesced: at most one capture waits
      const st: { run: Promise<void>; queued: string[] | null } = { run: Promise.resolve(), queued: null }
      tools.set(turnId, st)
      st.run = git.track((async () => {
        try {
          await toolCapture(turnId, [toolId])
          for (let q = st.queued; q; q = st.queued) {
            st.queued = null
            await toolCapture(turnId, q)
          }
        } catch (e) {
          quiet('tool', e)
        } finally {
          tools.delete(turnId)
        }
      })())
    },
    afterTurn: (turnId) => git.track((async () => {
      try {
        await tools.get(turnId)?.run // the tool captures come first on the chain
        if (gone()) return
        const row = cpRow(db, turnId)
        const t = turnOf(turnId)
        if (!row || !t || row.state !== 'pending') return
        if (!row.before) return facts.cpSet(turnId, { state: 'skipped', skip: 'error' })
        if (!t.acted_outward) return facts.cpSet(turnId, { after: row.before, state: 'ok', files: [] })
        const repo = rowRepo(row)
        const r = await capture(git, repo, { parentFromRef: { fallback: row.before }, ref: t.conversation_id,
          budgetMs: otherBudget(), rawOf: (c) => rawOf(db, c) })
        if (gone()) return
        if ('skip' in r) return facts.cpSet(turnId, { state: 'skipped', skip: r.skip })
        const ch = await changes(git, repo, row.before, r.commit)
        if (gone()) return
        keepRaw(r)
        const files = ch.map(({ path, status, old_path, added, removed }) => ({ path, status, old_path, added, removed }))
        facts.cpSet(turnId, { after: r.commit, state: 'ok', files, big: mergeBig(parseJson<BigFile[]>(row.big, []), r.big),
          secret: [...new Set([...parseJson<string[]>(row.secret, []), ...r.secret])] })
      } catch (e) {
        giveUp('after', turnId, e)
      }
    })()),
  }
}
