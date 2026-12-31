// Generic ACP (Agent Client Protocol) client over stdio, and the gemini spec on top of it. One spec per agent:
// its argv and caps; everything else is the protocol. We expose no fs/terminal to the agent (-32601).
import type { Caps, Failure, Level, McpServer, Notice, OpenOpts, ProviderAdapter, ProviderEvent, ProviderId, ProviderModelView, ProviderSession, ToolKind, Usage } from '../model.js'
import { classify } from '../failure.js'
import { cleanEnv } from '../procs.js'
import { redact } from '../redact.js'
import { failure, RpcError, startFailure, stdioPeer, type Id } from './jsonrpc.js'
import { staysIn } from '../../shared/chat/grants.js'
import { outside } from '../../shared/chat/risky.js'
import { toolInput } from '../../shared/chat/tools.js'
import { clip, outTail, questionViews, refusedWith, todoViews } from './claude.js'

/** A tool call's output: rawOutput as text, else its text content blocks. */
const acpOutput = (u: any): string => {
  if (typeof u.rawOutput === 'string') return u.rawOutput
  if (u.rawOutput != null) return JSON.stringify(u.rawOutput)
  return (Array.isArray(u.content) ? u.content : []).map((c: any) => (c?.content?.type === 'text' ? String(c.content.text) : '')).filter(Boolean).join('\n')
}

export type AcpSpec = { id: ProviderId; caps: Caps; args(o: Pick<OpenOpts, 'model' | 'level' | 'env' | 'bin'>): string[]
  env?: Record<string, string> // e.g. no self-update mid-session
  auth?: string[] // preferred authMethods ids: the first one the agent advertises is sent to `authenticate`
  modelByRpc?: true // no model flag: session/set_model after the session opens
  // No level flag of its own: the adapter answers permission requests by level (ask: the person; edits: reads and
  // edits in the chat's folder; full: everything). The provider's own prompts still come first.
  levelByAdapter?: true
  // What leaves the connectors of the owner's own config out of a share guest's request. Absent: the CLI has no such switch; it answers
  // guests all the same, at the level that asks the owner before acting.
  guest?(own: string[]): string[]
  failLine?: RegExp /* a whole message that is the agent's own failure notice: it answers end_turn after it */ }
/** Antigravity's own helper AI: a plain call named after the tool. Shown as the other AIs' helpers, by its name. */
const HELPER = /^(?:run(?:ning)? )?(?:invoke|browser)_subagent$/i
function helperInput(raw: any): Record<string, unknown> {
  const list = (Array.isArray(raw.Subagents) ? raw.Subagents : [raw]).filter((x: unknown) => x && typeof x === 'object')
  const names = list.map((x: any) => String(x.Role || x.TaskName || x.TypeName || '').trim()).filter(Boolean).join(', ')
  const prompt = list.map((x: any) => String(x.Prompt || x.Task || '').trim()).filter(Boolean).join('\n\n')
  return names || prompt ? { description: (names || prompt).slice(0, 200), ...(prompt && { prompt }) } : raw
}
const READ_KINDS = new Set(['read', 'search', 'fetch', 'think'])
/** What the "edits" level answers by itself: reading and changing files inside the chat's folder. Another path, a settings file or a change
 *  that does not say where (a move must name both ends) is the person's to answer. */
export function editsCover(call: any, cwd: string): boolean {
  const { files, dir, cmd } = toolInput(call?.rawInput), kind = String(call?.kind)
  for (const x of [...(Array.isArray(call?.locations) ? call.locations : []), ...(Array.isArray(call?.content) ? call.content : [])]) if (typeof x?.path === 'string') files.push(x.path)
  if (READ_KINDS.has(kind)) return ![...files, ...(dir ? [dir] : [])].some((f) => outside(f, cwd))
  return !cmd && (kind === 'edit' || kind === 'delete' || (kind === 'move' && new Set(files).size > 1)) && staysIn(files, cwd)
}
export const ACP_INIT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }
/** session/new's MCP servers: by URL when the agent takes one (its own capabilities say so), else the command, else left out. */
export const acpMcpServers = (servers: readonly McpServer[] = [], http = false) => {
  const pairs = (o: Record<string, string> = {}) => Object.entries(o).map(([name, value]) => ({ name, value }))
  return servers.flatMap((m): Record<string, unknown>[] => (m.url && http ? [{ type: 'http', name: m.name, url: m.url, headers: pairs(m.headers) }]
    : m.command ? [{ name: m.name, command: m.command, args: m.args ?? [], env: pairs(m.env) }] : []))
}
const KINDS: Record<string, ToolKind> = { read: 'read', search: 'read', fetch: 'read', think: 'read', execute: 'command',
  edit: 'file_change', delete: 'file_change', move: 'file_change' }
