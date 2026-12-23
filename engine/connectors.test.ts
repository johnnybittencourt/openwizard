import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { HttpError, readJson, type ApiEngine, type RouteCtx } from './api.js'
import {
  connectorRoutes,
  connectorSecretsFile,
  connectorsFile,
  connectorsForProject,
  getConnector,
  resolveConnectorBin,
  upsertConnector,
  type ConnectorTestOutcome,
  type ConnectorView,
} from './connectors.js'
import { openDb } from './db.js'
import type { McpServer, OpenOpts } from './model.js'
import { mcpConfig, mcpEnv } from './providers/claude.js'
import { codexMcpConfig } from './providers/codex.js'
import { opencodeConfig } from './providers/opencode.js'
import { accepted, CAPS, openTestEngine, scripted } from './testkit.js'

const FAKE_MCP = fileURLToPath(new URL('../../engine/testbin/fake-mcp.mjs', import.meta.url))

function makeHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-connectors-'))
  const data = path.join(root, 'data')
  const chats = path.join(root, 'chats')
  fs.mkdirSync(data, { recursive: true })
  fs.mkdirSync(chats, { recursive: true })
  const db = openDb(':memory:')
  const ctx: RouteCtx = {
    db,
    engine: { db } as unknown as ApiEngine,
    now: () => 1_700_000_000_000,
    git: null as never,
    cp: null as never,
    rewinder: null as never,
    actions: null as never,
    bins: { gh: null },
    dirs: { data, chats, worktrees: path.join(root, 'worktrees') },
  }

  const call = async (method: 'GET' | 'POST', p: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    const url = new URL(`http://127.0.0.1${p}`)
    const r = connectorRoutes.find((x) => x.method === method && x.path.test(url.pathname))
    assert.ok(r, `no route for ${method} ${p}`)
    const req = Object.assign(
      Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
      { headers: body === undefined ? {} : { 'content-type': 'application/json' } },
    ) as never
    try {
      const parsed = method === 'POST' ? await readJson(req, r.maxBody) : undefined
      const out = await r.run(ctx, req, url, r.path.exec(url.pathname)!, parsed)
      return { status: out.status, body: out.body }
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code } }
      throw e
    }
  }

  return {
    root,
    data,
    get: (p: string) => call('GET', p),
    post: (p: string, body: unknown) => call('POST', p, body),
    close() {
      db.close()
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}

test('connectors routes: secrets never appear in GET; null keeps and empty string deletes a secret; 0o600 permissions', async () => {
  const h = makeHarness()
  try {
    const s1 = 'super-secret-token-123'
    const s2 = 'secret-to-delete-456'
    const s3 = 'Bearer remote-secret-789'
    const s4 = 'extra-header-secret-000'

    const cLocal = await h.post('/api/connectors', {
      name: 'GitHub',
      kind: 'local',
      brand: 'github',
      command: 'npx',
      args: ['-y', 'mcp-github'],
      env: { GITHUB_TOKEN: s1, TEMP_KEY: s2 },
      enabled: true,
      projects: null,
    })
    assert.equal(cLocal.status, 200)
    const localView = (cLocal.body as { connector: ConnectorView }).connector
    assert.equal(localView.brand, 'github')
    assert.deepEqual(localView.env, ['GITHUB_TOKEN', 'TEMP_KEY'])
    assert.equal(JSON.stringify(cLocal.body).includes(s1), false)
    assert.equal(JSON.stringify(cLocal.body).includes(s2), false)

    const cRemote = await h.post('/api/connectors', {
      name: 'Notion',
      kind: 'remote',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: s3, 'X-Workspace': s4 },
      enabled: true,
      projects: ['p1'],
    })
    assert.equal(cRemote.status, 200)
    const remoteView = (cRemote.body as { connector: ConnectorView }).connector
    assert.deepEqual(remoteView.headers, ['Authorization', 'X-Workspace'])

    // GET never leaks secret values.
    const got = await h.get('/api/connectors')
    assert.equal(got.status, 200)
    const rawGot = JSON.stringify(got.body)
    for (const secret of [s1, s2, s3, s4]) {
      assert.equal(rawGot.includes(secret), false, `GET leaked secret ${secret}`)
    }
    const listed = (got.body as { connectors: ConnectorView[] }).connectors
    assert.equal(listed.length, 2)
    assert.deepEqual(listed[0]?.env, ['GITHUB_TOKEN', 'TEMP_KEY'])
    assert.deepEqual(listed[1]?.headers, ['Authorization', 'X-Workspace'])

    // Non-secret file on disk also never contains secret values; secrets file has mode 0o600 on POSIX.
    const metaText = fs.readFileSync(connectorsFile(h.data), 'utf8')
    for (const secret of [s1, s2, s3, s4]) {
      assert.equal(metaText.includes(secret), false)
    }
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(connectorSecretsFile(h.data)).mode & 0o777, 0o600)
    }

    // Update: null keeps stored secret; '' deletes it; non-empty adds/replaces.
    const updLocal = await h.post('/api/connectors', {
      id: localView.id,
      name: 'GitHub',
      kind: 'local',
      command: 'npx',
      args: ['-y', 'mcp-github'],
      env: { GITHUB_TOKEN: null, TEMP_KEY: '', ADDED_KEY: 'added-secret-111' },
      enabled: true,
      projects: null,
    })
    assert.equal(updLocal.status, 200)
    assert.equal((updLocal.body as { connector: ConnectorView }).connector.brand, 'github')
    assert.deepEqual((updLocal.body as { connector: ConnectorView }).connector.env, ['GITHUB_TOKEN', 'ADDED_KEY'])
    assert.deepEqual(getConnector(h.data, localView.id)?.env, {
      GITHUB_TOKEN: s1,
      ADDED_KEY: 'added-secret-111',
    })

    const updRemote = await h.post('/api/connectors', {
      id: remoteView.id,
      name: 'Notion',
      kind: 'remote',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: null, 'X-Workspace': '' },
      enabled: true,
      projects: ['p1'],
    })
    assert.equal(updRemote.status, 200)
    assert.deepEqual((updRemote.body as { connector: ConnectorView }).connector.headers, ['Authorization'])
    assert.deepEqual(getConnector(h.data, remoteView.id)?.headers, { Authorization: s3 })

    // Another page of the same site keeps the key; another site or another command never gets it.
    const move = (url: string) => h.post('/api/connectors', { id: remoteView.id, name: 'Notion', kind: 'remote', url, projects: ['p1'] })
    await move('https://mcp.example.test/v2/mcp')
    assert.deepEqual(getConnector(h.data, remoteView.id)?.headers, { Authorization: s3 })
    assert.deepEqual(((await move('https://other.example.test/mcp')).body as { connector: ConnectorView }).connector.headers, [])
    assert.deepEqual(getConnector(h.data, remoteView.id)?.headers ?? {}, {})
    await h.post('/api/connectors', { id: localView.id, name: 'GitHub', kind: 'local', command: 'other', args: ['-y', 'mcp-github'], env: { GITHUB_TOKEN: null } })
    assert.deepEqual(getConnector(h.data, localView.id)?.env ?? {}, {})

    // Remove deletes from both files.
    const rm = await h.post('/api/connectors/remove', { id: localView.id })
    assert.deepEqual(rm, { status: 200, body: { ok: true } })
    assert.equal(getConnector(h.data, localView.id), null)
    const rmAgain = await h.post('/api/connectors/remove', { id: localView.id })
    assert.equal(rmAgain.status, 404)
  } finally {
    h.close()
  }
})

