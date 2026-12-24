// The parts of the previous app's data that used to arrive wrong or not at all, and the repair of what an older importer left.
// Everything here is invented.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { deflateSync } from 'node:zlib'
import { emptyConv, initialState, needsState, reduce, type AppState } from '../shared/chat/reduce.js'
import type { AnyEvent } from '../shared/views.js'
import type { RouteCtx } from './api.js'
import { openVault } from './brain/vault.js'
import { fixedClock } from './clock.js'
import { readEvents } from './db.js'
import { readAgentChanges } from './diff.js'
import { openEngine } from './engine.js'
import { createGit, type Git } from './gitexec.js'
import { git as gitIn } from './gitkit.js'
import { run, snapshot } from './importer.js'
import { repairImported, type Repaired } from './importRepair.js'
import { findCli } from './procs.js'
import { analyze } from './rewind.js'
import { kvGet, many, msgView, one } from './rows.js'
import type { Message } from './model.js'
import { brainDir } from './store.js'
import { buildInput } from './handoff.js'

const T0 = Date.UTC(2026, 1, 3, 9)
const NOW = Date.UTC(2026, 11, 1, 12)
const iso = (s: number): string => new Date(T0 + s * 1000).toISOString()
const sha = (x: string): string => createHash('sha256').update(x).digest('hex')
const P = 'orchestration_v2_projection_'

type Fixture = { root: string; src: string; repo: string; commits: string[]; git: Git; home: { dataDir: string; chatsDir: string } }

