// Compact workspace snapshot pushed by the UI and read on demand by agents through MCP tools,
// plus the agent panel action types (open / focus / close) sent back over the event stream.
// Pure: no DOM, no Node APIs, safe to import from both engine/ and ui/.
import type { Lang } from './i18n/index.js'
import { isPanelKind, type PanelKind } from './panelTabs.js'

/** Hard UTF-8 byte cap for a stored/returned workspace snapshot (~6 KB). */
export const WORKSPACE_SNAPSHOT_MAX_BYTES = 6 * 1024
/** Max characters kept from the private notepad in a snapshot. */
export const WORKSPACE_NOTES_MAX_CHARS = 2_000
/** Max trailing lines kept from the active terminal in a snapshot. */
export const WORKSPACE_TERMINAL_MAX_LINES = 40
/** Max queued agent panel actions per unfocused conversation. */
export const WORKSPACE_ACTION_QUEUE_MAX = 5

const MAX_SELECTION_TEXT = 500
const MAX_LINE_CHARS = 300
const MAX_URL_CHARS = 500
const MAX_TITLE_CHARS = 200
const MAX_PATH_CHARS = 400

// Same credential-looking path rule as engine/checkpoint.ts (SECRET): listed by path only, never content.
export const SECRET_PATH = new RegExp(
  String.raw`(^|/)(\.env[^/]*|id_(rsa|ed25519)[^/]*|\.npmrc|\.git-credentials|[._]netrc|\.pypirc|kubeconfig`
  + String.raw`|[^/]*\.(pem|key|p12|pfx|jks|keystore)|[^/]*\.tfstate(\.[^/]*)?|[^/]*(credentials|service[-_]account)[^/]*\.json`
  + String.raw`|secrets?\.(json|ya?ml|toml)|\.docker/config\.json)$|(^|/)\.(ssh|aws|kube|gnupg)/`,
  'i',
)

export function isSecretPath(rel: string): boolean {
  const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '')
  return SECRET_PATH.test(norm)
}

export const WORKSPACE_TOOLS_HINT: Record<Lang, string> = {
  'pt-BR': 'Quando a pessoa falar de algo que está na tela (este arquivo, essa página, aqui), workspace_state mostra o que ela tem aberto no app. As outras ferramentas do app (painel, terminal, notas, quadro Kanban, diário do projeto, rotinas, memória) estão no mesmo servidor MCP; se a sua lista tiver tool_search, é ela que as carrega. Para qualquer tarefa na web (abrir, visitar, olhar, clicar, preencher formulários, editar páginas), use sempre as ferramentas browser_* (browser_navigate, browser_read, browser_click, browser_type, browser_fill, browser_select, browser_key, browser_screenshot, browser_tabs, etc.) no navegador embutido do OpenWizard. Nunca abra ou controle o navegador ou a tela da pessoa: nada de start/Start-Process/explorer/open/xdg-open com uma URL, nada de python webbrowser, nada de pyautogui, pynput, automação de teclado/mouse ou capturas de tela, e nada de navegador embutido ou subagente de navegador da sua própria CLI. Só use o navegador externo da pessoa quando ela pedir explicitamente. Se o navegador embutido do app não conseguir fazer algo, diga isso e pergunte à pessoa em vez de tentar contornar. Quando a pessoa falar de um bot, ou quiser alguém vigiando, repetindo ou cuidando de algo, use os bots do OpenWizard (create_bot, delegate_task, e create_routine com o bot para vigiar ou repetir), nunca os subagentes ou temporizadores da sua própria CLI: esses a pessoa não vê.',
  en: 'When the person refers to something on screen (this file, that page, here), workspace_state shows what they have open in the app. The other app tools (panel, terminal, notes, Kanban board, project log, routines, memory) are in the same MCP server; if your list has tool_search, that is what loads them. For any web task (open, visit, look at, click, fill forms, edit pages), always act directly using the browser_* tools (browser_navigate, browser_read, browser_click, browser_type, browser_fill, browser_select, browser_key, browser_screenshot, browser_tabs, etc.) in OpenWizard\'s built-in browser. Never open or drive the person\'s own browser or screen: no start/Start-Process/explorer/open/xdg-open with a URL, no python webbrowser, no pyautogui, pynput, keyboard/mouse automation or screen grabs, and no built-in browser or browser subagent of your own CLI. Only use the person\'s external browser when they explicitly ask for it. If the in-app browser cannot do something, say so and ask the person instead of working around it. When the person names a bot, or wants someone watching, repeating or looking after something, use OpenWizard\'s bots (create_bot, delegate_task, and create_routine with the bot to watch or repeat), never your own CLI\'s subagents or timers: the person cannot see those.',
}

