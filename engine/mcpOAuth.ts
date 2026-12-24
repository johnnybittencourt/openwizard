// MCP OAuth 2.1 authorization client: discovery (RFC 9728 + RFC 8414 / OIDC),
// dynamic client registration (RFC 7591), PKCE S256 + RFC 8707 resource, token refresh,
// and best-effort RFC 7009 revocation. Uses Node's global fetch and node:crypto only.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { BRAND } from '../shared/brand.js'
import { isLocalLoopbackHost, isPublicHost } from '../shared/routineNotify.js'
import { verifyPublicAddress } from './notify.js'
import { say, sayLang } from './say.js'
import { knownSecrets, redact } from './redact.js'
import { isObj } from './rows.js'

const MAX_RESPONSE_BYTES = 1_048_576 // 1 MiB
const REQUEST_TIMEOUT_MS = 20_000
const REVOKE_TIMEOUT_MS = 5_000
const FLOW_TTL_MS = 10 * 60_000
const FLOW_RETENTION_MS = 30 * 60_000
const REFRESH_MARGIN_MS = 60_000
const MAX_TIMEOUT_MS = 2_147_483_647
const MCP_PROTOCOL_VERSION = '2025-06-18'
const OAUTH_CLIENTS_FILE = 'connector-oauth-clients.json'
const WIN = process.platform === 'win32'

export interface OAuthTokens {
  access: string
  refresh?: string
  expiresAt?: number
  tokenEndpoint: string
  revocationEndpoint?: string
  authorizationServer: string
  clientId: string
  resource: string
  scope?: string
}

export interface OAuthStore {
  getConnectorUrl(id: string): string | null
  readTokens(id: string): OAuthTokens | null
  writeTokens(id: string, tokens: OAuthTokens): void
  clearTokens(id: string, markNeedsSignIn: boolean): OAuthTokens | null
  listTokenEntries(): Array<{ id: string; tokens: OAuthTokens }>
}

export interface OAuthSecurityOpts {
  /** Tests only: allow http:// and loopback hosts for OAuth endpoints. */
  allowInsecureLoopback?: boolean
}

export type SignInPhase = 'waiting' | 'done' | 'failed' | 'expired'

export interface SignInFlowStatus {
  phase: SignInPhase
  error?: string
}

export interface RefreshResult {
  ok: boolean
  refreshed: boolean
  needsSignIn: boolean
  error?: string
}

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code)
  }
}

export interface OAuthDiscovery {
  authorizationServer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
  revocationEndpoint?: string
  scope?: string
  refresh?: boolean
}

interface StoredClient {
  clientId: string
  redirectUri: string
  registeredAt: number
  scope?: string
}

interface PendingFlow {
  flowId: string
  connectorId: string
  state: string
  codeVerifier: string
  redirectUri: string
  resource: string
  authorizationServer: string
  tokenEndpoint: string
  revocationEndpoint?: string
  clientId: string
  scope?: string
  createdAt: number
  expiresAt: number
  phase: SignInPhase
  error?: string
}

/** `handsTo`: where the permission goes, whatever page the login ends up on (that page can redirect to another service's).
 *  `otherHosts`: the login page and the place its answer is sent to are different sites; the person confirms before going on. */
export type SignInStart = { flowId: string; url: string; handsTo: string; otherHosts?: { login: string; token: string } }

export interface OAuthManager {
  start(): void
  close(): void
  schedule(connectorId: string): void
  cancelTimer(connectorId: string): void
  startSignIn(connectorId: string, redirectUri?: string): Promise<SignInStart>
  getFlowStatus(flowId: string): SignInFlowStatus | null
  cancelFlow(flowId: string): boolean
  handleCallback(url: URL): Promise<{ status: number; html: string }>
  refreshIfNeeded(connectorId: string, opts?: { force?: boolean }): Promise<RefreshResult>
  revokeTokens(tokens: OAuthTokens): Promise<void>
  revokeAndClear(connectorId: string, markNeedsSignIn: boolean): Promise<void>
}

export interface CreateOAuthManagerOpts {
  dataDir: string
  store: OAuthStore
  now?: () => number
  getBaseUrl?: () => string | null
  security?: OAuthSecurityOpts
}

// --- file helpers for registered clients (0o600) ------------------------------------------------

const clientsFile = (dataDir: string): string => path.join(dataDir, OAUTH_CLIENTS_FILE)

