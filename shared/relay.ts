// Sharing over the internet through a relay (relay/): the invite's short code, how a guest names a host it reaches through
// the relay, and the limits the relay holds to (relay/worker.js and relay/dev.ts keep the same numbers). Pure: the engine, the
// UI and the dev relay share it. The protocol itself is in engine/relay.ts and relay/README.md.

/** No relay of ours is hosted: sharing over the internet needs one's own (relay/README.md) or a server. */
export const DEFAULT_RELAY_URL = ''
/** Crockford base32: no I, L, O or U, so a code read aloud or typed by hand survives. */
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/** The host's room on the relay: the first 8 characters of every invite it makes (40 bits, from its own secret). */
export const ROOM_LEN = 8
/** The invite's own part: 8 more characters (40 bits), slowed by scrypt before anything is derived from it. */
export const SECRET_LEN = 8
export const ROOM_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/

/** What the relay allows. A room is one host and the guests talking to it; one relay object per room, never a global one. */
export const RELAY_LIMITS = {
  frameBytes: 256 * 1024, // one WebSocket message
  roomBytesPerMinute: 32 * 1024 * 1024, // everything through one room, both ways
  guestsPerRoom: 16, // open guest connections to one host
  guestsPerIp: 4, // open guest connections from one address to one host
  lookupsPerIpPerMinute: 30, // guest connections opened (code lookups) per address
  helloBytes: 512, // a guest's first frame: our handshake, nothing bigger
  helloMs: 10_000, // a host must say who it is, a guest must send its hello, within this
  idleMs: 15 * 60_000, // a guest connection with no frame for this long is closed
} as const

/** The relay's close codes (both relays), and what the app makes of them. */
export const RELAY_CLOSE = { bad: 4400, hostOffline: 4404, idle: 4408, replaced: 4409, tooBig: 4413, limit: 4429 } as const

/** n characters of base32 from bytes (needs ceil(n * 5 / 8) bytes). */
export function base32(bytes: Uint8Array, n: number): string {
  let out = ''
  let acc = 0
  let bits = 0
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff
    bits += 8
    while (bits >= 5 && out.length < n) {
      out += CODE_ALPHABET[(acc >>> (bits - 5)) & 31]
      bits -= 5
    }
    if (out.length >= n) break
  }
  return out
}

export const formatCode = (room: string, secret: string): string => {
  const s = `${room}${secret}`
  return `OW-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}`
}

/** A typed or pasted code in its one form (case, dashes, spaces and look-alike letters forgiven); null when it is not one. */
export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 64) return null
  const m = /^\s*OW[\s-]*([0-9A-Za-z][0-9A-Za-z\s-]*)$/i.exec(raw)
  if (!m) return null
  const body = m[1]!.replace(/[\s-]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1')
  if (body.length !== ROOM_LEN + SECRET_LEN || [...body].some((c) => !CODE_ALPHABET.includes(c))) return null
  return formatCode(body.slice(0, ROOM_LEN), body.slice(ROOM_LEN))
}

/** The room part of a code in its one form. */
export const roomOfCode = (code: string): string => code.replace(/[^0-9A-Z]/g, '').slice(2, 2 + ROOM_LEN)

/** A relay address people may set: ws(s)://host[:port][/path], no user info. */
export function isRelayUrl(v: unknown): v is string {
  if (typeof v !== 'string' || !v || v.length > 300) return false
  try {
    const u = new URL(v)
    return (u.protocol === 'wss:' || u.protocol === 'ws:') && !!u.hostname && !u.username && !u.password && !u.search && !u.hash
  } catch {
    return false
  }
}

/** An IPv4 address of a home, office or VPN network: the private ranges, link-local, 100.64/10 (Tailscale and the like), and
 *  25/8 and 26/8, which Hamachi and Radmin VPN hand out and nobody routes on the internet. */
export function isLanIp(ip: string): boolean {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return false
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  if (a > 255 || b > 255 || c > 255 || d > 255) return false
  return a === 10 || a === 25 || a === 26 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127)
}

/** A relay that is the host's own computer on the same network (engine/lan.ts), not one on the internet. */
export const isLanRelay = (relay: string): boolean => isRelayUrl(relay) && /^ws:\/\/[\d.]+:\d+\/?$/.test(relay)
  && isLanIp(new URL(relay).hostname) && !relay.startsWith('ws://169.254.169.254') /* cloud machines' own secrets */

// A host reached through the relay, as the guest's app keeps it where a host address would be ("base"): the room, the host's
// public key pinned when the invite was redeemed, the relay, and which of the guest's joins it is. Paths are appended to it
// like to an address (`${base}/api/share/me`).
const RELAY_BASE_RE = /^owrelay:\/\/([0-9A-HJKMNP-TV-Z]{8})\/([\w-]{43})\/([^/?#]+)\/([\w-]{1,64})(\/[^#]*)?$/
export type RelayBase = { base: string; room: string; hostKey: string; relay: string; personId: string; path: string }

export const relayBase = (r: { room: string; hostKey: string; relay: string; personId: string }): string =>
  `owrelay://${r.room}/${r.hostKey}/${encodeURIComponent(r.relay)}/${r.personId}`

export const isRelayBase = (s: string): boolean => s.startsWith('owrelay://')

/** A relay base, or a URL under one (its path kept); null for anything else. */
export function parseRelayBase(url: string): RelayBase | null {
  const m = RELAY_BASE_RE.exec(url)
  if (!m) return null
  let relay: string
  try {
    relay = decodeURIComponent(m[3]!)
  } catch {
    return null
  }
  if (!isRelayUrl(relay)) return null
  const base = `owrelay://${m[1]}/${m[2]}/${m[3]}/${m[4]}`
  return { base, room: m[1]!, hostKey: m[2]!, relay, personId: m[4]!, path: m[5] || '/' }
}
