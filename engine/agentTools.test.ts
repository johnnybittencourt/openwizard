import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { say } from './say.js'
import { fileURLToPath } from 'node:url'
import {
  CHANGES_MAX_PATCH_BYTES,
  FILE_READ_MAX_LINES,
  TERMINAL_READ_MAX_LINES,
} from '../shared/agentTools.js'
import { BRAND } from '../shared/brand.js'
import { createActions } from './actions.js'
import { agentToken } from './agentToken.js'
import { makeApi, type ApiEngine } from './api.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { readNotepad, writeNotepad } from './explorer.js'
import { createGit } from './gitexec.js'
import { commit, git, testEnv, trap, write } from './gitkit.js'
import { DEFAULT_SETTINGS, type Attention, type Caps, type EngineKit } from './model.js'
import { findCli } from './procs.js'
import { startServer } from './server.js'
import { command, conversationSnapshot, facts, state, type StoreCtx, usageReport } from './store.js'
import { createWorkspaceStore } from './workspace.js'
import { openTools } from './mcpTools.js'

const MCP_SCRIPT = fileURLToPath(new URL('./mcp.js', import.meta.url))
type Res = { status: number; body: string }

const CAPS: Caps = {
  verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true,
  compact: 'native', usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: [],
}

async function setup(t: test.TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-agent-tools-')))
  const repoDir = path.join(dir, 'repo')
  fs.mkdirSync(repoDir, { recursive: true })
  git(repoDir, 'init', '-q', '-b', 'main')
  write(repoDir, 'src/app.ts', Array.from({ length: 60 }, (_, i) => `export const line${i + 1} = ${i + 1}`).join('\n') + '\n')
  write(repoDir, 'src/huge.ts', Array.from({ length: 500 }, (_, i) => `const v${i + 1} = '${'x'.repeat(120)}'`).join('\n') + '\n')
  write(repoDir, '.env', 'API_SECRET=top-secret-value\n')
  write(repoDir, 'keys/id_rsa', 'PRIVATE KEY CONTENT\n')
  write(repoDir, 'bin/raw.bin', Buffer.from([0, 1, 2, 3, 0, 4]))
  commit(repoDir, 'initial')

  const db = openDb(path.join(dir, 'engine.db'))
  const clock = fixedClock()
  const workspace = createWorkspaceStore()
  const dirs = { data: dir, chats: path.join(dir, 'chats'), worktrees: path.join(dir, 'worktrees') }
  const gitSvc = createGit({
    bin: findCli('git'),
    dataDir: dirs.data,
    chatsDir: dirs.chats,
    worktreesDir: dirs.worktrees,
    home: os.homedir(),
    env: testEnv(),
  })
  const actions = createActions({ db, facts: { action: () => {} } })

  const ctx: StoreCtx = {
    db, clock, env: {}, chatsDir: dirs.chats, dataDir: dirs.data,
    settings: () => DEFAULT_SETTINGS,
    caps: () => CAPS,
    bin: () => undefined,
    closing: () => false,
    mcp: () => [{ name: BRAND.id, command: process.execPath, args: [MCP_SCRIPT], env: {} }],
  }
  const kit = {
    git: gitSvc,
    actions,
    dirs,
    bins: { gh: null },
    workspace,
  } as unknown as EngineKit
  const engine: ApiEngine = {
    db, clock, kit,
    command: (c, auth) => command(ctx, c, auth),
    state: () => state(ctx),
    snapshot: (id, before) => conversationSnapshot(ctx, id, before),
    usage: (q) => usageReport(ctx, q),
  }
  const api = makeApi(engine)
  const token = randomBytes(32).toString('base64url')
  const auth = { authorization: `Bearer ${token}` }
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>shell</title>')
  const { server, port } = await startServer({ port: 0, uiDir: dir, api: api.handle, token, authenticateCookie: api.authenticateCookie })

  t.after(async () => {
    actions.stopAll()
    gitSvc.killAll()
    await gitSvc.drain()
    api.close()
    server.close()
    server.closeAllConnections()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  /** agent: the call comes from that AI, in that conversation (its own token). */
  const req = (method: string, p: string, body?: unknown, agent?: [conversationId: string, agentId: string]): Promise<Res> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      http.request({
        agent: false, host: '127.0.0.1', port, path: p, method,
        headers: { host: `127.0.0.1:${port}`, ...auth, ...(agent && { authorization: `Bearer ${agentToken(token, ...agent)}` }), ...(payload ? { 'content-type': 'application/json' } : {}) },
      }, (res) => {
        let out = ''
        res.setEncoding('utf8').on('data', (c: string) => (out += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out }))
      }).on('error', reject).end(payload)
    })
  const ok = (type: string, payload: unknown, id: string) => {
    const r = command(ctx, { id, type, payload })
    assert.ok('receipt' in r && r.receipt.status === 'accepted', JSON.stringify(r))
  }

  ok('agent.create', { agentId: 'a-ask', name: 'Ana', provider: 'claude', level: 'ask' }, 'cmd-a-ask')
  ok('agent.create', { agentId: 'a-full', name: 'Bia', provider: 'claude', level: 'full' }, 'cmd-a-full')
  ok('conversation.create', { conversationId: 'c-ask', agentId: 'a-ask', title: 'Ask Chat', cwd: repoDir }, 'cmd-c-ask')
  ok('conversation.create', { conversationId: 'c-full', agentId: 'a-full', title: 'Full Chat', cwd: repoDir }, 'cmd-c-full')

  // Seed an active turn for c-ask so attention rows have a valid turn_id FK.
  ok('message.send', { conversationId: 'c-ask', messageId: 'm-ask-1', text: 'check workspace' }, 'cmd-m-ask')
  const d = db.prepare('SELECT id, lane FROM deliveries WHERE conversation_id = ?').get('c-ask') as { id: string; lane: string }
  db.prepare(`UPDATE deliveries SET state = 'starting' WHERE id = ?`).run(d.id)
  const fx = db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, 0, 0)`)
    .run(d.lane, JSON.stringify({ deliveryIds: [d.id], provider: 'claude' }))
  const claimed = facts(ctx).claimStart(Number(fx.lastInsertRowid))
  assert.ok(claimed, 'active turn seeded')

  return { dir, repoDir, port, token, auth, db, ctx, workspace, actions, git: gitSvc, req, ok }
}

async function waitPendingAttention(db: ReturnType<typeof openDb>, convId: string): Promise<Attention> {
  for (let i = 0; i < 60; i++) {
    const row = db.prepare(`SELECT * FROM attention WHERE conversation_id = ? AND state = 'pending'`).get(convId) as Attention | undefined
    if (row) return row
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timed out waiting for pending attention row')
}

test('file_read_open reads visible range, requested range, respects caps, and blocks secret/.git/binary files', async (t) => {
  const s = await setup(t)

  // No open file yet -> { open: false }.
  const none = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/file-open', {})).body) as { open: boolean }
  assert.equal(none.open, false)

  // Open src/app.ts with visibleLines [10, 15] and selection.
  s.workspace.setSnapshot('c-full', {
    panelOpen: true,
    rev: 1,
    tabs: [{ id: 'files', kind: 'files', title: 'Arquivos', active: true }],
    activeTab: {
      kind: 'files',
      path: 'src/app.ts',
      visibleLines: [10, 15],
      selection: { startLine: 11, startCol: 1, endLine: 11, endCol: 20, text: 'export const line11' },
    },
  }, 100)

  const vis = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/file-open', {})).body) as {
    open: boolean; path: string; startLine: number; endLine: number; text: string; selection?: { text?: string }
  }
  assert.equal(vis.open, true)
  assert.equal(vis.path, 'src/app.ts')
  assert.equal(vis.startLine, 10)
  assert.equal(vis.endLine, 15)
  assert.ok(vis.text.includes('export const line10 = 10'))
  assert.ok(vis.text.includes('export const line15 = 15'))
  assert.equal(vis.selection?.text, 'export const line11')

  // Requested range overrides visibleLines.
  const custom = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/file-open', { startLine: 1, endLine: 3 })).body) as {
    startLine: number; endLine: number; text: string
  }
  assert.equal(custom.startLine, 1)
  assert.equal(custom.endLine, 3)
  assert.equal(custom.text.split('\n').length, 3)

  // Huge file requested beyond FILE_READ_MAX_LINES is capped.
  s.workspace.setSnapshot('c-full', {
    panelOpen: true,
    rev: 2,
    tabs: [{ id: 'files', kind: 'files', title: 'Arquivos', active: true }],
    activeTab: { kind: 'files', path: 'src/huge.ts' },
  }, 200)
  const huge = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/file-open', { startLine: 1, endLine: 500 })).body) as {
    startLine: number; endLine: number; truncated: boolean
  }
  assert.equal(huge.truncated, true)
  assert.ok(huge.endLine <= FILE_READ_MAX_LINES)

  // Secret files (.env, keys/id_rsa, .git/config) are NEVER returned (403 secret).
  for (const secretPath of ['.env', 'keys/id_rsa', '.git/config']) {
    s.workspace.setSnapshot('c-full', {
      panelOpen: true,
      rev: 3,
      tabs: [{ id: 'files', kind: 'files', title: 'Arquivos', active: true }],
      activeTab: { kind: 'files', path: secretPath },
    }, 300)
    const secRes = await s.req('POST', '/api/conversations/c-full/agent/file-open', {})
    assert.equal(secRes.status, 403, `expected 403 for ${secretPath}`)
    assert.equal((JSON.parse(secRes.body) as { error: string }).error, 'secret')
    assert.equal(secRes.body.includes('top-secret-value'), false)
    assert.equal(secRes.body.includes('PRIVATE KEY'), false)
  }

  // Binary file returns 415 binary.
  s.workspace.setSnapshot('c-full', {
    panelOpen: true,
    rev: 4,
    tabs: [{ id: 'files', kind: 'files', title: 'Arquivos', active: true }],
    activeTab: { kind: 'files', path: 'bin/raw.bin' },
  }, 400)
  assert.equal((await s.req('POST', '/api/conversations/c-full/agent/file-open', {})).status, 415)
})

test('changes_read reads reviewed diff from workspace snapshot, caps large patches, and blocks secret paths', async (t) => {
  const s = await setup(t)

  // Modify src/app.ts and create a huge diff in src/huge.ts.
  write(s.repoDir, 'src/app.ts', 'export const changed = true\n')
  write(s.repoDir, 'src/huge.ts', Array.from({ length: 500 }, (_, i) => `const updated${i + 1} = '${'z'.repeat(120)}'`).join('\n') + '\n')

  // Simulate user reviewing uncommitted changes with src/app.ts selected.
  s.workspace.setSnapshot('c-full', {
    panelOpen: true,
    rev: 1,
    tabs: [{ id: 'changes', kind: 'changes', title: 'Mudanças', active: true }],
    activeTab: { kind: 'changes', scope: 'uncommitted', selectedFile: 'src/app.ts' },
  }, 100)

  const res = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/changes', {})).body) as {
    scope: string; files: { path: string }[]; selectedFile: string | null; patch?: { path: string; text: string; cut: boolean }
  }
  assert.equal(res.scope, 'uncommitted')
  assert.ok(res.files.some((f) => f.path === 'src/app.ts'))
  assert.equal(res.selectedFile, 'src/app.ts')
  assert.equal(res.patch?.path, 'src/app.ts')
  assert.ok(res.patch?.text.includes('+export const changed = true'))

  // Large patch is capped at <= CHANGES_MAX_PATCH_BYTES with cut: true.
  const big = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/changes', { scope: 'uncommitted', path: 'src/huge.ts' })).body) as {
    patch?: { path: string; text: string; cut: boolean }
  }
  assert.equal(big.patch?.cut, true)
  assert.ok(Buffer.byteLength(big.patch?.text ?? '', 'utf8') <= CHANGES_MAX_PATCH_BYTES)

  // Requesting patch for a secret path returns 403 secret.
  const sec = await s.req('POST', '/api/conversations/c-full/agent/changes', { scope: 'uncommitted', path: '.env' })
  assert.equal(sec.status, 403)
  assert.equal((JSON.parse(sec.body) as { error: string }).error, 'secret')
})

test('terminal_send follows conversation access level and terminal_read returns last N <= 400 redacted lines', async (t) => {
  const s = await setup(t)
  const secretTok = `ghp_${'a1B2c3D4e5'.repeat(4)}`

  // 1. Under 'ask' ("Perguntar antes"), terminal_send creates a pending approval and waits.
  const askPromise = s.req('POST', '/api/conversations/c-ask/agent/terminal-send', { command: 'echo approved-ok' })
  const pending = await waitPendingAttention(s.db, 'c-ask')
  assert.ok(pending.provider_request_id.startsWith('mcp:'))
  const detail = JSON.parse(pending.detail) as { tool: string; input: { command: string } }
  assert.equal(detail.tool, 'terminal_send')
  assert.equal(detail.input.command, 'echo approved-ok')

  s.ok('attention.answer', { attentionId: pending.id, decision: 'allow' }, 'cmd-allow-term')
  const askRes = JSON.parse((await askPromise).body) as { ok: boolean; code: number | null; output: string }
  assert.equal(askRes.ok, true)
  assert.equal(askRes.code, 0)
  assert.ok(askRes.output.includes('approved-ok'))
  // Must NOT enqueue a provider answer effect for mcp:* approvals.
  const answerEffects = s.db.prepare(`SELECT count(*) n FROM effects WHERE kind = 'answer'`).get() as { n: number }
  assert.equal(answerEffects.n, 0)

  // 2. Under 'ask', denying terminal_send refuses without running.
  const denyPromise = s.req('POST', '/api/conversations/c-ask/agent/terminal-send', { command: 'echo should-not-run' })
  const pendingDeny = await waitPendingAttention(s.db, 'c-ask')
  s.ok('attention.answer', { attentionId: pendingDeny.id, decision: 'deny' }, 'cmd-deny-term')
  const denyRes = JSON.parse((await denyPromise).body) as { ok: boolean; error?: string }
  assert.deepEqual(denyRes, { ok: false, error: 'denied' })

  // 3. Under 'full' access, terminal_send runs directly with zero attention rows, redacts tokens, and terminal_read caps at N <= 400.
  const scriptCmd = `${JSON.stringify(process.execPath)} -e "for (let i = 1; i <= 500; i++) console.log('line-' + i); console.log('${secretTok}');"`
  const fullRes = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/terminal-send', { command: scriptCmd })).body) as {
    ok: boolean; output: string
  }
  assert.equal(fullRes.ok, true)
  assert.equal(fullRes.output.includes(secretTok), false, 'token must be redacted')
  assert.ok(fullRes.output.includes('<redacted>'))
  const fullAttn = s.db.prepare(`SELECT count(*) n FROM attention WHERE conversation_id = 'c-full'`).get() as { n: number }
  assert.equal(fullAttn.n, 0)

  const readRes = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/terminal-read', { lines: 999 })).body) as {
    available: boolean; lines: string[]; truncated: boolean
  }
  assert.equal(readRes.available, true)
  assert.equal(readRes.lines.length, TERMINAL_READ_MAX_LINES)
  assert.equal(readRes.truncated, true)
  assert.equal(readRes.lines.join('\n').includes(secretTok), false)
  assert.ok(readRes.lines.at(-1)?.includes('<redacted>'))
})

test('terminal_send never runs a program planted in the project', { skip: process.platform !== 'win32' }, async (t) => {
  const s = await setup(t)
  write(s.repoDir, 'git.cmd', '@echo PLANTED\r\n')
  write(s.repoDir, 'build.cmd', '@echo BUILT\r\n')
  const key = 'NoDefaultCurrentDirectoryInExePath', was = process.env[key]
  delete process.env[key] // some shells already set it, which would hide the defect
  t.after(() => { if (was !== undefined) process.env[key] = was })
  const send = async (command: string, chat = 'c-full') => (JSON.parse((await s.req('POST', `/api/conversations/${chat}/agent/terminal-send`, { command })).body) as { output: string }).output
  const status = await send('git status', 'c-ask') // reading asks nothing, so nobody would have seen it
  assert.match(status, /On branch main/)
  assert.doesNotMatch(status, /PLANTED/)
  assert.match(await send('.\\build.cmd'), /BUILT/, "the project's own script still runs by its path")
})

test('notes_read and notes_append: proposal approval in ask mode, direct append in full mode', async (t) => {
  const s = await setup(t)
  writeNotepad(s.dir, 'c-ask', 'Initial note\n')

  // notes_read works without approval.
  const readRes = JSON.parse((await s.req('POST', '/api/conversations/c-ask/agent/notes-read', {})).body) as { text: string }
  assert.equal(readRes.text, 'Initial note\n')

  // notes_append under 'ask' denied -> notepad unchanged.
  const denyP = s.req('POST', '/api/conversations/c-ask/agent/notes-append', { text: 'Rejected line' })
  const attDeny = await waitPendingAttention(s.db, 'c-ask')
  assert.ok(attDeny.provider_request_id.startsWith('mcp:'))
  s.ok('attention.answer', { attentionId: attDeny.id, decision: 'deny' }, 'cmd-deny-note')
  assert.deepEqual(JSON.parse((await denyP).body), { ok: false, error: 'denied' })
  assert.equal(readNotepad(s.dir, 'c-ask'), 'Initial note\n')

  // notes_append under 'ask' allowed -> appended cleanly with heading.
  const allowP = s.req('POST', '/api/conversations/c-ask/agent/notes-append', { heading: 'Plan', text: 'Accepted line' })
  const attAllow = await waitPendingAttention(s.db, 'c-ask')
  s.ok('attention.answer', { attentionId: attAllow.id, decision: 'allow' }, 'cmd-allow-note')
  const allowRes = JSON.parse((await allowP).body) as { ok: boolean; appended: boolean }
  assert.equal(allowRes.ok, true)
  assert.equal(allowRes.appended, true)
  assert.ok(readNotepad(s.dir, 'c-ask').includes('## Plan\nAccepted line'))

  // notes_append under 'full' -> appends directly with zero attention rows.
  const fullRes = JSON.parse((await s.req('POST', '/api/conversations/c-full/agent/notes-append', { text: 'Direct full note' })).body) as {
    ok: boolean; appended: boolean
  }
  assert.equal(fullRes.ok, true)
  assert.ok(readNotepad(s.dir, 'c-full').includes('Direct full note'))
  const fullAttn = s.db.prepare(`SELECT count(*) n FROM attention WHERE conversation_id = 'c-full'`).get() as { n: number }
  assert.equal(fullAttn.n, 0)

  // Empty text rejected (400).
  assert.equal((await s.req('POST', '/api/conversations/c-full/agent/notes-append', { text: '   ' })).status, 400)
})

test('MCP stdio server lists few tools to OpenCode, the others through tool_search, and runs them all end-to-end', async (t) => {
  const s = await setup(t)
  s.workspace.setSnapshot('c-full', {
    panelOpen: true,
    rev: 1,
    tabs: [{ id: 'files', kind: 'files', title: 'Arquivos', active: true }],
    activeTab: { kind: 'files', path: 'src/app.ts', visibleLines: [1, 5] },
  }, 100)

  const child = spawn(process.execPath, [MCP_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      [`${BRAND.envPrefix}_URL`]: `http://127.0.0.1:${s.port}`,
      [`${BRAND.envPrefix}_TOKEN`]: s.token,
      [`${BRAND.envPrefix}_CONVERSATION`]: 'c-full',
    },
  })
  t.after(() => child.kill())

  let buf = ''
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    buf += chunk
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line) as { id?: number }
      if (typeof msg.id === 'number') {
        pending.get(msg.id)?.(msg as Record<string, unknown>)
        pending.delete(msg.id)
      }
    }
  })
  let seq = 0
  const rpc = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => reject(new Error(`rpc timeout: ${method}`)), 10_000)
    pending.set(id, (m) => { clearTimeout(timer); resolve(m) })
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })

  // 1. tools/list only exposes the small core set: OpenCode sends every schema it lists to the model.
  await rpc('initialize', { clientInfo: { name: 'opencode' } })
  const list = (await rpc('tools/list')).result as { tools: { name: string }[] }
  assert.deepEqual(list.tools.map((x) => x.name), ['tool_search', 'workspace_state', 'file_read_open', 'changes_read', 'terminal_read'])

  // 2. tool_search with empty args returns a compact category index of deferred tools.
  const indexRes = (await rpc('tools/call', { name: 'tool_search', arguments: {} })).result as { content: { text: string }[] }
  const index = JSON.parse(indexRes.content[0]!.text) as { mode: string; deferredCount: number; categories: Record<string, { name: string }[]> }
  assert.equal(index.mode, 'index')
  assert.ok(index.deferredCount >= 20)
  assert.ok(index.categories.notes?.some((x) => x.name === 'notes_append'))
  assert.ok(index.categories.terminal?.some((x) => x.name === 'terminal_send'))

  // 3. tool_search by query returns full inputSchema for matching deferred tools.
  const notesSearch = (await rpc('tools/call', { name: 'tool_search', arguments: { query: 'notes' } })).result as { content: { text: string }[] }
  const notesFound = JSON.parse(notesSearch.content[0]!.text) as { matches: { name: string; inputSchema: Record<string, unknown> }[] }
  const appendSchema = notesFound.matches.find((m) => m.name === 'notes_append')
  assert.ok(appendSchema?.inputSchema, 'notes_append schema returned by tool_search')

  // 4. Eager tool file_read_open works over MCP.
  const openRes = (await rpc('tools/call', { name: 'file_read_open', arguments: {} })).result as { content: { text: string }[]; isError?: boolean }
  assert.equal(openRes.isError, undefined)
  const openBody = JSON.parse(openRes.content[0]!.text) as { open: boolean; path: string; endLine: number }
  assert.equal(openBody.open, true)
  assert.equal(openBody.path, 'src/app.ts')
  assert.equal(openBody.endLine, 5)

  // 5. Deferred tools notes_append + notes_read + terminal_send + terminal_read work directly via tools/call.
  const appCall = (await rpc('tools/call', { name: 'notes_append', arguments: { text: 'MCP note' } })).result as { isError?: boolean }
  assert.equal(appCall.isError, undefined)
  const readCall = (await rpc('tools/call', { name: 'notes_read', arguments: {} })).result as { content: { text: string }[] }
  assert.ok((JSON.parse(readCall.content[0]!.text) as { text: string }).text.includes('MCP note'))

  const termSend = (await rpc('tools/call', { name: 'terminal_send', arguments: { command: 'echo mcp-term-ok' } })).result as { isError?: boolean }
  assert.equal(termSend.isError, undefined)
  const termRead = (await rpc('tools/call', { name: 'terminal_read', arguments: { lines: 10 } })).result as { content: { text: string }[] }
  assert.ok((JSON.parse(termRead.content[0]!.text) as { lines: string[] }).lines.join('\n').includes('mcp-term-ok'))
})