test('engine mcp(conversationId): includes enabled matching-project connectors, excludes disabled or out-of-scope, safe unique c_ names', async () => {
  const seen = new Map<string, McpServer[]>()
  const sc = scripted(CAPS, {
    open(o: OpenOpts) {
      seen.set(path.basename(o.cwd), o.mcp ?? [])
    },
    send(s) {
      setImmediate(() => {
        s.emit({ t: 'ack' })
        s.emit({ t: 'end', outcome: 'completed' })
      })
    },
  })

  const te = await openTestEngine({ adapters: { codex: sc.adapter } })
  try {
    const dataDir = path.join(te.dir, 'data')
    accepted(te.cmd('agent.create', { agentId: 'a1', name: 'Agent', provider: 'codex' }))

    const dirP1 = path.join(te.dir, 'work', 'p1')
    const dirP2 = path.join(te.dir, 'work', 'p2')
    const dirNone = path.join(te.dir, 'work', 'none')
    fs.mkdirSync(dirP1, { recursive: true })
    fs.mkdirSync(dirP2, { recursive: true })
    fs.mkdirSync(dirNone, { recursive: true })

    accepted(te.cmd('conversation.create', { conversationId: 'conv-p1', agentId: 'a1', cwd: dirP1 }))
    accepted(te.cmd('project.create', { projectId: 'p1', name: 'Proj 1', conversationId: 'conv-p1' }))

    accepted(te.cmd('conversation.create', { conversationId: 'conv-p2', agentId: 'a1', cwd: dirP2 }))
    accepted(te.cmd('project.create', { projectId: 'p2', name: 'Proj 2', conversationId: 'conv-p2' }))

    accepted(te.cmd('conversation.create', { conversationId: 'conv-none', agentId: 'a1', cwd: dirNone }))

    // Connectors across scopes, kinds, duplicate names, and disabled state.
    upsertConnector(dataDir, {
      name: 'Banco de dados',
      kind: 'local',
      command: 'node',
      args: ['db.js'],
      env: { DB_PASS: 'secret-db-pass' },
      enabled: true,
      projects: null,
    })
    upsertConnector(dataDir, {
      name: 'Banco de dados', // duplicate name -> must get unique safe c_ name
      kind: 'local',
      command: 'node',
      args: ['db2.js'],
      env: {},
      enabled: true,
      projects: ['p1'],
    })
    upsertConnector(dataDir, {
      name: 'Jira Cloud',
      kind: 'remote',
      url: 'https://jira.example.test/mcp',
      headers: { Authorization: 'Bearer jira-token-123' },
      enabled: true,
      projects: ['p1'],
    })
    upsertConnector(dataDir, {
      name: 'Disabled Global',
      kind: 'local',
      command: 'node',
      args: ['off.js'],
      enabled: false,
      projects: null,
    })
    upsertConnector(dataDir, {
      name: 'Only P2',
      kind: 'local',
      command: 'node',
      args: ['p2.js'],
      enabled: true,
      projects: ['p2'],
    })

    accepted(te.cmd('message.send', { conversationId: 'conv-p1', messageId: 'm1', text: 'oi p1' }))
    accepted(te.cmd('message.send', { conversationId: 'conv-p2', messageId: 'm2', text: 'oi p2' }))
    accepted(te.cmd('message.send', { conversationId: 'conv-none', messageId: 'm3', text: 'oi none' }))
    await te.idle()

    const mcpP1 = seen.get('p1') ?? []
    assert.deepEqual(
      mcpP1.map((m) => m.name),
      ['c_banco_de_dados', 'c_banco_de_dados_2', 'c_jira_cloud'],
    )
    for (const m of mcpP1) {
      assert.match(m.name, /^c_[a-z0-9_-]+$/)
    }
    assert.deepEqual(mcpP1[0]?.env, { DB_PASS: 'secret-db-pass' })
    assert.equal(mcpP1[2]?.url, 'https://jira.example.test/mcp')
    assert.deepEqual(mcpP1[2]?.headers, { Authorization: 'Bearer jira-token-123' })

    const mcpP2 = seen.get('p2') ?? []
    assert.deepEqual(
      mcpP2.map((m) => m.name),
      ['c_banco_de_dados', 'c_only_p2'],
    )

    const mcpNone = seen.get('none') ?? []
    assert.deepEqual(
      mcpNone.map((m) => m.name),
      ['c_banco_de_dados'],
    )

    // Provider formatting for local + remote McpServer entries.
    const allForP1 = connectorsForProject(dataDir, 'p1')
    const claudeCfg = JSON.parse(mcpConfig(allForP1)) as { mcpServers: Record<string, Record<string, unknown>> }
    assert.equal(claudeCfg.mcpServers['c_banco_de_dados']?.type, 'stdio')
    assert.deepEqual(claudeCfg.mcpServers['c_jira_cloud'], {
      type: 'http',
      url: 'https://jira.example.test/mcp',
      headers: { Authorization: '${OW_MCP_2_0}' },
    })
    assert.equal(mcpEnv(allForP1)['OW_MCP_2_0'], 'Bearer jira-token-123')
    assert.ok(!/jira-token-123|secret-db-pass/.test(mcpConfig(allForP1)), 'no key in the argv')

    const ocCfg = JSON.parse(opencodeConfig('ask', allForP1)) as { mcp: Record<string, Record<string, unknown>> }
    assert.equal(ocCfg.mcp['c_banco_de_dados']?.type, 'local')
    assert.deepEqual(ocCfg.mcp['c_jira_cloud'], {
      type: 'remote',
      url: 'https://jira.example.test/mcp',
      headers: { Authorization: 'Bearer jira-token-123' },
      enabled: true,
    })

    const cxCfg = codexMcpConfig(allForP1)
    assert.deepEqual((cxCfg['mcp_servers.c_banco_de_dados'] as { env: object }).env, { DB_PASS: 'secret-db-pass' })
    assert.deepEqual(cxCfg['mcp_servers.c_jira_cloud'], { url: 'https://jira.example.test/mcp', http_headers: { Authorization: 'Bearer jira-token-123' } })
  } finally {
    await te.close()
  }
})

