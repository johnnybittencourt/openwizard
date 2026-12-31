// Pure helpers, caps, approval policies, and deferred tool-search logic for agent workspace tools
// (file_read_open, changes_read, terminal_read, terminal_send, notes_read, notes_append, tool_search).
// Pure: no DOM, no Node APIs, safe to import from engine/, shared/, and mcp.ts.
import { BRAND } from './brand.js'
import { channelPeerNodeId, childrenOf, hasDelegates, isTeamLeader, migrateTeam, resolveTeam } from './team.js'
import type { Level, TeamConfig } from './views.js'

/** Max lines returned in a single file_read_open call. */
export const FILE_READ_MAX_LINES = 400
/** Default lines returned by file_read_open when neither visibleLines nor a range is provided. */
export const FILE_READ_DEFAULT_LINES = 200
/** Hard UTF-8 byte cap for file_read_open content (~32 KiB). */
export const FILE_READ_MAX_BYTES = 32 * 1024

/** Max changed files listed in a single changes_read call. */
export const CHANGES_MAX_FILES = 200
/** Hard UTF-8 byte cap for a single file patch in changes_read (~24 KiB). */
export const CHANGES_MAX_PATCH_BYTES = 24 * 1024

/** Hard upper bound on lines returned by terminal_read (N <= 400). */
export const TERMINAL_READ_MAX_LINES = 400
/** Default lines returned by terminal_read when N is omitted. */
export const TERMINAL_READ_DEFAULT_LINES = 100
/** Hard UTF-8 byte cap for terminal_read output (~32 KiB). */
export const TERMINAL_READ_MAX_BYTES = 32 * 1024

/** Default execution timeout for terminal_send (15 s). */
export const TERMINAL_SEND_DEFAULT_TIMEOUT_MS = 15_000
/** Max execution timeout for terminal_send (60 s). */
export const TERMINAL_SEND_MAX_TIMEOUT_MS = 60_000
/** Min execution timeout for terminal_send (500 ms). */
export const TERMINAL_SEND_MIN_TIMEOUT_MS = 500
/** Max command length accepted by terminal_send. */
export const TERMINAL_SEND_MAX_CMD_CHARS = 4_000

/** Max characters returned by notes_read. */
export const NOTES_READ_MAX_CHARS = 32_000
/** Max characters accepted in a single notes_append call. */
export const NOTES_APPEND_MAX_CHARS = 32_000

/** Default and max result counts for tool_search. */
export const TOOL_SEARCH_DEFAULT_LIMIT = 10
export const TOOL_SEARCH_MAX_LIMIT = 30

const encoder = new TextEncoder()
export const agentUtf8Bytes = (s: string): number => encoder.encode(s).length

/** Strips ANSI CSI/OSC escape sequences and normalizes CR/CRLF to LF. */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\r\n?/g, '\n')
}

/**
 * Approval policy for terminal_send:
 * - Asks for approval in 'ask' ("Perguntar antes") and 'edits' modes.
 * - Runs directly only in 'full' access.
 */
export function requiresTerminalApproval(level: Level): boolean {
  return level !== 'full'
}

/**
 * Approval policy for notes_append:
 * - Shows as a proposal the person accepts unless the conversation has 'full' access.
 */
export function requiresNotesAppendApproval(level: Level): boolean {
  return level !== 'full'
}

/** The app's own tools the AI's CLI does not ask about: they read, keep the app's notes and cards, or the app itself asks the person
 *  where it matters (a new site, a payment, the terminal, the chat's notes). What starts other AIs, schedules work, forgets or opens
 *  the person's mail still asks. A new tool asks until it is added here. */
