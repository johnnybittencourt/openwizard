// Microsoft 365's two tiers against a fake Microsoft (login + Graph): partial consent keeps what was granted, Work IQ
// refused leaves the base tier connected, and a later Work IQ success upgrades it. Nothing here reaches the internet.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { connectorsForProject, listConnectors, m365ForProject, readGraphTokens, setConnectorNeedsSignIn, upsertConnector, writeGraphTokens } from './connectors.js'
import { createM365 } from './m365Auth.js'
import { knownSecrets, redact } from './redact.js'
import { WORKIQ_MCP, type WorkiqRunner } from './workiq.js'

const OIDC = ['openid', 'profile', 'offline_access']

/** Grants `granted` at sign-in (refusing the first code when asked to), and on refresh only scopes granted or `later`. */
async function fakeMicrosoft(o: { granted: string[]; later?: string[]; refuseFirst?: boolean }) {
  const devicecodes: string[] = []
  let n = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8').on('data', (c: string) => (raw += c))
    req.on('end', () => {
      const p = new URLSearchParams(raw)
      const send = (status: number, j: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(j))
      }
      if (req.url === '/login/devicecode') {
        devicecodes.push(p.get('scope') ?? '')
        n++
        return send(200, { device_code: `dev${n}`, user_code: `CODE${n}`, verification_uri: 'https://microsoft.com/devicelogin', interval: 0, expires_in: 60 })
      }
      if (req.url === '/login/token' && p.get('grant_type')?.endsWith('device_code')) {
        if (o.refuseFirst && p.get('device_code') === 'dev1') return send(400, { error: 'invalid_grant', error_description: 'AADSTS65001: consent required' })
        return send(200, { access_token: 'at-sign-in', refresh_token: 'rt-1', expires_in: 3600, scope: o.granted.join(' ') })
      }
      if (req.url === '/login/token' && p.get('grant_type') === 'refresh_token') {
        const asked = (p.get('scope') ?? '').split(' ')
        const ok = asked.every((s) => OIDC.includes(s) || o.granted.includes(s) || o.later?.includes(s))
        return ok ? send(200, { access_token: 'at-refreshed', refresh_token: 'rt-2', expires_in: 3600, scope: asked.join(' ') })
          : send(400, { error: 'invalid_grant', error_description: 'AADSTS65001: The user has not consented to use the application.' })
      }
      if (req.url?.startsWith('/graph/me') && req.headers.authorization?.startsWith('Bearer at-')) return send(200, { displayName: 'Ana' })
      send(404, { error: { code: 'NotFound' } })
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, devicecodes, close: () => new Promise<void>((ok) => server.close(() => ok())) }
}

/** Work IQ as a script: `ask` answers what the test sets. */
function fakeWorkiq() {
  const ask = { code: 1 as number | null, out: 'AADSTS65001: The user or administrator has not consented.' }
  const calls: string[][] = []
  let killed = 0
  const run: WorkiqRunner = (args, onOutput) => {
    calls.push(args)
    const s = args[0] === 'ask' ? { ...ask } : { code: 0, out: '' }
    onOutput(s.out)
    return { done: Promise.resolve({ ...s, spawnFailed: false }), kill: () => void killed++ }
  }
  return { run, ask, calls, killed: () => killed }
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 5_000; !cond(); await new Promise((ok) => setTimeout(ok, 5))) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
  }
}

