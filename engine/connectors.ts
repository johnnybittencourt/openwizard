// External MCP server connectors: non-secret metadata in <data>/connectors.json,
// env/header/OAuth token values in <data>/connector-secrets.json (0o600, sealed with the keychain's key on the desktop
// (secretFile.ts), never logged or returned to UI).
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { BRAND } from '../shared/brand.js'
import { CONNECTOR_BRANDS, type BrandId, type ConnectorTestStage } from '../shared/connectorCatalog.js'
import { isM365Cap, isWorkiqAuthPrompt, isWorkiqCommand, NON_INTERACTIVE_WORKIQ_ENV, type M365Cap } from '../shared/m365.js'
import { isLocalLoopbackHost } from '../shared/routineNotify.js'
import type { Route, RouteCtx } from './api.js'
import { mayWrite, readKept, writeDurable } from './durable.js'
import type { CliTokenStore } from './ghLogin.js'
import { OAuthError, type OAuthStore, type OAuthTokens } from './mcpOAuth.js'
import type { Bin, McpServer } from './model.js'
import { findCli, killTree, lines, nodeFor, spawnCli, stderrTail, toBin } from './procs.js'
import { rpc } from './providers/jsonrpc.js'
import { knownSecrets, redact } from './redact.js'
import { isObj } from './rows.js'
import { readSecretFile, writeSecretFile } from './secretFile.js'

export { CONNECTOR_BRANDS, type BrandId }

export type ConnectorKind = 'local' | 'remote'
/** 'app': a local server that signs in by itself (Work IQ); we only track whether that sign-in happened. */
export type ConnectorAuth = 'oauth' | 'cli' | 'key' | 'local' | 'manual' | 'app'

const VALID_BRANDS: ReadonlySet<string> = new Set(CONNECTOR_BRANDS)
const isBrandId = (v: unknown): v is BrandId => typeof v === 'string' && VALID_BRANDS.has(v)
const isTestStage = (v: unknown): v is ConnectorTestStage => v === 'spawn' || v === 'handshake' || v === 'auth' || v === 'tools'
const isConnectorAuth = (v: unknown): v is ConnectorAuth =>
  v === 'oauth' || v === 'cli' || v === 'key' || v === 'local' || v === 'manual' || v === 'app'

export interface ConnectorTestResult {
  ok: boolean
  tools?: string[]
  error?: string
  stage?: ConnectorTestStage
  at: number
}

/** Microsoft 365's two tiers (engine/m365Auth.ts): the Graph capabilities granted, and whether Work IQ (full) works. */
export interface M365State {
  caps: M365Cap[]
  full: boolean
  checkedAt?: number
}

/** Graph tokens of the base tier: secret, kept only in connector-secrets.json. */
export interface GraphTokens {
  access: string
  refresh?: string
  expiresAt: number
  scopes: string[]
}

/** Public / stored metadata: contains env/header key NAMES only, never secret values or tokens. */
export interface ConnectorView {
  id: string
  name: string
  kind: ConnectorKind
  brand?: BrandId
  catalogId?: string
  auth?: ConnectorAuth
  account?: string
  command?: string
  args?: string[]
  url?: string
  env: string[]
  headers: string[]
  enabled: boolean
  projects: string[] | null
  agents: string[] | null
  needsSignIn?: boolean
  signedIn?: boolean
  lastTest?: ConnectorTestResult
  m365?: M365State
}

/** Resolved connector with secret values (engine-internal only; never sent to UI or logged). */
export interface Connector {
  id: string
  name: string
  kind: ConnectorKind
  brand?: BrandId
  catalogId?: string
  auth?: ConnectorAuth
  account?: string
  command?: string
  args?: string[]
  url?: string
  env: Record<string, string>
  headers: Record<string, string>
  enabled: boolean
  projects: string[] | null
  agents: string[] | null
  needsSignIn?: boolean
  signedIn?: boolean
  lastTest?: ConnectorTestResult
  m365?: M365State
}

export interface ConnectorUpsertInput {
  id?: string
  name: string
  kind: ConnectorKind
  brand?: BrandId | null
  catalogId?: string | null
  auth?: ConnectorAuth | null
  account?: string | null
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string | null>
  headers?: Record<string, string | null>
  enabled?: boolean
  projects?: string[] | null
  agents?: string[] | null
}

export type ConnectorTestOutcome = { ok: true; tools: string[] } | { ok: false; error: string; stage?: ConnectorTestStage }

type SecretEntry = {
  env?: Record<string, string>
  headers?: Record<string, string>
  oauth?: OAuthTokens
  cliToken?: string
  graph?: GraphTokens
}
type SecretsMap = Record<string, SecretEntry>

const CONNECTORS_FILE = 'connectors.json'
const SECRETS_FILE = 'connector-secrets.json'
const TEST_TIMEOUT_MS = 15_000
const MCP_PROTOCOL_VERSION = '2025-06-18'
const WIN = process.platform === 'win32'
/** Our non-interactive stdio guard around Work IQ (engine/workiqProxy.ts), next to this file in dist. */
const WORKIQ_PROXY_SCRIPT = fileURLToPath(new URL('./workiqProxy.js', import.meta.url))

/** True when a connector is Microsoft 365 / Work IQ (by auth, catalogId, or command/args). */
export function isM365Connector(c: Pick<ConnectorView, 'auth' | 'catalogId' | 'command' | 'args'>): boolean {
  return c.auth === 'app' || c.catalogId === 'microsoft365' || isWorkiqCommand(c.command, c.args)
}

function hasConfirmedWorkiq(c: Pick<ConnectorView, 'needsSignIn' | 'm365'>): boolean {
  return !c.needsSignIn && c.m365?.full === true
}

function hasConfirmedM365(c: Pick<ConnectorView, 'needsSignIn' | 'm365'>, s: SecretEntry | undefined): boolean {
  return !c.needsSignIn && (c.m365?.full === true || Boolean(s?.graph))
}

export const connectorsFile = (dataDir: string): string => path.join(dataDir, CONNECTORS_FILE)
export const connectorSecretsFile = (dataDir: string): string => path.join(dataDir, SECRETS_FILE)

function parseOAuthTokens(raw: unknown): OAuthTokens | undefined {
  if (!isObj(raw)) return undefined
  if (
    typeof raw.access !== 'string' ||
    !raw.access ||
    typeof raw.tokenEndpoint !== 'string' ||
    !raw.tokenEndpoint ||
    typeof raw.authorizationServer !== 'string' ||
    !raw.authorizationServer ||
    typeof raw.clientId !== 'string' ||
    !raw.clientId ||
    typeof raw.resource !== 'string' ||
    !raw.resource
  ) {
    return undefined
  }
  return {
    access: raw.access,
    ...(typeof raw.refresh === 'string' && raw.refresh ? { refresh: raw.refresh } : {}),
    ...(typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? { expiresAt: raw.expiresAt } : {}),
    tokenEndpoint: raw.tokenEndpoint,
    ...(typeof raw.revocationEndpoint === 'string' && raw.revocationEndpoint
      ? { revocationEndpoint: raw.revocationEndpoint }
      : {}),
    authorizationServer: raw.authorizationServer,
    clientId: raw.clientId,
    ...(isObj(raw.clientSecret) && typeof raw.clientSecret.value === 'string' && (raw.clientSecret.how === 'basic' || raw.clientSecret.how === 'post')
      ? { clientSecret: { value: raw.clientSecret.value, how: raw.clientSecret.how } }
      : {}),
    resource: raw.resource,
    ...(typeof raw.scope === 'string' && raw.scope ? { scope: raw.scope } : {}),
  }
}

