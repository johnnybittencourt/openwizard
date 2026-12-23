// Microsoft 365 as a connector (Work IQ): the sign-in run, its plain errors, and how the connector reaches agents.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { catalogEntryById } from '../shared/connectorCatalog.js'
import { readJson, type ApiEngine, type RouteCtx } from './api.js'
import { connectorRoutes, connectorsFile, connectorsForProject, listConnectors, setConnectorM365, setConnectorNeedsSignIn, upsertConnector } from './connectors.js'
import { openDb } from './db.js'
import { createM365 } from './m365Auth.js'
import type { McpServer, OpenOpts } from './model.js'
import { accepted, CAPS, openTestEngine, scripted } from './testkit.js'
import { createWorkiqSignIn, NON_INTERACTIVE_WORKIQ_ENV, WORKIQ_MCP, workiqDeviceCode, workiqError, workiqWorks, type WorkiqRunner } from './workiq.js'
import { runWorkiqProxy } from './workiqProxy.js'

type Script = { code: number | null; out: string; spawnFailed?: boolean }
/** A runner that answers each call from a script and records the args; `hold` keeps a call open until released. */
function fakeRunner(script: Record<string, Script>, hold?: string) {
  const calls: string[][] = []
  let release = () => {}
  let killed = 0
  const run: WorkiqRunner = (args, onOutput) => {
    calls.push(args)
    const s = script[args[0]!] ?? { code: 0, out: '' }
    onOutput(s.out)
    const done = args[0] === hold
      ? new Promise<Script>((ok) => void (release = () => ok(s)))
      : Promise.resolve(s)
    return { done: done.then((r) => ({ code: r.code, out: r.out, spawnFailed: r.spawnFailed === true })), kill: () => void killed++ }
  }
  return { run, calls, release: () => release(), killed: () => killed }
}
const settle = () => new Promise((ok) => setTimeout(ok, 10))

test('the catalog runs the same Work IQ server the engine signs in with', () => {
  const entry = catalogEntryById('microsoft365')
  assert.deepEqual(entry?.connect, { kind: 'app', command: WORKIQ_MCP.command, args: [...WORKIQ_MCP.args] })
})

test('errors: no Copilot access and consent the account cannot give are plain codes; anything else is the CLI\'s own last lines', () => {
  assert.equal(workiqError('Error: the user does not have a Microsoft 365 Copilot license.', 1), 'no_copilot')
  assert.equal(workiqError('AADSTS90094: An administrator of Contoso has set a policy that prevents granting consent.', 1), 'not_allowed')
  assert.equal(workiqError('\x1b[31mAADSTS50020: user account does not exist\x1b[0m\n', 1), 'AADSTS50020: user account does not exist')
  assert.equal(workiqError('', 2), 'Work IQ exited (2)')
  assert.equal(workiqDeviceCode('To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD2345 to authenticate.'), 'ABCD2345')
  assert.equal(workiqDeviceCode('Opening the browser…'), undefined)
})

test('sign-in: accepts the terms, asks one question, and reports done', async () => {
  const r = fakeRunner({ ask: { code: 0, out: 'Ana Souza' } })
  const results: Array<[string, boolean]> = []
  const m = createWorkiqSignIn({ run: r.run, onResult: (id, ok) => results.push([id, ok]) })
  assert.deepEqual(m.start('c1'), { phase: 'waiting' })
  await settle()
  assert.deepEqual(r.calls.map((a) => a.join(' ')), ['accept-eula', 'config set disableBrokeredAuth=true', 'ask -q Reply with my display name only.'])
  assert.deepEqual(m.status('c1'), { phase: 'done' })
  assert.deepEqual(results, [['c1', true]])
  m.close()
})

test('sign-in: no Copilot access, a refusal and a missing Node each fail with what to show', async () => {
  const cases: Array<[Record<string, Script>, string]> = [
    [{ ask: { code: 1, out: 'Forbidden: no Copilot license assigned' } }, 'no_copilot'],
    [{ ask: { code: 1, out: 'AADSTS65001: The user or administrator has not consented.' } }, 'not_allowed'],
    [{ ask: { code: 1, out: 'AADSTS50020: user account does not exist' } }, 'AADSTS50020: user account does not exist'],
    [{ 'accept-eula': { code: null, out: 'spawn npx ENOENT', spawnFailed: true } }, 'needs_node'],
  ]
  for (const [script, error] of cases) {
    const results: boolean[] = []
    const m = createWorkiqSignIn({ run: fakeRunner(script).run, onResult: (_id, ok) => results.push(ok) })
    m.start('c1')
    await settle()
    assert.deepEqual(m.status('c1'), { phase: 'failed', error })
    assert.deepEqual(results, [false])
    m.close()
  }
})