test('POST /api/connectors/test: tests local stdio fake MCP server (success + failure with secret redaction)', async () => {
  const h = makeHarness()
  try {
    const okConn = await h.post('/api/connectors', {
      name: 'Fake Local',
      kind: 'local',
      command: process.execPath,
      args: [FAKE_MCP],
      env: {
        FAKE_MCP_REQUIRE_ENV: 'MY_CONNECTOR_KEY',
        MY_CONNECTOR_KEY: 'my-secret-key-9999',
        FAKE_MCP_TOOLS: 'list_issues,create_issue,search_docs',
      },
      enabled: true,
      projects: null,
    })
    assert.equal(okConn.status, 200)
    const okId = (okConn.body as { connector: ConnectorView }).connector.id

    const okRes = await h.post('/api/connectors/test', { id: okId })
    assert.equal(okRes.status, 200)
    assert.deepEqual(okRes.body as ConnectorTestOutcome, {
      ok: true,
      tools: ['list_issues', 'create_issue', 'search_docs'],
    })

    // Last test result is persisted in GET without exposing secrets.
    const listed = ((await h.get('/api/connectors')).body as { connectors: ConnectorView[] }).connectors
    assert.equal(listed[0]?.lastTest?.ok, true)
    assert.deepEqual(listed[0]?.lastTest?.tools, ['list_issues', 'create_issue', 'search_docs'])

    // Failing server printing a secret to stderr: error is returned, secret is redacted.
    const secret = 'very-secret-leak-abcdef'
    const badConn = await h.post('/api/connectors', {
      name: 'Broken Local',
      kind: 'local',
      command: process.execPath,
      args: [FAKE_MCP],
      env: {
        FAKE_MCP_FAIL: '1',
        MY_TOKEN: secret,
      },
      enabled: true,
      projects: null,
    })
    const badId = (badConn.body as { connector: ConnectorView }).connector.id
    const badRes = await h.post('/api/connectors/test', { id: badId })
    assert.equal(badRes.status, 200)
    const badBody = badRes.body as ConnectorTestOutcome
    assert.equal(badBody.ok, false)
    if (!badBody.ok) {
      assert.match(badBody.error, /boom with/)
      assert.equal(badBody.error.includes(secret), false, 'stderr secret must be redacted')
      assert.equal(badBody.stage, 'handshake')
    }

    // A command that does not exist fails at the spawn stage, and that is what the row keeps.
    const missing = await h.post('/api/connectors', { name: 'Missing', kind: 'local', command: 'ow-no-such-command-xyz', enabled: true, projects: null })
    const missingId = (missing.body as { connector: ConnectorView }).connector.id
    const missingRes = (await h.post('/api/connectors/test', { id: missingId })).body as ConnectorTestOutcome
    assert.equal(missingRes.ok, false)
    if (!missingRes.ok) assert.equal(missingRes.stage, 'spawn')
    const rows = ((await h.get('/api/connectors')).body as { connectors: ConnectorView[] }).connectors
    assert.equal(rows.find((c) => c.id === missingId)?.lastTest?.stage, 'spawn')
  } finally {
    h.close()
  }
})

