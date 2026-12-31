// Sharing a project with another computer: both engines keep a WebSocket to a relay (relay/: this computer's own on the same
// network, engine/lan.ts, or one the person runs on the internet), which only pipes frames between them. Everything that goes through is end-to-end encrypted here (X25519 + AES-256-GCM): the relay
// sees bytes, never a request, a cookie or a reply.
//
// Host: one outbound socket while it has live shares; each guest arrives on it as a channel. A channel says hello, gets a
// welcome with a key confirm, then carries HTTP requests that this engine replays against its own server on loopback, as a
// guest session like any other (the cookie decides, never the relay). Guest: one tunnel per joined share, dialed when something
// asks and closed when idle, a fetch for the engine (engine/joined.ts, engine/peer.ts) and a loopback proxy for the window.
//
// Handshake (relay/README.md has the bytes): the guest sends an ephemeral X25519 key G and either an invite tag (a hash of the
// scrypt of the short code) or a session proof (its person id and an HMAC with its session's hash). The host answers with an
// ephemeral key H, its long-term key S and a confirm: keys = HKDF(DH(g,H) | DH(g,S) | psk), psk = the invite key or nothing.
// An invite guest pins S; later it only accepts that S. The relay can neither read nor stand in for either side.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, type KeyObject, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { BRAND } from '../shared/brand.js'
import { createLan } from './lan.js'
import { base32, isRelayUrl, parseRelayBase, RELAY_CLOSE, type RelayBase, ROOM_LEN, roomOfCode } from '../shared/relay.js'
import { pick, type Values } from '../shared/settings.js'
import { onSilence } from '../shared/silence.js'
import type { Clock } from './clock.js'
import { type Db, tx } from './db.js'
import { sha256Hex } from './devices.js'
import { PEER_HEADER } from './peer.js'
import { isObj, one } from './rows.js'
import { unseal } from './secretFile.js'

export type RelayFail = 'host_offline' | 'relay_unavailable' | 'invalid_code' | 'revoked' | 'rate_limited'
export class RelayError extends Error {
  constructor(readonly code: RelayFail) {
    super(code)
  }
}

const MAGIC = Buffer.from('OWR1')
const HELLO_INVITE = 1
const HELLO_SESSION = 2
const WELCOME = 0x10
const DENY = 0x11
const DENY_UNKNOWN = 1
const DENY_REVOKED = 2
const M = { req: 1, reqBody: 2, reqEnd: 3, res: 4, resBody: 5, resEnd: 6, abort: 7 } as const
const EMPTY = Buffer.alloc(0)
const CHUNK = 64 * 1024 // well under the relay's frame limit once sealed
const DIAL_MS = 10_000
const PICK_MS = 4_000
const IDLE_MS = 60_000 // a guest tunnel with nothing in flight closes after this
/** The host looks at its relay every minute. A relay on the internet pings it every 5: past two pings, that connection is dead. */
const HOST_LOOK_MS = 60_000
const HOST_QUIET_LOOKS = 11
const ASLEEP_MS = 3 * HOST_LOOK_MS // a look this late: the computer slept, and the relay may have let go meanwhile
const UNANSWERED_MS = 5_000
const MAX_STREAMS = 64
const MAX_CHANNELS = 64
const IDENTITY_KEY = 'relay.identity'
const INVITE_KEY = 'relay.invite:'
/** Request headers that cross the relay (both ways of building them use this list); anything else stays behind. */
const PASS = new Set(['accept', 'accept-language', 'cache-control', 'content-type', 'content-length', 'cookie', 'if-modified-since', 'if-none-match',
  'last-event-id', 'range', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'user-agent', 'x-openwizard', PEER_HEADER, 'origin'])
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer'])
/** Never through the relay: pairing a device of the owner, routine webhooks, connector sign-in callbacks. */
const ENDED_MS = 7 * 86_400_000
const CLOSED_PATHS = /^\/(api\/pair\/|hooks\/|oauth\/)/

// --- crypto -------------------------------------------------------------------------------------------------------------

const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64url')
const rawPub = (k: KeyObject): Buffer => Buffer.from(String(k.export({ format: 'jwk' }).x ?? ''), 'base64url')
const dh = (priv: KeyObject, pub: Uint8Array): Buffer =>
  diffieHellman({ privateKey: priv, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64(pub) }, format: 'jwk' }) })

type Keys = { up: Buffer; down: Buffer; confirm: Buffer }
function sessionKeys(g: Buffer, h: Buffer, s: Buffer, shared: Buffer, psk: Buffer): Keys {
  const okm = Buffer.from(hkdfSync('sha256', Buffer.concat([shared, psk]), Buffer.concat([g, h, s]), 'openwizard-relay-1', 96))
  return { up: okm.subarray(0, 32), down: okm.subarray(32, 64), confirm: createHmac('sha256', okm.subarray(64)).update('host').digest() }
}

