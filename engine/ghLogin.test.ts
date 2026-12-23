import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeApi } from './api.js'
import {
  connectorSecretsFile,
  connectorsFile,
  connectorsForProject,
  type ConnectorView,
} from './connectors.js'
import { createGhLoginManager, type CliSignInStatus } from './ghLogin.js'
import type { Bin, McpServer, OpenOpts } from './model.js'
import { startServer } from './server.js'
import { accepted, CAPS, openTestEngine, scripted, tempDir, until } from './testkit.js'

const FAKE_GH = fileURLToPath(new URL('../../engine/testbin/fake-gh.mjs', import.meta.url))

function fakeGhBin(dir: string, state: Record<string, unknown>): { bin: Bin; setState(next: Record<string, unknown>): void } {
  fs.mkdirSync(dir, { recursive: true })
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(stateFile, JSON.stringify(state))
  return {
    bin: { command: process.execPath, args: [FAKE_GH], env: { OPENWIZARD_FAKE_GH_DIR: dir } },
    setState(next: Record<string, unknown>) {
      fs.writeFileSync(stateFile, JSON.stringify(next))
    },
  }
}

test('GitHub CLI sign-in: already logged in returns done, stores token in 0o600 secrets, and injects Bearer header into mcp()', async () => {
  const ghDir = tempDir('fake-gh-cli-')
  const token = 'gho_test_secret_token_987654'
  const gh = fakeGhBin(ghDir, { auth: 'ok', token })

  const seenMcp: McpServer[][] = []
  const sc = scripted(CAPS, {
    open(o: OpenOpts) {
      seenMcp.push(o.mcp ?? [])
    },
    send(s) {
      setImmediate(() => {
        s.emit({ t: 'ack' })
        s.emit({ t: 'end', outcome: 'completed' })
      })
    },
  })

  const te = await openTestEngine({ adapters: { codex: sc.adapter }, bins: { gh: gh.bin } })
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

  try {
    const created = await apiReq<{ connector: ConnectorView }>('POST', '/api/connectors', {
      name: 'GitHub',
      kind: 'remote',
      brand: 'github',
      catalogId: 'github',
      auth: 'cli',
      url: 'https://api.githubcopilot.com/mcp/',
      enabled: true,
      projects: null,
      agents: null,
    })
    assert.equal(created.status, 200)
    const connId = created.body.connector.id
    assert.equal(created.body.connector.signedIn, false)

    const signIn = await apiReq<CliSignInStatus>('POST', '/api/connectors/cli-signin', { id: connId })
    assert.deepEqual(signIn, { status: 200, body: { phase: 'done' } })

    const polled = await apiReq<CliSignInStatus>('GET', `/api/connectors/cli-signin/${encodeURIComponent(connId)}`)
    assert.deepEqual(polled, { status: 200, body: { phase: 'done' } })

    // Public list reports signedIn: true and never leaks the token.
    const listed = await apiReq<{ connectors: ConnectorView[] }>('GET', '/api/connectors')
    assert.equal(listed.status, 200)
    assert.equal(JSON.stringify(listed.body).includes(token), false, 'token leaked in GET /api/connectors')
    const view = listed.body.connectors.find((c) => c.id === connId)
    assert.equal(view?.signedIn, true)
    assert.equal(view?.needsSignIn, undefined)

    // Secrets file is 0o600 on POSIX; connectors.json never contains the token.
    assert.equal(fs.readFileSync(connectorsFile(dataDir), 'utf8').includes(token), false)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(connectorSecretsFile(dataDir)).mode & 0o777, 0o600)
    }

    // Engine mcp() injects Authorization: Bearer <token> into the GitHub MCP server headers.
    const workDir = path.join(te.dir, 'work', 'gh-conv')
    fs.mkdirSync(workDir, { recursive: true })
    accepted(te.cmd('agent.create', { agentId: 'a1', name: 'Agent', provider: 'codex' }))
    accepted(te.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1', cwd: workDir }))
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' }))
    await te.idle()

    const ghServer = seenMcp.flat().find((m) => m.name === 'c_github')
    assert.ok(ghServer, 'GitHub MCP server must be injected into mcp()')
    assert.equal(ghServer.url, 'https://api.githubcopilot.com/mcp/')
    assert.equal(ghServer.headers?.Authorization, `Bearer ${token}`)

    // If gh auth token fails later (on refresh), connector is marked needsSignIn and token is cleared.
    gh.setState({ auth: 'no_login', tokenFail: true })
    const refreshRes = await te.engine.kit!.ghLogin!.refreshToken(connId)
    assert.equal(refreshRes.ok, false)
    assert.equal(refreshRes.needsSignIn, true)

    const afterFail = await apiReq<{ connectors: ConnectorView[] }>('GET', '/api/connectors')
    const broken = afterFail.body.connectors.find((c) => c.id === connId)
    assert.equal(broken?.needsSignIn, true)
    assert.equal(broken?.signedIn, false)

    const projectedAfterFail = connectorsForProject(dataDir, null)
    assert.equal(projectedAfterFail[0]?.headers?.Authorization, undefined)
  } finally {
    api.close()
    server.close()
    server.closeAllConnections()
    await te.close()
    fs.rmSync(ghDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('GitHub CLI sign-in: logged-out gh starts web login, captures one-time code, and finishes with token', async () => {
  const ghDir = tempDir('fake-gh-login-')
  const token = 'gho_after_web_login_55555'
  const gh = fakeGhBin(ghDir, { auth: 'no_login', token, loginCode: 'WXYZ-9876', loginDelayMs: 250 })

  const te = await openTestEngine({ bins: { gh: gh.bin } })
  const api = makeApi(te.engine)
  const apiToken = randomBytes(32).toString('base64url')
  const { server, port } = await startServer({ port: 0, api: api.handle, token: apiToken })
  const base = `http://127.0.0.1:${port}`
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

  try {
    const created = await apiReq<{ connector: ConnectorView }>('POST', '/api/connectors', {
      name: 'GitHub',
      kind: 'remote',
      brand: 'github',
      catalogId: 'github',
      auth: 'cli',
      url: 'https://api.githubcopilot.com/mcp/',
      enabled: true,
      projects: null,
      agents: null,
    })
    const connId = created.body.connector.id

    const started = await apiReq<CliSignInStatus>('POST', '/api/connectors/cli-signin', { id: connId })
    assert.equal(started.status, 200)
    assert.equal(started.body.phase, 'waiting')
    assert.equal(started.body.code, 'WXYZ-9876')

    await until(async () => {
      const r = await apiReq<CliSignInStatus>('GET', `/api/connectors/cli-signin/${encodeURIComponent(connId)}`)
      return r.body.phase === 'done'
    }, 'gh cli-signin transitions to done')

    const servers = connectorsForProject(dataDir, null)
    assert.equal(servers[0]?.headers?.Authorization, `Bearer ${token}`)
  } finally {
    api.close()
    server.close()
    server.closeAllConnections()
    await te.close()
    fs.rmSync(ghDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('GitHub CLI sign-in: returns missing when gh is absent', async () => {
  const te = await openTestEngine({ bins: {} })
  const api = makeApi(te.engine)
  const apiToken = randomBytes(32).toString('base64url')
  const { server, port } = await startServer({ port: 0, api: api.handle, token: apiToken })
  const base = `http://127.0.0.1:${port}`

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

  try {
    const created = await apiReq<{ connector: ConnectorView }>('POST', '/api/connectors', {
      name: 'GitHub',
      kind: 'remote',
      brand: 'github',
      catalogId: 'github',
      auth: 'cli',
      url: 'https://api.githubcopilot.com/mcp/',
      enabled: true,
      projects: null,
      agents: null,
    })
    const connId = created.body.connector.id

    const res = await apiReq<CliSignInStatus>('POST', '/api/connectors/cli-signin', { id: connId })
    assert.deepEqual(res, { status: 200, body: { phase: 'missing' } })

    const polled = await apiReq<CliSignInStatus>('GET', `/api/connectors/cli-signin/${encodeURIComponent(connId)}`)
    assert.deepEqual(polled, { status: 200, body: { phase: 'missing' } })
  } finally {
    api.close()
    server.close()
    server.closeAllConnections()
    await te.close()
  }
})

test('GitHub CLI token refresh pauses while hidden and catches up when visible again', async () => {
  const ghDir = tempDir('fake-gh-vis-')
  const gh = fakeGhBin(ghDir, { auth: 'ok', token: 'gho_initial_token_123456' })
  let visible = false
  let writes = 0
  let token: string | null = 'gho_initial_token_123456'
  const mgr = createGhLoginManager({
    store: {
      hasConnector: (id) => id === 'gh-1',
      readCliToken: (id) => (id === 'gh-1' ? token : null),
      writeCliToken: (_id, next) => {
        writes++
        token = next
      },
      clearCliToken: () => {
        token = null
      },
      listCliConnectorIds: () => ['gh-1'],
    },
    getGhBin: () => gh.bin,
    refreshIntervalMs: 40,
    isVisible: () => visible,
  })
  try {
    mgr.start()
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(writes, 0, 'periodic refresh must not run while no window is visible')

    gh.setState({ auth: 'ok', token: 'gho_refreshed_token_654321' })
    visible = true
    mgr.onVisible()
    await until(() => writes > 0 && token === 'gho_refreshed_token_654321', 'refresh runs once visible again')
  } finally {
    mgr.close()
    fs.rmSync(ghDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
