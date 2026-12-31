// Test harness for the engine: temp data dir, fixed clock, fake provider CLIs fed from recordings,
// the INLOG oracle (what the provider really received), failpoint crashes and invariants after every step.
//
// Also the fake launcher: `node dist/engine/testkit.js <queueDir> [real CLI argv]` takes the next queued
// recording for that provider and becomes the fake CLI with it (each spawn consumes one recording).
import assert from 'node:assert/strict'
import { spawn as spawnChild, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BRAND } from '../shared/brand.js'
import { fixedClock } from './clock.js'
import { checkInvariants } from './invariants.js'
import { armFailpoint, PROVIDERS, type Bin, type Caps, type CommandOf, type CommandResult, type CommandType, type Engine,
  type EngineOpts, type FailpointName, type OpenEngine, type OpenOpts, type ProviderAdapter, type ProviderEvent, type ProviderId,
  type ProviderSession, type TurnInput } from './model.js'
import { killPidTree, sentLines } from './procs.js'

const HERE = fileURLToPath(import.meta.url)
const RECORDINGS = fileURLToPath(new URL('../../engine/providers/recordings/', import.meta.url))
const FAKE = fileURLToPath(new URL('./providers/fake-cli.js', import.meta.url))
const FAKE_GH = fileURLToPath(new URL('../../engine/testbin/fake-gh.mjs', import.meta.url))
const FAKE_GLAB = fileURLToPath(new URL('../../engine/testbin/fake-glab.mjs', import.meta.url))
const FAKE_USAGE = fileURLToPath(new URL('../../engine/testbin/fake-claude-usage.mjs', import.meta.url))
const KNOB = `${BRAND.envPrefix}_FAKE_`
// Loaded on use: every fake CLI spawn runs this file as its launcher and must start fast.
const openEngine: OpenEngine = async (o) => (await import('./engine.js')).openEngine(o)

/** One spawn of a fake CLI. `env` keys drop the OPENWIZARD_FAKE_ prefix: { STALL_AT: '3' }, { EXIT_AT: '5' }, { SPAWN_CHILD: '1' },
 *  { FS: fakeFs([...]) }. */
export type FakeSpawn = string | { recording: string; env?: Record<string, string> }
/** One INLOG line (JSONL), appended by the fake when OPENWIZARD_FAKE_INLOG is set. */
export type InlogEntry = { pid: number; at: number } & (
  | { kind: 'spawn'; argv: string[]; cwd: string } // argv = what the real CLI would get (launcher args removed)
  | { kind: 'in'; line: string } // one stdin line
  | { kind: 'eof' } // stdin closed
  | { kind: 'child'; child: number } // SPAWN_CHILD: the grandchild's pid
  | { kind: 'wait' | 'stall' | 'exit' } // blocked on stdin / silent for good / leaving
  | { kind: 'req'; method: string; path: string; body: unknown }) // one HTTP request (fake server)
export type TestClock = ReturnType<typeof fixedClock>

export type TestEngineOpts = Omit<EngineOpts, 'dataDir' | 'clock' | 'bins'> & {
  recordings?: Partial<Record<ProviderId, FakeSpawn[]>>
  clock?: TestClock
  bins?: { git?: Bin; gh?: Bin; glab?: Bin } // providers are always the fakes; gh and glab are absent unless given (ghBin(), glabBin())
}

/** The fake gh (engine/testbin/fake-gh.mjs) as a bin: tests never reach the network or the person's gh login. */
export const ghBin = (): Bin => ({ command: process.execPath, args: [FAKE_GH] })
/** The fake glab (engine/testbin/fake-glab.mjs) as a bin; its canned answers and call log live in the directory named by `dir`. */
export const glabBin = (dir: string): Bin => ({ command: process.execPath, args: [FAKE_GLAB], env: { OPENWIZARD_FAKE_GLAB_DIR: dir } })
/** OPENWIZARD_FAKE_FS for a stdio fake: after output line `at` (1-based, as STALL_AT counts) it writes these files into its
 *  cwd (UTF-8 text or bytes) and removes `rm`, so a recorded Write leaves the same file a real CLI would. */
