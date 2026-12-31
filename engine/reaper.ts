// One reaper process per engine. The engine sends {add:pid} after each CLI spawn and {del:pid} when it exits.
// When the IPC channel drops (engine closed, crashed or killed without its tree), the reaper kills every
// registered tree and exits. It never touches a pid whose del arrived, so foreign processes stay untouched.
// Windows: the reaper breaks out of node's kill-on-close job (detached) so it outlives the engine, and finds a CLI's
// grandchildren by parent pid through WMI (cscript, no PowerShell): a detached grandchild still names its dead parent.
import { execFile, fork, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { cleanEnv, killPidTree, useReaper, type ReaperLink } from './procs.js'

const HERE = fileURLToPath(import.meta.url)

export type Reaper = ReaperLink & { readonly pid: number | undefined; disconnect(): void }

/** Starts this engine's reaper and makes it the one spawnCli registers with. disconnect() = kill what is left. */
export function startReaper(): Reaper {
  const p = fork(HERE, [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    detached: true, // own group (POSIX) / out of node's job (Windows): neither a group kill nor the engine's death takes it
    windowsHide: true,
    // Inside Electron, fork() runs Electron itself: make it plain node for this child only.
    // It needs nothing of ours: the env without engine variables, API keys or a parent agent's.
    env: process.versions.electron ? { ...cleanEnv(process.env), ELECTRON_RUN_AS_NODE: '1' } : cleanEnv(process.env),
  })
  p.on('error', () => {})
  p.unref()
  p.channel?.unref() // the reaper never keeps the engine alive
  const send = (m: object) => void (p.connected && p.send(m, () => {}))
  const r: Reaper = {
    pid: p.pid,
    add: (pid) => send({ add: pid }),
    del: (pid) => send({ del: pid }),
    disconnect() {
      useReaper(null)
      if (p.connected) p.disconnect()
    },
  }
  useReaper(r)
  return r
}

export type Proc = { pid: number; ppid: number; at: number /* when it started */; name?: string }
/** `pid ppid CreationDate Name` lines (WMI). */
function parseWmi(snapshot: string): Proc[] {
  return snapshot.split('\n').flatMap((l) => {
    const m = /^(\d+) (\d+) (\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{3})\d*([+-]\d+)(?: (.*?)(?:\.exe)?)?\r?$/i.exec(l)
    if (!m) return []
    const [pid, ppid, y, mo, d, h, mi, s, ms, off] = m.slice(1, 11).map(Number) as number[]
    return [{ pid: pid!, ppid: ppid!, at: Date.UTC(y!, mo! - 1, d!, h!, mi!, s!, ms!) - off! * 60_000, ...(m[11] && { name: m[11] }) }] // CreationDate is local time + offset in minutes
  })
}
/** `ps -o pid=,ppid=,pgid=,etime=` ([[dd-]hh:]mm:ss). A process whose parent is gone is still of its group's leader. Ages come in
 *  whole seconds: `at` is never late, and early by at most START_SLACK_MS. */
export function parsePs(out: string, now: number): Proc[] {
  return out.split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(l)
    if (!m) return []
    const [pid, ppid, pgid, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0)) as number[]
    return [{ pid: pid!, ppid: ppid === 1 && pgid !== pid ? pgid! : ppid!, at: now - (((d! * 24 + h!) * 60 + mi!) * 60 + s! + 1) * 1000 }]
  })
}

/** Windows: the live registered pids plus every process created since its root registered whose parent chain reaches it,
 *  null without a snapshot. `snapshot` lines are "pid ppid CreationDate" (WMI). A root whose pid now belongs to a newer
 *  process was reused: neither it nor its children are touched. */
