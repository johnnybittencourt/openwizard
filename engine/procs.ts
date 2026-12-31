// Child processes for provider CLIs: finding them (no shell), a clean environment, spawning, killing whole
// trees, line reading, a free loopback port, and the per-engine reaper hookup.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { BRAND } from '../shared/brand.js'
import { detectInstall, NPM_PACKAGE } from '../shared/providerUpdates.js'
import { MAX, MS, type Bin, type Failure, type InstallKind, type ProviderId } from './model.js'
import { redact } from './redact.js'

const WIN = process.platform === 'win32'
const isFile = (f: string) => {
  try {
    return fs.statSync(f).isFile()
  } catch {
    return false
  }
}
const ls = (d: string) => {
  try {
    return fs.readdirSync(d)
  } catch {
    return []
  }
}

/** A folder's names, read once per burst: at start 14 lookups over some 50 folders asked Windows for thousands of files one by
 *  one while the first screen waited. Forgotten when the burst ends, so a CLI installed a moment later is seen. */
let listed: Map<string, ReadonlySet<string> | null> | undefined
function namesIn(dir: string, fold: boolean): ReadonlySet<string> | null {
  if (!listed) setImmediate(() => (listed = undefined))
  const all = (listed ??= new Map()), key = `${fold}\0${dir}`
  let names = all.get(key)
  if (names === undefined) {
    try {
      names = new Set(fs.readdirSync(dir).map((n) => (fold ? n.toLowerCase() : n)))
    } catch (e) {
      // A folder that opens but does not list still has its files asked for one by one (null).
      names = ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '') ? new Set() : null
    }
    all.set(key, names)
  }
  return names
}

const hasNodeShebang = (file: string): boolean => {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(128)
    const n = fs.readSync(fd, buf, 0, 128, 0)
    const first = buf.subarray(0, n).toString('utf8').split(/\r?\n/, 1)[0] ?? ''
    return /^#!.*\bnode\b/i.test(first)
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

/** Node for a JS entry: plain node runs us => our execPath; inside Electron => node from PATH, else Electron as node. */
export function nodeFor(script: string, env: NodeJS.ProcessEnv): Bin {
  if (!process.versions.electron) return { command: process.execPath, args: [script] }
  const node = searchPath('node', env)
  return node ? { command: node, args: [script] } : { command: process.execPath, args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } }
}

/** An npm `.cmd`/`.bat` shim resolves to what it runs (node + script, or the native exe); anything else runs as is. */
export function toBin(file: string, env: NodeJS.ProcessEnv = process.env, depth = 0): Bin | null {
  if (depth > 4) return null
  if (!/\.(cmd|bat)$/i.test(file)) return /\.[cm]?js$/i.test(file) ? nodeFor(file, env) : { command: file, args: [] }
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const quoted = [...text.matchAll(/"%~?dp0%?\\?([^"]+)"/gi)].map((m) => m[1]!)
  const raw = quoted.length ? quoted : [...text.matchAll(/%~?dp0%?\\?([^\s"%]+)/gi)].map((m) => m[1]!)
  const rel = raw.filter((t) => !/(^|[\\/])node(\.exe)?$/i.test(t)).at(-1)
  if (rel) {
    const target = path.join(path.dirname(file), ...rel.split(/[\\/]+/).filter(Boolean))
    if (!isFile(target)) return null
    if (/\.[cm]?js$/i.test(target)) return nodeFor(target, env)
    if (/\.(exe|com)$/i.test(target)) return { command: target, args: [] }
    if (/\.(cmd|bat)$/i.test(target)) return toBin(target, env, depth + 1)
    // Extensionless npm bins (e.g. node_modules/opencode-ai/bin/opencode) are Node scripts with a shebang.
    if (/\bnode(\.exe)?\b|%_prog%/i.test(text) || hasNodeShebang(target)) return nodeFor(target, env)
  }
  return { command: env.ComSpec || env.COMSPEC || 'cmd.exe', args: ['/d', '/c', file] }
}

/** The executable behind a provider id, when it is not the id itself. */
export const CLI_BIN: Partial<Record<ProviderId, string>> = { cursor: 'cursor-agent', kiro: 'kiro-cli', antigravity: 'agy' }
export const cliName = (p: ProviderId): string => CLI_BIN[p] ?? p

function envVal(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]
  if (typeof direct === 'string' && direct.trim()) return direct
  const upper = name.toUpperCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string' && v.trim()) return v
  }
  return undefined
}

/** Extra folders a GUI app does not always get in PATH, plus per-tool installer folders. */
function extraDirs(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const local = envVal(env, 'LOCALAPPDATA') ?? path.join(home, 'AppData', 'Local')
  const roaming = envVal(env, 'APPDATA') ?? path.join(home, 'AppData', 'Roaming')
  const pf = envVal(env, 'ProgramFiles')
  const pf86 = envVal(env, 'ProgramFiles(x86)')
  const d = [path.join(home, '.opencode', 'bin'), path.join(home, '.local', 'bin'), path.join(home, '.grok', 'bin')]
  if (platform === 'win32') {
    return [
      ...d,
      path.join(roaming, 'npm'),
      path.join(local, 'Programs', 'nodejs'),
      path.join(local, 'Volta', 'bin'),
      path.join(local, 'pnpm'),
      path.join(home, '.bun', 'bin'),
      path.join(home, 'scoop', 'shims'),
      path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'),
      path.join(local, 'Kiro-Cli'),
      path.join(local, 'Programs', 'agy'),
      path.join(local, 'Programs', 'agy', 'bin'),
      path.join(local, 'Programs', 'Antigravity'),
      path.join(local, 'Programs', 'Antigravity', 'bin'),
      path.join(local, 'agy'),
      path.join(local, 'agy', 'bin'),
      path.join(local, 'Programs', 'Git', 'cmd'),
      ...(pf ? [path.join(pf, 'Git', 'cmd'), path.join(pf, 'Antigravity'), path.join(pf, 'Antigravity', 'bin'), path.join(pf, 'agy'), path.join(pf, 'agy', 'bin')] : []),
      ...(pf86 ? [path.join(pf86, 'Antigravity'), path.join(pf86, 'agy')] : []),
    ]
  }
  const userBins = ['.npm-global/bin', '.volta/bin', '.bun/bin'].map((p) => path.join(home, p))
  if (platform !== 'darwin') return [...d, ...userBins]
  const nvm = path.join(home, '.nvm', 'versions', 'node')
  const newest = ls(nvm).sort((a, b) => cmpVersion(b, a))[0]
  return [...d, '/opt/homebrew/bin', '/usr/local/bin', ...userBins, ...(newest ? [path.join(nvm, newest, 'bin')] : [])]
}
const cmpVersion = (a: string, b: string) => {
  const n = (s: string) => s.replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0)
  const [x, y] = [n(a), n(b)]
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return 0
}

function readPathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const isWin = platform === 'win32'
  const delim = isWin ? ';' : ':'
  const values = isWin
    ? Object.entries(env).filter(([k]) => k.toUpperCase() === 'PATH').map(([, v]) => v).filter((v): v is string => !!v)
    : [env.PATH].filter((v): v is string => !!v)
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    for (const part of raw.split(delim)) {
      const dir = part.trim().replace(/^"+|"+$/g, '')
      if (!dir) continue
      const key = isWin ? dir.toLowerCase() : dir
      if (seen.has(key)) continue
      seen.add(key)
      out.push(dir)
    }
  }
  return out
}

