// File explorer routes: one folder of a conversation's project at a time (lazy, so a huge repo opens at once), and a
// name index for quick open (Ctrl+P). Same root and rules as the file preview: the repo around cwd (else cwd), never
// .git or a credential-looking file, never the home folder or a drive root. Read-only.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { isAllowedBrowserUrl, normalizeBrowserSite } from '../shared/browserControl.js'
import { HttpError, type Route, type RouteCtx } from './api.js'
import { lookAt } from './browse.js'
import { requestBrowserApproval } from './browserBridge.js'
import { breathe, fileIndex, isHiddenPath, type FileIndexOpts } from './fileIndex.js'
import { MAX_NOTEPAD, readNotepad, saveNotepad } from './notepad.js'
import { one, within } from './rows.js'

export { fileIndex, isHiddenPath }
export type TreeEntry = { name: string; dir: boolean }
const hidden = isHiddenPath

export async function resolveProjectRoot(c: RouteCtx, convId: string): Promise<string | { status: number; body: unknown }> {
  const conv = one<{ cwd: string }>(c.db, 'SELECT cwd FROM conversations WHERE id = ?', convId)
  if (!conv) return { status: 404, body: { error: 'not_found' } }
  const repo = await c.git.repoOf(conv.cwd).catch(() => null)
  if (repo && 'skip' in repo && repo.skip === 'home') return { status: 403, body: { error: 'home' } }
  try {
    return fs.realpathSync.native(repo && !('skip' in repo) ? repo.root : conv.cwd)
  } catch {
    return { status: 404, body: { error: 'missing' } }
  }
}

const rootOf = (c: RouteCtx, m: RegExpExecArray) => resolveProjectRoot(c, m[1]!)

/** The entries of one folder: folders first, then files, by name; hidden and credential-looking names left out. */
export function listDir(top: string, rel: string): TreeEntry[] | null {
  const abs = path.join(top, rel)
  let real: string
  try {
    real = fs.realpathSync.native(abs)
  } catch {
    return null
  }
  if (!within(real, top)) return null
  return fs.readdirSync(real, { withFileTypes: true })
    .filter((e) => !hidden(rel ? `${rel}/${e.name}` : e.name) && (e.isDirectory() || e.isFile() || e.isSymbolicLink()))
    .map((e) => ({ name: e.name, dir: e.isDirectory() }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
}

/** Quick-open ranking: every query letter in order; a hit in the file name beats one in the folders, shorter wins. */
export function rankFiles(files: readonly string[], q: string, limit = 50): string[] {
  const needle = q.toLowerCase().replace(/\s+/g, '')
  if (!needle) return files.slice(0, limit)
  const score = (f: string): number => {
    const low = f.toLowerCase(), name = low.slice(low.lastIndexOf('/') + 1)
    if (name.includes(needle)) return 1000 - name.length - (name.startsWith(needle) ? 0 : 50)
    if (low.includes(needle)) return 500 - low.length
    let at = -1
    for (const ch of needle) if ((at = low.indexOf(ch, at + 1)) < 0) return -1
    return 100 - low.length / 10
  }
  return files.map((f) => [f, score(f)] as const).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([f]) => f)
}

export const explorerRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/conversations\/([^/]+)\/tree$/, async run(c, _req, url, m) {
    const top = await rootOf(c, m)
    if (typeof top !== 'string') return top
    const rel = (url.searchParams.get('dir') ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (rel.split('/').includes('..') || hidden(rel)) return { status: 400, body: { error: 'bad_path' } }
    const entries = listDir(top, rel)
    return entries ? { status: 200, body: { dir: rel, entries } } : { status: 404, body: { error: 'missing' } }
  } },
  { method: 'GET', path: /^\/api\/conversations\/([^/]+)\/quickopen$/, async run(c, _req, url, m) {
    const top = await rootOf(c, m)
    if (typeof top !== 'string') return top
    const { files, cut } = await fileIndex(top, { git: c.git })
    let best: string[] = []
    for (let i = 0; i < files.length; i += 10_000) {
      if (i) await breathe()
      best = rankFiles([...best, ...files.slice(i, i + 10_000)], url.searchParams.get('q') ?? '')
    }
    return { status: 200, body: { files: best, cut } }
  } },
]

// --- browser panel: dev servers listening on this machine ----------------------------------------

const DEV_PORTS = [3000, 3001, 3002, 4173, 4200, 4321, 5000, 5173, 5174, 5500, 8000, 8080, 8081, 8888, 9000]
/** Which of the usual dev-server ports answer on loopback (a TCP connect, 200 ms each, all at once). */
export function openPorts(ports = DEV_PORTS, skip?: number): Promise<number[]> {
  return Promise.all(ports.filter((p) => p !== skip).map((port) => new Promise<number | null>((ok) => {
    const s = net.connect({ host: '127.0.0.1', port })
    const done = (v: number | null) => (s.destroy(), ok(v))
    s.setTimeout(200, () => done(null))
    s.once('connect', () => done(port))
    s.once('error', () => done(null))
  }))).then((r) => r.filter((p): p is number => p !== null))
}
explorerRoutes.push({ method: 'GET', path: /^\/api\/ports$/, async run(_c, req) {
  return { status: 200, body: { ports: await openPorts(DEV_PORTS, req.socket.localPort) } }
} })

