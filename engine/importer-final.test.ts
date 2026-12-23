// The final move of someone's data: an invented source with every kind the importer takes, in the shapes that go wrong (a
// source in WAL mode, odd names, long chats, files named badly, an AI nobody knows). What arrives is compared item by item
// with what was put in; then again after a second run, into a home already in use, and after imports killed halfway.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import type { ImportReport } from '../shared/import.js'
import { openMemory } from './brain/memory.js'
import { openVault } from './brain/vault.js'
import { fixedClock } from './clock.js'
import { openEngine } from './engine.js'
import { clearImportCopy, detect, plan, run, snapshot } from './importer.js'
import { kvGet, many, one } from './rows.js'
import { brainDir } from './store.js'

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')
const T0 = Date.UTC(2026, 1, 3, 9, 0, 0)
const iso = (s: number): string => new Date(T0 + s * 1000).toISOString()
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0)

/** Every file under a folder: relative path -> hash. A file the import left there shows up as one more. */
function tree(dir: string): Record<string, string> {
  if (!fs.existsSync(dir)) return {}
  return Object.fromEntries(
    fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath, e.name)).sort()
      .map((f) => [path.relative(dir, f).replaceAll('\\', '/'), sha(fs.readFileSync(f))]))
}

const LONG = 1500
const PLAN = '# Plano\n\n1. Trocar o botão\n2. Testar à mão'
const BIG_NOTE = `# Nota grande\n${'linha com ação e coração\n'.repeat(30_000)}`

interface Src { root: string; dir: string; folder: (name: string) => string }