/** One project, a chat with every shape that went wrong, a subagent chat without runs, and a note with history. */
async function fixture(t: { after(fn: () => void): void }): Promise<Fixture> {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ow-repair-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const src = path.join(root, 'old', 'userdata')
  const repo = path.join(root, 'old', 'repo') // inside the old app's folder
  fs.mkdirSync(repo, { recursive: true })
  const write = (rel: string, data: string): void => { const f = path.join(src, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data) }
  const g = async (...a: string[]) => String(await gitIn(repo, ...a)).trim()
  await g('init', '-q')
  await g('config', 'user.email', 'a@b.invalid')
  await g('config', 'user.name', 'A')
  const commits: string[] = []
  for (const text of ['one\n', 'one\ntwo\n']) {
    fs.writeFileSync(path.join(repo, 'a.txt'), text)
    await g('add', '-A')
    await g('commit', '-qm', 'x')
    commits.push(await g('rev-parse', 'HEAD'))
    await g('update-ref', `refs/old/checkpoints/s/ordinal/${commits.length - 1}`, 'HEAD')
  }
  write('attachments/page.html', '<p>report</p>')
  write('attachments/spare.txt', 'nobody names this')
  write('browser-artifacts/shot.png', 'png')

  const db = new DatabaseSync((write('x', ''), path.join(src, 'statev2.sqlite')))
  db.exec(`CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, created_at TEXT, deleted_at TEXT);
    CREATE TABLE ${P}threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE ${P}messages (message_id TEXT, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE ${P}runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, provider TEXT, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE ${P}turn_items (thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE ${P}checkpoint_scopes (scope_id TEXT, thread_id TEXT, payload_json TEXT);
    CREATE TABLE ${P}checkpoints (checkpoint_id TEXT, thread_id TEXT, scope_id TEXT, run_id TEXT, status TEXT, captured_at TEXT, payload_json TEXT);
    CREATE TABLE ${P}context_handoffs (context_handoff_id TEXT, thread_id TEXT, target_run_id TEXT, payload_json TEXT);
    CREATE TABLE scheduled_tasks (task_id TEXT, title TEXT, prompt TEXT, enabled INTEGER, schedule_json TEXT, created_at TEXT, deleted_at TEXT);`)
  const row = (table: string, ...v: (string | number | null | object)[]): void =>
    void db.prepare(`INSERT INTO ${table} VALUES (${v.map(() => '?').join(',')})`).run(...v.map((x) => (x !== null && typeof x === 'object' ? JSON.stringify(x) : x)))
  row('projection_projects', 'p', 'Horta', repo, iso(0), null)
  row(`${P}threads`, 'main', 'p', 'Horta de casa', 'claudeAgent', iso(1), iso(2), null, {})
  row(`${P}threads`, 'sub', 'p', 'Regas', 'claudeAgent', iso(1), iso(2), null, { lineage: { parentThreadId: 'main', relationshipToParent: 'subagent' } })
  row(`${P}threads`, 'lost', 'p', 'Sem pai', 'claudeAgent', iso(1), iso(2), null, { lineage: { parentThreadId: 'gone', relationshipToParent: 'subagent' } })
  const msg = (id: string, th: string, runId: string | null, role: string, at: number, text: string, more: object = {}): void => row(`${P}messages`, id, th, runId, role, iso(at), { text, ...more })
  msg('m1', 'main', null, 'user', 10, 'Plante tomates', { createdBy: 'user' })
  msg('a1', 'main', 'r1', 'assistant', 20, `Feito, veja ${path.join(src, 'browser-artifacts', 'shot.png')}.`)
  msg('m2', 'main', null, 'user', 30, 'Reguei tudo', { createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'sub' })
  msg('m3', 'main', null, 'user', 31, 'Terminou', { createdBy: 'agent', notification: { outcome: 'ok', summary: 's', source: { kind: 'task' } } })
  msg('m4', 'main', null, 'user', 32, 'Hora de regar', { createdBy: 'agent', creationSource: 'mcp', scheduledTaskId: 't' })
  msg('m5', 'main', null, 'user', 40, 'Pare', { createdBy: 'user' })
  msg('s1', 'sub', null, 'user', 50, 'Regue as plantas', { createdBy: 'agent', senderThreadId: 'main' })
  const run_ = (id: string, n: number, status: string, at: number, userMessageId: string): void => row(`${P}runs`, id, 'main', n, 'claudeAgent', status, iso(at), iso(at + 9), { userMessageId })
  run_('r1', 1, 'completed', 10, 'm1')
  run_('r2', 2, 'failed', 30, 'm2')
  run_('r3', 3, 'cancelled', 40, 'm5')
  const item = (th: string, runId: string | null, n: number, type: string, payload: object, status = 'completed'): void => row(`${P}turn_items`, th, runId, n, type, status, payload)
  const at = (s: number, e: number) => ({ startedAt: iso(s), completedAt: iso(e) })
  item('main', 'r1', 1, 'dynamic_tool', { toolName: 'busca', input: {}, output: [{ type: 'text', text: 'linha 1' }, { type: 'text', text: 'linha 2' }], ...at(11, 12) })
  item('main', 'r1', 2, 'dynamic_tool', { toolName: 'conta', input: {}, output: { total: 3 }, htmlRender: { attachmentId: 'page' }, ...at(12, 14) })
  item('main', 'r1', 3, 'subagent', { title: 'Regas', prompt: 'regue', result: 'Tudo regado', childThreadId: 'sub', ...at(14, 15) })
  item('main', 'r1', 4, 'file_change', { fileName: 'a.txt', diffStr: '--- a\n+++ b\n@@\n-x\n+two\n+three', ...at(15, 16) })
  item('main', 'r3', 1, 'dynamic_tool', { toolName: 'preview_act', input: { action: 'type', locator: '#a', text: 'S3GREDO' }, output: 'S3GREDO', ...at(41, 42) })
  item('main', 'r1', 5, 'reasoning', { text: 'hum' })
  item('main', 'r2', 1, 'error', { failure: { class: 'usage_limit', code: 'x1', message: 'Limite do plano' }, ...at(31, 32) }, 'failed')
  item('sub', null, 1, 'command_execution', { input: 'regar --tudo', output: 'ok', ...at(51, 53) })
  row(`${P}checkpoint_scopes`, 's', 'main', { cwd: repo })
  const cp = (n: number, runId: string | null, status: string): void => row(`${P}checkpoints`, `c${n}`, 'main', 's', runId, status, iso(19), { ref: `refs/old/checkpoints/s/ordinal/${n}`, ordinalWithinScope: n, files: [{ path: 'a.txt', kind: 'modified', additions: 1, deletions: 0 }] })
  cp(0, null, 'ready')
  cp(1, 'r1', 'ready')
  cp(2, 'r2', 'missing')
  row(`${P}context_handoffs`, 'h', 'main', 'r1', { targetRunId: 'r1', summaryText: `Resumo ${'x'.repeat(9000)}`, createdAt: iso(10) })
  row('scheduled_tasks', 'rt', 'Rega', 'regue', 0, { type: 'fixed_time', timeOfDay: '08:00' }, iso(3), null)
  db.close()

  write('brain/personal/notes/horta.md', 'versão 3')
  write('brain/personal/notes/kanban/regar.md', '---\ntitle: Regar\nstatus: doing\n---\n')
  write('brain/personal/notes/solta.md', 'solta')
  const idx = new DatabaseSync(path.join(src, 'brain', 'personal', 'index.sqlite'))
  idx.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, path TEXT, deleted INTEGER); CREATE TABLE revisions (note_id INTEGER, rev INTEGER, path TEXT, hash TEXT, action TEXT, author_kind TEXT, created_at INTEGER, content BLOB)')
  idx.exec("INSERT INTO notes VALUES (1, 'horta.md', 0)")
  ;['versão 1', 'versão 2', 'versão 3'].forEach((x, i) => idx.prepare('INSERT INTO revisions VALUES (1, ?, ?, ?, ?, ?, ?, ?)').run(i + 1, 'horta.md', sha(x), i ? 'edit' : 'create', 'user', T0 + i, deflateSync(x)))
  idx.close()
  write('settings.json', JSON.stringify({ idleCompaction: 'onReturn' }))
  write('client-settings.json', JSON.stringify({ appearanceContrast: 150, fontSizeInterface: 16, diffFilesCollapsed: false, browserDefaultZoomFactor: 1.25, chatWidth: 'wide', favorites: [{ provider: 'claudeAgent', model: 'sonnet' }] }))
  const home = { dataDir: path.join(root, 'new', 'data'), chatsDir: path.join(root, 'new', 'chats') }
  const git = createGit({ bin: findCli('git'), dataDir: home.dataDir, chatsDir: home.chatsDir, worktreesDir: path.join(root, 'new', 'wt'), home: root })
  return { root, src, repo, commits, git, home }
}

