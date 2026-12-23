// Microsoft 365 for every AI: Microsoft's Work IQ CLI (public preview) is a local MCP connector, fetched and run on
// demand through npx. Signing in runs the CLI once (accept its terms, then one question), so it opens the Microsoft
// sign-in in the browser and keeps the session in its own cache on this computer: we never see or store a token.
import type { ChildProcess } from 'node:child_process'
import os from 'node:os'
import {
  isWorkiqAuthPrompt,
  isWorkiqCommand,
  NON_INTERACTIVE_WORKIQ_ENV,
  WORKIQ_MCP,
  WORKIQ_PACKAGE,
} from '../shared/m365.js'
import type { CliSignInStatus } from './ghLogin.js'
import { resolveConnectorBin } from './connectors.js'
import { killTree, spawnCli } from './procs.js'
import { redact } from './redact.js'

export { isWorkiqAuthPrompt, isWorkiqCommand, NON_INTERACTIVE_WORKIQ_ENV, WORKIQ_MCP, WORKIQ_PACKAGE }

const EULA_TIMEOUT_MS = 3 * 60_000 // the first run also downloads the package
const SIGNIN_TIMEOUT_MS = 10 * 60_000
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g
const SILENT_TIMEOUT_MS = 2 * 60_000
// "no license", "not licensed", "not entitled", "Copilot ... access/subscription": the account cannot use Copilot.
const NO_COPILOT = /licen[cs]e|not licensed|not entitled|copilot[^\n]{0,40}(access|subscription)/i
// Consent the account cannot give by itself (AADSTS65001/65004/90094/90008, "admin approval"): one neutral code, never the raw text.
const NOT_ALLOWED = /AADSTS(65001|65004|90094|90008)\b|admin[^\n]{0,40}(consent|approv)|not consented|administrador/i

/** What the person needs to know from the CLI's output: no Copilot access, not allowed yet, or its last lines (redacted). */
export function workiqError(output: string, exitCode: number | null): string {
  const text = output.replace(ANSI_RE, '')
  if (NO_COPILOT.test(text)) return 'no_copilot'
  if (NOT_ALLOWED.test(text)) return 'not_allowed'
  const tail = redact(text).trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-4).join('\n')
  return tail || `Work IQ exited (${exitCode ?? 'unknown'})`
}

/** A device-login code, when the CLI prints one instead of opening the browser. */
export function workiqDeviceCode(output: string): string | undefined {
  return /enter the code\s+([A-Z0-9-]{6,12})\b/i.exec(output.replace(ANSI_RE, ''))?.[1]
}

export type WorkiqRun = { done: Promise<{ code: number | null; out: string; spawnFailed: boolean }>; kill(): void }
export type WorkiqRunner = (args: string[], onOutput: (all: string) => void, timeoutMs: number) => WorkiqRun

export interface WorkiqSignIn {
  start(connectorId: string): CliSignInStatus
  status(connectorId: string): CliSignInStatus | null
  cancel(connectorId: string): void
  close(): void
}

/** Runs `npx -y @microsoft/workiq <args>` with no shell; output is kept (capped) for the error and the device code.
 *  Only call the interactive runner after an explicit user click (Conectar / Entrar / Verificar de novo). */
export function npxRunner(env: NodeJS.ProcessEnv = process.env, opts: { interactive?: boolean } = {}): WorkiqRunner {
  const interactive = opts.interactive !== false
  return (args, onOutput, timeoutMs) => {
    let p: ChildProcess | undefined
    const done = new Promise<{ code: number | null; out: string; spawnFailed: boolean }>((resolve) => {
      let out = ''
      const childEnv = interactive
        ? { ...env, NO_COLOR: '1' }
        : { ...env, ...NON_INTERACTIVE_WORKIQ_ENV }
      try {
        const bin = resolveConnectorBin('npx', ['-y', WORKIQ_PACKAGE, ...args], childEnv)
        p = spawnCli(bin, [], { cwd: os.tmpdir(), env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (e) {
        return resolve({ code: null, out: e instanceof Error ? e.message : String(e), spawnFailed: true })
      }
      const proc = p
      const timer = setTimeout(() => killTree(proc), timeoutMs)
      timer.unref()
      let killedPrompt = false
      const add = (chunk: string) => {
        if (out.length < 65_536) out += chunk
        if (!interactive && !killedPrompt && isWorkiqAuthPrompt(out)) {
          killedPrompt = true
          killTree(proc)
        }
        onOutput(out)
      }
      proc.stdout?.setEncoding('utf8').on('data', add)
      proc.stderr?.setEncoding('utf8').on('data', add)
      let failed = false
      proc.on('error', (e) => {
        failed = true
        out += e.message
      })
      proc.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, out, spawnFailed: failed })
      })
    })
    return { done, kill: () => p && killTree(p) }
  }
}

