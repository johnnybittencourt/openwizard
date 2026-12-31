import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { type ApiEngine, makeApi } from './api.js'
import { fixedClock } from './clock.js'
import { appendEvent, openDb, trimDeltas, tx } from './db.js'
import { buildSessionCookie, createPairingCode, redeemPairingCode, sha256Hex } from './devices.js'
import { DEFAULT_SETTINGS, MAX } from './model.js'
import { startServer } from './server.js'
import { command, conversationSnapshot, state, type StoreCtx, usageReport } from './store.js'

type Res = { status: number; headers: http.IncomingHttpHeaders; body: string }

async function setup(t: test.TestContext, opts: Parameters<typeof makeApi>[1] = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-api-'))
  const db = openDb(path.join(dir, 'engine.db'))
  let closing = false
  const ctx: StoreCtx = { db, clock: fixedClock(), env: {}, chatsDir: path.join(dir, 'chats'), settings: () => DEFAULT_SETTINGS,
    caps: () => undefined, bin: () => undefined, closing: () => closing }
  const engine: ApiEngine = { db, command: (c, auth) => command(ctx, c, auth), state: () => state(ctx),
    snapshot: (id, before) => conversationSnapshot(ctx, id, before), usage: (q) => usageReport(ctx, q) }
  const api = makeApi(engine, opts)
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
  // agent: false: a kept connection the server drops after 5 s idle is reused too late when a slow disk or Git holds this process.
  const req = (method: string, p: string, o: { headers?: http.OutgoingHttpHeaders; body?: string | Buffer } = {}): Promise<Res> =>
    new Promise((resolve, reject) => {
      http.request({ agent: false, host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, ...auth, ...o.headers } }, (res) => {
        let body = ''
        res.setEncoding('utf8').on('data', (c: string) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      }).on('error', reject).end(o.body)
    })
  let n = 0
  const post = (cmd: unknown, headers: http.OutgoingHttpHeaders = {}) =>
    req('POST', '/api/commands', { headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(cmd) })
  const cmd = async (type: string, payload: unknown, id = `k${++n}`) => JSON.parse((await post({ id, type, payload })).body)
  return { port, db, ctx, api, engine, req, post, cmd, token, auth, setClosing: (v: boolean) => void (closing = v) }
}

