// Remote pairing codes and device sessions. Only sha256 hashes are stored in SQLite; raw codes and cookies never touch disk.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { normalizePairingCode, shortCodeFrom } from '../shared/serverPair.js'
import type { DeviceRole, DeviceView } from '../shared/views.js'
import { type Db, tx } from './db.js'
import { crashed } from './model.js'
import { many, one } from './rows.js'

export type { DeviceRole, DeviceView }

export type AuthContext =
  | { kind: 'token'; role: 'owner'; deviceId: null; agent?: { conversationId: string; agentId: string } }
  | { kind: 'cookie'; role: DeviceRole; deviceId: string }

export type DeviceRow = {
  id: string
  name: string
  role: DeviceRole
  session_hash: string
  created_at: number
  last_seen_at: number
  revoked_at: number | null
}

type PairingCodeRow = {
  code_hash: string
  role: DeviceRole
  expires_at: number
  used_at: number | null
}

export const SESSION_COOKIE = 'ow_session'
export const SESSION_MAX_AGE_S = 31_536_000 // 1 year
export const PAIRING_TTL_MS = 10 * 60_000 // 10 minutes
const LAST_SEEN_STEP_MS = 60_000 // update last_seen_at at most once a minute
const MAX_DEVICE_NAME = 80

export const isDeviceRole = (v: unknown): v is DeviceRole => v === 'owner' || v === 'member'

export const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

/** Creates a one-time pairing code stored as sha256(code). Returns the raw code once for printing / display.
 *  short: an 8-character code people type (ABCD-EFGH) instead of a link to paste.
 *  ponytail: 32^8 codes against 10 tries a minute per address for 10 minutes; per-code attempt caps if that ever looks thin. */
export function createPairingCode(db: Db, role: DeviceRole, now: number, ttlMs = PAIRING_TTL_MS, short = false): { code: string; expiresAt: number } {
  const code = short ? shortCodeFrom(randomBytes(8)) : randomBytes(24).toString('base64url')
  const codeHash = sha256Hex(normalizePairingCode(code))
  const expiresAt = now + ttlMs
  tx(db, () => {
    db.prepare('DELETE FROM pairing_codes WHERE expires_at < ?').run(now - 86_400_000)
    db.prepare('INSERT INTO pairing_codes (code_hash, role, expires_at, used_at) VALUES (?, ?, ?, NULL)').run(codeHash, role, expiresAt)
  })
  return { code, expiresAt }
}

export type RedeemResult =
  | { ok: true; sessionToken: string; device: DeviceRow }
  | { ok: false; error: 'invalid_code' | 'expired_code' | 'used_code' }

/** Atomically redeems a pairing code once and creates a device row storing only sha256(sessionToken). */
export function redeemPairingCode(db: Db, rawCode: string, rawDeviceName: string, now: number): RedeemResult {
  const code = normalizePairingCode(rawCode)
  if (!code || code.length > 256) return { ok: false, error: 'invalid_code' }
  const codeHash = sha256Hex(code)
  const name = rawDeviceName.trim().slice(0, MAX_DEVICE_NAME) || 'Dispositivo'
  return tx(db, (): RedeemResult => {
    const row = one<PairingCodeRow>(db, 'SELECT * FROM pairing_codes WHERE code_hash = ?', codeHash)
    // Pairing is for the owner's own devices: people are invited per project (engine/shares.ts), never to the whole app.
    if (!row || row.role !== 'owner') return { ok: false, error: 'invalid_code' }
    if (row.used_at !== null) return { ok: false, error: 'used_code' }
    if (row.expires_at <= now) return { ok: false, error: 'expired_code' }
    const upd = db.prepare('UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').run(now, codeHash)
    if (Number(upd.changes) !== 1) return { ok: false, error: 'used_code' }
    const sessionToken = randomBytes(32).toString('base64url')
    const sessionHash = sha256Hex(sessionToken)
    const id = randomUUID()
    db.prepare('INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)').run(
      id,
      name,
      row.role,
      sessionHash,
      now,
      now,
    )
    const device: DeviceRow = { id, name, role: row.role, session_hash: sessionHash, created_at: now, last_seen_at: now, revoked_at: null }
    return { ok: true, sessionToken, device }
  })
}

/** Extracts a single cookie value by exact name from an HTTP Cookie header. */
export function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const key = part.slice(0, eq).trim()
    if (key !== name) continue
    const val = part.slice(eq + 1).trim()
    return /^[\w-]+$/.test(val) ? val : null
  }
  return null
}

/** Authenticates an ow_session cookie against non-revoked devices; updates last_seen_at at most once per minute. */
export function authenticateCookie(db: Db, cookieHeader: string | undefined, now: number): { deviceId: string; role: DeviceRole } | null {
  const token = parseCookie(cookieHeader, SESSION_COOKIE)
  if (!token) return null
  const hash = sha256Hex(token)
  const row = one<Pick<DeviceRow, 'id' | 'role' | 'session_hash' | 'last_seen_at' | 'revoked_at'>>(
    db,
    'SELECT id, role, session_hash, last_seen_at, revoked_at FROM devices WHERE session_hash = ?',
    hash,
  )
  if (!row || row.revoked_at !== null) return null
  const a = Buffer.from(row.session_hash, 'utf8')
  const b = Buffer.from(hash, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  if (now - row.last_seen_at >= LAST_SEEN_STEP_MS && !crashed()) {
    try {
      db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now, row.id)
    } catch {
      // Best-effort touch: never fail authentication if the db is closing.
    }
  }
  return { deviceId: row.id, role: row.role }
}

/** Active (non-revoked) devices, newest first, marking the caller's device when authenticated by cookie.
 *  Share guests' sessions are listed with their share (Settings > Compartilhamento), not here. */
export function listDevices(db: Db, currentDeviceId: string | null): DeviceView[] {
  const rows = many<Pick<DeviceRow, 'id' | 'name' | 'role' | 'created_at' | 'last_seen_at'>>(
    db,
    `SELECT id, name, role, created_at, last_seen_at FROM devices WHERE revoked_at IS NULL
      AND id NOT IN (SELECT device_id FROM share_people WHERE device_id IS NOT NULL) ORDER BY created_at DESC, id ASC`,
  )
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    role: r.role,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    current: currentDeviceId !== null && r.id === currentDeviceId,
  }))
}

/** Revokes an active device immediately; returns false if the device does not exist or is already revoked. */
export function revokeDevice(db: Db, id: string, now: number): boolean {
  return tx(db, () => {
    const r = db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id)
    return Number(r.changes) > 0
  })
}

export function buildSessionCookie(sessionToken: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_S}${secure ? '; Secure' : ''}`
}

export function formatPairingUrl(baseUrl: string, code: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/pair#${code}`
}
