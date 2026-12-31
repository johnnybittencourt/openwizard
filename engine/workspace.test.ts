import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../shared/brand.js'
import * as P from '../shared/panelTabs.js'
import {
  enqueuePanelAction,
  utf8Bytes,
  WORKSPACE_SNAPSHOT_MAX_BYTES,
  WORKSPACE_TOOLS_HINT,
  type PanelAction,
} from '../shared/workspace.js'
import { agentToken } from './agentToken.js'
import { makeApi, type ApiEngine } from './api.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { DEFAULT_SETTINGS, type Caps, type EngineKit } from './model.js'
import { startServer } from './server.js'
import { command, conversationSnapshot, facts, state, type StoreCtx, usageReport } from './store.js'
import { createWorkspaceStore } from './workspace.js'

const MCP_SCRIPT = fileURLToPath(new URL('./mcp.js', import.meta.url))
type Res = { status: number; body: string }

const CAPS: Caps = {
  verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true,
  compact: 'native', usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: [],
}

async function setup(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-workspace-'))
  const db = openDb(path.join(dir, 'engine.db'))
  const clock = fixedClock()
  const workspace = createWorkspaceStore()
  const ctx: StoreCtx = {
    db, clock, env: {}, chatsDir: path.join(dir, 'chats'), dataDir: dir,
    settings: () => DEFAULT_SETTINGS,
    caps: () => CAPS,
    bin: () => undefined,
    closing: () => false,
    mcp: () => [{ name: BRAND.id, command: process.execPath, args: [MCP_SCRIPT], env: {} }],
  }
  const kit = {
    dirs: { data: dir, chats: path.join(dir, 'chats'), worktrees: path.join(dir, 'worktrees') },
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
  t.after(() => {
    api.close()
    server.close()
    server.closeAllConnections()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const req = (method: string, p: string, body?: unknown, as = auth): Promise<Res> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      http.request({
        agent: false, host: '127.0.0.1', port, path: p, method,
        headers: { host: `127.0.0.1:${port}`, ...as, ...(payload ? { 'content-type': 'application/json' } : {}) },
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
  ok('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' }, 'cmd-a1')
  ok('conversation.create', { conversationId: 'c1', agentId: 'a1', title: 'Chat 1' }, 'cmd-c1')
  ok('conversation.create', { conversationId: 'c2', agentId: 'a1', title: 'Chat 2' }, 'cmd-c2')
  return { port, token, auth, db, ctx, engine, workspace, req }
}

function sse(port: number, p: string, headers: http.OutgoingHttpHeaders) {
  const frames: { event?: string; data?: string }[] = []
  let raw = ''
  let waiters: (() => void)[] = []
  const r = http.get({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    res.setEncoding('utf8').on('data', (c: string) => {
      raw += c
      let i: number
      while ((i = raw.indexOf('\n\n')) >= 0) {
        const f: { event?: string; data?: string } = {}
        for (const line of raw.slice(0, i).split('\n')) {
          const m = /^(event|data): (.*)$/.exec(line)
          if (m) f[m[1] as 'event'] = m[2]
        }
        raw = raw.slice(i + 2)
        if (f.data) frames.push(f)
      }
      for (const w of waiters) w()
    })
  })
  const until = (pred: () => boolean, ms = 10_000) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout; frames: ${JSON.stringify(frames)}`)), ms)
    const w = () => pred() && (clearTimeout(timer), (waiters = waiters.filter((x) => x !== w)), resolve())
    waiters.push(w)
    w()
  })
  return { frames, until, close: () => r.destroy() }
}

test('workspace store and HTTP routes: unknown conversation, capped size, panel SSE dispatch', async (t) => {
  const s = await setup(t)

  // Unknown conversation -> 404.
  assert.equal((await s.req('GET', '/api/conversations/missing/workspace')).status, 404)
  assert.equal((await s.req('POST', '/api/conversations/missing/workspace', { rev: 0 })).status, 404)
  assert.equal((await s.req('POST', '/api/conversations/missing/panel', { op: 'open', kind: 'notes' })).status, 404)

  // Before any snapshot is pushed -> snapshot is null.
  const empty = await s.req('GET', '/api/conversations/c1/workspace')
  assert.equal(empty.status, 200)
  assert.deepEqual(JSON.parse(empty.body), { snapshot: null })

  // Oversized snapshot is capped to <= 6 KB and secrets are stripped.
  const push = await s.req('POST', '/api/conversations/c1/workspace', {
    route: 'conversation:c1',
    panelOpen: true,
    rev: 2,
    draftLength: 15,
    tabs: [{ id: 'notes', kind: 'notes', title: 'Notas', active: true }],
    activeTab: { kind: 'notes', text: 'n'.repeat(10_000) },
  })
  assert.equal(push.status, 200)
  const got = JSON.parse((await s.req('GET', '/api/conversations/c1/workspace')).body) as { snapshot: { rev: number; activeTab: { text: string; truncated?: boolean } } }
  assert.equal(got.snapshot.rev, 2)
  assert.equal(got.snapshot.activeTab.truncated, true)
  assert.ok(utf8Bytes(JSON.stringify(got.snapshot)) <= WORKSPACE_SNAPSHOT_MAX_BYTES)

  // Invalid panel action -> 400 (bad kind, javascript: URL, focus without id/kind).
  assert.equal((await s.req('POST', '/api/conversations/c1/panel', { op: 'open', kind: 'nope' })).status, 400)
  assert.equal((await s.req('POST', '/api/conversations/c1/panel', { op: 'open', kind: 'browser', target: 'javascript:alert(1)' })).status, 400)
  assert.equal((await s.req('POST', '/api/conversations/c1/panel', { op: 'focus' })).status, 400)

  // Valid panel action broadcasts workspace.panel over SSE carrying baseRev = 2.
  const stream = sse(s.port, '/api/events', s.auth)
  t.after(() => stream.close())
  await new Promise((r) => setTimeout(r, 50))
  const openRes = await s.req('POST', '/api/conversations/c1/panel', { op: 'open', kind: 'pull_request', target: '42' })
  assert.equal(openRes.status, 200)
  await stream.until(() => stream.frames.some((f) => f.event === 'workspace.panel'))
  const ev = JSON.parse(stream.frames.find((f) => f.event === 'workspace.panel')!.data!) as PanelAction
  assert.equal(ev.conversationId, 'c1')
  assert.equal(ev.op, 'open')
  assert.equal(ev.kind, 'pr')
  assert.equal(ev.target, '42')
  assert.equal(ev.baseRev, 2)
})

test('with the browser off for AIs, an AI cannot open it in the panel; the person can', async (t) => {
  const s = await setup(t)
  const { settings, ...rest } = s.engine.state()
  s.engine.state = () => ({ ...rest, settings: { ...settings, prefs: { ...settings.prefs, enableAgentBrowserAccess: false } } })
  const open = { op: 'open', kind: 'browser' }
  const refused = await s.req('POST', '/api/conversations/c1/panel', open, { authorization: `Bearer ${agentToken(s.token, 'c1', 'a1')}` })
  assert.deepEqual([refused.status, JSON.parse(refused.body)], [403, { error: 'agent_browser_off' }])
  assert.equal((await s.req('POST', '/api/conversations/c1/panel', open)).status, 200)
})

test('MCP server exposes workspace_state and panel tools end-to-end', async (t) => {
  const s = await setup(t)
  s.workspace.setSnapshot('c1', {
    route: 'conversation:c1',
    panelOpen: true,
    rev: 1,
    draftLength: 7,
    tabs: [{ id: 'files', kind: 'files', title: 'Arquivos', active: true }],
    activeTab: { kind: 'files', path: 'src/index.ts', visibleLines: [1, 50] },
  }, 1000)

  const stream = sse(s.port, '/api/events?conversation=c1', s.auth)
  t.after(() => stream.close())

  const child = spawn(process.execPath, [MCP_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      [`${BRAND.envPrefix}_URL`]: `http://127.0.0.1:${s.port}`,
      [`${BRAND.envPrefix}_TOKEN`]: s.token,
      [`${BRAND.envPrefix}_CONVERSATION`]: 'c1',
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

  const list = (await rpc('tools/list')).result as { tools: { name: string }[] }
  const names = new Set(list.tools.map((x) => x.name))
  for (const want of ['workspace_state', 'look_at_page', 'panel_open', 'panel_focus', 'panel_close']) assert.ok(names.has(want), `missing ${want}`)

  const wsRes = (await rpc('tools/call', { name: 'workspace_state', arguments: {} })).result as { content: { text: string }[] }
  const parsed = JSON.parse(wsRes.content[0]!.text) as { conversationId: string; activeTab: { kind: string; path: string }; draftLength: number }
  assert.equal(parsed.conversationId, 'c1')
  assert.equal(parsed.activeTab.kind, 'files')
  assert.equal(parsed.activeTab.path, 'src/index.ts')
  assert.equal(parsed.draftLength, 7)

  await rpc('tools/call', { name: 'panel_open', arguments: { kind: 'notes' } })
  await rpc('tools/call', { name: 'panel_focus', arguments: { kind: 'files' } })
  await rpc('tools/call', { name: 'panel_close', arguments: { kind: 'notes' } })
  await stream.until(() => stream.frames.filter((f) => f.event === 'workspace.panel').length >= 3)
  const ops = stream.frames.filter((f) => f.event === 'workspace.panel').map((f) => (JSON.parse(f.data!) as PanelAction).op)
  assert.deepEqual(ops, ['open', 'focus', 'close'])
})

test('panel actions for an unfocused conversation queue up to 5 and apply on focus while honouring rev', () => {
  const store = createWorkspaceStore()
  const queues = new Map<string, PanelAction[]>()
  let focused = 'c1'
  let stateC2 = P.initial()

  const apply = (a: PanelAction) => {
    const rev = a.baseRev ?? 0
    if (a.op === 'open') stateC2 = P.agentOpen(stateC2, a.kind, rev, a.target ? { url: a.target } : {}).state
    else if (a.op === 'focus') stateC2 = P.agentFocus(stateC2, { id: a.tabId, kind: a.kind }, rev).state
    else stateC2 = P.agentClose(stateC2, { id: a.tabId, kind: a.kind }, rev).state
  }

  store.onPanelAction((action) => {
    if (action.conversationId === focused) apply(action)
    else queues.set(action.conversationId, enqueuePanelAction(queues.get(action.conversationId) ?? [], action))
  })

  // 7 actions sent to unfocused c2 -> only the last 5 are retained.
  const kinds: P.PanelKind[] = ['task', 'files', 'notes', 'changes', 'terminal', 'browser', 'notes']
  kinds.forEach((kind, i) => store.dispatchPanelAction({ conversationId: 'c2', op: 'open', kind, now: i + 1 }))
  assert.equal(queues.get('c2')?.length, 5)
  assert.equal(stateC2.tabs.length, 0, 'nothing applied while c2 is unfocused')

  // User switches to c2 -> queued 5 actions drain in order.
  focused = 'c2'
  for (const a of queues.get('c2') ?? []) apply(a)
  queues.delete('c2')
  assert.equal(stateC2.active, 'notes')
  assert.equal(stateC2.tabs.some((x) => x.kind === 'task'), false, 'dropped oldest action never ran')
  assert.equal(stateC2.tabs.some((x) => x.kind === 'files'), false, 'dropped 2nd oldest action never ran')
  assert.equal(stateC2.tabs.some((x) => x.kind === 'changes'), true)
})

test('new session system prompt includes the one-line workspace tools hint when MCP is attached', async (t) => {
  const s = await setup(t)
  const r = command(s.ctx, { id: 'm-hint', type: 'message.send', payload: { conversationId: 'c1', messageId: 'msg-hint', text: 'oi' } })
  assert.ok('receipt' in r && r.receipt.status === 'accepted')
  const d = s.db.prepare('SELECT id, lane FROM deliveries WHERE conversation_id = ?').get('c1') as { id: string; lane: string }
  s.db.prepare(`UPDATE deliveries SET state = 'starting' WHERE id = ?`).run(d.id)
  const fx = s.db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, 0, 0)`)
    .run(d.lane, JSON.stringify({ deliveryIds: [d.id], provider: 'claude' }))
  const claimed = facts(s.ctx).claimStart(Number(fx.lastInsertRowid))!
  assert.ok(claimed.open.systemPrompt.includes(WORKSPACE_TOOLS_HINT['pt-BR']))
})
