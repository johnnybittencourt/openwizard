import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { editorsHere, isDevServer, openCommand, parseLsof, parseNetstat, scanLocalServers } from './localtools.js'

test('netstat and lsof rows become local listeners; other hosts, other states and junk are dropped', () => {
  const win = [
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       900',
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
    const fake = { listeners: async () => [{ port, pid: 7 }, { port: 1, pid: 7 }, { port: port + 1, pid: 8 }], names: async () => new Map([[7, 'node'], [8, 'Discord']]) }
    const found = await scanLocalServers(fake)
    assert.deepEqual(found, [{ port, url: `http://localhost:${port}/`, name: 'node' }], 'only the dev program that speaks HTTP above the system ports')  } finally {
    web.closeAllConnections()
    await new Promise<void>((ok) => web.close(() => ok()))
  }
})

test('isDevServer: dev runtimes yes, the rest of the machine no', () => {
  for (const n of ['node', 'Node', 'python3', 'python3.12', 'bun', 'java']) assert.ok(isDevServer(n), n)
  for (const n of ['Discord', 'System', 'svchost', 'Code', null]) assert.ok(!isDevServer(n), String(n))
})
