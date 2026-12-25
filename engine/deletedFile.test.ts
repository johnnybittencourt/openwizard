import assert from 'node:assert/strict'
import fs from 'node:fs'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { RouteCtx } from './api.js'
import { createCheckpoints } from './checkpoint.js'
import { systemClock } from './clock.js'
import { openDb, tx } from './db.js'
import { diffRoutes } from './diff.js'
import { createGit } from './gitexec.js'
import { gitRaw, testEnv } from './gitkit.js'
import { DEFAULT_SETTINGS, type FileView } from './model.js'
import { findCli } from './procs.js'
import { ADAPTERS } from './providers/index.js'
import { conversationSnapshot, facts, type StoreCtx } from './store.js'

function setup() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ow-del-')))
  const dataDir = path.join(root, 'data')
  const chatsDir = path.join(root, 'chats')
  const worktreesDir = path.join(root, 'wt')
  const repoDir = path.join(root, 'repo')
  for (const d of [dataDir, chatsDir, worktreesDir, repoDir]) fs.mkdirSync(d, { recursive: true })
  const db = openDb(path.join(dataDir, 'engine.db'))
  const git = createGit({ bin: findCli('git'), dataDir, chatsDir, worktreesDir, home: os.homedir(), env: testEnv() })
  const ctx: StoreCtx = {
    db,
    clock: systemClock,
    env: testEnv(),
    chatsDir,
    dataDir,
    settings: () => ({ ...DEFAULT_SETTINGS }),
    caps: (p) => ADAPTERS[p]?.caps,
    bin: () => undefined,
    closing: () => false,
  }
  const f = facts(ctx)
  const cp = createCheckpoints({ db, facts: f, clock: systemClock, git })
  const now = Date.now()
  tx(db, () => {
    db.prepare(`INSERT INTO agents (id, name, provider, level, created_at) VALUES ('a1', 'Agente', 'claude', 'full', ?)`).run(now)
    db.prepare(`INSERT INTO conversations (id, title, agent_id, cwd, created_at) VALUES ('c1', 'Teste', 'a1', ?, ?)`).run(repoDir, now)
    db.prepare(`INSERT INTO messages (id, conversation_id, author, kind, text, status, created_at) VALUES ('m1', 'c1', 'person', 'text', 'faça', 'done', ?)`).run(now)
    db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, turn_id, created_at, updated_at)
      VALUES ('d1', 'm1', 'c1', 'a1', 'c1:a1', 'person', 'd1', 'done', 't1', ?, ?)`).run(now, now + 100)
    db.prepare(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at)
      VALUES ('s1', 'c1', 'a1', 'claude', '', '', ?)`).run(now)
    db.prepare(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, acted, acted_outward, created_at, ended_at)
      VALUES ('t1', 'd1', 'c1:a1', 'a1', 'c1', 's1', 'claude', 'message', 'full', 'completed', 1, 1, ?, ?)`).run(now, now + 100)
    db.prepare(`INSERT INTO messages (id, conversation_id, author, agent_id, turn_id, kind, text, status, created_at)
      VALUES ('m2', 'c1', 'agent', 'a1', 't1', 'text', 'pronto', 'done', ?)`).run(now + 100)
  })
  const cleanup = async () => {
    git.killAll()
    await git.drain()
    db.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  return { db, ctx, git, cp, repoDir, now, cleanup }
}

const dummyReq = { headers: {} } as unknown as http.IncomingMessage

test('temp deleted files are omitted, later-deleted checkpoint files are marked deleted, readable read-only, and restorable', async (t) => {
  const env = setup()
  t.after(() => env.cleanup())
  const avail = await env.git.available()
  if (!avail.ok) return t.skip('git not available')

  const { db, ctx, git, cp, repoDir, now } = env
  fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n', 'utf8')

  await cp.beforeTurn('t1')

  // 1) Temp helper created and deleted inside the same turn (not on disk at turn end -> absent from checkpoint)
  const tmpFile = path.join(repoDir, 'tmp_helper.py')
  fs.writeFileSync(tmpFile, 'print("tmp")\n', 'utf8')
  fs.unlinkSync(tmpFile)

  // 2) Real file created in the turn (present on disk at turn end -> captured in checkpoint)
  const keptFile = path.join(repoDir, 'report.md')
  const keptContent = '# Relatório\n\nConteúdo final.\n'
  fs.writeFileSync(keptFile, keptContent, 'utf8')

  // Record both tool calls in the turn
  tx(db, () => {
    db.prepare(`INSERT INTO tool_calls (id, turn_id, kind, name, verb, target, state, text_at, started_at, ended_at)
      VALUES ('tc1', 't1', 'file_change', 'Write', 'create', 'tmp_helper.py', 'ok', 0, ?, ?)`).run(now + 10, now + 20)
    db.prepare(`INSERT INTO tool_calls (id, turn_id, kind, name, verb, target, state, text_at, started_at, ended_at)
      VALUES ('tc2', 't1', 'file_change', 'Write', 'create', 'report.md', 'ok', 0, ?, ?)`).run(now + 30, now + 40)
  })

  await cp.afterTurn('t1')
  await git.drain()

  // Before deleting report.md: tmp_helper.py is dropped; report.md is present and not deleted
  const snap1 = conversationSnapshot(ctx, 'c1')
  assert.ok(snap1)
  const sum1 = snap1.turns.find((x) => x.id === 't1')
  assert.ok(sum1)
  assert.deepEqual(sum1.changedFiles, ['report.md'])
  assert.equal(sum1.deletedFiles, undefined)
  assert.equal(sum1.logged, undefined)

  // Now delete report.md AFTER the turn ended
  fs.unlinkSync(keptFile)

  const snap2 = conversationSnapshot(ctx, 'c1')
  assert.ok(snap2)
  const sum2 = snap2.turns.find((x) => x.id === 't1')
  assert.ok(sum2)
  assert.deepEqual(sum2.changedFiles, ['report.md'])
  assert.deepEqual(sum2.deletedFiles, ['report.md'])

  const routeCtx = { db, git, now: () => Date.now() } as unknown as RouteCtx
  const getFile = diffRoutes.find((r) => r.method === 'GET' && r.path.test('/api/conversations/c1/file'))!
  const restoreFile = diffRoutes.find((r) => r.method === 'POST' && r.path.test('/api/conversations/c1/file/restore'))!

  // GET /file falls back to the checkpoint blob: 200, readOnly, deleted: true, exact last-known text
  const url = new URL('http://localhost/api/conversations/c1/file?path=report.md&turn=t1')
  const res = await getFile.run(routeCtx, dummyReq, url, getFile.path.exec(url.pathname)!)
  assert.equal(res.status, 200)
  const body = res.body as FileView
  assert.equal(body.deleted, true)
  assert.equal(body.readOnly, true)
  assert.equal(body.fromTurnId, 't1')
  assert.equal(body.text, keptContent)

  // GET /file for the temp file that was never in the checkpoint returns 404
  const urlTmp = new URL('http://localhost/api/conversations/c1/file?path=tmp_helper.py&turn=t1')
  const resTmp = await getFile.run(routeCtx, dummyReq, urlTmp, getFile.path.exec(urlTmp.pathname)!)
  assert.equal(resTmp.status, 404)

  // POST /file/restore writes the exact bytes back to disk
  const restoreUrl = new URL('http://localhost/api/conversations/c1/file/restore')
  const resRestore = await restoreFile.run(routeCtx, dummyReq, restoreUrl, restoreFile.path.exec(restoreUrl.pathname)!, {
    path: 'report.md',
    turnId: 't1',
  })
  assert.equal(resRestore.status, 200)
  assert.equal(fs.readFileSync(keptFile, 'utf8'), keptContent)

  // After restore: deletedFiles is cleared and GET /file returns normal (non-deleted) file
  const snap3 = conversationSnapshot(ctx, 'c1')
  const sum3 = snap3?.turns.find((x) => x.id === 't1')
  assert.deepEqual(sum3?.changedFiles, ['report.md'])
  assert.equal(sum3?.deletedFiles, undefined)

  const resAfter = await getFile.run(routeCtx, dummyReq, url, getFile.path.exec(url.pathname)!)
  assert.equal(resAfter.status, 200)
  const bodyAfter = resAfter.body as FileView
  assert.equal(bodyAfter.deleted, undefined)
  assert.equal(bodyAfter.text, keptContent)
})

test('restore never writes through a folder that became a link to outside the project', async (t) => {
  const env = setup()
  t.after(() => env.cleanup())
  if (!(await env.git.available()).ok) return t.skip('git not available')
  const { db, git, cp, repoDir } = env
  await cp.beforeTurn('t1')
  fs.mkdirSync(path.join(repoDir, 'sub'))
  fs.writeFileSync(path.join(repoDir, 'sub', 'file.txt'), 'x')
  await cp.afterTurn('t1')
  await git.drain()
  const outside = path.join(path.dirname(repoDir), 'outside')
  fs.mkdirSync(outside)
  fs.rmSync(path.join(repoDir, 'sub'), { recursive: true })
  const restore = diffRoutes.find((r) => r.method === 'POST' && r.path.test('/api/conversations/c1/file/restore'))!
  const url = new URL('http://localhost/api/conversations/c1/file/restore')
  const go = () => restore.run({ db, git, now: () => Date.now() } as unknown as RouteCtx, dummyReq, url, restore.path.exec(url.pathname)!, { path: 'sub/file.txt', turnId: 't1' })
  fs.symlinkSync(outside, path.join(repoDir, 'sub'), 'junction')
  assert.deepEqual(await go(), { status: 400, body: { error: 'bad_path' } })
  assert.deepEqual(fs.readdirSync(outside), [])
  fs.unlinkSync(path.join(repoDir, 'sub'))
  assert.equal((await go()).status, 200, 'the folder gone: created again')
  assert.equal(fs.readFileSync(path.join(repoDir, 'sub', 'file.txt'), 'utf8'), 'x')
})

test('a file deleted in a project inside a bigger repository is shown and restored by its repository path; a file written again is never overwritten', async (t) => {
  const env = setup()
  t.after(() => env.cleanup())
  if (!(await env.git.available()).ok) return t.skip('git not available')
  const { db, git, cp, repoDir } = env
  assert.equal(gitRaw(repoDir, ['init', '-q']).code, 0)
  const sub = path.join(repoDir, 'sub'), file = path.join(sub, 'x.txt')
  fs.mkdirSync(sub)
  db.prepare('UPDATE conversations SET cwd = ?').run(sub)
  await cp.beforeTurn('t1')
  fs.writeFileSync(file, 'old\n')
  await cp.afterTurn('t1')
  await git.drain()
  fs.rmSync(file)
  const c = { db, git, now: () => Date.now() } as unknown as RouteCtx
  const go = (method: string, p: string, body?: unknown) => {
    const url = new URL(`http://localhost/api/conversations/c1/${p}`)
    const r = diffRoutes.find((x) => x.method === method && x.path.test(url.pathname))!
    return r.run(c, dummyReq, url, r.path.exec(url.pathname)!, body)
  }
  const seen = (await go('GET', 'file?path=sub/x.txt&base=root')).body as FileView
  assert.deepEqual([seen.deleted, seen.text], [true, 'old\n'])
  fs.writeFileSync(file, 'written again\n')
  assert.deepEqual(await go('POST', 'file/restore', { path: 'sub/x.txt', base: 'root' }), { status: 409, body: { error: 'exists' } })
  assert.equal(fs.readFileSync(file, 'utf8'), 'written again\n')
  fs.rmSync(file)
  assert.equal((await go('POST', 'file/restore', { path: 'sub/x.txt', base: 'root' })).status, 200)
  assert.equal(fs.readFileSync(file, 'utf8'), 'old\n')
})