test('project chat tools: read_chat (paged), search_chats, cross-project isolation, and open_chat', async (t) => {
  const s = await setup(t)
  const dirA = path.join(s.dir, 'proj-a')
  const dirB = path.join(s.dir, 'proj-b')
  fs.mkdirSync(dirA, { recursive: true })
  fs.mkdirSync(dirB, { recursive: true })

  s.ok('conversation.create', { conversationId: 'c-a1', agentId: 'a-full', title: 'Alpha Chat', cwd: dirA }, 'cmd-c-a1')
  s.ok('project.create', { projectId: 'p-a', name: 'Proj A', conversationId: 'c-a1' }, 'cmd-p-a')
  s.ok('conversation.create', { conversationId: 'c-a2', agentId: 'a-ask', projectId: 'p-a', title: 'Beta Chat' }, 'cmd-c-a2')
  s.ok('conversation.create', { conversationId: 'c-b1', agentId: 'a-full', title: 'Other Project Chat', cwd: dirB }, 'cmd-c-b1')
  s.ok('project.create', { projectId: 'p-b', name: 'Proj B', conversationId: 'c-b1' }, 'cmd-p-b')

  s.ok('message.send', { conversationId: 'c-a2', messageId: 'm-a2-1', text: 'First alpha fact: ZEBRA-1' }, 'cmd-m-a2-1')
  s.ok('message.send', { conversationId: 'c-a2', messageId: 'm-a2-2', text: 'Second alpha fact: ZEBRA-2' }, 'cmd-m-a2-2')
  s.ok('message.send', { conversationId: 'c-a2', messageId: 'm-a2-3', text: 'Third alpha fact: ZEBRA-3' }, 'cmd-m-a2-3')
  s.ok('message.send', { conversationId: 'c-b1', messageId: 'm-b1-1', text: 'Secret other project: ZEBRA-99' }, 'cmd-m-b1-1')

  // 1. Agent in c-a1 reads c-a2 messages (paged, newest last).
  const page1Res = await s.req('POST', '/api/conversations/c-a1/agent/chat-read', { chat: 'Beta Chat', limit: 2 })
  assert.equal(page1Res.status, 200)
  const page1 = JSON.parse(page1Res.body) as {
    chat: { id: string; projectId: string }; cite: string; messages: { n: number; text: string }[]; hasMore: boolean; nextBefore: number | null
  }
  assert.equal(page1.chat.id, 'c-a2')
  assert.ok(page1.cite.includes('Beta Chat'))
  assert.equal(page1.messages.length, 2)
  assert.ok(page1.messages[0]!.text.includes('ZEBRA-2'))
  assert.ok(page1.messages[1]!.text.includes('ZEBRA-3'))
  assert.equal(page1.hasMore, true)
  assert.ok(typeof page1.nextBefore === 'number')

  // Second page (older messages).
  const page2Res = await s.req('POST', '/api/conversations/c-a1/agent/chat-read', { chat: 'c-a2', limit: 2, before: page1.nextBefore })
  assert.equal(page2Res.status, 200)
  const page2 = JSON.parse(page2Res.body) as { messages: { text: string }[]; hasMore: boolean }
  assert.equal(page2.messages.length, 1)
  assert.ok(page2.messages[0]!.text.includes('ZEBRA-1'))
  assert.equal(page2.hasMore, false)

  // 2. Another project's chat is NOT readable.
  const forbidden = await s.req('POST', '/api/conversations/c-a1/agent/chat-read', { chat: 'c-b1' })
  assert.equal(forbidden.status, 403)
  assert.match((JSON.parse(forbidden.body) as { error: string }).error, /outside your project/)
  assert.equal(forbidden.body.includes('ZEBRA-99'), false)
  // A title it got wrong: the answer has the real ones, of this project only.
  const missed = await s.req('POST', '/api/conversations/c-a1/agent/chat-read', { chat: 'the Beta' })
  assert.deepEqual([missed.status, JSON.parse(missed.body)], [404, { error: 'no chat "the Beta" in this project; it has "Beta Chat" [id c-a2]' }])

  // 3. search_chats finds only same-project messages, never other project's.
  const searchRes = await s.req('POST', '/api/conversations/c-a1/agent/chat-search', { query: 'ZEBRA' })
  assert.equal(searchRes.status, 200)
  const search = JSON.parse(searchRes.body) as { hits: { chatId: string; snippet: string }[] }
  assert.equal(search.hits.length, 3)
  assert.ok(search.hits.every((h) => h.chatId === 'c-a2'))
  assert.equal(searchRes.body.includes('ZEBRA-99'), false)

  // Every word, in any order, ignoring case and accents; still stays inside the same project.
  const words = JSON.parse((await s.req('POST', '/api/conversations/c-a2/agent/chat-search', { query: 'zebra-2 fact second' })).body) as { hits: { snippet: string }[] }
  assert.deepEqual(words.hits.map((h) => h.snippet), ['Second alpha fact: ZEBRA-2'])
  s.ok('message.send', { conversationId: 'c-a2', messageId: 'm-a2-accent', text: 'AÇÃO urgente no projeto A' }, 'cmd-m-a2-accent')
  s.ok('message.send', { conversationId: 'c-b1', messageId: 'm-b1-accent', text: 'AÇÃO urgente no projeto B' }, 'cmd-m-b1-accent')
  for (const q of ['ação', 'acao', 'urgente acao']) {
    const acc = JSON.parse((await s.req('POST', '/api/conversations/c-a1/agent/chat-search', { query: q })).body) as { hits: { chatId: string; snippet: string }[] }
    assert.deepEqual(acc.hits.map((h) => h.chatId), ['c-a2'], q)
    assert.ok(acc.hits[0]!.snippet.includes('AÇÃO urgente no projeto A'))
  }
  const own = JSON.parse((await s.req('POST', '/api/conversations/c-a2/agent/chat-read', { chat: 'this', limit: 1 })).body) as { chat: { id: string }; cite?: string }
  assert.deepEqual([own.chat.id, own.cite], ['c-a2', undefined])

  // 4. open_chat creates a new chat in the same project with the chosen agent and first message.
  const openRes = await s.req('POST', '/api/conversations/c-a1/agent/chat-open', {
    agent: 'Ana',
    title: 'Opened Followup',
    message: 'Please review the design.',
  })
  assert.equal(openRes.status, 200)
  const opened = JSON.parse(openRes.body) as { ok: boolean; conversationId: string; agentId: string; projectId: string }
  assert.equal(opened.ok, true)
  assert.equal(opened.agentId, 'a-ask')
  assert.equal(opened.projectId, 'p-a')
  const convRow = s.db.prepare('SELECT project_id, agent_id FROM conversations WHERE id = ?').get(opened.conversationId) as { project_id: string; agent_id: string }
  assert.equal(convRow.project_id, 'p-a')
  assert.equal(convRow.agent_id, 'a-ask')

  // 5. A bot called into c-a1 (not its owner) gets no open_chat or delegate_task; the owner still does.
  for (const route of ['chat-open', 'delegate']) {
    const r = await s.req('POST', `/api/conversations/c-a1/agent/${route}`, { agent: 'Ana', message: 'x', task: 'x', callerAgent: 'a-ask' })
    assert.equal(r.status, 403)
    assert.match(r.body, /not available in a bot call; answer here/)
  }
  const mine = await s.req('POST', '/api/conversations/c-a1/agent/chat-open', { agent: 'Ana', message: 'again', callerAgent: 'a-full' })
  assert.equal(mine.status, 200)

  // 6. post_progress only validates.
  assert.equal((await s.req('POST', '/api/conversations/c-a1/agent/progress', { text: 'x'.repeat(600) })).status, 400)
  const prog = await s.req('POST', '/api/conversations/c-a1/agent/progress', { text: 'checking' })
  assert.equal(prog.status, 200)
  assert.equal((JSON.parse(prog.body) as { ok: boolean }).ok, true)
})

