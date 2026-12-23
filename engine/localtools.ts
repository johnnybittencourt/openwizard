// Tools of this computer for a conversation's folder: "Abrir em" (an editor, or the folder in the file manager) and the local
// web servers that are running (a dev server the agent or the person started). Only the machine the engine runs on: a request
// that came through a proxy or from another address is refused.
import { spawn, execFile } from 'node:child_process'
import http from 'node:http'
import { promisify } from 'node:util'
import type { Route } from './api.js'
import { cleanEnv, findCli } from './procs.js'
import { one } from './rows.js'
import { say } from './git.js'

const run = promisify(execFile)

export type EditorDef = { id: string; label: string; commands: readonly string[] }
export const EDITORS: readonly EditorDef[] = [
  { id: 'cursor', label: 'Cursor', commands: ['cursor'] },
  { id: 'vscode', label: 'VS Code', commands: ['code'] },
  { id: 'vscode-insiders', label: 'VS Code Insiders', commands: ['code-insiders'] },
  { id: 'vscodium', label: 'VSCodium', commands: ['codium'] },
  { id: 'windsurf', label: 'Windsurf', commands: ['windsurf'] },
  { id: 'zed', label: 'Zed', commands: ['zed', 'zeditor'] },
  { id: 'trae', label: 'Trae', commands: ['trae'] },
  { id: 'idea', label: 'IntelliJ IDEA', commands: ['idea'] },
  { id: 'webstorm', label: 'WebStorm', commands: ['webstorm'] },
]
export type EditorView = { id: string; label: string }

/** The editors whose command is on this computer; `files` (the file manager) is always there. */
export const editorsHere = (find: (name: string) => unknown = findCli): EditorView[] =>
  EDITORS.filter((e) => e.commands.some((c) => find(c))).map(({ id, label }) => ({ id, label }))

/** The command that opens `folder`: the editor's CLI, or the system's file manager. */
export function openCommand(id: string, folder: string, platform: NodeJS.Platform = process.platform, find: (name: string) => { command: string; args?: string[]; env?: NodeJS.ProcessEnv } | null = findCli): { command: string; args: string[]; env?: NodeJS.ProcessEnv } | null {
  if (id === 'files') return platform === 'win32' ? { command: 'explorer.exe', args: [folder] } : { command: platform === 'darwin' ? 'open' : 'xdg-open', args: [folder] }
  const editor = EDITORS.find((e) => e.id === id)
  const bin = editor && editor.commands.map((c) => find(c)).find(Boolean)
  return bin ? { command: bin.command, args: [...(bin.args ?? []), folder], ...(bin.env ? { env: bin.env } : {}) } : null
}

// --- local servers ---------------------------------------------------------------------------------------------

export type Listener = { port: number; pid: number }
const LOCAL = new Set(['127.0.0.1', '0.0.0.0', '::1', '::', '[::1]', '[::]', 'localhost', '*'])
const hostPort = (s: string): { host: string; port: number } | null => {
  const i = s.lastIndexOf(':')
  const port = Number(s.slice(i + 1))
  return i > 0 && Number.isInteger(port) ? { host: s.slice(0, i), port } : null
}

/** `netstat -ano -p tcp`: the LISTENING rows on this computer's own addresses. */
export function parseNetstat(out: string): Listener[] {
  return out.split(/\r?\n/).flatMap((line) => {
    const c = line.trim().split(/\s+/)
    if (c[0] !== 'TCP' || c[3] !== 'LISTENING') return []
    const a = hostPort(c[1] ?? '')
    const pid = Number(c[4])
    return a && LOCAL.has(a.host) && Number.isInteger(pid) ? [{ port: a.port, pid }] : []
  })
}
/** `lsof -nP -iTCP -sTCP:LISTEN -Fpn`: a `p<pid>` line, then one `n<host>:<port>` line per socket. */
export function parseLsof(out: string): Listener[] {
  let pid = 0
  return out.split(/\r?\n/).flatMap((line) => {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1))
      return []
    }
    if (!line.startsWith('n') || !pid) return []
    const a = hostPort(line.slice(1))
    return a && LOCAL.has(a.host) ? [{ port: a.port, pid }] : []
  })
}

async function listeners(): Promise<Listener[]> {
  try {
    const out = process.platform === 'win32'
      ? (await run('netstat', ['-ano', '-p', 'tcp'], { timeout: 5_000, windowsHide: true, maxBuffer: 4 << 20 })).stdout
      : (await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], { timeout: 5_000, maxBuffer: 4 << 20 })).stdout
    return (process.platform === 'win32' ? parseNetstat : parseLsof)(out)
  } catch {
    return []
  }
}
/** Windows: pid -> program name for every process (one call; independent of netstat, so both run in parallel). */
async function winNames(): Promise<Map<number, string>> {
  const m = new Map<number, string>()
  try {
    const { stdout } = await run('tasklist', ['/FO', 'CSV', '/NH'], { timeout: 5_000, windowsHide: true, maxBuffer: 8 << 20 })
    for (const line of stdout.split(/\r?\n/)) {
      const c = /^"([^"]+)","(\d+)"/.exec(line)
      if (c) m.set(Number(c[2]), c[1]!.replace(/\.exe$/i, ''))
    }
  } catch { /* names are a nicety */ }
  return m
}
/** Unix: pid -> program name for the listening pids (one call). */
async function unixNames(pids: number[]): Promise<Map<number, string>> {
  const m = new Map<number, string>()
  if (!pids.length) return m
  try {
    const { stdout } = await run('ps', ['-o', 'pid=,comm=', '-p', pids.join(',')], { timeout: 5_000, maxBuffer: 4 << 20 })
    for (const line of stdout.split('\n')) {
      const c = /^\s*(\d+)\s+(.+)$/.exec(line)
      if (c) m.set(Number(c[1]), c[2]!.split('/').pop()!)
    }
  } catch { /* names are a nicety */ }
  return m
}
/** Does something on this port speak HTTP? Any status counts; 400 ms is all it gets. */
const speaksHttp = (port: number): Promise<boolean> => new Promise((ok) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 400, agent: false, headers: { accept: 'text/html', connection: 'close' } }, (res) => {
    res.resume()
    ok(true)
  })
  req.on('timeout', () => { req.destroy(); ok(false) })
  req.on('error', () => ok(false))
})