export type AgentPanelKind = 'files' | 'changes' | 'notes' | 'terminal' | 'browser' | 'pull_request' | 'task' | 'graph' | 'kanban'
export const AGENT_PANEL_KINDS: readonly AgentPanelKind[] = ['files', 'changes', 'notes', 'terminal', 'browser', 'pull_request', 'task', 'graph', 'kanban']

export function toPanelKind(k: unknown): PanelKind | null {
  if (k === 'pull_request' || k === 'pr') return 'pr'
  return isPanelKind(k) ? k : null
}

export type PanelAction =
  | { id: string; conversationId: string; op: 'open'; kind: PanelKind; target?: string; baseRev: number | null; at: number }
  | { id: string; conversationId: string; op: 'focus'; tabId?: string; kind?: PanelKind; baseRev: number | null; at: number }
  | { id: string; conversationId: string; op: 'close'; tabId?: string; kind?: PanelKind; baseRev: number | null; at: number }

/** Appends a panel action for an unfocused conversation, keeping at most the last `max` (default 5). */
export function enqueuePanelAction(queue: readonly PanelAction[], action: PanelAction, max = WORKSPACE_ACTION_QUEUE_MAX): PanelAction[] {
  if (max <= 0) return []
  const next = [...queue, action]
  return next.length > max ? next.slice(next.length - max) : next
}

export type FileSelection = {
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  text?: string
}

export type OpenFileDescriptor = {
  path: string
  secret?: true
  visibleLines?: [number, number]
  selection?: FileSelection
}

export type WorkspaceTabSummary = {
  id: string
  kind: PanelKind
  title: string
  active: boolean
}

export type BrowserTabSummary = {
  id: string
  url: string
  title: string
  active: boolean
}

export type WorkspaceActiveDetail =
  | { kind: 'files'; path: string | null; secret?: true; visibleLines?: [number, number]; selection?: FileSelection }
  | { kind: 'changes'; scope: 'last' | 'conversation' | 'uncommitted' | 'turn' | 'tool'; turnNumber?: number; turnId?: string; selectedFile: string | null }
  | { kind: 'notes'; text: string; truncated?: true }
  | { kind: 'terminal'; action?: string; running: boolean; lines: string[] }
  | { kind: 'browser'; tabs: BrowserTabSummary[] }
  | { kind: 'pr'; repo: string; number: number; url?: string }
  | { kind: 'task'; title?: string }

export type WorkspaceSnapshot = {
  conversationId: string
  route: string
  panelOpen: boolean
  rev: number
  draftLength: number
  openFile?: OpenFileDescriptor | null
  tabs: WorkspaceTabSummary[]
  activeTab: WorkspaceActiveDetail | null
  updatedAt?: number
}

export type WorkspaceSnapshotInput = {
  conversationId: string
  route?: unknown
  panelOpen?: unknown
  rev?: unknown
  draftLength?: unknown
  openFile?: unknown
  tabs?: unknown
  activeTab?: unknown
  updatedAt?: number
}

const encoder = new TextEncoder()
export const utf8Bytes = (s: string): number => encoder.encode(s).length

const clampStr = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const finiteInt = (v: unknown, min = 0): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.floor(v)) : undefined

function sanitizeVisibleLines(raw: unknown): [number, number] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined
  const a = finiteInt(raw[0], 1)
  const b = finiteInt(raw[1], 1)
  if (a === undefined || b === undefined) return undefined
  return a <= b ? [a, b] : [b, a]
}

function sanitizeSelection(raw: unknown, secret: boolean): FileSelection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const startLine = finiteInt(o.startLine, 1)
  const startCol = finiteInt(o.startCol, 1)
  const endLine = finiteInt(o.endLine, 1)
  const endCol = finiteInt(o.endCol, 1)
  if (startLine === undefined || startCol === undefined || endLine === undefined || endCol === undefined) return undefined
  const text = !secret && typeof o.text === 'string' && o.text.length > 0 ? o.text.slice(0, MAX_SELECTION_TEXT) : undefined
  return { startLine, startCol, endLine, endCol, ...(text !== undefined ? { text } : {}) }
}

