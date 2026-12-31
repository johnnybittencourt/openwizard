// /api/*: commands, reads and the SSE event stream. Mounted by startServer({ api: makeApi(engine).handle }).
// SSE reads the events table after each commit, so replay and live are the same code and order = commit order.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type http from 'node:http'
import { countHits } from '../shared/chat/find.js'
import { parse, plainText } from '../shared/chat/markdown.js'
import { isLang } from '../shared/i18n/index.js'
import { actionRoutes } from './actions.js'
import { agentToolRoutes, askPassCommand, searchMessages } from './agentTools.js'
import { backupRoutes } from './backup.js'
import { browserRoutes } from './browserBridge.js'
import { connectorRoutes } from './connectors.js'
import { m365Routes } from './m365Tools.js'
import { explorerRoutes } from './explorer.js'
import { brainRoutes, closeMemory, closeVaults } from './brain/routes.js'
import { onVaultChange } from './brain/vault.js'
import { download, sentAttachments, upload } from './attachments.js'
import { systemClock } from './clock.js'
import { type Db, decodeEvent, onCommit, readEvents, tx } from './db.js'
import {
  type AuthContext,
  authenticateCookie,
  buildSessionCookie,
  createPairingCode,
  type DeviceRole,
  formatPairingUrl,
  isDeviceRole,
  listDevices,
  redeemPairingCode,
  revokeDevice,
} from './devices.js'
import { diffRoutes } from './diff.js'
import { gitRoutes } from './git.js'
import { localToolRoutes } from './localtools.js'
import { importRoutes } from './importer.js'
import { glabRoutes } from './glab.js'
import { pullRoutes } from './pulls.js'
import { installable, updateRoutes } from './updates.js'
import { PROVIDERS, type Attention, type Engine, type EngineKit, MAX, MS, type Routine, type SearchHit, type ToolCall, type ToolDetail } from './model.js'
import { deliverNotice, parseStoredNotify } from './notify.js'
import { PEER_HEADER } from './peer.js'
import { projectFolder } from './projectFolder.js'
import { rewindRoutes } from './rewind.js'
import { agentState, refusedBody, refusedCommand, refusedRoute } from './agentGate.js'
import { attentionView, getConv, getTurn, isObj, many, one, toolRows } from './rows.js'
import { HEADERS, json } from './server.js'
import { checkGuestCommand, guestEvent, guestPaths, guestSnapshot, guestState, plainAsk } from './shareApi.js'
import { createJoined } from './joined.js'
import { audit, auditOf, createInvite, createPeerCode, createShare, type Guest, guestOf, guestSeesConv, holdMessage, joinShare, leaveShare, listShares,
  cancelInvites, pendingOf, pendingRequest, personPeer, redeemPeerCode, replacePerson, resolveRequest, revokePerson, revokeShare, setOwnerName, setScopes, shareOwnerName, sharePeople,
  sharedSince, wasGuestDevice } from './shares.js'
import { brainWriteAllowed, DEFAULT_INVITE_TTL, inviteAppLink, isInviteTtl, lanInviteLink, normalizeScopes, peerAllowed, relayAppLink } from '../shared/share.js'
import { guestMessageText } from '../shared/guestMessage.js'
import type { Relay } from './relay.js'
import { guestOfAgent } from './store.js'
import type { AnyEvent, ShareScope, StateView } from '../shared/views.js'
import { say } from './say.js'
import { skillRoutes } from './skills.js'
import { starRoutes } from './star.js'
import { suggestRoutes } from './suggest.js'
import { trustRoutes } from './trust.js'
import { workspaceRoutes } from './workspace.js'
import { worktreeRoutes } from './worktree.js'

export type ApiEngine = Pick<Engine, 'db' | 'command' | 'state' | 'snapshot' | 'usage'> & Partial<Pick<Engine, 'clock' | 'live' | 'kit' | 'warm' | 'signIn' | 'signInCode' | 'signInCancel' | 'install' | 'installCancel' | 'signOut' | 'setKey' | 'refreshProviders' | 'refreshUsage' | 'notifyTest' | 'checkTest' | 'setVisible'>>
export type ApiOpts = { publicUrl?: string; trustProxy?: boolean; peers?: EngineKit['peers'] /* default: the engine kit's */
  relay?: Relay /* default: the engine kit's; none = invites only through this host's own address */ }
export type Api = {
  handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, auth?: AuthContext): Promise<void>
  authenticateCookie(cookieHeader: string | undefined): { deviceId: string; role: DeviceRole } | null
  close(): void
}

// --- E3 routes: each module exports Route[]; the loop below mounts them behind the same guards -----------------

export type RouteCtx = EngineKit & { db: Db; engine: ApiEngine; caller?: AuthContext; guest?: Guest; now(): number }
export type RouteOut = { status: number; body?: unknown; raw?: Buffer; headers?: Record<string, string> }
export type Route = { method: 'GET' | 'POST'; path: RegExp; maxBody?: number
  /** `m`: the path match, its groups already URL-decoded (a bad escape answers 400 bad_path before run).
   *  `body`: a POST's JSON body, read here by readJson (415/413/400 never reach run); undefined for GET. */
  run(c: RouteCtx, req: http.IncomingMessage, url: URL, m: RegExpExecArray, body?: unknown): Promise<RouteOut> }
/** Thrown by a route (or readJson) to answer `status` with `{ error: code }`. */
export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
  }
}
/** A route's JSON body: application/json, at most `max` bytes (413), parseable (400). */
export async function readJson(req: http.IncomingMessage, max = 65536): Promise<unknown> {
  if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) {
    req.resume()
    throw new HttpError(415, 'unsupported_media_type')
  }
  let size = 0
  const chunks: Buffer[] = []
  for await (const c of req as AsyncIterable<Buffer>) if ((size += c.length) <= max) chunks.push(c) // drained, like post()
  if (size > max) throw new HttpError(413, 'too_large')
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'bad_json')
  }
}
const ROUTES: Route[] = [...diffRoutes, ...rewindRoutes, ...gitRoutes, ...glabRoutes, ...pullRoutes, ...updateRoutes, ...worktreeRoutes, ...suggestRoutes, ...actionRoutes, ...agentToolRoutes, ...brainRoutes, ...backupRoutes, ...explorerRoutes, ...skillRoutes, ...connectorRoutes, ...m365Routes, ...importRoutes, ...localToolRoutes, ...workspaceRoutes, ...browserRoutes, ...starRoutes, ...trustRoutes]

const PAGE = 500
const WEBHOOK_MAX_BYTES = 64 * 1024
const WEBHOOK_RATE_LIMIT = 30
const WEBHOOK_RATE_WINDOW_MS = 60_000
const PAIR_RATE_LIMIT = 10
const PAIR_RATE_WINDOW_MS = 60_000
/** What sending a message may run: /api/warm tries these and undoes them. */
const WARM_COMMANDS: ReadonlySet<string> = new Set(['agent.create', 'conversation.create', 'message.send'])
const OWNER_ONLY_COMMANDS: ReadonlySet<string> = new Set(['account.create', 'account.rename', 'account.delete', 'login.update', 'models.set', 'project.update', 'routine.check'])
const GUEST_BRAIN_READS: ReadonlySet<string> = new Set(['board', 'notes', 'note', 'revisions', 'search', 'graph', 'attachment', 'proposals'])
/** Not here: deleting, and deciding on what the owner's AIs proposed. Both are the owner's. */
const GUEST_BRAIN_WRITES: ReadonlySet<string> = new Set([
  '/api/brain/card', '/api/brain/card/move', '/api/brain/note', '/api/brain/append',
  '/api/brain/rename', '/api/brain/rollback', '/api/brain/save', '/api/brain/attachment',
])