test('partial consent keeps what was granted; Work IQ refused leaves the base tier connected; a later Work IQ success upgrades it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-m365-'))
  const ms = await fakeMicrosoft({ granted: ['User.Read', 'Mail.Read', 'Calendars.Read'], later: ['Files.Read.All'], refuseFirst: true })
  const wq = fakeWorkiq()
  const wqSilent = fakeWorkiq()
  const m = createM365({ dataDir: root, clientId: () => 'our-public-app', run: wq.run, runSilent: wqSilent.run, loginBase: `${ms.url}/login`, graphBase: `${ms.url}/graph` })
  t.after(async () => {
    m.close()
    await ms.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  assert.equal(m.baseAvailable(), true)
  const c = upsertConnector(root, { name: 'Microsoft 365', kind: 'local', command: 'npx', args: [...WORKIQ_MCP.args], auth: 'app',
    catalogId: 'microsoft365', brand: 'microsoft365', projects: null, agents: null })
  setConnectorNeedsSignIn(root, c.id, true) // what POST /api/connectors/cli-signin does before start

  // Connect: the first code shows with the page to open; the widest consent is refused, a smaller one is granted.
  assert.deepEqual(await m.start(c.id), { phase: 'waiting', code: 'CODE1', url: 'https://microsoft.com/devicelogin' })
  await until(() => m.status(c.id)?.phase === 'done', 'the sign-in')
  assert.equal(ms.devicecodes.length, 2, 'a refusal asks again with fewer scopes')
  assert.ok(ms.devicecodes[0]!.includes('Chat.Read') && !ms.devicecodes[1]!.includes('Chat.Read'), ms.devicecodes.join(' | '))
  await until(() => listConnectors(root)[0]?.m365?.checkedAt !== undefined, 'the Work IQ try')

  const v = listConnectors(root)[0]!
  assert.equal(v.signedIn, true, 'connected with what the account granted')
  assert.deepEqual(v.m365?.caps, ['mail', 'calendar', 'files'], 'granted scopes kept; a scope allowed later (files) picked up; the rest off')
  assert.equal(v.m365?.full, false, 'Work IQ refused: no full tier, and no error')
  assert.equal(m.status(c.id)?.error, undefined)
  assert.equal(readGraphTokens(root, c.id)?.refresh, 'rt-2', 'tokens kept on this computer, refreshed by the probe')
  assert.deepEqual(m365ForProject(root, null, null), { id: c.id, caps: ['mail', 'calendar', 'files'] }, 'every AI gets the base tier tools')
  assert.deepEqual(connectorsForProject(root, null), [], 'Work IQ is not handed to agents while it does not work')
  assert.deepEqual(await m.test(c.id), { ok: true, tools: ['m365_mail_search', 'm365_mail_read', 'm365_calendar_list', 'm365_files_search', 'm365_file_read'] })

  // The daily check is silent: never calls the interactive runner, and a silent runner asking to sign in is stopped.
  const interactiveBefore = wq.calls.length
  wqSilent.ask.code = 0
  wqSilent.ask.out = 'To sign in, open https://microsoft.com/devicelogin and enter the code WXYZ2345'
  await m.recheck(c.id, false)
  assert.equal(wq.calls.length, interactiveBefore, 'silent recheck never calls the interactive runner')
  assert.equal(wqSilent.killed(), 1)
  assert.equal(listConnectors(root)[0]?.m365?.full, false)
  assert.equal(listConnectors(root)[0]?.signedIn, true)

  // Approved later: "Verificar de novo" (interactive = true) finds Work IQ working and switches the full tier on.
  wq.ask.code = 0
  wq.ask.out = 'OK'
  const again = await m.recheck(c.id, true)
  assert.notEqual(again.phase, 'failed')
  await until(() => listConnectors(root)[0]?.m365?.full === true, 'the upgrade')
  const servers = connectorsForProject(root, null)
  assert.equal(servers.length, 1)
  assert.ok(servers[0]!.args!.join(' ').endsWith('-y @microsoft/workiq mcp'), 'Work IQ reaches agents next to the base tier')
  assert.deepEqual(m365ForProject(root, null, null)?.caps, ['mail', 'calendar', 'files'], 'the base tier stays')
})