type Pipe = { seal(p: Buffer): Buffer; open(c: Buffer): Buffer }
/** One key per direction, the counter as nonce: a frame dropped, replayed or reordered by the relay fails to open. */
function pipe(sealKey: Buffer, openKey: Buffer): Pipe {
  let sealed = 0n
  let opened = 0n
  const iv = (n: bigint) => {
    const b = Buffer.alloc(12)
    b.writeBigUInt64BE(n, 4)
    return b
  }
  return {
    seal(p) {
      const c = createCipheriv('aes-256-gcm', sealKey, iv(sealed++))
      return Buffer.concat([c.update(p), c.final(), c.getAuthTag()])
    },
    open(c) {
      if (c.length < 16) throw new Error('short frame')
      const d = createDecipheriv('aes-256-gcm', openKey, iv(opened++))
      d.setAuthTag(c.subarray(c.length - 16))
      return Buffer.concat([d.update(c.subarray(0, c.length - 16)), d.final()])
    },
  }
}

const frame = (kind: number, stream: number, payload: Buffer = EMPTY): Buffer => {
  const h = Buffer.alloc(5)
  h[0] = kind
  h.writeUInt32BE(stream, 1)
  return Buffer.concat([h, payload])
}

/** The invite's key: scrypt of the code, so a stolen tag or confirm costs scrypt per guess. */
export const inviteKey = (code: string): Promise<Buffer> => new Promise((resolve, reject) =>
  scrypt(code, 'openwizard-relay-invite', 32, { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))))
const inviteTag = (k: Buffer): Buffer => createHash('sha256').update('owr-tag').update(k).digest().subarray(0, 16)
const sessionProof = (sessionHash: string, g: Buffer, personId: string): Buffer =>
  createHmac('sha256', sessionHash).update('owr-session').update(g).update(personId).digest()

/** The room a host token claims on the relay (the relay checks the same: first 8 base32 characters of its sha256). */
export const roomOfToken = (token: string): string => base32(createHash('sha256').update(token, 'utf8').digest(), ROOM_LEN)

type Identity = { room: string; token: string; priv: KeyObject; pub: Buffer }
/** This host's relay identity, made once: the room token (never leaves for anyone but the relay) and the long-term key. */
function identity(db: Db): Identity {
  const row = one<{ value: string }>(db, 'SELECT value FROM kv WHERE key = ?', IDENTITY_KEY)
  let v: Record<string, unknown> | null = null
  try {
    const parsed: unknown = row ? JSON.parse(row.value) : null
    v = isObj(parsed) && typeof parsed.token === 'string' && typeof parsed.d === 'string' && typeof parsed.x === 'string' ? parsed : null
  } catch { /* remade below */ }
  if (!v) {
    const jwk = generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' })
    const made = { token: randomBytes(32).toString('base64url'), d: jwk.d, x: jwk.x }
    tx(db, () => db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(IDENTITY_KEY, JSON.stringify(made)))
    v = made
  }
  const priv = createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: String(v.d), x: String(v.x) }, format: 'jwk' })
  return { room: roomOfToken(String(v.token)), token: String(v.token), priv, pub: Buffer.from(String(v.x), 'base64url') }
}

// --- host ---------------------------------------------------------------------------------------------------------------

export type RelayHost = {
  /** This host's room: the first half of every invite code it makes. */
  room(): string
  /** This host's long-term public key, the one guests pin (RelayBase.hostKey). */
  key(): string
  /** Makes an invite code redeemable through the relay (its scrypt key kept by tag until a week after it expires). */
  register(code: string, expiresAt: number): Promise<void>
  /** Connects while there are live shares and a relay is set, disconnects otherwise. Called when shares change. */
  sync(): void
  state(): 'off' | 'connecting' | 'online'
  /** Something is shared (or ended so recently that its people may still need to hear it). */
  live(): boolean
  close(): void
}
type HostChan = { ch: number; pipe: Pipe | null; mode: 'invite' | 'session'; streams: Map<number, http.ClientRequest> }
export type RelayOpts = { db: Db; clock: Clock; url(): string /* '' = off */; target(): string | null /* this engine's own API */
  lan?(): boolean /* the owner allows people on the same network (engine/lan.ts), used while url() is off */
  onChange?(): void /* the host's state() changed (the Compartilhamento page follows it) */ }

