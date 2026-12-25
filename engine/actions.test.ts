// Project actions: the scripts list, the package manager by lockfile, runs with real npm (no shell of ours), the
// redacted output ring, stop and close killing the whole tree, and GET as the truth after an engine restart.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { HttpError, readJson, type RouteCtx } from './api.js'
import { actionRoutes, createActions, npmCli, pmOf, scriptsOf } from './actions.js'
import { cpHarness } from './gitkit.js'
import type { ActionView } from './model.js'
import { findCli } from './procs.js'
import { accepted, alive, chat, rows, run, tempDir, until } from './testkit.js'

const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4)}`
/** A folder with a package.json and the little scripts the tests run. */
function project(scripts: Record<string, string>, files: Record<string, string> = {}): string {
  const dir = tempDir('actions-')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', private: true, scripts }))
  fs.writeFileSync(path.join(dir, 'hang.cjs'), `require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000)\n`)
  fs.writeFileSync(path.join(dir, 'hello.cjs'), `console.log('oi'); console.error('${TOKEN}'); process.exit(3)\n`)
  fs.writeFileSync(path.join(dir, 'big.cjs'), `process.stdout.write('y'.repeat(100000) + 'END')\n`)
  for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, k), v)
  return dir
}
const rm = (d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
const pidIn = (f: string) => (fs.existsSync(f) && fs.readFileSync(f, 'utf8') ? Number(fs.readFileSync(f, 'utf8')) : 0)

test('list: valid script names plus install, with the lockfile package manager; pm missing = disabled', () => {
  // '-g' and '--force' would reach the package manager as flags: left out (and refused by the routes).
  const dir = project({ dev: 'vite', 'test:unit': 'node x', 'bad name': 'x', install: 'node postinstall', 'é': 'x', build: 'tsc', '-g': 'x', '--force': 'x' })
  try {
    const hint: ActionView[] = []
    const a = createActions({ db: null as never, facts: { action: (_c, v) => void hint.push(v) }, find: () => ({ command: 'npm', args: [] }) })
    assert.deepEqual(a.list('c1', dir).map((x) => [x.name, x.command, x.state]), [['dev', 'npm run dev', 'idle'], ['test:unit', 'npm run test:unit', 'idle'],
      ['build', 'npm run build', 'idle'], ['install', 'npm install', 'idle']])
    for (const [lock, pm] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun']] as const) {
      const d = project({ dev: 'x' }, { [lock]: '' })
      assert.equal(pmOf(d), pm, lock)
      assert.equal(a.list('c1', d)[0]!.command, `${pm} run dev`)
      rm(d)
    }
    const none = createActions({ db: null as never, facts: { action: () => {} }, find: () => null })
    assert.ok(none.list('c1', dir).every((x) => x.disabled === 'pm_missing'))
    assert.deepEqual(none.run('c1', dir, 'dev'), { error: 'pm_missing' })
    assert.deepEqual(a.run('c1', dir, 'nope'), { error: 'not_found' })
    assert.equal(hint.length, 0)
    fs.writeFileSync(path.join(dir, 'package.json'), '{ not json')
    assert.deepEqual(a.list('c1', dir), [])
    assert.equal(scriptsOf(path.join(dir, 'missing')), null)
  } finally {
    rm(dir)
  }
})

test('run with real npm: output paged and redacted, exit code, hints on start and exit; the routes', async () => {
  assert.ok(findCli('npm') ?? npmCli(), 'npm is next to node')
  const dir = project({ hello: 'node hello.cjs', big: 'node big.cjs' })
  const h = await cpHarness()
  try {
    const conv = h.conv(dir)
    const hint: ActionView[] = []
    const actions = createActions({ db: h.db, facts: { action: (_c, v) => void hint.push(v) } })
    const ctx = { db: h.db, engine: null as never, now: () => Date.now(), git: h.git, cp: h.cp, rewinder: h.rewinder, actions, bins: { gh: null },
      dirs: { data: h.dirs.data, chats: h.dirs.chats, worktrees: h.dirs.worktrees } } satisfies RouteCtx
    const call = async (method: 'GET' | 'POST', p: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const url = new URL(`http://127.0.0.1${p}`)
      const r = actionRoutes.find((x) => x.method === method && x.path.test(url.pathname))!
      const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } }) as never
      try {
        return (await r.run(ctx, req, url, r.path.exec(url.pathname)!, method === 'POST' ? await readJson(req) : undefined)) as { status: number; body: any }
      } catch (e) {
        if (e instanceof HttpError) return { status: e.status, body: { error: e.code } }
        throw e
      }
    }
    const base = `/api/conversations/${conv}/actions`
    assert.deepEqual((await call('GET', base)).body.map((x: ActionView) => x.name), ['hello', 'big', 'install'])
    const started = await call('POST', `${base}/hello/run`, {})
    assert.equal(started.status, 200, JSON.stringify(started.body))
    assert.equal(started.body.state, 'running')
    assert.equal(started.body.command, 'npm run hello')
    await until(() => actions.list(conv, dir)[0]!.state === 'exited', 'hello exits')
    const out = await call('GET', `${base}/hello/output?after=0`)
    assert.match(out.body.text, /oi/)
    assert.ok(!out.body.text.includes(TOKEN), 'redacted on read')
    assert.match(out.body.text, /<redacted>/)
    assert.equal(out.body.action.code, 3)
    assert.deepEqual((await call('GET', `${base}/hello/output?after=${out.body.next}`)).body.text, '', 'nothing new after next')
    assert.deepEqual(hint.map((x) => x.state), ['running', 'exited'])
    assert.equal((await call('POST', `${base}/hello/run`, { })).status, 200, 'runs again after it ended')
    await until(() => actions.list(conv, dir)[0]!.state === 'exited', 'hello exits again')

    // The ring keeps the last 64 KiB: an old cursor gets what is left; paging continues from next.
    assert.equal((await call('POST', `${base}/big/run`, {})).status, 200)
    await until(() => actions.list(conv, dir)[1]!.state === 'exited', 'big exits')
    const big = await call('GET', `${base}/big/output?after=0`)
    assert.equal(big.body.text.length, 65_536)
    assert.ok(big.body.text.endsWith('END'))
    assert.ok(big.body.next > 100_000)

    assert.equal((await call('POST', `${base}/a%20b/run`, {})).body.error, 'bad_name')
    assert.equal((await call('POST', `${base}/--force/run`, {})).body.error, 'bad_name', 'never a flag')
    assert.equal((await call('POST', `${base}/nope/run`, {})).status, 404)
    assert.equal((await call('GET', `${base}/never/output`)).status, 404)
    assert.equal((await call('GET', '/api/conversations/nope/actions')).status, 404)
    assert.equal((await call('POST', `${base}/hello/run`)).status, 400, 'a JSON body is required')
  } finally {
    await h.close()
    rm(dir)
  }
})

