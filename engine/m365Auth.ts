// Microsoft 365 as one connector with two tiers on the same card:
// - base: Microsoft Graph with delegated scopes the account can usually grant by itself, through our public app (device
//   code sign-in, no secret, work and personal accounts alike). A scope that is refused only turns its capability off;
//   the connection never fails for it. Tokens stay on this computer (connector-secrets.json, sealed) and refresh by
//   themselves. Every AI reaches the tools through our own MCP server (engine/mcp.ts -> engine/m365Tools.ts).
// - full: Work IQ (engine/workiq.ts). Tried on connect, once a day and on "Verificar de novo"; when it works it is
//   switched on too, and while it does not the person sees no error, only that the full tier is still on its way.
// Never import agentTools.ts or api.ts (values) here: the engine imports this file, and that would be a cycle at load.
import { M365_CAP_IDS, M365_CAPS, M365_CORE_SCOPES, m365CapsOf, m365ToolsFor } from '../shared/m365.js'
import {
  getConnector,
  listConnectors,
  readGraphTokens,
  setConnectorM365,
  setConnectorNeedsSignIn,
  writeGraphTokens,
  type ConnectorTestOutcome,
  type GraphTokens,
} from './connectors.js'
import type { CliSignInStatus } from './ghLogin.js'
import { redact } from './redact.js'
import { isObj } from './rows.js'
import { createWorkiqSignIn, workiqWorks, type WorkiqRunner } from './workiq.js'

const LOGIN = 'https://login.microsoftonline.com/common/oauth2/v2.0' // "common": any work account and personal accounts
const GRAPH = 'https://graph.microsoft.com/v1.0'
const DEVICE_PAGE = 'https://microsoft.com/devicelogin'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const DAY = 24 * 60 * 60_000
const MIN_WAIT_MS = 5 * 60_000 // the daily check never runs during the boot, nor twice in a row
const OIDC = new Set(['openid', 'profile', 'offline_access', 'email'])
// The consent tries, widest first. Microsoft shows one consent page per try and one scope the account cannot grant
// blocks that whole page, so a refusal tries a smaller set (with a new code). ChannelMessage.Read.All is never asked
// for here: an account cannot grant it by itself, so it is probed with the refresh token like any scope still missing.
// ponytail: three fixed sets; one try per scope if accounts keep refusing the second.
const TRIES: readonly (readonly string[])[] = [
  [...M365_CORE_SCOPES, 'Mail.Read', 'Mail.Send', 'Calendars.Read', 'Chat.Read', 'Files.Read.All', 'Sites.Read.All'],
  [...M365_CORE_SCOPES, 'Mail.Read', 'Mail.Send', 'Calendars.Read', 'Files.Read.All'],
  [...M365_CORE_SCOPES],
]
const REFUSED = /AADSTS(65001|65004|90094|90008)\b|consent/i

export type GraphRes = { status: number; type: string; json?: unknown; bytes?: Buffer }
type GraphInit = { method?: string; body?: unknown; headers?: Record<string, string> }

export interface M365 {
  /** Our app id is set: the base tier can be used (hidden otherwise). */
  baseAvailable(): boolean
  /** Connect: the Graph sign-in (or Work IQ alone without our app id). Resolves with the first code to show. */
  start(id: string): Promise<CliSignInStatus>
  status(id: string): CliSignInStatus | null
  cancel(id: string): void
  /** Recheck Microsoft 365 tiers. Strictly silent by default (no interactive auth, no browser, no WAM);
   *  pass interactive = true only when the person explicitly clicked "Verificar de novo". */
  recheck(id: string, interactive?: boolean): Promise<CliSignInStatus>
  /** One Graph call with a fresh token (refreshed when near expiry, and once more on a 401). */
  graph(id: string, pathAndQuery: string, init?: GraphInit): Promise<GraphRes>
  test(id: string): Promise<ConnectorTestOutcome>
  /** Plans the daily check of connectors still waiting for the full tier (one timer, one-shot each day). */
  startDaily(): void
  close(): void
}

type Flow = { mode: 'base' | 'workiq' | 'recheck'; status: CliSignInStatus; cancelled: boolean }
type Refreshed = { tokens: GraphTokens } | { error: string; desc: string }

const strip = (s: string) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '')
const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])]
const sleep = (ms: number) => new Promise<void>((ok) => {
  setTimeout(ok, ms).unref()
})

