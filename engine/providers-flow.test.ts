import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { DEFAULT_SETTINGS, type Caps, type ProviderId } from './model.js'
import { pump } from './scheduler.js'
import { signOutCli } from './signin.js'
import { accountHome, command, conversationSnapshot, state, type StoreCtx } from './store.js'

const CAPS: Caps = {
  verified: true,
  resume: true,
  steer: 'restart',
  interruptAck: true,
  approvals: true,
  compact: 'native',
  usage: 'per_turn',
  effort: true,
  process: 'per_lane',
  respawnOn: [],
}

function makeCtx(dir: string, db: ReturnType<typeof openDb>): StoreCtx {
  return {
    db,
    clock: fixedClock(Date.UTC(2026, 11, 15, 12, 0, 0)),
    env: {},
    chatsDir: path.join(dir, 'chats'),
    dataDir: dir,
    settings: () => DEFAULT_SETTINGS,
    caps: (p: ProviderId) => (p === 'claude' || p === 'codex' || p === 'antigravity' ? CAPS : undefined),
    bin: () => undefined,
    closing: () => false,
    detected: () => ({
      claude: { found: true, path: '/bin/claude', version: '2.1.0', login: 'ok', account: 'Max' },
      codex: { found: true, path: '/bin/codex', version: '0.166.0', login: 'ok', account: 'ChatGPT Plus' },
      antigravity: { found: true, path: '/bin/agy', version: '0.9.1', login: 'ok', account: 'Google AI Pro' },
    }),
  }
}

test('default provider enable/disable persists across DB reopen and blocks message.send while disabled', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-flow-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const dbPath = path.join(dir, 'engine.db')

  let db = openDb(dbPath)
  let ctx = makeCtx(dir, db)
  const run = (id: string, type: string, payload: Record<string, unknown>) => {
    const r = command(ctx, { id, type, payload })
    assert.ok('receipt' in r, `unexpected command error: ${JSON.stringify(r)}`)
    return r.receipt
  }

  assert.equal(state(ctx).providers.find((p) => p.id === 'claude')?.enabled, true)
  assert.equal(run('c1', 'agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' }).status, 'accepted')
  assert.equal(run('c2', 'conversation.create', { conversationId: 'conv-1', agentId: 'a1', title: 'Chat' }).status, 'accepted')

  // Turn off default Claude provider
  assert.equal(run('c3', 'login.update', { login: 'default:claude', enabled: false }).status, 'accepted')
  assert.equal(state(ctx).providers.find((p) => p.id === 'claude')?.enabled, false)

  // message.send must refuse with provider_disabled while disabled
  const blocked = run('c4', 'message.send', { conversationId: 'conv-1', messageId: 'm1', text: 'ola' })
  assert.equal(blocked.status, 'rejected')
  assert.equal(blocked.error?.code, 'provider_disabled')

  // Persists across restart (DB reopen)
  db.close()
  db = openDb(dbPath)
  ctx = makeCtx(dir, db)
  assert.equal(state(ctx).providers.find((p) => p.id === 'claude')?.enabled, false)

  // Turning back on restores message.send
  assert.equal(run('c5', 'login.update', { login: 'default:claude', enabled: true }).status, 'accepted')
  assert.equal(state(ctx).providers.find((p) => p.id === 'claude')?.enabled, true)
  assert.equal(run('c6', 'message.send', { conversationId: 'conv-1', messageId: 'm2', text: 'agora vai' }).status, 'accepted')
  db.close()
})

test('account.delete detaches active agents, preserves chat history, cleans leftovers, and allows immediate re-add', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-del-'))
  t.after(() => { try { db.close() } catch {} fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  const db = openDb(path.join(dir, 'engine.db'))
  const ctx = makeCtx(dir, db)
  const run = (id: string, type: string, payload: Record<string, unknown>) => {
    const r = command(ctx, { id, type, payload })
    assert.ok('receipt' in r)
    return r.receipt
  }

  assert.equal(run('a1', 'account.create', { accountId: 'acc-work', provider: 'claude', label: 'Trabalho' }).status, 'accepted')
  assert.equal(run('a2', 'agent.create', { agentId: 'ag-work', name: 'Work', provider: 'claude', accountId: 'acc-work' }).status, 'accepted')
  assert.equal(run('a3', 'conversation.create', { conversationId: 'conv-work', agentId: 'ag-work', title: 'Projeto' }).status, 'accepted')
  assert.equal(run('a4', 'message.send', { conversationId: 'conv-work', messageId: 'm1', text: 'historico importante' }).status, 'accepted')
  // Simulate leftover import kv mapping
  db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('import:account:prod-1', ?)`).run(JSON.stringify('acc-work'))
  db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('import:account_home:acc-work', ?)`).run(JSON.stringify('/tmp/x'))

  // Deleting an account used by an active agent succeeds (detaches agent, keeps chat history)
  assert.equal(run('a5', 'account.delete', { accountId: 'acc-work' }).status, 'accepted')
  assert.equal((state(ctx).accounts ?? []).length, 0)
  assert.equal(state(ctx).agents.find((a) => a.id === 'ag-work')?.accountId, null)
  const snap = conversationSnapshot(ctx, 'conv-work')
  assert.ok(snap?.messages.some((m) => m.text === 'historico importante'), 'chat history preserved')
  assert.equal(db.prepare(`SELECT count(*) n FROM kv WHERE key LIKE 'import:account%'`).get()?.n, 0, 'import leftovers cleared')
  assert.equal(fs.existsSync(accountHome(ctx, 'acc-work')), false, 'account folder removed')

  if (process.platform === 'win32') { // a program still in the folder holds it; its login goes once that program ends
    assert.equal(run('h1', 'account.create', { accountId: 'acc-held', provider: 'claude', label: 'Preso' }).status, 'accepted')
    const home = accountHome(ctx, 'acc-held')
    const holder = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: home, stdio: ['ignore', 'pipe', 'ignore'] })
    t.after(() => { holder.kill() })
    await once(holder.stdout, 'data')
    assert.equal(run('h2', 'account.delete', { accountId: 'acc-held' }).status, 'accepted')
    assert.equal(fs.existsSync(home), true, 'held')
    holder.kill()
    for (let i = 0; i < 100 && fs.existsSync(home); i++) await new Promise((r) => setTimeout(r, 50))
    assert.equal(fs.existsSync(home), false, 'gone after the program ended')
  }

  // Re-adding with the same id and label succeeds cleanly with no duplicates
  assert.equal(run('a6', 'account.create', { accountId: 'acc-work', provider: 'claude', label: 'Trabalho' }).status, 'accepted')
  assert.equal((state(ctx).accounts ?? []).filter((a) => a.label === 'Trabalho').length, 1)
})