export const OPEN_TOOLS: ReadonlySet<string> = new Set(['tool_search', 'workspace_state', 'file_read_open', 'changes_read', 'terminal_read',
  'terminal_send', 'notes_read', 'notes_append', 'list_routines', 'list_chats', 'read_chat', 'search_chats', 'post_progress', 'task_status',
  'list_workers', 'search_notes', 'read_note', 'write_note', 'propose_note', 'log_entry', 'list_cards', 'save_card', 'remember', 'recall',
  'look_at_page', 'browser_tabs', 'browser_read', 'browser_navigate', 'browser_click', 'browser_type', 'browser_fill', 'browser_select',
  'browser_key', 'browser_screenshot', 'browser_scroll', 'browser_wait', 'browser_upload', 'browser_back', 'browser_forward',
  'browser_reload', 'browser_new_tab', 'browser_close_tab', 'panel_open', 'panel_focus', 'panel_close'])

/** Those that only read. A CLI runs the calls of one step one after the other, unless the tool says it reads: then side by side.
 *  The page tools are left out: a click and the reading after it keep their order. */
const READ_TOOLS: ReadonlySet<string> = new Set(['workspace_state', 'file_read_open', 'changes_read', 'terminal_read', 'notes_read',
  'list_routines', 'list_chats', 'read_chat', 'search_chats', 'task_status', 'list_workers', 'search_notes', 'read_note', 'list_cards', 'recall'])

type Asked = { tool?: unknown; input?: Record<string, unknown> | null; _meta?: { tool_params?: unknown } | null }
/** The tool of a server (the app's own or a connector's) a CLI's question is about; each CLI names both in its own way. null: something else. */
export function askedServerTool(detail: unknown): { server: string; tool: string; input: unknown } | null {
  const d = (detail ?? {}) as Asked
  const s = (v: unknown) => (typeof v === 'string' ? v : '')
  const m = /^mcp__(.+?)__(.+)$/.exec(s(d.tool))
  if (m) return { server: m[1]!, tool: m[2]!, input: d.input } // Claude Code
  if (s(d.input?.serverName) && s(d.tool)) return { server: s(d.input!.serverName), tool: s(d.tool), input: d._meta?.tool_params } // Codex
  if (s(d.input?.ServerName) && s(d.input!.ToolName)) return { server: s(d.input!.ServerName), tool: s(d.input!.ToolName), input: d.input!.Arguments } // Antigravity
  return null
}

/** The app's own tool a CLI asks about (null: anything else). No connector can take the server's name (connectorsForProject). An AI
 *  askedServerTool does not know goes on asking. */
export function ownToolAsked(detail: unknown): string | null {
  const t = askedServerTool(detail)
  return t?.server === BRAND.id ? t.tool : null
}

export const TYPED = '••••'
// The whole name, with its server in front or its arguments behind (Gemini's title is `browser_type(ref: e1, text: ...)`):
// a shell command that only mentions one is not a call. preview_*: the previous app's tools, in imported chats.
const TYPES = /^[\w.:/-]*?(?<![a-z])((?:browser_(?:type|fill)|preview_type))(?=\s*\(|$)/i
const READS = /^[\w.:/-]*?(?<![a-z])browser_read(?=\s*\(|$)/i
const objOf = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null)
const names = (tool: unknown, input: unknown): string[] => [tool, objOf(input)?.ToolName].filter((x): x is string => typeof x === 'string')
/** A call that types into a page, however the CLI names it (Antigravity: a generic tool with ToolName in its input). */
export const typesText = (tool: unknown, input?: unknown): boolean => names(tool, input).some((n) => TYPES.test(n)
  || (/(?:^|[^a-z])preview_act$/i.test(n) && objOf(input)?.action === 'type'))
/** A read of the page: its output lists what the fields hold. */
export const readsFields = (tool: unknown, input?: unknown): boolean => names(tool, input).some((n) => READS.test(n))
export const hideFieldValues = (output: string): string => output.replace(/value=(\\*)"[\s\S]*?(?<!\\)\1"/g, `value=$1"${TYPED}$1"`)
/** The tool's name alone, when a CLI's title for it carries the arguments. */
export const typedName = (tool: string): string => (/^[\w.:/-]+$/.test(tool) ? tool : TYPES.exec(tool)?.[1] ?? tool)
/** The input of such a call without what was typed: it may be a password, a token or a code, and the history keeps every call. */
export function hideTyped(input: unknown): unknown {
  const o = objOf(input)
  if (!o) return input == null ? input : TYPED
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === 'text' || k === 'value' ? TYPED
    : k === 'Arguments' || k === 'arguments' ? hideTyped(v)
    : k === 'fields' ? (Array.isArray(v) ? v.map(hideTyped) : TYPED) : v]))
}
/** The same for an approval; the very same object when it is about something else. */
export function hideTypedRequest<R extends { summary: string; detail?: unknown }>(r: R): R {
  const d = objOf(r.detail) ?? {}
  const tool = [d.tool, objOf(d.toolCall)?.title, r.summary].find((x) => typesText(x, d.input))
  if (!tool) return r
  const { toolCall: _, ...rest } = d // the CLI's own copies of the call
  const meta = objOf(d._meta), name = typedName(String(d.tool ?? tool))
  return { ...r, summary: name, detail: { ...rest, tool: name, ...('input' in d && { input: hideTyped(d.input) }), ...(meta && { _meta: { tool_params: hideTyped(meta.tool_params) } }) } }
}