function createHost(o: RelayOpts): RelayHost {
  let id: Identity | null = null
  const me = () => (id ??= identity(o.db))
  let ws: WebSocket | null = null
  let at = '' // the relay ws is on
  let ready = false
  let tries = 0
  let retry: NodeJS.Timeout | undefined
  let closed = false
  let pinger = '' // the relay seen pinging: this computer's own (engine/lan.ts) never does, and its silence means nothing
  const chans = new Map<number, HostChan>()

  const live = () => !closed && !!o.target()
    // A share that ended keeps the host here for a while: only it can tell the people who were in it that it ended.
    && !!one(o.db, `SELECT 1 FROM shares s WHERE kind = 'project' AND (revoked_at IS NULL OR (revoked_at > ?
      AND EXISTS (SELECT 1 FROM share_people p WHERE p.share_id = s.id AND p.device_id IS NOT NULL))) LIMIT 1`, o.clock.now() - ENDED_MS)
  const want = () => isRelayUrl(o.url()) && live()
  const toRelay = (ch: number, payload: Buffer) => {
    const s = ws
    if (!s || s.readyState !== WebSocket.OPEN) return
    const h = Buffer.alloc(4)
    h.writeUInt32BE(ch)
    s.send(Buffer.concat([h, payload]))
  }
  const endChan = (ch: number) => {
    const c = chans.get(ch)
    if (!c) return
    chans.delete(ch)
    for (const r of c.streams.values()) r.destroy()
  }
  const kick = (ch: number) => {
    endChan(ch)
    const s = ws
    if (s && s.readyState === WebSocket.OPEN) s.send(JSON.stringify({ t: 'close', ch }))
  }

  function hello(c: HostChan, b: Buffer): void {
    const deny = (why: number) => (toRelay(c.ch, Buffer.concat([MAGIC, Buffer.from([DENY, why])])), kick(c.ch))
    if (b.length < 37 || !b.subarray(0, 4).equals(MAGIC)) return kick(c.ch)
    const g = Buffer.from(b.subarray(5, 37))
    let psk = EMPTY
    if (b[4] === HELLO_INVITE && b.length === 53) {
      const row = one<{ value: string }>(o.db, 'SELECT value FROM kv WHERE key = ?', `${INVITE_KEY}${b.subarray(37, 53).toString('hex')}`)
      if (!row) return deny(DENY_UNKNOWN)
      psk = Buffer.from(String((JSON.parse(row.value) as { k?: unknown }).k ?? ''), 'base64url')
      c.mode = 'invite'
    } else if (b[4] === HELLO_SESSION && b.length > 38) {
      const n = b[37]!
      const person = b.subarray(38, 38 + n).toString('utf8')
      const proof = b.subarray(38 + n)
      if (!n || proof.length !== 32) return kick(c.ch)
      const s = one<{ session_hash: string }>(o.db, `SELECT d.session_hash FROM share_people p JOIN shares s ON s.id = p.share_id
        JOIN devices d ON d.id = p.device_id WHERE p.id = ? AND p.revoked_at IS NULL AND s.revoked_at IS NULL AND s.kind = 'project'
        AND d.revoked_at IS NULL`, person)
      if (!s || !timingSafeEqual(sessionProof(s.session_hash, g, person), proof)) return deny(DENY_REVOKED)
      c.mode = 'session'
    } else return kick(c.ch)
    const e = generateKeyPairSync('x25519')
    const h = rawPub(e.publicKey)
    let shared: Buffer
    try {
      shared = Buffer.concat([dh(e.privateKey, g), dh(me().priv, g)])
    } catch {
      return kick(c.ch) // a key that is not a point
    }
    const k = sessionKeys(g, h, me().pub, shared, psk)
    c.pipe = pipe(k.down, k.up)
    toRelay(c.ch, Buffer.concat([MAGIC, Buffer.from([WELCOME]), h, me().pub, k.confirm]))
  }

  /** The request a guest sent, as this engine's server will see it; null when it may not go there. */
  function forwardHead(head: unknown, mode: HostChan['mode'], target: string): { url: string; method: string; headers: http.OutgoingHttpHeaders } | null {
    if (!isObj(head) || typeof head.method !== 'string' || typeof head.path !== 'string' || !isObj(head.headers)) return null
    const method = head.method.toUpperCase()
    if (!head.path.startsWith('/')) return null
    // As the engine will read it: a path is judged with its dot segments already resolved.
    let u: URL
    try {
      u = new URL(head.path, target)
    } catch {
      return null
    }
    const p = u.pathname
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || head.path.length > 4096
      || u.origin !== new URL(target).origin || CLOSED_PATHS.test(p)) return null
    // An invite channel only redeems the invite; everything else waits for the session it gets.
    if (mode === 'invite' && (method !== 'POST' || `${p}${u.search}` !== '/api/share/join')) return null
    const headers: http.OutgoingHttpHeaders = { host: u.host, 'x-openwizard-via': o.lan?.() ? 'direct' : 'relay' }
    for (const [k, v] of Object.entries(head.headers)) if (PASS.has(k.toLowerCase()) && typeof v === 'string') headers[k.toLowerCase()] = v
    if (headers.origin !== undefined) headers.origin = u.origin
    return { url: u.href, method, headers }
  }

  function onPlain(c: HostChan, kind: number, sid: number, body: Buffer): void {
    const send = (k: number, payload?: Buffer) => c.pipe && toRelay(c.ch, c.pipe.seal(frame(k, sid, payload)))
    if (kind === M.req) {
      if (c.streams.has(sid) || c.streams.size >= MAX_STREAMS) return void send(M.abort)
      let head: unknown
      try {
        head = JSON.parse(body.toString('utf8'))
      } catch {
        return void send(M.abort)
      }
      const target = o.target()
      const f = target ? forwardHead(head, c.mode, target) : null
      if (!f) {
        send(M.res, Buffer.from(JSON.stringify({ status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } })))
        send(M.resBody, Buffer.from('{"error":"forbidden"}'))
        return void send(M.resEnd)
      }
      let req: http.ClientRequest
      try {
        // A connection of its own: bytes past this request's end must never be read as the start of another, unchecked one.
        req = http.request(f.url, { agent: false, method: f.method, headers: f.headers })
      } catch { // a header Node refuses to send
        return void send(M.abort)
      }
      c.streams.set(sid, req)
      req.on('response', (res) => {
        const headers: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v
        send(M.res, Buffer.from(JSON.stringify({ status: res.statusCode ?? 502, headers })))
        res.on('data', (d: Buffer) => {
          for (let i = 0; i < d.length; i += CHUNK) send(M.resBody, d.subarray(i, i + CHUNK))
        })
        res.on('end', () => c.streams.delete(sid) && send(M.resEnd))
        res.on('error', () => c.streams.delete(sid) && send(M.abort))
      })
      req.on('error', () => c.streams.delete(sid) && send(M.abort))
      return
    }
    const req = c.streams.get(sid)
    if (!req) return
    if (kind === M.reqBody) req.write(body)
    else if (kind === M.reqEnd) req.end()
    else if (kind === M.abort) {
      c.streams.delete(sid)
      req.destroy()
    }
  }

  function onChan(c: HostChan, data: Buffer): void {
    if (!c.pipe) return hello(c, data)
    let plain: Buffer
    try {
      plain = c.pipe.open(data)
    } catch {
      return kick(c.ch)
    }
    if (plain.length < 5) return kick(c.ch)
    onPlain(c, plain[0]!, plain.readUInt32BE(1), plain.subarray(5))
  }

  function control(text: string): void {
    if (text === 'ping') return (pinger = at), void ws?.send('pong')
    let m: unknown
    try {
      m = JSON.parse(text)
    } catch {
      return
    }
    if (!isObj(m)) return
    if (m.t === 'ready') {
      ready = true
      tries = 0
      o.onChange?.()
    } else if (m.t === 'open' && typeof m.ch === 'number') {
      if (chans.size >= MAX_CHANNELS) return kick(m.ch)
      chans.set(m.ch, { ch: m.ch, pipe: null, mode: 'invite', streams: new Map() })
    } else if (m.t === 'close' && typeof m.ch === 'number') endChan(m.ch)
  }

  function connect(): void {
    clearTimeout(retry)
    retry = undefined
    if (ws || !want()) return
    let sock: WebSocket
    try {
      at = o.url()
      sock = new WebSocket(`${at.replace(/\/+$/, '')}/host/${me().room}`)
    } catch {
      return later()
    }
    ws = sock
    ready = false
    const dead = () => {
      if (ws !== sock) return
      drop()
      o.onChange?.()
      tries = 0
      connect()
    }
    let looked = Date.now()
    let quiet = 0
    const look = setInterval(() => {
      if (ws !== sock) return clearInterval(look)
      const late = Date.now() - looked > ASLEEP_MS
      looked = Date.now()
      if ((late && !o.lan?.()) || (++quiet >= HOST_QUIET_LOOKS && pinger === at)) dead()
    }, HOST_LOOK_MS)
    look.unref()
    sock.binaryType = 'arraybuffer'
    sock.addEventListener('open', () => sock.send(JSON.stringify({ t: 'host', token: me().token })))
    sock.addEventListener('message', (e) => {
      if (ws !== sock) return
      quiet = 0
      if (typeof e.data === 'string') return control(e.data)
      if (!(e.data instanceof ArrayBuffer) || e.data.byteLength < 4) return
      const b = Buffer.from(e.data)
      const c = chans.get(b.readUInt32BE(0))
      if (c) onChan(c, b.subarray(4))
    })
    sock.addEventListener('close', () => {
      if (ws !== sock) return
      const was = ready
      ws = null
      ready = false
      for (const ch of [...chans.keys()]) endChan(ch)
      if (was) o.onChange?.()
      later()
    })
    sock.addEventListener('error', () => { /* close follows */ })
  }
  // Growing waits, up to one try every 5 min, while something is shared.
  const later = () => {
    if (closed || retry || !want()) return
    retry = setTimeout(connect, Math.min(300_000, 2_000 * 2 ** tries++))
    retry.unref()
  }
  const drop = () => {
    const s = ws
    ws = null
    ready = false
    for (const ch of [...chans.keys()]) endChan(ch)
    s?.close(1000)
  }
  /** Explicitly off (share ended, engine closing): no reconnect waits on it. */
  const stop = () => {
    clearTimeout(retry)
    retry = undefined
    drop()
  }

  return {
    room: () => me().room,
    key: () => b64(me().pub),
    async register(code, expiresAt) {
      const k = await inviteKey(code)
      const now = o.clock.now()
      tx(o.db, () => {
        // CASE: SQLite may test the terms in any order, and another kv row need not be JSON.
        o.db.prepare(`DELETE FROM kv WHERE CASE WHEN substr(key, 1, ${INVITE_KEY.length}) = '${INVITE_KEY}' AND json_valid(value)
          THEN json_extract(value, '$.exp') < ? ELSE 0 END`).run(now - 7 * 86_400_000)
        o.db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(`${INVITE_KEY}${inviteTag(k).toString('hex')}`,
          JSON.stringify({ k: k.toString('base64url'), exp: expiresAt }))
      })
    },
    sync() {
      if (!want()) return stop()
      if (ws && at !== o.url()) stop() // the owner changed how people get here
      if (ws) return
      tries = 0
      connect()
    },
    live,
    state: () => (ws && ready ? 'online' : ws ? 'connecting' : 'off'),
    close() {
      closed = true
      stop()
    },
  }
}