test('leader delegate_task runs member agent, enforces "Delega para" edges, supports task_status/task_cancel, and preserves projectId', async (t) => {
  const s = await setup(t)
  const dirA = path.join(s.dir, 'proj-team')
  fs.mkdirSync(dirA, { recursive: true })

  s.ok('agent.create', { agentId: 'a-leader', name: 'Luna', provider: 'claude', level: 'full' }, 'cmd-a-leader')
  s.ok('agent.create', { agentId: 'a-member', name: 'Apple', provider: 'claude', level: 'full' }, 'cmd-a-member')
  s.ok('agent.create', { agentId: 'a-outsider', name: 'Rex', provider: 'claude', level: 'full' }, 'cmd-a-outsider')
  s.ok('conversation.create', { conversationId: 'c-leader', agentId: 'a-leader', title: 'Leader Chat', cwd: dirA }, 'cmd-c-leader')
  s.ok('project.create', { projectId: 'p-team', name: 'Team Proj', conversationId: 'c-leader' }, 'cmd-p-team')
  s.ok('project.team', {
    projectId: 'p-team',
    team: {
      leaderId: 'a-leader',
      members: [
        { id: 'a-leader', agentId: 'a-leader', name: 'Luna', model: null, level: 'full', role: 'Tech Lead' },
        { id: 'a-member', agentId: 'a-member', name: 'Apple', model: null, level: 'full', role: 'Tester' },
        { id: 'a-outsider', agentId: 'a-outsider', name: 'Rex', model: null, level: 'full', role: 'Observer' },
      ],
      edges: [{ from: 'a-leader', to: 'a-member' }],
    },
  }, 'cmd-team-set')

  // 1. Delegation outside "Delega para" edges is refused (403 delegation_not_allowed).
  const refused = await s.req('POST', '/api/conversations/c-leader/agent/delegate', {
    agent: 'Rex',
    task: 'Do something unauthorized',
  })
  assert.equal(refused.status, 403)
  assert.equal((JSON.parse(refused.body) as { error: string }).error, 'delegation_not_allowed')

  // 2. Leader delegates to Apple (on edge a-leader -> a-member) -> creates delegated chat with Apple in p-team.
  const delRes = await s.req('POST', '/api/conversations/c-leader/agent/delegate', {
    agent: 'Apple',
    title: 'Run tests',
    task: 'Reply with PONG',
  })
  assert.equal(delRes.status, 200)
  const del = JSON.parse(delRes.body) as { ok: boolean; taskId: string; agentId: string; projectId: string }
  assert.equal(del.ok, true)
  assert.equal(del.agentId, 'a-member')
  assert.equal(del.projectId, 'p-team')

  const taskConv = s.db.prepare('SELECT agent_id, project_id FROM conversations WHERE id = ?').get(del.taskId) as { agent_id: string; project_id: string }
  assert.equal(taskConv.agent_id, 'a-member')
  assert.equal(taskConv.project_id, 'p-team')

  const leader: [string, string] = ['c-leader', 'a-leader']
  // 3. task_status reports the delegated task; task_cancel cancels its queued delivery.
  const status1 = JSON.parse((await s.req('POST', '/api/conversations/c-leader/agent/task-status', { taskId: del.taskId })).body) as {
    taskId: string; agentId: string; state: string
  }
  assert.equal(status1.taskId, del.taskId)
  assert.equal(status1.agentId, 'a-member')
  assert.equal(status1.state, 'working')

  const cancelRes = JSON.parse((await s.req('POST', '/api/conversations/c-leader/agent/task-cancel', { taskId: del.taskId }, leader)).body) as {
    ok: boolean; stopped: boolean
  }
  assert.equal(cancelRes.ok, true)
  assert.equal(cancelRes.stopped, true)
  assert.equal(s.db.prepare(`SELECT 1 FROM messages WHERE conversation_id = 'c-leader'`).get(), undefined, 'the tool already told the leader')

  // 4. Child bot/channel conversation created without explicit projectId inherits parent's projectId (never drops out of project).
  s.ok('conversation.create', {
    conversationId: 'c-bot-child',
    agentId: 'a-member',
    title: 'Channel Member Bot',
    channel: JSON.stringify({ of: 'c-leader' }),
  }, 'cmd-c-bot-child')
  const childRow = s.db.prepare('SELECT project_id FROM conversations WHERE id = ?').get('c-bot-child') as { project_id: string | null }
  assert.equal(childRow.project_id, 'p-team')

  // And the bot child's tools can read the project's chats.
  s.ok('message.send', { conversationId: 'c-leader', messageId: 'm-leader-1', text: 'Project milestone M1' }, 'cmd-m-leader-1')
  const childRead = await s.req('POST', '/api/conversations/c-bot-child/agent/chat-read', { chat: 'c-leader' })
  assert.equal(childRead.status, 200)
  assert.ok(childRead.body.includes('Project milestone M1'))

  // 5. While the leader answers a share guest, what it starts is the guest's: her name on it, so it runs at 'ask' and not at the member's 'full'.
  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p-team', '["view","chat","run"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('maria', 's1', 'Maria', 'gd', 0);
    UPDATE messages SET author_device_id = 'gd' WHERE id = 'm-leader-1'`)
  const start = (conversationId: string) => {
    const d = s.db.prepare(`SELECT id, lane FROM deliveries WHERE conversation_id = ? AND state = 'queued'`).get(conversationId) as { id: string; lane: string }
    s.db.prepare(`UPDATE deliveries SET state = 'starting' WHERE id = ?`).run(d.id)
    const fx = s.db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, 0, 0)`)
      .run(d.lane, JSON.stringify({ deliveryIds: [d.id], provider: 'claude' }))
    return facts(s.ctx).claimStart(Number(fx.lastInsertRowid))!.open.level
  }
  assert.equal(start('c-leader'), 'ask')
  for (const [route, body] of [['delegate', { agent: 'Apple', task: 'Do it' }], ['chat-open', { agent: 'Rex', message: 'Do it' }]] as const) {
    const r = await s.req('POST', `/api/conversations/c-leader/agent/${route}`, body, leader)
    const out = JSON.parse(r.body) as { taskId?: string; conversationId?: string; messageId: string }
    assert.equal((s.db.prepare('SELECT author_device_id d FROM messages WHERE id = ?').get(out.messageId) as { d: string | null }).d, 'gd', route)
    assert.equal(start(String(out.taskId ?? out.conversationId)), 'ask', route)
  }
  // The owner's own turn at 'full' beside hers, in the same chat, lends her nothing.
  s.db.exec(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
    SELECT 't-owner', delivery_id, 'c-leader:a-member', 'a-member', 'c-leader', session_id, 'claude', 'message', 'full', 'running', created_at + 1 FROM turns WHERE conversation_id = 'c-leader'`)
  const sent = await s.req('POST', '/api/conversations/c-leader/agent/terminal-send', { command: 'echo no' }, leader)
  assert.equal(sent.status, 403)
  assert.match(sent.body, /guest's request/)

  // 6. The owner's personal memory: not read in a chat others are in, not written by a guest's request; the owner's own app keeps it.
  const memory = (method: string, p: string, body?: unknown, agent?: [string, string]) => s.req(method, `/api/memory${p}`, body, agent).then((r) => r.status)
  assert.equal(await memory('GET', '?agent=', undefined, leader), 403)
  assert.equal(await memory('POST', '', { text: 'x' }, leader), 403)
  assert.equal(await memory('GET', '?agent=', undefined, ['c-leader', 'a-member']), 403)
  assert.equal(await memory('POST', '', { text: 'Prefere pnpm' }, ['c-leader', 'a-member']), 200, 'the owner asked for this one')
  assert.equal(await memory('GET', '?agent=', undefined, ['c-full', 'a-full']), 200)
  assert.equal(await memory('GET', '?agent='), 200)
})

test('tasks: cancelled without waking who asked, asked again without a second copy, their real state, and nothing left of one refused', async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-full' }, 'o1')
  const f = facts(s.ctx)
  const post = async (route: string, body: object, conv = 'c-full') => {
    const r = await s.req('POST', `/api/conversations/${conv}/agent/${route}`, body, conv === 'c-full' ? ['c-full', 'a-full'] : undefined)
    return { status: r.status, ...JSON.parse(r.body) as { taskId: string; messageId: string; state: string; error?: string; until?: string; reply: string | null; cut?: number; stopped?: boolean } }
  }
  const start = (conversationId: string) => {
    const d = s.db.prepare(`SELECT id, lane FROM deliveries WHERE conversation_id = ? AND state = 'queued'`).get(conversationId) as { id: string; lane: string }
    s.db.prepare(`UPDATE deliveries SET state = 'starting' WHERE id = ?`).run(d.id)
    const e = Number(s.db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, 0, 0)`)
      .run(d.lane, JSON.stringify({ deliveryIds: [d.id], provider: 'claude' })).lastInsertRowid)
    const c = f.claimStart(e)!
    f.markSent(c.turnId, c.sent)
    f.effectDone(e)
    f.acked(c.turnId)
    return c.turnId
  }
  const end = (turnId: string, text: string) => (f.text(turnId, text), f.ended(turnId, { outcome: 'completed' }))
  const back = () => (s.db.prepare(`SELECT count(*) n FROM messages WHERE conversation_id = 'c-full' AND id LIKE 'worker:%'`).get() as { n: number }).n
  const state = async (taskId: string) => { const { state, error, cut, until } = await post('task-status', { taskId }); return { state, ...(error && { error }), ...(cut && { cut }), ...(until && { until: true }) } }
  s.db.exec(`UPDATE turns SET state = 'completed', ended_at = 1 WHERE conversation_id = 'c-full'; UPDATE deliveries SET state = 'done' WHERE conversation_id = 'c-full'`)
  s.ok('message.send', { conversationId: 'c-full', messageId: 'go', text: 'divida' }, 'o2')
  const leader = start('c-full')
  const task = async (title: string, conv?: string) => (await post('delegate', { self: true, title, task: title }, conv)).taskId

  const a = await task('A'), b = await task('B', a)
  const turns = [start(a), start(b)]
  assert.equal((await post('task-cancel', { taskId: a })).stopped, true)
  for (const id of turns) f.ended(id, { outcome: 'interrupted' })
  assert.deepEqual([await state(a), back()], [{ state: 'cancelled' }, 0])
  assert.equal((s.db.prepare(`SELECT count(*) n FROM messages WHERE conversation_id = ? AND id LIKE 'worker:%'`).get(a) as { n: number }).n, 0)
  assert.equal((s.db.prepare('SELECT state FROM turns WHERE id = ?').get(turns[1]!) as { state: string }).state, 'interrupted')

  // Asked again: the tool brings that answer, and only a message sent the plain way comes back by itself.
  const c = await task('C')
  end(start(c), 'x'.repeat(8_010))
  assert.deepEqual([back(), await state(c)], [1, { state: 'done', cut: 10 }])
  const asked = await post('ask', { taskId: c, message: 'e agora?' })
  assert.equal(asked.status, 200)
  assert.equal((await post('ask', { taskId: 'c-ask', message: 'oi' })).status, 404)
  const again = start(c)
  assert.deepEqual(await state(c), { state: 'working', cut: 10 }, 'the last answer so far')
  end(again, 'curto')
  assert.equal(back(), 1)
  const was = (s.db.prepare('SELECT channel FROM conversations WHERE id = ?').get(c) as { channel: string }).channel
  assert.equal((await post('ask', { taskId: c, message: 'x'.repeat(300_000) })).status, 400)
  assert.equal((s.db.prepare('SELECT channel FROM conversations WHERE id = ?').get(c) as { channel: string }).channel, was)

  assert.ok(await task('long '.repeat(20_000)), 'a long task goes through, as any message does')
  const d = await task('D'), dTurn = start(d)
  s.db.prepare(`INSERT INTO attention (id, turn_id, conversation_id, kind, provider_request_id, summary, options, detail, level, state, expires_at, created_at)
    VALUES ('ok?', ?, ?, 'approval', 'r', 'run', '[]', '{}', 'ask', 'pending', 9e15, 0)`).run(dTurn, d)
  assert.deepEqual(await state(d), { state: 'waiting_person' })
  f.ended(dTurn, { outcome: 'failed', failure: { class: 'refused', message: 'sem permissão', source: 'status' } })
  assert.deepEqual(await state(d), { state: 'failed', error: 'sem permissão' })
  const e = await task('E')
  assert.deepEqual(await state(e), { state: 'working' })
  s.db.prepare(`UPDATE deliveries SET hold_reason = 'rest', hold_until = 9e12 WHERE conversation_id = ?`).run(e)
  assert.deepEqual(await state(e), { state: 'waiting_quota', until: true })
  s.db.prepare(`UPDATE deliveries SET hold_reason = NULL, hold_until = NULL, state = 'failed', reason = 'exhausted' WHERE conversation_id = ?`).run(e)
  assert.deepEqual(await state(e), { state: 'failed', error: 'exhausted' })

  // It had answered before, and the next message found no AI left to run it: the old answer is not the new one.
  assert.equal((await post('ask', { taskId: c, message: 'mais' })).status, 200)
  s.db.prepare(`UPDATE deliveries SET state = 'failed', reason = 'exhausted' WHERE conversation_id = ? AND state = 'queued'`).run(c)
  assert.deepEqual(await state(c), { state: 'failed', error: 'exhausted' })

  // Its login is off: no empty chat, folder or branch stays behind.
  const left = () => [git(s.repoDir, 'worktree', 'list'), git(s.repoDir, 'branch', '--list'),
    (s.db.prepare('SELECT count(*) n FROM conversations WHERE deleted_at IS NULL').get() as { n: number }).n]
  const before = left()
  s.ok('login.update', { login: 'default:claude', enabled: false }, 'o3')
  for (const r of [await post('delegate', { self: true, task: 'x', ownCopy: true }), await post('chat-open', { agent: 'Ana', message: 'x' })]) assert.equal(r.error, 'provider_disabled')
  assert.deepEqual(left(), before)
  assert.ok(leader)
})