test('stop kills the whole tree; at most 4 at once per conversation; stopAll on close', async () => {
  const pids = ['p1', 'p2', 'p3', 'p4', 'p5'].map((n) => path.join(tempDir('pid-'), n))
  const scripts = Object.fromEntries(pids.map((f, i) => [`hang${i + 1}`, `node hang.cjs ${JSON.stringify(f)}`]))
  const dir = project(scripts)
  const actions = createActions({ db: null as never, facts: { action: () => {} } })
  try {
    assert.equal((actions.run('c1', dir, 'hang1') as ActionView).state, 'running')
    await until(() => pidIn(pids[0]!) > 0, 'hang1 started')
    const grandchild = pidIn(pids[0]!) // node under npm (and a shell on Windows)
    assert.deepEqual(actions.run('c1', dir, 'hang1'), { error: 'running' })
    const stopped = await actions.stop('c1', 'hang1')
    assert.deepEqual([stopped!.state, stopped!.code], ['stopped', null])
    await until(() => !alive(grandchild), 'the script itself is gone')

    for (const n of ['hang2', 'hang3', 'hang4', 'hang5']) assert.equal((actions.run('c1', dir, n) as ActionView).state, 'running')
    assert.deepEqual(actions.run('c1', dir, 'hang1'), { error: 'too_many' })
    assert.equal((actions.run('c2', dir, 'hang1') as ActionView).state, 'running', 'another conversation has its own 4')
    await until(() => pids.slice(1).every((f) => pidIn(f) > 0), 'all started')
    const live = pids.slice(1).map(pidIn)
    actions.stopAll()
    await until(() => live.every((p) => !alive(p)), 'stopAll killed every tree')
  } finally {
    actions.stopAll()
    rm(dir)
    for (const f of pids) rm(path.dirname(f))
  }
})