// ACP's "authentication required" error code; a login refusal on a prompt beats any "logged in" detection.
const AUTH_REQUIRED = -32000
const NO_END = 2 ** 31 - 1 // session/prompt answers at the end of the turn: no rpc deadline (the watchdog covers silence)

/** What the agent's own words say; 'provider' when they name nothing we know. */
const saidFailure = (message: string, status?: number): Failure => {
  const f = classify({ message, status })
  return f.class === 'other' ? { ...f, class: 'provider' } : f
}
function rpcFailure(e: unknown): Failure {
  if (!(e instanceof RpcError)) return e as Failure
  const code = e.code !== undefined ? { code: String(e.code) } : {}
  const rec = isRec(e.data) ? e.data : {}
  const modelError = typeof rec.retryErrorType === 'string' && rec.errorType !== 'ModelRegistryUnauthenticatedError'
  if ((e.code === AUTH_REQUIRED && !modelError) || /\bauth(?:entication|enticated|orized|orization)?\b|unauth|\blog ?in\b/i.test(e.message))
    return failure('auth', e.message, code)
  const d = e.data as any, detail = typeof d === 'string' ? d : d?.details ?? d?.message // the message alone is often only "Internal error"
  return { ...saidFailure(typeof detail === 'string' && detail ? `${e.message}: ${detail}` : e.message), ...code }
}
/** What one prompt spent. With a total, the input is what is left of it: some agents count the cached tokens inside inputTokens, some apart. */
function spentBy(u: any, ctx?: { used: number; size?: number }): Usage | null {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const [output, cacheRead, cacheWrite, reasoning, total] = [u?.outputTokens, u?.cachedReadTokens, u?.cachedWriteTokens, u?.thoughtTokens, u?.totalTokens].map(n)
  const input = total === undefined ? n(u?.inputTokens) : Math.max(0, total - (output ?? 0) - (cacheRead ?? 0) - (cacheWrite ?? 0))
  const all = Object.entries({ input, output, cacheRead, cacheWrite, reasoning, contextTokens: ctx?.used, contextWindow: ctx?.size }).filter(([, v]) => v !== undefined)
  return all.some(([, v]) => v) ? Object.fromEntries(all) : null // all zero: the prompt never reached a model
}
type Answer = Parameters<ProviderSession['answer']>[1]
const SKIP_QUESTION = '__ask_question_skip__'
const answered = (e: unknown) => e instanceof RpcError && e.code !== undefined // an error answer, not a timeout or exit

export type AcpConfigOptionEntry = { value: string; name?: string; description?: string }
export type AcpConfigOption = {
  id: string
  category?: string
  type?: string
  currentValue?: string
  options?: readonly (AcpConfigOptionEntry | { readonly options: readonly AcpConfigOptionEntry[] })[]
}
export type AcpSessionSetup = {
  configOptions?: readonly unknown[] | null
  models?: { currentModelId?: unknown; availableModels?: readonly unknown[] } | null
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const isSelectConfigOption = (o: unknown): o is AcpConfigOption =>
  isRec(o) && typeof o.id === 'string' && (o.type === 'select' || Array.isArray(o.options))

function acpModelConfig(configOptions: readonly unknown[] | null | undefined): AcpConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined
  return configOptions.find((o): o is AcpConfigOption => isSelectConfigOption(o) && (o.id === 'model' || o.category === 'model'))
}

/** Finds the session's thinking/effort select config option (category `thought_level`, or common effort ids). */
export function acpThinkingConfig(configOptions: readonly unknown[] | null | undefined): AcpConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined
  const byCategory = configOptions.find((o): o is AcpConfigOption => isSelectConfigOption(o) && o.category === 'thought_level')
  if (byCategory) return byCategory
  return configOptions.find((o): o is AcpConfigOption =>
    isSelectConfigOption(o) && (o.id === 'thought_level' || o.id === 'reasoning_effort' || o.id === 'effort'))
}