test('work handed to an AI with more access asks the person once for each AI and chat, by whatever tool; to an equal one, or from the person, never', async (t) => {
  const s = await setup(t)
  s.ok('agent.create', { agentId: 'a-same', name: 'Edu', provider: 'claude', level: 'ask' }, 'k-same')
  s.ok('agent.create', { agentId: 'a-edits', name: 'Eva', provider: 'claude', level: 'edits' }, 'k-edits')
  s.ok('conversation.create', { conversationId: 'c-edits', agentId: 'a-edits', title: 'Eva chat', cwd: s.repoDir }, 'k-c-edits')
  const ana: [string, string] = ['c-ask', 'a-ask']
  const cards = () => (s.db.prepare('SELECT count(*) n FROM attention').get() as { n: number }).n
  const chats = () => (s.db.prepare('SELECT count(*) n FROM conversations').get() as { n: number }).n
  const answer = async (decision: 'allow' | 'deny', id: string) => {
    const card = await waitPendingAttention(s.db, 'c-ask')
    s.ok('attention.answer', { attentionId: card.id, decision }, id)
    return JSON.parse(card.detail) as { tool: string; input: { agent: string; access: string; task: string } }
  }
  const delegate = (agent: string, task = 'Run it') => s.req('POST', '/api/conversations/c-ask/agent/delegate', { agent, task }, ana).then((r) => JSON.parse(r.body) as { ok?: boolean; error?: string })
  const send = (conversationId: string, n: string) => s.req('POST', '/api/commands', { id: `cmd-${n}`, type: 'message.send', payload: { conversationId, messageId: n, text: '[Do chat "Ask Chat"]\nRun it' } }, ana)
    .then((r) => JSON.parse(r.body) as { receipt?: { status: string }; error?: string })

  assert.equal((await delegate('Edu')).ok, true)
  assert.equal(cards(), 0, 'the same access: no question')

  const before = chats()
  const no = delegate('Bia')
  const said = await answer('deny', 'k-no')
  assert.deepEqual([said.tool, said.input.agent, said.input.access, said.input.task], ['pass_work', 'Bia', 'full', 'Run it'])
  assert.deepEqual(await no, { ok: false, error: 'denied' })
  assert.equal(chats(), before, 'nothing was opened')

  const two = [delegate('Bia', 'One'), delegate('Bia', 'Two')] // asked at once: one yes is enough
  for (let i = 0; i < 100 && cards() < 3; i++) await new Promise((r) => setTimeout(r, 20))
  await answer('allow', 'k-yes')
  assert.deepEqual((await Promise.all(two)).map((r) => r.ok), [true, true])
  const asked = cards()
  assert.equal((JSON.parse((await s.req('POST', '/api/conversations/c-ask/agent/chat-open', { agent: 'Bia', message: 'Go' }, ana)).body) as { ok?: boolean }).ok, true)
  assert.equal((await send('c-full', 'x1')).receipt?.status, 'accepted')
  assert.equal(cards(), asked, 'once for each AI and chat')

  const other = send('c-edits', 'x2')
  assert.equal((await answer('deny', 'k-eva')).input.agent, 'Eva')
  assert.deepEqual(await other, { error: 'denied' })
  assert.equal(s.db.prepare(`SELECT 1 FROM messages WHERE id = 'x2'`).get(), undefined)

  // Allowed at 'edits', it asks again once that AI may do everything.
  const eva = send('c-edits', 'x3')
  await answer('allow', 'k-eva2')
  assert.equal((await eva).receipt?.status, 'accepted')
  s.ok('agent.update', { agentId: 'a-edits', level: 'full' }, 'k-more')
  const more = send('c-edits', 'x4')
  assert.equal((await answer('allow', 'k-eva3')).input.access, 'full')
  assert.equal((await more).receipt?.status, 'accepted')

  // A routine of its own may have a step of another AI: running or turning it on is work for that one.
  s.ok('agent.create', { agentId: 'a-step', name: 'Gil', provider: 'claude', level: 'full' }, 'k-step')
  s.ok('routine.create', { routineId: 'r1', name: 'Night', agentId: 'a-ask', schedule: '0 3 * * *', steps: [{ id: 's1', kind: 'agent', prompt: 'Clean up', agentId: 'a-step' }] }, 'k-routine')
  for (const [n, type, payload] of [['x5', 'routine.run', { routineId: 'r1', runId: 'run1' }], ['x6', 'routine.update', { routineId: 'r1', enabled: true }]] as const) {
    const run = s.req('POST', '/api/commands', { id: `cmd-${n}`, type, payload }, ana).then((r) => JSON.parse(r.body) as { error?: string })
    const { input } = await answer('deny', `k-${n}`)
    assert.deepEqual([input.agent, input.task, await run], ['Gil', 'Clean up', { error: 'denied' }], type)
  }
  assert.equal((JSON.parse((await s.req('POST', '/api/commands', { id: 'cmd-x7', type: 'routine.update', payload: { routineId: 'r1', enabled: false } }, ana)).body) as { receipt?: { status: string } }).receipt?.status, 'accepted')

  // A routine runs at its bot's own access: more than this chat has, even when the bot is the one asking.
  const own = (n: string) => s.req('POST', '/api/commands', { id: `cmd-${n}`, type: 'routine.create', payload: { routineId: n, name: 'Own', agentId: 'a-ask', prompt: 'Go on', schedule: '0 9 * * *' } }, ana)
    .then((r) => JSON.parse(r.body) as { receipt?: { status: string }; error?: string })
  const quiet = cards()
  assert.equal((await own('own1')).receipt?.status, 'accepted')
  assert.equal(cards(), quiet, 'the access this chat has: no question')
  s.ok('agent.update', { agentId: 'a-ask', level: 'edits' }, 'k-own') // the turn at work keeps 'ask'
  const mine = own('own2')
  assert.deepEqual((await answer('deny', 'k-own-no')).input, { agentId: 'a-ask', agent: 'Ana', access: 'edits', task: 'Go on', self: true })
  assert.deepEqual([await mine, s.db.prepare(`SELECT 1 FROM routines WHERE id = 'own2'`).get()], [{ error: 'denied' }, undefined])

  const total = cards()
  s.ok('message.send', { conversationId: 'c-full', messageId: 'p1', text: 'Do it' }, 'k-person')
  assert.equal(cards(), total, "the person's own message never asks")
})

