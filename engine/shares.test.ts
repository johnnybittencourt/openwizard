// Sharing: invites, guest sessions shut in their share, scopes, held messages, audit, revocation, and peer mode (turns on a
// guest's own AI, run on their machine and streamed back). JSON answers are read untyped, as in api.test.ts.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { type ApiEngine, makeApi } from './api.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { agentToken } from './agentToken.js'
import { sha256Hex } from './devices.js'
import { DEFAULT_SETTINGS, type EngineKit, type Failure, type OpenOpts, type ProviderAdapter, type ProviderEvent, type TurnInput } from './model.js'
import { cleanEvent, createPeerClient, createPeerHub, type PeerClient } from './peer.js'
import { parseInvite } from '../shared/share.js'
import { createJoined } from './joined.js'
import { claude } from './providers/claude.js'
import { startServer } from './server.js'
import { syncPeerAgents } from './shares.js'
import { command, conversationSnapshot, state, type StoreCtx, usageReport } from './store.js'
import { createWorkspaceStore } from './workspace.js'

type Res = { status: number; headers: http.IncomingHttpHeaders; body: string }
const cookieOf = (r: Res): string => String([r.headers['set-cookie']].flat()[0] ?? '').split(';')[0]!
const codeOf = (url: unknown): string => String(url).split('#')[1] ?? ''