export const fakeFs = (steps: { at: number; write?: Record<string, string | Buffer>; rm?: string[] }[]): string =>
  JSON.stringify(steps.map((s) => ({ at: s.at, write: Object.fromEntries(Object.entries(s.write ?? {}).map(([k, v]) =>
    [k, Buffer.from(v).toString('base64')])), ...(s.rm && { rm: s.rm }) })))

let gitHome: string | undefined
/** Git cut off from the person's config, for every engine test (checkpoints run Git on every turn): an empty global
 *  file, no system file, a temp HOME. The in-process engine reads process.env, so openTestEngine applies the config
 *  part there (HOME stays: other code reads it); engineProcess passes all of it to the engine it starts. */
export function gitTestEnv(): Record<string, string> {
  if (!gitHome) fs.writeFileSync(path.join((gitHome = tempDir('engine-git-')), 'empty'), '') // ponytail: one per test process, left in tmp
  return { GIT_CONFIG_GLOBAL: path.join(gitHome, 'empty'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', HOME: gitHome, USERPROFILE: gitHome }
}
const noGitEnv = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_/i.test(k)))
export type TestEngine = {
  readonly engine: Engine // the current life; replaced by crash()
  readonly dir: string // temp root: data/, queue/, inlog.jsonl
  readonly clock: TestClock
  readonly inlogFile: string
  push(provider: ProviderId, ...spawns: FakeSpawn[]): void // queue more recordings
  cmd<K extends CommandType>(type: K, payload: CommandOf<K>['payload'], id?: string): CommandResult
  tick(): void
  advance(ms: number): void // clock.advance(ms) then tick()
  idle(): Promise<void>
  check(): void // asserts checkInvariants() === []; cmd/tick/advance/idle/crash call it
  inlog(): InlogEntry[]
  failAt(name: FailpointName): Promise<FailpointName> // arm; resolves when it fires, then call crash()
  crash(): Promise<void> // abandon() + reopen on the same dir and clock (recover runs)
  restart(): Promise<void> // clean close() + reopen (recover runs)
  close(): Promise<void> // clean close, then the temp dir is removed
}

/** A fresh temp dir, symlinks resolved (macOS tmp is /var -> /private/var, and SQLite reports the real path). The caller
 *  removes it (TestEngine.close() removes its own). */
export const tempDir = (prefix = 'engine-test-'): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

/** `claude-turn` -> engine/providers/recordings/claude-turn.jsonl; absolute paths pass through. */
export const recordingPath = (name: string): string => (path.isAbsolute(name) ? name : path.join(RECORDINGS, `${name}.jsonl`))

/** Reads the INLOG oracle; missing file = nothing received yet. */
export function readInlog(file: string): InlogEntry[] {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as InlogEntry)
}

function fakesQuiet(inlogFile: string): boolean {
  const s = new Map<number, { last: string; read: number; done: boolean }>()
  for (const e of readInlog(inlogFile)) {
    const f = s.get(e.pid) ?? { last: '', read: 0, done: false }
    if (e.kind === 'in') f.read++
    if (e.kind === 'stall' || e.kind === 'exit') f.done = true
    if (e.kind === 'in' || e.kind === 'eof' || e.kind === 'wait' || e.kind === 'spawn') f.last = e.kind
    s.set(e.pid, f)
  }
  return [...s].every(([pid, f]) => f.done || !alive(pid) || (f.last === 'wait' && f.read >= (sentLines.get(pid) ?? 0)))
}

