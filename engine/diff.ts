// Diff routes: what changed per turn, per tool call, in the whole conversation or not yet committed; one file's patch
// (ETag = the two ids, so a refetch answers 304); a file preview and the editor's save of that same file. Git is only
// read: literal pathspecs, no ref moves, no index writes (the "uncommitted" scope captures into a temp index without a ref).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pickBestWorkspaceMatch, normalizeRelPath } from '../shared/chat/resolveFileLink.js'
import type { Route, RouteCtx, RouteOut } from './api.js'
import { capture, changes, cpRow, parseJson, relTo, rowRepo, SECRET, type BigFile } from './checkpoint.js'
import { fileIndex } from './fileIndex.js'
import { GitError, real, repoEnv, type Repo } from './gitexec.js'
import type { Checkpoint, DiffFile, DiffView, FileView, PatchView } from './model.js'
import { many, one, within } from './rows.js'

const MiB = 1024 * 1024
export const CAPS = { patch: MiB, patchFull: 4 * MiB, file: MiB, binarySniff: 8192 }
/** notTracked with its reason (the UI says "ignorado pelo Git" / "grande demais" / "parece segredo"). */
export type NotTrackedItem = { path: string; why: 'ignored' | 'big' | 'secret' }
export type DiffBody = Omit<DiffView, 'notTracked'> & { notTracked: NotTrackedItem[] }

type Resolved = { repo: Repo; a: string; b: string; turnIds: string[]; rows: Checkpoint[]; big?: BigFile[]; secret?: string[]
  head: Pick<DiffView, 'scope' | 'turnId' | 'toolId' | 'coalesced'> }
type Unavailable = { unavailable: string; head: Pick<DiffView, 'scope' | 'turnId' | 'toolId' | 'coalesced'> }
/** A file's text. Bytes that are not UTF-8 are shown as Windows-1252 and never saved: writing them back would lose every accent. */
function textOf(b: Buffer): { text: string; utf8: boolean } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(b), utf8: true } // drops a BOM; the save puts it back
  } catch {
    return { text: new TextDecoder('windows-1252').decode(b), utf8: false }
  }
}
const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const bad = (code = 'bad_query') => ({ status: 400, body: { error: code } })
const convOf = (c: RouteCtx, m: RegExpExecArray) => one<{ id: string; cwd: string }>(c.db, 'SELECT id, cwd FROM conversations WHERE id = ?', m[1]!)
const fromRow = (row: Checkpoint | undefined): string | null =>
  !row ? 'no_checkpoint' : row.state === 'pending' ? 'pending' : row.state === 'skipped' ? row.skip ?? 'skipped' : !row.before || !row.after ? 'pending' : null