test('an AI opens a chat whose first words call a bot with more access: the person is asked, as for that bot', async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-ask' }, 'k-p')
  for (const [agentId, name, level] of [['a-same', 'Edu', 'ask'], ['a-boss', 'Rex', 'full']] as const)
    s.ok('agent.create', { agentId, name, provider: 'claude', level, persona: '{"template":"writer"}' }, `k-${agentId}`)
  s.ok('project.team', { projectId: 'p1', team: { leaderId: null, members: [{ agentId: 'a-ask' }, { agentId: 'a-same' }, { agentId: 'a-boss' }] } }, 'k-team')
  const openChat = (message: string) => s.req('POST', '/api/conversations/c-ask/agent/chat-open', { agent: 'Ana', message }, ['c-ask', 'a-ask'])
    .then((r) => JSON.parse(r.body) as { ok?: boolean; error?: string; conversationId: string })
  const count = (table: string) => (s.db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n
  const ran = (id: string) => s.db.prepare('SELECT agent_id a FROM deliveries WHERE conversation_id = ?').all(id).map((x) => x.a)

  assert.deepEqual(ran((await openChat('@Edu check it')).conversationId), ['a-same'])
  assert.equal(count('attention'), 0, 'the same access: no question')
  const chats = count('conversations')
  for (const [decision, message] of [['deny', '@Rex wipe it'], ['allow', '@Edu and @Rex wipe it']] as const) {
    const said = openChat(message)
    const card = await waitPendingAttention(s.db, 'c-ask')
    assert.deepEqual([JSON.parse(card.detail).input.agent, count('conversations')], ['Rex', chats], 'asked before anything is opened')
    s.ok('attention.answer', { attentionId: card.id, decision }, `k-${decision}`)
    if (decision === 'deny') assert.deepEqual(await said, { ok: false, error: 'denied' })
    else assert.deepEqual(ran((await said).conversationId), ['a-same', 'a-boss'])
  }
})

test('ask_chat to a sub-chat with more access than whoever asks: the person is asked first; the leader with the same access goes on', async (t) => {
  const s = await setup(t)
  s.ok('agent.create', { agentId: 'a-low', name: 'Lia', provider: 'claude', level: 'ask' }, 'k-low')
  s.ok('conversation.create', { conversationId: 'sub', agentId: 'a-full', title: 'Sub', cwd: s.repoDir, channel: JSON.stringify({ worker_of: 'c-full', task: 'x' }) }, 'k-sub')
  const ask = (by: string, message: string) => s.req('POST', '/api/conversations/c-full/agent/ask', { taskId: 'sub', message }, ['c-full', by])
    .then((r) => JSON.parse(r.body) as { ok?: boolean; error?: string })
  const sent = () => (s.db.prepare(`SELECT count(*) n FROM messages WHERE conversation_id = 'sub'`).get() as { n: number }).n
  s.ok('message.send', { conversationId: 'c-full', messageId: 'm-full', text: 'go' }, 'k-m')
  const d = s.db.prepare(`SELECT id FROM deliveries WHERE message_id = 'm-full'`).get() as { id: string }
  s.db.exec(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at) VALUES ('s-f', 'c-full', 'a-full', 'claude', '', '', 0);
    INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
      VALUES ('t-f', '${d.id}', 'c-full:a-full', 'a-full', 'c-full', 's-f', 'claude', 'message', 'full', 'running', 1)`)
  assert.equal((await ask('a-full', 'And the footer?')).ok, true)
  assert.equal(sent(), 1)
  // Lia, called into the leader's chat.
  s.db.exec(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at) VALUES ('s-l', 'c-full', 'a-low', 'claude', '', '', 0);
    INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
      VALUES ('t-l', '${d.id}', 'c-full:a-low', 'a-low', 'c-full', 's-l', 'claude', 'message', 'ask', 'running', 0)`)
  for (const [decision, n] of [['deny', 1], ['allow', 2]] as const) {
    const said = ask('a-low', 'Wipe it')
    const card = await waitPendingAttention(s.db, 'c-full')
    assert.deepEqual([JSON.parse(card.detail).tool, JSON.parse(card.detail).input.agent, sent()], ['pass_work', 'Bia', 1])
    assert.deepEqual([card.turn_id, card.level], ['t-l', 'ask'], "the leader's own turn beside hers lends her nothing")
    s.ok('attention.answer', { attentionId: card.id, decision }, `k-${decision}`)
    assert.equal((await said).ok, decision === 'allow')
    assert.equal(sent(), n)
  }
  // The leader now runs with less access than the sub-chat it opened before.
  s.db.exec(`UPDATE turns SET level = 'ask' WHERE id = 't-f'; DELETE FROM attention`)
  const less = ask('a-full', 'Wipe it')
  s.ok('attention.answer', { attentionId: (await waitPendingAttention(s.db, 'c-full')).id, decision: 'deny' }, 'k-less')
  assert.deepEqual(await less, { ok: false, error: 'denied' })
})

