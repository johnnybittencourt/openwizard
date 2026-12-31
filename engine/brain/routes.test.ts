import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { cardShortId, type BrainTask } from '../../shared/kanban.js'
import { HttpError, readJson, type ApiEngine, type RouteCtx } from '../api.js'
import { openDb } from '../db.js'
import type { ProjectView } from '../model.js'
import { brainRoutes, closeVaults, localDay } from './routes.js'

function makeHarness(projects: ProjectView[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-brain-routes-'))
  const data = path.join(root, 'data')
  const chats = path.join(root, 'chats')
  fs.mkdirSync(data, { recursive: true })
  fs.mkdirSync(chats, { recursive: true })
  const db = openDb(':memory:')
  for (const p of projects) db.prepare('INSERT INTO projects (id, name, folder, created_at, archived_at) VALUES (?, ?, ?, 1, ?)').run(p.id, p.name, p.folder, p.archived ? 2 : null)
  const ctx: RouteCtx = {
    db,
    engine: { db, state: () => assert.fail('a scope check never builds the whole state') } as unknown as ApiEngine,
    now: () => 1_700_000_000_000,
    git: null as never,
    cp: null as never,
    rewinder: null as never,
    actions: null as never,
    bins: { gh: null },
    dirs: { data, chats, worktrees: path.join(root, 'worktrees') },
  }

  const call = async (method: 'GET' | 'POST', p: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    const url = new URL(`http://127.0.0.1${p}`)
    const r = brainRoutes.find((x) => x.method === method && x.path.test(url.pathname))
    assert.ok(r, `no route for ${method} ${p}`)
    const req = Object.assign(
      Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
      { headers: body === undefined ? {} : { 'content-type': 'application/json' } },
    ) as never
    try {
      const parsed = method === 'POST' ? await readJson(req, r.maxBody) : undefined
      const out = await r.run(ctx, req, url, r.path.exec(url.pathname)!, parsed)
      return { status: out.status, body: out.body }
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code } }
      throw e
    }
  }

  return {
    root,
    data,
    chats,
    get: (p: string) => call('GET', p),
    post: (p: string, body: unknown) => call('POST', p, body),
    close() {
      closeVaults(data)
      db.close()
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}

test('GET /api/brain/tasks returns cards from multiple scopes with metadata and skips unreadable vaults', async () => {
  const projects: ProjectView[] = [
    { id: 'proj-alpha', name: 'Projeto Alpha', folder: '/tmp/alpha', archived: false },
    { id: 'proj-broken', name: 'Projeto Quebrado', folder: '/tmp/broken', archived: false },
    { id: 'proj-old', name: 'Projeto Antigo', folder: '/tmp/old', archived: true },
  ]
  const h = makeHarness(projects)
  try {
    // Block the 'proj-broken' vault path with a regular file so openVault fails on it.
    const brainRoot = path.join(path.dirname(h.chats), 'brain')
    fs.mkdirSync(brainRoot, { recursive: true })
    fs.writeFileSync(path.join(brainRoot, 'proj-broken'), 'not a directory')

    const r1 = await h.post('/api/brain/card', {
      scope: 'proj-alpha',
      title: 'Subir build de staging',
      status: 'doing',
      assignee: 'Ana',
      thread: 'conv-1',
      done: 'Staging responde 200',
    })
    assert.equal(r1.status, 200)
    const p1 = (r1.body as { path: string }).path

    const r2 = await h.post('/api/brain/card', {
      scope: 'geral',
      title: 'Revisar notas da semana',
      status: 'backlog',
    })
    assert.equal(r2.status, 200)
    const p2 = (r2.body as { path: string }).path

    assert.equal((await h.post('/api/brain/card', { scope: 'proj-old', title: 'De um projeto arquivado' })).status, 200)
    assert.equal((await h.get('/api/brain/notes?scope=nope')).status, 404)

    const got = await h.get('/api/brain/tasks')
    assert.equal(got.status, 200)
    const tasks = (got.body as { tasks: BrainTask[] }).tasks
    assert.equal(tasks.length, 2)

    const alphaTask = tasks.find((t) => t.scope === 'proj-alpha')
    assert.ok(alphaTask, 'expected card from proj-alpha')
    assert.equal(alphaTask.projectName, 'Projeto Alpha')
    assert.equal(alphaTask.path, p1)
    assert.equal(alphaTask.id, cardShortId(p1))
    assert.equal(alphaTask.title, 'Subir build de staging')
    assert.equal(alphaTask.status, 'doing')
    assert.equal(alphaTask.assignee, 'Ana')
    assert.equal(alphaTask.threadId, 'conv-1')
    assert.equal(alphaTask.done, 'Staging responde 200')
    assert.equal(typeof alphaTask.createdAt, 'number')
    assert.equal(typeof alphaTask.mtime, 'number')

    const geralTask = tasks.find((t) => t.scope === 'geral')
    assert.ok(geralTask, 'expected card from geral')
    assert.equal(geralTask.projectName, null)
    assert.equal(geralTask.path, p2)
    assert.equal(geralTask.id, cardShortId(p2))
    assert.equal(geralTask.title, 'Revisar notas da semana')
    assert.equal(geralTask.status, 'backlog')
    assert.equal(geralTask.assignee, '')
    assert.equal(geralTask.threadId, '')
    assert.equal(geralTask.done, '')
  } finally {
    h.close()
  }
})

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]).toString('base64')

