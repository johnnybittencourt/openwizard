// Claude adapter: `claude -p` with stream-json in and out, user hooks on. One process per lane.
// Turn = one user line carrying our turn id as `uuid`; the CLI echoes it back (--replay-user-messages) = ack.
// Only `result` ends a turn; a process gone without it is `exit` (lost), never an end.
// Steer (ADR-044): another user line with a fresh uuid. The CLI queues it and runs it at the next tool step (one result
// answers both), or, written too late, as a run of its own after the result: our turn then stays open until that run's
// result. A line still queued when we interrupt starts after the interrupt's result: it is interrupted at once and handed
// back to the engine (steerRefused) when the CLI says it was cancelled.
// Work left in the background (a command, a subagent) that ends after the result makes the CLI start a run by itself, with no
// line of ours (recording claude-background): that is a `wake`, a turn of its own. When our next line was already written, it
// waits behind that run exactly like a late steer: both runs are its turn (recording claude-background-send).
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { MAX, MS, OUTWARD, type AnswerView, type Caps, type Failure, type Level, type OpenOpts, type ProviderAdapter,
  type ProviderEvent, type ProviderSession, type QuestionView, type TodoView, type ToolKind, type TurnInput, type Usage, type LimitWindow, type McpServer } from '../model.js'
import { killTreeSafely, lines, spawnCli, stderrTail } from '../procs.js'
import { classify, failure } from '../failure.js'
import { redactEvent } from '../redact.js'
import { projectNotes } from '../trust.js'
import { elicitCard, type ElicitAnswer, type ElicitCard } from './elicit.js'
import { diffCumulative } from '../usage.js'
import { toolTarget } from '../../shared/chat/tools.js'

/** The last MAX.toolOutput bytes of a tool's output (a cut UTF-8 char at the start reads as one replacement char). */
export const outTail = (s: string): string => {
  const b = Buffer.from(s)
  return b.length > MAX.toolOutput ? b.subarray(-MAX.toolOutput).toString() : s
}

// --- shapes every provider shares: questions, answers, todos ---------------------------------------------

const cut = (v: unknown, n: number) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, n)
/** Provider questions ({question, header?, options?[{label, description?}]}) as QuestionView[], capped by MAX.
 *  `id` and `multi` differ per provider; the id defaults to the question's index. */
export function questionViews(list: unknown, each: (q: Record<string, any>, i: number) => { id?: string; multi?: boolean } = () => ({})): QuestionView[] {
  return (Array.isArray(list) ? list : []).slice(0, MAX.questions).map((raw, i) => {
    const q = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {}
    const { id = String(i), multi = false } = each(q, i)
    return { id: cut(id, 128), ...(q.header ? { header: cut(q.header, MAX.questionLabel) } : {}), text: cut(q.question, MAX.questionText),
      options: (Array.isArray(q.options) ? q.options : []).slice(0, MAX.questionOptions).map((o: any) => ({ label: cut(o?.label, MAX.questionLabel),
        ...(o?.description ? { description: cut(o.description, MAX.questionText) } : {}) })), multi }
  })
}
/** What the agent hears when the person stops or steers with its request still open: the call did not run, and it was no refusal. */
export const CANCEL_NOTE = 'Not run: the person interrupted this turn (to stop it or to send a new message) before answering. This is not a refusal.'
/** A refusal's reason, said as the person's words: handed over bare, a model took "Use o nome loja.txt" for the tool's error and kept
 *  the old name. The sentence is the one Claude Code writes in its own terminal; in other words it still doubted who was speaking. */
export const refusedWith = (note: string): string => `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, `
  + `the new_string was NOT written to the file). To tell you how to proceed, the user said:\n${note}`
/** A summary line cut at n chars, the cut marked (a cut shown as whole could hide what is asked). */
export const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) + '…' : s)
/** One answer as the list a provider takes: the chosen labels, then the typed text (which may carry the files block). */
export const answerList = (a: AnswerView | undefined): string[] => (a ? [...a.choices, ...(a.text?.trim() ? [a.text] : [])] : [])
/** A task list ({content|text|title|step, status}[], each AI's own words) as TodoView[], capped by MAX. */
export function todoViews(list: unknown): TodoView[] {
  return (Array.isArray(list) ? list : []).slice(0, MAX.todos).map((t: any) => ({ text: cut(t?.content ?? t?.text ?? t?.title ?? t?.step, MAX.questionText),
    state: t?.status === 'completed' || t?.status === 'done' ? 'done' : t?.status === 'in_progress' || t?.status === 'inProgress' ? 'active' : 'pending' }))
}
/** Tool result content (a string or text blocks) as one text. */
const resultText = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x?.type === 'text' ? String(x.text) : '')).filter(Boolean).join('\n') : ''

/** How a permission prompt reaches us in -p mode (decided by a real recording): a control_request on stdout. */
export const CLAUDE_PROMPT_FLAGS: readonly string[] = ['--permission-prompt-tool', 'stdio']
const ASK_MODE = 'manual' // the mode that asks before tools that act

const MODE: Record<Level, readonly string[]> = {
  ask: ['--permission-mode', ASK_MODE, ...CLAUDE_PROMPT_FLAGS],
  edits: ['--permission-mode', 'acceptEdits', ...CLAUDE_PROMPT_FLAGS],
  full: ['--permission-mode', 'bypassPermissions'],
}