function writeAtomic(file: string, content: string, mode: number): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode })
    if (!WIN) fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, file)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch { /* best effort */ }
    throw e
  }
}

function readClients(dataDir: string): Record<string, StoredClient> {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(clientsFile(dataDir), 'utf8'))
    if (!isObj(raw)) return {}
    const out: Record<string, StoredClient> = {}
    for (const [asUrl, entry] of Object.entries(raw)) {
      if (
        isObj(entry) &&
        typeof entry.clientId === 'string' &&
        entry.clientId.length > 0 &&
        typeof entry.redirectUri === 'string' &&
        entry.redirectUri.length > 0
      ) {
        out[asUrl] = {
          clientId: entry.clientId,
          redirectUri: entry.redirectUri,
          registeredAt: typeof entry.registeredAt === 'number' ? entry.registeredAt : 0,
          ...(typeof entry.scope === 'string' && entry.scope.trim() ? { scope: entry.scope.trim() } : {}),
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

function writeClients(dataDir: string, clients: Record<string, StoredClient>): void {
  writeAtomic(clientsFile(dataDir), JSON.stringify(clients), 0o600)
}

function deleteStoredClient(dataDir: string, authorizationServer: string): void {
  const clients = readClients(dataDir)
  if (!(authorizationServer in clients)) return
  delete clients[authorizationServer]
  writeClients(dataDir, clients)
}

function registerSecret(value: string | undefined): void {
  if (value && value.length >= 6) knownSecrets.add(value)
}

// --- security & bounded HTTP helpers ------------------------------------------------------------

export async function assertSafeOAuthUrl(
  rawUrl: string,
  mcpIsPublic: boolean,
  security: OAuthSecurityOpts = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new OAuthError('bad_url', say('say.signin.badAddress'))
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new OAuthError('unsafe_url', say('say.dest.login'))
  }
  const allowLoopback = security.allowInsecureLoopback === true && isLocalLoopbackHost(parsed.hostname)
  if (allowLoopback) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new OAuthError('bad_url', say('say.signin.badProtocol'))
    }
    return parsed
  }
  if (parsed.protocol !== 'https:') {
    throw new OAuthError('unsafe_url', say('say.signin.https'))
  }
  if (mcpIsPublic) {
    const problem = await verifyPublicAddress(parsed, timeoutMs)
    if (problem !== null) throw new OAuthError('unsafe_url', problem)
  }
  return parsed
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {})
    throw new OAuthError('response_too_large', say('say.signin.tooLarge'))
  }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new OAuthError('response_too_large', say('say.signin.tooLarge'))
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function fetchBounded(
  url: URL,
  init: RequestInit,
  opts: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<{ status: number; headers: Headers; text: string }> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS
  const maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(new OAuthError('timeout', say('say.signin.late'))), timeoutMs)
  timer.unref()
  try {
    const res = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: ctl.signal,
    })
    const text = await readBoundedText(res, maxBytes)
    return { status: res.status, headers: res.headers, text }
  } catch (e) {
    if (e instanceof OAuthError) throw e
    if (ctl.signal.aborted) throw new OAuthError('timeout', say('say.signin.late'))
    throw new OAuthError('network_error', say('say.signin.unreachable'))
  } finally {
    clearTimeout(timer)
  }
}

function parseJsonSafe(text: string): unknown {
  if (!text.trim()) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// --- RFC 9728 + RFC 8414 / OIDC discovery -------------------------------------------------------

export function parseWwwAuthenticate(header: string | null): { resourceMetadata?: string; scope?: string } {
  if (!header) return {}
  if (!/\bBearer\b/i.test(header)) return {}
  const rm = /\bresource_metadata=(?:"([^"]+)"|([^\s,;]+))/i.exec(header)
  const sc = /\bscope=(?:"([^"]+)"|([^\s,;]+))/i.exec(header)
  const resourceMetadata = (rm?.[1] ?? rm?.[2])?.trim()
  const scope = (sc?.[1] ?? sc?.[2])?.trim()
  return {
    ...(resourceMetadata ? { resourceMetadata } : {}),
    ...(scope ? { scope } : {}),
  }
}

function uniqueStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function extractScopes(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined
  const scopes = raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
  return scopes.length ? uniqueStrings(scopes).join(' ') : undefined
}