// --- guest --------------------------------------------------------------------------------------------------------------

type Head = { method: string; path: string; headers: Record<string, string> }
type Handlers = { onHead(status: number, headers: Record<string, string | string[]>): void; onBody(b: Buffer): void; onEnd(): void; onAbort(): void }
type Stream = { write(b: Buffer): void; end(): void; abort(): void }
type Tunnel = { readonly closed: boolean; open(head: Head, h: Handlers): Stream; close(): void }

type LiveTunnel = Tunnel & { recv(data: unknown): void; drop(): void }
function makeTunnel(sock: WebSocket, p: Pipe, onDrop: () => void): LiveTunnel {
  const streams = new Map<number, Handlers>()
  let next = 1
  let heard = 0
  let idle: NodeJS.Timeout | undefined
  // The host pings its event streams, so with one open silence is a dead connection. Any other request may take its time.
  const pinged = new Map<number, ReturnType<typeof onSilence>>()
  let closed = false
  const send = (kind: number, sid: number, payload?: Buffer) => {
    if (!closed && sock.readyState === WebSocket.OPEN) sock.send(p.seal(frame(kind, sid, payload)))
  }
  const settle = () => {
    clearTimeout(idle)
    idle = undefined
    if (closed || streams.size) return
    idle = setTimeout(() => t.close(), IDLE_MS)
    idle.unref()
  }
  const finish = (sid: number) => {
    streams.delete(sid)
    pinged.get(sid)?.stop()
    pinged.delete(sid)
    settle()
  }
  const t: LiveTunnel = {
    get closed() {
      return closed
    },
    recv(data: unknown) {
      if (!(data instanceof ArrayBuffer)) return t.close()
      let plain: Buffer
      try {
        plain = p.open(Buffer.from(data))
      } catch {
        return t.close()
      }
      if (plain.length < 5) return t.close()
      heard++
      for (const q of pinged.values()) q.heard()
      const kind = plain[0]
      const sid = plain.readUInt32BE(1)
      const h = streams.get(sid)
      if (!h) return
      const body = plain.subarray(5)
      if (kind === M.res) {
        let head: unknown
        try {
          head = JSON.parse(body.toString('utf8'))
        } catch {
          head = null
        }
        if (!isObj(head) || !Number.isInteger(head.status) || Number(head.status) < 200 || Number(head.status) > 599 || !isObj(head.headers)) {
          finish(sid)
          send(M.abort, sid)
          return h.onAbort()
        }
        const headers: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(head.headers))
          if (typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))) headers[k] = v as string | string[]
        if (String(headers['content-type']).startsWith('text/event-stream')) pinged.set(sid, onSilence(() => t.close()))
        try {
          h.onHead(Number(head.status), headers)
        } catch { // a header that cannot be one
          finish(sid)
          send(M.abort, sid)
          h.onAbort()
        }
      } else if (kind === M.resBody) h.onBody(Buffer.from(body))
      else if (kind === M.resEnd) {
        finish(sid)
        h.onEnd()
      } else if (kind === M.abort) {
        finish(sid)
        h.onAbort()
      }
    },
    open(head: Head, h: Handlers): Stream {
      if (closed) {
        queueMicrotask(() => h.onAbort())
        return { write: () => {}, end: () => {}, abort: () => {} }
      }
      const sid = next++
      const at = Date.now()
      const before = heard
      streams.set(sid, h)
      clearTimeout(idle)
      send(M.req, sid, Buffer.from(JSON.stringify(head)))
      return {
        write: (b) => {
          for (let i = 0; i < b.length; i += CHUNK) send(M.reqBody, sid, b.subarray(i, i + CHUNK))
        },
        end: () => send(M.reqEnd, sid),
        abort: () => {
          if (!streams.has(sid)) return
          finish(sid)
          // Given up on with nothing heard all along: the next request must not wait on this same dead connection.
          if (!pinged.size && heard === before && Date.now() - at > UNANSWERED_MS) return t.close()
          send(M.abort, sid)
        },
      }
    },
    close() {
      try {
        sock.close(1000)
      } catch { /* already closing */ }
      t.drop()
    },
    drop() {
      if (closed) return
      closed = true
      clearTimeout(idle)
      for (const q of pinged.values()) q.stop()
      const left = [...streams.values()]
      streams.clear()
      for (const h of left) h.onAbort()
      onDrop()
    },
  }
  settle()
  return t
}