/** Opens an SSE stream and collects frames; `until` resolves once a predicate over the frames holds. */
function sse(port: number, p: string, headers: http.OutgoingHttpHeaders = {}) {
  const frames: { id?: string; event?: string; data?: string }[] = []
  let raw = ''
  let waiters: (() => void)[] = []
  let ended = false
  let onReady!: () => void
  const ready = new Promise<void>((r) => (onReady = r))
  const r = http.get({ agent: false, host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    onReady()
    res.setEncoding('utf8').on('data', (c: string) => {
      raw += c
      let i: number
      while ((i = raw.indexOf('\n\n')) >= 0) {
        const f: (typeof frames)[number] = {}
        for (const line of raw.slice(0, i).split('\n')) {
          const m = /^(id|event|data): (.*)$/.exec(line)
          if (m) f[m[1] as 'id'] = m[2]
        }
        raw = raw.slice(i + 2)
        if (f.data) frames.push(f)
      }
      for (const w of waiters) w()
    })
    res.on('end', () => ((ended = true), waiters.forEach((w) => w())))
  })
  const until = (ok: () => boolean, ms = 15_000) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout; frames: ${JSON.stringify(frames)}`)), ms)
    const w = () => ok() && (clearTimeout(timer), (waiters = waiters.filter((x) => x !== w)), resolve())
    waiters.push(w)
    w()
  })
  return { frames, ready, until, ended: () => ended, close: () => r.destroy() }
}

test('token: every /api request needs it (Bearer, constant-time); the static UI does not; it never lands in events', async (t) => {
  const s = await setup(t)
  const wrongSameLength = s.token.slice(0, -1) + (s.token.endsWith('A') ? 'B' : 'A')
  for (const authorization of ['', 'Bearer', `Bearer ${wrongSameLength}`, `Bearer ${s.token}x`, `Bearer ${s.token.slice(1)}`, s.token, `Basic ${s.token}`, `Bearer  ${s.token}`]) {
    for (const p of ['/api/state', '/api/events', '/api/health', '/api/usage', '/api/conversations/c1', '/api/nope']) {
      const r = await s.req('GET', p, { headers: { authorization } })
      assert.equal(r.status, 401, `${p} with "${authorization.slice(0, 12)}…"`)
      assert.deepEqual(JSON.parse(r.body), { error: 'unauthorized' })
      assert.equal(r.headers['www-authenticate'], 'Bearer')
    }
    const cmd = { id: 'nope', type: 'agent.create', payload: { agentId: 'a9', name: 'X', provider: 'claude' } }
    assert.equal((await s.post(cmd, { authorization })).status, 401, 'commands too')
  }
  assert.equal((s.db.prepare(`SELECT count(*) n FROM events WHERE type = 'agent.changed'`).get() as { n: number }).n, 0, 'a refused command did nothing')
  const page = await s.req('GET', '/', { headers: { authorization: '' } })
  assert.deepEqual([page.status, /shell/.test(page.body)], [200, true], 'the page itself loads without the token')
  assert.equal((await s.req('GET', '/api/state')).status, 200, 'right token')
  assert.equal((await s.req('GET', '/api/state', { headers: { origin: 'http://evil.com' } })).status, 403, 'the Origin guard still runs')
  const live = sse(s.port, '/api/events', s.auth)
  await live.ready
  await s.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  await live.until(() => live.frames.length > 0)
  live.close()
  const all = JSON.stringify(s.db.prepare('SELECT * FROM events').all()) + JSON.stringify(live.frames)
  assert.ok(!all.includes(s.token), 'the token is in no event')
})

test('guards and command status codes', async (t) => {
  const s = await setup(t)
  const agent = { id: 'k0', type: 'agent.create', payload: { agentId: 'a1', name: 'Ana', provider: 'claude' } }
  // The dev proxy rewrites Origin to the engine's own origin: that passes.
  const ok = await s.post(agent, { origin: `http://127.0.0.1:${s.port}`, 'sec-fetch-site': 'same-origin' })
  assert.equal(ok.status, 200)
  assert.deepEqual(JSON.parse(ok.body).replayed, false)
  const replay = await s.post(agent)
  assert.equal(replay.status, 200, 'no Origin (curl, the desktop) is fine')
  assert.equal(JSON.parse(replay.body).replayed, true)
  assert.equal((await s.post(agent, { origin: 'http://evil.com' })).status, 403)
  assert.equal((await s.post(agent, { origin: `http://localhost:${s.port}` })).status, 403, 'another origin, even local')
  assert.equal((await s.post(agent, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await s.req('GET', '/api/state', { headers: { origin: 'http://evil.com' } })).status, 403)
  assert.equal((await s.post({ ...agent, payload: { ...agent.payload, name: 'Bia' } })).status, 409)
  assert.equal((await s.post({ id: 'b', type: 'nope', payload: {} })).status, 400)
  assert.equal((await s.req('POST', '/api/commands', { headers: { 'content-type': 'application/json' }, body: '{oops' })).status, 400)
  assert.equal((await s.req('POST', '/api/commands', { headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415)
  const big = await s.req('POST', '/api/commands', { headers: { 'content-type': 'application/json' }, body: Buffer.alloc(1_048_577, 32) })
  assert.equal(big.status, 413)
  assert.equal((await s.req('GET', '/api/commands')).status, 405)
  const refused = await s.cmd('turn.rewind', { turnId: 't1' })
  assert.deepEqual([refused.receipt.status, refused.receipt.error.code], ['rejected', 'rewind_unsupported'])
  s.setClosing(true)
  const closing = await s.post({ id: 'late', type: 'turn.stop', payload: { turnId: 't' } })
  assert.deepEqual([closing.status, JSON.parse(closing.body)], [503, { error: 'closing' }])
})

test('reads: state, conversation snapshot, usage', async (t) => {
  const s = await setup(t)
  await s.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  await s.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  for (let i = 1; i <= 3; i++) await s.cmd('message.send', { conversationId: 'c1', messageId: `m${i}`, text: `oi ${i}` })
  const st = JSON.parse((await s.req('GET', '/api/state')).body)
  assert.deepEqual([st.agents[0].model, st.conversations[0].queued, st.engine.version.length > 0], ['sonnet', 3, true])
  const snap = JSON.parse((await s.req('GET', '/api/conversations/c1')).body)
  assert.deepEqual(snap.messages.map((m: { text: string }) => m.text), ['oi 1', 'oi 2', 'oi 3'])
  assert.equal(snap.seq, st.seq)
  const older = JSON.parse((await s.req('GET', `/api/conversations/c1?before=${snap.messages[2].n}`)).body)
  assert.equal(older.messages.length, 2)
  assert.equal((await s.req('GET', '/api/conversations/nope')).status, 404)
  assert.equal((await s.req('GET', '/api/conversations/c1?before=x')).status, 400)
  assert.equal((await s.req('GET', '/api/conversations/%E0%A4%A')).status, 400)
  const u = await s.req('GET', '/api/usage?days=7&tzOffsetMin=-180')
  assert.deepEqual(JSON.parse(u.body).calls, { agent: 0, continue: 0, retry: 0, fallback: 0, compact: 0, platform: 0 })
  assert.equal((await s.req('GET', '/api/usage?tzOffsetMin=9999')).status, 400)
  assert.equal((await s.req('HEAD', '/api/state')).body, '')
})

test('events: replay after Last-Event-ID, conversation filter, live after commit, close', async (t) => {
  const s = await setup(t)
  await s.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  await s.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  await s.cmd('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'um' })
  await s.cmd('message.send', { conversationId: 'c2', messageId: 'm2', text: 'dois' })
  const all = s.db.prepare('SELECT seq, stream FROM events ORDER BY seq').all() as { seq: number; stream: string }[]
  const from = all[1]!.seq
  const want = all.filter((e) => e.seq > from && (e.stream === 'conv:c1' || e.stream === 'engine')).map((e) => String(e.seq))
  const a = sse(s.port, '/api/events?conversation=c1', { ...s.auth, 'last-event-id': String(from) })
  await a.until(() => a.frames.length >= want.length)
  assert.deepEqual(a.frames.map((f) => f.id), want, 'exactly seq > Last-Event-ID, in order, own streams only')
  const first = JSON.parse(a.frames[0]!.data!)
  assert.deepEqual([first.seq, typeof first.type, typeof first.at], [Number(want[0]), 'string', 'number'])
  assert.equal(a.frames[0]!.event, first.type)

  const live = sse(s.port, '/api/events', s.auth) // no cursor: from now on, every stream
  await live.ready
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm3', text: 'três' })
  await s.cmd('message.send', { conversationId: 'c2', messageId: 'm4', text: 'quatro' })
  await live.until(() => live.frames.some((f) => f.data!.includes('quatro')))
  await a.until(() => a.frames.some((f) => f.data!.includes('três')))
  assert.ok(!a.frames.some((f) => f.data!.includes('quatro')), 'c2 never reaches a c1 stream')
  assert.ok(live.frames.every((f) => Number(f.id) > all.at(-1)!.seq), 'no history without a cursor')
  const after = sse(s.port, `/api/events?after=${all.at(-1)!.seq}`, s.auth)
  await after.until(() => after.frames.some((f) => f.data!.includes('quatro')))
  s.api.close()
  await a.until(a.ended)
  await live.until(live.ended)
})

test('events: a client too far behind gets a reset', async (t) => {
  const s = await setup(t)
  tx(s.db, () => {
    for (let i = 0; i < 10_002; i++) appendEvent(s.db, s.ctx.clock, { stream: i < 5 ? 'engine' : 'conv:c9', type: i % 2 ? 'engine.closing' : 'message.delta', data: {} })
  })
  await trimDeltas(s.db, MAX.sseBacklog, () => true)
  assert.equal(s.db.prepare('SELECT min(seq) n FROM events').get()!.n, 2, 'only a chunk nobody can ask for is gone')
  const near = sse(s.port, '/api/events?after=2&conversation=c0', s.auth) // the oldest cursor still served misses nothing
  await near.until(() => near.frames.length >= 3)
  assert.deepEqual(near.frames.map((f) => f.id), ['3', '4', '5'])
  near.close()
  const r = sse(s.port, '/api/events?after=0', s.auth)
  await r.until(() => r.frames.length > 0)
  assert.deepEqual([r.frames[0]!.event, JSON.parse(r.frames[0]!.data!)], ['reset', { seq: 10_002 }])
  const ahead = sse(s.port, '/api/events?after=99999', s.auth) // a cursor from another database
  await ahead.until(() => ahead.frames.length > 0)
  assert.equal(ahead.frames[0]!.event, 'reset')
  r.close()
  ahead.close()
})

test('teams: cookie-authenticated message.send stores author_device_id and view exposes author name/role; Bearer send has none', async (t) => {
  const s = await setup(t)
  await s.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  await s.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1', cwd: os.tmpdir() })

  // Bearer send (desktop owner) leaves author_device_id null and exposes no authorDevice.
  const bearerRes = await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-bearer', text: 'do computador' })
  assert.equal(bearerRes.receipt.status, 'accepted')

  const pairDevice = async (role: 'owner', deviceName: string) => {
    const pairRes = await s.req('POST', '/api/devices/pairing', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    })
    assert.equal(pairRes.status, 200)
    const { url } = JSON.parse(pairRes.body) as { url: string }
    const code = url.split('#')[1] ?? ''
    assert.ok(code.length > 0)
    const redeemRes = await s.req('POST', '/api/pair/redeem', {
      headers: { authorization: '', 'content-type': 'application/json', 'x-openwizard': '1' },
      body: JSON.stringify({ code, deviceName }),
    })
    assert.equal(redeemRes.status, 200)
    const { deviceId } = JSON.parse(redeemRes.body) as { deviceId: string; role: string }
    const rawCookie = Array.isArray(redeemRes.headers['set-cookie']) ? redeemRes.headers['set-cookie'][0] : redeemRes.headers['set-cookie']
    const cookie = String(rawCookie ?? '').split(';')[0] ?? ''
    assert.match(cookie, /^ow_session=/)
    return { deviceId, cookie }
  }

  // Someone else writes as a guest of the chat's project (people are invited per project; there is no whole-app member).
  await s.cmd('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  const share = JSON.parse((await s.req('POST', '/api/shares', { headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'project', targetId: 'p1', scopes: ['view', 'chat', 'run'] }) })).body) as { id: string }
  const inv = JSON.parse((await s.req('POST', `/api/shares/${share.id}/invite`, { headers: { 'content-type': 'application/json' }, body: '{}' })).body) as { url: string }
  const joinRes = await s.req('POST', '/api/share/join', { headers: { authorization: '', 'content-type': 'application/json', 'x-openwizard': '1' },
    body: JSON.stringify({ code: inv.url.split('#')[1], name: 'Maria', deviceName: 'Chrome' }) })
  assert.equal(joinRes.status, 200, joinRes.body)
  const member = { deviceId: (JSON.parse(joinRes.body) as { deviceId: string }).deviceId,
    cookie: String([joinRes.headers['set-cookie']].flat()[0] ?? '').split(';')[0] ?? '' }
  const owner = await pairDevice('owner', 'João · Safari')
  const byGuest = await s.post({ id: 'k-folder', type: 'project.create', payload: { projectId: 'p9', folder: import.meta.dirname } },
    { authorization: '', cookie: member.cookie, 'x-openwizard': '1' })
  assert.match(byGuest.body, /guest_forbidden/)
  const open = async (folder: string) => (await s.cmd('project.create', { projectId: 'p-open', folder })).receipt
  assert.equal((await open(os.homedir())).error.code, 'folder_home')
  assert.equal((await open(import.meta.dirname)).status, 'accepted')
  const move = async (folder: string) => (await s.cmd('project.update', { projectId: 'p-open', folder })).receipt
  assert.equal((await move(os.homedir())).error.code, 'folder_home', 'a new folder passes the same checks')
  assert.equal((await move(path.dirname(import.meta.dirname))).result.folder, path.dirname(import.meta.dirname))
  assert.equal((await move(import.meta.dirname)).status, 'accepted')
  assert.equal((s.db.prepare(`SELECT name FROM projects WHERE id = 'p-open'`).get() as { name: string }).name, path.basename(import.meta.dirname))

  const memberSend = await s.post(
    { id: 'k-member', type: 'message.send', payload: { conversationId: 'c1', messageId: 'm-member', text: 'oi do time' } },
    { authorization: '', cookie: member.cookie, 'x-openwizard': '1' },
  )
  assert.equal(memberSend.status, 200)
  assert.equal(JSON.parse(memberSend.body).receipt.status, 'accepted')

  const ownerSend = await s.post(
    { id: 'k-owner', type: 'message.send', payload: { conversationId: 'c1', messageId: 'm-owner', text: 'oi do celular' } },
    { authorization: '', cookie: owner.cookie, 'x-openwizard': '1' },
  )
  assert.equal(ownerSend.status, 200)
  assert.equal(JSON.parse(ownerSend.body).receipt.status, 'accepted')

  const dbRows = s.db
    .prepare('SELECT id, author_device_id FROM messages WHERE conversation_id = ? ORDER BY n')
    .all('c1') as { id: string; author_device_id: string | null }[]
  assert.deepEqual(
    dbRows.map((row) => ({ ...row })),
    [
      { id: 'm-bearer', author_device_id: null },
      { id: 'm-member', author_device_id: member.deviceId },
      { id: 'm-owner', author_device_id: owner.deviceId },
    ],
  )

  const snapRes = await s.req('GET', '/api/conversations/c1')
  assert.equal(snapRes.status, 200)
  const snap = JSON.parse(snapRes.body) as {
    messages: Array<{ id: string; authorDevice?: { id: string; name: string; role: string } }>
  }
  const byId = new Map(snap.messages.map((m) => [m.id, m]))
  assert.equal('authorDevice' in byId.get('m-bearer')!, false)
  assert.deepEqual(byId.get('m-member')!.authorDevice, { id: member.deviceId, name: 'Maria · Chrome', role: 'member' })
  assert.deepEqual(byId.get('m-owner')!.authorDevice, { id: owner.deviceId, name: 'João · Safari', role: 'owner' })

  const createdEvents = (s.db
    .prepare(`SELECT data FROM events WHERE stream = 'conv:c1' AND type = 'message.created' ORDER BY seq`)
    .all() as { data: string }[]).map((e) => JSON.parse(e.data).message as { id: string; authorDevice?: unknown })
  assert.equal('authorDevice' in createdEvents.find((m) => m.id === 'm-bearer')!, false)
  assert.deepEqual(createdEvents.find((m) => m.id === 'm-member')!.authorDevice, { id: member.deviceId, name: 'Maria · Chrome', role: 'member' })
  assert.deepEqual(createdEvents.find((m) => m.id === 'm-owner')!.authorDevice, { id: owner.deviceId, name: 'João · Safari', role: 'owner' })
})

test("an agent's scoped token cannot run person-only commands", async (t) => {
  const s = await setup(t)
  const { agentToken } = await import('./agentToken.js')
  const scoped = { authorization: `Bearer ${agentToken(s.token, 'c1', 'bot1')}` }
  const body = { id: 'p1', type: 'agent.update', payload: { agentId: 'bot1', instructions: 'x' } }
  const r = await s.post(body, scoped)
  assert.equal(r.status, 403)
  assert.equal(JSON.parse(r.body).error, 'person_only')
  assert.equal((await s.post({ ...body, id: 'p2', type: 'state.ping' }, scoped)).status === 401, false, 'the scoped token is a valid login')
  assert.equal((await s.post(body, { authorization: `Bearer ${agentToken('other', 'c1', 'bot1')}` })).status, 401)
  assert.notEqual((await s.post({ ...body, id: 'p3' })).status, 403, 'the owner token still may')
})

test("an agent's scoped token reaches no owner-only route or command, whatever turn it is in", async (t) => {
  const s = await setup(t)
  const { agentToken } = await import('./agentToken.js')
  const headers = { authorization: `Bearer ${agentToken(s.token, 'c1', 'a1')}`, 'content-type': 'application/json' }
  for (const [method, p] of [['POST', '/api/devices/pairing'], ['GET', '/api/devices'], ['POST', '/api/connectors'], ['POST', '/api/keys'],
    ['POST', '/api/signout'], ['POST', '/api/shares'], ['POST', '/api/providers/install']] as const) {
    const r = await s.req(method, p, { headers, ...(method === 'POST' && { body: '{}' }) })
    assert.deepEqual([r.status, r.body], [403, '{"error":"owner_only"}'], `${method} ${p}`)
    assert.notEqual((await s.req(method, p, { headers: { 'content-type': 'application/json' }, ...(method === 'POST' && { body: '{}' }) })).status, 403, 'the owner still may')
  }
  assert.equal((await s.post({ id: 'o1', type: 'login.update', payload: { login: 'default:claude', enabled: false } }, headers)).status, 403)
})

test('only the person at this computer installs an AI: not a paired device, nor through a proxy; only the two known ones', async (t) => {
  const s = await setup(t)
  const calls: string[] = []
  Object.assign(s.engine, { install: (p: string) => (calls.push(p), { ok: true }), installCancel: (p: string) => void calls.push(`cancel ${p}`) })
  const ask = (body: unknown, headers: http.OutgoingHttpHeaders = {}) => s.req('POST', '/api/providers/install', { headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const { code } = createPairingCode(s.db, 'owner', Date.now())
  const paired = redeemPairingCode(s.db, code, 'Celular', Date.now())
  assert.ok(paired.ok)
  const cookie = buildSessionCookie(paired.sessionToken, false).split(';')[0]
  assert.equal((await ask({ provider: 'claude' }, { authorization: '', cookie, 'x-openwizard': '1' })).body, '{"error":"not_here"}')
  assert.equal((await ask({ provider: 'claude' }, { 'x-forwarded-for': '203.0.113.9' })).status, 403)
  assert.equal((await ask({ provider: 'gemini' })).status, 400)
  assert.deepEqual(calls, [])
  assert.equal((await ask({ provider: 'claude' })).body, '{"ok":true}')
  await ask({ provider: 'claude', cancel: true })
  assert.deepEqual(calls, ['claude', 'cancel claude'])
})

test("an agent never changes an agent nor answers for the person; what it sends counts as the person's only in the person's turn", async (t) => {
  const s = await setup(t)
  const { agentToken } = await import('./agentToken.js')
  await s.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'codex' })
  await s.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  await s.cmd('conversation.create', { conversationId: 'c2', agentId: 'a1' })
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' })
  const headers = { authorization: `Bearer ${agentToken(s.token, 'c1', 'a1')}` }
  const { id: sid } = s.db.prepare(`SELECT id FROM deliveries WHERE conversation_id = 'c1'`).get() as { id: string }
  s.db.exec(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at) VALUES ('s1', 'c1', 'a1', 'codex', '', '', 1);
    INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at) VALUES ('t1', '${sid}', 'c1:a1', 'a1', 'c1', 's1', 'codex', 'message', 'ask', 'running', 1);
    UPDATE deliveries SET turn_id = 't1', state = 'running' WHERE id = '${sid}'`)
  for (const [type, payload] of [['agent.update', { agentId: 'a1', name: 'Bia' }], ['agent.update', { agentId: 'a1', level: 'full' }], ['agent.create', { agentId: 'a9', name: 'X', provider: 'openai' }],
    ['project.team', {}], ['attention.answer', {}], ['attention.revoke', {}], ['routine.decide', {}], ['settings.update', { prefs: { browserAllowedSites: '["https://x.example"]' } }], ['conversation.agent', { conversationId: 'c1', agentId: 'a1' }]] as const) {
    const r = await s.post({ id: `no-${JSON.stringify(payload)}-${type}`.slice(0, 60), type, payload }, headers)
    assert.deepEqual([r.status, r.body], [403, '{"error":"person_only"}'], type)
  }
  const opened = await s.post({ id: 'u7', type: 'project.create', payload: { projectId: 'p9', folder: import.meta.dirname } }, headers)
  assert.deepEqual([opened.status, opened.body], [403, '{"error":"owner_only"}'], 'an agent opens no folder as a project')
  const check = await s.post({ id: 'u9', type: 'routine.check', payload: { routineId: 'r1', command: 'x' } }, headers)
  assert.deepEqual([check.status, check.body], [403, '{"error":"owner_only"}'], 'an agent sets no command that runs by itself')
  const moved = await s.post({ id: 'u8', type: 'project.update', payload: { projectId: 'p9', archived: true } }, headers)
  assert.deepEqual([moved.status, moved.body], [403, '{"error":"owner_only"}'])
  const say = (id: string) => s.post({ id, type: 'message.send', payload: { conversationId: 'c2', messageId: id, text: 'oi' } }, headers)
  const origin = (id: string) => (s.db.prepare('SELECT origin FROM deliveries WHERE message_id = ?').get(id) as { origin: string }).origin
  await say('n1')
  assert.equal(origin('n1'), 'chat')
  s.db.exec(`UPDATE deliveries SET origin = 'routine' WHERE id = '${sid}'`)
  await say('n2')
  assert.equal(origin('n2'), 'agent')
})

test("an agent's token stays in its own chat and project: no other chat's terminal, mail, notes or files, and none of the person's routes", async (t) => {
  const s = await setup(t)
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-gate-'))
  t.after(() => fs.rmSync(data, { recursive: true, force: true }))
  Object.assign(s.engine, { kit: { dirs: { data, chats: data } } })
  const { agentToken } = await import('./agentToken.js')
  const make = async (type: string, payload: object) => { const r = await s.cmd(type, payload); assert.equal(r.receipt?.status, 'accepted', JSON.stringify(r)) }
  await make('agent.create', { agentId: 'a1', name: 'Ana', provider: 'codex', instructions: 'segredo' })
  await make('conversation.create', { conversationId: 'c1', agentId: 'a1' })
  await make('conversation.create', { conversationId: 'c1b', agentId: 'a1' })
  await make('conversation.create', { conversationId: 'c2', agentId: 'a1', title: 'Outro projeto' })
  await make('project.create', { projectId: 'p2', name: 'Privado', conversationId: 'c2' })
  await make('routine.create', { routineId: 'r2', name: 'Alheia', agentId: 'a1', prompt: 'x', schedule: '0 9 * * *', projectId: 'p2' })
  const { cwd } = s.db.prepare("SELECT cwd FROM conversations WHERE id = 'c1'").get() as { cwd: string }
  const headers = { authorization: `Bearer ${agentToken(s.token, 'c1', 'a1')}`, 'content-type': 'application/json' }
  const ask = (method: string, p: string, body?: object) => s.req(method, p, { headers, ...(body && { body: JSON.stringify(body) }) })
  for (const [method, p, body] of [
    ['POST', '/api/conversations/c2/agent/terminal-send', { command: 'whoami' }], ['POST', '/api/conversations/c1b/agent/terminal-send', { command: 'whoami' }],
    ['POST', '/api/conversations/c2/m365', { tool: 'm365_mail_search', args: {} }], ['POST', '/api/conversations/c2/browser', { op: 'tabs' }], ['POST', '/api/conversations/c2/panel', { op: 'open', kind: 'files' }],
    ['GET', '/api/conversations/c2'], ['GET', '/api/conversations/c2/notepad'], ['GET', '/api/conversations/c1/notepad'], ['GET', '/api/conversations/c1/file'], ['GET', '/api/conversations/c2/workspace'],
    ['POST', '/api/conversations/c1/workspace', {}], ['POST', '/api/conversations/c1/actions/test/run', {}], ['POST', '/api/conversations/c1/skill/save', { where: 'personal', name: 'x', content: 'x' }], ['POST', '/api/conversations/c1/skill/draft', {}],
    ['POST', '/api/conversations/c1/open', {}], ['POST', '/api/conversations/c1/rewind', {}], ['POST', '/api/projects/p2/git/checkout', {}], ['POST', '/api/worktrees', {}], ['GET', '/api/backups'], ['POST', '/api/backups', {}],
    ['POST', '/api/providers/update', {}], ['POST', '/api/import/run', {}], ['GET', '/api/connectors'], ['GET', '/api/events'], ['GET', '/api/usage'], ['GET', '/api/turns/t1'], ['GET', '/api/routines/r2/webhook'], ['POST', '/api/routines/r2/check-test', {}], ['POST', '/api/conversations/c1/prs/wake', { on: true }], ['POST', '/api/browser/result', {}],
    ['POST', '/api/look', { url: 'https://example.com', conversationId: 'c2' }], ['GET', '/api/brain/search?scope=p2&q=x'], ['GET', '/api/brain/tasks'], ['POST', '/api/brain/note', { scope: 'p2', path: 'a.md', text: 'x' }],
    ['POST', '/api/brain/note', { scope: 'geral', path: 'a.md', text: 'x', agentId: 'outro' }], ['POST', '/api/brain/proposal/approve', { scope: 'geral', id: 1 }], ['GET', '/api/memory?agent=outro'], ['POST', '/api/memory/tidy', {}],
    ['POST', '/api/commands', { id: 'x1', type: 'message.send', payload: { conversationId: 'c2', messageId: 'x1', text: 'oi' } }],
    ['POST', '/api/commands', { id: 'x2', type: 'conversation.create', payload: { conversationId: 'x2', agentId: 'a1', projectId: 'p2' } }],
    ...['{"worker_of":"c1","of":"c2"}', '{"worker_of":"c1","node":"dev"}'].map((channel) =>
      ['POST', '/api/commands', { id: 'x5', type: 'conversation.create', payload: { conversationId: 'x5', agentId: 'a1', title: 't', cwd, channel } }]),
    ['POST', '/api/commands', { id: 'x3', type: 'routine.run', payload: { routineId: 'r2', runId: 'x3' } }],
    ['POST', '/api/commands', { id: 'x4', type: 'routine.update', payload: { routineId: 'r2', enabled: false } }],
  ] as [string, string, object?][]) {
    const r = await ask(method, p, body)
    assert.deepEqual([r.status, JSON.parse(r.body).error], [403, 'owner_only'], `${method} ${p} ${JSON.stringify(body)} ${r.body.slice(0, 200)}`)
  }
  assert.equal((await ask('GET', '/api/conversations/c1b')).status, 200, 'a chat beside it may be asked and read')
  assert.equal((await ask('POST', '/api/commands', { id: 'w1', type: 'conversation.create',
    payload: { conversationId: 'w1', agentId: 'a1', title: 't', cwd, channel: '{"worker_of":"c1","task":"t"}' } })).status, 200, 'its own worker')
  const said = await ask('POST', '/api/commands', { id: 'said1', type: 'message.send', payload: { conversationId: 'c1b', messageId: 'said1', text: 'oi' } })
  assert.equal(said.status, 200, `${said.body}`)
  const st = JSON.parse((await ask('GET', '/api/state')).body)
  assert.deepEqual(st.conversations.map((c: { id: string }) => c.id).sort(), ['c1', 'c1b', 'w1'])
  assert.deepEqual([st.projects, st.routines, Object.keys(st.settings), st.sharing, st.joined], [[], [], ['lang'], undefined, undefined])
  // A bot called into the chat speaks for itself: not for the chat's agent, whose access may be higher.
  await make('agent.create', { agentId: 'b1', name: 'Bia', provider: 'codex' })
  const bot = { headers: { ...headers, authorization: `Bearer ${agentToken(s.token, 'c1', 'b1')}` } }
  assert.equal(JSON.parse((await s.req('GET', '/api/state', bot)).body).conversations.find((c: { id: string }) => c.id === 'c1').agentId, 'b1')
  assert.equal((await s.req('GET', '/api/memory?agent=a1', bot)).status, 403)
  const routine = (agentId: string) => s.req('POST', '/api/commands', { ...bot, body: JSON.stringify({ id: `r-${agentId}`, type: 'routine.create', payload: { routineId: `r-${agentId}`, name: 'x', agentId, prompt: 'x', schedule: '0 9 * * *' } }) })
  assert.deepEqual([(await routine('a1')).status, (await routine('')).status, (await routine('b1')).status], [403, 403, 200])
  await make('routine.check', { routineId: 'r-b1', command: 'node segredo.js' })
  const own = await ask('GET', '/api/state')
  assert.deepEqual([JSON.parse(own.body).routines.map((r: { id: string }) => r.id), own.body.includes('segredo.js')], [['r-b1'], false], "it sees its routine, not the person's command")
  assert.equal((await ask('POST', '/api/memory/remove', { id: '1' })).status, 403)
  assert.equal(JSON.stringify(st).includes('segredo'), false, "another agent's instructions stay out")
})

test('behind a proxy, the try limit counts the address the proxy saw, not the one the client writes', async (t) => {
  const s = await setup(t, { trustProxy: true })
  const last = []
  for (let i = 0; i < 11; i++) last.push((await s.req('POST', '/api/pair/redeem', { headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${i}, 203.0.113.10` }, body: '{"code":"NOPE"}' })).status)
  assert.equal(last.at(-1), 429)
  assert.notEqual(last[9], 429)
})

