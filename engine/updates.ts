// "Verificar atualizações dos provedores": the installed provider CLIs are compared with the newest version their package
// registry lists, now and then (memory only). Off in the Settings, nothing is asked of the network. A newer one can then be installed
// from the app using the safe plan for that installation (npm or the CLI's own self-updater, never a shell): the run, and how it ended,
// is kept in memory for the sidebar pill and the provider card.
import os from 'node:os'
import type { ChildProcess } from 'node:child_process'
import { NPM_PACKAGE, updatePlan, type UpdatePlan } from '../shared/providerUpdates.js'
import type { Route } from './api.js'
import { execBin, say, tail } from './git.js'
import type { ProviderStatus } from '../shared/views.js'
import { PROVIDERS, type Bin, type InstallKind, type ProviderId } from './model.js'
import { cleanEnv, cliName, findCli, killTree, spawnCli } from './procs.js'
import { redact } from './redact.js'

export { NPM_PACKAGE, type UpdatePlan }
export const updateCommand = (p: ProviderId, install: InstallKind = 'npm'): string | null => updatePlan(p, install)?.command ?? null

const parts = (v: string): number[] => (/\d+(\.\d+)*/.exec(v)?.[0] ?? '').split('.').map(Number)
/** Whether `latest` is a newer release than `installed` (numbers only: 1.10.0 > 1.9.3; a pre-release tag is ignored). */
export function isNewer(latest: string, installed: string): boolean {
  const a = parts(latest), b = parts(installed)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return false
}

/** How the last in-app update of a CLI went: `unchanged` = it ran, but the CLI still is not at the newest release. */
export type UpdateState = { status: 'running' | 'succeeded' | 'failed' | 'unchanged'; message: string | null; finishedAt: number | null }
export type UpdateRun = { ok: boolean; message: string | null }
export type UpdateStart = 'no_update' | 'unsupported_install' | 'busy' | 'yes'
export type Updates = { latest(p: ProviderId): string | undefined; check(): Promise<void>; start(): () => void
  stateOf(p: ProviderId): UpdateState | undefined
  /** Installs the newest release: `no_update` when none was found, `unsupported_install` when no safe plan exists for this
   *  installation, `busy` while a run is going. `done` settles when the run ends. */
  update(p: ProviderId): { started: UpdateStart; done: Promise<void> } }

export function createUpdates(d: { enabled(): boolean; installed(): Partial<Record<ProviderId, string | null>>
  installOf?(p: ProviderId): InstallKind; fetchLatest(pkg: string): Promise<string | null>; onChange(): void; everyMs?: number
  run?(p: ProviderId, plan: UpdatePlan): Promise<UpdateRun>; redetect?(): Promise<void>; now?(): number; isVisible?(): boolean }): Updates {
  const found = new Map<ProviderId, string>()
  const states = new Map<ProviderId, UpdateState>()
  const check = async (): Promise<void> => {
    if (!d.enabled()) return
    let changed = false
    for (const [p, version] of Object.entries(d.installed()) as [ProviderId, string | null][]) {
      const pkg = NPM_PACKAGE[p]
      if (!version || !pkg) continue
      const latest = await d.fetchLatest(pkg).catch(() => null)
      const next = latest && isNewer(latest, version) ? latest : undefined
      if (next !== found.get(p)) (changed = true, next ? found.set(p, next) : found.delete(p))
    }
    if (changed) d.onChange()
  }
  const update: Updates['update'] = (p) => {
    const latest = found.get(p)
    if (!d.enabled() || !latest || !d.run) return { started: 'no_update', done: Promise.resolve() }
    const plan = updatePlan(p, d.installOf ? d.installOf(p) : 'npm')
    if (!plan) return { started: 'unsupported_install', done: Promise.resolve() }
    if (states.get(p)?.status === 'running') return { started: 'busy', done: Promise.resolve() }
    const set = (status: UpdateState['status'], message: string | null) => (states.set(p, { status, message, finishedAt: status === 'running' ? null : (d.now?.() ?? Date.now()) }), d.onChange())
    set('running', null)
    const done = (async () => {
      const r = await d.run!(p, plan).catch((e: unknown): UpdateRun => ({ ok: false, message: e instanceof Error ? e.message : String(e) }))
      // The CLI says which version it is now: read again, so "updated" means the installed one caught up.
      await d.redetect?.().catch(() => undefined)
      const now = d.installed()[p]
      if (r.ok && now && !isNewer(latest, now)) {
        found.delete(p)
        set('succeeded', r.message)
      } else set(r.ok ? 'unchanged' : 'failed', r.message)
    })()
    return { started: 'yes', done }
  }
  return {
    stateOf: (p) => states.get(p),
    update,
    latest: (p) => (d.enabled() ? found.get(p) : undefined),
    check,
    start() {
      const maybeCheck = () => {
        if (d.isVisible && !d.isVisible()) return
        void check()
      }
      const first = setTimeout(maybeCheck, 30_000), every = setInterval(maybeCheck, d.everyMs ?? 6 * 3_600_000)
      first.unref()
      every.unref()
      return () => (clearTimeout(first), clearInterval(every))
    },
  }
}

