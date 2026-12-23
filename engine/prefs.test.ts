// Settings pages that change what the engine does: snooze, default model and permissions, the global fallback, usage-limit
// handling and generated titles.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseModelSelection, pick } from '../shared/settings.js'
import './api.js' // api and brain/routes import each other: load api first, as the engine does
import { closeVaults } from './brain/vault.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { type Caps, type CommandOf, type CommandType, DEFAULT_SETTINGS, type Delivery, type Message, type ProviderId, type Settings } from './model.js'
import { command, facts, type StoreCtx } from './store.js'
import { cleanTitle, createTitler, titlePrompt } from './titles.js'

const CAPS: Caps = { verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true, compact: 'native',
  usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: [] }
const testbin = (name: string): string =>
  fileURLToPath(new URL(import.meta.url.includes('/dist/engine/') ? `../../engine/testbin/${name}` : `./testbin/${name}`, import.meta.url))

function setup(t: test.TestContext, prefs: Settings['prefs'] = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-prefs-'))
  const db = openDb(path.join(dir, 'engine.db'))
  t.after(() => (closeVaults(dir), db.close(), fs.rmSync(dir, { recursive: true, force: true })))
  const clock = fixedClock()
  const settings = (): Settings => ({ ...DEFAULT_SETTINGS, prefs })
  const ctx: StoreCtx = { db, clock, env: {}, chatsDir: path.join(dir, 'chats'), dataDir: dir, settings, caps: () => CAPS, bin: () => undefined,
    closing: () => false, detected: () => ({ claude: { found: true, path: '/bin/claude', version: '2.1.302' } }) }
  const f = facts(ctx)
  let n = 0
  const ok = <K extends CommandType>(type: K, payload: CommandOf<K>['payload']) => {
    const r = command(ctx, { id: `cmd${++n}`, type, payload })
    assert.ok('receipt' in r && r.receipt.status === 'accepted', JSON.stringify(r))
    return r.receipt.result as Record<string, any>
  }
  const no = <K extends CommandType>(type: K, payload: CommandOf<K>['payload']) => {
    const r = command(ctx, { id: `cmd${++n}`, type, payload })
    assert.ok('receipt' in r && r.receipt.status === 'rejected', JSON.stringify(r))
    return r.receipt.error!.code
  }
  const row = <T extends object = Record<string, unknown>>(sql: string, ...a: (string | number)[]) => db.prepare(sql).get(...a) as T
  /** What pump() does for one conversation, then the claim and the provider's ack: a running turn. */
  const start = (conversationId = 'c1', provider: ProviderId = 'claude') => {
    const ds = db.prepare(`SELECT * FROM deliveries WHERE conversation_id = ? AND state = 'queued' AND hold_reason IS NULL`).all(conversationId) as Delivery[]
    db.prepare(`UPDATE deliveries SET state = 'starting' WHERE id IN (${ds.map(() => '?').join(',')})`).run(...ds.map((d) => d.id))
    const e = db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, 0, 0)`)
      .run(ds[0]!.lane, JSON.stringify({ deliveryIds: ds.map((d) => d.id), provider }))
    const c = f.claimStart(Number(e.lastInsertRowid))!
    f.markSent(c.turnId, c.sent)
    f.effectDone(Number(e.lastInsertRowid))
    f.acked(c.turnId)
    return c
  }
  return { dir, db, ctx, clock, f, ok, no, row, start }
}

test('parseModelSelection: provider:model, or a bare provider', () => {
  assert.deepEqual(parseModelSelection('claude:opus'), { provider: 'claude', model: 'opus' })
  assert.deepEqual(parseModelSelection(' Codex '), { provider: 'codex', model: '' })
  assert.deepEqual(parseModelSelection('opencode:a:b'), { provider: 'opencode', model: 'a:b' })
  assert.deepEqual(parseModelSelection('antigravity:g'), { provider: 'antigravity', model: 'g' })
  assert.equal(parseModelSelection(''), null)
  assert.equal(parseModelSelection('nope:x'), null)
})

test('snooze: a time ahead, refused while queued, woken by unsnooze or a new message', (t) => {
  const s = setup(t)
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  const now = s.clock.now()
  assert.equal(s.no('conversation.snooze', { conversationId: 'c1', until: now }), 'snooze_passed')
  assert.equal(s.no('conversation.snooze', { conversationId: 'c1', until: now + 400 * 86_400_000 }), 'snooze_too_far')
  assert.equal(s.no('conversation.snooze', { conversationId: 'nope', until: now + 1000 }), 'not_found')
  s.ok('conversation.snooze', { conversationId: 'c1', until: now + 3_600_000 })
  assert.deepEqual({ ...s.row('SELECT snoozed_until, snoozed_at FROM conversations') }, { snoozed_until: now + 3_600_000, snoozed_at: now })
  s.ok('conversation.unsnooze', { conversationId: 'c1' })
  assert.deepEqual({ ...s.row('SELECT snoozed_until, snoozed_at FROM conversations') }, { snoozed_until: null, snoozed_at: null })

  s.ok('conversation.snooze', { conversationId: 'c1', until: now + 3_600_000 })
  s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  assert.equal(s.row<{ snoozed_until: number | null }>('SELECT snoozed_until FROM conversations').snoozed_until, null, 'writing again wakes it')
  assert.equal(s.no('conversation.snooze', { conversationId: 'c1', until: now + 3_600_000 }), 'snooze_busy', 'a queued message')
})

test('new agents and conversations follow "Permissões" and "Modelo padrão" once set', (t) => {
  const untouched = setup(t)
  untouched.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  assert.equal(untouched.row<{ level: string }>('SELECT level FROM agents').level, pick({}, 'defaultRuntimeMode'), 'the Settings page shows the level a new agent really gets')
  assert.equal(pick({ defaultRuntimeMode: 'full' }, 'defaultRuntimeMode'), 'full', 'a saved choice stays')

  const s = setup(t, { defaultRuntimeMode: 'edits', defaultModelSelection: 'claude:opus' })
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  s.ok('agent.create', { agentId: 'a2', name: 'Bia', provider: 'codex' })
  s.ok('agent.create', { agentId: 'a3', name: 'Cris', provider: 'claude', level: 'full' })
  assert.deepEqual(s.db.prepare('SELECT id, level FROM agents ORDER BY id').all().map((r) => ({ ...r })),
    [{ id: 'a1', level: 'edits' }, { id: 'a2', level: 'edits' }, { id: 'a3', level: 'full' }])
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a2' })
  assert.deepEqual(s.db.prepare('SELECT id, model FROM conversations ORDER BY id').all().map((r) => ({ ...r })), [{ id: 'c1', model: 'opus' }, { id: 'c2', model: null }])
})

test('usage limit: the fallback model takes over, "Adiar até os limites voltarem" snoozes, resume off fails the message', (t) => {
  const resetsAt = Date.UTC(2026, 0, 1) + 3_600_000
  const until = resetsAt + 30_000
  const limit = { outcome: 'failed' as const, failure: { class: 'limit' as const, message: 'usage limit', source: 'protocol' as const, resetsAt } }
  const turn = (s: ReturnType<typeof setup>) => {
    s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
    s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
    s.ok('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
    return s.start()
  }
  const plain = setup(t)
  plain.f.ended(turn(plain).turnId, limit)
  assert.deepEqual({ ...plain.row('SELECT state, hold_reason FROM deliveries') }, { state: 'queued', hold_reason: 'rest' }, 'untouched: waits for the reset')
  assert.equal(plain.row<{ snoozed_until: number | null }>('SELECT snoozed_until FROM conversations').snoozed_until, null)

  const fb = setup(t, { autoFallback: true, fallbackModelSelection: 'codex:gpt-5' })
  fb.f.ended(turn(fb).turnId, limit)
  assert.deepEqual({ ...fb.row('SELECT state, hold_reason FROM deliveries') }, { state: 'queued', hold_reason: null }, 'free to start on the fallback')
  assert.equal(JSON.parse(fb.row<Message>(`SELECT * FROM messages WHERE kind = 'notice'`).meta).code, 'fallback')

  const snooze = setup(t, { snoozeLimitedThreads: true })
  snooze.f.ended(turn(snooze).turnId, limit)
  assert.equal(snooze.row<{ snoozed_until: number }>('SELECT snoozed_until FROM conversations').snoozed_until, until)

  const off = setup(t, { autoResumeLimitedThreads: false })
  off.f.ended(turn(off).turnId, limit)
  assert.deepEqual({ ...off.row('SELECT state, reason FROM deliveries') }, { state: 'failed', reason: 'exhausted' })
})

test('titles: the prompt carries the instructions, the answer is cleaned', () => {
  assert.match(titlePrompt('oi', 'olá', 'Always in English'), /Extra instructions from the user: Always in English/)
  assert.doesNotMatch(titlePrompt('oi', 'olá', '  '), /Extra instructions/)
  assert.equal(cleanTitle('{"result":"\\"Fix the login bug.\\"\\nmore"}'), 'Fix the login bug')
  assert.equal(cleanTitle('Título: **Revisar PR**'), 'Revisar PR')
  assert.equal(cleanTitle('  \n'), null)
})

test('titles: a generated title replaces the placeholder once, never a rename', async (t) => {
  const s = setup(t, { textGenerationModel: 'claude:haiku', threadTitleInstructions: 'short' })
  const log = path.join(s.dir, 'title.json')
  const bin = { command: process.execPath, args: [testbin('fake-claude-title.mjs')], env: { FAKE_TITLE: 'Ajustar o login', FAKE_TITLE_LOG: log } }
  const titler = createTitler({ db: s.db, clock: s.clock, settings: s.ctx.settings, bin: () => bin, cwd: s.dir, closing: () => false })
  s.ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  s.ok('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  s.ok('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  for (const [c, m] of [['c1', 'm1'], ['c2', 'm2']] as const) {
    s.ok('message.send', { conversationId: c, messageId: m, text: 'arruma o login do app' })
    const turn = s.start(c)
    s.f.text(turn.turnId, 'Feito.')
    s.f.ended(turn.turnId, { outcome: 'completed' })
  }
  assert.equal(s.row<{ title: string }>(`SELECT title FROM conversations WHERE id = 'c1'`).title, 'arruma o login do app')
  s.ok('conversation.rename', { conversationId: 'c2', title: 'Meu nome' })
  titler.check()
  await titler.idle()
  assert.deepEqual(s.db.prepare('SELECT id, title, title_pending FROM conversations ORDER BY id').all().map((r) => ({ ...r })),
    [{ id: 'c1', title: 'Ajustar o login', title_pending: 0 }, { id: 'c2', title: 'Meu nome', title_pending: 0 }])
  const ran = JSON.parse(fs.readFileSync(log, 'utf8')) as { argv: string[]; input: string }
  assert.deepEqual(ran.argv.slice(-2), ['--model', 'haiku'])
  assert.equal(ran.argv[ran.argv.indexOf('--setting-sources') + 1], 'user', 'never a folder\'s own settings')
  assert.match(ran.input, /arruma o login do app[\s\S]*Feito\./)
  assert.match(ran.input, /short/)
})