// Plan mode at every level: the prompt flags too, so ExitPlanMode reaches can_use_tool even at full (the adapter answers it).
// Claude re-reads every tool description on each step; these built-ins have no use in this app
// (publishing pages, scheduling itself, many-agent orchestration). About a third fewer tokens read.
export const UNUSED_TOOLS = ['Workflow', 'Artifact', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'ShareOnboardingGuide',
  'ReportFindings', 'RemoteTrigger', 'PublishPlugin', 'DesignSync',
  // The person's other Claude windows on this computer: "ask Theo" went looking there instead of the team, and a message there acts with that window's access.
  'ListAgents', 'SendMessage']
const PLAN_MODE: readonly string[] = ['--permission-mode', 'plan', ...CLAUDE_PROMPT_FLAGS]
/** A session lent to another person's project: no built-in that acts or reads, and none of the person's own hooks, skills or
 *  CLAUDE.md. A CLI too old for these flags refuses to start. @file mentions are read without any tool: LENT_ENV turns them off. */
const LENT: readonly string[] = ['--safe-mode', '--tools', 'AskUserQuestion,ExitPlanMode']
const LENT_ENV = { CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' }

export type ClaudeArgsIn = { model?: string; effort?: string; level: Level; systemPrompt: string; nativeId: string; started: boolean
  attachDir?: string; plan?: boolean; mcp?: McpServer[]; promptFile?: string /* holds systemPrompt */; untrusted?: boolean; lent?: true }
/** Production argv. Never --bare (it skips the login); MCP strict and empty while we pass no servers.
 *  --add-dir lets the agent read the conversation's attachments without asking (it takes many values: a flag follows).
 *  ponytail: the whole conversation folder, so files of deleted messages and unsent drafts stay readable to it; the process
 *  lives across turns, so a per-message list would miss later uploads. Move a file out on permanent delete if that matters. */
/** Only our servers, never the person's own Claude MCP config (strict). Header and env values (tokens, keys) stay out of the
 *  argv, which any user of the machine may list: the CLI reads them from its environment (mcpEnv) by the names left here. */
export const mcpConfig = (servers: McpServer[] = []): string =>
  JSON.stringify({ mcpServers: Object.fromEntries(servers.map((s, i) => {
    const named = (o: Record<string, string> = {}) => Object.fromEntries(Object.entries(o).map(([k, v], j) => [k, v && `\${${mcpVar(i, j)}}`]))
    return [s.name, s.url ? { type: 'http', url: s.url, headers: named(s.headers), ...(s.waitMs && { timeout: s.waitMs }) }
      : { type: 'stdio', command: s.command, args: s.args ?? [], env: named(s.env) }]
  })) })
const mcpVar = (server: number, value: number) => `OW_MCP_${server}_${value}`
export const mcpEnv = (servers: McpServer[] = []): Record<string, string> => Object.fromEntries(servers.flatMap((s, i) =>
  Object.values((s.url ? s.headers : s.env) ?? {}).map((v, j) => [mcpVar(i, j), v])))
export function claudeArgs(o: ClaudeArgsIn): string[] {
  return ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--replay-user-messages', '--model', o.model || 'sonnet', ...(o.effort ? ['--effort', o.effort] : []), ...(o.plan ? PLAN_MODE : MODE[o.level]),
    ...(o.lent ? LENT : []), ...(o.attachDir ? ['--add-dir', o.attachDir] : []), ...(o.untrusted ? ['--setting-sources', 'user'] : []), '--strict-mcp-config', '--mcp-config', mcpConfig(o.mcp), '--disallowedTools', UNUSED_TOOLS.join(','), ...(o.promptFile ? ['--append-system-prompt-file', o.promptFile] : o.systemPrompt ? ['--append-system-prompt', o.systemPrompt] : []),
    o.started ? '--resume' : '--session-id', o.nativeId]
}

// Questions and plan mode act on nothing. TodoWrite stays as the task tool: in -p the tested CLI offers none at all
// (recording claude-todos: the model searched for one and found nothing).
const READ = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebSearch', 'WebFetch', 'TodoWrite', 'ToolSearch',
  'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode'])
export function toolKind(name: string): ToolKind {
  if (READ.has(name)) return 'read'
  if (name === 'Bash' || name === 'PowerShell') return 'command'
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') return 'file_change'
  if (name.startsWith('mcp__')) return 'mcp'
  return name === 'Task' || name === 'Agent' ? 'subagent' : 'other'
}

/** The one command start Claude offers to allow (`Bash(npm test:*)`): what the card's "allow in this chat" covers (ADR-058). */
function offeredStart(suggestions: unknown): { starts?: string } {
  const rules = (Array.isArray(suggestions) ? suggestions : []).flatMap((s) => (s?.type === 'addRules' && Array.isArray(s.rules) ? s.rules : []))
  const m = rules.length === 1 && /^(?:Bash|PowerShell)$/.test(rules[0]?.toolName) && /^(.+?)(?::\*| \*)$/.exec(String(rules[0].ruleContent ?? ''))
  return m ? { starts: m[1]! } : {}
}