export function winTree(roots: Map<number, number>, snapshot: string): number[] | null {
  const procs = parseWmi(snapshot)
  return procs.length ? treeOf(roots, procs) : null
}
/** How early `at` may be. macOS subtracts whole seconds from whole seconds, so its ages may also be one second too long. */
export const START_SLACK_MS = process.platform === 'darwin' ? 2000 : 1000
export function treeOf(roots: Map<number, number>, procs: readonly Proc[], slackMs = 1000): number[] {
  const kids = new Map<number, Proc[]>()
  const born = new Map<number, number>()
  for (const p of procs) {
    born.set(p.pid, p.at)
    kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p])
  }
  const out = new Set<number>()
  for (const [root, since] of roots) {
    if ((born.get(root) ?? 0) > since) continue
    if (born.has(root)) out.add(root)
    // ponytail: 1 s slack for the IPC hop between spawn and registration; pid reuse inside it is the ceiling.
    // A child older than the process now holding its parent pid belongs to an earlier holder (reused pid): never ours.
    const walk = [root]
    for (let p; (p = walk.pop()) !== undefined; )
      for (const k of kids.get(p) ?? [])
        if (k.at >= Math.max(since - slackMs, born.get(p) ?? 0) && !out.has(k.pid)) out.add(k.pid), walk.push(k.pid)
  }
  return [...out]
}

const WMI = 'var e=new Enumerator(GetObject("winmgmts:").ExecQuery("SELECT ProcessId,ParentProcessId,CreationDate,Name FROM Win32_Process"));'
  + 'for(;!e.atEnd();e.moveNext()){var p=e.item();WScript.Echo(p.ProcessId+" "+p.ParentProcessId+" "+p.CreationDate+" "+String(p.Name).replace(/[^ -~]/g,"?"))}' // plain letters: one the console cannot write would end the list
/** Windows process list via cscript (WMI); '' when Windows Script Host is unavailable. */
function wmiSnapshot(): string {
  const f = path.join(os.tmpdir(), `reaper-${process.pid}.js`)
  try {
    fs.writeFileSync(f, WMI)
    return spawnSync('cscript', ['//nologo', '//E:jscript', f], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).stdout ?? ''
  } catch {
    return ''
  } finally {
    fs.rmSync(f, { force: true })
  }
}

/** How long this computer gets to tell what runs on it. Generous: it is slow exactly when it is busy, an answer cut off is asked
 *  for all over again, and nobody waits in front of it. */
export const TELL_MS = 20_000
/** Every process of this computer now; empty when the system does not tell, thrown when it took too long to. */
export async function processes(): Promise<Proc[]> {
  const run = promisify(execFile)
  const opts = { windowsHide: true, timeout: TELL_MS, maxBuffer: 8 << 20 }
  const none = (e: { killed?: boolean }): Proc[] => { if (e.killed) throw e; return [] }
  if (process.platform !== 'win32')
    return run('ps', ['-axo', 'pid=,ppid=,pgid=,etime='], opts).then((r) => parsePs(r.stdout, Date.now()), none)
  const f = path.join(os.tmpdir(), `processes-${randomUUID()}.js`)
  try {
    fs.writeFileSync(f, WMI)
    return parseWmi((await run('cscript', ['//nologo', '//E:jscript', f], opts)).stdout)
  } catch (e) {
    return none(e as { killed?: boolean })
  } finally {
    fs.rmSync(f, { force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === HERE && process.send) {
  const pids = new Map<number, number>() // pid -> when it registered
  process.on('message', (m: { add?: number; del?: number }) => {
    if (typeof m.add === 'number') pids.set(m.add, Date.now())
    if (typeof m.del === 'number') pids.delete(m.del)
  })
  process.on('SIGINT', () => {}) // only the channel decides
  process.on('disconnect', () => {
    const tree = process.platform === 'win32' && pids.size ? winTree(pids, wmiSnapshot()) : null
    if (!tree) for (const pid of pids.keys()) killPidTree(pid)
    else
      for (const pid of tree)
        try {
          process.kill(pid, 'SIGKILL')
        } catch {}
    process.exit(0)
  })
}