type Eng = Awaited<ReturnType<typeof openEngine>>
async function withEngine<T>(f: Fixture, fn: (e: Eng) => Promise<T>): Promise<T> {
  const e = await openEngine({ ...f.home, bins: {}, clock: fixedClock(NOW) })
  try {
    return await fn(e)
  } finally {
    await e.close()
  }
}
const bring = async (f: Fixture, e: Eng) => {
  const snap = snapshot(f.src, path.join(f.home.dataDir, 'import-tmp'))
  try {
    return await run(snap, { db: e.db, clock: e.clock, git: f.git, ...f.home })
  } finally {
    snap.cleanup()
  }
}
const idOf = (e: Eng, kind: string, id: string): string => kvGet<string>(e.db, `import:${kind}:${id}`)!
const TABLES = ['messages', 'turns', 'tool_calls', 'checkpoints', 'turn_files', 'deliveries', 'sends', 'sessions', 'attachments', 'conversations']
const dump = (e: Eng): string => sha(JSON.stringify(TABLES.map((x) => many(e.db, `SELECT * FROM ${x}`))))

test('import: what an agent, the app or a routine wrote is never the person\'s words, on screen or to an AI', async (t) => {
  const f = await fixture(t)
  await withEngine(f, async (e) => {
    await bring(f, e)
    const rows = many<{ n: number; author: 'person' | 'system' | 'agent'; text: string; meta: string; created_at: number }>(e.db, 'SELECT * FROM messages WHERE conversation_id = ? ORDER BY n', idOf(e, 'chat', 'main'))
    assert.deepEqual(rows.map((m) => m.author), ['person', 'agent', 'system', 'system', 'system', 'person'])
    assert.deepEqual(rows.slice(2, 5).map((m) => JSON.parse(m.meta)), [
      { code: 'imported', params: { from: 'chat', chat: 'Regas' } }, { code: 'imported', params: { from: 'app' } }, { code: 'imported', params: { from: 'routine' } }])
    const sent = buildInput({ session: { started: false, seenN: 0, stateless: false }, messages: rows.map((m) => ({ n: m.n, author: m.author, text: m.text, at: m.created_at })),
      request: [{ n: 999, author: 'person', text: 'e agora?', at: NOW }], lang: 'pt-BR' }).text
    assert.match(sent, /\[Sistema · [\d:]+\] Reguei tudo/)
    assert.doesNotMatch(sent, /\[(Pessoa|Usuário|Você)[^\]]*\] Reguei tudo/)
  })
})

