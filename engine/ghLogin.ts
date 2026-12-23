// GitHub CLI (gh) authentication and bearer token refresh for the GitHub MCP connector.
// Tokens are read via `gh auth token`, stored in connector-secrets.json (0o600), registered
// for redaction, refreshed every 30 minutes and before connection tests, and never sent to the UI.
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Bin } from './model.js'
import { findCli, killTree, spawnCli, toBin } from './procs.js'
import { knownSecrets, redact } from './redact.js'

const GH_CMD_TIMEOUT_MS = 10_000
const GH_LOGIN_TIMEOUT_MS = 10 * 60_000
const CODE_WAIT_MS = 5_000
const DEFAULT_REFRESH_MS = 30 * 60_000
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g
const ONE_TIME_CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/i

export type CliSignInPhase = 'waiting' | 'done' | 'failed' | 'missing'

export interface CliSignInStatus {
  phase: CliSignInPhase
  code?: string
  error?: string
  /** The page where the code is entered, when the UI should open it (Microsoft 365's device sign-in). */
  url?: string
}

export interface CliTokenRefreshResult {
  ok: boolean
  needsSignIn: boolean
  error?: string
}

export interface CliTokenStore {
  hasConnector(id: string): boolean
  readCliToken(id: string): string | null
  writeCliToken(id: string, token: string): void
  clearCliToken(id: string, markNeedsSignIn: boolean): void
  listCliConnectorIds(): string[]
}

export interface GhLoginManager {
  start(): void
  close(): void
  onVisible(): void
  startSignIn(connectorId: string): Promise<CliSignInStatus>
  getStatus(connectorId: string): CliSignInStatus | null
  cancelSignIn(connectorId: string): void
  cancelConnector(connectorId: string): void
  refreshToken(connectorId: string): Promise<CliTokenRefreshResult>
  clearToken(connectorId: string, markNeedsSignIn: boolean): void
}

export interface CreateGhLoginManagerOpts {
  store: CliTokenStore
  getGhBin: () => Bin | null
  env?: NodeJS.ProcessEnv
  refreshIntervalMs?: number
  isVisible?: () => boolean
}

interface ActiveFlow {
  phase: CliSignInPhase
  code?: string
  error?: string
  proc?: ChildProcess
  loginTimer?: ReturnType<typeof setTimeout>
  cancelled?: boolean
}

interface CmdOut {
  code: number
  out: string
  err: string
  spawnFailed: boolean
}

const isFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** Finds `gh` on PATH (including Windows .cmd/.exe shims) and common Windows install directories. */
export function findGhCli(env: NodeJS.ProcessEnv = process.env): Bin | null {
  const found = findCli('gh', { env })
  if (found) return found
  if (process.platform === 'win32') {
    const candidates = [
      path.join(env.ProgramFiles ?? 'C:\\Program Files', 'GitHub CLI', 'gh.exe'),
      path.join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'GitHub CLI', 'gh.exe'),
      path.join(env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'GitHub CLI', 'gh.exe'),
    ]
    for (const file of candidates) {
      if (!isFile(file)) continue
      const bin = toBin(file, env)
      if (bin) return bin
    }
  }
  return null
}

function registerSecret(token: string): void {
  if (token.length >= 6) {
    knownSecrets.add(token)
    knownSecrets.add(`Bearer ${token}`)
  }
}

function runGh(bin: Bin, args: string[], timeoutMs: number, baseEnv: NodeJS.ProcessEnv): Promise<CmdOut> {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let spawnFailed = false
    let proc: ChildProcess
    try {
      proc = spawnCli(bin, args, {
        cwd: os.tmpdir(),
        env: { ...baseEnv, NO_COLOR: '1', GH_PROMPT_DISABLED: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return resolve({ code: -1, out: '', err: msg, spawnFailed: true })
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killTree(proc)
    }, timeoutMs)
    timer.unref()
    proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (out.length < 65_536) out += chunk
    })
    proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (err.length < 65_536) err += chunk
    })
    proc.on('error', (e) => {
      spawnFailed = true
      err += e.message
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        code: timedOut ? -1 : (code ?? -1),
        out,
        err: timedOut ? `${err}\ntimeout` : err,
        spawnFailed,
      })
    })
  })
}