/** Flattens a select config option's entries (direct options or grouped option lists). */
export function acpOptionEntries(opt: AcpConfigOption | undefined): AcpConfigOptionEntry[] {
  if (!opt || !Array.isArray(opt.options)) return []
  const out: AcpConfigOptionEntry[] = []
  for (const item of opt.options) {
    if (!isRec(item)) continue
    if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (isRec(sub) && typeof sub.value === 'string' && sub.value.trim()) {
          out.push({
            value: sub.value.trim(),
            ...(typeof sub.name === 'string' ? { name: sub.name } : {}),
            ...(typeof sub.description === 'string' ? { description: sub.description } : {}),
          })
        }
      }
    } else if (typeof item.value === 'string' && item.value.trim()) {
      out.push({
        value: item.value.trim(),
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
      })
    }
  }
  return out
}

const LEGACY_SUFFIX_RE = /^(.*)-(low|medium|high)$/
const LEGACY_ORDER = ['low', 'medium', 'high'] as const

/** Resolves a legacy model id with `-low`/`-medium`/`-high` suffix when the session has no thinking config option. */
export function resolveLegacyEffortModel(modelIds: readonly string[], model: string | undefined, effort: string | undefined): string | undefined {
  if (!model || !effort) return undefined
  const m = LEGACY_SUFFIX_RE.exec(model)
  const base = m ? m[1]! : model
  const candidate = `${base}-${effort}`
  return modelIds.includes(candidate) ? candidate : undefined
}

function effortsFromConfig(opt: AcpConfigOption | null | undefined, observed: boolean): { efforts: string[]; defaultEffort?: string } {
  if (!opt) return { efforts: [] }
  const seen = new Set<string>()
  const efforts: string[] = []
  for (const entry of acpOptionEntries(opt)) {
    if (!seen.has(entry.value)) {
      seen.add(entry.value)
      efforts.push(entry.value)
    }
  }
  if (!efforts.length) return { efforts: [] }
  const def = observed && typeof opt.currentValue === 'string' && efforts.includes(opt.currentValue) ? opt.currentValue : undefined
  return { efforts, ...(def ? { defaultEffort: def } : {}) }
}

/** Builds per-model views (including per-model effort levels) from an ACP session's `configOptions` / `models`. */
export function acpModelsFromSession(
  setup: AcpSessionSetup | null | undefined,
  thinkingLevels: ReadonlyMap<string, AcpConfigOption | null> = new Map(),
): ProviderModelView[] {
  if (!setup) return []
  const modelOpt = acpModelConfig(setup.configOptions)
  const currentValue = typeof modelOpt?.currentValue === 'string'
    ? modelOpt.currentValue
    : typeof setup.models?.currentModelId === 'string'
      ? setup.models.currentModelId
      : undefined
  const rawEntries: AcpConfigOptionEntry[] = modelOpt
    ? acpOptionEntries(modelOpt)
    : Array.isArray(setup.models?.availableModels)
      ? setup.models.availableModels.flatMap((m): AcpConfigOptionEntry[] => {
          if (!isRec(m)) return []
          const id = typeof m.modelId === 'string' ? m.modelId : typeof m.id === 'string' ? m.id : ''
          if (!id.trim()) return []
          return [{
            value: id.trim(),
            ...(typeof m.name === 'string' ? { name: m.name } : {}),
            ...(typeof m.description === 'string' ? { description: m.description } : {}),
          }]
        })
      : []

  const currentThinking = acpThinkingConfig(setup.configOptions)
  // Legacy runtimes (e.g. 1.3) encode thinking levels in the model ID (`<family>-low`/`-medium`/`-high`).
  const legacyFamilies = new Map<string, Set<string>>()
  if (!currentThinking) {
    for (const entry of rawEntries) {
      const m = LEGACY_SUFFIX_RE.exec(entry.value)
      if (!m) continue
      let set = legacyFamilies.get(m[1]!)
      if (!set) legacyFamilies.set(m[1]!, (set = new Set()))
      set.add(m[2]!)
    }
  }

  const seen = new Set<string>()
  const names = new Set<string>()
  const out: ProviderModelView[] = []
  for (const entry of rawEntries) {
    if (!entry.value || seen.has(entry.value)) continue
    seen.add(entry.value)
    const baseName = entry.name?.trim() || entry.value
    const name = names.has(baseName) ? `${baseName} (${entry.value})` : baseName
    names.add(baseName)
    const description = entry.description?.trim() || undefined

    let effortInfo: { efforts: string[]; defaultEffort?: string }
    const observed = entry.value === currentValue ? (currentThinking ?? null) : thinkingLevels.get(entry.value)
    if (observed !== undefined) {
      effortInfo = effortsFromConfig(observed, true)
    } else if (currentThinking) {
      effortInfo = effortsFromConfig(currentThinking, false)
    } else {
      effortInfo = { efforts: [] }
    }

    if (!effortInfo.efforts.length && legacyFamilies.size > 0) {
      const lm = LEGACY_SUFFIX_RE.exec(entry.value)
      const family = lm ? lm[1]! : entry.value
      const levels = legacyFamilies.get(family)
      if (levels && levels.size > 0) {
        const ordered = LEGACY_ORDER.filter((l) => levels.has(l))
        effortInfo = { efforts: ordered, ...(lm ? { defaultEffort: lm[2]! } : {}) }
      }
    }

    out.push({
      id: entry.value,
      name,
      ...(description ? { description } : {}),
      efforts: effortInfo.efforts,
      ...(effortInfo.defaultEffort ? { defaultEffort: effortInfo.defaultEffort } : {}),
    })
  }
  return out
}