export async function discoverOAuth(
  mcpUrlRaw: string,
  security: OAuthSecurityOpts = {},
): Promise<OAuthDiscovery> {
  let initialParsed: URL
  try {
    initialParsed = new URL(mcpUrlRaw)
  } catch {
    throw new OAuthError('bad_url', say('say.signin.badConnector'))
  }
  const mcpIsPublic = isPublicHost(initialParsed.hostname)
  const mcpUrl = await assertSafeOAuthUrl(mcpUrlRaw, mcpIsPublic, security)

  // Step 1: Probe MCP URL without a token to read WWW-Authenticate Bearer resource_metadata.
  let wwwAuth: { resourceMetadata?: string; scope?: string } = {}
  try {
    const probe = await fetchBounded(mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: BRAND.name, version: pkg.version },
        },
      }),
    })
    wwwAuth = parseWwwAuthenticate(probe.headers.get('www-authenticate'))
  } catch (e) {
    if (e instanceof OAuthError && (e.code === 'unsafe_url' || e.code === 'bad_url')) throw e
    // Fall back to well-known protected resource metadata on transient probe mismatch.
  }

  // Step 2: Protected Resource Metadata (RFC 9728): WWW-Authenticate URL first, then path + root well-known.
  let wwwAuthUrl: string | undefined
  if (wwwAuth.resourceMetadata) {
    try {
      wwwAuthUrl = new URL(wwwAuth.resourceMetadata, mcpUrl).toString()
    } catch {
      wwwAuthUrl = undefined
    }
  }
  const mcpPath = mcpUrl.pathname.replace(/\/+$/, '')
  const prmCandidates = uniqueStrings([
    ...(wwwAuthUrl ? [wwwAuthUrl] : []),
    ...(mcpPath ? [`${mcpUrl.origin}/.well-known/oauth-protected-resource${mcpPath}`] : []),
    `${mcpUrl.origin}/.well-known/oauth-protected-resource`,
  ])

  let authorizationServer: string | undefined
  let prmScopes: string | undefined
  for (const candidate of prmCandidates) {
    const safeUrl = await assertSafeOAuthUrl(candidate, mcpIsPublic, security)
    let res: { status: number; headers: Headers; text: string }
    try {
      res = await fetchBounded(safeUrl, { method: 'GET', headers: { accept: 'application/json' } })
    } catch (e) {
      if (e instanceof OAuthError && (e.code === 'unsafe_url' || e.code === 'bad_url')) throw e
      continue
    }
    if (res.status < 200 || res.status >= 300) continue
    const data = parseJsonSafe(res.text)
    if (!isObj(data) || !Array.isArray(data.authorization_servers)) continue
    const first = data.authorization_servers.find((x): x is string => typeof x === 'string' && x.trim().length > 0)
    if (!first) continue
    authorizationServer = first.trim()
    prmScopes = extractScopes(data.scopes_supported)
    break
  }

  if (!authorizationServer) {
    throw new OAuthError('discovery_failed', say('say.signin.nowhere'))
  }

  // Step 3: Authorization Server Metadata (RFC 8414, falling back to OpenID Configuration).
  const asUrl = await assertSafeOAuthUrl(authorizationServer, mcpIsPublic, security)
  const asPath = asUrl.pathname.replace(/\/+$/, '')
  const asCandidates = uniqueStrings(
    asPath
      ? [
          `${asUrl.origin}/.well-known/oauth-authorization-server${asPath}`,
          `${asUrl.origin}/.well-known/openid-configuration${asPath}`,
          `${asUrl.origin}${asPath}/.well-known/openid-configuration`,
          `${asUrl.origin}/.well-known/oauth-authorization-server`,
          `${asUrl.origin}/.well-known/openid-configuration`,
        ]
      : [
          `${asUrl.origin}/.well-known/oauth-authorization-server`,
          `${asUrl.origin}/.well-known/openid-configuration`,
        ],
  )

  let asMeta: Record<string, unknown> | undefined
  for (const candidate of asCandidates) {
    const safeUrl = await assertSafeOAuthUrl(candidate, mcpIsPublic, security)
    let res: { status: number; headers: Headers; text: string }
    try {
      res = await fetchBounded(safeUrl, { method: 'GET', headers: { accept: 'application/json' } })
    } catch (e) {
      if (e instanceof OAuthError && (e.code === 'unsafe_url' || e.code === 'bad_url')) throw e
      continue
    }
    if (res.status < 200 || res.status >= 300) continue
    const data = parseJsonSafe(res.text)
    if (
      isObj(data) &&
      typeof data.authorization_endpoint === 'string' &&
      data.authorization_endpoint.trim().length > 0 &&
      typeof data.token_endpoint === 'string' &&
      data.token_endpoint.trim().length > 0
    ) {
      asMeta = data
      break
    }
  }

  if (!asMeta) {
    throw new OAuthError('as_metadata_failed', say('say.signin.noDetails'))
  }

  const authorizationEndpoint = (
    await assertSafeOAuthUrl(String(asMeta.authorization_endpoint).trim(), mcpIsPublic, security)
  ).toString()
  const tokenEndpoint = (
    await assertSafeOAuthUrl(String(asMeta.token_endpoint).trim(), mcpIsPublic, security)
  ).toString()
  const registrationEndpoint =
    typeof asMeta.registration_endpoint === 'string' && asMeta.registration_endpoint.trim()
      ? (await assertSafeOAuthUrl(asMeta.registration_endpoint.trim(), mcpIsPublic, security)).toString()
      : undefined
  const revocationEndpoint =
    typeof asMeta.revocation_endpoint === 'string' && asMeta.revocation_endpoint.trim()
      ? (await assertSafeOAuthUrl(asMeta.revocation_endpoint.trim(), mcpIsPublic, security)).toString()
      : undefined

  const scope = wwwAuth.scope ?? prmScopes ?? extractScopes(asMeta.scopes_supported)
  const refresh = !(Array.isArray(asMeta.grant_types_supported) && !asMeta.grant_types_supported.includes('refresh_token'))

  return {
    authorizationServer: asUrl.toString().replace(/\/+$/, ''),
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    ...(scope ? { scope } : {}),
    refresh,
  }
}

