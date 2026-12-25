// Git of the chat (ADR-047): the header chip's status, commit, push and PR. Only on the person's click, under the
// per-root lock (shared with rewind), refused while an agent works in an overlapping folder. Every Git call goes
// through the engine runner (hooks off, filters on, literal pathspecs, scrubbed env); GitHub only through `gh`,
// whose login is checked by exit code (the token is never read).
import fs from 'node:fs'
import path from 'node:path'
import type { Route, RouteCtx, RouteOut } from './api.js'
import { SECRET } from './checkpoint.js'
import { tx } from './db.js'
import { GitError, type GitRunOpts, type Repo } from './gitexec.js'
import { type Bin, type ConvPr, Crash, type GitView, type Project } from './model.js'
import { killTree, spawnCli } from './procs.js'
import { redact } from './redact.js'
import { syncRows } from './pulls.js'
import { ACTIVE, convPrs, folderKey, getConv, kvGet, many, one, overlaps, within } from './rows.js'
import { KV, type Settings } from './model.js'
import { pick } from '../shared/settings.js'
import { splitTitle, writingPrompt, type WriteKind } from './textgen.js'

export const say = (status: number, body: unknown): RouteOut => ({ status, body })
/** The end of a CLI's stderr, redacted: the detail behind "Copiar erro". */
export const tail = (s: string): string => redact(s.trim()).slice(-2_000)

// --- runners --------------------------------------------------------------------------------------------

export type Out = { code: number; out: string; err: string }
const ANY = Array.from({ length: 256 }, (_, i) => i) // every exit is an answer here: stdout matters on failures too
/** One Git call through the engine runner. A non-zero exit is data; a runner failure (missing, timeout, untrusted)
 *  comes back as code -1 with err = its kind. err is raw: redact before it leaves the engine. */
export async function gitOut(c: Pick<RouteCtx, 'git'>, cwd: string, args: string[],
  o: { timeoutMs?: number; input?: string; magic?: true; maxBytes?: number /* stdout cut there, not an error */; noFilters?: GitRunOpts['noFilters']; unattended?: true } = {}): Promise<Out> {
  try {
    const r = await c.git.run(args, { cwd, noFilters: o.noFilters, unattended: o.unattended, timeoutMs: o.timeoutMs ?? 15_000, input: o.input, ok: ANY, magic: o.magic, maxBytes: o.maxBytes,
      cut: !!o.maxBytes })
    return { code: r.code, out: r.stdout.toString('utf8'), err: r.stderr }
  } catch (e) {
    if (e instanceof Crash) throw e
    return { code: -1, out: '', err: e instanceof GitError ? e.code : String((e as Error)?.message ?? e) }
  }
}

/** A CLI that is not Git (gh): no shell, reaper-registered, killed at the timeout. code -1 = did not start or timed out. */
export function execBin(bin: Bin, args: string[], o: { cwd: string; env?: Record<string, string>; timeoutMs: number; input?: string; maxOut?: number }): Promise<Out> {
  return new Promise((ok) => {
    let out = '', err = ''
    let p: ReturnType<typeof spawnCli>
    try {
      p = spawnCli(bin, args, { cwd: o.cwd, env: { ...process.env, NO_COLOR: '1', ...o.env }, stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    } catch (e) {
      return ok({ code: -1, out: '', err: String((e as Error).message ?? e) })
    }
    let late = false
    const t = setTimeout(() => ((late = true), killTree(p)), o.timeoutMs)
    if (o.input !== undefined) p.stdin!.on('error', () => {}).end(o.input) // a CLI that exits first closes the pipe: its exit code is the answer
    const cap = o.maxOut ?? 1_048_576
    p.stdout!.setEncoding('utf8').on('data', (s: string) => void (out.length < cap && (out += s)))
    p.stderr!.setEncoding('utf8').on('data', (s: string) => void (err.length < 65_536 && (err += s)))
    p.on('error', (e) => void (err += String(e.message)))
    p.on('close', (code) => (clearTimeout(t), ok({ code: late ? -1 : code ?? -1, out, err: late ? `${err}\ntimeout` : err })))
  })
}

// --- folders --------------------------------------------------------------------------------------------

/** An active turn in any conversation whose folder contains or is inside root. */
export const agentIn = (c: Pick<RouteCtx, 'db'>, root: string): boolean =>
  many<{ cwd: string }>(c.db, `SELECT DISTINCT v.cwd FROM turns t JOIN conversations v ON v.id = t.conversation_id WHERE t.state IN ${ACTIVE}`)
    .some((r) => overlaps(r.cwd, root))
/** The lock key Git actions and rewind share for a work tree. */
export const rootKey = (root: string): string => `root:${folderKey(root)}`
/** The background fetch's lock (upkeep): commit and push wait for it, never refuse. */
export const fetchKey = (root: string): string => `fetch:${folderKey(root)}`

/** The repository of a folder: null for no Git (or Git unusable there), shadow for our private store (the chip hides). */
export async function repoAt(c: Pick<RouteCtx, 'git'>, cwd: string): Promise<(Repo & { shadow: false }) | { shadow: true } | null> {
  try {
    const r = await c.git.repoOf(cwd)
    if ('skip' in r) return null
    return r.shadow ? { shadow: true } : { ...r, shadow: false }
  } catch (e) {
    if (e instanceof Crash) throw e
    return null
  }
}

// --- status -----------------------------------------------------------------------------------------------

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
/** One uncommitted path for the commit dialog (paths relative to the root, '/'-separated, as Git lists them). */
export type GitChange = { path: string; oldPath?: string; status: 'A' | 'M' | 'D' | 'R'; added: number | null; removed: number | null
  mine: boolean /* a visible turn of this conversation changed it: pre-checked */ }
type Entry = { path: string; oldPath?: string; status: GitChange['status']; untracked?: true }
type Change = Omit<GitChange, 'mine'> & { untracked?: true /* engine only: the commit route's intent-to-add */ }
type Status = { oid: string | null; branch: string | null; upstream: string | null; ahead: number; behind: number; files: number
  entries: Entry[] }
/** `status --porcelain=v2 --branch -z`: headers, then one entry per changed or untracked path (renames carry a 2nd field). */
export function parseStatus(z: string): Status {
  const s: Status = { oid: null, branch: null, upstream: null, ahead: 0, behind: 0, files: 0, entries: [] }
  const f = z.split('\0')
  // Fields before the path: "1 XY sub mH mI mW hH hI", "2 ... Xscore", "u XY sub m1 m2 m3 mW h1 h2 h3", "? ".
  const skip = { '1': 8, '2': 9, u: 10, '?': 1 } as const
  for (let i = 0; i < f.length; i++) {
    const e = f[i]!
    if (e.startsWith('# branch.oid ')) s.oid = e.slice(13) === '(initial)' ? null : e.slice(13)
    else if (e.startsWith('# branch.head ')) s.branch = e.slice(14) === '(detached)' ? null : e.slice(14)
    else if (e.startsWith('# branch.upstream ')) s.upstream = e.slice(18)
    else if (e.startsWith('# branch.ab ')) {
      const m = /^\+(\d+) -(\d+)$/.exec(e.slice(12))
      if (m) (s.ahead = Number(m[1])), (s.behind = Number(m[2]))
    } else if (/^[12u?] /.test(e)) {
      s.files++
      const kind = e[0] as keyof typeof skip
      const p = e.split(' ').slice(skip[kind]).join(' ')
      const xy = e.slice(2, 4)
      if (kind === '2') s.entries.push({ path: p, oldPath: f[++i], status: 'R' }) // the original path follows
      else if (kind === '?') s.entries.push({ path: p, status: 'A', untracked: true })
      else s.entries.push({ path: p, status: xy.includes('A') ? 'A' : xy.includes('D') ? 'D' : 'M' })
    }
  }
  return s
}

/** Lines of an untracked file as `diff --numstat` counts them; null for a folder, a link, a binary or a big file. */
export function linesOf(file: string): number | null {
  try {
    const st = fs.lstatSync(file)
    if (!st.isFile() || st.size > 1_048_576) return null
    const b = fs.readFileSync(file)
    if (b.subarray(0, 8_000).includes(0)) return null
    let n = 0
    for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) n++
    return b.length && b[b.length - 1] !== 10 ? n + 1 : n
  } catch {
    return null
  }
}

/** owner/name of a GitHub remote URL (https, ssh, scp-like); null for any other host. */
export function githubRepo(url: string): string | null {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/\s:]+@)(?:www\.)?github\.com(?::\d+)?[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return m ? `${m[1]}/${m[2]}` : null
}

