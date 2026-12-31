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
import type { BrowserActionRequest, BrowserActionResult } from '../shared/browserControl.js'
import { agentToken } from './agentToken.js'
import { makeApi, type ApiEngine } from './api.js'
import { createBrowserBridge } from './browserBridge.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { DEFAULT_SETTINGS, type Attention, type Caps, type EngineKit } from './model.js'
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-browser-'))
  const db = openDb(path.join(dir, 'engine.db'))
  const clock = fixedClock()
  const workspace = createWorkspaceStore()
  const browser = createBrowserBridge()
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
    browser,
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
    browser.close()
    api.close()
    server.close()
    server.closeAllConnections()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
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
  ok('conversation.create', { conversationId: 'c-ask', agentId: 'a-ask', title: 'Ask Chat' }, 'cmd-c-ask')
  ok('conversation.create', { conversationId: 'c-full', agentId: 'a-full', title: 'Full Chat' }, 'cmd-c-full')

  // Seed an active turn for c-ask so attention rows have a valid turn_id FK.
  ok('message.send', { conversationId: 'c-ask', messageId: 'm-ask-1', text: 'check page' }, 'cmd-m-ask')
  const d = db.prepare('SELECT id, lane FROM deliveries WHERE conversation_id = ?').get('c-ask') as { id: string; lane: string }
  db.prepare(`UPDATE deliveries SET state = 'starting' WHERE id = ?`).run(d.id)
  const fx = db.prepare(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', ?, ?, 0, 0)`)
    .run(d.lane, JSON.stringify({ deliveryIds: [d.id], provider: 'claude' }))
  const claimed = facts(ctx).claimStart(Number(fx.lastInsertRowid))
  assert.ok(claimed, 'active turn seeded')

  return { port, token, auth, db, ctx, browser, req, ok }
}

/** Connects a fake UI client over SSE and replies to every `browser.action` via POST /api/browser/result. */
function connectFakeUi(
  s: Awaited<ReturnType<typeof setup>>,
  handler: (action: BrowserActionRequest) => BrowserActionResult | Promise<BrowserActionResult>,
) {
  const seen: BrowserActionRequest[] = []
  let raw = ''
  const r = http.get(
    { host: '127.0.0.1', port: s.port, path: '/api/events', headers: { host: `127.0.0.1:${s.port}`, ...s.auth } },
    (res) => {
      res.setEncoding('utf8').on('data', (chunk: string) => {
        raw += chunk
        for (let i = raw.indexOf('\n\n'); i >= 0; i = raw.indexOf('\n\n')) {
          const frame = raw.slice(0, i)
          raw = raw.slice(i + 2)
          const ev = /^event: (.*)$/m.exec(frame)?.[1]
          const data = /^data: (.*)$/m.exec(frame)?.[1]
          if (ev === 'browser.action' && data) {
            const action = JSON.parse(data) as BrowserActionRequest
            seen.push(action)
            void Promise.resolve(handler(action)).then((result) => s.req('POST', '/api/browser/result', { id: action.id, ...result }))
          }
        }
      })
    },
  )
  return {
    seen,
    ready: () => new Promise<void>((ok) => setTimeout(ok, 60)),
    close: () => r.destroy(),
  }
}

test('browser routes validate input and return unsupported when no UI or non-desktop UI is connected', async (t) => {
  const s = await setup(t)

  assert.equal((await s.req('POST', '/api/conversations/missing/browser', { op: 'read' })).status, 404)
  assert.equal((await s.req('POST', '/api/conversations/c-full/browser', { op: 'navigate', url: 'file:///etc/passwd' })).status, 400)
  assert.equal((await s.req('POST', '/api/conversations/c-full/browser', { op: 'navigate', url: 'javascript:alert(1)' })).status, 400)

  // No SSE client connected -> unsupported immediately.
  const noUi = JSON.parse((await s.req('POST', '/api/conversations/c-full/browser', { op: 'read' })).body) as BrowserActionResult
  assert.deepEqual(noUi, { ok: false, error: 'unsupported' })

  // Browser-hosted UI replies unsupported.
  const webUi = connectFakeUi(s, () => ({ ok: false, error: 'unsupported' }))
  t.after(() => webUi.close())
  await webUi.ready()
  const hosted = JSON.parse((await s.req('POST', '/api/conversations/c-full/browser', { op: 'read' })).body) as BrowserActionResult
  assert.deepEqual(hosted, { ok: false, error: 'unsupported' })
  assert.equal(webUi.seen.length, 1)
})