test('import: outputs, times, answers of subagents, failures, stopped runs and steps without a run', async (t) => {
  const f = await fixture(t)
  await withEngine(f, async (e) => {
    const report = await bring(f, e)
    const steps = (runId: string) => many<{ name: string; output: string | null; added: number | null; removed: number | null; started_at: number; ended_at: number; output_cut: number }>(e.db,
      'SELECT name, output, added, removed, started_at, ended_at, output_cut FROM tool_calls WHERE turn_id = ? ORDER BY rowid', idOf(e, 'run', runId))
    const r1 = steps('r1')
    assert.ok(!JSON.stringify(e.db.prepare('SELECT * FROM tool_calls').all()).includes('S3GREDO'), 'what the previous app typed into a page does not come along')
    assert.deepEqual(r1.map((s) => s.output?.slice(0, 20)), ['linha 1\nlinha 2', '{\n  "total": 3\n}', 'Tudo regado', undefined, `Resumo ${'x'.repeat(13)}`])
    assert.deepEqual(r1.slice(0, 2).map((s) => [s.started_at, s.ended_at]), [[T0 + 11_000, T0 + 12_000], [T0 + 12_000, T0 + 14_000]])
    assert.deepEqual([r1[3]!.added, r1[3]!.removed], [2, 1])
    assert.equal(r1[4]!.output!.length, 9007, 'the summary handed to the other AI comes whole')
    const turn = (runId: string) => one<{ state: string; end_reason: string | null; failure: string | null }>(e.db, 'SELECT state, end_reason, failure FROM turns WHERE id = ?', idOf(e, 'run', runId))!
    assert.deepEqual(JSON.parse(turn('r2').failure!), { class: 'limit', message: 'Limite do plano', code: 'x1', source: 'status' })
    assert.deepEqual([turn('r3').state, turn('r3').end_reason], ['interrupted', 'stopped'])
    assert.deepEqual(steps('norun:sub').map((s) => [s.name, s.output, s.started_at]), [['shell', 'ok', T0 + 51_000]])
    // Named, not attached: the picture in the text and the page a step made. What nobody names stays there.
    assert.deepEqual(many<{ name: string }>(e.db, 'SELECT name FROM attachments WHERE message_id = ? ORDER BY name', idOf(e, 'message', 'a1')).map((a) => a.name), ['page.html', 'shot.png'])

    for (const want of [/2 chats|chats e 1 projetos/, /1 trechos de raciocínio/, /1 turno veio sem comparação/, /1 chat de subagente aparece solto/, /Resumir sozinho/])
      assert.ok(report.warnings.some((w) => want.test(w)), `${want}: ${report.warnings.join(' | ')}`)
    assert.deepEqual(report.settings, { client: { appearanceContrast: 150, chatWidth: 'wide', diffFilesCollapsed: 'expanded', browserDefaultZoomFactor: '1.25' }, favModels: ['claude:sonnet'] })
  })
})

