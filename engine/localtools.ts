// Tools of this computer for a conversation's folder: "Abrir em" (an editor, or the folder in the file manager) and the local
// web servers that are running (a dev server the agent or the person started). Only the machine the engine runs on: a request
// that came through a proxy or from another address is refused.
import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { promisify } from 'node:util'
import type { Route, RouteCtx } from './api.js'
import { cleanEnv, findCli, killPidTree } from './procs.js'
import { processes, START_SLACK_MS, TELL_MS, treeOf, type Proc } from './reaper.js'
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

/** `netstat -ano`: the listening rows (no other side yet; the word itself changes with the language of Windows) on this computer's own addresses. */
export function parseNetstat(out: string): Listener[] {
  return out.split(/\r?\n/).flatMap((line) => {
    const c = line.trim().split(/\s+/)
    if (c[0] !== 'TCP' || !c[2]?.endsWith(':0')) return []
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

/** Cut by its timeout, the system did not answer: whoever asked must not read that as "nothing there". */
const tooSlow = (e: unknown): void => { if ((e as { killed?: boolean } | null)?.killed) throw e }
async function listeners(): Promise<Listener[]> {
  try {
    const out = process.platform === 'win32'
      ? (await run('netstat', ['-ano'] /* `-p tcp` leaves out [::1], where dev servers often listen */, { timeout: TELL_MS, windowsHide: true, maxBuffer: 4 << 20 })).stdout
      : (await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], { timeout: TELL_MS, maxBuffer: 4 << 20 })).stdout
    return (process.platform === 'win32' ? parseNetstat : parseLsof)(out)
  } catch (e) {
    tooSlow(e)
    return []
  }
}
/** Windows without Script Host, where processes() is empty: pid -> program name. */
async function winNames(): Promise<Map<number, string>> {
  const m = new Map<number, string>()
  try {
    const { stdout } = await run('tasklist', ['/FO', 'CSV', '/NH'], { timeout: TELL_MS, windowsHide: true, maxBuffer: 8 << 20 })
    for (const line of stdout.split(/\r?\n/)) {
      const c = /^"([^"]+)","(\d+)"/.exec(line)
      if (c) m.set(Number(c[2]), c[1]!.replace(/\.exe$/i, ''))
    }
  } catch (e) { tooSlow(e) }
  return m
}
/** Linux: `comm` is the main thread's name, which Node 24 sets to "MainThread"; the program file is the truth. */
const exeOf = (pid: string): string | null => {
  if (process.platform !== 'linux') return null
  try { return fs.readlinkSync(`/proc/${pid}/exe`) } catch { return null } // another user's, or gone
}
/** Unix: pid -> program name for the listening pids (one call). */
async function unixNames(pids: number[]): Promise<Map<number, string>> {
  const m = new Map<number, string>()
  if (!pids.length) return m
  try {
    const { stdout } = await run('ps', ['-o', 'pid=,comm=', '-p', pids.join(',')], { timeout: TELL_MS, maxBuffer: 4 << 20 })
    for (const line of stdout.split('\n')) {
      const c = /^\s*(\d+)\s+(.+)$/.exec(line)
      if (c) m.set(Number(c[1]), (exeOf(c[1]!) ?? c[2]!).split('/').pop()!)
    }
  } catch (e) { tooSlow(e) }
  return m
}
/** Does something on this port speak HTTP? Any status counts; 400 ms is all it gets. */
const speaksHttp = (port: number): Promise<boolean> => new Promise((ok) => {
  const req = http.get({ host: 'localhost', port, path: '/', timeout: 400, agent: false, headers: { accept: 'text/html', connection: 'close' } }, (res) => {
    res.resume()
    ok(true)
  })
  req.on('timeout', () => { req.destroy(); ok(false) })
  req.on('error', () => ok(false))
})

/** Programs a dev server runs as. ponytail: a name list; a server run by some other program is not listed. */
const DEV = /^(node|nodejs|bun|deno|python[\d.]*|pythonw|ruby|php|java|dotnet|go|cargo|uvicorn|gunicorn|hugo|jekyll|caddy|vite|next|npm|pnpm|yarn)$/i
export const isDevServer = (name: string | null): boolean => !!name && DEV.test(name)

/** `by`: the chat whose AI started it. */
export type ServerView = { port: number; url: string; name: string | null; by?: { conversationId: string; title: string } }
type Found = { port: number; url: string; name: string | null; owner?: string }
const CACHE_MS = 2_000
let serversCache: { at: number; list: Found[] } | null = null
let serversPending: Promise<Found[]> | null = null

/** Where a scan gets its listeners and program names; tests pass fakes so they never wait on the OS tools. */
export type ScanSources = { listeners: () => Promise<Listener[]>; names: (pids: number[]) => Promise<Map<number, string>>; procs: () => Promise<Proc[]> }
/** Whoever asks while an answer is on its way gets that one: chats that go idle together cost one look at the computer, not one each. */
export const joined = <T>(ask: () => Promise<T>): (() => Promise<T>) => {
  let going: Promise<T> | null = null
  return () => (going ??= ask().finally(() => { going = null }))
}
const OS_SOURCES: ScanSources = { listeners: joined(listeners), names: (pids) => (process.platform === 'win32' ? winNames() : unixNames(pids)), procs: joined(processes) }

