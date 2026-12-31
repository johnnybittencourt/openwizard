import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import os from 'node:os'
import { test } from 'node:test'
import { lines, spawnCli } from './procs.js'
import { parsePs, startReaper, treeOf, winTree } from './reaper.js'

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
async function gone(pid: number, ms = 15_000) { // past the reaper's own 10 s WMI budget (slow under load)
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (!alive(pid)) return true
  return false
}
const SLEEP = ['-e', 'setTimeout(()=>{},60000)']
const PARENT = `const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});console.log(c.pid);setTimeout(()=>{},60000)`

test('disconnect kills registered trees; a pid whose del arrived and foreign processes are never touched', async () => {
  const r = startReaper()
  assert.ok(r.pid)
  const cli = spawnCli({ command: process.execPath, args: ['-e', PARENT] }, [], { cwd: os.tmpdir() }) // registered by spawnCli
  let grandchild = 0
  void lines(cli.stdout!, (l) => (grandchild = Number(l)))
  while (!grandchild) await new Promise((res) => setTimeout(res, 20))
  const foreign = spawn(process.execPath, SLEEP, { stdio: 'ignore' }) // never registered
  const released = spawn(process.execPath, SLEEP, { stdio: 'ignore' }) // registered, then del
  r.add(released.pid!)
  r.del(released.pid!)
  await new Promise((res) => setTimeout(res, 200)) // let the IPC messages land
  r.disconnect()
  try {
    assert.ok(await gone(cli.pid!), 'cli killed')
    assert.ok(await gone(grandchild), 'grandchild killed')
    assert.ok(await gone(r.pid!), 'reaper exited')
    assert.ok(alive(foreign.pid!), 'foreign process untouched')
    assert.ok(alive(released.pid!), 'released pid untouched')
  } finally {
    for (const p of [foreign, released, cli]) p.kill('SIGKILL')
  }
})

test('the reaper does not keep the engine process alive', async () => {
  // A node that starts a reaper and returns: it must exit on its own.
  const url = new URL('./reaper.js', import.meta.url).href
  const p = spawn(process.execPath, ['--input-type=module', '-e', `const { startReaper } = await import(${JSON.stringify(url)}); startReaper()`], { stdio: 'ignore' })
  const code = await new Promise((res) => {
    const t = setTimeout(() => (p.kill('SIGKILL'), res('hung')), 5000)
    p.on('exit', (c) => (clearTimeout(t), res(c)))
  })
  assert.equal(code, 0)
})

test('winTree: descendants of a registered pid, never a reused pid or an older process', () => {
  const t0 = Date.UTC(2026, 9, 29, 23, 0, 0) // 20:00 local at -180
  const row = (pid: number, ppid: number, secs: number) => `${pid} ${ppid} 202610292000${String(secs).padStart(2, '0')}.000000-180`
  const snap = [row(10, 1, 0), row(11, 10, 5), row(12, 11, 6), row(13, 99, 6), row(14, 10, 0), row(20, 1, 8), row(21, 20, 9), 'garbage'].join('\r\n')
  // 99 died (its child 13 is an orphan); 20 was reused by a process born after it registered; 14 predates the registration slack.
  const roots = new Map([[10, t0 + 2000], [99, t0 + 2000], [20, t0 + 2000]])
  assert.deepEqual(winTree(roots, snap)?.sort(), [10, 11, 12, 13])
  assert.equal(winTree(roots, ''), null, 'no WMI: the caller falls back to taskkill /T')
  // 777's real parent (an earlier pid 500) died; our CLI's child later took pid 500: 777 is not ours.
  const reused = '100 4 20261029095959.000000-180\n777 500 20261029103000.000000-180\n500 100 20261029110000.000000-180'
  assert.deepEqual(winTree(new Map([[100, Date.UTC(2026, 9, 29, 13, 0, 0)]]), reused)?.sort(), [100, 500])
})

test('parsePs: ages of every length; a process whose parent left still belongs to its group', () => {
  const now = Date.UTC(2026, 0, 10)
  const procs = parsePs(' 10 1 10 02:00\n 11 10 10 01:30\n 12 1 10 00:30\n 13 1 13 00:30\n 14 1 14 1-02:03:04\njunk\n', now)
  assert.deepEqual(procs.map((p) => [p.pid, p.ppid, (now - p.at) / 1000 - 1]), [[10, 1, 120], [11, 10, 90], [12, 10, 30], [13, 1, 30], [14, 1, 93_784]])
  assert.deepEqual(treeOf(new Map([[10, now - 60_000]]), procs), [10, 12], 'what started before is left out')
  assert.deepEqual(treeOf(new Map([[10, now - 29_500]]), procs), [10], 'macOS rounds an age up: its child seems 1.5 s older than it is')
  assert.deepEqual(treeOf(new Map([[10, now - 29_500]]), procs, 2000), [10, 12])
})