/** `host/group/.../project` of a GitLab remote URL, the host first and lowercase: gitlab.com, any host with a `gitlab` label (gitlab.acme.dev),
 *  and the hosts glab is signed in to (`known`). Null for any other host. https keeps its port (the API's); ssh drops it (the ssh one). */
export function gitlabRepo(url: string, known: ReadonlySet<string> = new Set()): string | null {
  const m = /^(?:(https?):\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/\s:]+@)([^/:\s]+)(?::(\d+)(?=\/))?[:/](.+?)(?:\.git)?\/?$/i.exec(url.trim())
  if (!m) return null
  const host = m[2]!.toLowerCase()
  const withPort = m[1] && m[3] ? `${host}:${m[3]}` : host
  const segments = m[4]!.split('/')
  if (!(host === 'gitlab.com' || host.split('.').includes('gitlab') || known.has(withPort) || known.has(host))) return null
  return segments.length >= 2 && segments.every((x) => /^[\w.-]+$/.test(x)) ? `${withPort}/${segments.join('/')}` : null
}

const MAX_CHANGES = 2_000 // = the commit route's path cap
const MAX_UNTRACKED_READ = 200 // ponytail: untracked files read for the +/− counts; past that (and folders) they add no count
type Base = Omit<GitView, 'busy' | 'agentBusy' | 'gh' | 'pr'> & { originRepo: string | null; hasOrigin: boolean
  changes: Change[] }
type Cached<T> = { at: number; v: T }
const statusCache = new Map<string, Cached<Base>>()
const prCache = new Map<string, Cached<GitView['pr']>>()
let ghCache: (Cached<GitView['gh']> & { bin: Bin }) | null = null
/** Forget what a click just changed (all roots when none is given). */
export function forget(root?: string): void {
  if (!root) return void (statusCache.clear(), prCache.clear(), (ghCache = null))
  statusCache.delete(folderKey(root))
  for (const k of prCache.keys()) if (k.startsWith(`${folderKey(root)}\0`)) prCache.delete(k)
}

export async function ghStatus(c: RouteCtx): Promise<GitView['gh']> {
  const bin = c.bins.gh
  if (!bin) return 'missing'
  const now = c.now()
  if (ghCache && ghCache.bin === bin && now - ghCache.at < 60_000) return ghCache.v
  // Exit code only: 0 = logged in. The token is never read.
  const r = await execBin(bin, ['auth', 'status', '-h', 'github.com'], { cwd: c.dirs.data, timeoutMs: 15_000, env: { GH_PROMPT_DISABLED: '1' } })
  const v: GitView['gh'] = r.code === 0 ? 'ok' : r.code === -1 && !/timeout/.test(r.err) ? 'missing' : 'no_login'
  ghCache = { at: now, v, bin }
  return v
}

async function prOf(c: RouteCtx, root: string, repo: string, branch: string): Promise<GitView['pr']> {
  const key = `${folderKey(root)}\0${branch}`
  const now = c.now()
  const hit = prCache.get(key)
  if (hit && now - hit.at < (hit.v ? 60_000 : 300_000)) return hit.v
  // `--` first: a branch named like a flag (refs/heads/--web) stays a branch.
  const r = await execBin(c.bins.gh!, ['pr', 'view', '--repo', repo, '--json', 'number,url,state', '--', branch],
    { cwd: root, timeoutMs: 20_000, env: { GH_PROMPT_DISABLED: '1' } })
  let v: GitView['pr'] = null
  try {
    const j = JSON.parse(r.out) as { number?: unknown; url?: unknown; state?: unknown }
    if (r.code === 0 && typeof j.number === 'number' && typeof j.url === 'string') v = { number: j.number, url: j.url, state: String(j.state ?? '') }
  } catch { /* no PR, or gh said something else: none */ }
  prCache.set(key, { at: now, v })
  return v
}

const NO_REPO: GitView = { repo: false, shadow: false, branch: null, detached: false, op: null, defaultBranch: null, onDefault: false,
  upstream: null, ahead: 0, behind: 0, aheadDefault: null, files: 0, added: 0, removed: 0, remote: false, github: false, lfs: false,
  gh: 'missing', pr: null, busy: false, agentBusy: false }