function buildSource(root: string, long = LONG): Src {
  const dir = path.join(root, 'origem é ç #1')
  const folder = (name: string): string => path.join(root, 'pastas', name)
  const write = (rel: string, data: string | Buffer): void => {
    const f = path.join(dir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, data)
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(folder('Café & Ação 日本'), { recursive: true })
  fs.mkdirSync(folder('arquivado'), { recursive: true })

  // The old app keeps its database in WAL mode; closing it leaves one file whose header still says so.
  const db = new DatabaseSync(path.join(dir, 'statev2.sqlite'))
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, created_at TEXT, deleted_at TEXT, archived_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT, provider_instance_id TEXT,
      created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, provider TEXT, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, title TEXT, prompt TEXT, enabled INTEGER, schedule_json TEXT, project_id TEXT, model_selection_json TEXT, created_at TEXT, deleted_at TEXT);`)
  const row = (table: string, ...v: (string | number | null)[]): void => void db.prepare(`INSERT INTO ${table} VALUES (${v.map(() => '?').join(', ')})`).run(...v)
  const project = (id: string, title: string, at: string, deleted: string | null = null, archived: string | null = null): void =>
    row('projection_projects', id, title, at, iso(0), deleted, archived)
  project('p-main', 'Café & Ação 日本 🚀', folder('Café & Ação 日本'))
  project('p-arch', 'Arquivado', folder('arquivado'), null, iso(50))
  project('p-gone', "Pasta d'água sumida", folder('não existe'))
  project('p-noroot', 'Sem pasta', '')
  project('p-del', 'Apagado', folder('apagado'), iso(60))

  const thread = (id: string, projectId: string | null, title: string, provider: string, archived: string | null = null, deleted: string | null = null, payload: object = {}): void =>
    row('orchestration_v2_projection_threads', id, projectId, title, provider, provider, iso(1), iso(2), archived, deleted, JSON.stringify(payload))
  const message = (id: string, threadId: string, role: string, at: number, text: string, attachments: object[] = [], runId: string | null = null): void =>
    row('orchestration_v2_projection_messages', id, threadId, runId, role, iso(at), JSON.stringify({ text, attachments }))
  db.exec('BEGIN')
  thread('t-long', 'p-main', 'Conversa longa', 'claudeAgent')
  for (let i = 0; i < long; i++) {
    if (i % 2) row('orchestration_v2_projection_runs', `r-${i}`, 't-long', i, 'claudeAgent', 'completed', iso(100 + i - 1), iso(100 + i), '{}')
    if (i % 2) row('orchestration_v2_projection_turn_items', 't-long', `r-${i}`, 1, 'command_execution', 'completed', JSON.stringify({ command: `echo ${i}`, output: 'ok', exitCode: 0 }))
    message(`long-${i}`, 't-long', i % 2 ? 'assistant' : 'user', 100 + i, `mensagem ${i} ${'á'.repeat(i % 50)}`, [], i % 2 ? `r-${i}` : null)
  }
  thread('t-odd', 'p-arch', `"Aspas" 'simples' <b>& emoji 👩‍👩‍👧 \\ / : *`, 'codex', iso(70))
  message('odd-1', 't-odd', 'user', 10, 'linha 1\r\nlinha 2\t\u0007 — “ç” 🇧🇷', [
    { id: 'a-dots', name: 'relatório..final.pdf', mimeType: 'application/pdf' },
    { id: 'a-bad', name: 'a/b:c?*"<>|.txt', mimeType: 'text/plain' },
    { id: 'a-long', name: `${'nome-muito-longo-'.repeat(20)}.txt`, mimeType: 'text/plain' },
    { id: 'a-empty', name: 'vazio.txt', mimeType: 'text/plain' },
    { id: 'a-con', name: 'CON.txt', mimeType: 'text/plain' },
    { id: 'a-lost', name: 'sumiu.png', mimeType: 'image/png' },
  ])
  row('orchestration_v2_projection_runs', 'r-plan', 't-odd', 1, 'codex', 'completed', iso(11), iso(12), '{}')
  row('orchestration_v2_projection_turn_items', 't-odd', 'r-plan', 1, 'proposed_plan', 'completed', JSON.stringify({ markdown: PLAN }))
  message('odd-2', 't-odd', 'assistant', 13, 'Segue o plano.', [], 'r-plan')
  message('odd-3', 't-odd', 'system', 14, 'aviso interno')
  thread('t-unk', 'p-main', 'Chat de uma IA que não existe mais', 'iaMisteriosa')
  message('unk-1', 't-unk', 'user', 20, 'não me perca')
  message('unk-2', 't-unk', 'assistant', 21, 'estou aqui')
  thread('t-empty', null, 'Vazio', 'antigravity')
  thread('t-side', 'p-main', 'Pergunta ao lado', 'opencode', null, null, { lineage: { parentThreadId: 't-odd', sideChat: true } })
  message('side-1', 't-side', 'user', 30, 'ao lado')
  thread('t-delproj', 'p-del', 'Chat de projeto apagado', 'claudeAgent')
  message('dp-1', 't-delproj', 'user', 31, 'o projeto foi apagado, o chat não')
  thread('t-del', 'p-main', 'Apagado', 'claudeAgent', null, iso(80))
  message('del-1', 't-del', 'user', 32, 'apagada')
  const usage = (id: string, threadId: string, n: number): void =>
    row('orchestration_v2_projection_provider_turns', id, threadId, 'completed', iso(40), iso(41), JSON.stringify({ driver: 'claudeAgent', model: 'sonnet', tokenUsage: { inputTokens: n, outputTokens: 5, costUsd: 0.01 } }))
  usage('u-1', 't-long', 100)
  usage('u-2', 't-del', 200) // spent, even though the chat is gone
  const routine = (id: string, title: string, schedule: object, provider: string, deleted: string | null = null): void =>
    row('scheduled_tasks', id, title, `faça ${id}`, 1, JSON.stringify(schedule), 'p-main', JSON.stringify({ instanceId: provider }), iso(3), deleted)
  routine('rt-1', 'Toda manhã às 8', { type: 'fixed_time', timeOfDay: '08:00' }, 'claudeAgent')
  routine('rt-week', 'A cada 7 dias', { type: 'interval', everyMs: 7 * 86_400_000 }, 'codex')
  routine('rt-unk', 'IA que sumiu', { type: 'interval', everyMs: 3_600_000 }, 'iaMisteriosa')
  routine('rt-del', 'Apagada', { type: 'interval', everyMs: 3_600_000 }, 'codex', iso(90))
  db.exec('COMMIT')
  db.close()

  write('attachments/a-dots.pdf', '%PDF ação')
  write('attachments/a-bad.txt', 'nome ruim')
  write('attachments/a-long.txt', 'nome longo')
  write('attachments/a-empty.txt', '')
  write('attachments/a-con.txt', 'nome reservado')
  write('brain/personal/notes/Diário/2026/março – ideias 🌱.md', '\ufeff# Março\r\nação\r\n')
  write('brain/personal/notes/vazia.md', '')
  write('brain/personal/notes/grande.md', BIG_NOTE)
  write('brain/personal/notes/kanban/tarefa.md', '---\ntitle: Tarefa\nstatus: doing\n---\n')
  write('brain/personal/notes/Diário/contrato.pdf', '%PDF contrato')
  write('brain/personal/notes/attachments/foto.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]))
  write('brain/projects/p-main/notes/arquitetura.md', '# Arquitetura')
  write('brain/projects/p-noroot/notes/órfã.md', '# Nota de projeto sem pasta')
  write('brain/projects/p-del/notes/apagada.md', '# Nota de projeto apagado')
  const mem = new DatabaseSync(path.join(dir, 'brain', 'memory.sqlite'))
  mem.exec('PRAGMA journal_mode = WAL; CREATE TABLE facts (id INTEGER PRIMARY KEY, text TEXT NOT NULL, agent_id TEXT, author_kind TEXT, created_at INTEGER, essential INTEGER DEFAULT 0)')
  const fact = mem.prepare('INSERT INTO facts (text, agent_id, author_kind, created_at, essential) VALUES (?, ?, ?, ?, ?)')
  for (let i = 0; i < 205; i++) fact.run(`Fato número ${i}: gosto de café às ${i} horas`, null, 'user', T0 + i, i === 204 ? 1 : 0)
  fact.run('O revisor prefere commits curtos', 'bot-revisor', 'agent', T0, 0)
  fact.run(`Texto comprido ${'x'.repeat(600)}`, null, 'user', T0, 0)
  mem.close()
  write('settings.json', JSON.stringify({ theme: 'dark', language: 'en', branchNamePrefix: 'ação-não' }))
  write('keybindings.json', JSON.stringify([{ key: 'mod+k', command: 'commandPalette.toggle' }]))
  write('themes/meia-noite.json', '{"name":"Meia-noite"}')
  return { root, dir, folder }
}

type Home = { dataDir: string; chatsDir: string }
const home = (root: string, name: string): Home => ({ dataDir: path.join(root, name, 'dados'), chatsDir: path.join(root, name, 'chats') })

async function withEngine<T>(h: Home, fn: (e: Awaited<ReturnType<typeof openEngine>>) => Promise<T>): Promise<T> {
  const e = await openEngine({ ...h, bins: {}, clock: fixedClock(NOW) })
  try {
    return await fn(e)
  } finally {
    await e.close()
  }
}

const importInto = (h: Home, dir: string): Promise<ImportReport> =>
  withEngine(h, async (e) => {
    const snap = snapshot(dir, path.join(h.dataDir, 'import-tmp'))
    try {
      return await run(snap, { db: e.db, clock: e.clock, ...h })
    } finally {
      snap.cleanup()
    }
  })

/** Everything a person would look for, without the ids this app makes up. */
const contents = (h: Home) =>
  withEngine(h, async ({ db }) => ({
    projects: many(db, 'SELECT name, folder, created_at, archived_at IS NOT NULL archived FROM projects ORDER BY name'),
    chats: many<{ id: string }>(db, "SELECT * FROM conversations WHERE id NOT LIKE 'routine-%' ORDER BY title, created_at").map((c) => {
      const r = c as unknown as { title: string; agent_id: string; archived_at: number | null; project_id: string | null; channel: string | null }
      const msgs = many<{ id: string; author: string; text: string; created_at: number }>(db, 'SELECT id, author, text, created_at FROM messages WHERE conversation_id = ? AND deleted_batch IS NULL ORDER BY n', c.id)
      return {
        title: r.title, agent: r.agent_id, archived: r.archived_at,
        project: r.project_id && one<{ name: string }>(db, 'SELECT name FROM projects WHERE id = ?', r.project_id)?.name,
        under: r.channel && one<{ title: string }>(db, 'SELECT title FROM conversations WHERE id = ?', (JSON.parse(r.channel) as { worker_of: string }).worker_of)?.title,
        messages: msgs.map((m) => [m.author, m.text, m.created_at]),
        attachments: msgs.flatMap((m) => many<{ name: string; path: string; size: number }>(db, 'SELECT name, path, size FROM attachments WHERE message_id = ? ORDER BY rowid', m.id)
          .map((a) => [a.name, a.size, sha(fs.readFileSync(a.path))])),
        steps: many<{ target: string }>(db, 'SELECT target FROM tool_calls WHERE turn_id IN (SELECT id FROM turns WHERE conversation_id = ?) ORDER BY started_at, rowid', c.id).map((x) => x.target).sort(),
      }
    }),
    notes: tree(brainDir(h.chatsDir, 'geral')),
    projectNotes: many<{ id: string; name: string }>(db, 'SELECT id, name FROM projects ORDER BY name').map((p) => [p.name, tree(brainDir(h.chatsDir, p.id))]),
    memory: openMemory(h.dataDir).list().map((f) => [f.text, f.createdAt, f.essential]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    routines: many(db, 'SELECT name, prompt, schedule, enabled FROM routines ORDER BY name'),
    usage: many(db, 'SELECT input, output, cost_usd FROM usage ORDER BY input'),
    keybindings: kvGet(db, 'keybindings'),
    themes: tree(path.join(h.dataDir, 'themes')),
    lang: kvGet<{ lang?: string }>(db, 'settings')?.lang,
  }))

const temp = (t: { after(fn: () => void): void }): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-final-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('final import: every item arrives as it was, twice brings nothing twice, and the source stays byte for byte the same', async (t) => {
  const root = temp(t)
  const src = buildSource(root)
  const before = tree(src.dir)
  const h = home(root, 'novo')
  const found = await withEngine(h, async (e) => detect(e.db, src.dir))
  assert.deepEqual(tree(src.dir), before, 'looking at the source leaves nothing there')
  const snap = snapshot(src.dir, path.join(root, 'copia'))
  assert.deepEqual(plan(snap).counts, { ...found.counts, messages: found.counts.messages + 1 }, 'the card promises what the import then brings (a plan becomes one message more)')
  snap.cleanup()
  assert.deepEqual(found.counts, { projects: 4, chats: 5, messages: LONG + 2 + 2 + 1 + 1, attachments: 6, notes: 5, cards: 1, memory: 207, routines: 3 })

  const report = await importInto(h, src.dir)
  assert.deepEqual(tree(src.dir), before, 'the import leaves nothing in the source')
  const got = await contents(h)

  const chat = (title: string) => got.chats.find((c) => c.title === title)!
  assert.equal(got.chats.length, 6)
  const long = chat('Conversa longa')
  assert.deepEqual(long.messages, Array.from({ length: LONG }, (_, i) => [i % 2 ? 'agent' : 'person', `mensagem ${i} ${'á'.repeat(i % 50)}`, T0 + (100 + i) * 1000]))
  assert.equal(long.steps.length, LONG / 2)
  assert.equal(long.project, 'Café & Ação 日本 🚀')
  const odd = chat(`"Aspas" 'simples' <b>& emoji 👩‍👩‍👧 \\ / : *`)
  assert.equal(odd.archived, T0 + 70_000)
  assert.deepEqual(odd.messages.map((m) => m[1]), ['linha 1\r\nlinha 2\t\u0007 — “ç” 🇧🇷', PLAN, 'Segue o plano.'], 'a plan the AI wrote is text of the chat')
  assert.deepEqual(odd.attachments.map((a) => a[2]), ['%PDF ação', 'nome ruim', 'nome longo', '', 'nome reservado'].map(sha))
  assert.equal(odd.attachments[0]![0], 'relatório.final.pdf')
  assert.equal(odd.attachments[4]![0], 'CON.txt')
  assert.ok(String(odd.attachments[2]![0]).startsWith('nome-muito-longo-') && String(odd.attachments[2]![0]).endsWith('.txt'))
  assert.deepEqual(chat('Chat de uma IA que não existe mais').messages.map((m) => m[1]), ['não me perca', 'estou aqui'])
  assert.equal(chat('Vazio').messages.length, 0)
  assert.equal(chat('Pergunta ao lado').under, odd.title)
  assert.equal(chat('Chat de projeto apagado').messages.length, 1)

  assert.deepEqual(got.projects.map((p) => (p as { name: string }).name), ['Arquivado', 'Café & Ação 日本 🚀', "Pasta d'água sumida"])
  const leftover = 'Memórias da versão anterior.md'
  const notesSrc = tree(path.join(src.dir, 'brain', 'personal', 'notes'))
  const { [leftover]: memoryNote, ...notes } = got.notes
  assert.deepEqual(notes, { ...notesSrc, 'Sem pasta/órfã.md': sha('# Nota de projeto sem pasta') })
  assert.ok(memoryNote)
  const text = fs.readFileSync(path.join(brainDir(h.chatsDir, 'geral'), leftover), 'utf8')
  assert.ok(text.includes('O revisor prefere commits curtos') && text.includes(`Texto comprido ${'x'.repeat(600)}`), 'what this memory does not take is kept in a note')
  assert.equal(got.memory.length, 205)
  assert.deepEqual(got.memory.find((m) => String(m[0]).startsWith('Fato número 204:')), ['Fato número 204: gosto de café às 204 horas', T0 + 204, true])
  assert.deepEqual(got.usage.map((u) => (u as { input: number }).input), [100, 200])
  assert.deepEqual(got.routines.map((r) => Object.values(r as object)), [
    ['A cada 7 dias', 'faça rt-week', '0 9 * * 1', 1],
    ['IA que sumiu', 'faça rt-unk', '0 * * * *', 0],
    ['Toda manhã às 8', 'faça rt-1', '0 8 * * *', 1],
  ])
  assert.deepEqual([got.lang, got.keybindings, Object.keys(got.themes)], ['en', [{ key: 'mod+k', command: 'commandPalette.toggle' }], ['meia-noite.json']])

  // The report says what came and names each thing that did not.
  const k = report.kinds
  assert.deepEqual([k.projects.imported, k.chats.imported, k.messages.imported, k.attachments.imported, k.notes.imported, k.cards.imported, k.memory.imported, k.routines.imported],
    [3, 6, LONG + 2 + 1 + 2 + 1 + 1, 5, 5, 1, 207, 3])
  assert.deepEqual(Object.values(k).flatMap((x) => x.reasons.filter((r) => r.failed).map((r) => r.item)), ['Sem pasta', 'sumiu.png'])
  assert.deepEqual([k.projects.failed, k.attachments.failed], [1, 1])
  for (const said of [/iaMisteriosa/, /A cada 7 dias/, /IA que sumiu/, /1 projeto apagado/, /Memórias da versão anterior/, /1 mensagem interna/])
    assert.ok(report.warnings.some((w) => said.test(w)), `the report says ${said}: ${report.warnings.join(' | ')}`)

  const again = await importInto(h, src.dir)
  for (const [kind, r] of Object.entries(again.kinds)) assert.equal(r.imported, 0, `${kind} came twice`)
  assert.deepEqual(await contents(h), got)
  assert.deepEqual(tree(src.dir), before)
})

test('final import: an app in English tells the result in English', async (t) => {
  const root = temp(t)
  const src = buildSource(root, 2)
  const h = home(root, 'ingles')
  await withEngine(h, async (e) => { e.db.prepare("INSERT OR REPLACE INTO kv VALUES ('settings', ?)").run(JSON.stringify({ lang: 'en' })) })
  const report = await importInto(h, src.dir)
  const said = [...report.warnings, ...Object.values(report.kinds).flatMap((k) => k.reasons.map((r) => `${r.item}: ${r.reason}`))]
  for (const want of ['Sem pasta: The project has no folder', 'sumiu.png: Attached file not found', /^Unknown AI "iaMisteriosa": /, /^Routine "A cada 7 dias": that interval/,
    /^Routine "IA que sumiu": it came paused/, /^The notes of 1 project deleted/, /^\d memories .* "Memories from the previous version"\.$/, /^1 internal message/])
    assert.ok(said.some((x) => (typeof want === 'string' ? x === want : want.test(x))), `${want}: ${said.join(' | ')}`)
  assert.ok(fs.readFileSync(path.join(brainDir(h.chatsDir, 'geral'), 'Memories from the previous version.md'), 'utf8').startsWith('# Memories from the previous version\n\nThese did not go'))
})

test('final import: messages still in the write-ahead log come, from a copied folder and from an app that is open', async (t) => {
  const root = temp(t)
  const live = path.join(root, 'aberto')
  fs.mkdirSync(live)
  const db = new DatabaseSync(path.join(live, 'statev2.sqlite'))
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, created_at TEXT, deleted_at TEXT)`)
  db.prepare("INSERT INTO projection_projects VALUES ('p', 'Só no log', ?, ?, NULL)").run(root, iso(0))
  const copy = path.join(root, 'copiado')
  fs.mkdirSync(copy)
  for (const f of ['statev2.sqlite', 'statev2.sqlite-wal']) fs.copyFileSync(path.join(live, f), path.join(copy, f))
  const before = tree(copy)
  for (const [name, dir] of [['a', copy], ['b', live]] as const) {
    const h = home(root, name)
    assert.equal((await withEngine(h, async (e) => detect(e.db, dir))).counts.projects, 1)
    assert.equal((await importInto(h, dir)).kinds.projects.imported, 1)
  }
  assert.deepEqual(tree(copy), before)
  db.prepare("INSERT INTO projection_projects VALUES ('q', 'Depois', ?, ?, NULL)").run(root, iso(1)) // the open app goes on writing
  db.close()
})

