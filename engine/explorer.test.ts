import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { HttpError, readJson, type RouteCtx } from './api.js'
import { openDb } from './db.js'
import { explorerRoutes, fileIndex, grep, listDir, rankFiles } from './explorer.js'
import { createGit } from './gitexec.js'
import { commit, git, rmTemp, tempRepo, testEnv, write } from './gitkit.js'
import { findCli } from './procs.js'

test('explorer: folders first, secrets and .git hidden, nothing outside the root; the index skips heavy folders; quick open ranks names first', async () => {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'explorer-')))
  try {
    for (const f of ['src/app.ts', 'src/apply.ts', 'src/lib/util.ts', 'README.md', '.env', '.git/config', 'node_modules/x/index.js', 'docs/app-guide.md'])
      fs.mkdirSync(path.dirname(path.join(top, f)), { recursive: true }), fs.writeFileSync(path.join(top, f), 'x')
    assert.deepEqual(listDir(top, '')!.map((e) => `${e.dir ? 'd' : 'f'}:${e.name}`), ['d:docs', 'd:node_modules', 'd:src', 'f:README.md'])
    assert.deepEqual(listDir(top, 'src')!.map((e) => e.name), ['lib', 'app.ts', 'apply.ts'])
    assert.equal(listDir(top, '..'), null, 'never above the root')
    const { files, cut } = await fileIndex(top)
    assert.deepEqual([...files].sort(), ['README.md', 'docs/app-guide.md', 'src/app.ts', 'src/apply.ts', 'src/lib/util.ts'])
    assert.equal(cut, false)
    assert.deepEqual(rankFiles(files, 'app').slice(0, 2).sort(), ['src/app.ts', 'src/apply.ts'], 'a name hit first')
    assert.ok(rankFiles(files, 'app').includes('docs/app-guide.md'))
    assert.deepEqual(rankFiles(files, 'sltl'), ['src/lib/util.ts'], 'letters in order')
    assert.deepEqual(rankFiles(files, 'zzz'), [])
    // Content search: lines with the text, case-insensitive; never in .env, .git or node_modules.
    fs.writeFileSync(path.join(top, 'src/app.ts'), 'const a = 1\nexport function fetchUser() {}\n')
    fs.writeFileSync(path.join(top, '.env'), 'FETCHUSER_TOKEN=x')
    fs.writeFileSync(path.join(top, 'node_modules/x/index.js'), 'fetchUser')
    assert.deepEqual((await grep(top, 'FETCHUSER')).hits, [{ path: 'src/app.ts', line: 2, text: 'export function fetchUser() {}' }])
    assert.deepEqual((await grep(top, 'a')).hits, [], 'one letter searches nothing')
    // Many files, read in batches: hits in the index's order, cut at the limit, no more batches once the request is gone.
    fs.mkdirSync(path.join(top, 'many'))
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(top, `many/f${i}.txt`), `${'x'.repeat((60 - i) * 1000)}\nagulha 1\nagulha 2\n`)
    const order = (await fileIndex(top, { fresh: true })).files.filter((f) => f.startsWith('many/')).flatMap((f) => [`${f}:2`, `${f}:3`])
    const found = await grep(top, 'agulha')
    assert.deepEqual([found.hits.map((h) => `${h.path}:${h.line}`), found.cut], [order, false])
    const few = await grep(top, 'agulha', 45)
    assert.deepEqual([few.hits.map((h) => `${h.path}:${h.line}`), few.cut], [order.slice(0, 45), true])
    let asked = 0
    const partial = await grep(top, 'agulha', 200, () => ++asked > 2)
    assert.ok(partial.hits.length > 0 && partial.hits.length <= 64, `stopped after two batches: ${partial.hits.length}`)
  } finally {
    fs.rmSync(top, { recursive: true, force: true })
  }
})