test('import: a turn is compared only with both snapshots there, and its files are never undone', async (t) => {
  const f = await fixture(t)
  await withEngine(f, async (e) => {
    await bring(f, e)
    const cp = (r: string) => ({ ...one<object>(e.db, 'SELECT state, skip, before, after FROM checkpoints WHERE turn_id = ?', idOf(e, 'run', r)) })
    assert.deepEqual(cp('r1'), { state: 'ok', skip: 'imported', before: f.commits[0], after: f.commits[1] })
    assert.deepEqual(cp('r2'), { state: 'skipped', skip: 'imported', before: null, after: null })
    assert.deepEqual((await analyze(e.db, f.git, idOf(e, 'run', 'r1'))).blockers, [{ path: '', why: 'imported' }])
  })
})

test('import again: what was deleted, moved, renamed, unpinned or unlinked here does not come back', async (t) => {
  const f = await fixture(t)
  await withEngine(f, async (e) => {
    await bring(f, e)
    const notes = brainDir(f.home.chatsDir, 'geral')
    fs.rmSync(path.join(notes, 'solta.md'))
    fs.rmSync(path.join(notes, 'kanban', 'regar.md'))
    fs.renameSync(path.join(notes, 'horta.md'), path.join(notes, 'jardim.md'))
    e.db.prepare('DELETE FROM routines').run()
    const [state, files] = [dump(e), fs.readdirSync(notes, { recursive: true }).sort()]
    // Changed there after it was moved here: still the person's choice.
    fs.writeFileSync(path.join(f.src, 'brain', 'personal', 'notes', 'horta.md'), 'versão 4')
    const again = await bring(f, e)
    assert.deepEqual(Object.values(again.kinds).map((k) => [k.imported, k.failed]).flat().filter(Boolean), [])
    assert.deepEqual(fs.readdirSync(notes, { recursive: true }).sort(), files)
    assert.equal(one<{ n: number }>(e.db, 'SELECT count(*) n FROM routines')!.n, 0)
    assert.equal(dump(e), state)

    // Two more runs over there: they enter under the turns already here, and the whole conversation still reads first to last.
    const g = async (...a: string[]) => String(await gitIn(f.repo, ...a)).trim()
    const src = new DatabaseSync(path.join(f.src, 'statev2.sqlite'))
    for (const n of [2, 3]) {
      fs.appendFileSync(path.join(f.repo, 'a.txt'), `line ${n}\n`)
      await g('commit', '-qam', 'x')
      await g('update-ref', `refs/old/checkpoints/s/ordinal/${n + 1}`, 'HEAD')
      src.prepare(`INSERT INTO ${P}runs VALUES (?, 'main', ?, 'claudeAgent', 'completed', ?, ?, '{}')`).run(`late${n}`, n + 2, iso(n * 100), iso(n * 100 + 9))
      src.prepare(`INSERT INTO ${P}messages VALUES (?, 'main', ?, 'assistant', ?, ?)`).run(`late${n}`, `late${n}`, iso(n * 100 + 5), JSON.stringify({ text: 'mais' }))
      src.prepare(`INSERT INTO ${P}checkpoints VALUES (?, 'main', 's', ?, 'ready', ?, ?)`).run(`late${n}`, `late${n}`, iso(n * 100 + 9),
        JSON.stringify({ ref: `refs/old/checkpoints/s/ordinal/${n + 1}`, ordinalWithinScope: n + 1, files: [] }))
    }
    src.prepare(`UPDATE ${P}checkpoints SET status = 'ready', payload_json = ? WHERE checkpoint_id = 'c2'`).run(JSON.stringify({ ref: 'refs/old/checkpoints/s/ordinal/1', ordinalWithinScope: 2, files: [] }))
    src.close()
    await bring(f, e)
    const main = one<{ id: string; cwd: string }>(e.db, 'SELECT id, cwd FROM conversations WHERE id = ?', idOf(e, 'chat', 'main'))!
    const read = (scope: 'conversation' | 'last') => readAgentChanges({ db: e.db, git: f.git } as RouteCtx, main, { scope }) as Promise<{ turnId?: string; files: { added: number; removed: number }[] }>
    assert.deepEqual((await read('conversation')).files.map((x) => [x.added, x.removed]), [[3, 0]])
    assert.equal((await read('last')).turnId, idOf(e, 'run', 'late3'))
  })
})

