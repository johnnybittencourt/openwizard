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
      fileIndex(fs.realpathSync.native(subProj))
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