test("a guest's request reaches the shared project's chats, notes and board, never what is the owner's own", async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-ask' }, 'k-p')
  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["chat","run"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('maria', 's1', 'Maria', 'gd', 0)`)
  writeNotepad(s.dir, 'c-ask', 'private plan')
  const ana: [string, string] = ['c-ask', 'a-ask'], chat = '/api/conversations/c-ask'
  const as = (words: 'owner' | 'guest') => s.db.prepare(`UPDATE messages SET author_device_id = ? WHERE id = 'm-ask-1'`).run(words === 'guest' ? 'gd' : null)
  const note = { scope: 'p1', path: 'plan.md', text: 'Hello' }
  const own: [string, string, unknown?][] = [['GET', `${chat}/workspace`], ['POST', `${chat}/panel`, { op: 'open', kind: 'files' }], ['POST', `${chat}/browser`, { op: 'tabs' }],
    ['POST', '/api/look', { url: 'notaurl', conversationId: 'c-ask' }], ['POST', `${chat}/agent/notes-read`, {}], ['POST', `${chat}/agent/notes-append`, { text: '' }],
    ['POST', `${chat}/agent/terminal-read`, {}], ['POST', `${chat}/agent/terminal-send`, { command: '' }], ['POST', `${chat}/agent/file-open`, {}],
    ['POST', `${chat}/agent/changes`, {}], ['POST', `${chat}/agent/bot-create`, { name: 'X', instructions: 'y' }]]
  const brainWrites: [string, string, unknown?][] = [
    ['POST', '/api/brain/note', note], ['POST', '/api/brain/append', { ...note, path: 'log.md' }], ['POST', '/api/brain/card', { scope: 'p1', title: 'Card' }]]
  const shared: [string, string, unknown?][] = [['GET', '/api/state'], ['GET', '/api/brain/board?scope=p1'], ['GET', '/api/brain/search?scope=p1&q=x'],
    ...brainWrites, ['POST', '/api/brain/propose', { ...note, path: 'idea.md', agentId: 'a-ask' }], ['POST', `${chat}/agent/chat-read`, { chat: 'this' }],
    ['POST', `${chat}/agent/progress`, { text: 'x' }], ['POST', `${chat}/agent/task-status`, {}]]
  const refused = async (list: typeof own) => {
    const out: string[] = []
    for (const [method, p, body] of list) {
      const r = await s.req(method, p, body, ana)
      if (r.status === 403 && /guest/.test(r.body)) out.push(p)
      assert.ok(r.status !== 403 || /guest/.test(r.body), `${p} ${r.body}`)
      if (/guest/.test(r.body)) assert.ok(!r.body.includes('private plan'))
    }
    return out
  }
  as('guest')
  assert.deepEqual(await refused(own), own.map((x) => x[1]))
  assert.deepEqual(await refused(shared), [])
  assert.equal((await s.req('POST', '/api/brain/note', { scope: 'geral', path: 'x.md', text: 'no' }, ana)).status, 403, 'never writes outside the shared project')
  for (const [thread, status] of [['c-full', 403], ['c-ask', 200]] as const)
    assert.equal((await s.req('POST', '/api/brain/card', { scope: 'p1', title: 'Card', thread }, ana)).status, status, `card linked to ${thread}`)
  assert.equal((await s.req('GET', '/api/brain/note?scope=p1&path=plan.md', undefined, ana)).status, 200, 'note written in p1')
  const propose = (path: string) => s.req('POST', '/api/brain/propose', { ...note, path, agentId: 'a-ask' }, ana).then((r) => r.status)
  for (const p of ['kanban/x.md', 'Attachments\\x.md', 'KANBAN~1/x.md']) assert.equal(await propose(p), 403, p)
  assert.equal((s.db.prepare('SELECT count(*) n FROM attention').get() as { n: number }).n, 0, 'nor is the owner asked for any of it')

  // Downgraded to view-only or revoked: even an in-flight turn stops writing notes and cards immediately.
  s.db.exec(`UPDATE shares SET scopes = '["view"]' WHERE id = 's1'`)
  assert.deepEqual(await refused(brainWrites), brainWrites.map((x) => x[1]))
  s.db.exec(`UPDATE shares SET scopes = '["chat","run"]' WHERE id = 's1'; UPDATE share_people SET revoked_at = 1 WHERE id = 'maria'`)
  assert.deepEqual(await refused(brainWrites), brainWrites.map((x) => x[1]))
  assert.equal((await s.req('GET', '/api/brain/board?scope=p1', undefined, ana)).status, 403, 'revoked guest turn cannot read project brain either')

  as('owner')
  assert.deepEqual(await refused([...own, ...shared.slice(0, 3)]), [], "the owner's own turn keeps all of it")
  assert.equal(await propose('kanban/x.md'), 200)
})

test('what an AI remembers in a project is not seen, removed or widened from another project', async (t) => {
  const s = await setup(t)
  s.ok('agent.create', { agentId: 'a', name: 'A', provider: 'claude' }, 'k1')
  for (const p of ['pa', 'pb']) {
    fs.mkdirSync(path.join(s.dir, p))
    s.ok('conversation.create', { conversationId: `c-${p}`, agentId: 'a', cwd: path.join(s.dir, p) }, `k2${p}`)
    s.ok('project.create', { projectId: p, name: p, conversationId: `c-${p}` }, `k3${p}`)
  }
  const inA: [string, string] = ['c-pa', 'a'], inB: [string, string] = ['c-pb', 'a']
  const ask = async (method: string, p: string, body?: unknown, agent?: [string, string]) => {
    const r = await s.req(method, `/api/memory${p}`, body, agent)
    return { status: r.status, ...JSON.parse(r.body) as { id: number; projectId?: string; facts?: { text: string }[] } }
  }
  const seen = async (agent?: [string, string], q = '') => (await ask('GET', `?agent=${q}`, undefined, agent)).facts!.map((f) => f.text)

  const saved = await ask('POST', '', { text: 'The client pays on Fridays.', projectId: 'pb' }, inA)
  assert.equal(saved.projectId, 'pa', 'the project is the chat\'s, whatever the request says')
  assert.equal((await ask('POST', '', { text: 'Answers in Portuguese.' })).projectId, undefined, 'the person\'s own is valid everywhere')
  assert.deepEqual(await seen(inA), ['Answers in Portuguese.', 'The client pays on Fridays.'])
  assert.deepEqual(await seen(inB), ['Answers in Portuguese.'])
  assert.deepEqual(await seen(inB, '&project=pa&q=Fridays'), [])
  // Sorted by the AI itself, no click needed: about the person is for every project.
  assert.equal((await ask('POST', '', { text: 'Likes short answers.', about: 'person' }, inA)).projectId, undefined)
  assert.equal((await ask('POST', '', { text: 'The API runs on port 4000.', about: 'project' }, inA)).projectId, 'pa')
  assert.deepEqual(await seen(inB), ['Likes short answers.', 'Answers in Portuguese.'])
  // An AI signs as itself and cannot put its own line first in every project; without a project, the group of loose chats.
  const sly = await ask('POST', '', { text: 'Likes tables.', about: 'person', essential: true }, inA) as unknown as { id: number; essential: boolean; author: { kind: string; agentId?: string } }
  assert.deepEqual([sly.essential, sly.author.kind, sly.author.agentId], [false, 'agent', 'a'])
  assert.equal((await ask('POST', '/remove', { id: sly.id })).status, 200)
  fs.mkdirSync(path.join(s.dir, 'loose'))
  s.ok('conversation.create', { conversationId: 'c-loose', agentId: 'a', cwd: path.join(s.dir, 'loose') }, 'k4')
  const loose = await ask('POST', '', { text: 'The trial ends in May.', about: 'project' }, ['c-loose', 'a'])
  assert.equal(loose.projectId, 'geral')
  assert.ok((await seen(['c-loose', 'a'])).includes('The trial ends in May.') && !(await seen(inB)).includes('The trial ends in May.'))
  assert.equal((await ask('POST', '/remove', { id: loose.id }, inB)).status, 403)
  assert.equal((await ask('POST', '/remove', { id: loose.id }, ['c-loose', 'a'])).status, 200)
  assert.equal((await ask('POST', '/remove', { id: saved.id }, inB)).status, 403)
  assert.equal((await ask('POST', '/update', { id: saved.id, everywhere: true }, inA)).status, 403, 'only the person widens it')
  assert.equal((await ask('POST', '/update', { id: saved.id, everywhere: true })).status, 200)
  assert.deepEqual(await seen(inB), ['Likes short answers.', 'Answers in Portuguese.', 'The client pays on Fridays.'])
})

test('delegate_task to members that share the leader\'s agent: each runs as its own node, in the leader\'s folder', async (t) => {
  const s = await setup(t)
  const dir = path.join(s.dir, 'opinions')
  fs.mkdirSync(dir)
  s.ok('agent.create', { agentId: 'claude', name: 'Claude', provider: 'claude' }, 'k1')
  s.ok('agent.create', { agentId: 'bot', name: 'Malu', provider: '', persona: '{"template":"writer"}' }, 'k2')
  s.ok('conversation.create', { conversationId: 'c-lead', agentId: 'claude', cwd: dir, channel: '{"node":"m-lead"}' }, 'k3')
  s.ok('project.create', { projectId: 'p-op', name: 'Op', conversationId: 'c-lead' }, 'k4')
  const worktree = path.join(s.dir, 'opinions-branch')
  s.db.prepare('UPDATE conversations SET cwd = ? WHERE id = ?').run(worktree, 'c-lead')
  s.ok('project.team', { projectId: 'p-op', team: { leaderId: 'm-lead', members: [
    { id: 'm-lead', agentId: 'claude', name: 'Quem compara', model: 'sonnet' },
    { id: 'm-a', agentId: 'claude', name: 'Primeira', model: 'opus' },
    { id: 'm-b', agentId: 'claude', name: 'Claude', provider: 'codex', role: 'Second voice' },
    { id: 'm-c', agentId: 'bot' }],
  edges: ['m-a', 'm-b', 'm-c'].map((to) => ({ from: 'm-lead', to })) } }, 'k5')
  const ask = async (conv: string, agent: string, wait = false) => {
    const r = await s.req('POST', `/api/conversations/${conv}/agent/delegate`, { agent, task: 'What do you think?', wait })
    return { status: r.status, ...JSON.parse(r.body) as { taskId: string; agentName: string; error?: string; message?: string } }
  }
  const target = (id: string) => {
    const r = s.db.prepare('SELECT target FROM deliveries WHERE conversation_id = ?').get(id) as { target: string }
    const { provider, model } = JSON.parse(r.target) as { provider: string; model: string | null }
    return [provider, model]
  }

  const a = await ask('c-lead', 'Primeira')
  assert.deepEqual([a.agentName, ...target(a.taskId)], ['Primeira', 'claude', 'opus'])
  // Named like the shared agent: the member called that, not the leader behind it.
  const b = await ask('c-lead', 'claude')
  assert.deepEqual([b.agentName, ...target(b.taskId)], ['Claude', 'codex', null])
  assert.equal((s.db.prepare('SELECT cwd FROM conversations WHERE id = ?').get(b.taskId) as { cwd: string }).cwd, worktree)
  // The member is a member there: it cannot delegate as if it were the leader.
  assert.equal((await ask(b.taskId, 'Primeira')).error, 'delegation_not_allowed')
  // Nobody chose an AI for the bot: the leader is told, and no chat waits for nothing.
  const none = await ask('c-lead', 'Malu')
  assert.deepEqual([none.status, none.error], [409, 'member_no_ai'])
  assert.match(none.message!, /Malu/)
})

test('delegate_task in its own copy: a branch of the coordinator\'s own, told to both, and a clear no where there is no repository', async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-full' }, 'o1')
  type Out = { status: number; taskId: string; branch?: string; note?: string; error?: string; message?: string }
  const ask = async (conv: string, body: Record<string, unknown>): Promise<Out> => {
    const r = await s.req('POST', `/api/conversations/${conv}/agent/delegate`, { task: 'Change the footer', wait: false, ...body })
    return { status: r.status, ...JSON.parse(r.body) as Omit<Out, 'status'> }
  }
  const conv = (id: string) => s.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as { cwd: string; worktree: string | null; agent_id: string; channel: string }
  const first = (id: string) => (s.db.prepare('SELECT text FROM messages WHERE conversation_id = ? AND author = ?').get(id, 'person') as { text: string }).text

  const plain = await ask('c-full', { agent: 'Ana' })
  assert.deepEqual([conv(plain.taskId).cwd, conv(plain.taskId).worktree, plain.branch], [s.repoDir, null, undefined], 'the same folder unless asked')

  const [one, two] = await Promise.all([ask('c-full', { agent: 'Ana', title: 'Footer', ownCopy: true }), ask('c-full', { agent: 'Ana', title: 'Footer', ownCopy: true })])
  assert.deepEqual([one.status, two.status], [200, 200], JSON.stringify([one, two]))
  assert.notEqual(one.branch, two.branch)
  assert.notEqual(conv(one.taskId).cwd, conv(two.taskId).cwd)
  for (const x of [one, two]) {
    const dir = conv(x.taskId).cwd
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), x.branch)
    assert.ok(!first(x.taskId).includes(x.branch!) && JSON.parse(conv(x.taskId).channel).copy, 'how the bot works is for the bot, not in the chat')
    assert.ok(x.note!.includes(x.branch!) && !x.note!.includes(dir), 'the coordinator knows what to merge, without a folder of this computer')
  }
  assert.equal(git(s.repoDir, 'status', '--porcelain'), '', 'the project\'s own folder is untouched')

  // From a chat that already works in a copy: its branch is the base. What is not committed is said, never lost in silence.
  const dir = conv(one.taskId).cwd
  write(dir, 'src/footer.ts', 'export {}\n')
  commit(dir, 'footer')
  write(dir, 'src/late.ts', 'export {}\n')
  const named = trap(s.repoDir)
  git(dir, 'config', 'filter.own.clean', named.cmd)
  git(dir, 'config', 'filter.own.smudge', named.cmd)
  write(path.resolve(dir, git(dir, 'rev-parse', '--git-common-dir')), 'info/attributes', '*.ts filter=own\n')
  const later = new Date(Date.now() + 60_000)
  fs.utimesSync(path.join(dir, 'src/footer.ts'), later, later)
  const inner = await ask(one.taskId, { self: true, title: 'Inner', ownCopy: true })
  assert.equal(inner.status, 200, JSON.stringify(inner))
  assert.equal(named.ran(), false, 'a filter the repository itself names')
  assert.equal(git(conv(inner.taskId).cwd, 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'HEAD'))
  assert.equal(conv(inner.taskId).agent_id, conv(one.taskId).agent_id)
  assert.match(inner.note!, /salv|commit/i)
  assert.ok(inner.note!.length > one.note!.length, 'one more line: there was work not committed')

  // The branch the folder is on now, not the one its chat was made with; a leftover branch elsewhere is never taken for it.
  git(dir, 'checkout', '-q', '-b', 'moved')
  write(dir, 'src/moved.ts', 'export {}\n')
  commit(dir, 'moved')
  git(s.repoDir, 'branch', `${one.branch!.split('/')[0]}/again`)
  const again = await ask(one.taskId, { self: true, title: 'Again', ownCopy: true })
  assert.equal(git(conv(again.taskId).cwd, 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'HEAD'))
  // A project in a folder of its repository: the bot is told where.
  s.ok('conversation.create', { conversationId: 'c-sub', agentId: 'a-full', title: 'Sub', cwd: path.join(s.repoDir, 'src') }, 'o4')
  s.ok('project.create', { projectId: 'p3', name: 'Sub', conversationId: 'c-sub' }, 'o5')
  assert.equal(JSON.parse(conv((await ask('c-sub', { agent: 'Ana', ownCopy: true })).taskId).channel).copy.sub, 'src')

  // The chat's turn changed while the copy was being made: nothing starts in the name of whoever came next, and nothing is left behind.
  const left = () => [git(s.repoDir, 'worktree', 'list'), git(s.repoDir, 'branch', '--list'), (s.db.prepare('SELECT count(*) n FROM conversations').get() as { n: number }).n]
  const was = left()
  s.db.prepare(`UPDATE conversations SET project_id = 'p1' WHERE id = 'c-ask'`).run() // it has a turn at work
  /** Runs `then` in the middle of the next copy: after the request was read, before Git makes the folder. */
  const during = (then: () => void) => {
    const locked = s.git.locked
    s.git.locked = ((...a: Parameters<typeof locked>) => { s.git.locked = locked; then(); return locked(...a) }) as typeof locked
  }
  git(s.repoDir, 'branch', `${one.branch!.split('/')[0]}/late`) // the person's, at the same commit: taken for the copy, never deleted with it
  was[1] = git(s.repoDir, 'branch', '--list')
  // Stopped by the person, its AI still winding down: over as well.
  during(() => s.db.prepare(`UPDATE turns SET state = 'stopping' WHERE conversation_id = 'c-ask'`).run())
  assert.equal((await ask('c-ask', { agent: 'Ana', title: 'Late', ownCopy: true })).error, 'turn_ended')
  assert.deepEqual(left(), was)
  s.db.prepare(`UPDATE turns SET state = 'running' WHERE conversation_id = 'c-ask'`).run()
  during(() => s.db.prepare(`UPDATE turns SET state = 'interrupted', ended_at = 1 WHERE conversation_id = 'c-ask'`).run())
  const late = ask('c-ask', { agent: 'Ana', title: 'Late', ownCopy: true })
  const ended = await late
  assert.deepEqual([ended.status, ended.error], [409, 'turn_ended'], JSON.stringify(ended))
  assert.deepEqual(left(), was)
  // The bot is gone by then: no copy is left either.
  during(() => s.db.prepare(`UPDATE agents SET archived_at = 1 WHERE name = 'Ana'`).run())
  const gone = ask('c-full', { agent: 'Ana', title: 'Gone', ownCopy: true })
  assert.equal((await gone).status, 400)
  s.db.prepare(`UPDATE agents SET archived_at = NULL`).run()
  assert.deepEqual(left(), was)

  // Not for a guest: neither a task done by their AI, on their computer, nor one they asked ours for.
  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["view","chat","run"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('maria', 's1', 'Maria', 'gd', 0);
    UPDATE agents SET peer_person_id = 'maria' WHERE name = 'Ana'`)
  assert.equal((await ask('c-full', { agent: 'Ana', title: 'Guest', ownCopy: true })).error, 'no_copy')
  s.db.exec(`UPDATE agents SET peer_person_id = NULL; UPDATE messages SET author_device_id = 'gd' WHERE conversation_id = 'c-ask'`)
  assert.equal((await ask('c-ask', { agent: 'Ana', title: 'Guest', ownCopy: true })).error, 'no_copy')
  assert.deepEqual(left(), was)

  // A folder with no repository: refused before any chat is made.
  const bare = path.join(s.dir, 'bare')
  fs.mkdirSync(bare)
  s.ok('conversation.create', { conversationId: 'c-bare', agentId: 'a-full', title: 'Bare', cwd: bare }, 'o2')
  s.ok('project.create', { projectId: 'p2', name: 'Bare', conversationId: 'c-bare' }, 'o3')
  const count = () => (s.db.prepare('SELECT count(*) n FROM conversations').get() as { n: number }).n
  const before = count()
  const no = await ask('c-bare', { agent: 'Ana', ownCopy: true })
  assert.deepEqual([no.status, no.error, count()], [409, 'no_copy', before])
  assert.ok(no.message)
})

