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

export type GitErrorCode = 'missing' | 'git_old' | 'timeout' | 'untrusted' | 'failed' | 'too_big' | 'closed'
export class GitError extends Error {
  constructor(readonly code: GitErrorCode, readonly exit: number | null = null, readonly stderr = '' /* redacted */) {
    super(code)
  }
}
export type GitRunOpts = { cwd: string; env?: Record<string, string> /* after the scrub */; input?: string | Buffer
  timeoutMs?: number /* default 30 s */; maxBytes?: number /* stdout cap, default 64 MiB */
  cut?: boolean /* over maxBytes: return what fits with cut=true instead of throwing too_big */
  magic?: boolean /* pathspec magic on (default: GIT_LITERAL_PATHSPECS=1) */; ok?: number[] /* exit codes that are not errors */ }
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
      '-c', 'core.quotepath=off', '-c', 'color.ui=false', '--no-optional-locks', ...args], ro)
  }
  const run = async (args: string[], ro: GitRunOpts): Promise<GitOut> => {
    if (isAppleStub()) {
      const a = await available()
      if (!a.ok && a.code === 'missing') throw new GitError('missing')
    }
    return exec(args, ro)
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
      lines = (await run(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], { cwd })).stdout.toString().trim().split(/\r?\n/)
    } catch (e) {
      if (e instanceof GitError && e.code === 'untrusted') return { skip: 'untrusted' }
      if (e instanceof GitError && e.code === 'failed' && /not a git repository/i.test(e.stderr)) return shadow(cwd)
      return { skip: 'error' } // inside .git, a bare repo, a broken Git
    }
    const [top, gitDir, common] = lines
    if (!top || !gitDir || !common) return { skip: 'error' }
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
