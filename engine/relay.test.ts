// Sharing through the relay, end to end on this machine: a host engine and a guest engine, each with its own db, talk only
// through the local dev relay (relay/dev.ts, the same protocol as the hosted one). JSON answers are read untyped, as in
// shares.test.ts.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { startDevRelay } from '../relay/dev.js'
import { base32, formatCode, RELAY_CLOSE, RELAY_LIMITS, ROOM_LEN } from '../shared/relay.js'
import { parseInvite } from '../shared/share.js'
import { type ApiEngine, makeApi } from './api.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { createJoined } from './joined.js'
import { DEFAULT_SETTINGS } from './model.js'
import { createRelay } from './relay.js'
import { startServer } from './server.js'
import { command, conversationSnapshot, state, type StoreCtx, usageReport } from './store.js'

const until = async (ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** The dev relay (every frame it pipes kept), a host engine on it with projects p1 (Site) and p2 (App), and a guest engine. */
async function setup(t: test.TestContext) {
  // Undone last made, first undone: each db closes before its folder goes (Windows will not remove an open file), the relay last.
  const undo: (() => unknown)[] = []
  t.after(async () => {
    for (const f of undo.reverse()) await f()
  })
  const tmp = (name: string) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)))
    undo.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    return dir
  }
  const frames: Buffer[] = []
  const hub = await startDevRelay({ tap: (f) => frames.push(Buffer.from(f)) })
  undo.push(() => hub.close())
  const clock = fixedClock(Date.now())

  const dir = tmp('engine-relay-host-')
  const db = openDb(path.join(dir, 'engine.db'))
  const ctx: StoreCtx = { db, clock, env: {}, chatsDir: path.join(dir, 'chats'), settings: () => DEFAULT_SETTINGS,
    caps: () => undefined, bin: () => undefined, closing: () => false }
  const engine: ApiEngine = { db, clock, command: (c, auth) => command(ctx, c, auth), state: () => state(ctx),
    snapshot: (id, before) => conversationSnapshot(ctx, id, before), usage: (q) => usageReport(ctx, q) }
  let port = 0
  const relay = createRelay({ db, clock, url: () => hub.url, target: () => (port ? `http://127.0.0.1:${port}` : null) })
  const api = makeApi(engine, { relay })
  const token = randomBytes(32).toString('base64url')
  const srv = await startServer({ port: 0, uiDir: dir, api: api.handle, token, authenticateCookie: api.authenticateCookie })
  port = srv.port
  undo.push(() => {
    relay.close()
    api.close()
    srv.server.close()
    srv.server.closeAllConnections()
    db.close()
  })
  const owner = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { authorization: `Bearer ${token}`,
      ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) })
    return JSON.parse(await r.text())
  }
  let n = 0
  const cmd = (type: string, payload: unknown) => owner('POST', '/api/commands', { id: `k${++n}`, type, payload })
  await cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' })
  await cmd('conversation.create', { conversationId: 'c1', agentId: 'a1', cwd: path.join(dir, 'site') })
  await cmd('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' })
  await cmd('conversation.create', { conversationId: 'c2', agentId: 'a1', cwd: path.join(dir, 'app') })
  await cmd('project.create', { projectId: 'p2', name: 'App', conversationId: 'c2' })
  await cmd('message.send', { conversationId: 'c2', messageId: 'm-secret', text: 'segredo do dono' })

  const herDir = tmp('engine-relay-guest-')
  const herDb = openDb(path.join(herDir, 'engine.db'))
  const herRelay = createRelay({ db: herDb, clock, url: () => hub.url, target: () => null })
  const joined = createJoined({ db: herDb, clock, peers: () => undefined, relay: herRelay })
  undo.push(() => {
    herRelay.close()
    herDb.close()
  })
  /** Shares a project and makes an invite; the share id and the invite. */
  const invite = async (targetId: string, scopes: string[] = ['view', 'chat']) => {
    clock.advance(1)
    const share = await owner('POST', '/api/shares', { kind: 'project', targetId, scopes })
    const inv = await owner('POST', `/api/shares/${share.id}/invite`, { ttl: '1h', from: 'João' })
    return { shareId: String(share.id), code: String(inv.code), app: String(inv.app), url: String(inv.url), relay: inv.relay }
  }
  return { hub, frames, clock, db, relay, owner, joined, herRelay, herDb, invite }
}