test('POST /api/connectors/test: tests remote streamable HTTP MCP server (JSON and SSE)', async () => {
  const h = makeHarness()
  const gotHeaders: string[] = []
  let mode: 'json' | 'sse' = 'json'

  const srv = http.createServer((req, res) => {
    gotHeaders.push(String(req.headers.authorization ?? ''))
    if (req.headers.authorization === 'Bearer expired') {
      res.writeHead(401)
      res.end()
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const m = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
      if (m.id === undefined) {
        res.writeHead(202)
        res.end()
        return
      }
      const reply =
        m.method === 'initialize'
          ? { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }
          : { jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'remote_search' }, { name: 'remote_fetch' }] } }
      if (mode === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' })
        res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`)
        res.end()
      } else {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
        res.end(JSON.stringify(reply))
      }
    })
  })

  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()))
  const addr = srv.address()
  assert.ok(addr && typeof addr === 'object')
  const url = `http://127.0.0.1:${addr.port}/mcp`

  try {
    const created = await h.post('/api/connectors', {
      name: 'Remote Test',
      kind: 'remote',
      url,
      headers: { Authorization: 'Bearer remote-test-token-42' },
      enabled: true,
      projects: null,
    })
    assert.equal(created.status, 200)
    const id = (created.body as { connector: ConnectorView }).connector.id

    mode = 'json'
    const jsonRes = await h.post('/api/connectors/test', { id })
    assert.deepEqual(jsonRes, { status: 200, body: { ok: true, tools: ['remote_search', 'remote_fetch'] } })
    assert.ok(gotHeaders.includes('Bearer remote-test-token-42'))

    mode = 'sse'
    const sseRes = await h.post('/api/connectors/test', { id })
    assert.deepEqual(sseRes, { status: 200, body: { ok: true, tools: ['remote_search', 'remote_fetch'] } })

    await h.post('/api/connectors', { id, name: 'Remote Test', kind: 'remote', url, headers: { Authorization: 'Bearer expired' }, enabled: true, projects: null })
    const authRes = (await h.post('/api/connectors/test', { id })).body as ConnectorTestOutcome
    assert.equal(authRes.ok, false)
    if (!authRes.ok) assert.equal(authRes.stage, 'auth')
  } finally {
    await new Promise<void>((ok) => srv.close(() => ok()))
    h.close()
  }
})

test('engine mcp(conversationId): filters connectors by per-bot agents access', async () => {
  const seen = new Map<string, McpServer[]>()
  const sc = scripted(CAPS, {
    open(o: OpenOpts) {
      seen.set(path.basename(o.cwd), o.mcp ?? [])
    },
    send(s) {
      setImmediate(() => {
        s.emit({ t: 'ack' })
        s.emit({ t: 'end', outcome: 'completed' })
      })
    },
  })

  const te = await openTestEngine({ adapters: { codex: sc.adapter } })
  try {
    const dataDir = path.join(te.dir, 'data')
    accepted(te.cmd('agent.create', { agentId: 'bot-a', name: 'Bot A', provider: 'codex' }))
    accepted(te.cmd('agent.create', { agentId: 'bot-b', name: 'Bot B', provider: 'codex' }))

    const dirA = path.join(te.dir, 'work', 'conv-a')
    const dirB = path.join(te.dir, 'work', 'conv-b')
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })

    accepted(te.cmd('conversation.create', { conversationId: 'conv-a', agentId: 'bot-a', cwd: dirA }))
    accepted(te.cmd('conversation.create', { conversationId: 'conv-b', agentId: 'bot-b', cwd: dirB }))

    upsertConnector(dataDir, {
      name: 'Todos',
      kind: 'local',
      command: 'node',
      args: ['all.js'],
      enabled: true,
      projects: null,
      agents: null,
    })
    upsertConnector(dataDir, {
      name: 'So Bot A',
      kind: 'local',
      command: 'node',
      args: ['a.js'],
      enabled: true,
      projects: null,
      agents: ['bot-a'],
    })
    upsertConnector(dataDir, {
      name: 'So Bot B',
      kind: 'local',
      command: 'node',
      args: ['b.js'],
      enabled: true,
      projects: null,
      agents: ['bot-b'],
    })
    upsertConnector(dataDir, {
      name: 'Nenhum Bot',
      kind: 'local',
      command: 'node',
      args: ['none.js'],
      enabled: true,
      projects: null,
      agents: [],
    })

    accepted(te.cmd('message.send', { conversationId: 'conv-a', messageId: 'ma1', text: 'oi a' }))
    accepted(te.cmd('message.send', { conversationId: 'conv-b', messageId: 'mb1', text: 'oi b' }))
    await te.idle()

    assert.deepEqual(
      (seen.get('conv-a') ?? []).map((m) => m.name),
      ['c_todos', 'c_so_bot_a'],
    )
    assert.deepEqual(
      (seen.get('conv-b') ?? []).map((m) => m.name),
      ['c_todos', 'c_so_bot_b'],
    )
  } finally {
    await te.close()
  }
})

