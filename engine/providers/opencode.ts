// OpenCode adapter: one `opencode serve` per (cwd, level), shared by the lanes there (ref-counted). HTTP + SSE
// on GET /event with Basic auth (a fresh password per server, kept only in memory). Turn = prompt_async (204 = ack);
// the end is session.idle after busy. A quota retry ends the turn at once (we abort) and the session drains
// until its late idle, so that idle never ends the next turn.
import { randomBytes } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BRAND } from '../../shared/brand.js'
import { MS, OUTWARD, type QuestionView, type Caps, type Failure, type Level, type McpServer, type OpenOpts, type ProviderAdapter,
  type ProviderEvent, type ProviderSession, type ToolKind, type TurnInput } from '../model.js'
import { freePort, killTree, lines, spawnCli, stderrTail } from '../procs.js'
import { classify, failure } from '../failure.js'
import { redact } from '../redact.js'
import { projectNotes } from '../trust.js'
import { sseLines } from './openai.js'
import { answerList, CANCEL_NOTE, clip, outTail, questionViews, todoViews } from './claude.js'

/** Production argv: our own port on loopback, never --pure (user plugins and hooks stay on). */
export const opencodeServeArgs = (port: number): string[] => ['serve', '--port', String(port), '--hostname', '127.0.0.1']

/** No tool at all but asking. '**' says '*' again last: opencode merges configs by key and the last matching rule wins, so a config of the
 *  person's (or their company's) with '*' first and an allowed bash after it would beat a '*' of ours alone. */
const LENT = { '*': 'deny', '**': 'deny', question: 'allow' }

/** How opencode names a server's tools: `<server>_<tool>`. */
const toolPrefix = (server: string) => `${server.replace(/[^\w-]/g, '_')}_`

/** The one switch that keeps a folder's .claude and .agents skills out takes the person's own with it: these bring them back. */
const OWN_SKILLS = ['~/.claude/skills', '~/.agents/skills']
/** What of the owner's an opencode started for a guest would still offer: their own tools, the agents that could call them, their servers. */
type Owners = { tools: string[]; agents: string[]; mcp: string[] }
const BUILT_IN = ['invalid', 'question', 'bash', 'read', 'glob', 'grep', 'list', 'edit', 'write', 'patch', 'multiedit', 'apply_patch', 'task', 'webfetch',
  'websearch', 'codesearch', 'todowrite', 'todoread', 'skill', 'lsp', 'batch', 'plan_enter', 'plan_exit']
/** The name with '?' for its last letter: a key the owner's config does not have, so it comes after all of theirs (the last match wins). */
const deny = (tool: string) => [`${(/^(write|apply_patch)$/.test(tool) ? 'edit' : tool).slice(0, -1)}?`, 'deny']
/** OPENCODE_CONFIG_CONTENT for a level. Questions are allowed: they reach the composer as a question (question.asked).
 *  It runs a server's tools with nobody asked unless told: below full each one asks (the app answers for its own open ones, ADR-056).
 *  Our MCP servers go in its `mcp` block (command and args as one list).
 *  ponytail: no external_directory allow rule for attachments until a recording proves the key; the approval card shows. */
export function opencodeConfig(level: Level, mcp: readonly McpServer[] = [], lent?: true, guest?: boolean, untrusted?: boolean, owners?: Owners): string {
  const permission = lent ? LENT : level === 'full' ? 'allow'
    : { ...(guest && { '*_*': 'deny' }), edit: level === 'edits' ? 'allow' : 'ask', bash: 'ask', webfetch: 'ask', external_directory: 'ask', question: 'allow',
      ...Object.fromEntries(mcp.map((m) => [`${toolPrefix(m.name)}*`, 'ask'])) }
  const agent = owners?.tools.length ? { agent: Object.fromEntries(owners.agents.map((a) => [a, { permission: Object.fromEntries(owners.tools.map(deny)) }])) } : {}
  const off = Object.fromEntries((owners?.mcp ?? []).map((name) => [name, { enabled: false }]))
  return JSON.stringify({ permission, ...agent, ...(untrusted && { skills: { paths: OWN_SKILLS } }), ...((mcp.length || owners?.mcp.length) && { mcp: Object.assign(off, Object.fromEntries(mcp.map((m) => [m.name,
    { ...(m.url ? { type: 'remote', url: m.url, headers: m.headers ?? {} }
      : { type: 'local', command: [m.command ?? '', ...(m.args ?? [])], environment: m.env ?? {} }), enabled: true, ...(m.waitMs && { timeout: m.waitMs }) }]))) }) })
}

