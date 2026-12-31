// Sharing through the relay, end to end on this machine: a host engine and a guest engine, each with its own db, talk only
// through the local dev relay (relay/dev.ts, the same protocol as the hosted one). JSON answers are read untyped, as in
// shares.test.ts.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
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
import { lanIps } from './lan.js'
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

/** fetch for the window's address: a browser takes any *.localhost to this computer, Node asks the DNS. */
const page = (url: string, init: RequestInit = {}): Promise<Response> => new Promise((ok, no) => {
  const u = new URL(url)
  http.request({ agent: false, host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: init.method ?? 'GET', headers: { host: u.host, ...(init.headers as Record<string, string>) } }, (r) => {
    const parts: Buffer[] = []
    r.on('data', (d: Buffer) => parts.push(d))
    r.on('end', () => ok(new Response(Buffer.concat(parts), { status: r.statusCode ?? 0 })))
  }).on('error', no).end(init.body as string | undefined)
})

/** The dev relay (every frame it pipes kept), a host engine on it with projects p1 (Site) and p2 (App), and a guest engine. */
async function setup(t: test.TestContext, lan?: () => boolean) {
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
  const relay = createRelay({ db, clock, url: () => (lan ? '' : hub.url), ...(lan && { lan }), target: () => (port ? `http://127.0.0.1:${port}` : null) })
  const api = makeApi(engine, { relay })
  const token = randomBytes(32).toString('base64url')
  const srv = await startServer({ port: 0, uiDir: dir, api: api.handle, token, authenticateCookie: api.authenticateCookie })
  port = srv.port
  const seen: string[] = []
  srv.server.prependListener('request', (r: http.IncomingMessage) => void seen.push(`${r.method} ${r.url}`))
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
  const herRelay = createRelay({ db: herDb, clock, url: () => (lan ? '' : hub.url), target: () => null })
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
    return { shareId: String(share.id), code: String(inv.code), app: String(inv.app), url: String(inv.url), relay: inv.relay, lan: inv.lan }
  }
  return { seen, hub, frames, clock, db, relay, owner, joined, herRelay, herDb, invite }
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
  assert.match(opened.base, /^http:\/\/s-[0-9a-f]{12}\.localhost:\d+$/, 'an address of its own: cookies and workers of one share never reach another, nor the local app')
  for (const h of ['127.0.0.1', 'localhost', 's-000000000000.localhost'])
    assert.equal((await page(opened.base, { headers: { host: `${h}:${new URL(opened.base).port}` } })).status, 403, `not as ${h}`)
  const as = (p: string, init: RequestInit = {}) => page(`${opened.base}${p}`, { ...init,
    headers: { cookie: `ow_session=${opened.session}`, 'x-openwizard': '1', ...(init.body !== undefined && { 'content-type': 'application/json' }) } })
  const st = JSON.parse(await (await as('/api/state')).text())
  assert.deepEqual(st.conversations.map((c: { id: string }) => c.id), ['c1'], 'only the shared project')
  assert.equal(st.caller.guest.via, 'relay')
  assert.equal((await as('/api/brain/notes?scope=geral')).status, 403, 'the owner\'s own brain stays out')
  const pair = await s.herRelay.client.fetch(`${row?.base}/api/pair/start`, { method: 'POST', body: '{}' })
  assert.equal(pair.status, 403, 'pairing a device of the owner never goes through the relay')
  for (const p of ['/x/../api/pair/redeem', '/%2e/api/pair/redeem', '/api/./pair/redeem', '/x/%2E%2e/hooks/r1/abc', '/\\example.invalid/api/state'])
    assert.equal((await s.herRelay.client.fetch(`${row?.base}${p}`, { method: 'POST', body: '{}' })).status, 403, `nor written as ${p}`)
  assert.ok([401, 403].includes((await page(`${opened.base}/api/state`, { headers: { 'x-openwizard': '1' } })).status), 'no session, no entry')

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