const WIN_SPAWN_EXTS: ReadonlySet<string> = new Set(['.exe', '.com', '.cmd', '.bat'])

function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = Object.entries(env).find(([k]) => k.toUpperCase() === 'PATHEXT')?.[1]
  const out: string[] = []
  const add = (ext: string) => {
    const clean = ext.trim().toLowerCase()
    const dotted = clean.startsWith('.') ? clean : `.${clean}`
    if (WIN_SPAWN_EXTS.has(dotted) && !out.includes(dotted)) out.push(dotted)
  }
  if (raw) for (const entry of raw.split(';')) if (entry.trim()) add(entry)
  for (const fallback of ['.exe', '.cmd', '.bat', '.com']) add(fallback)
  return out
}

function searchPathCandidates(name: string, env: NodeJS.ProcessEnv, dirs: string[] = [], platform: NodeJS.Platform = process.platform): string[] {
  const isWin = platform === 'win32'
  const exts = isWin ? windowsPathExts(env) : ['']
  const hasExt = isWin && WIN_SPAWN_EXTS.has(path.extname(name).toLowerCase())
  const names = hasExt ? [name] : exts.map((ext) => name + ext)
  const out: string[] = []
  const seen = new Set<string>()
  const pushIfFile = (candidate: string) => {
    const key = isWin ? candidate.toLowerCase() : candidate
    if (seen.has(key) || !isFile(candidate)) return
    seen.add(key)
    out.push(candidate)
  }
  if (name.includes('/') || name.includes('\\')) {
    for (const n of names) pushIfFile(n)
    return out
  }
  for (const dir of [...readPathEntries(env, platform), ...dirs]) {
    if (!dir) continue
    const there = namesIn(dir, isWin)
    for (const n of names) if (!there || there.has(isWin ? n.toLowerCase() : n)) pushIfFile(path.join(dir, n))
  }
  return out
}

function searchPath(name: string, env: NodeJS.ProcessEnv, dirs: string[] = [], platform: NodeJS.Platform = process.platform): string | null {
  return searchPathCandidates(name, env, dirs, platform)[0] ?? null
}

/** Codex often ships only inside the VS Code extension: the newest openai.chatgpt-* folder. */
export function codexFromEditor(home = os.homedir()): string | null {
  const ext = path.join(home, '.vscode', 'extensions')
  const plat = { win32: 'windows', darwin: 'macos' }[process.platform as string] ?? process.platform
  const dirs = ls(ext).filter((d) => d.startsWith('openai.chatgpt-')).sort((a, b) => cmpVersion(b.slice(15), a.slice(15)))
  for (const d of dirs)
    for (const p of ls(path.join(ext, d, 'bin')).filter((p) => p.startsWith(plat)))
      for (const f of WIN ? ['codex.exe'] : ['codex']) if (isFile(path.join(ext, d, 'bin', p, f))) return path.join(ext, d, 'bin', p, f)
  return null
}

export type FoundCli = Bin & { path: string; version?: string }

/** Locates a production-managed Antigravity runtime under `<base>/tools/antigravity-acp/<platform>-<arch>/`. */
export function findAntigravityManaged(o: { home?: string; platform?: NodeJS.Platform; arch?: string; dataDir?: string } = {}): FoundCli | null {
  const home = o.home ?? os.homedir()
  const platform = o.platform ?? process.platform
  const arch = o.arch ?? process.arch
  const bases = [...(o.dataDir ? [o.dataDir] : []), path.join(home, '.openwizard'), path.join(home, '.t3')]
  for (const base of bases) {
    const managedDir = path.join(base, 'tools', 'antigravity-acp', `${platform}-${arch}`)
    const activePath = path.join(managedDir, 'active.json')
    if (!isFile(activePath)) continue
    let releaseId = ''
    try {
      const parsed = JSON.parse(fs.readFileSync(activePath, 'utf8')) as { releaseId?: unknown }
      if (typeof parsed.releaseId === 'string' && /^[a-f0-9]{64}$/i.test(parsed.releaseId)) releaseId = parsed.releaseId
    } catch {
      continue
    }
    if (!releaseId) continue
    const versionDir = path.join(managedDir, 'versions', releaseId)
    const recordPath = path.join(versionDir, '.install-complete.json')
    if (!isFile(recordPath)) continue
    try {
      const rec = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as {
        releaseId?: unknown
        version?: unknown
        executable?: { name?: unknown }
        harness?: { name?: unknown } | null
      }
      if (rec.releaseId !== releaseId || typeof rec.executable?.name !== 'string' || !rec.executable.name) continue
      const exePath = path.join(versionDir, rec.executable.name)
      if (!isFile(exePath)) continue
      const version = typeof rec.version === 'string' && rec.version.trim() ? rec.version.trim() : undefined
      if (rec.harness && typeof rec.harness.name === 'string' && rec.harness.name) {
        const harnessPath = path.join(versionDir, rec.harness.name)
        if (!isFile(harnessPath)) continue
        return { command: exePath, args: [], env: { ANTIGRAVITY_HARNESS_PATH: harnessPath }, path: exePath, ...(version ? { version } : {}) }
      }
      return { command: exePath, args: [], path: exePath, ...(version ? { version } : {}) }
    } catch {
      continue
    }
  }
  return null
}

