// Project actions (ADR-049): package.json scripts and install, run with the lockfile's package manager in the
// conversation's folder. No shell of ours, no PTY: output goes to an in-memory ring (redacted on read) that the
// read-only Terminal tab pages through. GET is the truth (after a reconnect too); action.changed only hints.
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { Route, RouteCtx, RouteOut } from './api.js'
import type { Db } from './db.js'
import { say } from './git.js'
import { type ActionView, type Bin, Crash, type Facts } from './model.js'
import { cleanEnv, findCli, killTree, type ReaperLink, spawnCli, toBin } from './procs.js'
import { forLog, redact } from './redact.js'
import { getConv } from './rows.js'

/** A script name the app runs: never starting with '-', so it cannot reach the package manager as a flag. */
export const ACTION_NAME = /^[\w:.][\w:.-]{0,63}$/
const RING = 65_536 // chars kept per action
const PER_CONVERSATION = 4
export type Pm = 'npm' | 'pnpm' | 'yarn' | 'bun'

/** The package manager the folder's lockfile names; npm when there is none. */
export function pmOf(cwd: string): Pm {
  const has = (f: string) => fs.existsSync(path.join(cwd, f))
  if (has('pnpm-lock.yaml')) return 'pnpm'
  if (has('yarn.lock')) return 'yarn'
  try {
    if (fs.readdirSync(cwd).some((f) => /^bun\.lockb?$/.test(f))) return 'bun'
  } catch { /* folder gone: npm, and the scripts list is empty anyway */ }
  return 'npm'
}

/** Script names of the folder's package.json (invalid names and the `install` lifecycle hook left out);
 *  null = no file, or not JSON. */
export function scriptsOf(cwd: string): string[] | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: unknown }
    const s = j && typeof j.scripts === 'object' && j.scripts ? (j.scripts as Record<string, unknown>) : {}
    return Object.keys(s).filter((n) => ACTION_NAME.test(n) && n !== 'install' && typeof s[n] === 'string')
  } catch {
    return null
  }
}
/** Node's Windows installer ships an npm.cmd that findCli cannot read (the script path sits in a variable): npm-cli.js
 *  beside node (or beside an npm on PATH) is the same npm, run by node without a shell. */
export function npmCli(env: NodeJS.ProcessEnv = process.env): Bin | null {
  for (const dir of [path.dirname(process.execPath), ...(env.PATH ?? env.Path ?? '').split(path.delimiter)]) {
    const f = dir && path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (f && fs.existsSync(f)) return toBin(f, env)
  }
  return null
}
const commandOf = (pm: Pm, name: string) => (name === 'install' ? `${pm} install` : `${pm} run ${name}`)

type Run = { proc: ChildProcess | null; view: ActionView; buf: string; end: number; stop: boolean; exited: Promise<void> }
type ShellRun = { proc: ChildProcess | null; command: string; startedAt: number; state: 'running' | 'exited' | 'stopped'; code: number | null; buf: string; timedOut: boolean; stopped: boolean }

/** Kills a running child tree; on POSIX still signals its process group if the leader already exited with a background child holding pipes open. */
function killAction(p: ChildProcess): void {
  if (p.exitCode === null && p.signalCode === null) killTree(p)
  else if (process.platform !== 'win32' && p.pid !== undefined) {
    try {
      process.kill(-p.pid, 'SIGKILL')
    } catch {}
  }
}
export type CommandRunResult = {
  command: string
  state: 'exited' | 'stopped'
  code: number | null
  timedOut: boolean
  output: string
  stderr: boolean /* it wrote something as an error */
  truncated: boolean
}
export type LatestTerminalOutput = {
  source: 'action' | 'command'
  action?: string
  command: string
  running: boolean
  code: number | null
  text: string
}
export type RunError = 'not_found' | 'pm_missing' | 'running' | 'too_many' | 'no_start'
export type Actions = {
  list(conversationId: string, cwd: string): ActionView[]
  run(conversationId: string, cwd: string, name: string): ActionView | { error: RunError }
  stop(conversationId: string, name: string): Promise<ActionView | null>
  /** Output after `after` (chars since the first run of this action in this engine life), redacted; next = cursor. */
  output(conversationId: string, name: string, after: number): { text: string; next: number; action: ActionView } | null
  /** Run one shell command in the conversation's folder, capturing redacted output into the terminal ring. */
  runCommand(conversationId: string, cwd: string, command: string, opts?: { timeoutMs?: number }): Promise<CommandRunResult | { error: string }>
  /** Latest redacted terminal output for the conversation (from a named action, most recent action, or last terminal_send). */
  latestOutput(conversationId: string, preferredAction?: string): LatestTerminalOutput | null
  /** Stops every running action and terminal command belonging to one conversation (e.g. when the chat is deleted). */
  stopFor(conversationId: string): void
  stopAll(): void // engine close/abandon
}