test('sign-in: a device code shows while waiting; cancel stops the CLI and reports nothing', async () => {
  const r = fakeRunner({ ask: { code: 0, out: 'open https://microsoft.com/devicelogin and enter the code QWER7890 to sign in' } }, 'ask')
  const results: boolean[] = []
  const m = createWorkiqSignIn({ run: r.run, onResult: (_id, ok) => results.push(ok) })
  m.start('c1')
  await settle()
  assert.deepEqual(m.status('c1'), { phase: 'waiting', code: 'QWER7890' })
  assert.deepEqual(m.start('c1'), { phase: 'waiting', code: 'QWER7890' }, 'a second start joins the running one')
  m.cancel('c1')
  r.release()
  await settle()
  assert.equal(r.killed(), 1)
  assert.equal(m.status('c1'), null)
  assert.deepEqual(results, [])
})

test('silent check: an answer counts, a sign-in prompt is stopped and counts as not yet', async () => {
  assert.equal(await workiqWorks(fakeRunner({ ask: { code: 0, out: 'OK' } }).run), true)
  const prompt = fakeRunner({ ask: { code: 0, out: 'To sign in, open https://microsoft.com/devicelogin and enter the code ABCD2345' } })
  assert.equal(await workiqWorks(prompt.run), false)
  assert.equal(prompt.killed(), 1, 'nobody is asked to sign in by a check they did not start')
  assert.equal(await workiqWorks(fakeRunner({ ask: { code: 1, out: 'AADSTS65001' } }).run), false)
})