test('final import: a home already in use keeps everything it had', async (t) => {
  const root = temp(t)
  const src = buildSource(root, 40)
  const h = home(root, 'em uso')
  const geral = brainDir(h.chatsDir, 'geral')
  await withEngine(h, async (e) => {
    fs.mkdirSync(geral, { recursive: true })
    fs.writeFileSync(path.join(geral, 'vazia.md'), 'escrita aqui')
    fs.mkdirSync(path.join(h.dataDir, 'themes'), { recursive: true })
    fs.writeFileSync(path.join(h.dataDir, 'themes', 'meia-noite.json'), '{"meu":1}')
    e.db.prepare("INSERT INTO agents (id, name, provider, created_at) VALUES ('meu', 'Meu', 'claude', 1)").run()
    e.db.prepare("INSERT INTO projects (id, name, folder, created_at) VALUES ('p', 'Meu nome', ?, 1)").run(src.folder('Café & Ação 日本'))
    e.db.prepare("INSERT INTO conversations (id, agent_id, title, cwd, created_at) VALUES ('c', 'meu', 'Meu chat', ?, 1)").run(root)
    e.db.prepare("INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m', 'c', 'person', 'minha', 1)").run()
    e.db.prepare("INSERT OR REPLACE INTO kv VALUES ('settings', ?), ('keybindings', '[]')").run(JSON.stringify({ lang: 'pt-BR' }))
    for (let i = 0; i < 150; i++) openMemory(h.dataDir).add({ text: `Memória daqui ${i}`, author: { kind: 'user' } })
  })
  await importInto(h, src.dir)
  const got = await contents(h)
  assert.deepEqual(got.chats.find((c) => c.title === 'Meu chat')?.messages, [['person', 'minha', 1]])
  assert.equal(got.chats.length, 7)
  assert.ok(got.projects.some((p) => (p as { name: string }).name === 'Meu nome'), 'same folder: the project here stays, with its name')
  assert.equal(got.chats.find((c) => c.title === 'Conversa longa')?.project, 'Meu nome')
  assert.equal(fs.readFileSync(path.join(geral, 'vazia.md'), 'utf8'), 'escrita aqui')
  assert.equal(got.notes['vazia (importado).md'], sha(''))
  assert.equal(got.themes['meia-noite.json'], sha('{"meu":1}'))
  assert.equal(got.memory.length, 355, 'the memories here do not take the place of the ones that come')
  assert.deepEqual([got.lang, got.keybindings], ['pt-BR', []])
})

