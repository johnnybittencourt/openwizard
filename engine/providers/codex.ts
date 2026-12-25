// Codex through `codex app-server` (JSON-RPC on stdio). The level goes in every turn/start, so a level change
// applies on the next turn without a respawn. Types come from the generated codex-protocol.ts.
import pkg from '../../package.json' with { type: 'json' }
import { BRAND } from '../../shared/brand.js'
import { classify } from '../failure.js'
import { longPath } from '../gitexec.js'
import type { AnswerView, Failure, LimitWindow, McpServer, Level, OpenOpts, ProviderAdapter, ProviderEvent, ProviderModelView, QuestionView, ToolKind, TurnInput, Usage } from '../model.js'
import { redact } from '../redact.js'
import type * as P from './codex-protocol.js'
import { failure, RpcError, startFailure, stdioPeer, type Id } from './jsonrpc.js'
import { answerList, outTail, questionViews, refusedWith, todoViews } from './claude.js'

/** Shared initialize params for `codex app-server` (reused by usageProbe). */
export const CODEX_INIT_PARAMS: P.InitializeParams = {
  clientInfo: { name: BRAND.id, title: null, version: pkg.version },
  capabilities: null,
}

const DEFAULT_SESSION_MINS = 300
const DEFAULT_WEEKLY_MINS = 10_080

function codexWindow(raw: unknown, fallbackMins: number): LimitWindow | null {
  if (!raw || typeof raw !== 'object') return null
  const w = raw as Record<string, unknown>
  const pct = w.usedPercent
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0) return null
  const mins = typeof w.windowDurationMins === 'number' && Number.isFinite(w.windowDurationMins) && w.windowDurationMins > 0
    ? Math.round(w.windowDurationMins)
    : fallbackMins
  const rawReset = w.resetsAt
  const resetsAt = typeof rawReset === 'number' && Number.isFinite(rawReset)
    ? (rawReset < 1e12 ? rawReset * 1000 : rawReset)
    : null
  return { mins, usedPercent: Math.min(100, Math.round(pct)), resetsAt }
}

/** Codex RateLimitSnapshot -> LimitWindow[] (primary -> session window, secondary -> weekly by windowDurationMins). */
export function codexRateLimitWindows(raw: unknown): LimitWindow[] {
  if (!raw || typeof raw !== 'object') return []
  const rl = raw as Record<string, unknown>
  const out: LimitWindow[] = []
  const primary = codexWindow(rl.primary, DEFAULT_SESSION_MINS)
  if (primary) out.push(primary)
  const secondary = codexWindow(rl.secondary, DEFAULT_WEEKLY_MINS)
  if (secondary) out.push(secondary)
  return out.sort((a, b) => a.mins - b.mins)
}

