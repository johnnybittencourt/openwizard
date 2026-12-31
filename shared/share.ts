// Sharing rules: scopes, invite expiry, guest names and what a guest may do. Pure; the engine (engine/shares.ts) and the UI share it.
// Ported from the production guest links: 24 h links, one-line names up to 40 chars, at most 3 waiting messages of 4000 chars.
import { BRAND } from './brand.js'
import { isLanRelay, isRelayUrl, normalizeCode } from './relay.js'
import { LOCAL_OWNER } from './team.js'
import type { AttentionKind, Level, QuestionView, ShareKind, ShareScope } from './views.js'

export const SHARE_SCOPES: readonly ShareScope[] = ['view', 'chat', 'team', 'run']
export const INVITE_TTLS = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 } as const
export type InviteTtl = keyof typeof INVITE_TTLS
export const DEFAULT_INVITE_TTL: InviteTtl = '24h'
export const GUEST_NAME_MAX = 40
export const GUEST_MESSAGE_MAX = 4_000
export const GUEST_PENDING_LIMIT = 3
export const PEER_CODE_TTL_MS = 10 * 60_000
export const AUDIT_KEEP = 200

export const isShareKind = (v: unknown): v is ShareKind => v === 'project' || v === 'conversation'
export const isInviteTtl = (v: unknown): v is InviteTtl => typeof v === 'string' && v in INVITE_TTLS

/** Known scopes, in canonical order, always with 'view' (every share can be read). null when the input is not a list of scopes. */
export function normalizeScopes(raw: unknown): ShareScope[] | null {
  if (!Array.isArray(raw) || raw.some((s) => !SHARE_SCOPES.includes(s as ShareScope))) return null
  return SHARE_SCOPES.filter((s) => s === 'view' || raw.includes(s))
}

// The name lands in the timeline and in what the agent reads, so it stays one plain line that cannot flip direction.
const NAME_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}؜‎‏‪-‮⁦-⁩]/u

/** A guest's display name: trimmed, one line, 1..40 chars; null when unusable. */
export function cleanGuestName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const name = raw.trim().replace(/\s+/g, ' ')
  if (!name || name.length > GUEST_NAME_MAX || NAME_BREAKING.test(name)) return null
  return name
}

/** What a guest command needs. null: guests can never send it. */
export type GuestNeed = { scope: ShareScope; target: 'conversation' | 'project' | 'turn' | 'attention' | 'delivery' }
const GUEST_COMMANDS: Record<string, GuestNeed> = {
  'message.send': { scope: 'chat', target: 'conversation' },
  'conversation.create': { scope: 'chat', target: 'project' },
  'project.team': { scope: 'team', target: 'project' },
  'turn.stop': { scope: 'run', target: 'turn' },
  'attention.answer': { scope: 'run', target: 'attention' },
  'delivery.cancel': { scope: 'run', target: 'delivery' },
}
export const guestNeed = (type: unknown): GuestNeed | null => (typeof type === 'string' ? GUEST_COMMANDS[type] ?? null : null)

/** A conversation a share shows: one of the shared project. Deny by default: a chat without a project, another project's, or
 *  anything under a share that is not a project's is never shown. */
export const shareCovers = (share: { kind: ShareKind; targetId: string }, conv: { id: string; projectId: string | null }): boolean =>
  share.kind === 'project' && !!share.targetId && conv.projectId === share.targetId

/** A guest's message runs a turn at once with 'run', or on their own AI; otherwise it waits for the owner. */
export const guestRunsNow = (scopes: readonly ShareScope[], agentPeerPersonId: string | null | undefined, personId: string): boolean =>
  scopes.includes('run') || (!!agentPeerPersonId && agentPeerPersonId === personId)

/** A pending request of the owner's AI that a guest only watches. Permission to act on the owner's computer is the owner's to give;
 *  a question is theirs to answer too, but not in a turn above 'ask': there their words would act with nobody asked. */
export const guestMustWait = (g: { personId: string; scopes: readonly ShareScope[] }, agentPeerPersonId: string | null | undefined,
  kind: string | undefined, level: Level | undefined): boolean =>
  agentPeerPersonId !== g.personId && (kind !== 'question' || level !== 'ask' || !g.scopes.includes('run'))

/** What guestMustWait goes by: a connector's form is asked like a question, but sending it lets the connector act, like an approval. */
export const askKind = (a: { kind: AttentionKind; questions?: readonly QuestionView[] | null }): AttentionKind =>
  a.questions?.some((q) => q.field) ? 'approval' : a.kind

/** The owner of a team member as the Team page shows it: the person's name for a guest's AI, else the local person. */
export const memberOwner = (peer: { name: string } | null | undefined): string => (peer ? peer.name : LOCAL_OWNER)