test('final import: what was said in the old app after a first import comes in the next one', async (t) => {
  const root = temp(t)
  const src = buildSource(root, 40)
  const h = home(root, 'antes')
  await importInto(h, src.dir)
  await withEngine(h, async (e) => {
    const conv = kvGet<string>(e.db, 'import:chat:t-unk')!
    e.db.prepare("INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('aqui', ?, 'person', 'dita aqui', 1)").run(conv)
    e.db.prepare('UPDATE conversations SET deleted_at = 1 WHERE id = ?').run(kvGet<string>(e.db, 'import:chat:t-side')!)
  })
  const db = new DatabaseSync(path.join(src.dir, 'statev2.sqlite'))
  const add = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)')
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES ('r-new', 't-unk', 9, 'iaMisteriosa', 'completed', ?, ?, '{}')").run(iso(500), iso(501))
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES ('t-unk', 'r-new', 1, 'command_execution', 'completed', ?)").run(JSON.stringify({ command: 'echo novo' }))
  add.run('unk-3', 't-unk', null, 'user', iso(500), JSON.stringify({ text: 'depois', attachments: [{ id: 'a-bad', name: 'novo.txt' }] }))
  add.run('unk-4', 't-unk', 'r-new', 'assistant', iso(501), JSON.stringify({ text: 'resposta de depois' }))
  add.run('side-2', 't-side', null, 'user', iso(502), JSON.stringify({ text: 'num chat apagado aqui' }))
  // The first import caught this reply half written.
  db.prepare("UPDATE orchestration_v2_projection_messages SET payload_json = ? WHERE message_id = 'unk-2'").run(JSON.stringify({ text: 'estou aqui, inteira' }))
  db.close()

  const second = await importInto(h, src.dir)
  const got = (await contents(h)).chats.find((c) => c.title === 'Chat de uma IA que não existe mais')!
  assert.deepEqual(got.messages.map((m) => m[1]), ['não me perca', 'estou aqui, inteira', 'dita aqui', 'depois', 'resposta de depois'])
  assert.deepEqual(got.attachments, [['novo.txt', 9, sha('nome ruim')]])
  assert.deepEqual(got.steps, ['echo novo'])
  assert.equal(second.kinds.messages.imported, 2)
  assert.equal((await importInto(h, src.dir)).kinds.messages.imported, 0)
})