export function createM365(o: {
  dataDir: string
  clientId: () => string
  /** Interactive Work IQ runner (may open browser/WAM): only called after an explicit user click. */
  run: WorkiqRunner
  /** Strictly non-interactive Work IQ runner for silent checks; omitted when the CLI cannot guarantee no interactive prompt. */
  runSilent?: WorkiqRunner
  now?: () => number
  loginBase?: string
  graphBase?: string
  fetch?: typeof fetch
}): M365 {
  const now = o.now ?? Date.now
  const login = o.loginBase ?? LOGIN
  const graphBase = o.graphBase ?? GRAPH
  const f = o.fetch ?? fetch
  const flows = new Map<string, Flow>()
  const renewing = new Map<string, Promise<GraphTokens | null>>()
  const using = new Map<string, Promise<unknown>>()
  let closed = false
  let daily = false
  let dailyTimer: NodeJS.Timeout | undefined

  const baseAvailable = () => Boolean(o.clientId().trim())

  /** Work IQ's answer turns the full tier on or off. Without Graph tokens it is the whole connection. */
  const fullResult = (id: string, ok: boolean) => {
    setConnectorM365(o.dataDir, id, { full: ok, checkedAt: now() })
    if (ok || !readGraphTokens(o.dataDir, id)) setConnectorNeedsSignIn(o.dataDir, id, !ok)
    plan()
  }
  const workiq = createWorkiqSignIn({ run: o.run, onResult: fullResult })

  async function form(url: string, body: Record<string, string>): Promise<{ ok: boolean; json: Record<string, unknown> }> {
    try {
      const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body).toString() })
      const json: unknown = await r.json().catch(() => ({}))
      return { ok: r.ok, json: isObj(json) ? json : {} }
    } catch {
      return { ok: false, json: { error: 'network_error' } }
    }
  }

  const tokensOf = (j: Record<string, unknown>, prev?: GraphTokens): GraphTokens | null => {
    if (typeof j.access_token !== 'string' || !j.access_token) return null
    const refresh = typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : prev?.refresh
    const expiresIn = Number(j.expires_in) > 0 ? Number(j.expires_in) : 3600
    const scopes = typeof j.scope === 'string' ? j.scope.split(/\s+/).filter(Boolean) : []
    return { access: j.access_token, ...(refresh ? { refresh } : {}), expiresAt: now() + expiresIn * 1000,
      scopes: prev ? union(prev.scopes, scopes) : scopes }
  }

  /** What a refresh asks for: the sign-in scopes plus every Graph scope already granted. */
  const scopesOf = (t: GraphTokens) => union(M365_CORE_SCOPES, t.scopes.map(strip).filter((s) => !OIDC.has(s.toLowerCase())))

  async function refreshWith(t: GraphTokens, scopes: readonly string[]): Promise<Refreshed> {
    if (!t.refresh) return { error: 'invalid_grant', desc: 'no refresh token' }
    const r = await form(`${login}/token`, { grant_type: 'refresh_token', client_id: o.clientId().trim(), refresh_token: t.refresh,
      scope: scopes.join(' ') })
    const tokens = r.ok ? tokensOf(r.json, t) : null
    return tokens ? { tokens } : { error: String(r.json.error ?? 'failed'), desc: String(r.json.error_description ?? '') }
  }

  /** Asks again for each capability still off (granted later, elsewhere): one refresh each; a refusal changes nothing. */
  async function probe(t: GraphTokens): Promise<GraphTokens> {
    let cur = t
    for (const cap of M365_CAP_IDS) {
      if (closed || m365CapsOf(cur.scopes).includes(cap)) continue
      const r = await refreshWith(cur, union(scopesOf(cur), M365_CAPS[cap]))
      if ('tokens' in r) cur = r.tokens
    }
    return cur
  }

  const save = (id: string, t: GraphTokens) => {
    writeGraphTokens(o.dataDir, id, t)
    setConnectorM365(o.dataDir, id, { caps: m365CapsOf(t.scopes) })
  }

  /** The stored tokens, refreshed when near expiry. A sign-in that is gone (revoked, expired) is dropped. */
  const fresh = async (id: string, t: GraphTokens, force = false): Promise<GraphTokens | null> => {
    if (!force && t.expiresAt - 60_000 > now()) return t
    const pending = renewing.get(id) ?? alone(id, () => renew(id, t)).finally(() => renewing.delete(id)) // two callers, one renewal
    renewing.set(id, pending)
    return pending
  }

  /** One use of the refresh token at a time per connector, in turn: each may use it up, so a second one would read as a login that ended. */
  function alone<T>(id: string, work: () => Promise<T>): Promise<T> {
    const mine = (using.get(id) ?? Promise.resolve()).then(work)
    using.set(id, mine.catch(() => {}))
    return mine
  }

  async function renew(id: string, used: GraphTokens): Promise<GraphTokens | null> {
    const t = readGraphTokens(o.dataDir, id)
    if (!t || t.access !== used.access) return t // signed out, or renewed since the caller read it
    const r = await refreshWith(t, scopesOf(t))
    const cur = readGraphTokens(o.dataDir, id)
    if (cur?.access !== t.access) return cur // signed out, or signed in again, while Microsoft answered
    if ('tokens' in r) {
      writeGraphTokens(o.dataDir, id, r.tokens)
      return r.tokens
    }
    if (r.error === 'invalid_grant' && !REFUSED.test(r.desc)) {
      writeGraphTokens(o.dataDir, id, null)
      setConnectorM365(o.dataDir, id, { caps: [] })
      if (!getConnector(o.dataDir, id)?.m365?.full) setConnectorNeedsSignIn(o.dataDir, id, true)
    }
    return null
  }

  /** One device-code try: shows its code, then waits for the person (or a refusal, or the code's end). */
  async function deviceTry(flow: Flow, scopes: readonly string[], shown: () => void): Promise<{ tokens: GraphTokens } | { end: 'refused' | 'failed' }> {
    const clientId = o.clientId().trim()
    const dc = await form(`${login}/devicecode`, { client_id: clientId, scope: scopes.join(' ') })
    const code = typeof dc.json.user_code === 'string' ? dc.json.user_code : ''
    const device = typeof dc.json.device_code === 'string' ? dc.json.device_code : ''
    if (!dc.ok || !code || !device) return { end: 'failed' }
    flow.status = { phase: 'waiting', code, url: typeof dc.json.verification_uri === 'string' ? dc.json.verification_uri : DEVICE_PAGE }
    shown()
    let wait = (typeof dc.json.interval === 'number' ? dc.json.interval : 5) * 1000
    const end = Date.now() + (typeof dc.json.expires_in === 'number' ? dc.json.expires_in : 900) * 1000
    while (Date.now() < end) {
      await sleep(wait)
      if (flow.cancelled || closed) return { end: 'failed' }
      const r = await form(`${login}/token`, { grant_type: DEVICE_GRANT, client_id: clientId, device_code: device })
      const tokens = r.ok ? tokensOf(r.json) : null
      if (tokens) return { tokens }
      const err = String(r.json.error ?? '')
      if (err === 'authorization_pending' || err === 'network_error') continue
      if (err === 'slow_down') {
        wait += 5000
        continue
      }
      const refused = err === 'authorization_declined' || err === 'access_denied' || REFUSED.test(String(r.json.error_description ?? ''))
      return { end: refused ? 'refused' : 'failed' }
    }
    return { end: 'failed' }
  }

  async function signIn(id: string, flow: Flow, shown: () => void): Promise<void> {
    let tokens: GraphTokens | null = null
    for (const scopes of TRIES) {
      const r = await deviceTry(flow, scopes, shown)
      if (flow.cancelled || closed) return shown()
      if ('tokens' in r) {
        tokens = r.tokens
        break
      }
      if (r.end !== 'refused') break
    }
    if (!tokens) {
      // Graph gave nothing: Work IQ is its own sign-in and may still work for this account.
      flow.mode = 'workiq'
      workiq.start(id)
      return shown()
    }
    const got = await probe(tokens)
    if (flow.cancelled || closed) return shown()
    save(id, got)
    setConnectorNeedsSignIn(o.dataDir, id, false)
    flow.status = { phase: 'done' }
    shown()
    plan()
    workiq.start(id) // the full tier: Work IQ's own sign-in runs on its own; a refusal is never shown
  }

  function status(id: string): CliSignInStatus | null {
    const flow = flows.get(id)
    if (!flow) return null
    if (flow.mode === 'base') return flow.status
    const w = workiq.status(id)
    // A recheck that does not work yet changes nothing the person sees: the base tier stays connected.
    if (flow.mode === 'recheck' && w?.phase === 'failed') return { phase: 'done' }
    return w ?? flow.status
  }

  function cancel(id: string): void {
    const flow = flows.get(id)
    if (flow) flow.cancelled = true
    flows.delete(id)
    workiq.cancel(id)
  }

  async function recheck(id: string, interactive = false): Promise<CliSignInStatus> {
    const t = readGraphTokens(o.dataDir, id)
    if (t && baseAvailable()) {
      if (await fresh(id, t)) await alone(id, async () => { // the probe renews too
        const cur = readGraphTokens(o.dataDir, id) // as it is now that its turn came
        if (!cur) return
        const got = await probe(cur)
        if (readGraphTokens(o.dataDir, id)?.access === cur.access) save(id, got) // else signed out meanwhile
      })
    }
    if (!interactive) {
      if (o.runSilent) {
        fullResult(id, await workiqWorks(o.runSilent))
      } else {
        // Strictly silent: never call the interactive Work IQ runner in a background/daily check.
        setConnectorM365(o.dataDir, id, { checkedAt: now() })
        plan()
      }
      return { phase: 'done' }
    }
    const cur = flows.get(id)
    if (cur?.mode === 'base' && cur.status.phase === 'waiting') return cur.status
    flows.set(id, { mode: 'recheck', status: { phase: 'waiting' }, cancelled: false })
    workiq.start(id)
    return status(id) ?? { phase: 'done' }
  }

  async function graph(id: string, p: string, init: GraphInit = {}): Promise<GraphRes> {
    const t = baseAvailable() ? readGraphTokens(o.dataDir, id) : null
    const cur = t ? await fresh(id, t) : null
    if (!cur) return { status: 401, type: 'json', json: { error: { code: 'not_connected' } } }
    const call = (access: string) => f(`${graphBase}${p}`, { method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${access}`, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) })
    try {
      let r = await call(cur.access)
      if (r.status === 401) {
        const again = await fresh(id, cur, true)
        if (again) r = await call(again.access)
      }
      const type = r.headers.get('content-type') ?? ''
      if (type.includes('json')) return { status: r.status, type, json: await r.json().catch(() => null) }
      return { status: r.status, type, bytes: Buffer.from(await r.arrayBuffer()) }
    } catch {
      return { status: 0, type: 'json', json: { error: { code: 'network_error' } } }
    }
  }

  function plan(): void {
    if (!daily || closed) return
    clearTimeout(dailyTimer)
    const due = listConnectors(o.dataDir).filter((c) => c.auth === 'app' && c.m365 && !c.m365.full && !c.needsSignIn && c.signedIn === true)
      .map((c) => (c.m365?.checkedAt ?? 0) + DAY)
    if (!due.length) return
    dailyTimer = setTimeout(() => void runDue(), Math.min(2 ** 31 - 1, Math.max(MIN_WAIT_MS, Math.min(...due) - now())))
    dailyTimer.unref()
  }

  async function runDue(): Promise<void> {
    for (const c of listConnectors(o.dataDir)) {
      if (closed) return
      if (c.auth !== 'app' || !c.m365 || c.m365.full || c.needsSignIn || c.signedIn !== true || (c.m365.checkedAt ?? 0) + DAY > now()) continue
      await recheck(c.id, false).catch(() => {})
    }
    plan()
  }

  return {
    baseAvailable,
    async start(id) {
      const cur = status(id)
      if (cur?.phase === 'waiting' && flows.get(id)?.mode !== 'recheck') return cur
      cancel(id)
      if (!baseAvailable()) {
        flows.set(id, { mode: 'workiq', status: { phase: 'waiting' }, cancelled: false })
        return workiq.start(id)
      }
      const flow: Flow = { mode: 'base', status: { phase: 'waiting' }, cancelled: false }
      flows.set(id, flow)
      await new Promise<void>((ready) => {
        let once = false
        const shown = () => {
          if (once) return
          once = true
          ready()
        }
        void signIn(id, flow, shown).catch((e: unknown) => {
          flow.status = { phase: 'failed', error: redact(e instanceof Error ? e.message : String(e)) }
          shown()
        })
      })
      return status(id) ?? { phase: 'failed' }
    },
    status,
    cancel,
    recheck,
    graph,
    async test(id) {
      const r = await graph(id, '/me?$select=displayName')
      if (r.status !== 200) return { ok: false, error: graphError(r) }
      return { ok: true, tools: m365ToolsFor(getConnector(o.dataDir, id)?.m365?.caps ?? []).map((t) => t.name) }
    },
    startDaily() {
      daily = true
      plan()
    },
    close() {
      closed = true
      clearTimeout(dailyTimer)
      for (const id of [...flows.keys()]) cancel(id)
      workiq.close()
    },
  }
}

/** Graph's own error code (or the HTTP status), for the agent to read. The tools themselves: engine/m365Tools.ts. */
export function graphError(r: GraphRes): string {
  const e = isObj(r.json) && isObj(r.json.error) ? r.json.error : null
  if (e && typeof e.code === 'string') return typeof e.message === 'string' && e.message ? `${e.code}: ${e.message}` : e.code
  return `HTTP ${r.status}`
}