export function acp(spec: AcpSpec): ProviderAdapter {
  return {
    id: spec.id,
    caps: spec.caps,
    async open(o, emit) {
      const out = (e: ProviderEvent) => emit(redact(e, o.secrets))
      let sessionId = ''
      let active: { turnId: string; cancelled?: boolean; next?: string /* the person's words ACP's answer had no room for: the turn's next prompt */
        failed?: string /* its own failure notice */; ctx?: { used: number; size?: number }
        sep?: boolean; wrote?: boolean } | null = null
      let configOptions: unknown[] = []
      let sessionModels: AcpSessionSetup['models']
      const thinkingLevels = new Map<string, AcpConfigOption | null>()
      let currentModelId: string | undefined
      let appliedEffort: string | undefined
      let refusedModel: { model: string; using: string } | undefined
      const tools = new Map<string, { name: string; kind: ToolKind }>()
      const waiting = new Map<string, (d: Answer) => void>()
      const asked = new Map<string, string>() // permission rpc id -> toolCallId
      const denied = new Set<string>()
      const end = (outcome: 'completed' | 'interrupted' | 'failed', f?: Failure, notice?: Notice) => {
        if (!active) return
        active = null
        out({ t: 'end', outcome, ...(f ? { failure: f } : {}), ...(notice ? { notice } : {}) })
      }
      let opened = false
      let latestModels: ProviderModelView[] = []
      const syncSessionConfig = (raw: unknown) => {
        if (!isRec(raw)) return
        if (Array.isArray(raw.configOptions)) configOptions = raw.configOptions
        if (isRec(raw.models)) sessionModels = raw.models as AcpSessionSetup['models']
        const modelOpt = acpModelConfig(configOptions)
        const cur = typeof modelOpt?.currentValue === 'string'
          ? modelOpt.currentValue
          : typeof sessionModels?.currentModelId === 'string'
            ? sessionModels.currentModelId
            : undefined
        if (cur) {
          currentModelId = cur
          if (Array.isArray(raw.configOptions)) thinkingLevels.set(cur, acpThinkingConfig(configOptions) ?? null)
        }
        const thinking = acpThinkingConfig(configOptions)
        if (typeof thinking?.currentValue === 'string') appliedEffort = thinking.currentValue
        const views = acpModelsFromSession({ configOptions, models: sessionModels }, thinkingLevels)
        if (views.length) {
          latestModels = views
          if (opened) out({ t: 'models', models: views })
        }
      }

      const notify = (method: string, p: any) => {
        // config_option_update can arrive outside a turn (e.g. right after session/set_model).
        if (method === 'session/update' && p?.sessionId === sessionId && p?.update?.sessionUpdate === 'config_option_update') {
          if (Array.isArray(p.update.configOptions)) syncSessionConfig({ configOptions: p.update.configOptions })
          if (!active) return
        }
        // session/load replays history as updates: nothing counts outside our own prompt.
        if (method !== 'session/update' || !active || p.sessionId !== sessionId) return
        const u = p.update ?? {}
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
          const delta = String(u.content.text)
          if (!spec.failLine?.test(delta)) {
            if (active.sep && delta) out({ t: 'text', delta: '\n\n' })
            if (delta) (active.sep = false), (active.wrote = true)
            return out({ t: 'text', delta })
          }
          active.failed = delta.trim()
          return out({ t: 'signal' })
        }
        if (u.sessionUpdate === 'agent_thought_chunk') {
          if (active.wrote) active.sep = true
          return out({ t: 'signal' })
        }
        if (u.sessionUpdate === 'usage_update' && u.used > 0) active.ctx = { used: u.used, ...(u.size > 0 && { size: u.size }) }
        // Antigravity's task list comes as a tool call.
        const plan = /^(run(ning)? )?update_(steps|plan)$/i.test(String(tools.get(u.toolCallId)?.name ?? u.title))
        if (plan && Array.isArray(u.rawInput?.steps)) out({ t: 'todos', items: todoViews(u.rawInput.steps) })
        const helper = tools.get(u.toolCallId)?.kind === 'subagent' || HELPER.test(String(u.title))
        const extra = { ...(u.title ? { summary: String(u.title) } : {}), ...(u.rawInput != null ? { input: helper ? helperInput(u.rawInput) : u.rawInput } : {}) }
        if (u.sessionUpdate === 'tool_call') {
          active.sep = false
          // Antigravity runs a connector's tool (ours too) as a command: named as every other AI names it.
          const { ServerName: server, ToolName: tool } = (u.rawInput ?? {}) as { ServerName?: unknown; ToolName?: unknown }
          const t: { name: string; kind: ToolKind } = typeof server === 'string' && typeof tool === 'string' && server && tool ? { name: `mcp__${server}__${tool}`.slice(0, 200), kind: 'mcp' }
            : HELPER.test(String(u.title)) ? { name: 'subAgent', kind: 'subagent' }
            : { name: plan ? 'update_plan' : String(u.title ?? u.kind ?? 'tool'), kind: KINDS[u.kind] ?? 'other' }
          tools.set(u.toolCallId, t)
          return out({ t: 'tool', phase: 'start', id: String(u.toolCallId), ...t, ...extra })
        }
        if (u.sessionUpdate === 'tool_call_update' && (u.status === 'completed' || u.status === 'failed')) {
          const t = tools.get(u.toolCallId) ?? { name: String(u.title ?? 'tool'), kind: KINDS[u.kind] ?? 'other' }
          const output = outTail(acpOutput(u))
          return out({ t: 'tool', phase: 'end', id: String(u.toolCallId), ...t, ...extra, ok: u.status === 'completed',
            ...(output && { output }), ...(denied.delete(String(u.toolCallId)) && { denied: true as const }) })
        }
        if (u.sessionUpdate === 'tool_call_update' && tools.has(u.toolCallId) && u.rawInput != null) // input known later: an update
          return out({ t: 'tool', phase: 'start', id: String(u.toolCallId), ...tools.get(u.toolCallId)!, ...extra })
        out({ t: 'signal' }) // thoughts, plans, tool progress, mode/command updates
      }

      const request = (method: string, p: any, id: Id): Promise<unknown> | undefined => {
        if (method !== 'session/request_permission') return undefined // fs/*, terminal/*, anything else: -32601
        const opts: { optionId: string; name: string; kind: string }[] = p.options ?? []
        return new Promise((ok) => {
          const select = (x?: { optionId: string }) => ok({ outcome: x ? { outcome: 'selected', optionId: x.optionId } : { outcome: 'cancelled' } })
          const reply = ({ allow, cancelled }: Answer) => select(cancelled ? undefined // a stop or a steer: ACP's own 'cancelled' outcome, never a refusal
            : opts.find((x) => x.kind === (allow ? 'allow_once' : 'reject_once')) ?? opts.find((x) => x.kind?.startsWith(allow ? 'allow' : 'reject')))
          if (!active) return reply({ allow: false })
          // A question of the agent's (every choice is an allow_once): the person's to answer, whatever the level.
          const skip = opts.find((x) => x.optionId === SKIP_QUESTION)
          if (skip || String(p.toolCall?.toolCallId).startsWith('interaction_')) {
            const real = opts.filter((x) => x !== skip)
            const qs = questionViews([{ question: p.toolCall?.title, options: real.map((x) => ({ label: x.name })) }])
            waiting.set(String(id), (d) => {
              const a = d.answers?.[0], text = a?.text?.trim()
              if (d.cancelled || !d.allow) return select(d.cancelled ? undefined : skip)
              if (text && active) active.next = `The user answered your question "${qs[0]!.text}":\n${text}`
              select(real[qs[0]!.options.findIndex((x) => x.label === a?.choices[0])])
            })
            return out({ t: 'request', id: String(id), kind: 'question', summary: clip(qs[0]!.text, 400), questions: qs, detail: { tool: 'question', input: p.toolCall?.rawInput ?? {} } })
          }
          if (spec.levelByAdapter && (o.level === 'full' || (o.level === 'edits' && editsCover(p.toolCall, o.cwd))))
            return reply({ allow: true })
          waiting.set(String(id), reply)
          const toolId = p.toolCall?.toolCallId ? String(p.toolCall.toolCallId) : undefined
          if (toolId) asked.set(String(id), toolId)
          // The title is the agent's own label: the card shows the call's raw input (the exact command or paths) when it comes.
          const shown = p.toolCall?.rawInput != null ? { tool: String(p.toolCall.kind ?? p.toolCall.title ?? 'tool'), input: p.toolCall.rawInput } : {}
          out({ t: 'request', id: String(id), kind: 'approval', summary: String(p.toolCall?.title ?? method), options: opts.map((x) => x.name),
            detail: { ...p, ...shown }, ...(toolId ? { toolId } : {}) })
        })
      }

      const peer = stdioPeer(spec.env ? { ...o, env: { ...(o.env ?? cleanEnv()), ...spec.env } } : o, [...spec.args(o), ...(o.guest && spec.guest ? spec.guest((o.mcp ?? []).map((m) => m.name)) : [])], { notify, request }, out)
      const rpc = peer.rpc
      const setModel = async (id: string): Promise<boolean> => {
        try {
          const res = await rpc.request('session/set_model', { sessionId, modelId: id })
          currentModelId = id
          if (res) syncSessionConfig(res)
          return true
        } catch (e) {
          if (answered(e) && currentModelId && currentModelId !== id) refusedModel = { model: id, using: currentModelId }
          return false
        }
      }
      const applyEffort = async (effort: string | undefined, modelHint?: string) => {
        if (!effort) return
        const thinking = acpThinkingConfig(configOptions)
        if (thinking) {
          if (thinking.currentValue === effort || appliedEffort === effort) return
          const entries = acpOptionEntries(thinking)
          if (entries.length > 0 && !entries.some((e) => e.value === effort)) return
          const res = await rpc.request('session/set_config_option', { sessionId, configId: thinking.id, value: effort }).catch(() => null)
          if (res !== null) {
            appliedEffort = effort
            syncSessionConfig(res)
          }
          return
        }
        const knownIds = acpModelsFromSession({ configOptions, models: sessionModels }, thinkingLevels).map((m) => m.id)
        const legacyId = resolveLegacyEffortModel(knownIds, modelHint ?? currentModelId, effort)
        if (legacyId && legacyId !== currentModelId) {
          if (await setModel(legacyId)) appliedEffort = effort
        }
      }
      try {
        const init = await rpc.request('initialize', ACP_INIT)
        const offered: string[] = (init?.authMethods ?? []).map((m: any) => String(m?.id))
        const method = spec.auth?.find((m) => offered.includes(m))
        if (method) await rpc.request('authenticate', { methodId: method }).catch((e) => {
          throw answered(e) ? failure('auth', (e as Error).message) : e
        })
        const base = { cwd: o.cwd, mcpServers: acpMcpServers(o.mcp, init?.agentCapabilities?.mcpCapabilities?.http === true) }
        if (o.started && o.nativeId) {
          if (!init?.agentCapabilities?.loadSession) throw failure('session_lost', 'agent cannot load sessions')
          const r = await rpc.request('session/load', { sessionId: o.nativeId, ...base }).catch((e) => {
            throw answered(e) ? (rpcFailure(e).class === 'auth' ? rpcFailure(e) : failure('session_lost', (e as Error).message)) : e
          })
          sessionId = o.nativeId
          syncSessionConfig(r)
          // Some agents fall back to their last model after a load: set ours again when models are announced.
          if (o.model && (r?.models || r?.configOptions)) {
            const knownIds = acpModelsFromSession({ configOptions, models: sessionModels }, thinkingLevels).map((m) => m.id)
            const targetModel = (!acpThinkingConfig(configOptions) && resolveLegacyEffortModel(knownIds, o.model, o.effort)) || o.model
            if (await setModel(targetModel) && targetModel !== o.model) appliedEffort = o.effort
          }
        } else {
          const r = await rpc.request('session/new', base).catch((e) => {
            throw answered(e) ? rpcFailure(e) : e
          })
          sessionId = String(r.sessionId)
          syncSessionConfig(r)
        }
        if (spec.modelByRpc && o.model && !o.started) {
          const knownIds = acpModelsFromSession({ configOptions, models: sessionModels }, thinkingLevels).map((m) => m.id)
          const targetModel = (!acpThinkingConfig(configOptions) && resolveLegacyEffortModel(knownIds, o.model, o.effort)) || o.model
          if (await setModel(targetModel) && targetModel !== o.model) appliedEffort = o.effort
        }
        await applyEffort(o.effort, o.model)
      } catch (e) {
        await peer.close() // gone before we report: no orphan, no locked cwd
        throw startFailure(e, peer.tail())
      }
      peer.live()
      opened = true
      // ACP has no system prompt: a new session gets it on top of its first request. A slash command must stay first, so it waits.
      let intro = o.started && !o.introPending ? '' : o.systemPrompt
      out({ t: 'session', id: sessionId })
      if (latestModels.length) out({ t: 'models', models: latestModels })

      return {
        pid: peer.p.pid,
        spawned: { model: o.model, level: o.level, effort: o.effort, ...(o.untrusted && { untrusted: true as const }) },
        async send(i) {
          if (i.effort && i.effort !== appliedEffort) await applyEffort(i.effort, i.model ?? o.model)
          const me: NonNullable<typeof active> = (active = { turnId: i.turnId })
          const withIntro = intro && !i.text.trimStart().startsWith('/')
          const text = withIntro ? `${intro}\n\n---\n\n${i.text}` : i.text
          if (withIntro) intro = ''
          const prompt = (text: string): void => void rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, NO_END).then((res: any) => {
            if (active !== me) return
            const s = res?.stopReason
            const usage = spentBy(res?.usage, me.ctx)
            if (usage) out({ t: 'usage', usage })
            if (me.failed && !me.cancelled) return end('failed', saidFailure(me.failed, Number(/\b(?:error|code) (\d{3})\b/i.exec(me.failed)?.[1]) || undefined))
            // ACP's answer to a request has no room for the person's words: they are the next prompt of the same turn.
            if (me.next && !me.cancelled) {
              const next = me.next
              me.next = undefined
              out({ t: 'text', delta: '\n\n' })
              return prompt(next)
            }
            // Some agents answer end_turn to a cancel (seen in a real recording): after our cancel it is an interrupt.
            if (s === 'cancelled' || me.cancelled) end('interrupted')
            else if (s === 'refusal') end('failed', failure('refused', 'refusal'))
            else {
              const refusedNotice = refusedModel ? ({ code: 'model_refused', params: refusedModel } as const) : undefined
              refusedModel = undefined
              const notice: Notice | undefined = s === 'max_tokens' ? { code: 'max_tokens' }
                : s === 'max_turn_requests' ? { code: 'max_steps' }
                : refusedNotice
              end('completed', undefined, notice)
            }
          }, (e) => active === me && answered(e) && end('failed', rpcFailure(e)))
          prompt(text)
          out({ t: 'ack' }) // ACP has no accept answer: the write is the ack
        },
        async interrupt() {
          for (const reply of waiting.values()) reply({ allow: false, cancelled: true }) // pending permissions are answered "cancelled"
          waiting.clear()
          if (active) active.cancelled = true
          rpc.notify('session/cancel', { sessionId }) // the end is the prompt's answer
        },
        async answer(requestId, d) {
          const reply = waiting.get(requestId)
          waiting.delete(requestId)
          const tool = asked.get(requestId)
          asked.delete(requestId)
          if (tool && !d.allow && !d.cancelled) denied.add(tool)
          if (active && !d.allow && !d.cancelled && d.note) active.next = refusedWith(d.note)
          reply?.(d)
        },
        close: () => peer.close(),
      }
    },
  }
}