// --- content search (Arquivos → Projeto → Conteúdo) ----------------------------------------------
export type GrepHit = { path: string; line: number; text: string }
/** Lines holding q (case-insensitive) in the indexed text files; small files only, capped. ponytail: a plain scan of
 *  the name index (no ripgrep shipped); fine for app-sized repos, add a native search when big monorepos matter. */
export async function grep(top: string, q: string, max = 200, stopped = () => false, indexOpts?: FileIndexOpts): Promise<{ hits: GrepHit[]; cut: boolean }> {
  const needle = q.toLowerCase()
  const hits: GrepHit[] = []
  if (needle.length < 2) return { hits, cut: false }
  const inFile = async (f: string): Promise<GrepHit[]> => {
    let b: Buffer
    try {
      const st = await fs.promises.lstat(path.join(top, f)) // a link may lead out of the project
      if (!st.isFile() || st.size > 512 * 1024) return []
      b = await fs.promises.readFile(path.join(top, f))
    } catch {
      return []
    }
    if (b.subarray(0, 8192).includes(0)) return [] // binary
    const found: GrepHit[] = []
    const lines = b.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length && found.length < max; i++)
      if (lines[i]!.toLowerCase().includes(needle)) found.push({ path: f, line: i + 1, text: lines[i]!.trim().slice(0, 200) })
    return found
  }
  const { files, cut: indexCut } = await fileIndex(top, indexOpts)
  for (let i = 0; i < files.length && !stopped(); i += 16) {
    hits.push(...(await Promise.all(files.slice(i, i + 16).map(inFile))).flat())
    if (hits.length >= max) return { hits: hits.slice(0, max), cut: true }
  }
  return { hits, cut: indexCut }
}
explorerRoutes.push({ method: 'GET', path: /^\/api\/conversations\/([^/]+)\/grep$/, async run(c, req, url, m) {
  const top = await rootOf(c, m)
  if (typeof top !== 'string') return top
  return { status: 200, body: await grep(top, url.searchParams.get('q') ?? '', 200, () => req.socket.destroyed, { git: c.git }) }
} })

// --- the agent's look at a page (MCP look_at_page) ----------------------------------------------
explorerRoutes.push({ method: 'POST', path: /^\/api\/look$/, async run(c, _req, _url, _m, body) {
  const { url, conversationId } = (body ?? {}) as { url?: unknown; conversationId?: unknown }
  if (typeof url !== 'string') return { status: 400, body: { error: 'url_required' } }
  if (!isAllowedBrowserUrl(url)) return { status: 400, body: { error: 'only http(s) pages' } }
  // "Acesso do agente ao navegador" off: the agent cannot open pages.
  if (c.engine.state().settings.prefs?.enableAgentBrowserAccess === false) return { status: 403, body: { error: 'agent_browser_off' } }
  // Each site a redirect leads to is asked for before it is opened; a site already approved in this look is not asked again.
  const approved = new Set<string>()
  let at = url
  for (let hop = 0; hop < 10; hop++) {
    const site = isAllowedBrowserUrl(at) ? normalizeBrowserSite(at) : null
    if (!site) return { status: 400, body: { error: 'only http(s) pages' } }
    if (!approved.has(site)) {
      const approval = await requestBrowserApproval(c, String(conversationId ?? ''), 'navigate', { url: at }, { site })
      if (!approval.ok) return { status: 403, body: { error: approval.error } }
      approved.add(site)
    }
    try {
      const seen = await lookAt(at, site, path.join(c.dirs.data, 'looks'))
      if (!('redirect' in seen)) return { status: 200, body: seen }
      at = seen.redirect
    } catch (e) {
      return { status: 502, body: { error: (e as Error).message } }
    }
  }
  return { status: 502, body: { error: 'too many redirects' } }
} })

// --- private notepad per conversation (only the person sees it; agents never read it) ------------
export { MAX_NOTEPAD, readNotepad }

export function writeNotepad(dataDir: string, id: string, text: string): void {
  if (!saveNotepad(dataDir, id, text)) throw new HttpError(413, 'too_large')
}

explorerRoutes.push(
  { method: 'GET', path: /^\/api\/conversations\/([^/]+)\/notepad$/, async run(c, _req, _url, m) {
    const conv = one<{ id: string }>(c.db, 'SELECT id FROM conversations WHERE id = ?', m[1]!)
    if (!conv) return { status: 404, body: { error: 'not_found' } }
    return { status: 200, body: { text: readNotepad(c.dirs.data, conv.id) } }
  } },
  { method: 'POST', path: /^\/api\/conversations\/([^/]+)\/notepad$/, maxBody: 1024 * 1024, async run(c, _req, _url, m, body) {
    const conv = one<{ id: string }>(c.db, 'SELECT id FROM conversations WHERE id = ?', m[1]!)
    if (!conv) return { status: 404, body: { error: 'not_found' } }
    const text = body && typeof body === 'object' ? (body as { text?: unknown }).text : undefined
    if (typeof text !== 'string') return { status: 400, body: { error: 'text_required' } }
    writeNotepad(c.dirs.data, conv.id, text)
    return { status: 200, body: { ok: true } }
  } },
)
