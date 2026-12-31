// The Git runner: every git call of the engine goes through here. No shell, a scrubbed env, hooks/fsmonitor/gc off,
// literal pathspecs, timeouts, reaper-registered children. Also finds a folder's repository (or makes its private
// shadow repo) and holds the keyed locks. Never writes the person's Git config; never checkout/reset/stash/clean.
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Bin } from './model.js'
import { killTree, spawnCli } from './procs.js'
import { redact } from './redact.js'
import { folderKey, within } from './rows.js'
import { LFS, ownNet, plainFolders } from './staysHere.js'

export type GitErrorCode = 'missing' | 'git_old' | 'timeout' | 'untrusted' | 'failed' | 'too_big' | 'closed'
export class GitError extends Error {
  constructor(readonly code: GitErrorCode, readonly exit: number | null = null, readonly stderr = '' /* redacted */) {
    super(code)
  }
}
export type GitRunOpts = { cwd: string; env?: Record<string, string> /* after the scrub */; input?: string | Buffer
  timeoutMs?: number /* default 30 s */; maxBytes?: number /* stdout cap, default 64 MiB */
  cut?: boolean /* over maxBytes: return what fits with cut=true instead of throwing too_big */
  magic?: boolean /* pathspec magic on (default: GIT_LITERAL_PATHSPECS=1) */; ok?: number[] /* exit codes that are not errors */
  noFilters?: Pick<Repo, 'gitDir' | 'commonDir'> /* reads the app makes by itself: no conversion program named by this repository's own config runs */
  unattended?: true /* network nobody asked for: refused (untrusted) where the repository's own config names a program for it */ }
export type GitOut = { stdout: Buffer; stderr: string; code: number; cut?: boolean }
/** Where a folder's restore points live. shadow = a private bare repo in the data dir (folder without Git). */
export type Repo = { root: string; gitDir: string; commonDir: string; shadow: boolean }
export type Git = {
  readonly dirs: { data: string; chats: string; worktrees: string; checkpoints: string }
  run(args: string[], o: GitRunOpts): Promise<GitOut> // throws GitError
  available(): Promise<{ ok: true } | { ok: false; code: 'missing' | 'git_old' }>
  repoOf(cwd: string): Promise<Repo | { skip: string /* no_git|git_old|home|untrusted|error */ }>
  forgetRepo?(cwd?: string): void
  locked<T>(key: string, fn: () => Promise<T>): Promise<T> // keyed mutex: 'cp:<commonDir>' | 'root:<folderKey>'
  isLocked(key: string): boolean
  track<T>(p: Promise<T>): Promise<T> // drain() waits for it
  drain(): Promise<void>
  killAll(): void
  readonly closed: boolean // after killAll: every run fails
}

/** The env a repo's calls need on top of the scrub: a shadow repo is our bare repo with the folder as work tree. */
export const repoEnv = (r: Repo): Record<string, string> => (r.shadow ? { GIT_DIR: r.gitDir, GIT_WORK_TREE: r.root } : {})
/** The path as the file system spells it: links resolved and, on Windows, 8.3 short names expanded (what Git prints).
 *  A missing tail is kept as given. Compare folders through this, never raw strings. */
export function real(p: string): string {
  const abs = path.resolve(p)
  try {
    return fs.realpathSync.native(abs)
  } catch {
    const up = path.dirname(abs)
    return up === abs ? abs : path.join(real(up), path.basename(abs))
  }
}
/** A folder as it was picked (links and mapped drives stay), a Windows short name (LOJADE~1) spelled in full: Codex's sandbox
 *  refuses every command under a short one. `at`: its real path, when the caller already has it. */
export function longPath(p: string, at?: string): string {
  if (process.platform !== 'win32' || !/~\d/.test(p)) return p
  const full = at ?? real(p)
  const root = (x: string) => path.parse(path.resolve(x)).root.toLowerCase()
  return root(full) === root(p) ? full : p
}
const isDriveRoot = (p: string) => path.parse(path.resolve(p)).root === path.resolve(p)

