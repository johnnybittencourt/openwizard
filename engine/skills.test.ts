import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { HttpError, readJson, type ApiEngine, type RouteCtx } from './api.js'
import { openDb } from './db.js'
import type { CommandResult } from './model.js'
import { makeSkillRoutes } from './skills.js'

const VALID_SKILL =
  '---\nname: ship-release\ndescription: Corta uma release e publica a tag.\n---\n# Release\n1. Rodar os testes\n'
const UPDATED_SKILL =
  '---\nname: ship-release\ndescription: Corta uma release atualizada.\n---\n# Release\n1. Rodar os testes\n2. Criar a tag\n'
const NO_DESC_SKILL = '---\nname: ship-release\n---\n# Release\n1. Rodar os testes\n'
const SECRET_SKILL = `${VALID_SKILL}key: sk-${'a'.repeat(24)}\n`

test('skill/save: .claude/skills for claude and .agents/skills for others, validation, 409/overwrite, secrets and symlink refusal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-skills-'))
  const data = path.join(root, 'data')
  const chats = path.join(root, 'chats')
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(data, { recursive: true })
  fs.mkdirSync(chats, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })

  const db = openDb(':memory:')
  const commands: unknown[] = []
  const fakeEngine = {
    db,
    command(cmd: unknown): CommandResult {
      commands.push(cmd)
      return {
        receipt: {
          commandId: 'c-1',
          type: 'message.send',
          status: 'accepted',
          result: { ok: true },
          error: null,
          seq: 1,
          at: 1,
        },
        replayed: false,
      }
    },
  } as unknown as ApiEngine

  try {
    db.prepare(`INSERT INTO projects (id, name, folder, created_at) VALUES ('p1', 'Proj', ?, 1)`).run(project)
    db.prepare(`INSERT INTO agents (id, name, provider, created_at) VALUES ('a-claude', 'Claude', 'claude', 1)`).run()
    db.prepare(`INSERT INTO agents (id, name, provider, created_at) VALUES ('a-codex', 'Codex', 'codex', 1)`).run()
    db.prepare(`INSERT INTO conversations (id, agent_id, cwd, project_id, created_at) VALUES ('c-claude', 'a-claude', ?, 'p1', 1)`).run(project)
    db.prepare(`INSERT INTO conversations (id, agent_id, cwd, project_id, created_at) VALUES ('c-codex', 'a-codex', ?, 'p1', 1)`).run(project)
    db.prepare(`INSERT INTO conversations (id, agent_id, cwd, project_id, created_at) VALUES ('c-noproj', 'a-claude', ?, NULL, 1)`).run(
      path.join(chats, 'c-noproj'),
    )

    const routes = makeSkillRoutes({ home: () => home })
    const ctx: RouteCtx = {
      db,
      engine: fakeEngine,
      now: () => Date.now(),
      git: null as never,
      cp: null as never,
      rewinder: null as never,
      actions: null as never,
      bins: { gh: null },
      dirs: { data, chats, worktrees: path.join(root, 'worktrees') },
    }

    const post = async (p: string, body: unknown): Promise<{ status: number; body: unknown }> => {
      const url = new URL(`http://127.0.0.1${p}`)
      const r = routes.find((x) => x.method === 'POST' && x.path.test(url.pathname))!
      const req = Object.assign(
        Readable.from([Buffer.from(JSON.stringify(body))]),
        { headers: { 'content-type': 'application/json' } },
      ) as never
      try {
        const out = await r.run(ctx, req, url, r.path.exec(url.pathname)!, await readJson(req, r.maxBody))
        return { status: out.status, body: out.body }
      } catch (e) {
        if (e instanceof HttpError) return { status: e.status, body: { error: e.code } }
        throw e
      }
    }

    // Claude saves under .claude/skills/<name>/SKILL.md (project and personal).
    const claudeProj = await post('/api/conversations/c-claude/skill/save', {
      content: VALID_SKILL,
      where: 'project',
    })
    const expectedClaudeProj = path.join(project, '.claude', 'skills', 'ship-release', 'SKILL.md')
    assert.deepEqual(claudeProj, { status: 200, body: { path: expectedClaudeProj, name: 'ship-release' } })
    assert.equal(fs.readFileSync(expectedClaudeProj, 'utf8'), VALID_SKILL)

    const claudePersonal = await post('/api/conversations/c-claude/skill/save', {
      content: VALID_SKILL,
      where: 'personal',
    })
    const expectedClaudePersonal = path.join(home, '.claude', 'skills', 'ship-release', 'SKILL.md')
    assert.deepEqual(claudePersonal, { status: 200, body: { path: expectedClaudePersonal, name: 'ship-release' } })
    assert.equal(fs.readFileSync(expectedClaudePersonal, 'utf8'), VALID_SKILL)

    // Non-claude provider saves under .agents/skills/<name>/SKILL.md.
    const codexProj = await post('/api/conversations/c-codex/skill/save', {
      content: VALID_SKILL,
      where: 'project',
    })
    const expectedCodexProj = path.join(project, '.agents', 'skills', 'ship-release', 'SKILL.md')
    assert.deepEqual(codexProj, { status: 200, body: { path: expectedCodexProj, name: 'ship-release' } })
    assert.equal(fs.readFileSync(expectedCodexProj, 'utf8'), VALID_SKILL)

    const codexPersonal = await post('/api/conversations/c-codex/skill/save', {
      content: VALID_SKILL,
      where: 'personal',
    })
    const expectedCodexPersonal = path.join(home, '.agents', 'skills', 'ship-release', 'SKILL.md')
    assert.deepEqual(codexPersonal, { status: 200, body: { path: expectedCodexPersonal, name: 'ship-release' } })

    // Missing description -> 400.
    const noDesc = await post('/api/conversations/c-claude/skill/save', {
      content: NO_DESC_SKILL,
      where: 'project',
    })
    assert.equal(noDesc.status, 400)

    // Existing file -> 409 unless overwrite: true.
    const conflict = await post('/api/conversations/c-claude/skill/save', {
      content: UPDATED_SKILL,
      where: 'project',
    })
    assert.equal(conflict.status, 409)
    assert.equal(fs.readFileSync(expectedClaudeProj, 'utf8'), VALID_SKILL)

    const replaced = await post('/api/conversations/c-claude/skill/save', {
      content: UPDATED_SKILL,
      where: 'project',
      overwrite: true,
    })
    assert.deepEqual(replaced, { status: 200, body: { path: expectedClaudeProj, name: 'ship-release' } })
    assert.equal(fs.readFileSync(expectedClaudeProj, 'utf8'), UPDATED_SKILL)

    // Secret-looking text -> 422.
    const secret = await post('/api/conversations/c-claude/skill/save', {
      content: SECRET_SKILL,
      where: 'project',
      overwrite: true,
    })
    assert.equal(secret.status, 422)
    assert.equal(fs.readFileSync(expectedClaudeProj, 'utf8'), UPDATED_SKILL)

    // Conversation without a project refuses where: 'project' (400).
    const noProj = await post('/api/conversations/c-noproj/skill/save', {
      content: VALID_SKILL,
      where: 'project',
    })
    assert.equal(noProj.status, 400)

    // Unknown conversation -> 404.
    const missing = await post('/api/conversations/nope/skill/save', {
      content: VALID_SKILL,
      where: 'personal',
    })
    assert.equal(missing.status, 404)

    // Symlinked target folder -> 400 (skipped if OS denies link creation).
    const realDir = path.join(root, 'real-target')
    fs.mkdirSync(realDir)
    const linkDir = path.join(project, '.claude', 'skills', 'linked-skill')
    let linked = false
    try {
      fs.symlinkSync(realDir, linkDir, 'junction')
      linked = true
    } catch {
      linked = false
    }
    if (linked) {
      const symRes = await post('/api/conversations/c-claude/skill/save', {
        content: '---\nname: linked-skill\ndescription: Teste link.\n---\n# Passos\n1. Nada\n',
        where: 'project',
      })
      assert.equal(symRes.status, 400)
    }

    // Draft route: empty conversation -> 400; with messages -> sends message.send and returns folders.
    const emptyDraft = await post('/api/conversations/c-claude/skill/draft', {})
    assert.equal(emptyDraft.status, 400)

    db.prepare(
      `INSERT INTO messages (id, conversation_id, author, kind, text, meta, status, rev, created_at)
       VALUES ('m1', 'c-claude', 'person', 'text', 'Como fazemos release?', '{}', 'done', 1, 1)`,
    ).run()
    const draft = await post('/api/conversations/c-claude/skill/draft', {})
    assert.equal(draft.status, 200)
    const draftBody = draft.body as { messageId: string; folders: { personal: string; project: string | null } }
    assert.ok(typeof draftBody.messageId === 'string' && draftBody.messageId.length > 0)
    assert.deepEqual(draftBody.folders, {
      personal: path.join(home, '.claude', 'skills'),
      project: path.join(project, '.claude', 'skills'),
    })
    assert.equal(commands.length, 1)
  } finally {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('skills list: project before personal, one per name, agent-only and broken folders handled, per provider folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-skills-list-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const put = (dir: string, name: string, text: string) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true })
    fs.writeFileSync(path.join(dir, name, 'SKILL.md'), text)
  }
  const db = openDb(':memory:')
  try {
    db.prepare(`INSERT INTO projects (id, name, folder, created_at) VALUES ('p1', 'Proj', ?, 1)`).run(project)
    db.prepare(`INSERT INTO agents (id, name, provider, created_at) VALUES ('a-claude', 'Claude', 'claude', 1)`).run()
    db.prepare(`INSERT INTO agents (id, name, provider, created_at) VALUES ('a-codex', 'Codex', 'codex', 1)`).run()
    db.prepare(`INSERT INTO conversations (id, agent_id, cwd, project_id, created_at) VALUES ('c-claude', 'a-claude', ?, 'p1', 1)`).run(project)
    db.prepare(`INSERT INTO conversations (id, agent_id, cwd, project_id, created_at) VALUES ('c-codex', 'a-codex', ?, 'p1', 1)`).run(project)
    const claudeProject = path.join(project, '.claude', 'skills'), claudeHome = path.join(home, '.claude', 'skills')
    put(claudeProject, 'ship', '---\nname: ship\ndescription: Project version.\n---\n# Steps\n')
    put(claudeHome, 'ship', '---\nname: ship\ndescription: Personal version.\n---\n# Steps\n')
    put(claudeHome, 'audit', '---\nname: audit\ndescription: >-\n  Checks the\n  repo.\n---\nBody\n')
    put(claudeHome, 'agent-only', '---\nname: agent-only\ndescription: Hidden.\nuser-invocable: false\n---\nBody\n')
    put(claudeHome, 'bare', 'No frontmatter at all.\n')
    fs.mkdirSync(path.join(claudeHome, 'empty-folder'), { recursive: true })
    put(path.join(project, '.agents', 'skills'), 'codex-only', '---\nname: codex-only\ndescription: For Codex.\n---\nBody\n')

    const routes = makeSkillRoutes({ home: () => home }).filter((r) => r.method === 'GET')
    const ctx = { db, dirs: { data: root, chats: path.join(root, 'chats'), worktrees: root } } as unknown as RouteCtx
    const get = async (p: string) => {
      const url = new URL(`http://127.0.0.1${p}`)
      const route = routes.find((r) => r.path.test(url.pathname))!
      const out = await route.run(ctx, null as never, url, route.path.exec(url.pathname)!)
      return { status: out.status, body: out.body as { skills: { name: string; description: string; scope: string }[] } }
    }
    const claude = await get('/api/conversations/c-claude/skills')
    assert.equal(claude.status, 200)
    assert.deepEqual(claude.body.skills.map((s) => [s.name, s.scope, s.description]), [
      ['ship', 'project', 'Project version.'],
      ['audit', 'personal', 'Checks the repo.'],
      ['bare', 'personal', ''],
    ])
    assert.deepEqual((await get('/api/conversations/c-codex/skills')).body.skills.map((s) => s.name), ['codex-only'])
    assert.equal((await get('/api/conversations/nope/skills')).status, 404)
    // A draft: agent and project in the query.
    assert.deepEqual((await get('/api/skills?agent=a-claude&project=p1')).body.skills.map((s) => s.name), ['ship', 'audit', 'bare'])
    assert.deepEqual((await get('/api/skills?agent=a-claude')).body.skills.map((s) => [s.name, s.scope]), [['audit', 'personal'], ['bare', 'personal'], ['ship', 'personal']])
    assert.equal((await get('/api/skills?agent=nope')).status, 404)
  } finally {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