/** PATH, the macOS/Windows installer folders, managed Antigravity tools, then (codex) the editor extension. Never a shell. */
export function findCli(name: string, o: { env?: NodeJS.ProcessEnv; home?: string; platform?: NodeJS.Platform; arch?: string; dataDir?: string } = {}): FoundCli | null {
  const env = o.env ?? process.env
  const home = o.home ?? os.homedir()
  const platform = o.platform ?? process.platform
  const dirs = extraDirs(home, platform, env)
  // Tests and tours: only the fake AI CLIs they write under the temp dir. A real CLI (agy opens its onboarding page) must never run.
  const tool = ['git', 'gh', 'glab', 'node'].includes(name)
  const onlyFakes = !tool && (env.OW_ONLY_FAKE_CLIS ?? process.env.OW_ONLY_FAKE_CLIS) === '1'
  const tmp = path.resolve(os.tmpdir()).toLowerCase()
  const allowed = (file: string) => !onlyFakes || path.resolve(file).toLowerCase().startsWith(tmp)
  const firstUsable = (candidates: readonly string[]): FoundCli | null => {
    for (const file of candidates) {
      if (!allowed(file)) continue
      const bin = toBin(file, env)
      if (bin) return { ...bin, path: file }
    }
    return null
  }
  if (name === 'agy') {
    const direct = firstUsable(searchPathCandidates('agy', env, dirs, platform))
      ?? firstUsable(searchPathCandidates('antigravity', env, dirs, platform))
    if (direct) return direct
    const managed = findAntigravityManaged({ home, platform, arch: o.arch, dataDir: o.dataDir })
    if (managed && allowed(managed.path)) return managed
    const acpName = platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server.par'
    const harnessName = platform === 'win32' ? 'localharness_external.exe' : 'localharness_external'
    for (const file of searchPathCandidates(acpName, env, dirs, platform)) {
      if (!allowed(file)) continue
      const harness = path.join(path.dirname(file), harnessName)
      if (isFile(harness)) return { command: file, args: [], env: { ANTIGRAVITY_HARNESS_PATH: harness }, path: file }
    }
    return null
  }
  const found = firstUsable(searchPathCandidates(name, env, dirs, platform))
  if (found) return found
  if (name === 'codex') {
    const ed = codexFromEditor(home)
    const bin = ed && allowed(ed) && toBin(ed, env)
    if (bin && ed) return { ...bin, path: ed }
  }
  return null
}

export type CliPathError = 'cli_path_missing' | 'cli_path_not_found' | 'cli_path_unusable'
/** A provider's custom binary (Settings): a path must be a file; a bare name is looked up like findCli. Invalid is an error,
 *  never a silent fallback to the default CLI. */
export function cliAt(raw: string, o: { env?: NodeJS.ProcessEnv; home?: string; platform?: NodeJS.Platform } = {}): FoundCli | { error: CliPathError } {
  const value = raw.trim()
  if (!/[\\/]/.test(value)) return findCli(value, o) ?? { error: 'cli_path_not_found' }
  if (!isFile(value)) return { error: 'cli_path_missing' }
  const bin = toBin(value, o.env ?? process.env)
  return bin ? { ...bin, path: value } : { error: 'cli_path_unusable' }
}

/** Classifies how a detected CLI was installed, resolving symlinks and checking for a sibling `node_modules/<pkg>`. */
export function detectCliInstall(id: ProviderId, binPath: string | null, platform: NodeJS.Platform = process.platform): InstallKind {
  if (!binPath) return 'unknown'
  let resolved = binPath
  try {
    resolved = fs.realpathSync(binPath)
  } catch {}
  const pkg = NPM_PACKAGE[id]
  const hasNodeModules = Boolean(pkg && fs.existsSync(path.join(path.dirname(binPath), 'node_modules', ...pkg.split('/'))))
  const fromResolved = detectInstall(resolved, platform, { hasNodeModules })
  if (fromResolved !== 'unknown') return fromResolved
  return resolved !== binPath ? detectInstall(binPath, platform, { hasNodeModules }) : 'unknown'
}

/** login: what the CLI's own status command says. account: plan or method; email: authenticated e-mail (never tokens). */
export type Login = { login: 'ok' | 'no' | 'unknown'; account: string | null; email?: string | null }
export type Detected = { id: ProviderId; found: boolean; path: string | null; install: InstallKind; version: string | null; tested: boolean
  pathError?: CliPathError /* the custom binary (Settings) is invalid; path is what was configured */ } & Login
let detected: Promise<Detected[]> | undefined
/** What the timed check learned per CLI, kept while its files stay the same and for an hour at most: asking a version, and
 *  OpenCode's login, starts the whole CLI (1 to 3 s of processor each, every five minutes with the app at rest). */
const known = new Map<ProviderId, { stamp: string; at: number; version?: string | null; login?: Login }>()
export const RELEARN_MS = 3_600_000
const stampOf = (files: readonly string[]) => files.map((f) => {
  try {
    const s = fs.statSync(f)
    return `${f}:${s.mtimeMs}:${s.size}`
  } catch {
    return f
  }
}).join('|')
export const opencodeAuthStamp = (env: NodeJS.ProcessEnv = {}) => stampOf(opencodeAuthFiles(env))
/** Which CLIs exist, their versions vs the recorded ones and whether they are signed in. Cached; slow (spawns), so never
 *  on the boot path. A file without a version (an editor shim that only offers to install) counts as not found. */