test('import: older versions of a note come under the one that came', async (t) => {
  const f = await fixture(t)
  await withEngine(f, async (e) => {
    assert.equal((await bring(f, e)).extras!.noteVersions, 2)
    const v = openVault({ data: f.home.dataDir, chats: f.home.chatsDir }, 'geral')
    const revs = v.revisions('horta.md')
    assert.deepEqual(revs.map((r) => [r.rev, v.revisionContent('horta.md', r.rev)]), [[1, 'versão 3'], [0, 'versão 2'], [-1, 'versão 1']])
    assert.equal(revs[2]!.createdAt, T0)
  })
})

/** Takes a fresh import back to what the older importer wrote. */
function asOldImport(f: Fixture, e: Eng): void {
  const id = (k: string, x: string) => idOf(e, k, x)
  e.db.exec("UPDATE messages SET author = 'person', meta = '{}' WHERE author = 'system'; UPDATE deliveries SET sender_kind = 'person'")
  e.db.exec("UPDATE tool_calls SET output = NULL, added = NULL, removed = NULL WHERE name IN ('busca','conta','agent','edit'); DELETE FROM tool_calls WHERE name = 'handoff'")
  e.db.exec("UPDATE checkpoints SET state = 'ok', skip = NULL, before = 'refs/x', after = NULL")
  for (const r of ['r3', 'norun:sub']) {
    const turn = id('run', r)
    const d = one<{ d: string }>(e.db, 'SELECT delivery_id d FROM turns WHERE id = ?', turn)!.d
    for (const sql of ['DELETE FROM sends WHERE turn_id = ?', 'DELETE FROM tool_calls WHERE turn_id = ?', 'DELETE FROM turns WHERE id = ?']) e.db.prepare(sql).run(turn)
    e.db.prepare('DELETE FROM deliveries WHERE id = ?').run(d)
    e.db.prepare('DELETE FROM kv WHERE key = ?').run(`import:run:${r}`)
  }
  e.db.exec("DELETE FROM attachments; DELETE FROM kv WHERE key LIKE 'import:attachment:%' OR key LIKE 'import:complete%' OR key LIKE 'import:note_versions:%'")
  openVault({ data: f.home.dataDir, chats: f.home.chatsDir }, 'geral').db.exec('DELETE FROM revisions WHERE rev < 1')
}