export type FullView = GitView & { root?: string; originRepo?: string | null; hasOrigin?: boolean; changes?: Change[] }
/** The chip's view of a folder. Status cached 1 s per root; gh login 60 s; PR 60 s (5 min when none).
 *  light: commit and push need neither the gh login nor the PR. */
export async function gitView(c: RouteCtx, cwd: string, o: { fresh?: true; light?: true; all?: true } = {}): Promise<FullView> {
  const repo = await repoAt(c, cwd)
  if (!repo || repo.shadow) return { ...NO_REPO, shadow: !!repo?.shadow }
  const { root, gitDir, commonDir } = repo
  const now = c.now()
  let base = statusCache.get(folderKey(root))
  if (o.fresh || o.all || !base || now - base.at >= 1_000) {
    // Looking at a folder runs nothing of its own (a submodule has its own config).
    const [st, refs, url, lfsFiles] = await Promise.all([
      gitOut(c, root, ['status', '--porcelain=v2', '--branch', '-z', '--ignore-submodules=dirty'], { noFilters: repo }),
      gitOut(c, root, ['for-each-ref', '--format=%(refname)%09%(symref)', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main',
        'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']),
      gitOut(c, root, ['config', '--get', 'remote.origin.url']),
      // LFS from any attributes source (a folder's .gitattributes, info/attributes, core.attributesFile): hooks are off,
      // so a push would skip the LFS upload. Only "is there one" matters.
      gitOut(c, root, ['ls-files', '-z', '--', ':(attr:filter=lfs)'], { magic: true, maxBytes: 4_096 }),
    ])
    if (st.code !== 0) return { ...NO_REPO }
    let s = parseStatus(st.out)
    if (o.all && s.entries.some((e) => e.untracked && e.path.endsWith('/'))) {
      const all = await gitOut(c, root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=dirty'], { noFilters: repo })
      if (all.code === 0) {
        const expanded = parseStatus(all.out)
        if (expanded.entries.length <= MAX_CHANGES) s = expanded
      }
    }
    const have = new Map(refs.out.split('\n').filter(Boolean).map((l) => l.split('\t') as [string, string]))
    const sym = have.get('refs/remotes/origin/HEAD')?.replace(/^refs\/remotes\/origin\//, '')
    const defaultBranch = sym || (['main', 'master'].find((b) => have.has(`refs/remotes/origin/${b}`) || have.has(`refs/heads/${b}`)) ?? null)
    const remoteDefault = defaultBranch && have.has(`refs/remotes/origin/${defaultBranch}`) ? `refs/remotes/origin/${defaultBranch}` : null
    const [num, ahead] = await Promise.all([
      gitOut(c, root, ['diff', '--no-ext-diff', '--no-textconv', s.oid ? 'HEAD' : EMPTY_TREE, '--numstat', '-z', '--ignore-submodules=dirty'], { noFilters: repo }),
      remoteDefault && s.oid ? gitOut(c, root, ['rev-list', '--count', `${remoteDefault}..HEAD`]) : Promise.resolve(null),
    ])
    let added = 0, removed = 0
    const lines = new Map<string, [number | null, number | null]>() // path -> +/- (null = binary)
    const z = num.out.split('\0')
    for (let i = 0; i < z.length; i++) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(z[i]!)
      if (!m) continue
      const n: [number | null, number | null] = [m[1] === '-' ? null : Number(m[1]), m[2] === '-' ? null : Number(m[2])]
      added += n[0] ?? 0
      removed += n[1] ?? 0
      lines.set(m[3] || ((i += 2), z[i]!), n) // a rename: empty path, then old and new
    }
    // `diff HEAD` leaves untracked files out; they count as all lines added, as in Mudanças.
    for (const e of s.entries.filter((x) => x.untracked).slice(0, MAX_UNTRACKED_READ)) {
      const n = linesOf(path.join(root, e.path))
      if (n === null) continue
      lines.set(e.path, [n, 0])
      added += n
    }
    const at = (f: string) => fs.existsSync(path.join(gitDir, f))
    const origin = url.code === 0 ? url.out.trim() : ''
    const lfs = !!lfsFiles.out || fs.existsSync(path.join(commonDir, 'lfs'))
    const originRepo = origin ? githubRepo(origin) : null
    base = { at: now, v: { repo: true, shadow: false, branch: s.branch, detached: !s.branch, upstream: s.upstream,
      op: at('MERGE_HEAD') ? 'merge' : at('rebase-merge') || at('rebase-apply') ? 'rebase' : at('CHERRY_PICK_HEAD') ? 'cherry-pick' : null,
      // A branch that tracks the default branch pushes into it: the same as being on it.
      defaultBranch, onDefault: !!s.branch && !!defaultBranch && (s.branch === defaultBranch || s.upstream === `origin/${defaultBranch}`),
      ahead: s.ahead, behind: s.behind, aheadDefault: ahead && ahead.code === 0 ? Number(ahead.out.trim()) : null, files: s.files, added, removed,
      remote: !!origin || !!s.upstream /* a push without upstream goes to origin */, github: !!originRepo, lfs, originRepo, hasOrigin: !!origin,
      changes: s.entries.slice(0, MAX_CHANGES).map((e) => ({ ...e, added: lines.get(e.path)?.[0] ?? null,
        removed: lines.get(e.path)?.[1] ?? null })) } }
    if (!o.all) statusCache.set(folderKey(root), base)
  }
  const v = base.v
  const gh: GitView['gh'] = v.github && !o.light ? await ghStatus(c) : c.bins.gh ? 'ok' : 'missing'
  const pr = !o.light && v.github && gh === 'ok' && v.branch && !v.onDefault && v.upstream ? await prOf(c, root, v.originRepo!, v.branch) : null
  return { ...v, gh, pr, busy: c.git.isLocked(rootKey(root)), agentBusy: agentIn(c, root), root }
}

// --- routes -----------------------------------------------------------------------------------------------

const convOf = (c: RouteCtx, m: RegExpExecArray) => getConv(c.db, m[1]!) ?? null
/** A path as Git lists it, relative to the root: no absolute or drive path, no `..` or empty piece, no NUL. */
export const okPath = (p: unknown): p is string => typeof p === 'string' && p.length > 0 && p.length <= 4_096 && !p.includes('\0')
  && !path.isAbsolute(p) && !path.win32.isAbsolute(p) && !/^[A-Za-z]:/.test(p)
  && p.replace(/\/$/, '').split(/[\\/]/).every((x) => x !== '..' && x !== '') // "dir/": an untracked folder, as Git lists it

/** Refusals shared by commit and push, read fresh before the lock. */
export async function guard(c: RouteCtx, cwd: string): Promise<{ v: FullView; root: string } | RouteOut> {
  const v = await gitView(c, cwd, { fresh: true, light: true })
  if (!v.repo || !v.root) return say(409, { error: 'not_repo' })
  if (v.agentBusy) return say(409, { error: 'busy_agent' })
  if (v.busy) return say(409, { error: 'git_busy' })
  if (v.op) return say(409, { error: 'in_progress' })
  return { v, root: v.root }
}
/** fn under the root lock (a lock taken meanwhile is git_busy, never a wait); the status cache is dropped after. */
export async function underLock(c: RouteCtx, root: string, fn: () => Promise<RouteOut>): Promise<RouteOut> {
  if (c.git.isLocked(rootKey(root))) return say(409, { error: 'git_busy' })
  try {
    return await c.git.locked(rootKey(root), async () => {
      await c.git.locked(fetchKey(root), async () => {}) // a background fetch already running ends first
      return fn()
    })
  } finally {
    forget(root)
  }
}

const IDENTITY = /Author identity unknown|Please tell me who you are|unable to auto-detect email|empty ident name|no email was given/i
const SIGNING = /gpg failed|cannot run gpg|failed to sign|signing failed|ssh-keygen|failed to write commit object/i
const IN_PROGRESS = /You have not concluded your|cannot do a partial commit during a/i
const NOTHING = /nothing (added )?to commit|no changes added to commit|did not match any file/i

/** no_identity: the UI shows the `git config` commands to type, in the app's language. */
function classifyCommit(r: Out): Record<string, unknown> {
  const all = `${r.err}\n${r.out}`
  if (IDENTITY.test(all)) return { error: 'no_identity' }
  if (IN_PROGRESS.test(all)) return { error: 'in_progress' }
  if (SIGNING.test(all)) return { error: 'signing' }
  if (NOTHING.test(all)) return { error: 'nothing' }
  return { error: 'other', text: tail(r.err || r.out) }
}

function untrackedPaths(changes: readonly Change[] | undefined, chosen: readonly string[]): string[] {
  const raw = changes?.filter((x) => x.untracked).map((x) => x.path) ?? []
  const set = new Set(raw)
  const dirs = raw.filter((p) => p.endsWith('/'))
  return chosen.filter((p) => set.has(p) || dirs.some((d) => p.startsWith(d)))
}

async function commit(c: RouteCtx, cwd: string, body: unknown): Promise<RouteOut> {
  const b = body as { paths?: unknown; message?: unknown } | null
  const paths = b?.paths, message = typeof b?.message === 'string' ? b.message.trim() : ''
  if (!Array.isArray(paths) || !paths.length || paths.length > 2_000 || !message || message.length > 10_000) return say(400, { error: 'bad_request' })
  if (!paths.every(okPath)) return say(400, { error: 'bad_path' })
  const g = await guard(c, cwd)
  if (!('v' in g)) return g
  const chosen = [...new Set(paths.map((p) => p.replace(/\\/g, '/')))]
  const list = chosen.join('\0'), fresh = untrackedPaths(g.v.changes, chosen).join('\0')
  const fromList = ['--pathspec-from-file=-', '--pathspec-file-nul'] // literal pathspecs: names are never patterns
  const run = (args: string[], input: string) => gitOut(c, g.root, [...args, ...fromList], { input, timeoutMs: 60_000 })
  return underLock(c, g.root, async () => {
    // commit --only builds the commit from the work tree in a temporary index and writes the real index only when it
    // succeeds: what the person staged (a partial `add -p` too) stays as it was on a failure. It only takes paths Git
    // knows, so the untracked ones among the chosen go in first as intent-to-add, and out again on a failure.
    if (fresh) {
      const add = await run(['add', '-N'], fresh)
      if (add.code !== 0) return say(409, classifyCommit(add))
    }
    const r = await run(['commit', '--only', '-m', message], list)
    if (r.code !== 0) {
      if (fresh) await run(['rm', '-r', '-q', '--cached', '-f', '--ignore-unmatch'], fresh) // -r: an untracked "dir/"
      return say(409, classifyCommit(r))
    }
    const head = await gitOut(c, g.root, ['rev-parse', 'HEAD'])
    return say(200, { sha: head.out.trim() })
  })
}

/** Git's own prefixes, most specific first (an SSH key refusal also says "Could not read from remote repository"). */
export function classifyPush(stderr: string): 'auth' | 'rejected_non_ff' | 'rejected_remote' | 'bad_remote' | 'unreachable' | 'lock' | 'other' {
  if (/\[remote rejected\]|pre-receive hook declined|protected branch|GH00\d/i.test(stderr)) return 'rejected_remote'
  if (/\[rejected\]|Updates were rejected|non-fast-forward|fetch first/i.test(stderr)) return 'rejected_non_ff'
  if (/Authentication failed|could not read (Username|Password)|Permission denied \(publickey|terminal prompts disabled|Access denied|returned error: 40[13]|Invalid username or password/i.test(stderr)) return 'auth'
  if (/Unable to create '[^']*\.lock'|cannot lock ref|\.lock': File exists/i.test(stderr)) return 'lock'
  // The address leads to no repository (a wrong path or URL, or one this login cannot see): not the internet.
  if (/does not appear to be a git repository|Repository not found/i.test(stderr)) return 'bad_remote'
  if (/Could not resolve host|unable to access|Connection (refused|timed out|reset)|Could not read from remote repository|Network is unreachable|^timeout$/im.test(stderr)) return 'unreachable'
  return 'other'
}

/** The branch a remote's HEAD names: the local copy, else asked of the remote (a push talks to it anyway). */
async function remoteHead(c: RouteCtx, root: string, remote: string): Promise<string | null> {
  const s = await gitOut(c, root, ['symbolic-ref', '-q', '--short', `refs/remotes/${remote}/HEAD`])
  if (s.code === 0) return s.out.trim().slice(remote.length + 1)
  const r = await gitOut(c, root, ['ls-remote', '--symref', '--', remote, 'HEAD'], { timeoutMs: 20_000 })
  return /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(r.out)?.[1] ?? null
}

async function push(c: RouteCtx, cwd: string, body: unknown): Promise<RouteOut> {
  const confirm = (body as { confirmDefault?: unknown } | null)?.confirmDefault === true
  const g = await guard(c, cwd)
  if (!('v' in g)) return g
  const { v, root } = g
  if (!v.branch) return say(409, { error: 'detached' })
  if (v.lfs) return say(409, { error: 'lfs' }) // hooks off would skip the LFS pre-push upload
  // Where the push lands: the upstream's remote and branch, else origin and the same name. It pushes exactly that, never
  // a bare `git push`, which follows push.default (matching or upstream can send other branches or into another name).
  const [upRemote = '', upRef = ''] = (await gitOut(c, root, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)',
    `refs/heads/${v.branch}`])).out.trim().split('\0')
  const tracked = !!upRemote && upRemote !== '.' && upRef.startsWith('refs/heads/') // '.': it tracks a local branch
  const [remote, ref] = tracked ? [upRemote, upRef] : ['origin', `refs/heads/${v.branch}`]
  if (!tracked && !v.hasOrigin) return say(409, { error: 'no_remote' })
  const dest = ref.slice('refs/heads/'.length)
  const def = remote === 'origin' && v.defaultBranch ? v.defaultBranch : await remoteHead(c, root, remote)
  if (dest === def && !confirm) return say(409, { error: 'confirm_default', branch: dest })
  return underLock(c, root, async () => {
    const r = await gitOut(c, root, ['push', ...(tracked ? [] : ['-u']), '--', remote, `HEAD:${ref}`], { timeoutMs: 120_000 })
    if (r.code !== 0) return say(409, { error: classifyPush(r.err), text: tail(r.err) })
    const up = await gitOut(c, root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
    return say(200, { upstream: up.code === 0 ? up.out.trim() : `${remote}/${dest}` })
  })
}