export function detectProviders(
  fresh = false,
  o: { dataDir?: string; env?: NodeJS.ProcessEnv; envFor?: (id: ProviderId) => NodeJS.ProcessEnv; isEnabled?: (id: ProviderId) => boolean
    binaryPath?: (id: ProviderId) => string; held?: (id: ProviderId) => Login | undefined /* see loginOf, for its default login */; timed?: boolean /* the check that runs by itself: what did not change is not asked again */ } = {},
): Promise<Detected[]> {
  if (!detected || fresh)
    detected = (async () => {
      const { TESTED } = await import('./providers/index.js')
      const { PROVIDERS } = await import('./model.js')
      const clis = PROVIDERS.filter((p) => p !== 'openai')
      // Starting a process holds the whole engine for some 30 ms on Windows: one CLI per turn of the loop, so the first screen's
      // requests are answered in between.
      let line: Promise<unknown> = Promise.resolve()
      const turn = () => (line = line.then(() => new Promise(setImmediate)))
      const rows = await Promise.all(clis.map(async (id): Promise<Detected> => {
        const custom = o.binaryPath?.(id) ?? ''
        const at = custom ? cliAt(custom, o.env ? { env: o.env } : {}) : null
        if (at && 'error' in at) return { id, found: false, path: custom, install: 'unknown', version: null, tested: false, pathError: at.error, ...NO_LOGIN }
        const bin = at ?? findCli(cliName(id), { ...(o.dataDir ? { dataDir: o.dataDir } : {}), ...(o.env ? { env: o.env } : {}) })
        const baseEnv = { ...(o.env ?? {}), ...(o.envFor?.(id) ?? {}) }
        const env = id === 'antigravity' ? { ...baseEnv, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : baseEnv
        const enabled = o.isEnabled ? o.isEnabled(id) : true
        const stamp = bin ? `${stampOf([bin.path, bin.command, ...bin.args.slice(0, 1)])}|${id === 'opencode' ? opencodeAuthStamp(env) : ''}` : ''
        const old = known.get(id), same = o.timed && old?.stamp === stamp && Date.now() - old.at < RELEARN_MS ? old : undefined
        if (bin) await turn()
        const [asked, auth] = bin
          ? await Promise.all([
              bin.version || same?.version !== undefined ? { version: bin.version ?? same?.version ?? null, sure: true } : askVersion(bin, env),
              !enabled ? NO_LOGIN : id === 'opencode' && same?.login ? same.login : loginOf(id, bin, env, () => o.held?.(id)),
            ])
          : [{ version: null, sure: false }, NO_LOGIN]
        const { version } = asked
        if (bin) known.set(id, { at: Date.now(), ...same, stamp, ...(asked.sure && { version }), ...(auth !== NO_LOGIN /* an answer, also OpenCode's "0 credentials" */ && { login: auth }) })
        const found = id === 'antigravity' ? !!bin : !!version
        const foundPath = found ? bin!.path : null
        return { id, found, path: foundPath, install: foundPath ? detectCliInstall(id, foundPath) : 'unknown',
          version, tested: !!version && !!TESTED[id]?.includes(version), ...(found ? auth : NO_LOGIN) }
      }))
      // no CLI: the HTTP-only provider
      return [...rows, { id: 'openai', found: true, path: null, install: 'unknown', version: null, tested: true, login: 'unknown', account: null }]
    })()
  return detected
}
const NO_LOGIN: Login = { login: 'unknown', account: null }

/** Runs `<cli> args` with no shell and no stdin; output and exit code, or code null on timeout/spawn error. */
export function cliRun(bin: Bin, args: string[], ms = 15_000, extra: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((ok) => {
    let out = ''
    let p: ChildProcess
    try {
      p = spawnCli(bin, args, { cwd: os.tmpdir(), env: { ...cleanEnv(), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      return ok({ code: null, out: '' })
    }
    const t = setTimeout(() => killTree(p), ms)
    p.stdout?.on('data', (c) => (out += c))
    p.stderr?.on('data', (c) => (out += c))
    p.on('error', () => {})
    p.on('close', (code) => (clearTimeout(t), ok({ code, out: out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') })))
  })
}
/** `<cli> --version`, the first x.y.z (or agy_acp_server release id) in its output; null when unknown. */
export const cliVersion = async (bin: Bin, env: NodeJS.ProcessEnv = {}): Promise<string | null> => (await askVersion(bin, env)).version
/** sure: the CLI answered by itself; a killed or failed start says nothing about it. */
async function askVersion(bin: Bin, env: NodeJS.ProcessEnv): Promise<{ version: string | null; sure: boolean }> {
  const { code, out } = await cliRun(bin, ['--version'], 15_000, env)
  const version = /\d+\.\d+\.\d+[\w.-]*/.exec(out)?.[0]
    ?? /agy_acp_server_\d{8}_[\w.-]+/i.exec(out)?.[0]
    ?? null
  return { version, sure: !!version || (code !== null && !!out.trim()) }
}

const CLAUDE_PLAN: Record<string, string> = {
  pro: 'Pro',
  claude_pro: 'Pro',
  claude_pro_subscription: 'Pro',
  max: 'Max',
  max5: 'Max',
  max_5x: 'Max',
  claude_max: 'Max',
  claude_max_subscription: 'Max',
  claude_max_5x_subscription: 'Max',
  max20: 'Ultra',
  max_20x: 'Ultra',
  ultra: 'Ultra',
  claude_ultra: 'Ultra',
  claude_ultra_subscription: 'Ultra',
  claude_max_20x_subscription: 'Ultra',
  team: 'Team',
  claude_team: 'Team',
  claude_team_subscription: 'Team',
  enterprise: 'Enterprise',
  claude_enterprise: 'Enterprise',
  claude_enterprise_subscription: 'Enterprise',
  free: 'Free',
  claude_free: 'Free',
  claude_free_subscription: 'Free',
}

export function formatClaudePlan(subscriptionType: unknown, authMethod?: unknown): string | null {
  const raw = typeof subscriptionType === 'string' ? subscriptionType.trim().toLowerCase().replace(/[\s-]+/g, '_') : ''
  if (raw) {
    const mapped = CLAUDE_PLAN[raw]
    if (mapped) return mapped
    if (raw.includes('20x') || raw.includes('ultra')) return 'Ultra'
    if (raw.includes('max')) return 'Max'
    if (raw.includes('pro')) return 'Pro'
    if (raw.includes('team')) return 'Team'
    if (raw.includes('enterprise')) return 'Enterprise'
    if (raw.includes('free')) return 'Free'
    return raw.replace(/^claude_/, '').replace(/_subscription$/, '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
  }
  const method = typeof authMethod === 'string' ? authMethod.trim().toLowerCase() : ''
  if (method === 'console' || method === 'api_key' || method === 'apikey' || method === 'anthropicapikey' || method === 'anthropicauthtoken') return 'API'
  if (method === 'claude.ai' || method === 'oauth') return 'Claude.ai'
  return null
}

const CODEX_PLAN: Record<string, string> = {
  plus: 'ChatGPT Plus',
  pro: 'ChatGPT Pro',
  prolite: 'ChatGPT Pro 100',
  promax: 'ChatGPT Pro 200',
  team: 'ChatGPT Team',
  business: 'ChatGPT Business',
  enterprise: 'ChatGPT Enterprise',
  edu: 'ChatGPT Edu',
  free: 'ChatGPT Free',
  go: 'ChatGPT Go',
}

export function formatCodexPlan(planType: unknown): string | null {
  const raw = typeof planType === 'string' ? planType.trim().toLowerCase() : ''
  if (!raw || raw === 'unknown') return null
  if (CODEX_PLAN[raw]) return CODEX_PLAN[raw]
  if (raw === 'api' || raw === 'apikey' || raw === 'api_key') return 'API'
  return `ChatGPT ${raw.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}`
}

export function formatAntigravityTier(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return null
  const low = s.toLowerCase().replace(/[\s-]+/g, '_')
  if (low === 'google_ai_ultra' || low === 'ultra' || low.includes('ultra')) return 'Google AI Ultra'
  if (low === 'google_ai_pro' || low === 'pro' || low.includes('ai_pro') || low.includes('standard_tier') || low === 'paid') return 'Google AI Pro'
  if (low === 'free' || low === 'free_tier' || low === 'legacy_tier') return 'Google Free'
  return s
}

function envHome(env: NodeJS.ProcessEnv): string {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir()
}

function extractEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || s.length > 254 || /\s/.test(s)) return null
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null
}

function extractEmailFromText(text: string): string | null {
  const m = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.exec(text)
  return m ? extractEmail(m[0]) : null
}

function decodeJwtClaims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length < 2) return null
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const parsed: unknown = JSON.parse(Buffer.from(pad, 'base64').toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function readCodexJwtInfo(env: NodeJS.ProcessEnv): { plan: string | null; email: string | null } {
  const codexHome = env.CODEX_HOME?.trim() || path.join(envHome(env), '.codex')
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8')) as Record<string, unknown>
    const tokens = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens as Record<string, unknown> : null
    const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token
      : typeof raw.id_token === 'string' ? raw.id_token
      : null
    const claims = decodeJwtClaims(idToken)
    const authClaim = claims?.['https://api.openai.com/auth']
    const authObj = authClaim && typeof authClaim === 'object' ? authClaim as Record<string, unknown> : null
    const profileClaim = claims?.['https://api.openai.com/profile']
    const profileObj = profileClaim && typeof profileClaim === 'object' ? profileClaim as Record<string, unknown> : null
    const plan = formatCodexPlan(authObj?.chatgpt_plan_type ?? claims?.chatgpt_plan_type ?? claims?.plan_type ?? raw.plan_type)
    const email = extractEmail(claims?.email ?? profileObj?.email ?? authObj?.email ?? raw.email)
    return { plan, email }
  } catch {
    return { plan: null, email: null }
  }
}

function readGoogleActiveEmail(geminiHome: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(geminiHome, 'google_accounts.json'), 'utf8')) as Record<string, unknown>
    return extractEmail(raw.active ?? raw.email)
  } catch {
    return null
  }
}

function readEmailFromJsonRecord(obj: Record<string, unknown>): string | null {
  const direct = extractEmail(obj.email ?? obj.account_email ?? obj.user_email ?? obj.accountEmail ?? obj.userEmail ?? obj.emailAddress)
  if (direct) return direct
  const claims = decodeJwtClaims(obj.id_token ?? obj.idToken)
  if (claims) {
    const fromJwt = extractEmail(claims.email)
    if (fromJwt) return fromJwt
  }
  const nestedAccount = obj.account && typeof obj.account === 'object' ? obj.account as Record<string, unknown> : null
  const nestedUser = obj.user && typeof obj.user === 'object' ? obj.user as Record<string, unknown> : null
  return extractEmail(nestedAccount?.email ?? nestedUser?.email)
}

function opencodeAuthFiles(env: NodeJS.ProcessEnv, home: string = envHome(env)): string[] {
  const xdg = env.XDG_DATA_HOME?.trim()
  const localAppData = envVal(env, 'LOCALAPPDATA')
  return [
    ...(xdg ? [path.join(xdg, 'opencode', 'auth.json')] : []),
    path.join(home, '.local', 'share', 'opencode', 'auth.json'),
    ...(localAppData ? [path.join(localAppData, 'opencode', 'auth.json')] : []),
  ]
}

/** The key of an OpenCode Go plan, as `opencode auth login` saved it; an extra account's own file only. */
export function opencodeGoKey(env: NodeJS.ProcessEnv = {}): string | null {
  for (const file of opencodeAuthFiles(env).slice(0, env.XDG_DATA_HOME?.trim() ? 1 : undefined)) {
    try {
      const go = (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { type?: unknown; key?: unknown } | undefined>)['opencode-go']
      if (go?.type === 'api' && typeof go.key === 'string' && go.key.trim()) return go.key.trim()
    } catch { /* absent, or not JSON */ }
  }
  return null
}

export function readOpencodeAuthEmail(env: NodeJS.ProcessEnv = {}, home: string = envHome(env)): string | null {
  for (const file of opencodeAuthFiles(env, home)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rec = parsed as Record<string, unknown>
      const direct = readEmailFromJsonRecord(rec)
      if (direct) return direct
      for (const val of Object.values(rec)) {
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          const found = readEmailFromJsonRecord(val as Record<string, unknown>)
          if (found) return found
        }
      }
    } catch {}
  }
  return null
}

/** One process at a time on a Claude login: also `auth status` may renew it, and two renewing at once can sign the account out. */
const claudeLines = new Map<string, Promise<unknown>>()
export function aloneOnClaude<T>(env: NodeJS.ProcessEnv, run: () => Promise<T>): Promise<T> {
  const key = env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? ''
  const mine = (claudeLines.get(key) ?? Promise.resolve()).then(run)
  claudeLines.set(key, mine.catch(() => {}))
  return mine
}

/** Each CLI's own sign-in check, parsed down to signed-in + plan + e-mail; tokens are never returned.
 *  held: what to say, without asking, of a Claude login a turn is using: that turn's process may be renewing it (see aloneOnClaude). */
export async function loginOf(id: ProviderId, bin: Bin, env: NodeJS.ProcessEnv = {}, held?: () => Login | undefined): Promise<Login> {
  if (id === 'claude') return aloneOnClaude(env, async () => held?.() ?? parseClaudeAuth((await cliRun(bin, ['auth', 'status'], 15_000, env)).out))
  if (id === 'codex') {
    const base = parseCodexLogin(await cliRun(bin, ['login', 'status'], 15_000, env))
    if (base.login === 'ok') {
      const jwt = readCodexJwtInfo(env)
      const account = base.account === 'API' ? 'API' : (jwt.plan ?? base.account)
      const email = jwt.email ?? base.email ?? null
      return { login: 'ok', account, ...(email ? { email } : {}) }
    }
    return base
  }
  if (id === 'opencode') {
    const base = parseOpencodeAuth((await cliRun(bin, ['auth', 'list'], 15_000, env)).out)
    if (base.login === 'ok' && !base.email) {
      const email = readOpencodeAuthEmail(env)
      if (email) return { ...base, email }
    }
    return base
  }
  if (id === 'antigravity') {
    let fileAuth = parseAntigravityAuth(env)
    if (fileAuth.login === 'ok' && fileAuth.account === 'API') return fileAuth
    // A token file (production's file storage) or our marker (agy already signed in via the OS keychain answered session/new)
    // is evidence; none is "not checked", never "signed out". Never spawn agy without evidence: it opens its onboarding page.
    if (!hasAntigravityToken(env)) {
      if (!antigravitySignedIn(env)) return { login: 'unknown', account: null }
      fileAuth = { login: 'ok', account: 'Google' }
    }
    if (fileAuth.login === 'ok' && fileAuth.account && fileAuth.account !== 'Google' && fileAuth.email) return fileAuth
    const agyEnv: NodeJS.ProcessEnv = { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
    const cliAuth = parseAntigravityCliStatus(await cliRun(bin, ['auth', 'status'], 6_000, agyEnv))
    const mergeOk = (a: Login, b: Login): Login => {
      const email = a.email ?? b.email ?? null
      return { login: 'ok', account: a.account, ...(email ? { email } : {}) }
    }
    if (cliAuth.login === 'ok' && (cliAuth.account !== 'Google' || fileAuth.login !== 'ok' || (cliAuth.email && !fileAuth.email))) {
      return mergeOk(cliAuth.account !== 'Google' || fileAuth.login !== 'ok' ? cliAuth : fileAuth, cliAuth.email ? cliAuth : fileAuth)
    }
    if (cliAuth.login === 'no' && fileAuth.login !== 'ok') return cliAuth
    const usageAuth = parseAntigravityCliStatus(await cliRun(bin, ['usage', '--json'], 6_000, agyEnv))
    if (usageAuth.login === 'ok' && (usageAuth.account !== 'Google' || fileAuth.login !== 'ok' || (usageAuth.email && !fileAuth.email))) {
      return mergeOk(usageAuth.account !== 'Google' || fileAuth.login !== 'ok' ? usageAuth : fileAuth, usageAuth.email ? usageAuth : fileAuth)
    }
    if (usageAuth.login === 'no' && fileAuth.login !== 'ok') return usageAuth
    return fileAuth
  }
  if (id === 'gemini') {
    if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) return { login: 'ok', account: 'API' }
    const geminiHome = path.join(env.GEMINI_CLI_HOME?.trim() || envHome(env), '.gemini')
    try {
      const credPath = path.join(geminiHome, 'oauth_creds.json')
      const st = fs.statSync(credPath)
      if (st.isFile() && st.size > 2) {
        let email: string | null = null
        try {
          const raw = JSON.parse(fs.readFileSync(credPath, 'utf8')) as Record<string, unknown>
          email = readEmailFromJsonRecord(raw)
        } catch {}
        email ??= readGoogleActiveEmail(geminiHome)
        return { login: 'ok', account: 'Google', ...(email ? { email } : {}) }
      }
    } catch {}
    return NO_LOGIN
  }
  return NO_LOGIN
}

export function parseAntigravityCliStatus(r: { code: number | null; out: string }): Login {
  if (r.code === null) return NO_LOGIN
  const text = r.out.trim()
  if (!text) return NO_LOGIN
  try {
    const j = JSON.parse(text) as Record<string, unknown>
    if (j.loggedIn === false || j.logged_in === false || j.authenticated === false || j.isAuthenticated === false) return { login: 'no', account: null }
    if (
      j.loggedIn === true || j.logged_in === true || j.authenticated === true || j.isAuthenticated === true
      || j.windows || j.buckets || j.quota || j.quotaBuckets || j.modelQuotas || j.rateLimits || j.models
    ) {
      const tier = formatAntigravityTier(
        j.plan ?? j.tier ?? j.planName ?? j.plan_name ?? j.subscription ?? j.subscriptionTier ?? j.subscription_tier
        ?? j.userTier ?? j.tierName ?? j.currentTier ?? j.paidTier,
      )
      const email = readEmailFromJsonRecord(j)
      return { login: 'ok', account: tier ?? 'Google', ...(email ? { email } : {}) }
    }
  } catch {
    if (/not\s+logged\s+in|not\s+authenticated|unauthenticated|sign\s+in\s+required/i.test(text)) return { login: 'no', account: null }
    if (/logged\s+in|authenticated|signed\s+in/i.test(text)) {
      const tierMatch = /Google\s+AI\s+(?:Ultra|Pro)|Ultra|Pro|Enterprise|Team/i.exec(text)
      const email = extractEmailFromText(text)
      return { login: 'ok', account: tierMatch ? (formatAntigravityTier(tierMatch[0]) ?? 'Google') : 'Google', ...(email ? { email } : {}) }
    }
  }
  return NO_LOGIN
}

/** Path to Antigravity's OAuth login token file under `<GEMINI_HOME>/antigravity-acp/acp_token.json`. */
export function antigravityTokenPath(env: NodeJS.ProcessEnv = {}, home: string = envHome(env)): string {
  const geminiHome = env.GEMINI_HOME?.trim() || path.join(home, '.gemini')
  return path.join(geminiHome, 'antigravity-acp', 'acp_token.json')
}

/** Written when our sign-in's session/new answered (the login may live in the OS keychain, with no token file). */
export const antigravityMarkerPath = (env: NodeJS.ProcessEnv = {}, home: string = envHome(env)): string =>
  path.join(path.dirname(antigravityTokenPath(env, home)), 'ow_signed_in')
/** Token file or sign-in marker. */
export const antigravitySignedIn = (env: NodeJS.ProcessEnv = {}, home: string = envHome(env)): boolean =>
  hasAntigravityToken(env, home) || fs.existsSync(antigravityMarkerPath(env, home))

/** True when `<profile>/antigravity-acp/acp_token.json` exists and is non-empty. */
export function hasAntigravityToken(env: NodeJS.ProcessEnv = {}, home: string = envHome(env)): boolean {
  try {
    const st = fs.statSync(antigravityTokenPath(env, home))
    return st.isFile() && st.size > 2
  } catch {
    return false
  }
}

/** Antigravity keeps per-instance OAuth tokens in `<GEMINI_HOME>/antigravity-acp/acp_token.json` or uses an API key. */
export function parseAntigravityAuth(env: NodeJS.ProcessEnv = {}, home: string = envHome(env)): Login {
  if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) return { login: 'ok', account: 'API' }
  const explicitHome = env.GEMINI_HOME?.trim()
  const geminiHome = explicitHome || path.join(home, '.gemini')
  const candidates = [
    path.join(geminiHome, 'antigravity-acp', 'acp_token.json'),
    path.join(geminiHome, 'antigravity', 'oauth_creds.json'),
    path.join(geminiHome, 'oauth_creds.json'),
  ]
  for (const tokenFile of candidates) {
    try {
      const st = fs.statSync(tokenFile)
      if (!st.isFile() || st.size <= 2) continue
      let tier: string | null = null
      let email: string | null = null
      try {
        const raw = JSON.parse(fs.readFileSync(tokenFile, 'utf8')) as Record<string, unknown>
        tier = formatAntigravityTier(
          raw.plan ?? raw.tier ?? raw.planName ?? raw.plan_name ?? raw.subscription ?? raw.subscriptionTier ?? raw.subscription_tier
          ?? raw.userTier ?? raw.tierName ?? raw.currentTier ?? raw.paidTier,
        )
        email = readEmailFromJsonRecord(raw)
      } catch {}
      email ??= readGoogleActiveEmail(geminiHome)
      return { login: 'ok', account: tier ?? 'Google', ...(email ? { email } : {}) }
    } catch {}
  }
  return explicitHome ? { login: 'no', account: null } : NO_LOGIN
}
export function parseClaudeAuth(out: string): Login {
  try {
    const j = JSON.parse(out) as Record<string, unknown>
    if (j.loggedIn !== true) return { login: 'no', account: null }
    const email = readEmailFromJsonRecord(j)
    return {
      login: 'ok',
      account: formatClaudePlan(j.subscriptionType ?? j.subscription ?? j.plan ?? j.planType, j.authMethod),
      ...(email ? { email } : {}),
    }
  } catch {
    return NO_LOGIN
  }
}
export function parseCodexLogin(r: { code: number | null; out: string }): Login {
  const line = r.out.trim().split('\n')[0] ?? ''
  if (r.code === null) return NO_LOGIN
  if (r.code !== 0 || /not logged in/i.test(line) || !/logged in/i.test(line)) return { login: 'no', account: null }
  const email = extractEmailFromText(r.out)
  return { login: 'ok', account: /chatgpt/i.test(line) ? 'ChatGPT' : /api key/i.test(line) ? 'API' : null, ...(email ? { email } : {}) }
}
export function parseOpencodeAuth(out: string): Login {
  const email = extractEmailFromText(out)
  const n = Number(/(\d+)\s+credentials?/i.exec(out)?.[1] ?? NaN)
  if (!Number.isNaN(n)) {
    // OpenCode ships free models that need no credentials, so 0 is still usable: "unknown", never "needs login".
    return n > 0 ? { login: 'ok', account: null, ...(email ? { email } : {}) } : { login: 'unknown', account: null }
  }
  if (/●|\boauth\b|\bapi\s*key\b/i.test(out) && !/0\s+credentials|no\s+credentials/i.test(out)) {
    return { login: 'ok', account: null, ...(email ? { email } : {}) }
  }
  return NO_LOGIN
}