/** kit: E3 services for a test that needs them (the owner's workspace panel); the rest run without, as fakes do. */
async function setup(t: test.TestContext, kit?: EngineKit) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-share-')))
  const db = openDb(path.join(dir, 'engine.db'))
  const clock = fixedClock(Date.now())
  const ctx: StoreCtx = { db, clock, env: {}, chatsDir: path.join(dir, 'chats'), settings: () => DEFAULT_SETTINGS,
    caps: () => undefined, bin: () => undefined, closing: () => false, replaced: { from: 1 } }
  const engine: ApiEngine = { db, clock, command: (c, auth) => command(ctx, c, auth), state: () => state(ctx),
    snapshot: (id, before) => conversationSnapshot(ctx, id, before), usage: (q) => usageReport(ctx, q), ...(kit && { kit }) }
  const hub = createPeerHub({ db, clock, caps: () => claude.caps })
  const client = createPeerClient({ db, clock, dataDir: dir, adapters: {}, bin: () => undefined, env: {}, key: () => undefined })
  const api = makeApi(engine, { peers: { hub, client } })
  const token = randomBytes(32).toString('base64url')
  const { server, port } = await startServer({ port: 0, uiDir: dir, api: api.handle, token, authenticateCookie: api.authenticateCookie })
  t.after(() => {
    hub.close()
    client.close()
    api.close()
    server.close()
    server.closeAllConnections()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const req = (method: string, p: string, o: { headers?: http.OutgoingHttpHeaders; body?: unknown } = {}): Promise<Res> =>
    new Promise((resolve, reject) => {
      const body = o.body === undefined ? undefined : JSON.stringify(o.body)
      http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`,
        ...(body !== undefined && { 'content-type': 'application/json' }), ...o.headers } }, (res) => {
        let out = ''
        res.setEncoding('utf8').on('data', (c: string) => (out += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: out }))
      }).on('error', reject).end(body)
    })
  const owner = async (method: string, p: string, body?: unknown) => JSON.parse((await req(method, p, { body })).body)
  let n = 0
  const cmd = (type: string, payload: unknown) => owner('POST', '/api/commands', { id: `k${++n}`, type, payload })
  /** A guest's request: their session cookie, never the owner's token. */
  const as = (cookie: string) => (method: string, p: string, body?: unknown) =>
    req(method, p, { body, headers: { authorization: '', cookie, 'x-openwizard': '1' } })
  // The clock moves 1 ms per guest step so lists keep the order things happened in.
  const guestCmd = async (cookie: string, type: string, payload: unknown) => {
    clock.advance(1)
    return JSON.parse((await as(cookie)('POST', '/api/commands', { id: `g${++n}`, type, payload })).body)
  }
  /** Owner shares p1 with scopes (one share per project: the last scopes win) and a guest joins: their cookie and ids. */
  const join = async (scopes: string[], name = 'Maria') => {
    clock.advance(1)
    const share = await owner('POST', '/api/shares', { kind: 'project', targetId: 'p1', scopes })
    const inv = await owner('POST', `/api/shares/${share.id}/invite`, { ttl: '1h' })
    const code = codeOf(inv.url)
    const r = await req('POST', '/api/share/join', { body: { code, name, deviceName: 'Chrome' }, headers: { authorization: '' } })
    assert.equal(r.status, 200, r.body)
    const cookie = cookieOf(r)
    assert.match(cookie, /^ow_session=/)
    const out = JSON.parse(r.body)
    return { shareId: String(share.id), cookie, code, personId: String(out.personId), deviceId: String(out.deviceId) }
  }
  /** Agent a1 (Ana) in c1 of project p1 (Site); a9 (Privada) in c2 outside it, with a private message. */
  const world = async () => {
    await cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
    await cmd('agent.create', { agentId: 'a9', name: 'Privada', provider: 'claude' })
    await cmd('conversation.create', { conversationId: 'c1', agentId: 'a1', cwd: path.join(dir, 'site') })
    await cmd('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
    await cmd('conversation.create', { conversationId: 'c2', agentId: 'a9' })
    await cmd('message.send', { conversationId: 'c2', messageId: 'm-secret', text: 'segredo do dono' })
  }
  const sql = (q: string, ...a: string[]) => db.prepare(q).get(...a) as Record<string, string | number | null>
  return { dir, db, clock, hub, port, token, req, owner, cmd, as, guestCmd, join, world, sql }
}

const until = async (ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 20))
  }
}

type World = Awaited<ReturnType<typeof setup>>
/** An open event stream of a guest or device, from the first event on: what it has read, and whether the host closed it. */
function stream(s: World, headers: http.OutgoingHttpHeaders) {
  const out = { raw: '', closed: false, stop: () => void r.destroy() }
  const end = () => void (out.closed = true)
  const r = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events?after=0', headers: { host: `127.0.0.1:${s.port}`, ...headers } }, (res) => {
    res.setEncoding('utf8').on('data', (c: string) => (out.raw += c)).on('close', end).on('error', end)
  }).on('error', end)
  return out
}
/** A running turn of `agent` in a conversation that waits for an answer; the attention's id. */
function waiting(s: World, id: string, conversationId: string, agent: string, kind: 'approval' | 'question'): string {
  const lane = `${conversationId}:${agent}:${id}`
  const run = (q: string, ...a: string[]) => s.db.prepare(q).run(...a)
  run(`UPDATE turns SET state = 'completed', ended_at = 0 WHERE agent_id = ?`, agent) // one at a time
  run(`INSERT INTO deliveries (id, conversation_id, agent_id, lane, kind, sender_kind, root_id, state, turn_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'compact', 'person', ?, 'running', ?, 0, 0)`, `d-${id}`, conversationId, agent, lane, `d-${id}`, `t-${id}`)
  run(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at, state) VALUES (?, ?, ?, 'claude', '', '', 0, 'retired')`, `s-${id}`, conversationId, agent)
  run(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'claude', 'message', 'ask', 'running', 0)`, `t-${id}`, `d-${id}`, lane, agent, conversationId, `s-${id}`)
  run(`INSERT INTO attention (id, turn_id, conversation_id, kind, provider_request_id, summary, level, expires_at, created_at) VALUES (?, ?, ?, ?, 'r', 'x', 'ask', 9e15, 0)`, `q-${id}`, `t-${id}`, conversationId, kind)
  return `q-${id}`
}

test('invites: one use, expiry, a usable name; the guest is shut in the shared project', async (t) => {
  const s = await setup(t)
  await s.world()
  const g = await s.join(['view'])
  const again = await s.req('POST', '/api/share/join', { body: { code: g.code, name: 'Rui' }, headers: { authorization: '' } })
  assert.deepEqual([again.status, JSON.parse(again.body)], [400, { error: 'used_code' }])
  const late = await s.owner('POST', `/api/shares/${g.shareId}/invite`, { ttl: '1h' })
  s.clock.advance(3_600_001)
  const expired = await s.req('POST', '/api/share/join', { body: { code: codeOf(late.url), name: 'Rui' }, headers: { authorization: '' } })
  assert.deepEqual(JSON.parse(expired.body), { error: 'expired_code' })
  const wrong = await s.owner('POST', `/api/shares/${g.shareId}/invite`, {})
  assert.deepEqual(await s.owner('POST', `/api/shares/${g.shareId}/cancel-invites`, {}), { ok: true })
  const cancelled = await s.req('POST', '/api/share/join', { body: { code: codeOf(wrong.url), name: 'Rui' }, headers: { authorization: '' } })
  assert.equal(cancelled.status, 400)
  const { shares: [sh] } = await s.owner('GET', '/api/shares')
  assert.deepEqual([sh.invites.length, sh.people.length], [0, 1], 'the people already in stay')
  const named = await s.owner('POST', `/api/shares/${g.shareId}/invite`, {})
  const badName = await s.req('POST', '/api/share/join', { body: { code: codeOf(named.url), name: '  ' }, headers: { authorization: '' } })
  assert.deepEqual(JSON.parse(badName.body), { error: 'bad_name' })
  assert.match(String(named.url), /\/join#[\w-]+$/)

  const guest = s.as(g.cookie)
  const st = JSON.parse((await guest('GET', '/api/state')).body)
  assert.deepEqual(st.conversations.map((c: { id: string }) => c.id), ['c1'], 'only the shared project')
  assert.deepEqual(st.projects.map((p: { id: string; folder: string }) => [p.id, p.folder]), [['p1', '']], 'never a folder of the owner')
  assert.equal(st.conversations[0].cwd, '')
  assert.equal(st.engine.replaced, undefined, 'the owner\'s damaged database is not the guest\'s news')
  assert.deepEqual(st.agents.map((a: { id: string }) => a.id), ['a1'])
  assert.deepEqual([st.providers, st.accounts, st.routines], [[], [], []])
  assert.deepEqual([st.caller.guest.name, st.caller.guest.scopes, st.caller.guest.title], ['Maria', ['view'], 'Site'])
  assert.equal((await guest('GET', '/api/conversations/c2')).status, 404)
  const snap = JSON.parse((await guest('GET', '/api/conversations/c1')).body)
  assert.deepEqual([snap.conversation.cwd, snap.project.folder], ['', ''])
  for (const p of ['/api/usage', '/api/devices', '/api/shares', '/api/connectors', '/api/routines/r1/webhook'])
    assert.equal((await guest('GET', p)).status, 403, p)
  assert.equal((await guest('POST', '/api/shares', { kind: 'project', targetId: 'p1' })).status, 403)
  assert.equal((await guest('POST', '/api/providers/install', { provider: 'claude' })).status, 403)
  const send = await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-g', text: 'oi' })
  assert.deepEqual([send.receipt.status, send.receipt.error.code], ['rejected', 'guest_forbidden'], 'view only')
  const other = await s.guestCmd(g.cookie, 'agent.create', { agentId: 'x', name: 'X', provider: 'claude' })
  assert.equal(other.receipt.error.code, 'guest_forbidden')
  // Their events: c1's and the share's, never c2's. The owner writes in c1 so its own stream (conv:c1) has something.
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-own', text: 'oi do dono' })
  const events = await new Promise<string>((resolve) => {
    let raw = ''
    const r = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events?after=0', headers: { host: `127.0.0.1:${s.port}`, cookie: g.cookie } }, (res) => {
      res.setEncoding('utf8').on('data', (c: string) => (raw += c))
      setTimeout(() => (r.destroy(), resolve(raw)), 300)
    })
  })
  assert.ok(events.includes('conv:c1') && events.includes('oi do dono') && !events.includes('segredo') && !events.includes('conv:c2'),
    events.slice(0, 400))
  assert.deepEqual((await s.owner('GET', '/api/devices')).devices, [], 'guests are listed with their share, not as devices')
})

test('privacy: a guest never reads a path of the owner\'s machine, nor the owner\'s own panel frames', async (t) => {
  const workspace = createWorkspaceStore()
  const s = await setup(t, { workspace, bins: { gh: null } } as unknown as EngineKit)
  await s.world()
  const site = path.join(s.dir, 'site')
  const home = os.homedir()
  // A path as written, or JSON-escaped inside a reply (Windows backslashes).
  const has = (raw: string, p: string) => raw.includes(p) || raw.includes(JSON.stringify(p).slice(1, -1))
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-path', text: `veja ${path.join(site, 'a.ts')} e ${path.join(home, 'notas.md')}` })
  const g = await s.join(['view'])
  const guest = s.as(g.cookie)

  const snap = (await guest('GET', '/api/conversations/c1')).body
  assert.ok(!has(snap, site) && !has(snap, home), snap.slice(0, 400))
  const text = (JSON.parse(snap).messages as { id: string; text: string }[]).find((m) => m.id === 'm-path')?.text
  assert.equal(text, `veja .${path.sep}a.ts e ~${path.sep}notas.md`, 'the project folder reads "." and the home "~"')
  assert.ok(has((await s.req('GET', '/api/conversations/c1')).body, site), 'the owner still sees their own paths')
  const st = (await guest('GET', '/api/state')).body
  assert.ok(!has(st, site) && !has(st, home), st.slice(0, 400))
  assert.ok(!st.includes('costUsd'), 'never the owner\'s spending')

  // Event streams: the guest's carries the chat without paths and never the owner's panel frames; the owner's gets them.
  const listen = (headers: http.OutgoingHttpHeaders) => new Promise<string>((resolve) => {
    let raw = ''
    const r = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events?after=0', headers: { host: `127.0.0.1:${s.port}`, ...headers } }, (res) => {
      res.setEncoding('utf8').on('data', (c: string) => (raw += c))
      setTimeout(() => (r.destroy(), resolve(raw)), 400)
    })
  })
  const both = Promise.all([listen({ cookie: g.cookie }), listen({ authorization: `Bearer ${s.token}` })])
  await new Promise((r) => setTimeout(r, 150))
  workspace.dispatchPanelAction({ conversationId: 'c1', op: 'open', kind: 'files', target: site, now: s.clock.now() })
  const [theirs, mine] = await both
  assert.ok(mine.includes('event: workspace.panel'), 'the owner\'s app gets its own panel frames')
  assert.ok(theirs.includes('m-path') && !theirs.includes('workspace.panel') && !has(theirs, site) && !has(theirs, home), theirs.slice(0, 400))
})

test('events: a guest\'s stream stops at a chat that leaves the project, and never brings spending, hand-off notes or deleted text', async (t) => {
  const s = await setup(t)
  await s.world()
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-one', text: 'primeira' })
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-gone', text: 'apagado pelo dono' })
  s.db.prepare(`UPDATE messages SET deleted_batch = 'b1' WHERE id = 'm-gone'`).run()
  await s.cmd('conversation.rename', { conversationId: 'c1', title: `Ver ${path.join(s.dir, 'site', 'a.ts')}` })
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-hand', text: 'x' })
  s.db.prepare(`UPDATE messages SET kind = 'handoff', text = 'memória pessoal do dono' WHERE id = 'm-hand'`).run()
  s.db.prepare(`INSERT INTO events (stream, type, at, data) SELECT stream, type, at, json_set(data, '$.message.kind', 'handoff', '$.message.text', 'memória pessoal do dono') FROM events WHERE type = 'message.created' AND data LIKE '%m-hand%'`).run()
  s.db.prepare(`INSERT INTO events (stream, type, data, at) VALUES ('conv:c1', 'usage.recorded', '{"turnId":"t","costUsd":12.5}', 0)`).run()
  const g = await s.join(['view'])
  const guest = stream(s, { cookie: g.cookie })
  t.after(() => guest.stop())
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-in', text: 'ainda dentro' })
  await until(() => guest.raw.includes('ainda dentro'))
  for (const x of ['apagado pelo dono', 'memória pessoal', 'usage.recorded', JSON.stringify(s.dir).slice(1, -1)]) assert.ok(!guest.raw.includes(x), `${x}: ${guest.raw.split('\n').find((l) => l.includes(x))}`)
  assert.ok(!(await s.as(g.cookie)('GET', '/api/conversations/c1')).body.includes('memória pessoal'))

  await s.cmd('conversation.project', { conversationId: 'c1', projectId: null })
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-out', text: 'já fora do projeto' })
  await s.cmd('conversation.create', { conversationId: 'c-new', agentId: 'a1', projectId: 'p1' })
  await until(() => guest.raw.includes('c-new'))
  assert.ok(!guest.raw.includes('já fora do projeto'))
})

test('per project: a guest of project A never lists, reads or writes project B, chats without a project, settings or other guests', async (t) => {
  const s = await setup(t)
  await s.world()
  // Project B (App) with its own chat, shared with Rui; Maria is invited to A (Site) only.
  await s.cmd('agent.create', { agentId: 'b1', name: 'Beto', provider: 'claude' })
  await s.cmd('conversation.create', { conversationId: 'c3', agentId: 'b1', cwd: path.join(s.dir, 'app') })
  await s.cmd('project.create', { projectId: 'p2', name: 'App', conversationId: 'c3' })
  await s.cmd('message.send', { conversationId: 'c3', messageId: 'm-b', text: 'plano secreto do App' })
  await s.cmd('project.team', { projectId: 'p2', team: { leaderId: 'b1', members: [{ agentId: 'b1' }] } })
  const shareB = await s.owner('POST', '/api/shares', { kind: 'project', targetId: 'p2', scopes: ['view', 'chat', 'team', 'run'] })
  const invB = await s.owner('POST', `/api/shares/${shareB.id}/invite`, { ttl: '1h', from: 'João' })
  const rui = await s.req('POST', '/api/share/join', { body: { code: codeOf(invB.url), name: 'Rui', deviceName: 'Firefox' }, headers: { authorization: '' } })
  assert.equal(rui.status, 200)
  const g = await s.join(['view', 'chat', 'team', 'run'])
  const maria = s.as(g.cookie)

  // Reads: only A, its chats and its people.
  const st = JSON.parse((await maria('GET', '/api/state')).body)
  assert.deepEqual(st.projects.map((p: { id: string }) => p.id), ['p1'])
  assert.deepEqual(st.conversations.map((c: { id: string }) => c.id), ['c1'], 'no chat of B, none without a project')
  assert.ok(!st.agents.some((a: { id: string }) => a.id === 'b1' || a.id === 'a9'))
  assert.deepEqual(Object.keys(st.settings).sort(), ['continueCutTurns', 'lang'], 'none of the owner\'s settings')
  assert.deepEqual(st.sharing.people.map((p: { name: string }) => p.name), ['Maria'], 'never a guest of another project')
  assert.equal(st.joined, undefined)
  for (const c of ['c2', 'c3']) {
    assert.equal((await maria('GET', `/api/conversations/${c}`)).status, 404, c)
    assert.equal((await maria('GET', `/api/conversations/${c}/search?q=secreto`)).status, 404, c)
  }
  assert.equal((await maria('GET', '/api/brain/notes?scope=p2')).status, 403, 'B\'s brain')
  assert.equal((await maria('GET', '/api/brain/notes?scope=geral')).status, 403, 'the owner\'s own brain')
  for (const p of ['/api/shares', `/api/shares/${shareB.id}/audit`, '/api/joined', '/api/devices', '/api/usage', '/api/peer-links'])
    assert.equal((await maria('GET', p)).status, 403, p)

  // Writes: nothing outside A.
  const refused = async (type: string, payload: unknown) => (await s.guestCmd(g.cookie, type, payload)).receipt.error.code
  assert.equal(await refused('message.send', { conversationId: 'c3', messageId: 'x1', text: 'oi' }), 'guest_forbidden')
  assert.equal(await refused('message.send', { conversationId: 'c2', messageId: 'x2', text: 'oi' }), 'guest_forbidden')
  assert.equal(await refused('conversation.create', { conversationId: 'x3', agentId: 'b1', projectId: 'p2' }), 'guest_forbidden')
  assert.equal(await refused('conversation.create', { conversationId: 'x4', agentId: 'a1' }), 'guest_forbidden', 'a chat without a project')
  assert.equal(await refused('project.team', { projectId: 'p2', team: null }), 'guest_forbidden')
  for (const [type, payload] of [['settings.set', { lang: 'en' }], ['project.rename', { projectId: 'p2', name: 'x' }],
    ['conversation.archive', { conversationId: 'c3', archived: true }], ['share.revoke', { shareId: shareB.id }]] as const)
    assert.equal(await refused(type, payload), 'guest_forbidden', type)
  assert.equal((await maria('POST', `/api/shares/${shareB.id}/revoke`, {})).status, 403)
  assert.equal((await maria('POST', `/api/shares/people/${g.personId}/revoke`, {})).status, 403)
  assert.equal(s.sql(`SELECT count(*) n FROM messages WHERE id LIKE 'x%'`).n, 0)
  assert.equal(s.sql(`SELECT revoked_at FROM shares WHERE id = ?`, String(shareB.id)).revoked_at, null)

  // Events: A's chats and A's share only; B's share changing (Rui leaves) never reaches her.
  await s.owner('POST', `/api/shares/${shareB.id}/scopes`, { scopes: ['view'] })
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-a', text: 'oi do dono' })
  const events = await new Promise<string>((resolve) => {
    let raw = ''
    const r = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events?after=0', headers: { host: `127.0.0.1:${s.port}`, cookie: g.cookie } }, (res) => {
      res.setEncoding('utf8').on('data', (c: string) => (raw += c))
      setTimeout(() => (r.destroy(), resolve(raw)), 300)
    })
  })
  assert.ok(events.includes('conv:c1') && !events.includes('conv:c3') && !events.includes('secreto') && !events.includes(String(shareB.id)),
    events.slice(0, 400))

  // A share from before per-project sharing (one chat, here one without a project) admits nobody any more.
  s.db.prepare(`INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES ('old', 'conversation', 'c2', '["view"]', 0)`).run()
  s.db.prepare(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('dz', 'Zé', 'member', ?, 0, 0)`)
    .run(sha256Hex('old-guest-session'))
  s.db.prepare(`INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES ('pz', 'old', 'Zé', 'dz', 0)`).run()
  const ze = s.as('ow_session=old-guest-session')
  assert.equal((await ze('GET', '/api/state')).status, 401)
  assert.equal((await ze('GET', '/api/conversations/c2')).status, 401)
  assert.equal((await s.owner('POST', '/api/shares', { kind: 'conversation', targetId: 'c2', scopes: ['view'] })).error, 'bad_share')
})

