import assert from 'node:assert/strict'
import fs from 'node:fs'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import type { RouteCtx } from '../engine/api.js'
import { diffRoutes } from '../engine/diff.js'
import type { FileView } from '../shared/views.js'

const getFileRoute = diffRoutes.find((r) => r.method === 'GET' && r.path.test('/api/conversations/c1/file'))!
const getRawRoute = diffRoutes.find((r) => r.method === 'GET' && r.path.test('/api/conversations/c1/file/raw'))!
const postFileRoute = diffRoutes.find((r) => r.method === 'POST' && r.path.test('/api/conversations/c1/file'))!

describe('conversation file routes (inside, outside read-only, dir, media/pdf raw)', () => {
  let tmp = ''
  let projectDir = ''
  let outsideDir = ''
  let db: DatabaseSync
  let ctx: RouteCtx
  const fakeReq = {} as http.IncomingMessage

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-file-routes-'))
    projectDir = path.join(tmp, 'proj')
    outsideDir = path.join(tmp, 'outside')
    fs.mkdirSync(path.join(projectDir, 'sub'), { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })

    fs.writeFileSync(path.join(projectDir, 'hello.md'), '# Hello\n\nWorld\n', 'utf8')
    fs.writeFileSync(path.join(projectDir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    fs.writeFileSync(path.join(outsideDir, 'notes.txt'), 'outside notes\n', 'utf8')
    fs.writeFileSync(path.join(outsideDir, 'doc.pdf'), Buffer.from('%PDF-1.4\n%%EOF\n'))
    fs.writeFileSync(path.join(outsideDir, '.env'), 'SECRET=123\n', 'utf8')

    db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, cwd TEXT NOT NULL)')
    db.prepare('INSERT INTO conversations (id, cwd) VALUES (?, ?)').run('c1', projectDir)

    ctx = {
      db,
      now: () => Date.now(),
      git: {
        repoOf: async () => null,
      },
    } as unknown as RouteCtx
  })

  after(() => {
    db.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('reads an inside-project text file as editable', async () => {
    const url = new URL('http://localhost/api/conversations/c1/file?path=hello.md')
    const m = getFileRoute.path.exec(url.pathname)!
    const out = await getFileRoute.run(ctx, fakeReq, url, m)
    assert.equal(out.status, 200)
    const body = out.body as FileView
    assert.equal(body.text, '# Hello\n\nWorld\n')
    assert.equal(body.outside, undefined)
    assert.equal(body.readOnly, undefined)
  })

  it('reads an outside-project text file as read-only', async () => {
    const abs = path.join(outsideDir, 'notes.txt')
    const url = new URL(`http://localhost/api/conversations/c1/file?path=${encodeURIComponent(abs)}&outside=1`)
    const m = getFileRoute.path.exec(url.pathname)!
    const out = await getFileRoute.run(ctx, fakeReq, url, m)
    assert.equal(out.status, 200)
    const body = out.body as FileView
    assert.equal(body.text, 'outside notes\n')
    assert.equal(body.outside, true)
    assert.equal(body.readOnly, true)
  })

  it('blocks saving to an outside-project file', async () => {
    const abs = path.join(outsideDir, 'notes.txt')
    const url = new URL('http://localhost/api/conversations/c1/file')
    const m = postFileRoute.path.exec(url.pathname)!
    const out = await postFileRoute.run(ctx, fakeReq, url, m, { path: abs, text: 'hacked', rev: 'x', force: true })
    assert.equal(out.status, 400)
  })

  it('blocks secrets even outside the project', async () => {
    const abs = path.join(outsideDir, '.env')
    const url = new URL(`http://localhost/api/conversations/c1/file?path=${encodeURIComponent(abs)}&outside=1`)
    const m = getFileRoute.path.exec(url.pathname)!
    const out = await getFileRoute.run(ctx, fakeReq, url, m)
    assert.equal(out.status, 403)
  })

  it('returns kind: dir with HTTP 200 when path is a folder', async () => {
    const url = new URL('http://localhost/api/conversations/c1/file?path=sub')
    const m = getFileRoute.path.exec(url.pathname)!
    const out = await getFileRoute.run(ctx, fakeReq, url, m)
    assert.equal(out.status, 200)
    const body = out.body as FileView
    assert.equal(body.kind, 'dir')
    assert.equal(body.path, 'sub')
  })

  it('serves raw image inside project and raw PDF outside project', async () => {
    const imgUrl = new URL('http://localhost/api/conversations/c1/file/raw?path=pic.png')
    const imgOut = await getRawRoute.run(ctx, fakeReq, imgUrl, getRawRoute.path.exec(imgUrl.pathname)!)
    assert.equal(imgOut.status, 200)
    assert.equal(imgOut.headers?.['Content-Type'], 'image/png')
    assert.ok(Buffer.isBuffer(imgOut.raw))
    assert.equal(imgOut.raw.length, 8)

    const pdfAbs = path.join(outsideDir, 'doc.pdf')
    const pdfUrl = new URL(`http://localhost/api/conversations/c1/file/raw?path=${encodeURIComponent(pdfAbs)}&outside=1`)
    const pdfOut = await getRawRoute.run(ctx, fakeReq, pdfUrl, getRawRoute.path.exec(pdfUrl.pathname)!)
    assert.equal(pdfOut.status, 200)
    assert.equal(pdfOut.headers?.['Content-Type'], 'application/pdf')
    assert.ok(Buffer.isBuffer(pdfOut.raw))
    assert.ok(pdfOut.raw.toString('utf8').startsWith('%PDF-1.4'))
  })

  it('rejects non-media extensions on /file/raw with 415', async () => {
    const url = new URL('http://localhost/api/conversations/c1/file/raw?path=hello.md')
    const out = await getRawRoute.run(ctx, fakeReq, url, getRawRoute.path.exec(url.pathname)!)
    assert.equal(out.status, 415)
  })
})