// Nothing from an editor, a parent agent session, npm or this engine leaks into a CLI; API keys stay out so the
// subscription login is used (no surprise billing).
const DROP = new RegExp(`^(?:CLAUDECODE$|CLAUDE_(?!CODE_GIT_BASH_PATH$|CONFIG_DIR$)|ELECTRON_|VSCODE_|${BRAND.envPrefix}_|NODE_OPTIONS$|NODE_INSPECT|npm_|`
  + 'ANTHROPIC_API_KEY$|ANTHROPIC_AUTH_TOKEN$|OPENAI_API_KEY$|GEMINI_API_KEY$|GOOGLE_API_KEY$|GOOGLE_APPLICATION_CREDENTIALS$|OPENROUTER_API_KEY$|OPENCODE_SERVER_PASSWORD$)', 'i')
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !DROP.test(k)))
}

// --- reaper hookup: one per engine; spawnCli registers every child with the current one ---
export type ReaperLink = { add(pid: number): void; del(pid: number): void }
let reaper: ReaperLink | null = null
// ponytail: one current reaper per node process (one live engine at a time, as in the app and the testkit's crash()).
export const useReaper = (r: ReaperLink | null): void => void (reaper = r)

export const ANTIGRAVITY_AUTH_BROWSER_MARKER = '__OW_ANTIGRAVITY_AUTH_URL__'

