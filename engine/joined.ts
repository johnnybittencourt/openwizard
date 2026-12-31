// "Compartilhados comigo": other people's shares this machine joined from its own app. The guest's side of an invite, done by
// this engine talking to the host's: one paste (or one click on the app link) joins, keeps the guest session, and, when the
// share lets the guest write, links this machine's AIs to it (the peer link of engine/peer.ts) in the same step.
// A host is reached straight at its address (same network, a server of its own) or through the relay by the invite's short
// code (engine/relay.ts): then the row's base is a relay base and every call goes through an encrypted tunnel.
// The window opens the host as a remote environment with that session (desktop/main.cjs); nothing here polls the host.
import { randomUUID } from 'node:crypto'
import { BRAND } from '../shared/brand.js'
import { isLanRelay, isRelayBase, parseRelayBase, relayBase, roomOfCode } from '../shared/relay.js'
import { isShareKind, normalizeScopes, parseInvite, peerAllowed } from '../shared/share.js'
import type { JoinedShareView, ShareKind, ShareScope } from '../shared/views.js'
import type { Clock } from './clock.js'
import { type Db, tx } from './db.js'
import { SESSION_COOKIE, sha256Hex } from './devices.js'
import type { PeerClient } from './peer.js'
import { type Relay, RelayError, type RelayFail } from './relay.js'
import { emit, isObj, kvGet, kvSet, many, one } from './rows.js'
import { seal, unseal } from './secretFile.js'
import { replaceProof } from './shares.js'

type Row = { id: string; base: string; share_id: string; person_id: string; kind: ShareKind; title: string; scopes: string; owner_name: string
  person_name: string; session: string; peer_link_id: string | null; use_ais: number; created_at: number }

/** An earlier place of ours in a share joined again, until its host ended it. The session stays sealed as it was. */
type Left = { personId: string; session: string }
const leftKey = (id: string) => `joined.left:${id}`

export type JoinError = 'bad_link' | 'host_offline' | 'relay_unavailable' | 'invalid_code' | 'expired_code' | 'used_code' | 'bad_name'
  | 'rate_limited' | 'join_failed'
export type OpenError = 'not_found' | 'host_offline' | 'relay_unavailable' | 'revoked' | 'secrets_locked' /* this start has no key for the session */
export type Joined = {
  list(): JoinedShareView[]
  /** An invite (short code, web link or app link), the name the owner sees, and whether this machine's AIs join too. */
  join(invite: string, name: unknown, useAIs: boolean): Promise<{ ok: true; id: string } | { ok: false; error: JoinError }>
  /** Checks the host answers and the session still works; what the window needs to open it (for a host behind the relay, a
   *  loopback address that serves it through the tunnel). A revoked share is forgotten. */
  open(id: string): Promise<{ ok: true; base: string; session: string; title: string; ownerName: string } | { ok: false; error: OpenError }>
  /** "Usar minhas IAs neste projeto": on links them (a fresh peer code from the host), off drops the link. */
  setAIs(id: string, on: boolean): Promise<{ ok: true } | { ok: false; error: OpenError | 'not_allowed' | 'link_failed' }>
  /** Leaves the share: the host ends this person (best effort when it is away), and the row and its peer link go. */
  leave(id: string): Promise<boolean>
}
export type JoinedOpts = { db: Db; clock: Clock; peers(): PeerClient | undefined; fetch?: typeof fetch
  relay?: Pick<Relay, 'client' | 'url'> /* absent: short codes cannot be redeemed (relay_unavailable) */ }

const HOST_MS = 8_000
const JOIN_ERRORS: readonly JoinError[] = ['invalid_code', 'expired_code', 'used_code', 'bad_name', 'rate_limited']
/** What a relay failure means to someone joining or opening. */
const awayOf = (e: unknown): 'host_offline' | 'relay_unavailable' =>
  e instanceof RelayError && (e.code === 'relay_unavailable' || e.code === 'rate_limited') ? 'relay_unavailable' : 'host_offline'
const onLan = (base: string): boolean => isLanRelay(parseRelayBase(base)?.relay ?? '')
const JOIN_FAIL: Record<RelayFail, JoinError> = { host_offline: 'host_offline', relay_unavailable: 'relay_unavailable', invalid_code: 'invalid_code',
  revoked: 'invalid_code', rate_limited: 'rate_limited' }