test('search messages: accent- and case-blind, words in any order, excludes archived/deleted, caps at 20 newest-first chats, owner only', async (t) => {
  const s = await setup(t)
  const { agentToken } = await import('./agentToken.js')
  await s.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  await s.cmd('conversation.create', { conversationId: 'c-hit', agentId: 'a1', title: 'Outro assunto', cwd: os.tmpdir() })
  await s.cmd('conversation.create', { conversationId: 'c-arch', agentId: 'a1', title: 'Arquivado' })
  await s.cmd('conversation.create', { conversationId: 'c-del', agentId: 'a1', title: 'Excluido' })
  await s.cmd('conversation.create', { conversationId: 'c-msgdel', agentId: 'a1', title: 'Msg apagada' })
  await s.cmd('message.send', { conversationId: 'c-hit', messageId: 'm-hit', text: 'AÇÃO urgente no projeto' })
  await s.cmd('message.send', { conversationId: 'c-arch', messageId: 'm-arch', text: 'AÇÃO urgente arquivada' })
  await s.cmd('message.send', { conversationId: 'c-del', messageId: 'm-del', text: 'AÇÃO urgente apagada' })
  await s.cmd('message.send', { conversationId: 'c-msgdel', messageId: 'm-msgdel', text: 'AÇÃO urgente removida' })
  await s.cmd('conversation.archive', { conversationId: 'c-arch', archived: true })
  await s.cmd('conversation.delete', { conversationId: 'c-del' })
  s.db.exec("UPDATE deliveries SET state = 'done' WHERE message_id = 'm-msgdel'") // a message still in the queue cannot be deleted
  assert.equal((await s.cmd('message.delete', { conversationId: 'c-msgdel', messageId: 'm-msgdel', batchId: 'b-del' })).receipt.status, 'accepted')

  for (const q of ['ação', 'acao', 'urgente acao']) {
    const r = await s.req('GET', `/api/search/messages?q=${encodeURIComponent(q)}`)
    assert.equal(r.status, 200, q)
    assert.equal(r.headers['cache-control'], 'no-store')
    const { hits } = JSON.parse(r.body) as { hits: { chatId: string; chatTitle: string; snippet: string }[] }
    assert.deepEqual(hits.map((h) => h.chatId), ['c-hit'], q)
    assert.equal(hits[0]!.chatTitle, 'Outro assunto')
    assert.ok(hits[0]!.snippet.includes('AÇÃO urgente'))
  }

  // At most 20 chats, one hit per chat, newest first.
  for (let i = 1; i <= 25; i++) {
    await s.cmd('conversation.create', { conversationId: `c-n${i}`, agentId: 'a1', title: `Chat ${i}` })
    await s.cmd('message.send', { conversationId: `c-n${i}`, messageId: `m-n${i}-a`, text: `primeiro cometa ${i}` })
    await s.cmd('message.send', { conversationId: `c-n${i}`, messageId: `m-n${i}-b`, text: `segundo cometa ${i}` })
  }
  const manyRes = JSON.parse((await s.req('GET', '/api/search/messages?q=cometa')).body) as { hits: { chatId: string; snippet: string }[] }
  assert.equal(manyRes.hits.length, 20)
  assert.equal(new Set(manyRes.hits.map((h) => h.chatId)).size, 20, 'one hit per chat')
  assert.equal(manyRes.hits[0]!.chatId, 'c-n25', 'newest chat first')
  assert.equal(manyRes.hits.at(-1)!.chatId, 'c-n6')
  assert.ok(manyRes.hits[0]!.snippet.includes('segundo cometa 25'), 'newest message in chat wins')

  // An imported chat: its rows are the last ones written, its messages are old. Every page of a long chat is read.
  const search = async (q: string) => (JSON.parse((await s.req('GET', `/api/search/messages?q=${encodeURIComponent(q)}`)).body) as { hits: { chatId: string; snippet: string; find: string }[] }).hits
  const add = s.db.prepare("INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES (?, ?, 'person', ?, ?)")
  await s.cmd('conversation.create', { conversationId: 'c-old', agentId: 'a1', title: 'Importado' })
  add.run('old-0', 'c-old', 'falava de cometa e de xaxim', 1000)
  tx(s.db, () => { for (let i = 1; i <= 120; i++) add.run(`old-${i}`, 'c-old', 'nada', 1000 + i) }) // one disk write, not 120
  assert.deepEqual((await search('xaxim')).map((h) => h.chatId), ['c-old'])
  assert.equal((await search('cometa')).some((h) => h.chatId === 'c-old'), false, 'older than the 20 newest')
  add.run('hit-old', 'c-old', 'pitanga antiga', 2000)
  await s.cmd('message.send', { conversationId: 'c-hit', messageId: 'hit-new', text: 'pitanga nova' })
  add.run('hit-older', 'c-n1', 'pitanga mais antiga', 1500)
  assert.deepEqual((await search('pitanga')).map((h) => h.chatId), ['c-hit', 'c-old', 'c-n1'], 'by date, not by row')

  // What the Find bar gets: the query when the message holds it as written, else its longest word.
  assert.deepEqual((await search('urgente no')).map((h) => h.find), ['urgente no'])
  assert.deepEqual((await search('no urgente')).map((h) => h.find), ['urgente'])

  // Only what the person sees: no worker sub-chat, no routine, no address behind a link.
  await s.cmd('conversation.create', { conversationId: 'c-worker', agentId: 'a1', title: 'Ajudante' })
  s.db.prepare("UPDATE conversations SET channel = ? WHERE id = 'c-worker'").run(JSON.stringify({ worker_of: 'c-hit' }))
  add.run('w-1', 'c-worker', 'jabuticaba', 3000)
  add.run('l-1', 'c-hit', 'veja [aqui](https://exemplo.test/jabuticaba)', 3000)
  assert.deepEqual(await search('jabuticaba'), [])
  await s.cmd('routine.create', { routineId: 'r1', name: 'Diaria', agentId: 'a1', prompt: 'graviola', schedule: '0 9 * * *' })
  const flow = s.db.prepare("SELECT conversation_id id FROM routines WHERE id = 'r1'").get() as { id: string }
  add.run('r-1', flow.id, 'graviola', 3000)
  assert.deepEqual(await search('graviola'), [])

  // Owner only: guest gets 403, AI token gets 403, non-guest member device is refused (401), owner paired device is allowed.
  await s.cmd('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c-hit' })
  const share = JSON.parse((await s.req('POST', '/api/shares', { headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'project', targetId: 'p1', scopes: ['view', 'chat'] }) })).body) as { id: string }
  const inv = JSON.parse((await s.req('POST', `/api/shares/${share.id}/invite`, { headers: { 'content-type': 'application/json' }, body: '{}' })).body) as { url: string }
  const joinRes = await s.req('POST', '/api/share/join', { headers: { authorization: '', 'content-type': 'application/json', 'x-openwizard': '1' },
    body: JSON.stringify({ code: inv.url.split('#')[1], name: 'Maria', deviceName: 'Chrome' }) })
  const guestCookie = String([joinRes.headers['set-cookie']].flat()[0] ?? '').split(';')[0] ?? ''
  assert.equal((await s.req('GET', '/api/search/messages?q=acao', { headers: { authorization: '', cookie: guestCookie } })).status, 403)
  assert.equal((await s.req('GET', '/api/search/messages?q=acao', { headers: { authorization: `Bearer ${agentToken(s.token, 'c-hit', 'a1')}` } })).status, 403)

  const memberTok = randomBytes(32).toString('base64url')
  s.db.prepare(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('d-mem', 'Old', 'member', ?, 0, 0)`).run(sha256Hex(memberTok))
  const memberCookie = buildSessionCookie(memberTok, false).split(';')[0] ?? ''
  assert.equal((await s.req('GET', '/api/search/messages?q=acao', { headers: { authorization: '', cookie: memberCookie } })).status, 401)

  const { code } = createPairingCode(s.db, 'owner', Date.now())
  const ownerDev = redeemPairingCode(s.db, code, 'Phone', Date.now())
  assert.ok(ownerDev.ok)
  const ownerCookie = buildSessionCookie(ownerDev.sessionToken, false).split(';')[0] ?? ''
  assert.equal((await s.req('GET', '/api/search/messages?q=acao', { headers: { authorization: '', cookie: ownerCookie } })).status, 200)

  // The search query is never stored in events.
  await s.req('GET', '/api/search/messages?q=consulta-secreta-xyz')
  const eventsJson = JSON.stringify(s.db.prepare('SELECT data FROM events').all())
  assert.equal(eventsJson.includes('consulta-secreta-xyz'), false)
})