/** Clamps a terminal_send timeout to [500 ms, 60 s]. */
export function clampTerminalTimeout(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : TERMINAL_SEND_DEFAULT_TIMEOUT_MS
  return Math.max(TERMINAL_SEND_MIN_TIMEOUT_MS, Math.min(TERMINAL_SEND_MAX_TIMEOUT_MS, n))
}

/** Clamps terminal_read line count to [1, 400] (default 100). */
export function clampTerminalLines(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : TERMINAL_READ_DEFAULT_LINES
  return Math.max(1, Math.min(TERMINAL_READ_MAX_LINES, n))
}

const posInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : undefined

/**
 * Resolves a 1-based inclusive [startLine, endLine] range for file_read_open:
 * - Explicit startLine/endLine take precedence over fallbackRange (e.g. visibleLines).
 * - Clamped to [1, totalLines] and capped to at most `maxLines` lines.
 */
export function clampLineRange(
  opts: { startLine?: unknown; endLine?: unknown; fallbackRange?: readonly [number, number] | null },
  totalLines: number,
  maxLines = FILE_READ_MAX_LINES,
  defaultLines = FILE_READ_DEFAULT_LINES,
): { startLine: number; endLine: number; rangeCapped: boolean } {
  const safeTotal = Math.max(0, Math.floor(totalLines))
  if (safeTotal === 0) return { startLine: 1, endLine: 0, rangeCapped: false }
  const limit = Math.max(1, Math.floor(maxLines))
  const reqStart = posInt(opts.startLine)
  const reqEnd = posInt(opts.endLine)
  const hasReq = reqStart !== undefined || reqEnd !== undefined

  let start: number
  let end: number
  if (hasReq) {
    start = reqStart ?? 1
    end = reqEnd ?? Math.min(safeTotal, start + defaultLines - 1)
  } else if (opts.fallbackRange) {
    start = Math.max(1, Math.floor(opts.fallbackRange[0]))
    end = Math.max(start, Math.floor(opts.fallbackRange[1]))
  } else {
    start = 1
    end = Math.min(safeTotal, defaultLines)
  }

  if (start > end) {
    const tmp = start
    start = end
    end = tmp
  }
  start = Math.max(1, Math.min(safeTotal, start))
  end = Math.max(start, Math.min(safeTotal, end))

  let rangeCapped = false
  if (end - start + 1 > limit) {
    end = start + limit - 1
    rangeCapped = true
  }
  return { startLine: start, endLine: end, rangeCapped }
}