export function createJoined(o: JoinedOpts): Joined {
  const doFetch = o.fetch ?? o.relay?.client.fetch ?? fetch
  // The guest session is sealed at rest when the desktop has a key (secretFile.ts). One this engine cannot open now is `locked`: it
  // never goes to the host, whose refusal would read as "revoked" and forget a share that is fine.
  const opened = (r: Row): Row & { locked: boolean } => {
    const session = unseal(r.session)
    return { ...r, session: session ?? '', locked: session === null }
  }
  const get = (id: string) => {
    const r = one<Row>(o.db, 'SELECT * FROM joined_shares WHERE id = ?', id)
    return r && opened(r)
  }
  const changed = () => {
    try {
      tx(o.db, () => emit({ db: o.db, clock: o.clock, now: o.clock.now() }, 'engine', 'share.changed', { shareId: '' }))
    } catch { /* a closing engine writes nothing */ }
  }
  /** A guest call to the host with this row's session (the same cookie the window gets); why not when the host did not answer. */
  const call = async (r: Row, method: 'GET' | 'POST', path: string, body: object = {}): Promise<{ status: number; body: unknown } | 'host_offline' | 'relay_unavailable'> => {
    try {
      const res = await doFetch(`${r.base}${path}`, { redirect: 'error', method, signal: AbortSignal.timeout(HOST_MS),
        headers: { cookie: `${SESSION_COOKIE}=${r.session}`, 'x-openwizard': '1', ...(method === 'POST' && { 'content-type': 'application/json' }) },
        ...(method === 'POST' && { body: JSON.stringify(body) }) })
      return { status: res.status, body: await res.json().catch(() => null) }
    } catch (e) {
      return onLan(r.base) ? 'host_offline' : awayOf(e)
    }
  }
  /** Links this machine's AIs with a peer code; the link id, or null. */
  const link = async (base: string, code: string): Promise<string | null> => {
    const out = await o.peers()?.add(`${base}/peer#${code}`)
    return out?.ok ? out.id : null
  }
  /** Ends an earlier place of ours on the host, which wants a proof of its session; whether the host said yes or no (a busy one, or a
   *  proxy in front of one that is off, did neither), and whether it knew that place. */
  const replace = async (r: Row, personId: string, session: string) => {
    const at = parseRelayBase(r.base)?.hostKey ?? new URL(r.base).host
    const hash = sha256Hex(session)
    const out = await call(r, 'POST', '/api/share/replace', { personId, proof: replaceProof(hash, 'guest', r.person_id, at) })
    return { heard: typeof out !== 'string' && out.status < 500 && out.status !== 429, knew: isObj(out) && isObj(out.body) && out.body.proof === replaceProof(hash, 'host', r.person_id, at) }
  }
  /** Ends on the host the earlier places this row took over. One still locked, or a host away, waits for the next opening. */
  const settle = async (r: Row) => {
    const left = kvGet<Left[]>(o.db, leftKey(r.id))
    if (!left?.length) return
    const still: Left[] = []
    for (const l of left) {
      const session = unseal(l.session)
      if (session === null || !(await replace(r, l.personId, session)).heard) still.push(l)
    }
    if (still.length < left.length && get(r.id)) kvSet(o.db, leftKey(r.id), still)
  }
  /** Rows out, and in the same step what takes their place: a stop in between must not lose a share. */
  const forget = (rows: Row[], instead?: () => void) => {
    for (const r of rows) if (r.peer_link_id) o.peers()?.remove(r.peer_link_id)
    tx(o.db, () => {
      for (const r of rows) {
        o.db.prepare('DELETE FROM joined_shares WHERE id = ?').run(r.id)
        o.db.prepare('DELETE FROM kv WHERE key = ?').run(leftKey(r.id))
      }
      instead?.()
    })
    for (const r of rows) if (isRelayBase(r.base)) o.relay?.client.forget(r.base)
    changed()
  }

  return {
    list() {
      const links = new Map((o.peers()?.list() ?? []).map((l) => [l.id, l]))
      return many<Row>(o.db, 'SELECT * FROM joined_shares ORDER BY created_at, id').map((r) => {
        const scopes = JSON.parse(r.scopes) as ShareScope[]
        const l = links.get(r.peer_link_id ?? '')
        const peer = r.peer_link_id ? l?.state ?? 'offline' : null
        return { id: r.id, base: r.base, title: r.title, kind: r.kind, scopes, ownerName: r.owner_name, personName: r.person_name,
          useAIs: r.use_ais === 1 && !!r.peer_link_id, peer,
          aisAllowed: peer === 'online' || (peerAllowed(scopes) && !l?.held), // what the link knows is newer than the last look
          createdAt: r.created_at, via: isRelayBase(r.base) && !onLan(r.base) ? 'relay' : 'direct' }
      })
    },

    async join(invite, name, useAIs) {
      const inv = parseInvite(invite)
      if (!inv) return { ok: false, error: 'bad_link' }
      const request = JSON.stringify({ code: inv.code, name, deviceName: BRAND.name, app: true, peer: useAIs })
      let status: number
      let body: unknown
      // Where the host is: its address, or (a short code) the relay and the host key pinned by the handshake.
      let place: { base: string } | { relay: string; hostKey: string }
      if ('base' in inv) {
        try {
          const res = await doFetch(`${inv.base}/api/share/join`, { redirect: 'error', method: 'POST', signal: AbortSignal.timeout(HOST_MS),
            headers: { 'content-type': 'application/json' }, body: request })
          status = res.status
          body = await res.json().catch(() => null)
        } catch {
          return { ok: false, error: 'host_offline' }
        }
        place = { base: inv.base }
      } else {
        const relay = inv.others && o.relay ? await o.relay.client.pick([inv.relay, ...inv.others]) : inv.relay || (o.relay?.url() ?? '')
        if (relay === null) return { ok: false, error: 'host_offline' }
        if (!o.relay || !relay) return { ok: false, error: 'relay_unavailable' }
        try {
          const out = await o.relay.client.join(relay, inv.code, request)
          status = out.status
          body = out.body
          place = { relay, hostKey: out.hostKey }
        } catch (e) {
          if (isLanRelay(relay) && awayOf(e) === 'relay_unavailable') return { ok: false, error: 'host_offline' } // that relay is the host itself
          return { ok: false, error: e instanceof RelayError ? JOIN_FAIL[e.code] : 'relay_unavailable' }
        }
      }
      if (status !== 200) {
        const code = isObj(body) ? body.error : null
        return { ok: false, error: JOIN_ERRORS.find((e) => e === code) ?? 'join_failed' }
      }
      const b: Record<string, unknown> = isObj(body) ? body : {}
      const scopes = normalizeScopes(b.scopes)
      const kind = b.kind
      if (typeof b.session !== 'string' || typeof b.shareId !== 'string' || typeof b.personId !== 'string' || !/^[\w-]{1,64}$/.test(b.personId)
        || !isShareKind(kind) || !scopes) return { ok: false, error: 'join_failed' }
      const base = 'base' in place ? place.base : relayBase({ room: roomOfCode(inv.code), hostKey: place.hostKey, relay: place.relay, personId: b.personId })
      // The same host as before: its address, or for the relay its room and key (each join is its own relay base).
      const host = 'base' in place ? base : `owrelay://${roomOfCode(inv.code)}/${place.hostKey}/`
      const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
      const row: Row = { id: randomUUID(), base, share_id: b.shareId, person_id: b.personId, kind, title: str(b.title, 200),
        scopes: JSON.stringify(scopes), owner_name: str(b.owner, 80), person_name: str(b.name, 80), session: b.session, peer_link_id: null,
        use_ais: useAIs ? 1 : 0, created_at: o.clock.now() }
      // Joined again (a new invite after leaving, or after the host's address changed): the new person replaces the old one.
      const before = many<Row>(o.db, 'SELECT * FROM joined_shares WHERE share_id = ?', b.shareId)
      const same = before.filter((r) => r.base === base || (!('base' in place) && r.base.startsWith(host)))
      const left = same.flatMap((r): Left[] => [...(kvGet<Left[]>(o.db, leftKey(r.id)) ?? []), { personId: r.person_id, session: r.session }])
      forget(same, () => {
        o.db.prepare(`INSERT INTO joined_shares (id, base, share_id, person_id, kind, title, scopes, owner_name, person_name, session,
        peer_link_id, use_ais, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`).run(row.id, row.base, row.share_id, row.person_id,
        row.kind, row.title, row.scopes, row.owner_name, row.person_name, seal(row.session), row.use_ais, row.created_at)
        if (left.length) kvSet(o.db, leftKey(row.id), left)
      })
      // On the host too. A row at another address goes only when this host proves it knew it.
      await settle(row)
      for (const old of before.filter((r) => !same.includes(r)).map(opened))
        if (!old.locked && (await replace(row, old.person_id, old.session)).knew) forget([old])
      // Their AIs in the same step: the host sent a peer code only when the share allows it and they asked.
      const linked = typeof b.peerCode === 'string' ? await link(base, b.peerCode) : null
      if (linked) tx(o.db, () => o.db.prepare('UPDATE joined_shares SET peer_link_id = ? WHERE id = ?').run(linked, row.id))
      changed()
      return { ok: true, id: row.id }
    },

    async open(id) {
      const r = get(id)
      if (!r) return { ok: false, error: 'not_found' }
      if (r.locked) return { ok: false, error: 'secrets_locked' }
      const me = await call(r, 'GET', '/api/share/me')
      if (typeof me === 'string') return { ok: false, error: me }
      if (me.status === 401 || me.status === 403) {
        forget([r])
        return { ok: false, error: 'revoked' }
      }
      if (me.status !== 200) return { ok: false, error: 'host_offline' }
      await settle(r)
      // The owner may have renamed the project or changed what guests may do since: keep the sidebar in step.
      const g = isObj(me.body) && isObj(me.body.guest) ? me.body.guest : null
      const scopes = g ? normalizeScopes(g.scopes) : null
      const title = g && typeof g.title === 'string' ? g.title.slice(0, 200) : r.title
      const owner = g && typeof g.owner === 'string' ? g.owner.slice(0, 80) : r.owner_name
      if (scopes && (title !== r.title || owner !== r.owner_name || JSON.stringify(scopes) !== r.scopes)) {
        tx(o.db, () => o.db.prepare('UPDATE joined_shares SET title = ?, scopes = ?, owner_name = ? WHERE id = ?').run(title, JSON.stringify(scopes), owner, id))
        changed()
      }
      // The owner took chat away and gave it back: a host of an earlier version refused her AIs' link meanwhile, and a refused one does not ask again by itself.
      if (r.use_ais === 1 && r.peer_link_id && scopes && peerAllowed(scopes)) o.peers()?.connect(r.peer_link_id)
      let base = r.base
      if (isRelayBase(r.base)) {
        if (!o.relay) return { ok: false, error: 'relay_unavailable' }
        try {
          base = await o.relay.client.proxy(r.base)
        } catch {
          return { ok: false, error: 'relay_unavailable' }
        }
      }
      return { ok: true, base, session: r.session, title, ownerName: owner }
    },

    async setAIs(id, on) {
      const r = get(id)
      if (!r) return { ok: false, error: 'not_found' }
      if (!on) {
        if (r.peer_link_id) o.peers()?.remove(r.peer_link_id)
        tx(o.db, () => o.db.prepare('UPDATE joined_shares SET peer_link_id = NULL, use_ais = 0 WHERE id = ?').run(id))
        changed()
        return { ok: true }
      }
      if (!peerAllowed(JSON.parse(r.scopes) as ShareScope[])) return { ok: false, error: 'not_allowed' }
      if (r.peer_link_id && o.peers()?.list().some((l) => l.id === r.peer_link_id)) {
        o.peers()?.connect(r.peer_link_id)
        return { ok: true }
      }
      if (r.locked) return { ok: false, error: 'secrets_locked' }
      const out = await call(r, 'POST', '/api/share/peer-code')
      if (typeof out === 'string') return { ok: false, error: out }
      if (out.status === 401) {
        forget([r])
        return { ok: false, error: 'revoked' }
      }
      const code = isObj(out.body) && typeof out.body.url === 'string' ? out.body.url.split('#')[1] ?? '' : ''
      const linked = out.status === 200 && code ? await link(r.base, code) : null
      if (!linked) return { ok: false, error: 'link_failed' }
      tx(o.db, () => o.db.prepare('UPDATE joined_shares SET peer_link_id = ?, use_ais = 1 WHERE id = ?').run(linked, id))
      changed()
      return { ok: true }
    },

    async leave(id) {
      const r = get(id)
      if (!r) return false
      if (!r.locked) {
        await settle(r)
        await call(r, 'POST', '/api/share/leave')
      }
      forget([r])
      return true
    },
  }
}