const LEVELS: Record<Level, { approvalPolicy: P.AskForApproval; sandbox: P.SandboxMode }> = {
  ask: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  edits: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
}
const sandboxPolicy = (s: P.SandboxMode): P.SandboxPolicy =>
  s === 'danger-full-access' ? { type: 'dangerFullAccess' }
  : s === 'read-only' ? { type: 'readOnly', networkAccess: false }
  : { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
const input = (text: string): P.UserInput[] => [{ type: 'text', text, text_elements: [] }]

/** Its small model answered "I can't see that file" to the first question of a chat 5 times in 6; told this, it opened the file 6 in 6. */
const OPENS_FILES = 'You have a working shell in this folder. When a request is about a file or a folder, open it with the shell before you answer. '
  + 'Never answer that you cannot see a file before you tried to open it.'

export function codexThreadParams(o: Pick<OpenOpts, 'cwd' | 'model' | 'level' | 'systemPrompt' | 'mcp'>, agent?: string): P.ThreadStartParams {
  return { cwd: o.cwd, model: o.model, ...LEVELS[o.level], ephemeral: false,
    developerInstructions: [o.systemPrompt, OPENS_FILES].filter(Boolean).join('\n\n'),
    ...(o.mcp?.length && { config: codexMcpConfig(o.mcp, agent) }) }
}
/** Sent on every turn: the turn row's level, model and effort win (rule 9 without a respawn). */
export function codexTurnParams(threadId: string, i: TurnInput): P.TurnStartParams {
  const l = LEVELS[i.level]
  return { threadId, input: input(i.text), clientUserMessageId: i.turnId, model: i.model, effort: i.effort,
    approvalPolicy: l.approvalPolicy, sandboxPolicy: sandboxPolicy(l.sandbox) }
}

type Decision = { allow: boolean; note?: string; answers?: AnswerView[]; cancelled?: true }
/** requestUserInput questions as the app shows them (codex has no multi-select; isOther = free text allowed). */
/** Our MCP servers as the thread's own config, on top of the person's config.toml: over the pipe, never in the argv, which any
 *  user of the machine may list (tokens and keys). */
export const codexMcpConfig = (servers: readonly McpServer[] = [], agent = ''): NonNullable<P.ThreadStartParams['config']> => ({
  // Codex's own helpers take the names of the bots in the person's team and answer in their place. Before 0.150 this option is an error.
  ...(servers.some((s) => s.team) && /\/(?:[1-9]\d*\.|0\.(?:1[5-9]\d|[2-9]\d\d)\.)/.test(agent) && { 'agents.enabled': false }),
  ...Object.fromEntries(servers.flatMap((s) => (s.url || s.command ? [[`mcp_servers.${s.name.replace(/[^\w-]/g, '_')}`, {
    ...(s.url ? { url: s.url, http_headers: s.headers ?? {} } : { command: s.command!, args: s.args ?? [], env: s.env ?? {} }),
    ...(s.waitMs && { tool_timeout_sec: s.waitMs / 1000 }) }]] : []))) })

export const codexQuestions =(p: P.ToolRequestUserInputParams): QuestionView[] => questionViews(p.questions, (q) => ({ id: String(q.id) }))
/** The reply: each question's id with its labels, or the typed text; Pular (or an expiry) answers nothing. */
export function codexAnswers(p: P.ToolRequestUserInputParams, d: Decision): P.ToolRequestUserInputResponse {
  const by = new Map((d.allow ? d.answers ?? [] : []).map((a) => [a.id, a]))
  return { answers: Object.fromEntries(p.questions.map((q) => [q.id, { answers: answerList(by.get(String(q.id))) }])) }
}

/** Last model/list seen (one call per process), for the model picker. */
export let codexModels: readonly P.Model[] = []
export const codexModelViews = (models: readonly P.Model[]): ProviderModelView[] => models.filter((m) => !m.hidden).map((m) => ({
  id: m.model || m.id, name: m.displayName || m.model || m.id, ...(m.description ? { description: m.description } : {}) }))

const TOOLS: Partial<Record<P.ThreadItem['type'], ToolKind>> = { commandExecution: 'command', fileChange: 'file_change',
  mcpToolCall: 'mcp', webSearch: 'read' }
const HELPER_ITEMS: ReadonlySet<unknown> = new Set(['subAgentActivity', 'collabAgentToolCall'])
// Attachments: app-server has no add-dir flag (checked on --help of the tested version); its workspace-write sandbox
// reads outside the folder anyway, and anything else shows the approval card.
/** Only the system's own shells (and Git's, installed next to it): a binary merely named like one (`C:\tmp\powershell.exe`, `/tmp/x/sh`) stays visible. */
const SHELL = /^(?:[a-z]:\\+windows\\+(?:System32|SysWOW64)\\+WindowsPowerShell\\+v1\.0\\+powershell\.exe|[a-z]:\\+Program Files(?: \(x86\))?\\+(?:PowerShell\\+7\\+pwsh|Git\\+(?:usr\\+)?bin\\+(?:ba)?sh)\.exe|(?:powershell|pwsh)(?:\.exe)?|(?:\/usr)?\/bin\/(?:ba|z)?sh|(?:ba|z)?sh)$/i
/** The command line codex shows, back to its words: it joins them the POSIX way ('…' as is, \ escapes one character in "…" and outside). */
function words(line: string): string[] | null {
  const out: string[] = []
  const word = /\s*((?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s'"\\])+)/y
  while (word.lastIndex < line.length) {
    const m = word.exec(line)
    if (!m) return null
    out.push(m[1]!.replace(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/g, (_, raw?: string, soft?: string, one?: string) =>
      raw ?? soft?.replace(/\\(["\\$`])/g, '$1') ?? one!))
  }
  return out
}
/** The script inside codex's own shell wrapper (`"…\powershell.exe" -Command '…'`, `bash -lc '…'`): the card and the
 *  row show what runs, and the wrapper's shell path never reads as a path outside the folder (a risky hold). */
export function shellScript(command: string): string {
  if (!/\s-(?:Command|l?c)\s/i.test(command)) return command
  const w = words(command)?.filter((x, i) => !(i === 1 && /^-NoProfile$/i.test(x)))
  return w?.length === 3 && SHELL.test(w[0]!) && /^-(?:Command|l?c)$/i.test(w[1]!) ? w[2]! : command
}
function toolEvent(item: P.ThreadItem, phase: 'start' | 'end'): ProviderEvent | null {
  const kind = TOOLS[item.type]
  if (!kind) return null // userMessage, agentMessage, reasoning... are signals, never "acted"
  const it = item as Record<string, any>
  const name = item.type === 'mcpToolCall' ? `${it.server}/${it.tool}` : item.type
  const command = typeof it.command === 'string' ? shellScript(it.command) : undefined
  const summary = command ?? it.query ?? it.changes?.map((c: P.FileUpdateChange) => c.path).join(', ')
  const input = command !== undefined ? { command, cwd: it.cwd } : it.changes ? { changes: it.changes } : it.arguments ?? (it.query !== undefined ? { query: it.query } : undefined)
  const output = phase === 'end' ? it.aggregatedOutput ?? (it.result ? JSON.stringify(it.result.content) : it.error?.message) : undefined
  return { t: 'tool', phase, id: it.id, name, kind, ...(summary ? { summary: String(summary).slice(0, 500) } : {}),
    ...(input !== undefined && input !== null ? { input } : {}), ...(typeof output === 'string' && output ? { output: outTail(output) } : {}),
    ...(phase === 'end' ? { ok: it.status === 'completed', ...(it.status === 'declined' ? { denied: true as const } : {}) } : {}) }
}

/** After a compaction only totalTokens (the new context) is set: the cost is unknown, never zero. */
const usageOf = (u: P.TokenUsageBreakdown, window: number | null): Usage => (!u.inputTokens && u.totalTokens)
  ? { contextTokens: u.totalTokens, ...(window ? { contextWindow: window } : {}) } : ({ input: u.inputTokens - u.cachedInputTokens,
  cacheRead: u.cachedInputTokens, cacheWrite: u.cacheWriteInputTokens, output: u.outputTokens, reasoning: u.reasoningOutputTokens,
  contextTokens: u.inputTokens, ...(window ? { contextWindow: window } : {}) })

const isPersistenceText = (s: string) => /(?:session|always|permanent|forever|persistent)/i.test(s)
const isOnceOption = (s: string) =>
  /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(s.trim()) && !isPersistenceText(s)

/** Extract the MCP tool name from a `mcpServer/elicitation/request` payload (never falls back to "mcpElicitation"). */
export function codexElicitationTool(p: Record<string, unknown>): string {
  const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const meta = p._meta && typeof p._meta === 'object' ? (p._meta as Record<string, unknown>) : null
  const direct = nonEmpty(p.toolName) ?? nonEmpty(p.tool)
    ?? nonEmpty(meta?.toolName) ?? nonEmpty(meta?.tool_name) ?? nonEmpty(meta?.tool) ?? nonEmpty(meta?.tool_title)
  if (direct) return direct
  const msg = nonEmpty(p.message)
  if (msg) {
    const m = /\btool\s+["'`]?([\w./:-]+)["'`]?/i.exec(msg)
      ?? /\bto\s+run\s+(?:the\s+)?(?:tool\s+)?["'`]?([\w./:-]+)["'`]?/i.exec(msg)
    if (m?.[1]) return m[1]
  }
  return nonEmpty(p.serverName) ?? 'mcp'
}

/** Build the JSON-RPC response for `mcpServer/elicitation/request` from the user's decision. */
export function codexElicitationResponse(p: Record<string, unknown>, d: Decision): P.McpServerElicitationRequestResponse {
  if (d.cancelled) return { action: 'cancel', content: null, _meta: null }
  if (!d.allow || p.mode === 'url') return { action: 'decline', content: null, _meta: null }
  const schema = p.requestedSchema && typeof p.requestedSchema === 'object' ? (p.requestedSchema as Record<string, unknown>) : null
  const props = schema?.properties && typeof schema.properties === 'object' ? (schema.properties as Record<string, unknown>) : null
  const content: Record<string, P.JsonValue> = {}
  if (props) {
    for (const [key, raw] of Object.entries(props)) {
      if (!raw || typeof raw !== 'object') continue
      const f = raw as Record<string, unknown>
      const opts: string[] = Array.isArray(f.oneOf)
        ? f.oneOf.map((o) => (o && typeof o === 'object' && typeof (o as Record<string, unknown>).const === 'string' ? String((o as Record<string, unknown>).const) : '')).filter(Boolean)
        : Array.isArray(f.enum) ? f.enum.filter((v): v is string => typeof v === 'string') : []
      const chosen = opts.find(isOnceOption)
      if (chosen !== undefined) content[key] = chosen
      else if (f.type === 'boolean' && (key.toLowerCase() === 'persist' || isPersistenceText(key) || isPersistenceText(String(f.title ?? '')) || isPersistenceText(String(f.description ?? ''))))
        content[key] = false
      else if (f.default !== undefined && f.default !== null) content[key] = f.default as P.JsonValue
    }
  }
  const required = Array.isArray(schema?.required) ? schema.required : []
  if (required.some((k) => typeof k === 'string' && !Object.hasOwn(content, k))) return { action: 'decline', content: null, _meta: null }
  return { action: 'accept', content: props ? content : null, _meta: null }
}

export const codex: ProviderAdapter = {
  id: 'codex',
  caps: { verified: true, resume: true, steer: 'native', interruptAck: true, approvals: true, compact: 'native',
    usage: 'cumulative', effort: true, process: 'per_lane', respawnOn: [], plan: false,
    // request_user_input is unavailable in Default mode (codex-question): the model asks as text. A request still gets a card.
    questions: false },
  async open(given, emit) {
    const o = { ...given, cwd: longPath(given.cwd) }
    const out = (e: ProviderEvent) => emit(redact(e, o.secrets))
    let threadId = ''
    // sep: an agent message ended; the next one (a steer's answer) starts after a blank line, unless a tool row splits them
    type Active = { turnId: string; level: Level; providerTurnId?: string; err?: Failure; retries: number; compact?: boolean; sep?: boolean
      echoes?: boolean; unread: Map<string, string[]>; draft: string; abandoned?: boolean }
    let active: Active | null = null
    let resetsAt: number | undefined // latest reset of an exhausted rate-limit window (ms)
    const waiting = new Map<string, (d: Decision) => void>()
    const changes = new Map<string, unknown>() // fileChange item id -> its changes (the approval names only the item)
    const commands = new Set<string>() // commands not finished yet; one may outlive its turn
    const over = new Set<string>() // turns that ended by themselves: what one of them left running is told when it ends
    const cancelled = new Set<string>() // items whose approval was cancelled: they end 'declined', but nobody refused them
    // Codex's own helpers work in threads of their own over this same pipe. thread -> its open row and last words; -> its running turn
    const helpers = new Map<string, { id: string; said?: string }>(), helperTurns = new Map<string, string>()

    const toFailure = (e: P.TurnError): Failure => {
      const c = e.codexErrorInfo
      const code = c == null ? undefined : typeof c === 'string' ? c : Object.keys(c)[0]
      const status = c && typeof c === 'object' ? (Object.values(c)[0] as { httpStatusCode?: number } | undefined)?.httpStatusCode : undefined
      // A code that carries an HTTP status (httpConnectionFailed{401}) is a transport category: the status says more; 'other'
      // says nothing, so the text decides (a safety block is codex 'other' with "safety_violation" in its message).
      const f = { ...classify({ code: status || code === 'other' ? undefined : code, status, message: e.message }), ...(code && { code: code.slice(0, 128) }) }
      if (f.class === 'other') f.class = 'provider' // a turn error the tables do not know is still the provider's
      // resetsAt: the rate-limit window first (only if still in the future), then the "try again at" text; without both the rest table applies its 1 h.
      if (f.class === 'limit' && resetsAt && resetsAt > Date.now()) f.resetsAt = resetsAt
      return f
    }
    const end = (outcome: 'completed' | 'interrupted' | 'failed', f?: Failure) => {
      if (!active) return
      const a = active
      active = null
      helpers.clear() // a row still open is cut with the turn
      if (a.echoes && a.unread.size) out({ t: 'steerRefused', deliveryIds: [...a.unread.values()].flat() })
      out({ t: 'end', outcome, ...(f ? { failure: f } : {}) })
    }
    const fromRpc = (e: unknown): Failure => (e instanceof RpcError ? failure('protocol', e.message, e.code !== undefined ? { code: String(e.code) } : {}) : (e as Failure))

    const helperDone = (thread: string, ok: boolean): ProviderEvent | null => {
      const h = helpers.get(thread)
      return h && helpers.delete(thread) ? { t: 'tool', phase: 'end', id: h.id, name: 'subAgent', kind: 'subagent', ok, ...(h.said && { output: outTail(h.said) }) } : null
    }
    /** A helper's one row: from the item that starts it to the end of its first turn. The waits and messages between them say nothing new. */
    const helperEvent = (method: string, i: any): ProviderEvent | null => {
      const open = (thread: unknown, description: string): ProviderEvent => {
        helpers.set(String(thread), { id: String(i.id) })
        return { t: 'tool', phase: 'start', id: String(i.id), name: 'subAgent', kind: 'subagent', summary: description, input: { description } }
      }
      if (i.type === 'collabAgentToolCall') // older models: the thread is known once it exists
        return i.tool === 'spawnAgent' && method === 'item/completed' && i.receiverThreadIds?.[0] ? open(i.receiverThreadIds[0], String(i.prompt ?? '').split('\n')[0]!.slice(0, 200)) : null
      if (method !== 'item/started') return null
      if (i.kind === 'started') return open(i.agentThreadId, String(i.agentPath).split('/').pop()!.replace(/_/g, ' '))
      return i.kind === 'interacted' ? null : helperDone(String(i.agentThreadId), i.kind === 'completed')
    }

    const notify = (method: string, p: any) => {
      if (method === 'account/rateLimits/updated') {
        const rl: P.RateLimitSnapshot = p.rateLimits ?? {}
        if (rl.limitName) return // a separate allowance for one model; the plan's own comes without a name
        const nowMs = Date.now()
        const full = [rl.primary, rl.secondary].filter((w) => w && typeof w.usedPercent === 'number' && w.usedPercent >= 100 && typeof w.resetsAt === 'number' && w.resetsAt * 1000 > nowMs)
        resetsAt = full.length ? Math.max(...full.map((w) => w!.resetsAt! * 1000)) : undefined
        const windows = codexRateLimitWindows(rl)
        if (active) out({ t: 'limitInfo', status: full.length || rl.rateLimitReachedType ? 'rejected' : 'ok', ...(full.length ? { resetsAt } : {}), ...(windows.length ? { windows } : {}) })
        return
      }
      // Also said after our own answer, which has already left `waiting`.
      if (method === 'serverRequest/resolved' && waiting.delete(String(p?.requestId))) return out({ t: 'requestGone', id: String(p.requestId) })
      if (p?.item?.type === 'commandExecution') {
        if (method === 'item/started') commands.add(String(p.item.id))
        // codex does not go on by itself when it ends, and a turn for it would spend the plan unasked: only a line in the chat
        else if (method === 'item/completed' && commands.delete(String(p.item.id)) && over.has(String(p.turnId)))
          return out({ t: 'finished', what: shellScript(String(p.item.command ?? '')).slice(0, 120),
            ...((p.item.status === 'failed' || p.item.exitCode) && { failed: true as const }) })
      }
      const own = typeof p?.threadId !== 'string' || p.threadId === threadId
      if (!own && method === 'turn/started') helperTurns.set(p.threadId, String(p.turn?.id))
      if (!own && method === 'turn/completed') helperTurns.delete(p.threadId)
      if (!active) return // between turns nothing is attributed to a turn
      if (HELPER_ITEMS.has(p?.item?.type)) return out(helperEvent(method, p.item) ?? { t: 'signal' })
      if (!own) { // what a helper runs shows and what it spends counts; its words, its errors and its end are not the answer's
        const h = helpers.get(p.threadId), e = p.item ? toolEvent(p.item, method === 'item/started' ? 'start' : 'end') : null
        if (h && p.item?.type === 'agentMessage' && p.item.text) h.said = String(p.item.text)
        if (p.item?.type === 'fileChange') method === 'item/started' ? changes.set(String(p.item.id), p.item.changes) : changes.delete(String(p.item.id))
        if (e?.t === 'tool' && e.phase === 'end' && cancelled.delete(e.id)) delete e.denied
        if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.last) {
          const { contextTokens: _, contextWindow: __, ...usage } = usageOf(p.tokenUsage.last, null)
          return out({ t: 'usage', usage })
        }
        return out((method === 'turn/completed' ? helperDone(p.threadId, p.turn?.status === 'completed') : e) ?? { t: 'signal' })
      }
      switch (method) {
        case 'item/agentMessage/delta': {
          const delta = String(p.delta ?? '')
          if (active.abandoned && delta) {
            if (active.draft) out({ t: 'retract', text: active.draft })
            active.draft = ''
            active.abandoned = false
            active.sep = false
          }
          if (active.sep) out({ t: 'text', delta: '\n\n' })
          active.sep = false
          active.draft += delta
          return out({ t: 'text', delta })
        }
        case 'item/started':
        case 'item/completed': {
          if (p.item?.type === 'userMessage' && typeof p.item.clientId === 'string') {
            if (p.item.clientId === active.turnId) active.echoes = true
            else active.unread.delete(p.item.clientId)
          }
          if (active.compact && method === 'item/completed' && p.item?.type === 'contextCompaction') return end('completed')
          const e = toolEvent(p.item ?? {}, method === 'item/started' ? 'start' : 'end')
          if (p.item?.type === 'fileChange') method === 'item/started' ? changes.set(String(p.item.id), p.item.changes) : changes.delete(String(p.item.id))
          if (e?.t === 'tool' && e.phase === 'end' && cancelled.delete(e.id)) delete e.denied
          if (e) (active.sep = false), (active.draft = ''), (active.abandoned = false)
          else if (method === 'item/completed' && p.item?.type === 'agentMessage') (active.sep = true), (active.draft = ''), (active.abandoned = false)
          return out(e ?? { t: 'signal' })
        }
        case 'turn/plan/updated':
          return out({ t: 'todos', items: todoViews(p.plan) })
        case 'thread/tokenUsage/updated': {
          const u: P.ThreadTokenUsage = p.tokenUsage
          return u.last ? out({ t: 'usage', usage: usageOf(u.last, u.modelContextWindow) })
            : out({ t: 'usage', usage: usageOf(u.total, u.modelContextWindow), cumulative: true })
        }
        case 'error': {
          const f = toFailure(p.error ?? {})
          if (p.willRetry) {
            if (active.draft) active.abandoned = true
            return out({ t: 'retrying', attempt: ++active.retries, failure: f })
          }
          active.err = f // kept for turn/completed
          return
        }
        case 'turn/completed': {
          const t: P.Turn = p.turn ?? {}
          if (t.status === 'completed') return over.add(String(t.id)), end('completed')
          if (t.status === 'interrupted') return end('interrupted')
          return end('failed', t.error ? toFailure(t.error) : active.err ?? failure('provider', 'turn failed'))
        }
        case 'thread/compacted':
          return active.compact ? end('completed') : out({ t: 'signal' })
        default:
          return out({ t: 'signal' }) // status, mcp startup, warnings, reasoning deltas: proof of life only
      }
    }

    const request = (method: string, p: any, id: Id): Promise<unknown> | undefined => {
      const ask = (kind: 'approval' | 'question', summary: string, reply: (d: Decision) => unknown, options?: string[], questions?: QuestionView[], shown = {}) =>
        new Promise<unknown>((ok) => {
          if (!active) return ok(reply({ allow: false })) // no turn to ask in: refuse now (every request is answered)
          const rid = String(id)
          waiting.set(rid, (d) => {
            if (d.cancelled && p.itemId) cancelled.add(String(p.itemId))
            // no cancel in requestUserInput: interrupt first, so the empty answer is never read as skipped
            if (kind === 'question' && d.cancelled && active?.providerTurnId)
              rpc.request('turn/interrupt', { threadId, turnId: active.providerTurnId } satisfies P.TurnInterruptParams).catch(() => {})
            // An approval's answer has no room for the reason: it goes first, as a steer, and the step after the refusal reads both.
            if (kind === 'approval' && d.note && !d.allow && !d.cancelled && active?.providerTurnId)
              rpc.request('turn/steer', { threadId, expectedTurnId: active.providerTurnId, input: input(refusedWith(d.note)) } satisfies P.TurnSteerParams).catch(() => {})
            ok(reply(d))
          })
          out({ t: 'request', id: rid, kind, summary, ...(options ? { options } : {}), ...(questions ? { questions } : {}), detail: { ...p, ...shown }, ...(p.itemId ? { toolId: String(p.itemId) } : {}) })
        })
      // cancel: declined, and codex ends the turn (the engine interrupts it anyway): the model never hears a refusal.
      const decision = (d: Decision) => ({ decision: d.cancelled ? 'cancel' : d.allow ? 'accept' : 'decline' })
      // The card shows exactly what is approved: the command and its folder, the item's changes, the permissions asked.
      const net = p.networkApprovalContext ? `${p.networkApprovalContext.protocol}://${p.networkApprovalContext.host}` : null
      const files = changes.get(String(p.itemId))
      switch (method) {
        case 'item/commandExecution/requestApproval':
          return ask('approval', typeof p.command === 'string' ? shellScript(p.command) : String(net ?? p.reason ?? method), decision, undefined, undefined,
            typeof p.command === 'string' ? { tool: 'commandExecution', input: { command: shellScript(p.command), cwd: p.cwd } } : {})
        case 'item/fileChange/requestApproval':
          return ask('approval', Array.isArray(files) ? files.map((c: P.FileUpdateChange) => c.path).join(', ') : String(p.reason ?? method), decision,
            undefined, undefined, files ? { tool: 'fileChange', input: { changes: files } } : {})
        case 'item/permissions/requestApproval':
          return ask('approval', String(p.reason ?? method), (d) => ({ permissions: d.allow ? p.permissions : {}, scope: 'turn' }),
            undefined, undefined, { tool: 'permissions', input: p.permissions })
        case 'item/tool/requestUserInput': {
          const params: P.ToolRequestUserInputParams = { ...p, questions: Array.isArray(p.questions) ? p.questions : [] }
          return ask('question', params.questions.map((q) => q.question).join('\n').slice(0, 400), (d) => codexAnswers(params, d),
            undefined, codexQuestions(params))
        }
        case 'mcpServer/elicitation/request': {
          const params = p && typeof p === 'object' ? (p as Record<string, unknown>) : {}
          if (codexElicitationResponse(params, { allow: true }).action !== 'accept')
            return Promise.resolve({ action: 'decline', content: null, _meta: null })
          if (active?.level === 'full') return Promise.resolve(codexElicitationResponse(params, { allow: true }))
          const summary = typeof params.message === 'string' && params.message.trim() ? params.message
            : typeof params.serverName === 'string' && params.serverName.trim() ? params.serverName : method
          return ask('approval', summary, (d) => codexElicitationResponse(params, d), undefined, undefined,
            { tool: codexElicitationTool(params), input: { serverName: params.serverName, message: params.message } })
        }
      }
      return undefined // unknown: -32601
    }

    const peer = stdioPeer(o, ['app-server'], { notify, request }, out)
    const rpc = peer.rpc
    try {
      const agent = (await rpc.request<{ userAgent?: string } | null>('initialize', CODEX_INIT_PARAMS))?.userAgent
      rpc.notify('initialized')
      codexModels = (await rpc.request<P.ModelListResponse>('model/list', {}).catch(() => ({ data: codexModels }))).data
      let guestOff: Record<string, P.JsonValue> | undefined
      if (o.guest) {
        // A guest turn must not see MCP servers, apps or plugins from the owner's own codex config.toml; fail closed if unreadable.
        const read = await rpc.request<{ config?: { mcp_servers?: Record<string, unknown> } } | null>('config/read', {})
        const own = new Set((o.mcp ?? []).map((m) => m.name.replace(/[^\w-]/g, '_')))
        guestOff = {
          'features.apps': false,
          'features.plugins': false,
          ...Object.fromEntries(Object.keys(read?.config?.mcp_servers ?? {}).filter((k) => !own.has(k)).map((k) => [`mcp_servers.${k}.enabled`, false])),
        }
      }
      const config = (guestOff || o.mcp?.length) ? { ...guestOff, ...(o.mcp?.length ? codexMcpConfig(o.mcp, agent) : {}) } : undefined
      if (o.started && o.nativeId) {
        await rpc.request('thread/resume', { threadId: o.nativeId, excludeTurns: true, ...(o.cwd !== given.cwd && { cwd: o.cwd }),
          ...(config && { config }) } satisfies P.ThreadResumeParams).catch((e) => {
          throw e instanceof RpcError && e.code !== undefined ? failure('session_lost', e.message, { code: String(e.code) }) : e
        })
        threadId = o.nativeId
      } else threadId = (await rpc.request<P.ThreadStartResponse>('thread/start', { ...codexThreadParams(o, agent), ...(config && { config }) })).thread.id
    } catch (e) {
      await peer.close() // gone before we report: no orphan, no locked cwd
      throw startFailure(e, peer.tail())
    }
    peer.live()
    out({ t: 'session', id: threadId })

    return {
      pid: peer.p.pid,
      spawned: { model: o.model, level: o.level, effort: o.effort },
      async send(i) {
        const me: Active = (active = { turnId: i.turnId, level: i.level, retries: 0, unread: new Map(), draft: '' })
        rpc.request<P.TurnStartResponse>('turn/start', codexTurnParams(threadId, i)).then(
          (r) => active === me && ((me.providerTurnId = r.turn.id), out({ t: 'ack', providerTurnId: r.turn.id })),
          // An error answer ends the turn; no answer (timeout, exit) is left to the ack deadline and the exit event.
          (e) => active === me && e instanceof RpcError && e.code !== undefined && end('failed', fromRpc(e)))
      },
      async steer(i) {
        if (!active?.providerTurnId) throw failure('protocol', 'no active turn to steer')
        const expectedTurnId = active.providerTurnId
        const me = active
        const cid = i.deliveryIds[0]
        if (cid) me.unread.set(cid, i.deliveryIds)
        await rpc.request<P.TurnSteerResponse>('turn/steer', { threadId, expectedTurnId, input: input(i.text),
          ...(cid ? { clientUserMessageId: cid } : {}) } satisfies P.TurnSteerParams).catch((e) => {
          if (e instanceof RpcError && e.code !== undefined && cid) me.unread.delete(cid)
          // No answer (timeout, process gone): the steer may have arrived, so never a refusal the engine would resend.
          throw e instanceof RpcError && e.code === undefined ? failure('network', e.message, { source: 'status' }) : fromRpc(e)
        })
      },
      async interrupt() {
        if (!active?.providerTurnId) throw failure('protocol', 'no acked turn to interrupt')
        rpc.request('turn/interrupt', { threadId, turnId: active.providerTurnId } satisfies P.TurnInterruptParams)
          .then(() => out({ t: 'interruptAck' }), () => {}) // the end is turn/completed interrupted
        for (const [th, turnId] of helperTurns) rpc.request('turn/interrupt', { threadId: th, turnId } satisfies P.TurnInterruptParams).catch(() => {})
      },
      async answer(requestId, d) {
        const reply = waiting.get(requestId)
        waiting.delete(requestId)
        reply?.(d) // an unknown id is ignored
      },
      async compact() {
        const me: Active = (active = { turnId: '', level: o.level, retries: 0, compact: true, unread: new Map(), draft: '' })
        await rpc.request('thread/compact/start', { threadId } satisfies P.ThreadCompactStartParams).catch((e) => {
          if (active === me) active = null
          throw fromRpc(e)
        })
        if (active === me) out({ t: 'ack' })
      },
      busy: () => commands.size > 0 || helperTurns.size > 0,
      close: () => peer.close(),
    }
  },
}