test('connectors: multiple accounts per service keep distinct aliases, secrets, and unique MCP names', async () => {
  const h = makeHarness()
  try {
    const work = await h.post('/api/connectors', {
      name: 'GitHub',
      kind: 'remote',
      brand: 'github',
      catalogId: 'github',
      auth: 'key',
      account: 'Trabalho',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer token-work-1111' },
      enabled: true,
      projects: null,
      agents: null,
    })
    assert.equal(work.status, 200)
    const workView = (work.body as { connector: ConnectorView }).connector
    assert.equal(workView.account, 'Trabalho')
    assert.equal(workView.catalogId, 'github')
    assert.equal(workView.auth, 'key')

    const personal = await h.post('/api/connectors', {
      name: 'GitHub',
      kind: 'remote',
      brand: 'github',
      catalogId: 'github',
      auth: 'key',
      account: 'Pessoal',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer token-personal-2222' },
      enabled: true,
      projects: null,
      agents: null,
    })
    assert.equal(personal.status, 200)
    const personalView = (personal.body as { connector: ConnectorView }).connector
    assert.notEqual(personalView.id, workView.id)
    assert.equal(personalView.account, 'Pessoal')

    const servers = connectorsForProject(h.data, null)
    assert.deepEqual(
      servers.map((s) => s.name),
      ['c_github_trabalho', 'c_github_pessoal'],
    )
    assert.equal(servers[0]?.headers?.Authorization, 'Bearer token-work-1111')
    assert.equal(servers[1]?.headers?.Authorization, 'Bearer token-personal-2222')

    // Renaming account preserves stored secrets without leaking them.
    const renamed = await h.post('/api/connectors', {
      id: workView.id,
      name: workView.name,
      kind: workView.kind,
      brand: workView.brand,
      catalogId: workView.catalogId,
      auth: workView.auth,
      account: 'Empresa',
      url: workView.url,
      enabled: workView.enabled,
      projects: workView.projects,
      agents: workView.agents,
    })
    assert.equal(renamed.status, 200)
    assert.equal((renamed.body as { connector: ConnectorView }).connector.account, 'Empresa')
    assert.equal(getConnector(h.data, workView.id)?.headers.Authorization, 'Bearer token-work-1111')

    // Invalid agents payload is rejected.
    const badAgents = await h.post('/api/connectors', {
      name: 'Bad',
      kind: 'local',
      command: 'node',
      agents: [123],
    })
    assert.equal(badAgents.status, 400)
    assert.deepEqual(badAgents.body, { error: 'bad_agents' })
  } finally {
    h.close()
  }
})