function sanitizeOpenFile(raw: unknown): OpenFileDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const p = clampStr(o.path, MAX_PATH_CHARS).trim()
  if (!p) return null
  const secret = isSecretPath(p)
  const visibleLines = sanitizeVisibleLines(o.visibleLines)
  const selection = sanitizeSelection(o.selection, secret)
  return {
    path: p,
    ...(secret ? { secret: true as const } : {}),
    ...(visibleLines ? { visibleLines } : {}),
    ...(selection ? { selection } : {}),
  }
}

function sanitizeTabs(raw: unknown): WorkspaceTabSummary[] {
  if (!Array.isArray(raw)) return []
  const out: WorkspaceTabSummary[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    const id = clampStr(o.id, 128).trim()
    const kind = toPanelKind(o.kind)
    if (!id || !kind || seen.has(id)) continue
    seen.add(id)
    out.push({ id, kind, title: clampStr(o.title, MAX_TITLE_CHARS), active: o.active === true })
  }
  return out
}

function sanitizeActiveTab(raw: unknown): WorkspaceActiveDetail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const kind = toPanelKind(o.kind)
  if (!kind) return null
  if (kind === 'files') {
    const p = typeof o.path === 'string' && o.path.trim() ? clampStr(o.path.trim(), MAX_PATH_CHARS) : null
    const secret = p !== null && isSecretPath(p)
    const visibleLines = sanitizeVisibleLines(o.visibleLines)
    const selection = sanitizeSelection(o.selection, secret)
    return {
      kind: 'files',
      path: p,
      ...(secret ? { secret: true as const } : {}),
      ...(visibleLines ? { visibleLines } : {}),
      ...(selection ? { selection } : {}),
    }
  }
  if (kind === 'changes') {
    const rawScope = o.scope
    const scope = rawScope === 'conversation' || rawScope === 'uncommitted' || rawScope === 'turn' || rawScope === 'tool' ? rawScope : 'last'
    const turnNumber = finiteInt(o.turnNumber, 1)
    const turnId = typeof o.turnId === 'string' && o.turnId.trim() ? clampStr(o.turnId.trim(), 128) : undefined
    const selectedFile = typeof o.selectedFile === 'string' && o.selectedFile.trim() ? clampStr(o.selectedFile.trim(), MAX_PATH_CHARS) : null
    return {
      kind: 'changes',
      scope,
      ...(turnNumber !== undefined ? { turnNumber } : {}),
      ...(turnId ? { turnId } : {}),
      selectedFile,
    }
  }
  if (kind === 'notes') {
    const full = typeof o.text === 'string' ? o.text : ''
    const truncated = full.length > WORKSPACE_NOTES_MAX_CHARS || o.truncated === true
    return {
      kind: 'notes',
      text: full.slice(0, WORKSPACE_NOTES_MAX_CHARS),
      ...(truncated ? { truncated: true as const } : {}),
    }
  }
  if (kind === 'terminal') {
    const action = typeof o.action === 'string' && o.action.trim() ? clampStr(o.action.trim(), 128) : undefined
    const running = o.running === true
    let rawLines: string[] = []
    if (Array.isArray(o.lines)) {
      rawLines = o.lines.filter((x): x is string => typeof x === 'string')
    } else if (typeof o.text === 'string' && o.text.length > 0) {
      rawLines = o.text.replace(/\r\n?/g, '\n').split('\n')
      if (rawLines.length > 1 && rawLines.at(-1) === '') rawLines.pop()
    }
    const lines = rawLines.slice(-WORKSPACE_TERMINAL_MAX_LINES).map((l) => l.slice(0, MAX_LINE_CHARS))
    return { kind: 'terminal', ...(action ? { action } : {}), running, lines }
  }
  if (kind === 'browser') {
    const tabs: BrowserTabSummary[] = []
    if (Array.isArray(o.tabs)) {
      for (const t of o.tabs) {
        if (!t || typeof t !== 'object' || Array.isArray(t)) continue
        const x = t as Record<string, unknown>
        const id = clampStr(x.id, 128).trim()
        if (!id) continue
        // Safety: only URL and title (never page text, cookies, or form values).
        tabs.push({
          id,
          url: clampStr(x.url, MAX_URL_CHARS),
          title: clampStr(x.title, MAX_TITLE_CHARS),
          active: x.active === true,
        })
      }
    }
    return { kind: 'browser', tabs }
  }
  if (kind === 'pr') {
    const repo = clampStr(o.repo, 200).trim()
    const number = finiteInt(o.number, 1) ?? 0
    const url = typeof o.url === 'string' && /^https?:\/\//i.test(o.url) ? clampStr(o.url, MAX_URL_CHARS) : undefined
    return { kind: 'pr', repo, number, ...(url ? { url } : {}) }
  }
  const title = typeof o.title === 'string' && o.title.trim() ? clampStr(o.title.trim(), MAX_TITLE_CHARS) : undefined
  return { kind: 'task', ...(title ? { title } : {}) }
}

