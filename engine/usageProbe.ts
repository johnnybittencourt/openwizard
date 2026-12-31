// Background plan-usage probe: asks the Claude, Codex and Antigravity CLIs, and OpenCode Go's own address, for their current
// rate-limit windows without running a model turn or spending tokens.
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { USAGE_PROBE_PROVIDERS, type Bin, type LimitWindow, type LiveSession, type ProviderId, type ProviderModelView } from './model.js'
import { aloneOnClaude, cliRun, opencodeAuthStamp, opencodeGoKey, RELEARN_MS, formatAntigravityTier, formatClaudePlan, formatCodexPlan, antigravitySignedIn, killTree, killTreeSafely, lines, spawnCli, type Login } from './procs.js'
import { acpModelsFromSession, type AcpSessionSetup } from './providers/acp.js'
import { CLAUDE_USAGE_ASK } from './providers/claude.js'
import { CODEX_INIT_PARAMS, codexModelViews, codexRateLimitWindows } from './providers/codex.js'
import { rpc } from './providers/jsonrpc.js'

export const PROBE_INITIAL_DELAY_MS = 1_500
export const PROBE_INTERVAL_MS = 5 * 60_000
export const PROBE_TIMEOUT_MS = 15_000
/** A turn ended: read after this, but one login no more than once every PROBE_GAP_MS. */
export const PROBE_SETTLE_MS = 3_000
export const PROBE_GAP_MS = 60_000
/** The same, when the CLI open for that login answers by itself: about half a second, and no process to start. */
export const PROBE_LIVE_GAP_MS = 20_000
/** The logins of one AI are read one after the other, but a slow one holds the next only this long. */
export const PROBE_LANE_MS = 4_000
/** While a turn runs, for the AIs in BESIDE_TURN and the logins with a CLI open. */
export const PROBE_WORKING_MS = 90_000
/** Safe to ask while a turn runs: `agy usage` only reads, and Google keeps the same refresh token when a login renews; an OpenCode Go key never renews. Claude and
 *  Codex replace theirs, and two processes renewing at once can sign the account out: beside a turn, only the turn's own CLI is
 *  asked (UsageProbeDeps.live), never a second one. */
const BESIDE_TURN: ReadonlySet<ProviderId> = new Set(['antigravity', 'opencode'])

// Never the person's hooks or MCP servers: this runs every five minutes, with nobody asking.
const CLAUDE_PROBE_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config']
const CLAUDE_INIT_ID = 'ow-init'
const CLAUDE_USAGE_ID = 'ow-usage'
const CLAUDE_WINDOW_MINS: Readonly<Record<string, number>> = { five_hour: 300, seven_day: 10_080 }
const CODEX_CLOSE_GRACE_MS = 500

export type ProbeCallOpts = {
  env?: NodeJS.ProcessEnv
  cwd?: string
  timeoutMs?: number
  onSpawn?: (child: ChildProcess) => void
  onExit?: (child: ChildProcess) => void
  /** The CLI's own model list, when its answer carries one. */
  onModels?: (models: ProviderModelView[]) => void
  /** The windows, as soon as they are known: Antigravity's model list may take half a minute more. */
  onWindows?: (windows: LimitWindow[]) => void
  /** Live login/subscription info discovered during the probe. */
  onAccount?: (login: Login) => void
  /** That login answered before: Antigravity's may live in the OS keychain, where no file shows it. */
  answered?: boolean
}

export type UsageAccount = {
  provider: ProviderId
  accountId: string | null
  env?: NodeJS.ProcessEnv
}

export type UsageProbeDeps = {
  /** Base environment (defaults to process.env). */
  env?: NodeJS.ProcessEnv
  /** Resolved CLI binary for a provider (reuses engine's findCli / Windows shim resolution). */
  bin(provider: ProviderId): Bin | undefined
  /** Lists accounts to probe, including each provider's default login (accountId: null). */
  accounts(): UsageAccount[]
  /** True while that login (none given: any of the provider) runs a turn. Outside BESIDE_TURN the probe skips it. */
  isProviderBusy(provider: ProviderId, accountId?: string | null): boolean
  /** Asks the CLI already open for that login, at work or not (ProviderSession.usage); undefined when none is. */
  live?(provider: ProviderId, accountId: string | null): (() => Promise<unknown>) | undefined
  /** True when the account/provider is enabled; disabled accounts are never probed. */
  isAccountEnabled?(provider: ProviderId, accountId: string | null): boolean
  /** True when the provider already has a live model list (extra accounts only populate when empty). */
  hasModels?(provider: ProviderId): boolean
  /** True once the engine starts closing. */
  closing?(): boolean
  /** True while at least one UI window is visible; false pauses periodic probes until visible again. */
  isVisible?(): boolean
  /** When that login's windows were last told, by a probe or by a turn. */
  readAt?(provider: ProviderId, accountId: string | null): number
  /** Antigravity gave nothing and no file shows a login: maybe signed out since, so what it read before stops being a sign of one. */
  onLoginGone?(provider: ProviderId, accountId: string | null): void
  /** Delivers parsed non-empty windows into the engine's limits store. */
  onLimits(provider: ProviderId, windows: LimitWindow[], accountId: string | null): void
  /** Delivers a provider's real model list (default account only). */
  onModels?(provider: ProviderId, models: ProviderModelView[]): void
  /** Delivers live login/plan info (e.g. ChatGPT Plus/Pro, Claude Max, Google AI Pro). */
  onAccount?(provider: ProviderId, accountId: string | null, login: Login): void
  /** Called after each probe attempt settles (whether or not windows were obtained). */
  onProbed?(provider: ProviderId, accountId: string | null, ok: boolean): void
  initialDelayMs?: number
  intervalMs?: number
  timeoutMs?: number
  settleMs?: number
  gapMs?: number
  liveGapMs?: number
  laneMs?: number
  workingMs?: number
}