/** A guest's own AIs may join a share that lets them write (their AIs answer them in it); a read-only share has no use for them. */
export const peerAllowed = (scopes: readonly ShareScope[]): boolean => scopes.includes('chat')

/** Second Brain and Kanban writes on the shared project: 'view' only reads; 'chat' or higher may create and edit (never delete). */
export const brainWriteAllowed = (scopes: readonly ShareScope[]): boolean =>
  scopes.some((s) => s === 'chat' || s === 'team' || s === 'run')

/** The app's link scheme: `openwizard://join?code=<short code>` (through the relay) or `…?host=<host address>&code=<code>`
 *  (a host reached directly) opens the app on the join step. */
export const APP_SCHEME = 'openwizard'

/** The deep link for an invite on a host reached directly (the web join page's "open in the app"). */
export const inviteAppLink = (base: string, code: string): string =>
  `${APP_SCHEME}://join?host=${encodeURIComponent(base.replace(/\/+$/, ''))}&code=${encodeURIComponent(code)}`

/** The deep link for an invite through a relay: the code and where to reach it (on the same network the host may have several
 *  addresses, one per network it is in: the guest's app takes the one that answers). */
export const relayAppLink = (code: string, relays: readonly string[]): string =>
  `${APP_SCHEME}://join?code=${code}${relays.map((r) => `&relay=${encodeURIComponent(r)}`).join('')}`
const RELAYS_MAX = 6

/** The same invite as an ordinary link, which chats and e-mail make clickable: a page of our site that only opens the app. What
 *  is after the # stays in the browser: the site never gets the code or the address. */
const JOIN_PAGE = `${BRAND.homepage}/join`
export const lanInviteLink = (code: string, relays: readonly string[]): string => `${JOIN_PAGE}#${code}@${relays.map((r) => new URL(r).host).join(',')}`
/** What that page's # says, in either language of the page; null when it is not an invite of this kind. */
function lanInvite(u: URL): Invite | null {
  if (u.origin !== new URL(JOIN_PAGE).origin || !/^(\/[\w-]+)?\/join$/.test(u.pathname)) return null
  const [raw = '', at = '', ...rest] = u.hash.slice(1).split('@')
  const code = normalizeCode(raw)
  const [relay, ...others] = at.split(',').map((h) => `ws://${h}`)
  if (!code || rest.length || !relay || others.length >= RELAYS_MAX || ![relay, ...others].every(isLanRelay)) return null
  return { relay, code, ...(others.length && { others }) }
}

/** An invite as people paste it: a host to reach directly with its code, or a short code to look up on the relay ('' = this
 *  app's relay setting). */
export type Invite = { base: string; code: string } | { relay: string; code: string; others?: string[] /* more addresses of the same host */ }

/** Where an invite points and its code, from any form people paste: the short code (OW-…), the web link (`<host>/join#<code>`)
 *  or the app link. A host must be plain http(s) with no user info, a relay ws(s); null when it is none of these. */
export function parseInvite(raw: unknown): Invite | null {
  if (typeof raw !== 'string' || raw.length > 2_000) return null
  const short = normalizeCode(raw)
  if (short) return { relay: '', code: short }
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  // the web form's base is rebuilt from `origin`, which drops user info: refuse it here, before it is lost
  if (u.username || u.password) return null
  const lan = lanInvite(u)
  if (lan) return lan
  let base: string
  let code: string
  if (u.protocol === `${APP_SCHEME}:`) {
    if (u.hostname !== 'join' && u.pathname.replace(/^\/+/, '') !== 'join') return null
    if (!u.searchParams.has('host')) {
      const c = normalizeCode(u.searchParams.get('code') ?? '')
      const [relay = '', ...others] = u.searchParams.getAll('relay').filter(Boolean)
      if (!c || others.length >= RELAYS_MAX || !(others.length ? [relay, ...others].every(isLanRelay) : !relay || isRelayUrl(relay))) return null
      return { relay, code: c, ...(others.length && { others }) }
    }
    base = u.searchParams.get('host') ?? ''
    code = u.searchParams.get('code') ?? ''
  } else {
    if (!u.pathname.endsWith('/join')) return null
    base = `${u.origin}${u.pathname.slice(0, -'/join'.length)}`
    code = u.hash.slice(1)
  }
  let host: URL
  try {
    host = new URL(base)
  } catch {
    return null
  }
  code = code.trim()
  if ((host.protocol !== 'http:' && host.protocol !== 'https:') || host.username || host.password || !code || code.length > 256
    || !/^[\w-]+$/.test(code)) return null
  return { base: `${host.origin}${host.pathname}`.replace(/\/+$/, ''), code: normalizeCode(code) ?? code }
}