/** The two sides a scope compares. 400 on a bad query; `unavailable` says why there is nothing to compare. */
async function resolve(c: RouteCtx, conv: { id: string; cwd: string }, url: URL): Promise<Resolved | Unavailable | { status: number; body: unknown }> {
  const scope = url.searchParams.get('scope') ?? 'turn'
  const turnId = url.searchParams.get('turn') ?? undefined
  const ofConv = (id: string) => one(c.db, 'SELECT 1 FROM turns WHERE id = ? AND conversation_id = ?', id, conv.id)
  if (scope === 'turn' || scope === 'tool') {
    if (!turnId || !ofConv(turnId)) return turnId ? { status: 404, body: { error: 'not_found' } } : bad()
    const row = cpRow(c.db, turnId)
    if (scope === 'turn') {
      const head = { scope, turnId } as const
      const why = fromRow(row)
      return why ? { unavailable: why, head } : { repo: rowRepo(row!), a: row!.before!, b: row!.after!, turnIds: [turnId], rows: [row!], head }
    }
    const toolId = url.searchParams.get('tool')
    if (!toolId) return bad()
    const tools = many<{ id: string; cp: string | null }>(c.db, 'SELECT id, cp FROM tool_calls WHERE turn_id = ? ORDER BY started_at, rowid', turnId)
    const i = tools.findIndex((t) => t.id === toolId)
    if (i < 0) return { status: 404, body: { error: 'not_found' } }
    const cp = parseJson<{ c: string; n: number } | null>(tools[i]!.cp, null)
    const head = { scope, turnId, toolId, ...(cp && { coalesced: cp.n }) } as const
    if (!row?.before || !cp) return { unavailable: row?.state === 'skipped' || row?.skip ? row.skip ?? 'skipped' : 'pending', head }
    // The previous restore point of this turn (another commit), else the turn's "before".
    const prev = tools.slice(0, i).map((t) => parseJson<{ c: string } | null>(t.cp, null)?.c).filter((x): x is string => !!x && x !== cp.c).at(-1)
    return { repo: rowRepo(row), a: prev ?? row.before, b: cp.c, turnIds: [turnId], rows: [row], head }
  }
  if (scope === 'conversation') {
    const head = { scope } as const
    // Turns still visible (their reply or a message they delivered not hidden), with a finished restore point.
    const rows = many<Checkpoint>(c.db, `SELECT cp.* FROM checkpoints cp JOIN turns t ON t.id = cp.turn_id WHERE t.conversation_id = ?
      AND cp.state = 'ok' AND cp.before IS NOT NULL AND cp.after IS NOT NULL
      AND (EXISTS (SELECT 1 FROM messages m WHERE m.turn_id = t.id AND m.deleted_batch IS NULL)
        OR EXISTS (SELECT 1 FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.turn_id = t.id AND m.deleted_batch IS NULL))
      ORDER BY t.created_at, t.rowid`, conv.id) // an imported turn's rowid says when it came, not when it ran
    if (!rows.length) return { unavailable: 'no_turns', head }
    return { repo: rowRepo(rows[0]!), a: rows[0]!.before!, b: rows.at(-1)!.after!, turnIds: rows.map((r) => r.turn_id), rows, head }
  }
  if (scope === 'uncommitted') {
    const head = { scope } as const
    const repo = await c.git.repoOf(conv.cwd)
    if ('skip' in repo) return { unavailable: repo.skip, head }
    if (repo.shadow) return { unavailable: 'not_repo', head }
    const o = { cwd: repo.root, env: repoEnv(repo) }
    const h = await c.git.run(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { ...o, ok: [0, 1] })
    const a = h.code === 0 ? h.stdout.toString().trim() : (await c.git.run(['mktree'], { ...o, input: '' })).stdout.toString().trim() // unborn: empty tree
    const cap = await capture(c.git, repo, { budgetMs: 10_000, raw: false })
    if ('skip' in cap) return { unavailable: cap.skip, head }
    return { repo, a, b: cap.tree, turnIds: [], rows: [], big: cap.big, secret: cap.secret, head }
  }
  return bad()
}

/** Big and secret files of the scope's restore points, and edit/create targets they never saw (ignored by Git). */
function notTracked(c: RouteCtx, r: Resolved, cwd: string, files: DiffFile[]): NotTrackedItem[] {
  const out = new Map<string, NotTrackedItem['why']>()
  for (const b of [...(r.big ?? []), ...r.rows.flatMap((x) => parseJson<BigFile[]>(x.big, []))]) out.set(b.path, 'big')
  for (const s of [...(r.secret ?? []), ...r.rows.flatMap((x) => parseJson<string[]>(x.secret, []))]) if (!out.has(s)) out.set(s, 'secret')
  if (r.turnIds.length) {
    const q = r.turnIds.map(() => '?').join(',')
    const seen = new Set([...files.map((f) => f.path), ...many<{ path: string }>(c.db, `SELECT path FROM turn_files WHERE turn_id IN (${q})`, ...r.turnIds).map((f) => f.path)])
    for (const t of many<{ target: string }>(c.db, `SELECT target FROM tool_calls WHERE turn_id IN (${q}) AND verb IN ('edit','create') AND target IS NOT NULL`, ...r.turnIds))
      for (const p of t.target.split(', ').map((x) => relTo(r.repo.root, path.resolve(real(cwd), x))))
        if (p && !seen.has(p) && !out.has(p)) out.set(p, 'ignored')
  }
  return [...out].map(([p, why]) => ({ path: p, why }))
}

const gitFail = (e: unknown) => {
  if (!(e instanceof GitError)) throw e
  return { status: 200, body: { unavailable: e.code === 'untrusted' ? 'untrusted' : e.code === 'missing' ? 'no_git' : 'error' } }
}