type DialOpts = { relay: string; room: string; hostKey: string | null; psk: Buffer; hello(g: Buffer): Buffer; onDrop(): void }
/** Reaches the host through the relay and does the handshake; the tunnel and the host's key. */
function dial(o: DialOpts): Promise<{ t: Tunnel; hostKey: string }> {
  return new Promise((resolve, reject) => {
    const e = generateKeyPairSync('x25519')
    const g = rawPub(e.publicKey)
    let sock: WebSocket
    try {
      sock = new WebSocket(`${o.relay.replace(/\/+$/, '')}/join/${o.room}`)
    } catch {
      return reject(new RelayError('relay_unavailable'))
    }
    sock.binaryType = 'arraybuffer'
    let tunnel: LiveTunnel | null = null
    let opened = false
    const fail = (code: RelayFail) => {
      clearTimeout(timer)
      if (tunnel) return
      reject(new RelayError(code))
      try {
        sock.close()
      } catch { /* already closed */ }
    }
    const timer = setTimeout(() => fail(opened ? 'host_offline' : 'relay_unavailable'), DIAL_MS)
    sock.addEventListener('open', () => {
      opened = true
      sock.send(o.hello(g))
    })
    sock.addEventListener('error', () => { /* close follows */ })
    sock.addEventListener('close', (ev) => {
      if (tunnel) return tunnel.drop()
      fail(ev.code === RELAY_CLOSE.hostOffline ? 'host_offline' : ev.code === RELAY_CLOSE.limit ? 'rate_limited'
        : opened && ev.code < 4000 ? 'host_offline' : 'relay_unavailable')
    })
    sock.addEventListener('message', (ev) => {
      if (tunnel) return tunnel.recv(ev.data)
      if (!(ev.data instanceof ArrayBuffer)) return fail('relay_unavailable')
      const b = Buffer.from(ev.data)
      if (b.length < 6 || !b.subarray(0, 4).equals(MAGIC)) return fail('relay_unavailable')
      if (b[4] === DENY) return fail(b[5] === DENY_REVOKED ? 'revoked' : b[5] === DENY_UNKNOWN ? 'invalid_code' : 'relay_unavailable')
      if (b[4] !== WELCOME || b.length !== 101) return fail('relay_unavailable')
      const h = b.subarray(5, 37)
      const s = b.subarray(37, 69)
      // Not the host this share was joined with: someone in between. Never talk to it.
      if (o.hostKey !== null && b64(s) !== o.hostKey) return fail('relay_unavailable')
      let k: Keys
      try {
        k = sessionKeys(g, h, s, Buffer.concat([dh(e.privateKey, h), dh(e.privateKey, s)]), o.psk)
      } catch {
        return fail('relay_unavailable')
      }
      if (!timingSafeEqual(k.confirm, b.subarray(69, 101))) return fail(o.hostKey === null ? 'invalid_code' : 'relay_unavailable')
      clearTimeout(timer)
      tunnel = makeTunnel(sock, pipe(k.up, k.down), o.onDrop)
      resolve({ t: tunnel, hostKey: b64(s) })
    })
  })
}

