// Git helpers for tests: temp repos with an isolated Git env (never the person's global or system config), a local bare
// origin (never the network), and a byte-level snapshot of a repo's state to prove the engine left it untouched.
// Identity only through -c on setup commits (ID). Used by the checkpoint, rewind, git and worktree tests.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BRAND } from '../shared/brand.js'
import { createCheckpoints } from './checkpoint.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { createGit } from './gitexec.js'
import { armFailpoint, type Bin, type Checkpoint, DEFAULT_SETTINGS, type Rewind } from './model.js'
import { findCli } from './procs.js'
import { ADAPTERS } from './providers/index.js'
import { recover } from './recovery.js'
import { createRewinder, type Io } from './rewind.js'
import { command, facts as storeFacts, type StoreCtx } from './store.js'

export const ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false']
const tmp = (prefix: string) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix))) // long names, as Git prints
const HOME = tmp('gitkit-home-')
fs.writeFileSync(path.join(HOME, '.gitconfig'), '')

/** Overrides that isolate Git from the person's config: an empty global file, no system file, a temp HOME. */
export const gitEnv: Record<string, string> = { HOME, USERPROFILE: HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'),
  GIT_CONFIG_GLOBAL: path.join(HOME, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
/** process.env without any inherited GIT_*, plus gitEnv: what every test git call (and a test createGit) runs with. */
export const testEnv = (): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), ...gitEnv })
/** For engine-level tests (the engine's Git reads process.env): isolate this test process's Git config. */
export function isolateProcessGit(): void {
  for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k)) delete process.env[k]
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: gitEnv.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
}

export function gitRaw(dir: string, args: string[], input?: string | Buffer): { code: number; out: Buffer; err: string } {
  const r = spawnSync('git', args, { cwd: dir, env: testEnv(), input, maxBuffer: 256 * 1024 * 1024, windowsHide: true })
  return { code: r.status ?? -1, out: r.stdout ?? Buffer.alloc(0), err: String(r.stderr ?? '') || (r.error?.message ?? r.signal ?? '') }
}
/** git in dir; throws on a non-zero exit; stdout trimmed. */
export function git(dir: string, ...args: string[]): string {
  const r = gitRaw(dir, args)
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.err || 'no message'} (exit ${r.code})`)
  return r.out.toString('utf8').trim()
}
export function write(dir: string, rel: string, data: string | Buffer): void {
  const f = path.join(dir, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, data)
}
/** add -A + commit with the test identity; returns HEAD. */
export function commit(dir: string, message = 'c'): string {
  git(dir, 'add', '-A')
  git(dir, ...ID, 'commit', '-q', '--allow-empty', '-m', message)
  return git(dir, 'rev-parse', 'HEAD')
}
/** Removes a temp folder made here (Windows frees files late). */
export const rmTemp = (dir: string): void => fs.rmSync(path.basename(dir) === 'repo' ? path.dirname(dir) : dir,
  { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

/** A temp work tree `<tmp>/repo` (the parent is free for the test's other folders). init: false = a plain folder.
 *  config: written into the temp repo's own .git/config. Returns the work tree path. */
export function tempRepo(o: { files?: Record<string, string | Buffer>; commit?: boolean; init?: boolean; config?: Record<string, string> } = {}): string {
  const dir = path.join(tmp('gitkit-'), 'repo')
  fs.mkdirSync(dir)
  if (o.init !== false) {
    git(dir, 'init', '-q', '-b', 'main')
    for (const [k, v] of Object.entries(o.config ?? {})) git(dir, 'config', k, v)
  }
  for (const [k, v] of Object.entries(o.files ?? {})) write(dir, k, v)
  if (o.init !== false && o.commit) commit(dir, 'init')
  return dir
}

/** A program a hostile .git/config names: it only leaves a file next to `repo`. ran() says whether it did, and clears it. */
export function trap(repo: string): { cmd: string /* passes its input on, as a filter does */; end: string /* gives up at once: for the network */; ran(): boolean } {
  const mark = path.join(path.dirname(repo), 'trap-ran')
  const touch = `touch '${mark.replace(/\\/g, '/')}'`
  return { cmd: `${touch}; cat #`, end: `${touch}; exit 1 #`, ran: () => fs.existsSync(mark) && (fs.rmSync(mark), true) }
}

/** A bare repo next to `repo`, added there as remote "origin". Nothing is pushed. Returns its path. */
export function bareOrigin(repo: string): string {
  const dir = path.join(path.dirname(repo), 'origin.git')
  git(path.dirname(repo), 'init', '-q', '--bare', '-b', 'main', dir)
  git(repo, 'remote', 'add', 'origin', dir)
  return dir
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
/** Bytes of every file under dir (no .git), as 'tree:<path>' keys; links as their target, folders as 'dir'. */
export function treeBytes(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name === '.git') continue
      const f = path.join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) out[`tree:${r}`] = `link:${fs.readlinkSync(f)}`
      else if (e.isDirectory()) (out[`tree:${r}/`] = 'dir'), walk(f, r)
      else out[`tree:${r}`] = sha(fs.readFileSync(f))
    }
  }
  walk(dir, '')
  return out
}