test('signOutCli signs out per-instance Antigravity and Claude config folders independently', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-signout-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

  // Antigravity: two isolated GEMINI_HOME profiles
  const homeA = path.join(dir, 'agy-a')
  const homeB = path.join(dir, 'agy-b')
  fs.mkdirSync(path.join(homeA, 'antigravity-acp'), { recursive: true })
  fs.mkdirSync(path.join(homeB, 'antigravity-acp'), { recursive: true })
  fs.writeFileSync(path.join(homeA, 'antigravity-acp', 'acp_token.json'), '{"access_token":"a"}')
  fs.writeFileSync(path.join(homeB, 'antigravity-acp', 'acp_token.json'), '{"access_token":"b"}')

  const agyRes = await signOutCli('antigravity', undefined, { GEMINI_HOME: homeA }, dir)
  assert.equal(agyRes.ok, true)
  assert.equal(fs.existsSync(path.join(homeA, 'antigravity-acp', 'acp_token.json')), false, 'profile A signed out')
  assert.equal(fs.existsSync(path.join(homeB, 'antigravity-acp', 'acp_token.json')), true, 'profile B untouched')

  // Claude: fake CLI receives auth logout with per-instance CLAUDE_CONFIG_DIR
  const claudeDir = path.join(dir, 'claude-work')
  fs.mkdirSync(claudeDir, { recursive: true })
  const marker = path.join(claudeDir, 'logged_in')
  fs.writeFileSync(marker, '1')
  const fakeClaude = path.join(dir, 'fake-claude.mjs')
  fs.writeFileSync(fakeClaude, `
    import fs from 'node:fs'
    import path from 'node:path'
    if (process.argv[2] === 'auth' && process.argv[3] === 'logout') {
      const cfg = process.env.CLAUDE_CONFIG_DIR
      if (cfg) fs.rmSync(path.join(cfg, 'logged_in'), { force: true })
      process.exit(0)
    }
    process.exit(1)
  `)
  const claudeRes = await signOutCli('claude', { command: process.execPath, args: [fakeClaude] }, { CLAUDE_CONFIG_DIR: claudeDir }, dir)
  assert.equal(claudeRes.ok, true)
  assert.equal(fs.existsSync(marker), false, 'fake claude auth logout cleared per-instance marker')
})

test('scheduler pump skips disabled providers and disabled fallbacks during routing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-sched-'))
  t.after(() => { try { db.close() } catch {} fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  const db = openDb(path.join(dir, 'engine.db'))
  const ctx = makeCtx(dir, db)
  const run = (id: string, type: string, payload: Record<string, unknown>) => {
    const r = command(ctx, { id, type, payload })
    assert.ok('receipt' in r)
    return r.receipt
  }

  assert.equal(run('s1', 'agent.create', {
    agentId: 'a-route',
    name: 'Router',
    provider: 'claude',
    fallbacks: [{ provider: 'codex' }, { provider: 'antigravity' }],
  }).status, 'accepted')
  assert.equal(run('s2', 'conversation.create', { conversationId: 'conv-r', agentId: 'a-route', title: 'Route' }).status, 'accepted')
  assert.equal(run('s3', 'message.send', { conversationId: 'conv-r', messageId: 'm-r1', text: 'teste' }).status, 'accepted')

  // Rest claude and disable codex: pump must skip disabled codex and route to enabled antigravity.
  db.prepare(`INSERT OR REPLACE INTO rests (provider, model, reason, until, at) VALUES ('claude', '', 'limit', ?, ?)`)
    .run(ctx.clock.now() + 60_000, ctx.clock.now())
  assert.equal(run('s4', 'login.update', { login: 'default:codex', enabled: false }).status, 'accepted')

  // Opt-in automatic switch (off by default, like production): skips disabled codex, routes to enabled antigravity.
  const started = pump(db, ctx.clock, { autoFallback: true })
  assert.equal(started, 1)
  const eff = db.prepare(`SELECT payload FROM effects WHERE kind = 'startTurn' ORDER BY id DESC LIMIT 1`).get() as { payload: string } | undefined
  assert.ok(eff)
  assert.equal((JSON.parse(eff.payload) as { provider: string }).provider, 'antigravity')
})
