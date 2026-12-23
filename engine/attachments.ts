// Attachments: files stay on disk under <dataDir>/attachments/<conversation>/<id>/<name> and the agent reads them by path
// with its own tools (ADR-041). Uploads stream in with a byte count and a hash; a partial file never survives.
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import type http from 'node:http'
import path from 'node:path'
import type { Clock } from './clock.js'
import { type Db, tx } from './db.js'
import { type Attachment, type AttachmentView, attachLimit, isImageFile } from './model.js'
import { attachmentView, getConv, insert, many, one, run } from './rows.js'
import { HEADERS, json } from './server.js'

export const SAFE_ID = /^[\w-]{1,64}$/
const UNSENT_TTL = 7 * 86_400_000

/** <dataDir>/attachments, next to the db file; null for an in-memory db. */
export function attachRoot(db: Db): string | null {
  const f = db.location()
  return f ? path.join(path.dirname(f), 'attachments') : null
}
export const attachDir = (db: Db, conversationId: string): string | undefined => {
  const root = attachRoot(db)
  return root && SAFE_ID.test(conversationId) ? path.join(root, conversationId) : undefined
}

/** A file name safe on every OS, or null when there is nothing sane to keep. */
export function safeName(raw: string): string | null {
  if (!raw || raw.length > 200 || raw.includes('..')) return null
  const s = raw.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '').replace(/^[.\s]+/, '').trim()
  if (!s) return null
  if (s.length <= 120) return s
  const ext = path.extname(s).slice(0, 16)
  return s.slice(0, 120 - ext.length) + ext
}

const MIME: Record<string, string> = { txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', html: 'text/html', xml: 'application/xml', zip: 'application/zip', mp3: 'audio/mpeg', wav: 'audio/wav',
  mp4: 'video/mp4', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }
export const mimeOf = (name: string): string => MIME[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream'

/** POST /api/attachments?conversation=<id>&name=<name>[&draft=1], body = the file (application/octet-stream). */
export async function upload(db: Db, clock: Pick<Clock, 'now'>, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  // Refusals never read the body: the connection closes after the answer.
  const fail = (status: number, error: string) => json(req, res, status, { error }, { Connection: 'close' })
  if (!/^application\/octet-stream\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) return fail(415, 'unsupported_media_type')
  const lenHeader = req.headers['content-length']
  if (lenHeader === undefined) return fail(411, 'length_required')
  const len = Number(lenHeader)
  if (!Number.isSafeInteger(len) || len < 0) return fail(400, 'bad_length')
  const convId = url.searchParams.get('conversation') ?? ''
  const exists = !!getConv(db, convId)
  // A draft may upload before its conversation exists, only under an id no conversation has yet.
  if (!SAFE_ID.test(convId) || (!exists && url.searchParams.get('draft') !== '1')) return fail(404, 'not_found')
  const name = safeName(url.searchParams.get('name') ?? '')
  const root = attachRoot(db)
  if (!name) return fail(400, 'bad_name')
  if (len > attachLimit(name)) return fail(413, isImageFile(name) ? 'image_too_large' : 'too_large') // before any byte is read
  if (!root) return fail(503, 'no_storage')
  const id = randomUUID()
  const dir = path.join(root, convId, id)
  const file = path.join(dir, name)
  fs.mkdirSync(dir, { recursive: true })
  const out = fs.createWriteStream(file, { flags: 'wx' })
  // A disk error (full, locked, too many files) can fire while we wait on the request: keep it, never let it crash the engine.
  const disk: { err: NodeJS.ErrnoException | null } = { err: null }
  out.on('error', (e) => (disk.err = e))
  const closed = () => (out.closed ? Promise.resolve() : once(out, 'close').then(() => {}, () => {}))
  const hash = createHash('sha256')
  let size = 0
  try {
    for await (const c of req as AsyncIterable<Buffer>) {
      if (disk.err) throw disk.err
      if ((size += c.length) > len) throw new Error('overflow')
      hash.update(c)
      if (!out.write(c)) await once(out, 'drain')
    }
    if (size !== len) throw new Error('short')
    out.end()
    await closed()
    if (disk.err) throw disk.err
  } catch {
    out.destroy()
    await closed()
    fs.rmSync(dir, { recursive: true, force: true })
    if (res.headersSent) return void res.destroy()
    return disk.err ? (disk.err.code === 'ENOSPC' ? fail(507, 'disk_full') : fail(500, 'write_failed')) : fail(400, 'aborted')
  }
  const row: Attachment = { id, conversation_id: convId, message_id: null, name, mime: mimeOf(name), size, sha256: hash.digest('hex'),
    path: file, created_at: clock.now(), attention_id: null }
  tx(db, () => insert(db, 'attachments', row))
  json(req, res, 200, attachmentView(row))
}

/** GET /api/attachments/:id — always a download, never rendered by the page. */
export function download(db: Db, req: http.IncomingMessage, res: http.ServerResponse, id: string): void {
  const a = one<Attachment>(db, 'SELECT * FROM attachments WHERE id = ?', id)
  if (!a) return json(req, res, 404, { error: 'not_found' })
  let st: fs.Stats
  try {
    st = fs.statSync(a.path)
  } catch {
    return json(req, res, 404, { error: 'missing' })
  }
  res.writeHead(200, { ...HEADERS, 'Content-Security-Policy': 'sandbox', 'Content-Type': 'application/octet-stream',
    'Content-Length': st.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}` })
  if (req.method === 'HEAD') return void res.end()
  fs.createReadStream(a.path).on('error', () => res.destroy()).pipe(res)
}

/** A fork's copy of a sent file: its own folder under the new conversation, so either side can be deleted alone.
 *  Sync copy first, then the caller inserts the returned row; null when the new conversation has no attachment folder.
 *  A source file already gone gives a row flagged missing later. ponytail: a tx that rolls back leaves the copied file. */
export function copyAttachmentFile(db: Db, a: Attachment, conversationId: string, messageId: string): Attachment | null {
  const dir = attachDir(db, conversationId)
  if (!dir) return null
  const id = randomUUID()
  const file = path.join(dir, id, a.name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fs.copyFileSync(a.path, file, fs.constants.COPYFILE_EXCL)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  return { ...a, id, conversation_id: conversationId, message_id: messageId, path: file, attention_id: null }
}

/** Sent attachments of a conversation, newest first, each flagged when its file is gone. */
export const sentAttachments = (db: Db, conversationId: string): AttachmentView[] =>
  many<Attachment>(db, `SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id WHERE a.conversation_id = ?
    AND m.deleted_batch IS NULL ORDER BY a.created_at DESC, a.rowid DESC`, conversationId).map((a) => attachmentView(a, !fs.existsSync(a.path)))

/** Boot: uploads never sent within 7 days go (rows and files), drafts included; files sent with an answer stay. Call inside a tx. */
export function sweepUnsent(db: Db, now: number): number {
  const old = many<Attachment>(db, 'SELECT * FROM attachments WHERE message_id IS NULL AND attention_id IS NULL AND created_at < ?',
    now - UNSENT_TTL)
  for (const a of old) {
    fs.rmSync(path.dirname(a.path), { recursive: true, force: true })
    run(db, 'DELETE FROM attachments WHERE id = ?', a.id)
  }
  return old.length
}

