// Sharing in the db: shares of a project or a conversation, one-use invite links, the people who joined (each with a device
// session of its own), held guest messages and a per-share audit log. Codes and tokens are stored as sha256 only.
// The HTTP side (who may call what) is engine/shareApi.ts; peers (turns on a guest's own AIs) are engine/peer.ts.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { base32, formatCode, normalizeCode, ROOM_LEN, SECRET_LEN } from '../shared/relay.js'
import { AUDIT_KEEP, cleanGuestName, GUEST_MESSAGE_MAX, GUEST_PENDING_LIMIT, INVITE_TTLS, type InviteTtl, PEER_CODE_TTL_MS,
  shareCovers } from '../shared/share.js'
import type { GuestView, ShareAuditAction, ShareAuditView, ShareKind, SharePeopleView, SharePersonView, ShareRequestView, ShareScope,
  ShareView } from '../shared/views.js'
import type { Clock } from './clock.js'
import { type Db, tx } from './db.js'
import { sha256Hex } from './devices.js'
import type { Agent } from './model.js'
import { agentView, emit, GUEST_GONE, many, one, setDelivery } from './rows.js'

type ShareRow = { id: string; kind: ShareKind; target_id: string; scopes: string; created_at: number; revoked_at: number | null }
type PersonRow = { id: string; share_id: string; name: string; device_id: string | null; peer_hash: string | null; joined_at: number
  revoked_at: number | null }
type RequestRow = { id: string; share_id: string; person_id: string; conversation_id: string; message_id: string; text: string
  state: 'pending' | 'sent' | 'dismissed'; created_at: number; mentions: string | null }

export type Guest = GuestView & { deviceId: string }
/** Who is online through a peer link right now (memory only, from engine/peer.ts). */
export type Online = (personId: string) => boolean

const MAX_DEVICE_NAME = 80
const OWNER = 'owner'

const w = (db: Db, clock: Clock) => ({ db, clock, now: clock.now() })
const changed = (db: Db, clock: Clock, shareId: string) => emit(w(db, clock), 'engine', 'share.changed', { shareId })

/** Appends one audit line (inside the caller's tx) and keeps the newest AUDIT_KEEP per share. */
export function audit(db: Db, shareId: string, at: number, actor: string, action: ShareAuditAction, detail = ''): void {
  db.prepare('INSERT INTO share_audit (share_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)').run(shareId, at, actor, action, detail.slice(0, 300))
  db.prepare(`DELETE FROM share_audit WHERE share_id = ? AND id <= (SELECT id FROM share_audit WHERE share_id = ? ORDER BY id DESC
    LIMIT 1 OFFSET ?)`).run(shareId, shareId, AUDIT_KEEP)
}

const scopesOf = (r: ShareRow): ShareScope[] => JSON.parse(r.scopes) as ShareScope[]
const liveShare = (db: Db, id: string) => one<ShareRow>(db, 'SELECT * FROM shares WHERE id = ? AND revoked_at IS NULL', id)

/** The shared thing's name as people read it ('' when it is gone). */
function titleOf(db: Db, kind: ShareKind, targetId: string): string {
  if (kind === 'project') return one<{ name: string }>(db, 'SELECT name FROM projects WHERE id = ?', targetId)?.name ?? ''
  return one<{ title: string }>(db, 'SELECT title FROM conversations WHERE id = ?', targetId)?.title ?? ''
}