/** Slices UTF-8 string to fit within `maxBytes` without splitting surrogate pairs. */
function sliceUtf8Prefix(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (agentUtf8Bytes(s) <= maxBytes) return s
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (agentUtf8Bytes(s.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  let end = lo
  if (end > 0) {
    const code = s.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return s.slice(0, end)
}

export type SlicedFileResult = {
  text: string
  startLine: number
  endLine: number
  totalLines: number
  truncated: boolean
}

/** Extracts 1-based inclusive lines [startLine..endLine] from `content`, capped at `maxBytes` UTF-8 bytes. */
export function sliceLinesCapped(
  content: string,
  opts: { startLine?: unknown; endLine?: unknown; fallbackRange?: readonly [number, number] | null },
  maxLines = FILE_READ_MAX_LINES,
  maxBytes = FILE_READ_MAX_BYTES,
): SlicedFileResult {
  const normalized = content.replace(/\r\n?/g, '\n')
  const allLines = normalized.length === 0 ? [] : normalized.split('\n')
  const totalLines = allLines.length
  if (totalLines === 0) {
    return { text: '', startLine: 1, endLine: 0, totalLines: 0, truncated: false }
  }
  const { startLine, endLine, rangeCapped } = clampLineRange(opts, totalLines, maxLines)
  const slice = allLines.slice(startLine - 1, endLine)
  const joined = slice.join('\n')
  if (agentUtf8Bytes(joined) <= maxBytes) {
    return { text: joined, startLine, endLine, totalLines, truncated: rangeCapped }
  }
  const cut = sliceUtf8Prefix(joined, maxBytes)
  const lastNl = cut.lastIndexOf('\n')
  const final = lastNl > 0 ? cut.slice(0, lastNl) : cut
  const actualCount = final.length === 0 ? 0 : final.split('\n').length
  return {
    text: final,
    startLine,
    endLine: Math.max(startLine, startLine + actualCount - 1),
    totalLines,
    truncated: true,
  }
}

export type TerminalTailResult = {
  lines: string[]
  totalLines: number
  truncated: boolean
}

/**
 * Strips ANSI escapes, takes at most the last `N` lines (N <= 400), and caps the total UTF-8 bytes
 * from the tail so the newest output is always preserved.
 */
export function tailLinesCapped(
  raw: string,
  requestedLines?: unknown,
  maxLines = TERMINAL_READ_MAX_LINES,
  maxBytes = TERMINAL_READ_MAX_BYTES,
): TerminalTailResult {
  const limit = Math.min(maxLines, clampTerminalLines(requestedLines))
  const clean = stripAnsi(raw)
  if (!clean) return { lines: [], totalLines: 0, truncated: false }
  const split = clean.split('\n')
  if (split.length > 1 && split.at(-1) === '') split.pop()
  const totalLines = split.length
  let truncated = totalLines > limit
  const tail = split.slice(-limit)

  const kept: string[] = []
  let bytes = 0
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i]!
    const lineBytes = agentUtf8Bytes(line) + (kept.length > 0 ? 1 : 0)
    if (bytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        // Keep the tail of a single huge line so output is never empty when data exists.
        const rev = [...line].reverse().join('')
        const prefix = sliceUtf8Prefix(rev, maxBytes)
        kept.push([...prefix].reverse().join(''))
      }
      truncated = true
      break
    }
    kept.push(line)
    bytes += lineBytes
  }
  kept.reverse()
  return { lines: kept, totalLines, truncated }
}

/** Joins an addition (with an optional Markdown heading) onto existing notepad text. */
export function appendNotesText(existing: string, addition: string, heading?: string): string {
  const body = addition.replace(/\r\n?/g, '\n').trim()
  const cleanHeading = heading?.replace(/\r\n?/g, ' ').replace(/\s+/g, ' ').trim()
  const block = cleanHeading ? `## ${cleanHeading}\n${body}` : body
  const base = existing.replace(/\r\n?/g, '\n').trimEnd()
  if (!base) return `${block}\n`
  return `${base}\n\n${block}\n`
}

// --- Deferred tool listing & tool_search ---------------------------------------------------------

export type McpToolSpec = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  category: string
  keywords?: readonly string[]
  /** When true, included in the compact up-front tools/list response. */
  eager?: boolean
}