/** Non-interactive runner for Work IQ: sets non-interactive env vars and kills the process on any sign-in prompt. */
export function silentNpxRunner(env: NodeJS.ProcessEnv = process.env): WorkiqRunner {
  return npxRunner(env, { interactive: false })
}

/** A silent check: true when Work IQ answers with the session it already has. If it asks anyone to sign in it is stopped
 *  and counts as not yet (never opens a sign-in nobody asked for). */
export async function workiqWorks(run: WorkiqRunner): Promise<boolean> {
  const eula = await run(['accept-eula'], () => {}, EULA_TIMEOUT_MS).done
  if (eula.spawnFailed) return false
  let prompted = false
  let ask: WorkiqRun | undefined
  ask = run(['ask', '-q', 'Reply with OK only.'], (all) => {
    if (prompted || !isWorkiqAuthPrompt(all)) return
    prompted = true
    ask?.kill()
  }, SILENT_TIMEOUT_MS)
  if (prompted) ask.kill()
  const r = await ask.done
  return !prompted && !r.spawnFailed && r.code === 0 && !NO_COPILOT.test(r.out)
}

/** One sign-in per connector; `onResult` marks the connector signed in (or not) once the CLI is done. */
export function createWorkiqSignIn(o: { run: WorkiqRunner; onResult(connectorId: string, ok: boolean): void }): WorkiqSignIn {
  type Flow = { status: CliSignInStatus; run?: WorkiqRun; cancelled?: boolean }
  const flows = new Map<string, Flow>()
  let closed = false

  const finish = (id: string, flow: Flow, status: CliSignInStatus) => {
    flow.run = undefined
    if (flow.cancelled || closed) return
    flow.status = status
    o.onResult(id, status.phase === 'done')
  }

  const go = async (id: string, flow: Flow) => {
    // Accepting the terms first: a CLI version without this step just fails it and the question below decides.
    flow.run = o.run(['accept-eula'], () => {}, EULA_TIMEOUT_MS)
    const eula = await flow.run.done
    if (flow.cancelled || closed) return
    if (eula.spawnFailed) return finish(id, flow, { phase: 'failed', error: 'needs_node' })
    // The Windows broker (WAM) has no window to attach to from our hidden engine and cancels at once
    // ("authentication_canceled", StatusCode: 0); the browser flow works anywhere. MSAL env vars do not turn it off.
    flow.run = o.run(['config', 'set', 'disableBrokeredAuth=true'], () => {}, EULA_TIMEOUT_MS)
    await flow.run.done
    if (flow.cancelled || closed) return
    flow.run = o.run(['ask', '-q', 'Reply with my display name only.'], (all) => {
      const code = workiqDeviceCode(all)
      if (code && !flow.status.code) flow.status = { ...flow.status, code }
    }, SIGNIN_TIMEOUT_MS)
    const ask = await flow.run.done
    if (ask.spawnFailed) return finish(id, flow, { phase: 'failed', error: 'needs_node' })
    // The answer is just a name, so "license" in it means the CLI said no even if it exited 0.
    const ok = ask.code === 0 && !NO_COPILOT.test(ask.out)
    finish(id, flow, ok ? { phase: 'done' } : { phase: 'failed', error: workiqError(ask.out, ask.code) })
  }

  const cancel = (id: string) => {
    const flow = flows.get(id)
    if (!flow) return
    flow.cancelled = true
    flow.run?.kill()
    flows.delete(id)
  }

  return {
    start(id) {
      const cur = flows.get(id)
      if (cur?.status.phase === 'waiting') return cur.status
      const flow: Flow = { status: { phase: 'waiting' } }
      flows.set(id, flow)
      void go(id, flow).catch((e: unknown) => finish(id, flow, { phase: 'failed', error: redact(e instanceof Error ? e.message : String(e)) }))
      return flow.status
    },
    status: (id) => flows.get(id)?.status ?? null,
    cancel,
    close() {
      closed = true
      for (const id of [...flows.keys()]) cancel(id)
    },
  }
}