/** Gemini and Qwen: only the servers named here, and no extension. An empty list would allow every server. */
const ONLY_OURS = (own: string[]): string[] => ['--allowed-mcp-server-names', ...(own.length ? own : ['none']), '--extensions', 'none']
const GEMINI_MODE: Record<Level, string> = { ask: 'default', edits: 'auto_edit', full: 'yolo' }
export const geminiArgs = (o: Pick<OpenOpts, 'model' | 'level' | 'untrusted'>): string[] =>
  // An untrusted folder silently drops auto_edit/yolo back to default: trust it for this session when the level needs it,
  // unless the person was not asked yet about what the folder brings (engine/trust.ts): then it asks before acting and loads none of it.
  ['--acp', ...(o.model ? ['-m', o.model] : []), '--approval-mode', GEMINI_MODE[o.level], ...(o.level === 'ask' || o.untrusted ? [] : ['--skip-trust'])]

// Verified on 04/11 with real recordings (gemini-acp-turn, -load, -cancel, -permission); resume follows loadSession at open.
export const gemini = acp({ id: 'gemini', args: geminiArgs, guest: ONLY_OURS, caps: { verified: true, resume: true, steer: 'restart',
  interruptAck: false, approvals: true, compact: 'handoff', usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: ['model', 'level', 'untrusted'],
  plan: false, questions: false } })