export function extractOneTimeCode(text: string): string | undefined {
  const clean = text.replace(ANSI_RE, '')
  const explicit = /one-time code[:\s]+([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(clean)
  if (explicit?.[1]) return explicit[1].toUpperCase()
  const fallback = ONE_TIME_CODE_RE.exec(clean)
  return fallback?.[1]?.toUpperCase()
}

export function createGhLoginManager(opts: CreateGhLoginManagerOpts): GhLoginManager {
  const { store, getGhBin } = opts
  const baseEnv = opts.env ?? process.env
  const refreshIntervalMs = opts.refreshIntervalMs ?? DEFAULT_REFRESH_MS
  const flows = new Map<string, ActiveFlow>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const missedRefresh = new Set<string>()
  const inflightRefresh = new Map<string, Promise<CliTokenRefreshResult>>()
  let closed = false

  const toStatus = (flow: ActiveFlow): CliSignInStatus => ({
    phase: flow.phase,
    ...(flow.code ? { code: flow.code } : {}),
    ...(flow.error ? { error: flow.error } : {}),
  })

  const cancelTimer = (connectorId: string): void => {
    missedRefresh.delete(connectorId)
    const existing = timers.get(connectorId)
    if (existing) {
      clearTimeout(existing)
      timers.delete(connectorId)
    }
  }

  const scheduleRefresh = (connectorId: string): void => {
    cancelTimer(connectorId)
    if (closed) return
    const handle = setTimeout(() => {
      timers.delete(connectorId)
      if (closed) return
      if (opts.isVisible && !opts.isVisible()) {
        missedRefresh.add(connectorId)
        return
      }
      void refreshToken(connectorId).catch(() => {})
    }, refreshIntervalMs)
    handle.unref()
    timers.set(connectorId, handle)
  }

  const onVisible = (): void => {
    if (closed || missedRefresh.size === 0) return
    const due = [...missedRefresh]
    missedRefresh.clear()
    for (const id of due) void refreshToken(id).catch(() => {})
  }

  const fetchAndStoreToken = async (connectorId: string, bin: Bin): Promise<CliTokenRefreshResult> => {
    const res = await runGh(bin, ['auth', 'token'], GH_CMD_TIMEOUT_MS, baseEnv)
    const token = res.out.replace(ANSI_RE, '').trim().split(/\r?\n/)[0]?.trim() ?? ''
    if (res.code === 0 && token.length > 0) {
      registerSecret(token)
      store.writeCliToken(connectorId, token)
      scheduleRefresh(connectorId)
      return { ok: true, needsSignIn: false }
    }
    store.clearCliToken(connectorId, true)
    cancelTimer(connectorId)
    return {
      ok: false,
      needsSignIn: true,
      error: res.spawnFailed ? 'gh_missing' : 'needs_sign_in',
    }
  }

  const refreshToken = async (connectorId: string): Promise<CliTokenRefreshResult> => {
    const existing = inflightRefresh.get(connectorId)
    if (existing) return existing
    const pending = (async (): Promise<CliTokenRefreshResult> => {
      if (!store.hasConnector(connectorId)) {
        cancelTimer(connectorId)
        return { ok: false, needsSignIn: true, error: 'not_found' }
      }
      const bin = getGhBin()
      if (!bin) {
        store.clearCliToken(connectorId, true)
        cancelTimer(connectorId)
        return { ok: false, needsSignIn: true, error: 'gh_missing' }
      }
      return fetchAndStoreToken(connectorId, bin)
    })().finally(() => {
      if (inflightRefresh.get(connectorId) === pending) inflightRefresh.delete(connectorId)
    })
    inflightRefresh.set(connectorId, pending)
    return pending
  }

  const stopFlowProcess = (flow: ActiveFlow | undefined): void => {
    if (!flow) return
    flow.cancelled = true
    if (flow.loginTimer) {
      clearTimeout(flow.loginTimer)
      flow.loginTimer = undefined
    }
    if (flow.proc) {
      const p = flow.proc
      flow.proc = undefined
      killTree(p)
    }
  }

  const cancelSignIn = (connectorId: string): void => {
    const flow = flows.get(connectorId)
    if (!flow) return
    stopFlowProcess(flow)
    flows.delete(connectorId)
  }

  const cancelConnector = (connectorId: string): void => {
    cancelSignIn(connectorId)
    cancelTimer(connectorId)
  }

  const clearToken = (connectorId: string, markNeedsSignIn: boolean): void => {
    cancelConnector(connectorId)
    store.clearCliToken(connectorId, markNeedsSignIn)
  }

  const startSignIn = async (connectorId: string): Promise<CliSignInStatus> => {
    const bin = getGhBin()
    if (!bin) {
      const missing: ActiveFlow = { phase: 'missing' }
      flows.set(connectorId, missing)
      return toStatus(missing)
    }

    const active = flows.get(connectorId)
    if (active && active.phase === 'waiting' && active.proc) {
      return toStatus(active)
    }
    if (active) stopFlowProcess(active)

    const statusRes = await runGh(bin, ['auth', 'status'], GH_CMD_TIMEOUT_MS, baseEnv)
    if (statusRes.spawnFailed) {
      const missing: ActiveFlow = { phase: 'missing' }
      flows.set(connectorId, missing)
      return toStatus(missing)
    }

    if (statusRes.code === 0) {
      const tokRes = await fetchAndStoreToken(connectorId, bin)
      const doneFlow: ActiveFlow = tokRes.ok
        ? { phase: 'done' }
        : { phase: 'failed', error: tokRes.error ?? 'gh_token_failed' }
      flows.set(connectorId, doneFlow)
      return toStatus(doneFlow)
    }

    // Not logged in yet: launch `gh auth login --web --git-protocol https --hostname github.com`.
    const flow: ActiveFlow = { phase: 'waiting' }
    flows.set(connectorId, flow)

    let proc: ChildProcess
    try {
      proc = spawnCli(
        bin,
        ['auth', 'login', '--web', '--git-protocol', 'https', '--hostname', 'github.com'],
        {
          cwd: os.tmpdir(),
          env: { ...baseEnv, NO_COLOR: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      )
    } catch (e) {
      flow.phase = 'missing'
      flow.error = e instanceof Error ? redact(e.message) : 'gh_missing'
      return toStatus(flow)
    }

    flow.proc = proc
    let combined = ''
    let errTail = ''
    let enterSent = false

    const sendEnterOnce = () => {
      if (enterSent || flow.cancelled || closed) return
      enterSent = true
      try {
        proc.stdin?.write('\n')
      } catch { /* process may already have closed stdin */ }
    }

    let resolveCodeWait!: () => void
    const codeWait = new Promise<void>((resolve) => {
      resolveCodeWait = resolve
    })
    const codeTimer = setTimeout(() => resolveCodeWait(), CODE_WAIT_MS)
    codeTimer.unref()

    const handleChunk = (chunk: string, isErr: boolean) => {
      if (flow.cancelled || closed) return
      const clean = chunk.replace(ANSI_RE, '')
      if (combined.length < 32_768) combined += clean
      if (isErr) errTail = (errTail + clean).slice(-2_000)
      if (!flow.code) {
        const extracted = extractOneTimeCode(combined)
        if (extracted) {
          flow.code = extracted
          clearTimeout(codeTimer)
          resolveCodeWait()
          const enterTimer = setTimeout(sendEnterOnce, 50)
          enterTimer.unref()
        }
      }
      if (/press enter/i.test(clean)) {
        sendEnterOnce()
      }
    }

    proc.stdout?.setEncoding('utf8').on('data', (c: string) => handleChunk(c, false))
    proc.stderr?.setEncoding('utf8').on('data', (c: string) => handleChunk(c, true))

    let finalizeDone!: () => void
    let exitedEarly = false
    const finalized = new Promise<void>((resolve) => {
      finalizeDone = resolve
    })

    flow.loginTimer = setTimeout(() => {
      if (flow.phase !== 'waiting') return
      flow.phase = 'failed'
      flow.error = 'timeout'
      if (flow.proc) {
        const p = flow.proc
        flow.proc = undefined
        killTree(p)
      }
      clearTimeout(codeTimer)
      resolveCodeWait()
      finalizeDone()
    }, GH_LOGIN_TIMEOUT_MS)
    flow.loginTimer.unref()

    proc.on('error', (e) => {
      if (flow.cancelled || closed) return
      flow.proc = undefined
      if (flow.loginTimer) {
        clearTimeout(flow.loginTimer)
        flow.loginTimer = undefined
      }
      flow.phase = 'failed'
      flow.error = redact(e.message)
      exitedEarly = true
      clearTimeout(codeTimer)
      resolveCodeWait()
      finalizeDone()
    })

    proc.on('close', (code) => {
      if (flow.loginTimer) {
        clearTimeout(flow.loginTimer)
        flow.loginTimer = undefined
      }
      flow.proc = undefined
      if (flow.cancelled || closed) {
        clearTimeout(codeTimer)
        resolveCodeWait()
        finalizeDone()
        return
      }
      exitedEarly = true
      clearTimeout(codeTimer)
      void (async () => {
        if (code === 0) {
          const tokRes = await fetchAndStoreToken(connectorId, bin)
          if (!flow.cancelled && !closed) {
            if (tokRes.ok) {
              flow.phase = 'done'
            } else {
              flow.phase = 'failed'
              flow.error = tokRes.error ?? 'gh_token_failed'
            }
          }
        } else if (flow.phase === 'waiting') {
          flow.phase = 'failed'
          const detail = redact(errTail.trim())
          flow.error = detail || `gh auth login exited (${code ?? 'unknown'})`
        }
        resolveCodeWait()
        finalizeDone()
      })()
    })

    await codeWait
    if (exitedEarly) await finalized
    return toStatus(flow)
  }

  const getStatus = (connectorId: string): CliSignInStatus | null => {
    const flow = flows.get(connectorId)
    if (flow) return toStatus(flow)
    if (store.hasConnector(connectorId) && store.readCliToken(connectorId)) {
      return { phase: 'done' }
    }
    return null
  }

  return {
    start() {
      if (closed) return
      for (const id of store.listCliConnectorIds()) {
        const token = store.readCliToken(id)
        if (token) {
          registerSecret(token)
          scheduleRefresh(id)
        }
      }
    },

    close() {
      closed = true
      missedRefresh.clear()
      for (const handle of timers.values()) clearTimeout(handle)
      timers.clear()
      for (const flow of flows.values()) stopFlowProcess(flow)
      flows.clear()
    },

    onVisible,
    startSignIn,
    getStatus,
    cancelSignIn,
    cancelConnector,
    refreshToken,
    clearToken,
  }
}
