// Configurações → IA → Conectores: store-style catalog of MCP servers (OAuth browser sign-in,
// GitHub CLI, local HTTP, and manual command/URL), in-page detail view with interactive prompt
// examples, multiple accounts per service, and per-bot access control.
// Secrets and tokens are write-only: the UI only ever receives env/header key names and status flags.
import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { drafts, newDraftKey, withText } from '../../shared/chat/drafts.js'
import {
  CONNECTOR_CATALOG,
  CONNECTOR_CATEGORIES,
  catalogEntryById,
  connectorStatus,
  type CatalogEntry,
  type ConnectorTestStage,
  type ConnectorCategory,
} from '../../shared/connectorCatalog.js'
import type { Key } from '../../shared/i18n/index.js'
import { M365_CAP_IDS, type M365Cap } from '../../shared/m365.js'
import type { AgentView } from '../../shared/views.js'
import { BotAvatar, parsePersona } from './BotAvatar.js'
import { BRANDS, type BrandId } from './brandIcons.js'
import { enc, getJson, postJson, useEngineState } from './engine.js'
import { useT } from './i18n.js'
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  MoreIcon,
  PlugIcon,
  PlusIcon,
  ProviderMark,
  SearchIcon,
  WizardMark,
  XIcon,
} from './icons.js'
import { Switch } from './Settings.js'
import { SourceControlSection } from './SourceControl.js'
import { errorKey } from './status.js'
import { copyText, useScope } from './store.js'
import './connectors.css'

type ConnectorKind = 'local' | 'remote'
type ConnectorAuth = 'oauth' | 'cli' | 'key' | 'local' | 'manual' | 'app'

interface ConnectorTestResult {
  ok: boolean
  tools?: string[]
  error?: string
  stage?: ConnectorTestStage
  at: number
}

interface ConnectorView {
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
  m365?: { caps: M365Cap[]; full: boolean; checkedAt?: number } // Microsoft 365's two tiers
}

type TestOutcome = { ok: true; tools: string[] } | { ok: false; error: string; stage?: ConnectorTestStage }

const STAGE_KEYS = {
  spawn: 'conn.stage.spawn',
  handshake: 'conn.stage.handshake',
  auth: 'conn.stage.auth',
  tools: 'conn.stage.tools',
} as const satisfies Record<ConnectorTestStage, Key>

const testErrorText = (t: ReturnType<typeof useT>, r: { error?: string; stage?: ConnectorTestStage }): string => {
  const error = r.error === 'needs_sign_in' ? t('conn.needsSignIn') : r.error || t('conn.testError')
  return r.stage ? `${t(STAGE_KEYS[r.stage])} ${error}` : error
}
type FlowStatus = { phase: 'waiting' | 'done' | 'failed' | 'expired'; error?: string }
type CliFlowStatus = { phase: 'waiting' | 'done' | 'failed' | 'missing'; code?: string; error?: string; url?: string }

interface ActiveFlow {
  flowId: string
  connectorId: string
  catalogId?: string
  createdFresh: boolean
  handsTo?: string // a server the person typed: the host that gets the permission, shown while waiting
}

interface ActiveCliFlow {
  connectorId: string
  catalogId?: string
  createdFresh: boolean
  code?: string
  app?: boolean // the server's own sign-in (Microsoft 365), not the GitHub CLI
}

interface SecretRow {
  rowId: string
  key: string
  value: string
  stored: boolean
}

interface ManualFormState {
  mode: 'manual'
  id: string | null
  brand?: BrandId
  catalogId?: string
  name: string
  account: string
  kind: ConnectorKind
  command: string
  argsText: string
  url: string
  rows: SecretRow[]
  origKeys: string[]
  scopeAll: boolean
  projects: string[]
  agents: string[] | null
  enabled: boolean
}

interface LocalFormState {
  mode: 'local'
  id: string | null
  entry: CatalogEntry & { connect: Extract<CatalogEntry['connect'], { kind: 'local' }> }
  url: string
  account: string
  scopeAll: boolean
  projects: string[]
  agents: string[] | null
  enabled: boolean
}

type DialogState = ManualFormState | LocalFormState

const GH_INSTALL_URL = 'https://cli.github.com'

const ERR_KEYS: Record<string, Key> = {
  name_required: 'conn.err.name_required',
  command_required: 'conn.err.command_required',
  bad_url: 'conn.err.bad_url',
  bad_env: 'conn.err.bad_env',
  bad_header: 'conn.err.bad_header',
  bad_agents: 'conn.err.bad_agents',
  bad_account: 'conn.err.bad_account',
  bad_brand: 'conn.err.bad_brand',
  timeout: 'conn.err.timeout',
  network_error: 'conn.err.network_error',
  other_issuer: 'conn.err.other_issuer',
  access_denied: 'conn.err.access_denied',
  no_copilot: 'conn.noCopilot',
  needs_node: 'conn.needsNode',
  not_allowed: 'conn.notAllowed',
}

const M365_CAP_KEYS: Record<M365Cap, Key> = {
  mail: 'conn.m365Cap.mail',
  send: 'conn.m365Cap.send',
  calendar: 'conn.m365Cap.calendar',
  chats: 'conn.m365Cap.chats',
  channels: 'conn.m365Cap.channels',
  files: 'conn.m365Cap.files',
  sites: 'conn.m365Cap.sites',
}

const CAT_KEYS: Record<ConnectorCategory, Key> = {
  Produtividade: 'conn.cat.Produtividade',
  Desenvolvimento: 'conn.cat.Desenvolvimento',
  Design: 'conn.cat.Design',
  Negócios: 'conn.cat.Negócios',
  Comunicação: 'conn.cat.Comunicação',
}

const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

function brandInfo(brand?: string): { hex: string; dark: boolean; d: string } | undefined {
  return brand && brand in BRANDS ? BRANDS[brand as BrandId] : undefined
}

function heroGradient(brand?: string): string {
  const hex = brandInfo(brand)?.hex ?? '#4a5568'
  return `linear-gradient(120deg, color-mix(in srgb, ${hex} 55%, #1b1b1f), color-mix(in srgb, ${hex} 25%, #6b3fa0) 60%, color-mix(in srgb, ${hex} 40%, #c2662d))`
}

function ConnectorLogo({ brand, size = 'md' }: { brand?: string; size?: 'xl' | 'md' | 'sm' | 'xs' }) {
  const b = brandInfo(brand)
  const iconSize = size === 'xl' ? 28 : size === 'md' ? 24 : size === 'sm' ? 18 : 14
  if (!b) {
    return (
      <span className={`conn-tile conn-tile-${size}`} aria-hidden="true">
        <PlugIcon size={iconSize} />
      </span>
    )
  }
  const fill = b.dark ? 'var(--text)' : b.hex
  return (
    <span
      className={`conn-tile conn-tile-${size}`}
      style={{ background: `color-mix(in srgb, ${fill} 12%, var(--surface-raised))` }}
      aria-hidden="true"
    >
      <svg width={iconSize} height={iconSize} viewBox="0 0 24 24">
        <path d={b.d} fill={fill} />
      </svg>
    </span>
  )
}

function PromptChipIcon({ brand }: { brand?: string }) {
  const b = brandInfo(brand)
  if (!b) return <PlugIcon size={13} />
  const fill = b.dark ? 'var(--text)' : b.hex
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true">
      <path d={b.d} fill={fill} />
    </svg>
  )
}

/** Splits an argument string by whitespace while honoring single and double quotes (preserving Windows backslashes). */
function splitArgs(input: string): string[] {
  const out: string[] = []
  let cur = ''
  let inToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === '\\' && quote === '"' && input[i + 1] === '"') {
        cur += '"'
        i++
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
    } else if (/\s/.test(ch)) {
      if (inToken) {
        out.push(cur)
        cur = ''
        inToken = false
      }
    } else {
      cur += ch
      inToken = true
    }
  }
  if (inToken) out.push(cur)
  return out
}