test('repair: an older import is completed once, after a backup, and nothing of the person\'s is touched', async (t) => {
  const f = await fixture(t)
  await withEngine(f, async (e) => {
    await bring(f, e)
    asOldImport(f, e)
    const main = idOf(e, 'chat', 'main')
    const lost = idOf(e, 'chat', 'lost')
    // The person since then: a chat of their own, one imported chat in the trash, a message changed and one hidden.
    e.db.prepare("INSERT INTO conversations (id, agent_id, title, cwd, created_at) SELECT 'own', agent_id, 'Meu', cwd, 1 FROM conversations LIMIT 1").run()
    e.db.prepare("INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('own-1', 'own', 'person', 'minha', 1)").run()
    e.db.prepare('UPDATE conversations SET deleted_at = 5 WHERE id = ?').run(lost)
    e.db.prepare("UPDATE messages SET text = 'mudei' WHERE id = ?").run(idOf(e, 'message', 'm3'))
    e.db.prepare("UPDATE messages SET deleted_batch = 'b' WHERE id = ?").run(idOf(e, 'message', 'm4'))
    const mine = () => JSON.stringify([many(e.db, "SELECT * FROM messages WHERE conversation_id IN ('own', ?)", lost), many(e.db, "SELECT * FROM conversations WHERE id IN ('own', ?)", lost)])
    const before = mine()
    const opts = { db: e.db, clock: e.clock, git: f.git, ...f.home }

    await assert.rejects(repairImported({ ...opts, backup: () => Promise.reject(new Error('disk full')) }), /disk full/)
    assert.equal(one<{ n: number }>(e.db, "SELECT count(*) n FROM messages WHERE author = 'system'")!.n, 0, 'no backup, no change')

    let backups = 0
    const copies: (string | undefined)[] = []
    const backup = async (had?: string) => (copies.push(had), had ?? (backups++, `copy-${backups}`))
    let asked = 0 // the app closes halfway through the first chat: the next start does the rest, nothing twice
    const half = (await repairImported({ ...opts, closing: () => ++asked > 2, backup })) as Repaired
    assert.deepEqual([half.chats, half.authors + half.files > 0], [0, true])
    const rest = (await repairImported({ ...opts, backup })) as Repaired
    assert.deepEqual([backups, copies], [1, [undefined, 'copy-1']], 'the rest goes on under the same copy')
    assert.deepEqual(Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v + half[k as keyof Repaired]])), { chats: 2, failed: 0, authors: 3, steps: 7, failures: 0, checkpoints: 2, turns: 2, files: 2, noteVersions: 2 })
    assert.deepEqual(many<{ author: string; text: string; deleted_batch: string | null }>(e.db, 'SELECT author, text, deleted_batch FROM messages WHERE conversation_id = ? ORDER BY n', main).slice(2, 5).map((m) => Object.values(m)),
      [['system', 'Reguei tudo', null], ['person', 'mudei', null], ['system', 'Hora de regar', 'b']])
    assert.equal(mine(), before)
    assert.equal(one<{ after: string }>(e.db, 'SELECT after FROM checkpoints WHERE turn_id = ?', idOf(e, 'run', 'r1'))!.after, f.commits[1])
    assert.ok(one<{ r: number }>(e.db, 'SELECT rowid r FROM turns WHERE id = ?', idOf(e, 'run', 'r3'))!.r <= 0, 'under the turns that were already here')

    const after = dump(e)
    assert.equal(await repairImported({ ...opts, backup }), null)
    assert.deepEqual([dump(e), backups], [after, 1])

    // Out of the trash, it is completed too; with the old folder gone, nothing happens.
    e.db.prepare('UPDATE conversations SET deleted_at = NULL WHERE id = ?').run(lost)
    fs.renameSync(f.src, `${f.src}-gone`)
    assert.equal(await repairImported({ ...opts, backup }), null)
    fs.renameSync(`${f.src}-gone`, f.src)
    assert.equal((await repairImported({ ...opts, backup }))!.chats, 1)
    assert.equal(copies.at(-1), undefined, 'a finished repair forgets its copy')
  })
})