/** Programs a dev server runs as. ponytail: a name list stands in for tracking which process the agent started; a server run by
 *  some other program is not listed. */
const DEV = /^(node|nodejs|bun|deno|python[\d.]*|pythonw|ruby|php|java|dotnet|go|cargo|uvicorn|gunicorn|hugo|jekyll|caddy|vite|next|npm|pnpm|yarn)$/i
export const isDevServer = (name: string | null): boolean => !!name && DEV.test(name)

export type ServerView = { port: number; url: string; name: string | null }
const CACHE_MS = 2_000
let serversCache: { at: number; list: ServerView[] } | null = null
let serversPending: Promise<ServerView[]> | null = null

/** Where a scan gets its listeners and program names; tests pass fakes so they never wait on the OS tools. */
export type ScanSources = { listeners: () => Promise<Listener[]>; names: (pids: number[]) => Promise<Map<number, string>> }
const OS_SOURCES: ScanSources = { listeners, names: (pids) => (process.platform === 'win32' ? winNames() : unixNames(pids)) }

export async function scanLocalServers(src: ScanSources = OS_SOURCES): Promise<ServerView[]> {
  const winPair = src === OS_SOURCES && process.platform === 'win32'
  const [raw, winMap] = winPair ? await Promise.all([src.listeners(), winNames()]) : [await src.listeners(), null]
  const seen = new Map<number, number>()
  for (const l of raw) if (l.port >= 1024 && !seen.has(l.port)) seen.set(l.port, l.pid)
  const who = winMap ?? await src.names([...new Set(seen.values())])
  const devPorts = [...seen.entries()]
    .filter(([, pid]) => isDevServer(who.get(pid) ?? null))
    .map(([port]) => port)
    .sort((a, b) => a - b)
    .slice(0, 40)
  const web = (await Promise.all(devPorts.map(async (p) => ((await speaksHttp(p)) ? p : 0)))).filter(Boolean)
  return web.map((port) => ({ port, url: `http://localhost:${port}/`, name: who.get(seen.get(port)!) ?? null }))
}

/** Local web servers: listeners above the system ports that answer HTTP and run as a dev program, minus this engine's own port. */
export async function localServers(own: number[]): Promise<ServerView[]> {
  if (serversCache && Date.now() - serversCache.at < CACHE_MS) {
    return serversCache.list.filter((s) => !own.includes(s.port))
  }
  if (!serversPending) {
    serversPending = scanLocalServers()
      .then((list) => {
        serversCache = { at: Date.now(), list }
        return list
      })
      .finally(() => { serversPending = null })
  }
  const list = await serversPending
  return list.filter((s) => !own.includes(s.port))
}

const local = (req: http.IncomingMessage): boolean => {
  const a = req.socket.remoteAddress ?? ''
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(a) && !req.headers['x-forwarded-for']
}

export const localToolRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/editors$/, async run(_c, req) {
    return local(req) ? say(200, { editors: editorsHere() }) : say(200, { editors: [] })
  } },
  { method: 'GET', path: /^\/api\/servers$/, async run(_c, req) {
    return local(req) ? say(200, { servers: await localServers([req.socket.localPort ?? 0]) }) : say(200, { servers: [] })
  } },
  { method: 'POST', path: /^\/api\/conversations\/([^/]+)\/open$/, async run(c, req, _url, m, body) {
    if (!local(req)) return say(403, { error: 'local_only' })
    const conv = one<{ cwd: string }>(c.db, 'SELECT cwd FROM conversations WHERE id = ?', m[1]!)
    if (!conv) return say(404, { error: 'not_found' })
    const id = (body as { editor?: unknown } | null)?.editor
    const cmd = typeof id === 'string' ? openCommand(id, conv.cwd) : null
    if (!cmd) return say(409, { error: 'editor_missing' })
    return new Promise((ok) => {
      // The editor gets the person's environment without ours (engine variables, a parent agent's, API keys).
      const child = spawn(cmd.command, cmd.args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...cleanEnv(process.env), ...cmd.env } })
      child.once('error', () => ok(say(409, { error: 'editor_missing' })))
      child.once('spawn', () => (child.unref(), ok(say(200, { ok: true }))))
    })
  } },
]