/** A session lent to another person's project denies every tool. The person's own config (whose agents' allow rules would win, with
 *  its plugins and MCP servers) stays out: opencode gets an empty folder as home (it reads ~/.opencode too) and as config home, and
 *  no config by variable. The login lives in the data home, which stays where it is. */
export const lentEnv = (cwd: string, env: NodeJS.ProcessEnv): Record<string, string> => {
  const none = path.join(cwd, '.config')
  return { HOME: none, USERPROFILE: none, XDG_CONFIG_HOME: none, XDG_DATA_HOME: env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'),
    XDG_CACHE_HOME: env.XDG_CACHE_HOME || path.join(homedir(), '.cache'), OPENCODE_CONFIG: '', OPENCODE_CONFIG_DIR: '',
    OPENCODE_PERMISSION: JSON.stringify(LENT), OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1' /* nor their ~/.claude notes and skills */ }
}

const READ = new Set(['read', 'grep', 'glob', 'list', 'webfetch', 'websearch', 'todoread', 'todowrite', 'question', 'codesearch', 'lsp'])
export function toolKind(name: string): ToolKind {
  if (READ.has(name)) return 'read'
  if (name === 'bash') return 'command'
  if (['edit', 'write', 'patch', 'multiedit', 'apply_patch'].includes(name)) return 'file_change'
  return name === 'task' ? 'subagent' : 'other'
}

/** What a permission would do, in the words the card reads: the file and its diff, the address, the path outside, the tool behind it. */
function shownAs(perm: string, meta: Record<string, any>, patterns: unknown, known: unknown): { tool?: string; input?: unknown } {
  const first = Array.isArray(patterns) ? patterns[0] : undefined
  // A patch lists each file and what happens to it, in the shape the card and the rules read (Codex's); its `filepath` is all of them in one line.
  if (perm === 'edit' && Array.isArray(meta.files) && meta.files.length) return { tool: 'edit', input: { ...(typeof meta.diff === 'string' && { patch: meta.diff }),
    changes: meta.files.map((f: any) => ({ path: f?.filePath ?? f?.relativePath, kind: { type: f?.type, ...(f?.movePath && { move_path: f.movePath }) } })) } }
  if (perm === 'edit' && meta.filepath) return { tool: 'edit', input: { filePath: meta.filepath, ...(typeof meta.diff === 'string' && { patch: meta.diff }) } }
  if (perm === 'webfetch' && (meta.url ?? first)) return { tool: 'webfetch', input: { url: meta.url ?? first } }
  if (perm === 'external_directory' && (meta.filepath ?? first)) return { tool: 'read', input: { path: String(meta.filepath ?? first).replace(/[\\/]\*$/, '') } }
  if (perm === 'doom_loop' && meta.tool) return { tool: String(meta.tool), input: meta.input } // the same call again
  return known ? { tool: perm, input: known } : {}
}

const caps: Caps = { verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true,
  compact: 'handoff' /* summarize needs a model with quota to prove */, usage: 'per_turn', effort: false,
  process: 'per_folder_level', respawnOn: ['level', 'untrusted'] /* the level lives in the server's config: another level, another server */,
  plan: true /* the plan agent, per prompt */, questions: true /* question.asked (opencode-serve-question) */ }

const isQuota = (st: any) => st.action?.reason === 'free_tier_limit' || /quota|free usage|usage limit/i.test(`${st.message} ${st.action?.message ?? ''}`)

/** session.error -> failure (null for our own abort: the idle after it ends the turn). */
function errorFailure(err: any): Failure | null {
  const name = String(err?.name ?? '')
  if (name === 'MessageAbortedError') return null
  const s = Number(err?.data?.statusCode) || undefined
  return { ...classify({ code: name || undefined, status: s, message: String(err?.data?.message ?? name ?? 'error') }),
    ...(s && { code: String(s) }) }
}

type Ev = { type: string; properties?: any; code?: number | null; signal?: string | null }
// gone = no longer the server for its key (released or exited)
type Server = { key: string; base: string; auth: string; proc: ChildProcess; tail: () => string; routes: Map<string, (e: Ev, kid?: boolean) => void>
  kids: Map<string, string> /* a subagent's session -> the chat's */; refs: number; gone: boolean }
const servers = new Map<string, Promise<Server>>()

/** Asks the server what it loaded. A question that fails is asked twice more, within MS.rpc in all; what is still not answered does not hide the
 *  rest. A tool of the owner's that took a built-in's name is listed twice. */
async function ownersIn(base: string, auth: string, own: readonly McpServer[]): Promise<Owners> {
  const signal = AbortSignal.timeout(MS.rpc)
  const get = async (at: string): Promise<any> => {
    for (let n = 1; ; n++) {
      const r = await fetch(base + at, { headers: { authorization: auth }, signal }).catch(() => null)
      const body = r?.ok ? await r.json().catch(() => null) : null
      if (body || r?.status === 404 /* this version has no such question */ || n === 3 || signal.aborted) return body
      await sleep(250 * n)
    }
  }
  const [config, tools, agents] = await Promise.all([get('/config'), get('/experimental/tool/ids'), get('/agent')])
  const ids: string[] = Array.isArray(tools) ? tools.filter((x) => typeof x === 'string') : []
  return { tools: ids.filter((x, i) => !BUILT_IN.includes(x) || ids.indexOf(x) !== i),
    agents: Array.isArray(agents) ? agents.flatMap((a) => (typeof a?.name === 'string' ? [a.name] : [])) : ['build', 'plan', 'general'], // the ones opencode always has
    mcp: Object.entries<{ enabled?: boolean } | null>(config?.mcp ?? {}).filter(([k, m]) => m?.enabled !== false && !own.some((x) => x.name === k)).map(([k]) => k) }
}

async function startServer(o: OpenOpts, key: string): Promise<Server> {
  let owners: Owners | undefined
  for (let attempt = 0; ; attempt++) {
    const port = await freePort()
    const password = randomBytes(24).toString('base64url')
    const auth = 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64')
    o.secrets.add(password)
    o.secrets.add(auth.slice(6))
    const env = { ...o.bin.env, OPENCODE_SERVER_PASSWORD: password, OPENCODE_CONFIG_CONTENT: opencodeConfig(o.level, o.mcp ?? [], o.lent, o.guest, o.untrusted, owners),
      ...(o.untrusted && { OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_EXTERNAL_SKILLS: '1' }), // neither its opencode.json, its .opencode nor its .claude and .agents skills (engine/trust.ts)
      ...(o.lent && lentEnv(o.cwd, o.env)) }
    const proc = spawnCli({ ...o.bin, env }, opencodeServeArgs(port), { cwd: o.cwd, env: o.env })
    const tail = stderrTail(proc.stderr)
    // The banner of OUR child must name OUR port (a busy port makes opencode fall back to another one).
    const got = await new Promise<number | null>((ok) => {
      const done = (v: number | null) => (clearTimeout(t), ok(v))
      const t = setTimeout(() => done(null), MS.ready)
      proc.once('error', () => done(null)).once('exit', () => done(null))
      void lines(proc.stdout!, (l) => {
        const m = /listening on https?:\/\/[\w.:[\]-]+?:(\d+)/.exec(l)
        if (m) done(Number(m[1]))
      })
    })
    if (got !== port) {
      killTree(proc)
      if (got !== null && !attempt) continue
      throw failure('no_start', `opencode serve did not start on port ${port}: ${tail()}`)
    }
    if (o.guest && !owners) { // once more, without what is the owner's; what still shows after that asks the owner before acting
      const found = await ownersIn(`http://127.0.0.1:${port}`, auth, o.mcp ?? [])
      if (found.mcp.length || found.tools.length) {
        killTree(proc)
        owners = found
        continue
      }
    }
    const s: Server = { key, base: `http://127.0.0.1:${port}`, auth, proc, tail, routes: new Map(), kids: new Map(), refs: 0, gone: false }
    const ctl = new AbortController()
    proc.once('exit', (code, signal) => {
      if (!s.gone) (s.gone = true), servers.delete(key)
      ctl.abort()
      for (const r of s.routes.values()) r({ type: '$exit', code, signal })
    })
    const res = await fetch(s.base + '/event', { headers: { authorization: auth }, signal: ctl.signal }).catch((e: Error) => e)
    if (res instanceof Error || !res.ok) {
      killTree(proc)
      throw failure('no_start', `opencode /event: ${res instanceof Error ? res.message : res.status}`)
    }
    void sseLines(res.body as AsyncIterable<Uint8Array> | null, (data) => {
      let e: Ev
      try {
        e = JSON.parse(data)
      } catch {
        return
      }
      // Only a session's own events are proof of life: the server's 10 s heartbeat must never keep a hung turn alive.
      const sid = e.properties?.sessionID
      if (!sid) return
      const info = e.properties.info
      if ((e.type === 'session.created' || e.type === 'session.updated') && info?.parentID) {
        const root = s.routes.has(info.parentID) ? info.parentID : s.kids.get(info.parentID)
        if (root) s.kids.set(sid, root)
      }
      const own = s.routes.get(sid)
      if (own) own(e)
      else s.routes.get(s.kids.get(sid) ?? '')?.(e, true)
      if (e.type === 'session.deleted') s.kids.delete(sid)
    }).catch(() => {}).then(() => { // no more events: whoever uses this server would hear nothing, so it ends (the turn is lost, not mute)
      if (s.gone) return
      s.gone = true
      servers.delete(key)
      killTree(proc)
    })
    return s
  }
}

async function getServer(o: OpenOpts): Promise<Server> {
  // Our MCP server names its conversation, so a conversation that has it gets a server of its own.
  const key = `${o.cwd}\0${o.level}\0${o.lent ?? ''}\0${o.untrusted ?? ''}\0${o.guest ?? ''}\0${o.mcp?.map((m) => JSON.stringify(m)).join() ?? ''}`
  let p = servers.get(key)
  if (!p) servers.set(key, (p = startServer(o, key)))
  let s: Server
  try {
    s = await p
  } catch (e) {
    if (servers.get(key) === p) servers.delete(key)
    throw e
  }
  if (s.gone) return getServer(o) // released or died while we waited
  s.refs++
  return s
}
function release(s: Server) {
  if (--s.refs > 0 || s.gone) return
  s.gone = true
  servers.delete(s.key)
  killTree(s.proc) // the server ignores stdin; nobody else uses it now
}

async function open(o: OpenOpts, emitRaw: (e: ProviderEvent) => void): Promise<ProviderSession> {
  const emit = (e: ProviderEvent) => emitRaw(redact(e, o.secrets))
  // Without the project's config, opencode leaves its notes out too: they go as text.
  const notes = o.untrusted ? projectNotes(o.cwd, ['AGENTS.md']) || projectNotes(o.cwd, ['CLAUDE.md']) : ''
  const system = [o.systemPrompt, notes].filter(Boolean).join('\n\n')
  let srv = await getServer(o)
  const http = async (method: string, path: string, body?: unknown) => {
    let r: Response
    try {
      r = await fetch(srv.base + path, { method, signal: AbortSignal.timeout(MS.rpc),
        headers: { authorization: srv.auth, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    } catch (e) {
      throw failure('crashed', `opencode ${method} ${path.replace(/ses_\w+/, ':id')}: ${(e as Error).message}`)
    }
    const text = await r.text()
    let json: any = text
    try {
      json = text ? JSON.parse(text) : null
    } catch {}
    return { status: r.status, body: json, text }
  }
  const httpFail = (r: { status: number; text: string }, what: string) =>
    classify({ code: String(r.status), status: r.status, message: `opencode ${what}: ${r.status} ${r.text.slice(0, 500)}` })

  let sid: string
  try {
    if (o.nativeId) {
      const r = await http('GET', `/session/${o.nativeId}`)
      if (r.status === 404) throw failure('session_lost', `opencode session not found`, { code: '404', source: 'status' })
      if (r.status !== 200) throw httpFail(r, 'session')
      sid = o.nativeId
    } else {
      const r = await http('POST', '/session', { title: BRAND.name })
      if (r.status !== 200 || typeof r.body?.id !== 'string') throw httpFail(r, 'new session')
      sid = r.body.id
    }
  } catch (e) {
    release(srv)
    throw e
  }
  emit({ t: 'session', id: sid })

  let turn: { stop: boolean; busy: boolean; acked: boolean; overflow?: Failure } | null = null
  let drain: { done: Promise<void>; finish: () => void } | null = null
  let retired = false
  let closed = false
  let used = !!o.nativeId
  const roles = new Map<string, string>() // message id -> role
  const parts = new Map<string, { type: string; len: number; msg: string }>() // text seen per part (text is cumulative)
  const tools = new Set<string>()
  const withInput = new Set<string>() // tools already re-sent with their input (it arrives on a later update)
  const counted = new Set<string>()
  // Like claude: a tool starts once running (before any ask); a denied one is taken back at its end (undoOutward).
  const asked = new Map<string, string>() // permission id -> tool callID
  const outward = new Set<string>() // outward tools of this turn that were not denied
  const denied = new Set<string>() // never ran: refused, or cancelled (only a refusal is reported as denied)
  const cancelled = new Set<string>()
  const inputs = new Map<string, unknown>() // tool callID -> its input (where a command runs)
  const early = new Map<string, any>() // tool callID -> its ask, until the input comes
  const questions = new Map<string, QuestionView[]>() // question request id -> what was asked (the reply goes in that order)
  const ack = () => turn && !turn.acked && ((turn.acked = true), emit({ t: 'ack' }))
  const end = (e: Extract<ProviderEvent, { t: 'end' }>) => ((turn = null), tools.clear(), withInput.clear(), emit(e))

  function startDrain() {
    let finish!: () => void
    const done = new Promise<void>((ok) => (finish = ok))
    const t = setTimeout(() => ((retired = true), (drain = null), finish()), MS.drain)
    t.unref?.()
    drain = { done, finish: () => (clearTimeout(t), (drain = null), finish()) }
  }

  function onEvent(e: Ev, kid?: boolean) {
    if (kid) return kidEvent(e)
    const p = e.properties ?? {}
    if (e.type === '$exit') {
      if (closed || !turn) return
      turn = null
      return emit({ t: 'exit', code: e.code ?? null, signal: e.signal ?? null, stderrTail: srv.tail() })
    }
    if (drain) {
      if (e.type === 'session.idle' || (e.type === 'session.status' && p.status?.type === 'idle')) drain.finish()
      return
    }
    if (!turn) return
    switch (e.type) {
      case 'message.updated': {
        const m = p.info ?? {}
        roles.set(m.id, m.role === 'assistant' && m.summary === true ? 'summary' : m.role)
        const k = m.tokens
        if (m.role === 'assistant' && m.time?.completed && k && !counted.has(m.id)) {
          counted.add(m.id)
          const cr = k.cache?.read
          const cw = k.cache?.write
          return emit({ t: 'usage', usage: { input: k.input, output: k.output, reasoning: k.reasoning, cacheRead: cr, cacheWrite: cw,
            costUsd: m.cost, costBasis: 'reported', contextTokens: (k.input ?? 0) + (cr ?? 0) + (cw ?? 0) } })
        }
        return emit({ t: 'signal' })
      }
      case 'message.part.updated': {
        const part = p.part ?? {}
        const role = roles.get(part.messageID)
        const prev = parts.get(part.id)
        parts.set(part.id, { type: part.type, len: prev?.len ?? 0, msg: part.messageID })
        // The prompt's own parts are skipped; an assistant part seen before its message is caught up by the next update.
        if (role !== 'assistant') return emit({ t: 'signal' })
        if (part.type === 'text' && typeof part.text === 'string' && !part.synthetic) return text(part.id, part.text.slice(prev?.len ?? 0))
        if (part.type === 'tool') return tool(part)
        return emit({ t: 'signal' })
      }
      case 'message.part.delta': {
        const part = parts.get(p.partID)
        if (p.field === 'text' && part?.type === 'text' && roles.get(part.msg) === 'assistant') return text(p.partID, String(p.delta ?? ''))
        return emit({ t: 'signal' })
      }
      case 'session.status': {
        const st = p.status ?? {}
        if (st.type === 'busy') return (turn.busy = true), ack(), emit({ t: 'signal' })
        if (st.type === 'idle') return idle()
        if (st.type !== 'retry') return emit({ t: 'signal' })
        if (!isQuota(st)) return emit({ t: 'retrying', attempt: Number(st.attempt) || 1, failure: classify({ code: /rate|429|too many/i.test(st.message) ? 'rate' : 'provider', message: String(st.message) }) })
        // Quota: retrying would wait forever. Abort, end the turn now, drain until the late idle.
        void http('POST', `/session/${sid}/abort`).catch(() => {})
        startDrain()
        return end({ t: 'end', outcome: 'failed', failure: failure('limit', String(st.message), { ...(st.action?.reason && { code: String(st.action.reason) }), source: 'status' }) })
      }
      case 'session.idle':
        return idle()
      case 'session.compacted':
        turn.overflow = undefined
        return emit({ t: 'signal' })
      case 'session.error': {
        const f = errorFailure(p.error)
        if (f && p.error?.name === 'ContextOverflowError') {
          turn.overflow = f
          return emit({ t: 'signal' })
        }
        return f ? end({ t: 'end', outcome: 'failed', failure: f }) : emit({ t: 'signal' })
      }
      case 'permission.asked':
      case 'permission.updated':
        if (p.tool?.callID) asked.set(String(p.id), String(p.tool.callID))
        return ask(p)
      case 'question.asked':
        return question(p)
      case 'todo.updated':
        return emit({ t: 'todos', items: todoViews(Array.isArray(p.todos) ? p.todos.filter((x: any) => x?.status !== 'cancelled') : []) })
      default:
        return emit({ t: 'signal' })
    }
  }
  /** A subagent's event: what it asks reaches the person, the rest is only proof of life. Its calls have no row here, so no request
   *  names one; their inputs are kept under its own session (two sessions may use the same call id). */
  function kidEvent(e: Ev) {
    if (drain || !turn) return
    const p = e.properties
    const key = (call: unknown) => `${p.sessionID}/${call}`
    if (e.type === 'permission.asked' || e.type === 'permission.updated')
      return ask({ ...p, kid: true, ...(p.tool?.callID && { tool: { callID: key(p.tool.callID) } }) })
    if (e.type === 'question.asked') return question({ ...p, tool: undefined })
    const part = e.type === 'message.part.updated' && p.part?.type === 'tool' ? p.part : null
    const input = part?.state?.input
    if (input && typeof input === 'object' && Object.keys(input).length) inputs.set(key(part.callID), input)
    if (part?.state?.status === 'running') askLate(key(part.callID))
    emit({ t: 'signal' })
  }
  function ask(p: any) {
    if (p.tool?.callID && mcpName(String(p.permission)) && !inputs.has(String(p.tool.callID))) {
      // A server's tool: the ask comes a moment before the tool's input, and the card has to say what is asked.
      early.set(String(p.tool.callID), p)
      setTimeout(() => askLate(String(p.tool.callID)), 500).unref()
      return emit({ t: 'signal' })
    }
    emit(permission(p))
  }
  function question(p: any) {
    const qs = questionViews(p.questions, (q) => ({ multi: !!q.multiple }))
    questions.set(String(p.id), qs)
    emit({ t: 'request', id: String(p.id), kind: 'question', summary: qs.map((q) => q.text).join('\n').slice(0, 400), questions: qs,
      detail: { tool: 'question', input: { questions: p.questions } }, ...(p.tool?.callID ? { toolId: String(p.tool.callID) } : {}) })
  }
  const askLate = (call: string) => {
    const p = early.get(call)
    if (early.delete(call)) emit(permission(p))
  }
  /** A server's tool as every other AI names it, or undefined. The longest name wins: a connector called "<ours>_browser" is never taken for ours. */
  const mcpName = (tool: string): string | undefined => {
    const m = (o.mcp ?? []).filter((m) => tool.startsWith(toolPrefix(m.name))).sort((a, b) => b.name.length - a.name.length)[0]
    return m && `mcp__${m.name}__${tool.slice(toolPrefix(m.name).length)}`
  }
  /** The card must show exactly what will run: bash's patterns are the command split at its operators (`a && b` ->
   *  ['a', 'b']), so a bash ask shows metadata.command verbatim; patterns (one per line) only when it is missing. */
  function permission(p: any): ProviderEvent {
    const perm = String(p.permission ?? p.type ?? 'permission')
    const call = p.tool?.callID ? String(p.tool.callID) : undefined
    const cmd = perm === 'bash' && typeof p.metadata?.command === 'string' ? p.metadata.command : null
    const known = call && inputs.get(call)
    const what = cmd ?? (p.patterns ?? [p.pattern ?? p.title ?? '']).join('\n')
    const mcp = mcpName(perm)
    const always = Array.isArray(p.always) && p.always.length === 1 ? /^(.+) \*$/.exec(String(p.always[0])) : null
    return { t: 'request', id: String(p.id), kind: 'approval', summary: clip(`${perm}: ${what}`, 400),
      detail: { permission: perm, patterns: p.patterns, metadata: p.metadata,
        ...(cmd !== null ? { tool: 'bash', input: { ...(known && typeof known === 'object' ? known : {}), command: cmd }, ...(always && { starts: always[1]! }) }
          : mcp ? { tool: mcp, input: known ?? {} }
            : shownAs(perm, p.metadata ?? {}, p.patterns, known)) },
      ...(call && !p.kid ? { toolId: call } : {}) }
  }
  function text(partId: string, delta: string) {
    const part = parts.get(partId)!
    part.len += delta.length
    if (!delta) return emit({ t: 'signal' })
    ack()
    emit({ t: 'text', delta })
  }
  function tool(part: any) {
    const id = String(part.callID ?? part.id)
    const status = part.state?.status
    const mcp = mcpName(String(part.tool))
    const base = { id, name: mcp ?? String(part.tool), kind: mcp ? 'mcp' as const : toolKind(String(part.tool)), ...(part.state?.title ? { summary: String(part.state.title) } : {}) }
    const input = part.state?.input
    const known = input && typeof input === 'object' && Object.keys(input).length ? { input } : null
    if (known) inputs.set(id, input)
    if (!tools.has(id) && status) (tools.add(id), OUTWARD.has(base.kind) && !denied.has(id) && outward.add(id), emit({ t: 'tool', phase: 'start', ...base }))
    if (known && tools.has(id) && !withInput.has(id) && status !== 'completed' && status !== 'error') withInput.add(id), emit({ t: 'tool', phase: 'start', ...base, ...known })
    if (status === 'running') askLate(id)
    if (status === 'completed' || status === 'error') {
      const no = denied.delete(id)
      const off = cancelled.delete(id)
      const out = part.state.output ?? part.state.error
      const exit = base.kind === 'command' ? Number(part.state.metadata?.exit) || 0 : 0
      const tail = typeof out === 'string' && out ? outTail(out) : ''
      const output = exit ? (tail ? `Exit code ${exit}\n${tail}` : `Exit code ${exit}`) : tail
      emit({ t: 'tool', phase: 'end', ...base, ...known, ok: status === 'completed' && !exit, ...(output ? { output } : {}),
        ...(no && !off && { denied: true as const }), ...(no && !outward.size && { undoOutward: true as const }) })
    }
    else if (!status) emit({ t: 'signal' })
  }
  function idle() {
    if (!turn?.busy) return emit({ t: 'signal' }) // an idle before our busy belongs to an earlier prompt
    if (turn.stop) return end({ t: 'end', outcome: 'interrupted' })
    if (turn.overflow) return end({ t: 'end', outcome: 'failed', failure: turn.overflow })
    end({ t: 'end', outcome: 'completed' })
  }

  srv.routes.set(sid, onEvent)
  const modelOf = (m?: string) => {
    const i = m ? m.indexOf('/') : -1
    return m && i > 0 ? { providerID: m.slice(0, i), modelID: m.slice(i + 1) } : undefined
  }

  return {
    get pid() {
      return srv.proc.pid
    },
    spawned: { model: o.model, level: o.level, ...(o.untrusted && { untrusted: true as const }) },
    async send(i: TurnInput) {
      if (drain) await drain.done
      if (retired) throw failure('session_lost', 'opencode session never went idle after the abort', { code: 'drain_timeout' })
      if (turn) throw failure('protocol', 'opencode: a turn is already running in this session')
      if (srv.gone) {
        // The server died between turns: a new one on the same folder still has the session on disk.
        srv.routes.delete(sid)
        srv = await getServer(o)
        srv.routes.set(sid, onEvent)
      }
      turn = { stop: false, busy: false, acked: false }
      used = true
      outward.clear()
      denied.clear()
      cancelled.clear()
      inputs.clear()
      early.clear()
      questions.clear()
      const model = modelOf(i.model ?? o.model)
      try {
        // A plan turn goes to the plan agent; any other prompt names none, so the person's default agent answers it.
        const r = await http('POST', `/session/${sid}/prompt_async`, { ...(model ? { model } : {}), ...(i.plan && { agent: 'plan' }),
          parts: [{ type: 'text', text: i.text }], ...(system ? { system } : {}) })
        if (r.status === 404) throw failure('session_lost', 'opencode session not found', { code: '404', source: 'status' })
        if (r.status >= 300) throw httpFail(r, 'prompt')
      } catch (e) {
        turn = null
        throw e
      }
      ack()
    },
    async interrupt() {
      if (!turn) return
      turn.stop = true
      const r = await http('POST', `/session/${sid}/abort`)
      if (r.body === true) emit({ t: 'interruptAck' }) // the end is the idle that follows
    },
    async answer(requestId, d) {
      const qs = questions.get(requestId)
      if (qs) { // one label list per question, in order; Pular (or an expiry) rejects the whole request
        questions.delete(requestId)
        const by = new Map((d.answers ?? []).map((a) => [a.id, a]))
        // A cancel: a reject alone reads as a dismissal and the model goes on, so abort first (as for a permission).
        // A failed abort is thrown after the reject: the question never stays pending with nobody left to answer it.
        const stop = d.cancelled && turn ? ((turn.stop = true), await http('POST', `/session/${sid}/abort`)) : null
        const r = d.allow ? await http('POST', `/question/${requestId}/reply`, { answers: qs.map((q) => answerList(by.get(q.id))) })
          : await http('POST', `/question/${requestId}/reject`)
        if (r.status >= 300) throw httpFail(r, 'question reply')
        if (stop && stop.status >= 300) throw httpFail(stop, 'abort')
        return
      }
      const call = asked.get(requestId)
      asked.delete(requestId)
      const no = call !== undefined && !d.allow
      if (no) outward.delete(call), denied.add(call), d.cancelled && cancelled.add(call) // before the reply: its error part may come first
      // A cancel (the turn is being steered or stopped): OpenCode wraps every reject in "The user rejected permission…", so
      // abort first (the tool ends as aborted, the turn as interrupted); the reject then only clears the pending ask.
      const note = d.cancelled ? CANCEL_NOTE : d.note
      let stop: Awaited<ReturnType<typeof http>> | null = null
      try {
        if (d.cancelled && turn) (turn.stop = true), (stop = await http('POST', `/session/${sid}/abort`))
        const r = await http('POST', `/permission/${requestId}/reply`, { reply: d.allow ? 'once' : 'reject', ...(note ? { message: note } : {}) })
        if (r.status >= 300) throw httpFail(r, 'permission reply')
      } catch (e) {
        if (no && denied.delete(call) && (cancelled.delete(call), tools.has(call))) outward.add(call) // not denied after all
        throw e
      }
      if (stop && stop.status >= 300) throw httpFail(stop, 'abort') // after the reply: the ask is cleared either way
    },
    async close() {
      if (closed) return
      closed = true
      drain?.finish()
      srv.routes.delete(sid)
      for (const [kid, root] of srv.kids) if (root === sid) srv.kids.delete(kid)
      if (!used && !srv.gone) await http('DELETE', `/session/${sid}`).catch(() => {}) // opened ahead, never written to
      release(srv)
    },
  }
}

export const opencode: ProviderAdapter = { id: 'opencode', caps, lends: true, open }