export type McpToolWire = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: { readOnlyHint: true }
  _meta?: { 'anthropic/alwaysLoad': true }
}

/** `atHand` (the session's extras) comes with the whole list only. Handing work to the team waits for the answer, so two of them run
 *  side by side like the reads; and Claude Code, which spends a step to load an MCP tool's schema, gets these already loaded. */
export function toWireTool(spec: McpToolSpec, atHand?: ReadonlySet<string>): McpToolWire {
  const wire: McpToolWire = { name: spec.name, description: spec.description, inputSchema: spec.inputSchema }
  const mine = atHand?.has(spec.name)
  if (atHand && (READ_TOOLS.has(spec.name) || (mine && spec.name === 'delegate_task'))) wire.annotations = { readOnlyHint: true }
  if (mine) wire._meta = { 'anthropic/alwaysLoad': true }
  return wire
}

export const DELEGATION_EAGER_TOOLS = ['delegate_task', 'task_status'] as const
/** The project's other chats, and what almost every task there ends with. */
export const PROJECT_CHAT_EAGER_TOOLS = ['read_chat', 'search_chats', 'log_entry', 'save_card'] as const
/** A bot's up-front tools: talk within its project, report progress; nothing that opens chats (one leading its own chat also delegates). */
export const BOT_EAGER_TOOLS = ['list_chats', 'read_chat', 'search_chats', 'send_to_chat', 'ask_chat', 'task_status', 'post_progress'] as const
/** Not offered to a bot called into a chat it does not own: it answers there instead. */
export const BOT_HIDDEN_TOOLS = ['open_chat', 'delegate_task', 'start_worker', 'create_bot'] as const
/** Bots the AIs may leave in one project (or outside any): a loop stops here. */
export const AI_BOTS_MAX = 12
/** How long delegate_task keeps its caller waiting for the answer. */
export const DELEGATE_WAIT_MS = 5 * 60_000
/** The longest answer handed over as a tool result; a longer delegated one also arrives whole, as a message. */
export const ANSWER_MAX_CHARS = 24_000
export const BOT_CALL_REFUSAL = 'not available in a bot call; answer here'

/** Extra MCP tool names exposed up front (eager) for a conversation based on team role and project scope. */
export function extraEagerToolNames(opts: {
  agentId: string
  projectId: string | null
  channel?: string | null
  projectTeam?: TeamConfig | null
  personalTeam?: TeamConfig | null
  bot?: boolean
  guest?: boolean /* a bot called into a chat it does not own */
}): string[] {
  const { team } = resolveTeam(opts.projectTeam, opts.personalTeam)
  if (opts.bot) return [...new Set([...BOT_EAGER_TOOLS, ...(opts.projectId ? PROJECT_CHAT_EAGER_TOOLS : []), ...(!opts.guest && hasDelegates(team, opts) ? ['delegate_task'] : [])])]
  const out: string[] = []
  if (team.members.length > 0) {
    const g = migrateTeam(team)
    const myNodeId = channelPeerNodeId({ agentId: opts.agentId, channel: opts.channel }, g)
    const canDelegateHere = myNodeId !== null && (isTeamLeader(g, opts.agentId, myNodeId) || childrenOf(g, myNodeId).length > 0)
    if (canDelegateHere) out.push(...DELEGATION_EAGER_TOOLS)
  }
  if (opts.projectId) out.push(...PROJECT_CHAT_EAGER_TOOLS)
  return out
}

/** Returns only the up-front core tools for tools/list (saves tokens). */
export function eagerTools(catalog: readonly McpToolSpec[], extra?: ReadonlySet<string> | readonly string[],
  o: { noBrowser?: boolean } = {}): McpToolWire[] {
  const extraSet = extra ? (extra instanceof Set ? extra : new Set(extra)) : null
  return catalog.filter((t) => (t.eager === true && !(o.noBrowser && t.category === 'browser')) || (extraSet?.has(t.name) ?? false))
    .map((t) => toWireTool(t))
}