const TEMPLATES = ['.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md', 'pull_request_template.md', 'PULL_REQUEST_TEMPLATE.md', 'docs/pull_request_template.md']
/** "Estilo de escrita": a commit message or pull request text from the changes, in the style the Settings choose; null when no model can write. */
async function writeFor(c: RouteCtx, root: string, kind: WriteKind, o: { paths?: string[]; fresh?: string[]; base: string | null }): Promise<string | null> {
  if (!c.write) return null
  const prefs = kvGet<Partial<Settings>>(c.db, KV.settings)?.prefs
  const repo = await repoAt(c, root)
  const noFilters = repo && !repo.shadow ? repo : undefined
  const run = (args: string[]) => gitOut(c, root, args, { timeoutMs: 30_000, noFilters }).then((r) => (r.code === 0 ? r.out : ''))
  const diffOf = (...args: string[]) => run(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', ...args]).then(redact)
  const spec = o.paths?.length ? ['--', ...o.paths] : []
  let changes: string
  if (kind === 'commit') {
    const parts: string[] = []
    if (o.fresh?.length) parts.push(`New files:\n${o.fresh.slice(0, 100).join('\n')}`)
    const stat = await diffOf('HEAD', '--stat', ...spec)
    const diff = await diffOf('HEAD', ...spec)
    if (stat.trim()) parts.push(stat.trim())
    if (diff.trim()) parts.push(diff.trim())
    if (o.fresh?.length) {
      let realRoot: string | null = null
      try { realRoot = fs.realpathSync.native(root) } catch {}
      let used = 0
      for (const p of o.fresh) {
        if (used >= 6_000) break
        if (SECRET.test(p)) continue
        const full = path.join(root, p)
        const st = fs.lstatSync(full, { throwIfNoEntry: false })
        if (!st?.isFile()) continue
        try {
          if (realRoot && !within(fs.realpathSync.native(full), realRoot)) continue
        } catch { continue }
        if (linesOf(full) === null) continue
        const head = fs.readFileSync(full, 'utf8').split(/\r?\n/).slice(0, 40).join('\n').trim()
        if (!head) continue
        const block = `--- ${p}\n${redact(head)}`
        parts.push(block)
        used += block.length
      }
    }
    changes = parts.join('\n\n')
    if (!changes.trim()) return null
  } else {
    changes = [await run(['log', '--format=%s', `${o.base ?? 'HEAD~1'}..HEAD`]), await diffOf('--stat', `${o.base ?? 'HEAD~1'}...HEAD`), await diffOf(`${o.base ?? 'HEAD~1'}...HEAD`)].join('\n')
  }
  const template = kind === 'pr' && pick(prefs, 'followChangeRequestTemplates') === true
    ? TEMPLATES.map((t) => path.join(root, t)).find((f) => fs.existsSync(f)) : undefined
  return c.write(writingPrompt(kind, { mode: String(pick(prefs, 'sourceControlWritingStyleMode')), instructions: String(pick(prefs, 'sourceControlWritingInstructions')),
    changes, log: await run(['log', '-n', '15', '--format=%s']), template: template ? fs.readFileSync(template, 'utf8') : null }),
  { cwd: root, model: String(pick(prefs, 'sourceControlWriterModel')), kind })
}

/** POST .../git/write { kind: 'commit', paths? }: the text for the commit dialog's "Escrever com IA". */
async function writeRoute(c: RouteCtx, cwd: string, body: unknown): Promise<RouteOut> {
  const b = body as { kind?: unknown; paths?: unknown } | null
  if (b?.kind !== 'commit' || (b.paths !== undefined && (!Array.isArray(b.paths) || b.paths.length > 2_000 || !b.paths.every(okPath)))) return say(400, { error: 'bad_request' })
  const v = await gitView(c, cwd, { fresh: true, light: true })
  if (!v.repo || !v.root) return say(409, { error: 'not_repo' })
  const paths = (b.paths as string[] | undefined)?.map((p) => p.replace(/\\/g, '/'))
  const hasHead = (await gitOut(c, v.root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).code === 0
  const fresh = hasHead
    ? (paths ? untrackedPaths(v.changes, paths) : (v.changes?.filter((x) => x.untracked).map((x) => x.path) ?? []))
    : (paths
        ? (() => {
            const all = new Set(v.changes?.map((x) => x.path) ?? [])
            const dirs = v.changes?.filter((x) => x.untracked && x.path.endsWith('/')).map((x) => x.path) ?? []
            return paths.filter((p) => all.has(p) || dirs.some((d) => p.startsWith(d)))
          })()
        : (v.changes?.map((x) => x.path) ?? []))
  const text = await writeFor(c, v.root, 'commit', { ...(paths && { paths }), fresh, base: null })
  if (!text) return say(409, { error: 'no_writer' })
  const { title, body: rest } = splitTitle(text)
  return say(200, { text: rest ? `${title}\n\n${rest}` : title })
}

// --- the git panel's "Criar PR/MR" form --------------------------------------------------------------------

/** The form the git panel sends: a title (required), a body, a base branch (null: the service's default) and draft. */
export type PrForm = { title: string; body: string; base: string | null; draft: boolean }
const okBranch = (s: string) => s.length <= 255 && BRANCH_NAME.test(s) && !s.startsWith('-') && !s.includes('..')
/** POST .../git/pr's body: undefined = the chip's one click (no fields), a form, or null when malformed. */
export function prForm(body: unknown): PrForm | null | undefined {
  if (body === null || body === undefined) return undefined
  if (typeof body !== 'object' || Array.isArray(body)) return null
  const b = body as Record<string, unknown>
  if (b.title === undefined && b.body === undefined && b.base === undefined && b.draft === undefined) return undefined
  const title = typeof b.title === 'string' ? b.title.trim() : ''
  const text = b.body === undefined ? '' : typeof b.body === 'string' ? b.body : null
  const base = b.base === undefined || b.base === null || b.base === '' ? null : typeof b.base === 'string' ? b.base.trim() : undefined
  if (!title || title.length > 256 || /[\r\n]/.test(title) || text === null || text.length > 65_536 || base === undefined
    || (base !== null && !okBranch(base)) || (b.draft !== undefined && typeof b.draft !== 'boolean')) return null
  return { title, body: text, base, draft: b.draft === true }
}

/** The CLI's argv: `gh pr create` for GitHub, `glab mr create` for GitLab (repo = owner/name or the project path). */
export function prCreateArgs(service: 'github' | 'gitlab', repo: string, head: string, f: PrForm | undefined, written?: { title: string; body: string } | null): string[] {
  const t = f ?? (written?.title ? { title: written.title, body: written.body, base: null, draft: false } : null)
  if (service === 'github') {
    return ['pr', 'create', ...(t ? ['--title', t.title, '--body', t.body] : ['--fill']), ...(t?.base ? ['--base', t.base] : []),
      ...(t?.draft ? ['--draft'] : []), '--repo', repo, '--head', head]
  }
  return ['mr', 'create', '--source-branch', head, ...(t ? ['--title', t.title, '--description', t.body] : ['--fill']),
    ...(t?.base ? ['--target-branch', t.base] : []), ...(t?.draft ? ['--draft'] : []), '--yes', '--repo', repo]
}

/** POST .../git/pr-draft { ai? }: what the form opens with (service, base branches, default base) and, with ai, a written title and body. */
async function prDraft(c: RouteCtx, cwd: string, body: unknown): Promise<RouteOut> {
  const ai = (body as { ai?: unknown } | null)?.ai === true
  const v = await gitView(c, cwd, { fresh: true, light: true })
  if (!v.repo || !v.root) return say(409, { error: 'not_repo' })
  if (!v.branch) return say(409, { error: 'detached' })
  const root = v.root
  const url = (await gitOut(c, root, ['config', '--get', 'remote.origin.url'])).out.trim()
  const service: 'github' | 'gitlab' | null = v.github ? 'github'
    : url && c.bins.glab && (await (await import('./glab.js')).gitlabOrigin(c, url)) ? 'gitlab' : null
  const refs = await gitOut(c, root, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])
  const bases = refs.out.split(/\r?\n/).filter((r) => r.startsWith('refs/remotes/origin/') && !r.endsWith('/HEAD'))
    .map((r) => r.slice(20)).filter((b) => b !== v.branch).sort((a, b) => a.localeCompare(b)).slice(0, BRANCH_LIST_CAP)
  const base = v.defaultBranch && v.defaultBranch !== v.branch ? v.defaultBranch : bases[0] ?? null
  let title = '', text = ''
  if (ai) {
    const w = await writeFor(c, root, 'pr', { base: base ? ((await gitOut(c, root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`])).code === 0 ? `origin/${base}` : base) : null })
    if (!w) return say(409, { error: 'no_writer' })
    const s = splitTitle(w)
    title = s.title
    text = s.body
  }
  return say(200, { service, branch: v.branch, base, bases, title, body: text })
}

async function pr(c: RouteCtx, cwd: string, body?: unknown): Promise<RouteOut> {
  const form = prForm(body)
  if (form === null) return say(400, { error: 'bad_request' })
  forget() // a PR is a rare click: fresh login, status and PR lookup
  const v = await gitView(c, cwd, { fresh: true })
  if (!v.repo || !v.root) return say(409, { error: 'not_repo' })
  if ((!v.github || !v.originRepo) && c.bins.glab) {
    if (!v.branch) return say(409, { error: 'detached' })
    if (!v.upstream) return say(409, { error: 'no_upstream' })
    return (await import('./glab.js')).glabCreateMr(c, v.root, v.branch, form)
  }
  if (!v.github || !v.originRepo) return say(409, { error: 'not_github' })
  if (!c.bins.gh || v.gh === 'missing') return say(409, { error: 'gh_missing' })
  if (v.gh === 'no_login') return say(409, { error: 'gh_login' })
  if (!v.branch) return say(409, { error: 'detached' })
  if (!v.upstream) return say(409, { error: 'no_upstream' })
  const root = v.root
  const seen = v.pr ?? (await prOf(c, root, v.originRepo, v.branch)) // gh pr view first: an open PR is returned as is
  if (seen?.state === 'OPEN') return say(200, { url: seen.url, number: seen.number, existed: true })
  // The form's text is the person's own; the one click writes one when a model can.
  const written = form ? null : await writeFor(c, root, 'pr', { base: v.defaultBranch ? (await gitOut(c, root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${v.defaultBranch}`])).code === 0 ? `origin/${v.defaultBranch}` : v.defaultBranch : null })
  const r = await execBin(c.bins.gh, prCreateArgs('github', v.originRepo, v.branch, form, written ? splitTitle(written) : null),
    { cwd: root, env: { GH_PROMPT_DISABLED: '1' }, timeoutMs: 60_000 })
  forget(root)
  const m = /(https:\/\/\S+\/pull\/(\d+))/.exec(r.code === 0 ? r.out : r.err)
  if (m && (r.code === 0 || /already exists/i.test(r.err))) return say(200, { url: m[1], number: Number(m[2]), existed: r.code !== 0 })
  return say(409, { error: 'other', text: tail(r.err || r.out) })
}

const GITHUB_PR_URL = /^https:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/pull\/\d+\/?$/i

/** Lists the conversation's recorded PRs; with ?refresh=1, reads each from GitHub (title, state, draft, review, checks, head) and keeps the answer. */
async function convPrsRoute(c: RouteCtx, convId: string, refresh: boolean): Promise<RouteOut> {
  const list = convPrs(c.db, convId)
  if (!refresh || (!c.bins.gh && !c.bins.glab) || !list.length) return say(200, list)
  const rows = many<ConvPr>(c.db, 'SELECT * FROM conv_prs WHERE conversation_id = ?', convId)
  await syncRows(c.db, { bin: c.bins.gh, cwd: c.dirs.data }, rows, c.now(), { bin: c.bins.glab ?? null, cwd: c.dirs.data })
  return say(200, convPrs(c.db, convId))
}

const post = (sub: string, fn: (c: RouteCtx, cwd: string, body: unknown) => Promise<RouteOut>): Route => ({
  method: 'POST', path: new RegExp(`^/api/conversations/([^/]+)/git/${sub}$`),
  async run(c, _req, _url, m, body) {
    const conv = convOf(c, m)
    return conv ? fn(c, conv.cwd, body) : say(404, { error: 'not_found' })
  },
})


// --- branches ------------------------------------------------------------------------------------------------
// The composer strip's branch picker: local and remote-tracking names (a remote one only when no local branch has the
// name), those another worktree has checked out marked, then switching (or creating) one in a conversation's folder.

export type BranchItem = { name: string; remote: boolean; current: boolean; elsewhere: boolean }
const BRANCH_LIST_CAP = 100
const BRANCH_NAME = /^[\w./@+-]+$/

async function branchesAt(c: RouteCtx, cwd: string, q: string): Promise<RouteOut> {
  const repo = await repoAt(c, cwd)
  if (!repo || repo.shadow) return say(200, { repo: false, current: null, branches: [] })
  const root = repo.root
  const [refs, wts, head] = await Promise.all([
    gitOut(c, root, ['for-each-ref', '--format=%(refname)%00%(HEAD)', 'refs/heads', 'refs/remotes']),
    gitOut(c, root, ['worktree', 'list', '--porcelain']),
    gitOut(c, root, ['symbolic-ref', '-q', '--short', 'HEAD']),
  ])
  const elsewhere = new Set<string>()
  let at = ''
  for (const line of wts.out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) at = line.slice(9)
    else if (line.startsWith('branch refs/heads/') && folderKey(at) !== folderKey(root)) elsewhere.add(line.slice(18))
  }
  const rows = refs.out.split(/\r?\n/).filter(Boolean).map((l) => l.split('\0') as [string, string])
  const local = new Set(rows.filter(([r]) => r.startsWith('refs/heads/')).map(([r]) => r.slice(11)))
  const needle = q.trim().toLowerCase()
  const all: BranchItem[] = []
  for (const [ref, mark] of rows) {
    if (ref.startsWith('refs/heads/')) {
      const name = ref.slice(11)
      all.push({ name, remote: false, current: mark === '*', elsewhere: elsewhere.has(name) })
    } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
      const name = ref.slice(13)
      if (!local.has(name.slice(name.indexOf('/') + 1))) all.push({ name, remote: true, current: false, elsewhere: false })
    }
  }
  const branches = all.filter((b) => !needle || b.name.toLowerCase().includes(needle))
    .sort((a, b) => Number(b.current) - Number(a.current) || Number(a.remote) - Number(b.remote) || a.name.localeCompare(b.name)).slice(0, BRANCH_LIST_CAP)
  return say(200, { repo: true, current: head.code === 0 ? head.out.trim() : null, branches })
}