test('a recheck that does not work yet shows nothing: the base tier stays connected', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-m365-'))
  const ms = await fakeMicrosoft({ granted: ['User.Read', 'Mail.Read', 'Mail.Send', 'Calendars.Read', 'Chat.Read', 'Files.Read.All', 'Sites.Read.All'] })
  const wq = fakeWorkiq()
  const wqSilent = fakeWorkiq()
  const m = createM365({ dataDir: root, clientId: () => 'our-public-app', run: wq.run, runSilent: wqSilent.run, loginBase: `${ms.url}/login`, graphBase: `${ms.url}/graph` })
  t.after(async () => {
    m.close()
    await ms.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const c = upsertConnector(root, { name: 'Microsoft 365', kind: 'local', command: 'npx', args: [...WORKIQ_MCP.args], auth: 'app',
    catalogId: 'microsoft365', brand: 'microsoft365', projects: null, agents: null })
  await m.start(c.id)
  await until(() => listConnectors(root)[0]?.m365?.checkedAt !== undefined, 'sign-in and the Work IQ try')
  assert.equal(ms.devicecodes.length, 1, 'all granted at once: one code')
  assert.deepEqual(listConnectors(root)[0]?.m365?.caps, ['mail', 'send', 'calendar', 'chats', 'files', 'sites'], 'channels stays off: never granted')
  await m.recheck(c.id, true)
  await until(() => m.status(c.id)?.phase !== 'waiting', 'the recheck')
  assert.deepEqual(m.status(c.id), { phase: 'done' }, 'Work IQ refused again: no error to show')
  assert.equal(listConnectors(root)[0]?.signedIn, true)
  // Disabled or limited to another project: no tools for this chat.
  upsertConnector(root, { id: c.id, name: 'Microsoft 365', kind: 'local', command: 'npx', args: [...WORKIQ_MCP.args], projects: ['p1'] })
  assert.equal(m365ForProject(root, null, null), null)
  assert.equal(m365ForProject(root, 'p1', 'a1')?.id, c.id)
  assert.ok(readGraphTokens(root, c.id), 'editing the connector keeps its sign-in')
})

test('silent recheck never calls an interactive runner and never triggers Graph device code', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-m365-silent-'))
  let revokeRefresh = false
  let deviceCodes = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8').on('data', (c: string) => (raw += c))
    req.on('end', () => {
      const p = new URLSearchParams(raw)
      const send = (status: number, j: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(j))
      }
      if (req.url === '/login/devicecode') {
        deviceCodes++
        return send(200, { device_code: 'dev1', user_code: 'CODE1', verification_uri: 'https://microsoft.com/devicelogin', interval: 0, expires_in: 60 })
      }
      if (req.url === '/login/token' && p.get('grant_type')?.endsWith('device_code')) {
        return send(200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 1, scope: 'User.Read Mail.Read' })
      }
      if (req.url === '/login/token' && p.get('grant_type') === 'refresh_token') {
        if (revokeRefresh) return send(400, { error: 'invalid_grant', error_description: 'AADSTS700082: refresh token expired' })
        return send(200, { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 1, scope: p.get('scope') ?? 'User.Read Mail.Read' })
      }
      send(404, { error: { code: 'NotFound' } })
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const wq = fakeWorkiq()
  // No runSilent passed (production wiring): silent recheck must never spawn Work IQ at all.
  const m = createM365({ dataDir: root, clientId: () => 'our-public-app', run: wq.run, loginBase: `${url}/login`, graphBase: `${url}/graph` })
  t.after(async () => {
    m.close()
    await new Promise<void>((ok) => server.close(() => ok()))
    fs.rmSync(root, { recursive: true, force: true })
  })

  const c = upsertConnector(root, { name: 'Microsoft 365', kind: 'local', command: 'npx', args: [...WORKIQ_MCP.args], auth: 'app',
    catalogId: 'microsoft365', brand: 'microsoft365', projects: null, agents: null })
  await m.start(c.id)
  await until(() => listConnectors(root)[0]?.m365?.checkedAt !== undefined, 'initial connect')
  assert.equal(deviceCodes, 1)
  const interactiveAfterStart = wq.calls.length

  // Default recheck (interactive = false): strictly silent, never calls interactive runner or /devicecode.
  await m.recheck(c.id)
  assert.equal(wq.calls.length, interactiveAfterStart, 'recheck() must never call interactive Work IQ runner')
  assert.equal(deviceCodes, 1, 'recheck() must never request a Graph device code')

  // Expired Graph refresh token -> quietly marks needsSignIn (badge), no device code, no interactive runner.
  revokeRefresh = true
  await m.recheck(c.id, false)
  assert.equal(wq.calls.length, interactiveAfterStart, 'expired Graph recheck never calls interactive Work IQ runner')
  assert.equal(deviceCodes, 1, 'expired Graph recheck never opens device code flow')
  assert.equal(listConnectors(root)[0]?.needsSignIn, true)
  assert.equal(listConnectors(root)[0]?.signedIn, false)
})

