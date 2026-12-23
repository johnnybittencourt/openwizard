// Microsoft 365's two tiers against a fake Microsoft (login + Graph): partial consent keeps what was granted, Work IQ
// refused leaves the base tier connected, and a later Work IQ success upgrades it. Nothing here reaches the internet.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { connectorsForProject, listConnectors, m365ForProject, readGraphTokens, setConnectorNeedsSignIn, upsertConnector } from './connectors.js'
import { createM365 } from './m365Auth.js'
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