/** git checkout of a branch (a remote one becomes a tracking local branch) or, with `create`, a new branch from HEAD. */
async function checkout(c: RouteCtx, cwd: string, body: unknown): Promise<RouteOut> {
  const b = body as { branch?: unknown; create?: unknown } | null
  if (typeof b?.branch !== 'string' || !BRANCH_NAME.test(b.branch) || b.branch.startsWith('-')) return say(400, { error: 'bad_request' })
  const name = b.branch
  const g = await guard(c, cwd)
  if (!('v' in g)) return g
  const { root } = g
  if ((await gitOut(c, root, ['check-ref-format', '--branch', name])).code !== 0) return say(409, { error: 'bad_branch_name' })
  return underLock(c, root, async () => {
    const has = async (ref: string) => (await gitOut(c, root, ['show-ref', '--verify', '--quiet', ref])).code === 0
    let args: string[]
    if (b.create === true) {
      if (await has(`refs/heads/${name}`)) return say(409, { error: 'branch_exists' })
      args = ['checkout', '-b', name]
    } else if (await has(`refs/heads/${name}`)) args = ['checkout', name, '--']
    else if (await has(`refs/remotes/${name}`)) args = ['checkout', '--track', '-b', name.slice(name.indexOf('/') + 1), name]
    else return say(409, { error: 'branch_unknown' })
    const r = await gitOut(c, root, args, { timeoutMs: 120_000 })
    if (r.code === 0) return say(200, { branch: args[1] === '--track' ? args[3] : name })
    if (/already (checked out|used by worktree)/i.test(r.err)) return say(409, { error: 'branch_elsewhere' })
    if (/would be overwritten|local changes|unmerged/i.test(r.err)) return say(409, { error: 'branch_dirty' })
    return say(409, { error: 'other', text: tail(r.err) })
  })
}