/** Queue dirs + bins that make each provider spawn the next queued recording. */
export function fakeBins(dir: string, inlogFile: string) {
  let n = 0
  const queue = (p: ProviderId) => path.join(dir, 'queue', p)
  const push = (p: ProviderId, ...spawns: FakeSpawn[]) => {
    fs.mkdirSync(queue(p), { recursive: true })
    for (const s of spawns) {
      const o = typeof s === 'string' ? { recording: s } : s
      fs.writeFileSync(path.join(queue(p), `${String(n++).padStart(5, '0')}.json`), JSON.stringify({ ...o, recording: recordingPath(o.recording) }))
    }
  }
  const bins = Object.fromEntries(PROVIDERS.map((p) => {
    fs.mkdirSync(queue(p), { recursive: true })
    return [p, { command: process.execPath, args: [HERE, queue(p)], env: { [`${KNOB}INLOG`]: inlogFile } } satisfies Bin]
  })) as Record<ProviderId, Bin>
  return { bins, push }
}


export async function openTestEngine(o: TestEngineOpts = {}): Promise<TestEngine> {
  const { recordings, clock = fixedClock(), bins, ...rest } = o
  const { HOME: _h, USERPROFILE: _u, ...git } = gitTestEnv()
  for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k)) delete process.env[k]
  Object.assign(process.env, git)
  const dir = tempDir()
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(dataDir)
  const inlogFile = path.join(dir, 'inlog.jsonl')
  const fake = fakeBins(dir, inlogFile)
  for (const [p, list] of Object.entries(recordings ?? {})) fake.push(p as ProviderId, ...list)
  const opts: EngineOpts = { sleepGapMs: Infinity, chatsDir: path.join(dir, 'chats'), ...rest, dataDir, clock, bins: { ...fake.bins, ...bins } }
  let engine = await openEngine(opts)
  const check = () => assert.deepEqual(checkInvariants(engine.db, engine.live), [])
  const te: TestEngine = {
    get engine() {
      return engine
    },
    dir,
    clock,
    inlogFile,
    push: fake.push,
    cmd(type, payload, id = randomUUID()) {
      const r = engine.command({ id, type, payload })
      check()
      return r
    },
    tick() {
      engine.tick()
      check()
    },
    advance(ms) {
      clock.advance(ms)
      te.tick()
    },
    async idle() {
      // The engine's own idle() guesses by time; on a loaded machine a fake can still be reading or replaying.
      // Quiet = every fake stalled, gone, or blocked on stdin having read every line the engine wrote to it.
      const end = Date.now() + 15_000
      do await engine.idle()
      while (!fakesQuiet(inlogFile) && Date.now() < end && (await new Promise((r) => setTimeout(r, 20)), true))
      await engine.idle() // reads what the quiet fakes printed last
      check()
    },
    check,
    inlog: () => readInlog(inlogFile),
    failAt: (name) => armFailpoint(name),
    async crash() {
      engine.abandon()
      void armFailpoint(undefined)
      engine = await openEngine(opts)
      check()
    },
    async restart() {
      await engine.close()
      engine = await openEngine(opts)
      check()
    },
    async close() {
      try {
        await engine.close()
        // Windows keeps a folder locked while a process started in it lives: wait for our fakes to go.
        const pids = readInlog(inlogFile).filter((e) => e.kind === 'spawn').map((e) => e.pid)
        await until(() => !pids.some(alive), 'fake CLIs gone after close', 8_000).catch(() => {})
      } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 /* Windows frees a dead process's cwd late */ })
      }
    },
  }
  return te
}

// --- small helpers for engine tests ---------------------------------------------------------------

export type Row = Record<string, any>
export const rows = (te: TestEngine, sql: string, ...a: (string | number | null)[]): Row[] =>
  (te.engine.db.prepare(sql).all(...a) as Row[]).map((r) => ({ ...r }))