/** Shares are per project: an invite lets a person into one project and nothing else of this machine. */
export type CreateShare = { kind: 'project'; targetId: string; scopes: ShareScope[] }
/** Opens a share. One live share per project: sharing it again returns the same one with the new scopes. */
export function createShare(db: Db, clock: Clock, c: CreateShare): { ok: true; id: string } | { ok: false; error: 'not_found' } {
  return tx(db, () => {
    if (!one(db,'SELECT 1 FROM projects WHERE id = ? AND archived_at IS NULL', c.targetId))
      return { ok: false as const, error: 'not_found' as const }
    const now = clock.now()
    const prev = one<ShareRow>(db, 'SELECT * FROM shares WHERE kind = ? AND target_id = ? AND revoked_at IS NULL', c.kind, c.targetId)
    if (prev) {
      db.prepare('UPDATE shares SET scopes = ? WHERE id = ?').run(JSON.stringify(c.scopes), prev.id)
      audit(db, prev.id, now, OWNER, 'scopes', c.scopes.join(','))
      changed(db, clock, prev.id)
      return { ok: true as const, id: prev.id }
    }
    const id = randomUUID()
    db.prepare('INSERT INTO shares (id, kind, target_id, scopes, created_at) VALUES (?, ?, ?, ?, ?)').run(id, c.kind, c.targetId, JSON.stringify(c.scopes), now)
    audit(db, id, now, OWNER, 'created', c.scopes.join(','))
    changed(db, clock, id)
    return { ok: true as const, id }
  })
}

export function setScopes(db: Db, clock: Clock, shareId: string, scopes: ShareScope[]): boolean {
  return tx(db, () => {
    if (!liveShare(db, shareId)) return false
    db.prepare('UPDATE shares SET scopes = ? WHERE id = ?').run(JSON.stringify(scopes), shareId)
    audit(db, shareId, clock.now(), OWNER, 'scopes', scopes.join(','))
    changed(db, clock, shareId)
    return true
  })
}

/** The invites nobody used yet stop working (gone, so whoever tries one hears it ended, not that it was used); the people already in stay. */
export function cancelInvites(db: Db, clock: Clock, shareId: string): boolean {
  return tx(db, () => {
    if (!liveShare(db, shareId)) return false
    db.prepare('DELETE FROM share_invites WHERE share_id = ? AND used_at IS NULL').run(shareId)
    changed(db, clock, shareId)
    return true
  })
}
/** Ends a share: every person in it is out (endPerson) and unused links die. */
export function revokeShare(db: Db, clock: Clock, shareId: string): boolean {
  return tx(db, () => {
    if (!liveShare(db, shareId)) return false
    const now = clock.now()
    db.prepare('UPDATE shares SET revoked_at = ? WHERE id = ?').run(now, shareId)
    for (const p of many<PersonRow>(db, 'SELECT * FROM share_people WHERE share_id = ? AND revoked_at IS NULL', shareId)) endPerson(db, clock, p)
    db.prepare('UPDATE share_invites SET used_at = ? WHERE share_id = ? AND used_at IS NULL').run(now, shareId)
    audit(db, shareId, now, OWNER, 'revoked')
    changed(db, clock, shareId)
    return true
  })
}

/** Someone is out (removed, left, or the share ended): their session, peer link and AIs end now, and so does what they had waiting,
 *  held for the owner or queued. A turn already running finishes in the owner's chat, still with a guest's limits; the scheduler
 *  starts nothing more of theirs after it. `to`: the place they joined again in, which their AIs' words so far go to. */
function endPerson(db: Db, clock: Clock, p: PersonRow, to = p.id): void {
  const now = clock.now()
  db.prepare('UPDATE share_people SET revoked_at = ?, peer_hash = NULL, peer_code_hash = NULL WHERE id = ?').run(now, p.id)
  if (p.device_id) db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, p.device_id)
  // Their AIs leave with them: archived, so conversations that used one keep their history.
  db.prepare('UPDATE agents SET archived_at = ? WHERE peer_person_id = ? AND archived_at IS NULL').run(now, p.id)
  if (to !== p.id) db.prepare('UPDATE agents SET peer_person_id = ? WHERE peer_person_id = ?').run(to, p.id)
  db.prepare(`UPDATE share_requests SET state = 'dismissed', resolved_at = ? WHERE person_id = ? AND state = 'pending'`).run(now, p.id)
  // Theirs: for one of their AIs, or in a chain their message started or their AI passed on. No reason: 'closed' would come back with the chat (requeueClosed).
  for (const d of many<{ id: string }>(db, `SELECT d.id FROM deliveries d JOIN agents a ON a.id = d.agent_id WHERE d.state = 'queued' AND (a.peer_person_id = ? AND a.archived_at IS NOT NULL
    OR ${GUEST_GONE} OR EXISTS (SELECT 1 FROM deliveries r JOIN messages m ON m.id = r.message_id WHERE r.id = d.root_id AND m.author_device_id = ?))`, to, p.device_id))
    setDelivery(w(db, clock), d.id, { state: 'cancelled', hold_reason: null, hold_until: null })
}