test('final import: a file that failed the first time comes in the next one, into the message it belongs to', async (t) => {
  const root = temp(t)
  const src = buildSource(root, 4)
  const h = home(root, 'anexos')
  const lost = path.join(src.dir, 'attachments', 'a-bad.txt')
  fs.renameSync(lost, path.join(root, 'fora.txt'))
  assert.equal((await importInto(h, src.dir)).kinds.attachments.failed, 2)
  const names = async () => (await contents(h)).chats.find((c) => c.title.startsWith('"Aspas"'))!.attachments.map((a) => a[0])
  assert.equal((await names()).length, 4)
  const still = (await importInto(h, src.dir)).kinds.attachments
  assert.deepEqual([still.imported, still.skipped, still.failed], [0, 4, 2], 'a file still missing is said again, not counted as already here')
  fs.renameSync(path.join(root, 'fora.txt'), lost)
  const back = (await importInto(h, src.dir)).kinds
  assert.deepEqual([back.attachments.imported, back.attachments.skipped, back.attachments.failed, back.messages.imported], [1, 4, 1, 0])
  assert.equal((await names()).length, 5)
  assert.equal((await importInto(h, src.dir)).kinds.attachments.imported, 0)
})

test('final import: note proposals of a project without a folder come beside its notes, and a password is written nowhere', async (t) => {
  const root = temp(t)
  const src = buildSource(root, 4)
  const h = home(root, 'propostas')
  for (const [where, text] of [['personal', 'ideia pessoal'], ['projects/p-noroot', 'ideia do projeto']] as const) {
    const idx = new DatabaseSync(path.join(src.dir, 'brain', ...where.split('/'), 'index.sqlite'))
    idx.exec('CREATE TABLE proposals (id INTEGER PRIMARY KEY, path TEXT, content TEXT, base_hash TEXT, agent_id TEXT, thread_id TEXT, status TEXT, created_at INTEGER)')
    idx.prepare("INSERT INTO proposals VALUES (1, 'ideia.md', ?, NULL, 'a', NULL, 'pending', 1)").run(text)
    idx.close()
  }
  const key = `sk-ant-api03-${'aB3dE5gH7j'.repeat(8)}`
  const mem = new DatabaseSync(path.join(src.dir, 'brain', 'memory.sqlite'))
  const add = mem.prepare('INSERT INTO facts (text, agent_id, author_kind, created_at, essential) VALUES (?, ?, ?, ?, 0)')
  add.run(`a chave é ${key}`, 'bot-revisor', 'agent', T0)
  add.run(`${'texto comprido '.repeat(60)} ${key}`, null, 'user', T0)
  mem.close()

  const report = await importInto(h, src.dir)
  const pending = await withEngine(h, async () => openVault({ data: h.dataDir, chats: h.chatsDir }, 'geral').proposals('pending').map((p) => p.path).sort())
  assert.deepEqual(pending, ['Sem pasta/ideia.md', 'ideia.md'])
  assert.ok(!fs.readFileSync(path.join(brainDir(h.chatsDir, 'geral'), 'Memórias da versão anterior.md'), 'utf8').includes(key))
  assert.equal(report.kinds.memory.failed, 2, 'and the report says they stayed there')
  assert.ok(!JSON.stringify(report).includes(key))
})