// Inherited GIT_* would point Git elsewhere (GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_PARAMETERS...): only these survive.
const KEEP = /^GIT_(SSH|SSH_COMMAND|SSH_VARIANT|ASKPASS|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM)$/
export const SHADOW_EXCLUDE = 'node_modules/\n.venv/\n__pycache__/\ndist/\nbuild/\n.git/\n'
// Shadow trees keep the bytes as they are on disk (no EOL conversion, no filters): restoring one = its blob.
const SHADOW_ATTRIBUTES = '* -text -filter -ident -working-tree-encoding\n'
const MIN = [2, 30] as const
const GIT_CRYPT = /^"?git-crypt"? (?:clean|smudge)(?: --key-name=[\w-]+)?$/

type Runs = { net: boolean /* a program for the network */; own: [string, string, string][] /* its settings: key in lower case, value, key as written */; update: boolean /* a submodule's */; file: boolean /* the person set for the whole computer whether folders may be cloned */; hooks: string[]; filters: string[] /* -c that turn them off */
  moves: boolean /* settings that count only on another branch or in another worktree */ }
const NO_RUNS: Runs = { net: false, own: [], update: false, file: false, hooks: [], filters: [], moves: false }
/** What the person clicks keeps the repository's own transport and login. */
const ASKED = new Set(['push', 'fetch', 'ls-remote', 'commit', 'checkout'])
/** The text of a config that may name a program (a wide net: Git itself then says what is set, and where). */
const MAY_RUN = /filter|include|\[\s*(?:hook|protocol|http|remote|url|submodule)\b|sshcommand|askpass|gitproxy|alternaterefs|credential|remote-|\blfs\b/i
const readText = (f: string): string => { try { return fs.readFileSync(f, 'utf8') } catch { return '' } }
/** The path in one of Git's one-line files (.git, commondir). Only a plainly written one: with anything else (NUL, bytes that are not
 *  UTF-8, a space or dot at the end of a name, `..` after a name) Git, Windows and Node may each open another folder. */
const PLAIN_PATH = /^(?:(?:[A-Za-z]:)?[\\/])?(?:\.\.?(?:[\\/]|$))*(?:[\p{L}\p{M}\p{N}_ .()[\]{}@+,;=&%$#!'~-]*[\p{L}\p{M}\p{N}_()[\]{}@+,;=&%$#!'~-](?:[\\/]+|$))*$/u
const NOT_PLAIN = '\0' // read as a folder that does not exist: Git is asked instead
const onePath = (s: string, prefix = ''): string => {
  const p = s.replace(/[\r\n]+$/, '')
  if (process.platform === 'win32' && /^[\\/]/.test(p.slice(prefix.length))) return NOT_PLAIN // on which drive?
  return p.startsWith(prefix) && PLAIN_PATH.test(p.slice(prefix.length)) && !/(?:^|[\\/]) /.test(p.slice(prefix.length)) ? p.slice(prefix.length) : NOT_PLAIN
}
/** A git dir and the one it shares (a worktree's). */
const gitDirs = (given: string): string[] => {
  const dir = real(given) // `..` counts from where a link leads
  const at = path.join(dir, 'commondir')
  if (!fs.existsSync(at)) return [dir]
  const common = onePath(readText(at))
  return [common === NOT_PLAIN ? NOT_PLAIN : path.resolve(dir, common), dir]
}
/** Every repository around a folder: which one Git picks depends on what is whole, so all of them count. */
function gitDirsAbove(cwd: string): string[] {
  const out: string[] = []
  for (let d = real(cwd); ; d = path.dirname(d)) {
    const at = path.join(d, '.git'), st = fs.statSync(at, { throwIfNoEntry: false })
    if (st?.isDirectory()) out.push(...gitDirs(at))
    else if (st) {
      const to = onePath(readText(at), 'gitdir: ')
      out.push(...(to === NOT_PLAIN ? [NOT_PLAIN] : gitDirs(path.resolve(d, to))))
    }
    if (fs.existsSync(path.join(d, 'HEAD')) && fs.existsSync(path.join(d, 'config'))) out.push(...gitDirs(d)) // a bare one, or inside .git
    if (path.dirname(d) === d) return out
  }
}
/** Existing submodule git dirs under `<gitDir>/modules`, walked recursively (nested submodules too). */
function submoduleGitDirs(dirs: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  let left = 20_000 // ponytail: a submodule has some 270 folders, looked at while the engine waits
  const walk = (at: string) => {
    if (left-- <= 0) throw new GitError('untrusted') // too many to look at each
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(at, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue
      const p = path.join(at, e.name)
      if (e.isSymbolicLink()) { // the only way round in a circle
        const rp = real(p)
        if (seen.has(rp)) continue
        seen.add(rp)
      }
      if (fs.existsSync(path.join(p, 'HEAD')) && (fs.existsSync(path.join(p, 'config')) || fs.existsSync(path.join(p, 'commondir')))) out.push(p)
      walk(p)
    }
  }
  for (const d of dirs) walk(path.join(d, 'modules'))
  return out
}

export function createGit(o: { bin: Bin | null; findGit?: () => Bin | null /* looks again while Git is missing */; retryMs?: number; dataDir: string; chatsDir: string; worktreesDir: string; home: string
  platform?: NodeJS.Platform /* tests: macOS stub detection */; xcodeSelect?: Bin /* default xcode-select */
  env?: NodeJS.ProcessEnv /* default process.env; tests pass an isolated Git env */ }): Git {
  const data = real(o.dataDir)
  const dirs = { data, chats: real(o.chatsDir), worktrees: real(o.worktreesDir), checkpoints: path.join(data, 'checkpoints') }
  const home = real(o.home)
  const hooks = path.join(data, 'empty-hooks')
  const platform = o.platform ?? process.platform
  const procs = new Set<ChildProcess>()
  const pending = new Set<Promise<unknown>>()
  const locks = new Map<string, Promise<unknown>>()
  const repos = new Map<string, Promise<Repo | { skip: string }>>()
  const asked = new Map<string, { text: string; runs: Promise<Runs> }>() // by the repository's folders
  let closed = false
  let bin = o.bin
  let avail: ReturnType<Git['available']> | undefined
  let missingAt = 0

  const baseEnv = (): Record<string, string> => {
    const e: Record<string, string> = {}
    for (const [k, v] of Object.entries(o.env ?? process.env)) if (v !== undefined && (!/^GIT_/i.test(k) || KEEP.test(k))) e[k] = v
    return { ...e, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
  }

  function spawnRaw(bin: Bin, args: string[], ro: GitRunOpts): Promise<GitOut> {
    return new Promise((ok, fail) => {
      if (closed) return fail(new GitError('closed'))
      const env = { ...baseEnv(), ...(ro.magic ? {} : { GIT_LITERAL_PATHSPECS: '1' }), ...ro.env }
      let p: ChildProcess
      try {
        p = spawnCli(bin, args, { cwd: ro.cwd, env })
      } catch {
        return fail(new GitError('missing'))
      }
      procs.add(p)
      const max = ro.maxBytes ?? 64 * 1024 * 1024
      const chunks: Buffer[] = []
      let size = 0, err = '', cut = false, why: GitErrorCode | null = null, settled = false
      const timer = setTimeout(() => ((why ??= 'timeout'), killTree(p)), ro.timeoutMs ?? 30_000)
      const done = () => (settled ? false : ((settled = true), clearTimeout(timer), procs.delete(p), true))
      p.stdout!.on('data', (c: Buffer) => {
        if (cut || why) return
        if (size + c.length <= max) return void (chunks.push(c), (size += c.length))
        chunks.push(c.subarray(0, max - size))
        size = max
        if (ro.cut) cut = true
        else why = 'too_big'
        killTree(p)
      })
      p.stderr!.setEncoding('utf8')
      p.stderr!.on('data', (c: string) => void (err = (err + c).slice(-4096)))
      p.on('error', (e: NodeJS.ErrnoException) => {
        why ??= e.code === 'ENOENT' ? 'missing' : 'failed'
        if (p.pid === undefined && done()) fail(new GitError(why)) // never started: no 'close' comes
      })
      p.stdin!.end(ro.input ?? '')
      p.on('close', (code) => {
        if (!done()) return
        const stdout = Buffer.concat(chunks)
        const stderr = redact(err.trim())
        if (cut) return ok({ stdout, stderr, code: code ?? -1, cut })
        if (why) return fail(new GitError(why, code, stderr))
        if (/dubious ownership/i.test(err)) return fail(new GitError('untrusted', code, stderr))
        if (!(ro.ok ?? [0]).includes(code ?? -1)) return fail(new GitError('failed', code, stderr))
        ok({ stdout, stderr, code: code! })
      })
    })
  }

  const isAppleStub = () => platform === 'darwin' && bin?.command === '/usr/bin/git'
  const exec = (args: string[], ro: GitRunOpts): Promise<GitOut> => {
    if (!bin) return Promise.reject(new GitError('missing'))
    fs.mkdirSync(hooks, { recursive: true })
    return spawnRaw(bin, ['-c', `core.hooksPath=${hooks}`, '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'core.longpaths=true',
      '-c', 'core.quotepath=off', '-c', 'color.ui=false', '-c', 'core.pager=cat', '-c', 'log.showSignature=false', '-c', 'diff.submodule=short', '--no-optional-locks', ...args], ro)
  }
  const run = async (args: string[], ro: GitRunOpts): Promise<GitOut> => {
    if (isAppleStub()) {
      const a = await available()
      if (!a.ok && a.code === 'missing') throw new GitError('missing')
    }
    const own = await repoRuns(args, ro)
    if ((ro.unattended && own.net) || (args[0] === 'submodule' && (own.net || own.update)) || (args[0] === 'worktree' && args[1] === 'add' && own.moves)) throw new GitError('untrusted')
    if (args[0] === 'submodule') {
      const baseDirs = ro.noFilters ? [ro.noFilters.commonDir, ro.noFilters.gitDir] : ro.env?.GIT_DIR ? gitDirs(ro.env.GIT_DIR) : gitDirsAbove(ro.cwd)
      if (baseDirs.includes(NOT_PLAIN)) throw new GitError('untrusted')
      for (const sub of submoduleGitDirs([...new Set(baseDirs)])) {
        const subRuns = await askRuns({ cwd: ro.cwd, env: { ...ro.env, GIT_DIR: sub } })
        if (subRuns.net || subRuns.update || subRuns.moves || subRuns.hooks.length || subRuns.filters.length) throw new GitError('untrusted')
      }
    }
    const off = [...own.hooks, ...(ro.noFilters ? own.filters : [])]
    if (ASKED.has(args[0]!) && !ro.unattended) return exec([...off, ...args], ro)
    // Any reading call fetches what a partial clone lacks. "Fetching" from a folder runs what that folder's settings name, so only
    // servers, however the address was written; a folder just for the background fetch, when it is plainly the person's.
    // A submodule: Git itself refuses folders and helpers there, unless the person allowed them for the whole computer. Before 2.38.1 it
    // took any folder: said here, the older ones do the same.
    if (args[0] === 'submodule') return exec(['-c', 'protocol.ext.allow=never', '-c', 'protocol.fd.allow=never', ...(own.file ? [] : ['-c', 'protocol.file.allow=user']), ...off, ...args], ro) // own.net was refused above
    const dirs = ro.env?.GIT_DIR ? gitDirs(ro.env.GIT_DIR) : gitDirsAbove(ro.cwd)
    const folders = args[0] === 'fetch' && !own.net && own.own.some(([k]) => k.startsWith('remote.')) && !dirs.includes(NOT_PLAIN) && plainFolders(own.own, dirs)
    return exec([...off, ...args], { ...ro, env: { ...ro.env, GIT_ALLOW_PROTOCOL: `http:https:ssh:git${folders ? ':file' : ''}`,
      ...(own.net && { GIT_NO_LAZY_FETCH: '1', GIT_LFS_SKIP_SMUDGE: '1' }) } })
  }
  /** The programs this repository's own config names (a folder can arrive with its .git inside), and the -c that turn them off.
   *  What the person set for the whole computer always stays. filters: large files and git-crypt keep working; never off for a
   *  commit, it would store other bytes. Git is asked only when the text of the config can hold one. */
  async function repoRuns(args: string[], ro: GitRunOpts): Promise<Runs> {
    // Nobody is watching these: always Git's own answer, never our reading of its files.
    if (ro.unattended || args[0] === 'submodule') return askRuns(ro)
    // Read again from the folder each time: its .git can come to point elsewhere after we first looked.
    const dirs = ro.env?.GIT_DIR ? gitDirs(ro.env.GIT_DIR) : gitDirsAbove(ro.cwd)
    const configs = dirs.map((d) => (d === NOT_PLAIN ? '' : readText(path.join(d, 'config'))))
    const text = [...configs, ...dirs.map((d) => (d === NOT_PLAIN ? '' : readText(path.join(d, 'config.worktree'))))].join('\n')
    // An included file can change on its own.
    if (dirs.includes(NOT_PLAIN) || !configs.some(Boolean) || /include/i.test(text)) return askRuns(ro)
    if (!MAY_RUN.test(text)) return NO_RUNS
    const key = dirs.join('\0')
    const had = asked.get(key)
    if (had?.text === text) return had.runs
    const runs = askRuns(ro)
    asked.set(key, { text, runs })
    runs.catch(() => { if (asked.get(key)?.runs === runs) asked.delete(key) })
    return runs
  }
  async function askRuns(ro: GitRunOpts): Promise<Runs> {
    const all = (await exec(['config', '--includes', '--show-scope', '-z', '--get-regexp',
      '^(filter|hook|core|credential|remote|alias|http|protocol|lfs|submodule|url|includeif|extensions)\\.'], { cwd: ro.cwd, env: ro.env, ok: [0, 1] })).stdout.toString().split('\0')
    const hooks = new Set<string>(), filters = new Set<string>(), lfs = new Set<string>()
    const own: [string, string, string][] = []
    let update = false, file = false, extension = false, moves = false
    for (let i = 0; i + 1 < all.length; i += 2) {
      const [name = '', ...rest] = all[i + 1]!.split('\n')
      const value = rest.join('\n'), k = name.toLowerCase()
      const filter = /^filter\.(.*)\.(?:clean|smudge|process)$/s.exec(name)?.[1]
      if (filter !== undefined && LFS.test(value)) lfs.add(filter)
      file ||= /^(?:system|global)$/.test(all[i]!) && /^protocol\.(?:file\.)?allow$/.test(k)
      if (!/^(?:local|worktree)$/.test(all[i]!)) continue
      if (filter !== undefined && value && !LFS.test(value) && !GIT_CRYPT.test(value)) filters.add(filter)
      const hook = /^hook\.(.*)\.[^.]+$/s.exec(name)?.[1]
      if (hook !== undefined) hooks.add(hook)
      moves ||= k.startsWith('includeif.') && !k.startsWith('includeif.hasconfig:')
      extension ||= k.startsWith('lfs.extension.')
      update ||= /^submodule\..*\.update$/s.test(k) ? value.startsWith('!') : /^submodule\..*\.gitdir$/s.test(k)
      own.push([k, value, name])
    }
    if (extension) for (const n of lfs) filters.add(n)
    if ([...filters, ...hooks].some((n) => /[=\ufffd]/.test(n))) throw new GitError('untrusted') // -c cannot name it (\ufffd: bytes that are not UTF-8)
    return { net: ownNet(own), own, update, file, moves, hooks: [...hooks].flatMap((n) => ['-c', `hook.${n}.enabled=false`]),
      filters: [...filters].flatMap((n) => ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((v) => ['-c', `filter.${n}.${v}`])) }
  }

  const available: Git['available'] = () => {
    if (missingAt && Date.now() - missingAt >= (o.retryMs ?? 5_000)) avail = undefined
    if (avail) return avail
    missingAt = 0
    const p = (avail = probe())
    void p.then((a) => { if (!a.ok && a.code === 'missing' && avail === p) missingAt = Date.now() })
    return p
  }
  const probe = async (): ReturnType<Git['available']> => {
    bin ??= o.findGit?.() ?? null
    if (!bin) return { ok: false, code: 'missing' } as const
    // macOS's /usr/bin/git without the Command Line Tools opens an installer dialog: never call it then.
    if (isAppleStub()
      && !(await spawnRaw(o.xcodeSelect ?? { command: 'xcode-select', args: [] }, ['-p'], { cwd: os.tmpdir(), timeoutMs: 10_000 }).catch(() => null)))
      return { ok: false, code: 'missing' } as const
    const v = await exec(['--version'], { cwd: os.tmpdir(), timeoutMs: 15_000 }).catch(() => null)
    const m = v && /(\d+)\.(\d+)/.exec(v.stdout.toString())
    if (!m) return { ok: false, code: 'missing' } as const
    const [a, b] = [Number(m[1]), Number(m[2])]
    return a > MIN[0] || (a === MIN[0] && b >= MIN[1]) ? { ok: true } as const : { ok: false, code: 'git_old' } as const
  }

  /** Our bare repo for a folder without Git (same capture code). Refused for home, drive roots and our own data. */
  async function shadow(cwd: string): Promise<Repo | { skip: string }> {
    if (folderKey(cwd) === folderKey(home) || isDriveRoot(cwd) || [dirs.data, dirs.chats, dirs.worktrees, dirs.checkpoints].some((d) => within(d, cwd)))
      return { skip: 'home' }
    const gitDir = path.join(dirs.checkpoints, `${createHash('sha1').update(folderKey(cwd)).digest('hex')}.git`)
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
      fs.mkdirSync(dirs.checkpoints, { recursive: true })
      await run(['init', '-q', '--bare', gitDir], { cwd: dirs.checkpoints })
      fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true })
      fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), SHADOW_EXCLUDE)
      fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), SHADOW_ATTRIBUTES)
    }
    return { root: cwd, gitDir, commonDir: gitDir, shadow: true }
  }

  async function find(given: string): Promise<Repo | { skip: string }> {
    const a = await available()
    if (!a.ok) return { skip: a.code === 'git_old' ? 'git_old' : 'no_git' }
    if (!fs.existsSync(given)) return { skip: 'error' }
    const cwd = real(given)
    let lines: string[]
    try {
      lines = (await run(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], { cwd })).stdout.toString().split('\n')
    } catch (e) {
      if (e instanceof GitError && e.code === 'untrusted') return { skip: 'untrusted' }
      if (e instanceof GitError && e.code === 'failed' && /not a git repository/i.test(e.stderr)) return shadow(cwd)
      return { skip: 'error' } // inside .git, a bare repo, a broken Git
    }
    const [top, gitDir, common] = lines
    if (!top || !gitDir || !common || lines.length !== 4) return { skip: 'error' } // a line end inside a path
    const root = real(top)
    // A dotfiles repo at home or a drive root is not this folder's Git; nor a repo around our own data folders.
    const ours = [dirs.data, dirs.chats, dirs.worktrees].some((d) => within(cwd, d) && !within(root, d))
    if (folderKey(root) === folderKey(home) || isDriveRoot(root) || ours) return shadow(cwd)
    return { root, gitDir: real(gitDir), commonDir: real(path.resolve(cwd, common)), shadow: false }
  }

  /** A .git in the folder or above it, short of home and the drive root (find() ignores those). */
  function gitAbove(cwd: string): boolean {
    for (let d = real(cwd); !isDriveRoot(d) && folderKey(d) !== folderKey(home); d = path.dirname(d)) if (fs.existsSync(path.join(d, '.git'))) return true
    return false
  }
  function lookUp(cwd: string, k: string): Promise<Repo | { skip: string }> {
    const p = find(cwd)
    repos.set(k, p)
    const drop = () => { if (repos.get(k) === p) repos.delete(k) }
    void p.then((r) => { if ('skip' in r && (r.skip === 'error' || r.skip === 'no_git')) drop() }, drop)
    return p
  }

  return {
    dirs,
    run,
    available,
    async repoOf(cwd) {
      const k = folderKey(cwd)
      const known = repos.get(k)
      if (!known) return lookUp(cwd, k)
      const r = await known
      // `git init` after the first look: the folder's own repository takes over from our private one.
      return !('skip' in r) && r.shadow && gitAbove(cwd) ? lookUp(cwd, k) : r
    },
    forgetRepo(cwd) {
      if (!cwd) return void repos.clear()
      const k = folderKey(cwd)
      for (const key of [...repos.keys()]) if (within(key, k)) repos.delete(key)
    },
    locked(key, fn) {
      const next = (locks.get(key) ?? Promise.resolve()).then(fn, fn)
      const tail = next.then(() => {}, () => {})
      locks.set(key, tail)
      void tail.then(() => { if (locks.get(key) === tail) locks.delete(key) })
      return next
    },
    isLocked: (key) => locks.has(key),
    track(p) {
      pending.add(p)
      void p.then(() => pending.delete(p), () => pending.delete(p))
      return p
    },
    async drain() {
      while (pending.size) await Promise.allSettled([...pending])
    },
    get closed() {
      return closed
    },
    killAll() {
      closed = true
      for (const p of procs) killTree(p)
    },
  }
}