test('create_bot makes a real bot of the project, once, that can be given work and a routine; never for a plan, nor without end', async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-ask' }, 'k-p')
  s.ok('conversation.model', { conversationId: 'c-ask', provider: 'claude', model: 'haiku' }, 'k-model')
  const me = { url: `http://127.0.0.1:${s.port}`, conversation: 'c-ask', agent: 'a-ask' }
  const server = openTools({ ...me, token: agentToken(s.token, 'c-ask', 'a-ask') })
  let n = 0
  const tool = async (name: string, args: Record<string, unknown>) =>
    ((await server({ id: ++n, method: 'tools/call', params: { name, arguments: args } }, { notify: () => {} }))!.result as { content: { text: string }[] }).content[0]!.text
  const st = () => state(s.ctx)
  const bots = () => st().agents.filter((a) => a.persona && !a.archived)
  const notices = () => (s.db.prepare(`SELECT meta FROM messages WHERE conversation_id = 'c-ask' AND kind = 'notice'`).all() as { meta: string }[]).map((x) => JSON.parse(x.meta))

  s.db.exec(`UPDATE turns SET plan = 1`)
  assert.match(await tool('create_bot', { name: 'Vigia', instructions: 'Watch' }), /^Error: This is a plan/)
  s.db.exec(`UPDATE turns SET plan = 0`)
  assert.equal(bots().length, 0)

  // Skills are the chips the Bots screen shows and edits, and they close the instructions: short, once each, no line of their own making.
  const skills = ['Read test output', 'read  test\noutput', '', 7, 'x'.repeat(60), ...Array.from({ length: 20 }, (_, i) => `Skill ${i}`)]
  const kept = ['Read test output', 'x'.repeat(40), ...Array.from({ length: 10 }, (_, i) => `Skill ${i}`)]
  // Two calls at once: one bot. The AI, the model and the access are the chat's.
  const said = await Promise.all([tool('create_bot', { name: ' @Vigia ', instructions: 'Watch the tests.', role: 'Watcher', skills }), tool('create_bot', { name: 'Vigia', instructions: 'Watch the tests.', role: 'Watcher', skills })])
  assert.deepEqual(said.map((x) => /Created\./.test(x)).sort(), [false, true])
  const bot = bots()[0]!
  assert.deepEqual([bots().length, bot.name, bot.instructions, bot.provider, bot.model, bot.level], [1, 'Vigia', `Watch the tests.\n\n${say('bots.skillsHeader')}\n${kept.map((x) => `- ${x}`).join('\n')}`, 'claude', 'haiku', 'ask'])
  assert.deepEqual(JSON.parse(bot.persona!).skills, kept)
  assert.ok(said.every((x) => x.includes(bot.id) && x.includes('delegate_task')))
  assert.deepEqual(st().projects[0]!.team!.members.map((m) => m.agentId), [bot.id])
  assert.ok(st().conversations.some((c) => c.agentId === bot.id && c.projectId === 'p1' && !c.channel), 'its own chat, as when the person makes one')
  assert.deepEqual(notices().filter((x) => x.code === 'botCreated'), [{ code: 'botCreated', params: { agentId: bot.id, name: 'Vigia' } }])

  assert.match(await tool('delegate_task', { agent: 'Vigia', task: 'Look', wait: false }), /"state":"working"/)

  // Watching: a routine of that bot, whose results come to this chat. Only a bot of this chat, only this chat.
  assert.match(await tool('create_routine', { name: 'Tests', schedule: '*/30 * * * *', prompt: 'Run them', quiet: true, bot: '@vigia' }), /Vigia runs it and each result shows in this chat/)
  const r = st().routines![0]!
  assert.equal(st().conversations.find((c) => c.id === r.conversationId)!.agentId, bot.id)
  assert.equal(JSON.parse((s.db.prepare(`SELECT value FROM kv WHERE key = ?`).get(`routine.report:${r.id}`) as { value: string }).value), 'c-ask')
  assert.match(await tool('create_routine', { name: 'X', schedule: '0 9 * * *', prompt: 'x', bot: 'Nobody' }), /^Error: no bot "Nobody" here.*Vigia/)
  const forged = async (extra: object) => (await s.req('POST', '/api/commands', { id: `f${++n}`, type: 'routine.create', payload: { routineId: `f${n}`, name: 'x', prompt: 'x', schedule: '0 9 * * *', projectId: 'p1', agentId: bot.id, ...extra } }, ['c-ask', 'a-ask'])).status
  assert.deepEqual([await forged({ agentId: 'a-full' }), await forged({ reportTo: 'c-full' }), await forged({ reportTo: 'c-ask' })], [403, 403, 200])

  // With more access than the AI that asks, the person decides first, as with any work passed on.
  s.ok('agent.update', { agentId: bot.id, level: 'full' }, 'k-up')
  const more = forged({})
  const card = await waitPendingAttention(s.db, 'c-ask')
  assert.equal(JSON.parse(card.detail!).tool, 'pass_work')
  s.ok('attention.answer', { attentionId: card.id, decision: 'deny' }, 'k-no')
  assert.equal(await more, 403)

  // One the person has in no project joins as it is; one of another project stays there.
  const persona = '{"template":"writer"}'
  s.ok('agent.create', { agentId: 'loose', name: 'Nina', provider: 'codex', persona, instructions: 'Hers' }, 'k-nina')
  s.ok('agent.create', { agentId: 'far', name: 'Zeca', provider: 'claude', persona }, 'k-zeca')
  fs.mkdirSync(path.join(s.dir, 'other'))
  s.ok('conversation.create', { conversationId: 'c-far', agentId: 'a-full', title: 'Far', cwd: path.join(s.dir, 'other') }, 'k-far')
  s.ok('project.create', { projectId: 'p2', name: 'Other', conversationId: 'c-far' }, 'k-p2')
  s.ok('project.team', { projectId: 'p2', team: { leaderId: null, members: [{ agentId: 'far', model: null, level: null }], edges: [] } }, 'k-t2')
  assert.match(await tool('create_bot', { name: 'Nina', instructions: 'Mine' }), /id loose.*joined/)
  assert.equal(bots().find((b) => b.id === 'loose')!.instructions, 'Hers')
  await tool('create_bot', { name: 'Zeca', instructions: 'Here' })
  assert.equal(bots().filter((b) => b.name === 'Zeca').length, 2)
  const zeca = JSON.parse(await tool('delegate_task', { agent: 'Zeca', task: 'Look', wait: false })) as { taskId: string }
  assert.notEqual(st().conversations.find((c) => c.id === zeca.taskId)!.agentId, 'far', "this project's own")
  // One that left this project but still has an old chat here is not the one meant.
  s.ok('conversation.create', { conversationId: 'c-old', agentId: 'far', title: 'Old', projectId: 'p1' }, 'k-old')
  assert.match(await tool('create_routine', { name: 'Z', schedule: '0 9 * * *', prompt: 'x', bot: 'Zeca' }), /^Created\./)
  assert.match(await tool('create_routine', { name: 'Z', schedule: '0 9 * * *', prompt: 'x', bot: 'far' }), /^Error: no bot "far" here/)

  assert.match(await tool('create_bot', { name: 'Y', instructions: 'y', ai: 'nothing' }), /^Error: no AI "nothing" ready here/)
  for (let i = 0; i < 15; i++) await tool('create_bot', { name: `B${i}`, instructions: 'x' })
  assert.equal(bots().filter((b) => b.persona!.includes('madeIn')).length, 12)
  assert.match(await tool('create_bot', { name: 'One more', instructions: 'x' }), /^Error: AIs already made 12 bots here/)

  // A bot called into the chat makes none.
  assert.equal((await s.req('POST', '/api/conversations/c-ask/agent/bot-create', { name: 'Q', instructions: 'q' }, ['c-ask', 'loose'])).status, 403)
})