export const row = (te: TestEngine, sql: string, ...a: (string | number | null)[]): Row => rows(te, sql, ...a)[0]!
export function accepted(r: CommandResult): Row {
  assert.ok('receipt' in r && r.receipt.status === 'accepted', JSON.stringify(r))
  return (r.receipt.result ?? {}) as Row
}
export function refused(r: CommandResult): string {
  assert.ok('receipt' in r && r.receipt.status === 'rejected', JSON.stringify(r))
  return r.receipt.error!.code
}
/** Opens a test engine, runs fn, always closes it. */
export async function run(o: TestEngineOpts, fn: (te: TestEngine) => Promise<void>): Promise<void> {
  const te = await openTestEngine(o)
  try {
    await fn(te)
  } finally {
    await te.close()
  }
}
export const lastTurn = (te: TestEngine): Row => row(te, 'SELECT * FROM turns ORDER BY created_at DESC, rowid DESC LIMIT 1')
/** Notice codes in the order they were written. */
export const notices = (te: TestEngine): string[] => rows(te, `SELECT meta FROM messages WHERE kind = 'notice'`).map((m) => JSON.parse(m.meta).code as string)
/** INLOG stdin lines matching re. */
export const inLines = (te: TestEngine, re: RegExp): InlogEntry[] => te.inlog().filter((e) => e.kind === 'in' && re.test(e.line))
/** Agent (claude haiku unless `agent` says otherwise) + conversation in a fresh folder; returns that folder. */
export async function chat(te: TestEngine, o: { agentId?: string; conversationId?: string; create?: boolean
  agent?: Partial<CommandOf<'agent.create'>['payload']> } = {}): Promise<string> {
  const agentId = o.agentId ?? 'a1'
  const conversationId = o.conversationId ?? 'c1'
  const cwd = path.join(te.dir, 'work', conversationId)
  fs.mkdirSync(cwd, { recursive: true })
  if (o.create !== false) accepted(te.cmd('agent.create', { agentId, name: agentId, provider: 'claude', model: 'haiku', ...o.agent }))
  accepted(te.cmd('conversation.create', { conversationId, agentId, cwd }))
  return cwd
}
/** INLOG spawns, optionally only those whose argv includes `arg`. */
export const spawns = (te: TestEngine, arg?: string) =>
  te.inlog().flatMap((e) => (e.kind === 'spawn' && (!arg || e.argv.includes(arg)) ? [e] : []))
/** stream-json user lines the fake CLIs received (claude). */
export const userLines = (te: TestEngine): Row[] => te.inlog().flatMap((e) => {
  if (e.kind !== 'in') return []
  try {
    const m = JSON.parse(e.line) as Row
    return m.type === 'user' ? [m] : []
  } catch {
    return []
  }
})
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
/** Polls a condition (real time) for things that happen on the provider's side. */
export async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (!(await Promise.resolve().then(cond).catch(() => false))) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** Caps of a resumable, natively steering CLI (codex-like) for scripted adapters. */
export const CAPS: Caps = { verified: true, resume: true, steer: 'native', interruptAck: true, approvals: true, compact: 'native',
  usage: 'per_turn', effort: false, process: 'per_lane', respawnOn: ['model', 'level'] }
export type ScriptedSession = ProviderSession & { emit(e: ProviderEvent): void; sent: TurnInput[]; steers: TurnInput[]
  compacts: TurnInput[]; interrupts: number; closed: boolean }
/** An in-process adapter the test drives: each hook decides when (and whether) a call resolves. */
export function scripted(caps: Caps, h: { open?(o: OpenOpts): Promise<void> | void; send?(s: ScriptedSession, i: TurnInput): unknown
  steer?(s: ScriptedSession, i: TurnInput): unknown; interrupt?(s: ScriptedSession): unknown } = {}) {
  const sessions: ScriptedSession[] = []
  const adapter: ProviderAdapter = { id: 'codex', caps, async open(o, emit) {
    await h.open?.(o)
    const s: ScriptedSession = { emit, sent: [], steers: [], compacts: [], interrupts: 0, closed: false,
      spawned: { model: o.model, level: o.level, effort: o.effort },
      send: async (i) => void (s.sent.push(i), await h.send?.(s, i)),
      ...(caps.steer !== 'restart' && { steer: async (i: TurnInput) => void (s.steers.push(i), await h.steer?.(s, i)) }),
      compact: async (i) => void (s.compacts.push(i), setImmediate(() => (emit({ t: 'ack' }), emit({ t: 'end', outcome: 'completed' })))),
      interrupt: async () => void (s.interrupts++, await h.interrupt?.(s)),
      answer: async () => {},
      close: async () => void (s.closed = true) }
    sessions.push(s)
    setImmediate(() => emit({ t: 'session', id: `thr-${sessions.length}` }))
    return s
  } }
  return { adapter, sessions, got: () => sessions.flatMap((s) => [...s.sent, ...s.steers].map((i) => i.text)) }
}