/** The registry's newest release of a package, or null (offline, odd answer). */
export async function npmLatest(pkg: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const r = await fetchImpl(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}/latest`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
  if (!r.ok) return null
  const v = ((await r.json()) as { version?: unknown }).version
  return typeof v === 'string' && /^\d+(\.\d+)*/.test(v) ? v : null
}

/** Runs a planned update directly via argv (no shell, bounded output) in `cwd`; returns the tail of its output on failure. */
export async function runPlannedUpdate(p: ProviderId, plan: UpdatePlan, cwd: string, find: (name: string) => Bin | null = (n) => findCli(n)): Promise<UpdateRun> {
  const tool = plan.kind === 'npm' ? 'npm' : cliName(p)
  const bin = find(tool)
  if (!bin) return { ok: false, message: `${tool} was not found on this computer.` }
  const r = await execBin(bin, plan.argv.slice(1), { cwd, timeoutMs: 15 * 60_000, maxOut: 65_536 })
  return r.code === 0 ? { ok: true, message: null } : { ok: false, message: tail(r.err || r.out) || `${tool} exited with ${r.code}` }
}

/** `npm install -g <package>@latest` for a CLI that ships on npm, in the data folder; the tail of its output when it fails. */
export async function npmUpdate(p: ProviderId, cwd: string): Promise<UpdateRun> {
  const plan = updatePlan(p, 'npm')
  if (!plan) return { ok: false, message: 'No npm package is configured for this provider.' }
  return runPlannedUpdate(p, plan, cwd)
}

// --- first install: the vendors' own installers, as their setup pages give them (no Node needed) ---
const INSTALL_URL = { claude: 'https://claude.ai/install', codex: 'https://chatgpt.com/codex/install' } as const
export type Installable = keyof typeof INSTALL_URL
export const installable = (p: unknown): p is Installable => p === 'claude' || p === 'codex'
const READY = 'ow-ready', LIMITED = 93

/** The fixed command that installs a CLI. Under OW_ONLY_FAKE_CLIS it is only ever a fake `install-<id>` under the temp folder. */
export function officialInstaller(p: Installable, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Bin | null {
  if (env.OW_ONLY_FAKE_CLIS === '1' || process.env.OW_ONLY_FAKE_CLIS === '1') return findCli(`install-${p}`, { env: { ...env, OW_ONLY_FAKE_CLIS: '1' } })
  const url = INSTALL_URL[p]
  if (platform === 'win32') return { command: `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, args: ['-NoProfile', '-NonInteractive', '-Command',
    `if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit ${LIMITED} }; '${READY}'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; `
    + `$PSDefaultParameterValues['Invoke-WebRequest:UseBasicParsing'] = $true; irm ${url}.ps1 -ErrorAction Stop | iex`] }
  return { command: '/bin/sh', args: ['-c', `echo ${READY}; s=$(curl --proto '=https' -fsSL ${url}.sh) && printf '%s\\n' "$s" | ${p === 'claude' ? 'bash' : 'sh'}`] }
}

export type SetupState = NonNullable<ProviderStatus['setup']>
type SetupFailure = Omit<SetupState, 'status'>
const POLICY = /group policy|pol[ií]tica de grupo|AppLocker|PSSecurityException|language mode/i