const REASONS = new Set(['prompt_too_long', 'blocking_limit', 'max_turns']) // terminal reasons that name the failure
/** An error result: its terminal reason, then the API status, then the text (the shared classifier). */
export function claudeFailure(r: { api_error_status?: number | null; result?: unknown; errors?: unknown; terminal_reason?: unknown }): Failure {
  const text = [r.result, ...(Array.isArray(r.errors) ? r.errors : [])].filter((x) => typeof x === 'string').join(' ')
  const s = r.api_error_status ?? 0
  const code = typeof r.terminal_reason === 'string' && REASONS.has(r.terminal_reason) ? r.terminal_reason : s ? String(s) : undefined
  return classify({ code, status: s || undefined, message: text || `status ${s}` })
}

// questions: AskUserQuestion reaches can_use_tool at ask and edits (claude-ask-question). At full (bypass, no prompt
// tool) the CLI does not offer the tool at all (claude-question-full): the agent asks in plain text there.
const caps: Caps = { verified: true, resume: true, steer: 'tool', interruptAck: true, approvals: true, compact: 'native', compactSummary: true,
  usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: ['model', 'level', 'effort', 'plan', 'untrusted'], wakes: true, plan: true, questions: true }

/** The deny that ends a plan turn: the app shows the plan (ExitPlanMode's input) as the reply's plan card. */
export const PLAN_NOTE = 'The plan is shown to the person in the app. Stop here and wait.'
const SKIP_NOTE = 'The user skipped this question.'
type Pending = { ids: string[]; started: boolean; doomed: boolean; echoed: boolean } // a steer line we wrote, by its uuid

type Line = Record<string, any>
type MsgUsage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; ttl?: number }
const num = (v: unknown) => (typeof v === 'number' ? v : undefined)
const ttlOf = (c: any) => (c?.ephemeral_1h_input_tokens > 0 ? 3_600_000 : c?.ephemeral_5m_input_tokens > 0 ? 300_000 : undefined)
const toMs = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v
  if (typeof v === 'string') {
    const ms = Date.parse(v)
    return Number.isFinite(ms) ? ms : undefined
  }
  return undefined
}
/** Only the limits: without skip_behaviors the CLI reads every past transcript. */
export const CLAUDE_USAGE_ASK = { subtype: 'get_usage', skip_behaviors: true }
const WINDOW_MINS: Readonly<Record<string, number>> = { five_hour: 300, seven_day: 10_080 }
/** rate_limit_info.unifiedWindows -> plan usage. utilization is a 0..1 fraction (a little over 1 with extra usage: full); anything else is dropped, never guessed. */
export function claudeWindows(u: unknown): LimitWindow[] {
  if (!u || typeof u !== 'object') return []
  return Object.entries(u as Record<string, { utilization?: unknown; resetsAt?: unknown; resets_at?: unknown }>).flatMap(([k, w]) => {
    const mins = WINDOW_MINS[k]
    const f = w?.utilization
    if (!mins || typeof f !== 'number' || !Number.isFinite(f) || f < 0 || f > 2) return []
    return [{ mins, usedPercent: Math.min(100, Math.round(f * 100)), resetsAt: toMs(w.resetsAt ?? w.resets_at) ?? null }]
  })
}
/** Extracts LimitWindow[] from Claude's `rate_limit_event.rate_limit_info` (unifiedWindows or top-level single window). */
export function claudeRateLimitWindows(info: unknown): LimitWindow[] {
  if (!info || typeof info !== 'object') return []
  const i = info as Record<string, unknown>
  const unified = claudeWindows(i.unifiedWindows)
  if (unified.length) return unified
  const key = typeof i.rateLimitType === 'string' ? i.rateLimitType : undefined
  const mins = key ? WINDOW_MINS[key] : undefined
  const f = i.utilization
  if (!mins || typeof f !== 'number' || !Number.isFinite(f) || f < 0 || f > 2) return []
  return [{ mins, usedPercent: Math.min(100, Math.round(f * 100)), resetsAt: toMs(i.resetsAt ?? i.resets_at) ?? null }]
}