test('repair: an open window keeps its running turn, its preview and what is hidden, and reads each repaired chat again once', async (t) => {
  const f = await fixture(t)
  await withEngine(f, async (e) => {
    await bring(f, e)
    asOldImport(f, e)
    const main = idOf(e, 'chat', 'main')
    e.db.prepare("UPDATE messages SET deleted_batch = 'b' WHERE id = ?").run(idOf(e, 'message', 'm4'))
    const messages = many<Message>(e.db, 'SELECT * FROM messages WHERE conversation_id = ? AND deleted_batch IS NULL ORDER BY n', main).map((m) => msgView(m))
    const seq = one<{ n: number }>(e.db, 'SELECT max(seq) n FROM events')!.n
    const turn = { id: 'now', state: 'running' }
    const entry = { id: main, readN: 99, preview: 'Agora', previewAuthor: 'agent', lastMessageAt: NOW, unread: 0, queued: 0, activeTurn: turn, turnStartedAt: NOW, lastTurn: null }
    let s = { ...initialState, seq, state: { seq, conversations: [entry], agents: [], providers: [], projects: [] },
      convs: { [main]: { ...emptyConv(main), loaded: true, seq, messages, turn } } } as unknown as AppState
    await repairImported({ db: e.db, clock: e.clock, git: f.git, ...f.home, backup: async () => 'c' })
    const events = readEvents(e.db, { afterSeq: seq }) as AnyEvent[]
    let reads = 0
    for (const ev of events) {
      if (ev.stream === `conv:${main}` && needsState(s, ev)) reads++
      s = reduce(s, { t: 'event', e: ev })
    }
    assert.deepEqual(s.state!.conversations, [entry])
    assert.deepEqual(s.convs[main]!.messages, messages)
    assert.deepEqual([s.convs[main]!.turn, s.convs[main]!.loaded, reads], [turn, false, 1], 'the store reads the page and the list again')
  })
})

test('repair: a source without the chat leaves it for the right one, without a copy at every start', async (t) => {
  const f = await fixture(t)
  await withEngine(f, async (e) => {
    await bring(f, e)
    asOldImport(f, e)
    let backups = 0
    const opts = { db: e.db, clock: e.clock, git: f.git, ...f.home, backup: async () => `c${++backups}` }
    const file = path.join(f.src, 'statev2.sqlite')
    const src = (sql: string) => { const d = new DatabaseSync(file); d.exec(sql); d.close() }
    const marks = () => many(e.db, "SELECT key FROM kv WHERE key LIKE 'import:complete%'").length
    src(`ALTER TABLE ${P}threads RENAME TO kept; CREATE TABLE ${P}threads AS SELECT * FROM kept WHERE 0`)
    assert.equal(await repairImported(opts), null)
    assert.equal(await repairImported(opts), null)
    assert.deepEqual([backups, marks()], [0, 0])
    // Part of it: one chat was deleted over there after the import.
    src(`DROP TABLE ${P}threads; ALTER TABLE kept RENAME TO ${P}threads; UPDATE ${P}threads SET deleted_at = 'x' WHERE thread_id = 'main'`)
    assert.equal((await repairImported(opts))!.chats, 2)
    assert.equal(kvGet(e.db, 'import:complete:main'), undefined)
    assert.equal(await repairImported(opts), null)
    assert.equal(backups, 1, 'no copy for a chat that is not there')
    src(`UPDATE ${P}threads SET deleted_at = NULL`)
    const last = (await repairImported(opts))!
    assert.deepEqual([last.chats, last.authors], [1, 3])
  })
})

test('repair: a chat that fails waits for the next start and holds nothing else back', async (t) => {
  const f = await fixture(t)
  t.mock.method(console, 'error', () => {})
  await withEngine(f, async (e) => {
    await bring(f, e)
    asOldImport(f, e)
    const opts = { db: e.db, clock: e.clock, git: f.git, ...f.home, backup: async (had?: string) => had ?? 'c' }
    e.db.exec("CREATE TRIGGER broken BEFORE INSERT ON kv WHEN NEW.key = 'import:complete:main' BEGIN SELECT RAISE(ABORT, 'broken'); END")
    const r = (await repairImported(opts))!
    assert.deepEqual([r.chats, r.failed, r.noteVersions], [2, 1, 2])
    e.db.exec('DROP TRIGGER broken')
    assert.deepEqual([(await repairImported(opts))!.chats, await repairImported(opts)], [1, null])
  })
})