function readStoredList(dataDir: string): ConnectorView[] {
  const raw: unknown = JSON.parse(readKept(connectorsFile(dataDir)) ?? '[]')
  if (!Array.isArray(raw)) return []
  const out: ConnectorView[] = []
  for (const item of raw) {
    if (!isObj(item)) continue
    if (typeof item.id !== 'string' || !item.id) continue
    if (typeof item.name !== 'string' || !item.name.trim()) continue
    if (item.kind !== 'local' && item.kind !== 'remote') continue
    const env = Array.isArray(item.env) ? item.env.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
    const headers = Array.isArray(item.headers) ? item.headers.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
    const args = Array.isArray(item.args) ? item.args.filter((x): x is string => typeof x === 'string') : undefined
    const projects =
      item.projects === null
        ? null
        : Array.isArray(item.projects)
          ? item.projects.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : null
    const agents =
      item.agents === null
        ? null
        : Array.isArray(item.agents)
          ? item.agents.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : null
    let lastTest: ConnectorTestResult | undefined
    if (isObj(item.lastTest) && typeof item.lastTest.ok === 'boolean' && typeof item.lastTest.at === 'number') {
      lastTest = {
        ok: item.lastTest.ok,
        at: item.lastTest.at,
        ...(Array.isArray(item.lastTest.tools)
          ? { tools: item.lastTest.tools.filter((x): x is string => typeof x === 'string') }
          : {}),
        ...(typeof item.lastTest.error === 'string' ? { error: item.lastTest.error } : {}),
        ...(isTestStage(item.lastTest.stage) ? { stage: item.lastTest.stage } : {}),
      }
    }
    const brand = isBrandId(item.brand) ? item.brand : undefined
    const catalogId = typeof item.catalogId === 'string' && item.catalogId.trim() ? item.catalogId.trim() : undefined
    const auth = isConnectorAuth(item.auth) ? item.auth : undefined
    const account = typeof item.account === 'string' && item.account.trim() ? item.account.trim() : undefined
    const needsSignIn = item.needsSignIn === true ? true : undefined
    const m365: M365State | undefined = isObj(item.m365)
      ? {
          caps: Array.isArray(item.m365.caps) ? item.m365.caps.filter(isM365Cap) : [],
          full: item.m365.full === true,
          ...(typeof item.m365.checkedAt === 'number' ? { checkedAt: item.m365.checkedAt } : {}),
        }
      : undefined
    out.push({
      id: item.id,
      name: item.name,
      kind: item.kind,
      ...(brand ? { brand } : {}),
      ...(catalogId ? { catalogId } : {}),
      ...(auth ? { auth } : {}),
      ...(account ? { account } : {}),
      ...(item.kind === 'local' && typeof item.command === 'string' ? { command: item.command } : {}),
      ...(item.kind === 'local' && args ? { args } : {}),
      ...(item.kind === 'remote' && typeof item.url === 'string' ? { url: item.url } : {}),
      env: item.kind === 'local' ? env : [],
      headers: item.kind === 'remote' ? headers : [],
      enabled: item.enabled !== false,
      projects,
      agents,
      ...(needsSignIn ? { needsSignIn } : {}),
      ...(lastTest ? { lastTest } : {}),
      ...(m365 ? { m365 } : {}),
    })
  }
  return out
}

function parseGraphTokens(raw: unknown): GraphTokens | undefined {
  if (!isObj(raw) || typeof raw.access !== 'string' || !raw.access || typeof raw.expiresAt !== 'number') return undefined
  return {
    access: raw.access,
    ...(typeof raw.refresh === 'string' && raw.refresh ? { refresh: raw.refresh } : {}),
    expiresAt: raw.expiresAt,
    scopes: Array.isArray(raw.scopes) ? raw.scopes.filter((x): x is string => typeof x === 'string') : [],
  }
}