test('chat without run: the bot she called with @ is still the one that answers once the owner sends it', async (t) => {
  const s = await setup(t)
  await s.world()
  const g = await s.join(['chat'])
  await s.cmd('agent.create', { agentId: 'nina', name: 'Nina', provider: 'claude', persona: '{"template":"writer"}' })
  await s.cmd('project.team', { projectId: 'p1', team: { leaderId: 'a1', members: [{ agentId: 'a1' }, { agentId: 'nina' }] } })
  const held = await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-n', text: 'peça para @Nina', mentions: ['nina'] })
  assert.deepEqual(await s.owner('POST', `/api/shares/requests/${held.receipt.result.requestId}/send`, {}), { ok: true })
  assert.deepEqual(s.db.prepare(`SELECT agent_id a FROM deliveries WHERE message_id = 'm-n'`).all().map((x) => x.a), ['nina'])
})

test('chat without run: the message waits for the owner, who sends it (her id and name) or dismisses it; three at most', async (t) => {
  const s = await setup(t)
  await s.world()
  const g = await s.join(['chat'])
  const held = await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-g1', text: 'pode revisar?' })
  assert.deepEqual([held.receipt.status, held.receipt.error.code], ['rejected', 'held_for_owner'])
  const same = await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-g1', text: 'pode revisar?' })
  assert.equal(same.receipt.result.requestId, held.receipt.result.requestId, 'the same message once')
  await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-g2', text: 'dois' })
  await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-g3', text: 'três' })
  const busy = await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-g4', text: 'quatro' })
  assert.equal(busy.receipt.error.code, 'guest_busy')
  const files = await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-g5', text: 'x', attachments: ['f1'] })
  assert.equal(files.receipt.error.code, 'guest_no_files')
  assert.equal(s.sql(`SELECT count(*) n FROM messages WHERE id LIKE 'm-g%'`).n, 0, 'nothing reached the agent')

  const st = await s.owner('GET', '/api/state')
  assert.deepEqual(st.sharing.pending.map((r: { personName: string; text: string }) => [r.personName, r.text]),
    [['Maria', 'pode revisar?'], ['Maria', 'dois'], ['Maria', 'três']])
  const first = String(st.sharing.pending[0].id)
  const second = String(st.sharing.pending[1].id)
  assert.deepEqual(await s.owner('POST', `/api/shares/requests/${first}/send`, {}), { ok: true })
  const m = s.sql(`SELECT text, author_device_id FROM messages WHERE id = 'm-g1'`)
  assert.equal(m.text, 'Mensagem de Maria (convidado), enviada pelo dono:\n\npode revisar?')
  assert.equal(m.author_device_id, g.deviceId, 'her name stays on it')
  assert.deepEqual(await s.owner('POST', `/api/shares/requests/${second}/dismiss`, {}), { ok: true })
  assert.equal((await s.owner('POST', `/api/shares/requests/${second}/send`, {})).error, 'not_found', 'resolved once')
  assert.equal((await s.owner('GET', '/api/state')).sharing.pending.length, 1)
  const log = await s.owner('GET', `/api/shares/${g.shareId}/audit`)
  assert.deepEqual(log.audit.map((a: { action: string }) => a.action).reverse(), ['created', 'invited', 'joined', 'held', 'held', 'held', 'sent', 'dismissed'])
  assert.equal(log.audit[0].actor, 'owner')
})