export type UsageProbe = {
  start(): void
  stop(): Promise<void> // once the probes still running are gone
  onVisible(): void
  /** A turn of that login began or ended (answered: and it did answer): its numbers are read again by themselves. */
  turn(provider: ProviderId, accountId: string | null, working: boolean, answered?: boolean): void
  /** timed: nobody asked for it, so Antigravity's slow model list is asked again only after an hour. */
  probeAccount(account: UsageAccount, timed?: boolean | 'usage'): Promise<LimitWindow[] | null>
  /** The person asks for the numbers only: every login now, no model list. */
  refresh(): Promise<void>
  /** timed: the round that runs by itself, where OpenCode's model list is asked again only after an hour or a new login. */
  probeAll(timed?: boolean): Promise<void>
  isInFlight(provider: ProviderId, accountId: string | null): boolean
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseResetMs(v: unknown): number | null {
  if (typeof v === 'string') {
    const ms = Date.parse(v)
    return ms > 0 ? ms : null // the epoch is how agy says that window has not started
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v < 1e12 ? v * 1000 : v
  }
  return null
}

export function isUsageProbeSupported(provider: ProviderId): boolean {
  return USAGE_PROBE_PROVIDERS.includes(provider)
}

/** Parses `response.response` from Claude's `get_usage` control_response:
 *  `rate_limits_available` + `rate_limits.five_hour` / `rate_limits.seven_day` ({ utilization: 0..100, resets_at: ISO }). */
export function parseClaudeUsagePayload(payload: unknown): LimitWindow[] | null {
  if (!isRecord(payload)) return null
  if (payload.rate_limits_available !== true) return null
  const rateLimits = payload.rate_limits
  if (!isRecord(rateLimits)) return null
  const out: LimitWindow[] = []
  for (const [key, win] of Object.entries(rateLimits)) {
    // five_hour / seven_day, and the ones of their own the plan reports (seven_day_opus, seven_day_sonnet…)
    const m = /^(five_hour|seven_day)(?:_([a-z0-9_]+))?$/.exec(key)
    if (!m || !isRecord(win)) continue
    const util = win.utilization
    if (typeof util !== 'number' || !Number.isFinite(util) || util < 0) continue
    out.push({
      mins: CLAUDE_WINDOW_MINS[m[1]!]!,
      usedPercent: Math.min(100, Math.round(util)), // over 100 with extra usage: full, not unknown
      resetsAt: parseResetMs(win.resets_at ?? win.resetsAt),
      // production shows the plan's model name capitalised ("Weekly · Opus")
      ...(m[2] ? { label: m[2].split('_').map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ') } : {}),
    })
  }
  if (!out.length) return null
  return out.sort((a, b) => a.mins - b.mins || (a.label ?? '').localeCompare(b.label ?? ''))
}

/** Parses `response.response.models` of Claude's `initialize` control_response ({ value, displayName, description }).
 *  The CLI's own "default" entry is skipped: an agent always names a model (Sonnet unless chosen). */
export function parseClaudeModels(payload: unknown): ProviderModelView[] {
  const list = isRecord(payload) ? payload.models : undefined
  if (!Array.isArray(list)) return []
  const out: ProviderModelView[] = []
  for (const m of list) {
    if (!isRecord(m) || typeof m.value !== 'string' || !m.value || m.value === 'default') continue
    const name = typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : m.value
    const description = typeof m.description === 'string' ? m.description.trim() : ''
    out.push({ id: m.value, name, ...(description ? { description } : {}) })
  }
  return out
}

/** Spawns Claude CLI in stream-json mode, sends initialize + get_usage control requests,
 *  waits for the ow-usage control_response (up to timeoutMs), then ends stdin and kills the child. */
export async function probeClaude(bin: Bin, o: ProbeCallOpts = {}): Promise<LimitWindow[] | null> {
  const timeoutMs = o.timeoutMs ?? PROBE_TIMEOUT_MS
  let child: ChildProcess
  try {
    child = spawnCli(bin, CLAUDE_PROBE_ARGS, {
      cwd: o.cwd ?? os.tmpdir(),
      env: o.env ?? process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      claude: true,
    })
  } catch {
    return null
  }
  o.onSpawn?.(child)
  return new Promise<LimitWindow[] | null>((resolve) => {
    let settled = false
    const finish = (result: LimitWindow[] | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin?.end()
      } catch {
        // ignore broken pipe during cleanup
      }
      void killTreeSafely(child).then(() => o.onExit?.(child))
      resolve(result)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    timer.unref()

    child.once('error', () => finish(null))
    child.once('close', () => finish(null))

    if (child.stdout) {
      void lines(child.stdout, (line) => {
        if (settled) return
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          return
        }
        if (!isRecord(parsed) || parsed.type !== 'control_response') return
        const resp = parsed.response
        if (isRecord(resp) && resp.request_id === CLAUDE_INIT_ID && resp.subtype === 'success') {
          const models = parseClaudeModels(resp.response)
          if (models.length) o.onModels?.(models)
          const acct = isRecord(resp.response) && isRecord(resp.response.account) ? resp.response.account : null
          if (acct && o.onAccount) {
            const plan = formatClaudePlan(acct.subscriptionType ?? acct.subscription ?? acct.plan ?? acct.planType, acct.apiKeySource ?? acct.tokenSource)
            if (plan) o.onAccount({ login: 'ok', account: plan })
          }
          return
        }
        if (!isRecord(resp) || resp.request_id !== CLAUDE_USAGE_ID) return
        if (resp.subtype === 'error') {
          finish(null)
          return
        }
        finish(parseClaudeUsagePayload(resp.response))
      }).catch(() => {})
    }

    child.once('spawn', () => {
      const stdin = child.stdin
      if (settled || !stdin?.writable) return
      const initReq = JSON.stringify({
        type: 'control_request',
        request_id: CLAUDE_INIT_ID,
        request: { subtype: 'initialize' },
      })
      const usageReq = JSON.stringify({
        type: 'control_request',
        request_id: CLAUDE_USAGE_ID,
        request: CLAUDE_USAGE_ASK,
      })
      stdin.write(`${initReq}\n${usageReq}\n`, (err) => {
        if (err) finish(null)
      })
    })
  })
}

/** Spawns `codex app-server`, runs JSON-RPC initialize -> initialized -> account/rateLimits/read (params: null),
 *  enforces timeoutMs across the whole exchange, then closes the child. */
export async function probeCodex(bin: Bin, o: ProbeCallOpts = {}): Promise<LimitWindow[] | null> {
  const timeoutMs = o.timeoutMs ?? PROBE_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  let child: ChildProcess
  try {
    child = spawnCli(bin, ['app-server'], {
      cwd: o.cwd ?? os.tmpdir(),
      env: o.env ?? process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  o.onSpawn?.(child)

  let closed = false
  const peer = rpc((line) => {
    if (!closed && child.stdin?.writable) child.stdin.write(line)
  }, {
    notify: () => {},
    request: () => undefined,
  })

  if (child.stdout) void lines(child.stdout, peer.feed).catch(() => {})

  const exited = new Promise<void>((resolve) => {
    let resolved = false
    const onDone = () => {
      if (resolved) return
      resolved = true
      peer.close('process exited')
      resolve()
    }
    child.once('error', onDone)
    child.once('close', onDone)
  })

  const closeChild = async (forceKill: boolean): Promise<void> => {
    if (closed) return
    closed = true
    peer.close('probe finished')
    try {
      child.stdin?.end()
    } catch {
      // ignore broken pipe during cleanup
    }
    if (forceKill) {
      killTree(child)
    } else if (child.exitCode === null && child.signalCode === null) {
      const grace = setTimeout(() => killTree(child), CODEX_CLOSE_GRACE_MS)
      grace.unref()
      await exited
      clearTimeout(grace)
    }
    o.onExit?.(child)
  }

  let timedOut = false
  const hardTimer = setTimeout(() => {
    timedOut = true
    void closeChild(true)
  }, timeoutMs)
  hardTimer.unref()

  try {
    const remainingMs = () => Math.max(1, deadline - Date.now())
    await peer.request<unknown>('initialize', CODEX_INIT_PARAMS, remainingMs())
    if (timedOut || closed) return null
    peer.notify('initialized')
    // First and not after the others: the account takes a second of its own.
    const limits = peer.request<unknown>('account/rateLimits/read', null, remainingMs()).then((raw) => {
      const windows = codexRateLimitWindows(isRecord(raw) ? raw.rateLimits : null)
      if (windows.length && !closed) o.onWindows?.(windows)
      return raw
    })
    limits.catch(() => {})
    if (o.onModels) {
      const list = await peer.request<unknown>('model/list', {}, remainingMs()).catch(() => null)
      const models = isRecord(list) && Array.isArray(list.data) ? codexModelViews(list.data as never) : []
      if (models.length) o.onModels(models)
    }
    let reportedAccount = false
    if (o.onAccount) {
      const acctResp = await peer.request<unknown>('account/read', {}, remainingMs()).catch(() => null)
      if (isRecord(acctResp)) {
        const acct = isRecord(acctResp.account) ? acctResp.account : null
        if (!acct && acctResp.requiresOpenaiAuth === true) {
          o.onAccount({ login: 'no', account: null })
          reportedAccount = true
        } else if (acct) {
          const plan = acct.type === 'apiKey' ? 'API' : (formatCodexPlan(acct.planType) ?? (acct.type === 'chatgpt' ? 'ChatGPT' : null))
          if (plan) {
            o.onAccount({ login: 'ok', account: plan })
            reportedAccount = true
          }
        }
      }
    }
    const raw = await limits
    if (timedOut || closed || !isRecord(raw)) return null
    if (!reportedAccount && o.onAccount && isRecord(raw.rateLimits) && typeof raw.rateLimits.planType === 'string') {
      const plan = formatCodexPlan(raw.rateLimits.planType)
      if (plan) o.onAccount({ login: 'ok', account: plan })
    }
    const windows = codexRateLimitWindows(raw.rateLimits)
    return windows.length ? windows : null
  } catch {
    return null
  } finally {
    clearTimeout(hardTimer)
    await closeChild(timedOut)
  }
}

/** Parses `agy usage --json` (or bucketed Google quota) into LimitWindow[]. */
export function parseAntigravityUsagePayload(payload: unknown): { windows: LimitWindow[]; plan: string | null; models: ProviderModelView[] } {
  if (isRecord(payload) && isRecord(payload.command) && isRecord(payload.command.data)) payload = payload.command.data // how agy prints it
  if (!isRecord(payload)) return { windows: [], plan: null, models: [] }
  const plan = formatAntigravityTier(
    payload.plan ?? payload.tier ?? payload.planName ?? payload.plan_name ?? payload.subscription
    ?? payload.subscriptionTier ?? payload.subscription_tier ?? payload.userTier ?? payload.tierName
    ?? payload.currentTier ?? payload.paidTier,
  )
  const windows: LimitWindow[] = []
  const groupBuckets = Array.isArray(payload.groups)
    ? payload.groups.flatMap((g) => (isRecord(g) && Array.isArray(g.buckets) ? g.buckets.map((b) => (isRecord(b) ? { ...b, group: g.name ?? g.displayName } : b)) : []))
    : []
  const rawList = Array.isArray(payload.windows) ? payload.windows
    : Array.isArray(payload.buckets) ? payload.buckets
    : groupBuckets.length ? groupBuckets
    : Array.isArray(payload.quota) ? payload.quota
    : Array.isArray(payload.quotaBuckets) ? payload.quotaBuckets
    : Array.isArray(payload.modelQuotas) ? payload.modelQuotas
    : Array.isArray(payload.rateLimits) ? payload.rateLimits
    : []
  for (const item of rawList) {
    if (!isRecord(item)) continue
    let usedPercent: number | null = null
    if (typeof item.usedPercent === 'number' && Number.isFinite(item.usedPercent)) {
      usedPercent = Math.round(Math.max(0, Math.min(100, item.usedPercent)))
    } else if (Number.isFinite(item.remainingFraction ?? item.remaining_fraction)) {
      usedPercent = Math.round(Math.max(0, Math.min(100, (1 - Number(item.remainingFraction ?? item.remaining_fraction)) * 100)))
    } else if (typeof item.remainingPercent === 'number' && Number.isFinite(item.remainingPercent)) {
      usedPercent = Math.round(Math.max(0, Math.min(100, 100 - item.remainingPercent)))
    }
    if (usedPercent === null) continue
    const mins = typeof item.mins === 'number' && Number.isFinite(item.mins) && item.mins > 0
      ? Math.round(item.mins)
      : typeof item.windowDurationMins === 'number' && Number.isFinite(item.windowDurationMins) && item.windowDurationMins > 0
        ? Math.round(item.windowDurationMins)
        : item.window === 'weekly' ? 10_080 : 300
    // Each group is metered apart: Gemini is the plan's own, the others go by their name.
    const group = typeof item.group === 'string' ? item.group.replace(/\s+models$/i, '').replace(/ and /i, ' + ').trim() : ''
    const label = group ? (/^gemini$/i.test(group) ? undefined : group)
      : typeof item.label === 'string' && item.label.trim() ? item.label.trim()
      : typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim()
      : typeof item.modelId === 'string' && item.modelId.trim() ? item.modelId.trim()
      : typeof item.name === 'string' && item.name.trim() ? item.name.trim()
      : undefined
    windows.push({
      mins,
      usedPercent,
      resetsAt: parseResetMs(item.resetsAt ?? item.resetTime ?? item.resets_at ?? item.reset_time),
      ...(label ? { label } : {}),
    })
  }
  const models: ProviderModelView[] = []
  if (Array.isArray(payload.models)) {
    for (const m of payload.models) {
      if (typeof m === 'string' && m.trim()) {
        models.push({ id: m.trim(), name: m.trim() })
      } else if (isRecord(m) && typeof (m.id ?? m.modelId ?? m.value) === 'string') {
        const id = String(m.id ?? m.modelId ?? m.value).trim()
        if (!id) continue
        const name = typeof (m.name ?? m.displayName) === 'string' && String(m.name ?? m.displayName).trim()
          ? String(m.name ?? m.displayName).trim()
          : id
        const description = typeof m.description === 'string' && m.description.trim() ? m.description.trim() : undefined
        models.push({ id, name, ...(description ? { description } : {}) })
      }
    }
  }
  return { windows, plan, models }
}

/** Parses relative reset durations like "2h 15m", "4d 12h", "45m" into an epoch ms timestamp. */
function parseRelativeResetMs(text: string, now: number): number | null {
  const iso = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/.exec(text)
  if (iso?.[1]) {
    const ms = Date.parse(iso[1])
    if (Number.isFinite(ms)) return ms
  }
  const rel = /(?:resets?\s+in|in)\s+((?:\d+\s*[dhm]\s*)+)/i.exec(text)
  if (!rel?.[1]) return null
  let totalMs = 0
  let matched = false
  for (const m of rel[1].matchAll(/(\d+)\s*([dhm])/gi)) {
    const n = Number(m[1])
    const unit = m[2]!.toLowerCase()
    if (!Number.isFinite(n)) continue
    matched = true
    if (unit === 'd') totalMs += n * 86_400_000
    else if (unit === 'h') totalMs += n * 3_600_000
    else if (unit === 'm') totalMs += n * 60_000
  }
  return matched ? now + totalMs : null
}

/** Parses plain-text `agy usage` output ("Five Hour Limit Remaining: 73%", "Weekly Limit Remaining: 95%"). */
export function parseAntigravityUsageText(text: string, now = Date.now()): { windows: LimitWindow[]; plan: string | null } {
  const clean = text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
  let plan: string | null = null
  const byMins = new Map<number, LimitWindow>()
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (!plan) {
      const planMatch = /^(?:plan|tier|subscription)\s*[:=-]\s*(.+)$/i.exec(line)
      if (planMatch?.[1]) plan = formatAntigravityTier(planMatch[1].trim())
    }
    const isFiveHour = /(?:five[\s-]*hour|5[\s-]*h(?:our)?|session)\b/i.test(line)
    const isWeekly = /(?:weekly|7[\s-]*d(?:ay)?|week)\b/i.test(line)
    if (!isFiveHour && !isWeekly) continue
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(line)
    if (!pctMatch?.[1]) continue
    const pct = Number(pctMatch[1])
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue
    const isRemaining = /remaining|left/i.test(line)
    const usedPercent = Math.round(Math.max(0, Math.min(100, isRemaining ? 100 - pct : pct)))
    const mins = isWeekly && !isFiveHour ? 10_080 : 300
    if (!byMins.has(mins)) {
      byMins.set(mins, { mins, usedPercent, resetsAt: parseRelativeResetMs(line, now) })
    }
  }
  const windows = [...byMins.values()].sort((a, b) => a.mins - b.mins)
  return { windows, plan }
}

/** Probes Antigravity via `agy usage --json` / `agy usage` (fast CLI path) and optionally ACP `initialize` + `session/new` for live models. */
export async function probeAntigravity(bin: Bin, o: ProbeCallOpts = {}): Promise<LimitWindow[] | null> {
  const timeoutMs = o.timeoutMs ?? PROBE_TIMEOUT_MS
  const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env), AGY_ACP_FORCE_FILE_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
  if (!o.answered && !antigravitySignedIn(env)) return null // spawning agy unsigned opens its onboarding page
  const res = await cliRun(bin, ['usage', '--json'], Math.min(timeoutMs, 10_000), env)
  let windows: LimitWindow[] = []
  let gotModels = false
  let gotAccount = false
  if (res.code === 0 && res.out.trim()) {
    try {
      const parsed = parseAntigravityUsagePayload(JSON.parse(res.out.trim()))
      windows = parsed.windows
      if (parsed.plan && o.onAccount) {
        o.onAccount({ login: 'ok', account: parsed.plan })
        gotAccount = true
      }
      if (parsed.models.length && o.onModels) {
        o.onModels(parsed.models)
        gotModels = true
      }
    } catch {
      const parsedText = parseAntigravityUsageText(res.out)
      windows = parsedText.windows
      if (parsedText.plan && o.onAccount) {
        o.onAccount({ login: 'ok', account: parsedText.plan })
        gotAccount = true
      }
    }
  }
  if (windows.length === 0) {
    const plain = await cliRun(bin, ['usage'], Math.min(timeoutMs, 10_000), env)
    if (plain.code === 0 && plain.out.trim()) {
      const parsedText = parseAntigravityUsageText(plain.out)
      windows = parsedText.windows
      if (!gotAccount && parsedText.plan && o.onAccount) {
        o.onAccount({ login: 'ok', account: parsedText.plan })
        gotAccount = true
      }
    }
  }
  if (windows.length === 0) {
    const oauth = await probeAntigravityOAuthQuota(env, timeoutMs)
    windows = oauth.windows
    if (!gotAccount && oauth.plan && o.onAccount) o.onAccount({ login: 'ok', account: oauth.plan })
  }
  if (windows.length) o.onWindows?.(windows)
  if (o.onModels && !gotModels) {
    const models = await probeAntigravityAcpModels(bin, { ...o, answered: windows.length > 0, timeoutMs: Math.max(timeoutMs, 30_000) }) // signed out, it would ask to sign in
    if (models.length) o.onModels(models)
  }
  // agy only reports usage for a signed-in Google account.
  if (windows.length && !gotAccount) o.onAccount?.({ login: 'ok', account: 'Google' })
  return windows.length ? windows : null
}

async function probeAntigravityOAuthQuota(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ windows: LimitWindow[]; plan: string | null }> {
  const geminiHome = env.GEMINI_HOME?.trim() || path.join(os.homedir(), '.gemini')
  const tokenPath = path.join(geminiHome, 'antigravity-acp', 'acp_token.json')
  try {
    const raw = JSON.parse(await fs.readFile(tokenPath, 'utf8')) as Record<string, unknown>
    const clientId = typeof raw.client_id === 'string' ? raw.client_id.trim() : ''
    const clientSecret = typeof raw.client_secret === 'string' ? raw.client_secret.trim() : ''
    const refreshToken = typeof raw.refresh_token === 'string' ? raw.refresh_token.trim() : ''
    if (!clientId || !clientSecret || !refreshToken) return { windows: [], plan: null }
    const signal = AbortSignal.timeout(Math.min(timeoutMs, 8_000))
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
      redirect: 'manual',
      signal,
    })
    if (!tokenRes.ok) return { windows: [], plan: null }
    const tokenBody = (await tokenRes.json()) as Record<string, unknown>
    const accessToken = typeof tokenBody.access_token === 'string' ? tokenBody.access_token.trim() : ''
    if (!accessToken) return { windows: [], plan: null }
    const projectId = typeof raw.project_id === 'string' && raw.project_id.trim() ? raw.project_id.trim() : undefined
    const ua = `antigravity/hub/2.24.0 (aidev_client; os_type=${process.platform}; arch=${process.arch}; cl=963137146)`
    for (const host of ['https://daily-cloudcode-pa.googleapis.com', 'https://cloudcode-pa.googleapis.com']) {
      try {
        const res = await fetch(`${host}/v1internal:retrieveUserQuotaSummary`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
            'user-agent': ua,
          },
          body: JSON.stringify(projectId ? { project: projectId } : {}),
          redirect: 'manual',
          signal,
        })
        if (!res.ok) continue
        const parsed = parseAntigravityUsagePayload(await res.json())
        if (parsed.windows.length || parsed.plan) return { windows: parsed.windows, plan: parsed.plan }
      } catch {}
    }
  } catch {}
  return { windows: [], plan: null }
}