function readSecrets(dataDir: string): SecretsMap {
  const raw: unknown = JSON.parse(readSecretFile(connectorSecretsFile(dataDir)) ?? '{}')
  if (!isObj(raw)) return {}
  const out: SecretsMap = {}
  for (const [id, entry] of Object.entries(raw)) {
    if (!isObj(entry)) continue
    const cleanRecord = (r: unknown): Record<string, string> => {
      if (!isObj(r)) return {}
      const res: Record<string, string> = {}
      for (const [k, v] of Object.entries(r)) {
        if (typeof v === 'string' && v.length > 0) res[k] = v
      }
      return res
    }
    const env = cleanRecord(entry.env)
    const headers = cleanRecord(entry.headers)
    const oauth = parseOAuthTokens(entry.oauth)
    const cliToken = typeof entry.cliToken === 'string' && entry.cliToken.length > 0 ? entry.cliToken : undefined
    const graph = parseGraphTokens(entry.graph)
    if (graph) registerGraph(graph) // also at the start, before the first renewal
    if (Object.keys(env).length || Object.keys(headers).length || oauth || cliToken || graph) {
      out[id] = {
        ...(Object.keys(env).length ? { env } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(oauth ? { oauth } : {}),
        ...(cliToken ? { cliToken } : {}),
        ...(graph ? { graph } : {}),
      }
    }
  }
  return out
}

function writeStoredList(dataDir: string, list: ConnectorView[]): void {
  const clean = list.map((c) => {
    const { signedIn: _s, ...persisted } = c
    return persisted
  })
  mayWrite(connectorsFile(dataDir))
  writeDurable(connectorsFile(dataDir), JSON.stringify(clean, null, 2))
}

function writeSecrets(dataDir: string, secrets: SecretsMap): void {
  writeSecretFile(connectorSecretsFile(dataDir), JSON.stringify(secrets))
}

function registerKnownSecrets(values: Iterable<string>): void {
  for (const v of values) {
    if (v.length >= 6) knownSecrets.add(v)
  }
}
const registerGraph = (t: GraphTokens): void => registerKnownSecrets([t.access, `Bearer ${t.access}`, ...(t.refresh ? [t.refresh] : [])])

/** Signed in: a stored token (OAuth, CLI) or, for Microsoft 365 / 'app', a confirmed tier (Work IQ full or Graph base). */
function signedInOf(c: ConnectorView, s: SecretEntry | undefined): boolean | undefined {
  if (isM365Connector(c)) return hasConfirmedM365(c, s)
  const hasToken = Boolean(s?.oauth?.access || s?.cliToken) && !c.needsSignIn
  return c.auth === 'oauth' || c.auth === 'cli' || hasToken ? hasToken : undefined
}

function decorateView(c: ConnectorView, s: SecretEntry | undefined): ConnectorView {
  const signedIn = signedInOf(c, s)
  const needsSignIn = c.needsSignIn === true || (isM365Connector(c) && !signedIn) ? true : undefined
  return {
    ...c,
    env: c.kind === 'local' ? Object.keys(s?.env ?? {}) : [],
    headers: c.kind === 'remote' ? Object.keys(s?.headers ?? {}) : [],
    ...(needsSignIn ? { needsSignIn } : {}),
    ...(signedIn !== undefined ? { signedIn } : {}),
  }
}

/** Public list of connectors (names of env vars / headers only, never values or tokens). */
export function listConnectors(dataDir: string): ConnectorView[] {
  const list = readStoredList(dataDir)
  const secrets = readSecrets(dataDir)
  return list.map((c) => decorateView(c, secrets[c.id]))
}

/** Internal read of one connector with its secret values and Bearer header resolved. */
export function getConnector(dataDir: string, id: string): Connector | null {
  const item = readStoredList(dataDir).find((c) => c.id === id)
  if (!item) return null
  const s = readSecrets(dataDir)[id]
  const headers = item.kind === 'remote' ? { ...(s?.headers ?? {}) } : {}
  if (item.kind === 'remote' && !item.needsSignIn) {
    const bearer = s?.oauth?.access ?? s?.cliToken
    if (bearer) {
      headers.Authorization = `Bearer ${bearer}`
      registerKnownSecrets([bearer, headers.Authorization])
    }
  }
  const signedIn = signedInOf(item, s)
  const needsSignIn = item.needsSignIn === true || (isM365Connector(item) && !signedIn) ? true : undefined
  return {
    ...item,
    env: item.kind === 'local' ? { ...(s?.env ?? {}) } : {},
    headers,
    ...(needsSignIn ? { needsSignIn } : {}),
    ...(signedIn !== undefined ? { signedIn } : {}),
  }
}

export function setConnectorNeedsSignIn(dataDir: string, id: string, value: boolean): void {
  const list = readStoredList(dataDir)
  const idx = list.findIndex((c) => c.id === id)
  if (idx < 0) return
  const cur = list[idx]!
  if (Boolean(cur.needsSignIn) === value) return
  const nextItem: ConnectorView = value
    ? { ...cur, needsSignIn: true }
    : (() => {
        const { needsSignIn: _n, ...rest } = cur
        return rest
      })()
  writeStoredList(dataDir, list.map((c, i) => (i === idx ? nextItem : c)))
}

export function readGraphTokens(dataDir: string, id: string): GraphTokens | null {
  return readSecrets(dataDir)[id]?.graph ?? null
}

/** Stores (or with null removes) a connector's Graph tokens; they are registered for redaction. */
export function writeGraphTokens(dataDir: string, id: string, tokens: GraphTokens | null): void {
  const secrets = readSecrets(dataDir)
  const prev = secrets[id]
  if (!tokens && !prev?.graph) return
  if (tokens) registerGraph(tokens)
  const base: SecretEntry = prev ?? {}
  const { graph: _g, ...rest } = base
  const next: SecretEntry = tokens ? { ...rest, graph: tokens } : rest
  const nextSecrets: SecretsMap = { ...secrets }
  if (Object.keys(next).length) nextSecrets[id] = next
  else delete nextSecrets[id]
  writeSecrets(dataDir, nextSecrets)
}

/** Updates a connector's Microsoft 365 tier state (a missing one starts with no capabilities and no full tier). */
export function setConnectorM365(dataDir: string, id: string, patch: Partial<M365State>): void {
  const list = readStoredList(dataDir)
  const idx = list.findIndex((c) => c.id === id)
  if (idx < 0) return
  const cur = list[idx]!
  const m365: M365State = { caps: [], full: false, ...cur.m365, ...patch }
  writeStoredList(dataDir, list.map((c, i) => (i === idx ? { ...c, m365 } : c)))
}

/** Marks a Microsoft 365 connector's Work IQ session as expired: stops handing Work IQ to agents
 *  and flags sign-in needed when no Graph base tier tokens remain. */
export function markWorkiqExpired(dataDir: string, id: string, at = Date.now()): void {
  const item = readStoredList(dataDir).find((c) => c.id === id)
  if (!item) return
  setConnectorM365(dataDir, id, { full: false, checkedAt: at })
  if (!readGraphTokens(dataDir, id)) setConnectorNeedsSignIn(dataDir, id, true)
}

/** The Microsoft 365 connector whose base tier (Graph) applies to this project and agent, with its capabilities. */
export function m365ForProject(dataDir: string, projectId: string | null, agentId: string | null): { id: string; caps: M365Cap[] } | null {
  const secrets = readSecrets(dataDir)
  for (const c of readStoredList(dataDir)) {
    if (c.catalogId !== 'microsoft365' || !c.enabled || c.needsSignIn || !secrets[c.id]?.graph || !c.m365?.caps.length) continue
    if (c.projects !== null && (projectId === null || !c.projects.includes(projectId))) continue
    if (c.agents !== null && (agentId === null || !c.agents.includes(agentId))) continue
    return { id: c.id, caps: c.m365.caps }
  }
  return null
}

/** OAuth token storage backed by connector-secrets.json (0o600) + connectors.json needsSignIn flag. */
export function createConnectorOAuthStore(dataDir: string): OAuthStore {
  return {
    getConnectorUrl(id: string): string | null {
      const item = readStoredList(dataDir).find((c) => c.id === id)
      return item && item.kind === 'remote' && item.url ? item.url : null
    },

    readTokens(id: string): OAuthTokens | null {
      return readSecrets(dataDir)[id]?.oauth ?? null
    },

    writeTokens(id: string, tokens: OAuthTokens): void {
      registerKnownSecrets([tokens.access, ...(tokens.refresh ? [tokens.refresh] : [])])
      const secrets = readSecrets(dataDir)
      const prev = secrets[id]
      const nextSecrets: SecretsMap = {
        ...secrets,
        [id]: { ...(prev ?? {}), oauth: tokens },
      }
      writeSecrets(dataDir, nextSecrets)
      setConnectorNeedsSignIn(dataDir, id, false)
    },

    clearTokens(id: string, markNeedsSignIn: boolean): OAuthTokens | null {
      const secrets = readSecrets(dataDir)
      const prev = secrets[id]
      const prevTokens = prev?.oauth ?? null
      if (prev && prev.oauth) {
        const nextSecrets: SecretsMap = { ...secrets }
        const { oauth: _o, ...rest } = prev
        if (Object.keys(rest.env ?? {}).length || Object.keys(rest.headers ?? {}).length || rest.cliToken || rest.graph) {
          nextSecrets[id] = rest
        } else {
          delete nextSecrets[id]
        }
        writeSecrets(dataDir, nextSecrets)
      }
      if (markNeedsSignIn) setConnectorNeedsSignIn(dataDir, id, true)
      return prevTokens
    },

    listTokenEntries(): Array<{ id: string; tokens: OAuthTokens }> {
      const secrets = readSecrets(dataDir)
      const out: Array<{ id: string; tokens: OAuthTokens }> = []
      for (const [id, entry] of Object.entries(secrets)) {
        if (entry.oauth) out.push({ id, tokens: entry.oauth })
      }
      return out
    },
  }
}

/** CLI bearer token storage backed by connector-secrets.json (0o600) + connectors.json needsSignIn flag. */
export function createConnectorCliTokenStore(dataDir: string): CliTokenStore {
  return {
    hasConnector(id: string): boolean {
      return readStoredList(dataDir).some((c) => c.id === id)
    },

    readCliToken(id: string): string | null {
      return readSecrets(dataDir)[id]?.cliToken ?? null
    },

    writeCliToken(id: string, token: string): void {
      registerKnownSecrets([token, `Bearer ${token}`])
      const secrets = readSecrets(dataDir)
      const prev = secrets[id]
      const nextSecrets: SecretsMap = {
        ...secrets,
        [id]: { ...(prev ?? {}), cliToken: token },
      }
      writeSecrets(dataDir, nextSecrets)
      setConnectorNeedsSignIn(dataDir, id, false)
    },

    clearCliToken(id: string, markNeedsSignIn: boolean): void {
      const secrets = readSecrets(dataDir)
      const prev = secrets[id]
      if (prev && prev.cliToken) {
        const nextSecrets: SecretsMap = { ...secrets }
        const { cliToken: _t, ...rest } = prev
        if (Object.keys(rest.env ?? {}).length || Object.keys(rest.headers ?? {}).length || rest.oauth || rest.graph) {
          nextSecrets[id] = rest
        } else {
          delete nextSecrets[id]
        }
        writeSecrets(dataDir, nextSecrets)
      }
      if (markNeedsSignIn) setConnectorNeedsSignIn(dataDir, id, true)
    },

    listCliConnectorIds(): string[] {
      return readStoredList(dataDir)
        .filter((c) => c.auth === 'cli' && !c.needsSignIn)
        .map((c) => c.id)
    },
  }
}

/** Safe, unique MCP server name prefixed with 'c_' to never clash with our own server. */
export function connectorMcpName(name: string, used: Set<string>): string {
  const base =
    name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'connector'
  let candidate = `c_${base}`
  let n = 2
  while (used.has(candidate)) {
    candidate = `c_${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

/** Enabled connectors matching `projectId` (and optionally `agentId`), as McpServer entries. */
export function connectorsForProject(
  dataDir: string,
  projectId: string | null,
  agentId?: string | null,
): McpServer[] {
  const list = readStoredList(dataDir)
  if (!list.length) return []
  const secrets = readSecrets(dataDir)
  const used = new Set<string>([BRAND.id])
  const out: McpServer[] = []
  for (const c of list) {
    if (!c.enabled) continue
    if (c.projects !== null && (projectId === null || !c.projects.includes(projectId))) continue
    if (agentId !== undefined && c.agents !== null && (agentId === null || !c.agents.includes(agentId))) continue
    const s = secrets[c.id]
    const label = c.account ? `${c.name}_${c.account}` : c.name
    if (c.kind === 'local') {
      if (!c.command) continue
      if (isM365Connector(c)) {
        // Never hand Work IQ to agents unless its sign-in is confirmed (m365.full === true and !needsSignIn).
        if (!hasConfirmedWorkiq(c)) continue
        const env = { ...(s?.env ?? {}) }
        registerKnownSecrets(Object.values(env))
        // Run through our non-interactive proxy so an expired session never opens WAM/browser and instead flips the badge.
        const resolved = resolveConnectorBin(c.command, c.args ?? [])
        const proxyBin = nodeFor(WORKIQ_PROXY_SCRIPT, process.env)
        out.push({
          name: connectorMcpName(label, used),
          command: proxyBin.command,
          args: [...proxyBin.args, '--', resolved.command, ...resolved.args],
          env: {
            ...proxyBin.env,
            ...resolved.env,
            ...NON_INTERACTIVE_WORKIQ_ENV,
            ...env,
            [`${BRAND.envPrefix}_WORKIQ_DATA_DIR`]: dataDir,
            [`${BRAND.envPrefix}_WORKIQ_CONNECTOR_ID`]: c.id,
          },
        })
        continue
      }
      const env = { ...(s?.env ?? {}) }
      registerKnownSecrets(Object.values(env))
      // Same resolution as Testar: resolve absolute binary (including npx/node outside PATH), unless it fell back to cmd.exe /d /c.
      const resolved = resolveConnectorBin(c.command, c.args ?? [])
      const comspec = (process.env.ComSpec ?? 'cmd.exe').toLowerCase()
      const shellFallback = (resolved.command.toLowerCase() === comspec || resolved.command.toLowerCase().endsWith('\\cmd.exe'))
        && resolved.args[0]?.toLowerCase() === '/d' && resolved.args[1]?.toLowerCase() === '/c'
      const bin = shellFallback ? { command: c.command, args: c.args ?? [], env: undefined } : resolved
      const extraEnv: Record<string, string> = { ...(bin.env ?? {}) }
      if (path.isAbsolute(bin.command)) {
        const dir = path.dirname(bin.command)
        const normDir = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p).replace(/[\\/]+$/, '')
        const curPath = process.env.PATH ?? ''
        const parts = curPath.split(path.delimiter).map(normDir)
        if (!parts.includes(normDir(dir))) extraEnv.PATH = curPath ? `${dir}${path.delimiter}${curPath}` : dir
      }
      out.push({ name: connectorMcpName(label, used), command: bin.command, args: bin.args, env: { ...extraEnv, ...env } })
    } else {
      if (!c.url) continue
      const headers = { ...(s?.headers ?? {}) }
      if (!c.needsSignIn) {
        const bearer = s?.oauth?.access ?? s?.cliToken
        if (bearer) {
          headers.Authorization = `Bearer ${bearer}`
          registerKnownSecrets([bearer])
        }
      }
      registerKnownSecrets(Object.values(headers))
      out.push({ name: connectorMcpName(label, used), url: c.url, headers })
    }
  }
  return out
}

const VALID_ENV_KEY = /^[^\s=\0]{1,128}$/
const VALID_HEADER_KEY = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/
const VALID_ID = /^[\w-]{1,128}$/
const VALID_CATALOG_ID = /^[\w-]{1,64}$/

function parseSecretPatch(
  raw: unknown,
  keyPattern: RegExp,
  errCode: string,
): Record<string, string | null> | undefined {
  if (raw === undefined) return undefined
  if (!isObj(raw)) throw new ConnectorValidationError(errCode)
  const out: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim()
    if (!key) continue
    if (!keyPattern.test(key)) throw new ConnectorValidationError(errCode)
    if (v === null) out[key] = null
    else if (typeof v === 'string') out[key] = v
    else throw new ConnectorValidationError(errCode)
  }
  return out
}

function mergeSecrets(
  existing: Record<string, string> | undefined,
  patch: Record<string, string | null> | undefined,
): Record<string, string> {
  const next: Record<string, string> = { ...(existing ?? {}) }
  if (!patch) return next
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) continue // keep stored secret
    if (v === '') delete next[k] // delete stored secret
    else next[k] = v // set / replace secret
  }
  return next
}

export class ConnectorValidationError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** Creates or updates a connector. Value of null keeps a stored secret; '' deletes it. */
export function upsertConnector(dataDir: string, raw: unknown): ConnectorView {
  if (!isObj(raw)) throw new ConnectorValidationError('bad_request')
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name || name.length > 100) throw new ConnectorValidationError('name_required')
  if (raw.kind !== 'local' && raw.kind !== 'remote') throw new ConnectorValidationError('bad_kind')
  const kind: ConnectorKind = raw.kind

  let command: string | undefined
  let args: string[] | undefined
  let url: string | undefined

  if (kind === 'local') {
    command = typeof raw.command === 'string' ? raw.command.trim() : ''
    if (!command) throw new ConnectorValidationError('command_required')
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || !raw.args.every((x) => typeof x === 'string')) {
        throw new ConnectorValidationError('bad_args')
      }
      args = raw.args
    } else {
      args = []
    }
  } else {
    const u = typeof raw.url === 'string' ? raw.url.trim() : ''
    let parsed: URL
    try {
      parsed = new URL(u)
    } catch {
      throw new ConnectorValidationError('bad_url')
    }
    const okProto =
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && isLocalLoopbackHost(parsed.hostname))
    if (!okProto) {
      throw new ConnectorValidationError('bad_url')
    }
    url = u
  }

  let brand: BrandId | null | undefined
  if (raw.brand === null || raw.brand === '') {
    brand = null
  } else if (raw.brand !== undefined) {
    if (!isBrandId(raw.brand)) throw new ConnectorValidationError('bad_brand')
    brand = raw.brand
  }

  let catalogId: string | null | undefined
  if (raw.catalogId === null || raw.catalogId === '') {
    catalogId = null
  } else if (raw.catalogId !== undefined) {
    if (typeof raw.catalogId !== 'string' || !VALID_CATALOG_ID.test(raw.catalogId)) {
      throw new ConnectorValidationError('bad_request')
    }
    catalogId = raw.catalogId
  }

  let auth: ConnectorAuth | null | undefined
  if (raw.auth === null || raw.auth === '') {
    auth = null
  } else if (raw.auth !== undefined) {
    if (!isConnectorAuth(raw.auth)) throw new ConnectorValidationError('bad_request')
    auth = raw.auth
  }

  let account: string | null | undefined
  if (raw.account === null || raw.account === '') {
    account = null
  } else if (raw.account !== undefined) {
    if (typeof raw.account !== 'string') throw new ConnectorValidationError('bad_account')
    const trimmed = raw.account.trim()
    if (trimmed.length > 80) throw new ConnectorValidationError('bad_account')
    account = trimmed || null
  }

  let projects: string[] | null | undefined
  if (raw.projects === null) {
    projects = null
  } else if (raw.projects !== undefined) {
    if (!Array.isArray(raw.projects) || !raw.projects.every((x) => typeof x === 'string' && x.length > 0)) {
      throw new ConnectorValidationError('bad_projects')
    }
    projects = [...new Set(raw.projects)]
  }

  let agents: string[] | null | undefined
  if (raw.agents === null) {
    agents = null
  } else if (raw.agents !== undefined) {
    if (!Array.isArray(raw.agents) || !raw.agents.every((x) => typeof x === 'string' && x.length > 0)) {
      throw new ConnectorValidationError('bad_agents')
    }
    agents = [...new Set(raw.agents)]
  }

  const envPatch = kind === 'local' ? parseSecretPatch(raw.env, VALID_ENV_KEY, 'bad_env') : undefined
  const headerPatch = kind === 'remote' ? parseSecretPatch(raw.headers, VALID_HEADER_KEY, 'bad_header') : undefined

  const list = readStoredList(dataDir)
  const secrets = readSecrets(dataDir)

  let id: string
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || !VALID_ID.test(raw.id)) throw new ConnectorValidationError('bad_id')
    id = raw.id
  } else {
    id = randomUUID()
  }

  const idx = list.findIndex((c) => c.id === id)
  const prev = idx >= 0 ? list[idx] : undefined
  const prevSecrets = secrets[id]

  // Saved keys belong to where they were typed for: another site or another command never gets them.
  const sameTarget = kind === 'remote' ? !!prev?.url && new URL(prev.url).origin === new URL(url!).origin
    : prev?.command === command && JSON.stringify(prev?.args ?? []) === JSON.stringify(args ?? [])
  const nextEnv = kind === 'local' ? mergeSecrets(sameTarget ? prevSecrets?.env : undefined, envPatch) : {}
  const nextHeaders = kind === 'remote' ? mergeSecrets(sameTarget ? prevSecrets?.headers : undefined, headerPatch) : {}
  const keepOAuth = kind === 'remote' && prev?.url === url ? prevSecrets?.oauth : undefined
  const keepCliToken = kind === 'remote' && prev?.url === url ? prevSecrets?.cliToken : undefined
  const keepGraph = prevSecrets?.graph // the Microsoft 365 base tier's sign-in, not tied to the command

  registerKnownSecrets(Object.values(nextEnv))
  registerKnownSecrets(Object.values(nextHeaders))

  const nextSecrets: SecretsMap = { ...secrets }
  if (Object.keys(nextEnv).length || Object.keys(nextHeaders).length || keepOAuth || keepCliToken || keepGraph) {
    nextSecrets[id] = {
      ...(Object.keys(nextEnv).length ? { env: nextEnv } : {}),
      ...(Object.keys(nextHeaders).length ? { headers: nextHeaders } : {}),
      ...(keepOAuth ? { oauth: keepOAuth } : {}),
      ...(keepCliToken ? { cliToken: keepCliToken } : {}),
      ...(keepGraph ? { graph: keepGraph } : {}),
    }
  } else {
    delete nextSecrets[id]
  }

  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : (prev?.enabled ?? true)
  const finalProjects = projects !== undefined ? projects : (prev?.projects ?? null)
  const finalAgents = agents !== undefined ? agents : (prev?.agents ?? null)
  const finalBrand: BrandId | undefined = brand === undefined ? prev?.brand : (brand ?? undefined)
  const finalCatalogId: string | undefined = catalogId === undefined ? prev?.catalogId : (catalogId ?? undefined)
  const finalAuth: ConnectorAuth | undefined = auth === undefined ? prev?.auth : (auth ?? undefined)
  const finalAccount: string | undefined = account === undefined ? prev?.account : (account ?? undefined)

  // Keep lastTest if only metadata (enabled/projects/agents/name/brand/account/catalogId) changed;
  // drop if connection details changed.
  const connChanged =
    !prev ||
    prev.kind !== kind ||
    prev.command !== command ||
    JSON.stringify(prev.args ?? []) !== JSON.stringify(args ?? []) ||
    prev.url !== url ||
    (envPatch !== undefined && Object.values(envPatch).some((v) => v !== null)) ||
    (headerPatch !== undefined && Object.values(headerPatch).some((v) => v !== null))

  const isM365 = isM365Connector({ auth: finalAuth, catalogId: finalCatalogId, command, args })
  const nextM365 = prev?.m365
    ? (isM365 && connChanged ? { ...prev.m365, full: false } : prev.m365)
    : undefined
  const needsSignIn = isM365
    ? (connChanged ? (!keepGraph ? true : undefined) : (prev?.needsSignIn ? true : undefined))
    : (!connChanged && prev?.needsSignIn ? true : undefined)

  const view: ConnectorView = {
    id,
    name,
    kind,
    ...(finalBrand ? { brand: finalBrand } : {}),
    ...(finalCatalogId ? { catalogId: finalCatalogId } : {}),
    ...(finalAuth ? { auth: finalAuth } : {}),
    ...(finalAccount ? { account: finalAccount } : {}),
    ...(kind === 'local' ? { command, args } : { url }),
    env: kind === 'local' ? Object.keys(nextEnv) : [],
    headers: kind === 'remote' ? Object.keys(nextHeaders) : [],
    enabled,
    projects: finalProjects,
    agents: finalAgents,
    ...(needsSignIn ? { needsSignIn } : {}),
    ...(!connChanged && prev?.lastTest ? { lastTest: prev.lastTest } : {}),
    ...(nextM365 ? { m365: nextM365 } : {}),
  }

  const nextList = idx >= 0 ? list.map((c, i) => (i === idx ? view : c)) : [...list, view]
  // Secrets first so a crash never leaves a connector referencing missing secrets.
  writeSecrets(dataDir, nextSecrets)
  writeStoredList(dataDir, nextList)
  return decorateView(view, nextSecrets[id])
}

export function removeConnector(dataDir: string, id: string): boolean {
  const list = readStoredList(dataDir)
  const nextList = list.filter((c) => c.id !== id)
  if (nextList.length === list.length) return false
  const secrets = readSecrets(dataDir)
  if (id in secrets) {
    const nextSecrets: SecretsMap = { ...secrets }
    delete nextSecrets[id]
    writeSecrets(dataDir, nextSecrets)
  }
  writeStoredList(dataDir, nextList)
  return true
}

function recordTestResult(dataDir: string, id: string, outcome: ConnectorTestOutcome, at: number): void {
  const list = readStoredList(dataDir)
  const idx = list.findIndex((c) => c.id === id)
  if (idx < 0) return
  const lastTest: ConnectorTestResult = outcome.ok
    ? { ok: true, tools: outcome.tools, at }
    : { ok: false, error: outcome.error, ...(outcome.stage ? { stage: outcome.stage } : {}), at }
  const nextList = list.map((c, i) => (i === idx ? { ...c, lastTest } : c))
  writeStoredList(dataDir, nextList)
}

// --- connection testing (stdio + streamable HTTP) ----------------------------------------------------

const isFile = (f: string): boolean => {
  try {
    return fs.statSync(f).isFile()
  } catch {
    return false
  }
}

/** Resolves a local connector command to a Bin (resolving Windows .cmd shims and JS entries without a shell). */
export function resolveConnectorBin(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Bin {
  const hasSep = path.isAbsolute(command) || command.includes('/') || command.includes('\\')
  if (hasSep) {
    const candidates = WIN && !/\.[a-z0-9]+$/i.test(command) ? [command, `${command}.exe`, `${command}.cmd`] : [command]
    for (const file of candidates) {
      if (!isFile(file)) continue
      const resolved = toBin(file, env)
      if (resolved) {
        return {
          command: resolved.command,
          args: [...resolved.args, ...args],
          ...(resolved.env ? { env: resolved.env } : {}),
        }
      }
    }
    return { command, args: [...args] }
  }
  const found = findCli(command, { env })
  if (found) {
    return {
      command: found.command,
      args: [...found.args, ...args],
      ...(found.env ? { env: found.env } : {}),
    }
  }
  // No node on PATH (common for app-only installs): run the script on our own runtime.
  if (command === 'node') {
    return { command: process.execPath, args: [...args], ...(process.versions.electron ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {}) }
  }
  // npm's own npx.cmd / npm.cmd keep their script in a variable toBin cannot follow: run node with npm's script directly.
  if (WIN && (command === 'npx' || command === 'npm')) {
    const node = findCli('node', { env })
    const script = node ? path.join(path.dirname(node.path), 'node_modules', 'npm', 'bin', `${command}-cli.js`) : ''
    if (node && isFile(script)) return { command: node.command, args: [...node.args, script, ...args] }
  }
  return { command, args: [...args] }
}

function extractTools(result: unknown): string[] {
  if (!isObj(result) || !Array.isArray(result.tools)) return []
  return result.tools
    .map((t) => (isObj(t) && typeof t.name === 'string' ? t.name : ''))
    .filter(Boolean)
}

async function testLocalConnector(c: Connector, baseEnv: NodeJS.ProcessEnv, timeoutMs: number): Promise<ConnectorTestOutcome> {
  const secrets = new Set<string>([...knownSecrets, ...Object.values(c.env)])
  const clean = (s: string) => redact(s, secrets)
  if (!c.command) return { ok: false, error: 'missing command', stage: 'spawn' }

  const m365 = isM365Connector(c)
  const resolved = resolveConnectorBin(c.command, c.args ?? [], baseEnv)
  const bin: Bin = {
    command: resolved.command,
    args: resolved.args,
    env: { ...resolved.env, ...(m365 ? NON_INTERACTIVE_WORKIQ_ENV : {}), ...c.env },
  }

  let proc: ReturnType<typeof spawnCli>
  try {
    proc = spawnCli(bin, [], { cwd: os.tmpdir(), env: baseEnv })
  } catch (e) {
    const msg = e instanceof Error ? e.message : isObj(e) && typeof e.message === 'string' ? e.message : String(e)
    return { ok: false, error: clean(msg), stage: 'spawn' }
  }
  let stage: ConnectorTestStage = 'handshake'

  const tail = stderrTail(proc.stderr)
  const r = rpc((l) => void proc.stdin?.write(l), {
    notify: () => {},
    request: () => undefined,
  })
  if (proc.stdout) void lines(proc.stdout, (line) => {
    if (m365 && !line.trimStart().startsWith('{') && isWorkiqAuthPrompt(line)) {
      killTree(proc)
      failAll('needs_sign_in')
      return
    }
    r.feed(line)
  })
  if (m365 && proc.stderr) {
    let errBuf = ''
    proc.stderr.on('data', (chunk: Buffer) => {
      if (errBuf.length < 16_384) errBuf += chunk.toString('utf8')
      if (isWorkiqAuthPrompt(errBuf)) {
        killTree(proc)
        failAll('needs_sign_in')
      }
    })
  }

  let closed = false
  let closedError: string | null = null
  const failAll = (why: string) => {
    if (closed) return
    closed = true
    closedError = why
    r.close(why)
  }
  proc.on('error', (err) => {
    if (stage === 'handshake') stage = 'spawn'
    failAll(err.message)
  })
  proc.on('close', (code, signal) => {
    const errOut = tail().trim()
    failAll(errOut || `process exited (${code ?? signal ?? 'unknown'})`)
  })

  const deadline = Date.now() + timeoutMs
  const left = () => Math.max(1, deadline - Date.now())
  const timer = setTimeout(() => {
    killTree(proc)
    failAll(`timed out after ${Math.round(timeoutMs / 1000)}s`)
  }, timeoutMs)
  timer.unref()

  try {
    await r.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: BRAND.id, version: pkg.version },
      },
      left(),
    )
    if (closedError) throw new Error(closedError)
    stage = 'tools'
    r.notify('notifications/initialized')
    const res = await r.request<unknown>('tools/list', {}, left())
    return { ok: true, tools: extractTools(res) }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const errOut = tail().trim()
    const detail = errOut && !msg.includes(errOut) ? `${msg}\n${errOut}` : msg
    return { ok: false, error: clean(detail), stage: closedError === 'needs_sign_in' ? 'auth' : stage }
  } finally {
    clearTimeout(timer)
    closed = true
    r.close()
    proc.stdin?.end()
    killTree(proc)
  }
}

async function readFirstSseJson(body: Response['body'], expectedId: number): Promise<unknown> {
  if (!body) throw new Error('empty SSE response')
  const reader = body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let data: string[] = []
  let firstEvent: unknown = undefined
  let hasFirst = false
  try {
    const flushEvent = (): unknown | undefined => {
      if (!data.length) return undefined
      const raw = data.join('\n')
      data = []
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return undefined
      }
      if (!hasFirst) {
        hasFirst = true
        firstEvent = parsed
      }
      if (isObj(parsed) && (parsed.id === expectedId || 'result' in parsed || 'error' in parsed)) {
        return parsed
      }
      return undefined
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (value) buf += dec.decode(value, { stream: true })
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        if (line === '') {
          const found = flushEvent()
          if (found !== undefined) return found
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''))
        }
      }
      if (done) {
        const rest = buf.replace(/\r$/, '')
        if (rest.startsWith('data:')) data.push(rest.slice(5).replace(/^ /, ''))
        const found = flushEvent()
        if (found !== undefined) return found
        if (hasFirst) return firstEvent
        throw new Error('SSE stream ended without a JSON-RPC event')
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function testRemoteConnector(c: Connector, timeoutMs: number): Promise<ConnectorTestOutcome> {
  const secrets = new Set<string>([...knownSecrets, ...Object.values(c.headers)])
  const clean = (s: string) => redact(s, secrets)
  if (!c.url) return { ok: false, error: 'missing url', stage: 'handshake' }
  let stage: ConnectorTestStage = 'handshake'

  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)
  timer.unref()

  const baseHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(c.headers)) {
    const low = k.toLowerCase()
    if (low === 'content-type' || low === 'accept') continue
    baseHeaders[k] = v
  }
  baseHeaders['content-type'] = 'application/json'
  baseHeaders['accept'] = 'application/json, text/event-stream'

  const post = async (
    payload: Record<string, unknown>,
    sessionId?: string,
    protocol?: string,
  ): Promise<{ msg: unknown; sessionId?: string }> => {
    const res = await fetch(c.url!, {
      method: 'POST',
      signal: ctl.signal,
      headers: { ...baseHeaders, ...(sessionId ? { 'mcp-session-id': sessionId } : {}), ...(protocol ? { 'mcp-protocol-version': protocol } : {}) },
      body: JSON.stringify(payload),
    })
    const nextSession = res.headers.get('mcp-session-id') ?? sessionId
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) stage = 'auth'
      const body = (await res.text().catch(() => '')).slice(0, 500)
      throw new Error(`HTTP ${res.status}${body ? `: ${body}` : ''}`)
    }
    if (res.status === 202) return { msg: undefined, sessionId: nextSession }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('text/event-stream')) {
      const id = typeof payload.id === 'number' ? payload.id : -1
      return { msg: await readFirstSseJson(res.body, id), sessionId: nextSession }
    }
    const text = await res.text()
    if (!text.trim()) return { msg: undefined, sessionId: nextSession }
    return { msg: JSON.parse(text) as unknown, sessionId: nextSession }
  }

  const unwrap = (msg: unknown): unknown => {
    if (!isObj(msg)) throw new Error('invalid JSON-RPC response')
    if (isObj(msg.error)) {
      throw new Error(typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error))
    }
    return msg.result
  }

  try {
    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: BRAND.id, version: pkg.version },
      },
    })
    const hello = unwrap(init.msg)
    const protocol = isObj(hello) && typeof hello.protocolVersion === 'string' ? hello.protocolVersion : undefined
    stage = 'tools'
    // Best-effort initialized notification for strict Streamable HTTP servers.
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, init.sessionId, protocol).catch(() => {})
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, init.sessionId, protocol)
    return { ok: true, tools: extractTools(unwrap(list.msg)) }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: clean(msg), stage }
  } finally {
    clearTimeout(timer)
  }
}

export async function testConnector(
  c: Connector,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ConnectorTestOutcome> {
  const timeoutMs = opts.timeoutMs ?? TEST_TIMEOUT_MS
  if (c.kind === 'local') return testLocalConnector(c, opts.env ?? process.env, timeoutMs)
  return testRemoteConnector(c, timeoutMs)
}

// --- local HTTP routes -------------------------------------------------------------------------------

function resolveRedirectUri(c: RouteCtx, req: http.IncomingMessage): string | undefined {
  const base = c.baseUrl?.()
  if (base) {
    try {
      const parsed = new URL(base)
      const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
      return `http://127.0.0.1:${port}/oauth/callback`
    } catch { /* fall through */ }
  }
  const host = String(req.headers.host ?? '')
  const m = /:(\d+)$/.exec(host)
  if (m?.[1]) return `http://127.0.0.1:${m[1]}/oauth/callback`
  return undefined
}

