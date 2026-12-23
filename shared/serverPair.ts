// Adding a server from the app: the pairing link the server printed, or its short code plus the server's address.
// Short codes are 8 characters people can read aloud (no 0/O, 1/I), shown as ABCD-EFGH; the server keeps only their hash.

/** 32 symbols, so one random byte & 31 picks one evenly. */
export const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const SHORT = /^([A-Za-z0-9]{4})[-\s]?([A-Za-z0-9]{4})$/

/** 8 random bytes to a code shown as ABCD-EFGH. */
export function shortCodeFrom(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < 8; i++) s += SHORT_CODE_ALPHABET[(bytes[i] ?? 0) & 31]
  return `${s.slice(0, 4)}-${s.slice(4)}`
}

/** What the server hashes: a short code without its dash, upper case (typed as "abcd efgh" it still works); a long code as is. */
export function normalizePairingCode(raw: string): string {
  const s = raw.trim()
  const m = SHORT.exec(s)
  return m ? `${m[1]}${m[2]}`.toUpperCase() : s
}

export const isShortCode = (raw: string): boolean => SHORT.test(raw.trim())

export type ServerPairInput = { ok: true; link: string } | { ok: false; error: 'invalid_link' | 'need_address' }

/** "Adicionar servidor": a pairing link as is, or a short code with the server's address ("vps.exemplo.com", "https://…"). */
export function serverPairLink(input: string, address = ''): ServerPairInput {
  const s = input.trim()
  if (isShortCode(s)) {
    const a = address.trim()
    if (!a) return { ok: false, error: 'need_address' }
    let u: URL
    try {
      u = new URL(/^https?:\/\//i.test(a) ? a : `${/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(a) ? 'http' : 'https'}://${a}`)
    } catch {
      return { ok: false, error: 'invalid_link' }
    }
    if (!u.hostname || u.username || u.password) return { ok: false, error: 'invalid_link' }
    return { ok: true, link: `${u.origin}/pair#${normalizePairingCode(s)}` }
  }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { ok: false, error: 'invalid_link' }
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return { ok: false, error: 'invalid_link' }
  if (!/^\/pair\/?$/.test(u.pathname) || u.hash.length < 2) return { ok: false, error: 'invalid_link' }
  return { ok: true, link: `${u.origin}/pair${u.hash}` }
}