// --- RFC 7591 dynamic client registration -------------------------------------------------------

async function ensureClientId(
  dataDir: string,
  discovery: OAuthDiscovery,
  redirectUri: string,
  mcpIsPublic: boolean,
  now: () => number,
  security: OAuthSecurityOpts,
): Promise<string> {
  const clients = readClients(dataDir)
  const existing = clients[discovery.authorizationServer]
  const needScopes = discovery.scope ? discovery.scope.split(/\s+/).filter(Boolean) : []
  const haveScopes = existing?.scope ? existing.scope.split(/\s+/).filter(Boolean) : []
  const scopeCovered = !needScopes.length || needScopes.every((w) => haveScopes.includes(w))
  if (existing && existing.redirectUri === redirectUri && scopeCovered) {
    return existing.clientId
  }
  const mergedScope = [...new Set([...haveScopes, ...needScopes])].join(' ') || undefined
  if (!discovery.registrationEndpoint) {
    throw new OAuthError('no_registration_endpoint', say('say.signin.noNewApps'))
  }
  const regUrl = await assertSafeOAuthUrl(discovery.registrationEndpoint, mcpIsPublic, security)
  const res = await fetchBounded(regUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      client_name: BRAND.name,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', ...(discovery.refresh !== false ? ['refresh_token'] : [])],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(mergedScope ? { scope: mergedScope } : {}),
    }),
  })
  if (res.status < 200 || res.status >= 300) {
    throw new OAuthError('registration_failed', say('say.signin.refused', { status: res.status }))
  }
  const data = parseJsonSafe(res.text)
  if (!isObj(data) || typeof data.client_id !== 'string' || !data.client_id.trim()) {
    throw new OAuthError('registration_failed', say('say.signin.noId'))
  }
  const clientId = data.client_id.trim()
  clients[discovery.authorizationServer] = {
    clientId,
    redirectUri,
    registeredAt: now(),
    ...(mergedScope ? { scope: mergedScope } : {}),
  }
  writeClients(dataDir, clients)
  return clientId
}

// --- PKCE & callback page -----------------------------------------------------------------------

function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

const escHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function callbackHtml(ok: boolean, message: string): string {
  const title = `${BRAND.name} — ${say(ok ? 'say.signin.connected' : 'say.signin.title')}`
  const badge = ok ? '✓' : '!'
  return `<!doctype html><html lang="${sayLang()}"><meta charset="utf-8"><title>${escHtml(title)}</title><style>
:root{color-scheme:light dark;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
body{margin:0;min-height:100vh;display:grid;place-content:center;padding:24px;box-sizing:border-box;background:#f5f5f6;color:#141414}
main{max-width:380px;padding:28px 32px;border-radius:16px;background:#fff;border:1px solid rgba(0,0,0,.08);text-align:center}
.mark{width:40px;height:40px;margin:0 auto 14px;border-radius:999px;display:grid;place-content:center;font-size:18px;font-weight:700;background:${ok ? 'rgba(49,207,118,.16)' : 'rgba(255,148,18,.16)'};color:${ok ? '#1f7a45' : '#a35200'}}
h1{margin:0 0 8px;font-size:17px;font-weight:600}
p{margin:0;color:#69696e;font-size:13px}
@media (prefers-color-scheme:dark){body{background:#141414;color:#fff}main{background:#212121;border-color:rgba(255,255,255,.08)}p{color:#9a9a9a}.mark{color:${ok ? '#31cf76' : '#ff9412'}}}
</style><main><div class="mark" aria-hidden="true">${badge}</div><h1>${escHtml(message)}</h1><p>${escHtml(BRAND.name)}</p></main></html>`
}

// --- OAuth manager ------------------------------------------------------------------------------

