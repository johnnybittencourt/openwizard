import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import type http from 'node:http'
import type { RouteCtx } from './api.js'
import { openDb } from './db.js'
import { diffRoutes } from './diff.js'
import { fileIndex } from './fileIndex.js'

const findRoute = (method: 'GET' | 'POST', pathname: string) => {
  for (const r of diffRoutes) {
    if (r.method !== method) continue
    const m = r.path.exec(pathname)
    if (m) return { route: r, match: m }
  }
  throw new Error(`No route for ${method} ${pathname}`)
}

function makeCtx(convId: string, cwd: string, repoRoot: string | null = cwd): RouteCtx {
  const db = openDb(':memory:')
  const now = Date.now()
  db.prepare(`INSERT INTO agents (id, name, provider, model, created_at) VALUES ('a1', 'Bot', 'claude', 'sonnet', ?)`).run(now)
  db.prepare(`INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES (?, 'a1', ?, ?)`).run(convId, cwd, now)
  return {
    db,
    now: () => Date.now(),
    git: {
      repoOf: async () => (repoRoot ? { root: repoRoot, gitDir: path.join(repoRoot, '.git'), shadow: false } : { skip: 'not_repo' as const }),
      run: async () => ({ stdout: Buffer.alloc(0), stderr: '', code: 0 }), // Git lists nothing, as for ignored files: links still resolve
    },
  } as unknown as RouteCtx
}

async function callGet(ctx: RouteCtx, urlStr: string) {
  const url = new URL(urlStr, 'http://127.0.0.1')
  const { route, match } = findRoute('GET', url.pathname)
  return route.run(ctx, {} as http.IncomingMessage, url, match)
}

