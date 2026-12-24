// The OpenWizard relay: a Worker in front of one Durable Object per room (a host and the guests talking to it), never a global
// one. It pipes WebSocket frames between a host and its guests and reads none of them: what goes through is end-to-end
// encrypted by the two engines (engine/relay.ts). It keeps one thing per room: the hash of the host token that first opened it. WebSocket Hibernation keeps idle connections free.
// The same protocol, close codes and limits run locally in relay/dev.ts (tests, tours); the limits are shared/relay.ts's.
import { DurableObject } from 'cloudflare:workers'

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ROOM_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/
const LIMITS = {
  frameBytes: 256 * 1024,
  roomBytesPerMinute: 32 * 1024 * 1024,
  guestsPerRoom: 16,
  guestsPerIp: 4,
  lookupsPerIpPerMinute: 30, // enforced by the LOOKUPS rate limit binding (wrangler.toml)
  helloBytes: 512,
  helloMs: 10_000,
  idleMs: 15 * 60_000,
}
const CLOSE = { bad: 4400, hostOffline: 4404, idle: 4408, replaced: 4409, tooBig: 4413, limit: 4429 }
const MAGIC = [0x4f, 0x57, 0x52, 0x31] // "OWR1"
const ALARM_MS = 5 * 60_000 // idle sweep and host ping while anyone is connected

/** The first n base32 characters of bytes (same as shared/relay.ts). */
function base32(bytes, n) {
  let out = ''
  let acc = 0
  let bits = 0
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff
    bits += 8
    while (bits >= 5 && out.length < n) {
      out += ALPHABET[(acc >>> (bits - 5)) & 31]
      bits -= 5
    }
    if (out.length >= n) break
  }
  return out
}