export const connectorRoutes: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/connectors$/,
    async run(c) {
      // m365Base: the Microsoft 365 base tier can be used (our app id is set); the UI hides it otherwise.
      return { status: 200, body: { connectors: listConnectors(c.dirs.data), m365Base: c.m365?.baseAvailable() ?? false } }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors\/m365\/recheck$/,
    async run(c, _req, _url, _m, body) {
      // "Verificar de novo": explicit user click -> interactive Work IQ check + Graph capability probe.
      const id = isObj(body) && typeof body.id === 'string' ? body.id : ''
      if (!id) return { status: 400, body: { error: 'bad_id' } }
      const conn = getConnector(c.dirs.data, id)
      if (!conn || conn.auth !== 'app') return { status: 404, body: { error: 'not_found' } }
      if (!c.m365) return { status: 503, body: { error: 'unavailable' } }
      return { status: 200, body: await c.m365.recheck(id, true) }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors$/,
    async run(c, _req, _url, _m, body) {
      try {
        const connector = upsertConnector(c.dirs.data, body)
        return { status: 200, body: { connector } }
      } catch (e) {
        if (e instanceof ConnectorValidationError) return { status: 400, body: { error: e.code } }
        throw e
      }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors\/remove$/,
    async run(c, _req, _url, _m, body) {
      const id = isObj(body) && typeof body.id === 'string' ? body.id : ''
      if (!id) return { status: 400, body: { error: 'bad_id' } }
      const prevOAuth = readSecrets(c.dirs.data)[id]?.oauth
      // Delete local secrets and metadata first, then best-effort RFC 7009 revocation.
      if (!removeConnector(c.dirs.data, id)) return { status: 404, body: { error: 'not_found' } }
      c.oauth?.cancelTimer(id)
      c.ghLogin?.cancelConnector(id)
      c.m365?.cancel(id)
      if (prevOAuth && c.oauth) await c.oauth.revokeTokens(prevOAuth)
      return { status: 200, body: { ok: true } }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors\/test$/,
    async run(c, _req, _url, _m, body) {
      const id = isObj(body) && typeof body.id === 'string' ? body.id : ''
      if (!id) return { status: 400, body: { error: 'bad_id' } }
      const initial = getConnector(c.dirs.data, id)
      if (!initial) return { status: 404, body: { error: 'not_found' } }
      const hasOAuth = Boolean(readSecrets(c.dirs.data)[id]?.oauth)
      if (isM365Connector(initial)) {
        if (initial.needsSignIn || (!initial.m365?.full && !readGraphTokens(c.dirs.data, id))) {
          const outcome: ConnectorTestOutcome = { ok: false, error: 'needs_sign_in', stage: 'auth' }
          recordTestResult(c.dirs.data, id, outcome, c.now())
          return { status: 200, body: outcome }
        }
        if (!initial.m365?.full && c.m365) {
          // Only the base tier works: the test is a Graph call, not Work IQ's server.
          const outcome = await c.m365.test(id)
          recordTestResult(c.dirs.data, id, outcome, c.now())
          return { status: 200, body: outcome }
        }
      }
      if (c.oauth && (hasOAuth || initial.auth === 'oauth')) {
        const refreshed = await c.oauth.refreshIfNeeded(id)
        if (refreshed.needsSignIn) {
          const outcome: ConnectorTestOutcome = { ok: false, error: refreshed.error || 'needs_sign_in', stage: 'auth' }
          recordTestResult(c.dirs.data, id, outcome, c.now())
          return { status: 200, body: outcome }
        }
      } else if (c.ghLogin && initial.auth === 'cli') {
        const refreshed = await c.ghLogin.refreshToken(id)
        if (refreshed.needsSignIn) {
          const outcome: ConnectorTestOutcome = { ok: false, error: refreshed.error || 'needs_sign_in', stage: 'auth' }
          recordTestResult(c.dirs.data, id, outcome, c.now())
          return { status: 200, body: outcome }
        }
      }
      const conn = getConnector(c.dirs.data, id)
      if (!conn) return { status: 404, body: { error: 'not_found' } }
      let outcome = await testConnector(conn)
      const refused = () => !outcome.ok && outcome.stage === 'auth' && /^HTTP 401\b/.test(outcome.error ?? '')
      if (c.oauth && hasOAuth && refused()) {
        // The service ended this login before its time: renew it once, and only then ask for a new sign-in.
        const renewed = await c.oauth.refreshIfNeeded(id, { force: true })
        if (renewed.refreshed) outcome = await testConnector(getConnector(c.dirs.data, id) ?? conn)
        if (renewed.ok && refused()) {
          c.oauth.cancelTimer(id)
          setConnectorNeedsSignIn(c.dirs.data, id, true)
        }
      }
      if (isM365Connector(conn) && !outcome.ok && (outcome.error === 'needs_sign_in' || isWorkiqAuthPrompt(outcome.error))) {
        markWorkiqExpired(c.dirs.data, id, c.now())
        outcome = { ok: false, error: 'needs_sign_in', stage: 'auth' }
      }
      recordTestResult(c.dirs.data, id, outcome, c.now())
      return { status: 200, body: outcome }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors\/cli-signin\/cancel$/,
    async run(c, _req, _url, _m, body) {
      const id = isObj(body) && typeof body.id === 'string' ? body.id : ''
      if (!id) return { status: 400, body: { error: 'bad_id' } }
      c.ghLogin?.cancelSignIn(id)
      c.m365?.cancel(id)
      return { status: 200, body: { ok: true } }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors\/cli-signin$/,
    async run(c, _req, _url, _m, body) {
      const id = isObj(body) && typeof body.id === 'string' ? body.id : ''
      if (!id) return { status: 400, body: { error: 'bad_id' } }
      const conn = getConnector(c.dirs.data, id)
      if (!conn) return { status: 404, body: { error: 'not_found' } }
      if (conn.auth === 'app') {
        // Microsoft 365 (Graph sign-in, then Work IQ): flagged until one tier works, so agents never get a half-connected one.
        if (!c.m365) return { status: 503, body: { error: 'unavailable' } }
        setConnectorNeedsSignIn(c.dirs.data, id, true)
        return { status: 200, body: await c.m365.start(id) }
      }
      if (!c.ghLogin) return { status: 503, body: { error: 'unavailable' } }
      const status = await c.ghLogin.startSignIn(id)
      return { status: 200, body: status }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/connectors\/cli-signin\/([^/]+)$/,
    async run(c, _req, _url, m) {
      if (!c.ghLogin && !c.m365) return { status: 503, body: { error: 'unavailable' } }
      const status = c.m365?.status(m[1]!) ?? c.ghLogin?.getStatus(m[1]!) ?? null
      if (!status) return { status: 404, body: { error: 'not_found' } }
      return { status: 200, body: status }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors\/signin\/cancel$/,
    async run(c, _req, _url, _m, body) {
      const flowId = isObj(body) && typeof body.flowId === 'string' ? body.flowId : ''
      if (!flowId) return { status: 400, body: { error: 'bad_id' } }
      c.oauth?.cancelFlow(flowId)
      return { status: 200, body: { ok: true } }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors\/signin$/,
    async run(c, req, _url, _m, body) {
      const id = isObj(body) && typeof body.id === 'string' ? body.id : ''
      if (!id) return { status: 400, body: { error: 'bad_id' } }
      if (!c.oauth) return { status: 503, body: { error: 'unavailable' } }
      try {
        const started = await c.oauth.startSignIn(id, resolveRedirectUri(c, req))
        return { status: 200, body: started }
      } catch (e) {
        if (e instanceof OAuthError) {
          const status = e.code === 'not_found' ? 404 : e.code === 'bad_url' || e.code === 'unsafe_url' ? 400 : 502
          return { status, body: { error: e.code, text: e.message } }
        }
        throw e
      }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/connectors\/signin\/([^/]+)$/,
    async run(c, _req, _url, m) {
      if (!c.oauth) return { status: 503, body: { error: 'unavailable' } }
      const status = c.oauth.getFlowStatus(m[1]!)
      if (!status) return { status: 404, body: { error: 'not_found' } }
      return { status: 200, body: status }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/connectors\/signout$/,
    async run(c, _req, _url, _m, body) {
      const id = isObj(body) && typeof body.id === 'string' ? body.id : ''
      if (!id) return { status: 400, body: { error: 'bad_id' } }
      const existing = getConnector(c.dirs.data, id)
      if (!existing) return { status: 404, body: { error: 'not_found' } }
      if (existing.auth === 'app') {
        // ponytail: Work IQ keeps its own session; we drop our Graph tokens and stop handing either tier to agents.
        c.m365?.cancel(id)
        writeGraphTokens(c.dirs.data, id, null)
        if (existing.m365) setConnectorM365(c.dirs.data, id, { caps: [], full: false })
        setConnectorNeedsSignIn(c.dirs.data, id, true)
      } else if (existing.auth === 'cli') {
        if (c.ghLogin) {
          c.ghLogin.clearToken(id, true)
        } else {
          createConnectorCliTokenStore(c.dirs.data).clearCliToken(id, true)
        }
      } else if (c.oauth) {
        await c.oauth.revokeAndClear(id, true)
      } else {
        createConnectorOAuthStore(c.dirs.data).clearTokens(id, true)
      }
      return { status: 200, body: { ok: true } }
    },
  },
]