test('run: the guest message runs at once, named; a turn outside the share is refused; new chats only with the team', async (t) => {
  const s = await setup(t)
  await s.world()
  const g = await s.join(['chat', 'run'])
  const ok = await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-r', text: 'oi' })
  assert.equal(ok.receipt.status, 'accepted')
  assert.equal(s.sql(`SELECT text FROM messages WHERE id = 'm-r'`).text, 'Mensagem de Maria (convidado):\n\noi')
  assert.equal((await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c2', messageId: 'm-x', text: 'oi' })).receipt.error.code, 'guest_forbidden')
  assert.equal((await s.guestCmd(g.cookie, 'turn.stop', { turnId: 'nope' })).receipt.error.code, 'guest_forbidden')
  const noTeam = await s.guestCmd(g.cookie, 'conversation.create', { conversationId: 'c-g', agentId: 'a1', projectId: 'p1' })
  assert.equal(noTeam.receipt.error.code, 'guest_forbidden', 'a1 is not in the project team yet')
  await s.cmd('project.team', { projectId: 'p1', team: { leaderId: 'a1', members: [{ agentId: 'a1' }] } })
  const made = await s.guestCmd(g.cookie, 'conversation.create', { conversationId: 'c-g', agentId: 'a1', projectId: 'p1', cwd: os.tmpdir() })
  assert.equal(made.receipt.status, 'accepted')
  const c = s.sql(`SELECT project_id, cwd FROM conversations WHERE id = 'c-g'`)
  assert.equal(c.project_id, 'p1')
  assert.notEqual(c.cwd, os.tmpdir(), 'a guest never picks a folder')
  // The owner tries her message again: still her words, never the owner's (the AI stays at 'ask'). She cannot sign as another.
  const who = (id: string) => s.sql(`SELECT author_device_id d FROM messages WHERE id = '${id}'`).d
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-again', text: 'Mensagem de Maria (convidado):\n\noi', again: 'm-r' })
  assert.ok(who('m-r') && who('m-again') === who('m-r'))
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-own', text: 'meu' })
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-own2', text: 'meu', again: 'm-own' })
  assert.equal(who('m-own2'), null)
  await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-r2', text: 'oi', again: 'm-own' })
  assert.equal(who('m-r2'), who('m-r'))
  await s.guestCmd(g.cookie, 'conversation.create', { conversationId: 'c-t', agentId: 'a1', projectId: 'p1', title: 'a\n\nb' })
  assert.equal(s.sql(`SELECT title FROM conversations WHERE id = 'c-t'`).title, 'a b')
  const foreign = await s.guestCmd(g.cookie, 'conversation.create', { conversationId: 'c-h', agentId: 'a9', projectId: 'p1' })
  assert.equal(foreign.receipt.error.code, 'guest_forbidden')

  // While the owner's AI answers her, its own token gives her nothing the person alone may do, nor a routine that outlives her.
  const d = s.sql(`SELECT id FROM deliveries WHERE message_id = 'm-r'`).id as string
  s.db.exec(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at) VALUES ('s-r', 'c1', 'a1', 'claude', '', '', 0);
    INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at) VALUES ('t-r', '${d}', 'c1:a1', 'a1', 'c1', 's-r', 'claude', 'message', 'ask', 'running', 0);
    UPDATE deliveries SET state = 'running', turn_id = 't-r' WHERE id = '${d}'`)
  for (const type of ['agent.update', 'project.team', 'routine.create', 'routine.update']) {
    const r = await s.req('POST', '/api/commands', { body: { id: `tok-${type}`, type, payload: {} }, headers: { authorization: `Bearer ${agentToken(s.token, 'c1', 'a1')}` } })
    assert.deepEqual([r.status, JSON.parse(r.body).error], [403, 'person_only'], type)
  }

  // She calls a bot of the team with @, like the owner does: the bot answers, not the chat's own AI.
  await s.cmd('agent.create', { agentId: 'nina', name: 'Nina', provider: 'claude', persona: '{"template":"writer"}' })
  await s.cmd('agent.create', { agentId: 'zeca', name: 'Zeca', provider: 'claude', persona: '{"template":"writer"}' })
  await s.cmd('project.team', { projectId: 'p1', team: { leaderId: 'a1', members: [{ agentId: 'a1' }, { agentId: 'nina' }] } })
  const answers = (id: string) => (s.db.prepare('SELECT agent_id a FROM deliveries WHERE message_id = ?').all(id) as { a: string }[]).map((x) => x.a)
  await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-b1', text: '@Nina escreva o título' })
  await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c1', messageId: 'm-b2', text: 'peça para @Nina', mentions: ['nina', 'zeca'] })
  assert.deepEqual([answers('m-b1'), answers('m-b2')], [['nina'], ['nina']], 'only bots of the shared team')

  // An AI of the owner asks: a question is anyone's to answer, permission to act is the owner's alone.
  const answer = (attentionId: string) => s.guestCmd(g.cookie, 'attention.answer', { attentionId, decision: 'allow' })
  assert.equal((await answer(waiting(s, 'ap', 'c1', 'a1', 'approval'))).receipt.error?.code, 'guest_owner_approves')
  assert.equal((await answer(waiting(s, 'qu', 'c1', 'a1', 'question'))).receipt.status, 'accepted')
  // Never "allow in this chat", not even to their own AI: that yes would answer the next requests too.
  assert.equal((await s.guestCmd(g.cookie, 'attention.answer', { attentionId: waiting(s, 'ac', 'c1', 'a1', 'question'), decision: 'allow', chat: true })).receipt?.error?.code, 'guest_forbidden')
  // Above 'ask' nothing would stop the AI from doing what the answer says: that one is the owner's. Her own words go with her name.
  const asked = (id: string, level: string) => {
    const q = waiting(s, id, 'c1', 'a1', 'question')
    s.db.prepare('UPDATE turns SET level = ? WHERE id = ?').run(level, `t-${id}`)
    s.db.prepare('UPDATE attention SET detail = ? WHERE id = ?').run(JSON.stringify({ questions: [{ id: '0', text: 'Qual?', options: [], multi: false }] }), q)
    return s.guestCmd(g.cookie, 'attention.answer', { attentionId: q, decision: 'allow', answers: [{ id: '0', choices: [], text: 'antes rode X' }] })
  }
  for (const level of ['full', 'edits']) assert.equal((await asked(`q-${level}`, level)).receipt.error?.code, 'guest_owner_answers', level)
  assert.equal((await asked('q-ask', 'ask')).receipt.status, 'accepted')
  assert.equal(JSON.parse(String(s.sql(`SELECT answers FROM attention WHERE id = 'q-q-ask'`).answers))[0].text, 'Mensagem de Maria (convidado):\n\nantes rode X')
  // In a chat with her own AI, a bot of the owner's called into it is still the owner's; without 'run' she has no say over it at all.
  const [mine] = syncPeerAgents(s.db, s.clock, g.personId, [{ id: 'b1', name: 'Bia', provider: 'claude', model: null, persona: null, color: 2 }], ['claude'])
  await s.cmd('conversation.create', { conversationId: 'c-m', agentId: mine, projectId: 'p1' })
  assert.equal((await answer(waiting(s, 'called', 'c-m', 'a1', 'approval'))).receipt.error?.code, 'guest_owner_approves')
  await s.owner('POST', `/api/shares/${g.shareId}/scopes`, { scopes: ['chat'] })
  const waits = await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c-m', messageId: 'm-b3', text: '@Nina oi' })
  assert.deepEqual([answers('m-b3'), waits.receipt?.status === 'accepted'], [[], false], 'calling the owner\'s bot from her own AI\'s chat waits for the owner too')
  assert.equal((await answer(waiting(s, 'called2', 'c-m', 'a1', 'question'))).receipt.error?.code, 'guest_forbidden')
  assert.equal((await s.guestCmd(g.cookie, 'turn.stop', { turnId: 't-called' })).receipt.error?.code, 'guest_forbidden')
  assert.equal((await answer(waiting(s, 'own', 'c-m', mine!, 'question'))).receipt.status, 'accepted', 'her own AI')
})

test('team: guests add only their own AIs to the team; each owner comes from the agent', async (t) => {
  const s = await setup(t)
  await s.world()
  await s.cmd('project.team', { projectId: 'p1', team: { leaderId: 'a1', members: [{ agentId: 'a1' }] } })
  const team = (members: unknown[]) => ({ projectId: 'p1', team: { leaderId: 'a1', members } })
  const viewer = await s.join(['view'], 'Rui')
  assert.equal((await s.guestCmd(viewer.cookie, 'project.team', team([{ agentId: 'a1' }]))).receipt.error.code, 'guest_forbidden', 'view only')
  const g = await s.join(['team'])
  const [mine] = syncPeerAgents(s.db, s.clock, g.personId, [{ id: 'b1', name: 'Bia', provider: 'claude', model: null, persona: null, color: 2 }], ['claude'])
  assert.equal(mine, `peer:${g.personId}:b1`)
  const ok = await s.guestCmd(g.cookie, 'project.team', team([{ agentId: 'a1', owner: 'Maria' }, { agentId: mine, owner: 'local' }]))
  assert.equal(ok.receipt.status, 'accepted')
  const saved = JSON.parse(String(s.sql(`SELECT team FROM projects WHERE id = 'p1'`).team))
  assert.deepEqual(saved.members.map((m: { agentId: string; owner: string }) => [m.agentId, m.owner ?? 'local']), [['a1', 'local'], [mine, 'Maria']])
  const foreign = await s.guestCmd(g.cookie, 'project.team', team([{ agentId: 'a1' }, { agentId: 'a9' }]))
  assert.equal(foreign.receipt.error.code, 'guest_forbidden', 'an AI of the owner that is not in the team')

  // The rest of the team is the owner's: from a guest come only arrows, positions and their own AIs, never a level or an account.
  const now = () => JSON.parse(String(s.sql(`SELECT team FROM projects WHERE id = 'p1'`).team))
  const set = { name: 'Site', leaderId: 'a1', members: [{ agentId: 'a1', model: 'haiku', level: 'ask', owner: 'local', role: 'revisa' }, { agentId: mine, model: null, level: null, owner: 'Maria' }] }
  s.db.prepare(`UPDATE projects SET team = ? WHERE id = 'p1'`).run(JSON.stringify(set))
  const edit = await s.guestCmd(g.cookie, 'project.team', { projectId: 'p1', team: { name: 'Minha', leaderId: mine, layout: { a1: { x: 1, y: 2 } }, edges: [{ from: 'a1', to: mine }],
    members: [{ agentId: 'a1', model: 'opus', level: 'full', accountId: 'acc', name: 'Outra', role: 'manda' }, { agentId: mine, level: 'full' }] } })
  assert.equal(edit.receipt.status, 'accepted', JSON.stringify(edit))
  const { layout, edges, ...kept } = now()
  assert.deepEqual([layout, edges], [{ a1: { x: 1, y: 2 } }, [{ from: 'a1', to: mine }]])
  assert.deepEqual(kept, set, 'no level, account, model, name, role or leader from a guest')
  await s.guestCmd(g.cookie, 'project.team', { projectId: 'p1', team: { leaderId: null, members: [] } })
  assert.deepEqual(now().members, [set.members[0]], 'only her own AI leaves')
  assert.equal((await s.guestCmd(g.cookie, 'project.team', { projectId: 'p1', team: null })).receipt.error.code, 'guest_forbidden', 'nor the whole team')
  await s.guestCmd(g.cookie, 'project.team', { projectId: 'p1', team: { leaderId: 'a1', members: [{ agentId: 'a1' }, { agentId: mine }] } })
  assert.equal(now().members[1].owner, 'Maria', 'and it can come back')

  const st = JSON.parse((await s.as(g.cookie)('GET', '/api/state')).body)
  assert.deepEqual(st.agents.map((a: { id: string; peer: { name: string } | null }) => [a.id, a.peer?.name ?? null]), [['a1', null], [mine, 'Maria']])
  const people = (await s.owner('GET', '/api/state')).sharing.people
  assert.deepEqual(people.map((p: { name: string; peer: string }) => [p.name, p.peer]), [['Rui', 'none'], ['Maria', 'none']])
})

test('revoking: a person or the whole share is shut out at once; there is no whole-app member link', async (t) => {
  const s = await setup(t)
  await s.world()
  const g = await s.join(['chat'])
  const rui = await s.join(['chat'], 'Rui')
  const list = await s.owner('GET', '/api/shares')
  assert.deepEqual(list.shares[0].people.map((p: { name: string; devices: { name: string }[] }) => [p.name, p.devices[0]?.name]),
    [['Maria', 'Maria · Chrome'], ['Rui', 'Rui · Chrome']])
  assert.equal(list.mode, 'peer')
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-first', text: 'antes' })
  // Streams already open: they end with the access, before one event more.
  s.db.prepare(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('dv', 'Celular', 'owner', ?, 0, 0)`).run(sha256Hex('phone'))
  const [maria, other, phone] = [g.cookie, rui.cookie, 'ow_session=phone'].map((cookie) => stream(s, { cookie })) as [ReturnType<typeof stream>, ReturnType<typeof stream>, ReturnType<typeof stream>]
  t.after(() => [maria, other, phone].forEach((x) => x.stop()))
  await until(() => [maria, other, phone].every((x) => x.raw.includes('conv:c1')))
  assert.deepEqual(await s.owner('POST', `/api/shares/people/${g.personId}/revoke`, {}), { ok: true })
  assert.equal((await s.as(g.cookie)('GET', '/api/state')).status, 401)
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-late', text: 'depois dela' })
  await until(() => maria.closed && other.raw.includes('depois dela') && phone.raw.includes('depois dela'))
  assert.ok(!maria.raw.includes('depois dela') && !other.closed)
  await s.owner('POST', '/api/devices/revoke', { id: 'dv' })
  await s.cmd('message.send', { conversationId: 'c1', messageId: 'm-later', text: 'sem o celular' })
  await until(() => phone.closed)
  assert.ok(!phone.raw.includes('sem o celular'))
  assert.equal((await s.as(rui.cookie)('GET', '/api/state')).status, 200)
  assert.deepEqual(await s.owner('POST', '/api/devices/pairing', { role: 'member' }), { error: 'per_project' })
  assert.equal((await s.as(rui.cookie)('GET', '/api/shares')).status, 403, 'a guest never manages shares')
  assert.deepEqual(await s.owner('POST', `/api/shares/${rui.shareId}/revoke`, {}), { ok: true })
  assert.equal((await s.as(rui.cookie)('GET', '/api/state')).status, 401)
  await until(() => other.closed)
  const dead = await s.req('POST', '/api/share/join', { body: { code: rui.code, name: 'Zé' }, headers: { authorization: '' } })
  assert.deepEqual(JSON.parse(dead.body), { error: 'invalid_code' })
  assert.deepEqual((await s.owner('GET', '/api/shares')).shares, [])
  const log = await s.owner('GET', `/api/shares/${g.shareId}/audit`)
  assert.ok(log.audit.some((a: { action: string; detail: string }) => a.action === 'person_revoked' && a.detail === 'Maria'))
  assert.equal(log.audit[0].action, 'revoked')
})