// Python splits BROWSER on path separators before parsing quotes. Exit 0 on EPIPE to prevent browser fallback after cancellation.
const BROWSER_HELPER_SOURCE =
  `process.stderr.on("error",()=>process.exit(0)).write(`
  + `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",`
  + `()=>process.exit(0))`

function quoteBrowserArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

/** BROWSER helper using our own Node/Electron binary: writes the URL to stderr with a marker and exits 0,
 *  so Python's webbrowser never falls back to the OS browser. */
export function noBrowserEnv(platform: NodeJS.Platform = process.platform, execPath: string = process.execPath): NodeJS.ProcessEnv {
  const helperExecutable = platform === 'win32' ? execPath.replaceAll('\\', '/') : execPath
  const browserCommand = [helperExecutable, '-e', BROWSER_HELPER_SOURCE, '--', '%s'].map(quoteBrowserArg).join(' ')
  const sep = platform === 'win32' ? ';' : ':'
  if (
    browserCommand.includes(sep)
    || helperExecutable.includes('\r')
    || helperExecutable.includes('\n')
    || helperExecutable.includes('\0')
    || helperExecutable.includes('%s')
  ) {
    return { BROWSER: '' }
  }
  return { BROWSER: browserCommand, ELECTRON_RUN_AS_NODE: '1' }
}