async function probeAntigravityAcpModels(bin: Bin, o: ProbeCallOpts): Promise<ProviderModelView[]> {
  const timeoutMs = o.timeoutMs ?? 8_000
  const deadline = Date.now() + timeoutMs
  const baseEnv = o.env ?? process.env
  if (!o.answered && !antigravitySignedIn(baseEnv)) return []
  const geminiHome = baseEnv.GEMINI_HOME?.trim()
  const acpArgs = bin.env?.ANTIGRAVITY_HARNESS_PATH
    ? (geminiHome ? [`--uid=${geminiHome}`] : [])
    : ['acp', ...(geminiHome ? ['--gemini-dir', geminiHome, '--app-data-dir', 'antigravity-acp'] : [])]
  let child: ChildProcess
  try {
    child = spawnCli(bin, acpArgs, {
      cwd: o.cwd ?? os.tmpdir(),
      env: { ...baseEnv, AGY_ACP_FORCE_FILE_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
  } catch {
    return []
  }
  o.onSpawn?.(child)
  let closed = false
  const peer = rpc((line) => {
    if (!closed && child.stdin?.writable) child.stdin.write(line)
  }, { notify: () => {}, request: () => undefined })
  if (child.stdout) void lines(child.stdout, peer.feed).catch(() => {})
  const closeChild = () => {
    if (closed) return
    closed = true
    peer.close('probe finished')
    try { child.stdin?.end() } catch {}
    killTree(child)
    o.onExit?.(child)
  }
  child.once('close', closeChild) // it died: no waiting for answers that never come
  const timer = setTimeout(closeChild, timeoutMs)
  timer.unref()
  try {
    const rem = () => Math.max(1, deadline - Date.now())
    const init = await peer.request<unknown>('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'zed', version: '0.0.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, rem())
    if (closed) return []
    if (isRecord(init) && Array.isArray(init.authMethods) && init.authMethods.length > 0) {
      const methods = init.authMethods.filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.id === 'string')
      const chosen = methods.find((m) => /oauth|google|antigravity/i.test(String(m.id))) ?? methods[0]
      if (chosen) {
        await peer.request<unknown>('authenticate', { methodId: chosen.id }, rem()).catch(() => undefined)
        if (closed) return []
      }
    }
    const sess = await peer.request<unknown>('session/new', { cwd: o.cwd ?? os.tmpdir(), mcpServers: [] }, rem())
    if (closed || !isRecord(sess)) return []
    return acpModelsFromSession(sess as AcpSessionSetup)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
    closeChild()
  }
}

const OPENCODE_GO_WINDOWS = { rolling: 300, weekly: 10_080, monthly: 43_200 }
export function parseOpencodeGoUsage(raw: unknown): LimitWindow[] | null {
  const usage = isRecord(raw) && isRecord(raw.usage) ? raw.usage : {}
  const windows = Object.entries(OPENCODE_GO_WINDOWS).flatMap(([name, mins]): LimitWindow[] => {
    const w = usage[name]
    return isRecord(w) && typeof w.percent === 'number' && w.percent >= 0
      ? [{ mins, usedPercent: Math.min(100, Math.round(w.percent)), resetsAt: parseResetMs(w.resetsAt) }] : []
  })
  return windows.length ? windows : null
}
/** OpenCode Go is the only OpenCode plan with a limit to read: asked where the CLI itself asks, with the key it saved. No such key, no request. */
export async function probeOpencodeGo(o: Pick<ProbeCallOpts, 'env' | 'timeoutMs'> = {}): Promise<LimitWindow[] | null> {
  const key = opencodeGoKey(o.env ?? process.env)
  if (!key) return null
  try {
    const r = await fetch('https://opencode.ai/zen/go/v1/usage', { headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? PROBE_TIMEOUT_MS) })
    return r.ok ? parseOpencodeGoUsage(await r.json()) : null
  } catch {
    return null
  }
}

/** `opencode models` prints one `provider/model` per line (the same ids the adapter takes as a model). */
export async function probeOpencodeModels(bin: Bin, o: ProbeCallOpts = {}): Promise<ProviderModelView[] | null> {
  let child: ChildProcess
  try {
    child = spawnCli(bin, ['models'], { cwd: o.cwd ?? os.tmpdir(), env: o.env ?? process.env, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
  o.onSpawn?.(child)
  const out: ProviderModelView[] = []
  const timer = setTimeout(() => killTree(child), o.timeoutMs ?? PROBE_TIMEOUT_MS)
  timer.unref()
  child.once('error', () => {})
  if (child.stdout) await lines(child.stdout, (line) => {
    const id = line.trim()
    if (/^[\w.-]+\/\S+$/.test(id)) out.push({ id, name: id.slice(id.indexOf('/') + 1) })
  }).catch(() => {})
  clearTimeout(timer)
  killTree(child)
  o.onExit?.(child)
  return out.length ? out : null
}

/** What ProviderSession.usage answered, as windows. */
function liveWindowsOf(provider: ProviderId, raw: unknown): LimitWindow[] | null {
  const windows = provider === 'claude' ? parseClaudeUsagePayload(raw) : codexRateLimitWindows(isRecord(raw) ? raw.rateLimits : null)
  return windows?.length ? windows : null
}

const accountKey = (provider: ProviderId, accountId: string | null): string =>
  `${provider}:${accountId ?? 'default'}`

/** Which of the CLIs open for a login to ask: the one at work, an idle one only when none is, and none while one opens. Two of
 *  them renewing the same login at once can sign the account out. */
export function liveUsage(open: Iterable<Pick<LiveSession, 'provider' | 'account' | 'state' | 'stale' | 'session'>>, provider: ProviderId, accountId: string | null) {
  const mine = [...open].filter((l) => l.provider === provider && (l.account ?? null) === accountId)
  if (mine.some((l) => l.state === 'opening')) return undefined
  const working = mine.filter((l) => l.state === 'busy')
  return (working.length ? working : mine.filter((l) => l.state === 'idle')).find((l) => !l.stale && l.session?.usage)?.session?.usage
}

export function createUsageProbe(deps: UsageProbeDeps): UsageProbe {
  const initialDelayMs = deps.initialDelayMs ?? PROBE_INITIAL_DELAY_MS
  const intervalMs = deps.intervalMs ?? PROBE_INTERVAL_MS
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS
  const settleMs = deps.settleMs ?? PROBE_SETTLE_MS
  const gapMs = deps.gapMs ?? PROBE_GAP_MS
  const liveGapMs = deps.liveGapMs ?? PROBE_LIVE_GAP_MS
  const laneMs = deps.laneMs ?? PROBE_LANE_MS
  const workingMs = deps.workingMs ?? PROBE_WORKING_MS
  const inFlight = new Set<string>()
  const lanes = new Map<ProviderId, Promise<void>>() // one probe of an AI at a time, whatever the login
  const probedAt = new Map<string, number>()
  const modelsAt = new Map<string, number>()
  const answers = new Set<string>()
  const planned = new Map<string, { at: number; timer: NodeJS.Timeout }>()
  const children = new Set<ChildProcess>()
  let started = false
  let stopped = false
  let initialTimer: NodeJS.Timeout | undefined
  let intervalTimer: NodeJS.Timeout | undefined

  const hidden = () => !!deps.isVisible && !deps.isVisible()
  const besideTurn = (provider: ProviderId, accountId: string | null) => BESIDE_TURN.has(provider) || !!deps.live?.(provider, accountId)
  const keepsUp = (provider: ProviderId, accountId: string | null) => deps.isProviderBusy(provider, accountId) && besideTurn(provider, accountId)
  const failed = new Set<string>() // the last read brought nothing: the next one is not hurried
  const waitMs = (provider: ProviderId, accountId: string | null) => {
    const key = accountKey(provider, accountId)
    return (probedAt.get(key) ?? 0) + (!failed.has(key) && deps.live?.(provider, accountId) ? liveGapMs : gapMs) - Date.now()
  }
  /** Codex tells its numbers with every answer: nothing newer to ask. */
  const justTold = (provider: ProviderId, accountId: string | null) => provider === 'codex' && Date.now() - (deps.readAt?.(provider, accountId) ?? 0) < gapMs

  /** One timer per login; the earlier one stands. */
  function plan(provider: ProviderId, accountId: string | null, ms: number): void {
    if (!started || stopped) return
    const key = accountKey(provider, accountId), at = Date.now() + ms, old = planned.get(key)
    if (old && old.at <= at) return
    clearTimeout(old?.timer)
    const timer = setTimeout(() => {
      planned.delete(key)
      if (stopped || deps.closing?.()) return
      if (hidden()) return void (missedWhileHidden = true)
      if (inFlight.has(key)) return plan(provider, accountId, settleMs)
      if (keepsUp(provider, accountId) && justTold(provider, accountId)) return plan(provider, accountId, workingMs)
      const account = deps.accounts().find((a) => a.provider === provider && a.accountId === accountId)
      if (account) void probeAccount(account, true)
    }, ms)
    timer.unref()
    planned.set(key, { at, timer })
  }

  function turn(provider: ProviderId, accountId: string | null, working: boolean, answered = false): void {
    if (!isUsageProbeSupported(provider)) return
    const key = accountKey(provider, accountId)
    // Until now it was not even asked: that look does not count for the pause between reads.
    const first = provider === 'antigravity' && answered && !answers.has(key) && !deps.readAt?.(provider, accountId)
    if (answered) answers.add(key)
    if (working) { // a number already old is not left for another whole pause
      const age = Date.now() - (deps.readAt?.(provider, accountId) ?? 0)
      return besideTurn(provider, accountId) ? plan(provider, accountId, Math.min(workingMs, Math.max(settleMs, workingMs - age))) : undefined
    }
    if (justTold(provider, accountId)) return
    plan(provider, accountId, first ? settleMs : Math.max(settleMs, waitMs(provider, accountId)))
  }

  async function probeAccount(account: UsageAccount, timed: boolean | 'usage' = false): Promise<LimitWindow[] | null> {
    const { provider, accountId } = account
    if (stopped || deps.closing?.()) return null
    if (!isUsageProbeSupported(provider)) return null
    if (deps.isAccountEnabled && !deps.isAccountEnabled(provider, accountId)) return null
    const key = accountKey(provider, accountId)
    if (inFlight.has(key)) return null
    const skips = () => !besideTurn(provider, accountId) && deps.isProviderBusy(provider, accountId)
    if (skips()) return null
    const bin = deps.bin(provider)
    if (!bin) {
      deps.onProbed?.(provider, accountId, false)
      return null
    }
    inFlight.add(key)
    const before = lanes.get(provider)
    let leave!: () => void
    lanes.set(provider, new Promise((ok) => (leave = ok)))
    let laneTimer: NodeJS.Timeout | undefined
    let got = false
    const tell = (windows: LimitWindow[] | null) => {
      leave() // what is left is a model list
      got ||= !!windows?.length
      if (stopped || deps.closing?.()) return
      if (windows?.length) deps.onLimits(provider, windows, accountId)
      deps.onProbed?.(provider, accountId, !!windows?.length)
    }
    try {
      if (before) {
        await before
        if (stopped || deps.closing?.() || skips()) return null
      }
      laneTimer = setTimeout(leave, laneMs)
      laneTimer.unref()
      const env: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), ...(account.env ?? {}) }
      if (deps.live?.(provider, accountId)) {
        // Looked up again once it is its time: who is at work may have changed.
        const ask = async () => await deps.live?.(provider, accountId)?.()
        const windows = liveWindowsOf(provider, await (provider === 'claude' ? aloneOnClaude(env, ask) : ask()))
        if (stopped || deps.closing?.()) return null
        // A second process only when nothing runs: the open CLI did not answer, or a person wants the model list too.
        const atWork = !BESIDE_TURN.has(provider) && deps.isProviderBusy(provider, accountId)
        if (windows || atWork) tell(windows)
        if (atWork || (windows && timed)) return windows
      }
      // Its model list opens a session and signs in: never beside a turn.
      const models = provider !== 'antigravity' || (timed !== 'usage' && !deps.isProviderBusy(provider, accountId) && !(timed && Date.now() - (modelsAt.get(key) ?? 0) < RELEARN_MS))
      if (models) modelsAt.set(key, Date.now() - RELEARN_MS + intervalMs) // one that fails waits for the next round, not for the next turn
      let told = false
      const callOpts: ProbeCallOpts = {
        env,
        timeoutMs,
        answered: answers.has(key) || !!deps.readAt?.(provider, accountId), // a sign-out drops what was read
        onSpawn: (c) => void children.add(c),
        onExit: (c) => void children.delete(c),
        onWindows: (w) => {
          told = true
          tell(w)
        },
        ...(models && deps.onModels && (accountId === null || !deps.hasModels?.(provider)) ? { onModels: (m: ProviderModelView[]) => {
          modelsAt.set(key, Date.now())
          deps.onModels?.(provider, m)
        } } : {}),
        ...(deps.onAccount ? { onAccount: (l: Login) => deps.onAccount?.(provider, accountId, l) } : {}),
      }
      const windows = provider === 'claude'
        ? await aloneOnClaude(env, async () => (stopped || deps.closing?.() || deps.isProviderBusy(provider, accountId) ? null : probeClaude(bin, callOpts))) // a turn may have begun meanwhile
        : provider === 'codex'
          ? await probeCodex(bin, callOpts)
          : provider === 'opencode' ? await probeOpencodeGo(callOpts) : await probeAntigravity(bin, callOpts)
      if (stopped || deps.closing?.()) return null
      if (!told) tell(windows)
      if (provider === 'antigravity' && !windows?.length && !antigravitySignedIn(env)) { // its next answer says again
        answers.delete(key)
        deps.onLoginGone?.(provider, accountId)
      }
      return windows?.length ? windows : null
    } finally {
      inFlight.delete(key)
      clearTimeout(laneTimer)
      if (got) failed.delete(key)
      else failed.add(key)
      probedAt.set(key, Date.now())
      leave()
      if (keepsUp(provider, accountId)) plan(provider, accountId, workingMs)
    }
  }

  let ocListed = { stamp: '', at: 0 }
  async function probeAll(timed = false): Promise<void> {
    if (stopped || deps.closing?.()) return
    const ocEnabled = !deps.isAccountEnabled || deps.isAccountEnabled('opencode', null)
    const ocBin = ocEnabled ? deps.bin('opencode') : undefined
    const stamp = ocBin ? `${ocBin.command}|${ocBin.args.join()}|${opencodeAuthStamp(deps.env ?? process.env)}` : ''
    const ocKnown = timed && ocListed.stamp === stamp && Date.now() - ocListed.at < RELEARN_MS
    const oc = ocBin && deps.onModels && !ocKnown && !deps.isProviderBusy('opencode')
      ? probeOpencodeModels(ocBin, { env: deps.env ?? process.env, timeoutMs, onSpawn: (c) => void children.add(c), onExit: (c) => void children.delete(c) })
        .then((m) => {
          if (!m || stopped || deps.closing?.()) return
          ocListed = { stamp, at: Date.now() }
          deps.onModels?.('opencode', m)
        })
      : undefined
    const list = deps.accounts().filter((a) => isUsageProbeSupported(a.provider))
    const byProvider = new Map<ProviderId, UsageAccount[]>()
    for (const a of list) {
      const arr = byProvider.get(a.provider)
      if (arr) arr.push(a)
      else byProvider.set(a.provider, [a])
    }
    await Promise.all([...byProvider.values()].map(async (accs) => {
      // Probe default account first so it populates provider-level limits before extra accounts.
      const ordered = [...accs].sort((a, b) => Number(a.accountId !== null) - Number(b.accountId !== null))
      await Promise.all(ordered.map(async (acc) => { // the lane keeps them in this order
        if (timed && waitMs(acc.provider, acc.accountId) > 0) {
          if (keepsUp(acc.provider, acc.accountId)) plan(acc.provider, acc.accountId, workingMs)
        } else await probeAccount(acc, timed)
      }))
    }))
    await oc
  }

  async function refresh(): Promise<void> {
    await Promise.all(deps.accounts().map((a) => probeAccount(a, 'usage')))
  }

  let missedWhileHidden = false

  function runIfVisible(): void {
    if (stopped || deps.closing?.()) return
    if (hidden()) {
      missedWhileHidden = true
      return
    }
    missedWhileHidden = false
    void probeAll(true)
  }

  function start(): void {
    if (started || stopped) return
    started = true
    initialTimer = setTimeout(() => {
      initialTimer = undefined
      if (stopped || deps.closing?.()) return
      runIfVisible()
      intervalTimer = setInterval(runIfVisible, intervalMs)
      intervalTimer.unref()
    }, initialDelayMs)
    initialTimer.unref()
  }

  function onVisible(): void {
    if (!started || stopped || deps.closing?.() || !missedWhileHidden) return
    missedWhileHidden = false
    void probeAll(true)
  }

  async function stop(): Promise<void> {
    stopped = true
    clearTimeout(initialTimer)
    initialTimer = undefined
    clearInterval(intervalTimer)
    intervalTimer = undefined
    for (const p of planned.values()) clearTimeout(p.timer)
    planned.clear()
    const last = [...children].map(killTreeSafely)
    children.clear()
    await Promise.all(last)
  }

  return {
    start,
    stop,
    onVisible,
    turn,
    probeAccount,
    refresh,
    probeAll,
    isInFlight: (provider, accountId) => inFlight.has(accountKey(provider, accountId)),
  }
}