/** What someone who joined again signs with the session of their earlier place (its hash, as the host keeps it), and the host's
 *  answer to it. Tied to the new place, and to the host it was made for (`host`: its relay key or its address, as the guest reached
 *  it): a proof given to somebody else's computer is worth nothing at the real one. */
export const replaceProof = (sessionHash: string, side: 'guest' | 'host', newPersonId: string, host: string): string =>
  createHmac('sha256', sessionHash).update(JSON.stringify(['owr-replace', side, newPersonId, host])).digest('base64url')

/** Someone who joined again gives up their earlier place in the same share: only with that place's own session, never another
 *  person's. What they had waiting comes along. `hosts`: what this computer goes by. The host's answer, or null when nothing was replaced. */
export function replacePerson(db: Db, clock: Clock, g: Guest, oldId: string, proof: string, hosts: readonly string[]): string | null {
  return tx(db, () => {
    const p = one<PersonRow & { session_hash: string }>(db, `SELECT p.*, d.session_hash FROM share_people p JOIN devices d ON d.id = p.device_id
      WHERE p.id = ? AND p.share_id = ? AND p.id <> ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL`, oldId, g.shareId, g.personId)
    const got = Buffer.from(proof)
    const host = p && hosts.find((h) => {
      const want = Buffer.from(replaceProof(p.session_hash, 'guest', g.personId, h))
      return want.length === got.length && timingSafeEqual(want, got)
    })
    if (!p || host === undefined) return null
    db.prepare('UPDATE messages SET author_device_id = ? WHERE author_device_id = ?').run(g.deviceId, p.device_id)
    db.prepare('UPDATE share_requests SET person_id = ? WHERE person_id = ?').run(g.personId, p.id)
    endPerson(db, clock, p, g.personId)
    audit(db, p.share_id, clock.now(), p.name, 'left')
    changed(db, clock, p.share_id)
    return replaceProof(p.session_hash, 'host', g.personId, host)
  })
}

/** Removes one person from a share (their sessions and peer link end now). */
export function revokePerson(db: Db, clock: Clock, personId: string): boolean {
  return tx(db, () => {
    const p = one<PersonRow>(db, 'SELECT * FROM share_people WHERE id = ? AND revoked_at IS NULL', personId)
    if (!p) return false
    const now = clock.now()
    endPerson(db, clock, p)
    audit(db, p.share_id, now, OWNER, 'person_revoked', p.name)
    changed(db, clock, p.share_id)
    return true
  })
}

/** A guest leaves on their own (from their app): the same end as being removed, logged as theirs. */
export function leaveShare(db: Db, clock: Clock, personId: string): boolean {
  return tx(db, () => {
    const p = one<PersonRow>(db, 'SELECT * FROM share_people WHERE id = ? AND revoked_at IS NULL', personId)
    if (!p) return false
    const now = clock.now()
    endPerson(db, clock, p)
    audit(db, p.share_id, now, p.name, 'left')
    changed(db, clock, p.share_id)
    return true
  })
}

/** The owner's name as they last gave it ('' when they never did). */
export const shareOwnerName = (db: Db, shareId: string): string =>
  one<{ owner_name: string }>(db, 'SELECT owner_name FROM shares WHERE id = ?', shareId)?.owner_name ?? ''

/** The owner changed their name: the guests of this share see the new one. */
export const setOwnerName = (db: Db, clock: Clock, shareId: string, name: unknown): boolean => tx(db, () => {
  if (!liveShare(db, shareId)) return false
  db.prepare('UPDATE shares SET owner_name = ? WHERE id = ?').run(cleanGuestName(name) ?? '', shareId)
  changed(db, clock, shareId)
  return true
})