function joinArgs(args: readonly string[]): string {
  return args
    .map((a) => (a === '' || /[\s"']/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(' ')
}

let rowSeq = 0
const nextRowId = () => `r-${++rowSeq}`

function blankManualForm(cat?: CatalogEntry): ManualFormState {
  const brand = cat?.brand && cat.brand in BRANDS ? (cat.brand as BrandId) : undefined
  return {
    mode: 'manual',
    id: null,
    brand,
    catalogId: cat?.id,
    name: cat && cat.id !== 'custom' ? cat.name : '',
    account: '',
    kind: 'local',
    command: '',
    argsText: '',
    url: '',
    rows: [],
    origKeys: [],
    scopeAll: true,
    projects: [],
    agents: null,
    enabled: true,
  }
}

function dialogFromConnector(c: ConnectorView): DialogState {
  const entry = c.catalogId ? catalogEntryById(c.catalogId) : undefined
  if (c.auth === 'local' && entry && entry.connect.kind === 'local') {
    const localEntry = entry as CatalogEntry & { connect: Extract<CatalogEntry['connect'], { kind: 'local' }> }
    return {
      mode: 'local',
      id: c.id,
      entry: localEntry,
      url: c.url ?? localEntry.connect.url,
      account: c.account ?? '',
      scopeAll: c.projects === null,
      projects: c.projects ? [...c.projects] : [],
      agents: c.agents ? [...c.agents] : null,
      enabled: c.enabled,
    }
  }
  const keys = c.kind === 'local' ? c.env : c.headers
  return {
    mode: 'manual',
    id: c.id,
    brand: c.brand,
    catalogId: c.catalogId,
    name: c.name,
    account: c.account ?? '',
    kind: c.kind,
    command: c.command ?? '',
    argsText: joinArgs(c.args ?? []),
    url: c.url ?? '',
    rows: keys.map((k) => ({ rowId: nextRowId(), key: k, value: '', stored: true })),
    origKeys: [...keys],
    scopeAll: c.projects === null,
    projects: c.projects ? [...c.projects] : [],
    agents: c.agents ? [...c.agents] : null,
    enabled: c.enabled,
  }
}

function buildSecretPatch(rows: readonly SecretRow[], origKeys: readonly string[]): Record<string, string | null> {
  const patch: Record<string, string | null> = {}
  for (const k of origKeys) patch[k] = ''
  for (const r of rows) {
    const k = r.key.trim()
    if (!k) continue
    if (r.value !== '') patch[k] = r.value
    else if (r.stored) patch[k] = null
  }
  return patch
}

function matchesCatalog(c: ConnectorView, entry: CatalogEntry): boolean {
  if (c.catalogId) return c.catalogId === entry.id
  if (entry.brand && c.brand === entry.brand) return true
  return false
}

function kindChipKey(c: ConnectorView): Key {
  if (c.auth === 'oauth') return 'conn.chipOAuth'
  if (c.auth === 'cli') return 'conn.chipCli'
  if (c.auth === 'app') return 'conn.chipApp'
  if (c.auth === 'key') return 'conn.chipKey'
  if (c.auth === 'local') return 'conn.chipLocal'
  if (c.kind === 'local') return 'conn.chipCommand'
  return 'conn.kindRemote'
}

type T = ReturnType<typeof useT>
const itemText = (t: T, id: string, part: 'name' | 'desc' | 'about' | 'prompts' | 'help' | 'note'): string => t(`conn.item.${id}.${part}` as Key)
const catalogName = (t: T, e: CatalogEntry): string => (e.id === 'atlassian' || e.id === 'custom' ? itemText(t, e.id, 'name') : e.name)
const catalogAbout = (t: T, e: CatalogEntry): string =>
  itemText(t, e.id, 'about') + (e.connect.kind === 'oauth' ? ` ${t('conn.item.oauthNote')}` : '')

function catalogKindKey(entry: CatalogEntry): Key {
  if (entry.connect.kind === 'oauth') return 'conn.chipOAuth'
  if (entry.connect.kind === 'cli') return 'conn.chipCli'
  if (entry.connect.kind === 'local') return 'conn.chipLocal'
  if (entry.connect.kind === 'app') return 'conn.chipApp'
  return 'conn.chipCommand'
}

function buildMetadataPayload(c: ConnectorView, overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    ...(c.brand ? { brand: c.brand } : {}),
    ...(c.catalogId ? { catalogId: c.catalogId } : {}),
    ...(c.auth ? { auth: c.auth } : {}),
    ...(c.account !== undefined ? { account: c.account } : {}),
    ...(c.kind === 'local' ? { command: c.command ?? '', args: c.args ?? [] } : { url: c.url ?? '' }),
    enabled: c.enabled,
    projects: c.projects,
    agents: c.agents,
    ...overrides,
  }
}

function formatHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '')
  } catch {
    return rawUrl
  }
}