/** Cuts `s` so the serialized JSON of the containing snapshot fits in `maxBytes`. */
function shrinkTextField(snap: WorkspaceSnapshot, get: () => string, set: (v: string) => void, maxBytes: number): void {
  let text = get()
  if (!text) return
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    set(text.slice(0, mid))
    if (utf8Bytes(JSON.stringify(snap)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  set(text.slice(0, lo))
}

/**
 * Normalizes, redacts secrets, and caps a workspace snapshot to at most `maxBytes` UTF-8 bytes (~6 KB).
 */
export function buildWorkspaceSnapshot(input: WorkspaceSnapshotInput, maxBytes = WORKSPACE_SNAPSHOT_MAX_BYTES): WorkspaceSnapshot {
  const activeTab = sanitizeActiveTab(input.activeTab)
  const rawOpenFile = sanitizeOpenFile(input.openFile)
  // Avoid duplicating open file details when the active panel tab is already 'files'.
  const openFile = activeTab?.kind === 'files' ? undefined : (rawOpenFile ?? undefined)

  const snap: WorkspaceSnapshot = {
    conversationId: clampStr(input.conversationId, 128),
    route: clampStr(input.route, 200) || `conversation:${clampStr(input.conversationId, 128)}`,
    panelOpen: input.panelOpen === true,
    rev: finiteInt(input.rev, 0) ?? 0,
    draftLength: finiteInt(input.draftLength, 0) ?? 0,
    ...(openFile ? { openFile } : {}),
    tabs: sanitizeTabs(input.tabs),
    activeTab,
    ...(typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) ? { updatedAt: input.updatedAt } : {}),
  }

  if (utf8Bytes(JSON.stringify(snap)) <= maxBytes) return snap

  // 1. Shrink notes text first.
  if (snap.activeTab?.kind === 'notes' && snap.activeTab.text.length > 0) {
    const notes = snap.activeTab
    notes.truncated = true
    shrinkTextField(snap, () => notes.text, (v) => { notes.text = v }, maxBytes)
    if (utf8Bytes(JSON.stringify(snap)) <= maxBytes) return snap
  }

  // 2. Drop oldest terminal lines, then shrink remaining lines if needed.
  if (snap.activeTab?.kind === 'terminal') {
    const term = snap.activeTab
    while (term.lines.length > 0 && utf8Bytes(JSON.stringify(snap)) > maxBytes) {
      term.lines.shift()
    }
    if (utf8Bytes(JSON.stringify(snap)) <= maxBytes) return snap
  }

  // 3. Drop selection text from files / openFile.
  if (snap.activeTab?.kind === 'files' && snap.activeTab.selection?.text) {
    delete snap.activeTab.selection.text
    if (utf8Bytes(JSON.stringify(snap)) <= maxBytes) return snap
  }
  if (snap.openFile?.selection?.text) {
    delete snap.openFile.selection.text
    if (utf8Bytes(JSON.stringify(snap)) <= maxBytes) return snap
  }

  // 4. Trim inactive browser tabs if there are many.
  if (snap.activeTab?.kind === 'browser') {
    const b = snap.activeTab
    while (b.tabs.length > 1 && utf8Bytes(JSON.stringify(snap)) > maxBytes) {
      const idx = b.tabs.findIndex((t) => !t.active)
      b.tabs.splice(idx >= 0 ? idx : 0, 1)
    }
    if (utf8Bytes(JSON.stringify(snap)) <= maxBytes) return snap
  }

  // 5. Trim non-active panel tabs if there are many.
  while (snap.tabs.length > 1 && utf8Bytes(JSON.stringify(snap)) > maxBytes) {
    const idx = snap.tabs.findIndex((t) => !t.active)
    snap.tabs.splice(idx >= 0 ? idx : 0, 1)
  }
  if (utf8Bytes(JSON.stringify(snap)) <= maxBytes) return snap

  // 6. Last resort: drop activeTab detail if still over budget.
  snap.activeTab = null
  return snap
}