// A Mac's Homebrew folders are searched even when they are not on PATH.
const RUNTIME = (process.platform === 'darwin' ? ['/opt/homebrew/bin/node', '/usr/local/bin/node'].find((f) => fs.existsSync(f)) : undefined) ?? process.execPath
test('resolveConnectorBin: "node" with no node on PATH runs on our own runtime instead of failing with spawn ENOENT', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-nopath-'))
  try {
    const bin = resolveConnectorBin('node', ['server.mjs'], { PATH: empty, Path: empty })
    assert.equal(bin.command, RUNTIME)
    assert.deepEqual(bin.args, ['server.mjs'])
  } finally {
    fs.rmSync(empty, { recursive: true, force: true })
  }
})

test('connectorsForProject: a "node" connector handed to agents runs on our runtime when node is not on PATH', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-nodeagents-'))
  const saved = { PATH: process.env.PATH, Path: process.env.Path }
  try {
    upsertConnector(root, { name: 'Local', kind: 'local', command: 'node', args: ['server.mjs'], enabled: true, projects: null })
    process.env.PATH = root
    process.env.Path = root
    const [server] = connectorsForProject(root, null)
    assert.equal(server?.command, RUNTIME)
    assert.deepEqual(server?.args, ['server.mjs'])
  } finally {
    process.env.PATH = saved.PATH
    if (saved.Path === undefined) delete process.env.Path
    else process.env.Path = saved.Path
    fs.rmSync(root, { recursive: true, force: true })
  }
})