export function createActions(d: { db: Db; facts: Pick<Facts, 'action'>; reaper?: ReaperLink; find?: (pm: Pm) => Bin | null }): Actions {
  const find = d.find ?? ((pm: Pm) => findCli(pm) ?? (pm === 'npm' ? npmCli() : null))
  const runs = new Map<string, Map<string, Run>>() // conversation -> action name -> its last run
  const shells = new Map<string, ShellRun>() // conversation -> last terminal_send run
  let closed = false
  const hint = (conversationId: string, a: ActionView) => {
    if (closed) return
    try {
      d.facts.action(conversationId, a)
    } catch (e) {
      if (e instanceof Crash) return // the engine died under us; GET is the truth in the next life
      console.error('[actions]', forLog(e))
    }
  }

  function list(conversationId: string, cwd: string): ActionView[] {
    const scripts = scriptsOf(cwd)
    if (!scripts) return []
    const pm = pmOf(cwd)
    const missing = !find(pm)
    const mine = runs.get(conversationId)
    return [...scripts, 'install'].map((name) => {
      const v = mine?.get(name)?.view ?? { name, command: commandOf(pm, name), state: 'idle', code: null, startedAt: null }
      return missing && v.state !== 'running' ? { ...v, disabled: 'pm_missing' as const } : v
    })
  }

  return {
    list,
    run(conversationId, cwd, name) {
      const a = list(conversationId, cwd).find((x) => x.name === name)
      if (!a) return { error: 'not_found' }
      if (a.state === 'running') return { error: 'running' }
      if (a.disabled) return { error: 'pm_missing' }
      let mine = runs.get(conversationId)
      if (!mine) runs.set(conversationId, (mine = new Map()))
      if ([...mine.values()].filter((r) => r.proc).length >= PER_CONVERSATION) return { error: 'too_many' }
      const pm = pmOf(cwd)
      const bin = find(pm)
      if (!bin) return { error: 'pm_missing' }
      const view: ActionView = { name, command: commandOf(pm, name), state: 'running', code: null, startedAt: Date.now() }
      let p: ChildProcess
      try {
        // spawnCli: no shell of ours, env scrubbed, reaper-registered (rule 12), own process group so killTree reaches the script.
        p = spawnCli(bin, name === 'install' ? ['install'] : ['run', name], { cwd, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
          stdio: ['ignore', 'pipe', 'pipe'] })
      } catch {
        return { error: 'no_start' }
      }
      let done!: () => void
      const r: Run = { proc: p, view, buf: '', end: mine.get(name)?.end ?? 0, stop: false, exited: new Promise((ok) => (done = ok)) }
      mine.set(name, r)
      const add = (s: string) => {
        r.buf = (r.buf + s).slice(-RING)
        r.end += s.length
      }
      p.stdout!.setEncoding('utf8').on('data', add)
      p.stderr!.setEncoding('utf8').on('data', add)
      p.on('error', (e) => add(`${e.message}\n`))
      p.on('close', (code) => {
        r.proc = null
        r.view = { ...r.view, state: r.stop ? 'stopped' : 'exited', code: r.stop ? null : code }
        hint(conversationId, r.view)
        done()
      })
      hint(conversationId, view)
      return view
    },
    async stop(conversationId, name) {
      const r = runs.get(conversationId)?.get(name)
      if (!r) return null
      if (r.proc) {
        r.stop = true
        killAction(r.proc)
        await Promise.race([r.exited, new Promise((ok) => setTimeout(ok, 5_000))])
      }
      return r.view
    },
    output(conversationId, name, after) {
      const r = runs.get(conversationId)?.get(name)
      if (!r) return null
      const start = r.end - r.buf.length
      const from = after >= start && after <= r.end ? after : start // older than the ring, or a cursor from an earlier life
      return { text: redact(r.buf.slice(from - start)), next: r.end, action: r.view }
    },
    async runCommand(conversationId, cwd, command, opts) {
      if (closed) return { error: 'closing' }
      const existing = shells.get(conversationId)
      if (existing?.proc) return { error: 'running' }
      const timeoutMs = Math.max(500, Math.min(60_000, Math.floor(opts?.timeoutMs ?? 15_000)))
      let p: ChildProcess
      try {
        p = spawn(command, {
          cwd,
          // NoDefault...: cmd.exe looks in the project before PATH, where a planted git.cmd would answer for Git.
          env: { ...cleanEnv(process.env), NO_COLOR: '1', FORCE_COLOR: '0', NoDefaultCurrentDirectoryInExePath: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: true,
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
      } catch {
        return { error: 'no_start' }
      }
      if (p.pid !== undefined && d.reaper) {
        const pid = p.pid
        d.reaper.add(pid)
        if (process.platform === 'win32') p.once('exit', () => d.reaper?.del(pid)) // POSIX: in finish(), its group may outlive it
      }
      const entry: ShellRun = { proc: p, command, startedAt: Date.now(), state: 'running', code: null, buf: '', timedOut: false, stopped: false }
      shells.set(conversationId, entry)
      let totalChars = 0
      let stderr = false
      const add = (s: string) => {
        totalChars += s.length
        entry.buf = (entry.buf + s).slice(-RING)
      }
      p.stdout!.setEncoding('utf8').on('data', add)
      p.stderr!.setEncoding('utf8').on('data', (s: string) => (stderr ||= s.trim() !== '', add(s)))
      p.on('error', (e) => add(`${e.message}\n`))
      return await new Promise<CommandRunResult>((resolve) => {
        let settled = false
        const finish = (state: 'exited' | 'stopped', code: number | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          entry.proc = null
          // Its group is gone or was just killed: a child that left the group may hold the pipes for days, and the pid be reused.
          if (process.platform !== 'win32' && p.pid !== undefined) d.reaper?.del(p.pid)
          entry.state = state
          entry.code = code
          resolve({
            command,
            state,
            code,
            timedOut: entry.timedOut,
            output: redact(entry.buf),
            stderr,
            truncated: totalChars > RING,
          })
        }
        const timer = setTimeout(() => {
          entry.timedOut = true
          if (entry.proc) killAction(entry.proc)
          finish('stopped', null)
        }, timeoutMs)
        timer.unref?.()
        p.once('close', (code) => finish(entry.timedOut || entry.stopped ? 'stopped' : 'exited', entry.timedOut || entry.stopped ? null : code))
      })
    },
    latestOutput(conversationId, preferredAction) {
      const mine = runs.get(conversationId)
      if (preferredAction) {
        const hit = mine?.get(preferredAction)
        if (!hit) return null
        return {
          source: 'action',
          action: hit.view.name,
          command: hit.view.command,
          running: hit.view.state === 'running',
          code: hit.view.code,
          text: redact(hit.buf),
        }
      }
      let bestAction: Run | null = null
      if (mine) {
        for (const r of mine.values()) {
          if (!bestAction || (r.view.startedAt ?? 0) >= (bestAction.view.startedAt ?? 0)) bestAction = r
        }
      }
      const shell = shells.get(conversationId) ?? null
      if (shell && (!bestAction || shell.startedAt >= (bestAction.view.startedAt ?? 0))) {
        return {
          source: 'command',
          command: shell.command,
          running: shell.state === 'running',
          code: shell.code,
          text: redact(shell.buf),
        }
      }
      if (bestAction) {
        return {
          source: 'action',
          action: bestAction.view.name,
          command: bestAction.view.command,
          running: bestAction.view.state === 'running',
          code: bestAction.view.code,
          text: redact(bestAction.buf),
        }
      }
      return null
    },
    stopFor(conversationId) {
      const mine = runs.get(conversationId)
      if (mine) for (const r of mine.values()) if (r.proc) (r.stop = true), killAction(r.proc)
      const s = shells.get(conversationId)
      if (s?.proc) (s.stopped = true), killAction(s.proc)
    },
    stopAll() {
      closed = true
      for (const m of runs.values()) for (const r of m.values()) if (r.proc) (r.stop = true), killAction(r.proc)
      for (const s of shells.values()) if (s.proc) (s.stopped = true), killAction(s.proc)
    },
  }
}

// --- routes -----------------------------------------------------------------------------------------------

function target(c: RouteCtx, m: RegExpExecArray): { id: string; cwd: string; name: string } | RouteOut {
  const id = m[1]!, name = m[2] ?? ''
  const conv = getConv(c.db, id)
  if (!conv) return say(404, { error: 'not_found' })
  if (m[2] !== undefined && !ACTION_NAME.test(name)) return say(400, { error: 'bad_name' })
  return { id, cwd: conv.cwd, name }
}

export const actionRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/conversations\/([^/]+)\/actions$/, async run(c, _req, _url, m) {
    const t = target(c, m)
    return 'status' in t ? t : say(200, c.actions.list(t.id, t.cwd))
  } },
  { method: 'POST', path: /^\/api\/conversations\/([^/]+)\/actions\/([^/]+)\/run$/, async run(c, _req, _url, m) {
    const t = target(c, m)
    if ('status' in t) return t
    const r = c.actions.run(t.id, t.cwd, t.name)
    return 'error' in r ? say(r.error === 'not_found' ? 404 : 409, r) : say(200, r)
  } },
  { method: 'POST', path: /^\/api\/conversations\/([^/]+)\/actions\/([^/]+)\/stop$/, async run(c, _req, _url, m) {
    const t = target(c, m)
    if ('status' in t) return t
    const a = await c.actions.stop(t.id, t.name)
    return a ? say(200, a) : say(404, { error: 'not_found' })
  } },
  { method: 'GET', path: /^\/api\/conversations\/([^/]+)\/actions\/([^/]+)\/output$/, async run(c, _req, url, m) {
    const t = target(c, m)
    if ('status' in t) return t
    const after = Number(url.searchParams.get('after') ?? 0)
    const o = c.actions.output(t.id, t.name, Number.isSafeInteger(after) && after >= 0 ? after : 0)
    return o ? say(200, o) : say(404, { error: 'not_found' })
  } },
]