test('the host keeps trying a relay it cannot reach while something is shared, at most every 5 minutes', async (t) => {
  const s = await setup(t)
  await s.invite('p1')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let tried = 0
  const real = globalThis.WebSocket
  t.after(() => void (globalThis.WebSocket = real))
  globalThis.WebSocket = class { constructor() { tried++; throw new Error('no network') } } as unknown as typeof WebSocket
  const relay = createRelay({ db: s.db, clock: s.clock, url: () => 'ws://127.0.0.1:1', target: () => 'http://127.0.0.1:1' })
  relay.host.sync()
  for (let i = 0; i < 20; i++) t.mock.timers.tick(300_000)
  assert.equal(tried, 21)
  relay.close()
  t.mock.timers.tick(300_000)
  assert.equal(tried, 21)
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

test('on the same network this computer is the relay: only when allowed, only for the shared project, gone when turned off', async (t) => {
  if (!lanIps().length) return t.skip('this machine is on no private network')
  let on = false
  const s = await setup(t, () => on)
  const none = await s.invite('p1')
  assert.deepEqual([none.relay, none.lan], [false, undefined], 'off by default: no invite leaves this computer')

  on = true
  const inv = await s.invite('p1', ['view', 'chat', 'run'])
  assert.equal(inv.relay, true)
  const to = parseInvite(inv.lan)
  assert.deepEqual(to, parseInvite(inv.app), 'the clickable link and the app link are the same invite')
  assert.ok(to && 'relay' in to)
  const at = new URL(to.relay)
  assert.ok(lanIps().includes(at.hostname), 'the link has this computer\'s address on its network')

  // Nothing of the app answers on that port, only the encrypted pipe of this host's room; and only this computer is its host.
  assert.equal((await fetch(`http://${at.host}/api/state`)).status, 404)
  assert.equal((await fetch(`http://${at.host}/api/share/join`, { method: 'POST', body: '{}' })).status, 404)
  const refused = (p: string) => new Promise<boolean>((resolve) => {
    const w = new WebSocket(`ws://${at.host}${p}`)
    w.addEventListener('open', () => (w.close(), resolve(false)))
    w.addEventListener('error', () => resolve(true))
  })
  assert.ok(await refused(`/host/${s.relay.host.room()}`), 'another computer cannot pose as the host')
  assert.ok(await refused('/join/00000000'), 'no other room')

  assert.equal((await fetch(`http://${at.host}/`)).headers.get('connection'), 'close', 'a visit does not keep a place')
  const web = net.connect({ port: Number(at.port), host: '127.0.0.1' })
  web.on('error', () => { /* reset */ })
  let answer = ''
  web.on('data', (d) => (answer += d))
  web.write(`GET /join/${s.relay.host.room()} HTTP/1.1\r\nHost: x\r\nOrigin: https://example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\n\r\n`)
  await new Promise((ok) => web.once('close', ok))
  assert.equal(answer, '', 'a web page open in the browser is not a guest')
  for (let i = 0; i < 5; i++) { // refused, and gone at the same moment: the app stays up
    const rude = net.connect({ port: Number(at.port), host: '127.0.0.1' })
    rude.on('error', () => { /* reset */ })
    await new Promise<void>((ok) => rude.once('connect', ok))
    rude.write(`GET /join/${s.relay.host.room()} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`)
    setTimeout(() => rude.resetAndDestroy(), i)
    await new Promise<void>((ok) => rude.once('close', () => ok()))
  }

  await until(() => s.relay.host.state() === 'online')
  const r = await s.joined.join(String(inv.lan), 'Maria', false)
  assert.ok(r.ok, JSON.stringify(r))
  assert.equal(s.joined.list()[0]!.via, 'direct')
  const open = await s.joined.open(r.id)
  assert.ok(open.ok)
  const get = (p: string) => page(`${open.base}${p}`, { headers: { cookie: `ow_session=${open.session}`, 'x-openwizard': '1' } })
  const seen = await (await get('/api/state')).text()
  assert.ok(seen.includes('Site') && !seen.includes('"App"') && !seen.includes('segredo'), 'the shared project and nothing else')
  assert.notEqual((await get('/api/conversations/c2')).status, 200)
  assert.notEqual((await get('/api/shares')).status, 200)
  await s.owner('POST', '/api/commands', { id: 'team', type: 'project.team', payload: { projectId: 'p1', team: { leaderId: 'a1', members: [{ agentId: 'a1' }] } } }) // a guest starts chats with the project's team
  const made = await (await page(`${open.base}/api/commands`, { method: 'POST', headers: { cookie: `ow_session=${open.session}`, 'x-openwizard': '1',
    'content-type': 'application/json' }, body: JSON.stringify({ id: 'g1', type: 'conversation.create', payload: { conversationId: 'g1', agentId: 'a1', projectId: 'p1' } }) })).text()
  assert.ok(made.includes('"accepted"') && !made.includes('cwd') && !made.includes('engine-relay-host'), `no folder of this computer in the answer: ${made}`)

  on = false
  s.relay.host.sync()
  await until(() => s.relay.url() === '')
  await assert.rejects(fetch(`http://${at.host}/`), 'the port is closed')
  assert.deepEqual(await s.joined.open(r.id), { ok: false, error: 'host_offline' })
  assert.equal(s.joined.list().length, 1, 'away is not revoked')

  on = true
  assert.equal(new URL((await s.relay.addresses())[0]!).host, at.host, 'the same address as before')
  await until(() => s.relay.host.state() === 'online')
  assert.ok((await s.joined.open(r.id)).ok, 'back with no new invite')
})

test('turned off while it was still opening, the network relay does not stay open', async (t) => {
  let on = true
  const s = await setup(t, () => on)
  on = false
  await s.invite('p1')
  on = true
  s.relay.host.sync()
  await null // it starts opening
  await null
  on = false
  s.relay.host.sync()
  const port = () => (s.db.prepare("SELECT value v FROM kv WHERE key = 'lan.port'").get() as { v: string } | undefined)?.v
  await until(() => !!port())
  await new Promise((r) => setTimeout(r, 300))
  await assert.rejects(fetch(`http://127.0.0.1:${port()}/`), 'the port is closed')
  assert.notEqual(s.relay.host.state(), 'online')
})

test('a malformed request from a guest ends that request, not the host', async (t) => {
  const s = await setup(t)
  const inv = await s.invite('p1')
  await until(() => s.relay.host.state() === 'online')
  assert.ok((await s.joined.join(inv.app, 'Maria', false)).ok)
  const base = String(s.joined.list()[0]?.base)
  await assert.rejects(s.herRelay.client.fetch(`${base}/api/state`, { headers: { accept: 'a\u0001b' } }))
  assert.equal((await s.herRelay.client.fetch(`${base}/api/share/me`)).status, 401, 'the same tunnel still answers')

  // Bytes past the end of a request are never read as another one, whatever length she declares.
  const hidden = 'POST /api/pair/redeem HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\n'
  for (const [method, headers] of [['POST', { 'content-length': '0' }], ['GET', {}], ['DELETE', {}]] as const) {
    await s.herRelay.client.fetch(`${base}/api/share/me`, { method, headers, body: hidden }).then((r) => r.text(), () => '')
    await s.herRelay.client.fetch(`${base}/api/share/me`)
  }
  assert.ok(s.seen.length > 4)
  assert.deepEqual(s.seen.filter((x) => x.includes('/pair/')), [])
})

test('an address per network: real ones first, never those of virtual machines or the internet', () => {
  const a = (address: string, internal = false) => [{ address, internal, family: 'IPv4', netmask: '', mac: '', cidr: null }] as never
  assert.deepEqual(lanIps({ lo: a('127.0.0.1', true), 'vEthernet (WSL)': a('172.20.0.1'), Ethernet: a('169.254.1.1'), 'Wi-Fi': a('192.168.0.9'),
    Tailscale: a('100.90.1.2'), 'Radmin VPN': a('26.3.4.5'), public: a('8.8.4.4') }), ['192.168.0.9', '100.90.1.2', '26.3.4.5', '169.254.1.1'])
})

test('a stranger on the network cannot fill this computer: endless pieces, unread answers, connections kept open', async (t) => {
  const token = 'host-token-of-this-test'
  const room = base32(createHash('sha256').update(token).digest(), ROOM_LEN)
  const hub = await startDevRelay({ lan: { room, from: () => true }, limits: { frameBytes: 4096, helloMs: 300, guestBytesPerMinute: 32_000 } })
  t.after(() => hub.close())
  const host = new WebSocket(`${hub.url}/host/${room}`)
  await new Promise((ok) => host.addEventListener('open', ok, { once: true }))
  const ready = new Promise((ok) => host.addEventListener('message', ok, { once: true }))
  host.send(JSON.stringify({ t: 'host', token }))
  await ready
  /** A raw guest that never closes by itself; `ended` resolves when this computer let go of the socket. */
  const guest = async () => {
    const sock = net.connect({ port: Number(new URL(hub.url).port), host: '127.0.0.1', allowHalfOpen: true })
    sock.on('error', () => { /* reset: the point */ })
    let closed = false
    sock.once('close', () => (closed = true))
    sock.write(`GET /join/${room} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`)
    await new Promise((ok) => sock.once('data', ok))
    return { sock, ended: (ms?: number) => until(() => closed, ms) }
  }
  const frame = (b0: number, body: Buffer) => {
    const h = Buffer.alloc(8) // a zero mask: the body goes as it is
    h[0] = b0
    h[1] = 0x80 | 126
    h.writeUInt16BE(body.length, 2)
    return Buffer.concat([h, body])
  }
  const pieces = await guest()
  pieces.sock.resume()
  let last = Buffer.alloc(0)
  pieces.sock.on('data', (d) => (last = Buffer.concat([last, d])))
  pieces.sock.write(frame(0x02, Buffer.alloc(3000)))
  pieces.sock.write(frame(0x00, Buffer.alloc(3000)))
  await until(() => last.length >= 4, 3000)
  assert.equal(last.readUInt16BE(2), RELAY_CLOSE.tooBig, 'refused as soon as the pieces pass one frame, not when they end')

  const deaf = await guest() // greets, asks for echoes and never reads them
  deaf.sock.pause()
  deaf.sock.write(frame(0x82, Buffer.from('OWR1')))
  const pings = Buffer.concat(Array(2000).fill(Buffer.concat([Buffer.from([0x89, 0x80 | 125, 0, 0, 0, 0]), Buffer.alloc(125)])))
  for (let i = 0; i < 100; i++) deaf.sock.write(pings)
  await new Promise((ok) => deaf.sock.write(Buffer.alloc(1), ok)) // sent, or refused
  deaf.sock.resume() // only now does it notice
  const quiet = await guest() // says nothing, and ignores the goodbye
  quiet.sock.resume()
  const poke = setInterval(() => quiet.sock.write(Buffer.alloc(1)), 100) // a closed place answers with a reset
  t.after(() => clearInterval(poke))
  await Promise.all([deaf.ended(5000), quiet.ended(5000)])

  const greedy = await guest() // too much in a minute: only they go
  greedy.sock.resume()
  greedy.sock.write(frame(0x82, Buffer.from('OWR1')))
  for (let i = 0; i < 12; i++) greedy.sock.write(frame(0x82, Buffer.alloc(3000)))
  const heavy = setInterval(() => greedy.sock.write(Buffer.alloc(1)), 100)
  t.after(() => clearInterval(heavy))
  await greedy.ended(5000)
  assert.equal(host.readyState, WebSocket.OPEN, 'and the project stays shared')
})

test('a guest that stops reading is let go, and a refused connection left open does not stop the relay from closing', async (t) => {
  const token = 'host-token-of-this-test'
  const room = base32(createHash('sha256').update(token).digest(), ROOM_LEN)
  const hub = await startDevRelay({ lan: { room, from: () => true }, limits: { guestUnsentBytes: 1_000_000 } })
  t.after(() => hub.close())
  const host = new WebSocket(`${hub.url}/host/${room}`)
  const got: string[] = []
  host.addEventListener('message', (e) => void got.push(String(e.data)))
  await new Promise((ok) => host.addEventListener('open', ok, { once: true }))
  host.send(JSON.stringify({ t: 'host', token }))
  await until(() => got.length > 0)
  const raw = async (key: string) => {
    const sock = net.connect({ port: Number(new URL(hub.url).port), host: '127.0.0.1', allowHalfOpen: true })
    sock.on('error', () => { /* reset: the point */ })
    t.after(() => sock.destroy())
    sock.write(`GET /join/${room} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${key}\r\n`)
    await new Promise((ok) => sock.once('data', ok))
    return sock
  }
  const deaf = await raw(`Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n`)
  deaf.pause()
  await until(() => got.some((x) => x.includes('"open"')))
  const { ch } = JSON.parse(got.find((x) => x.includes('"open"'))!) as { ch: number }
  const piece = Buffer.alloc(250_000)
  piece.writeUInt32BE(ch)
  for (let i = 0; i < 120; i++) host.send(piece)
  await until(() => got.some((x) => x.includes('"close"')), 5000)
  assert.equal(host.readyState, WebSocket.OPEN)
  await raw('') // refused (no key), and it never hangs up
  await Promise.race([hub.close(), new Promise((_, no) => setTimeout(() => no(new Error('still closing')), 3000).unref())])
})

test('the host notices a relay that went silent: one that pings, or after a long sleep; its own on the network never pings', async (t) => {
  const s = await setup(t)
  await s.invite('p1')
  const real = globalThis.WebSocket
  t.after(() => void (globalThis.WebSocket = real))
  let socks: Fake[] = []
  class Fake extends EventTarget {
    static OPEN = 1
    readyState = 1
    constructor() { super(); socks.push(this) }
    send() {}
    close() { this.readyState = 3 }
    say(data: string) { this.dispatchEvent(new MessageEvent('message', { data })) }
  }
  globalThis.WebSocket = Fake as unknown as typeof WebSocket
  t.mock.timers.enable({ apis: ['setInterval'] })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const minutes = (n: number) => { for (let i = 0; i < n; i++) now += 60_000, t.mock.timers.tick(60_000) }
  const on = (lan: boolean) => {
    socks = []
    const relay = createRelay({ db: s.db, clock: s.clock, url: () => 'ws://127.0.0.1:1', target: () => 'http://127.0.0.1:1', ...(lan && { lan: () => true }) })
    t.after(() => relay.close())
    return relay
  }
  const relay = on(false)
  relay.host.sync()
  await until0(() => socks.length === 1)
  socks[0]!.say('{"t":"ready"}')
  minutes(30)
  assert.equal(socks.length, 1, 'a relay never heard pinging: silence means nothing')
  for (let i = 0; i < 6; i++) socks[0]!.say('ping'), minutes(5)
  assert.deepEqual([socks.length, relay.host.state()], [1, 'online'])
  minutes(6)
  assert.deepEqual([socks.length, socks[0]!.readyState], [2, 3], 'two pings missed: another connection, at once')
  socks[1]!.say('{"t":"ready"}')
  assert.equal(relay.host.state(), 'online')
  now += 3_600_000 // the computer slept an hour
  t.mock.timers.tick(60_000)
  assert.equal(socks.length, 3)
})
const until0 = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setImmediate(r)); assert.ok(ok()) }