test('proposals: an agent proposes, nothing is written until approved (with the person\'s edit on top) or rejected; listed across vaults', async () => {
  const h = makeHarness([{ id: 'p1', name: 'Um', folder: '/tmp/p1', archived: false }])
  try {
    const bad = await h.post('/api/brain/propose', { scope: 'p1', path: 'Ideia.md', text: 'x' })
    assert.equal(bad.status, 400, 'an agent is required')
    const r = await h.post('/api/brain/propose', { scope: 'p1', path: 'decisoes/Cache.md', text: '# Cache\nRedis.\n', agentId: 'dev', conversationId: 'c1', summary: '  why redis  ' })
    assert.equal(r.status, 200)
    const p = r.body as { id: number; status: string; summary: string; conversationId: string }
    assert.deepEqual([p.status, p.summary, p.conversationId], ['pending', 'why redis', 'c1'])
    assert.equal((await h.get('/api/brain/note?scope=p1&path=decisoes/Cache.md')).status, 404, 'not written before approval')
    await h.post('/api/brain/propose', { scope: 'geral', path: 'Outra.md', text: 'outra', agentId: 'dev' })
    const all = (await h.get('/api/brain/proposals?all=1')).body as { proposals: { scope: string; projectName: string | null }[] }
    assert.deepEqual(all.proposals.map((x) => [x.scope, x.projectName]).sort(), [['geral', null], ['p1', 'Um']])

    const ok = await h.post('/api/brain/proposal/approve', { scope: 'p1', id: p.id, text: '# Cache\nRedis, editado.\n' })
    assert.equal(ok.status, 200)
    assert.equal((ok.body as { proposal: { status: string } }).proposal.status, 'approved')
    assert.equal(((await h.get('/api/brain/note?scope=p1&path=decisoes/Cache.md')).body as { content: string }).content, '# Cache\nRedis, editado.\n')
    const revs = ((await h.get('/api/brain/revisions?scope=p1&path=decisoes/Cache.md')).body as { revisions: { author: { kind: string; proposalId?: number } }[] }).revisions
    assert.deepEqual(revs.map((x) => x.author.kind), ['user', 'agent'], 'the agent\'s text stays in the history under the person\'s edit')
    assert.equal(revs[1]!.author.proposalId, p.id)
    assert.equal((await h.post('/api/brain/proposal/approve', { scope: 'p1', id: p.id })).status, 409, 'decided once')

    const g = (await h.get('/api/brain/proposals?scope=geral&status=pending')).body as { proposals: { id: number }[] }
    const rej = await h.post('/api/brain/proposal/reject', { scope: 'geral', id: g.proposals[0]!.id, reason: 'não' })
    assert.equal((rej.body as { proposal: { status: string; reason: string } }).proposal.reason, 'não')
    assert.equal((await h.get('/api/brain/note?scope=geral&path=Outra.md')).status, 404)
    assert.equal(((await h.get('/api/brain/proposals?all=1')).body as { proposals: unknown[] }).proposals.length, 0)
    assert.equal((await h.post('/api/brain/proposal/approve', { scope: 'p1', id: 'x' })).status, 400)
  } finally {
    h.close()
  }
})