/** A fetch through a tunnel: string or bytes bodies (what the engine sends), a streamed answer, the signal honoured. */
/** The name a share's window opens it by. Browsers take any *.localhost to this computer. */
const shareHost = (base: string): string => `s-${sha256Hex(base).slice(0, 12)}.localhost`

function request(t: Tunnel, path: string, init: RequestInit = {}): Promise<Response> {
  const raw = init.body
  const body = raw == null ? null : typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw instanceof Uint8Array ? Buffer.from(raw) : undefined
  if (body === undefined) return Promise.reject(new TypeError('relay: string or bytes bodies only'))
  const headers: Record<string, string> = {}
  new Headers(init.headers).forEach((v, k) => (headers[k] = v))
  const method = (init.method ?? 'GET').toUpperCase()
  const signal = init.signal ?? undefined
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null
    let answered = false
    const stop = (err: unknown) => {
      signal?.removeEventListener('abort', onSignal)
      if (!answered) {
        answered = true
        return reject(err)
      }
      try {
        ctrl?.error(err)
      } catch { /* already closed */ }
    }
    const s = t.open({ method, path, headers }, {
      onHead(status, h) {
        const hd = new Headers()
        for (const [k, v] of Object.entries(h)) for (const x of [v].flat()) hd.append(k, x)
        const none = status === 204 || status === 205 || status === 304 || method === 'HEAD'
        answered = true
        try {
          resolve(new Response(none ? null : new ReadableStream<Uint8Array>({ start: (c) => void (ctrl = c), cancel: () => s.abort() }), { status, headers: hd }))
        } catch (e) {
          reject(e)
        }
      },
      onBody(b) {
        try {
          ctrl?.enqueue(new Uint8Array(b))
        } catch { /* reader gone */ }
      },
      onEnd() {
        signal?.removeEventListener('abort', onSignal)
        try {
          ctrl?.close()
        } catch { /* already closed */ }
      },
      onAbort: () => stop(new TypeError('relay stream ended')),
    })
    const onSignal = () => {
      s.abort()
      stop(signal?.reason)
    }
    signal?.addEventListener('abort', onSignal, { once: true })
    if (body) s.write(body)
    s.end()
  })
}