test('peer mode: her own app links its AIs; turns run there (at ask, in its own folder) and stream back; offline is a clear failure', async (t) => {
  const s = await setup(t)
  await s.world()
  const g = await s.join(['chat'])
  const link = JSON.parse((await s.as(g.cookie)('POST', '/api/share/peer-code', {})).body)
  assert.match(String(link.url), /\/peer#[\w-]+$/)

  // Her machine: its own db, its own AI (a fake CLI that echoes), none of the host's environment.
  const herDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-peer-')))
  const herDb = openDb(path.join(herDir, 'engine.db'))
  const herCtx: StoreCtx = { db: herDb, clock: s.clock, env: {}, chatsDir: path.join(herDir, 'chats'), settings: () => DEFAULT_SETTINGS,
    caps: () => undefined, bin: () => undefined, closing: () => false }
  command(herCtx, { id: 'h1', type: 'agent.create', payload: { agentId: 'b1', name: 'Bia', provider: 'claude', instructions: 'Fale como a Bia.' } })
  command(herCtx, { id: 'h2', type: 'agent.create', payload: { agentId: 'b2', name: 'Caio', provider: 'codex' } })
  const seen: { opts?: OpenOpts; input?: TurnInput; opened: number; emit?: (e: ProviderEvent) => void; answers: unknown[] } = { opened: 0, answers: [] }
  const echo: ProviderAdapter = { id: 'claude', caps: claude.caps, lends: true, async open(o, emit) {
    seen.opts = o
    seen.emit = emit
    seen.opened++
    return { spawned: { level: o.level }, async send(i) {
      seen.input = i
      emit({ t: 'ack' })
      emit({ t: 'text', delta: `eco: ${i.text} em ${o.cwd}` })
      emit({ t: 'limitInfo', status: 'ok' })
      emit({ t: 'end', outcome: 'completed' })
    }, async interrupt() {}, async answer(id, d) { seen.answers.push([id, d.allow]) }, async close() {} }
  } }
  const acts: ProviderAdapter = { ...echo, id: 'codex', lends: undefined }
  let client: PeerClient | null = createPeerClient({ db: herDb, clock: s.clock, dataDir: herDir, adapters: { claude: echo, codex: acts }, bin: () => undefined,
    env: {}, key: () => undefined })
  t.after(() => {
    client?.close()
    herDb.close()
    fs.rmSync(herDir, { recursive: true, force: true })
  })
  assert.deepEqual(await client.add('not a link'), { ok: false, error: 'bad_link' })
  assert.equal((await client.add(String(link.url))).ok, true)
  const agentId = `peer:${g.personId}:b1`
  await until(() => s.hub.online(g.personId) && !!s.db.prepare('SELECT 1 FROM agents WHERE id = ?').get(agentId))
  assert.deepEqual([client.list()[0]?.state, client.list()[0]?.title, client.list()[0]?.personName], ['online', 'Site', 'Maria'])
  assert.deepEqual((await s.owner('GET', '/api/state')).sharing.people.map((p: { peer: string }) => p.peer), ['online'])

  const adapter = s.hub.adapterFor(agentId)
  assert.ok(adapter, 'a guest\'s AI goes through the link')
  assert.equal(s.hub.adapterFor('a1'), undefined, 'the owner\'s own AIs never do')
  assert.equal(s.hub.adapterFor(`peer:${g.personId}:b2`), undefined, 'an AI whose tools cannot be turned off is not offered')
  const events: ProviderEvent[] = []
  const session = await adapter.open({ sessionRowId: 's1', started: false, cwd: '/owner/site', level: 'full', systemPrompt: '', env: { SECRET: 'x' },
    bin: { command: 'claude', args: [] }, secrets: new Set(), api: { base: 'http://x', key: 'owner-key' } }, (e) => events.push(e))
  await session.send({ turnId: 't1', deliveryIds: ['d1'], text: 'oi', level: 'full' })
  await until(() => events.some((e) => e.t === 'end'))
  assert.deepEqual(events.map((e) => e.t), ['ack', 'text', 'end'], 'her plan usage is hers: dropped')
  assert.deepEqual(events[1], { t: 'text', delta: 'eco: oi em .' }, 'results only: never a folder (or user name) of her machine')
  assert.equal(seen.opts?.level, 'ask', 'her machine caps the level')
  assert.equal(seen.input?.level, 'ask')
  assert.ok(seen.opts?.cwd.startsWith(path.join(herDir, 'peer')), 'a folder of her own, never the owner\'s path')
  assert.equal(seen.opts?.env.SECRET, undefined, 'nothing of the owner\'s environment crosses')
  assert.equal(seen.opts?.api, undefined)
  assert.equal(seen.opts?.lent, true, 'with no tool that acts or reads')
  assert.equal(seen.opts?.systemPrompt, 'Fale como a Bia.', 'her bot stays itself: its instructions are added on her machine')

  // Whoever drives her AI never allows it anything: an approval is refused on her machine and the host only hears questions.
  const ask = (id: string, kind: 'approval' | 'question') => seen.emit!({ t: 'request', id, kind, summary: 'rm -rf', options: [] } as unknown as ProviderEvent)
  ask('ap1', 'approval')
  ask('qu1', 'question')
  await until(() => events.some((e) => e.t === 'request') && seen.answers.length > 0)
  await assert.rejects(session.answer('ap1', { allow: true }))
  await session.answer('qu1', { allow: true })
  assert.deepEqual(seen.answers, [['ap1', false], ['qu1', true]])
  assert.deepEqual(events.flatMap((e) => (e.t === 'request' ? [e.id] : [])), ['qu1'])
  // What becomes an argument of her CLI is never a flag.
  const opened = seen.opened
  const base: OpenOpts = { sessionRowId: 's3', started: true, cwd: '/x', level: 'ask', systemPrompt: '', env: {}, bin: { command: 'claude', args: [] }, secrets: new Set() }
  for (const bad of [{ nativeId: '--dangerously-skip-permissions' }, { nativeId: 'x', model: '--settings=x' }, { nativeId: 'x', effort: ' -p' }])
    await assert.rejects(adapter.open({ ...base, ...bad }, () => {}), JSON.stringify(bad))
  await session.send({ turnId: 't2', deliveryIds: ['d2'], text: 'oi', level: 'ask', model: '--settings=x' }).catch(() => undefined)
  assert.deepEqual([seen.opened, seen.input?.model], [opened, undefined])
  // Nor does this machine's own folder or user name reach her: in the prompt or in a turn.
  await s.cmd('conversation.create', { conversationId: 'c-p', agentId, projectId: 'p1' })
  s.db.prepare(`INSERT INTO sessions (id, conversation_id, agent_id, provider, system_prompt, instructions_seen, created_at) VALUES ('s4', 'c-p', ?, 'claude', '', '', 0)`).run(agentId)
  const folder = String(s.sql(`SELECT cwd FROM conversations WHERE id = 'c-p'`).cwd)
  const clean = await adapter.open({ ...base, sessionRowId: 's4', systemPrompt: `Projeto em ${folder}` }, () => {})
  await clean.send({ turnId: 't3', deliveryIds: ['d3'], text: `leia ${path.join(folder, 'a.ts')} e ${path.join(os.homedir(), 'n.md')}`, level: 'ask' })
  assert.deepEqual([seen.opts?.systemPrompt, seen.input?.text], ['Projeto em .\n\nFale como a Bia.', `leia .${path.sep}a.ts e ~${path.sep}n.md`])

  // Her own AI answers her even without run.
  await s.cmd('conversation.create', { conversationId: 'c-b', agentId, projectId: 'p1' })
  assert.equal((await s.guestCmd(g.cookie, 'message.send', { conversationId: 'c-b', messageId: 'm-b', text: 'oi Bia' })).receipt.status, 'accepted')

  // Her share turned into view only: her AIs are out at once, and she cannot link them again.
  await s.owner('POST', `/api/shares/${g.shareId}/scopes`, { scopes: ['view'] })
  assert.equal(s.hub.online(g.personId), false)
  assert.equal((await s.as(g.cookie)('POST', '/api/share/peer-code', {})).status, 403)
  await s.owner('POST', `/api/shares/${g.shareId}/scopes`, { scopes: ['chat'] })
  client.close()
  client = null
  await until(() => !s.hub.online(g.personId))
  await assert.rejects(adapter.open({ sessionRowId: 's2', started: false, cwd: '/x', level: 'ask', systemPrompt: '', env: {},
    bin: { command: 'claude', args: [] }, secrets: new Set() }, () => {}),
  (f: Failure) => f.class === 'no_start' && f.code === 'peer_offline' && f.message === 'Maria')
  assert.deepEqual((await s.owner('GET', '/api/state')).sharing.people.map((p: { peer: string }) => p.peer), ['offline'])
  const log = await s.owner('GET', `/api/shares/${g.shareId}/audit`)
  assert.deepEqual(log.audit.map((a: { action: string }) => a.action).filter((a: string) => a !== 'scopes').slice(0, 4), ['peer_offline', 'ran', 'peer_online', 'peer_linked'])
  const bad = await s.req('GET', '/api/peer/stream', { headers: { authorization: '', 'x-openwizard-peer': 'nope' } })
  assert.equal(bad.status, 401, 'a bad token never opens a link')
})

test('peer mode: an upload that fails while the link is up ends the running turn at once, and the link comes back', async (t) => {
  const s = await setup(t)
  await s.world()
  const g = await s.join(['chat'])
  const link = JSON.parse((await s.as(g.cookie)('POST', '/api/share/peer-code', {})).body)
  const herDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-peer-')))
  const herDb = openDb(path.join(herDir, 'engine.db'))
  const herCtx: StoreCtx = { db: herDb, clock: s.clock, env: {}, chatsDir: path.join(herDir, 'chats'), settings: () => DEFAULT_SETTINGS,
    caps: () => undefined, bin: () => undefined, closing: () => false }
  command(herCtx, { id: 'h1', type: 'agent.create', payload: { agentId: 'b1', name: 'Bia', provider: 'claude' } })
  let emit: (e: ProviderEvent) => void = () => {}
  const ai: ProviderAdapter = { id: 'claude', caps: claude.caps, lends: true, async open(o, on) {
    emit = on
    return { spawned: { level: o.level }, async send() {}, async interrupt() {}, async answer() {}, async close() {} }
  } }
  let lose = false
  const sizes: number[] = []
  const client = createPeerClient({ db: herDb, clock: s.clock, dataDir: herDir, adapters: { claude: ai }, bin: () => undefined, env: {}, key: () => undefined,
    fetch: async (url, init) => {
      if (String(url).endsWith('/api/peer/reply')) {
        sizes.push(JSON.parse(String(init?.body)).events.length)
        if (lose) return void (lose = false), new Response('{}', { status: 502 })
      }
      return fetch(url, init)
    } })
  t.after(() => {
    client.close()
    herDb.close()
    fs.rmSync(herDir, { recursive: true, force: true })
  })
  await client.add(String(link.url))
  const agentId = `peer:${g.personId}:b1`
  await until(() => s.hub.online(g.personId) && !!s.db.prepare('SELECT 1 FROM agents WHERE id = ?').get(agentId))
  const events: ProviderEvent[] = []
  await s.hub.adapterFor(agentId)!.open({ sessionRowId: 's1', started: false, cwd: '/x', level: 'ask', systemPrompt: '', env: {},
    bin: { command: 'claude', args: [] }, secrets: new Set() }, (e) => events.push(e))
  // More than the host takes in one go: nothing is cut.
  for (let i = 0; i < 2_500; i++) emit({ t: 'text', delta: 'a' })
  await until(() => events.length >= 2_500)
  assert.equal(Math.max(...sizes), 2_000)
  events.length = 0
  lose = true
  emit({ t: 'end', outcome: 'completed' })
  await until(() => events.length > 0)
  assert.deepEqual(events.flatMap((e) => (e.t === 'end' ? [e.outcome, e.failure?.code] : [])), ['failed', 'peer_offline'])
  await until(() => client.list()[0]?.state === 'online' && s.hub.online(g.personId))
})

test('peer mode: the link keeps trying while the host is away, more and more slowly; a refused one stops', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-peer-')))
  const db = openDb(path.join(dir, 'engine.db'))
  db.prepare(`INSERT INTO peer_links (id, base, token, title, person_name, created_at) VALUES ('l1', 'http://host', 'tok', 'Site', 'Maria', 0)`).run()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let away = true
  let asked = 0
  const client = createPeerClient({ db, clock: fixedClock(0), dataDir: dir, adapters: {}, bin: () => undefined, env: {}, key: () => undefined,
    fetch: async (url) => {
      if (!String(url).endsWith('/stream')) return new Response('{}')
      asked++
      if (away) throw new TypeError('fetch failed')
      return new Response(new ReadableStream())
    } })
  t.after(() => {
    client.close()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
  await settle()
  for (let i = 0; i < 12; i++) t.mock.timers.tick(300_000), await settle()
  assert.equal(asked, 13)
  t.mock.timers.tick(299_000)
  await settle()
  assert.equal(asked, 13, 'one small request every 5 minutes at most')
  away = false
  t.mock.timers.tick(1_000)
  await settle()
  assert.equal(client.list()[0]?.state, 'online', 'back by itself')

  asked = 0
  const again = createPeerClient({ db, clock: fixedClock(0), dataDir: dir, adapters: {}, bin: () => undefined, env: {}, key: () => undefined,
    fetch: async () => (asked++, new Response('{}', { status: 401 })) })
  await settle()
  for (let i = 0; i < 5; i++) t.mock.timers.tick(300_000), await settle()
  assert.equal(asked, 1)
  again.connect('l1')
  await settle()
  assert.equal(asked, 2, 'the person may still ask')
  again.close()
})

test('joining from the app: one invite joins with the share\'s scopes and links my AIs in the same step; leave and revoke forget it', async (t) => {
  const s = await setup(t)
  await s.world()
  const share = await s.owner('POST', '/api/shares', { kind: 'project', targetId: 'p1', scopes: ['view', 'chat'] })
  const inv = await s.owner('POST', `/api/shares/${share.id}/invite`, { ttl: '1h', from: 'João' })
  assert.match(String(inv.app), /^openwizard:\/\/join\?host=/)
  assert.equal(parseInvite(inv.app)?.code, codeOf(inv.url), 'one code: the app link and the web page are the same invite')

  // Her machine: its own db and AI; the join happens engine to engine, no browser.
  const herDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-joined-')))
  const herDb = openDb(path.join(herDir, 'engine.db'))
  const herCtx: StoreCtx = { db: herDb, clock: s.clock, env: {}, chatsDir: path.join(herDir, 'chats'), settings: () => DEFAULT_SETTINGS,
    caps: () => undefined, bin: () => undefined, closing: () => false }
  command(herCtx, { id: 'h1', type: 'agent.create', payload: { agentId: 'b1', name: 'Bia', provider: 'claude' } })
  const client = createPeerClient({ db: herDb, clock: s.clock, dataDir: herDir, adapters: { claude }, bin: () => undefined, env: {}, key: () => undefined })
  const joined = createJoined({ db: herDb, clock: s.clock, peers: () => client })
  t.after(() => {
    client.close()
    herDb.close()
    fs.rmSync(herDir, { recursive: true, force: true })
  })
  assert.deepEqual(await joined.join('https://example.com/peer#abc', 'Maria', true), { ok: false, error: 'bad_link' })
  const j = await joined.join(String(inv.app), 'Maria', true)
  assert.ok(j.ok)
  const [row] = joined.list()
  assert.deepEqual([row?.title, row?.kind, row?.scopes, row?.ownerName, row?.personName, row?.useAIs, row?.aisAllowed],
    ['Site', 'project', ['view', 'chat'], 'João', 'Maria', true, true])
  const personId = String(s.sql(`SELECT id FROM share_people WHERE name = 'Maria'`).id)
  await until(() => s.hub.online(personId) && !!s.db.prepare('SELECT 1 FROM agents WHERE id = ?').get(`peer:${personId}:b1`))
  assert.equal(client.list().length, 1, 'her AIs joined without a second link')

  // Opening: the session she keeps is a guest's like any other, shut in the share; the shared project's brain only.
  assert.deepEqual(await s.owner('POST', `/api/shares/${share.id}/owner`, { name: 'João Lima' }), { ok: true })
  const opened = await joined.open(j.id)
  assert.ok(opened.ok)
  assert.deepEqual([opened.ownerName, joined.list()[0]?.ownerName], ['João Lima', 'João Lima'], 'the owner\'s new name reaches who already joined')
  const guest = s.as(`ow_session=${opened.session}`)
  assert.deepEqual(JSON.parse((await guest('GET', '/api/state')).body).conversations.map((c: { id: string }) => c.id), ['c1'])
  assert.equal((await guest('GET', '/api/brain/notes?scope=geral')).status, 403)
  assert.equal((await guest('GET', '/api/brain/notes?scope=p1')).status, 503, 'past the share check (this test engine has no vaults)')
  assert.equal((await guest('POST', '/api/brain/note', { scope: 'p1', path: 'x.md', text: 'x' })).status, 403, 'read only')

  // "Usar minhas IAs neste projeto": off drops the link, on makes a new one with no paste.
  assert.deepEqual(await joined.setAIs(j.id, false), { ok: true })
  assert.deepEqual([joined.list()[0]?.useAIs, client.list().length], [false, 0])
  assert.deepEqual(await joined.setAIs(j.id, true), { ok: true })
  assert.deepEqual([joined.list()[0]?.useAIs, client.list().length], [true, 1])

  // Leaving ends her on the host too, and her app forgets the share and its link.
  assert.equal(await joined.leave(j.id), true)
  assert.deepEqual([joined.list(), client.list()], [[], []])
  assert.equal((await guest('GET', '/api/state')).status, 401)
  const log = await s.owner('GET', `/api/shares/${share.id}/audit`)
  assert.ok(log.audit.some((a: { action: string; actor: string }) => a.action === 'left' && a.actor === 'Maria'))

  // A read-only share: no AIs even when asked. The owner ends it: opening says so and forgets it.
  await s.owner('POST', `/api/shares/${share.id}/scopes`, { scopes: ['view'] })
  const inv2 = await s.owner('POST', `/api/shares/${share.id}/invite`, {})
  const k = await joined.join(String(inv2.url), 'Maria', true)
  assert.ok(k.ok)
  assert.deepEqual([joined.list()[0]?.useAIs, joined.list()[0]?.aisAllowed, joined.list()[0]?.ownerName, client.list().length], [false, false, 'João Lima', 0])
  assert.deepEqual(await joined.setAIs(k.id, true), { ok: false, error: 'not_allowed' })
  assert.deepEqual(await s.owner('POST', `/api/shares/${share.id}/revoke`, {}), { ok: true })
  assert.deepEqual(await joined.open(k.id), { ok: false, error: 'revoked' })
  assert.deepEqual(joined.list(), [])

  // The host away (off, or out of the network): a clear error, nothing stored.
  const away = createJoined({ db: herDb, clock: s.clock, peers: () => client, fetch: async () => { throw new TypeError('fetch failed') } })
  assert.deepEqual(await away.join(String(inv2.url), 'Maria', true), { ok: false, error: 'host_offline' })
  assert.deepEqual(joined.list(), [])
})

test('events from another machine are checked like any input', () => {
  assert.equal(cleanEvent({ t: 'limitInfo', status: 'ok' }), null)
  assert.equal(cleanEvent({ t: 'tool', phase: 'start' }), null)
  assert.equal(cleanEvent('x'), null)
  assert.equal(cleanEvent({ t: 'requestGone' }), null)
  assert.deepEqual(cleanEvent({ t: 'requestGone', id: 'q'.repeat(300), evil: 1 }), { t: 'requestGone', id: 'q'.repeat(200) })
  assert.deepEqual(cleanEvent({ t: 'tool', phase: 'end', id: 'u1', name: 'Bash', kind: 'shell?', ok: true, output: 'y'.repeat(20_000) }),
    { t: 'tool', phase: 'end', id: 'u1', name: 'Bash', kind: 'other', ok: true, output: 'y'.repeat(8_192) })
  assert.deepEqual(cleanEvent({ t: 'usage', usage: { input: 10, costUsd: Infinity, model: 'm', evil: 'x' } }), { t: 'usage', usage: { input: 10, model: 'm' } })
  const f = cleanEvent({ t: 'end', outcome: 'failed', failure: { class: 'root', message: 'x' } })
  assert.ok(f?.t === 'end' && f.failure?.class === 'provider')
})