async function open(o: OpenOpts, emitRaw: (e: ProviderEvent) => void): Promise<ProviderSession> {
  const emit = (e: ProviderEvent) => emitRaw(redactEvent(e, o.secrets))
  const nativeId = o.nativeId ?? randomUUID()
  let started = o.started
  let proc: ChildProcess
  let tail = () => ''
  let turn: { id: string /* '' = the CLI's own run */; ids: string[]; line: string; acked: boolean; started: boolean; stop: boolean; compact?: true } | null = null
  let interruptId: string | null = null
  const usageAsks = new Map<string, (r: unknown) => void>() // get_usage request id -> who waits
  let closing = false
  const pending = new Map<string, Pending>() // steer lines of this turn the CLI has not answered yet
  let held: Extract<ProviderEvent, { t: 'end' }> | null = null // a result's end, kept while a steer line still has to run
  let said = '' // the turn's text so far (a plan already written is not repeated)
  let sep = false // the next text starts a new run of the same turn: a blank line first
  const questions = new Map<string, { input: Record<string, unknown>; qs: QuestionView[]; toolId?: string }>() // AskUserQuestion request id
  const elicits = new Map<string, ElicitCard['reply']>() // a connector's own question: request id -> its answer
  // In plan mode the CLI lets the model write only its own plan file (outside the folder): bookkeeping, not acting.
  // ponytail: by mode, not by path (the path comes after the tool starts); the CLI refuses any other write in plan mode.
  const kindOf = (name: string): ToolKind => (o.plan && toolKind(name) === 'file_change' ? 'read' : toolKind(name))
  const inputs = new Map<string, unknown>() // permission request id -> tool input (allow must echo it back)
  const tools = new Map<string, string>() // tool_use id -> name (tool_result only carries the id)
  // A tool starts the moment it appears (never under-count: the CLI may run it without asking). A denied one is
  // taken back at its result, and acted_outward with it when no other outward tool of the turn is left.
  const asked = new Map<string, string>() // permission request id -> tool_use id
  const outward = new Set<string>() // outward tools of this turn that were not denied
  const denied = new Set<string>() // never ran: refused, or cancelled (only a refusal is reported as denied)
  const cancelled = new Set<string>()
  // Tool input streams as JSON fragments per content block; the full input is re-sent as a repeated 'start'.
  const blocks = new Map<string, { id: string; name: string; json: string }>() // parent:index -> tool_use block
  const withInput = new Set<string>() // tool ids already re-sent with their input
  const toolInput = (id: string, name: string, input: unknown) => {
    if (withInput.has(id) || !input || typeof input !== 'object' || !Object.keys(input).length) return
    withInput.add(id)
    const summary = toolTarget(name, input, o.cwd)
    emit({ t: 'tool', phase: 'start', id, name, kind: kindOf(name), input, ...(summary ? { summary } : {}) })
    if (name === 'TodoWrite') emit({ t: 'todos', items: todoViews((input as { todos?: unknown }).todos) })
  }
  const msgs = new Map<string, MsgUsage>() // usage per API message of the current turn
  let lastMsg = ''
  let maxTokens = false
  let compaction: { size?: number; summary?: string; error?: string } | null = null // of the current turn
  // modelUsage counts the whole session (a --resume restores it), like the cost below: unknown until the first result after a resume.
  let modelBase: Usage | undefined
  let model = o.model
  // total_cost_usd is the session's running total (a --resume restores it): a turn's cost is the step since the last
  // result. Unknown after a resume until the first result, so that turn is priced from its tokens instead.
  let costBase: number | undefined

  const write = (obj: object) =>
    new Promise<void>((ok, fail) => {
      if (!proc.stdin?.writable) return fail(failure('crashed', 'claude stdin closed'))
      proc.stdin.write(JSON.stringify(obj) + '\n', (e) => (e ? fail(failure('crashed', e.message)) : ok()))
    })
  let background = 0 // tasks still running, as the CLI last listed them
  let lifecycle = false // this CLI reports each line's lifecycle: a run that starts without it is the CLI's own
  const tasks = new Map<string, string>() // background task id -> what it is
  let ended = '' // the last one that finished, for the run it starts
  const ack = () => {
    if (turn && !turn.acked) (turn.acked = true), emit({ t: 'ack' })
  }
  const answering = () => turn && !pending.has(turn.id) && ack() // the CLI did not echo our uuid, but it answers (and no run of its own does)

  async function spawn(): Promise<void> {
    const systemPrompt = [o.systemPrompt, o.untrusted ? projectNotes(o.cwd) : ''].filter(Boolean).join('\n\n')
    let promptFile: string | undefined
    if (systemPrompt && o.promptDir) try {
      fs.mkdirSync(o.promptDir, { recursive: true, mode: 0o700 })
      fs.writeFileSync((promptFile = path.join(o.promptDir, `${randomUUID()}.txt`)), systemPrompt, { mode: 0o600 })
    } catch (e) {
      throw failure('no_start', (e as Error).message)
    }
    const args = claudeArgs({ model: o.model, effort: o.effort, level: o.level, systemPrompt, promptFile, nativeId, started, attachDir: o.attachDir, plan: o.plan, mcp: o.mcp, untrusted: o.untrusted, lent: o.lent })
    background = 0
    tasks.clear()
    const p = (proc = spawnCli({ ...o.bin, env: { ...o.bin.env, ...mcpEnv(o.mcp), ...(o.lent && LENT_ENV) } }, args, { cwd: o.cwd, env: o.env, claude: true }))
    const file = promptFile
    if (file) for (const ev of ['error', 'close']) p.once(ev, () => fs.rm(file, { force: true }, () => {}))
    costBase = started ? undefined : 0
    modelBase = started ? undefined : {}
    tail = stderrTail(p.stderr)
    try {
      await once(p, 'spawn')
    } catch (e) {
      throw failure('no_start', (e as Error).message)
    }
    const out = lines(p.stdout!, (l) => p === proc && onLine(l))
    void Promise.all([out, once(p, 'close')]).then(([, [code, signal]]) => p === proc && void onGone(code as number | null, signal as string | null))
  }

  async function onGone(code: number | null, signal: string | null) {
    const t = turn
    if (closing) return
    // A fresh --session-id the CLI already knows: it refused before reading stdin; resume and resend once.
    if (t && !started && /already in use/i.test(tail())) {
      started = true
      emit({ t: 'session', id: nativeId })
      await spawn()
      return void proc.stdin!.write(t.line + '\n')
    }
    turn = null
    emit({ t: 'exit', code, signal, stderrTail: tail() })
  }

  function onLine(line: string) {
    let m: Line
    try {
      m = JSON.parse(line)
    } catch {
      return // non-JSON noise
    }
    switch (m.type) {
      case 'command_lifecycle': { // the CLI queued our line: the earliest proof it arrived
        lifecycle = true
        const mine = !!turn && m.command_uuid === turn.id
        if (mine && (m.state === 'queued' || m.state === 'started')) ack()
        if (mine && m.state === 'started') turn!.started = true
        if (pending.has(m.command_uuid)) return steerLife(String(m.command_uuid), String(m.state))
        if (!mine) return emit({ t: 'signal' })
        if (m.state === 'queued' || m.state === 'started') return
        if (m.state !== 'refused' && m.state !== 'discarded') return emit({ t: 'signal' })
        turn = null // it will not run: a failure that acted on nothing, so "send again" stays possible
        return emit({ t: 'end', outcome: 'failed', failure: failure('protocol', `claude ${m.state} the message`, { code: m.state }) })
      }
      case 'system':
        if (m.subtype === 'background_tasks_changed') background = Array.isArray(m.tasks) ? m.tasks.length : 0
        if (m.subtype === 'task_started' && m.is_backgrounded !== false) tasks.set(String(m.task_id), String(m.description ?? ''))
        if (m.subtype === 'task_notification') (ended = tasks.get(String(m.task_id)) ?? ended), tasks.delete(String(m.task_id))
        if (m.subtype === 'compact_boundary') compaction = { size: num(m.compact_metadata?.post_tokens) }
        if (m.compact_result === 'failed') compaction = { error: String(m.compact_error ?? 'compaction failed') }
        if (m.subtype !== 'init') return emit({ t: 'signal' })
        model = m.model ?? model
        if (lifecycle && !turn) wake()
        else if (lifecycle && turn?.id && !turn.started) waitBehind(turn)
        if (m.session_id !== nativeId) return emit({ t: 'end', outcome: 'failed', failure: failure('protocol', 'session id mismatch') })
        started = true
        return emit({ t: 'session', id: nativeId })
      case 'user': {
        const echo = pending.get(m.uuid) // a waiting line entered the model's history
        if (echo) echo.echoed = true
        if (turn && m.uuid === turn.id) return ack()
        if (echo) return emit({ t: 'signal' })
        if (compaction && !compaction.error && compaction.summary === undefined && !m.isReplay && !m.parent_tool_use_id && typeof m.message?.content === 'string')
          compaction.summary = summaryOf(m.message.content)
        const parts = Array.isArray(m.message?.content) ? m.message.content : []
        let any = false
        for (const p of parts)
          if (p?.type === 'tool_result') {
            any = true
            const id = String(p.tool_use_id)
            const name = tools.get(id) ?? ''
            const no = denied.delete(id)
            const off = cancelled.delete(id)
            const output = outTail(resultText(p.content))
            emit({ t: 'tool', phase: 'end', id, name, kind: kindOf(name), ok: !p.is_error, ...(output && { output }),
              ...(no && !off && { denied: true as const }), ...(no && !outward.size && { undoOutward: true as const }) })
          }
        return any ? undefined : emit({ t: 'signal' })
      }
      case 'stream_event':
        return onStream(m)
      case 'assistant': { // the whole message: tool inputs, when the stream did not bring them first
        const parts = Array.isArray(m.message?.content) ? m.message.content : []
        for (const p of parts) if (p?.type === 'tool_use') toolInput(String(p.id), String(p.name), p.input)
        return emit({ t: 'signal' })
      }
      case 'rate_limit_event': {
        const i = (m.rate_limit_info && typeof m.rate_limit_info === 'object' ? m.rate_limit_info : {}) as Record<string, unknown>
        const windows = claudeRateLimitWindows(i)
        if (i.status === 'allowed') return emit(windows.length ? { t: 'limitInfo', status: 'ok', windows } : { t: 'signal' })
        return emit({ t: 'limitInfo', status: i.status === 'allowed_warning' ? 'warning' : 'rejected', resetsAt: toMs(i.resetsAt ?? i.resets_at), ...(windows.length ? { windows } : {}) })
      }
      case 'control_request': {
        const r = m.request ?? {}
        if (r.subtype === 'can_use_tool' && r.tool_name === 'ExitPlanMode') return exitPlan(m.request_id, r)
        if (r.subtype === 'can_use_tool' && r.tool_name === 'AskUserQuestion' && Array.isArray(r.input?.questions)) {
          const id = String(m.request_id)
          const qs = questionViews(r.input.questions, (q) => ({ multi: !!q.multiSelect }))
          questions.set(id, { input: r.input, qs, ...(r.tool_use_id ? { toolId: String(r.tool_use_id) } : {}) })
          return emit({ t: 'request', id, kind: 'question', summary: qs.map((q) => q.text).join('\n').slice(0, 400), questions: qs,
            detail: { tool: r.tool_name, input: r.input }, ...(r.tool_use_id ? { toolId: String(r.tool_use_id) } : {}) })
        }
        if (r.subtype === 'can_use_tool') {
          inputs.set(String(m.request_id), r.input)
          if (r.tool_use_id) asked.set(String(m.request_id), String(r.tool_use_id))
          const input = JSON.stringify(r.input ?? {})
          return emit({ t: 'request', id: String(m.request_id), kind: 'approval', summary: `${r.tool_name}: ${input.length > 300 ? input.slice(0, 300) + '…' : input}`,
            detail: { tool: r.tool_name, input: r.input, ...offeredStart(r.permission_suggestions) }, ...(r.tool_use_id ? { toolId: String(r.tool_use_id) } : {}) })
        }
        if (r.subtype === 'elicitation') return elicit(String(m.request_id), r)
        // Every request gets an answer; we offer nothing else (hooks, our own MCP servers) over this channel.
        return void write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'unsupported' } }).catch(() => {})
      }
      case 'control_cancel_request': { // answered elsewhere (a hook of the person's), or its tool was cancelled
        const id = String(m.request_id)
        const had = [questions.delete(id), inputs.delete(id), asked.delete(id), elicits.delete(id)].some(Boolean)
        return emit(had ? { t: 'requestGone', id } : { t: 'signal' })
      }
      case 'control_response':
        if (m.response?.request_id && m.response.request_id === interruptId) return emit({ t: 'interruptAck' })
        usageAsks.get(m.response?.request_id)?.(m.response.subtype === 'success' ? m.response.response : null)
        return
      case 'result':
        return onResult(m)
      default:
        return emit({ t: 'signal' })
    }
  }

  function onStream(m: Line) {
    const e = m.event ?? {}
    const top = !m.parent_tool_use_id
    if (e.type === 'message_start') {
      answering()
      lastMsg = e.message?.id ?? m.api_message_id ?? lastMsg
      msgs.set(lastMsg, readUsage(e.message?.usage))
    } else if (e.type === 'message_delta' && e.usage) {
      const id = m.api_message_id ?? lastMsg
      msgs.set(id, { ...msgs.get(id), ...stripUndef(readUsage(e.usage)) })
      if (e.delta?.stop_reason === 'max_tokens' && turn) maxTokens = true
    } else if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use') {
      const b = e.content_block
      blocks.set(`${m.parent_tool_use_id ?? ''}:${e.index}`, { id: String(b.id), name: String(b.name), json: '' })
      tools.set(String(b.id), String(b.name))
      if (OUTWARD.has(kindOf(String(b.name)))) outward.add(String(b.id))
      return emit({ t: 'tool', phase: 'start', id: String(b.id), name: String(b.name), kind: kindOf(String(b.name)) })
    } else if (e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta') {
      const b = blocks.get(`${m.parent_tool_use_id ?? ''}:${e.index}`)
      if (b) b.json += String(e.delta.partial_json ?? '')
    } else if (e.type === 'content_block_stop') {
      const k = `${m.parent_tool_use_id ?? ''}:${e.index}`
      const b = blocks.get(k)
      blocks.delete(k)
      if (b) {
        try {
          toolInput(b.id, b.name, JSON.parse(b.json))
        } catch {} // no input, or a fragment the CLI never finished: the assistant line or the request still has it
      }
    } else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && top && e.delta.text) {
      answering()
      return say(e.delta.text)
    }
    emit({ t: 'signal' })
  }
  function say(delta: string) {
    if (sep && said) (said += '\n\n'), emit({ t: 'text', delta: '\n\n' })
    sep = false
    said += delta
    emit({ t: 'text', delta })
  }
  /** Nothing of the run before is left: a new one begins. */
  function begin() {
    compaction = null
    pending.clear()
    held = null
    said = ''
    sep = false
    outward.clear()
    withInput.clear()
    blocks.clear()
    denied.clear()
    cancelled.clear()
  }
  function wake() {
    begin()
    turn = { id: '', ids: [], line: '', acked: true, started: true, stop: false }
    emit({ t: 'wake', ...(ended && { what: ended }) })
    ended = ''
  }
  /** The CLI is on a run of its own: our line is answered by the next one, and the turn lasts until then. */
  const waitBehind = (t: { id: string; ids: string[] }) =>
    void (pending.has(t.id) || pending.set(t.id, { ids: t.ids, started: false, doomed: false, echoed: false }))
  const waiting = () => [...pending.values()].some((p) => !p.started || p.doomed)
  const sendInterrupt = () => write({ type: 'control_request', request_id: (interruptId = randomUUID()), request: { subtype: 'interrupt' } })

  /** A steer line's lifecycle: queued, started, then completed, or refused/discarded/cancelled when it never ran. */
  function steerLife(uuid: string, state: string) {
    const p = pending.get(uuid)!
    if (state === 'started') {
      p.started = true
      // After a stop, a line the CLI still had queued would run as a turn nobody asked for: interrupt it as it starts
      // (recording claude-steer-then-stop: it is then cancelled before the model sees it).
      if (turn?.stop && !p.doomed) (p.doomed = true), void sendInterrupt().catch(() => {})
    } else if (['completed', 'refused', 'discarded', 'cancelled'].includes(state)) {
      pending.delete(uuid)
      // Never in the model's history (no echo): the engine puts it back in the queue. Echoed = delivered, even if cut.
      if (state !== 'completed' && !p.echoed) emit({ t: 'steerRefused', deliveryIds: p.ids })
      if (held && !waiting()) {
        const e = held
        held = null
        turn = null
        return emit(e)
      }
    }
    emit({ t: 'signal' })
  }

  const answerElicit = (id: string, response: ElicitAnswer) => write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } })
  /** A connector asks the person in the middle of its call (SDKControlElicitationRequest). Cancel, not decline, when nobody could see it. */
  function elicit(id: string, r: Line) {
    const card = elicitCard({ server: r.mcp_server_name, message: r.message, title: r.title, description: r.description, mode: r.mode, url: r.url, schema: r.requested_schema })
    if (!card || !turn) return void answerElicit(id, { action: 'cancel' }).catch(() => {})
    if (card.plain && o.level === 'full' && !o.plan) return void answerElicit(id, card.reply({ allow: true })).catch(() => {}) // like every other yes at full
    elicits.set(id, card.reply)
    emit({ t: 'request', id, kind: card.kind, summary: card.summary, detail: card.detail, ...(card.questions && { questions: card.questions }) })
  }

  /** Plan mode: the plan is the reply (shown once), and the CLI hears a fixed deny that ends the turn. Never an attention. */
  function exitPlan(requestId: unknown, r: Line) {
    const plan = typeof r.input?.plan === 'string' ? r.input.plan.trim() : ''
    if (plan && !said.includes(plan)) (sep = true), say(plan), (sep = true)
    else emit({ t: 'signal' })
    if (r.tool_use_id) denied.add(String(r.tool_use_id))
    void write({ type: 'control_response', response: { subtype: 'success', request_id: requestId,
      response: { behavior: 'deny', message: PLAN_NOTE } } }).catch(() => {})
  }

  function onResult(r: Line) {
    const t = turn
    const streamed = [...msgs.values()].reduce<Usage>((a, u) => ({ input: add(a.input, u.input), output: add(a.output, u.output),
      cacheRead: add(a.cacheRead, u.cacheRead), cacheWrite: add(a.cacheWrite, u.cacheWrite) }), {})
    const last = msgs.get(lastMsg)
    msgs.clear()
    const ctx = last ? (last.input ?? 0) + (last.cacheRead ?? 0) + (last.cacheWrite ?? 0) : compaction?.size
    const shrunk = compaction
    compaction = null
    const total = num(r.total_cost_usd)
    const costUsd = total !== undefined && costBase !== undefined && total >= costBase ? total - costBase : undefined
    if (total !== undefined && total >= (costBase ?? 0)) costBase = total // an interrupted result reports 0: keep the base
    let outcome: 'completed' | 'interrupted' | 'failed'
    let f: Failure | undefined
    if (r.terminal_reason === 'aborted_streaming' || r.terminal_reason === 'aborted_tools') { // stopped mid-text or mid-tool
      outcome = t?.stop ? 'interrupted' : 'failed'
      if (!t?.stop) f = failure('crashed', String(r.terminal_reason))
    } else if (r.is_error || r.subtype !== 'success') {
      outcome = 'failed'
      f = claudeFailure(r)
    } else if (t?.compact && (!shrunk || shrunk.error)) { // the CLI says success for a /compact that did nothing
      outcome = 'failed'
      f = failure('provider', shrunk?.error ?? 'claude did not compact')
    } else outcome = 'completed'
    const whole = typeof r.result === 'string' ? r.result.trim() : ''
    if (outcome === 'completed' && t && !t.compact && whole && !said.includes(whole)) (sep = true), say(whole)
    const all = Object.values(r.modelUsage ?? {}) as any[]
    const sum = (k: string) => all.reduce((a, m) => a + (num(m?.[k]) ?? 0), 0)
    const totals: Usage = { input: sum('inputTokens'), output: sum('outputTokens'), cacheRead: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens') }
    const share = modelBase && diffCumulative(totals, modelBase)
    if (Object.values(totals).some((n) => n)) modelBase = totals // an interrupted result reports 0: keep the base
    if (outcome === 'completed') {
      const mu = r.modelUsage?.[model ?? ''] ?? all[0]
      // The model that really answered: plan mode ran on another one than --model (claude-plan: haiku asked, sonnet billed).
      const used = r.modelUsage?.[model ?? ''] || !all.length ? model : Object.keys(r.modelUsage)[0]
      // A local command (/compact) reports zero usage; the real counts are only in modelUsage.
      const zero = !['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].some((k) => num(r.usage?.[k]))
      const local = zero && all.length > 0
      const u = local ? { input_tokens: share?.input, output_tokens: share?.output,
        cache_read_input_tokens: share?.cacheRead, cache_creation_input_tokens: share?.cacheWrite } : r.usage ?? {}
      emit({ t: 'usage', usage: stripUndef({ input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens), costUsd, costBasis: costUsd === undefined ? undefined : 'reported',
        contextTokens: ctx ?? (local ? undefined : (num(u.input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0)),
        contextWindow: num(mu?.contextWindow), cacheTtlMs: ttlOf(r.usage?.cache_creation), model: used }) })
    } else if (streamed.input !== undefined || streamed.output !== undefined) {
      // An interrupted or failed result reports zero; what the stream counted was really spent.
      emit({ t: 'usage', usage: stripUndef({ ...streamed, costBasis: 'estimated', contextTokens: ctx, cacheTtlMs: last?.ttl, model }) })
    }
    const notice = maxTokens && outcome === 'completed' ? { code: 'max_tokens' as const } : undefined
    maxTokens = false
    interruptId = null
    const end = stripUndef<Extract<ProviderEvent, { t: 'end' }>>({ t: 'end', outcome, failure: f,
      permissionDenials: Array.isArray(r.permission_denials) ? r.permission_denials.length : undefined, notice,
      summary: t?.compact && outcome === 'completed' ? shrunk?.summary : undefined })
    // Steer lines that started in this run were answered by it. One not started yet runs after it as a run of its own
    // (claude-steer-late), and one interrupted as it started waits for its cancel: the turn stays open, usage adds up.
    for (const [k, p] of pending) if (p.started && !p.doomed) pending.delete(k)
    if (t && waiting()) return void ((held = end), (sep = true))
    turn = null
    held = null
    emit(end)
  }

  await spawn()
  const session: ProviderSession = {
    get pid() {
      return proc.pid
    },
    spawned: { model: o.model, level: o.level, effort: o.effort, ...(o.plan && { plan: true as const }), ...(o.untrusted && { untrusted: true as const }) },
    async send(i: TurnInput) {
      if (turn?.id) throw failure('protocol', 'claude: a turn is already running in this process')
      const line = JSON.stringify({ type: 'user', uuid: i.turnId, message: { role: 'user', content: i.text } })
      const own = !!turn
      turn = { id: i.turnId, ids: i.deliveryIds, line, acked: false, started: false, stop: false, ...(i.compact && { compact: true as const }) }
      ended = ''
      if (own) waitBehind(turn), (sep = true)
      else begin()
      // The process normally survives an interrupt; only if it has really exited does the next turn resume it in a new one.
      if (proc.exitCode !== null || proc.signalCode !== null) {
        started = true
        await spawn()
      }
      await write(JSON.parse(line))
    },
    async steer(i: TurnInput) {
      if (!turn) throw failure('protocol', 'claude: no running turn to steer')
      const uuid = randomUUID() // ours alone: the CLI reports this line's lifecycle under it
      pending.set(uuid, { ids: i.deliveryIds, started: false, doomed: false, echoed: false })
      try {
        await write({ type: 'user', uuid, message: { role: 'user', content: i.text } })
      } catch (e) {
        pending.delete(uuid)
        throw e
      }
    },
    async interrupt() {
      if (!turn) return
      turn.stop = true
      await sendInterrupt()
    },
    async answer(requestId, d) {
      const reply = elicits.get(requestId)
      if (reply) return elicits.delete(requestId), answerElicit(requestId, reply(d))
      const q = questions.get(requestId)
      if (q) { // AskUserQuestion: allow with the answers keyed by each question's own text
        questions.delete(requestId)
        const by = new Map((d.answers ?? []).map((a) => [a.id, a]))
        const orig = Array.isArray(q.input.questions) ? (q.input.questions as { question?: unknown }[]) : []
        const answers = Object.fromEntries(q.qs.flatMap((x, i) => {
          const l = answerList(by.get(x.id))
          return l.length ? [[String(orig[i]?.question ?? x.text), l.join(', ')]] : []
        }))
        if (!d.allow || !Object.keys(answers).length) {
          if (q.toolId) denied.add(q.toolId), d.cancelled && cancelled.add(q.toolId)
          return write({ type: 'control_response', response: { subtype: 'success', request_id: requestId,
            response: { behavior: 'deny', message: d.cancelled ? CANCEL_NOTE : d.note || SKIP_NOTE } } })
        }
        return write({ type: 'control_response', response: { subtype: 'success', request_id: requestId,
          response: { behavior: 'allow', updatedInput: { ...q.input, answers } } } })
      }
      if (!inputs.has(requestId)) return // answered already, or withdrawn while the person's answer was on its way
      const input = inputs.get(requestId)
      inputs.delete(requestId)
      const tool = asked.get(requestId)
      asked.delete(requestId)
      if (tool && !d.allow) outward.delete(tool), denied.add(tool), d.cancelled && cancelled.add(tool)
      await write({ type: 'control_response', response: { subtype: 'success', request_id: requestId,
        response: d.allow ? { behavior: 'allow', updatedInput: input ?? {} }
          : { behavior: 'deny', message: d.cancelled ? CANCEL_NOTE : d.note ? refusedWith(d.note) : 'The user denied this action.' } } })
    },
    async compact(i) {
      await session.send({ ...i, text: "/compact Write the whole summary, headings included, in the same language as the person's own messages (not in English unless they write in English).", compact: true })
    },
    usage: () => new Promise((ok) => {
      const id = randomUUID()
      const done = (r: unknown) => (clearTimeout(t), usageAsks.delete(id), ok(r ?? null))
      const t = setTimeout(done, MS.usageAsk, null)
      usageAsks.set(id, done)
      write({ type: 'control_request', request_id: id, request: CLAUDE_USAGE_ASK }).catch(() => done(null))
    }),
    busy: () => background > 0,
    async close() {
      if (closing) return
      closing = true
      const p = proc
      if (p.exitCode !== null || p.signalCode !== null) return
      const gone = once(p, 'exit').catch(() => {})
      p.stdin?.end()
      const t = setTimeout(() => void killTreeSafely(p), MS.closeGrace)
      await gone
      clearTimeout(t)
    },
  }
  return session
}

/** The summary inside the message the CLI writes after a /compact: its first line, its own reminders and its advice (with a local path) are cut. */
const summaryOf = (s: string): string | undefined => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '').replace(/^This session is being continued[^\n]*\n+/, '')
  .split(/\n+If you need specific details from before compaction/)[0]!.trim() || undefined

function readUsage(u: any): MsgUsage {
  return u ? { input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens), ttl: ttlOf(u.cache_creation) } : {}
}
const add = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0))
function stripUndef<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
}

export const claude: ProviderAdapter = { id: 'claude', caps, lends: true, open }