describe('file link resolution and reading routes', () => {
  it('resolves project-root path, reply-folder candidate, newly created turn file, worktree/subproject cwd, and missing file', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-file-resolve-'))
    try {
      const parentRepo = path.join(tmp, 'parent-repo')
      const subProj = path.join(parentRepo, 'portal-manutencao')
      const kanbanDir = path.join(subProj, 'docs', 'projeto', 'kanban')
      fs.mkdirSync(kanbanDir, { recursive: true })
      const cardFile = path.join(kanbanDir, 'card-mxs0ca47-651y.md')
      fs.writeFileSync(cardFile, '# Card\nhello\n', 'utf8')

      // Simulate conv.cwd being a subproject inside a parent git repo (or worktree)
      const ctx = makeCtx('c1', subProj, parentRepo)

      // 1. Direct path relative to conv.cwd (even when repo.root is parentRepo!)
      const directRead = await callGet(ctx, '/api/conversations/c1/file?path=docs/projeto/kanban/card-mxs0ca47-651y.md')
      assert.equal(directRead.status, 200)
      assert.equal((directRead.body as { text: string }).text, '# Card\nhello\n')

      // 2. Relative path with folder mentioned in reply passed as candidate
      const candRes = await callGet(
        ctx,
        '/api/conversations/c1/file/resolve?path=kanban/card-mxs0ca47-651y.md&candidate=docs/projeto/kanban/card-mxs0ca47-651y.md',
      )
      assert.equal(candRes.status, 200)
      assert.deepEqual(candRes.body, { ok: true, path: 'docs/projeto/kanban/card-mxs0ca47-651y.md', kind: 'file' })

      // 3. File created by a turn AFTER fileIndex was warmed (proves fresh lookup bypasses 5s cache)
      await fileIndex(fs.realpathSync.native(subProj))
      const newCard = path.join(kanbanDir, 'card-new.md')
      fs.writeFileSync(newCard, '# New\n', 'utf8')
      const freshRes = await callGet(ctx, '/api/conversations/c1/file/resolve?path=kanban/card-new.md')
      assert.equal(freshRes.status, 200)
      assert.deepEqual(freshRes.body, { ok: true, path: 'docs/projeto/kanban/card-new.md', kind: 'file' })

      // 4. Truly missing file returns ok: false on /resolve and 404 missing on /file
      const missRes = await callGet(ctx, '/api/conversations/c1/file/resolve?path=kanban/does-not-exist.md')
      assert.equal(missRes.status, 200)
      assert.deepEqual(missRes.body, { ok: false, path: 'kanban/does-not-exist.md' })

      const missRead = await callGet(ctx, '/api/conversations/c1/file?path=kanban/does-not-exist.md')
      assert.equal(missRead.status, 404)
      assert.deepEqual(missRead.body, { error: 'missing' })

      ctx.db.close()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('a project in a subfolder: base=root reads and saves the repository path, never the same path in the chat folder', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-sub-resolve-'))
    const root = path.join(tmp, 'repo'), sub = path.join(root, 'sub')
    const put = (dir: string, name: string, text: string) => (fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }), fs.writeFileSync(path.join(dir, name), text))
    for (const name of ['package.json', 'config/app.json', 'logo.svg']) (put(root, name, 'R'), put(sub, name, 'S'))
    const ctx = makeCtx('c3', sub, root)
    try {
      const text = async (q: string) => ((await callGet(ctx, `/api/conversations/c3/file?path=${q}`)).body as { text: string }).text
      assert.equal(await text('package.json'), 'S', 'a chat link stays relative to the chat folder')
      const opened = (await callGet(ctx, '/api/conversations/c3/file?path=package.json&base=root')).body as { text: string; rev: string; base?: string }
      assert.deepEqual([opened.text, opened.base], ['R', 'root'])
      const raw = await callGet(ctx, '/api/conversations/c3/file/raw?path=logo.svg&base=root')
      assert.equal(String((raw as { raw?: Buffer }).raw), 'R')
      const { route, match } = findRoute('POST', '/api/conversations/c3/file')
      const saved = await route.run(ctx, {} as http.IncomingMessage, new URL('http://127.0.0.1/api/conversations/c3/file'), match, { path: 'package.json', text: 'R2', rev: opened.rev, base: 'root' })
      assert.equal(saved.status, 200, JSON.stringify(saved.body))
      assert.deepEqual([root, sub].map((d) => fs.readFileSync(path.join(d, 'package.json'), 'utf8')), ['R2', 'S'])
      for (const p of ['../x', '.git/config', '.env']) assert.notEqual((await callGet(ctx, `/api/conversations/c3/file?path=${p}&base=root`)).status, 200, p)

      // The tree asks how to name its path; a file the AI changed is named from the repository root too.
      const resolved = async (q: string) => (await callGet(ctx, `/api/conversations/c3/file/resolve?path=${q}`)).body
      assert.deepEqual(await resolved('package.json&base=root'), { ok: true, path: 'package.json', kind: 'file', base: 'root' })
      ctx.db.exec(`INSERT INTO messages (id, conversation_id, author, kind, text, status, created_at) VALUES ('m', 'c3', 'person', 'text', 'x', 'done', 1);
        INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, created_at, updated_at) VALUES ('d', 'm', 'c3', 'a1', 'c3:a1', 'person', 'd', 'done', 1, 1);
        INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at) VALUES ('s', 'c3', 'a1', 'claude', '', '', 1);
        INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at, ended_at) VALUES ('t', 'd', 'c3:a1', 'a1', 'c3', 's', 'claude', 'message', 'full', 'completed', 1, 1);
        INSERT INTO turn_files (turn_id, path, status) VALUES ('t', 'config/app.json', 'M')`)
      assert.deepEqual(await resolved('app.json&turn=t'), { ok: true, path: 'config/app.json', kind: 'file', base: 'root' })

      const whole = makeCtx('c3', root, root)
      assert.deepEqual((await callGet(whole, '/api/conversations/c3/file/resolve?path=package.json&base=root')).body, { ok: true, path: 'package.json', kind: 'file' }, 'nothing to tell apart in a whole repository')
      const same = (await callGet(whole, '/api/conversations/c3/file?path=package.json&base=root')).body as { base?: string }
      assert.equal(same.base, undefined, 'so the tree and a chat link share the unsaved text')
      whole.db.close()
    } finally {
      ctx.db.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('resolves a file inside a conversation worktree', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-wt-resolve-'))
    try {
      const wtDir = path.join(tmp, 'worktree-c2')
      fs.mkdirSync(path.join(wtDir, 'src'), { recursive: true })
      fs.writeFileSync(path.join(wtDir, 'src', 'feature.ts'), 'export const x = 1\n', 'utf8')

      const ctx = makeCtx('c2', wtDir, wtDir)
      const res = await callGet(ctx, '/api/conversations/c2/file/resolve?path=feature.ts')
      assert.equal(res.status, 200)
      assert.deepEqual(res.body, { ok: true, path: 'src/feature.ts', kind: 'file' })

      const read = await callGet(ctx, '/api/conversations/c2/file?path=src/feature.ts')
      assert.equal(read.status, 200)
      assert.equal((read.body as { text: string }).text, 'export const x = 1\n')

      ctx.db.close()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
