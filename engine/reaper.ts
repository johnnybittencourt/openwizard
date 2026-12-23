// One reaper process per engine. The engine sends {add:pid} after each CLI spawn and {del:pid} when it exits.
// When the IPC channel drops (engine closed, crashed or killed without its tree), the reaper kills every
// registered tree and exits. It never touches a pid whose del arrived, so foreign processes stay untouched.
// Windows: the reaper breaks out of node's kill-on-close job (detached) so it outlives the engine, and finds a CLI's
// grandchildren by parent pid through WMI (cscript, no PowerShell): a detached grandchild still names its dead parent.
import { fork, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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

/** Windows: the live registered pids plus every process created since its root registered whose parent chain reaches it,
 *  null without a snapshot. `snapshot` lines are "pid ppid CreationDate" (WMI). A root whose pid now belongs to a newer
 *  process was reused: neither it nor its children are touched. */
export function winTree(roots: Map<number, number>, snapshot: string): number[] | null {
  const kids = new Map<number, { pid: number; at: number }[]>()
  const born = new Map<number, number>()
  for (const l of snapshot.split('\n')) {
    const m = /^(\d+) (\d+) (\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{3})\d*([+-]\d+)/.exec(l)
    if (!m) continue
    const [pid, ppid, y, mo, d, h, mi, s, ms, off] = m.slice(1).map(Number) as number[]
    const at = Date.UTC(y!, mo! - 1, d!, h!, mi!, s!, ms!) - off! * 60_000 // CreationDate is local time + offset in minutes
    born.set(pid!, at)
    kids.set(ppid!, [...(kids.get(ppid!) ?? []), { pid: pid!, at }])
  }
  if (!born.size) return null
  const out = new Set<number>()
  for (const [root, since] of roots) {
    if ((born.get(root) ?? 0) > since) continue
    if (born.has(root)) out.add(root)
    // ponytail: 1 s slack for the IPC hop between spawn and registration; pid reuse inside it is the ceiling.
    // A child older than the process now holding its parent pid belongs to an earlier holder (reused pid): never ours.
    const walk = [root]
    for (let p; (p = walk.pop()) !== undefined; )
      for (const k of kids.get(p) ?? [])
        if (k.at >= Math.max(since - 1000, born.get(p) ?? 0) && !out.has(k.pid)) out.add(k.pid), walk.push(k.pid)
  }
  return [...out]
}

const WMI = 'var e=new Enumerator(GetObject("winmgmts:").ExecQuery("SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process"));'
  + 'for(;!e.atEnd();e.moveNext()){var p=e.item();WScript.Echo(p.ProcessId+" "+p.ParentProcessId+" "+p.CreationDate)}'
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