export function createOAuthManager(opts: CreateOAuthManagerOpts): OAuthManager {
  const { dataDir, store } = opts
  const now = opts.now ?? (() => Date.now())
  const security: OAuthSecurityOpts = opts.security ?? {}
  const flows = new Map<string, PendingFlow>()
  const stateToFlow = new Map<string, string>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const inflightRefresh = new Map<string, Promise<RefreshResult>>()
  const failures = new Map<string, number>()
  let closed = false

  const pruneFlows = (): void => {
    const t = now()
    for (const [id, flow] of flows) {
      if (flow.phase === 'waiting' && t >= flow.expiresAt) {
        flow.phase = 'expired'
        stateToFlow.delete(flow.state)
      }
      if (t - flow.createdAt > FLOW_RETENTION_MS && flow.phase !== 'waiting') {
        flows.delete(id)
        stateToFlow.delete(flow.state)
      }
    }
  }

  const cancelTimer = (connectorId: string): void => {
    failures.delete(connectorId)
    const existing = timers.get(connectorId)
    if (existing) {
      clearTimeout(existing)
      timers.delete(connectorId)
    }
  }

  const schedule = (connectorId: string): void => {
    cancelTimer(connectorId)
    if (closed) return
    const tokens = store.readTokens(connectorId)
    if (!tokens?.refresh || tokens.expiresAt === undefined) return
    const remaining = tokens.expiresAt - now() - REFRESH_MARGIN_MS
    const delay = Math.max(1_000, Math.min(remaining, MAX_TIMEOUT_MS))
    const handle = setTimeout(() => {
      timers.delete(connectorId)
      if (closed) return
      const latest = store.readTokens(connectorId)
      if (!latest?.refresh || latest.expiresAt === undefined) return
      if (latest.expiresAt - now() > REFRESH_MARGIN_MS) {
        schedule(connectorId)
        return
      }
      void refreshIfNeeded(connectorId).catch(() => {})
    }, delay)
    handle.unref()
    timers.set(connectorId, handle)
  }

  /** A refresh that failed for a passing reason (just woke up, no network yet) is tried again: after 1 min, doubling up to 15. */
  const retryLater = (connectorId: string): void => {
    if (closed || timers.has(connectorId) || !store.readTokens(connectorId)?.refresh) return
    const n = failures.get(connectorId) ?? 0
    failures.set(connectorId, n + 1)
    const handle = setTimeout(() => {
      timers.delete(connectorId)
      if (!closed) void refreshIfNeeded(connectorId, { force: true }).catch(() => {})
    }, Math.min(15 * 60_000, 60_000 * 2 ** n))
    handle.unref()
    timers.set(connectorId, handle)
  }

  const doRefresh = async (connectorId: string): Promise<RefreshResult> => {
    const tokens = store.readTokens(connectorId)
    if (!tokens) return { ok: false, refreshed: false, needsSignIn: true, error: 'missing_tokens' }
    if (!tokens.refresh) {
      const expired = tokens.expiresAt !== undefined && tokens.expiresAt <= now()
      if (expired) {
        store.clearTokens(connectorId, true)
        cancelTimer(connectorId)
        return { ok: false, refreshed: false, needsSignIn: true, error: 'token_expired' }
      }
      return { ok: true, refreshed: false, needsSignIn: false }
    }

    const mcpIsPublic = (() => {
      try {
        return isPublicHost(new URL(tokens.resource).hostname)
      } catch {
        return true
      }
    })()

    let tokenUrl: URL
    try {
      tokenUrl = await assertSafeOAuthUrl(tokens.tokenEndpoint, mcpIsPublic, security)
    } catch (e) {
      const msg = e instanceof Error ? redact(e.message) : 'unsafe_url'
      return { ok: false, refreshed: false, needsSignIn: false, error: msg }
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh,
      client_id: tokens.clientId,
      resource: tokens.resource,
    })

    let res: { status: number; headers: Headers; text: string }
    try {
      res = await fetchBounded(tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: body.toString(),
      })
    } catch (e) {
      // Network error: keep existing tokens intact.
      const msg = e instanceof Error ? redact(e.message) : 'network_error'
      return { ok: false, refreshed: false, needsSignIn: false, error: msg }
    }

    // Signed out, or signed in again, while the service answered: this answer belongs to a login that is gone.
    if (store.readTokens(connectorId)?.refresh !== tokens.refresh) {
      return { ok: false, refreshed: false, needsSignIn: false, error: 'superseded' }
    }

    const data = parseJsonSafe(res.text)
    if (res.status >= 200 && res.status < 300) {
      if (!isObj(data) || typeof data.access_token !== 'string' || !data.access_token) {
        return { ok: false, refreshed: false, needsSignIn: false, error: 'bad_token_response' }
      }
      const nextAccess = data.access_token
      const nextRefresh = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : tokens.refresh
      const nextExpiresAt =
        typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
          ? now() + Math.round(data.expires_in * 1000)
          : tokens.expiresAt
      registerSecret(nextAccess)
      registerSecret(nextRefresh)
      store.writeTokens(connectorId, {
        ...tokens,
        access: nextAccess,
        ...(nextRefresh ? { refresh: nextRefresh } : {}),
        ...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
      })
      schedule(connectorId)
      return { ok: true, refreshed: true, needsSignIn: false }
    }

    const oauthErr = isObj(data) && typeof data.error === 'string' ? data.error : ''
    if (oauthErr === 'invalid_grant' || oauthErr === 'invalid_client') {
      store.clearTokens(connectorId, true)
      cancelTimer(connectorId)
      if (oauthErr === 'invalid_client') {
        deleteStoredClient(dataDir, tokens.authorizationServer)
      }
      return { ok: false, refreshed: false, needsSignIn: true, error: oauthErr }
    }

    // Transient / 5xx / unknown error: keep tokens.
    return { ok: false, refreshed: false, needsSignIn: false, error: oauthErr || `http_${res.status}` }
  }

  const refreshIfNeeded = async (connectorId: string, refreshOpts?: { force?: boolean }): Promise<RefreshResult> => {
    const tokens = store.readTokens(connectorId)
    if (!tokens) return { ok: false, refreshed: false, needsSignIn: true }
    if (!refreshOpts?.force && (tokens.expiresAt === undefined || tokens.expiresAt > now() + REFRESH_MARGIN_MS)) {
      return { ok: true, refreshed: false, needsSignIn: false }
    }
    const existing = inflightRefresh.get(connectorId)
    if (existing) return existing
    const pending = doRefresh(connectorId)
      .then((r) => {
        if (!r.ok && !r.needsSignIn && r.error !== 'superseded') retryLater(connectorId)
        return r
      })
      .finally(() => {
        if (inflightRefresh.get(connectorId) === pending) inflightRefresh.delete(connectorId)
      })
    inflightRefresh.set(connectorId, pending)
    return pending
  }

  const resolveRedirectUri = (override?: string): string => {
    if (override) return override
    const base = opts.getBaseUrl?.()
    if (!base) throw new OAuthError('engine_port_unknown', say('say.signin.notReady'))
    const parsed = new URL(base)
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    return `http://127.0.0.1:${port}/oauth/callback`
  }

  const revokeTokens = async (prev: OAuthTokens): Promise<void> => {
    if (!prev.revocationEndpoint) return
    const mcpIsPublic = (() => {
      try {
        return isPublicHost(new URL(prev.resource).hostname)
      } catch {
        return true
      }
    })()
    let revokeUrl: URL
    try {
      revokeUrl = await assertSafeOAuthUrl(prev.revocationEndpoint, mcpIsPublic, security, REVOKE_TIMEOUT_MS)
    } catch {
      return
    }
    const targets: Array<{ token: string; hint: 'refresh_token' | 'access_token' }> = []
    if (prev.refresh) targets.push({ token: prev.refresh, hint: 'refresh_token' })
    if (prev.access) targets.push({ token: prev.access, hint: 'access_token' })
    const deadline = now() + REVOKE_TIMEOUT_MS
    for (const target of targets) {
      const remaining = deadline - now()
      if (remaining <= 100) break
      const body = new URLSearchParams({
        token: target.token,
        token_type_hint: target.hint,
        client_id: prev.clientId,
      })
      await fetchBounded(
        revokeUrl,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: body.toString(),
        },
        { timeoutMs: remaining, maxBytes: 65_536 },
      ).catch(() => {})
    }
  }

  return {
    start() {
      if (closed) return
      for (const { id, tokens } of store.listTokenEntries()) {
        registerSecret(tokens.access)
        registerSecret(tokens.refresh)
        if (!tokens.refresh || tokens.expiresAt === undefined) continue
        if (tokens.expiresAt <= now() + REFRESH_MARGIN_MS) {
          void refreshIfNeeded(id).catch(() => {})
        } else {
          schedule(id)
        }
      }
    },

    close() {
      closed = true
      for (const handle of timers.values()) clearTimeout(handle)
      timers.clear()
      flows.clear()
      stateToFlow.clear()
    },

    schedule,
    cancelTimer,

    async startSignIn(connectorId: string, redirectOverride?: string): Promise<SignInStart> {
      pruneFlows()
      const mcpUrl = store.getConnectorUrl(connectorId)
      if (!mcpUrl) throw new OAuthError('not_found', say('say.signin.notFound'))
      const redirectUri = resolveRedirectUri(redirectOverride)
      const discovery = await discoverOAuth(mcpUrl, security)
      const mcpIsPublic = isPublicHost(new URL(mcpUrl).hostname)
      const clientId = await ensureClientId(dataDir, discovery, redirectUri, mcpIsPublic, now, security)

      const { verifier, challenge } = createPkce()
      const state = randomBytes(24).toString('base64url')
      const flowId = randomUUID()
      const createdAt = now()

      const authUrl = new URL(discovery.authorizationEndpoint)
      authUrl.searchParams.set('response_type', 'code')
      authUrl.searchParams.set('client_id', clientId)
      authUrl.searchParams.set('redirect_uri', redirectUri)
      authUrl.searchParams.set('code_challenge', challenge)
      authUrl.searchParams.set('code_challenge_method', 'S256')
      authUrl.searchParams.set('state', state)
      authUrl.searchParams.set('resource', mcpUrl)
      if (discovery.scope) authUrl.searchParams.set('scope', discovery.scope)

      flows.set(flowId, {
        flowId,
        connectorId,
        state,
        codeVerifier: verifier,
        redirectUri,
        resource: mcpUrl,
        authorizationServer: discovery.authorizationServer,
        tokenEndpoint: discovery.tokenEndpoint,
        ...(discovery.revocationEndpoint ? { revocationEndpoint: discovery.revocationEndpoint } : {}),
        clientId,
        ...(discovery.scope ? { scope: discovery.scope } : {}),
        createdAt,
        expiresAt: createdAt + FLOW_TTL_MS,
        phase: 'waiting',
      })
      stateToFlow.set(state, flowId)

      const token = new URL(discovery.tokenEndpoint).host
      return { flowId, url: authUrl.toString(), handsTo: token, ...(authUrl.host !== token && { otherHosts: { login: authUrl.host, token } }) }
    },

    getFlowStatus(flowId: string): SignInFlowStatus | null {
      pruneFlows()
      const flow = flows.get(flowId)
      if (!flow) return null
      if (flow.phase === 'waiting' && now() >= flow.expiresAt) {
        flow.phase = 'expired'
        stateToFlow.delete(flow.state)
      }
      return {
        phase: flow.phase,
        ...(flow.error ? { error: flow.error } : {}),
      }
    },

    cancelFlow(flowId: string): boolean {
      const flow = flows.get(flowId)
      if (!flow) return false
      stateToFlow.delete(flow.state)
      if (flow.phase === 'waiting') {
        flow.phase = 'failed'
        flow.error = 'cancelled'
      }
      return true
    },

    async handleCallback(url: URL): Promise<{ status: number; html: string }> {
      pruneFlows()
      const state = url.searchParams.get('state') ?? ''
      const code = url.searchParams.get('code') ?? ''
      const oauthError = url.searchParams.get('error') ?? ''
      const oauthErrorDesc = url.searchParams.get('error_description') ?? ''

      const flowId = state ? stateToFlow.get(state) : undefined
      const flow = flowId ? flows.get(flowId) : undefined
      if (!flow || flow.phase !== 'waiting') {
        return {
          status: 400,
          html: callbackHtml(false, say('say.signin.over')),
        }
      }
      stateToFlow.delete(state)

      if (now() >= flow.expiresAt) {
        flow.phase = 'expired'
        return {
          status: 400,
          html: callbackHtml(false, say('say.signin.expired')),
        }
      }

      // RFC 9207: an answer that says it comes from another service than the one asked never gets its code sent on.
      const iss = url.searchParams.get('iss')
      if (iss !== null && ![flow.authorizationServer, flow.tokenEndpoint].some((u) => URL.canParse(iss) && new URL(iss).origin === new URL(u).origin)) {
        flow.phase = 'failed'
        flow.error = 'other_issuer'
        return {
          status: 400,
          html: callbackHtml(false, say('say.signin.other')),
        }
      }

      if (oauthError) {
        flow.phase = 'failed'
        flow.error = redact(oauthErrorDesc || oauthError)
        return {
          status: 200,
          html: callbackHtml(false, say('say.signin.notDone')),
        }
      }

      if (!code) {
        flow.phase = 'failed'
        flow.error = 'missing_code'
        return {
          status: 400,
          html: callbackHtml(false, say('say.signin.noCode')),
        }
      }

      const mcpIsPublic = (() => {
        try {
          return isPublicHost(new URL(flow.resource).hostname)
        } catch {
          return true
        }
      })()

      try {
        const tokenUrl = await assertSafeOAuthUrl(flow.tokenEndpoint, mcpIsPublic, security)
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: flow.redirectUri,
          client_id: flow.clientId,
          code_verifier: flow.codeVerifier,
          resource: flow.resource,
        })
        const res = await fetchBounded(tokenUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: body.toString(),
        })
        const data = parseJsonSafe(res.text)
        if (res.status < 200 || res.status >= 300 || !isObj(data) || typeof data.access_token !== 'string' || !data.access_token) {
          const errCode = isObj(data) && typeof data.error === 'string' ? data.error : `http_${res.status}`
          throw new OAuthError('token_exchange_failed', errCode)
        }
        const access = data.access_token
        const refresh = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : undefined
        const expiresAt =
          typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
            ? now() + Math.round(data.expires_in * 1000)
            : undefined
        registerSecret(access)
        registerSecret(refresh)
        store.writeTokens(flow.connectorId, {
          access,
          ...(refresh ? { refresh } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          tokenEndpoint: flow.tokenEndpoint,
          ...(flow.revocationEndpoint ? { revocationEndpoint: flow.revocationEndpoint } : {}),
          authorizationServer: flow.authorizationServer,
          clientId: flow.clientId,
          resource: flow.resource,
          ...(flow.scope ? { scope: flow.scope } : {}),
        })
        schedule(flow.connectorId)
        flow.phase = 'done'
        return {
          status: 200,
          html: callbackHtml(true, say('say.signin.done')),
        }
      } catch (e) {
        flow.phase = 'failed'
        const rawMsg = e instanceof Error ? e.message : 'token_exchange_failed'
        flow.error = redact(rawMsg, new Set([...knownSecrets, code, flow.codeVerifier]))
        return {
          status: 200,
          html: callbackHtml(false, say('say.signin.failed')),
        }
      }
    },

    refreshIfNeeded,

    revokeTokens,

    async revokeAndClear(connectorId: string, markNeedsSignIn: boolean): Promise<void> {
      cancelTimer(connectorId)
      // Delete local tokens first, then best-effort RFC 7009 revocation (5 s).
      const prev = store.clearTokens(connectorId, markNeedsSignIn)
      if (!prev) return
      await revokeTokens(prev)
    },
  }
}