// ACP CLIs launched the way their official docs start them. verified: false until a real recording exists here;
// the UI says "não verificado". Levels: a native flag where one exists (grok, agy full access), else the adapter.
const UNVERIFIED: Caps = { verified: false, resume: true, steer: 'restart', interruptAck: false, approvals: true, compact: 'handoff',
  usage: 'none', effort: true, process: 'per_lane', respawnOn: ['model', 'level'], plan: false, questions: false }
const NO_UPDATE = (k: string): Record<string, string> => ({ [k]: 'true' })
export const cursor = acp({ id: 'cursor', caps: UNVERIFIED, args: () => ['--disable-auto-update', 'acp'], modelByRpc: true, levelByAdapter: true })
export const copilot = acp({ id: 'copilot', caps: UNVERIFIED, args: () => ['--acp'], modelByRpc: true, levelByAdapter: true })
export const grok = acp({ id: 'grok', caps: UNVERIFIED, auth: ['cached_token'], modelByRpc: true,
  args: (o) => ['agent', ...(o.level === 'full' ? ['--always-approve'] : []), 'stdio'], levelByAdapter: true })
export const kiro = acp({ id: 'kiro', caps: UNVERIFIED, args: () => ['acp', '--agent-engine', 'v3', '--auth-method', 'cli'], modelByRpc: true,
  levelByAdapter: true, guest: () => ['--workspace-trust=untrusted'] }) // from 3.12 on
