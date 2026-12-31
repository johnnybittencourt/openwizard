import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { aiServers, editorsHere, isDevServer, joined, openCommand, parseLsof, parseNetstat, localToolRoutes, scanLocalServers, stopServers } from './localtools.js'
import { DEFAULT_SETTINGS, MS } from './model.js'
import { accepted, chat, openTestEngine, tempDir, until } from './testkit.js'

test('netstat and lsof rows become local listeners; other hosts, other states and junk are dropped', () => {
  const win = [
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242',
    '  TCP    0.0.0.0:135            0.0.0.0:0              ABHÖREN         900',
    '  TCP    [::1]:3000             [::]:0                 LISTENING       777',
    '  TCP    192.168.0.5:8080       0.0.0.0:0              LISTENING       12',
    '  TCP    127.0.0.1:5173         127.0.0.1:60000        ESTABLISHED     4242',
    'Active Connections',
  ].join('\r\n')
  assert.deepEqual(parseNetstat(win), [{ port: 5173, pid: 4242 }, { port: 135, pid: 900 }, { port: 3000, pid: 777 }])
  const unix = ['p100', 'n*:8000', 'n[::1]:8001', 'p200', 'n10.0.0.2:9000', 'n127.0.0.1:9001'].join('\n')
  assert.deepEqual(parseLsof(unix), [{ port: 8000, pid: 100 }, { port: 8001, pid: 100 }, { port: 9001, pid: 200 }])
})

test('openCommand: an editor by its CLI (with the CLI wrapper args), the file manager by platform, nothing for an unknown id', () => {
  const find = (n: string) => (n === 'code' ? { command: '/bin/code', args: ['--wrapped'] } : null)
  assert.deepEqual(openCommand('vscode', '/work/app', 'linux', find), { command: '/bin/code', args: ['--wrapped', '/work/app'] })
  assert.equal(openCommand('cursor', '/work/app', 'linux', find), null)
  assert.equal(openCommand('nope', '/work/app', 'linux', find), null)
  assert.deepEqual(openCommand('files', 'C:\\work', 'win32', find), { command: 'explorer.exe', args: ['C:\\work'] })
  assert.equal(openCommand('files', '/w', 'darwin', find)?.command, 'open')
  assert.deepEqual(editorsHere((n) => (n === 'zeditor' || n === 'code' ? {} : null)).map((e) => e.id), ['vscode', 'zed'])
})

test('localServers: a listener that speaks HTTP is listed with its link, this engine\'s own port is not', async () => {
  const web = http.createServer((_q, r) => r.end('hi'))
  await new Promise<void>((ok) => web.listen(0, '127.0.0.1', ok))
  const port = (web.address() as { port: number }).port
  try {
    const fake = { listeners: async () => [{ port, pid: 7 }, { port: 1, pid: 7 }, { port: port + 1, pid: 8 }], names: async () => new Map([[7, 'node'], [8, 'Discord']]), procs: async () => [] }
    const found = await scanLocalServers([], fake)
    assert.deepEqual(found, [{ port, url: `http://localhost:${port}/`, name: 'node' }], 'only the dev program that speaks HTTP above the system ports')
  } finally {
    web.closeAllConnections()
    await new Promise<void>((ok) => web.close(() => ok()))
  }
})

test("a server an open AI started is told by its processes, answering or not; its connectors and other programs are not", async () => {
  const at = 1_000_000
  const fake = { listeners: async () => [51, 52, 53, 54, 55, 10].map((pid) => ({ port: 1 + pid * 1000, pid })),
    names: async () => new Map([51, 52, 53, 54, 55, 10].map((pid) => [pid, 'node'])),
    procs: async () => [
      { pid: 10, ppid: 1, at: at - 5_000 }, // the CLI, which listens itself
      { pid: 51, ppid: 40, at: at + 9_000 }, // its shell (40) already left
      { pid: 40, ppid: 10, at: at + 8_000 },
      { pid: 52, ppid: 10, at: at - 4_000 }, // a connector, started while the CLI opened
      { pid: 11, ppid: 10, at: at - 4_500 }, // the AI itself, when npm's starter opened it
      { pid: 55, ppid: 11, at: at + 9_000 },
      { pid: 53, ppid: 1, at: at + 9_000 }, // the person's own
      { pid: 54, ppid: 53, at: at + 9_500 },
    ] }
  const roots = [{ id: 's1', pid: 10, since: at }]
  assert.deepEqual(await aiServers(roots, fake), [{ port: 51_001, pid: 51 }, { port: 55_001, pid: 55 }])
  assert.deepEqual(await scanLocalServers(roots, fake), [51_001, 55_001].map((port) => ({ port, url: `http://localhost:${port}/`, name: 'node', owner: 's1' })))
  // Several chats idle at once, on a computer that tells the names with the processes: one look, and no other program asked.
  let looks = 0
  const named = { listeners: joined(async () => (looks++, fake.listeners())), procs: joined(async () => (looks++, (await fake.procs()).map((p) => ({ ...p, name: 'node' })))),
    names: async () => assert.fail('asked again for the names') }
  const all = await Promise.all(Array.from({ length: 5 }, () => aiServers(roots, named)))
  assert.deepEqual([looks, ...new Set(all.map((x) => x.map((y) => y.pid).join()))], [2, '51,55'])
  await aiServers(roots, named)
  assert.equal(looks, 4, 'an answer already given is not used again')
  assert.deepEqual(await aiServers(roots, { ...fake, procs: async () => [] }), [], 'the system does not tell: nothing is said to be the AI\'s')
})