/** A one-use invite code (OW-XXXX-XXXX-XXXX-XXXX), stored as sha256. Returned raw once for the owner to send. `from`: the
 *  owner's name, shown to guests who join from their app ("Compartilhados comigo"). `room`: this host's room on the relay,
 *  the code's first half (engine/relay.ts); without a relay any room does, the code then only works through the web link. */
export function createInvite(db: Db, clock: Clock, shareId: string, ttl: InviteTtl, from?: unknown, room?: string): { code: string; expiresAt: number } | null {
  return tx(db, () => {
    if (!liveShare(db, shareId)) return null
    const owner = cleanGuestName(from)
    if (owner) db.prepare('UPDATE shares SET owner_name = ? WHERE id = ?').run(owner, shareId)
    const now = clock.now()
    // ponytail: 40 bits of secret, enough behind the one-use rule, the expiry, the rate limits and scrypt on the relay path.
    const code = formatCode(room ?? base32(randomBytes(5), ROOM_LEN), base32(randomBytes(5), SECRET_LEN))
    const expiresAt = now + INVITE_TTLS[ttl]
    db.prepare('DELETE FROM share_invites WHERE expires_at < ?').run(now - 7 * 86_400_000)
    db.prepare('INSERT INTO share_invites (code_hash, share_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(sha256Hex(code), shareId, now, expiresAt)
    audit(db, shareId, now, OWNER, 'invited', ttl)
    changed(db, clock, shareId)
    return { code, expiresAt }
  })
}

export type JoinResult =
  | { ok: true; sessionToken: string; deviceId: string; personId: string; shareId: string }
  | { ok: false; error: 'invalid_code' | 'expired_code' | 'used_code' | 'bad_name' }

/** Redeems an invite once: a person with that name joins, with a device session (stored as sha256) for this browser. */
export function joinShare(db: Db, clock: Clock, rawCode: string, rawName: unknown, rawDevice: string): JoinResult {
  const code = normalizeCode(rawCode) ?? rawCode.trim()
  if (!code || code.length > 256) return { ok: false, error: 'invalid_code' }
  const name = cleanGuestName(rawName)
  if (!name) return { ok: false, error: 'bad_name' }
  const device = `${name} · ${rawDevice.trim().slice(0, 40) || 'Navegador'}`.slice(0, MAX_DEVICE_NAME)
  return tx(db, (): JoinResult => {
    const now = clock.now()
    const inv = one<{ code_hash: string; share_id: string; expires_at: number; used_at: number | null }>(db,
      'SELECT * FROM share_invites WHERE code_hash = ?', sha256Hex(code))
    if (!inv || !liveShare(db, inv.share_id)) return { ok: false, error: 'invalid_code' }
    if (inv.used_at !== null) return { ok: false, error: 'used_code' }
    if (inv.expires_at <= now) return { ok: false, error: 'expired_code' }
    if (Number(db.prepare('UPDATE share_invites SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').run(now, inv.code_hash).changes) !== 1)
      return { ok: false, error: 'used_code' }
    const sessionToken = randomBytes(32).toString('base64url')
    const deviceId = randomUUID()
    const personId = randomUUID()
    db.prepare(`INSERT INTO devices (id, name, role, session_hash, created_at, last_seen_at, revoked_at) VALUES (?, ?, 'member', ?, ?, ?, NULL)`)
      .run(deviceId, device, sha256Hex(sessionToken), now, now)
    db.prepare('INSERT INTO share_people (id, share_id, name, device_id, joined_at) VALUES (?, ?, ?, ?, ?)').run(personId, inv.share_id, name, deviceId, now)
    audit(db, inv.share_id, now, name, 'joined', device)
    changed(db, clock, inv.share_id)
    return { ok: true, sessionToken, deviceId, personId, shareId: inv.share_id }
  })
}

/** The guest behind a device session, or null for the owner's own devices (and for a revoked person or share). Only a project
 *  share admits anyone: a share of anything else (an older conversation share) admits nobody. */
export function guestOf(db: Db, deviceId: string | null): Guest | null {
  if (!deviceId) return null
  const r = one<PersonRow & { kind: ShareKind; target_id: string; scopes: string }>(db, `SELECT p.*, s.kind, s.target_id, s.scopes
    FROM share_people p JOIN shares s ON s.id = p.share_id WHERE p.device_id = ? AND p.revoked_at IS NULL AND s.revoked_at IS NULL
    AND s.kind = 'project'`, deviceId)
  if (!r) return null
  return { personId: r.id, name: r.name, shareId: r.share_id, kind: r.kind, targetId: r.target_id, title: titleOf(db, r.kind, r.target_id),
    scopes: JSON.parse(r.scopes) as ShareScope[], deviceId }
}

/** True when the device was ever a share guest's: once the person is gone it is shut out, never taken for the owner's own. */
export const wasGuestDevice = (db: Db, deviceId: string | null): boolean =>
  !!deviceId && !!one(db, 'SELECT 1 FROM share_people WHERE device_id = ?', deviceId)

/** When the first of the people who are in a project now joined it; null when nobody is. Others read what its AIs say since then. */
export const sharedSince = (db: Db, projectId: string | null | undefined): number | null => (projectId ? one<{ at: number | null }>(db, `
  SELECT min(p.joined_at) at FROM share_people p JOIN shares s ON s.id = p.share_id WHERE s.kind = 'project' AND s.target_id = ?
  AND p.revoked_at IS NULL AND s.revoked_at IS NULL`, projectId)?.at ?? null : null)

/** The names of the people who are in a project now. */
export const peopleIn = (db: Db, projectId: string): string[] => many<{ name: string }>(db, `SELECT DISTINCT p.name FROM share_people p JOIN shares s ON s.id = p.share_id
  WHERE s.kind = 'project' AND s.target_id = ? AND p.revoked_at IS NULL AND s.revoked_at IS NULL ORDER BY p.joined_at`, projectId).map((p) => p.name)

/** A conversation of the guest's shared project (never one without a project, never another project's). */
export function guestSeesConv(db: Db, g: Pick<Guest, 'kind' | 'targetId'>, conversationId: string): boolean {
  const c = one<{ id: string; project_id: string | null; deleted_at: number | null }>(db,
    'SELECT id, project_id, deleted_at FROM conversations WHERE id = ?', conversationId)
  if (!c || c.deleted_at !== null) return false
  return shareCovers(g, { id: c.id, projectId: c.project_id })
}

/** A guest message waiting for the owner (no 'run' scope). The same message id twice is the same request. */
export function holdMessage(db: Db, clock: Clock, g: Guest, conversationId: string, messageId: string, text: string, mentions: string[] = []):
  { ok: true; requestId: string } | { ok: false; error: 'busy' | 'too_long' | 'empty' | 'dismissed' } {
  const body = text.trim()
  if (!body) return { ok: false, error: 'empty' }
  if (body.length > GUEST_MESSAGE_MAX) return { ok: false, error: 'too_long' }
  return tx(db, () => {
    const prev = one<Pick<RequestRow, 'id' | 'state'>>(db, 'SELECT id, state FROM share_requests WHERE message_id = ? AND person_id = ?', messageId, g.personId)
    if (prev?.state === 'dismissed') return { ok: false as const, error: 'dismissed' as const }
    if (prev) return { ok: true as const, requestId: prev.id }
    const waiting = one<{ n: number }>(db, `SELECT count(*) n FROM share_requests WHERE person_id = ? AND state = 'pending'`, g.personId)!.n
    if (waiting >= GUEST_PENDING_LIMIT) return { ok: false as const, error: 'busy' as const }
    const id = randomUUID()
    const now = clock.now()
    db.prepare('INSERT INTO share_requests (id, share_id, person_id, conversation_id, message_id, text, created_at, mentions) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, g.shareId, g.personId, conversationId, messageId, body, now, mentions.length ? JSON.stringify(mentions) : null)
    audit(db, g.shareId, now, g.name, 'held', body.slice(0, 80))
    changed(db, clock, g.shareId)
    return { ok: true as const, requestId: id }
  })
}

export type HeldRequest = { id: string; shareId: string; conversationId: string; messageId: string; text: string; personName: string
  deviceId: string | null; mentions: string[] }
/** A pending request, with what the owner's send needs. */
export function pendingRequest(db: Db, id: string): HeldRequest | null {
  const r = one<RequestRow & { name: string; device_id: string | null }>(db, `SELECT r.*, p.name, p.device_id FROM share_requests r
    JOIN share_people p ON p.id = r.person_id JOIN shares s ON s.id = r.share_id
    WHERE r.id = ? AND r.state = 'pending' AND s.revoked_at IS NULL AND p.revoked_at IS NULL`, id)
  return r ? { id: r.id, shareId: r.share_id, conversationId: r.conversation_id, messageId: r.message_id, text: r.text, personName: r.name,
    deviceId: r.device_id, mentions: r.mentions ? JSON.parse(r.mentions) as string[] : [] } : null
}

export function resolveRequest(db: Db, clock: Clock, id: string, state: 'sent' | 'dismissed'): boolean {
  return tx(db, () => {
    const r = one<RequestRow & { name: string }>(db, `SELECT r.*, p.name FROM share_requests r JOIN share_people p ON p.id = r.person_id
      WHERE r.id = ? AND r.state = 'pending'`, id)
    if (!r) return false
    const now = clock.now()
    db.prepare('UPDATE share_requests SET state = ?, resolved_at = ? WHERE id = ?').run(state, now, id)
    audit(db, r.share_id, now, OWNER, state, r.name)
    changed(db, clock, r.share_id)
    return true
  })
}

/** A one-use code (10 min) the guest pastes into their own app, which trades it for a peer token (engine/peer.ts). */
export function createPeerCode(db: Db, clock: Clock, personId: string): { code: string; expiresAt: number } | null {
  return tx(db, () => {
    if (!one(db, 'SELECT 1 FROM share_people WHERE id = ? AND revoked_at IS NULL', personId)) return null
    const code = randomBytes(24).toString('base64url')
    const expiresAt = clock.now() + PEER_CODE_TTL_MS
    db.prepare('UPDATE share_people SET peer_code_hash = ?, peer_code_expires_at = ? WHERE id = ?').run(sha256Hex(code), expiresAt, personId)
    return { code, expiresAt }
  })
}

/** Trades a peer code for the link token (sha256 kept). Each new link replaces the person's previous one. */
export function redeemPeerCode(db: Db, clock: Clock, rawCode: string):
  { ok: true; token: string; personId: string; name: string; title: string } | { ok: false; error: 'invalid_code' | 'expired_code' } {
  const code = rawCode.trim()
  if (!code || code.length > 256) return { ok: false, error: 'invalid_code' }
  return tx(db, () => {
    const now = clock.now()
    const p = one<PersonRow & { peer_code_expires_at: number | null; kind: ShareKind; target_id: string }>(db, `SELECT p.*, s.kind, s.target_id
      FROM share_people p JOIN shares s ON s.id = p.share_id WHERE p.peer_code_hash = ? AND p.revoked_at IS NULL AND s.revoked_at IS NULL`,
    sha256Hex(code))
    if (!p) return { ok: false as const, error: 'invalid_code' as const }
    if ((p.peer_code_expires_at ?? 0) <= now) return { ok: false as const, error: 'expired_code' as const }
    const token = randomBytes(32).toString('base64url')
    db.prepare('UPDATE share_people SET peer_hash = ?, peer_code_hash = NULL, peer_code_expires_at = NULL WHERE id = ?').run(sha256Hex(token), p.id)
    audit(db, p.share_id, now, p.name, 'peer_linked')
    changed(db, clock, p.share_id)
    return { ok: true as const, token, personId: p.id, name: p.name, title: titleOf(db, p.kind, p.target_id) }
  })
}

/** The person a peer token belongs to (live person, live share that takes AIs; `off`: the share takes none for now). */
export function personOfPeerToken(db: Db, token: string, off = false): { personId: string; name: string; shareId: string } | null {
  if (!token || token.length > 256) return null
  const p = one<PersonRow>(db, `SELECT p.* FROM share_people p JOIN shares s ON s.id = p.share_id
    WHERE p.peer_hash = ? AND p.revoked_at IS NULL AND s.revoked_at IS NULL AND s.kind = 'project'
    AND ${off ? 'NOT ' : ''}EXISTS (SELECT 1 FROM json_each(s.scopes) WHERE value = 'chat')`, sha256Hex(token)) // peerAllowed: a view-only share takes no AIs
  return p ? { personId: p.id, name: p.name, shareId: p.share_id } : null
}

export type PeerAgentInput = { id: string; name: string; provider: string; model: string | null; persona: string | null; color: number }
/** The AIs a guest's app offers, as agents here (id `peer:<person>:<their id>`). Ones no longer offered are archived. */
export function syncPeerAgents(db: Db, clock: Clock, personId: string, agents: PeerAgentInput[], providers: readonly string[]): string[] {
  return tx(db, () => {
    const now = clock.now()
    const ids: string[] = []
    for (const a of agents.slice(0, 32)) {
      if (!providers.includes(a.provider)) continue
      const id = `peer:${personId}:${a.id}`.slice(0, 128)
      ids.push(id)
      const persona = a.persona && isJson(a.persona) ? a.persona : null
      const color = Number.isInteger(a.color) && a.color >= 1 && a.color <= 8 ? a.color : 1
      if (one(db, 'SELECT 1 FROM agents WHERE id = ?', id)) {
        db.prepare('UPDATE agents SET name = ?, provider = ?, model = ?, persona = ?, color = ?, archived_at = NULL WHERE id = ?')
          .run(a.name.slice(0, 80), a.provider, a.model, persona, color, id)
      } else {
        db.prepare(`INSERT INTO agents (id, name, provider, model, persona, color, created_at, peer_person_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, a.name.slice(0, 80), a.provider, a.model, persona, color, now, personId)
      }
    }
    for (const r of many<{ id: string }>(db, 'SELECT id FROM agents WHERE peer_person_id = ? AND archived_at IS NULL', personId))
      if (!ids.includes(r.id)) db.prepare('UPDATE agents SET archived_at = ? WHERE id = ?').run(now, r.id)
    const person = one<{ share_id: string; name: string }>(db, 'SELECT share_id, name FROM share_people WHERE id = ?', personId)
    for (const a of many<Agent>(db, 'SELECT * FROM agents WHERE peer_person_id = ?', personId))
      emit(w(db, clock), 'engine', 'agent.changed', { agent: agentView({ ...a, peer_name: person?.name ?? '' }) })
    if (person) changed(db, clock, person.share_id)
    return ids
  })
}
const isJson = (s: string): boolean => {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}

/** Marks a peer link on or off in the log (and wakes the UIs). */
export function peerPresence(db: Db, clock: Clock, personId: string, online: boolean): void {
  tx(db, () => {
    const p = one<PersonRow>(db, 'SELECT * FROM share_people WHERE id = ?', personId)
    if (!p) return
    audit(db, p.share_id, clock.now(), p.name, online ? 'peer_online' : 'peer_offline')
    changed(db, clock, p.share_id)
  })
}

/** One line per person of every live share, for the Team page and the offline lines. */
export function sharePeople(db: Db, online: Online): SharePeopleView[] {
  return many<PersonRow & { kind: ShareKind; target_id: string }>(db, `SELECT p.*, s.kind, s.target_id FROM share_people p
    JOIN shares s ON s.id = p.share_id WHERE p.revoked_at IS NULL AND s.revoked_at IS NULL ORDER BY p.joined_at, p.id`)
    .map((p) => ({ personId: p.id, name: p.name, shareId: p.share_id, kind: p.kind, targetId: p.target_id, peer: peerState(p, online) }))
}
const peerState = (p: Pick<PersonRow, 'id' | 'peer_hash'>, online: Online): SharePersonView['peer'] =>
  online(p.id) ? 'online' : p.peer_hash ? 'offline' : 'none'

/** Every live share with its people, unused links and waiting messages (Settings > Compartilhamento). */
export function listShares(db: Db, clock: Clock, online: Online): ShareView[] {
  const now = clock.now()
  return many<ShareRow>(db, 'SELECT * FROM shares WHERE revoked_at IS NULL ORDER BY created_at, id').map((s) => {
    const people = many<PersonRow>(db, 'SELECT * FROM share_people WHERE share_id = ? AND revoked_at IS NULL ORDER BY joined_at, id', s.id)
    return {
      id: s.id, kind: s.kind, targetId: s.target_id, title: titleOf(db, s.kind, s.target_id), scopes: scopesOf(s), createdAt: s.created_at,
      people: people.map((p): SharePersonView => ({
        id: p.id, name: p.name, joinedAt: p.joined_at, peer: peerState(p, online),
        devices: p.device_id ? many<{ id: string; name: string; last_seen_at: number }>(db,
          'SELECT id, name, last_seen_at FROM devices WHERE id = ? AND revoked_at IS NULL', p.device_id)
          .map((d) => ({ id: d.id, name: d.name, lastSeenAt: d.last_seen_at })) : [],
        agentIds: many<{ id: string }>(db, 'SELECT id FROM agents WHERE peer_person_id = ? AND archived_at IS NULL ORDER BY created_at, id', p.id).map((a) => a.id),
      })),
      invites: many<{ expires_at: number }>(db, 'SELECT expires_at FROM share_invites WHERE share_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY expires_at',
        s.id, now).map((i) => ({ expiresAt: i.expires_at })),
      pending: pendingOf(db, s.id),
    }
  })
}

export function pendingOf(db: Db, shareId: string | null, conversationId?: string): ShareRequestView[] {
  return many<RequestRow & { name: string }>(db, `SELECT r.*, p.name FROM share_requests r JOIN share_people p ON p.id = r.person_id
    JOIN shares s ON s.id = r.share_id WHERE r.state = 'pending' AND s.revoked_at IS NULL AND p.revoked_at IS NULL
    ${shareId ? 'AND r.share_id = ?' : ''} ${conversationId ? 'AND r.conversation_id = ?' : ''} ORDER BY r.created_at, r.id`,
  ...[shareId, conversationId].filter((x): x is string => !!x))
    .map((r) => ({ id: r.id, conversationId: r.conversation_id, personName: r.name, text: r.text, createdAt: r.created_at }))
}

/** The messages of this one person that the owner chose not to send, the latest ones (their bubbles stop waiting). */
export const dismissedOf = (db: Db, personId: string): string[] => many<{ m: string }>(db, `SELECT message_id m FROM share_requests
  WHERE person_id = ? AND state = 'dismissed' ORDER BY resolved_at DESC LIMIT 50`, personId).map((r) => r.m)

export function auditOf(db: Db, shareId: string, limit = 100): ShareAuditView[] {
  return many<{ id: number; at: number; actor: string; action: ShareAuditAction; detail: string }>(db,
    'SELECT id, at, actor, action, detail FROM share_audit WHERE share_id = ? ORDER BY id DESC LIMIT ?', shareId, limit)
    .map((r) => ({ ...r }))
}

/** A person's own peer state, for their guest page. */
export const personPeer = (db: Db, personId: string, online: Online): SharePersonView['peer'] => {
  const p = one<Pick<PersonRow, 'id' | 'peer_hash'>>(db, 'SELECT id, peer_hash FROM share_people WHERE id = ?', personId)
  return p ? peerState(p, online) : 'none'
}