export type RelayClient = {
  /** fetch for relay bases (owrelay://…), the global fetch for anything else. A revoked guest gets a 401 like from the host. */
  fetch: typeof fetch
  /** A loopback address that serves the host's pages through the relay, for the window (one per joined share). */
  proxy(base: string): Promise<string>
  /** Redeems a short code through the relay: the host's answer to POST /api/share/join, and its key to pin. */
  join(relay: string, code: string, body: string): Promise<{ status: number; body: unknown; hostKey: string }>
  /** The first of these relays that answers (an invite may carry one address per network of its host); null when none does. */
  pick(relays: readonly string[]): Promise<string | null>
  /** Drops a joined share's tunnel and proxy (it left, or was removed). */
  forget(base: string): void
  close(): void
}

function createClient(o: Pick<RelayOpts, 'db'>): RelayClient {
  const tunnels = new Map<string, Promise<Tunnel>>()
  const proxies = new Map<string, Promise<{ server: http.Server; url: string }>>()

  async function tunnelFor(p: RelayBase): Promise<Tunnel> {
    const have = tunnels.get(p.base)
    if (have) {
      const t = await have.catch(() => null)
      if (t && !t.closed) return t
      if (tunnels.get(p.base) !== have) return tunnelFor(p)
      tunnels.delete(p.base)
    }
    const sealed = one<{ session: string }>(o.db, 'SELECT session FROM joined_shares WHERE base = ?', p.base)
    if (!sealed) throw new RelayError('revoked')
    const session = unseal(sealed.session) // sealed at rest on the desktop (secretFile.ts)
    if (session === null) throw new RelayError('host_offline') // not opened with this start's key: that is not being revoked
    const pid = Buffer.from(p.personId, 'utf8')
    const dialing: Promise<Tunnel> = dial({ relay: p.relay, room: p.room, hostKey: p.hostKey, psk: EMPTY,
      hello: (g) => Buffer.concat([MAGIC, Buffer.from([HELLO_SESSION]), g, Buffer.from([pid.length]), pid, sessionProof(sha256Hex(session), g, p.personId)]),
      onDrop: () => void (tunnels.get(p.base) === dialing && tunnels.delete(p.base)) }).then((d) => d.t)
    tunnels.set(p.base, dialing)
    dialing.catch(() => void (tunnels.get(p.base) === dialing && tunnels.delete(p.base)))
    return dialing
  }

  const relayFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : null
    const p = url === null ? null : parseRelayBase(url)
    if (!p) return fetch(input, init)
    let t: Tunnel
    try {
      t = await tunnelFor(p)
    } catch (e) {
      if (e instanceof RelayError && e.code === 'revoked')
        return new Response('{"error":"unauthorized"}', { status: 401, headers: { 'content-type': 'application/json' } })
      throw e
    }
    return request(t, p.path, init)
  }

  async function serve(p: RelayBase, port: number, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Only this share's own address: a page elsewhere that resolves to loopback sends its own Host, and at 127.0.0.1 this page
    // would share cookies with the local app and the other shares.
    const host = String(req.headers.host ?? '').toLowerCase()
    if (host !== `${shareHost(p.base)}:${port}`) return void (req.resume(), res.writeHead(403).end())
    let t: Tunnel
    try {
      t = await tunnelFor(p)
    } catch (e) {
      req.resume()
      const code = e instanceof RelayError ? e.code : 'relay_unavailable'
      return void res.writeHead(code === 'revoked' ? 401 : 502, { 'content-type': 'text/plain; charset=utf-8' }).end(code)
    }
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) if (PASS.has(k) && v !== undefined) headers[k] = [v].flat().join(', ')
    const s = t.open({ method: req.method ?? 'GET', path: req.url ?? '/', headers }, {
      onHead: (status, h) => void res.writeHead(status, h),
      onBody: (b) => void res.write(b),
      onEnd: () => void res.end(),
      onAbort: () => void res.destroy(),
    })
    req.on('data', (c: Buffer) => s.write(c))
    req.on('end', () => s.end())
    res.on('close', () => !res.writableFinished && s.abort())
  }

  return {
    fetch: relayFetch,
    proxy(base) {
      const p = parseRelayBase(base)
      if (!p) return Promise.reject(new RelayError('revoked'))
      let have = proxies.get(p.base)
      if (!have) {
        const made = new Promise<{ server: http.Server; url: string }>((resolve, reject) => {
          const server = http.createServer((req, res) => void serve(p, (server.address() as AddressInfo).port, req, res))
          server.once('error', reject)
          server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://${shareHost(p.base)}:${(server.address() as AddressInfo).port}` }))
        })
        proxies.set(p.base, (have = made))
        made.catch(() => void (proxies.get(p.base) === made && proxies.delete(p.base)))
      }
      return have.then((x) => x.url)
    },
    pick: (relays) => Promise.any(relays.map(async (r) => {
      const res = await fetch(r.replace(/^ws/, 'http'), { redirect: 'manual', signal: AbortSignal.timeout(PICK_MS) })
      await res.body?.cancel()
      if (res.headers.get('x-openwizard') !== 'relay') throw new Error('something else answers there')
      return r
    })).catch(() => null),
    async join(relay, code, body) {
      const k = await inviteKey(code)
      const d = await dial({ relay, room: roomOfCode(code), hostKey: null, psk: k, onDrop: () => {},
        hello: (g) => Buffer.concat([MAGIC, Buffer.from([HELLO_INVITE]), g, inviteTag(k)]) })
      try {
        const r = await request(d.t, '/api/share/join', { method: 'POST', headers: { 'content-type': 'application/json', 'x-openwizard': '1' }, body,
          signal: AbortSignal.timeout(DIAL_MS) })
        return { status: r.status, body: await r.json().catch(() => null), hostKey: d.hostKey }
      } finally {
        d.t.close()
      }
    },
    forget(base) {
      const p = parseRelayBase(base)
      if (!p) return
      void tunnels.get(p.base)?.then((t) => t.close(), () => {})
      tunnels.delete(p.base)
      void proxies.get(p.base)?.then((x) => (x.server.close(), x.server.closeAllConnections()), () => {})
      proxies.delete(p.base)
    },
    close() {
      for (const base of [...new Set([...tunnels.keys(), ...proxies.keys()])]) this.forget(base)
    },
  }
}