// --- the real engine process (dist/engine/main.js) with fake CLIs on its PATH ----------------------

const MAIN = fileURLToPath(new URL('./main.js', import.meta.url))
const VERSIONS: Record<string, string> = { claude: '2.1.302', codex: '0.166.0', opencode: '1.19.3', gemini: '0.66.0' }

export type EngineProcess = {
  readonly dir: string
  readonly data: string
  pid(): number
  push(provider: ProviderId, ...spawns: FakeSpawn[]): void
  start(env?: Record<string, string>): Promise<void> // Git always isolated (gitTestEnv)
  cmd<K extends CommandType>(type: K, payload: CommandOf<K>['payload'], id?: string): Promise<CommandResult>
  get<T = any>(p: string): Promise<T>
  inlog(): InlogEntry[]
  hardKill(): Promise<void> // like a crash: the engine alone, never its tree (the reaper must clean up)
  stop(): Promise<void> // clean: stdin EOF (the desktop's lifeline)
  cleanup(): Promise<void>
}

/** Out-of-process engine: fake `claude`/`codex`/... shims on a minimal PATH, each spawn taking the next queued recording. */
export function engineProcess(): EngineProcess {
  const dir = tempDir('engine-proc-')
  const data = path.join(dir, 'data')
  const binDir = path.join(dir, 'bin')
  const inlogFile = path.join(dir, 'inlog.jsonl')
  fs.mkdirSync(binDir, { recursive: true })
  const fake = fakeBins(dir, inlogFile)
  const SIGNED_IN: Record<string, string> = { claude: '{"loggedIn":true,"subscriptionType":"pro"}', codex: 'Logged in using ChatGPT', opencode: '1 credentials' }
  for (const p of ['claude', 'codex', 'opencode', 'gemini']) {
    // The shim answers --version and the sign-in checks itself (provider detection: they must never eat a queued
    // recording) and otherwise becomes the testkit fake launcher.
    fs.writeFileSync(path.join(binDir, `${p}.js`), `if (process.argv.includes('--version')) { console.log(${JSON.stringify(VERSIONS[p])}); process.exit(0) }
if (['auth', 'login'].includes(process.argv[2])) { console.log(${JSON.stringify(SIGNED_IN[p] ?? '')}); process.exit(0) }
process.argv.splice(1, 1, ${JSON.stringify(HERE)}, ${JSON.stringify(path.join(dir, 'queue', p))})
import(${JSON.stringify(pathToFileURL(HERE).href)})\n`)
    if (process.platform === 'win32') fs.writeFileSync(path.join(binDir, `${p}.cmd`), `@"%~dp0\\${p}.js" %*\r\n`)
    else fs.writeFileSync(path.join(binDir, p), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/${p}.js" "$@"\n`, { mode: 0o755 })
  }
  let child: ReturnType<typeof spawnChild> | undefined
  let base = ''
  const auth = { authorization: `Bearer ${randomUUID()}` } // the per-launch API token, handed over like the desktop does (ADR-039)
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const sys = process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin']
  const ep: EngineProcess = {
    dir,
    data,
    pid: () => child!.pid!,
    push: (p, ...spawns) => fake.push(p, ...spawns.map((s) => {
      const o = typeof s === 'string' ? { recording: s } : s
      return { ...o, env: { INLOG: inlogFile, ...o.env } } // the engine strips our env from CLIs: the knob rides in the queue
    })),
    async start(env = {}) {
      const c = (child = spawnChild(process.execPath, [MAIN], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...noGitEnv(process.env), ...gitTestEnv(),
        [`${BRAND.envPrefix}_HOME`]: data, [`${BRAND.envPrefix}_PORT`]: '0', [`${BRAND.envPrefix}_TOKEN`]: auth.authorization.slice(7), [pathKey]: [binDir, path.dirname(process.execPath), ...sys].join(path.delimiter), ...env } }))
      let out = ''
      base = await new Promise<string>((ok, no) => {
        c.stdout!.on('data', (b) => {
          out += b
          const m = /listening (http:\/\/127\.0\.0\.1:\d+)/.exec(out)
          if (m) ok(m[1]!)
        })
        c.stderr!.on('data', (b) => (out += b))
        c.on('exit', (code) => no(new Error(`engine exited ${code}: ${out}`)))
      })
    },
    async cmd(type, payload, id = randomUUID()) {
      const r = await fetch(`${base}/api/commands`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ id, type, payload }) })
      return (await r.json()) as CommandResult
    },
    get: async (p) => (await fetch(`${base}${p}`, { headers: auth })).json(),
    inlog: () => readInlog(inlogFile),
    async hardKill() {
      const c = child!
      const gone = new Promise((r) => c.once('exit', r))
      if (process.platform === 'win32') spawnSync('taskkill', ['/F', '/PID', String(c.pid)], { stdio: 'ignore' }) // no /T: the tree is the reaper's job
      else c.kill('SIGKILL')
      await gone
    },
    async stop() {
      const c = child!
      if (c.exitCode !== null || c.signalCode !== null) return
      const gone = new Promise((r) => c.once('exit', r))
      c.kill('SIGTERM')
      await gone
    },
    async cleanup() {
      // POSIX: a SIGKILLed engine has signalCode, not exitCode; waiting for its exit again would hang
      if (child && child.exitCode === null && child.signalCode === null) await ep.hardKill().catch(() => {})
      const pids = readInlog(inlogFile).flatMap((e) => (e.kind === 'spawn' ? [e.pid] : e.kind === 'child' ? [e.child] : []))
      for (const p of pids) if (alive(p)) killPidTree(p)
      await until(() => !pids.some(alive), 'fakes gone', 8_000).catch(() => {})
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    },
  }
  return ep
}