export type AgentDiffQuery = {
  scope?: 'last' | 'turn' | 'tool' | 'conversation' | 'uncommitted'
  turnId?: string
  toolId?: string
  path?: string
  ws?: boolean
  maxFiles?: number
  maxPatchBytes?: number
}

export type AgentDiffResult = {
  scope: string
  turnId?: string
  toolId?: string
  coalesced?: number
  unavailable?: string
  files: DiffFile[]
  filesTruncated?: boolean
  notTracked: NotTrackedItem[]
  patch?: PatchView | null
}

/**
 * Reuses the diff/checkpoint resolver for agent MCP tools (`changes_read`):
 * resolves 'last' to the newest finished turn checkpoint, caps file list and single-file patch,
 * and refuses secret/.git paths.
 */
export async function readAgentChanges(
  c: RouteCtx,
  conv: { id: string; cwd: string },
  q: AgentDiffQuery,
): Promise<AgentDiffResult | { status: number; body: unknown }> {
  let scope = q.scope ?? 'uncommitted'
  let turnId = q.turnId
  if (scope === 'last') {
    const latest = one<{ turn_id: string }>(
      c.db,
      `SELECT cp.turn_id FROM checkpoints cp JOIN turns t ON t.id = cp.turn_id
       WHERE t.conversation_id = ? AND cp.state = 'ok' AND cp.before IS NOT NULL AND cp.after IS NOT NULL
       ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1`,
      conv.id,
    )
    if (!latest) {
      return { scope: 'last', unavailable: 'no_turns', files: [], notTracked: [] }
    }
    scope = 'turn'
    turnId = latest.turn_id
  }

  const params = new URLSearchParams({ scope })
  if (turnId) params.set('turn', turnId)
  if (q.toolId) params.set('tool', q.toolId)
  const url = new URL(`http://127.0.0.1/api/conversations/${encodeURIComponent(conv.id)}/diff?${params.toString()}`)

  try {
    const r = await resolve(c, conv, url)
    if ('status' in r) return r
    if ('unavailable' in r) {
      return { ...r.head, unavailable: r.unavailable, files: [], notTracked: [] }
    }
    const allChanged = await changes(c.git, r.repo, r.a, r.b)
    const allFiles: DiffFile[] = allChanged.map((x) => ({
      path: x.path,
      ...(x.old_path && { oldPath: x.old_path }),
      status: x.status,
      added: x.added,
      removed: x.removed,
      blob: x.blob,
    }))
    const maxFiles = q.maxFiles ?? allFiles.length
    const filesTruncated = allFiles.length > maxFiles
    const files = filesTruncated ? allFiles.slice(0, maxFiles) : allFiles
    const notTrackedList = notTracked(c, r, conv.cwd, allFiles)

    let patch: PatchView | null | undefined
    if (q.path) {
      const p = q.path.replace(/\\/g, '/')
      if (path.isAbsolute(p) || p.split('/').includes('..')) return bad('bad_path')
      const isSecret = SECRET.test(p) || p.split('/').some((s) => s.toLowerCase() === '.git')
      if (isSecret) return { status: 403, body: { error: 'secret' } }
      const old = allChanged.find((x) => x.path === p)?.old_path
      const cap = Math.min(CAPS.patch, Math.max(1024, q.maxPatchBytes ?? CAPS.patch))
      const out = await c.git.run(
        ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '-U3', ...(q.ws ? ['-w'] : []), r.a, r.b, '--', ...(old ? [old] : []), p],
        { cwd: r.repo.root, env: repoEnv(r.repo), maxBytes: cap, cut: true, timeoutMs: 30_000 },
      )
      let text = out.stdout.toString('utf8')
      if (out.cut) text = text.slice(0, text.lastIndexOf('\n') + 1)
      patch = { path: p, text, cut: !!out.cut }
    }

    return {
      ...r.head,
      files,
      ...(filesTruncated ? { filesTruncated: true } : {}),
      notTracked: notTrackedList,
      ...(patch !== undefined ? { patch } : {}),
    }
  } catch (e) {
    if (!(e instanceof GitError)) throw e
    const why = e.code === 'untrusted' ? 'untrusted' : e.code === 'missing' ? 'no_git' : 'error'
    return { scope, ...(turnId ? { turnId } : {}), unavailable: why, files: [], notTracked: [] }
  }
}

