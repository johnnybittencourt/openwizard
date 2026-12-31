import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { makeApi } from './api.js'
import {
  connectorSecretsFile,
  connectorsFile,
  connectorsForProject,
  createConnectorOAuthStore,
  type ConnectorView,
} from './connectors.js'
import { assertSafeOAuthUrl, createOAuthManager, discoverOAuth, OAuthError, returnAddress, type OAuthTokens } from './mcpOAuth.js'
import { startServer } from './server.js'
import { openTestEngine } from './testkit.js'

interface FakeServers {
  mcpUrl: string
  asOrigin: string
  state: {
    registerCalls: number
    lastRegisterBody: Record<string, unknown> | null
    tokenCalls: Array<{ grantType: string; resource: string | null; clientId: string | null }>
    revokedTokens: Array<{ token: string | null; hint: string | null; clientId: string | null }>
    mcpAuthHeaders: string[]
    validTokens: Set<string>
    nextExpiresIn: number
    refreshMode: 'ok' | 'invalid_grant' | 'network_error'
    nextAccessSeq: number
    issuedCodes: Map<string, { challenge: string; redirectUri: string; clientId: string; resource: string }>
    tokenOrigin?: string
    protocols: unknown[]
    refuseAll?: boolean
  }
  close(): Promise<void>
}

async function startFakeOAuthServers(): Promise<FakeServers> {
  const state: FakeServers['state'] = {
    registerCalls: 0,
    lastRegisterBody: null,
    tokenCalls: [],
    revokedTokens: [],
    mcpAuthHeaders: [],
    validTokens: new Set<string>(),
    nextExpiresIn: 3600,
    refreshMode: 'ok',
    nextAccessSeq: 0,
    issuedCodes: new Map(),
    protocols: [],
  }

  let asOrigin = ''
  let resOrigin = ''

  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })

  const asServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', asOrigin)
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${state.tokenOrigin ?? asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            revocation_endpoint: `${asOrigin}/revoke`,
            scopes_supported: ['read', 'write'],
            code_challenge_methods_supported: ['S256'],
          }),
        )
        return
      }

      if (req.method === 'POST' && url.pathname === '/register') {
        const raw = await readBody(req)
        state.registerCalls++
        state.lastRegisterBody = JSON.parse(raw) as Record<string, unknown>
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ client_id: `dyn-client-${state.registerCalls}` }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/token') {
        const raw = await readBody(req)
        const form = new URLSearchParams(raw)
        const grantType = form.get('grant_type') ?? ''
        const clientId = form.get('client_id')
        const resource = form.get('resource')
        state.tokenCalls.push({ grantType, resource, clientId })

        if (grantType === 'authorization_code') {
          const code = form.get('code') ?? ''
          const verifier = form.get('code_verifier') ?? ''
          const redirectUri = form.get('redirect_uri') ?? ''
          const rec = state.issuedCodes.get(code)
          if (!rec) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return
          }
          state.issuedCodes.delete(code)
          const expectedChallenge = createHash('sha256').update(verifier).digest('base64url')
          if (
            expectedChallenge !== rec.challenge ||
            redirectUri !== rec.redirectUri ||
            clientId !== rec.clientId ||
            resource !== rec.resource
          ) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return
          }
          const seq = ++state.nextAccessSeq
          const access = `oauth-access-secret-${seq}`
          const refresh = `oauth-refresh-secret-${seq}`
          state.validTokens.add(access)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              access_token: access,
              refresh_token: refresh,
              token_type: 'Bearer',
              expires_in: state.nextExpiresIn,
            }),
          )
          return
        }

        if (grantType === 'refresh_token') {
          if (state.refreshMode === 'network_error') {
            req.socket.destroy()
            return
          }
          if (state.refreshMode === 'invalid_grant') {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return
          }
          const seq = ++state.nextAccessSeq
          const access = `oauth-access-refreshed-${seq}`
          const refresh = `oauth-refresh-rotated-${seq}`
          state.validTokens.add(access)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              access_token: access,
              refresh_token: refresh,
              token_type: 'Bearer',
              expires_in: state.nextExpiresIn,
            }),
          )
          return
        }

        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/revoke') {
        const raw = await readBody(req)
        const form = new URLSearchParams(raw)
        state.revokedTokens.push({
          token: form.get('token'),
          hint: form.get('token_type_hint'),
          clientId: form.get('client_id'),
        })
        res.writeHead(200)
        res.end()
        return
      }

      res.writeHead(404)
      res.end()
    })()
  })

  const resServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', resOrigin)
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            resource: `${resOrigin}/mcp`,
            authorization_servers: [asOrigin],
            scopes_supported: ['read', 'write'],
          }),
        )
        return
      }

      if (req.method === 'POST' && url.pathname === '/mcp') {
        const auth = String(req.headers.authorization ?? '')
        state.mcpAuthHeaders.push(auth)
        const m = /^Bearer (.+)$/.exec(auth)
        state.protocols.push(req.headers['mcp-protocol-version'])
        if (!m?.[1] || state.refuseAll || !state.validTokens.has(m[1])) {
          res.writeHead(401, {
            'www-authenticate': `Bearer resource_metadata="${resOrigin}/.well-known/oauth-protected-resource/mcp", scope="read write"`,
            'content-type': 'application/json',
          })
          res.end(JSON.stringify({ error: 'unauthorized' }))
          return
        }
        const body = JSON.parse(await readBody(req)) as { id?: number; method?: string }
        if (body.id === undefined) {
          res.writeHead(202)
          res.end()
          return
        }
        const reply =
          body.method === 'initialize'
            ? { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }
            : { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'oauth_search' }] } }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(reply))
        return
      }

      res.writeHead(404)
      res.end()
    })()
  })

  await new Promise<void>((ok) => asServer.listen(0, '127.0.0.1', () => ok()))
  await new Promise<void>((ok) => resServer.listen(0, '127.0.0.1', () => ok()))
  asOrigin = `http://127.0.0.1:${(asServer.address() as AddressInfo).port}`
  resOrigin = `http://127.0.0.1:${(resServer.address() as AddressInfo).port}`

  return {
    mcpUrl: `${resOrigin}/mcp`,
    asOrigin,
    state,
    async close() {
      await Promise.all([
        new Promise<void>((ok) => {
          asServer.close(() => ok())
          asServer.closeAllConnections()
        }),
        new Promise<void>((ok) => {
          resServer.close(() => ok())
          resServer.closeAllConnections()
        }),
      ])
    },
  }
}