// --- fake launcher ---------------------------------------------------------------------------------
if (process.argv[1] && path.resolve(process.argv[1]) === HERE) {
  const q = process.argv.splice(2, 1)[0]!
  if (process.argv[2] === 'login') { // `codex login status`: never takes a queued recording
    console.log('Logged in using ChatGPT')
    process.exit(0)
  }
  if (process.argv.includes('{"disableAllHooks":true}')) { // only claude's plan usage read has it (usageProbe.ts): not a turn either
    process.env.FAKE_USAGE_MODE = 'unavailable'
    process.env.FAKE_USAGE_MODELS = '[]'
    await import(pathToFileURL(FAKE_USAGE).href)
    await new Promise(() => {}) // it leaves when its stdin closes
  }
  let taken: string | undefined
  for (const f of fs.existsSync(q) ? fs.readdirSync(q).filter((f) => f.endsWith('.json')).sort() : []) {
    try {
      fs.renameSync(path.join(q, f), (taken = path.join(q, `${f}.taken`))) // atomic: concurrent spawns never share one
      break
    } catch {
      taken = undefined
    }
  }
  if (!taken) {
    process.stderr.write(`fake: no recording left in ${q}\n`, () => process.exit(2))
  } else {
    const s = JSON.parse(fs.readFileSync(taken, 'utf8')) as { recording: string; env?: Record<string, string> }
    process.env[`${KNOB}RECORDING`] = s.recording
    for (const [k, v] of Object.entries(s.env ?? {})) process.env[KNOB + k] = v
    await import(pathToFileURL(FAKE).href)
  }
}