function isOwnerOnlyRoute(method: string, pathname: string): boolean {
  if (pathname === '/api/devices' || pathname.startsWith('/api/devices/')) return true
  if (pathname === '/api/shares' || pathname.startsWith('/api/shares/') || pathname === '/api/peer-links' || pathname.startsWith('/api/peer-links/')) return true
  if (pathname === '/api/joined' || pathname.startsWith('/api/joined/')) return true
  if (pathname === '/api/github/star' || pathname === '/api/folder-trust' || pathname === '/api/search/messages') return true
  if (method === 'POST') {
    if (/^\/api\/routines\/[^/]+\/check-test$/.test(pathname)) return true // runs a command
    if (pathname === '/api/signin' || pathname === '/api/signout' || pathname === '/api/providers/refresh' || pathname === '/api/providers/install' || pathname === '/api/keys') return true
    if (pathname === '/api/connectors' || pathname.startsWith('/api/connectors/')) return true
  }
  return false
}
/** An agent's own token acts for the owner in chats only: never on what the owner alone may do (devices, keys, connectors). */
const ownerItself = (a: AuthContext): boolean => a.role === 'owner' && !(a.kind === 'token' && a.agent)
const tokenDigest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest()

function findRoutineByWebhookToken(db: Db, candidate: string): Routine | null {
  if (!candidate) return null
  const rows = many<Routine>(db, 'SELECT * FROM routines WHERE webhook_token IS NOT NULL')
  const want = tokenDigest(candidate)
  let matched: Routine | null = null
  for (const r of rows) {
    if (r.webhook_token && timingSafeEqual(want, tokenDigest(r.webhook_token))) {
      matched = r
    }
  }
  return matched
}
const int = (s: string | null, min: number, max: number, dflt?: number): number | undefined | null => {
  if (s === null || s === '') return dflt
  const n = Number(s)
  return Number.isInteger(n) && n >= min && n <= max ? n : null // null = invalid
}

/** Hits of q in the visible text messages (as rendered: Markdown markup and link URLs do not count) and the tool targets. */
export function search(db: Db, conversationId: string, q: string, lang: string): { hits: SearchHit[]; total: number } {
  // ponytail: full scan in JS (SQLite lower() is ASCII); ceiling ~20k messages, FTS later
  const hits: SearchHit[] = []
  let total = 0
  const add = (count: number, h: Omit<SearchHit, 'count'>) => {
    if (!count || total >= MAX.searchHits) return
    const c = Math.min(count, MAX.searchHits - total)
    hits.push({ ...h, count: c })
    total += c
  }
  for (const m of many<{ n: number; text: string }>(db, `SELECT n, text FROM messages WHERE conversation_id = ? AND kind = 'text'
    AND deleted_batch IS NULL AND text <> '' ORDER BY n`, conversationId)) add(countHits(plainText(parse(m.text)), q, lang), { n: m.n })
  for (const c of many<ToolCall>(db, `SELECT c.turn_id, c.id, c.target FROM tool_calls c JOIN turns t ON t.id = c.turn_id
    WHERE t.conversation_id = ? AND c.target IS NOT NULL ORDER BY c.started_at, c.rowid`, conversationId))
    add(countHits(c.target!, q, lang), { turnId: c.turn_id, toolId: c.id })
  return { hits, total }
}