/** A WebSocket answer that only carries a close code (refusals the app tells apart), without waking a room. */
function refuse(code, reason) {
  const [client, server] = Object.values(new WebSocketPair())
  server.accept()
  server.close(code, reason)
  return new Response(null, { status: 101, webSocket: client })
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const m = /^\/(host|join)\/([^/]+)$/.exec(url.pathname)
    if (!m || !ROOM_RE.test(m[2])) return new Response(url.pathname === '/' ? 'OpenWizard relay\n' : 'not found\n', { status: url.pathname === '/' ? 200 : 404 })
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('expected a WebSocket\n', { status: 426 })
    const ip = req.headers.get('CF-Connecting-IP') ?? ''
    // Rate-limited per address before any room wakes: guests naming a room, and hosts (counted apart).
    if (env.LOOKUPS) {
      const { success } = await env.LOOKUPS.limit({ key: m[1] === 'join' ? ip : `host ${ip}` })
      if (!success) return refuse(CLOSE.limit, 'too many lookups')
    }
    return env.ROOMS.get(env.ROOMS.idFromName(m[2])).fetch(req)
  },
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.win = { at: 0, bytes: 0 } // bytes this minute; memory only (a hibernated room had no traffic)
  }

  async fetch(req) {
    const [, kind, room] = new URL(req.url).pathname.split('/')
    const ip = req.headers.get('CF-Connecting-IP') ?? ''
    const [client, server] = Object.values(new WebSocketPair())
    const now = Date.now()
    if (kind === 'host') {
      // Tags are fixed at accept: every host candidate is tagged 'host'; it is the room's host once its hello checks out.
      this.ctx.acceptWebSocket(server, ['host'])
      server.serializeAttachment({ kind: 'pending', room, ip, at: now, last: now })
    } else {
      const host = this.host()
      const guests = this.ctx.getWebSockets('guest')
      if (!host) return refuse(CLOSE.hostOffline, 'host offline')
      if (guests.length >= LIMITS.guestsPerRoom || guests.filter((g) => g.deserializeAttachment()?.ip === ip).length >= LIMITS.guestsPerIp)
        return refuse(CLOSE.limit, 'room full')
      const used = new Set(guests.map((g) => g.deserializeAttachment()?.ch))
      let ch = 1 + Math.floor(Math.random() * 0x7ffffffe)
      while (used.has(ch)) ch = 1 + Math.floor(Math.random() * 0x7ffffffe)
      this.ctx.acceptWebSocket(server, ['guest'])
      server.serializeAttachment({ kind: 'guest', ch, ip, at: now, last: now, greeted: false })
      host.send(JSON.stringify({ t: 'open', ch }))
    }
    await this.arm()
    return new Response(null, { status: 101, webSocket: client })
  }

  host() {
    return this.ctx.getWebSockets('host').find((w) => w.deserializeAttachment()?.kind === 'host') ?? null
  }

  guest(ch) {
    return this.ctx.getWebSockets('guest').find((g) => g.deserializeAttachment()?.ch === ch) ?? null
  }

  /** Bytes through the room this minute, both ways; false once over the limit. */
  count(n) {
    const now = Date.now()
    if (now - this.win.at >= 60_000) this.win = { at: now, bytes: 0 }
    this.win.bytes += n
    return this.win.bytes <= LIMITS.roomBytesPerMinute
  }

  touch(ws, extra = {}) {
    ws.serializeAttachment({ ...ws.deserializeAttachment(), ...extra, last: Date.now() })
  }

  async webSocketMessage(ws, msg) {
    const a = ws.deserializeAttachment() ?? {}
    const size = typeof msg === 'string' ? msg.length : msg.byteLength
    if (size > LIMITS.frameBytes) return ws.close(CLOSE.tooBig, 'frame too big')
    if (a.kind === 'pending') {
      // A host says who it is first: the room is its token's (first 8 base32 characters of the sha256).
      let v = null
      try {
        v = typeof msg === 'string' ? JSON.parse(msg) : null
      } catch {}
      if (!v || v.t !== 'host' || typeof v.token !== 'string' || v.token.length > 200) return ws.close(CLOSE.bad, 'not a host hello')
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v.token)))
      if (base32(digest, 8) !== a.room) return ws.close(CLOSE.bad, 'not this room')
      // The name is only 40 bits of the hash: another token with the same name must not take the room over.
      const full = base32(digest, 52)
      const mine = await this.ctx.blockConcurrencyWhile(async () => {
        const owner = await this.ctx.storage.get('owner')
        if (!owner) await this.ctx.storage.put('owner', full)
        return !owner || owner === full
      })
      if (!mine) return ws.close(CLOSE.bad, 'not this room')
      const old = this.host()
      if (old && old !== ws) {
        this.touch(old, { kind: 'replaced' }) // it may linger while it closes
        old.close(CLOSE.replaced, 'replaced')
        for (const g of this.ctx.getWebSockets('guest')) g.close(CLOSE.hostOffline, 'host offline')
      }
      this.touch(ws, { kind: 'host', pinged: false })
      ws.send(JSON.stringify({ t: 'ready' }))
      return
    }
    if ((a.kind === 'host' || a.greeted) && !this.count(size)) return ws.close(CLOSE.limit, 'too much')
    if (a.kind === 'host') {
      this.touch(ws, { pinged: false })
      if (typeof msg === 'string') {
        let m = null
        try {
          m = JSON.parse(msg)
        } catch {}
        if (m && m.t === 'close' && typeof m.ch === 'number') this.guest(m.ch)?.close(CLOSE.bad, 'closed by host')
        return
      }
      if (msg.byteLength < 4) return
      const ch = new DataView(msg).getUint32(0)
      const g = this.guest(ch)
      if (!g) return
      this.touch(g)
      g.send(msg.slice(4))
      return
    }
    if (a.kind !== 'guest') return ws.close(CLOSE.bad, 'unknown')
    // Our handshake first and nothing else: a small binary frame that starts with the magic; then binary frames only.
    if (typeof msg === 'string') return ws.close(CLOSE.bad, 'not ours')
    if (!a.greeted) {
      const head = new Uint8Array(msg, 0, Math.min(4, msg.byteLength))
      if (msg.byteLength > LIMITS.helloBytes || MAGIC.some((b, i) => head[i] !== b)) return ws.close(CLOSE.bad, 'not ours')
    }
    this.touch(ws, { greeted: true })
    const host = this.host()
    if (!host) return ws.close(CLOSE.hostOffline, 'host offline')
    const out = new Uint8Array(4 + msg.byteLength)
    new DataView(out.buffer).setUint32(0, a.ch)
    out.set(new Uint8Array(msg), 4)
    host.send(out)
  }

  async webSocketClose(ws, code) {
    const a = ws.deserializeAttachment() ?? {}
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code)
    } catch {}
    const h = this.host()
    if (a.kind === 'host' && (!h || h === ws)) {
      for (const g of this.ctx.getWebSockets('guest')) g.close(CLOSE.hostOffline, 'host offline')
    }
    if (a.kind === 'guest') this.host()?.send(JSON.stringify({ t: 'close', ch: a.ch }))
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws, 1011)
  }

  /** Every few minutes while anyone is connected: drop silent guests and hosts that never said hello, ping the host and
   *  drop it if the last ping went unanswered (a connection a router dropped without telling anyone). */
  async alarm() {
    const now = Date.now()
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() ?? {}
      if (a.kind === 'pending' && now - a.at > LIMITS.helloMs) ws.close(CLOSE.bad, 'no hello')
      else if (a.kind === 'guest' && (now - a.last > LIMITS.idleMs || (!a.greeted && now - a.at > LIMITS.helloMs))) ws.close(CLOSE.idle, 'idle')
      else if (a.kind === 'host') {
        if (a.pinged) ws.close(CLOSE.idle, 'no pong')
        else {
          ws.send('ping')
          ws.serializeAttachment({ ...a, pinged: true })
        }
      }
    }
    await this.arm()
  }

  async arm() {
    if (!this.ctx.getWebSockets().length) return
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS)
  }
}