test('two calls at once renew the login once, and signing out while Microsoft answers stays signed out', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-m365-'))
  let live = 'rt-0' // Microsoft here takes each refresh token once: a second use reads as a login that ended
  let n = 0
  let hold: Promise<void> | null = null
  const wq = fakeWorkiq()
  const m = createM365({ dataDir: root, clientId: () => 'our-public-app', run: wq.run, runSilent: wq.run, fetch: async (url, init) => {
    if (!String(url).endsWith('/token')) return new Response('{}', { status: (init?.headers as Record<string, string>).authorization === `Bearer at-${n}` ? 200 : 401, headers: { 'content-type': 'application/json' } })
    const used = new URLSearchParams(String(init?.body))
    const ok = used.get('refresh_token') === live
    if (ok) live = `rt-${++n}`
    const answer = ok ? { access_token: `at-${n}`, refresh_token: live, expires_in: 3600, scope: used.get('scope') } : { error: 'invalid_grant', error_description: 'AADSTS70008: expired' }
    await (hold ?? new Promise((r) => setTimeout(r, 20)))
    return new Response(JSON.stringify(answer), { status: ok ? 200 : 400 })
  } })
  t.after(() => {
    m.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const c = upsertConnector(root, { name: 'Microsoft 365', kind: 'local', command: 'npx', args: [...WORKIQ_MCP.args], auth: 'app',
    catalogId: 'microsoft365', brand: 'microsoft365', projects: null, agents: null })
  const stored = (access: string, expiresAt: number) => writeGraphTokens(root, c.id, { access, refresh: live, expiresAt, scopes: ['User.Read'] })
  const two = async (what: string) => {
    const before = n
    assert.deepEqual((await Promise.all([m.graph(c.id, '/me'), m.graph(c.id, '/me')])).map((r) => r.status), [200, 200], what)
    assert.deepEqual([n - before, readGraphTokens(root, c.id)?.refresh], [1, live], what)
  }
  stored('at-old', 0)
  await two('near its end')
  stored('at-refused', Date.now() + 3_600_000)
  await two('both refused')
  // "Verificar de novo" renews for each capability still off, while a tool needs the login too.
  stored('at-old', Date.now() + 3_600_000)
  await Promise.all([m.recheck(c.id), m.graph(c.id, '/me')])
  assert.equal(readGraphTokens(root, c.id)?.refresh, live)

  for (const work of [() => m.graph(c.id, '/me'), () => m.recheck(c.id)]) {
    stored('at-old', Date.now() + 3_600_000)
    let answer = () => {}
    hold = new Promise((ok) => (answer = ok))
    const late = work()
    await new Promise((r) => setTimeout(r, 20))
    writeGraphTokens(root, c.id, null)
    answer()
    hold = null
    await late
    assert.equal(readGraphTokens(root, c.id), null, 'signed out stays signed out')
  }
})

test('a login refused while "check again" runs is renewed all the same, and the check is not skipped by a renewal', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-m365-'))
  let n = 0
  const asked: string[] = []
  const wq = fakeWorkiq()
  const m = createM365({ dataDir: root, clientId: () => 'our-public-app', run: wq.run, runSilent: wq.run, fetch: async (url, init) => {
    if (!String(url).endsWith('/token')) return new Response('{}', { status: (init?.headers as Record<string, string>).authorization === `Bearer at-${n}` ? 200 : 401, headers: { 'content-type': 'application/json' } })
    const scope = new URLSearchParams(String(init?.body)).get('scope') ?? ''
    asked.push(scope)
    await new Promise((r) => setTimeout(r, 20))
    if (/Mail|Calendars|Chat|Files|Sites|Channel/.test(scope)) return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'AADSTS65001: consent' }), { status: 400 })
    return new Response(JSON.stringify({ access_token: `at-${++n}`, refresh_token: `rt-${n}`, expires_in: 3600, scope }))
  } })
  t.after(() => {
    m.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const c = upsertConnector(root, { name: 'Microsoft 365', kind: 'local', command: 'npx', args: [...WORKIQ_MCP.args], auth: 'app',
    catalogId: 'microsoft365', brand: 'microsoft365', projects: null, agents: null })
  const stored = () => writeGraphTokens(root, c.id, { access: 'at-refused', refresh: 'rt-0', expiresAt: Date.now() + 3_600_000, scopes: ['User.Read'] })
  stored()
  const check = m.recheck(c.id)
  assert.equal((await m.graph(c.id, '/me')).status, 200)
  await check

  stored()
  asked.length = 0
  const call = m.graph(c.id, '/me')
  await until(() => asked.length === 1, 'the renewal')
  await Promise.all([m.recheck(c.id), call])
  assert.ok(asked.some((x) => x.includes('Mail.Read')), 'asked for what is still off')
  assert.equal(readGraphTokens(root, c.id)?.access, `at-${n}`)
})

test('the saved login is hidden from texts from the start on, before it is ever renewed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-m365-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const c = upsertConnector(root, { name: 'Microsoft 365', kind: 'local', command: 'npx', args: [...WORKIQ_MCP.args], auth: 'app',
    catalogId: 'microsoft365', brand: 'microsoft365', projects: null, agents: null })
  writeGraphTokens(root, c.id, { access: 'acesso-falso-1', refresh: 'renova-falso-1', expiresAt: 0, scopes: [] })
  for (const k of ['acesso-falso-1', 'Bearer acesso-falso-1', 'renova-falso-1']) knownSecrets.delete(k) // a new start knows none
  listConnectors(root)
  assert.equal(redact('acesso-falso-1 renova-falso-1'), '<redacted> <redacted>')
})