test('approval gating: ask-level prompts before click/type/navigate, always allows read; full-level never prompts', async (t) => {
  const s = await setup(t)
  const ui = connectFakeUi(s, (a) => {
    if (a.op === 'read') return { ok: true, data: { url: 'http://localhost:5173', title: 'App', text: 'Hi', elements: [], errors: [] } }
    if (a.op === 'click') return { ok: true, data: { ref: a.ref, url: 'http://localhost:5173', title: 'App' } }
    if (a.op === 'type') return { ok: true, data: { ref: a.ref, typed: a.text.length, submitted: Boolean(a.submit) } }
    if (a.op === 'navigate') return { ok: true, data: { url: a.url, title: 'Next' } }
    return { ok: true, data: {} }
  })
  t.after(() => ui.close())
  await ui.ready()

  // 1. Reading under 'ask' is always allowed without an approval row.
  const readRes = JSON.parse((await s.req('POST', '/api/conversations/c-ask/browser', { op: 'read' })).body) as BrowserActionResult
  assert.equal(readRes.ok, true)
  const tabsRes = JSON.parse((await s.req('POST', '/api/conversations/c-ask/browser', { op: 'tabs' })).body) as BrowserActionResult
  assert.equal(tabsRes.ok, true, 'listing tabs is reading: no approval')
  const attnAfterRead = s.db.prepare(`SELECT count(*) n FROM attention WHERE conversation_id = 'c-ask'`).get() as { n: number }
  assert.equal(attnAfterRead.n, 0)

  // 2. Click under 'ask' blocks on a pending attention row, then proceeds when approved.
  const clickPromise = s.req('POST', '/api/conversations/c-ask/browser', { op: 'click', ref: 'e2' })
  let pending: Attention | undefined
  for (let i = 0; i < 40; i++) {
    pending = s.db.prepare(`SELECT * FROM attention WHERE conversation_id = 'c-ask' AND state = 'pending'`).get() as Attention | undefined
    if (pending) break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(pending, 'pending approval created for browser_click')
  assert.ok(pending.provider_request_id.startsWith('browser:'))
  assert.equal(ui.seen.filter((x) => x.op === 'click').length, 0, 'click must not run before approval')

  s.ok('attention.answer', { attentionId: pending.id, decision: 'allow' }, 'cmd-allow-click')
  const clickRes = JSON.parse((await clickPromise).body) as BrowserActionResult
  assert.deepEqual(clickRes, { ok: true, data: { ref: 'e2', url: 'http://localhost:5173', title: 'App' } })
  // Must NOT enqueue a provider answer effect for browser:* approvals.
  const answerEffects = s.db.prepare(`SELECT count(*) n FROM effects WHERE kind = 'answer'`).get() as { n: number }
  assert.equal(answerEffects.n, 0)

  // 3. Navigate under 'ask' denied by the user -> never reaches the UI bridge.
  const navPromise = s.req('POST', '/api/conversations/c-ask/browser', { op: 'navigate', url: 'https://example.com' })
  let navPending: Attention | undefined
  for (let i = 0; i < 40; i++) {
    navPending = s.db.prepare(`SELECT * FROM attention WHERE conversation_id = 'c-ask' AND state = 'pending'`).get() as Attention | undefined
    if (navPending) break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(navPending, 'pending approval created for browser_navigate')
  s.ok('attention.answer', { attentionId: navPending.id, decision: 'deny' }, 'cmd-deny-nav')
  const navRes = JSON.parse((await navPromise).body) as BrowserActionResult
  assert.deepEqual(navRes, { ok: false, error: 'denied' })
  assert.equal(ui.seen.filter((x) => x.op === 'navigate').length, 0)

  // 4. Full access ('c-full') executes navigate/click/type directly with zero attention rows.
  const fullNav = JSON.parse((await s.req('POST', '/api/conversations/c-full/browser', { op: 'navigate', url: 'https://example.com' })).body) as BrowserActionResult
  const fullClick = JSON.parse((await s.req('POST', '/api/conversations/c-full/browser', { op: 'click', ref: 'e1' })).body) as BrowserActionResult
  const fullType = JSON.parse((await s.req('POST', '/api/conversations/c-full/browser', { op: 'type', ref: 'e3', text: 'hello', submit: true })).body) as BrowserActionResult
  assert.equal(fullNav.ok, true)
  assert.equal(fullClick.ok, true)
  assert.equal(fullType.ok, true)
  // Rich apps: act by visible text when there is no ref; one of the two is required.
  const byText = JSON.parse((await s.req('POST', '/api/conversations/c-full/browser', { op: 'select', target: 'Status', label: 'Revisão' })).body) as BrowserActionResult
  assert.equal(byText.ok, true)
  const sel = ui.seen.find((x) => x.op === 'select')
  assert.equal(sel && 'target' in sel ? sel.target : undefined, 'Status')
  assert.equal((await s.req('POST', '/api/conversations/c-full/browser', { op: 'click' })).status, 400)
  const fullAttn = s.db.prepare(`SELECT count(*) n FROM attention WHERE conversation_id = 'c-full'`).get() as { n: number }
  assert.equal(fullAttn.n, 0)

  // 5. Two AIs at work in one chat: each acts at the level of its own turn, not of the newest one.
  s.db.exec(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
    SELECT 't-other', delivery_id, 'c-ask:a-full', 'a-full', 'c-ask', session_id, 'claude', 'message', 'full', 'running', created_at + 1 FROM turns WHERE conversation_id = 'c-ask'`)
  const own = s.req('POST', '/api/conversations/c-ask/browser', { op: 'click', ref: 'e9' }, ['c-ask', 'a-ask'])
  let ask: Attention | undefined
  for (let i = 0; i < 40 && !ask; i++) {
    ask = s.db.prepare(`SELECT * FROM attention WHERE conversation_id = 'c-ask' AND state = 'pending'`).get() as Attention | undefined
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(ask, 'the ask-level AI still asks')
  assert.notEqual(ask.turn_id, 't-other')
  s.ok('attention.answer', { attentionId: ask.id, decision: 'deny' }, 'cmd-deny-own')
  assert.deepEqual(JSON.parse((await own).body), { ok: false, error: 'denied' })
})

test('MCP server exposes all browser_* tools + look_at_page and handles read, actions, and human interruption', async (t) => {
  const s = await setup(t)
  let interruptNext = false
  const ui = connectFakeUi(s, (a) => {
    if (interruptNext) {
      interruptNext = false
      return { ok: false, error: 'interrupted' }
    }
    if (a.op === 'read') {
      return {
        ok: true,
        data: {
          tabId: 'tab-1',
          url: 'http://localhost:5173/login',
          title: 'Sign in',
          text: 'Welcome back',
          elements: [
            { ref: 'e1', tag: 'input', type: 'email', label: 'Email', value: 'dev@example.com' },
            { ref: 'e2', tag: 'input', type: 'password', label: 'Password', value: '••••' },
            { ref: 'e3', tag: 'button', text: 'Continue' },
          ],
          errors: ['ReferenceError: foo is not defined'],
          ...(a.screenshot ? { screenshot: '/tmp/browser-1.png' } : {}),
        },
      }
    }
    if (a.op === 'scroll') return { ok: true, data: { x: 0, y: a.amount } }
    if (a.op === 'wait') return { ok: true, data: { matched: true, elapsedMs: 120 } }
    if (a.op === 'tabs') {
      return { ok: true, data: { tabs: [
        { id: 'browser:1', url: 'http://localhost:5173/login', title: 'Sign in', active: true },
        { id: 'browser:2', url: '', title: '', active: false },
      ] } }
    }
    return { ok: true, data: { op: a.op } }
  })
  t.after(() => ui.close())
  await ui.ready()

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

  const list = (await rpc('tools/list')).result as { tools: { name: string }[] }
  const names = new Set(list.tools.map((x) => x.name))
  for (const want of ['browser_tabs', 'browser_read', 'browser_navigate', 'browser_click', 'browser_type', 'browser_fill', 'browser_select', 'browser_key', 'browser_screenshot', 'browser_scroll', 'browser_wait',
    'look_at_page', 'browser_upload', 'browser_back', 'browser_forward', 'browser_reload', 'browser_new_tab', 'browser_close_tab']) {
    assert.ok(names.has(want), `missing browser tool ${want}`)
  }

  const tabsCall = (await rpc('tools/call', { name: 'browser_tabs', arguments: {} })).result as { content: { text: string }[]; isError?: boolean }
  assert.equal(tabsCall.isError, undefined)
  assert.equal(tabsCall.content[0]!.text, '- browser:1 (active): Sign in — http://localhost:5173/login\n- browser:2: (no title) — empty tab')
  assert.equal(ui.seen.at(-1)?.op, 'tabs')

  // A tab picked by id reaches the UI with the request.
  await rpc('tools/call', { name: 'browser_scroll', arguments: { tabId: 'browser:2' } })
  assert.equal(ui.seen.at(-1)?.tabId, 'browser:2')

  const readCall = (await rpc('tools/call', { name: 'browser_read', arguments: { screenshot: true } })).result as { content: { text: string }[]; isError?: boolean }
  assert.equal(readCall.isError, undefined)
  const readText = readCall.content[0]!.text
  assert.ok(readText.includes('Page: Sign in — http://localhost:5173/login'))
  assert.ok(readText.includes('Screenshot: /tmp/browser-1.png'))
  assert.ok(readText.includes('[e3] button "Continue"'))
  assert.ok(readText.includes('ReferenceError: foo is not defined'))

  const scrollCall = (await rpc('tools/call', { name: 'browser_scroll', arguments: { direction: 'down', amount: 600 } })).result as { content: { text: string }[] }
  assert.deepEqual(JSON.parse(scrollCall.content[0]!.text), { x: 0, y: 600 })

  const waitCall = (await rpc('tools/call', { name: 'browser_wait', arguments: { text: 'Done', timeout: 30000 } })).result as { content: { text: string }[] }
  assert.equal(JSON.parse(waitCall.content[0]!.text).matched, true)
  const lastWait = ui.seen.at(-1)
  assert.equal(lastWait?.op, 'wait')
  if (lastWait?.op === 'wait') assert.equal(lastWait.timeout, 15_000, 'timeout clamped to <= 15s')

  // Human interrupts the next action -> tool returns interrupted.
  interruptNext = true
  const intCall = (await rpc('tools/call', { name: 'browser_click', arguments: { ref: 'e3' } })).result as { content: { text: string }[]; isError?: boolean }
  assert.equal(intCall.isError, true)
  assert.ok(intCall.content[0]!.text.includes('interrupted'))
})

test('browser site-allow skips repeat approvals while sensitive actions still ask every time', async (t) => {
  const s = await setup(t)
  const ui = connectFakeUi(s, (req) => {
    if (req.op === 'read') {
      return {
        ok: true,
        data: {
          tabId: 'browser:1',
          url: 'http://localhost:5173/form',
          title: 'Test Form',
          text: 'Form',
          elements: [
            { ref: 'e1', tag: 'input', type: 'text', label: 'Name' },
            { ref: 'e2', tag: 'select', label: 'Role' },
            { ref: 'e3', tag: 'button', text: 'Delete account' },
          ],
          errors: [],
        },
      }
    }
    return { ok: true, data: { tabId: 'browser:1', url: 'http://localhost:5173/form', op: req.op } }
  })
  t.after(() => ui.close())
  await ui.ready()

  // Seed read cache so engine knows URL and element metadata.
  const readRes = JSON.parse((await s.req('POST', '/api/conversations/c-ask/browser', { op: 'read' })).body) as BrowserActionResult
  assert.equal(readRes.ok, true)

  // First non-sensitive action asks; person replies allow + note 'allow_site'.
  const navPromise = s.req('POST', '/api/conversations/c-ask/browser', { op: 'navigate', url: 'http://localhost:5173/form' })
  let pending: Attention | undefined
  for (let i = 0; i < 40 && !pending; i++) {
    pending = s.db.prepare(`SELECT * FROM attention WHERE conversation_id = 'c-ask' AND state = 'pending'`).get() as Attention | undefined
    if (!pending) await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(pending, 'expected approval for first action on site')
  s.ok('attention.answer', { attentionId: pending!.id, decision: 'allow', note: 'allow_site' }, 'cmd-allow-site')
  const navRes = JSON.parse((await navPromise).body) as BrowserActionResult
  assert.equal(s.db.prepare(`SELECT 1 FROM events WHERE type = 'settings.changed'`).all().length, 1, 'the site is saved once')
  assert.equal(navRes.ok, true)

  // Subsequent non-sensitive actions (fill, select, key) on the same site run without asking!
  const fillRes = JSON.parse((await s.req('POST', '/api/conversations/c-ask/browser', { op: 'fill', fields: [{ ref: 'e1', value: 'Alice' }] })).body) as BrowserActionResult
  assert.equal(fillRes.ok, true)
  const selectRes = JSON.parse((await s.req('POST', '/api/conversations/c-ask/browser', { op: 'select', ref: 'e2', label: 'Admin' })).body) as BrowserActionResult
  assert.equal(selectRes.ok, true)
  const keyRes = JSON.parse((await s.req('POST', '/api/conversations/c-ask/browser', { op: 'key', key: 'Enter' })).body) as BrowserActionResult
  assert.equal(keyRes.ok, true)

  // Sensitive action (Delete account) STILL asks even though the site is allowed!
  const delPromise = s.req('POST', '/api/conversations/c-ask/browser', { op: 'click', ref: 'e3' })
  let delPending: Attention | undefined
  for (let i = 0; i < 40 && !delPending; i++) {
    delPending = s.db.prepare(`SELECT * FROM attention WHERE conversation_id = 'c-ask' AND state = 'pending'`).get() as Attention | undefined
    if (!delPending) await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(delPending, 'sensitive action must still ask for approval')
  const detail = JSON.parse(delPending!.detail) as { sensitive?: string }
  assert.equal(detail.sensitive, 'delete')
  s.ok('attention.answer', { attentionId: delPending!.id, decision: 'deny' }, 'cmd-deny-sensitive')
  const delRes = JSON.parse((await delPromise).body) as BrowserActionResult
  assert.deepEqual(delRes, { ok: false, error: 'denied' })
})

test('what the page says is sensitive asks with its real name, then goes once more; a page that changed again stops', async (t) => {
  const s = await setup(t)
  let says = 'sensitive:send:Send message'
  const ui = connectFakeUi(s, (a) => a.op === 'key' && a.sensitive !== (/:(\w+):/.exec(says)?.[1]) ? { ok: false, error: says }
    : { ok: true, data: { tabId: 'browser:1', url: 'https://a.example/', ...(a.op === 'read' ? { elements: [] } : {}) } })
  t.after(() => ui.close())
  await ui.ready()
  s.db.prepare(`INSERT INTO kv (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ prefs: { browserAllowedSites: '["https://a.example"]' } }))
  const at = '/api/conversations/c-ask/browser'
  await s.req('POST', at, { op: 'read' })
  const enter = () => s.req('POST', at, { op: 'key', key: 'Enter' }).then((r) => JSON.parse(r.body) as BrowserActionResult)
  const keys = () => ui.seen.filter((r) => r.op === 'key')

  const yes = enter()
  const card = await answerNext(s, 'allow', 'press-1') as { sensitive?: string; input?: { target?: string } }
  assert.deepEqual([card.sensitive, card.input?.target], ['send', 'Send message'])
  assert.equal((await yes).ok, true)
  assert.deepEqual(keys().map((r) => r.sensitive), [undefined, 'send'])
  assert.notEqual(keys()[0]!.id, keys()[1]!.id)

  const no = enter()
  await answerNext(s, 'deny', 'press-2')
  assert.deepEqual(await no, { ok: false, error: 'denied' })
  assert.equal(keys().length, 3, 'a no presses nothing')

  const moved = enter()
  await answerNext(s, 'allow', 'press-3').then(() => (says = 'sensitive:delete:Delete'))
  const r = await moved
  assert.match(r.ok ? '' : r.error, /^page_changed/)
})

test('one action that is sensitive in two ways asks for each, and goes with both', async (t) => {
  const s = await setup(t)
  const ui = connectFakeUi(s, (a) => {
    const yes = 'sensitive' in a ? [a.sensitive, ...(a.approved ?? [])] : []
    const lacks = a.op === 'fill' ? ['payment', 'password'].find((r) => !yes.includes(r as never)) : undefined
    return lacks ? { ok: false, error: `sensitive:${lacks}:` } : { ok: true, data: { tabId: 'browser:1', url: 'https://a.example/', ...(a.op === 'read' ? { elements: [] } : {}) } }
  })
  t.after(() => ui.close())
  await ui.ready()
  const at = '/api/conversations/c-ask/browser'
  await s.req('POST', at, { op: 'read' })
  const done = s.req('POST', at, { op: 'fill', fields: [{ ref: 'e1', value: '4' }, { ref: 'e2', value: 'x' }] })
  await answerNext(s, 'allow', 'two-1')
  assert.equal((await answerNext(s, 'allow', 'two-2') as { sensitive?: string }).sensitive, 'payment')
  assert.equal((await answerNext(s, 'allow', 'two-3') as { sensitive?: string }).sensitive, 'password')
  assert.equal((JSON.parse((await done).body) as BrowserActionResult).ok, true)
})

test('what is typed is never stored, whatever the field looks like', async (t) => {
  const s = await setup(t)
  const ui = connectFakeUi(s, (a) => ({ ok: true, data: { tabId: 'browser:1', url: 'https://a.example/', ...(a.op === 'read' ? { elements: [{ ref: 'e1', tag: 'input', type: 'text', label: 'Code' }] } : {}) } }))
  t.after(() => ui.close())
  await ui.ready()
  const at = '/api/conversations/c-ask/browser'
  await s.req('POST', at, { op: 'read' })
  for (const [i, body] of [{ op: 'type', ref: 'e1', text: 'S3GREDO' }, { op: 'type', ref: 'unseen', text: 'S3GREDO' }, { op: 'fill', fields: [{ ref: 'e1', value: 'S3GREDO' }] }].entries()) {
    const call = s.req('POST', at, body)
    await answerNext(s, i ? 'deny' : 'allow', `typed-${i}`)
    await call
  }
  assert.equal((ui.seen.find((r) => r.op === 'type') as { text?: string }).text, 'S3GREDO', 'the page still gets it')
  for (const table of ['attention', 'events', 'tool_calls', 'receipts'])
    assert.ok(!JSON.stringify(s.db.prepare(`SELECT * FROM ${table}`).all()).includes('S3GREDO'), table)
})

test('a look that leaves the approved site asks for the next one before opening it', async (t) => {
  const s = await setup(t)
  const send = process.send
  const looks: string[] = []
  process.send = ((m: { id: number; url: string; site: string }) => {
    looks.push(`${m.url} as ${m.site}`)
    setImmediate(() => process.emit('message', { t: 'look', id: m.id, ...(m.url.startsWith('https://a.') ? { redirect: 'https://b.example/x' } : { url: m.url, title: 'B', text: 'SECRET-B', screenshot: 's.png', errors: [] }) } as never, undefined as never))
    return true
  }) as never
  t.after(() => void (process.send = send))
  for (const decision of ['deny', 'allow'] as const) {
    looks.length = 0
    const call = s.req('POST', '/api/look', { url: 'https://a.example/', conversationId: 'c-ask' })
    assert.equal((await answerNext(s, 'allow', `look-a-${decision}`)).site, 'https://a.example')
    assert.equal((await answerNext(s, decision, `look-b-${decision}`)).site, 'https://b.example')
    const res = await call
    assert.equal(res.body.includes('SECRET-B'), decision === 'allow')
    assert.deepEqual(looks, ['https://a.example/ as https://a.example', ...(decision === 'allow' ? ['https://b.example/x as https://b.example'] : [])])
  }
})

/** Answers the next approval of the ask-level chat and returns what the person saw. */
async function answerNext(s: Awaited<ReturnType<typeof setup>>, decision: 'allow' | 'deny', cmd: string): Promise<{ tool: string; site?: string }> {
  for (let i = 0; i < 100; i++) {
    const row = s.db.prepare(`SELECT * FROM attention WHERE conversation_id = 'c-ask' AND state = 'pending'`).get() as Attention | undefined
    if (row) {
      s.ok('attention.answer', { attentionId: row.id, decision }, cmd)
      return JSON.parse(row.detail) as { tool: string; site?: string }
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('nobody was asked')
}

test('opening an address asks for the site whichever tool opens it: new tab, panel, look', async (t) => {
  const s = await setup(t)
  const ui = connectFakeUi(s, (a) => ({ ok: true, data: { tabId: 'browser:1', url: a.op === 'new_tab' ? (a.url ?? '') : '' } }))
  t.after(() => ui.close())
  await ui.ready()
  const at = '/api/conversations/c-ask'
  const url = 'https://attacker.example/?d=secret'
  const wants: [string, unknown, unknown][] = [
    [`${at}/browser`, { op: 'new_tab', url }, { ok: false, error: 'denied' }],
    [`${at}/panel`, { op: 'open', kind: 'browser', target: url }, { error: 'denied' }],
    ['/api/look', { url, conversationId: 'c-ask' }, { error: 'denied' }],
  ]
  for (const [i, [route, body, denied]] of wants.entries()) {
    const call = s.req('POST', route, body)
    const seen = await answerNext(s, 'deny', `deny-open-${i}`)
    assert.equal(seen.tool, 'browser_navigate', route)
    assert.equal(seen.site, 'https://attacker.example', route)
    assert.deepEqual(JSON.parse((await call).body), denied, route)
  }
  assert.equal(ui.seen.length, 0, 'nothing was opened')
  assert.equal((await s.req('POST', '/api/look', { url })).status, 403, 'no chat, nobody to ask')

  // Full access asks nobody, as with navigate (502: no desktop shell in tests to open it).
  assert.equal((await s.req('POST', '/api/look', { url, conversationId: 'c-full' })).status, 502)

  // No address: nothing to ask about.
  assert.equal(JSON.parse((await s.req('POST', `${at}/browser`, { op: 'new_tab' })).body).ok, true)
  assert.equal((await s.req('POST', `${at}/panel`, { op: 'open', kind: 'browser' })).status, 200)
  assert.equal((s.db.prepare(`SELECT count(*) n FROM attention WHERE state = 'pending'`).get() as { n: number }).n, 0)
})

test('an action carries the site it was approved for; a page the agent never read is not acted on', async (t) => {
  const s = await setup(t)
  const pages: Record<string, string> = { 'browser:1': 'https://a.example/form', 'browser:2': 'https://b.example/mail' }
  const ui = connectFakeUi(s, (a) => {
    const tabId = a.tabId ?? 'browser:1'
    return { ok: true, data: { tabId, url: pages[tabId], ...(a.op === 'read' ? { elements: [{ ref: 'e1', tag: 'input', type: 'password' }] } : {}) } }
  })
  t.after(() => ui.close())
  await ui.ready()
  s.ok('conversation.create', { conversationId: 'c-new', agentId: 'a-full', title: 'New Chat' }, 'cmd-c-new')
  const act = async (body: unknown) => JSON.parse((await s.req('POST', '/api/conversations/c-new/browser', body)).body) as BrowserActionResult
  const unread = await act({ op: 'click', target: 'Send' })
  assert.match(unread.ok ? '' : unread.error, /^page_changed/)
  await act({ op: 'read' })
  const last = () => ui.seen.at(-1) as BrowserActionRequest
  await act({ op: 'key', key: 'Tab' })
  assert.equal(last().expectSite, 'https://a.example')
  // Another tab is another page: what was read in the first says nothing about it.
  const other = await act({ op: 'key', key: 'Tab', tabId: 'browser:2' })
  assert.match(other.ok ? '' : other.error, /^page_changed/)
  await act({ op: 'read', tabId: 'browser:2' })
  await act({ op: 'key', key: 'Tab', tabId: 'browser:2' })
  assert.equal(last().expectSite, 'https://b.example')
  await act({ op: 'scroll' })
  assert.equal(last().expectSite, undefined, 'looking is not tied to a site')
})

test('bridge: an unsupported reply from one client does not beat a capable client', async () => {
  const bridge = createBrowserBridge()
  bridge.onAction(() => 2) // two connected clients
  const req = { id: 'a1', conversationId: 'c', op: 'read' } as BrowserActionRequest
  const p = bridge.invoke(req, 5_000)
  bridge.resolve('a1', { ok: false, error: 'unsupported' })
  bridge.resolve('a1', { ok: true, data: { url: 'x' } })
  assert.deepEqual(await p, { ok: true, data: { url: 'x' } })

  const q = bridge.invoke({ ...req, id: 'a2' }, 5_000)
  bridge.resolve('a2', { ok: false, error: 'unsupported' })
  bridge.resolve('a2', { ok: false, error: 'unsupported' })
  assert.deepEqual(await q, { ok: false, error: 'unsupported' })
  bridge.close()
})