export function Connectors() {
  const t = useT()
  const scope = useScope()
  const engine = useEngineState()
  const projects = (engine?.projects ?? []).filter((p) => !p.archived)
  const agents = (engine?.agents ?? []).filter((a) => !a.archived)
  const [list, setList] = useState<ConnectorView[]>([])
  const [m365Base, setM365Base] = useState(false) // Microsoft 365's base tier is offered (our app id is set)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [renaming, setRenaming] = useState<ConnectorView | null>(null)
  const [busy, setBusy] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [dialogTest, setDialogTest] = useState<TestOutcome | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [activeFlow, setActiveFlow] = useState<ActiveFlow | null>(null)
  const [activeCliFlow, setActiveCliFlow] = useState<ActiveCliFlow | null>(null)
  const [cliMissingTarget, setCliMissingTarget] = useState<string | null>(null)
  const [flowError, setFlowError] = useState<{ targetId: string; message: string } | null>(null)
  const [copiedCode, setCopiedCode] = useState(false)

  const activeFlowRef = useRef<ActiveFlow | null>(null)
  activeFlowRef.current = activeFlow
  const activeCliFlowRef = useRef<ActiveCliFlow | null>(null)
  activeCliFlowRef.current = activeCliFlow

  const reload = async () => {
    const r = await getJson<{ connectors: ConnectorView[]; m365Base?: boolean }>('/api/connectors')
    if (r.body) {
      setList(r.body.connectors)
      setM365Base(r.body.m365Base === true)
    }
  }

  useEffect(() => {
    let alive = true
    void getJson<{ connectors: ConnectorView[]; m365Base?: boolean }>('/api/connectors').then((r) => {
      if (!alive || !r.body) return
      setList(r.body.connectors)
      setM365Base(r.body.m365Base === true)
    })
    return () => {
      alive = false
    }
  }, [])

  // Back to catalog list on Esc when viewing a detail page (unless a modal dialog is open).
  useEffect(() => {
    if (!selectedId || dialog || renaming) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setSelectedId(null)
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [selectedId, dialog, renaming])

  // Poll the active OAuth sign-in flow every 1.5 s; stop immediately on unmount or settlement.
  useEffect(() => {
    if (!activeFlow) return
    let alive = true
    const current = activeFlow
    const poll = async () => {
      const r = await getJson<FlowStatus>(`/api/connectors/signin/${enc(current.flowId)}`)
      if (!alive || activeFlowRef.current?.flowId !== current.flowId) return
      if (!r.body) {
        if (r.status === 404) {
          setActiveFlow(null)
          if (current.createdFresh) {
            await postJson('/api/connectors/remove', { id: current.connectorId })
          }
          await reload()
        }
        return
      }
      if (r.body.phase === 'waiting') return
      setActiveFlow(null)
      if (r.body.phase === 'done') {
        setFlowError(null)
        await reload()
        return
      }
      if (current.createdFresh) {
        await postJson('/api/connectors/remove', { id: current.connectorId })
      }
      const message =
        r.body.phase === 'expired'
          ? t('conn.oauthExpired')
          : r.body.error && r.body.error !== 'cancelled'
            ? errText(r.body.error, r.body.error)
            : t('conn.oauthFailed')
      setFlowError({ targetId: current.catalogId ?? current.connectorId, message })
      await reload()
    }
    let timer: ReturnType<typeof setInterval> | null = null
    const start = () => {
      if (timer !== null || document.visibilityState !== 'visible') return
      timer = setInterval(() => {
        void poll()
      }, 1500)
    }
    const stop = () => {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    }
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void poll()
        start()
      } else {
        stop()
      }
    }
    start()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      alive = false
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [activeFlow, t])

  // Poll the active GitHub CLI sign-in flow every 1.5 s.
  useEffect(() => {
    if (!activeCliFlow) return
    let alive = true
    const current = activeCliFlow
    const poll = async () => {
      const r = await getJson<CliFlowStatus>(`/api/connectors/cli-signin/${enc(current.connectorId)}`)
      if (!alive || activeCliFlowRef.current?.connectorId !== current.connectorId) return
      if (!r.body) {
        if (r.status === 404) {
          setActiveCliFlow(null)
          if (current.createdFresh) {
            await postJson('/api/connectors/remove', { id: current.connectorId })
          }
          await reload()
        }
        return
      }
      if (r.body.phase === 'waiting') {
        if (r.body.code && r.body.code !== current.code) {
          setActiveCliFlow((prev) => (prev && prev.connectorId === current.connectorId ? { ...prev, code: r.body!.code } : prev))
        }
        return
      }
      setActiveCliFlow(null)
      if (r.body.phase === 'done') {
        setFlowError(null)
        setCliMissingTarget(null)
        await reload()
        return
      }
      if (current.createdFresh) {
        await postJson('/api/connectors/remove', { id: current.connectorId })
      }
      if (r.body.phase === 'missing') {
        setCliMissingTarget(current.catalogId ?? current.connectorId)
        await reload()
        return
      }
      setFlowError({
        targetId: current.catalogId ?? current.connectorId,
        message: signInError(r.body.error, current.app),
      })
      await reload()
    }
    let timer: ReturnType<typeof setInterval> | null = null
    const start = () => {
      if (timer !== null || document.visibilityState !== 'visible') return
      timer = setInterval(() => {
        void poll()
      }, 1500)
    }
    const stop = () => {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    }
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void poll()
        start()
      } else {
        stop()
      }
    }
    start()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      alive = false
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [activeCliFlow, t])

  const signInBusy = activeFlow !== null || activeCliFlow !== null

  const errText = (code: string, fallbackText?: string): string => {
    if (code in ERR_KEYS) return t(ERR_KEYS[code]!)
    if (fallbackText) return fallbackText
    return t(errorKey(code))
  }
  // A known code in plain words; anything else is the sign-in's own message (shown as is, so a refusal is never hidden).
  function signInError(error: string | undefined, app?: boolean): string {
    if (error && error in ERR_KEYS) return t(ERR_KEYS[error]!)
    return error || t(app ? 'conn.appFailed' : 'conn.cliFailed')
  }

  const closeDialog = () => {
    setDialog(null)
    setDialogTest(null)
    setErr(null)
  }

  const startOAuthForCatalog = async (entry: CatalogEntry) => {
    if (entry.connect.kind !== 'oauth' || busy || signInBusy) return
    setBusy(true)
    setErr(null)
    setFlowError(null)
    const created = await postJson<{ connector: ConnectorView }>('/api/connectors', {
      name: catalogName(t, entry),
      kind: 'remote',
      brand: entry.brand,
      catalogId: entry.id,
      auth: 'oauth',
      url: entry.connect.url,
      enabled: true,
      projects: null,
      agents: null,
    })
    if (!created.body) {
      setBusy(false)
      setFlowError({ targetId: entry.id, message: errText(created.code ?? 'offline', created.text) })
      return
    }
    const connectorId = created.body.connector.id
    const started = await postJson<{ flowId: string; url: string }>('/api/connectors/signin', { id: connectorId })
    setBusy(false)
    if (!started.body) {
      await postJson('/api/connectors/remove', { id: connectorId })
      setFlowError({ targetId: entry.id, message: errText(started.code ?? 'offline', started.text) })
      return
    }
    setActiveFlow({
      flowId: started.body.flowId,
      connectorId,
      catalogId: entry.id,
      createdFresh: true,
    })
    window.open(started.body.url, '_blank', 'noopener,noreferrer')
  }

  const startOAuthForExisting = async (c: ConnectorView) => {
    if (busy || signInBusy) return
    setBusy(true)
    setErr(null)
    setFlowError(null)
    const started = await postJson<{ flowId: string; url: string; handsTo: string; otherHosts?: { login: string; token: string } }>('/api/connectors/signin', { id: c.id })
    setBusy(false)
    if (!started.body) {
      setFlowError({ targetId: c.id, message: errText(started.code ?? 'offline', started.text) })
      return
    }
    // An address of our own catalog needs no question; any other server says itself where its login goes.
    const known = c.catalogId ? catalogEntryById(c.catalogId)?.connect : undefined
    const ours = known?.kind === 'oauth' && known.url === c.url
    if (started.body.otherHosts && !ours
      && !confirm(t('conn.otherHostsAsk', { name: c.name, ...started.body.otherHosts }))) {
      await postJson('/api/connectors/signin/cancel', { flowId: started.body.flowId })
      return
    }
    setActiveFlow({
      flowId: started.body.flowId,
      connectorId: c.id,
      createdFresh: false,
      ...(!ours && { handsTo: started.body.handsTo }),
    })
    window.open(started.body.url, '_blank', 'noopener,noreferrer')
  }

  // GitHub CLI login, or a local server's own sign-in (Microsoft 365): same flow, polled the same way.
  const startCliSignInForCatalog = async (entry: CatalogEntry) => {
    const c = entry.connect
    if ((c.kind !== 'cli' && c.kind !== 'app') || busy || signInBusy) return
    const app = c.kind === 'app'
    setBusy(true)
    setErr(null)
    setFlowError(null)
    setCliMissingTarget(null)
    const created = await postJson<{ connector: ConnectorView }>('/api/connectors', {
      name: catalogName(t, entry),
      brand: entry.brand,
      catalogId: entry.id,
      ...(c.kind === 'app'
        ? { kind: 'local', auth: 'app', command: c.command, args: [...c.args] }
        : { kind: 'remote', auth: 'cli', url: c.url }),
      enabled: true,
      projects: null,
      agents: null,
    })
    if (!created.body) {
      setBusy(false)
      setFlowError({ targetId: entry.id, message: errText(created.code ?? 'offline', created.text) })
      return
    }
    const connectorId = created.body.connector.id
    const started = await postJson<CliFlowStatus>('/api/connectors/cli-signin', { id: connectorId })
    setBusy(false)
    if (!started.body) {
      await postJson('/api/connectors/remove', { id: connectorId })
      setFlowError({ targetId: entry.id, message: errText(started.code ?? 'offline', started.text) })
      return
    }
    if (started.body.phase === 'done') {
      await reload()
      return
    }
    if (started.body.phase === 'missing') {
      await postJson('/api/connectors/remove', { id: connectorId })
      setCliMissingTarget(entry.id)
      return
    }
    if (started.body.phase === 'failed') {
      await postJson('/api/connectors/remove', { id: connectorId })
      setFlowError({ targetId: entry.id, message: signInError(started.body.error, app) })
      return
    }
    setActiveCliFlow({
      connectorId,
      catalogId: entry.id,
      createdFresh: true,
      code: started.body.code,
      app,
    })
    if (started.body.url) window.open(started.body.url, '_blank', 'noopener,noreferrer') // Microsoft's code page
  }

  const startCliSignInForExisting = async (c: ConnectorView) => {
    if (busy || signInBusy) return
    setBusy(true)
    setErr(null)
    setFlowError(null)
    setCliMissingTarget(null)
    const started = await postJson<CliFlowStatus>('/api/connectors/cli-signin', { id: c.id })
    setBusy(false)
    if (!started.body) {
      setFlowError({ targetId: c.id, message: errText(started.code ?? 'offline', started.text) })
      return
    }
    if (started.body.phase === 'done') {
      await reload()
      return
    }
    if (started.body.phase === 'missing') {
      setCliMissingTarget(c.id)
      return
    }
    if (started.body.phase === 'failed') {
      setFlowError({ targetId: c.id, message: signInError(started.body.error, c.auth === 'app') })
      return
    }
    setActiveCliFlow({
      connectorId: c.id,
      createdFresh: false,
      code: started.body.code,
      app: c.auth === 'app',
    })
    if (started.body.url) window.open(started.body.url, '_blank', 'noopener,noreferrer')
  }

  // Microsoft 365 "Verificar de novo": Work IQ tried again (it may show a code to sign in), the base tier stays as it is.
  const recheckM365 = async (c: ConnectorView) => {
    if (busy || signInBusy) return
    setBusy(true)
    setFlowError(null)
    const r = await postJson<CliFlowStatus>('/api/connectors/m365/recheck', { id: c.id })
    setBusy(false)
    if (r.body?.phase === 'waiting') {
      setActiveCliFlow({ connectorId: c.id, createdFresh: false, code: r.body.code, app: true })
      return
    }
    await reload()
  }

  const cancelFlow = async () => {
    const flow = activeFlow
    if (flow) {
      setActiveFlow(null)
      await postJson('/api/connectors/signin/cancel', { flowId: flow.flowId })
      if (flow.createdFresh) {
        await postJson('/api/connectors/remove', { id: flow.connectorId })
        await reload()
      }
      return
    }
    const cli = activeCliFlow
    if (cli) {
      setActiveCliFlow(null)
      await postJson('/api/connectors/cli-signin/cancel', { id: cli.connectorId })
      if (cli.createdFresh) {
        await postJson('/api/connectors/remove', { id: cli.connectorId })
        await reload()
      }
    }
  }

  const connectCatalogEntry = (entry: CatalogEntry) => {
    setErr(null)
    setDialogTest(null)
    setFlowError(null)
    setCliMissingTarget(null)
    if (entry.connect.kind === 'oauth') {
      void startOAuthForCatalog(entry)
      return
    }
    if (entry.connect.kind === 'cli' || entry.connect.kind === 'app') {
      void startCliSignInForCatalog(entry)
      return
    }
    if (entry.connect.kind === 'local') {
      const localEntry = entry as CatalogEntry & { connect: Extract<CatalogEntry['connect'], { kind: 'local' }> }
      setDialog({
        mode: 'local',
        id: null,
        entry: localEntry,
        url: localEntry.connect.url,
        account: '',
        scopeAll: true,
        projects: [],
        agents: null,
        enabled: true,
      })
      return
    }
    setDialog(blankManualForm(entry))
  }

  const openNewManual = () => {
    setDialog(blankManualForm(catalogEntryById('custom')))
    setDialogTest(null)
    setErr(null)
  }

  const openEdit = (c: ConnectorView) => {
    setDialog(dialogFromConnector(c))
    setDialogTest(
      c.lastTest
        ? c.lastTest.ok
          ? { ok: true, tools: c.lastTest.tools ?? [] }
          : { ok: false, error: c.lastTest.error ?? t('conn.testError'), stage: c.lastTest.stage }
        : null,
    )
    setErr(null)
  }

  const persistDialog = async (d: DialogState): Promise<ConnectorView | null> => {
    let payload: Record<string, unknown>
    if (d.mode === 'local') {
      payload = {
        ...(d.id ? { id: d.id } : {}),
        name: catalogName(t, d.entry),
        kind: 'remote',
        ...(d.entry.brand ? { brand: d.entry.brand } : {}),
        catalogId: d.entry.id,
        auth: 'local',
        account: d.account.trim() || null,
        url: d.url.trim(),
        enabled: d.enabled,
        projects: d.scopeAll ? null : d.projects,
        agents: d.agents,
      }
    } else {
      const secrets = buildSecretPatch(d.rows, d.origKeys)
      payload = {
        ...(d.id ? { id: d.id } : {}),
        ...(d.brand ? { brand: d.brand } : {}),
        ...(d.catalogId ? { catalogId: d.catalogId } : {}),
        auth: 'manual',
        account: d.account.trim() || null,
        name: d.name.trim(),
        kind: d.kind,
        ...(d.kind === 'local'
          ? { command: d.command.trim(), args: splitArgs(d.argsText), env: secrets }
          : { url: d.url.trim(), headers: secrets }),
        enabled: d.enabled,
        projects: d.scopeAll ? null : d.projects,
        agents: d.agents,
      }
    }

    const r = await postJson<{ connector: ConnectorView }>('/api/connectors', payload)
    if (!r.body) {
      setErr(errText(r.code ?? 'offline', r.text))
      return null
    }
    const saved = r.body.connector
    setList((prev) =>
      prev.some((x) => x.id === saved.id) ? prev.map((x) => (x.id === saved.id ? saved : x)) : [...prev, saved],
    )
    setErr(null)
    return saved
  }

  /** A new address or command dropped saved keys nobody typed again: the dialog stays, says so and shows their fields empty. */
  const askKeysAgain = (d: DialogState, saved: ConnectorView): boolean => {
    if (d.mode !== 'manual') return false
    const now = saved.kind === 'local' ? saved.env : saved.headers
    if (d.rows.every((r) => !r.stored || r.value || now.includes(r.key.trim()))) return false
    setDialog({ ...d, id: saved.id, origKeys: [...now], rows: d.rows.map((r) => (now.includes(r.key.trim()) ? { ...r, value: '', stored: true } : { ...r, stored: false })) })
    setErr(t('conn.keysAgain'))
    return true
  }

  const saveDialog = async (e: FormEvent) => {
    e.preventDefault()
    if (!dialog || busy) return
    setBusy(true)
    const saved = await persistDialog(dialog)
    setBusy(false)
    if (saved && !askKeysAgain(dialog, saved)) closeDialog()
  }

  const testInDialog = async () => {
    if (!dialog || busy || testingId) return
    setBusy(true)
    setDialogTest(null)
    setErr(null)
    const saved = await persistDialog(dialog)
    if (!saved) {
      setBusy(false)
      return
    }
    if (askKeysAgain(dialog, saved)) return setBusy(false)
    setDialog(dialogFromConnector(saved))
    setTestingId(saved.id)
    setBusy(false)
    const r = await postJson<TestOutcome>('/api/connectors/test', { id: saved.id })
    setTestingId(null)
    if (!r.body) {
      setDialogTest({ ok: false, error: errText(r.code ?? 'offline', r.text) })
      return
    }
    setDialogTest(r.body)
    await reload()
  }

  const testItem = async (id: string) => {
    if (busy || testingId) return
    setTestingId(id)
    setErr(null)
    await postJson<TestOutcome>('/api/connectors/test', { id })
    setTestingId(null)
    await reload()
  }

  const updateRowMeta = async (c: ConnectorView, overrides: Record<string, unknown>) => {
    if (busy) return false
    setBusy(true)
    setErr(null)
    const r = await postJson<{ connector: ConnectorView }>(
      '/api/connectors',
      buildMetadataPayload(c, overrides),
    )
    setBusy(false)
    if (!r.body) {
      setErr(errText(r.code ?? 'offline', r.text))
      return false
    }
    const saved = r.body.connector
    setList((prev) => prev.map((x) => (x.id === saved.id ? saved : x)))
    return true
  }

  const remove = async (c: ConnectorView) => {
    const label = c.account ? `${c.name} (${c.account})` : c.name
    if (busy || !confirm(t('conn.removeAsk', { name: label }))) return
    setBusy(true)
    setErr(null)
    const r = await postJson<{ ok: boolean }>('/api/connectors/remove', { id: c.id })
    setBusy(false)
    if (r.code) {
      setErr(errText(r.code, r.text))
      return
    }
    setList((prev) => prev.filter((x) => x.id !== c.id))
    if (dialog?.id === c.id) closeDialog()
  }

  const disconnectService = async (entry: CatalogEntry, rows: readonly ConnectorView[]) => {
    if (busy || !rows.length) return
    if (rows.length === 1) {
      await remove(rows[0]!)
      return
    }
    if (!confirm(t('conn.removeAsk', { name: catalogName(t, entry) }))) return
    setBusy(true)
    setErr(null)
    for (const c of rows) {
      const r = await postJson<{ ok: boolean }>('/api/connectors/remove', { id: c.id })
      if (r.code) {
        setErr(errText(r.code, r.text))
        break
      }
    }
    setBusy(false)
    await reload()
  }

  const signOutRow = async (c: ConnectorView) => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const r = await postJson<{ ok: boolean }>('/api/connectors/signout', { id: c.id })
    setBusy(false)
    if (r.code) {
      setErr(errText(r.code, r.text))
      return
    }
    await reload()
  }

  const copyOneTimeCode = (code: string) => {
    copyText(code)
    setCopiedCode(true)
    setTimeout(() => setCopiedCode(false), 1800)
  }

  const startPromptChat = (prompt: string) => {
    drafts.set(newDraftKey(scope), withText(drafts.get(newDraftKey(scope)), prompt))
    drafts.flush()
    location.hash = '#/novo'
  }

  const scopeSummary = (c: ConnectorView): { text: string; title?: string } => {
    const projPart = (() => {
      if (c.projects === null) return { text: t('conn.scopeAll') }
      if (!c.projects.length) return { text: t('conn.scopeNone') }
      const names = c.projects.map((id) => projects.find((p) => p.id === id)?.name ?? id)
      if (names.length <= 2) return { text: names.join(', ') }
      return { text: t('conn.scopeCount', { n: names.length }), title: names.join(', ') }
    })()
    if (c.agents === null) return projPart
    const botText = !c.agents.length
      ? t('conn.botAccessNone')
      : t('conn.botAccessCount', { n: c.agents.length })
    const botNames = c.agents.map((id) => agents.find((a) => a.id === id)?.name ?? id).join(', ')
    return {
      text: `${projPart.text} · ${botText}`,
      title: [projPart.title, botNames].filter(Boolean).join(' · ') || undefined,
    }
  }

  const formatTools = (tools: readonly string[]): string => {
    const head = t('conn.testOk', { n: tools.length })
    if (!tools.length) return head
    const preview = tools.slice(0, 5).join(', ')
    return `${head}: ${preview}${tools.length > 5 ? '…' : ''}`
  }

  // Hide freshly-created temporary connectors while their initial OAuth or CLI sign-in is still pending.
  const visibleSaved = list.filter(
    (c) =>
      !(activeFlow?.createdFresh && activeFlow.connectorId === c.id) &&
      !(activeCliFlow?.createdFresh && activeCliFlow.connectorId === c.id),
  )

  const qFold = fold(query.trim())
  const entryMatchesQuery = (e: CatalogEntry): boolean => {
    if (!qFold) return true
    return (
      fold(catalogName(t, e)).includes(qFold) ||
      fold(e.creator).includes(qFold) ||
      fold(itemText(t, e.id, 'desc')).includes(qFold) ||
      fold(catalogAbout(t, e)).includes(qFold) ||
      fold(t(CAT_KEYS[e.category])).includes(qFold) ||
      fold(itemText(t, e.id, 'prompts')).includes(qFold)
    )
  }

  const isRowSignedIn = (c: ConnectorView): boolean => !c.needsSignIn && c.signedIn !== false && connectorStatus({ ...c, enabled: true }) !== 'error'

  const entryConnected = (e: CatalogEntry): boolean =>
    e.id !== 'custom' && visibleSaved.some((c) => matchesCatalog(c, e) && isRowSignedIn(c))

  const categorySections = CONNECTOR_CATEGORIES.map((cat) => ({
    category: cat,
    entries: CONNECTOR_CATALOG.filter((e) => e.category === cat && entryMatchesQuery(e)),
  })).filter((s) => s.entries.length > 0)

  const selectedEntry = selectedId ? catalogEntryById(selectedId) ?? null : null

  const renderCliWaitingBox = (code?: string, app?: boolean) => {
    if (!code) {
      return (
        <div className="conn-banner" role="status" data-testid="connector-signin-waiting">
          <span className="conn-banner-text">{t(app ? 'conn.appWaiting' : 'conn.cliWaiting')}</span>
          <button type="button" className="btn conn-small-btn" onClick={() => void cancelFlow()}>
            {t('common.cancel')}
          </button>
        </div>
      )
    }
    const [before = '', after = ''] = t(app ? 'conn.appWaitingCode' : 'conn.cliWaitingCode', { code: '\0' }).split('\0')
    return (
      <div className="conn-banner conn-banner-cli" role="status">
        <span className="conn-banner-text">
          {before}
          <code className="conn-code-pill">{code}</code>
          {after}
        </span>
        <div className="conn-banner-actions">
          <button
            type="button"
            className="btn conn-small-btn"
            onClick={() => copyOneTimeCode(code)}
          >
            {copiedCode ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            {t(copiedCode ? 'common.copied' : 'common.copy')}
          </button>
          <button type="button" className="btn conn-small-btn" onClick={() => void cancelFlow()}>
            {t('common.cancel')}
          </button>
        </div>
      </div>
    )
  }

  const renderCliMissingBox = (onRetry: () => void) => (
    <div className="conn-banner conn-banner-warn" role="status">
      <div className="conn-banner-col">
        <strong className="conn-banner-title">{t('conn.cliMissingTitle')}</strong>
        <span className="muted conn-banner-sub">{t('conn.cliMissingDesc')}</span>
      </div>
      <div className="conn-banner-actions">
        <a
          className="btn conn-small-btn conn-ext-link"
          href={GH_INSTALL_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('conn.cliInstallLink')}
        </a>
        <button
          type="button"
          className="btn primary conn-small-btn"
          disabled={busy || signInBusy}
          onClick={onRetry}
        >
          {t('conn.cliInstalledRetry')}
        </button>
      </div>
    </div>
  )

  /** `waitingAbove`: on a service's own page the band at the top already says it is waiting, with the one Cancel. */
  const renderSavedRow = (c: ConnectorView, waitingAbove = false) => {
    const scopeText = scopeSummary(c)
    const testingThis = testingId === c.id
    const waitingOAuth = !waitingAbove && activeFlow?.connectorId === c.id && !activeFlow.createdFresh
    const waitingCli = !waitingAbove && activeCliFlow?.connectorId === c.id && !activeCliFlow.createdFresh
    const missingCli = cliMissingTarget === c.id
    const rowErr = flowError?.targetId === c.id ? flowError.message : null
    const isOAuth = c.auth === 'oauth'
    const isCli = c.auth === 'cli' || c.auth === 'app' // both sign in through the cli-signin flow
    const isSignInAuth = isOAuth || isCli
    const status = connectorStatus(c)
    const needsSignIn = status === 'needs_sign_in'
    const showConnectedDot = status === 'connected'
    const rowLabel = c.account ? `${c.name} · ${c.account}` : c.name

    return (
      <div key={c.id} className="conn-item" data-testid="connector-item">
        <ConnectorLogo brand={c.brand} size="sm" />
        <div className="conn-item-main">
          <div className="conn-item-top">
            <span className="conn-item-name">{c.name}</span>
            {c.account && <span className="conn-item-alias">{c.account}</span>}
            <span className="badge">{t(kindChipKey(c))}</span>
            <span className="muted conn-item-scope" title={scopeText.title}>
              {scopeText.text}
            </span>
            {waitingOAuth ? (
              <span className="conn-row-waiting" role="status">
                {activeFlow.handsTo ? t('conn.oauthWaitingTo', { host: activeFlow.handsTo }) : t('conn.oauthWaiting')}
                <button type="button" className="link-btn" onClick={() => void cancelFlow()}>
                  {t('common.cancel')}
                </button>
              </span>
            ) : needsSignIn && !waitingCli ? (
              <button
                type="button"
                className="conn-reauth-btn"
                data-testid="connector-needs-signin"
                disabled={busy || signInBusy}
                onClick={() => void (isCli ? startCliSignInForExisting(c) : startOAuthForExisting(c))}
              >
                {t(c.auth === 'app' && !c.m365?.checkedAt ? 'conn.needsSignIn' : 'conn.signInAgain')}
              </button>
            ) : showConnectedDot ? (
              <span className="conn-connected-inline">
                <span className="conn-dot" aria-hidden="true" />
                {t('conn.connected')}
              </span>
            ) : null}
          </div>
          {waitingCli && renderCliWaitingBox(activeCliFlow?.code, activeCliFlow?.app)}
          {missingCli && !waitingCli && renderCliMissingBox(() => void startCliSignInForExisting(c))}
          {rowErr && !waitingOAuth && !waitingCli && (
            <div className="pop-error conn-test-err" role="alert">
              {rowErr}
            </div>
          )}
          {c.auth === 'app' && c.m365 && showConnectedDot && !waitingCli && (
            // Microsoft 365: what the AIs can use now, and the full tier (Work IQ) on or still on its way. Never an error.
            <div data-testid="connector-m365-tier">
              {c.m365.caps.length > 0 && (
                <div className="muted conn-test-status">
                  {t('conn.m365Caps', { list: M365_CAP_IDS.filter((k) => c.m365!.caps.includes(k)).map((k) => t(M365_CAP_KEYS[k])).join(', ') })}
                </div>
              )}
              {c.m365.full ? (
                <div className="conn-test-ok">{t('conn.m365Full')}</div>
              ) : (
                <div className="muted conn-test-status">
                  {t('conn.m365Waiting')}{' · '}
                  <button
                    type="button"
                    className="link-btn"
                    data-testid="connector-m365-recheck"
                    disabled={busy || signInBusy}
                    onClick={() => void recheckM365(c)}
                  >
                    {t('conn.m365Recheck')}
                  </button>
                </div>
              )}
            </div>
          )}
          {testingThis ? (
            <div className="muted conn-test-status">{t('conn.testing')}</div>
          ) : c.lastTest && (c.lastTest.ok || status !== 'connected') ? (
            <div
              className={c.lastTest.ok ? 'conn-test-ok' : 'pop-error conn-test-err'}
              title={c.lastTest.ok ? undefined : c.lastTest.error}
            >
              {c.lastTest.ok
                ? formatTools(c.lastTest.tools ?? [])
                : testErrorText(t, c.lastTest)}
            </div>
          ) : null}
        </div>
        <div className="conn-item-actions">
          <Switch
            testid={`connector-enabled-${c.id}`}
            label={t('conn.enabled', { name: rowLabel })}
            on={c.enabled}
            onChange={(v) => void updateRowMeta(c, { enabled: v })}
          />
          <ConnectorRowMenu
            connector={c}
            label={t('conn.actions', { name: rowLabel })}
            agents={agents}
            testing={testingThis}
            disabled={busy}
            testDisabled={busy || testingId !== null}
            onTest={() => void testItem(c.id)}
            onUpdateAgents={(nextAgents) => void updateRowMeta(c, { agents: nextAgents })}
            onRename={() => setRenaming(c)}
            onEdit={isSignInAuth ? undefined : () => openEdit(c)}
            onSignOut={isSignInAuth && c.signedIn ? () => void signOutRow(c) : undefined}
            onRemove={() => void remove(c)}
          />
        </div>
      </div>
    )
  }

  const renderDetail = (entry: CatalogEntry) => {
    const connectedRows = entry.id === 'custom' ? [] : visibleSaved.filter((c) => matchesCatalog(c, entry))
    const isConnected = connectedRows.some(isRowSignedIn)
    const pendingSignInRow = !isConnected ? connectedRows[0] : undefined
    // A sign-in started here, for a new connector or for a saved one that needs it again.
    const waitingHere = (flow: { connectorId: string; catalogId?: string } | null) =>
      !!flow && (flow.catalogId === entry.id || connectedRows.some((c) => c.id === flow.connectorId))
    const isOAuthWaiting = waitingHere(activeFlow)
    const isCliWaiting = waitingHere(activeCliFlow)
    const isWaiting = isOAuthWaiting || isCliWaiting
    const isCliMissing = cliMissingTarget === entry.id
    const detailErr = flowError?.targetId === entry.id ? flowError.message : null
    const serverAddr = entry.connect.kind === 'manual' ? t('conn.manualAddr')
      : entry.connect.kind === 'app' ? [entry.connect.command, ...entry.connect.args].join(' ') : entry.connect.url
    const brand = brandInfo(entry.brand)
    const chipTint = brand
      ? `color-mix(in srgb, ${brand.dark ? 'var(--text)' : brand.hex} 14%, var(--surface-raised))`
      : 'var(--surface-raised)'

    return (
      <div key={`detail-${entry.id}`} className="conn-view conn-detail" data-testid="connector-detail">
        <nav className="conn-crumb" aria-label={t('conn.title')}>
          <button
            type="button"
            className="conn-crumb-btn"
            aria-label={t('conn.backToList')}
            onClick={() => setSelectedId(null)}
          >
            {t('conn.title')}
          </button>
          <span className="conn-crumb-sep" aria-hidden="true">
            <ChevronRightIcon size={14} />
          </span>
          <span className="conn-crumb-cur">{catalogName(t, entry)}</span>
        </nav>

        <header className="conn-detail-head">
          <div className="conn-detail-id">
            <div className="conn-pair" aria-hidden="true">
              <span className="conn-tile conn-tile-md conn-pair-own"><WizardMark size={20} /></span>
              <span className="conn-pair-link">⇄</span>
              <ConnectorLogo brand={entry.brand} size="md" />
            </div>
            <div className="conn-detail-titles">
              <h2 className="conn-detail-name">{catalogName(t, entry)}</h2>
              <p className="conn-detail-tagline">{itemText(t, entry.id, 'desc')}</p>
            </div>
          </div>
          <div className="conn-detail-actions">
            {isWaiting ? null /* the waiting band below has Cancel */ : isConnected ? (
              <>
                <span className="conn-pill-status">
                  <CheckIcon size={14} />
                  {t('conn.connected')}
                </span>
                <button
                  type="button"
                  className="conn-pill-btn conn-pill-primary"
                  data-testid="connector-connect"
                  disabled={busy || signInBusy}
                  onClick={() => connectCatalogEntry(entry)}
                >
                  {t('conn.addAccountBtn')}
                </button>
                <button
                  type="button"
                  className="conn-pill-btn conn-pill-danger"
                  disabled={busy || signInBusy}
                  onClick={() => void disconnectService(entry, connectedRows)}
                >
                  {t('conn.disconnect')}
                </button>
              </>
            ) : pendingSignInRow ? (
              <>
                <button
                  type="button"
                  className="conn-pill-btn conn-pill-primary"
                  data-testid="connector-connect"
                  disabled={busy || signInBusy}
                  onClick={() =>
                    void (pendingSignInRow.auth === 'oauth'
                      ? startOAuthForExisting(pendingSignInRow)
                      : startCliSignInForExisting(pendingSignInRow))
                  }
                >
                  {t(pendingSignInRow.auth === 'app' && !pendingSignInRow.m365?.checkedAt ? 'conn.needsSignIn' : 'conn.signInAgain')}
                </button>
                <button
                  type="button"
                  className="conn-pill-btn conn-pill-danger"
                  disabled={busy || signInBusy}
                  onClick={() => void disconnectService(entry, connectedRows)}
                >
                  {t('conn.disconnect')}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="conn-pill-btn conn-pill-primary"
                data-testid="connector-connect"
                disabled={busy || signInBusy}
                onClick={() => connectCatalogEntry(entry)}
              >
                {t('conn.connect')}
              </button>
            )}
          </div>
        </header>

        {isOAuthWaiting && (
          <div className="conn-banner" role="status">
            <span className="conn-banner-text">{activeFlow?.handsTo ? t('conn.oauthWaitingTo', { host: activeFlow.handsTo }) : t('conn.oauthWaiting')}</span>
            <button type="button" className="btn conn-small-btn" onClick={() => void cancelFlow()}>
              {t('common.cancel')}
            </button>
          </div>
        )}
        {isCliWaiting && renderCliWaitingBox(activeCliFlow?.code, activeCliFlow?.app)}
        {isCliMissing && !isCliWaiting && renderCliMissingBox(() => connectCatalogEntry(entry))}
        {detailErr && !isWaiting && (
          <p className="pop-error conn-detail-err" role="alert">
            {detailErr}
          </p>
        )}
        {entry.note && <p className="conn-help-box" data-testid="connector-note">{itemText(t, entry.id, 'note')}</p>}

        <section
          className="conn-hero"
          style={{ background: heroGradient(entry.brand) }}
          aria-label={t('conn.examples')}
        >
          <div className="conn-hero-prompts">
            {itemText(t, entry.id, 'prompts').split('\n').map((prompt, idx) => (
              <button
                key={idx}
                type="button"
                className="conn-prompt-card"
                title={t('conn.usePrompt')}
                onClick={() => startPromptChat(prompt)}
              >
                <span className="conn-prompt-body">
                  <span className="conn-prompt-chip" style={{ background: chipTint }}>
                    <PromptChipIcon brand={entry.brand} />
                    <span>{catalogName(t, entry)}</span>
                  </span>
                  <span className="conn-prompt-text">{prompt}</span>
                </span>
                <span className="conn-prompt-go" aria-hidden="true">
                  <ArrowUpIcon size={15} />
                </span>
              </button>
            ))}
          </div>
        </section>

        <p className="conn-about">{catalogAbout(t, entry)}</p>
        {entry.id === 'microsoft365' && m365Base && <p className="conn-about">{t('conn.m365BaseAbout')}</p>}

        {connectedRows.length > 0 && (
          <section className="conn-detail-sec" aria-label={t('conn.saved')}>
            <h3 className="conn-detail-heading">{t('conn.saved')}</h3>
            <div className="conn-saved-list">{connectedRows.map((c) => renderSavedRow(c, true))}</div>
          </section>
        )}

        <section className="conn-detail-sec" aria-label={t('conn.connectionSection')}>
          <h3 className="conn-detail-heading">{t('conn.connectionSection')}</h3>
          <div className="conn-meta-row conn-connection-row">
            <ConnectorLogo brand={entry.brand} size="sm" />
            <span className="conn-connection-addr" title={serverAddr}>
              {serverAddr}
            </span>
            <span className="badge">{t(catalogKindKey(entry))}</span>
          </div>
          {entry.id === 'microsoft365' && m365Base && (
            <div className="conn-meta-row conn-connection-row">
              <ConnectorLogo brand={entry.brand} size="sm" />
              <span className="conn-connection-addr">graph.microsoft.com</span>
              <span className="badge">{t('conn.chipApp')}</span>
            </div>
          )}
        </section>

        <section className="conn-detail-sec" aria-label={t('conn.infoSection')}>
          <h3 className="conn-detail-heading">{t('conn.infoSection')}</h3>
          <dl className="conn-info-list">
            <div className="conn-info-row">
              <dt className="conn-info-key">{t('conn.infoDeveloper')}</dt>
              <dd className="conn-info-val">{entry.creator}</dd>
            </div>
            {entry.site && (
              <div className="conn-info-row">
                <dt className="conn-info-key">{t('conn.infoSite')}</dt>
                <dd className="conn-info-val">
                  <a
                    className="link-btn"
                    href={entry.site}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {formatHost(entry.site)}
                  </a>
                </dd>
              </div>
            )}
            {entry.privacy && (
              <div className="conn-info-row">
                <dt className="conn-info-key">{t('conn.infoPrivacy')}</dt>
                <dd className="conn-info-val">
                  <a
                    className="link-btn"
                    href={entry.privacy}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {formatHost(entry.privacy)}
                  </a>
                </dd>
              </div>
            )}
          </dl>
        </section>
      </div>
    )
  }

  return (
    <div className="conn">
      {selectedEntry ? (
        renderDetail(selectedEntry)
      ) : (
        <div key="list" className="conn-view conn-list-view">
          <div className="conn-topbar">
            <div className="conn-topbar-left">
              <h2 className="page-title">{t('conn.title')}</h2>
              {visibleSaved.length > 0 && (
                <span className="conn-count-pill">
                  {t('conn.activeCount', { active: visibleSaved.filter((c) => c.enabled).length, total: visibleSaved.length })}
                </span>
              )}
              <nav className="seg conn-tabs" aria-label={t('conn.title')}>
                <button
                  type="button"
                  className="seg-opt conn-tab"
                  aria-current="page"
                  onClick={() => setSelectedId(null)}
                >
                  {t('conn.tabConnectors')}
                </button>
                <a className="seg-opt conn-tab" href="#/bots">
                  {t('conn.tabBots')}
                </a>
              </nav>
            </div>

            <div className="conn-topbar-right">
              <label className="search-box conn-search-box">
                <SearchIcon size={14} />
                <input
                  type="search"
                  data-testid="connector-search"
                  value={query}
                  placeholder={t('conn.searchPh')}
                  aria-label={t('conn.searchPh')}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="btn conn-new-btn"
                data-testid="connector-new"
                onClick={openNewManual}
              >
                <PlusIcon size={14} /> {t('conn.new')}
              </button>
            </div>
          </div>

          {err && !dialog && (
            <p className="pop-error" role="alert">
              {err}
            </p>
          )}

          {!qFold && <SourceControlSection onConnectGithub={() => setSelectedId('github')} />}

          {visibleSaved.length > 0 && (
            <section className="conn-sec conn-sec-saved" aria-label={t('conn.saved')}>
              <h3 className="conn-sec-title">{t('conn.saved')}</h3>
              <div className="conn-saved-list">{visibleSaved.map((c) => renderSavedRow(c))}</div>
            </section>
          )}

          {categorySections.map((sec) => (
            <section
              key={sec.category}
              className="conn-sec"
              aria-label={t(CAT_KEYS[sec.category])}
            >
              <h3 className="conn-sec-title">{t(CAT_KEYS[sec.category])}</h3>
              <div className="conn-list-grid">
                {sec.entries.map((entry) => {
                  const isConnected = entryConnected(entry)
                  const savedForEntry = entry.id === 'custom' ? [] : visibleSaved.filter((c) => matchesCatalog(c, entry))
                  const needsReauth = !isConnected && savedForEntry.length > 0
                  const reauthKey: Key = savedForEntry.some((c) => c.auth === 'app' && c.m365?.checkedAt)
                    ? 'conn.signInAgain'
                    : 'conn.needsSignIn'
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      className="conn-list-row"
                      data-testid={`connector-cat-${entry.id}`}
                      onClick={() => {
                        setFlowError(null)
                        setCliMissingTarget(null)
                        setSelectedId(entry.id)
                      }}
                    >
                      <ConnectorLogo brand={entry.brand} size="md" />
                      <span className="conn-list-text">
                        <span className="conn-list-head">
                          <span className="conn-list-name">{catalogName(t, entry)}</span>
                          <span className="conn-list-creator">
                            {' '}
                            {t('conn.byCreator', { creator: entry.creator })}
                          </span>
                        </span>
                        <span className="conn-list-desc" title={itemText(t, entry.id, 'desc')}>
                          {itemText(t, entry.id, 'desc')}
                        </span>
                      </span>
                      {isConnected ? (
                        <span className="conn-connected-inline">
                          <span className="conn-dot" aria-hidden="true" />
                          {t('conn.connected')}
                        </span>
                      ) : needsReauth ? (
                        <span className="conn-allow-chip" aria-hidden="true">
                          {t(reauthKey)}
                        </span>
                      ) : (
                        <span className="conn-allow-chip" aria-hidden="true">
                          {t('conn.connect')}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </section>
          ))}

          {categorySections.length === 0 && query.trim() && (
            <p className="muted conn-empty">{t('conn.searchEmpty', { q: query.trim() })}</p>
          )}
        </div>
      )}

      {dialog && (
        <ConnectorDialog
          dialog={dialog}
          setDialog={setDialog}
          projects={projects}
          busy={busy}
          testing={testingId !== null}
          err={err}
          formTest={dialogTest}
          formatTools={formatTools}
          onSubmit={saveDialog}
          onTest={() => void testInDialog()}
          onClose={closeDialog}
        />
      )}

      {renaming && (
        <RenameAccountDialog
          connector={renaming}
          busy={busy}
          onSave={async (alias) => {
            const ok = await updateRowMeta(renaming, { account: alias.trim() || null })
            if (ok) setRenaming(null)
          }}
          onClose={() => setRenaming(null)}
        />
      )}
    </div>
  )
}

function positionPopover(btn: HTMLButtonElement | null, pop: HTMLDivElement | null, minSpace = 180): void {
  if (!btn || !pop) return
  const r = btn.getBoundingClientRect()
  const up = r.bottom + minSpace > innerHeight && r.top > innerHeight - r.bottom
  if (up) {
    pop.style.bottom = `${innerHeight - r.top + 4}px`
    pop.style.top = ''
  } else {
    pop.style.top = `${r.bottom + 4}px`
    pop.style.bottom = ''
  }
  pop.style.right = `${Math.max(8, innerWidth - r.right)}px`
  pop.style.left = ''
}

function ConnectorRowMenu({
  connector,
  label,
  agents,
  testing,
  disabled,
  testDisabled,
  onTest,
  onUpdateAgents,
  onRename,
  onEdit,
  onSignOut,
  onRemove,
}: {
  connector: ConnectorView
  label: string
  agents: readonly AgentView[]
  testing: boolean
  disabled: boolean
  testDisabled: boolean
  onTest(): void
  onUpdateAgents(next: string[] | null): void
  onRename(): void
  onEdit?: () => void
  onSignOut?: () => void
  onRemove(): void
}) {
  const t = useT()
  const menuId = useId()
  const botsId = useId()
  const btn = useRef<HTMLButtonElement>(null)
  const menuPop = useRef<HTMLDivElement>(null)
  const botsPop = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = menuPop.current
    if (!el) return
    const before = (e: Event) => {
      if ((e as ToggleEvent).newState !== 'open') return
      positionPopover(btn.current, el, 200)
    }
    el.addEventListener('beforetoggle', before)
    return () => el.removeEventListener('beforetoggle', before)
  }, [])

  useEffect(() => {
    const el = botsPop.current
    if (!el) return
    const before = (e: Event) => {
      if ((e as ToggleEvent).newState !== 'open') return
      positionPopover(btn.current, el, 240)
    }
    el.addEventListener('beforetoggle', before)
    return () => el.removeEventListener('beforetoggle', before)
  }, [])

  const closeMenu = () => {
    if (menuPop.current?.matches(':popover-open')) menuPop.current.hidePopover()
  }

  const showAccessPopover = () => {
    closeMenu()
    const el = botsPop.current
    if (el && !el.matches(':popover-open')) {
      positionPopover(btn.current, el, 240)
      el.showPopover()
    }
  }

  const allAgents = connector.agents === null
  const allIds = agents.map((a) => a.id)

  const toggleAll = (on: boolean) => {
    if (on) {
      onUpdateAgents(null)
    } else {
      onUpdateAgents([...allIds])
    }
  }

  const toggleAgent = (agentId: string) => {
    if (allAgents) {
      onUpdateAgents(allIds.filter((id) => id !== agentId))
      return
    }
    const cur = connector.agents ?? []
    const next = cur.includes(agentId) ? cur.filter((id) => id !== agentId) : [...cur, agentId]
    onUpdateAgents(next)
  }

  return (
    <>
      <button
        ref={btn}
        type="button"
        className="icon-btn"
        popoverTarget={menuId}
        aria-label={label}
        title={label}
        disabled={disabled}
      >
        <MoreIcon size={16} />
      </button>
      <div ref={menuPop} id={menuId} popover="auto" className="pop conn-menu-pop">
        <div className="menu" role="menu">
          <button
            type="button"
            className="menu-item"
            role="menuitem"
            data-testid="connector-test"
            disabled={testDisabled}
            onClick={() => {
              closeMenu()
              onTest()
            }}
          >
            {testing ? t('conn.testing') : t('conn.test')}
          </button>
          <button
            type="button"
            className="menu-item"
            role="menuitem"
            disabled={disabled}
            onClick={showAccessPopover}
          >
            {t('conn.botAccess')}
          </button>
          <button
            type="button"
            className="menu-item"
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              closeMenu()
              onRename()
            }}
          >
            {t('conn.renameAccount')}
          </button>
          {onEdit && (
            <button
              type="button"
              className="menu-item"
              role="menuitem"
              disabled={disabled}
              onClick={() => {
                closeMenu()
                onEdit()
              }}
            >
              {t('common.edit')}
            </button>
          )}
          {onSignOut && (
            <button
              type="button"
              className="menu-item"
              role="menuitem"
              disabled={disabled}
              onClick={() => {
                closeMenu()
                onSignOut()
              }}
            >
              {t('conn.signOut')}
            </button>
          )}
          <button
            type="button"
            className="menu-item danger"
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              closeMenu()
              onRemove()
            }}
          >
            {t('common.remove')}
          </button>
        </div>
      </div>
      <div
        ref={botsPop}
        id={botsId}
        popover="auto"
        className="pop conn-bots-pop"
        data-testid={`connector-bots-${connector.id}`}
      >
        <div className="conn-bots-head">
          <div className="conn-bots-head-text">
            <span className="conn-bots-title">{t('conn.botAccessAll')}</span>
            <span className="muted conn-bots-sub">{t('conn.botAccessAllDesc')}</span>
          </div>
          <Switch
            testid={`connector-bots-all-${connector.id}`}
            label={t('conn.botAccessAll')}
            on={allAgents}
            onChange={toggleAll}
          />
        </div>
        <div className="conn-bots-list">
          {agents.length ? (
            agents.map((a) => {
              const persona = parsePersona(a.persona)
              const checked = allAgents || (connector.agents?.includes(a.id) ?? false)
              return (
                <label key={a.id} className="conn-bot-row">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleAgent(a.id)}
                  />
                  {persona ? (
                    <BotAvatar
                      shape={persona.avatar.shape}
                      color={persona.avatar.color}
                      expr={persona.expr}
                      size={18}
                    />
                  ) : (
                    <span className="conn-bot-mark" aria-hidden="true">
                      <ProviderMark provider={a.provider} size={16} />
                    </span>
                  )}
                  <span className="conn-bot-name">{a.name}</span>
                </label>
              )
            })
          ) : (
            <p className="muted conn-bots-empty">{t('conn.noAgents')}</p>
          )}
        </div>
      </div>
    </>
  )
}