test('attachments: images by their bytes only, safe names, read back, deleted; cards keep only image paths', async () => {
  const h = makeHarness([])
  try {
    const up = await h.post('/api/brain/attachment', { scope: 'geral', name: 'Tela de Login!.png', base64: PNG })
    assert.equal(up.status, 200)
    const p = (up.body as { path: string }).path
    assert.match(p, /^attachments\/[a-z0-9]+-[0-9a-f]{8}-Tela-de-Login-\.png$/)
    const got = (await h.get(`/api/brain/attachment?scope=geral&path=${encodeURIComponent(p)}`)).body as { base64: string; mime: string }
    assert.deepEqual(got, { base64: PNG, mime: 'image/png' })
    assert.equal((await h.post('/api/brain/attachment', { scope: 'geral', name: 'x.jpg', base64: PNG })).status, 415, 'name says jpg, bytes say png')
    assert.equal((await h.post('/api/brain/attachment', { scope: 'geral', name: 'x.svg', base64: Buffer.from('<svg/>').toString('base64') })).status, 415)
    assert.equal((await h.post('/api/brain/attachment', { scope: 'geral', name: 'x.png', base64: 'não base64' })).status, 400)
    assert.equal((await h.get('/api/brain/attachment?scope=geral&path=attachments/../x.png')).status, 400)
    assert.equal((await h.get('/api/brain/attachment?scope=geral&path=attachments/nope.png')).status, 404)
    assert.equal((await h.get('/api/brain/notes?scope=geral')).status, 200)
    assert.equal(((await h.get('/api/brain/notes?scope=geral')).body as { total: number }).total, 0, 'an image is not a note')

    const card = await h.post('/api/brain/card', { scope: 'geral', title: 'Com imagem', images: [p, '../fora.png', 'notes/x.png', p] })
    const cards = ((await h.get('/api/brain/board?scope=geral')).body as { cards: { path: string; images: string[] }[] }).cards
    assert.deepEqual(cards[0]!.images, [p], 'only attachments/ images, once each')
    await h.post('/api/brain/card', { scope: 'geral', path: (card.body as { path: string }).path, title: 'Renomeado' })
    assert.deepEqual(((await h.get('/api/brain/board?scope=geral')).body as { cards: { images: string[] }[] }).cards[0]!.images, [p], 'an edit without images keeps them')

    assert.equal((await h.post('/api/brain/attachment/remove', { scope: 'geral', path: p })).status, 200)
    assert.equal((await h.get(`/api/brain/attachment?scope=geral&path=${encodeURIComponent(p)}`)).status, 404)
  } finally {
    h.close()
  }
})

test('save to the brain: creates by title, appends under today\'s heading (once per day), replaces, finds by title, never in reserved folders', async () => {
  const h = makeHarness([])
  try {
    const today = localDay(1_700_000_000_000)
    const a = await h.post('/api/brain/save', { scope: 'geral', title: 'Ideias: soltas?', text: '# Ideias\n\nprimeira' })
    assert.deepEqual(a.body, { path: 'Ideias soltas.md', title: 'Ideias', action: 'created' })
    const b = await h.post('/api/brain/save', { scope: 'geral', title: 'Ideias soltas', text: 'segunda' })
    assert.equal((b.body as { action: string }).action, 'appended')
    await h.post('/api/brain/save', { scope: 'geral', title: 'ideias', text: 'terceira' }) // by the note's title, any case
    const note = (await h.get('/api/brain/note?scope=geral&path=Ideias soltas.md')).body as { content: string }
    assert.equal(note.content, `# Ideias\n\nprimeira\n\n## ${today}\n\nsegunda\n\nterceira\n`)
    const r = await h.post('/api/brain/save', { scope: 'geral', path: 'Ideias soltas.md', text: 'só isso', replace: true })
    assert.equal((r.body as { action: string }).action, 'replaced')
    assert.equal(((await h.get('/api/brain/note?scope=geral&path=Ideias soltas.md')).body as { content: string }).content, 'só isso')
    assert.equal((await h.post('/api/brain/save', { scope: 'geral', path: 'kanban/x.md', text: 'x' })).status, 400)
    assert.equal((await h.post('/api/brain/save', { scope: 'geral', path: 'Attachments/x.md', text: 'x' })).status, 400)
    assert.equal((await h.post('/api/brain/save', { scope: 'geral', title: '???', text: 'x' })).status, 400)
    assert.equal((await h.post('/api/brain/save', { scope: 'geral', title: 'x', text: '  ' })).status, 400)
    await h.post('/api/brain/note', { scope: 'geral', path: 'a/Dup.md', text: 'um' })
    await h.post('/api/brain/note', { scope: 'geral', path: 'b/Dup.md', text: 'dois' })
    assert.equal((await h.post('/api/brain/save', { scope: 'geral', title: 'Dup', text: 'x' })).status, 409, 'several notes by that name: never a guess')
  } finally {
    h.close()
  }
})

