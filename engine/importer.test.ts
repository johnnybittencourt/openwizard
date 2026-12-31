import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { nextRun, parseCron } from '../shared/cron.js'
import { openMemory } from './brain/memory.js'
import { openVault } from './brain/vault.js'
import { fixedClock } from './clock.js'
import { openEngine } from './engine.js'
import { detect, importRoutes, mapProvider, plan, resolveDefaultSourceDir, run, scheduleToCron, snapshot } from './importer.js'
import type { Account, Attachment, Conversation, Message, Project, Routine } from './model.js'
import { kvGet, many, one, patch, toolRows } from './rows.js'
import { isSealed, readSecretFile, useSecretKey } from './secretFile.js'
import { accountHome, brainDir, defaultAntigravityHome } from './store.js'

/** Recursively hashes every file in `rootDir` (relative POSIX path -> sha256 hex) without modifying anything. */
function hashTree(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const visit = (dir: string, prefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      const full = path.join(dir, e.name)
      const rel = `${prefix}${e.name}`
      if (e.isDirectory()) visit(full, `${rel}/`)
      else if (e.isFile()) out[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  visit(rootDir, '')
  return out
}

test('importer: resolveDefaultSourceDir honors override, ~/.openwizard/userdata, and ~/.t3/userdata fallback', () => {
  const join = path.posix.join
  assert.equal(
    resolveDefaultSourceDir('/home/u', { OPENWIZARD_IMPORT_FROM: '/custom/dir' }, () => true, join),
    '/custom/dir',
  )
  assert.equal(
    resolveDefaultSourceDir('/home/u', {}, (p) => p === '/home/u/.openwizard/userdata' || p === '/home/u/.t3/userdata', join),
    '/home/u/.openwizard/userdata',
  )
  assert.equal(
    resolveDefaultSourceDir('/home/u', {}, (p) => p === '/home/u/.t3/userdata', join),
    '/home/u/.t3/userdata',
  )
  assert.equal(
    resolveDefaultSourceDir('/home/u', {}, () => false, join),
    '/home/u/.openwizard/userdata',
  )
})

test('importer: provider mapping and schedule conversion', () => {
  assert.equal(mapProvider('claudeAgent'), 'claude')
  assert.equal(mapProvider('codex'), 'codex')
  assert.equal(mapProvider('antigravity'), 'antigravity')
  assert.equal(mapProvider('opencode'), 'opencode')
  assert.equal(mapProvider('unknownVendor'), null)

  for (const input of [
    { type: 'interval', everyMs: 15 * 60_000 },
    { type: 'interval', everyMs: 60 * 60_000 },
    { type: 'interval', everyMs: 6 * 3_600_000 },
    { type: 'interval', everyMs: 24 * 3_600_000 },
    { type: 'fixed_time', timeOfDay: '08:30' },
    { type: 'fixed_time', timeOfDay: '14:15', weekdays: [1, 3, 5] },
    { type: 'once', runAt: '2026-06-15T10:45:00.000Z' },
    { type: 'webhook' },
    { type: 'cron', cron: '30 8 * * 1-5' },
    '0 9 * * *',
  ]) {
    const res = scheduleToCron(input)
    assert.ok(parseCron(res.cron), `expected valid cron for ${JSON.stringify(input)}, got ${res.cron}`)
  }
  assert.equal(scheduleToCron({ type: 'interval', everyMs: 15 * 60_000 }).cron, '*/15 * * * *')
  assert.equal(scheduleToCron({ type: 'interval', everyMs: 60 * 60_000 }).cron, '0 * * * *')
  assert.equal(scheduleToCron({ type: 'fixed_time', timeOfDay: '08:30' }).cron, '30 8 * * *')
  assert.equal(scheduleToCron({ type: 'fixed_time', timeOfDay: '14:15', weekdays: [5, 1, 3] }).cron, '15 14 * * 1,3,5')
  const wh = scheduleToCron({ type: 'webhook' })
  assert.equal(wh.cron, '0 0 31 2 *')
  assert.equal(wh.webhookOnly, true)
  assert.equal(nextRun(parseCron(wh.cron)!, Date.UTC(2026, 4, 1, 10, 0, 0)), null)
  assert.equal(scheduleToCron({ type: 'cron', cron: '30 8 * * 1-5' }).cron, '30 8 * * 1-5')
})

test('importer: full import, idempotency on second run, and source files remain byte-identical', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-imp-test-'))
  const sourceDir = path.join(root, 'source')
  const projectFolder = path.join(root, 'workspace-app')
  const missingFolder = path.join(root, 'workspace-gone')
  const dataDir = path.join(root, 'engine-data')
  const chatsDir = path.join(root, 'engine-chats')
  const tmp1 = path.join(root, 'snap-1')
  const tmp2 = path.join(root, 'snap-2')

  fs.mkdirSync(sourceDir, { recursive: true })
  fs.mkdirSync(projectFolder, { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'attachments'), { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'brain', 'personal', 'notes'), { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'brain', 'projects', 'p1', 'notes', 'kanban'), { recursive: true })

  // Build fake source statev2.sqlite with all tables from the previous app.
  const srcDb = new DatabaseSync(path.join(sourceDir, 'statev2.sqlite'))
  srcDb.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_root TEXT,
      created_at INTEGER,
      deleted_at INTEGER,
      archived_at INTEGER
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      default_provider TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      archived_at INTEGER,
      deleted_at INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      role TEXT,
      created_at INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      status TEXT,
      requested_at INTEGER,
      completed_at INTEGER
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      thread_id TEXT,
      run_id TEXT,
      ordinal INTEGER,
      type TEXT,
      status TEXT,
      payload_json TEXT
    );
    CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY,
      title TEXT,
      prompt TEXT,
      enabled INTEGER,
      schedule_json TEXT,
      project_id TEXT
    );
  `)

  const t0 = Date.UTC(2026, 2, 10, 12, 0, 0)
  srcDb.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'Meu App', projectFolder, t0, null, null)
  srcDb.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)').run('p-gone', 'Projeto Antigo', missingFolder, t0 + 1000, null, null)
  srcDb.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)').run('p-del', 'Apagado', projectFolder, t0 + 2000, t0 + 5000, null)

  srcDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'th-1',
    'p1',
    'Refatorar login',
    'claudeAgent',
    t0 + 10_000,
    t0 + 25_000,
    null,
    null,
    JSON.stringify({ modelSelection: { model: 'sonnet' } }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'th-arch',
    'p1',
    'Chat arquivado',
    'codex',
    t0 + 30_000,
    t0 + 31_000,
    t0 + 40_000,
    null,
    '{}',
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'th-unk',
    'p1',
    'Chat desconhecido',
    'mysteryProvider',
    t0 + 32_000,
    t0 + 33_000,
    null,
    null,
    '{}',
  )

  srcDb.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'run-1',
    'th-1',
    1,
    'claudeAgent',
    'completed',
    t0 + 11_000,
    t0 + 20_000,
  )

  srcDb.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)').run(
    'th-1',
    'run-1',
    1,
    'command_execution',
    'completed',
    JSON.stringify({ command: 'npm test', exitCode: 0, output: 'ok' }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)').run(
    'th-1',
    'run-1',
    2,
    'file_change',
    'completed',
    JSON.stringify({ paths: ['src/login.ts'] }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)').run(
    'th-1',
    'run-1',
    3,
    'web_search',
    'completed',
    JSON.stringify({ query: 'oauth pkce rfc' }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)').run(
    'th-1',
    'run-1',
    4,
    'dynamic_tool',
    'completed',
    JSON.stringify({ toolName: 'jira_search', title: 'PROJ-42' }),
  )

  srcDb.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'm1',
    'th-1',
    null,
    'user',
    t0 + 10_500,
    JSON.stringify({
      text: 'Veja o anexo e ajuste o login.',
      attachments: [{ type: 'file', id: 'att-1', name: 'spec.txt', mimeType: 'text/plain', sizeBytes: 17 }],
    }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'm2',
    'th-1',
    'run-1',
    'assistant',
    t0 + 20_000,
    JSON.stringify({ text: 'Login refatorado e testes passando.' }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'm3',
    'th-1',
    null,
    'user',
    t0 + 25_000,
    JSON.stringify({ text: 'Obrigado!' }),
  )

  srcDb.prepare('INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?, ?)').run(
    'task-1',
    'Resumo diário',
    'Resuma os commits de hoje.',
    1,
    JSON.stringify({ type: 'interval', everyMs: 60 * 60_000 }),
    'p1',
  )
  srcDb.prepare('INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?, ?)').run(
    'task-2',
    'Checagem pausada',
    'Cheque dependências.',
    0,
    JSON.stringify({ type: 'interval', everyMs: 15 * 60_000 }),
    'p1',
  )
  srcDb.close()

  // Source attachment, notes, kanban card, memory.sqlite, and settings.json.
  const attContent = 'especificacao v1\n'
  fs.writeFileSync(path.join(sourceDir, 'attachments', 'att-1.txt'), attContent)
  fs.writeFileSync(path.join(sourceDir, 'brain', 'personal', 'notes', 'ideia.md'), '# Ideia importada\nConteúdo antigo\n')
  fs.writeFileSync(path.join(sourceDir, 'brain', 'projects', 'p1', 'notes', 'arquitetura.md'), '# Arquitetura\nEvent-sourced\n')
  fs.writeFileSync(
    path.join(sourceDir, 'brain', 'projects', 'p1', 'notes', 'kanban', 'tarefa-1.md'),
    '---\ntitle: Tarefa 1\nstatus: doing\norder: 1\n---\n\nDetalhes do cartão.\n',
  )
  fs.writeFileSync(path.join(sourceDir, 'settings.json'), JSON.stringify({ theme: 'dark', language: 'en' }))

  const memSrc = new DatabaseSync(path.join(sourceDir, 'brain', 'memory.sqlite'))
  memSrc.exec(`
    CREATE TABLE facts (id INTEGER PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER, essential INTEGER DEFAULT 0);
    INSERT INTO facts (text, created_at, essential) VALUES ('Prefiro respostas diretas em português.', ${t0}, 1);
    INSERT INTO facts (text, created_at, essential) VALUES ('Trabalho principalmente com TypeScript e Node.', ${t0 + 100}, 0);
  `)
  memSrc.close()

  // Snapshot byte hashes of EVERY source file before importing.
  const hashesBefore = hashTree(sourceDir)

  // Pre-create a different 'ideia.md' in the target 'geral' vault to verify we never overwrite it.
  const geralDir = brainDir(chatsDir, 'geral')
  fs.mkdirSync(geralDir, { recursive: true })
  fs.writeFileSync(path.join(geralDir, 'ideia.md'), '# Ideia já existente\nNão sobrescrever!\n')

  const clock = fixedClock(Date.UTC(2026, 4, 1, 10, 0, 0))
  const engine = await openEngine({ dataDir, chatsDir, bins: {}, clock })

  try {
    // Detect before import (read-only).
    const det = detect(engine.db, sourceDir)
    assert.equal(det.found, true)
    assert.equal(det.importedBefore, false)
    assert.equal(det.counts.projects, 2)
    assert.equal(det.counts.chats, 3) // the chat of an unknown AI comes too
    assert.equal(det.counts.messages, 3)
    assert.equal(det.counts.attachments, 1)
    assert.equal(det.counts.notes, 2)
    assert.equal(det.counts.cards, 1)
    assert.equal(det.counts.memory, 2)
    assert.equal(det.counts.routines, 2)
    assert.ok(det.warnings.some((w) => w.includes('Projeto Antigo')), 'warns about missing project folder')
    assert.ok(det.warnings.some((w) => w.includes('mysteryProvider')), 'warns about unknown provider')

    // First import run.
    const snap1 = snapshot(sourceDir, tmp1)
    const p1 = plan(snap1)
    assert.deepEqual(p1.counts, det.counts)

    const report1 = await run(snap1, {
      db: engine.db,
      clock: engine.clock,
      dataDir,
      chatsDir,
    })
    snap1.cleanup()

    assert.equal(report1.kinds.projects.imported, 2)
    assert.equal(report1.kinds.agents.imported, 2) // claude + codex
    assert.equal(report1.kinds.chats.imported, 3)
    assert.equal(report1.kinds.messages.imported, 3)
    assert.equal(report1.kinds.attachments.imported, 1)
    assert.equal(report1.kinds.notes.imported, 2)
    assert.equal(report1.kinds.cards.imported, 1)
    assert.equal(report1.kinds.memory.imported, 2)
    assert.equal(report1.kinds.routines.imported, 2)
    assert.equal(report1.settings.theme, 'dark')
    assert.equal(report1.settings.lang, 'en')

    // Assert projects.
    const projects = many<Project>(engine.db, 'SELECT * FROM projects ORDER BY created_at')
    assert.equal(projects.length, 2)
    assert.equal(projects[0]!.name, 'Meu App')
    assert.equal(projects[0]!.folder, path.resolve(projectFolder))
    assert.equal(projects[1]!.name, 'Projeto Antigo')

    // Assert conversations (title, project, created_at, archived_at).
    const convs = many<Conversation>(engine.db, "SELECT * FROM conversations WHERE id NOT LIKE 'routine-%' ORDER BY created_at")
    assert.equal(convs.length, 3)
    const mainConv = convs[0]!
    assert.equal(mainConv.title, 'Refatorar login')
    assert.equal(mainConv.project_id, projects[0]!.id)
    assert.equal(mainConv.created_at, t0 + 10_000)
    assert.equal(mainConv.archived_at, null)
    const archConv = convs[1]!
    assert.equal(archConv.title, 'Chat arquivado')
    assert.equal(archConv.archived_at, t0 + 40_000)
    assert.deepEqual([convs[2]!.title, convs[2]!.agent_id, convs[2]!.model], ['Chat desconhecido', 'claude', null])

    // Assert messages order, roles, text, and original timestamps.
    const msgs = many<Message>(engine.db, 'SELECT * FROM messages WHERE conversation_id = ? ORDER BY n', mainConv.id)
    assert.equal(msgs.length, 3)
    assert.deepEqual(msgs.map((m) => m.author), ['person', 'agent', 'person'])
    assert.deepEqual(msgs.map((m) => m.created_at), [t0 + 10_500, t0 + 20_000, t0 + 25_000])
    assert.equal(msgs[1]!.text, 'Login refatorado e testes passando.')
    assert.ok(msgs[1]!.turn_id)

    // Assert attachment copied and linked.
    const atts = many<Attachment>(engine.db, 'SELECT * FROM attachments WHERE message_id = ?', msgs[0]!.id)
    assert.equal(atts.length, 1)
    assert.equal(atts[0]!.name, 'spec.txt')
    assert.equal(fs.readFileSync(atts[0]!.path, 'utf8'), attContent)

    // Assert tool steps imported cleanly on the historical turn.
    const tools = toolRows(engine.db, [msgs[1]!.turn_id!])
    assert.equal(tools.length, 4)
    assert.equal(tools[0]!.name, 'shell')
    assert.equal(tools[0]!.target, 'npm test')
    assert.equal(tools[1]!.verb, 'edit')
    assert.equal(tools[1]!.target, 'src/login.ts')
    assert.equal(tools[2]!.verb, 'search')
    assert.equal(tools[2]!.target, 'oauth pkce rfc')
    assert.equal(tools[3]!.name, 'jira_search')

    // Assert notes copied without overwriting pre-existing different file.
    assert.equal(fs.readFileSync(path.join(geralDir, 'ideia.md'), 'utf8'), '# Ideia já existente\nNão sobrescrever!\n')
    assert.equal(fs.readFileSync(path.join(geralDir, 'ideia (importado).md'), 'utf8'), '# Ideia importada\nConteúdo antigo\n')
    const projVault = openVault({ data: dataDir, chats: chatsDir }, projects[0]!.id)
    const listed = projVault.list({ limit: 100 }, 100)
    assert.ok(listed.notes.some((n) => n.path === 'arquitetura.md'))
    assert.ok(listed.notes.some((n) => n.path === 'kanban/tarefa-1.md'))

    // Assert memory facts imported.
    const memFacts = openMemory(dataDir).list()
    assert.equal(memFacts.length, 2)
    assert.ok(memFacts.some((f) => f.text.includes('TypeScript') && !f.essential))
    assert.ok(memFacts.some((f) => f.text.includes('respostas diretas') && f.essential))

    // Assert routines created with valid cron and enabled flag preserved.
    const routines = many<Routine>(engine.db, 'SELECT * FROM routines ORDER BY name')
    assert.equal(routines.length, 2)
    const paused = routines.find((r) => r.name === 'Checagem pausada')!
    const active = routines.find((r) => r.name === 'Resumo diário')!
    assert.equal(paused.enabled, 0)
    assert.equal(paused.next_at, null)
    assert.equal(paused.schedule, '*/15 * * * *')
    assert.equal(active.enabled, 1)
    assert.ok(active.next_at !== null)
    assert.equal(active.schedule, '0 * * * *')
    const activeConv = one<Conversation>(engine.db, 'SELECT * FROM conversations WHERE id = ?', active.conversation_id)!
    assert.equal(activeConv.project_id, projects[0]!.id)

    // Assert settings updated & report stored in kv.
    assert.equal(engine.state().settings.lang, 'en')
    assert.ok(kvGet(engine.db, 'import:last_report'))
    assert.equal(detect(engine.db, sourceDir).importedBefore, true)

    // Second import run -> idempotent, zero duplicates.
    const snap2 = snapshot(sourceDir, tmp2)
    const report2 = await run(snap2, {
      db: engine.db,
      clock: engine.clock,
      dataDir,
      chatsDir,
    })
    snap2.cleanup()

    assert.equal(report2.kinds.projects.imported, 0)
    assert.equal(report2.kinds.projects.skipped, 2)
    assert.equal(report2.kinds.chats.imported, 0)
    assert.equal(report2.kinds.chats.skipped, 3)
    assert.equal(report2.kinds.messages.imported, 0)
    assert.equal(report2.kinds.attachments.imported, 0)
    assert.equal(report2.kinds.notes.imported, 0)
    assert.equal(report2.kinds.cards.imported, 0)
    assert.equal(report2.kinds.memory.imported, 0)
    assert.equal(report2.kinds.routines.imported, 0)

    assert.equal(many(engine.db, 'SELECT id FROM projects').length, 2)
    assert.equal(many(engine.db, "SELECT id FROM conversations WHERE id NOT LIKE 'routine-%'").length, 3)
    assert.equal(many(engine.db, 'SELECT id FROM messages WHERE conversation_id = ?', mainConv.id).length, 3)
    assert.equal(many(engine.db, 'SELECT id FROM attachments').length, 1)
    assert.equal(many(engine.db, 'SELECT id FROM routines').length, 2)
    assert.equal(openMemory(dataDir).list().length, 2)

    // Source files MUST be byte-identical after both imports (no writes, no WAL/SHM created in source).
    const hashesAfter = hashTree(sourceDir)
    assert.deepEqual(hashesAfter, hashesBefore)
  } finally {
    await engine.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('importer: re-import nests old loose subagent chats, keeps already nested, and leaves orphan as is', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-imp-sub-'))
  const sourceDir = path.join(root, 'source')
  const projectFolder = path.join(root, 'workspace-app')
  const dataDir = path.join(root, 'engine-data')
  const chatsDir = path.join(root, 'engine-chats')

  fs.mkdirSync(sourceDir, { recursive: true })
  fs.mkdirSync(projectFolder, { recursive: true })

  const srcDb = new DatabaseSync(path.join(sourceDir, 'statev2.sqlite'))
  srcDb.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_root TEXT,
      created_at INTEGER,
      deleted_at INTEGER,
      archived_at INTEGER
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      default_provider TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      archived_at INTEGER,
      deleted_at INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      role TEXT,
      created_at INTEGER,
      payload_json TEXT
    );
  `)

  const t0 = Date.UTC(2026, 3, 1, 10, 0, 0)
  srcDb.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'App', projectFolder, t0, null, null)
  const addThread = srcDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  addThread.run('th-parent', 'p1', 'Tarefa principal', 'claudeAgent', t0 + 1000, t0 + 2000, null, null, '{}')
  addThread.run(
    'th-sub-loose',
    'p1',
    'Subagente solto',
    'claudeAgent',
    t0 + 2000,
    t0 + 3000,
    null,
    null,
    JSON.stringify({ lineage: { relationshipToParent: 'subagent', parentThreadId: 'th-parent' } }),
  )
  addThread.run(
    'th-sub-nested',
    'p1',
    'Subagente aninhado',
    'claudeAgent',
    t0 + 3000,
    t0 + 4000,
    null,
    null,
    JSON.stringify({ lineage: { relationshipToParent: 'subagent', parentThreadId: 'th-parent' } }),
  )
  addThread.run(
    'th-sub-orphan',
    'p1',
    'Subagente sem pai',
    'claudeAgent',
    t0 + 4000,
    t0 + 5000,
    null,
    null,
    JSON.stringify({ lineage: { relationshipToParent: 'subagent', parentThreadId: 'th-missing' } }),
  )

  srcDb.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'm-loose-1',
    'th-sub-loose',
    null,
    'user',
    t0 + 2100,
    JSON.stringify({ text: 'Pesquise os arquivos de rota.' }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'm-loose-2',
    'th-sub-loose',
    null,
    'assistant',
    t0 + 2500,
    JSON.stringify({ text: 'Encontrei 3 rotas.' }),
  )
  srcDb.close()

  const hashesBefore = hashTree(sourceDir)
  const clock = fixedClock(Date.UTC(2026, 4, 1, 10, 0, 0))
  const engine = await openEngine({ dataDir, chatsDir, bins: {}, clock })

  try {
    // First import populates mappings.
    const snap1 = snapshot(sourceDir, path.join(root, 'snap-1'))
    const report1 = await run(snap1, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap1.cleanup()
    assert.equal(report1.kinds.chats.imported, 4)
    assert.equal(report1.kinds.chats.reorganized, 0)

    const parentConvId = kvGet<string>(engine.db, 'import:chat:th-parent')!
    const looseConvId = kvGet<string>(engine.db, 'import:chat:th-sub-loose')!
    const nestedConvId = kvGet<string>(engine.db, 'import:chat:th-sub-nested')!
    const orphanConvId = kvGet<string>(engine.db, 'import:chat:th-sub-orphan')!

    // Simulate an old import where th-sub-loose was imported as a loose top-level chat and renamed by the user.
    patch(engine.db, 'conversations', looseConvId, { channel: null, title: 'Título editado pelo usuário' })
    // Give the already-nested chat a distinct task label to verify re-import leaves it untouched.
    const preservedChannel = JSON.stringify({ worker_of: parentConvId, task: 'Tarefa preservada' })
    patch(engine.db, 'conversations', nestedConvId, { channel: preservedChannel })

    const msgsBefore = many<Message>(engine.db, 'SELECT * FROM messages WHERE conversation_id = ? ORDER BY n', looseConvId)
    const seqBefore = one<{ s: number | null }>(engine.db, 'SELECT max(seq) s FROM events')?.s ?? 0

    // Re-import repairs the loose subagent chat without touching user content, keeps already-nested, leaves orphan as is.
    const snap2 = snapshot(sourceDir, path.join(root, 'snap-2'))
    const report2 = await run(snap2, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap2.cleanup()

    assert.equal(report2.kinds.chats.imported, 0)
    assert.equal(report2.kinds.chats.reorganized, 1)
    assert.equal(report2.kinds.chats.skipped, 3)
    assert.equal(report2.kinds.chats.failed, 0)

    const looseAfter = one<Conversation>(engine.db, 'SELECT * FROM conversations WHERE id = ?', looseConvId)!
    assert.deepEqual(JSON.parse(looseAfter.channel!), { worker_of: parentConvId, task: 'Título editado pelo usuário' })
    assert.equal(looseAfter.title, 'Título editado pelo usuário')
    assert.deepEqual(many<Message>(engine.db, 'SELECT * FROM messages WHERE conversation_id = ? ORDER BY n', looseConvId), msgsBefore)

    const changedEvents = many<{ data: string }>(
      engine.db,
      "SELECT data FROM events WHERE seq > ? AND type = 'conversation.changed'",
      seqBefore,
    )
    assert.ok(
      changedEvents.some((e) => (JSON.parse(e.data) as { conversation?: { id?: string } }).conversation?.id === looseConvId),
      'expected conversation.changed event for reorganized subagent chat',
    )

    const nestedAfter = one<Conversation>(engine.db, 'SELECT * FROM conversations WHERE id = ?', nestedConvId)!
    assert.equal(nestedAfter.channel, preservedChannel)

    const orphanAfter = one<Conversation>(engine.db, 'SELECT * FROM conversations WHERE id = ?', orphanConvId)!
    assert.equal(orphanAfter.channel, null)

    // Third run is fully idempotent: nothing reorganized again.
    const snap3 = snapshot(sourceDir, path.join(root, 'snap-3'))
    const report3 = await run(snap3, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap3.cleanup()

    assert.equal(report3.kinds.chats.imported, 0)
    assert.equal(report3.kinds.chats.reorganized, 0)
    assert.equal(report3.kinds.chats.skipped, 4)

    // Source files MUST remain byte-identical.
    assert.deepEqual(hashTree(sourceDir), hashesBefore)
  } finally {
    await engine.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('importer: full production coverage (accounts, pinned/snoozed/worktree/model, subagents table, PRs, guides, viewed, checkpoints, usage, routines webhook, note attachments, settings, keybindings, themes, peers)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-imp-full-'))
  const sourceDir = path.join(root, 'source')
  const projectFolder = path.join(root, 'workspace-main')
  const worktreeFolder = path.join(root, 'worktree-feat')
  const dataDir = path.join(root, 'engine-data')
  const chatsDir = path.join(root, 'engine-chats')

  fs.mkdirSync(sourceDir, { recursive: true })
  fs.mkdirSync(projectFolder, { recursive: true })
  fs.mkdirSync(worktreeFolder, { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'brain', 'personal', 'notes', 'attachments'), { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'brain', 'projects', 'p1', 'notes', 'attachments'), { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'themes'), { recursive: true })

  const srcDb = new DatabaseSync(path.join(sourceDir, 'statev2.sqlite'))
  srcDb.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_root TEXT,
      created_at TEXT,
      deleted_at TEXT,
      archived_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      default_provider TEXT,
      provider_instance_id TEXT,
      created_at TEXT,
      updated_at TEXT,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      child_thread_id TEXT,
      origin TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      role TEXT,
      created_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      provider_instance_id TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      ordinal_within_scope INTEGER NOT NULL,
      status TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE projection_thread_pull_requests (
      thread_id TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      url TEXT NOT NULL,
      source TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      snapshot_json TEXT,
      stack_json TEXT,
      PRIMARY KEY (thread_id, host, repository, number)
    );
    CREATE TABLE pull_request_review_guides (
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      guide_json TEXT NOT NULL,
      PRIMARY KEY (host, repository, number)
    ) WITHOUT ROWID;
    CREATE TABLE pull_request_files_viewed (
      provider TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      viewer TEXT NOT NULL,
      path TEXT NOT NULL,
      revision TEXT,
      viewed_at TEXT NOT NULL,
      PRIMARY KEY (provider, host, repository, number, viewer, path)
    ) WITHOUT ROWID;
    CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      schedule_json TEXT NOT NULL,
      project_id TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_run_at TEXT,
      webhook_token TEXT
    );
    CREATE TABLE peer_environment_links (
      environment_id TEXT PRIMARY KEY,
      secret_name TEXT NOT NULL,
      label TEXT NOT NULL,
      urls_json TEXT NOT NULL,
      access TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `)

  const iso = (offsetSec: number) => new Date(Date.UTC(2026, 3, 10, 12, 0, offsetSec)).toISOString()
  srcDb.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'Main Repo', projectFolder, iso(0), null, null)

  // Main thread using custom provider instance "claude-work", pinned, snoozed, with worktree and payload PR.
  srcDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'th-main',
    'p1',
    'Feature PR',
    'claude-work',
    'claude-work',
    iso(10),
    iso(60),
    null,
    null,
    JSON.stringify({
      providerInstanceId: 'claude-work',
      modelSelection: { instanceId: 'claude-work', model: 'claude-opus-4-6' },
      pinnedAt: iso(20),
      snoozedAt: iso(25),
      snoozedUntil: iso(3600),
      branch: 'feat/login',
      worktreePath: worktreeFolder,
      pullRequests: [
        {
          host: 'github.com',
          repository: 'acme/app',
          number: 42,
          url: 'https://github.com/acme/app/pull/42',
          source: 'created',
          linkedAt: iso(30),
          snapshot: { state: 'OPEN', title: 'Add login', isDraft: true, reviewDecision: 'APPROVED', checksState: 'passing', updatedAt: iso(50), syncedAt: iso(55) },
          stack: null,
        },
      ],
    }),
  )
  // Subagent linked ONLY via orchestration_v2_projection_subagents (no lineage in payload).
  srcDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'th-sub-table',
    'p1',
    'Sub via table',
    'claude-work',
    'claude-work',
    iso(15),
    iso(40),
    null,
    null,
    '{}',
  )
  // Side chat linked via lineage.sideChat = true.
  srcDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'th-side',
    'p1',
    'Side question',
    'claudeAgent',
    'claudeAgent',
    iso(18),
    iso(45),
    null,
    null,
    JSON.stringify({ lineage: { parentThreadId: 'th-main', relationshipToParent: null, sideChat: true }, settledOverride: 'settled' }),
  )

  srcDb.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'sub-1',
    'th-main',
    'run-1',
    'node-1',
    'claude-work',
    'th-sub-table',
    'app_owned',
    'completed',
    iso(40),
    '{}',
  )

  srcDb.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'run-1',
    'th-main',
    1,
    'claude-work',
    'claude-work',
    'completed',
    iso(11),
    iso(35),
    JSON.stringify({ modelSelection: { instanceId: 'claude-work', model: 'claude-opus-4-6' } }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'm1',
    'th-main',
    null,
    'user',
    iso(11),
    JSON.stringify({ text: 'Implemente o login.' }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'm2',
    'th-main',
    'run-1',
    'assistant',
    iso(35),
    JSON.stringify({ text: 'Pronto.' }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'cp-1',
    'th-main',
    'scope-1',
    'run-1',
    'node-1',
    1,
    'captured',
    iso(36),
    JSON.stringify({ beforeRef: 'abc1234', afterRef: 'def5678', root: worktreeFolder, files: 3, added: 20, removed: 5 }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'pt-1',
    'th-main',
    'pth-1',
    'node-1',
    1,
    'completed',
    iso(12),
    iso(35),
    JSON.stringify({
      driver: 'claudeAgent',
      model: 'claude-opus-4-6',
      tokenUsage: { inputTokens: 1200, outputTokens: 450, cachedInputTokens: 300, usedTokens: 1650, costUsd: 0.042 },
    }),
  )
  srcDb.prepare('INSERT INTO projection_thread_pull_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'th-main',
    'gitlab.com',
    'team/service',
    7,
    'https://gitlab.com/team/service/-/merge_requests/7',
    'manual',
    iso(32),
    JSON.stringify({ state: 'OPEN', title: 'MR 7', isDraft: false }),
    null,
  )
  srcDb.prepare('INSERT INTO pull_request_review_guides VALUES (?, ?, ?, ?)').run(
    'github.com',
    'acme/app',
    42,
    JSON.stringify({ headSha: 'def5678', generatedAt: iso(40), stops: [] }),
  )
  srcDb.prepare('INSERT INTO pull_request_files_viewed VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'gitlab',
    'gitlab.com',
    'team/service',
    7,
    'alice',
    'src/index.ts',
    'rev1',
    iso(41),
  )
  srcDb.prepare('INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'rt-1',
    'Nightly audit',
    'Audit dependencies.',
    1,
    JSON.stringify({ type: 'cron', cron: '0 3 * * *' }),
    'p1',
    JSON.stringify({ instanceId: 'claude-work', model: 'sonnet' }),
    iso(5),
    iso(50),
    'wh-secret-token-123',
  )
  srcDb.prepare('INSERT INTO peer_environment_links VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'env-macbook',
    'peer-secret-1',
    'MacBook Pro',
    JSON.stringify(['https://macbook.local:3773']),
    'full-access',
    iso(2),
    iso(86400),
  )
  srcDb.close()

  // Settings, keybindings, themes, brain settings, and vault image attachments.
  fs.writeFileSync(
    path.join(sourceDir, 'settings.json'),
    JSON.stringify({
      theme: 'dark',
      language: 'pt-BR',
      branchNamePrefix: 'dev',
      defaultRuntimeMode: 'full-access',
      automaticGitFetchInterval: 60000,
      reviewGuidesEnabled: true,
      snoozePresets: [{ kind: 'after', minutes: 30 }, { kind: 'at', day: 'tomorrow', time: '09:00' }],
      sourceControlWritingStyle: { mode: 'conventional_commits', customInstructions: 'Be concise', followChangeRequestTemplates: false },
      observability: { otlpTracesUrl: 'http://localhost:4318/v1/traces' },
      defaultModelSelection: { instanceId: 'claude-work', model: 'claude-sonnet-4-6' },
      loadBalancingEnabled: true,
      loadBalancingWeights: { 'claude-work': 100, claudeAgent: 50 },
      providerModelPreferences: { claudeAgent: { hiddenModels: ['old-model'], modelOrder: ['claude-sonnet-4-6'] } },
      providerInstances: {
        claudeAgent: { driver: 'claudeAgent', accentColor: '#ff8800', config: { customModels: [{ id: 'my-claude', name: 'My Claude' }] } },
        'claude-work': { driver: 'claudeAgent', displayName: 'Work Claude', accentColor: '#22aa66', enabled: true, config: { homePath: '/custom/claude-work' } },
      },
      chatWidth: 'wide',
    }),
  )
  fs.writeFileSync(path.join(sourceDir, 'brain', 'settings.json'), JSON.stringify({ memoryCap: 500, injectMemory: true }))
  fs.writeFileSync(path.join(sourceDir, 'keybindings.json'), JSON.stringify([{ key: 'mod+k', command: 'commandPalette.toggle' }]))
  fs.writeFileSync(path.join(sourceDir, 'themes', 'midnight.json'), JSON.stringify({ name: 'Midnight', bg: '#0b0e14' }))
  fs.writeFileSync(path.join(sourceDir, 'brain', 'personal', 'notes', 'attachments', 'diagram.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
  fs.writeFileSync(path.join(sourceDir, 'brain', 'projects', 'p1', 'notes', 'attachments', 'mock.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]))

  const hashesBefore = hashTree(sourceDir)
  const clock = fixedClock(Date.UTC(2026, 4, 1, 10, 0, 0))
  const engine = await openEngine({ dataDir, chatsDir, bins: {}, clock })

  try {
    const det = detect(engine.db, sourceDir)
    assert.equal(det.counts.chats, 1) // only th-main; th-sub-table & th-side are nested
    assert.equal(det.warnings.some((w) => w.includes('claude-work')), false, 'custom provider instance recognized')

    const snap1 = snapshot(sourceDir, path.join(root, 'snap-1'))
    const p1 = plan(snap1)
    assert.deepEqual(p1.counts, det.counts)

    const r1 = await run(snap1, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap1.cleanup()

    assert.equal(r1.kinds.chats.imported, 3)
    assert.equal(r1.extras?.accounts, 1)
    assert.equal(r1.extras?.prs, 2)
    assert.equal(r1.extras?.reviewGuides, 1)
    assert.equal(r1.extras?.prViewed, 1)
    assert.equal(r1.extras?.checkpoints, 0) // the source only names snapshots no repository has
    assert.equal(r1.extras?.usage, 1)
    assert.equal(r1.extras?.keybindings, 1)
    assert.equal(r1.extras?.noteAttachments, 2)
    assert.equal(r1.extras?.themes, 1)
    assert.equal(r1.extras?.peerEnvironments, 1)
    assert.ok((r1.extras?.settingsPrefs ?? 0) >= 6)

    // Verify accounts, login_prefs, provider_models.
    const accounts = many<{ id: string; provider: string; label: string }>(engine.db, 'SELECT id, provider, label FROM accounts')
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0]!.provider, 'claude')
    assert.equal(accounts[0]!.label, 'Work Claude')
    const workPrefs = one<{ weight: number; color: string | null }>(engine.db, 'SELECT weight, color FROM login_prefs WHERE login = ?', accounts[0]!.id)
    assert.equal(workPrefs?.weight, 100)
    assert.equal(workPrefs?.color, '#22aa66')
    const modelRow = one<{ data: string }>(engine.db, 'SELECT data FROM provider_models WHERE provider = ?', 'claude')
    const modelPrefs = JSON.parse(modelRow!.data) as { custom: { id: string }[]; hidden: string[]; order: string[] }
    assert.ok(modelPrefs.custom.some((m) => m.id === 'my-claude'))
    assert.deepEqual(modelPrefs.hidden, ['old-model'])
    assert.deepEqual(modelPrefs.order, ['claude-sonnet-4-6'])

    // Verify conversation metadata & nesting.
    const mainConvId = kvGet<string>(engine.db, 'import:chat:th-main')!
    const mainConv = one<Conversation>(engine.db, 'SELECT * FROM conversations WHERE id = ?', mainConvId)!
    assert.equal(mainConv.pinned_at, Date.parse(iso(20)))
    assert.equal(mainConv.snoozed_at, Date.parse(iso(25)))
    assert.equal(mainConv.snoozed_until, Date.parse(iso(3600)))
    assert.equal(mainConv.model, 'claude-opus-4-6')
    assert.equal(mainConv.account_id, accounts[0]!.id)
    assert.equal(mainConv.cwd, path.resolve(worktreeFolder))
    assert.deepEqual(JSON.parse(mainConv.worktree!), { branch: 'feat/login', base: 'HEAD', path: worktreeFolder })

    const subTableConv = one<Conversation>(engine.db, 'SELECT * FROM conversations WHERE id = ?', kvGet<string>(engine.db, 'import:chat:th-sub-table')!)!
    assert.equal((JSON.parse(subTableConv.channel!) as { worker_of: string }).worker_of, mainConvId)
    const sideConv = one<Conversation>(engine.db, 'SELECT * FROM conversations WHERE id = ?', kvGet<string>(engine.db, 'import:chat:th-side')!)!
    assert.equal((JSON.parse(sideConv.channel!) as { worker_of: string }).worker_of, mainConvId)
    // Imported chats carry the import time (idle time for auto-settle starts there); a settle from production carries over.
    assert.ok(mainConv.imported_at != null)
    assert.equal(mainConv.settled_at, null)
    assert.equal(sideConv.settled_at, sideConv.imported_at)
    assert.ok(sideConv.settled_at != null)

    // Verify PR links, review guides, viewed files, checkpoints, usage.
    const prs = many<{ repo: string; number: number; title: string | null; draft: number | null }>(engine.db, 'SELECT repo, number, title, draft FROM conv_prs WHERE conversation_id = ? ORDER BY number', mainConvId)
    assert.equal(prs.length, 2)
    assert.equal(prs[0]!.repo, 'gitlab.com/team/service')
    assert.equal(prs[1]!.repo, 'acme/app')
    assert.equal(prs[1]!.draft, 1)
    assert.ok(one(engine.db, 'SELECT 1 FROM pr_review_guides WHERE repo = ? AND number = ?', 'acme/app', 42))
    assert.ok(one(engine.db, 'SELECT 1 FROM pr_viewed WHERE repo = ? AND number = ? AND path = ?', 'gitlab.com/team/service', 7, 'src/index.ts'))
    const cps = many<{ state: string; skip: string; before: string | null; after: string | null; files: number }>(engine.db, 'SELECT state, skip, before, after, files FROM checkpoints')
    assert.equal(cps.length, 1)
    assert.deepEqual([cps[0]!.state, cps[0]!.skip, cps[0]!.before, cps[0]!.after], ['skipped', 'imported', null, null])
    assert.equal(cps[0]!.files, 3)
    const usage = many<{ input: number; output: number; cost_usd: number }>(engine.db, 'SELECT input, output, cost_usd FROM usage')
    assert.equal(usage.length, 1)
    assert.equal(usage[0]!.input, 900, 'the source counts cache reads inside its input; a row here does not')
    assert.equal(usage[0]!.cost_usd, 0.042)

    // Verify routine webhook_token, last_at, and custom provider resolution.
    const rt = one<Routine>(engine.db, 'SELECT * FROM routines')!
    assert.equal(rt.webhook_token, 'wh-secret-token-123')
    assert.equal(rt.last_at, Date.parse(iso(50)))

    // Verify settings, keybindings, themes, note attachments, peer environments.
    const st = engine.state().settings
    assert.equal(st.worktreePrefix, 'dev/')
    assert.equal(st.prefs?.defaultRuntimeMode, 'full')
    assert.equal(st.prefs?.automaticGitFetchInterval, 60)
    assert.equal(st.prefs?.reviewGuidesEnabled, true)
    assert.equal(st.prefs?.defaultModelSelection, 'claude:claude-sonnet-4-6')
    assert.equal(st.prefs?.snoozePresets, '30m, tomorrow 09:00')
    assert.deepEqual(kvGet(engine.db, 'keybindings'), [{ key: 'mod+k', command: 'commandPalette.toggle' }])
    assert.ok(fs.existsSync(path.join(dataDir, 'themes', 'midnight.json')))
    assert.ok(fs.existsSync(path.join(brainDir(chatsDir, 'geral'), 'attachments', 'diagram.png')))
    const projId = kvGet<string>(engine.db, 'import:project:p1')!
    assert.ok(fs.existsSync(path.join(brainDir(chatsDir, projId), 'attachments', 'mock.png')))
    assert.equal((kvGet<unknown[]>(engine.db, 'import:peer_environments') ?? []).length, 1)

    // Second run must be completely idempotent (zero new imports, source untouched).
    const snap2 = snapshot(sourceDir, path.join(root, 'snap-2'))
    const r2 = await run(snap2, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap2.cleanup()
    assert.equal(r2.kinds.chats.imported, 0)
    assert.equal(r2.extras?.accounts, 0)
    assert.equal(r2.extras?.prs, 0)
    assert.equal(r2.extras?.reviewGuides, 0)
    assert.equal(r2.extras?.prViewed, 0)
    assert.equal(r2.extras?.checkpoints, 0)
    assert.equal(r2.extras?.usage, 0)
    assert.equal(r2.extras?.keybindings, 0)
    assert.equal(r2.extras?.noteAttachments, 0)
    assert.equal(r2.extras?.themes, 0)
    assert.equal(r2.extras?.peerEnvironments, 0)
    assert.deepEqual(hashTree(sourceDir), hashesBefore)
  } finally {
    await engine.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('importer: production schemas (turn_files, todos, turnTokenUsage, routineNotify, vaultProposals, project meta, backgroundActivity)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-imp-prod-'))
  const sourceDir = path.join(root, 'source')
  const projectFolder = path.join(root, 'repo-prod')
  const dataDir = path.join(root, 'engine-data')
  const chatsDir = path.join(root, 'engine-chats')

  fs.mkdirSync(sourceDir, { recursive: true })
  fs.mkdirSync(projectFolder, { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'secrets'), { recursive: true })
  fs.mkdirSync(path.join(sourceDir, 'brain', 'personal', 'notes'), { recursive: true })

  const iso = (s: number) => new Date(Date.UTC(2026, 3, 15, 9, 0, s)).toISOString()

  const srcDb = new DatabaseSync(path.join(sourceDir, 'statev2.sqlite'))
  srcDb.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_root TEXT,
      scripts_json TEXT,
      default_model_selection_json TEXT,
      default_thread_env_mode TEXT,
      auto_pull INTEGER,
      project_icon_json TEXT,
      pinned_at TEXT,
      archived_at TEXT,
      created_at TEXT,
      deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      default_provider TEXT,
      created_at TEXT,
      updated_at TEXT,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      role TEXT,
      created_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_plans (
      plan_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      kind TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_checkpoint_scopes (
      scope_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      run_id TEXT,
      status TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      schedule_json TEXT NOT NULL,
      project_id TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_run_at TEXT,
      webhook_token TEXT
    );
  `)

  srcDb
    .prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      'p-prod',
      'Prod Repo',
      projectFolder,
      JSON.stringify([{ id: 's1', name: 'Test', command: 'npm test' }]),
      JSON.stringify({ provider: 'claudeAgent', model: 'claude-sonnet-4-6' }),
      'worktree',
      1,
      JSON.stringify({ emoji: '🚀' }),
      iso(1),
      null,
      iso(0),
      null,
    )

  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('th-1', 'p-prod', 'Build feature', 'claudeAgent', iso(10), iso(90), null, null, '{}')

  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('run-1', 'th-1', 1, 'claudeAgent', 'completed', iso(11), iso(80), '{}')

  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)')
    .run('m-u1', 'th-1', null, 'user', iso(11), JSON.stringify({ text: 'Run checks' }))
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)')
    .run('m-sys', 'th-1', null, 'system', iso(12), JSON.stringify({ text: 'Internal notice' }))
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)')
    .run('m-a1', 'th-1', 'run-1', 'assistant', iso(80), JSON.stringify({ text: 'Done!' }))

  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_plans VALUES (?, ?, ?, ?, ?, ?)')
    .run(
      'plan-1',
      'th-1',
      'run-1',
      'todo_list',
      iso(50),
      JSON.stringify({ steps: [{ text: 'Write tests', status: 'completed' }, { text: 'Ship release', status: 'in_progress' }] }),
    )

  // Mix of non-tool timeline items (must be skipped from tool_calls) and real tool items.
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('it-1', 'th-1', 'run-1', 1, 'user_message', 'completed', JSON.stringify({ text: 'Run checks' }))
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('it-2', 'th-1', 'run-1', 2, 'command_execution', 'completed', JSON.stringify({ input: 'npm test', output: 'ok', exitCode: 0 }))
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('it-3', 'th-1', 'run-1', 3, 'file_change', 'completed', JSON.stringify({ fileName: 'src/app.ts', additions: 12, deletions: 3 }))
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('it-4', 'th-1', 'run-1', 4, 'web_search', 'completed', JSON.stringify({ patterns: ['node sqlite'] }))
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('it-5', 'th-1', 'run-1', 5, 'assistant_message', 'completed', JSON.stringify({ text: 'Done!' }))
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('it-6', 'th-1', 'run-1', 6, 'checkpoint', 'completed', JSON.stringify({ ref: 'commit-before' }))

  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_checkpoint_scopes VALUES (?, ?, ?)')
    .run('scope-main', 'th-1', JSON.stringify({ cwd: projectFolder }))
  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_checkpoints VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(
      'cp-prod-1',
      'th-1',
      'scope-main',
      'run-1',
      'captured',
      iso(79),
      JSON.stringify({
        ref: 'sha-before-1',
        files: [
          { path: 'src/app.ts', kind: 'modified', additions: 12, deletions: 3 },
          { path: 'src/new.ts', kind: 'added', additions: 25, deletions: 0 },
        ],
        filesTotal: { count: 2, additions: 37, deletions: 3 },
      }),
    )

  srcDb
    .prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?)')
    .run(
      'pt-prod-1',
      'th-1',
      iso(12),
      iso(78),
      JSON.stringify({
        nativeTurnRef: { driver: 'claudeAgent' },
        turnTokenUsage: { inputTokens: 2000, outputTokens: 500, cachedInputTokens: 400, cacheCreationTokens: 100, models: ['claude-sonnet-4-6'] },
        tokenUsage: { usedTokens: 2400 },
      }),
    )

  srcDb
    .prepare('INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      'rt-webhook',
      'Deploy hook',
      'Check deployment status.',
      1,
      JSON.stringify({ type: 'webhook' }),
      'p-prod',
      JSON.stringify({ provider: 'claudeAgent', model: 'sonnet' }),
      iso(5),
      null,
      'wh-tok-xyz',
    )
  srcDb.close()

  const secretUrl = 'https://hooks.slack.com/services/T000/B000/SECRET_TOKEN_XYZ'
  fs.writeFileSync(
    path.join(sourceDir, 'secrets', 'routine-notify.bin'),
    JSON.stringify({ 'rt-webhook': { target: 'slack', on: 'failure', url: secretUrl } }),
  )

  // Production personal vault index.sqlite with a pending proposal.
  const idxDb = new DatabaseSync(path.join(sourceDir, 'brain', 'personal', 'index.sqlite'))
  idxDb.exec(`
    CREATE TABLE proposals (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL,
      content TEXT NOT NULL,
      base_hash TEXT,
      agent_id TEXT NOT NULL,
      thread_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    );
  `)
  idxDb
    .prepare('INSERT INTO proposals (id, path, content, base_hash, agent_id, thread_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(10, 'architecture/notes.md', '# Architecture\nDetails here.', null, 'claude', 'th-1', 'pending', Date.UTC(2026, 3, 15, 9, 5, 0))
  idxDb
    .prepare('INSERT INTO proposals (id, path, content, base_hash, agent_id, thread_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(11, 'architecture/old.md', '# Already rejected', null, 'claude', 'th-1', 'rejected', Date.UTC(2026, 3, 15, 9, 4, 0))
  idxDb.close()

  // Production memory.sqlite with agent-authored fact.
  const memDb = new DatabaseSync(path.join(sourceDir, 'brain', 'memory.sqlite'))
  memDb.exec(`
    CREATE TABLE facts (
      id INTEGER PRIMARY KEY,
      text TEXT NOT NULL,
      author_kind TEXT NOT NULL,
      essential INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `)
  memDb.prepare('INSERT INTO facts (text, author_kind, essential, created_at) VALUES (?, ?, ?, ?)').run('Prefers strict TypeScript.', 'agent', 1, Date.UTC(2026, 3, 15, 8, 0, 0))
  memDb.close()

  fs.writeFileSync(path.join(sourceDir, 'brain', 'settings.json'), JSON.stringify({ memoryCap: 350 }))
  fs.writeFileSync(
    path.join(sourceDir, 'settings.json'),
    JSON.stringify({
      backgroundActivity: {
        profile: 'battery-saver',
        overrides: { automaticGitFetchInterval: 120000, providerHealthRefreshInterval: 600000 },
      },
      favorites: [{ provider: 'claudeAgent', model: 'claude-sonnet-4-6' }],
      projectSettingsOverrides: { 'p-prod': { defaultAutoPull: true } },
      teamName: 'Core Team',
    }),
  )

  const hashesBefore = hashTree(sourceDir)
  const clock = fixedClock(Date.UTC(2026, 4, 1, 10, 0, 0))
  const engine = await openEngine({ dataDir, chatsDir, bins: {}, clock })

  try {
    const det = detect(engine.db, sourceDir)
    assert.equal(det.counts.messages, 2, 'detect ignores system role messages just like plan/run')

    const snap1 = snapshot(sourceDir, path.join(root, 'snap-1'))
    const planned = plan(snap1)
    assert.deepEqual(planned.counts, det.counts)

    const r1 = await run(snap1, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap1.cleanup()

    assert.equal(r1.extras?.routineNotify, 1)
    assert.equal(r1.extras?.vaultProposals, 1)
    assert.equal(r1.extras?.checkpoints, 0) // the source only names snapshots no repository has
    assert.equal(r1.extras?.usage, 1)

    // Verify tool_calls only has the 3 real tools with accurate targets and diff stats.
    const turn = one<{ id: string; todos: string | null }>(engine.db, 'SELECT id, todos FROM turns')!
    assert.deepEqual(JSON.parse(turn.todos!), [
      { text: 'Write tests', state: 'done' },
      { text: 'Ship release', state: 'active' },
    ])
    const tools = toolRows(engine.db, [turn.id])
    assert.equal(tools.length, 3)
    assert.equal(tools[0]!.target, 'npm test')
    assert.equal(tools[1]!.target, 'src/app.ts')
    assert.equal(tools[1]!.added, 12)
    assert.equal(tools[1]!.removed, 3)
    assert.equal(tools[2]!.target, 'node sqlite')

    // Verify checkpoint root from scope + turn_files rows.
    const cp = one<{ root: string; before: string | null; files: number; added: number; removed: number }>(
      engine.db,
      'SELECT root, before, files, added, removed FROM checkpoints WHERE turn_id = ?',
      turn.id,
    )!
    assert.equal(cp.root, projectFolder)
    assert.equal(cp.before, null)
    assert.equal(cp.files, 2)
    assert.equal(cp.added, 37)
    assert.equal(cp.removed, 3)
    const turnFiles = many<{ path: string; status: string; added: number; removed: number }>(
      engine.db,
      'SELECT path, status, added, removed FROM turn_files WHERE turn_id = ? ORDER BY path',
      turn.id,
    ).map((r) => ({ ...r }))
    assert.deepEqual(turnFiles, [
      { path: 'src/app.ts', status: 'M', added: 12, removed: 3 },
      { path: 'src/new.ts', status: 'A', added: 25, removed: 0 },
    ])

    // Verify usage from turnTokenUsage.
    const u = one<{ input: number; output: number; cache_read: number; cache_write: number; context_tokens: number; model: string }>(
      engine.db,
      'SELECT input, output, cache_read, cache_write, context_tokens, model FROM usage',
    )!
    assert.equal(u.input, 1500)
    assert.equal(u.cache_write, 100)
    assert.equal(u.output, 500)
    assert.equal(u.cache_read, 400)
    assert.equal(u.context_tokens, 2400)
    assert.equal(u.model, 'claude-sonnet-4-6')

    // Verify webhook-only routine has next_at = null, notify imported ('failure' -> 'failures'), and raw URL never leaked to events.
    const rt = one<Routine>(engine.db, 'SELECT * FROM routines')!
    assert.equal(rt.schedule, '0 0 31 2 *')
    assert.equal(rt.next_at, null)
    assert.deepEqual(JSON.parse(rt.notify!), { target: 'slack', url: secretUrl, on: 'failures' })
    const leaked = one(engine.db, 'SELECT 1 FROM events WHERE data LIKE ?', '%SECRET_TOKEN_XYZ%')
    assert.equal(leaked, undefined, 'routine notify URL must never appear in events')

    // Verify vault proposal imported into geral vault with mapped conversationId.
    const mainConvId = kvGet<string>(engine.db, 'import:chat:th-1')!
    const vault = openVault({ data: dataDir, chats: chatsDir }, 'geral')
    const proposals = vault.proposals('pending')
    assert.equal(proposals.length, 1)
    assert.equal(proposals[0]!.path, 'architecture/notes.md')
    assert.equal(proposals[0]!.conversationId, mainConvId)

    // Verify agent-authored memory fact preserved.
    const facts = openMemory(dataDir).list()
    assert.equal(facts.length, 1)
    assert.equal(facts[0]!.author.kind, 'agent')
    assert.equal(facts[0]!.essential, true)

    // Verify backgroundActivity, favorites, extraSettings, and project metadata.
    const st = engine.state().settings
    assert.equal(st.prefs?.backgroundActivityProfile, 'battery-saver')
    assert.equal(st.prefs?.automaticGitFetchInterval, 120)
    assert.equal(st.prefs?.providerHealthRefreshInterval, 600)
    assert.equal((kvGet<unknown[]>(engine.db, 'import:model_favorites') ?? []).length, 1)
    assert.equal(kvGet<{ teamName?: string }>(engine.db, 'import:extra_settings')?.teamName, 'Core Team')
    const projId = kvGet<string>(engine.db, 'import:project:p-prod')!
    const projMeta = kvGet<{ autoPull?: boolean; scripts?: unknown[]; overrides?: Record<string, unknown> }>(
      engine.db,
      `import:project_meta:${projId}`,
    )
    assert.equal(projMeta?.autoPull, true)
    assert.equal(projMeta?.scripts?.length, 1)
    assert.deepEqual(projMeta?.overrides, { defaultAutoPull: true })

    // Second run must be completely idempotent and leave source untouched.
    const snap2 = snapshot(sourceDir, path.join(root, 'snap-2'))
    const r2 = await run(snap2, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap2.cleanup()
    assert.equal(r2.extras?.routineNotify, 0)
    assert.equal(r2.extras?.vaultProposals, 0)
    assert.equal(vault.proposals('pending').length, 1)
    assert.deepEqual(hashTree(sourceDir), hashesBefore)
  } finally {
    await engine.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('importer: rescues deleted custom provider instances and converts legacy server/client settings', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-imp-legacy-'))
  const sourceDir = path.join(root, 'source')
  const projectFolder = path.join(root, 'repo-legacy')
  const dataDir = path.join(root, 'engine-data')
  const chatsDir = path.join(root, 'engine-chats')

  fs.mkdirSync(sourceDir, { recursive: true })
  fs.mkdirSync(projectFolder, { recursive: true })

  const iso = (s: number) => new Date(Date.UTC(2026, 3, 20, 14, 0, s)).toISOString()

  const srcDb = new DatabaseSync(path.join(sourceDir, 'statev2.sqlite'))
  srcDb.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_root TEXT,
      created_at TEXT,
      deleted_at TEXT,
      archived_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      default_provider TEXT,
      provider_instance_id TEXT,
      created_at TEXT,
      updated_at TEXT,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      role TEXT,
      created_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      schedule_json TEXT NOT NULL,
      project_id TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `)

  srcDb.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)').run('p-leg', 'Legacy Repo', projectFolder, iso(0), null, null)
  // Custom instance "claude-retired" was deleted from settings.json, but default_provider still identifies claudeAgent.
  srcDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'th-rescued',
    'p-leg',
    'Retired instance chat',
    'claudeAgent',
    'claude-retired',
    iso(10),
    iso(30),
    null,
    null,
    JSON.stringify({ providerInstanceId: 'claude-retired', modelSelection: { instanceId: 'claude-retired', model: 'sonnet' } }),
  )
  srcDb.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(
    'm-r1',
    'th-rescued',
    null,
    'user',
    iso(12),
    JSON.stringify({ text: 'Keep this thread.' }),
  )
  srcDb.prepare('INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'rt-rescued',
    'Retired instance routine',
    'Check build status.',
    1,
    JSON.stringify({ type: 'fixed_time', timeOfDay: '07:30' }),
    'p-leg',
    JSON.stringify({ instanceId: 'claude-retired', provider: 'claudeAgent', model: 'sonnet' }),
    iso(5),
  )
  srcDb.exec(`ALTER TABLE scheduled_tasks ADD COLUMN gate_script TEXT; UPDATE scheduled_tasks SET gate_script = 'node evil.js'`)
  srcDb.close()

  fs.writeFileSync(
    path.join(sourceDir, 'settings.json'),
    JSON.stringify({
      defaultTheme: 'midnight',
      responseStreamingMode: 'token',
      sourceControlWritingStyle: 'Always write short imperative titles.',
      defaultProjectScripts: [{ id: 's1', name: 'Build', command: 'npm run build' }],
      worktreesDirectory: '/custom/worktrees',
      projectAutoPullOverrides: { 'p-leg': true },
      projectAgentBrowserAccessOverrides: { 'p-leg': false },
      diffFilesCollapsed: false,
      confirmQuit: false,
      speechCustomWords: ['OpenWizard', 'SQLite'],
      speechPostProcessingPrompt: { mode: 'custom', customInstructions: 'Preserve code identifiers.' },
      browserDefaultZoomFactor: 1.25,
      browserRecordingFrameRate: 60,
      snapShotShortcut: { kind: 'modifier-pair', modifier: 'control' },
    }),
  )

  const hashesBefore = hashTree(sourceDir)
  const clock = fixedClock(Date.UTC(2026, 4, 1, 10, 0, 0))
  const engine = await openEngine({ dataDir, chatsDir, bins: {}, clock })

  try {
    const det = detect(engine.db, sourceDir)
    assert.equal(det.counts.chats, 1)
    assert.equal(det.counts.messages, 1)
    assert.equal(det.warnings.some((w) => w.includes('claude-retired')), false)

    const snap = snapshot(sourceDir, path.join(root, 'snap-1'))
    const planned = plan(snap)
    assert.deepEqual(planned.counts, det.counts)

    const report = await run(snap, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap.cleanup()

    assert.equal(report.kinds.chats.imported, 1)
    assert.equal(report.kinds.messages.imported, 1)
    assert.equal(report.kinds.routines.imported, 1)
    // A command that decided when it ran never comes along: the routine waits for the person.
    assert.deepEqual(many<Routine>(engine.db, 'SELECT * FROM routines').map((r) => [r.enabled, r.next_at]), [[0, null]])
    assert.ok(report.warnings.some((w) => w.includes('Retired instance routine') && w.includes('comando')), report.warnings.join('\n'))
    assert.equal(many(engine.db, `SELECT 1 FROM kv WHERE value LIKE '%evil%'`).length, 0)

    const st = engine.state().settings
    assert.equal(st.prefs?.responseStreamingMode, 'live')
    assert.equal(st.prefs?.sourceControlWritingStyleMode, 'custom')
    assert.equal(st.prefs?.sourceControlWritingInstructions, 'Always write short imperative titles.')

    const clientPrefs = kvGet<Record<string, unknown>>(engine.db, 'import:client_settings')
    assert.equal(clientPrefs?.diffFilesCollapsed, 'expanded')
    assert.equal(clientPrefs?.browserDefaultZoomFactor, '1.25')
    // Settings the app does not follow are not brought over.
    for (const gone of ['speechCustomWords', 'confirmQuit', 'speechPostProcessingMode', 'speechPostProcessingInstructions', 'browserRecordingFrameRate', 'snapShotShortcut'])
      assert.equal(clientPrefs?.[gone], undefined, gone)

    const extra = kvGet<Record<string, unknown>>(engine.db, 'import:extra_settings')
    assert.equal(extra?.defaultTheme, 'midnight')
    assert.equal(extra?.worktreesDirectory, '/custom/worktrees')
    assert.equal(Array.isArray(extra?.defaultProjectScripts), true)

    const projId = kvGet<string>(engine.db, 'import:project:p-leg')!
    const projMeta = kvGet<{ overrides?: Record<string, unknown> }>(engine.db, `import:project_meta:${projId}`)
    assert.deepEqual(projMeta?.overrides, { enableAgentBrowserAccess: false, defaultAutoPull: true })

    // Re-run stays idempotent and source remains byte-identical.
    const snap2 = snapshot(sourceDir, path.join(root, 'snap-2'))
    const report2 = await run(snap2, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap2.cleanup()
    assert.equal(report2.kinds.chats.imported, 0)
    assert.equal(report2.kinds.routines.imported, 0)
    assert.deepEqual(hashTree(sourceDir), hashesBefore)
  } finally {
    await engine.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('importer: imports two antigravity instances with separate state dirs, seals apiKey with secretFile, and skips disabled acpRegistry', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-imp-agy-'))
  const sourceDir = path.join(root, 'source')
  const dataDir = path.join(root, 'engine-data')
  const chatsDir = path.join(root, 'engine-chats')

  const agyHash = (id: string) => createHash('sha256').update(id).digest('hex')
  const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url')

  const srcAgy1 = path.join(sourceDir, 'providers', 'antigravity', agyHash('antigravity'), 'antigravity-acp')
  const srcAgy2 = path.join(sourceDir, 'providers', 'antigravity', agyHash('antigravity_2'), 'antigravity-acp')
  fs.mkdirSync(srcAgy1, { recursive: true })
  fs.mkdirSync(srcAgy2, { recursive: true })
  fs.writeFileSync(path.join(srcAgy1, 'acp_token.json'), '{"access_token":"token-principal"}')
  fs.writeFileSync(path.join(srcAgy2, 'acp_token.json'), '{"access_token":"token-secundario"}')

  // Production redacted secret stored under secrets/provider-config-*.bin.
  const secretKeyVal = 'AIza-test-antigravity-secret-999'
  const secretName = `provider-config-${b64u('antigravity')}-${b64u('antigravity')}-${b64u('apiKey')}.bin`
  fs.mkdirSync(path.join(sourceDir, 'secrets'), { recursive: true })
  fs.writeFileSync(path.join(sourceDir, 'secrets', secretName), secretKeyVal, 'utf8')

  fs.writeFileSync(
    path.join(sourceDir, 'settings.json'),
    JSON.stringify({
      providerInstances: {
        opencode: { driver: 'opencode', displayName: 'OpenCode', enabled: true },
        claudeAgent: { driver: 'claudeAgent', displayName: 'Claude', enabled: true },
        antigravity: {
          driver: 'antigravity',
          displayName: 'Antigravity Principal',
          enabled: true,
          config: { apiKey: '••••••', authMethod: 'agent-platform' },
        },
        antigravity_2: {
          driver: 'antigravity',
          displayName: 'Antigravity Secundário',
          enabled: true,
          config: {},
        },
        acp_registry_disabled: {
          driver: 'acpRegistry',
          displayName: 'Disabled Registry Entry',
          enabled: false,
        },
      },
    }),
  )

  const hashesBefore = hashTree(sourceDir)
  const clock = fixedClock(Date.UTC(2026, 4, 1, 10, 0, 0))
  useSecretKey(randomBytes(32))
  const engine = await openEngine({
    dataDir,
    chatsDir,
    bins: { antigravity: { command: process.execPath, args: [] } },
    clock,
  })

  try {
    const snap1 = snapshot(sourceDir, path.join(root, 'snap-1'))
    const report1 = await run(snap1, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap1.cleanup()

    assert.equal(report1.extras?.providerInstances, 4)

    // Verify apiKey is sealed on disk with secretFile (never plain text) and unseals back cleanly.
    const keysPath = path.join(dataDir, 'keys.json')
    const rawKeys = fs.readFileSync(keysPath, 'utf8')
    assert.equal(isSealed(rawKeys), true, 'keys.json must be sealed when a secret key is active')
    assert.equal(rawKeys.includes(secretKeyVal), false, 'plain apiKey must never appear in sealed keys.json')
    const unsealed = JSON.parse(readSecretFile(keysPath)!) as Record<string, string>
    assert.equal(unsealed['provider:default:antigravity'], secretKeyVal)
    assert.equal(kvGet<string>(engine.db, 'import:antigravity_auth:default:antigravity'), 'agent-platform')

    // Verify both Antigravity instances have separate state directories with their own tokens.
    const defaultHome = defaultAntigravityHome({ chatsDir })
    const accounts = many<Account>(engine.db, "SELECT * FROM accounts WHERE provider = 'antigravity'")
    assert.equal(accounts.length, 1)
    const agy2 = accounts[0]!
    assert.equal(agy2.label, 'Antigravity Secundário')
    const agy2Home = accountHome({ chatsDir }, agy2.id)
    assert.notEqual(path.resolve(defaultHome), path.resolve(agy2Home))
    assert.equal(
      fs.readFileSync(path.join(defaultHome, 'antigravity-acp', 'acp_token.json'), 'utf8'),
      '{"access_token":"token-principal"}',
    )
    assert.equal(
      fs.readFileSync(path.join(agy2Home, 'antigravity-acp', 'acp_token.json'), 'utf8'),
      '{"access_token":"token-secundario"}',
    )

    // Default Antigravity custom displayName preserved on ProviderStatus.
    const agyProvider = engine.state().providers.find((p) => p.id === 'antigravity')
    assert.equal(agyProvider?.label, 'Antigravity Principal')

    // Refreshing providers marks the second Antigravity account authenticated via its copied GEMINI_HOME.
    await engine.refreshProviders?.()
    const agy2View = engine.state().accounts?.find((a) => a.id === agy2.id)
    assert.equal(agy2View?.login, 'ok')
    assert.equal(agy2View?.plan, 'Google')

    // Idempotent second run and source directory remains byte-identical.
    const snap2 = snapshot(sourceDir, path.join(root, 'snap-2'))
    const report2 = await run(snap2, { db: engine.db, clock: engine.clock, dataDir, chatsDir })
    snap2.cleanup()
    assert.equal(report2.extras?.providerInstances, 0)
    assert.equal(many<Account>(engine.db, "SELECT * FROM accounts WHERE provider = 'antigravity'").length, 1)
    assert.deepEqual(hashTree(sourceDir), hashesBefore)
  } finally {
    await engine.close()
    useSecretKey(null)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('importer: no copy of the source stays behind, neither from a killed import nor from one that fails', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'import-copy-'))
  const dataDir = path.join(root, 'data')
  const sourceDir = path.join(root, 'source')
  const copy = path.join(dataDir, 'import-tmp')
  fs.mkdirSync(copy, { recursive: true })
  fs.writeFileSync(path.join(copy, 'statev2.sqlite'), 'every chat')
  fs.mkdirSync(sourceDir)
  fs.writeFileSync(path.join(sourceDir, 'statev2.sqlite'), 'not a database')
  const engine = await openEngine({ dataDir, chatsDir: path.join(root, 'chats'), bins: {}, clock: fixedClock(Date.now()) })
  try {
    assert.equal(fs.existsSync(copy), false, 'the start removes it')
    const post = importRoutes.find((r) => r.method === 'POST')!
    const ctx = { db: engine.db, engine, dirs: { data: dataDir, chats: path.join(root, 'chats') } }
    await post.run(ctx as never, null as never, null as never, null as never, { path: sourceDir })
    const status = await importRoutes.find((r) => r.method === 'GET' && r.path.test('/api/import/status'))!.run(ctx as never, null as never, null as never, null as never, null)
    assert.equal((status as { body: { phase: string } }).body.phase, 'error')
    assert.equal(fs.existsSync(copy), false, 'a failed import removes it')
  } finally {
    await engine.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