test('on this computer: the server a process starts is found on [::1] too, and stopping it stops only that', async () => {
  const server = "const s=require('http').createServer((q,r)=>r.end('x'));s.on('error',()=>s.listen(0,'127.0.0.1'));s.on('listening',()=>console.log(s.address().port));s.listen(0,'::1')"
  const cli = spawn(process.execPath, ['-e', `console.log('up');process.stdin.once('data',()=>require('child_process').spawn(process.execPath,['-e',${JSON.stringify(server)}],{stdio:['ignore','inherit','ignore'],windowsHide:true}))`],
    { stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32', windowsHide: true })
  try {
    await once(cli.stdout, 'data')
    const root = { id: 's1', pid: cli.pid!, since: Date.now() }
    assert.deepEqual(await aiServers([root]), [])
    cli.stdin.write('go\n')
    const port = Number(String((await once(cli.stdout, 'data'))[0]))
    const mine = await aiServers([root])
    assert.deepEqual(mine.map((x) => x.port), [port])
    stopServers(mine)
    assert.deepEqual([await aiServers([root]), cli.exitCode], [[], null])
  } finally {
    cli.kill()
  }
})

test('isDevServer: dev runtimes yes, the rest of the machine no', () => {
  for (const n of ['node', 'Node', 'python3', 'python3.12', 'bun', 'java']) assert.ok(isDevServer(n), n)
  for (const n of ['Discord', 'System', 'svchost', 'Code', null]) assert.ok(!isDevServer(n), String(n))
})

/** A CLI that answers every message by starting a web server of its own, which outlives it when it leaves politely. */
const DEV_CLI = `const { spawn } = require('child_process'), rl = require('readline').createInterface({ input: process.stdin })
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const web = "const s=require('http').createServer((q,r)=>r.end('ok')).listen(0,'127.0.0.1',()=>require('fs').writeFileSync(process.argv[1],s.address().port+' '+process.pid))"
rl.on('line', (l) => {
  const m = JSON.parse(l)
  if (m.type !== 'user') return
  spawn(process.execPath, ['-e', web, process.argv[2]], { stdio: 'ignore', detached: true, windowsHide: true }).unref()
  say({ type: 'user', uuid: m.uuid, message: m.message })
  say({ type: 'assistant', message: { id: 'a' + m.uuid, role: 'assistant', content: [{ type: 'tool_use', id: 'u' + m.uuid, name: 'Bash', input: { command: 'npm run dev' } }] } })
  say({ type: 'result', subtype: 'success', result: 'ok', usage: {} })
})
rl.on('close', () => process.exit(0))`

test('whole engine: the server an AI left running survives its idle chat, is shown with it, can be stopped, and leaves with the app', async () => {
  const dir = tempDir()
  const cli = path.join(dir, 'cli.cjs'), out = path.join(dir, 'server')
  fs.writeFileSync(cli, DEV_CLI)
  const te = await openTestEngine({ bins: { claude: { command: process.execPath, args: [cli, out] } } as object })
  const route = (method: string, p: string, body?: unknown) => {
    const r = localToolRoutes.find((x) => x.method === method && x.path.test(p))!
    return r.run({ db: te.engine.db, engine: te.engine } as any, { socket: { remoteAddress: '127.0.0.1', localPort: 1 }, headers: {} } as any, new URL(p, 'http://x'), r.path.exec(p)!, body)
  }
  const answers = (port: number) => fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), () => null)
  const live = () => [...te.engine.live.values()][0]
  let id = ''
  const leave = async (rest = true) => {
    fs.rmSync(out, { force: true })
    accepted(te.cmd('message.send', { conversationId: id, messageId: randomUUID(), text: 'rode o site' }))
    await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').includes(' ') && live()?.state === 'idle', 'the server is up and the turn over', 15_000)
    if (!rest) return Number(fs.readFileSync(out, 'utf8').split(' ')[0])
    te.advance(DEFAULT_SETTINGS.idleCloseMs)
    await until(() => !!live()?.kept, 'the chat stays open for its server', 15_000)
    return Number(fs.readFileSync(out, 'utf8').split(' ')[0])
  }
  try {
    await chat(te)
    id = 'c1'
    const port = await leave()
    assert.equal(await answers(port), 'ok')
    const { servers } = (await route('GET', '/api/servers')).body as { servers: { port: number; by?: { conversationId: string } }[] }
    assert.equal(servers.find((s) => s.port === port)?.by?.conversationId, id)
    const other = http.createServer((_q, r) => r.end('mine')).listen(0, '127.0.0.1')
    await once(other, 'listening')
    const theirs = (other.address() as { port: number }).port
    assert.equal((await route('POST', '/api/servers/stop', { port: theirs })).status, 404, "a program the AI did not start is not the app's to stop")
    assert.equal(await answers(theirs), 'mine')
    other.closeAllConnections()
    other.close()
    assert.equal((await route('POST', '/api/servers/stop', { port })).status, 200)
    assert.equal(await answers(port), null)
    assert.ok(live()?.session, 'only the server stops')
    te.advance(2_000)
    await until(() => te.engine.live.size === 0, 'nothing left to stay for', 15_000)
    const last = await leave(false) // the app closes before the chat went idle long enough
    await te.engine.close()
    assert.equal(await answers(last), null)
  } finally {
    await te.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
  }
})