test('two people on one card: the same field is refused, different fields both stay, and a caller that sends nothing extra keeps working', async () => {
  const h = makeHarness([{ id: 'p1', name: 'Um', folder: '/tmp/p1', archived: false }])
  type C = { title: string; assignee: string; status: string; done?: string; description: string }
  try {
    const path = ((await h.post('/api/brain/card', { scope: 'p1', title: 'Original', assignee: 'Ana', description: 'v1' })).body as { path: string }).path
    const save = (b: object) => h.post('/api/brain/card', { scope: 'p1', path, ...b })
    const move = (b: object) => h.post('/api/brain/card/move', { scope: 'p1', path, before: null, ...b })
    const now = async () => ((await h.get('/api/brain/board?scope=p1')).body as { cards: C[] }).cards[0]!
    const was = { title: 'Original', assignee: 'Ana', status: 'backlog', description: 'v1', done: '', images: [] }

    assert.equal((await save({ was, title: 'De A', done: 'OK' })).status, 200)
    const late = await save({ was, title: 'De B' })
    assert.equal(late.status, 409)
    const said = late.body as { code: string; card: C }
    assert.deepEqual([said.code, said.card.title, said.card.done], ['brain_conflict', 'De A', 'OK'])
    assert.equal((await save({ was, done: 'Outro' })).status, 409)
    assert.equal((await save({ was, assignee: 'Bia' })).status, 200, 'another field: nothing of theirs is lost')
    assert.deepEqual([(await now()).title, (await now()).assignee], ['De A', 'Bia'])

    assert.equal((await move({ status: 'doing', was: { status: 'backlog' } })).status, 200)
    assert.equal((await move({ status: 'done', was: { status: 'backlog' } })).status, 409)
    assert.equal((await now()).status, 'doing')

    // An older screen (the description as text) and an AI's tool (nothing).
    assert.equal((await save({ was: 'v0', description: 'v2' })).status, 409)
    assert.equal((await save({ was: 'v1', description: 'v2' })).status, 200)
    assert.equal((await save({ title: 'Da IA', status: 'review' })).status, 200)
    assert.equal((await move({ status: 'done' })).status, 200)
    assert.deepEqual([(await now()).title, (await now()).status, (await now()).description], ['Da IA', 'done', 'v2'])
  } finally {
    h.close()
  }
})

test('the board is read from the index, not card by card from the disk, and still shows what another program wrote', async (t) => {
  const h = makeHarness([])
  type C = { path: string; title: string; status: string; description: string; hash: string }
  const board = async () => ((await h.get('/api/brain/board?scope=geral')).body as { cards: C[] }).cards
  try {
    for (const i of [1, 2, 3]) await h.post('/api/brain/card', { scope: 'geral', title: `Cartão ${i}`, description: `linha ${i}\n\n---\n\n[[nota]] fim` })
    await h.post('/api/brain/note', { scope: 'geral', path: 'kanban/minha.md', text: 'não é cartão' })
    const read = t.mock.method(fs, 'readFileSync')
    const cards = (await board()).sort((a, b) => a.title.localeCompare(b.title)) // file names are random
    assert.equal(read.mock.calls.filter((c) => String(c.arguments[0]).endsWith('.md')).length, 0)
    read.mock.restore()
    assert.deepEqual(cards.map((c) => [c.title, c.status, c.description]), [1, 2, 3].map((i) => [`Cartão ${i}`, 'backlog', `linha ${i}\n\n---\n\n[[nota]] fim`]))
    for (const c of cards) assert.equal(c.hash, ((await h.get(`/api/brain/note?scope=geral&path=${c.path}`)).body as { hash: string }).hash)

    const file = path.join(h.root, 'brain', 'geral', ...cards[0]!.path.split('/'))
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('status: backlog', 'status: review').replace('linha 1', 'mudei por fora'))
    assert.deepEqual((await board()).filter((c) => c.path === cards[0]!.path).map((c) => [c.status, c.description.split('\n')[0]]), [['review', 'mudei por fora']])
  } finally {
    h.close()
  }
})