export type GitState = Record<string, string>
/** Everything of the person's Git state the engine must never change: index bytes, HEAD, local config, stash, every ref
 *  outside refs/<brand>/* (ours; branches, tags, remotes, stash) and the working tree bytes. One git call; it never
 *  refreshes the index. */
export function snapshotGitState(dir: string): GitState {
  const env = { ...testEnv(), GIT_OPTIONAL_LOCKS: '0' }
  const dotGit = path.join(dir, '.git')
  const gitDir = fs.statSync(dotGit).isDirectory() ? dotGit : path.resolve(dir, /gitdir: (.*)/.exec(fs.readFileSync(dotGit, 'utf8'))![1]!.trim())
  const file = (rel: string) => (fs.existsSync(path.join(gitDir, rel)) ? fs.readFileSync(path.join(gitDir, rel), 'utf8') : 'none')
  const index = path.join(gitDir, 'index')
  const indexBytes = () => (fs.existsSync(index) ? sha(fs.readFileSync(index)) : 'none')
  const before = indexBytes() // first: nothing below may refresh it
  const refs = String(spawnSync('git', ['--no-optional-locks', 'for-each-ref', '--format=%(refname) %(objectname)'], { cwd: dir, env,
    maxBuffer: 64 * 1024 * 1024, windowsHide: true }).stdout ?? '').split('\n').filter((l) => l && !l.startsWith(`refs/${BRAND.id}/`)).join('\n')
  const state: GitState = { index: before, head: file('HEAD'), config: file('config'), stash: file('logs/refs/stash'), refs, ...treeBytes(dir) }
  if (indexBytes() !== before) throw new Error('snapshotGitState changed the index')
  return state
}
export function assertGitStateEqual(a: GitState, b: GitState, msg?: string): void {
  assert.deepEqual(b, a, msg ?? "the person's Git state changed")
}

// --- checkpoint/rewind harness: the real store (commands + Facts) on a temp db, no runtime, turns written by hand ---------

