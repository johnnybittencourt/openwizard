// Two whole engines that share a project over a bad network: everything between them goes through a proxy the test cuts without a
// goodbye, slows down and moves to another address. It stands in for two computers; a real sleep or Wi-Fi change it is not.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import test from 'node:test'
import { startDevRelay } from '../relay/dev.js'
import { relayAppLink } from '../shared/share.js'
import { makeApi } from './api.js'
import { claude } from './providers/claude.js'
import { startServer } from './server.js'
import { accepted, CAPS, openTestEngine, scripted, until } from './testkit.js'

/** Passes bytes to `port`. cut(): what is connected stays open and carries nothing, ever; what connects later works. */
async function network(port: () => number) {
  let alive = { on: true }
  let delay = 0
  const socks = new Set<net.Socket>()
  const server = net.createServer({ allowHalfOpen: true }, (a) => {
    const line = alive
    const b = net.connect({ port: port(), host: '127.0.0.1', allowHalfOpen: true })
    for (const [from, to] of [[a, b], [b, a]] as const) {
      socks.add(from)
      const pass = (f: () => void) => setTimeout(() => line.on && f(), delay)
      from.on('data', (d) => pass(() => to.write(d)))
      from.on('end', () => pass(() => to.end()))
      from.on('close', () => (socks.delete(from), pass(() => to.destroy())))
      from.on('error', () => { /* close follows */ })
    }
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return {
    at: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut: () => void ((alive.on = false), (alive = { on: true })),
    slow: (ms: number) => void (delay = ms),
    async close() {
      const done = new Promise((ok) => server.close(ok))
      for (const s of socks) s.destroy()
      await done
    },
  }
}

for (const way of ['relay', 'direct'] as const) test(`two engines over a bad network (${way}): a dead connection is noticed, a slow one is kept, a new address leaves no ghost`, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] }) // the pings and the watches; everything else runs in real time
  const undo: (() => unknown)[] = []
  t.after(async () => { for (const f of undo.reverse()) await f() })
  const hub = await startDevRelay()
  undo.push(() => hub.close())
  const engineOn = async (relay: string, allowedHosts: string[] = []) => {
    const ai = scripted({ ...CAPS, steer: 'restart' })
    const te = await openTestEngine({ env: { OPENWIZARD_RELAY_URL: relay }, adapters: { claude: { ...ai.adapter, id: 'claude', caps: claude.caps, lends: true } } })
    const api = makeApi(te.engine)
    const token = randomBytes(32).toString('base64url')
    const { server, port } = await startServer({ port: 0, allowedHosts, uiDir: te.dir, api: api.handle, token, authenticateCookie: api.authenticateCookie })
    te.engine.connect(`http://127.0.0.1:${port}`, token)
    undo.push(async () => {
      api.close()
      server.close()
      server.closeAllConnections()
      await te.close()
    })
    const call = async (method: string, p: string, body?: unknown) => JSON.parse(await (await fetch(`http://127.0.0.1:${port}${p}`, { method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) })).text())
    return { te, port, call }
  }
  // The owner's computer as she reaches it: its address now, and the one it gets later.
  let port = Number(new URL(hub.url).port)
  const [line, moved] = await Promise.all([network(() => port), network(() => port)])
  undo.push(() => line.close(), () => moved.close())
  const owner = await engineOn(way === 'relay' ? hub.url : '', [line.at, moved.at])
  if (way === 'direct') port = owner.port
  const maria = await engineOn('')

  accepted(owner.te.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude' }))
  accepted(owner.te.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1', cwd: owner.te.dir }))
  accepted(owner.te.cmd('project.create', { projectId: 'p1', name: 'Site', conversationId: 'c1' }))
  accepted(maria.te.cmd('agent.create', { agentId: 'b1', name: 'Bia', provider: 'claude' }))
  const share = await owner.call('POST', '/api/shares', { kind: 'project', targetId: 'p1', scopes: ['view', 'chat'] })
  const invite = async ({ at } = line) => {
    const { code } = await owner.call('POST', `/api/shares/${share.id}/invite`, { ttl: '1h', from: 'João' })
    return way === 'relay' ? relayAppLink(code, [`ws://${at}`]) : `http://${at}/join#${code}`
  }
  if (way === 'relay') {
    await invite()
    await until(async () => (await owner.call('GET', '/api/shares')).relay === 'online', 'the owner on the relay')
  }
  const mine = async () => (await maria.call('GET', '/api/joined')).joined
  const people = async () => (await owner.call('GET', '/api/shares')).shares[0].people.map((p: { name: string; peer: string }) => `${p.name} ${p.peer}`)
  const both = () => until(async () => (await mine())[0]?.peer === 'online' && (await people()).every((p: string) => p.endsWith(' online')), 'her AIs on both sides')
  /** 15 s pass on both computers, and what they sent gets there. */
  const pass = async (n: number) => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(15_000)
      await new Promise((r) => setTimeout(r, 60))
    }
  }

  const joined = await maria.call('POST', '/api/joined', { invite: await invite(), name: 'Maria', useAIs: true })
  assert.ok(joined.id, JSON.stringify(joined))
  await both()
  // Her window: the owner's page through her engine (relay) or straight, with an event stream open.
  const page = await maria.call('POST', `/api/joined/${joined.id}/open`, {})
  const u = new URL(page.base)
  let window: 'open' | 'closed' | null = null
  const events = http.get({ host: '127.0.0.1', port: u.port, path: '/api/events', headers: { host: u.host, cookie: `ow_session=${page.session}`, 'x-openwizard': '1' } }, (r) => {
    window = 'open'
    r.resume().on('close', () => (window = 'closed')).on('error', () => { /* close follows */ })
  }).on('error', () => { /* close follows */ })
  undo.push(() => events.destroy())
  await until(() => window === 'open', 'her window')

  line.slow(150)
  await pass(12)
  line.slow(0)
  assert.deepEqual([(await mine())[0].peer, window], ['online', 'open'], 'a slow network is not a dead one')
  assert.equal((await owner.call('GET', `/api/shares/${share.id}/audit`)).audit.filter((a: { action: string }) => a.action === 'peer_offline').length, 0, 'nor did it blink')

  line.cut()
  await pass(2)
  assert.equal((await mine())[0].peer, 'online', 'half a minute of silence is still nothing')
  await pass(3)
  assert.notEqual((await mine())[0].peer, 'online', 'a minute is')
  if (way === 'relay') assert.equal(window, 'closed', 'her window hears it too') // straight, the page watches it itself (ui/src/engine.ts)
  await both()

  // The owner's computer gets another address: the old one answers nobody, and a new invite brings her back once, not twice.
  await line.close()
  assert.match((await maria.call('POST', `/api/joined/${joined.id}/open`, {})).error, /host_offline|relay_unavailable/)
  assert.equal((await mine()).length, 1, 'away is not ended')
  const again = await maria.call('POST', '/api/joined', { invite: await invite(moved), name: 'Maria', useAIs: true })
  assert.ok(again.id, JSON.stringify(again))
  await both()
  assert.deepEqual(await people(), ['Maria online'])
  assert.deepEqual((await mine()).map((j: { id: string }) => j.id), [again.id])
  assert.deepEqual(owner.te.engine.db.prepare(`SELECT name FROM agents WHERE peer_person_id IS NOT NULL AND archived_at IS NULL`).all().map((a) => a.name), ['Bia'])
})