// agy has no middle mode: full access is its own skip-permissions flag, only ever from the person's "Acesso total".
// Verified 25/11 with real recordings on a Google sign-in (antigravity-acp-turn, -load, -cancel, -permission).
export const antigravity = acp({
  id: 'antigravity',
  caps: { ...UNVERIFIED, verified: true, usage: 'per_turn' },
  env: { ...NO_UPDATE('AGY_CLI_DISABLE_AUTO_UPDATE'), AGY_ACP_FORCE_FILE_STORAGE: '1' },
  modelByRpc: true,
  args: (o) => {
    if (o.bin.env?.ANTIGRAVITY_HARNESS_PATH) return process.platform === 'linux' ? ['--uid='] : []
    const geminiHome = o.env?.GEMINI_HOME?.trim()
    return ['acp', ...(geminiHome ? ['--gemini-dir', geminiHome, '--app-data-dir', 'antigravity-acp'] : []), ...(o.level === 'full' ? ['--dangerously-skip-permissions'] : [])]
  },
  levelByAdapter: true,
  failLine: /^\s*⚠ (?:UNAUTHENTICATED \(code 401\)|agent executor error): /,
})
export const qwen = acp({ id: 'qwen', caps: UNVERIFIED, args: () => ['--acp'], modelByRpc: true, levelByAdapter: true,
  guest: ONLY_OURS })
export const goose = acp({ id: 'goose', caps: UNVERIFIED, args: () => ['acp'], modelByRpc: true, levelByAdapter: true })
export const auggie = acp({ id: 'auggie', caps: UNVERIFIED, args: () => ['--acp'], modelByRpc: true, levelByAdapter: true })
export const droid = acp({ id: 'droid', caps: UNVERIFIED, args: () => ['exec', '--output-format', 'acp'], modelByRpc: true, levelByAdapter: true,
  env: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' } })