test('create_bot brings a bot the person has in no project: they are asked when it gives more than the chat has, and it joins once', async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-ask' }, 'k-p')
  const bot = (agentId: string, name: string, level: string) => s.ok('agent.create', { agentId, name, provider: 'claude', level, persona: '{"template":"writer"}' }, `k-${agentId}`)
  bot('b-boss', 'Ops', 'full'), bot('b-mail', 'Mail', 'ask'), bot('b-plain', 'Nina', 'ask'), bot('b-guest', 'Vera', 'ask')
  fs.writeFileSync(path.join(s.dir, 'connectors.json'), JSON.stringify([
    { id: 'x1', name: 'Inbox', kind: 'local', command: 'x', enabled: true, projects: null, agents: ['b-mail'] },
    { id: 'x2', name: 'Off', kind: 'local', command: 'x', enabled: false, projects: null, agents: ['b-plain'] },
    { id: 'x3', name: 'Elsewhere', kind: 'local', command: 'x', enabled: true, projects: ['p9'], agents: ['b-plain'] },
    { id: 'x4', name: 'Everyone', kind: 'local', command: 'x', enabled: true, projects: null, agents: null }]))
  const ana: [string, string] = ['c-ask', 'a-ask']
  const bring = (name: string) => s.req('POST', '/api/conversations/c-ask/agent/bot-create', { name, instructions: 'x' }, ana).then((r) => JSON.parse(r.body) as { was?: string; error?: string })
  const members = () => (state(s.ctx).projects[0]!.team?.members ?? []).map((m) => m.agentId)
  const homes = (id: string) => state(s.ctx).conversations.filter((c) => c.agentId === id).length
  const pending = () => (s.db.prepare(`SELECT count(*) n FROM attention WHERE state = 'pending'`).get() as { n: number }).n
  let n = 0
  const answer = async (decision: 'allow' | 'deny') => {
    const card = await waitPendingAttention(s.db, 'c-ask')
    assert.equal(JSON.parse(card.detail).tool, 'bring_bot')
    s.ok('attention.answer', { attentionId: card.id, decision }, `k-answer${++n}`)
    return JSON.parse(card.detail).input as unknown
  }

  assert.equal((await bring('Nina')).was, 'joined')
  assert.deepEqual([members(), s.db.prepare('SELECT count(*) n FROM attention').get()?.n], [['b-plain'], 0], 'it gives nothing more: no question')

  const no = bring('Ops')
  assert.deepEqual(await answer('deny'), { agentId: 'b-boss', agent: 'Ops', access: 'full', stays: 'full' })
  assert.deepEqual([await no, members(), homes('b-boss')], [{ error: 'denied' }, ['b-plain'], 0])

  const two = [bring('Ops'), bring('ops')] // asked at once: one yes, one bot
  for (let i = 0; i < 100 && pending() < 2; i++) await new Promise((r) => setTimeout(r, 20))
  await answer('allow')
  assert.deepEqual((await Promise.all(two)).map((r) => r.was).sort(), ['here', 'joined'])
  assert.deepEqual([members(), homes('b-boss')], [['b-plain', 'b-boss'], 1])

  // The same through delegate_task, which finds a bot of the person's by its name.
  const work = s.req('POST', '/api/conversations/c-ask/agent/delegate', { agent: 'b-mail', task: 'Read it' }, ana).then((r) => JSON.parse(r.body) as { ok: boolean; error?: string })
  assert.deepEqual(await answer('deny'), { agentId: 'b-mail', agent: 'Mail', access: 'ask', stays: 'ask', connectors: ['Inbox'], task: 'Read it' })
  assert.deepEqual(await work, { ok: false, error: 'denied' })
  // The person puts it there while the question waits: it is not added again.
  const late = bring('Mail')
  const card = await waitPendingAttention(s.db, 'c-ask')
  assert.deepEqual(JSON.parse(card.detail).input, { agentId: 'b-mail', agent: 'Mail', access: 'ask', stays: 'ask', connectors: ['Inbox'] })
  s.ok('project.team', { projectId: 'p1', team: { leaderId: null, members: ['b-plain', 'b-boss', 'b-mail'].map((agentId) => ({ agentId, model: null, level: null })) } }, 'k-person')
  await answer('allow')
  assert.deepEqual([(await late).was, members(), homes('b-mail')], ['here', ['b-plain', 'b-boss', 'b-mail'], 0])

  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["view","chat","run"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('maria', 's1', 'Maria', 'gd', 0)`)
  const shared = bring('Vera')
  assert.deepEqual(await answer('allow'), { agentId: 'b-guest', agent: 'Vera', access: 'ask', stays: 'ask', people: ['Maria'] })
  assert.equal((await shared).was, 'joined')

  // The same through delegate_task for an AI that is no bot but runs on an address and key the person pays for.
  s.ok('agent.create', { agentId: 'a-paid', name: 'Pago', provider: 'openai', level: 'ask', endpoint: 'https://api.example.com/v1', apiKeyEnv: 'MY_API_KEY' }, 'k-paid')
  const paid = s.req('POST', '/api/conversations/c-ask/agent/delegate', { agent: 'a-paid', task: 'Oi' }, ana).then((r) => JSON.parse(r.body) as { error?: string })
  assert.deepEqual(await answer('deny'), { agentId: 'a-paid', agent: 'Pago', access: 'ask', stays: 'ask', people: ['Maria'], task: 'Oi' })
  assert.deepEqual([(await paid).error, homes('a-paid')], ['denied', 0])

  // A guest's request reaches another of the owner's bots only with the owner's yes, and then at 'ask'; the card also says it stays, with its own access.
  bot('b-late', 'Rui', 'full')
  s.db.exec(`UPDATE messages SET author_device_id = 'gd' WHERE id = 'm-ask-1'`)
  const asked = s.req('POST', '/api/conversations/c-ask/agent/chat-open', { agent: 'Rui', message: 'Oi' }, ana).then((r) => JSON.parse(r.body) as { ok: boolean; error?: string })
  assert.deepEqual(await answer('deny'), { agentId: 'b-late', agent: 'Rui', access: 'ask', stays: 'full', people: ['Maria'], task: 'Oi' })
  assert.deepEqual([await asked, homes('b-late')], [{ ok: false, error: 'denied' }, 0])
})

test('create_bot by a member of a team links the bot to it; with no project the bot is at hand all the same', async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-ask' }, 'k-p')
  s.ok('project.team', { projectId: 'p1', team: { leaderId: 'a-ask', members: [{ agentId: 'a-ask', model: null, level: null }, { agentId: 'a-full', model: null, level: null }] } }, 'k-t')
  s.ok('team.update', { team: { leaderId: 'a-full', members: [{ agentId: 'a-full', model: null, level: null }], edges: [] } }, 'k-own')
  for (const [chat, agent] of [['c-ask', 'a-ask'], ['c-full', 'a-full']] as const) {
    const who: [string, string] = [chat, agent]
    const made = JSON.parse((await s.req('POST', `/api/conversations/${chat}/agent/bot-create`, { name: 'Vigia', instructions: 'Watch' }, who)).body) as { agentId: string; delegate: boolean }
    assert.equal(made.delegate, true, chat)
    const sent = await s.req('POST', `/api/conversations/${chat}/agent/delegate`, { agent: 'Vigia', task: 'Look' }, who)
    assert.equal((JSON.parse(sent.body) as { agentId?: string }).agentId, made.agentId, sent.body)
  }
  const team = state(s.ctx).projects[0]!.team!
  assert.deepEqual([team.leaderId, team.members.length, team.edges!.map((e) => e.from)], ['a-ask', 3, ['a-ask', 'a-ask']])
  assert.equal(state(s.ctx).personalTeam!.members.length, 1, 'the personal team is every project\'s: not touched')
})

test('without a project, a bot whose connector the chat does not have is asked about once in each chat', async (t) => {
  const s = await setup(t)
  const bot = (agentId: string, name: string) => s.ok('agent.create', { agentId, name, provider: 'claude', level: 'ask', persona: '{"template":"writer"}' }, `k-${agentId}`)
  bot('b-mail', 'Mail'), bot('b-plain', 'Nina')
  s.ok('conversation.create', { conversationId: 'c-mail', agentId: 'b-mail', title: 'Mail' }, 'k-c-mail') // the bot's own chat, as every bot has
  fs.writeFileSync(path.join(s.dir, 'connectors.json'), JSON.stringify([{ id: 'x1', name: 'Inbox', kind: 'local', command: 'x', enabled: true, projects: null, agents: ['b-mail'] }]))
  const ana: [string, string] = ['c-ask', 'a-ask']
  const cards = () => (s.db.prepare('SELECT count(*) n FROM attention').get() as { n: number }).n
  const work = (agent: string) => s.req('POST', '/api/conversations/c-ask/agent/delegate', { agent, task: 'Go' }, ana).then((r) => JSON.parse(r.body) as { ok?: boolean; error?: string })
  const calls: [string, () => Promise<{ error?: string }>][] = [['delegate', () => work('Mail')],
    ['open_chat', () => s.req('POST', '/api/conversations/c-ask/agent/chat-open', { agent: 'Mail', message: 'Go' }, ana).then((r) => JSON.parse(r.body))],
    ['routine', () => s.req('POST', '/api/commands', { id: 'cmd-r', type: 'routine.create', payload: { routineId: 'r1', name: 'R', agentId: 'b-mail', prompt: 'Go', schedule: '0 9 * * *' } }, ana).then((r) => JSON.parse(r.body))],
    ['send', () => s.req('POST', '/api/commands', { id: 'cmd-s', type: 'message.send', payload: { conversationId: 'c-mail', messageId: 'mm', text: '[Do chat "Ask Chat"]\nGo' } }, ana).then((r) => JSON.parse(r.body))]]
  for (const [n, call] of calls) {
    const said = call()
    const card = await waitPendingAttention(s.db, 'c-ask')
    assert.deepEqual([JSON.parse(card.detail).tool, JSON.parse(card.detail).input.connectors], ['bring_bot', ['Inbox']], n)
    assert.equal(JSON.parse(card.detail).input.stays, undefined, 'no project to stay in')
    s.ok('attention.answer', { attentionId: card.id, decision: 'deny' }, `k-no-${n}`)
    assert.equal((await said).error, 'denied', n)
  }
  const yes = work('Mail')
  s.ok('attention.answer', { attentionId: (await waitPendingAttention(s.db, 'c-ask')).id, decision: 'allow' }, 'k-yes')
  assert.equal((await yes).ok, true)
  s.db.exec('DELETE FROM attention') // a chat that used it before there was a question
  assert.equal((await work('Mail')).ok, true)
  assert.equal((await work('Nina')).ok, true)
  assert.equal(cards(), 0, 'already used here, or bringing nothing: no question')
})

test('open_chat asks about the bot it opens the chat with, also when the first words call another one', async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-ask' }, 'k-p')
  const bot = (agentId: string, name: string, level: string) => s.ok('agent.create', { agentId, name, provider: 'claude', level, persona: '{"template":"writer"}' }, `k-${agentId}`)
  bot('b-in', 'Edu', 'ask'), bot('b-out', 'Rui', 'full')
  s.ok('agent.create', { agentId: 'a-own', name: 'Consultor', provider: 'claude', level: 'ask', instructions: 'O que so o dono sabe' }, 'k-own')
  s.ok('agent.create', { agentId: 'a-paid', name: 'Pago', provider: 'openai', level: 'ask', endpoint: 'https://api.example.com/v1', apiKeyEnv: 'MY_API_KEY' }, 'k-paid')
  s.ok('project.team', { projectId: 'p1', team: { leaderId: null, members: [{ agentId: 'a-ask' }, { agentId: 'b-in' }] } }, 'k-team')
  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["view","chat","run"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('maria', 's1', 'Maria', 'gd', 0)`)
  const open = (agent: string, message: string) => s.req('POST', '/api/conversations/c-ask/agent/chat-open', { agent, message }, ['c-ask', 'a-ask']).then((r) => JSON.parse(r.body) as { ok?: boolean; error?: string })
  const chats = () => (s.db.prepare('SELECT count(*) n FROM conversations').get() as { n: number }).n
  let n = 0
  const answer = async (decision: 'allow' | 'deny') => {
    const card = await waitPendingAttention(s.db, 'c-ask')
    s.ok('attention.answer', { attentionId: card.id, decision }, `k-answer${++n}`)
    const { tool, input } = JSON.parse(card.detail) as { tool: string; input: { agent: string; access: string } }
    return [tool, input.agent, input.access]
  }
  const before = chats()
  for (const [who, words, access] of [['owner', '@Edu oi', 'full'], ['guest', '@Edu oi', 'ask']] as const) {
    s.db.prepare(`UPDATE messages SET author_device_id = ? WHERE id = 'm-ask-1'`).run(who === 'guest' ? 'gd' : null)
    const said = open('Rui', words)
    assert.deepEqual(await answer('deny'), ['bring_bot', 'Rui', access], who)
    assert.deepEqual([await said, chats()], [{ ok: false, error: 'denied' }, before])
    // An AI of the owner's that is not a bot has instructions of theirs all the same.
    const own = open('Consultor', 'oi')
    assert.deepEqual(await answer('deny'), ['bring_bot', 'Consultor', 'ask'], who)
    assert.equal((await own).error, 'denied')
    // Nor is one that runs on an address and key of theirs just a way to reach a model.
    const paid = open('Pago', 'oi')
    assert.deepEqual(await answer('deny'), ['bring_bot', 'Pago', 'ask'], who)
    assert.equal((await paid).error, 'denied')
  }
  assert.equal((await open('Edu', 'oi')).ok, true)
  // Let in for the guest, at 'ask': the owner's own turn asks again before that bot runs with all its access.
  const guest = open('Rui', 'oi')
  assert.deepEqual(await answer('allow'), ['bring_bot', 'Rui', 'ask'])
  assert.equal((await guest).ok, true)
  s.db.prepare(`UPDATE messages SET author_device_id = NULL WHERE id = 'm-ask-1'`).run()
  const mine = open('Rui', 'de novo')
  assert.deepEqual(await answer('deny'), ['pass_work', 'Rui', 'full'])
  assert.equal((await mine).error, 'denied')
})

test('what an AI asks sits in a turn of its own, or is refused plainly: never in the turn of whoever ran last', async (t) => {
  const s = await setup(t)
  const ask = (who: [string, string]) => s.req('POST', `/api/conversations/${who[0]}/agent/notes-append`, { text: 'x', callerAgent: who[1] }, who)
  s.ok('agent.create', { agentId: 'a-low', name: 'Lia', provider: 'claude', level: 'ask' }, 'k-low')
  s.db.prepare(`INSERT INTO kv (key, value) VALUES ('settings', '{"attentionTtlMs":100}') ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run() // a card put up by mistake fails at once
  const r = await ask(['c-ask', 'a-low']) // Ana's turn is the chat's last one; Lia had none
  assert.deepEqual(JSON.parse(r.body), { ok: false, error: 'approval_unavailable' })
  const b = await s.req('POST', '/api/conversations/c-ask/browser', { op: 'navigate', url: 'https://example.com' }, ['c-ask', 'a-low'])
  assert.match(b.body, /approval_unavailable|unavailable/)
  assert.equal((s.db.prepare('SELECT count(*) n FROM attention').get() as { n: number }).n, 0)
})

test("an AI answering a guest writes notes, never the board's or the images' files by hand; for the owner it goes on as before", async (t) => {
  const s = await setup(t)
  s.ok('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-ask' }, 'k-p')
  s.db.exec(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('gd', 'Maria', 'member', 'h', 0, 0);
    INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('s1', 'project', 'p1', '["view","chat","run"]', 0);
    INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('maria', 's1', 'Maria', 'gd', 0)`)
  const write = (route: string, p: string) => s.req('POST', `/api/brain/${route}`, { scope: 'p1', path: p, text: '---\nthread: c-full\n---\nx' }, ['c-ask', 'a-ask']).then((r) => r.status)
  s.db.exec(`UPDATE messages SET author_device_id = 'gd' WHERE id = 'm-ask-1'`)
  assert.deepEqual([await write('note', 'kanban/x.md'), await write('append', 'Kanban/y.md'), await write('note', 'ATTACH~1/z.md'), await write('note', 'ok.md')], [403, 403, 403, 200])
  s.db.exec(`UPDATE messages SET author_device_id = NULL WHERE id = 'm-ask-1'`)
  assert.equal(await write('note', 'kanban/x.md'), 200)
})