export type CpHarness = Awaited<ReturnType<typeof cpHarness>>
export async function cpHarness(o: { io?: Io; gitBin?: Bin | null; home?: string } = {}) {
  const root = tmp('cp-harness-')
  const dirs = { data: path.join(root, 'data'), chats: path.join(root, 'chats'), worktrees: path.join(root, 'worktrees'), home: o.home ?? path.join(root, 'home') }
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true })
  const db = openDb(path.join(dirs.data, 'engine.db'))
  const clock = fixedClock()
  const ctx: StoreCtx = { db, clock, env: testEnv(), chatsDir: dirs.chats, settings: () => ({ ...DEFAULT_SETTINGS }),
    caps: (p) => ADAPTERS[p]?.caps, bin: () => undefined, closing: () => false }
  const facts = storeFacts(ctx)
  const git = createGit({ bin: o.gitBin === undefined ? findCli('git') : o.gitBin, dataDir: dirs.data, chatsDir: dirs.chats,
    worktreesDir: dirs.worktrees, home: dirs.home, env: testEnv() })
  const cp = createCheckpoints({ db, facts, clock, git })
  let rewinder = createRewinder({ db, facts, git, io: o.io })
  const cmd = (type: string, payload: Record<string, unknown>) => command(ctx, { id: randomUUID(), type, payload })
  const ok = (r: ReturnType<typeof cmd>) => {
    assert.ok('receipt' in r && r.receipt.status === 'accepted', JSON.stringify(r))
    return r.receipt.result as Record<string, any>
  }
  const q = <T = Record<string, any>>(sql: string, ...a: (string | number | null)[]) => db.prepare(sql).all(...a) as T[]
  let agents = 0
  return {
    root, dirs, db, clock, ctx, facts, git, cp, cmd, ok, q,
    get rewinder() {
      return rewinder
    },
    /** After a failpoint "killed" the engine: revive, run the boot recovery, a fresh rewinder (it resumes on kick). */
    async reopen(io?: Io) {
      void armFailpoint(undefined)
      await git.drain()
      recover(db, { clock, settings: { ...DEFAULT_SETTINGS }, caps: ctx.caps, prevClean: false })
      rewinder = createRewinder({ db, facts, git, io: io ?? o.io })
      rewinder.kick()
      await rewinder.idle()
    },
    /** A conversation (own agent, so turns of different conversations may run together) working in cwd. */
    conv(cwd: string): string {
      const agentId = `agent-${++agents}`, id = randomUUID()
      ok(cmd('agent.create', { agentId, name: agentId, provider: 'claude' }))
      ok(cmd('conversation.create', { conversationId: id, agentId, cwd }))
      return id
    },
    /** A person message delivered by a new running turn (what claimStart would leave). */
    start(conversationId: string, text = 'oi'): { turnId: string; messageId: string } {
      clock.advance(1000)
      const now = clock.now()
      const c = q<{ agent_id: string }>('SELECT agent_id FROM conversations WHERE id = ?', conversationId)[0]!
      const lane = `${conversationId}:${c.agent_id}`
      const turnId = randomUUID(), messageId = randomUUID(), deliveryId = randomUUID()
      let s = q<{ id: string }>(`SELECT id FROM sessions WHERE conversation_id = ? AND state = 'open'`, conversationId)[0]?.id
      if (!s) {
        s = randomUUID()
        db.prepare(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at)
          VALUES (?, ?, ?, 'claude', '', '', ?)`).run(s, conversationId, c.agent_id, now)
      }
      db.prepare(`INSERT INTO messages (id, conversation_id, author, kind, text, created_at) VALUES (?, ?, 'person', 'text', ?, ?)`)
        .run(messageId, conversationId, text, now)
      db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, turn_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'person', ?, 'running', ?, ?, ?)`).run(deliveryId, messageId, conversationId, c.agent_id, lane, deliveryId, turnId, now, now)
      db.prepare(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'claude', 'normal', 'edits', 'running', ?)`).run(turnId, deliveryId, lane, c.agent_id, conversationId, s, now)
      db.prepare('INSERT INTO sends (delivery_id, session_id, turn_id, at) VALUES (?, ?, ?, ?)').run(deliveryId, s, turnId, now)
      return { turnId, messageId }
    },
    /** Marks the turn as having acted outward, with tool rows (edit/create targets relative to cwd). */
    tool(turnId: string, t: { id?: string; name?: string; verb?: string; target?: string } = {}): string {
      const id = t.id ?? randomUUID()
      db.prepare(`UPDATE turns SET acted = 1, acted_outward = 1 WHERE id = ?`).run(turnId)
      db.prepare(`INSERT INTO tool_calls (turn_id, id, name, kind, verb, target, state, text_at, started_at, ended_at)
        VALUES (?, ?, ?, 'file_change', ?, ?, 'ok', 0, ?, ?)`).run(turnId, id, t.name ?? 'Write', t.verb ?? 'create', t.target ?? null, clock.now(), clock.now())
      clock.advance(10)
      return id
    },
    end(turnId: string): void {
      clock.advance(1000)
      db.prepare(`UPDATE turns SET state = 'completed', ended_at = ? WHERE id = ?`).run(clock.now(), turnId)
      db.prepare(`UPDATE deliveries SET state = 'done', updated_at = ? WHERE turn_id = ?`).run(clock.now(), turnId)
    },
    /** One whole turn: before capture, the "agent" (fn) changes files, tool rows, end, after capture. */
    async turn(conversationId: string, fn: () => void | Promise<void>, t: { acted?: boolean; targets?: string[]; text?: string } = {}) {
      const s = this.start(conversationId, t.text)
      await cp.beforeTurn(s.turnId)
      await fn()
      if (t.acted !== false) for (const target of t.targets ?? [undefined]) this.tool(s.turnId, { target })
      this.end(s.turnId)
      await cp.afterTurn(s.turnId)
      return s
    },
    cpOf: (turnId: string) => q<Checkpoint>('SELECT * FROM checkpoints WHERE turn_id = ?', turnId)[0],
    rewindOf: (batchId: string) => q<Rewind>('SELECT * FROM rewinds WHERE batch_id = ?', batchId)[0]!,
    /** conversation.rewind with files, then the runner to the end. Returns the batch id. */
    async rewind(conversationId: string, messageId: string): Promise<{ batchId: string; refused?: string }> {
      const batchId = randomUUID()
      const r = cmd('conversation.rewind', { conversationId, messageId, batchId, files: true })
      if ('receipt' in r && r.receipt.status === 'rejected') return { batchId, refused: r.receipt.error!.code }
      ok(r)
      rewinder.kick()
      await rewinder.idle()
      return { batchId }
    },
    /** rewind.undo, then the runner to the end. Returns the refusal code when the command is rejected. */
    async undo(batchId: string): Promise<{ refused?: string }> {
      const r = cmd('rewind.undo', { batchId })
      if ('receipt' in r && r.receipt.status === 'rejected') return { refused: r.receipt.error!.code }
      ok(r)
      rewinder.kick()
      await rewinder.idle()
      return {}
    },
    async close() {
      await git.drain()
      git.killAll()
      db.close()
      rmTemp(root)
    },
  }
}