function ProjectScopeField({
  scopeAll,
  selected,
  projects,
  onScopeAll,
  onToggleProject,
}: {
  scopeAll: boolean
  selected: readonly string[]
  projects: readonly { id: string; name: string }[]
  onScopeAll(all: boolean): void
  onToggleProject(projectId: string): void
}) {
  const t = useT()
  return (
    <div className="conn-field-row">
      <span className="conn-field-label">{t('conn.scope')}</span>
      <div className="conn-field-val">
        <div className="seg" role="group" aria-label={t('conn.scope')}>
          <button
            type="button"
            className="seg-opt"
            aria-pressed={scopeAll}
            onClick={() => onScopeAll(true)}
          >
            {t('conn.scopeAll')}
          </button>
          <button
            type="button"
            className="seg-opt"
            aria-pressed={!scopeAll}
            onClick={() => onScopeAll(false)}
          >
            {t('conn.scopePick')}
          </button>
        </div>
        {!scopeAll && (
          <div className="conn-projects">
            {projects.length ? (
              projects.map((p) => {
                const checked = selected.includes(p.id)
                return (
                  <label key={p.id} className="conn-proj-opt">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleProject(p.id)}
                    />
                    <span>{p.name}</span>
                  </label>
                )
              })
            ) : (
              <p className="muted">{t('conn.noProjects')}</p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function ConnectorDialog({
  dialog,
  setDialog,
  projects,
  busy,
  testing,
  err,
  formTest,
  formatTools,
  onSubmit,
  onTest,
  onClose,
}: {
  dialog: DialogState
  setDialog(next: DialogState): void
  projects: readonly { id: string; name: string }[]
  busy: boolean
  testing: boolean
  err: string | null
  formTest: TestOutcome | null
  formatTools(tools: readonly string[]): string
  onSubmit(e: FormEvent): void
  onTest(): void
  onClose(): void
}) {
  const t = useT()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const baseId = useId()
  const titleId = `${baseId}-title`
  const nameId = `${baseId}-name`
  const accountId = `${baseId}-account`
  const cmdId = `${baseId}-cmd`
  const argsId = `${baseId}-args`
  const urlId = `${baseId}-url`

  useEffect(() => {
    const d = dialogRef.current
    if (!d) return
    if (!d.open) d.showModal()
    d.querySelector<HTMLInputElement>('input')?.focus()
    return () => {
      if (d.open) d.close()
    }
  }, [])

  const onDialogClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (busy || testing || e.target !== e.currentTarget) return
    const r = e.currentTarget.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      onClose()
    }
  }

  const brand = dialog.mode === 'manual' ? dialog.brand : dialog.entry.brand
  const manualEntry = dialog.mode === 'manual' && dialog.catalogId ? catalogEntryById(dialog.catalogId) : undefined
  const serviceName =
    dialog.mode === 'manual'
      ? dialog.name.trim() || (manualEntry ? catalogName(t, manualEntry) : t('conn.cat.custom'))
      : catalogName(t, dialog.entry)
  const heading =
    dialog.id !== null
      ? t('conn.editTitle', { name: serviceName })
      : t('conn.connectTitle', { name: serviceName })
  const subtitle = dialog.mode === 'local' ? t('conn.localHint') : t('conn.pasteHint')

  const toggleProject = (projectId: string) => {
    const next = dialog.projects.includes(projectId)
      ? dialog.projects.filter((id) => id !== projectId)
      : [...dialog.projects, projectId]
    setDialog({ ...dialog, projects: next })
  }

  return (
    <dialog
      ref={dialogRef}
      className="conn-dialog"
      aria-labelledby={titleId}
      aria-busy={busy || testing || undefined}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy && !testing) onClose()
      }}
      onClick={onDialogClick}
    >
      <form className="conn-dialog-form" onSubmit={onSubmit} data-testid="connector-form">
        <header className="conn-dialog-head">
          <ConnectorLogo brand={brand} size="md" />
          <div className="conn-dialog-head-text">
            <h2 id={titleId} className="conn-dialog-title">
              {heading}
            </h2>
            <p className="muted conn-dialog-sub">{subtitle}</p>
          </div>
          <button
            type="button"
            className="icon-btn conn-dialog-close"
            aria-label={t('common.close')}
            title={t('common.close')}
            disabled={busy || testing}
            onClick={onClose}
          >
            <XIcon size={16} />
          </button>
        </header>

        <div className="conn-dialog-scroll">
          {dialog.mode === 'local' && (
            <>
              <div className="conn-help-box">{itemText(t, dialog.entry.id, 'help')}</div>
              <div className="conn-fields-card">
                <div className="conn-field-row">
                  <label className="conn-field-label" htmlFor={urlId}>
                    {t('conn.url')}
                  </label>
                  <input
                    id={urlId}
                    type="url"
                    className="conn-input conn-mono"
                    required
                    spellCheck={false}
                    value={dialog.url}
                    onChange={(e) => setDialog({ ...dialog, url: e.target.value })}
                  />
                </div>
                <div className="conn-field-row">
                  <label className="conn-field-label" htmlFor={accountId}>
                    {t('conn.account')}
                  </label>
                  <input
                    id={accountId}
                    type="text"
                    className="conn-input"
                    maxLength={80}
                    value={dialog.account}
                    placeholder={t('conn.accountPh')}
                    onChange={(e) => setDialog({ ...dialog, account: e.target.value })}
                  />
                </div>
                <ProjectScopeField
                  scopeAll={dialog.scopeAll}
                  selected={dialog.projects}
                  projects={projects}
                  onScopeAll={(scopeAll) => setDialog({ ...dialog, scopeAll })}
                  onToggleProject={toggleProject}
                />
              </div>
            </>
          )}

          {dialog.mode === 'manual' && (
            <div className="conn-fields-card">
              <div className="conn-field-row">
                <label className="conn-field-label" htmlFor={nameId}>
                  {t('conn.name')}
                </label>
                <input
                  id={nameId}
                  type="text"
                  className="conn-input"
                  required
                  value={dialog.name}
                  maxLength={100}
                  placeholder={t('conn.namePh')}
                  onChange={(e) => setDialog({ ...dialog, name: e.target.value })}
                />
              </div>

              <div className="conn-field-row">
                <label className="conn-field-label" htmlFor={accountId}>
                  {t('conn.account')}
                </label>
                <input
                  id={accountId}
                  type="text"
                  className="conn-input"
                  maxLength={80}
                  value={dialog.account}
                  placeholder={t('conn.accountPh')}
                  onChange={(e) => setDialog({ ...dialog, account: e.target.value })}
                />
              </div>

              <div className="conn-field-row">
                <span className="conn-field-label">{t('conn.kind')}</span>
                <div className="seg" role="group" aria-label={t('conn.kind')}>
                  {(['local', 'remote'] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      className="seg-opt"
                      aria-pressed={dialog.kind === k}
                      onClick={() =>
                        setDialog({
                          ...dialog,
                          kind: k,
                          ...(dialog.kind !== k ? { rows: [], origKeys: [] } : {}),
                        })
                      }
                    >
                      {t(k === 'local' ? 'conn.kindLocal' : 'conn.kindRemote')}
                    </button>
                  ))}
                </div>
              </div>

              {dialog.kind === 'local' ? (
                <>
                  <div className="conn-field-row">
                    <label className="conn-field-label" htmlFor={cmdId}>
                      {t('conn.command')}
                    </label>
                    <input
                      id={cmdId}
                      type="text"
                      className="conn-input conn-mono"
                      required
                      spellCheck={false}
                      value={dialog.command}
                      placeholder={t('conn.commandPh')}
                      onChange={(e) => setDialog({ ...dialog, command: e.target.value })}
                    />
                  </div>
                  <div className="conn-field-row">
                    <label className="conn-field-label" htmlFor={argsId}>
                      {t('conn.args')}
                    </label>
                    <input
                      id={argsId}
                      type="text"
                      className="conn-input conn-mono"
                      spellCheck={false}
                      value={dialog.argsText}
                      placeholder={t('conn.argsPh')}
                      onChange={(e) => setDialog({ ...dialog, argsText: e.target.value })}
                    />
                  </div>
                </>
              ) : (
                <div className="conn-field-row">
                  <label className="conn-field-label" htmlFor={urlId}>
                    {t('conn.url')}
                  </label>
                  <input
                    id={urlId}
                    type="url"
                    className="conn-input conn-mono"
                    required
                    spellCheck={false}
                    value={dialog.url}
                    placeholder={t('conn.urlPh')}
                    onChange={(e) => setDialog({ ...dialog, url: e.target.value })}
                  />
                </div>
              )}

              <div className="conn-field-row">
                <span className="conn-field-label">
                  {t(dialog.kind === 'local' ? 'conn.env' : 'conn.headers')}
                </span>
                <div className="conn-field-val">
                  {dialog.rows.length > 0 && (
                    <div className="conn-kv-list">
                      {dialog.rows.map((row) => (
                        <div key={row.rowId} className="conn-kv-row">
                          <input
                            type="text"
                            className="conn-input conn-mono"
                            spellCheck={false}
                            value={row.key}
                            placeholder={t('conn.keyPh')}
                            aria-label={t('conn.keyPh')}
                            onChange={(e) => {
                              const key = e.target.value
                              setDialog({
                                ...dialog,
                                rows: dialog.rows.map((x) =>
                                  x.rowId === row.rowId ? { ...x, key, stored: x.stored && key === x.key } : x,
                                ),
                              })
                            }}
                          />
                          <input
                            type="password"
                            className="conn-input conn-mono"
                            autoComplete="off"
                            value={row.value}
                            placeholder={row.stored ? '••••' : t('conn.valuePh')}
                            aria-label={t('conn.valuePh')}
                            onChange={(e) => {
                              const value = e.target.value
                              setDialog({
                                ...dialog,
                                rows: dialog.rows.map((x) => (x.rowId === row.rowId ? { ...x, value } : x)),
                              })
                            }}
                          />
                          {row.stored && row.value === '' && (
                            <span className="conn-secret-tag">{t('conn.secretSet')}</span>
                          )}
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={t('common.remove')}
                            title={t('common.remove')}
                            onClick={() =>
                              setDialog({
                                ...dialog,
                                rows: dialog.rows.filter((x) => x.rowId !== row.rowId),
                              })
                            }
                          >
                            <XIcon size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    className="btn conn-small-btn"
                    onClick={() =>
                      setDialog({
                        ...dialog,
                        rows: [...dialog.rows, { rowId: nextRowId(), key: '', value: '', stored: false }],
                      })
                    }
                  >
                    <PlusIcon size={12} /> {t(dialog.kind === 'local' ? 'conn.addVar' : 'conn.addHeader')}
                  </button>
                </div>
              </div>

              <ProjectScopeField
                scopeAll={dialog.scopeAll}
                selected={dialog.projects}
                projects={projects}
                onScopeAll={(scopeAll) => setDialog({ ...dialog, scopeAll })}
                onToggleProject={toggleProject}
              />
            </div>
          )}

          {err && (
            <p className="pop-error conn-dialog-msg" role="alert">
              {err}
            </p>
          )}
          {formTest && (
            <p
              className={formTest.ok ? 'conn-test-ok conn-dialog-msg' : 'pop-error conn-dialog-msg'}
              role={formTest.ok ? 'status' : 'alert'}
            >
              {formTest.ok ? formatTools(formTest.tools) : testErrorText(t, formTest)}
            </p>
          )}
        </div>

        <footer className="conn-dialog-foot">
          <button
            className="btn conn-dialog-test"
            type="button"
            data-testid="connector-test"
            disabled={busy || testing}
            onClick={onTest}
          >
            {testing ? t('conn.testing') : t('conn.test')}
          </button>
          <button className="btn" type="button" disabled={busy || testing} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" type="submit" data-testid="connector-save" disabled={busy || testing}>
            {t('common.save')}
          </button>
        </footer>
      </form>
    </dialog>
  )
}

function RenameAccountDialog({
  connector,
  busy,
  onSave,
  onClose,
}: {
  connector: ConnectorView
  busy: boolean
  onSave(alias: string): Promise<void>
  onClose(): void
}) {
  const t = useT()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [alias, setAlias] = useState(connector.account ?? '')
  const baseId = useId()
  const titleId = `${baseId}-title`
  const inputId = `${baseId}-alias`

  useEffect(() => {
    const d = dialogRef.current
    if (!d) return
    if (!d.open) d.showModal()
    const input = d.querySelector<HTMLInputElement>('input')
    input?.focus()
    input?.select()
    return () => {
      if (d.open) d.close()
    }
  }, [])

  const onDialogClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (busy || e.target !== e.currentTarget) return
    const r = e.currentTarget.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      onClose()
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="conn-dialog conn-dialog-sm"
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
      onClick={onDialogClick}
    >
      <form
        className="conn-dialog-form"
        onSubmit={(e) => {
          e.preventDefault()
          void onSave(alias)
        }}
      >
        <header className="conn-dialog-head">
          <ConnectorLogo brand={connector.brand} size="sm" />
          <div className="conn-dialog-head-text">
            <h2 id={titleId} className="conn-dialog-title">
              {t('conn.renameTitle', { name: connector.name })}
            </h2>
            <p className="muted conn-dialog-sub">{t('conn.renameHint')}</p>
          </div>
          <button
            type="button"
            className="icon-btn conn-dialog-close"
            aria-label={t('common.close')}
            title={t('common.close')}
            disabled={busy}
            onClick={onClose}
          >
            <XIcon size={16} />
          </button>
        </header>
        <div className="conn-dialog-scroll">
          <div className="conn-fields-card">
            <div className="conn-field-row">
              <label className="conn-field-label" htmlFor={inputId}>
                {t('conn.account')}
              </label>
              <input
                id={inputId}
                type="text"
                className="conn-input"
                maxLength={80}
                value={alias}
                placeholder={t('conn.accountPh')}
                onChange={(e) => setAlias(e.target.value)}
              />
            </div>
          </div>
        </div>
        <footer className="conn-dialog-foot">
          <button className="btn" type="button" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            {t('common.save')}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
