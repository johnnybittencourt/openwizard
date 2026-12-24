// A relay to run here: the same rooms, frames, close codes and limits as relay/worker.js, on Node with no dependency: the app's
// own on the same network (engine/lan.ts), the tests and the tours (`node dist/relay/dev.js [port]`, then OPENWIZARD_RELAY_URL=ws://…).
// Not for the internet: no TLS, memory only. Like the real one it only pipes bytes: it can read nothing of what goes through.
import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { base32, RELAY_CLOSE, RELAY_LIMITS, ROOM_LEN, ROOM_RE } from '../shared/relay.js'

type Limits = { -readonly [K in keyof typeof RELAY_LIMITS]: number } & { guestBytesPerMinute: number; guestUnsentBytes: number }
/** On the owner's own network each guest has a limit of their own: one who passes it goes, the others stay. */
const GUEST_BYTES = 128 * 1024 * 1024
const GUEST_UNSENT = 64 * 1024 * 1024 // waiting for a guest that stopped reading; the largest file of the app is far below it
export type DevRelayOpts = { port?: number; limits?: Partial<Limits>
  /** Open to the network for this one room: its host on this computer, its guests from addresses `from` accepts. */
  lan?: { room: string; from(ip: string): boolean }
  /** Every frame as it passes, both ways (the tests check nothing readable crosses). */
  tap?(frame: Buffer): void }
export type DevRelay = { url: string; close(): Promise<void> }

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAGIC = Buffer.from('OWR1')
const LOOPBACK = /^(::ffff:)?127\./

type Conn = { ip: string; closed: boolean; unsent(): number; send(data: Buffer | string): void; close(code: number, reason?: string): void
  onMessage?(data: Buffer, text: boolean): void; onClose?(): void; touch?(): void /* a guest's idle clock, reset by traffic both ways */ }

const header = (op: number, len: number): Buffer => {
  if (len < 126) return Buffer.from([0x80 | op, len])
  if (len < 65_536) {
    const b = Buffer.from([0x80 | op, 126, 0, 0])
    b.writeUInt16BE(len, 2)
    return b
  }
  const b = Buffer.alloc(10)
  b[0] = 0x80 | op
  b[1] = 127
  b.writeBigUInt64BE(BigInt(len), 2)
  return b
}