/** gh pr checkout of a pull request of this repository (the branch picker's "Abrir PR #n"): its branch becomes the current one. */
async function checkoutPr(c: RouteCtx, cwd: string, body: unknown): Promise<RouteOut> {
  const b = body as { number?: unknown; repo?: unknown } | null
  if (typeof b?.number !== 'number' || !Number.isInteger(b.number) || b.number < 1 || (b.repo !== undefined && typeof b.repo !== 'string')) return say(400, { error: 'bad_request' })
  const number = b.number
  forget()
  const g = await guard(c, cwd)
  if (!('v' in g)) return g
  const { v, root } = g
  // A GitLab origin is glab's: loaded here on use, as glab.ts itself imports this file.
  if (!v.github || !v.originRepo) return (await import('./glab.js')).glabCheckout(c, root, number, typeof b.repo === 'string' ? b.repo : null)
  if (typeof b.repo === 'string' && b.repo.toLowerCase() !== v.originRepo.toLowerCase()) return say(409, { error: 'wrong_repo' })
  const gh = c.bins.gh
  if (!gh || v.gh === 'missing') return say(409, { error: 'gh_missing' })
  if (v.gh === 'no_login') return say(409, { error: 'gh_login' })
  return underLock(c, root, async () => {
    const r = await execBin(gh, ['pr', 'checkout', String(number), '--repo', v.originRepo!], { cwd: root, env: { GH_PROMPT_DISABLED: '1' }, timeoutMs: 120_000 })
    if (r.code === 0) return say(200, { branch: (await gitOut(c, root, ['branch', '--show-current'])).out.trim() })
    if (/already (checked out|used by worktree)/i.test(r.err)) return say(409, { error: 'branch_elsewhere' })
    if (/would be overwritten|local changes|unmerged/i.test(r.err)) return say(409, { error: 'branch_dirty' })
    if (/no pull requests? found|could not resolve|not found/i.test(r.err)) return say(409, { error: 'pr_unknown' })
    return say(409, { error: 'other', text: tail(r.err || r.out) })
  })
}