export function makeApi(engine: ApiEngine, opts: ApiOpts = {}): Api {
  // Open event streams: the conversation each one follows (null = all), and whether a share guest holds it. The owner's
  // panel and browser frames drive the owner's own app: a guest's stream never gets them. Brain changes reach only the shared project.
  const streams = new Map<http.ServerResponse, { conv: string | null; guest: boolean; brainScope: string | null; live?: () => boolean }>()
  const offWorkspace = engine.kit?.workspace?.onPanelAction((action) => {
    const frame = `event: workspace.panel\ndata: ${JSON.stringify(action)}\n\n`
    for (const [res, { conv: convFilter, guest }] of streams) {
      if (res.destroyed || guest) continue
      if (convFilter && convFilter !== action.conversationId) continue
      if (res.writableLength > MAX.sseBufferBytes) continue
      res.write(frame)
    }
  })
  const offBrowser = engine.kit?.browser?.onAction((action) => {
    const frame = `event: browser.action\ndata: ${JSON.stringify(action)}\n\n`
    let sent = 0
    for (const [res, { conv: convFilter, guest }] of streams) {
      if (res.destroyed || guest) continue
      if (convFilter && convFilter !== action.conversationId) continue
      if (res.writableLength > MAX.sseBufferBytes) continue
      res.write(frame)
      sent++
    }
    return sent
  })
  const offBrain = onVaultChange((scope) => {
    const frame = `event: brain.changed\ndata: ${JSON.stringify({ scope })}\n\n`
    for (const [res, { guest, brainScope, live }] of streams) {
      if (res.destroyed || res.writableLength > MAX.sseBufferBytes) continue
      if (guest) {
        if (live && !live()) {
          res.destroy()
          continue
        }
        if (brainScope !== scope) continue
      }
      res.write(frame)
    }
  })
  const webhookHits = new Map<string, number[]>()
  const pairHits = new Map<string, number[]>()
  let reportedVisible = true
  const syncVisibility = () => engine.setVisible?.(streams.size > 0 && reportedVisible)
  const trustProxy = opts.trustProxy ?? (opts.publicUrl?.toLowerCase().startsWith('https://') ?? false)
  let publicBase: string | undefined
  let publicOrigin: string | undefined
  let publicHost: string | undefined
  if (opts.publicUrl) {
    try {
      const u = new URL(opts.publicUrl)
      publicBase = opts.publicUrl.replace(/\/+$/, '')
      publicOrigin = u.origin.toLowerCase()
      publicHost = u.host.toLowerCase()
    } catch {
      // invalid URL ignored (CLI validates upfront)
    }
  }

  function isHttpsReq(req: http.IncomingMessage): boolean {
    if ((req.socket as { encrypted?: boolean }).encrypted === true) return true
    if (!trustProxy) return false
    const xfp = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase()
    return xfp === 'https'
  }

  function clientIp(req: http.IncomingMessage): string {
    if (trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim() // what the proxy itself added: the ones before it are the client's word
      if (xff) return xff
    }
    return req.socket.remoteAddress ?? 'unknown'
  }

  /** Codes that open a session (pairing, share invites, peer links): 10 tries a minute per address. Answers 429 itself. */
  function rateLimited(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const ip = clientIp(req)
    const now = (engine.clock ?? Date).now()
    const cutoff = now - PAIR_RATE_WINDOW_MS
    const recent = (pairHits.get(ip) ?? []).filter((at) => at > cutoff)
    if (recent.length >= PAIR_RATE_LIMIT) {
      pairHits.set(ip, recent)
      req.resume()
      const retryAfter = Math.max(1, Math.ceil((recent[0]! + PAIR_RATE_WINDOW_MS - now) / 1000))
      json(req, res, 429, { error: 'rate_limited' }, { 'Retry-After': String(retryAfter) })
      return true
    }
    recent.push(now)
    pairHits.set(ip, recent)
    if (pairHits.size > 1000) {
      for (const [k, v] of pairHits) {
        if (v.every((at) => at <= cutoff)) pairHits.delete(k)
      }
    }
    return false
  }

  async function handlePairRedeem(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      req.resume()
      return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
    }
    if (rateLimited(req, res)) return
    const now = (engine.clock ?? Date).now()
    let body: unknown
    try {
      body = await readJson(req, 4096)
    } catch (e) {
      if (e instanceof HttpError) return json(req, res, e.status, { error: e.code })
      throw e
    }
    if (!isObj(body) || typeof body.code !== 'string') return json(req, res, 400, { error: 'invalid_code' })
    const deviceName = typeof body.deviceName === 'string' ? body.deviceName : ''
    const out = redeemPairingCode(engine.db, body.code, deviceName, now)
    if (!out.ok) return json(req, res, 400, { error: out.error })
    const cookie = buildSessionCookie(out.sessionToken, isHttpsReq(req))
    return json(
      req,
      res,
      200,
      { role: out.device.role, deviceId: out.device.id },
      { 'Set-Cookie': cookie, 'Cache-Control': 'no-store' },
    )
  }

  // --- sharing: invites, guests, peers (rules in shares.ts / shareApi.ts) -----------------------------------------------
  const clock = engine.clock ?? systemClock
  const peersOf = () => opts.peers ?? engine.kit?.peers
  const relay = opts.relay ?? engine.kit?.relay
  /** The relay when invites go through one (on the internet, or this computer's own on its network). */
  const relayOn = () => (relay?.via() ? relay : null)
  const online = (personId: string) => peersOf()?.hub.online(personId) ?? false
  /** New scopes for a share: without 'chat' its people's AIs are no longer part of it, so their links close now; with it, the ones
   *  that waited for it come back. */
  const dropPeers = (shareId: string, scopes: readonly ShareScope[]) => {
    for (const x of many<{ id: string }>(engine.db, 'SELECT id FROM share_people WHERE share_id = ?', shareId)) peersOf()?.hub.drop(x.id, peerAllowed(scopes))
  }
  const baseOf = (req: http.IncomingMessage) => publicBase ?? (req.headers.host ? `${isHttpsReq(req) ? 'https' : 'http'}://${req.headers.host}` : engine.kit?.baseUrl?.())
  const sharing = (): NonNullable<StateView['sharing']> => ({ mode: publicBase ? 'host' : 'peer', people: sharePeople(engine.db, online),
    pending: pendingOf(engine.db, null) })
  const bodyOf = async (req: http.IncomingMessage, res: http.ServerResponse, max = 4096): Promise<{ v: unknown } | null> => {
    try {
      return { v: await readJson(req, max) }
    } catch (e) {
      if (e instanceof HttpError) return json(req, res, e.status, { error: e.code }), null
      throw e
    }
  }
  const only = (req: http.IncomingMessage, res: http.ServerResponse, method: 'GET' | 'POST'): boolean => {
    if (req.method === method || (method === 'GET' && req.method === 'HEAD')) return true
    req.resume()
    json(req, res, 405, { error: 'method_not_allowed' }, { Allow: method === 'GET' ? 'GET, HEAD' : 'POST' })
    return false
  }

  /** POST /api/share/join {code, name, deviceName}: a guest joins with a one-use invite; their browser gets a session cookie. */
  async function handleShareJoin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!only(req, res, 'POST') || rateLimited(req, res)) return
    const b = await bodyOf(req, res)
    if (!b) return
    if (!isObj(b.v) || typeof b.v.code !== 'string') return json(req, res, 400, { error: 'invalid_code' })
    const out = joinShare(engine.db, clock, b.v.code, b.v.name, typeof b.v.deviceName === 'string' ? b.v.deviceName : '')
    if (!out.ok) return json(req, res, 400, { error: out.error })
    // From the guest's own app (engine to engine): the session comes in the body for their app to keep, with what the share is,
    // whose it is, and, when it lets them write and they asked, a peer code that links their AIs in the same step.
    const g = b.v.app === true ? guestOf(engine.db, out.deviceId) : null
    if (g) {
      const peerCode = b.v.peer === true && peerAllowed(g.scopes) ? createPeerCode(engine.db, clock, out.personId)?.code : undefined
      return json(req, res, 200, { shareId: out.shareId, personId: out.personId, session: out.sessionToken, name: g.name, title: g.title,
        kind: g.kind, scopes: g.scopes, owner: shareOwnerName(engine.db, out.shareId), ...(peerCode && { peerCode }) }, { 'Cache-Control': 'no-store' })
    }
    return json(req, res, 200, { shareId: out.shareId, personId: out.personId, deviceId: out.deviceId },
      { 'Set-Cookie': buildSessionCookie(out.sessionToken, isHttpsReq(req)), 'Cache-Control': 'no-store' })
  }

  /** /api/peer/*: a guest's own app. redeem trades a code for a token; the rest need that token (X-OpenWizard-Peer). */
  async function handlePeer(req: http.IncomingMessage, res: http.ServerResponse, p: string): Promise<void> {
    const hub = peersOf()?.hub
    if (!hub) return req.resume(), json(req, res, 503, { error: 'unavailable' })
    const token = String(req.headers[PEER_HEADER] ?? '')
    if (p === '/api/peer/redeem') {
      if (!only(req, res, 'POST') || rateLimited(req, res)) return
      const b = await bodyOf(req, res)
      if (!b) return
      const out = redeemPeerCode(engine.db, clock, isObj(b.v) && typeof b.v.code === 'string' ? b.v.code : '')
      return out.ok ? json(req, res, 200, { token: out.token, name: out.name, title: out.title }, { 'Cache-Control': 'no-store' })
        : json(req, res, 400, { error: out.error })
    }
    if (p === '/api/peer/stream') {
      if (!only(req, res, 'GET')) return
      if (!hub.attach(token, res)) return json(req, res, 401, { error: 'unauthorized' })
      return
    }
    if (p === '/api/peer/reply' || p === '/api/peer/agents') {
      if (!only(req, res, 'POST')) return
      const b = await bodyOf(req, res, 8 * MAX.bodyBytes)
      if (!b) return
      if (p === '/api/peer/reply') return hub.reply(token, b.v) ? json(req, res, 200, { ok: true }) : json(req, res, 401, { error: 'unauthorized' })
      const ids = hub.agents(token, b.v)
      return ids ? json(req, res, 200, { agentIds: ids }) : json(req, res, 401, { error: 'unauthorized' })
    }
    req.resume()
    return json(req, res, 404, { error: 'not_found' })
  }

  /** A guest's request: their own routes answer here; the reads the owner has too fall through (false) after the share check. */
  async function guestGate(req: http.IncomingMessage, res: http.ServerResponse, url: URL, caller: AuthContext, g: Guest): Promise<boolean> {
    const p = url.pathname
    const { db } = engine
    const forbid = () => (req.resume(), json(req, res, 403, { error: 'guest_forbidden' }), true)
    /** The guest as they are now: the owner may have taken them out, or changed what they may do, while the body arrived. */
    const still = () => guestOf(db, caller.deviceId)
    if (p === '/api/commands') {
      if (!only(req, res, 'POST')) return true
      const b = await bodyOf(req, res, MAX.bodyBytes)
      if (!b) return true
      const live = still()
      if (!live) return json(req, res, 401, { error: 'unauthorized' }), true
      const c = checkGuestCommand(db, live, b.v, engine.state().settings.lang)
      const at = clock.now()
      const refused = (code: string, result: Record<string, unknown> | null = null) => json(req, res, 200, { receipt: {
        commandId: isObj(b.v) && typeof b.v.id === 'string' ? b.v.id : '', type: isObj(b.v) && typeof b.v.type === 'string' ? b.v.type : '',
        status: 'rejected', result, error: { code, message: '' }, seq: 0, at } })
      if (c.kind === 'deny') return (c.status === 403 ? refused(c.error) : json(req, res, c.status, { error: c.error })), true
      if (c.kind === 'hold') {
        const h = holdMessage(db, clock, g, c.conversationId, c.messageId, c.text, c.mentions)
        return (h.ok ? refused('held_for_owner', { requestId: h.requestId }) : refused(`guest_${h.error}`)), true
      }
      const r = engine.command(c.body, caller)
      if ('error' in r) return json(req, res, r.error === 'command_id_reused' ? 409 : r.error === 'closing' ? 503 : 400, r), true
      if (c.audit && !r.replayed && r.receipt.status === 'accepted') tx(db, () => audit(db, g.shareId, at, g.name, c.audit === 'team' ? 'team' : 'ran',
        c.audit === 'ran' ? String(c.body.payload.conversationId ?? '') : ''))
      const { cwd: _folder, ...result } = r.receipt.result ?? {} // where the owner keeps the project is not a guest's business
      return json(req, res, 200, { ...r, receipt: { ...r.receipt, result: r.receipt.result && result } }), true
    }
    if (p === '/api/share/me') {
      if (!only(req, res, 'GET')) return true
      return json(req, res, 200, { guest: { ...g, deviceId: undefined, owner: shareOwnerName(db, g.shareId) }, peer: personPeer(db, g.personId, online) }, { 'Cache-Control': 'no-store' }), true
    }
    if (p === '/api/share/peer-code') {
      if (!only(req, res, 'POST')) return true
      if (!peerAllowed(g.scopes)) return forbid()
      req.resume()
      const out = createPeerCode(db, clock, g.personId)
      const base = baseOf(req)
      if (!out || !base) return json(req, res, 503, { error: 'unavailable' }), true
      return json(req, res, 200, { url: `${base.replace(/\/+$/, '')}/peer#${out.code}`, expiresAt: out.expiresAt }, { 'Cache-Control': 'no-store' }), true
    }
    if (p === '/api/share/replace') { // joined again: their earlier place in this share ends
      if (!only(req, res, 'POST')) return true
      const b = await bodyOf(req, res)
      if (!b) return true
      if (!still()) return json(req, res, 401, { error: 'unauthorized' }), true
      const v: Record<string, unknown> = isObj(b.v) ? b.v : {}
      const old = typeof v.personId === 'string' ? v.personId : ''
      // The Host header is one this server answers to (server.ts), so never another computer's address.
      const hosts = [relay?.host.key(), publicBase && new URL(publicBase).host, req.headers.host?.toLowerCase()].filter((h): h is string => !!h)
      const proof = replacePerson(db, clock, g, old, typeof v.proof === 'string' ? v.proof : '', hosts)
      if (proof) peersOf()?.hub.drop(old)
      return json(req, res, proof ? 200 : 404, proof ? { proof } : { error: 'not_found' }), true
    }
    if (p === '/api/share/leave') {
      if (!only(req, res, 'POST')) return true
      req.resume()
      const done = leaveShare(db, clock, g.personId)
      if (done) peersOf()?.hub.drop(g.personId)
      return json(req, res, done ? 200 : 404, done ? { ok: true } : { error: 'not_found' }), true
    }
    if (req.method === 'POST' && GUEST_BRAIN_WRITES.has(p)) {
      const qScope = url.searchParams.get('scope')
      if (g.kind !== 'project' || !brainWriteAllowed(g.scopes) || (qScope !== null && qScope !== g.targetId)) return forbid()
      return false
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return forbid()
    if (p === '/api/state' || p === '/api/events' || p === '/api/health') return false
    let parts: string[]
    try {
      parts = p.split('/').slice(2).map(decodeURIComponent)
    } catch {
      return json(req, res, 400, { error: 'bad_path' }), true
    }
    const [kind, id, sub] = parts
    // The shared project's Segundo Cérebro: its board, notes, revisions, search, graph, attachments and proposals; never another vault.
    if (kind === 'brain' && parts.length === 2 && GUEST_BRAIN_READS.has(id ?? ''))
      return g.kind === 'project' && url.searchParams.get('scope') === g.targetId && (id !== 'proposals' || url.searchParams.get('all') !== '1') ? false : forbid()
    const conv = !id ? undefined
      : kind === 'conversations' && parts.length <= 3 && (sub === undefined || sub === 'search' || sub === 'attachments') ? id
        : kind === 'turns' && (parts.length === 2 || (sub === 'tools' && parts.length === 4))
          ? one<{ c: string }>(db, 'SELECT conversation_id c FROM turns WHERE id = ?', id)?.c ?? null
          : kind === 'attachments' && parts.length === 2 ? one<{ c: string }>(db, 'SELECT conversation_id c FROM attachments WHERE id = ?', id)?.c ?? null
            : undefined
    if (conv === undefined) return forbid()
    if (!conv || !guestSeesConv(db, g, conv)) return json(req, res, 404, { error: 'not_found' }), true
    return false
  }

  /** "Compartilhados comigo" (owner only): join from an invite, open (host reachable, session alive), lend my AIs, leave. */
  const joined = createJoined({ db: engine.db, clock, peers: () => peersOf()?.client, ...(relay && { relay }) })
  async function joinedRoutes(req: http.IncomingMessage, res: http.ServerResponse, p: string): Promise<boolean> {
    const m = /^\/api\/joined\/([^/]+)\/(open|ais|leave)$/.exec(p)
    if (p !== '/api/joined' && !m) return false
    if (p === '/api/joined' && (req.method === 'GET' || req.method === 'HEAD')) return json(req, res, 200, { joined: joined.list() }, { 'Cache-Control': 'no-store' }), true
    if (!only(req, res, 'POST')) return true
    const b = await bodyOf(req, res, 8192)
    if (!b) return true
    const v: Record<string, unknown> = isObj(b.v) ? b.v : {}
    if (!m) {
      if (typeof v.invite !== 'string') return json(req, res, 400, { error: 'bad_link' }), true
      const out = await joined.join(v.invite, v.name, v.useAIs !== false)
      return (out.ok ? json(req, res, 200, { id: out.id }) : json(req, res, 400, { error: out.error })), true
    }
    let id: string
    try {
      id = decodeURIComponent(m[1]!)
    } catch {
      return json(req, res, 400, { error: 'bad_path' }), true
    }
    if (m[2] === 'leave') return (await joined.leave(id) ? json(req, res, 200, { ok: true }) : json(req, res, 404, { error: 'not_found' })), true
    const out = m[2] === 'open' ? await joined.open(id) : await joined.setAIs(id, v.on === true)
    if (!out.ok) return json(req, res, out.error === 'not_found' ? 404 : 409, { error: out.error }), true
    return json(req, res, 200, out, { 'Cache-Control': 'no-store' }), true
  }

  /** Settings > Compartilhamento (owner only): shares, links, people, audit, held messages, and this machine's peer links. */
  async function shareRoutes(req: http.IncomingMessage, res: http.ServerResponse, p: string): Promise<boolean> {
    if (await joinedRoutes(req, res, p)) return true
    const { db } = engine
    const peers = peersOf()
    const m = /^\/api\/shares\/([^/]+)\/(scopes|revoke|invite|owner|cancel-invites|audit)$/.exec(p)
      ?? /^\/api\/shares\/(people|requests)\/([^/]+)\/(revoke|send|dismiss)$/.exec(p)
      ?? /^\/api\/peer-links\/([^/]+)\/(connect|remove)$/.exec(p)
    if (p === '/api/shares') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const base = baseOf(req)
        relay?.host.sync() // the owner looking is a fine moment to get back on the relay after it gave up retrying
        return json(req, res, 200, { shares: listShares(db, clock, online), mode: publicBase ? 'host' : 'peer', base: base ?? null,
          relay: relay?.via() === 'relay' ? relay.host.state() : 'disabled' }, { 'Cache-Control': 'no-store' }), true
      }
      if (!only(req, res, 'POST')) return true
      const b = await bodyOf(req, res)
      if (!b) return true
      const scopes = isObj(b.v) ? normalizeScopes(b.v.scopes ?? ['view']) : null
      // One project per share: a guest never sees a chat outside it (kind is optional; anything but 'project' is refused).
      if (!isObj(b.v) || (b.v.kind ?? 'project') !== 'project' || typeof b.v.targetId !== 'string' || !scopes)
        return json(req, res, 400, { error: 'bad_share' }), true
      const out = createShare(db, clock, { kind: 'project', targetId: b.v.targetId, scopes })
      if (out.ok) dropPeers(out.id, scopes), relay?.host.sync()
      return (out.ok ? json(req, res, 200, { id: out.id }) : json(req, res, 404, { error: out.error })), true
    }
    if (p === '/api/peer-links') {
      if (!peers) return json(req, res, 503, { error: 'unavailable' }), true
      if (req.method === 'GET' || req.method === 'HEAD') return json(req, res, 200, { links: peers.client.list() }, { 'Cache-Control': 'no-store' }), true
      if (!only(req, res, 'POST')) return true
      const b = await bodyOf(req, res)
      if (!b) return true
      if (!isObj(b.v) || typeof b.v.url !== 'string' || b.v.url.length > 2000) return json(req, res, 400, { error: 'bad_link' }), true
      const out = await peers.client.add(b.v.url)
      return (out.ok ? json(req, res, 200, { id: out.id }) : json(req, res, 400, { error: out.error })), true
    }
    if (!m) return false
    let a: string, b2: string, c3: string | undefined
    try {
      [a, b2, c3] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!), m[3]]
    } catch {
      return req.resume(), json(req, res, 400, { error: 'bad_path' }), true
    }
    if (p.startsWith('/api/peer-links/')) {
      if (!only(req, res, 'POST')) return true
      req.resume()
      if (!peers) return json(req, res, 503, { error: 'unavailable' }), true
      if (b2 === 'connect') return peers.client.connect(a), json(req, res, 200, { ok: true }), true
      return (peers.client.remove(a) ? json(req, res, 200, { ok: true }) : json(req, res, 404, { error: 'not_found' })), true
    }
    if (c3 === undefined && b2 === 'audit') {
      if (!only(req, res, 'GET')) return true
      return json(req, res, 200, { audit: auditOf(db, a) }, { 'Cache-Control': 'no-store' }), true
    }
    if (!only(req, res, 'POST')) return true
    const b = await bodyOf(req, res)
    if (!b) return true
    const ok = (done: boolean) => (done ? json(req, res, 200, { ok: true }) : json(req, res, 404, { error: 'not_found' }), true)
    if (c3 === undefined) {
      if (b2 === 'scopes') {
        const scopes = isObj(b.v) ? normalizeScopes(b.v.scopes) : null
        if (!scopes) return json(req, res, 400, { error: 'bad_share' }), true
        const done = setScopes(db, clock, a, scopes)
        if (done) dropPeers(a, scopes)
        return ok(done)
      }
      if (b2 === 'revoke') {
        const people = many<{ id: string }>(db, 'SELECT id FROM share_people WHERE share_id = ? AND revoked_at IS NULL', a)
        const done = revokeShare(db, clock, a)
        if (done) for (const x of people) peers?.hub.drop(x.id)
        if (done) relay?.host.sync() // the last share gone: off the relay, now or once its people had time to hear it ended
        return ok(done)
      }
      if (b2 === 'owner') return ok(setOwnerName(db, clock, a, isObj(b.v) ? b.v.name : ''))
      if (b2 === 'cancel-invites') return ok(cancelInvites(db, clock, a))
      const ttl = isObj(b.v) && isInviteTtl(b.v.ttl) ? b.v.ttl : DEFAULT_INVITE_TTL
      const viaRelay = relayOn()
      const out = createInvite(db, clock, a, ttl, isObj(b.v) ? b.v.from : undefined, viaRelay?.host.room())
      const base = baseOf(req)
      if (!out) return json(req, res, 404, { error: 'not_found' }), true
      if (!base) return json(req, res, 503, { error: 'unavailable' }), true
      if (viaRelay) await viaRelay.host.register(out.code, out.expiresAt)
      const at = (await viaRelay?.addresses()) ?? []
      const lan = at.length > 0 && viaRelay?.via() === 'lan'
      // One code, three forms: the short code people type or paste, the app link (through the relay when one is set, so it
      // works over the internet), and the web page at this host's own address for people without the app on the same network.
      return json(req, res, 200, { code: out.code, url: `${base.replace(/\/+$/, '')}/join#${out.code}`,
        app: at.length ? relayAppLink(out.code, at) : inviteAppLink(base, out.code), relay: at.length > 0, ...(lan && { lan: lanInviteLink(out.code, at) }), expiresAt: out.expiresAt },
      { 'Cache-Control': 'no-store' }), true
    }
    if (a === 'people') {
      if (c3 !== 'revoke') return json(req, res, 404, { error: 'not_found' }), true
      const done = revokePerson(db, clock, b2)
      if (done) peers?.hub.drop(b2)
      return ok(done)
    }
    if (c3 === 'dismiss') return ok(resolveRequest(db, clock, b2, 'dismissed'))
    if (c3 !== 'send') return json(req, res, 404, { error: 'not_found' }), true
    // send: the guest's own message id, so their waiting bubble turns into the sent message; their name stays on it.
    const h = pendingRequest(db, b2)
    if (!h) return json(req, res, 404, { error: 'not_found' }), true
    const r = engine.command({ id: randomUUID(), type: 'message.send', payload: { conversationId: h.conversationId, messageId: h.messageId,
      text: guestMessageText(engine.state().settings.lang, h.personName, h.text, true), ...(h.mentions.length && { mentions: h.mentions }) } },
    h.deviceId ? { kind: 'cookie', role: 'member', deviceId: h.deviceId } : undefined)
    if ('error' in r) return json(req, res, 400, r), true
    if (r.receipt.status !== 'accepted') return json(req, res, 409, { error: r.receipt.error?.code ?? 'rejected' }), true
    resolveRequest(db, clock, b2, 'sent')
    return json(req, res, 200, { ok: true }), true
  }

  async function handleWebhook(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'POST') {
      req.resume()
      return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
    }
    const m = /^\/hooks\/r\/([^/]+)$/.exec(url.pathname)
    let candidate = ''
    if (m?.[1]) {
      try {
        candidate = decodeURIComponent(m[1])
      } catch {
        candidate = ''
      }
    }
    const matched = findRoutineByWebhookToken(engine.db, candidate)
    if (!matched || !matched.webhook_token) {
      req.resume()
      res.writeHead(404, { ...HEADERS, 'Content-Length': 0 })
      res.end()
      return
    }
    const now = (engine.clock ?? Date).now()
    const cutoff = now - WEBHOOK_RATE_WINDOW_MS
    const recent = (webhookHits.get(matched.webhook_token) ?? []).filter((at) => at > cutoff)
    if (recent.length >= WEBHOOK_RATE_LIMIT) {
      webhookHits.set(matched.webhook_token, recent)
      req.resume()
      const retryAfter = Math.max(1, Math.ceil((recent[0]! + WEBHOOK_RATE_WINDOW_MS - now) / 1000))
      return json(req, res, 429, { error: 'rate_limited' }, { 'Retry-After': String(retryAfter) })
    }
    recent.push(now)
    webhookHits.set(matched.webhook_token, recent)
    let size = 0
    const chunks: Buffer[] = []
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length
      if (size <= WEBHOOK_MAX_BYTES) chunks.push(c)
    }
    if (size > WEBHOOK_MAX_BYTES) return json(req, res, 413, { error: 'too_large' })
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const runId = randomUUID()
    const cmdRes = engine.command({ id: randomUUID(), type: 'routine.run', payload: { routineId: matched.id, runId, webhookBody: rawBody } })
    if ('error' in cmdRes) {
      return json(req, res, cmdRes.error === 'closing' ? 503 : 500, { error: cmdRes.error })
    }
    if (cmdRes.receipt.status === 'rejected') {
      const code = cmdRes.receipt.error?.code ?? 'failed'
      if (code === 'not_found') {
        res.writeHead(404, { ...HEADERS, 'Content-Length': 0 })
        res.end()
        return
      }
      return json(req, res, code === 'busy' ? 409 : 400, { error: code })
    }
    if (cmdRes.receipt.result?.skipped) {
      return json(req, res, 409, { error: 'busy' })
    }
    return json(req, res, 202, { runId })
  }

  async function post(req: http.IncomingMessage, res: http.ServerResponse, caller: AuthContext): Promise<void> {
    if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) {
      req.resume()
      return json(req, res, 415, { error: 'unsupported_media_type' })
    }
    // ponytail: an oversized body is drained before the 413 (closing early makes clients see a reset, not the answer).
    let size = 0
    const chunks: Buffer[] = []
    for await (const c of req as AsyncIterable<Buffer>) if ((size += c.length) <= MAX.bodyBytes) chunks.push(c)
    if (size > MAX.bodyBytes) return json(req, res, 413, { error: 'too_large' })
    let body: unknown
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return json(req, res, 400, { error: 'bad_command' })
    }
    if (!ownerItself(caller) && isObj(body) && typeof body.type === 'string' && (OWNER_ONLY_COMMANDS.has(body.type)
      || (body.type === 'project.create' && isObj(body.payload) && body.payload.folder !== undefined))) {
      return json(req, res, 403, { error: 'owner_only' })
    }
    if (caller.kind === 'token' && caller.agent && isObj(body) && typeof body.type === 'string') {
      // A guest is not the person: their request leaves no routine behind.
      const no = body.type.startsWith('routine.') && guestOfAgent(engine.db, caller.agent.conversationId, caller.agent.agentId) !== null ? 'person_only'
        : refusedCommand(engine.db, caller.agent, body)
        // More access than it has itself: the person is asked first.
        ?? await askPassCommand({ ...engine.kit!, db: engine.db, engine, caller, now: () => (engine.clock ?? Date).now() }, body)
      if (no) return json(req, res, 403, { error: no })
    }
    if (isObj(body) && (body.type === 'project.create' || body.type === 'project.update') && isObj(body.payload) && typeof body.payload.folder === 'string') {
      const f = await projectFolder(engine.db, body.payload.folder)
      if ('error' in f) return json(req, res, 200, { receipt: { commandId: String(body.id ?? ''), type: body.type, status: 'rejected', result: null,
        error: { code: f.error, message: f.error }, seq: 0, at: (engine.clock ?? systemClock).now() }, replayed: false })
      body.payload = { ...body.payload, ...(body.type === 'project.create' ? f : { folder: f.folder }) }
    }
    const r = engine.command(body, caller)
    if ('error' in r) return json(req, res, r.error === 'command_id_reused' ? 409 : r.error === 'closing' ? 503 : 400, r)
    json(req, res, 200, r)
  }

  function events(req: http.IncomingMessage, res: http.ServerResponse, url: URL, live?: () => boolean, pick?: (e: AnyEvent) => AnyEvent | null, brainScope?: string | null): void {
    const { db } = engine
    const id = url.searchParams.get('conversation')
    const want = id ? new Set([`conv:${id}`, 'engine']) : null
    const last = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? NaN)
    const top = (db.prepare('SELECT max(seq) s FROM events').get() as { s: number | null }).s ?? 0
    let cursor = Number.isInteger(last) && last >= 0 ? last : top
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
    res.write('retry: 2000\n\n')
    if (cursor > top || top - cursor > MAX.sseBacklog) { // too far behind (or another db): the client refetches the snapshot
      res.write(`event: reset\ndata: ${JSON.stringify({ seq: top })}\n\n`)
      cursor = top
    }
    let queued = false
    const flush = () => {
      queued = false
      try {
        if (live && !live()) return void res.destroy() // removed or revoked meanwhile: not one event more
        for (let page = readEvents(db, { afterSeq: cursor, limit: PAGE }); page.length && !res.destroyed; page = readEvents(db, { afterSeq: cursor, limit: PAGE })) {
          for (const e of page) {
            cursor = e.seq
            const decoded = !want || want.has(e.stream) ? decodeEvent(e) : null
            const ev = decoded && pick ? pick(decoded) : decoded
            if (ev) res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(ev)}\n\n`)
          }
          if (res.writableLength > MAX.sseBufferBytes) return void res.destroy() // slow client: it comes back with Last-Event-ID
          if (page.length < PAGE) break
        }
      } catch {
        res.destroy() // db closed under us (shutdown); nothing durable is lost
      }
    }
    const off = onCommit(db, () => {
      if (!queued) (queued = true), setImmediate(flush)
    })
    const ping = setInterval(() => res.write(': ping\n\n'), MS.ssePing)
    streams.set(res, { conv: id, guest: pick !== undefined, brainScope: brainScope ?? null, ...(live && { live }) })
    syncVisibility()
    res.on('close', () => {
      off()
      clearInterval(ping)
      streams.delete(res)
      syncVisibility()
    })
    flush()
  }

  async function routed(req: http.IncomingMessage, res: http.ServerResponse, url: URL, caller: AuthContext, guest: Guest | null = null): Promise<boolean> {
    const method = req.method === 'HEAD' ? 'GET' : req.method
    let m: RegExpExecArray | null = null
    const r = ROUTES.find((x) => x.method === method && (m = x.path.exec(url.pathname)))
    if (!r || !m) {
      if (ROUTES.some((x) => x.path.test(url.pathname))) return json(req, res, 405, { error: 'method_not_allowed' }), true
      return false
    }
    if (!engine.kit) return json(req, res, 503, { error: 'unavailable' }), true
    const found: RegExpExecArray = m
    let g: RegExpExecArray
    try {
      g = Object.assign(found.map((x, i) => (i && x !== undefined ? decodeURIComponent(x) : x)), { index: found.index, input: found.input,
        groups: found.groups }) as RegExpExecArray
    } catch {
      return req.resume(), json(req, res, 400, { error: 'bad_path' }), true
    }
    let out: RouteOut
    try {
      const body = method === 'POST' ? await readJson(req, r.maxBody) : undefined
      let liveGuest = guest
      if (guest && method === 'POST') {
        // Re-check membership, scopes, query scope and body scope right before writing so revocation or downgrade stops at once.
        liveGuest = caller.kind === 'cookie' ? guestOf(engine.db, caller.deviceId) : null
        if (!liveGuest) return json(req, res, 401, { error: 'unauthorized' }), true
        const qScope = url.searchParams.get('scope')
        if (liveGuest.kind !== 'project' || !brainWriteAllowed(liveGuest.scopes)
          || (qScope !== null && qScope !== liveGuest.targetId)
          || !isObj(body) || body.scope !== liveGuest.targetId) {
          return json(req, res, 403, { error: 'guest_forbidden' }), true
        }
      }
      // The address again, not only the body: who the AI is answering may have been taken out while the body arrived.
      const no = method === 'POST' && caller.kind === 'token' && caller.agent
        ? refusedRoute(engine.db, caller.agent, method, url) ?? refusedBody(engine.db, caller.agent, url.pathname, engine.kit.dirs.data, body) : null
      if (no) return json(req, res, 403, { error: no }), true
      // What a route queues for an agent is that agent's, exactly as through /api/commands.
      const mine: ApiEngine = caller.kind === 'token' && caller.agent ? Object.create(engine, { command: { value: (cmd: unknown) => engine.command(cmd, caller) } }) : engine
      out = await r.run({ ...engine.kit, db: engine.db, engine: mine, caller, ...(liveGuest && { guest: liveGuest }), now: () => (engine.clock ?? Date).now() }, req, url, g, body)
    } catch (e) {
      if (!(e instanceof HttpError)) throw e
      out = { status: e.status, body: { error: e.code } }
    }
    const etag = out.headers?.ETag
    if (out.status === 200 && etag && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...HEADERS, ...out.headers })
      return res.end(), true
    }
    if (out.raw !== undefined) {
      res.writeHead(out.status, { ...HEADERS, 'Content-Length': out.raw.length, ...out.headers })
      res.end(req.method === 'HEAD' ? undefined : out.raw)
      return true
    }
    json(req, res, out.status, out.body ?? null, out.headers)
    return true
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, auth?: AuthContext): Promise<void> {
    try {
      // Public routine webhook trigger: exempt from app token and CSRF; authenticated by constant-time token match.
      if (url.pathname.startsWith('/hooks/r/')) return await handleWebhook(req, res, url)
      // Browser OAuth redirect arrives cross-site without API token; verified by Host guard + cryptographic state.
      if (url.pathname === '/oauth/callback') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' })
        }
        if (!engine.kit?.oauth) return json(req, res, 503, { error: 'unavailable' })
        const out = await engine.kit.oauth.handleCallback(url)
        res.writeHead(out.status, {
          ...HEADERS,
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(out.html),
        })
        res.end(req.method === 'HEAD' ? undefined : out.html)
        return
      }
      // The Host guard already ran; a browser page from elsewhere still sends its own Origin / Sec-Fetch-Site.
      const host = String(req.headers.host ?? '').toLowerCase()
      const origin = req.headers.origin
      const site = req.headers['sec-fetch-site']
      const proto = isHttpsReq(req) ? 'https' : 'http'
      const badOrigin =
        origin !== undefined &&
        origin.toLowerCase() !== `${proto}://${host}` &&
        !(publicOrigin !== undefined && origin.toLowerCase() === publicOrigin && host === publicHost)
      if (badOrigin || (site !== undefined && site !== 'same-origin' && site !== 'none')) {
        req.resume()
        return json(req, res, 403, { error: 'forbidden_origin' })
      }
      const p = url.pathname
      if (p === '/api/pair/redeem') return await handlePairRedeem(req, res)
      if (p === '/api/share/join') return await handleShareJoin(req, res)
      if (p.startsWith('/api/peer/')) return await handlePeer(req, res, p)
      const caller: AuthContext = auth ?? { kind: 'token', role: 'owner', deviceId: null }
      // A share guest is shut in their project; any other non-owner session (someone who left, an old whole-app member) is
      // shut out: deny by default, nobody but the owner reaches the app outside a shared project.
      const guest = caller.kind === 'cookie' ? guestOf(engine.db, caller.deviceId) : null
      if (!guest && caller.kind === 'cookie' && (caller.role !== 'owner' || wasGuestDevice(engine.db, caller.deviceId))) {
        req.resume()
        return json(req, res, 401, { error: 'unauthorized' })
      }
      if (guest && await guestGate(req, res, url, caller, guest)) return
      if (!ownerItself(caller) && isOwnerOnlyRoute(req.method ?? 'GET', p)) {
        req.resume()
        return json(req, res, 403, { error: 'owner_only' })
      }
      const no = caller.kind === 'token' && caller.agent ? refusedRoute(engine.db, caller.agent, req.method ?? 'GET', url) : null
      if (no) return req.resume(), json(req, res, 403, { error: no })
      if (await shareRoutes(req, res, p)) return
      if (p === '/api/devices') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          req.resume()
          return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' })
        }
        return json(req, res, 200, { devices: listDevices(engine.db, caller.deviceId) }, { 'Cache-Control': 'no-store' })
      }
      if (p === '/api/devices/revoke') {
        if (req.method !== 'POST') {
          req.resume()
          return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
        }
        let body: unknown
        try {
          body = await readJson(req, 4096)
        } catch (e) {
          if (e instanceof HttpError) return json(req, res, e.status, { error: e.code })
          throw e
        }
        const id = isObj(body) && typeof body.id === 'string' ? body.id.trim() : ''
        if (!id) return json(req, res, 400, { error: 'bad_id' })
        if (!revokeDevice(engine.db, id, (engine.clock ?? Date).now())) return json(req, res, 404, { error: 'not_found' })
        return json(req, res, 200, { ok: true })
      }
      if (p === '/api/devices/pairing') {
        if (req.method !== 'POST') {
          req.resume()
          return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
        }
        let body: unknown
        try {
          body = await readJson(req, 4096)
        } catch (e) {
          if (e instanceof HttpError) return json(req, res, e.status, { error: e.code })
          throw e
        }
        // Only the owner's own devices pair here; people are invited to one project (Compartilhamento).
        const rawRole = isObj(body) ? body.role : undefined
        if (rawRole !== undefined && rawRole !== 'owner') return json(req, res, 400, { error: isDeviceRole(rawRole) ? 'per_project' : 'bad_role' })
        const { code, expiresAt } = createPairingCode(engine.db, 'owner', (engine.clock ?? Date).now())
        const base = publicBase ?? (req.headers.host ? `${proto}://${req.headers.host}` : engine.kit?.baseUrl?.())
        if (!base) return json(req, res, 503, { error: 'unavailable' })
        return json(req, res, 200, { url: formatPairingUrl(base, code), expiresAt }, { 'Cache-Control': 'no-store' })
      }
      if (p === '/api/visibility') {
        if (req.method !== 'POST') {
          req.resume()
          return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
        }
        let body: unknown
        try {
          body = await readJson(req, 1024)
        } catch (e) {
          if (e instanceof HttpError) return json(req, res, e.status, { error: e.code })
          throw e
        }
        if (isObj(body) && typeof body.visible === 'boolean') {
          reportedVisible = body.visible
          syncVisibility()
        }
        return json(req, res, 200, { ok: true })
      }
      if (p === '/api/mcp' && engine.kit?.tools) return await engine.kit.tools(req, res, caller.kind === 'token' ? caller.agent : undefined)
      // The owner's personal memory: an AI neither reads nor changes it where a guest would see it, nor adds to it on a guest's request.
      if (caller.kind === 'token' && caller.agent && p.startsWith('/api/memory')) {
        const { conversationId, agentId } = caller.agent
        const adding = p === '/api/memory' && req.method === 'POST'
        if (guestOfAgent(engine.db, conversationId, agentId) !== null || (!adding && sharedSince(engine.db, getConv(engine.db, conversationId)?.project_id) !== null))
          return req.resume(), json(req, res, 403, { error: 'personal memory stays private: other people are in this project' })
      }
      if (await routed(req, res, url, caller, guest)) return
      // Uploads are neither JSON nor GET: matched before both rules below.
      if (p === '/api/attachments' && req.method === 'POST') return await upload(engine.db, engine.clock ?? Date, req, res, url)
      if (p === '/api/commands') return req.method === 'POST' ? await post(req, res, caller) : json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
      if (p === '/api/warm' && req.method === 'POST') { // a person typing: their message's AI opens ahead, nothing is written
        const b = await readJson(req, MAX.bodyBytes)
        const cs = isObj(b) && Array.isArray(b.commands) ? b.commands : []
        if (caller.kind === 'token' && caller.agent) return json(req, res, 403, { error: 'person_only' })
        if (!cs.length || !cs.every((c) => isObj(c) && WARM_COMMANDS.has(String(c.type)))) return json(req, res, 400, { error: 'bad_command' })
        engine.warm?.(cs, caller)
        return json(req, res, 200, { ok: true })
      }
      // In-app sign-in: start the CLI's own login, paste a code it asks for, or cancel. Never a credential through here.
      if (p === '/api/signin' && req.method === 'POST' && engine.signIn) {
        const b = (await readJson(req).catch(() => null)) as { provider?: unknown; accountId?: unknown; code?: unknown; cancel?: unknown } | null
        const provider = PROVIDERS.find((x) => x === b?.provider)
        const accountId = typeof b?.accountId === 'string' ? b.accountId : null
        if (!provider) return json(req, res, 400, { error: 'bad_provider' })
        if (b?.cancel === true) return engine.signInCancel!(provider, accountId), json(req, res, 200, { ok: true })
        if (typeof b?.code === 'string') return json(req, res, 200, { ok: engine.signInCode!(provider, accountId, b.code.slice(0, 2000)) })
        return json(req, res, 200, await engine.signIn(provider, accountId))
      }
      // Installs a missing CLI. It runs a program on this machine, so only from this machine: not a paired device, not a published address.
      if (p === '/api/providers/install' && req.method === 'POST' && engine.install) {
        const here = caller.kind === 'token' && !publicBase && !req.headers['x-forwarded-for'] && /^(::ffff:)?127\.|^::1$/.test(req.socket.remoteAddress ?? '')
        if (!here) return req.resume(), json(req, res, 403, { error: 'not_here' })
        const b = (await readJson(req).catch(() => null)) as { provider?: unknown; cancel?: unknown } | null
        if (!installable(b?.provider)) return json(req, res, 400, { error: 'bad_provider' })
        if (b.cancel === true) return engine.installCancel!(b.provider), json(req, res, 200, { ok: true })
        return json(req, res, 200, engine.install(b.provider))
      }
      // In-app sign-out: signs out a provider's default login or an extra account in its own config folder.
      if (p === '/api/signout' && req.method === 'POST' && engine.signOut) {
        const b = (await readJson(req).catch(() => null)) as { provider?: unknown; accountId?: unknown } | null
        const provider = PROVIDERS.find((x) => x === b?.provider)
        const accountId = typeof b?.accountId === 'string' ? b.accountId : null
        if (!provider) return json(req, res, 400, { error: 'bad_provider' })
        return json(req, res, 200, await engine.signOut(provider, accountId))
      }
      // Re-checks installed provider CLIs, versions, sign-in status, plan usage, and (if enabled) CLI updates. usage: only the plan usage.
      if (p === '/api/providers/refresh' && req.method === 'POST') {
        const b = (await readJson(req).catch(() => null)) as { usage?: unknown } | null
        if (b?.usage === true) return await engine.refreshUsage?.(), json(req, res, 200, { ok: true })
        await engine.refreshProviders?.()
        await engine.kit?.updates?.check().catch(() => {})
        return json(req, res, 200, { ok: true })
      }
      // An API connection's key: in only, never read back.
      if (p === '/api/keys' && req.method === 'POST' && engine.setKey) {
        const b = (await readJson(req).catch(() => null)) as { agentId?: unknown; key?: unknown } | null
        if (typeof b?.agentId !== 'string' || !engine.state().agents.some((a) => a.id === b.agentId && a.provider === 'openai')) return json(req, res, 400, { error: 'bad_agent' })
        engine.setKey(b.agentId, typeof b.key === 'string' && b.key.trim() ? b.key.trim().slice(0, 1000) : null)
        return json(req, res, 200, { ok: true })
      }
      const checkTestMatch = /^\/api\/routines\/([^/]+)\/check-test$/.exec(p)
      if (checkTestMatch && req.method === 'POST') {
        req.resume()
        const result = await engine.checkTest?.(checkTestMatch[1]!)
        return result ? json(req, res, 200, result) : json(req, res, 404, { error: 'not_found' })
      }
      // Routine webhook test: sends a 'test' notice to the saved destination, never returns the URL.
      const notifyTestMatch = /^\/api\/routines\/([^/]+)\/notify-test$/.exec(p)
      if (notifyTestMatch) {
        if (req.method !== 'POST') return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
        req.resume()
        let id: string
        try {
          id = decodeURIComponent(notifyTestMatch[1]!)
        } catch {
          return json(req, res, 400, { error: 'bad_path' })
        }
        if (engine.notifyTest) {
          const result = await engine.notifyTest(id)
          return result ? json(req, res, 200, result) : json(req, res, 404, { error: 'not_found' })
        }
        const r = one<Routine>(engine.db, 'SELECT * FROM routines WHERE id = ?', id)
        if (!r) return json(req, res, 404, { error: 'not_found' })
        const dest = parseStoredNotify(r.notify)
        if (!dest) return json(req, res, 200, { ok: false, detail: say('say.dest.saveFirst') })
        const now = (engine.clock ?? Date).now()
        return json(req, res, 200, await deliverNotice(dest, {
          routineId: r.id, routine: r.name, outcome: 'test',
          finishedAt: new Date(now).toISOString(), threadId: null, runId: null,
        }))
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' })
      // A request the relay carried says so (engine/relay.ts sets it on the loopback replay; from anyone else it only changes a label).
      if (p === '/api/state' && caller.kind === 'token' && caller.agent) return json(req, res, 200, agentState(engine.state(), caller.agent))
      if (p === '/api/state') return json(req, res, 200, guest ? guestState(engine.db, { ...engine.state(), sharing: sharing() }, guest,
        req.headers['x-openwizard-via'] === 'relay' ? 'relay' : 'direct')
        : { ...engine.state(), sharing: sharing(), caller: { role: caller.role, deviceId: caller.deviceId },
          ...(caller.role === 'owner' && { joined: joined.list() }) })
      if (p === '/api/events') {
        const seen = new Map<string, boolean>()
        const device = caller.deviceId
        const live = guest ? () => guestOf(engine.db, device) !== null
          : device ? () => !!one(engine.db, 'SELECT 1 FROM devices WHERE id = ? AND revoked_at IS NULL', device) : undefined
        return events(req, res, url, live, guest ? (e) => guestEvent(engine.db, guest, seen, e) : undefined, guest?.kind === 'project' ? guest.targetId : null)
      }
      if (p === '/api/usage') {
        const days = int(url.searchParams.get('days'), 1, 366, 30)
        const tzOffsetMin = int(url.searchParams.get('tzOffsetMin'), -840, 840, 0)
        if (days == null || tzOffsetMin == null) return json(req, res, 400, { error: 'bad_query' })
        return json(req, res, 200, engine.usage({ days, tzOffsetMin, hourly: url.searchParams.get('hourly') === '1' }))
      }
      if (p === '/api/search/messages') {
        const q = url.searchParams.get('q') ?? ''
        if (!q.trim() || q.length > MAX.searchQuery) return json(req, res, 400, { error: 'bad_query' })
        const hits = await searchMessages(engine.db, q, 20, () => res.destroyed)
        if (res.destroyed) return
        return json(req, res, 200, { hits: hits.map(({ chatId, chatTitle, n, snippet, find }) => ({ chatId, chatTitle, n, snippet, find })) }, { 'Cache-Control': 'no-store' })
      }
      let parts: string[]
      try {
        parts = p.split('/').slice(2).map(decodeURIComponent) // e.g. ['conversations', id, 'search']
      } catch {
        return json(req, res, 400, { error: 'bad_path' })
      }
      const [kind, id, sub, subId] = parts
      const { db } = engine
      if (kind === 'routines' && id && sub === 'webhook' && parts.length === 3) {
        const r = one<Routine>(db, 'SELECT * FROM routines WHERE id = ?', id)
        if (!r) return json(req, res, 404, { error: 'not_found' })
        if (!r.webhook_token) return json(req, res, 200, { url: null }, { 'Cache-Control': 'no-store' })
        const base = (engine.kit?.baseUrl?.() ?? (req.headers.host ? `http://${req.headers.host}` : null))?.replace(/\/+$/, '')
        if (!base) return json(req, res, 503, { error: 'unavailable' })
        return json(req, res, 200, { url: `${base}/hooks/r/${r.webhook_token}` }, { 'Cache-Control': 'no-store' })
      }
      if (kind === 'conversations' && id && parts.length <= 3) {
        if (sub === undefined) {
          const before = int(url.searchParams.get('before'), 1, Number.MAX_SAFE_INTEGER)
          if (before === null) return json(req, res, 400, { error: 'bad_query' })
          const snap = engine.snapshot(id, before)
          return snap ? json(req, res, 200, guest ? guestSnapshot(snap) : snap) : json(req, res, 404, { error: 'not_found' })
        }
        if (!getConv(db, id)) return json(req, res, 404, { error: 'not_found' })
        if (sub === 'attachments') return json(req, res, 200, sentAttachments(db, id))
        if (sub === 'search') {
          const q = url.searchParams.get('q') ?? ''
          const lang = url.searchParams.get('lang') ?? 'pt-BR'
          if (!q.trim() || q.length > MAX.searchQuery || !isLang(lang)) return json(req, res, 400, { error: 'bad_query' })
          return json(req, res, 200, search(db, id, q, lang))
        }
      }
      if (kind === 'attachments' && id && parts.length === 2) return download(db, req, res, id)
      if (kind === 'turns' && id && (parts.length === 2 || (sub === 'tools' && subId && parts.length === 4))) {
        const turn = getTurn(db, id)
        if (!turn) return json(req, res, 404, { error: 'not_found' })
        // A guest reads the same rows without a path of this machine (shareApi.ts guestPaths).
        const out = <T>(v: T): T => (guest ? guestPaths(db, turn.conversation_id, v) : v)
        if (!subId) return json(req, res, 200, out({ tools: toolRows(db, [id]),
          attention: many<Attention>(db, 'SELECT * FROM attention WHERE turn_id = ? ORDER BY created_at', id).map(attentionView).map((a) => (guest ? plainAsk(a) : a)) }))
        const c = one<ToolCall>(db, 'SELECT * FROM tool_calls WHERE turn_id = ? AND id = ?', id, subId)
        return c ? json(req, res, 200, out({ input: c.input, output: c.output, outputCut: c.output_cut === 1, exitCode: c.exit_code } satisfies ToolDetail))
          : json(req, res, 404, { error: 'not_found' })
      }
      json(req, res, 404, { error: 'not_found' })
    } catch {
      // Outermost frame of the request (an engine Crash included): nothing runs after it, so answer and stop here.
      if (!res.headersSent) json(req, res, 500, { error: 'internal' })
      else res.destroy()
    }
  }

  return {
    handle,
    authenticateCookie(cookieHeader: string | undefined) {
      return authenticateCookie(engine.db, cookieHeader, (engine.clock ?? Date).now())
    },
    close() {
      offWorkspace?.()
      offBrowser?.()
      offBrain()
      closeMemory()
      closeVaults()
      for (const res of streams.keys()) res.end()
    },
  }
}