test('fileIndex: in a Git repo skips ignored folders, deleted tracked files, secrets and submodules; outside Git over limit reports cut', async () => {
  const limit = 10
  const repo = tempRepo({ files: { '.gitignore': 'gen/\n', 'src/wanted.ts': 'export const found = "achou-aqui"\n', 'src/deleted.ts': 'bye\n', 'src/sparse.ts': 'left out\n', 'sub/ação/é.ts': 'x\n', '.env': 'SECRET=1\n' }, commit: true })
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'explorer-git-')))
  const plain = path.join(scratch, 'plain')
  const gitSvc = createGit({
    bin: findCli('git'),
    dataDir: path.join(scratch, 'data'),
    chatsDir: path.join(scratch, 'chats'),
    worktreesDir: path.join(scratch, 'worktrees'),
    home: path.join(scratch, 'home'),
    env: testEnv(),
  })
  try {
    // Ignored gen/ has more files than `limit`, and src/wanted.ts comes after it alphabetically.
    for (let i = 0; i < limit + 5; i++) write(repo, `gen/f${String(i).padStart(2, '0')}.ts`, 'ignored\n')
    // A tracked file deleted on disk must not be offered.
    fs.unlinkSync(path.join(repo, 'src/deleted.ts'))
    // A submodule gitlink folder must not appear as a file.
    const sub = path.join(repo, 'submod')
    fs.mkdirSync(sub, { recursive: true })
    git(sub, 'init', '-q', '-b', 'main')
    write(sub, 'inside.txt', 'x\n')
    const subHead = commit(sub, 'sub')
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${subHead},submod`)
    // Nor a link (content search would read what it points at), nor a file a sparse checkout left out.
    git(repo, 'update-index', '--add', '--cacheinfo', `120000,${git(repo, 'rev-parse', 'HEAD:src/wanted.ts').trim()},link`)
    git(repo, 'update-index', '--skip-worktree', 'src/sparse.ts')
    fs.unlinkSync(path.join(repo, 'src/sparse.ts'))
    // Dependencies nobody ignored yet must not fill the list.
    for (let i = 0; i < limit + 5; i++) write(repo, `node_modules/x/f${i}.js`, 'x\n')
    // A newly created untracked file is found.
    write(repo, 'src/brand-new.ts', 'export const fresh = 1\n')

    const idx = await fileIndex(repo, { git: gitSvc, limit, fresh: true })
    assert.equal(idx.cut, false)
    assert.deepEqual([...idx.files].sort(), ['.gitignore', 'src/brand-new.ts', 'src/wanted.ts', 'sub/ação/é.ts'])
    assert.deepEqual((await fileIndex(path.join(repo, 'sub'), { git: gitSvc })).files, ['ação/é.ts'], 'a project in a subfolder sees its own files, by its own paths')

    const gr = await grep(repo, 'achou-aqui', 200, () => false, { git: gitSvc, limit })
    assert.deepEqual(gr, { hits: [{ path: 'src/wanted.ts', line: 1, text: 'export const found = "achou-aqui"' }], cut: false })

    // Concurrent calls for the same root share one running build.
    let runs = 0
    const spyGit: Pick<typeof gitSvc, 'repoOf' | 'run'> = {
      repoOf: (cwd) => gitSvc.repoOf(cwd),
      run: (args, o) => {
        if (args[0] === 'ls-files') runs++
        return gitSvc.run(args, o)
      },
    }
    const [a, b] = await Promise.all([
      fileIndex(repo, { git: spyGit, limit, fresh: true }),
      fileIndex(repo, { git: spyGit, limit, fresh: true }),
    ])
    assert.equal(runs, 1, 'one running build shared per root')
    assert.deepEqual(a.files, b.files)

    // Without a repository and over the limit, grep reports cut: true.
    fs.mkdirSync(plain, { recursive: true })
    for (let i = 0; i < limit + 5; i++) write(plain, `f${String(i).padStart(2, '0')}.txt`, 'nada\n')
    const plainGrep = await grep(plain, 'nao-existe', 200, () => false, { git: gitSvc, limit })
    assert.equal(plainGrep.cut, true)
    assert.deepEqual(plainGrep.hits, [])
  } finally {
    gitSvc.killAll()
    await gitSvc.drain()
    rmTemp(repo)
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('notepad: empty read, write then read back, unknown conversation 404, non-string 400, too large 413', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'notepad-'))
  const db = openDb(':memory:')
  try {
    db.prepare(`INSERT INTO agents (id, name, provider, created_at) VALUES ('a1', 'Ana', 'claude', 1)`).run()
    db.prepare(`INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES ('c1', 'a1', ?, 1)`).run(data)
    const ctx: RouteCtx = {
      db,
      engine: null as never,
      now: () => Date.now(),
      git: null as never,
      cp: null as never,
      rewinder: null as never,
      actions: null as never,
      bins: { gh: null },
      dirs: { data, chats: data, worktrees: data },
    }
    const call = async (method: 'GET' | 'POST', p: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
      const url = new URL(`http://127.0.0.1${p}`)
      const r = explorerRoutes.find((x) => x.method === method && x.path.test(url.pathname))!
      const req = Object.assign(
        Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
        { headers: { 'content-type': 'application/json' } },
      ) as never
      try {
        const out = await r.run(ctx, req, url, r.path.exec(url.pathname)!, method === 'POST' ? await readJson(req, r.maxBody) : undefined)
        return { status: out.status, body: out.body }
      } catch (e) {
        if (e instanceof HttpError) return { status: e.status, body: { error: e.code } }
        throw e
      }
    }

    assert.deepEqual(await call('GET', '/api/conversations/c1/notepad'), { status: 200, body: { text: '' } })
    assert.deepEqual(await call('POST', '/api/conversations/c1/notepad', { text: 'minha nota\nlinha 2' }), { status: 200, body: { ok: true } })
    assert.deepEqual(await call('GET', '/api/conversations/c1/notepad'), { status: 200, body: { text: 'minha nota\nlinha 2' } })
    assert.equal(fs.readFileSync(path.join(data, 'notepads', 'c1.txt'), 'utf8'), 'minha nota\nlinha 2')
    assert.equal(fs.existsSync(path.join(data, 'notepads', 'c1.txt.tmp')), false)

    const medium = 'a'.repeat(100_000)
    assert.deepEqual(await call('POST', '/api/conversations/c1/notepad', { text: medium }), { status: 200, body: { ok: true } })
    assert.deepEqual(await call('GET', '/api/conversations/c1/notepad'), { status: 200, body: { text: medium } })

    assert.equal((await call('POST', '/api/conversations/c1/notepad', { text: 123 })).status, 400)
    assert.equal((await call('GET', '/api/conversations/nope/notepad')).status, 404)
    assert.equal((await call('POST', '/api/conversations/nope/notepad', { text: 'x' })).status, 404)

    assert.deepEqual(await call('POST', '/api/conversations/c1/notepad', { text: 'a'.repeat(200_001) }), { status: 413, body: { error: 'too_large' } })
    assert.deepEqual(await call('POST', '/api/conversations/c1/notepad', { text: 'é'.repeat(100_001) }), { status: 413, body: { error: 'too_large' } })
    assert.deepEqual(await call('GET', '/api/conversations/c1/notepad'), { status: 200, body: { text: medium } })
  } finally {
    db.close()
    fs.rmSync(data, { recursive: true, force: true })
  }
})

test('look_at_page route: refused while "agent browser access" is off, web pages only', async () => {
  const ctx = { engine: { state: () => ({ settings: { prefs: { enableAgentBrowserAccess: false } } }) }, dirs: { data: os.tmpdir() } } as unknown as RouteCtx
  const r = explorerRoutes.find((x) => x.method === 'POST' && x.path.test('/api/look'))!
  assert.deepEqual(await r.run(ctx, null as never, new URL('http://x/api/look'), r.path.exec('/api/look')!, { url: 'http://localhost:1' }), { status: 403, body: { error: 'agent_browser_off' } })
  const on = { ...ctx, engine: { state: () => ({ settings: { prefs: {} } }) } } as unknown as RouteCtx
  assert.equal((await r.run(on, null as never, new URL('http://x/api/look'), r.path.exec('/api/look')!, { url: 'file:///x' })).status, 400)
})