test('MCP OAuth: discovery, dynamic registration, PKCE exchange, refresh, invalid_grant, revocation, and zero token leaks', async () => {
  const fake = await startFakeOAuthServers()
  const te = await openTestEngine({ oauthSecurity: { allowInsecureLoopback: true } })
  const api = makeApi(te.engine)
  const apiToken = randomBytes(32).toString('base64url')
  const { server, port } = await startServer({ port: 0, api: api.handle, token: apiToken })
  const base = `http://127.0.0.1:${port}`
  te.engine.connect(base, apiToken)
  const dataDir = path.join(te.dir, 'data')

  const apiReq = async <T>(method: 'GET' | 'POST', p: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${apiToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, body: (await res.json()) as T }
  }

  const completeBrowserSignIn = async (connectorId: string): Promise<{ flowId: string; authUrl: URL }> => {
    const started = await apiReq<{ flowId: string; url: string }>('POST', '/api/connectors/signin', { id: connectorId })
    assert.equal(started.status, 200)
    const authUrl = new URL(started.body.url)
    const st = authUrl.searchParams.get('state')!
    const challenge = authUrl.searchParams.get('code_challenge')!
    const redirectUri = authUrl.searchParams.get('redirect_uri')!
    const clientId = authUrl.searchParams.get('client_id')!
    const resource = authUrl.searchParams.get('resource')!

    assert.equal(authUrl.searchParams.get('response_type'), 'code')
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(redirectUri, `${base}/oauth/callback`)
    assert.equal(resource, fake.mcpUrl)
    assert.equal(authUrl.searchParams.get('scope'), 'read write')

    // Waiting before callback arrives.
    const waiting = await apiReq<{ phase: string }>('GET', `/api/connectors/signin/${encodeURIComponent(started.body.flowId)}`)
    assert.deepEqual(waiting, { status: 200, body: { phase: 'waiting' } })

    // Simulate authorization server issuing a code and redirecting the browser cross-site (no Bearer API token).
    const code = `code-${randomBytes(8).toString('hex')}`
    fake.state.issuedCodes.set(code, { challenge, redirectUri, clientId, resource })
    const cbRes = await fetch(
      `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(st)}`,
      { headers: { 'sec-fetch-site': 'cross-site' } },
    )
    assert.equal(cbRes.status, 200)
    assert.match(String(cbRes.headers.get('content-type')), /^text\/html/)
    const cbHtml = await cbRes.text()
    assert.match(cbHtml, /Pronto, pode fechar esta aba/)

    const done = await apiReq<{ phase: string }>('GET', `/api/connectors/signin/${encodeURIComponent(started.body.flowId)}`)
    assert.deepEqual(done, { status: 200, body: { phase: 'done' } })
    return { flowId: started.body.flowId, authUrl }
  }

  try {
    // 1. Create an OAuth connector and complete discovery + registration + PKCE exchange.
    const created = await apiReq<{ connector: ConnectorView }>('POST', '/api/connectors', {
      name: 'Serviço OAuth',
      kind: 'remote',
      catalogId: 'notion',
      brand: 'notion',
      auth: 'oauth',
      account: 'Trabalho',
      url: fake.mcpUrl,
      enabled: true,
      projects: null,
      agents: null,
    })
    assert.equal(created.status, 200)
    const connId = created.body.connector.id

    await completeBrowserSignIn(connId)

    // The answer names another service (mix-up): its code is never sent on.
    const mixed = await apiReq<{ flowId: string; url: string; handsTo: string; otherHosts?: unknown }>('POST', '/api/connectors/signin', { id: connId })
    assert.equal(mixed.body.handsTo, new URL(mixed.body.url).host)
    assert.equal(mixed.body.otherHosts, undefined)
    const tokenCalls = fake.state.tokenCalls.length
    const mixedState = new URL(mixed.body.url).searchParams.get('state')!
    const refused = await fetch(`${base}/oauth/callback?code=x&state=${mixedState}&iss=${encodeURIComponent('https://other.example')}`)
    assert.equal(refused.status, 400)
    assert.equal(fake.state.tokenCalls.length, tokenCalls)
    assert.deepEqual((await apiReq('GET', `/api/connectors/signin/${mixed.body.flowId}`)).body, { phase: 'failed', error: 'other_issuer' })
    // A login page on one site and its token address on another: the person is told both.
    fake.state.tokenOrigin = fake.mcpUrl.replace(/\/mcp.*$/, '')
    const split = await apiReq<{ url: string; otherHosts?: unknown }>('POST', '/api/connectors/signin', { id: connId })
    assert.deepEqual(split.body.otherHosts, { login: new URL(split.body.url).host, token: new URL(fake.mcpUrl).host })
    fake.state.tokenOrigin = undefined

    // Verify RFC 7591 registration payload.
    assert.equal(fake.state.registerCalls, 1)
    assert.equal(fake.state.lastRegisterBody?.token_endpoint_auth_method, 'none')
    assert.equal(fake.state.lastRegisterBody?.client_name, 'OpenWizard')
    assert.deepEqual(fake.state.lastRegisterBody?.redirect_uris, [`${base}/oauth/callback`])
    assert.deepEqual(fake.state.lastRegisterBody?.grant_types, ['authorization_code', 'refresh_token'])

    // Tokens NEVER appear in GET /api/connectors or connectors.json; secrets file is 0o600.
    const listed = await apiReq<{ connectors: ConnectorView[] }>('GET', '/api/connectors')
    assert.equal(listed.status, 200)
    const rawList = JSON.stringify(listed.body)
    assert.equal(rawList.includes('oauth-access-secret-1'), false, 'access token leaked in GET /api/connectors')
    assert.equal(rawList.includes('oauth-refresh-secret-1'), false, 'refresh token leaked in GET /api/connectors')
    const view = listed.body.connectors.find((c) => c.id === connId)
    assert.equal(view?.signedIn, true)
    assert.equal(view?.needsSignIn, undefined)

    const metaDisk = fs.readFileSync(connectorsFile(dataDir), 'utf8')
    assert.equal(metaDisk.includes('oauth-access-secret-1'), false)
    assert.equal(metaDisk.includes('oauth-refresh-secret-1'), false)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(connectorSecretsFile(dataDir)).mode & 0o777, 0o600)
    }

    // Synchronous mcp() projection injects Authorization: Bearer <token>.
    const projected = connectorsForProject(dataDir, null)
    assert.equal(projected.length, 1)
    assert.equal(projected[0]?.headers?.Authorization, 'Bearer oauth-access-secret-1')

    // Test endpoint connects with Bearer token and lists tools.
    const testOk = await apiReq<{ ok: boolean; tools?: string[] }>('POST', '/api/connectors/test', { id: connId })
    assert.deepEqual(testOk, { status: 200, body: { ok: true, tools: ['oauth_search'] } })
    assert.ok(fake.state.mcpAuthHeaders.includes('Bearer oauth-access-secret-1'))

    // 2. Second account for the same service reuses the stored OAuth client and keeps separate tokens.
    const second = await apiReq<{ connector: ConnectorView }>('POST', '/api/connectors', {
      name: 'Serviço OAuth',
      kind: 'remote',
      catalogId: 'notion',
      brand: 'notion',
      auth: 'oauth',
      account: 'Pessoal',
      url: fake.mcpUrl,
      enabled: true,
      projects: null,
      agents: null,
    })
    assert.equal(second.status, 200)
    const secondId = second.body.connector.id
    await completeBrowserSignIn(secondId)
    assert.equal(fake.state.registerCalls, 1, 'stored client per AS must be reused')

    const twoProjected = connectorsForProject(dataDir, null)
    assert.equal(twoProjected.length, 2)
    assert.equal(twoProjected[0]?.headers?.Authorization, 'Bearer oauth-access-secret-1')
    assert.equal(twoProjected[1]?.headers?.Authorization, 'Bearer oauth-access-secret-2')

    // 3. Refresh when expiring within 60 s: network error keeps tokens; success rotates tokens before test.
    fake.state.nextExpiresIn = 30 // within 60 s refresh window
    await completeBrowserSignIn(connId) // issues oauth-access-secret-3, expires in 30 s
    te.engine.kit!.oauth!.cancelTimer(connId)

    fake.state.refreshMode = 'network_error'
    const netRes = await te.engine.kit!.oauth!.refreshIfNeeded(connId)
    assert.equal(netRes.ok, false)
    assert.equal(netRes.needsSignIn, false)
    // Existing token is still stored after a network error.
    assert.equal(connectorsForProject(dataDir, null).find((s) => s.name.includes('trabalho'))?.headers?.Authorization, 'Bearer oauth-access-secret-3')

    fake.state.refreshMode = 'ok'
    fake.state.nextExpiresIn = 3600
    const refreshedTest = await apiReq<{ ok: boolean; tools?: string[] }>('POST', '/api/connectors/test', { id: connId })
    assert.deepEqual(refreshedTest, { status: 200, body: { ok: true, tools: ['oauth_search'] } })
    assert.ok(fake.state.mcpAuthHeaders.includes('Bearer oauth-access-refreshed-4'))
    const listedAfterRefresh = JSON.stringify((await apiReq('GET', '/api/connectors')).body)
    assert.equal(listedAfterRefresh.includes('oauth-access-refreshed-4'), false)
    assert.equal(listedAfterRefresh.includes('oauth-refresh-rotated-4'), false)

    // The service ended a login before its time: renewed once and tested again; still refused, a new sign-in is asked for.
    fake.state.validTokens.clear()
    assert.equal((await apiReq<{ ok: boolean }>('POST', '/api/connectors/test', { id: connId })).body.ok, true)
    assert.deepEqual(fake.state.protocols.slice(-3), [undefined, '2025-06-18', '2025-06-18'], 'the agreed version goes with every later request')
    fake.state.refuseAll = true
    assert.equal((await apiReq<{ ok: boolean }>('POST', '/api/connectors/test', { id: connId })).body.ok, false)
    fake.state.refuseAll = false
    assert.equal((await apiReq<{ connectors: ConnectorView[] }>('GET', '/api/connectors')).body.connectors.find((c) => c.id === connId)?.needsSignIn, true)

    // 4. invalid_grant drops tokens and marks needsSignIn: true.
    fake.state.nextExpiresIn = 20
    await completeBrowserSignIn(connId)
    te.engine.kit!.oauth!.cancelTimer(connId)
    fake.state.refreshMode = 'invalid_grant'
    const failedTest = await apiReq<{ ok: boolean; error?: string }>('POST', '/api/connectors/test', { id: connId })
    assert.equal(failedTest.status, 200)
    assert.equal(failedTest.body.ok, false)

    const afterInvalid = await apiReq<{ connectors: ConnectorView[] }>('GET', '/api/connectors')
    const brokenView = afterInvalid.body.connectors.find((c) => c.id === connId)
    assert.equal(brokenView?.needsSignIn, true)
    assert.equal(brokenView?.signedIn, false)

    // 5. Remove deletes local tokens first and performs best-effort RFC 7009 revocation.
    const rm = await apiReq<{ ok: boolean }>('POST', '/api/connectors/remove', { id: secondId })
    assert.deepEqual(rm, { status: 200, body: { ok: true } })
    assert.ok(fake.state.revokedTokens.some((r) => r.token === 'oauth-refresh-secret-2'))
  } finally {
    api.close()
    server.close()
    server.closeAllConnections()
    await te.close()
    await fake.close()
  }
})