test('an invite goes through the relay: short code, app link with the code only, a guest shut in the project', async (t) => {
  const s = await setup(t)
  const inv = await s.invite('p1')
  assert.equal(inv.relay, true)
  assert.match(inv.code, /^OW(-[0-9A-Z]{4}){4}$/)
  assert.equal(inv.code.replace(/-/g, '').slice(2, 10), s.relay.host.room(), 'the code names this host\'s room')
  assert.deepEqual(parseInvite(inv.app), { relay: s.hub.url, code: inv.code }, 'the app link carries the code, never the host\'s address')
  assert.ok(inv.url.endsWith(`/join#${inv.code}`), 'the web page at the host\'s address is the same invite')
  await until(() => s.relay.host.state() === 'online')
  assert.equal((await s.owner('GET', '/api/shares')).relay, 'online')

  // Her app: the code typed by hand (lower case, spaces) is enough.
  const typed = inv.code.toLowerCase().replace(/-/g, ' ')
  const j = await s.joined.join(typed, 'Maria', false)
  assert.ok(j.ok, JSON.stringify(j))
  const [row] = s.joined.list()
  assert.deepEqual([row?.title, row?.ownerName, row?.personName, row?.via], ['Site', 'João', 'Maria', 'relay'])
  assert.match(String(row?.base), /^owrelay:\/\//)
  assert.deepEqual(await s.joined.join(inv.code, 'Rui', false), { ok: false, error: 'used_code' }, 'one use, through the relay too')

  // Opening: a loopback address for the window that serves the host through the tunnel, with her session only.
  const opened = await s.joined.open(j.id)
  assert.ok(opened.ok)
  assert.match(opened.base, /^http:\/\/127\.0\.0\.1:\d+$/)
  const as = (p: string, init: RequestInit = {}) => fetch(`${opened.base}${p}`, { ...init,
    headers: { cookie: `ow_session=${opened.session}`, 'x-openwizard': '1', ...(init.body !== undefined && { 'content-type': 'application/json' }) } })
  const st = JSON.parse(await (await as('/api/state')).text())
  assert.deepEqual(st.conversations.map((c: { id: string }) => c.id), ['c1'], 'only the shared project')
  assert.equal(st.caller.guest.via, 'relay')
  assert.equal((await as('/api/brain/notes?scope=geral')).status, 403, 'the owner\'s own brain stays out')
  const pair = await s.herRelay.client.fetch(`${row?.base}/api/pair/start`, { method: 'POST', body: '{}' })
  assert.equal(pair.status, 403, 'pairing a device of the owner never goes through the relay')
  for (const p of ['/x/../api/pair/redeem', '/%2e/api/pair/redeem', '/api/./pair/redeem', '/x/%2E%2e/hooks/r1/abc', '/\\example.invalid/api/state'])
    assert.equal((await s.herRelay.client.fetch(`${row?.base}${p}`, { method: 'POST', body: '{}' })).status, 403, `nor written as ${p}`)
  assert.ok([401, 403].includes((await fetch(`${opened.base}/api/state`, { headers: { 'x-openwizard': '1' } })).status), 'no session, no entry')

  // Everything the relay piped: no request, title, name, cookie or reply readable in it.
  assert.ok(s.frames.length > 4)
  const all = Buffer.concat(s.frames)
  for (const plain of ['Site', 'Maria', 'João', 'segredo', '/api/', 'ow_session', opened.session, inv.code, inv.code.slice(-9)])
    assert.equal(all.includes(Buffer.from(plain, 'utf8')), false, `the relay saw "${plain}"`)

  // Leaving ends her on the host (through the relay) and drops the tunnel.
  assert.equal(await s.joined.leave(j.id), true)
  assert.equal(s.joined.list().length, 0)
  assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM share_people WHERE name = 'Maria' AND revoked_at IS NULL`).get()?.n, 0)
})

test('through the relay: unknown, expired and revoked codes are refused; host away and relay down are told apart', async (t) => {
  const s = await setup(t)
  const site = await s.invite('p1')
  const app = await s.invite('p2')
  await until(() => s.relay.host.state() === 'online')

  assert.deepEqual(await s.joined.join(formatCode(s.relay.host.room(), 'ZZZZZZZZ'), 'Maria', false), { ok: false, error: 'invalid_code' },
    'a guessed code: the host does not know it')
  assert.deepEqual(await s.owner('POST', `/api/shares/${app.shareId}/revoke`, {}), { ok: true })
  assert.deepEqual(await s.joined.join(app.code, 'Maria', false), { ok: false, error: 'invalid_code' }, 'the share was ended')
  s.clock.advance(2 * 3_600_000)
  assert.deepEqual(await s.joined.join(site.code, 'Maria', false), { ok: false, error: 'expired_code' })
  assert.deepEqual(s.joined.list(), [], 'nothing kept from a refused code')

  // The last share ended: the host leaves the relay, and a code finds nobody there.
  const late = await s.invite('p1')
  await until(() => s.relay.host.state() === 'online')
  assert.deepEqual(await s.owner('POST', `/api/shares/${late.shareId}/revoke`, {}), { ok: true })
  assert.equal(s.relay.host.state(), 'off')
  assert.deepEqual(await s.joined.join(late.code, 'Maria', false), { ok: false, error: 'host_offline' })

  // With someone in it, the host stays to say it ended: her app forgets the share instead of calling the machine off.
  const last = await s.invite('p1')
  await until(() => s.relay.host.state() === 'online')
  const j = await s.joined.join(last.app, 'Maria', false)
  assert.ok(j.ok)
  assert.deepEqual(await s.owner('POST', `/api/shares/${last.shareId}/revoke`, {}), { ok: true })
  assert.deepEqual(await s.joined.open(j.id), { ok: false, error: 'revoked' })
  assert.deepEqual(s.joined.list(), [])
  s.clock.advance(8 * 86_400_000)
  s.relay.host.sync()
  assert.equal(s.relay.host.state(), 'off', 'a week later there is nobody left to tell')

  // No relay to reach: not the same as the host being away.
  const down = createJoined({ db: s.herDb, clock: s.clock, peers: () => undefined,
    relay: createRelay({ db: s.herDb, clock: s.clock, url: () => 'ws://127.0.0.1:1', target: () => null }) })
  assert.deepEqual(await down.join(late.code, 'Maria', false), { ok: false, error: 'relay_unavailable' })
  const none = createJoined({ db: s.herDb, clock: s.clock, peers: () => undefined })
  assert.deepEqual(await none.join(late.code, 'Maria', false), { ok: false, error: 'relay_unavailable' }, 'no relay set')
})

test('a room belongs to the first token that opened it, not to another one whose hash starts the same', async (t) => {
  const [mine, other] = ['t210179', 't1692729'] // found by search: the same first 40 bits of sha256
  const room = (token: string) => base32(createHash('sha256').update(token).digest(), ROOM_LEN)
  assert.equal(room(mine), room(other))
  const hub = await startDevRelay()
  t.after(() => hub.close())
  const host = (token: string) => new Promise<string>((resolve) => {
    const ws = new WebSocket(`${hub.url}/host/${room(mine)}`)
    ws.onopen = () => ws.send(JSON.stringify({ t: 'host', token }))
    ws.onmessage = (m) => { resolve(String(m.data)); ws.close() }
    ws.onclose = (e) => resolve(String(e.code))
  })
  const ready = JSON.stringify({ t: 'ready' })
  assert.equal(await host(mine), ready)
  assert.equal(await host(other), String(RELAY_CLOSE.bad), 'also while the owner is away')
  assert.equal(await host(mine), ready)
})

test('the hosted relay holds the same limits and close codes as the dev relay', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'relay', 'worker.js'), 'utf8')
  // `name: 256 * 1024` and the like: a product of plain numbers.
  const num = (key: string) => {
    const m = new RegExp(`\\b${key}: ([\\d_ *]+)`).exec(src)
    return m ? m[1]!.split('*').reduce((a, x) => a * Number(x.replace(/_/g, '').trim()), 1) : NaN
  }
  for (const [k, v] of Object.entries(RELAY_LIMITS)) assert.equal(num(k), v, k)
  for (const [k, v] of Object.entries(RELAY_CLOSE)) assert.equal(num(k), v, k)
})

test('a revoked guest is shut out of the tunnel and the app forgets the share', async (t) => {
  const s = await setup(t)
  const keep = await s.invite('p2') // another live share keeps the host on the relay
  const inv = await s.invite('p1')
  assert.ok(keep.code)
  await until(() => s.relay.host.state() === 'online')
  const j = await s.joined.join(inv.app, 'Maria', false)
  assert.ok(j.ok)
  assert.ok((await s.joined.open(j.id)).ok)
  assert.deepEqual(await s.owner('POST', `/api/shares/${inv.shareId}/revoke`, {}), { ok: true })
  s.herRelay.client.forget(String(s.joined.list()[0]?.base)) // the open tunnel too: the next one must say hello again
  assert.deepEqual(await s.joined.open(j.id), { ok: false, error: 'revoked' })
  assert.deepEqual(s.joined.list(), [])
})
