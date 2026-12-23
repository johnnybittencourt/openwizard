import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { type ApiEngine, makeApi } from './api.js'
import { parsePairArgs, parseServeArgs, requestPairingLink, startAdminServer } from './cli.js'
import { fixedClock } from './clock.js'
import { openDb } from './db.js'
import { createPairingCode, formatPairingUrl, SESSION_COOKIE, sha256Hex } from './devices.js'
import { DEFAULT_SETTINGS } from './model.js'
import { startServer } from './server.js'
import { command, conversationSnapshot, state, type StoreCtx, usageReport } from './store.js'

type Res = { status: number; headers: http.IncomingHttpHeaders; body: string }

async function setup(
  t: test.TestContext,
  opts: { publicUrl?: string; allowedHosts?: string[]; trustProxy?: boolean } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-pair-'))
  const db = openDb(path.join(dir, 'engine.db'))
  const clock = fixedClock(1_700_000_000_000)
  const ctx: StoreCtx = {
    db,
    clock,
    env: {},
    chatsDir: path.join(dir, 'chats'),
    dataDir: dir,
    settings: () => DEFAULT_SETTINGS,
    caps: () => undefined,
    bin: () => undefined,
    closing: () => false,
  }
  const engine: ApiEngine = {
    db,
    clock,
    command: (c) => command(ctx, c),
    state: () => state(ctx),
    snapshot: (id, before) => conversationSnapshot(ctx, id, before),
    usage: (q) => usageReport(ctx, q),
    signIn: () => ({ ok: true }),
    setKey: () => {},
  }
  const api = makeApi(engine, {
    ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}),
    ...(opts.trustProxy !== undefined ? { trustProxy: opts.trustProxy } : {}),
  })
  const token = randomBytes(32).toString('base64url')
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>pair-shell</title>')
  const { server, port } = await startServer({
    port: 0,
    uiDir: dir,
    api: api.handle,
    token,
    ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}),
    ...(opts.allowedHosts ? { allowedHosts: opts.allowedHosts } : {}),
    authenticateCookie: api.authenticateCookie,
  })
  t.after(() => {
    api.close()
    server.close()
    server.closeAllConnections()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const req = (method: string, p: string, o: { headers?: http.OutgoingHttpHeaders; body?: string } = {}): Promise<Res> =>
    new Promise((resolve, reject) => {
      http
        .request(
          {
            host: '127.0.0.1',
            port,
            path: p,
            method,
            headers: { host: `127.0.0.1:${port}`, ...o.headers },
          },
          (res) => {
            let body = ''
            res.setEncoding('utf8').on('data', (c: string) => (body += c))
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
          },
        )
        .on('error', reject)
        .end(o.body)
    })
  const postJson = (p: string, body: unknown, headers: http.OutgoingHttpHeaders = {}) =>
    req('POST', p, { headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { dir, db, clock, port, token, req, postJson }
}

function extractSessionCookie(headers: http.IncomingHttpHeaders): { raw: string; pair: string; value: string } {
  const setCookie = headers['set-cookie']
  assert.ok(Array.isArray(setCookie) && setCookie.length > 0, 'Set-Cookie header present')
  const raw = setCookie[0]!
  const m = new RegExp(`^${SESSION_COOKIE}=([\\w-]+);`).exec(raw)
  assert.ok(m?.[1], `expected ${SESSION_COOKIE} cookie, got ${raw}`)
  return { raw, pair: `${SESSION_COOKIE}=${m[1]}`, value: m[1] }
}

test('redeem valid code -> cookie works on /api/state, stores only sha256, throttles last_seen_at', async (t) => {
  const s = await setup(t)
  // GET /pair serves UI shell without auth
  const pairPage = await s.req('GET', '/pair')
  assert.equal(pairPage.status, 200)
  assert.match(pairPage.body, /pair-shell/)

  const { code } = createPairingCode(s.db, 'owner', s.clock.now())
  const redeem = await s.postJson('/api/pair/redeem', { code, deviceName: 'Notebook' })
  assert.equal(redeem.status, 200)
  const redeemBody = JSON.parse(redeem.body) as { role: string; deviceId: string }
  assert.equal(redeemBody.role, 'owner')
  assert.ok(redeemBody.deviceId)

  const cookie = extractSessionCookie(redeem.headers)
  assert.match(cookie.raw, /HttpOnly/)
  assert.match(cookie.raw, /SameSite=Strict/)
  assert.match(cookie.raw, /Path=\//)
  assert.match(cookie.raw, /Max-Age=31536000/)
  assert.doesNotMatch(cookie.raw, /;\s*Secure\b/)

  // Database stores only sha256(session), never raw token
  const row = s.db.prepare('SELECT session_hash, last_seen_at FROM devices WHERE id = ?').get(redeemBody.deviceId) as {
    session_hash: string
    last_seen_at: number
  }
  assert.equal(row.session_hash, sha256Hex(cookie.value))
  assert.notEqual(row.session_hash, cookie.value)
  const initialSeen = row.last_seen_at

  // Cookie authenticates GET /api/state without Bearer token
  const st = await s.req('GET', '/api/state', { headers: { cookie: cookie.pair } })
  assert.equal(st.status, 200)
  const stBody = JSON.parse(st.body) as { caller?: { role: string; deviceId: string } }
  assert.deepEqual(stBody.caller, { role: 'owner', deviceId: redeemBody.deviceId })

  // last_seen_at updates at most once per minute
  s.clock.advance(30_000)
  assert.equal((await s.req('GET', '/api/state', { headers: { cookie: cookie.pair } })).status, 200)
  assert.equal((s.db.prepare('SELECT last_seen_at FROM devices WHERE id = ?').get(redeemBody.deviceId) as { last_seen_at: number }).last_seen_at, initialSeen)

  s.clock.advance(30_000)
  assert.equal((await s.req('GET', '/api/state', { headers: { cookie: cookie.pair } })).status, 200)
  assert.equal((s.db.prepare('SELECT last_seen_at FROM devices WHERE id = ?').get(redeemBody.deviceId) as { last_seen_at: number }).last_seen_at, initialSeen + 60_000)

  // Owner lists devices and sees "current: true"
  const list = await s.req('GET', '/api/devices', { headers: { cookie: cookie.pair } })
  assert.equal(list.status, 200)
  const devices = (JSON.parse(list.body) as { devices: Array<{ id: string; name: string; role: string; current: boolean }> }).devices
  assert.equal(devices.length, 1)
  assert.deepEqual(
    { id: devices[0]!.id, name: devices[0]!.name, role: devices[0]!.role, current: devices[0]!.current },
    { id: redeemBody.deviceId, name: 'Notebook', role: 'owner', current: true },
  )
})

test('reused and expired pairing codes return 400', async (t) => {
  const s = await setup(t)
  const { code } = createPairingCode(s.db, 'owner', s.clock.now())
  assert.equal((await s.postJson('/api/pair/redeem', { code, deviceName: 'First' })).status, 200)

  const reused = await s.postJson('/api/pair/redeem', { code, deviceName: 'Second' })
  assert.equal(reused.status, 400)
  assert.deepEqual(JSON.parse(reused.body), { error: 'used_code' })

  const exp = createPairingCode(s.db, 'owner', s.clock.now(), 60_000)
  s.clock.advance(60_000)
  const expired = await s.postJson('/api/pair/redeem', { code: exp.code, deviceName: 'Late' })
  assert.equal(expired.status, 400)
  assert.deepEqual(JSON.parse(expired.body), { error: 'expired_code' })

  const bad = await s.postJson('/api/pair/redeem', { code: 'not-a-real-code', deviceName: 'Nope' })
  assert.equal(bad.status, 400)
  assert.deepEqual(JSON.parse(bad.body), { error: 'invalid_code' })
})

test('revoked device returns 401', async (t) => {
  const s = await setup(t)
  const { code } = createPairingCode(s.db, 'owner', s.clock.now())
  const redeem = await s.postJson('/api/pair/redeem', { code, deviceName: 'Phone' })
  assert.equal(redeem.status, 200)
  const { deviceId } = JSON.parse(redeem.body) as { deviceId: string }
  const cookie = extractSessionCookie(redeem.headers)

  assert.equal((await s.req('GET', '/api/state', { headers: { cookie: cookie.pair } })).status, 200)

  // Revoke via owner Bearer token
  const rev = await s.postJson('/api/devices/revoke', { id: deviceId }, { authorization: `Bearer ${s.token}` })
  assert.equal(rev.status, 200)

  // Revoked cookie immediately returns 401
  const after = await s.req('GET', '/api/state', { headers: { cookie: cookie.pair } })
  assert.equal(after.status, 401)
  assert.deepEqual(JSON.parse(after.body), { error: 'unauthorized' })
})

test('cookie POST without X-OpenWizard returns 403; with X-OpenWizard: 1 succeeds', async (t) => {
  const s = await setup(t)
  const { code } = createPairingCode(s.db, 'owner', s.clock.now())
  const redeem = await s.postJson('/api/pair/redeem', { code, deviceName: 'Browser' })
  const cookie = extractSessionCookie(redeem.headers)

  const cmd = { id: 'c-csrf', type: 'agent.create', payload: { agentId: 'a1', name: 'Ana', provider: 'claude' } }
  const noHeader = await s.postJson('/api/commands', cmd, { cookie: cookie.pair })
  assert.equal(noHeader.status, 403)

  const wrongHeader = await s.postJson('/api/commands', cmd, { cookie: cookie.pair, 'x-openwizard': '0' })
  assert.equal(wrongHeader.status, 403)

  const ok = await s.postJson('/api/commands', cmd, { cookie: cookie.pair, 'x-openwizard': '1' })
  assert.equal(ok.status, 200)
})

test('no whole-app members: a member link is refused, an old member code never redeems, an old member session reaches nothing', async (t) => {
  const s = await setup(t)
  const auth = { authorization: `Bearer ${s.token}` }
  // People are invited to one project (engine/shares.ts); a pairing link is only for the owner's own devices.
  const refused = await s.postJson('/api/devices/pairing', { role: 'member' }, auth)
  assert.deepEqual([refused.status, JSON.parse(refused.body)], [400, { error: 'per_project' }])
  assert.equal((await s.postJson('/api/devices/pairing', {}, auth)).status, 200, 'no role: an owner link')

  // A member code from before: it never redeems.
  const { code } = createPairingCode(s.db, 'member', s.clock.now())
  const redeem = await s.postJson('/api/pair/redeem', { code, deviceName: 'MemberLaptop' })
  assert.deepEqual([redeem.status, JSON.parse(redeem.body)], [400, { error: 'invalid_code' }])

  // A member session from before the per-project sharing (not a project guest's): deny by default, everywhere.
  const raw = randomBytes(32).toString('base64url')
  s.db.prepare(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at) VALUES ('old', 'Maria', 'member', ?, 0, 0)`).run(sha256Hex(raw))
  const memberHeaders = { cookie: `${SESSION_COOKIE}=${raw}`, 'x-openwizard': '1' }
  for (const r of [
    await s.req('GET', '/api/state', { headers: memberHeaders }),
    await s.req('GET', '/api/events', { headers: memberHeaders }),
    await s.req('GET', '/api/usage', { headers: memberHeaders }),
    await s.req('GET', '/api/devices', { headers: memberHeaders }),
    await s.postJson('/api/commands', { id: 'm-1', type: 'agent.create', payload: { agentId: 'a1', name: 'Ana', provider: 'claude' } }, memberHeaders),
    await s.postJson('/api/devices/pairing', { role: 'owner' }, memberHeaders),
  ]) {
    assert.equal(r.status, 401)
    assert.deepEqual(JSON.parse(r.body), { error: 'unauthorized' })
  }
})

test('host allowlist: rejects unknown Host with 403; allows publicUrl and allowedHosts + trusted HTTPS proxy Secure cookie', async (t) => {
  const s = await setup(t, {
    publicUrl: 'https://ow.example.com',
    allowedHosts: ['mybox.ts.net'],
    trustProxy: true,
  })
  assert.equal((await s.req('GET', '/api/health', { headers: { host: 'evil.example', authorization: `Bearer ${s.token}` } })).status, 403)
  assert.equal((await s.req('GET', '/api/health', { headers: { host: 'ow.example.com', authorization: `Bearer ${s.token}` } })).status, 200)
  assert.equal((await s.req('GET', '/api/health', { headers: { host: 'mybox.ts.net', authorization: `Bearer ${s.token}` } })).status, 200)
  assert.equal((await s.req('GET', '/pair', { headers: { host: 'ow.example.com' } })).status, 200)

  // Trusted HTTPS proxy -> Secure cookie & HTTPS Origin accepted
  const pairRes = await s.postJson('/api/devices/pairing', { role: 'owner' }, { host: 'ow.example.com', authorization: `Bearer ${s.token}` })
  assert.equal(pairRes.status, 200)
  const { url } = JSON.parse(pairRes.body) as { url: string }
  assert.ok(url.startsWith('https://ow.example.com/pair#'), url)
  const code = url.split('#')[1]!

  const redeem = await s.postJson(
    '/api/pair/redeem',
    { code, deviceName: 'Remote' },
    { host: 'ow.example.com', origin: 'https://ow.example.com', 'x-forwarded-proto': 'https' },
  )
  assert.equal(redeem.status, 200)
  const cookie = extractSessionCookie(redeem.headers)
  assert.match(cookie.raw, /;\s*Secure\b/)
})

test('Bearer token path remains unchanged (no X-OpenWizard needed, full owner rights)', async (t) => {
  const s = await setup(t)
  const auth = { authorization: `Bearer ${s.token}` }
  assert.equal((await s.req('GET', '/api/state')).status, 401)
  assert.equal((await s.req('GET', '/api/state', { headers: auth })).status, 200)
  const cmd = { id: 'b-1', type: 'agent.create', payload: { agentId: 'a1', name: 'Ana', provider: 'claude' } }
  assert.equal((await s.postJson('/api/commands', cmd, auth)).status, 200)
  const pair = await s.postJson('/api/devices/pairing', { role: 'owner' }, auth)
  assert.equal(pair.status, 200)
  const body = JSON.parse(pair.body) as { url: string; expiresAt: number }
  assert.match(body.url, /\/pair#[\w-]+$/)
  assert.equal(body.expiresAt, s.clock.now() + 10 * 60_000)
})

test('POST /api/pair/redeem is rate-limited to 10 requests/min per IP', async (t) => {
  const s = await setup(t)
  for (let i = 0; i < 10; i++) {
    const r = await s.postJson('/api/pair/redeem', { code: `bad-${i}`, deviceName: 'X' })
    assert.equal(r.status, 400, `attempt ${i + 1}`)
  }
  const limited = await s.postJson('/api/pair/redeem', { code: 'bad-11', deviceName: 'X' })
  assert.equal(limited.status, 429)
  assert.deepEqual(JSON.parse(limited.body), { error: 'rate_limited' })
  assert.ok(Number(limited.headers['retry-after']) >= 1)

  s.clock.advance(60_000)
  const afterWindow = await s.postJson('/api/pair/redeem', { code: 'bad-12', deviceName: 'X' })
  assert.equal(afterWindow.status, 400)
})

test('short pairing code: typed with or without dash and in any case, once; the hash of its plain form is all that is kept', async (t) => {
  const s = await setup(t)
  const { code, expiresAt } = createPairingCode(s.db, 'owner', s.clock.now(), undefined, true)
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal(expiresAt, s.clock.now() + 10 * 60_000)
  const plain = code.replace('-', '')
  assert.ok(s.db.prepare('SELECT 1 FROM pairing_codes WHERE code_hash = ?').get(sha256Hex(plain)), 'stored as sha256 of ABCDEFGH')
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM pairing_codes WHERE code_hash = ?').get(sha256Hex(code))?.n, 0)

  // What "Adicionar servidor" sends: the code from a link, or as typed (lower case, a space instead of the dash).
  const typed = `${plain.slice(0, 4).toLowerCase()} ${plain.slice(4).toLowerCase()}`
  const redeem = await s.postJson('/api/pair/redeem', { code: typed, deviceName: 'OpenWizard · notebook' }, { 'x-openwizard': '1' })
  assert.equal(redeem.status, 200)
  assert.equal((JSON.parse(redeem.body) as { role: string }).role, 'owner')
  const cookie = extractSessionCookie(redeem.headers)
  assert.equal((await s.req('GET', '/api/health', { headers: { cookie: cookie.pair } })).status, 200, 'the session the app keeps works')
  assert.equal((await s.req('GET', '/api/health')).status, 401, 'no session: the server answers, so it is up but not paired')

  const again = await s.postJson('/api/pair/redeem', { code, deviceName: 'Outro' })
  assert.deepEqual([again.status, JSON.parse(again.body)], [400, { error: 'used_code' }])
  const expired = createPairingCode(s.db, 'owner', s.clock.now(), 60_000, true)
  s.clock.advance(60_000)
  const late = await s.postJson('/api/pair/redeem', { code: expired.code, deviceName: 'Tarde' })
  assert.deepEqual([late.status, JSON.parse(late.body)], [400, { error: 'expired_code' }])
})

test('CLI arg parsers and loopback admin-token pairing endpoint', async (t) => {
  assert.deepEqual(parseServeArgs(['--host', '0.0.0.0', '--port', '8080', '--public-url', 'https://ow.example.com/']), {
    host: '0.0.0.0',
    port: 8080,
    publicUrl: 'https://ow.example.com',
    trustProxy: true,
  })
  assert.deepEqual(parsePairArgs([]), { role: 'owner' })
  assert.deepEqual(parsePairArgs(['--role', 'owner']), { role: 'owner' })
  assert.throws(() => parsePairArgs(['--role', 'admin']))
  assert.throws(() => parsePairArgs(['--role', 'member']), /por projeto|per project/, 'people are invited per project')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-cli-admin-'))
  const db = openDb(path.join(dir, 'engine.db'))
  const admin = await startAdminServer({
    dataDir: dir,
    createLink: (role) => {
      const { code, expiresAt } = createPairingCode(db, role, 1_700_000_000_000, undefined, true)
      return { url: formatPairingUrl('https://ow.example.com', code), code, expiresAt }
    },
  })
  t.after(() => {
    admin.close()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const link = await requestPairingLink(dir, 'owner')
  assert.match(link.url, /^https:\/\/ow\.example\.com\/pair#[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal(link.code, link.url.split('#')[1], '`openwizard pair` prints the same code as the link')
  assert.equal(link.expiresAt, 1_700_000_600_000)
})