/** A manager over one connector's tokens kept in memory. */
async function managerFor(t: test.TestContext) {
  const fake = await startFakeOAuthServers()
  const kept: { reads: number; tokens: OAuthTokens | null } = { reads: 0, tokens: { access: 'old', refresh: 'r-old', expiresAt: Date.now() + 1_000,
    tokenEndpoint: `${fake.asOrigin}/token`, authorizationServer: fake.asOrigin, clientId: 'c', resource: fake.mcpUrl } }
  const oauth = createOAuthManager({ dataDir: '', security: { allowInsecureLoopback: true }, store: {
    getConnectorUrl: () => fake.mcpUrl,
    readTokens: () => (kept.reads++, kept.tokens),
    writeTokens: (_id, tokens) => void (kept.tokens = tokens),
    clearTokens: () => { const prev = kept.tokens; kept.tokens = null; return prev },
    listTokenEntries: () => (kept.tokens ? [{ id: 'x', tokens: kept.tokens }] : []),
  } })
  t.after(async () => {
    oauth.close()
    await fake.close()
  })
  return { fake, kept, oauth }
}

test('MCP OAuth: a refresh that failed for lack of network is tried again by itself, and stops after a sign-out', async (t) => {
  const { fake, kept, oauth } = await managerFor(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  /** Time passes: did a refresh start by itself? The forced call only joins it, to wait for its end. */
  const retried = async (ms: number) => {
    const before = kept.reads
    t.mock.timers.tick(ms)
    const started = kept.reads > before
    if (started) await oauth.refreshIfNeeded('x', { force: true })
    return started
  }
  fake.state.refreshMode = 'network_error'
  assert.equal((await oauth.refreshIfNeeded('x')).ok, false)
  assert.equal(await retried(59_000), false)
  assert.equal(await retried(1_000), true)
  // The address check fails too without a network (no DNS).
  const endpoint = kept.tokens!.tokenEndpoint
  kept.tokens = { ...kept.tokens!, tokenEndpoint: 'no network' }
  assert.equal(await retried(60_000), false, 'the wait grows')
  assert.equal(await retried(60_000), true)
  kept.tokens = { ...kept.tokens, tokenEndpoint: endpoint }
  fake.state.refreshMode = 'ok'
  assert.equal(await retried(240_000), true)
  assert.equal(fake.state.tokenCalls.length, 3)
  assert.equal(kept.tokens.access, 'oauth-access-refreshed-1')

  fake.state.refreshMode = 'network_error'
  await oauth.refreshIfNeeded('x', { force: true })
  await oauth.revokeAndClear('x', true)
  assert.equal(await retried(3_500_000), false)
})

test('MCP OAuth: a refresh answered after a sign-out or a new sign-in never touches what is stored', async (t) => {
  const { fake, kept, oauth } = await managerFor(t)
  const first = kept.tokens!
  const late = oauth.refreshIfNeeded('x')
  await oauth.revokeAndClear('x', true)
  await late
  assert.equal(kept.tokens, null, 'signed out stays signed out')
  for (const mode of ['ok', 'invalid_grant'] as const) {
    fake.state.refreshMode = mode
    kept.tokens = first
    const answer = oauth.refreshIfNeeded('x')
    const fresh = kept.tokens = { ...first, access: 'new', refresh: 'r-new' }
    await answer
    assert.equal(kept.tokens, fresh, mode)
  }
})

test('MCP OAuth security: rejects non-https and private/loopback OAuth endpoints without test flag', async () => {
  await assert.rejects(
    () => discoverOAuth('http://127.0.0.1:9999/mcp'),
    (e: unknown) => e instanceof OAuthError && e.code === 'unsafe_url',
  )
  await assert.rejects(
    () => assertSafeOAuthUrl('https://127.0.0.1/token', true),
    (e: unknown) => e instanceof OAuthError && e.code === 'unsafe_url',
  )
  await assert.rejects(
    () => assertSafeOAuthUrl('https://169.254.169.254/latest/meta-data', true),
    (e: unknown) => e instanceof OAuthError && e.code === 'unsafe_url',
  )
})

test('MCP OAuth: a short login, or one whose service does not say how long it lasts, is not renewed every second', async (t) => {
  const { fake, kept, oauth } = await managerFor(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  /** How many renewals start by themselves in `s` seconds (the forced call only joins one, to wait for its end). */
  const renewals = async (s: number) => {
    let n = 0
    for (let i = 0; i < s; i++) {
      const before = kept.reads
      t.mock.timers.tick(1_000)
      if (kept.reads > before) n++, await oauth.refreshIfNeeded('x', { force: true })
    }
    return n
  }
  for (const [life, most] of [[60, 1], [1, 3], [undefined, 0]] as const) {
    fake.state.nextExpiresIn = life as number
    await oauth.refreshIfNeeded('x', { force: true })
    const n = await renewals(31)
    assert.ok(n <= most && (n > 0) === (most > 0), `${life}: ${n}`)
  }
})

/** One service with the habits seen in real ones: which client it registers, which resource it names, what it refuses. */
async function pickyService(t: test.TestContext, habits: {
  methods?: string[]
  secret?: 'client_secret_basic' | 'client_secret_post'
  resource?: string
  noResourceMetadata?: boolean
  scopes?: string[]
  serverScopes?: string[]
  grants?: string[]
  document?: boolean
  grantedScope?: string
  refuse?: (body: Record<string, unknown>) => string | undefined
  refuseStatus?: number
  tokenError?: string
}) {
  const seen = { registered: [] as Array<Record<string, unknown>>, token: [] as URLSearchParams[], revoked: 0 }
  let origin = ''
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const at = new URL(req.url ?? '/', origin).pathname
      const send = (status: number, body?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(body === undefined ? '' : JSON.stringify(body))
      }
      const knowsUs = () => {
        const form = new URLSearchParams(raw)
        if (!habits.secret) return form.get('client_id') !== null
        return habits.secret === 'client_secret_basic'
          ? req.headers.authorization === `Basic ${Buffer.from('id:s3cret-value').toString('base64')}` && !form.has('client_secret')
          : form.get('client_secret') === 's3cret-value' && form.get('client_id') === 'id'
      }
      if (at === '/mcp') return send(401)
      if (at === '/.well-known/oauth-protected-resource/mcp' && !habits.noResourceMetadata) {
        return send(200, { resource: habits.resource?.replace('ORIGIN', origin) ?? `${origin}/mcp`, authorization_servers: [origin], scopes_supported: habits.scopes })
      }
      if (at === '/.well-known/oauth-authorization-server') {
        return send(200, {
          issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`, revocation_endpoint: `${origin}/revoke`,
          code_challenge_methods_supported: ['S256'], scopes_supported: habits.serverScopes,
          token_endpoint_auth_methods_supported: habits.methods, grant_types_supported: habits.grants,
          client_id_metadata_document_supported: habits.document,
        })
      }
      if (at === '/register') {
        const body = JSON.parse(raw) as Record<string, unknown>
        seen.registered.push(body)
        const why = habits.refuse?.(body)
        if (why) return send(habits.refuseStatus ?? 400, { error: 'invalid_client_metadata', errors: { name: [why] } })
        return send(201, {
          client_id: 'id',
          ...(habits.secret && { client_secret: 's3cret-value', token_endpoint_auth_method: habits.secret }),
          ...(habits.grantedScope !== undefined && { scope: habits.grantedScope }),
        })
      }
      if (at === '/token') {
        seen.token.push(new URLSearchParams(raw))
        if (!knowsUs()) return send(401, { error: 'invalid_client' })
        if (habits.tokenError) return send(400, { error: habits.tokenError })
        return send(200, { access_token: `access-${seen.token.length}`, refresh_token: `refresh-${seen.token.length}`, token_type: 'Bearer', expires_in: '3600' })
      }
      if (at === '/revoke') {
        if (knowsUs()) seen.revoked++
        return send(200)
      }
      send(404)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-oauth-'))
  let tokens: OAuthTokens | null = null
  const oauth = createOAuthManager({ dataDir, security: { allowInsecureLoopback: true }, store: {
    getConnectorUrl: () => `${origin}/mcp`,
    readTokens: () => tokens,
    writeTokens: (_id, next) => void (tokens = next),
    clearTokens: () => { const prev = tokens; tokens = null; return prev },
    listTokenEntries: () => [],
  } })
  t.after(async () => {
    oauth.close()
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  const start = async () => {
    const s = await oauth.startSignIn('x', 'http://127.0.0.1:7000/oauth/callback')
    return { ...s, asked: new URL(s.url).searchParams }
  }
  const answer = (asked: URLSearchParams, q: string) => oauth.handleCallback(new URL(`http://127.0.0.1:7000/oauth/callback?${q}&state=${asked.get('state')}`))
  return { origin, dataDir, seen, oauth, start, answer, tokens: () => tokens }
}

test('MCP OAuth: a service that hands out a client secret gets it back at sign-in, renewal and sign-out', async (t) => {
  for (const secret of ['client_secret_basic', 'client_secret_post'] as const) {
    const s = await pickyService(t, { methods: [secret], secret })
    const { flowId, asked } = await s.start()
    assert.notEqual(s.seen.registered[0]?.token_endpoint_auth_method, 'none')
    await s.answer(asked, 'code=c')
    assert.deepEqual(s.oauth.getFlowStatus(flowId), { phase: 'done' }, secret)
    const file = createConnectorOAuthStore(s.dataDir)
    file.writeTokens('x', s.tokens()!)
    assert.deepEqual(file.readTokens('x'), s.tokens(), 'the secret survives a restart')
    assert.ok(s.tokens()!.expiresAt! > Date.now() + 3_500_000, 'a lifetime sent as text counts')
    assert.equal((await s.oauth.refreshIfNeeded('x', { force: true })).refreshed, true)
    await s.oauth.revokeAndClear('x', true)
    assert.equal(s.seen.revoked, 2)
    assert.ok(!fs.existsSync(path.join(s.dataDir, 'connector-oauth-clients.json')), 'the secret never rests in an unsealed file')
  }
})

test('MCP OAuth: the resource is the one the service names, only when it covers this address', async (t) => {
  for (const [named, sent] of [['ORIGIN/', '/'], ['ORIGIN', ''], ['ORIGIN/mcp', '/mcp'], ['ORIGIN/other', '/mcp'], ['https://bank.example/mcp', '/mcp']] as const) {
    const s = await pickyService(t, { resource: named })
    const { asked } = await s.start()
    assert.equal(asked.get('resource'), s.origin + sent, named)
    await s.answer(asked, 'code=c')
    assert.equal(s.seen.token[0]?.get('resource'), s.origin + sent, named)
  }
})

test('MCP OAuth: which permissions are asked for', async (t) => {
  const cases: Array<[string, Parameters<typeof pickyService>[1], string | null, unknown]> = [
    ['a lasting login where the service offers it', { scopes: ['read'], serverScopes: ['read', 'offline_access'] }, 'read offline_access', 'read offline_access'],
    ['every permission the login server has is never asked for', { serverScopes: ['read', 'admin'] }, null, undefined],
    ['only what the registration was given', { scopes: ['read', 'write'], grantedScope: 'read' }, 'read', 'read write'],
    ['a service with a page to choose permissions is not tied to a list', { scopes: ['read'], document: true }, 'read', undefined],
  ]
  for (const [name, habits, asked, registered] of cases) {
    const s = await pickyService(t, habits)
    assert.equal((await s.start()).asked.get('scope'), asked, name)
    assert.equal(s.seen.registered[0]?.scope, registered, name)
  }
})

test('MCP OAuth: a refused registration is tried in simpler forms, and the last refusal says why', async (t) => {
  const grants = await pickyService(t, { grants: ['authorization_code'], refuse: (b) => (b.grant_types as string[]).includes('refresh_token') ? 'grant' : undefined })
  await grants.start()
  assert.deepEqual(grants.seen.registered.map((b) => (b.grant_types as string[]).length), [2, 1])

  const scope = await pickyService(t, { scopes: ['read'], refuse: (b) => b.scope ? 'scope' : undefined })
  await scope.start()
  assert.deepEqual(scope.seen.registered.map((b) => b.scope), ['read', undefined])

  const listed = await pickyService(t, { refuse: () => 'unknown application' })
  await assert.rejects(listed.start(), (e: unknown) => e instanceof OAuthError && e.code === 'registration_failed' && /unknown application/.test(e.message))
  assert.equal(listed.seen.registered.length, 1, 'the same form is not sent twice')
})

test('MCP OAuth: a sign-in the service lost or refused starts over with a new registration', async (t) => {
  const s = await pickyService(t, {})
  await s.start()
  const second = await s.start()
  assert.equal(s.seen.registered.length, 1, 'kept while nothing is wrong')
  s.oauth.cancelFlow(second.flowId) // its page said "unknown app" and never came back
  await s.start()
  assert.equal(s.seen.registered.length, 2)

  const lost = await pickyService(t, { tokenError: 'unauthorized_client' })
  const first = await lost.start()
  await lost.answer(first.asked, 'code=c')
  const status = lost.oauth.getFlowStatus(first.flowId)
  assert.equal(status?.phase, 'failed')
  assert.match(status?.error ?? '', /recusou.*unauthorized_client/)
  await lost.start()
  assert.equal(lost.seen.registered.length, 2)
})

test('MCP OAuth: saying no on the service page is told in plain words', async (t) => {
  const s = await pickyService(t, {})
  const { flowId, asked } = await s.start()
  await s.answer(asked, 'error=access_denied&error_description=The+user+denied')
  assert.deepEqual(s.oauth.getFlowStatus(flowId), { phase: 'failed', error: 'access_denied' })
})

test('MCP OAuth: a server that asks for a login without saying where is tried at its own address', async (t) => {
  const s = await pickyService(t, { noResourceMetadata: true })
  assert.equal(new URL((await s.start()).url).origin, s.origin)
})

test('MCP OAuth: Typeform blocks 127.0.0.1 on its login page, so it gets localhost; nobody else does', () => {
  const ours = 'http://127.0.0.1:4420/oauth/callback'
  assert.equal(returnAddress('https://api.typeform.com/oauth/authorize', ours), 'http://localhost:4420/oauth/callback')
  assert.equal(returnAddress('https://typeform.com.example/oauth/authorize', ours), ours)
})

test('MCP OAuth: a registration saved before secrets were kept is not used where the service needs one', async (t) => {
  const s = await pickyService(t, { methods: ['client_secret_post'], secret: 'client_secret_post' })
  fs.writeFileSync(path.join(s.dataDir, 'connector-oauth-clients.json'), JSON.stringify({
    [s.origin]: { clientId: 'id', redirectUri: 'http://127.0.0.1:7000/oauth/callback', registeredAt: 1 },
  }))
  const { flowId, asked } = await s.start()
  await s.answer(asked, 'code=c')
  assert.deepEqual(s.oauth.getFlowStatus(flowId), { phase: 'done' })
})

test('MCP OAuth: a login page that refuses the app registers it again next time; the person saying no does not', async (t) => {
  for (const [error, registrations] of [['unauthorized_client', 2], ['access_denied', 1]] as const) {
    const s = await pickyService(t, {})
    await s.answer((await s.start()).asked, `error=${error}`)
    await s.start()
    assert.equal(s.seen.registered.length, registrations, error)
  }
})

test('MCP OAuth: a service that is down is not told as one that refuses the app', async (t) => {
  const s = await pickyService(t, { refuse: () => 'busy', refuseStatus: 503 })
  await assert.rejects(s.start(), (e: unknown) => e instanceof OAuthError && /mais tarde/.test(e.message) && !/aprovaram/.test(e.message))
})