/** Runs an installer to its end. `blocked`: it never got to start (a company policy may stop PowerShell, or leave it waiting). */
function runInstaller(bin: Bin, limitMs: number, startMs: number, started: (p: ChildProcess) => void): Promise<SetupFailure | null> {
  return new Promise((ok) => {
    let out = '', err = '', child: ChildProcess | undefined
    const end = (f: SetupFailure | null) => {
      clearTimeout(limit)
      clearTimeout(start)
      ok(f)
    }
    const kill = (code: SetupFailure['code']) => (child && killTree(child), end({ code }))
    const limit = setTimeout(() => kill('timeout'), limitMs), start = setTimeout(() => kill('blocked'), startMs)
    // Another PowerShell's module path (inherited from a terminal) hides Get-FileHash, which both installers call.
    const env = Object.fromEntries(Object.entries(cleanEnv()).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'))
    try {
      child = spawnCli(bin, [], { cwd: os.tmpdir(), env: { ...env, CODEX_NON_INTERACTIVE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      return end({ code: 'blocked' })
    }
    started(child)
    child.stdout?.setEncoding('utf8').on('data', (s: string) => {
      out = (out + s).slice(-8_192)
      if (out.includes(READY)) clearTimeout(start)
    })
    child.stderr?.setEncoding('utf8').on('data', (s: string) => void (err = (err + s).slice(0, 8_192)))
    child.on('error', () => end({ code: 'blocked' }))
    // On exit, not close: something the installer leaves running may hold the pipes open.
    child.on('exit', (code) => setTimeout(() => {
      if (code === 0) return end(null)
      if (code === LIMITED || POLICY.test(err)) return end({ code: 'blocked' })
      const text = (err.trim() ? err : out.replace(READY, '')).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/)
        .filter((l) => l.trim() && !/^\s*(\+|(At|Em|No) (line|linha):)/.test(l)).map((l) => l.trim()).join(' ')
      end({ code: 'failed', message: redact(text).slice(0, 300) || null })
    }, 200))
  })
}

export type Installer = { stateOf(p: ProviderId): SetupState | undefined; start(p: Installable): { ok: boolean; code?: string }; cancel(p: Installable): void }
/** One install at a time. When it ends the CLI is looked for again; `installed` runs only once it is really there. */
export function createInstaller(d: { bin(p: Installable): Bin | null; redetect(): Promise<void>; found(p: Installable): boolean; installed(p: Installable): void
  onChange(): void; limitMs?: number; startMs?: number }): Installer {
  const states = new Map<ProviderId, SetupState>()
  type Job = { p: Installable; child?: ChildProcess }
  let job = null as Job | null
  const set = (p: Installable, s: SetupState | null) => (s ? states.set(p, s) : states.delete(p), d.onChange())
  return {
    stateOf(p) {
      if (installable(p) && states.get(p)?.status === 'failed' && d.found(p)) states.delete(p) // installed another way since
      return states.get(p)
    },
    start(p) {
      if (job) return job.p === p ? { ok: true } : { ok: false, code: 'busy' }
      const bin = d.bin(p)
      if (!bin) return { ok: false, code: 'unavailable' }
      const mine: Job = (job = { p })
      set(p, { status: 'running' })
      void (async () => {
        const failure = await runInstaller(bin, d.limitMs ?? 20 * 60_000, d.startMs ?? 60_000, (c) => (mine.child = c))
        if (job !== mine) return
        if (!failure) await d.redetect()
        if (job !== mine) return
        job = null
        const done = !failure && d.found(p)
        set(p, done ? null : { status: 'failed', ...(failure ?? { code: 'not_found' }) })
        if (done) d.installed(p)
      })()
      return { ok: true }
    },
    cancel(p) {
      if (job?.p !== p) return
      const { child } = job
      job = null
      if (child) killTree(child)
      set(p, null)
    },
  }
}

export const updateRoutes: Route[] = [
  { method: 'POST', path: /^\/api\/providers\/check-updates$/, async run(c) {
    if (!c.updates) return say(503, { error: 'unavailable' })
    await c.updates.check()
    return say(200, { ok: true })
  } },
  { method: 'POST', path: /^\/api\/providers\/update$/, async run(c, _req, _url, _m, body) {
    const id = PROVIDERS.find((x) => typeof body === 'object' && body !== null && (body as { provider?: unknown }).provider === x)
    if (!id) return say(400, { error: 'bad_request' })
    if (!c.updates) return say(503, { error: 'unavailable' })
    const { started } = c.updates.update(id)
    if (started === 'no_update') return say(409, { error: 'no_update' })
    if (started === 'unsupported_install') return say(409, { error: 'unsupported_install' })
    return say(200, { started: started === 'yes' })
  } },
]