test('routes: without our app id the connector is Work IQ alone; it reaches agents only after its sign-in, and sign-out takes it back', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-workiq-'))
  const data = path.join(root, 'data')
  fs.mkdirSync(data, { recursive: true })
  const r = fakeRunner({ ask: { code: 0, out: 'Ana' } }, 'ask')
  // The manager the engine wires (engine.ts), with the base tier hidden (no app id).
  const m365 = createM365({ dataDir: data, clientId: () => '', run: r.run })
  const db = openDb(':memory:')
  const ctx: RouteCtx = { db, engine: { db } as unknown as ApiEngine, now: () => 1, git: null as never, cp: null as never, rewinder: null as never,
    actions: null as never, bins: { gh: null }, dirs: { data, chats: root, worktrees: root }, m365 }
  const call = async (method: 'GET' | 'POST', p: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1${p}`)
    const route = connectorRoutes.find((x) => x.method === method && x.path.test(url.pathname))!
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } }) as never
    return route.run(ctx, req, url, route.path.exec(url.pathname)!, method === 'POST' ? await readJson(req) : undefined)
  }
  try {
    const c = upsertConnector(data, { name: 'Microsoft 365', kind: 'local', command: 'npx', args: [...WORKIQ_MCP.args], auth: 'app',
      catalogId: 'microsoft365', brand: 'microsoft365', projects: null, agents: null })
    assert.equal(listConnectors(data)[0]?.signedIn, false, 'unconfirmed connector is not signed in')
    assert.equal(listConnectors(data)[0]?.needsSignIn, true, 'unconfirmed connector shows Precisa entrar')
    assert.deepEqual(connectorsForProject(data, null), [], 'unconfirmed connector never reaches agents')
    assert.deepEqual((await call('POST', '/api/connectors/test', { id: c.id })).body, { ok: false, error: 'needs_sign_in', stage: 'auth' })
    assert.deepEqual((await call('POST', '/api/connectors/cli-signin', { id: c.id })).body, { phase: 'waiting' })
    assert.equal(listConnectors(data)[0]?.signedIn, false, 'not signed in while the browser sign-in runs')
    assert.deepEqual(connectorsForProject(data, null), [], 'agents never get a server that would stop to ask for a login')
    assert.equal(((await call('GET', '/api/connectors')).body as { m365Base: boolean }).m365Base, false, 'the base tier is hidden without our app id')
    await settle() // the terms step done, the question is running
    r.release()
    await settle()
    assert.deepEqual((await call('GET', `/api/connectors/cli-signin/${c.id}`)).body, { phase: 'done' })
    assert.equal(listConnectors(data)[0]?.signedIn, true)
    const servers = connectorsForProject(data, null)
    assert.equal(servers.length, 1)
    assert.ok(servers[0]!.args!.join(' ').endsWith('-y @microsoft/workiq mcp'), servers[0]!.args!.join(' '))
    for (const [k, v] of Object.entries(NON_INTERACTIVE_WORKIQ_ENV)) {
      assert.equal(servers[0]!.env?.[k], v, `non-interactive env ${k}`)
    }
    await call('POST', '/api/connectors/signout', { id: c.id })
    assert.equal(listConnectors(data)[0]?.signedIn, false)
    assert.deepEqual(connectorsForProject(data, null), [])
  } finally {
    m365.close()
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('agent turn with an unconfirmed Microsoft 365 connector does not receive Work IQ', async () => {
  const seen: McpServer[][] = []
  const sc = scripted(CAPS, {
    open(o: OpenOpts) {
      seen.push(o.mcp ?? [])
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
    // Legacy connectors.json entry: enabled, no needsSignIn, no m365 tier confirmation (the exact bug that caused WAM popups).
    fs.writeFileSync(
      connectorsFile(dataDir),
      JSON.stringify([
        {
          id: 'm365-legacy',
          name: 'Microsoft 365',
          kind: 'local',
          brand: 'microsoft365',
          catalogId: 'microsoft365',
          auth: 'app',
          command: 'npx',
          args: ['-y', '@microsoft/workiq', 'mcp'],
          env: [],
          headers: [],
          enabled: true,
          projects: null,
          agents: null,
        },
        {
          id: 'm365-manual',
          name: 'Work IQ Manual',
          kind: 'local',
          command: 'npx',
          args: ['-y', '@microsoft/workiq', 'mcp'],
          env: [],
          headers: [],
          enabled: true,
          projects: null,
          agents: null,
        },
      ]),
    )

    const listed = listConnectors(dataDir)
    assert.equal(listed.length, 2)
    for (const c of listed) {
      assert.equal(c.signedIn, false)
      assert.equal(c.needsSignIn, true)
    }

    accepted(te.cmd('agent.create', { agentId: 'a1', name: 'Agent', provider: 'codex' }))
    const dir = path.join(te.dir, 'work', 'chat1')
    fs.mkdirSync(dir, { recursive: true })
    accepted(te.cmd('conversation.create', { conversationId: 'conv-1', agentId: 'a1', cwd: dir }))
    accepted(te.cmd('message.send', { conversationId: 'conv-1', messageId: 'm1', text: 'oi' }))
    await te.idle()

    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0], [], 'unconfirmed Microsoft 365 connectors must never be passed to agents')
  } finally {
    await te.close()
  }
})

test('workiqProxy: expired session kills the child and flips connector to needsSignIn badge; normal MCP JSON passes through', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-workiq-proxy-'))
  try {
    const fakeScript = path.join(root, 'fake-workiq.mjs')
    fs.writeFileSync(
      fakeScript,
      `const mode = process.env.FAKE_MODE || 'prompt'
if (mode === 'prompt') {
  process.stderr.write('To sign in, open https://microsoft.com/devicelogin and enter the code ABCD2345\\n')
  setInterval(() => {}, 1000)
} else if (mode === 'ok') {
  // Normal JSON-RPC response mentioning "login" in an email subject must NOT expire the session.
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Subject: login issue fixed' }] } }) + '\\n')
  process.exit(0)
} else if (mode === 'rpc-expired') {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'AADSTS700082: refresh token expired' } }) + '\\n')
  setInterval(() => {}, 1000)
}
`,
    )

    const c = upsertConnector(root, {
      name: 'Microsoft 365',
      kind: 'local',
      command: process.execPath,
      args: [fakeScript],
      auth: 'app',
      catalogId: 'microsoft365',
      brand: 'microsoft365',
      projects: null,
      agents: null,
    })
    setConnectorM365(root, c.id, { full: true, checkedAt: 1000 })
    setConnectorNeedsSignIn(root, c.id, false)

    // 1. Normal JSON-RPC response containing the word "login" keeps the connector confirmed.
    const srvOk = connectorsForProject(root, null)[0]!
    assert.ok(srvOk)
    const outOk = new PassThrough()
    let okText = ''
    outOk.setEncoding('utf8').on('data', (d: string) => (okText += d))
    const codeOk = await runWorkiqProxy({
      argv: srvOk.args!.slice(1),
      env: { ...process.env, ...srvOk.env, FAKE_MODE: 'ok' },
      stdin: new PassThrough(),
      stdout: outOk,
      stderr: new PassThrough(),
    })
    assert.equal(codeOk, 0)
    assert.ok(okText.includes('login issue fixed'))
    assert.equal(listConnectors(root)[0]?.signedIn, true)
    assert.equal(listConnectors(root)[0]?.m365?.full, true)

    // 2. Expired session prompt on stderr: proxy kills the child and sets needsSignIn + m365.full = false.
    const codePrompt = await runWorkiqProxy({
      argv: srvOk.args!.slice(1),
      env: { ...process.env, ...srvOk.env, FAKE_MODE: 'prompt' },
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      now: () => 2000,
    })
    assert.equal(codePrompt, 1)
    const afterPrompt = listConnectors(root)[0]!
    assert.equal(afterPrompt.m365?.full, false)
    assert.equal(afterPrompt.m365?.checkedAt, 2000)
    assert.equal(afterPrompt.needsSignIn, true, 'expired session flips to Entrar de novo badge')
    assert.equal(afterPrompt.signedIn, false)
    assert.deepEqual(connectorsForProject(root, null), [], 'subsequent agent turns no longer receive Work IQ')

    // 3. Re-confirmed connector hitting a JSON-RPC auth error also flips to needsSignIn.
    setConnectorM365(root, c.id, { full: true, checkedAt: 3000 })
    setConnectorNeedsSignIn(root, c.id, false)
    const srvRpc = connectorsForProject(root, null)[0]!
    const codeRpc = await runWorkiqProxy({
      argv: srvRpc.args!.slice(1),
      env: { ...process.env, ...srvRpc.env, FAKE_MODE: 'rpc-expired' },
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      now: () => 4000,
    })
    assert.equal(codeRpc, 1)
    assert.equal(listConnectors(root)[0]?.needsSignIn, true)
    assert.equal(listConnectors(root)[0]?.m365?.full, false)
    assert.deepEqual(connectorsForProject(root, null), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