export const diffRoutes: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/conversations\/([^/]+)\/diff$/,
    async run(c, _req, url, m) {
      const conv = convOf(c, m)
      if (!conv) return { status: 404, body: { error: 'not_found' } }
      try {
        const r = await resolve(c, conv, url)
        if ('status' in r) return r
        if ('unavailable' in r) return { status: 200, body: { ...r.head, files: [], notTracked: [], unavailable: r.unavailable } satisfies DiffBody }
        const files: DiffFile[] = (await changes(c.git, r.repo, r.a, r.b)).map((x) => ({ path: x.path, ...(x.old_path && { oldPath: x.old_path }),
          status: x.status, added: x.added, removed: x.removed, blob: x.blob }))
        return { status: 200, body: { ...r.head, files, notTracked: notTracked(c, r, conv.cwd, files) } satisfies DiffBody }
      } catch (e) {
        return gitFail(e)
      }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/conversations\/([^/]+)\/diff\/file$/,
    async run(c, _req, url, m) {
      const conv = convOf(c, m)
      if (!conv) return { status: 404, body: { error: 'not_found' } }
      const p = url.searchParams.get('path')
      if (!p || path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) return bad('bad_path')
      const full = url.searchParams.get('full') === '1', ws = url.searchParams.get('ws') === '1'
      try {
        const r = await resolve(c, conv, url)
        if ('status' in r) return r
        if ('unavailable' in r) return { status: 409, body: { error: r.unavailable } }
        const etag = `"${r.a}.${r.b}${full ? '.f' : ''}${ws ? '.w' : ''}"`
        // A rename needs both sides in the pathspec to pair up.
        const old = (await changes(c.git, r.repo, r.a, r.b)).find((x) => x.path === p)?.old_path
        const cap = full ? CAPS.patchFull : CAPS.patch
        const out = await c.git.run(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', full ? '-U100000' : '-U3', ...(ws ? ['-w'] : []),
          r.a, r.b, '--', ...(old ? [old] : []), p], { cwd: r.repo.root, env: repoEnv(r.repo), maxBytes: cap, cut: true, timeoutMs: 30_000 })
        let text = out.stdout.toString('utf8')
        if (out.cut) text = text.slice(0, text.lastIndexOf('\n') + 1)
        return { status: 200, body: { path: p, text, cut: !!out.cut } satisfies PatchView, headers: { ETag: etag, 'Cache-Control': 'no-cache' } }
      } catch (e) {
        return gitFail(e)
      }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/conversations\/([^/]+)\/file$/,
    async run(c, _req, url, m) {
      const conv = convOf(c, m)
      if (!conv) return { status: 404, body: { error: 'not_found' } }
      const p = url.searchParams.get('path')
      const allowOutside = url.searchParams.get('outside') === '1'
      const base = url.searchParams.get('base') === 'root' ? 'root' : undefined
      const f = await locateRead(c, conv.cwd, p, { allowOutside, maxSize: CAPS.file, allowDir: true, base })
      if ('status' in f) {
        if (f.status === 404 && !allowOutside && p) {
          const fromCp = await loadCheckpointBlob(c, conv, p, url.searchParams.get('turn'), base)
          if (fromCp) {
            if ('status' in fromCp) return fromCp
            if (fromCp.buf.subarray(0, CAPS.binarySniff).includes(0)) return { status: 415, body: { error: 'binary' } }
            return {
              status: 200,
              body: {
                path: p,
                text: textOf(fromCp.buf).text,
                size: fromCp.buf.length,
                rev: revOf(fromCp.buf),
                readOnly: true,
                deleted: true,
                fromTurnId: fromCp.turnId,
              } satisfies FileView,
            }
          }
        }
        return f
      }
      if (f.dir) {
        return {
          status: 200,
          body: { path: f.rel, text: '', size: 0, rev: '', kind: 'dir', ...(f.outside ? { outside: true, readOnly: true } : {}) } satisfies FileView,
        }
      }
      const b = fs.readFileSync(f.file)
      if (b.subarray(0, CAPS.binarySniff).includes(0)) return { status: 415, body: { error: 'binary' } }
      const { text, utf8 } = textOf(b)
      return {
        status: 200,
        body: { path: p!, text, size: b.length, rev: revOf(b), ...(f.fromRoot ? { base: 'root' as const } : {}), ...(!utf8 && { encoding: 'other', readOnly: true }), ...(f.outside ? { outside: true, readOnly: true } : {}) } satisfies FileView,
      }
    },
  },
  {
    // Raw binary preview for images and PDFs inside or outside the project (read-only, authenticated via the engine).
    method: 'GET',
    path: /^\/api\/conversations\/([^/]+)\/file\/raw$/,
    async run(c, _req, url, m) {
      const conv = convOf(c, m)
      if (!conv) return { status: 404, body: { error: 'not_found' } }
      const p = url.searchParams.get('path')
      const mime = p ? RAW_MEDIA_MIME[path.extname(p).slice(1).toLowerCase()] : undefined
      if (!mime) return { status: 415, body: { error: 'unsupported_media_type' } }
      const allowOutside = url.searchParams.get('outside') === '1'
      const base = url.searchParams.get('base') === 'root' ? 'root' : undefined
      const maxSize = mime.startsWith('video/') ? RAW_VIDEO_MAX : mime.startsWith('application/vnd.openxml') ? RAW_OFFICE_MAX : RAW_MEDIA_MAX
      const f = await locateRead(c, conv.cwd, p, { allowOutside, maxSize, base })
      if ('status' in f) return f
      if (f.dir) return { status: 404, body: { error: 'missing' } }
      const raw = fs.readFileSync(f.file)
      return {
        status: 200,
        raw,
        headers: {
          'Content-Type': mime,
          ETag: `"${revOf(raw)}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ...(mime === 'image/svg+xml' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } : {}),
        },
      }
    },
  },
  {
    // The side-panel editor's save: an existing text file inside the project, same rules as the preview. `rev` is the
    // version the editor opened; another program's change since then answers 409 (unless `force`, the person's "Sobrescrever").
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/file$/,
    maxBody: 6 * MiB, // JSON escaping can grow the text; its own size is checked below
    async run(c, _req, _url, m, body) {
      const conv = convOf(c, m)
      if (!conv) return { status: 404, body: { error: 'not_found' } }
      const o = (typeof body === 'object' && body !== null ? body : {}) as { path?: unknown; text?: unknown; rev?: unknown; force?: unknown; base?: unknown }
      if (typeof o.text !== 'string') return bad('bad_text')
      const base = o.base === 'root' ? 'root' : undefined
      const f = await locate(c, conv.cwd, typeof o.path === 'string' ? o.path : null, base)
      if ('status' in f) return f
      const cur = fs.readFileSync(f.file)
      const typed = Buffer.from(o.text, 'utf8')
      const next = cur.subarray(0, 3).equals(BOM) && !typed.subarray(0, 3).equals(BOM) ? Buffer.concat([BOM, typed]) : typed
      if (next.length > CAPS.file) return { status: 413, body: { error: 'too_big' } }
      if (cur.subarray(0, CAPS.binarySniff).includes(0)) return { status: 415, body: { error: 'binary' } }
      if (!textOf(cur).utf8) return { status: 415, body: { error: 'not_utf8' } }
      if (o.force !== true && o.rev !== revOf(cur)) return { status: 409, body: { error: 'conflict', rev: revOf(cur) } }
      fs.writeFileSync(f.file, next)
      return { status: 200, body: { path: o.path, size: next.length, rev: revOf(next) } }
    },
  },
  {
    // Restores a file that was deleted after a turn ended, writing its last known bytes from the turn's checkpoint back to disk.
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/file\/restore$/,
    async run(c, _req, _url, m, body) {
      const conv = convOf(c, m)
      if (!conv) return { status: 404, body: { error: 'not_found' } }
      const o = (typeof body === 'object' && body !== null ? body : {}) as { path?: unknown; turnId?: unknown; base?: unknown }
      const p = typeof o.path === 'string' ? o.path : null
      const turnId = typeof o.turnId === 'string' ? o.turnId : null
      const base = o.base === 'root' ? 'root' : undefined
      if (!p || path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) return bad('bad_path')
      if (isSecretPath(p)) return { status: 403, body: { error: 'secret' } }
      const found = await loadCheckpointBlob(c, conv, p, turnId, base)
      if (!found) return { status: 404, body: { error: 'missing' } }
      if ('status' in found) return found
      const target = path.resolve(found.repo.root, found.rel)
      if (!within(target, found.repo.root)) return bad('bad_path')
      const st = fs.lstatSync(target, { throwIfNoEntry: false })
      if (st?.isDirectory()) return { status: 409, body: { error: 'dir_in_way' } }
      // A folder of the path may have become a link to somewhere else since: the real place is what counts.
      let near = path.dirname(target)
      while (!fs.lstatSync(near, { throwIfNoEntry: false })) near = path.dirname(near)
      let real: string | null = null
      try { real = fs.realpathSync.native(near) } catch { /* a link to nothing */ }
      if (st?.isSymbolicLink() || !real || !within(real, fs.realpathSync.native(found.repo.root))) return bad('bad_path')
      fs.mkdirSync(path.dirname(target), { recursive: true })
      try {
        fs.writeFileSync(target, found.buf, { flag: 'wx' })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return { status: 409, body: { error: 'exists' } }
        throw e
      }
      return { status: 200, body: { path: p, size: found.buf.length, rev: revOf(found.buf) } }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/conversations\/([^/]+)\/file\/resolve$/,
    async run(c, _req, url, m) {
      const conv = convOf(c, m)
      if (!conv) return { status: 404, body: { error: 'not_found' } }
      const rawPath = url.searchParams.get('path')
      if (!rawPath) return bad('bad_path')
      const norm = normalizeRelPath(rawPath)
      if (!norm || norm.startsWith('..') || path.isAbsolute(rawPath)) return { status: 200, body: { ok: false, path: rawPath } }

      const reqBase = url.searchParams.get('base') === 'root' ? 'root' : undefined

      const tryCandidate = async (cand: string, base?: 'root'): Promise<{ ok: true; path: string; kind: 'file' | 'dir'; base?: 'root' } | null> => {
        const clean = normalizeRelPath(cand)
        if (!clean || clean.startsWith('..')) return null
        const f = await locateRead(c, conv.cwd, clean, { allowOutside: false, maxSize: CAPS.file, allowDir: true, base })
        if ('status' in f) return null
        return { ok: true, path: f.dir ? f.rel : clean, kind: f.dir ? 'dir' : 'file', ...(f.fromRoot ? { base: 'root' as const } : {}) }
      }

      // 1. Literal path relative to cwd / worktree / project root
      const direct = await tryCandidate(norm, reqBase)
      if (direct) return { status: 200, body: direct }

      // 2. Caller-supplied candidates (e.g. folder mentioned in the same reply + relative path)
      const candidates = url.searchParams.getAll('candidate').slice(0, 20)
      for (const cand of candidates) {
        const hit = await tryCandidate(cand, reqBase)
        if (hit) return { status: 200, body: hit }
      }

      // 3. Files touched by the turn (or conversation) that match by suffix
      const turnId = url.searchParams.get('turn')
      const touched = turnId
        ? many<{ path: string }>(c.db, 'SELECT path FROM turn_files WHERE turn_id = ? AND status <> \'D\'', turnId)
        : many<{ path: string }>(
            c.db,
            `SELECT tf.path FROM turn_files tf JOIN turns t ON t.id = tf.turn_id
             WHERE t.conversation_id = ? AND tf.status <> 'D' ORDER BY t.rowid DESC LIMIT 200`,
            conv.id,
          )
      const touchedMatch = pickBestWorkspaceMatch(norm, touched.map((r) => r.path))
      if (touchedMatch) {
        const hit = await tryCandidate(touchedMatch, 'root')
        if (hit) return { status: 200, body: hit }
      }

      // 4. Fresh workspace file index lookup (port of production's workspace basename/suffix search)
      let top: string | null = null
      try {
        top = fs.realpathSync.native(conv.cwd)
      } catch {
        top = null
      }
      if (top) {
        // Git's list first; then the walk, for links to files Git ignores.
        for (const git of [c.git, undefined]) {
          const wsMatch = pickBestWorkspaceMatch(norm, (await fileIndex(top, { git, fresh: true })).files)
          const hit = wsMatch && await tryCandidate(wsMatch)
          if (hit) return { status: 200, body: hit }
        }
      }

      return { status: 200, body: { ok: false, path: norm } }
    },
  },
]

/**
 * Loads the last known bytes of a deleted project file from a turn's checkpoint (preferring exact raw bytes when stored).
 * Returns null when no checkpoint has the file.
 */
async function loadCheckpointBlob(
  c: RouteCtx,
  conv: { id: string; cwd: string },
  p: string,
  turnId: string | null,
  base?: 'root',
): Promise<{ buf: Buffer; repo: Repo; rel: string; turnId: string } | RouteOut | null> {
  if (path.isAbsolute(p) || p.split(/[\\/]/).includes('..') || isSecretPath(p)) return null
  const norm = p.replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  let cp: Checkpoint | undefined
  if (turnId) {
    cp = one<Checkpoint>(
      c.db,
      `SELECT cp.* FROM checkpoints cp JOIN turns t ON t.id = cp.turn_id
       WHERE cp.turn_id = ? AND t.conversation_id = ? AND cp.state = 'ok' AND cp.after IS NOT NULL`,
      turnId,
      conv.id,
    )
  }
  const relFor = (row: Checkpoint): string => (base === 'root' ? norm : (relTo(row.root, path.resolve(real(conv.cwd), norm)) ?? norm))
  const readFrom = async (row: Checkpoint): Promise<{ buf: Buffer; repo: Repo; rel: string; turnId: string } | RouteOut | null> => {
    const rel = relFor(row)
    if (!rel || rel.split('/').includes('..') || isSecretPath(rel)) return null
    const repo = rowRepo(row)
    const raw = one<{ blob: string }>(c.db, 'SELECT blob FROM cp_raw WHERE commit_id = ? AND path = ?', row.after!, rel)
    const args = raw ? ['cat-file', 'blob', raw.blob] : ['show', `${row.after!}:${rel}`]
    try {
      const out = await c.git.run(args, { cwd: repo.root, env: repoEnv(repo), maxBytes: CAPS.file + 1, cut: true, ok: [0, 128], timeoutMs: 15_000 })
      if (out.code !== 0) return null
      if (out.cut || out.stdout.length > CAPS.file) return { status: 413, body: { error: 'too_big' } }
      return { buf: out.stdout, repo, rel, turnId: row.turn_id }
    } catch {
      return null
    }
  }
  if (cp) {
    const hit = await readFrom(cp)
    if (hit) return hit
  }
  // Fallback: newest ok checkpoint in this conversation whose turn_files recorded this path (not deleted in that turn).
  const latest = one<Checkpoint>(
    c.db,
    `SELECT cp.* FROM checkpoints cp JOIN turns t ON t.id = cp.turn_id JOIN turn_files tf ON tf.turn_id = cp.turn_id
     WHERE t.conversation_id = ? AND (tf.path = ? OR lower(tf.path) = lower(?)) AND tf.status <> 'D'
       AND cp.state = 'ok' AND cp.after IS NOT NULL
     ORDER BY t.rowid DESC LIMIT 1`,
    conv.id,
    norm,
    norm,
  )
  if (latest) return readFrom(latest)
  return null
}

/** A file's version for the editor: its content hash (a touch that changes nothing is no conflict). */
const revOf = (b: Buffer) => createHash('sha1').update(b).digest('hex')

const RAW_MEDIA_MAX = 25 * MiB
const RAW_VIDEO_MAX = 250 * MiB
const RAW_OFFICE_MAX = 50 * MiB // the office preview's own limit (OFFICE_PREVIEW_MAX_BYTES)
const RAW_MEDIA_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const isSecretPath = (x: string): boolean => {
  const norm = x.replace(/\\/g, '/')
  return SECRET.test(norm) || norm.split('/').some((s) => s.toLowerCase() === '.git')
}

/**
 * Read-only file locator: inside the project by default, or anywhere readable on disk when `allowOutside` is set
 * (always blocking secrets and `.git`, and tagging `outside: true` when outside the project root).
 */
async function locateRead(
  c: RouteCtx,
  cwd: string,
  p: string | null,
  opts: { allowOutside: boolean; maxSize: number; allowDir?: boolean; base?: 'root' },
): Promise<{ file: string; outside: boolean; dir: false; fromRoot: boolean } | { file: string; rel: string; outside: boolean; dir: true; fromRoot: boolean } | RouteOut> {
  if (!p) return bad('bad_path')
  if (!opts.allowOutside && (path.isAbsolute(p) || p.split(/[\\/]/).includes('..'))) return bad('bad_path')
  if (isSecretPath(p)) return { status: 403, body: { error: 'secret' } }
  // A network share, before any file call: opening one makes Windows offer the person's sign-in to that host.
  if (/^[\\/]{2}/.test(p) && !within(path.resolve(p), path.resolve(cwd))) return bad('bad_path')
  const repo = await c.git.repoOf(cwd).catch(() => null)
  if (repo && 'skip' in repo && repo.skip === 'home' && !opts.allowOutside) return { status: 403, body: { error: 'home' } }
  const repoRoot = repo && !('skip' in repo) ? repo.root : null
  const realOrNull = (dir: string | null): string | null => {
    if (!dir) return null
    try {
      return fs.realpathSync.native(dir)
    } catch {
      return null
    }
  }
  const topCwd = realOrNull(cwd)
  const topRepoRaw = repoRoot ? realOrNull(repoRoot) : null
  const topRepo = topRepoRaw && topRepoRaw !== topCwd ? topRepoRaw : null
  const rootOnly = opts.base === 'root' && !!topRepo
  const top = topCwd ?? topRepo

  let file: string | null = null
  if (path.isAbsolute(p)) {
    try {
      file = fs.realpathSync.native(p)
    } catch {
      file = null
    }
  } else {
    // Check cwd first (covers worktrees and subprojects inside a parent git repo), then repo root; base='root' uses repo root only.
    const bases = rootOnly ? [repoRoot!] : topRepo ? [cwd, repoRoot!] : [cwd]
    for (const b of bases) {
      try {
        file = fs.realpathSync.native(path.join(b, p))
        break
      } catch {
        // try next base
      }
    }
  }
  if (!file) return { status: 404, body: { error: 'missing' } }
  const insideCwd = !!topCwd && within(file, topCwd)
  const insideRepo = !!topRepo && within(file, topRepo)
  const inside = rootOnly ? insideRepo : insideCwd || insideRepo
  const activeTop = rootOnly ? topRepo : insideCwd ? topCwd : insideRepo ? topRepo : top
  if (!inside && !opts.allowOutside) return bad('bad_path')
  if (isSecretPath(inside && activeTop ? (relTo(activeTop, file) ?? file) : file)) return { status: 403, body: { error: 'secret' } }
  const st = fs.statSync(file)
  if (st.isDirectory()) {
    if (!opts.allowDir) return { status: 404, body: { error: 'missing' } }
    const rel = inside && activeTop ? (relTo(activeTop, file) ?? '') : file
    return { file, rel, outside: !inside, dir: true, fromRoot: rootOnly }
  }
  if (!st.isFile()) return { status: 404, body: { error: 'missing' } }
  if (st.size > opts.maxSize) return { status: 413, body: { error: 'too_big' } }
  return { file, outside: !inside, dir: false, fromRoot: rootOnly }
}

/**
 * A project file the editor saves: relative to the checkpoint root (what the diff lists: the repo
 * root around cwd, or cwd itself), resolved on disk, inside that root, an existing file up to CAPS.file, never a secret.
 */
async function locate(c: RouteCtx, cwd: string, p: string | null, base?: 'root'): Promise<{ file: string } | RouteOut> {
  const f = await locateRead(c, cwd, p, { allowOutside: false, maxSize: CAPS.file, base })
  if ('status' in f) return f
  if (f.dir) return { status: 404, body: { error: 'missing' } }
  return { file: f.file }
}