test('turn summary sets logged only when an ok log_entry tool ran', async (t) => {
  const env = setup()
  t.after(() => env.cleanup())
  const { db, ctx, now } = env

  const before = conversationSnapshot(ctx, 'c1')?.turns.find((x) => x.id === 't1')
  assert.equal(before?.logged, undefined)

  tx(db, () => {
    db.prepare(`INSERT INTO tool_calls (id, turn_id, kind, name, verb, target, state, text_at, started_at, ended_at)
      VALUES ('tc-log', 't1', 'mcp', 'mcp__openwizard__log_entry', 'other', NULL, 'ok', 0, ?, ?)`).run(now + 50, now + 60)
  })

  const after = conversationSnapshot(ctx, 'c1')?.turns.find((x) => x.id === 't1')
  assert.equal(after?.logged, true)
})

test('the editor never rewrites a file that is not UTF-8, keeps a BOM, and no path opens a network share', async (t) => {
  const env = setup()
  t.after(() => env.cleanup())
  const { db, git, repoDir } = env
  const routeCtx = { db, git, now: () => Date.now() } as unknown as RouteCtx
  const route = (method: string) => diffRoutes.find((r) => r.method === method && r.path.test('/api/conversations/c1/file'))!
  const url = (p: string, q = '') => new URL(`http://localhost/api/conversations/c1/file?path=${encodeURIComponent(p)}${q}`)
  const read = (p: string, q = '') => route('GET').run(routeCtx, dummyReq, url(p, q), route('GET').path.exec('/api/conversations/c1/file')!)
  const save = (body: unknown) => route('POST').run(routeCtx, dummyReq, url(''), route('POST').path.exec('/api/conversations/c1/file')!, body)

  const latin = Buffer.from('* Relat\u00f3rio de cobran\u00e7a\n', 'latin1')
  fs.writeFileSync(path.join(repoDir, 'antigo.prg'), latin)
  const old = (await read('antigo.prg')).body as FileView
  assert.deepEqual([old.text, old.encoding, old.readOnly], ['* Relatório de cobrança\n', 'other', true])
  for (const force of [false, true]) assert.deepEqual((await save({ path: 'antigo.prg', text: 'x', rev: old.rev, force })).body, { error: 'not_utf8' })
  assert.deepEqual(fs.readFileSync(path.join(repoDir, 'antigo.prg')), latin)

  fs.writeFileSync(path.join(repoDir, 'bom.txt'), '\ufeffolá')
  const bom = (await read('bom.txt')).body as FileView
  assert.equal(bom.text, 'olá')
  const saved = (await save({ path: 'bom.txt', text: 'olá!', rev: bom.rev })).body as { rev: string }
  assert.equal(fs.readFileSync(path.join(repoDir, 'bom.txt'), 'utf8'), '\ufeffolá!')
  assert.equal(((await read('bom.txt')).body as FileView).rev, saved.rev)

  for (const p of ['//localhost/C$/x.txt', '\\\\localhost\\C$\\x.txt', '/\\localhost/C$/x.txt']) assert.deepEqual((await read(p, '&outside=1')).body, { error: 'bad_path' }, p)
})
