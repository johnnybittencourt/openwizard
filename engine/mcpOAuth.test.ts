import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { makeApi } from './api.js'
import {
  connectorSecretsFile,
  connectorsFile,
  connectorsForProject,
  type ConnectorView,
} from './connectors.js'
import { assertSafeOAuthUrl, createOAuthManager, discoverOAuth, OAuthError, type OAuthTokens } from './mcpOAuth.js'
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
        if (!m?.[1] || !state.validTokens.has(m[1])) {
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
