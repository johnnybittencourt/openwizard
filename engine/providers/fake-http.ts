// Fake HTTP provider (opencode serve, OpenAI-compatible servers): answers recorded requests, streams recorded SSE
// on GET /event, and streams a response body when the recording says {dir:'res', stream:true}.
import { appendFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Recording } from './recording.js'

const ID_SEG = /^(?:[a-z]{2,8}_[A-Za-z0-9]{8,}|[0-9a-f]{8}-[0-9a-f-]{27})$/
const key = (method: string, url: string) => `${method} ${url.split('?')[0]!.split('/').map((s) => (ID_SEG.test(s) ? ':id' : s)).join('/')}`

/** Fault buttons, counted in output frames (stdout lines, or SSE events for http). */
export type Knobs = { stallAt?: number; exitAt?: number; closeAt?: number; dupAt?: number; inlog?: string }
export function knobsFromEnv(env: (k: string) => string | undefined): Knobs {
  const n = (k: string) => (env(k) ? Number(env(k)) : undefined)
  return { stallAt: n('STALL_AT'), exitAt: n('EXIT_AT'), closeAt: n('CLOSE_AT'), dupAt: n('DUP_AT'), inlog: env('INLOG') }
}
/** One INLOG line (see testkit InlogEntry). Sync so an out-of-process reader never sees half a write. */
export function inlog(k: Knobs, e: Record<string, unknown>): void {
  if (k.inlog) appendFileSync(k.inlog, JSON.stringify({ pid: process.pid, at: Date.now(), ...e }) + '\n')
}
/** next() = copies to write for the next frame: 1, 2 (dupAt) or 0 once stalled, exited or closed (never again). */
export function frameGate(k: Knobs, on: { exit: () => void; close: () => void }) {
  let n = 0
  const g = {
    state: 'open' as 'open' | 'stalled' | 'exited' | 'closed',
    next(): number {
      if (g.state !== 'open') return 0
      if (n === k.stallAt || n === k.exitAt || n === k.closeAt) {
        g.state = n === k.exitAt ? 'exited' : n === k.closeAt ? 'closed' : 'stalled'
        if (g.state === 'exited') on.exit()
        if (g.state === 'closed') on.close()
        return 0
      }
      return ++n === k.dupAt ? 2 : 1
    },
  }
  return g
}

type Opts = { username?: string; password?: string; knobs?: Knobs; onExit?: () => void }

/**
 * Serves `rec` on 127.0.0.1. With a password, every request needs Basic auth (username defaults to "opencode").
 * A matched request unlocks the SSE events recorded after it, up to the next request. Ids in a request path that
 * differ from the recorded ones (a session made by an earlier server) are rewritten in everything served after.
 */
export function serveRecording(rec: Recording, o: Opts = {}, port = 0) {
  const ev = rec.events
  const k = o.knobs ?? {}
  const nextReq = (from: number) => {
    let j = from
    while (j < ev.length && ev[j]!.dir !== 'req') j++
    return j
  }
  // sse events that belong to a streamed response body, not to GET /event
  const owned = new Set<number>()
  ev.forEach((e, i) => {
    if (e.dir === 'res' && e.stream) for (let j = i + 1; j < nextReq(i); j++) owned.add(j)
  })
  let unlocked = nextReq(0)
  const used = new Set<number>()
  const ids = new Map<string, string>()
  const rw = (s: string) => {
    for (const [a, b] of ids) s = s.replaceAll(a, b)
    return s
  }
  const clients = new Set<{ res: ServerResponse; at: number }>()
  const sockets = new Set<Socket>()
  const kill = () => {
    for (const s of sockets) s.destroy()
    server.close()
  }
  const gate = frameGate(k, { exit: o.onExit ?? kill, close: () => clients.forEach((c) => c.res.end()) })
  const frame = (res: ServerResponse, data: string) => {
    for (let n = gate.next(); n > 0; n--) res.write(`data: ${rw(data)}\n\n`) // ponytail: sse dt ignored, add pacing when a test needs it
  }
  const pump = () => {
    for (const c of clients)
      for (; c.at < unlocked; c.at++) {
        const e = ev[c.at]!
        if (e.dir === 'sse' && !owned.has(c.at)) frame(c.res, e.data)
      }
  }
  const expected = o.password ? 'Basic ' + Buffer.from(`${o.username ?? 'opencode'}:${o.password}`).toString('base64') : null

  const server = createServer((req, res) => {
    if (expected && req.headers.authorization !== expected) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="Secure Area"' }).end('Unauthorized')
      return
    }
    const url = req.url ?? '/'
    const k2 = key(req.method ?? 'GET', url)
    if (k2 === 'GET /event') {
      inlog(k, { kind: 'req', method: 'GET', path: url, body: null })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }).flushHeaders()
      const c = { res, at: 0 }
      clients.add(c)
      req.on('close', () => clients.delete(c))
      pump()
      return
    }
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      let body: unknown = raw === '' ? null : raw
      try {
        body = raw === '' ? null : JSON.parse(raw)
      } catch {}
      inlog(k, { kind: 'req', method: req.method, path: url, body })
      const i = ev.findIndex((e, n) => !used.has(n) && e.dir === 'req' && key(e.method, e.path) === k2)
      if (i < 0) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end(`not in recording: ${k2}`)
        return
      }
      used.add(i)
      const q = ev[i] as Extract<typeof ev[number], { dir: 'req' }>
      const got = url.split('?')[0]!.split('/')
      q.path.split('?')[0]!.split('/').forEach((s, j) => ID_SEG.test(s) && got[j] && got[j] !== s && ids.set(s, got[j]!))
      const r = ev.slice(i + 1).find((e) => e.dir === 'res')
      const status = r && r.dir === 'res' ? r.status : 500
      const body2 = r && r.dir === 'res' ? r.body : undefined
      unlocked = Math.max(unlocked, nextReq(i + 1))
      if (r && r.dir === 'res' && r.stream) {
        res.writeHead(status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }).flushHeaders()
        for (let j = i + 1; j < nextReq(i + 1); j++) if (owned.has(j)) frame(res, (ev[j] as { data: string }).data)
        if (gate.state !== 'stalled') res.end() // a stalled stream stays open: the client must give up
      } else if (body2 === undefined || body2 === null || body2 === '') res.writeHead(status).end()
      else if (typeof body2 === 'string') res.writeHead(status, { 'content-type': 'text/plain' }).end(rw(body2))
      else res.writeHead(status, { 'content-type': 'application/json' }).end(rw(JSON.stringify(body2)))
      pump()
    })
  })
  server.on('connection', (s) => (sockets.add(s), s.on('close', () => sockets.delete(s))))
  return new Promise<{ server: typeof server; port: number; url: string }>((ok, fail) => {
    server.once('error', fail)
    server.listen(port, '127.0.0.1', () => {
      const p = (server.address() as AddressInfo).port
      ok({ server, port: p, url: `http://127.0.0.1:${p}` })
    })
  })
}