/** Initializes a Git repository in the conversation's folder when it is not already inside one. */
async function initRepo(c: RouteCtx, cwd: string): Promise<RouteOut> {
  if (!fs.existsSync(cwd)) return say(409, { error: 'cwd_unavailable' })
  if (agentIn(c, cwd)) return say(409, { error: 'busy_agent' })
  const existing = await repoAt(c, cwd)
  if (existing && !existing.shadow) return say(200, { ok: true, existed: true })
  const r = await gitOut(c, cwd, ['init'], { timeoutMs: 30_000 })
  if (r.code !== 0) return say(409, { error: 'other', text: tail(r.err || r.out) })
  c.git.forgetRepo?.(cwd)
  forget()
  return say(200, { ok: true, existed: false })
}

/** "git version 2.45.0.windows.1" → "2.45.0.windows.1"; null when the output is not Git's. */
export const parseGitVersion = (out: string): string | null => /^git version (\S+)/m.exec(out)?.[1] ?? null

export const gitRoutes: Route[] = [
  // Settings → Controle de versão: the Git this engine runs, or null when it is missing.
  { method: 'GET', path: /^\/api\/git\/version$/, async run(c) {
    const r = await gitOut(c, c.dirs.data, ['--version'])
    return say(200, { version: r.code === 0 ? parseGitVersion(r.out) : null })
  } },
  // ?files=1 (the commit dialog) adds `changes`: every uncommitted path, `mine` when a visible turn of this conversation
  // changed it (its restore-point files), so the dialog pre-checks only those.
  { method: 'GET', path: /^\/api\/conversations\/([^/]+)\/git$/, async run(c, _req, url, m) {
    const conv = convOf(c, m)
    if (!conv) return say(404, { error: 'not_found' })
    const files = url.searchParams.get('files') === '1'
    const { root: _r, originRepo: _o, hasOrigin: _h, changes, ...v } = await gitView(c, conv.cwd, files ? { fresh: true, all: true } : {})
    if (!files) return say(200, v satisfies GitView)
    const mine = new Set(many<{ path: string; old_path: string | null }>(c.db, `SELECT f.path, f.old_path FROM turn_files f
      JOIN turns t ON t.id = f.turn_id JOIN deliveries d ON d.id = t.delivery_id JOIN messages m ON m.id = d.message_id
      WHERE t.conversation_id = ? AND m.deleted_batch IS NULL`, conv.id).flatMap((r) => [r.path, r.old_path ?? '']))
    return say(200, { ...v, changes: (changes ?? []).map(({ untracked: _u, ...x }): GitChange => ({ ...x, mine: mine.has(x.path) || (!!x.oldPath && mine.has(x.oldPath)) })) })
  } },
  post('init', initRepo),
  post('commit', commit),
  post('push', push),
  post('checkout', checkout),
  post('checkout-pr', checkoutPr),
  post('pr', pr),
  post('pr-draft', prDraft),
  post('write', writeRoute),
  { method: 'GET', path: /^\/api\/conversations\/([^/]+)\/prs$/, async run(c, _req, url, m) {
    const conv = convOf(c, m)
    if (!conv) return say(404, { error: 'not_found' })
    return convPrsRoute(c, conv.id, url.searchParams.get('refresh') === '1')
  } },
  { method: 'GET', path: /^\/api\/conversations\/([^/]+)\/branches$/, async run(c, _req, url, m) {
    const conv = convOf(c, m)
    return conv ? branchesAt(c, conv.cwd, url.searchParams.get('q') ?? '') : say(404, { error: 'not_found' })
  } },
  { method: 'GET', path: /^\/api\/projects\/([^/]+)\/branches$/, async run(c, _req, url, m) {
    const p = one<Project>(c.db, 'SELECT * FROM projects WHERE id = ?', m[1]!)
    return p ? branchesAt(c, p.folder, url.searchParams.get('q') ?? '') : say(404, { error: 'not_found' })
  } },
  { method: 'POST', path: /^\/api\/projects\/([^/]+)\/git\/checkout$/, async run(c, _req, _url, m, body) {
    const p = one<Project>(c.db, 'SELECT * FROM projects WHERE id = ?', m[1]!)
    return p ? checkout(c, p.folder, body) : say(404, { error: 'not_found' })
  } },
  // The draft composer's chip: branch and HEAD of a known project folder ("Novo worktree" needs a first commit).
  { method: 'GET', path: /^\/api\/projects\/([^/]+)\/git$/, async run(c, _req, _url, m) {
    const p = one<Project>(c.db, 'SELECT * FROM projects WHERE id = ?', m[1]!)
    if (!p) return say(404, { error: 'not_found' })
    const repo = await repoAt(c, p.folder)
    if (!repo || repo.shadow) return say(200, { repo: false, branch: null, head7: null, unborn: false })
    const [b, h] = await Promise.all([gitOut(c, repo.root, ['symbolic-ref', '-q', '--short', 'HEAD']),
      gitOut(c, repo.root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])])
    return say(200, { repo: true, branch: b.code === 0 ? b.out.trim() : null, head7: h.code === 0 ? h.out.trim().slice(0, 7) : null, unborn: h.code !== 0 })
  } },
]