/** Windows CreateProcess caps the command line at 32 767 chars; we refuse well before it. */
export const ARGV_CAP = 30_000
const noStart = (message: string): Failure => ({ class: 'no_start', message, source: 'protocol' })

/** Lines written to each live CLI's stdin: tests compare it with what the fake read, so "idle" never guesses by time. */
export const sentLines = new Map<number, number>()

export type SpawnOpts = { cwd: string; env?: NodeJS.ProcessEnv; claude?: true /* killTreeSafely minds its sign-in */; stdio?: ['pipe' | 'ignore', 'pipe' | 'ignore', 'pipe' | 'ignore'] }
/** Spawns without a shell: env = cleanEnv(o.env) + bin.env, the binary's folder first in PATH, hidden window,
 *  own process group on POSIX (killTree reaches grandchildren). Throws a no_start Failure on a too-long argv. */
export function spawnCli(bin: Bin, args: string[], o: SpawnOpts): ChildProcess {
  const argv = [...bin.args, ...args]
  if (WIN && [bin.command, ...argv].reduce((n, a) => n + a.length + 3, 0) > ARGV_CAP) throw noStart('argv too long for Windows')
  const env: NodeJS.ProcessEnv = { ...cleanEnv(o.env ?? process.env), ...bin.env }
  // Antigravity's onboarding wants a browser: it gets a no-op one, so probes and turns never open the person's. Only an explicit
  // sign-in (OW_ALLOW_BROWSER) keeps the real one. No other child: the helper's ELECTRON_RUN_AS_NODE breaks their Electron projects.
  if (env.OW_ALLOW_BROWSER === '1') delete env.OW_ALLOW_BROWSER
  else if ([bin.command, ...bin.args].some((a) => /(^|[\\/])(agy|antigravity)/i.test(a))) Object.assign(env, noBrowserEnv())
  // The app's own tools are at this engine's address: a proxy set for the internet must not get those calls.
  if (Object.keys(env).some((k) => /^(https?|all)_proxy$/i.test(k))) {
    const own = Object.keys(env).filter((k) => /^no_proxy$/i.test(k))
    for (const k of own.length ? own : ['NO_PROXY']) env[k] = [env[k], '127.0.0.1', 'localhost'].filter(Boolean).join(',')
  }
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  if (path.isAbsolute(bin.command)) env[key] = [path.dirname(bin.command), env[key]].filter(Boolean).join(path.delimiter)
  const p = spawn(bin.command, argv, { cwd: o.cwd, env, stdio: o.stdio ?? 'pipe', windowsHide: true, detached: !WIN })
  p.stdin?.on('error', () => {}) // the CLI may exit before reading; exit/close report it
  if (p.pid !== undefined && p.stdin) {
    const pid = p.pid, write = p.stdin.write.bind(p.stdin) as (...a: unknown[]) => boolean
    p.stdin.write = (...a: unknown[]) => (sentLines.set(pid, (sentLines.get(pid) ?? 0) + String(a[0]).split('\n').length - 1), write(...a))
    p.once('exit', () => sentLines.delete(pid))
  }
  if (p.pid !== undefined && o.claude) {
    const pid = p.pid
    claudeLocks.set(pid, path.resolve(o.cwd, envVal(env, 'CLAUDE_CONFIG_DIR') ?? path.join(envVal(env, WIN ? 'USERPROFILE' : 'HOME') ?? os.homedir(), '.claude'), '.oauth_refresh.lock'))
    p.once('exit', () => claudeLocks.delete(pid))
  }
  const r = reaper
  if (p.pid !== undefined && r) {
    const pid = p.pid
    r.add(pid)
    p.once('exit', () => r.del(pid))
  }
  return p
}