test('final import: killed halfway and repeated, it ends like one that ran straight through', async (t) => {
  const root = temp(t)
  const src = buildSource(root, 40)
  const before = tree(src.dir)
  const straight = home(root, 'direto')
  await importInto(straight, src.dir)
  const wanted = await contents(straight)
  // A process that dies on the spot: at the nth reading of the clock, at the nth row written (inside a
  // transaction), or with the nth file half written.
  const script = `
    import fs from 'node:fs'
    const [mode, n, dir, dataDir, chatsDir] = process.argv.slice(1)
    let left = Infinity
    const { openEngine } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'engine.js')).href)})
    const { run, snapshot } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'importer.js')).href)})
    const tick = () => { if (--left < 0) process.kill(process.pid, 'SIGKILL') }
    const { StatementSync } = await import('node:sqlite')
    const row = StatementSync.prototype.run
    if (mode === 'row') StatementSync.prototype.run = function (...v) { tick(); return row.apply(this, v) }
    const engine = await openEngine({ dataDir, chatsDir, bins: {}, clock: { ...(await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'clock.js')).href)})).fixedClock(${NOW}) } })
    const write = fs.writeFileSync
    if (mode === 'file') fs.writeFileSync = (f, data, ...rest) => { if (left <= 0) { write(f, Buffer.from(data).subarray(0, 3)); process.kill(process.pid, 'SIGKILL') } left--; return write(f, data, ...rest) }
    const snap = snapshot(dir, dataDir + '/import-tmp')
    left = Number(n)
    const clock = mode === 'clock' ? { ...engine.clock, now: () => (tick(), ${NOW}) } : engine.clock
    await run(snap, { db: engine.db, clock, dataDir, chatsDir })
    process.exit(3)`
  for (const [mode, n] of [['row', 20], ['row', 400], ['row', 700], ['file', 9]] as const) {
    const h = home(root, `${mode}-${n}`)
    const died = spawnSync(process.execPath, ['--input-type=module', '-e', script, mode, String(n), src.dir, h.dataDir, h.chatsDir], { encoding: 'utf8' })
    assert.notEqual(died.status, 0, died.stderr)
    assert.notEqual(died.status, 3, `${mode} ${n}: it ended before the moment to die`)
    clearImportCopy(h.dataDir)
    const report = await importInto(h, src.dir)
    assert.deepEqual(await contents(h), wanted, `${mode} ${n}`)
    assert.equal(report.kinds.chats.failed, 0)
  }
  assert.deepEqual(tree(src.dir), before)
})