test('a command that leaves a server behind: the time limit ends the server too', { skip: process.platform === 'win32' && 'process groups are POSIX' }, async () => {
  const dir = tempDir('actions-')
  const held = new Set<number>()
  const actions = createActions({ db: null as never, facts: { action: () => {} }, reaper: { add: (p) => void held.add(p), del: (p) => void held.delete(p) } })
  try {
    const r = await actions.runCommand('c1', dir, 'sleep 30 & echo $!', { timeoutMs: 500 })
    assert.ok('output' in r && r.timedOut)
    const pid = Number(r.output)
    assert.ok(pid > 0)
    await until(() => !alive(pid), 'the background child is gone')
    // A child in its own group keeps the pipes open: the shell's pid, free to be reused, is not kept to be killed later.
    fs.writeFileSync(path.join(dir, 'away.cjs'), `require('child_process').spawn('sleep', ['5'], { detached: true, stdio: 'inherit' }).unref()\n`)
    const away = await actions.runCommand('c1', dir, `"${process.execPath}" away.cjs`, { timeoutMs: 2_000 })
    assert.ok('output' in away && away.timedOut)
    assert.equal(held.size, 0)
  } finally {
    actions.stopAll()
    rm(dir)
  }
})

test('deleting a chat stops what it was running, and nothing of another chat', async () => {
  await run({}, async (te) => {
    const dirs = [await chat(te), await chat(te, { conversationId: 'c2', create: false })]
    const pid = (c: string) => path.join(te.dir, `${c}.pid`)
    const actions = te.engine.kit!.actions
    for (const [i, c] of ['c1', 'c2'].entries()) {
      fs.writeFileSync(path.join(dirs[i]!, 'package.json'), JSON.stringify({ scripts: { dev: `node hang.cjs ${JSON.stringify(pid(c))}` } }))
      fs.writeFileSync(path.join(dirs[i]!, 'hang.cjs'), `require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000)\n`)
      assert.equal((actions.run(c, dirs[i]!, 'dev') as ActionView).state, 'running')
    }
    const command = actions.runCommand('c1', dirs[0]!, `node hang.cjs ${JSON.stringify(pid('cmd'))}`, { timeoutMs: 60_000 })
    await until(() => ['c1', 'c2', 'cmd'].every((c) => pidIn(pid(c)) > 0), 'all started')
    accepted(te.cmd('conversation.delete', { conversationId: 'c1' }))
    await until(() => !alive(pidIn(pid('c1'))) && !alive(pidIn(pid('cmd'))), 'the deleted chat runs nothing')
    await until(() => actions.list('c1', dirs[0]!)[0]!.state === 'stopped', 'shown as stopped')
    await command
    assert.equal(alive(pidIn(pid('c2'))), true)
  })
})

test('the engine kills running actions on close, and GET is the truth after the restart', async () => {
  await run({}, async (te) => {
    const cwd = await chat(te)
    const pid = path.join(te.dir, 'hang.pid')
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { dev: `node hang.cjs ${JSON.stringify(pid)}` } }))
    fs.writeFileSync(path.join(cwd, 'hang.cjs'), `require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000)\n`)
    const kit = te.engine.kit!
    assert.equal((kit.actions.run('c1', cwd, 'dev') as ActionView).state, 'running')
    await until(() => pidIn(pid) > 0, 'dev started')
    assert.equal(rows(te, `SELECT 1 FROM events WHERE type = 'action.changed'`).length, 1, 'a hint on start')
    await te.restart()
    await until(() => !alive(pidIn(pid)), 'killed on close')
    assert.deepEqual(te.engine.kit!.actions.list('c1', cwd).map((a) => [a.name, a.state]), [['dev', 'idle'], ['install', 'idle']])
  })
})