/** Kills a child and everything it started. Never touches a pid that already exited (it may be reused). */
export function killTree(p: ChildProcess | number): void {
  const pid = typeof p === 'number' ? p : p.pid
  if (pid === undefined || (typeof p !== 'number' && (p.exitCode !== null || p.signalCode !== null))) return
  killPidTree(pid)
}
export function killPidTree(pid: number): void {
  if (WIN) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  else
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
}

// Live Claude CLIs -> the lock each account's CLI holds in its config folder while it renews its sign-in.
const claudeLocks = new Map<number, string>()
const LOCK_STALE = 60_000 // left behind by one that died: nobody is renewing
const renewing = (lock: string): boolean => {
  try {
    return Date.now() - fs.statSync(lock).mtimeMs < LOCK_STALE
  } catch {
    return false
  }
}
/** killTree, once Claude is not in the middle of renewing its sign-in: cut there, the old login is already spent and the new
 *  one not saved yet, and the account is signed out. Kills before returning when nothing is being renewed, else after
 *  MS.renewWait at most. */
export async function killTreeSafely(p: ChildProcess | number): Promise<void> {
  const pid = typeof p === 'number' ? p : p.pid
  const lock = pid === undefined ? undefined : claudeLocks.get(pid)
  if (pid !== undefined && lock && renewing(lock)) {
    await renewed(pid, lock)
    if (!claudeLocks.has(pid)) return // it ended by itself: the pid may be someone else's now
  }
  killTree(p)
}
async function renewed(pid: number, lock: string): Promise<void> {
  for (const end = performance.now() + MS.renewWait; performance.now() < end && claudeLocks.has(pid) && renewing(lock);) await new Promise((r) => setTimeout(r, 50))
}
/** Once no live Claude is renewing its sign-in, MS.renewWait at most: what the app is about to leave to the reaper (a title
 *  being written, say) is killed the moment it ends. */
export const signInsSaved = async (): Promise<void> => void await Promise.all([...claudeLocks].map(([pid, lock]) => renewed(pid, lock)))

/** Calls onLine per LF-delimited line (trailing \r stripped; U+2028/U+2029 stay intact); resolves once the stream ends or closes. */
export function lines(s: Readable, onLine: (line: string) => void): Promise<void> {
  return new Promise((ok) => {
    let parts: string[] = []
    let done = false
    const finish = () => {
      if (done) return
      done = true
      if (parts.length) {
        const last = parts.join('').replace(/\r$/, '')
        parts = []
        if (last) onLine(last)
      }
      ok()
    }
    s.setEncoding('utf8')
    s.on('data', (chunk: string) => {
      let at = 0
      while (at < chunk.length) {
        const nl = chunk.indexOf('\n', at)
        if (nl === -1) {
          parts.push(chunk.slice(at))
          return
        }
        const piece = chunk.slice(at, nl)
        const line = (parts.length ? (parts.push(piece), parts.join('')) : piece).replace(/\r$/, '')
        parts = []
        onLine(line)
        at = nl + 1
      }
    })
    s.once('end', finish)
    s.once('close', finish)
  })
}

/** Last MAX.stderrTail bytes of a stream, redacted on read. */
export function stderrTail(s: Readable | null | undefined): () => string {
  let buf = ''
  s?.setEncoding('utf8')
  s?.on('data', (c: string) => void (buf = (buf + c).slice(-MAX.stderrTail)))
  return () => redact(buf)
}

/** A free loopback port (listen 0, read, close). Racy by nature: callers check the banner and retry once. */
export function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = net.createServer()
    s.unref()
    s.on('error', fail)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo
      s.close(() => ok(port))
    })
  })
}