// --- both sides ---------------------------------------------------------------------------------------------------------

export type Relay = { host: RelayHost; client: RelayClient; url(): string; close(): void
  /** How invites reach this host: a relay on the internet, this computer on its own network, or neither. */
  via(): 'relay' | 'lan' | null
  /** The relay addresses an invite carries (after sync, when it is this computer). */
  addresses(): Promise<string[]> }
export function createRelay(o: RelayOpts): Relay {
  const via = () => (o.url() ? 'relay' as const : o.lan?.() ? 'lan' as const : null)
  const url = () => o.url() || (via() === 'lan' ? lan.url() : '')
  const base = createHost({ ...o, url, lan: () => via() === 'lan' })
  const lan = createLan({ db: o.db, room: base.room, want: () => via() === 'lan' && base.live() })
  const sync = async () => {
    if (o.lan) await lan.sync() // always: it may still be opening when it is turned off
    base.sync()
  }
  const host: RelayHost = { ...base, sync: () => void sync() }
  const client = createClient(o)
  return { host, client, url, via,
    async addresses() {
      await sync()
      return via() === 'lan' ? lan.addresses() : [url()].filter(Boolean)
    },
    close: () => (base.close(), client.close(), void lan.close()) }
}

/** The relay this engine uses: OPENWIZARD_RELAY_URL (a dev relay, tests, tours), else the setting; '' when off or not a ws(s) address. */
export function relayUrlOf(env: NodeJS.ProcessEnv, prefs: Values | undefined): string {
  const v = (env[`${BRAND.envPrefix}_RELAY_URL`] ?? String(pick(prefs, 'relayUrl'))).trim()
  return isRelayUrl(v) ? v : ''
}