/** A server side WebSocket on an upgraded socket: masked client frames in, plain frames out, pings answered. */
function wsConn(sock: Duplex, first: Buffer, ip: string, maxFrame: number): Conn {
  let buf = first
  let parts: Buffer[] = []
  let partBytes = 0
  let partText = false
  const c: Conn = {
    ip,
    closed: false,
    unsent: () => sock.writableLength,
    send(data) {
      if (c.closed) return
      const text = typeof data === 'string'
      const payload = text ? Buffer.from(data) : data
      sock.write(Buffer.concat([header(text ? 1 : 2, payload.length), payload]))
    },
    close(code, reason = '') {
      if (c.closed) return
      c.closed = true
      const r = Buffer.from(reason).subarray(0, 120)
      const p = Buffer.alloc(2 + r.length)
      p.writeUInt16BE(code)
      r.copy(p, 2)
      sock.end(Buffer.concat([header(8, p.length), p]))
      setTimeout(() => sock.destroy(), 2000).unref() // a peer that never hangs up would keep its place
      c.onClose?.()
    },
  }
  const read = () => {
    while (!c.closed && buf.length >= 2) {
      const fin = (buf[0]! & 0x80) !== 0
      const op = buf[0]! & 0x0f
      let len = buf[1]! & 0x7f
      let at = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        at = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        const big = buf.readBigUInt64BE(2)
        len = big > BigInt(maxFrame) ? maxFrame + 1 : Number(big)
        at = 10
      }
      if (len > maxFrame) return c.close(RELAY_CLOSE.tooBig, 'frame too big')
      if ((buf[1]! & 0x80) === 0) return c.close(1002, 'unmasked')
      if (op >= 8 && len > 125) return c.close(1002, 'bad control')
      if (buf.length < at + 4 + len) return
      const mask = buf.subarray(at, at + 4)
      const payload = Buffer.from(buf.subarray(at + 4, at + 4 + len))
      for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!
      buf = buf.subarray(at + 4 + len)
      if (op === 8) return c.close(1000)
      if (op === 9) sock.writableLength > maxFrame ? sock.destroy() : sock.write(Buffer.concat([header(10, payload.length), payload]))
      else if (op === 0 || op === 1 || op === 2) {
        if (op !== 0) {
          parts = []
          partBytes = 0
          partText = op === 1
        }
        if ((partBytes += payload.length) > maxFrame) return c.close(RELAY_CLOSE.tooBig, 'frame too big')
        if (payload.length) parts.push(payload)
        if (!fin) continue
        const all = Buffer.concat(parts)
        parts = []
        c.onMessage?.(all, partText)
      } else if (op !== 10) return c.close(1002, 'bad opcode')
    }
  }
  sock.on('data', (d: Buffer) => {
    if (c.closed) return
    buf = Buffer.concat([buf, d])
    read()
  })
  sock.on('close', () => {
    if (c.closed) return
    c.closed = true
    c.onClose?.()
  })
  sock.on('error', () => sock.destroy())
  queueMicrotask(read)
  return c
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export async function startDevRelay(o: DevRelayOpts = {}): Promise<DevRelay> {
  const L: Limits = { ...RELAY_LIMITS, guestBytesPerMinute: GUEST_BYTES, guestUnsentBytes: GUEST_UNSENT, ...o.limits }
  type Win = { at: number; bytes: number }
  type Room = { host: Conn | null; guests: Map<number, Conn>; next: number; win: Win }
  const wins = new WeakMap<Conn, Win>()
  const rooms = new Map<string, Room>()
  const lookups = new Map<string, number[]>()
  const owners = new Map<string, string>() // room -> the whole hash of the token that first opened it
  const conns = new Map<Conn, Duplex>()
  const roomFor = (id: string): Room => {
    let r = rooms.get(id)
    if (!r) rooms.set(id, (r = { host: null, guests: new Map(), next: 1, win: { at: 0, bytes: 0 } }))
    return r
  }
  const tidy = (id: string, r: Room) => !r.host && !r.guests.size && rooms.get(id) === r && rooms.delete(id)
  const within = (w: Win, n: number, limit: number): boolean => {
    const now = Date.now()
    if (now - w.at >= 60_000) Object.assign(w, { at: now, bytes: 0 })
    w.bytes += n
    return w.bytes <= limit
  }
  /** Bytes through a room this minute, both ways; false once over the limit. On the owner's network, of each guest alone. */
  const count = (r: Room, n: number): boolean => !!o.lan || within(r.win, n, L.roomBytesPerMinute)
  const countGuest = (g: Conn, n: number): boolean => {
    if (!o.lan) return true
    let w = wins.get(g)
    if (!w) wins.set(g, (w = { at: 0, bytes: 0 }))
    return within(w, n, L.guestBytesPerMinute)
  }

  function asHost(c: Conn, id: string): void {
    const wait = setTimeout(() => c.close(RELAY_CLOSE.bad, 'no hello'), L.helloMs)
    c.onClose = () => clearTimeout(wait)
    c.onMessage = (d, text) => {
      let v: unknown = null
      try {
        v = text ? JSON.parse(d.toString('utf8')) : null
      } catch { /* refused below */ }
      // The room is the host token's: only who holds it may be the host (the first 8 base32 characters of its sha256).
      const token = isObj(v) && v.t === 'host' && typeof v.token === 'string' && v.token.length <= 200 ? v.token : null
      const hash = token === null ? null : createHash('sha256').update(token, 'utf8').digest()
      if (!hash || base32(hash, ROOM_LEN) !== id || (owners.get(id) ?? hash.toString('hex')) !== hash.toString('hex')) return c.close(RELAY_CLOSE.bad, 'not this room')
      owners.set(id, hash.toString('hex'))
      clearTimeout(wait)
      const r = roomFor(id)
      r.host?.close(RELAY_CLOSE.replaced, 'replaced')
      rooms.set(id, r) // closing the old one may have dropped the room
      r.host = c
      c.onClose = () => {
        if (r.host !== c) return
        r.host = null
        for (const g of [...r.guests.values()]) g.close(RELAY_CLOSE.hostOffline, 'host offline')
        tidy(id, r)
      }
      c.onMessage = (data, isText) => {
        if (!count(r, data.length)) return c.close(RELAY_CLOSE.limit, 'too much')
        o.tap?.(data)
        if (isText) {
          let m: unknown = null
          try {
            m = JSON.parse(data.toString('utf8'))
          } catch { /* 'pong' and anything else: nothing to do */ }
          if (isObj(m) && m.t === 'close' && typeof m.ch === 'number') r.guests.get(m.ch)?.close(RELAY_CLOSE.bad, 'closed by host')
          return
        }
        if (data.length < 4) return
        const g = r.guests.get(data.readUInt32BE(0))
        if (!g) return
        if (!countGuest(g, data.length) || g.unsent() > L.guestUnsentBytes) return g.close(RELAY_CLOSE.limit, 'too much')
        g.touch?.()
        g.send(data.subarray(4))
      }
      c.send(JSON.stringify({ t: 'ready' }))
    }
  }

  function asGuest(c: Conn, id: string): void {
    const now = Date.now()
    const hits = (lookups.get(c.ip) ?? []).filter((at) => at > now - 60_000)
    if (hits.length >= L.lookupsPerIpPerMinute) return c.close(RELAY_CLOSE.limit, 'too many lookups')
    hits.push(now)
    lookups.set(c.ip, hits)
    const r = rooms.get(id)
    const host = r?.host
    if (!r || !host) return c.close(RELAY_CLOSE.hostOffline, 'host offline')
    const fromIp = [...r.guests.values()].filter((g) => g.ip === c.ip).length
    if (r.guests.size >= L.guestsPerRoom || fromIp >= L.guestsPerIp) return c.close(RELAY_CLOSE.limit, 'room full')
    const ch = r.next++
    r.guests.set(ch, c)
    let greeted = false
    const wait = setTimeout(() => c.close(RELAY_CLOSE.bad, 'no hello'), L.helloMs)
    let idle = setTimeout(() => c.close(RELAY_CLOSE.idle, 'idle'), L.idleMs)
    c.touch = () => {
      clearTimeout(idle)
      idle = setTimeout(() => c.close(RELAY_CLOSE.idle, 'idle'), L.idleMs)
    }
    c.onClose = () => {
      clearTimeout(wait)
      clearTimeout(idle)
      if (r.guests.get(ch) !== c) return
      r.guests.delete(ch)
      r.host?.send(JSON.stringify({ t: 'close', ch }))
      tidy(id, r)
    }
    c.onMessage = (d, text) => {
      // Our handshake first, nothing else: a small binary frame that starts with the magic; then binary frames only.
      if (text || (!greeted && (d.length > L.helloBytes || !d.subarray(0, 4).equals(MAGIC)))) return c.close(RELAY_CLOSE.bad, 'not ours')
      greeted = true
      clearTimeout(wait)
      if (!count(r, d.length) || !countGuest(c, d.length)) return c.close(RELAY_CLOSE.limit, 'too much')
      o.tap?.(d)
      c.touch?.()
      const h = Buffer.alloc(4)
      h.writeUInt32BE(ch)
      r.host?.send(Buffer.concat([h, d]))
    }
    host.send(JSON.stringify({ t: 'open', ch }))
  }

  const server = http.createServer((req, res) => void res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/plain', 'x-openwizard': 'relay', connection: 'close' }).end('OpenWizard relay (dev)\n'))
  server.on('upgrade', (req: http.IncomingMessage, sock: Duplex, head: Buffer) => {
    sock.on('error', () => sock.destroy()) // Node took its own listener off: without one a reset here ends the whole app
    const m = /^\/(host|join)\/([^/?#]+)$/.exec(req.url ?? '')
    const key = req.headers['sec-websocket-key']
    const ip = req.socket.remoteAddress ?? ''
    // Guests are apps, which send no Origin: a web page open on this computer has no business here.
    if (o.lan && (req.headers.origin || m?.[2] !== o.lan.room || (m[1] === 'host' && !LOOPBACK.test(ip)))) return void sock.destroy()
    if (!m || !ROOM_RE.test(m[2]!) || typeof key !== 'string' || String(req.headers.upgrade).toLowerCase() !== 'websocket')
      return void sock.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n', () => sock.destroy())
    sock.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${createHash('sha1').update(key + GUID).digest('base64')}`, '', ''].join('\r\n'))
    const c = wsConn(sock, Buffer.from(head), ip, L.frameBytes)
    conns.set(c, sock)
    sock.on('close', () => conns.delete(c))
    if (m[1] === 'host') asHost(c, m[2]!)
    else asGuest(c, m[2]!)
  })
  const { lan } = o
  if (lan) {
    const perIp = new Map<string, number>()
    server.maxConnections = 64
    server.headersTimeout = server.requestTimeout = L.helloMs
    server.on('connection', (s) => {
      const ip = s.remoteAddress ?? ''
      if (LOOPBACK.test(ip)) return
      const n = (perIp.get(ip) ?? 0) + 1
      if (!lan.from(ip) || n > L.guestsPerIp * 2) return void s.destroy() // one computer cannot take every place
      perIp.set(ip, n)
      s.on('close', () => (perIp.get(ip)! > 1 ? perIp.set(ip, perIp.get(ip)! - 1) : perIp.delete(ip)))
    })
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(o.port ?? 0, lan ? '0.0.0.0' : '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  return {
    url: `ws://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      // The close frame, then the socket itself: an upgraded socket keeps server.close() waiting until its peer hangs up.
      for (const [c, sock] of [...conns]) {
        c.close(1001, 'relay closing')
        sock.destroy()
      }
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const relay = await startDevRelay({ port: Number(process.argv[2] ?? 8790) })
  console.log(`relay ${relay.url}`)
}