export type ToolSearchResult =
  | {
      mode: 'names'
      totalCatalog: number
      matches: McpToolWire[]
      notFound: string[]
    }
  | {
      mode: 'search'
      query: string
      totalCatalog: number
      matches: McpToolWire[]
    }
  | {
      mode: 'index'
      totalCatalog: number
      eagerCount: number
      deferredCount: number
      categories: Record<string, { name: string; description: string }[]>
    }

/**
 * Searches the full MCP tool catalog:
 * - `names`: returns exact full schemas for the requested tool names.
 * - `query`: ranks tools by name, category, keywords, and description, returning full schemas up to `limit`.
 * - neither: returns a compact category index (names + 1-line descriptions, no schemas) of deferred tools.
 */
export function searchTools(
  catalog: readonly McpToolSpec[],
  opts: { query?: unknown; names?: unknown; limit?: unknown; listed?: ReadonlySet<string> /* what tools/list shows now */ } = {},
): ToolSearchResult {
  const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : TOOL_SEARCH_DEFAULT_LIMIT
  const limit = Math.max(1, Math.min(TOOL_SEARCH_MAX_LIMIT, rawLimit))

  if (Array.isArray(opts.names) && opts.names.length > 0) {
    const byName = new Map(catalog.map((t) => [t.name.toLowerCase(), t]))
    const matches: McpToolWire[] = []
    const notFound: string[] = []
    const seen = new Set<string>()
    for (const raw of opts.names) {
      if (typeof raw !== 'string') continue
      const key = raw.trim().toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      const hit = byName.get(key)
      if (hit) matches.push(toWireTool(hit))
      else notFound.push(raw.trim())
    }
    return { mode: 'names', totalCatalog: catalog.length, matches, notFound }
  }

  const query = typeof opts.query === 'string' ? opts.query.trim() : ''
  if (!query || query === '*') {
    const categories: Record<string, { name: string; description: string }[]> = {}
    let eagerCount = 0
    let deferredCount = 0
    for (const t of catalog) {
      if (t.eager && (opts.listed?.has(t.name) ?? true)) {
        eagerCount++
        continue
      }
      deferredCount++
      const list = categories[t.category] ?? (categories[t.category] = [])
      const short = t.description.length > 140 ? `${t.description.slice(0, 137)}...` : t.description
      list.push({ name: t.name, description: short })
    }
    return { mode: 'index', totalCatalog: catalog.length, eagerCount, deferredCount, categories }
  }

  const qLower = query.toLowerCase()
  const tokens = qLower.split(/[\s,]+/).filter(Boolean)

  const scored: { spec: McpToolSpec; score: number }[] = []
  for (const spec of catalog) {
    if (spec.name === 'tool_search') continue
    const nameL = spec.name.toLowerCase()
    const catL = spec.category.toLowerCase()
    const kwL = (spec.keywords ?? []).map((k) => k.toLowerCase())
    const descL = spec.description.toLowerCase()

    let score = 0
    if (nameL === qLower) score += 1000
    else if (nameL.startsWith(qLower)) score += 400
    else if (nameL.includes(qLower)) score += 250

    for (const tok of tokens) {
      if (nameL === tok) score += 300
      else if (nameL.includes(tok)) score += 120
      if (catL === tok) score += 150
      else if (catL.includes(tok)) score += 80
      if (kwL.some((k) => k === tok)) score += 110
      else if (kwL.some((k) => k.includes(tok))) score += 60
      if (descL.includes(tok)) score += 25
    }
    if (score > 0) scored.push({ spec, score })
  }

  scored.sort((a, b) => b.score - a.score || Number(b.spec.eager ?? false) - Number(a.spec.eager ?? false) || a.spec.name.localeCompare(b.spec.name))
  return {
    mode: 'search',
    query,
    totalCatalog: catalog.length,
    matches: scored.slice(0, limit).map((x) => toWireTool(x.spec)),
  }
}