type Dev = Listener & { name: string | null }
async function devPorts(src: ScanSources): Promise<{ dev: Dev[]; procs: Proc[] }> {
  const [raw, procs] = await Promise.all([src.listeners(), src.procs()])
  const seen = new Map<number, number>()
  for (const l of raw) if (l.port >= 1024 && !seen.has(l.port)) seen.set(l.port, l.pid)
  const known = new Map(procs.flatMap((p) => (p.name ? [[p.pid, p.name] as const] : [])))
  const who = known.size ? known : await src.names([...new Set(seen.values())])
  const dev = [...seen].map(([port, pid]) => ({ port, pid, name: who.get(pid) ?? null }))
    .filter((d) => isDevServer(d.name))
    .sort((a, b) => a.port - b.port)
    .slice(0, 40)
  return { dev, procs }
}

/** An AI's open process and when its AI first used a tool: what runs since before that (its connectors, which a CLI starts on its own
 *  a while after it opens) is not a server of the chat. */
export type CliRoot = { id: string; pid: number; since: number }
/** Which of these an open AI started, answering or not (it may still be building). A process two chats share counts for the first. */
function startedBy(dev: Dev[], roots: readonly CliRoot[], procs: Proc[]): Map<number, string> {
  const by = new Map<number, string>()
  if (!dev.length || !roots.length) return by
  const born = new Map(procs.map((p) => [p.pid, p.at]))
  for (const r of roots) {
    const at = born.get(r.pid)
    if (at === undefined || at > r.since) continue // gone, or its number is another program's now
    // The whole tree: the AI may run below a starter of its own (npm's), older than `since`. Same slack as treeOf.
    for (const pid of treeOf(new Map([[r.pid, at]]), procs, START_SLACK_MS)) if (pid !== r.pid && born.get(pid)! >= r.since - START_SLACK_MS && !by.has(pid)) by.set(pid, r.id)
  }
  return by
}
export async function aiServers(roots: readonly CliRoot[], src: ScanSources = OS_SOURCES): Promise<Listener[]> {
  const { dev, procs } = await devPorts(src)
  const by = startedBy(dev, roots, procs)
  return dev.filter((d) => by.has(d.pid)).map(({ port, pid }) => ({ port, pid }))
}
export const stopServers = (list: readonly Listener[]): void => { for (const pid of new Set(list.map((x) => x.pid))) killPidTree(pid) }

export async function scanLocalServers(roots: readonly CliRoot[] = [], src: ScanSources = OS_SOURCES): Promise<Found[]> {
  const { dev, procs } = await devPorts(src)
  const by = startedBy(dev, roots, procs)
  const shown = await Promise.all(dev.map(async (d) => by.has(d.pid) || speaksHttp(d.port)))
  return dev.filter((_, i) => shown[i]).map((d) => ({ port: d.port, url: `http://localhost:${d.port}/`, name: d.name, ...(by.has(d.pid) && { owner: by.get(d.pid)! }) }))
}

/** Local web servers: listeners above the system ports that run as a dev program and answer HTTP (or an open AI started them), minus
 *  this engine's own port. */
async function localServers(own: number[], roots: readonly CliRoot[]): Promise<Found[]> {
  if (serversCache && Date.now() - serversCache.at < CACHE_MS) {
    return serversCache.list.filter((s) => !own.includes(s.port))
  }
  if (!serversPending) {
    serversPending = scanLocalServers(roots)
      .then((list) => {
        serversCache = { at: Date.now(), list }
        return list
      })
      .catch(() => serversCache?.list ?? []) // too slow to tell: what was last seen
      .finally(() => { serversPending = null })
  }
  const list = await serversPending
  return list.filter((s) => !own.includes(s.port))
}

const local = (req: http.IncomingMessage): boolean => {
  const a = req.socket.remoteAddress ?? ''
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(a) && !req.headers['x-forwarded-for']
}

const rootsOf = (c: RouteCtx): CliRoot[] => [...(c.engine.live ?? [])].flatMap(([id, l]) => (l.session?.pid && l.toolAt ? [{ id, pid: l.session.pid, since: l.toolAt }] : []))

export const localToolRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/editors$/, async run(_c, req) {
    return local(req) ? say(200, { editors: editorsHere() }) : say(200, { editors: [] })
  } },
  { method: 'GET', path: /^\/api\/servers$/, async run(c, req) {
    if (!local(req)) return say(200, { servers: [] })
    const servers: ServerView[] = (await localServers([req.socket.localPort ?? 0], rootsOf(c))).map(({ owner, ...s }) => {
      const by = owner && one<{ conversationId: string; title: string }>(c.db, `SELECT c.id conversationId, c.title FROM sessions s JOIN conversations c ON c.id = s.conversation_id WHERE s.id = ?`, owner)
      return by ? { ...s, by } : s
    })
    return say(200, { servers })
  } },
  // Only what an open AI started, looked up again now: no other program of the computer can be stopped from here.
  { method: 'POST', path: /^\/api\/servers\/stop$/, async run(c, req, _url, _m, body) {
    if (!local(req)) return say(403, { error: 'local_only' })
    const port = (body as { port?: unknown } | null)?.port
    const mine = (await aiServers(rootsOf(c)).catch(() => [])).filter((s) => s.port === port)
    stopServers(mine)
    // Its AI has nothing left to stay open for: looked at again once the server had time to end.
    for (const l of c.engine.live?.values() ?? []) if (l.kept) l.kept = Math.min(l.kept, c.engine.clock!.now() + 2_000)
    serversCache = null
    return mine.length ? say(200, { ok: true }) : say(404, { error: 'server_gone' })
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
