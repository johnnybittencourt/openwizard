import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './api.js' // api and brain/routes import each other: load api first, as the engine does
import { readAnswer, writeAutoNotes } from './autoNotes.js'
import { appendLog, LOG_MAX_BYTES } from './brain/log.js'
import { closeVaults, openVault } from './brain/vault.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { type Caps, type CommandOf, type CommandType, DEFAULT_SETTINGS, type Delivery, KV, type Settings } from './model.js'
import { kvGet, kvSet } from './rows.js'
import { advanceRuns, afterBoot, command, facts, type StoreCtx } from './store.js'
import { chat, run, scripted, until } from './testkit.js'

const CAPS: Caps = { verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true, compact: 'native',
  usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: [] }
const LOG = 'Diário do projeto.md'

function setup(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-notes-'))
  const db = openDb(path.join(dir, 'engine.db'))
  t.after(() => (closeVaults(dir), db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  const clock = fixedClock()
  let settings: Settings = DEFAULT_SETTINGS
  const ctx: StoreCtx = { db, clock, env: {}, chatsDir: path.join(dir, 'chats'), dataDir: dir, settings: () => settings,
    caps: () => CAPS, bin: () => undefined, closing: () => false, detected: () => ({ claude: { found: true, path: '/bin/claude', version: '2.1.302' } }) }
  const f = facts(ctx)
  let n = 0
  const ok = <K extends CommandType>(type: K, payload: CommandOf<K>['payload']) => {
    const r = command(ctx, { id: `cmd${++n}`, type, payload })
    assert.ok('receipt' in r && r.receipt.status === 'accepted', JSON.stringify(r))
  }
  const start = (conversationId: string) => {
    const ds = db.prepare(`SELECT * FROM deliveries WHERE conversation_id = ? AND state = 'queued'`).all(conversationId) as unknown as Delivery[]
    for (const d of ds) db.prepare(`UPDATE deliveries SET state = 'starting' WHERE id = ?`).run(d.id)
    const e = Number(db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, 0, 0)`)
      .run(ds[0]!.lane, JSON.stringify({ deliveryIds: ds.map((d) => d.id), provider: 'claude' })).lastInsertRowid)
    const c = f.claimStart(e)!
    f.markSent(c.turnId, c.sent)
    f.effectDone(e)
    f.acked(c.turnId)
    return c.turnId
  }
  const send = (conversationId: string, text: string) => (ok('message.send', { conversationId, messageId: `m${++n}`, text }), start(conversationId))
  const step = (turnId: string, name: string, kind: 'file_change' | 'command' | 'mcp', input: Record<string, unknown> = {}) => {
    const id = `k${++n}`
    f.tool(turnId, { t: 'tool', phase: 'start', id, name, kind, input })
    f.tool(turnId, { t: 'tool', phase: 'end', id, name, kind, ok: true })
  }
  const edit = (turnId: string, file: string) => step(turnId, 'Edit', 'file_change', { file_path: file, old_string: 'a', new_string: 'b' })
  const end = (turnId: string, text: string) => {
    if (text) f.text(turnId, text)
    clock.advance(1_000)
    f.ended(turnId, { outcome: 'completed' })
  }
  ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  ok('agent.create', { agentId: 'a2', name: 'Beto', provider: 'claude' })
  ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  ok('project.create', { projectId: 'p1', name: 'App', conversationId: 'c1' })
  const vault = (scope = 'p1') => openVault({ data: dir, chats: ctx.chatsDir }, scope)
  const log = (scope = 'p1') => { try { return vault(scope).read(LOG).content } catch { return '' } }
  return { dir, db, ctx, clock, f, ok, start, send, step, edit, end, vault, log, note: () => writeAutoNotes(ctx),
    set: (prefs: Settings['prefs']) => void (settings = { ...DEFAULT_SETTINGS, prefs }), queued: () => kvGet<string[]>(db, KV.autoNotes) ?? [] }
}

test('work the AI did not note gets one entry: request, answer, what was decided and dropped, files; talk gets none', (t) => {
  const s = setup(t)
  s.end(s.send('c1', 'oi, tudo bem?'), 'Tudo bem! Como posso ajudar?')
  s.note()
  assert.equal(s.log(), '')
  assert.deepEqual(s.queued(), [])

  const id = s.send('c1', 'Deixe a busca mais rápida')
  s.f.text(id, 'Vou olhar.')
  s.edit(id, 'src/busca.ts')
  s.end(id, 'A busca agora usa um índice.\n\n- Decidido: usar SQLite\n- Descartado: cache em memória, porque ficava velho')
  s.note()
  const entry = s.log()
  assert.match(entry, /^## \d{4}-\d\d-\d\d \d\d:\d\d\n\n/)
  assert.equal(entry.replace(/^.*\n\n/, ''), ['- pedido: Deixe a busca mais rápida', '- feito: A busca agora usa um índice.', '- decidido: usar SQLite',
    '- descartado: cache em memória, porque ficava velho (src/busca.ts)', '- arquivos: src/busca.ts', ''].join('\n'))
  // The exit came after the note was written and before the queue was: the same turn again writes nothing twice.
  s.db.exec('BEGIN')
  kvSet(s.db, KV.autoNotes, [id])
  s.db.exec('COMMIT')
  s.note()
  assert.equal(s.log(), entry)
  assert.deepEqual(s.queued(), [])
})

test('an entry the AI wrote itself is not doubled, and nothing is written with the setting off', (t) => {
  const s = setup(t)
  const id = s.send('c1', 'mude')
  s.edit(id, 'a.ts')
  s.step(id, 'mcp__openwizard__log_entry', 'mcp', { text: 'feito' })
  s.end(id, 'Pronto.')
  s.note()
  assert.equal(s.log(), '')
  s.set({ autoNotes: false })
  const off = s.send('c1', 'mude outra vez')
  s.edit(off, 'a.ts')
  s.end(off, 'Pronto.')
  s.set({})
  s.note()
  assert.equal(s.log(), '')
})

test('a task handed to another AI: waits for the round to end, says who gave what to whom, failures included', (t) => {
  const s = setup(t)
  const lead = s.send('c1', 'Refaça a loja')
  for (const [id, task] of [['w1', 'Carrinho'], ['w2', 'Pagamento']] as const) {
    s.ok('conversation.create', { conversationId: id, agentId: 'a2', projectId: 'p1', title: task, channel: JSON.stringify({ worker_of: 'c1', task }) })
  }
  const w1 = s.send('w1', '[Do chat "Loja"]\nfaça')
  s.edit(w1, 'cart.ts')
  s.end(w1, 'Carrinho pronto.')
  s.note()
  assert.equal(s.log(), '', 'the one who asked is still at work and may note it')
  const w2 = s.send('w2', '[Do chat "Loja"]\nfaça')
  s.clock.advance(1_000)
  s.f.ended(w2, { outcome: 'failed', failure: { class: 'other', message: 'sem acesso ao banco', source: 'status' } })
  s.end(lead, 'Dividi em duas partes.')
  s.end(s.start('c1'), 'Carrinho feito; pagamento falhou.')
  s.note()
  const text = s.log()
  assert.equal(text.match(/^## /gm)?.length, 1, text)
  assert.match(text, /- pedido: Refaça a loja\n/)
  assert.match(text, /- Ana → Beto: Carrinho: entregue, Carrinho pronto\.\n/)
  assert.match(text, /- Ana → Beto: Pagamento: falhou \(sem acesso ao banco\)\n/)
  assert.match(text, /- arquivos: cart\.ts\n/)

  // The one who asked noted it after hearing the result: nothing to add.
  const w3 = s.send('w1', '[Do chat "Loja"]\nmais')
  s.edit(w3, 'cart.ts')
  s.end(w3, 'Feito.')
  const back = s.start('c1')
  s.step(back, 'log_entry', 'mcp')
  s.end(back, 'Anotado.')
  s.note()
  assert.equal(s.log(), text)
})

test('work stopped halfway is noted as tried; one cut by an exit too, once', (t) => {
  const s = setup(t)
  const id = s.send('c1', 'Troque o banco')
  s.edit(id, 'db.ts')
  s.ok('turn.stop', { turnId: id })
  s.f.ended(id, { outcome: 'interrupted' })
  s.note()
  assert.match(s.log(), /- tentado, parado antes do fim: Troque o banco\n- arquivos: db\.ts\n$/)
  // "Send now" is a correction on the way, not a failed attempt.
  s.clock.advance(60_000)
  const first = s.send('c1', 'Pinte de azul')
  s.edit(first, 'cor.css')
  s.db.prepare(`UPDATE turns SET end_reason = 'steered' WHERE id = ?`).run(first)
  s.f.ended(first, { outcome: 'interrupted' })
  s.end(s.send('c1', 'azul não, verde'), 'Ficou verde.')
  s.note()
  assert.match(s.log(), /\n\n- pedido: Pinte de azul\n- feito: Ficou verde\.\n- arquivos: cor\.css\n$/)
  const row = s.db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as Parameters<typeof afterBoot>[1][number]
  s.db.exec('BEGIN')
  afterBoot(s.ctx, [row], [])
  s.db.exec('COMMIT')
  assert.deepEqual(s.queued(), [id], 'a turn the last exit cut is looked at too')
  const before = s.log()
  s.note()
  assert.equal(s.log(), before)
})

test('no secret, no path of this computer, members in the project are logged, and each project keeps its own', (t) => {
  const s = setup(t)
  const key = `sk-${'a1'.repeat(12)}`
  const id = s.send('c1', `use a chave ${key}, a senha é Xy12345z, em ${path.join(os.homedir(), 'loja')}`)
  s.edit(id, 'a.ts')
  s.end(id, `Configurei com password: Xy12345z\n${'texto '.repeat(500)}`)
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  s.ok('project.create', { projectId: 'p2', name: 'Outro', conversationId: 'c2' })
  const other = s.send('c2', 'segredo do outro projeto')
  s.edit(other, 'b.ts')
  s.end(other, 'Pronto.')
  s.note()
  const text = s.log()
  assert.ok(text.includes('pedido: use a chave <redacted>'), text)
  for (const bad of [key, 'Xy12345z', os.homedir(), 'outro projeto']) assert.ok(!text.includes(bad), bad)
  assert.ok(Buffer.byteLength(text) < 700, 'short whatever the answer')
  assert.match(s.log('p2'), /segredo do outro projeto/)

  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["view","chat","run"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('maria', 's1', 'Maria', 'gd', 0)`)
  const g = s.send('c1', 'pedido da convidada')
  s.db.exec(`UPDATE messages SET author_device_id = 'gd' WHERE text = 'pedido da convidada'`)
  s.edit(g, 'g.ts')
  s.end(g, 'Pronto.')
  s.note()
  assert.match(s.log(), /pedido da convidada/)
  assert.ok(!s.log('p2').includes('pedido da convidada'))

  // A guest turn in a chat outside any project never lands in 'geral'.
  s.ok('conversation.create', { conversationId: 'c-loose', agentId: 'a1' })
  const loose = s.send('c-loose', 'fora do projeto')
  s.db.exec(`UPDATE messages SET author_device_id = 'gd' WHERE text = 'fora do projeto'`)
  s.edit(loose, 'l.ts')
  s.end(loose, 'Pronto.')
  s.note()
  assert.equal(s.log('geral'), '')

  // Let in no more, only to look, or to another project: what they still had running writes nothing in the log.
  for (const [n, change, back] of [['so-olha', `UPDATE shares SET scopes = '["view"]'`, `UPDATE shares SET scopes = '["view","chat"]'`],
    ['outro', `UPDATE shares SET target_id = 'p2'`, `UPDATE shares SET target_id = 'p1'`], ['saiu', 'UPDATE share_people SET revoked_at = 1', 'UPDATE share_people SET revoked_at = NULL']] as const) {
    for (const now of [change, back]) {
      const x = s.send('c1', `${n} ${now === back}`)
      s.db.prepare(`UPDATE messages SET author_device_id = 'gd' WHERE text = ?`).run(`${n} ${now === back}`)
      s.edit(x, `${n}.ts`)
      s.end(x, 'Pronto.')
      s.db.exec(now)
      s.note()
    }
    assert.deepEqual([s.log().includes(`${n} false`), s.log().includes(`${n} true`)], [false, true], n)
  }
})

test('a routine is noted like any work, in a shared project too, by its name: never what its check or a web address brought', (t) => {
  const s = setup(t)
  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["view","chat","run"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('maria', 's1', 'Maria', 'gd', 0)`)
  s.ok('routine.create', { routineId: 'r1', name: 'Revisão da noite', agentId: 'a1', prompt: 'texto do pedido', schedule: '0 3 * * *', projectId: 'p1' })
  for (const [runId, brought] of [['x1', { checkOutput: 'saida-da-checagem' }], ['x2', { webhookBody: '{"corpo":"do-endereco"}' }]] as const) {
    s.ok('routine.run', { routineId: 'r1', runId, ...brought })
    const id = s.start('routine-r1')
    const sent = (s.db.prepare(`SELECT m.text FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE d.turn_id = ?`).get(id) as { text: string }).text
    assert.match(sent, /saida-da-checagem|do-endereco/)
    s.edit(id, `${runId}.ts`)
    if (runId === 'x1') s.end(id, 'Arrumei a busca.')
    else s.f.ended(id, { outcome: 'failed', failure: { class: 'network', message: 'x', provider: 'claude' } } as never)
    advanceRuns(s.ctx)
    s.note()
  }
  const text = s.log()
  assert.match(text, /pedido: Revisão da noite/)
  for (const kept of ['Arrumei a busca', 'x1.ts', 'x2.ts']) assert.ok(text.includes(kept), text)
  for (const raw of ['texto do pedido', 'saida-da-checagem', 'do-endereco']) assert.ok(!text.includes(raw), text)
})

test('a long log moves its oldest entries, word for word, to a note per month; what the person wrote or changed stays', (t) => {
  const s = setup(t)
  const v = s.vault()
  v.create(LOG, '# Loja\n\nMinhas regras.\n')
  const add = (day: string, text: string) => appendLog(v, 'pt-BR', { heading: `## ${day} 10:00`, text, agentId: 'a1', force: true })
  add('2026-09-01', 'decidido: a primeira')
  add('2026-09-02', 'a pessoa muda esta')
  const cur = v.read(LOG)
  v.edit(LOG, `${cur.content.replace('a pessoa muda esta', 'mudei eu')}\n## 2026-09-03\n\nescrita por mim\n`, cur.hash)
  const all: string[] = []
  for (let i = 0; i < 45; i++) {
    const month = i < 20 ? '10' : '11', entry = `linha ${i} ${'x'.repeat(900)}`
    all.push(entry)
    add(`2026-${month}-${String((i % 28) + 1).padStart(2, '0')}`, entry)
  }
  const now = v.read(LOG).content
  assert.ok(Buffer.byteLength(now) < LOG_MAX_BYTES)
  assert.match(now, /^# Loja\n\nMinhas regras\.\n\nMeses anteriores: \[\[Diário do projeto\/2026-09\]\] \[\[Diário do projeto\/2026-10\]\]/)
  assert.ok(now.includes('mudei eu') && now.includes('escrita por mim') && !now.includes('a primeira'))
  const older = v.list({ folder: 'Diário do projeto' }).notes.map((n) => v.read(n.path).content).join('\n')
  assert.ok(older.includes('## 2026-09-01 10:00\n\ndecidido: a primeira'))
  for (const e of all) assert.equal(`${now}\n${older}`.split(e).length, 2, e.slice(0, 9))
  assert.deepEqual(v.read(LOG).links.map((l) => l.path !== null), v.read(LOG).links.map(() => true))
})

test('an entry that starts like one already moved is moved too, and one that starts like the last one is written', (t) => {
  const s = setup(t)
  const v = s.vault()
  const add = (text: string, once = false) => appendLog(v, 'pt-BR', { heading: '## 2026-09-01 10:00', text, agentId: 'a1', force: true }, once)
  add('- feito: loja\n- arquivos: a.ts')
  add('- feito: loja', true)
  assert.equal(v.read(LOG).content.match(/^## /gm)?.length, 2)
  add('- feito: loja', true)
  assert.equal(v.read(LOG).content.match(/^## /gm)?.length, 2, 'the very same one is not')
  for (let i = 0; i < 40; i++) add(`linha ${i} ${'x'.repeat(900)}`)
  const month = v.read('Diário do projeto/2026-09.md').content
  assert.ok(month.includes('- feito: loja\n- arquivos: a.ts\n') && month.includes('\n\n- feito: loja\n\n'), month.slice(0, 200))
})

test('looking for old entries reads only the recent history, however long it is', (t) => {
  const s = setup(t)
  const v = s.vault()
  v.create(LOG, '# Loja\n\nMinhas regras.\n')
  const read = t.mock.method(v, 'revisionContent')
  let most = 0
  for (let i = 0; i < 120; i++) {
    const before = read.mock.callCount()
    appendLog(v, 'pt-BR', { heading: '## 2026-09-01 10:00', text: `linha ${i} ${'x'.repeat(900)}`, agentId: 'a1', force: true })
    most = Math.max(most, read.mock.callCount() - before)
  }
  assert.ok(most > 0 && most < 50, String(most))
})

test('why it failed is said in words, never as a code', (t) => {
  const s = setup(t)
  const fail = (text: string, failure: { class: 'network' | 'other'; message: string }) => {
    const id = s.send('c1', text)
    s.edit(id, 'a.ts')
    s.f.ended(id, { outcome: 'failed', failure: { ...failure, source: 'status' } })
    s.clock.advance(60_000)
    s.note()
  }
  fail('um', { class: 'network', message: 'ECONNRESET' })
  assert.match(s.log(), /tentado, não terminou \(sem conexão\): um\n/)
  fail('dois', { class: 'other', message: '' })
  assert.match(s.log(), /tentado, não terminou \(erro\): dois\n/)
})

test('reading an answer: lists under a heading count, ordinary words do not', () => {
  assert.deepEqual(readAnswer('Pronto.\n\n## Decisões\n- usar Postgres\n\n## Tentei e descartei\n1. Redis: caro demais\n\nFim.\n```\ndecidido: código\n```'),
    { done: 'Pronto. Fim.', decided: ['usar Postgres'], discarded: ['Redis: caro demais'] })
  assert.deepEqual(readAnswer('A decision tree splits data. O copo é descartável.'),
    { done: 'A decision tree splits data. O copo é descartável.', decided: [], discarded: [] })
  // As real AIs wrote it.
  assert.deepEqual(readAnswer('- **Abandonada:** a versão com laço, longa demais\n- **Não deu certo:** nada falhou. Não criei teste.\n- Nenhuma tentativa foi descartada.\n- O que não deu certo / foi descartado: Redis').discarded,
    ['a versão com laço, longa demais', 'Redis'], 'abandoned is dropped; "nothing" is not an attempt')
  assert.deepEqual(readAnswer(`${'A tentativa inicial deixou quebras de linha no arquivo; corrigi e confirmei que carrega. '.repeat(2)}A versão com for foi descartada por ser longa demais.`).discarded,
    ['A versão com for foi descartada por ser longa demais.'], 'of a long paragraph, the part that says it')
  assert.deepEqual(readAnswer('- Redis não deu certo: nada era salvo\n- Cache em memória não funcionou: ficava velho').discarded,
    ['Redis não deu certo: nada era salvo', 'Cache em memória não funcionou: ficava velho'], 'what was dropped keeps its name')
})

test('the running engine notes a turn by itself, and one that ended just before the exit after the next start', async () => {
  const codex = scripted({ ...CAPS, steer: 'native' }, { send: (x) => {
    x.emit({ t: 'ack' })
    x.emit({ t: 'tool', phase: 'start', id: 'k1', name: 'Edit', kind: 'file_change', input: { file_path: 'a.ts', old_string: 'a', new_string: 'b' } })
    x.emit({ t: 'tool', phase: 'end', id: 'k1', name: 'Edit', kind: 'file_change', ok: true })
    x.emit({ t: 'text', delta: 'Pronto.' })
    x.emit({ t: 'end', outcome: 'completed' })
  } })
  await run({ adapters: { codex: codex.adapter } }, async (te) => {
    await chat(te, { agent: { provider: 'codex', model: 'gpt-5' } })
    const file = path.join(te.dir, 'brain', 'geral', LOG)
    const count = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('- pedido: ').length - 1 : 0)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'um' })
    await until(() => count() === 1, 'the first note')
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'dois' })
    await until(() => (kvGet<string[]>(te.engine.db, KV.autoNotes) ?? []).length === 1 || count() === 2, 'the second turn ended')
    await te.restart()
    await until(() => count() === 2, 'the second note')
  })
})
