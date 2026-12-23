import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { startServer } from './server.js'

type Res = { status: number; headers: http.IncomingHttpHeaders; body: string }

// Raw http.request: fetch would normalize the path and forbid a custom Host.
const get = (port: number, p: string, host = `127.0.0.1:${port}`, method = 'GET'): Promise<Res> =>
  new Promise((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port, path: p, method, headers: { host } }, (res) => {
        let body = ''
        res.setEncoding('utf8').on('data', (c: string) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      })
      .on('error', reject)
      .end()
  })

test('engine server', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-srv-'))
  const ui = path.join(root, 'ui')
  fs.mkdirSync(path.join(ui, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>shell</title>')
  fs.writeFileSync(path.join(ui, 'assets', 'app.js'), 'console.log(1)')
  fs.writeFileSync(path.join(ui, 'assets', 'index-CAtA_-rF.js'), 'console.log(2)')
  fs.writeFileSync(path.join(root, 'secret.json'), '{"secret":"SECRET"}')
  const { server, port } = await startServer({ port: 0, uiDir: ui })
  t.after(() => {
    server.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const health = await get(port, '/api/health')
  assert.equal(health.status, 200)
  assert.equal(JSON.parse(health.body).ok, true)
  assert.match(JSON.parse(health.body).version, /^\d+\.\d+\.\d+/)
  assert.equal(health.headers['x-content-type-options'], 'nosniff')
  assert.equal(health.headers['referrer-policy'], 'no-referrer')

  const missing = await get(port, '/api/x')
  assert.equal(missing.status, 404)
  assert.deepEqual(JSON.parse(missing.body), { error: 'not_found' })

  for (const p of ['/', '/chat/123', '/configuracoes/aparencia']) {
    const r = await get(port, p)
    assert.equal(r.status, 200, p)
    assert.match(r.body, /shell/)
    assert.match(String(r.headers['content-type']), /^text\/html/)
    assert.match(String(r.headers['content-security-policy']), /default-src 'self'.*frame-ancestors 'none'/)
  }

  const js = await get(port, '/assets/app.js')
  assert.equal(js.status, 200)
  assert.match(String(js.headers['content-type']), /^text\/javascript/)
  assert.equal(js.headers['cache-control'], undefined, 'no hash in the name: its content may change')
  assert.equal((await get(port, '/assets/index-CAtA_-rF.js')).headers['cache-control'], 'public, max-age=31536000, immutable')
  assert.equal((await get(port, '/')).headers['cache-control'], 'no-cache')
  assert.equal((await get(port, '/assets/gone-CAtA_-rF.js')).headers['cache-control'], undefined, 'a missing file is never remembered')
  assert.equal((await get(port, '/assets/nope.js')).status, 404)
  assert.equal((await get(port, '/', `127.0.0.1:${port}`, 'POST')).status, 405)
  assert.equal((await get(port, '/', `127.0.0.1:${port}`, 'HEAD')).body, '')

  for (const p of [
    '/..%2fsecret.json',
    '/..%2f..%2fpackage.json',
    '/%2e%2e/secret.json',
    '/%2e%2e%2fsecret.json',
    '/../secret.json',
    '/..\\secret.json',
    '/..%5csecret.json',
    '/%2e%2e%5csecret.json',
    '/assets/..%2f..%2fsecret.json',
    '/index.html%00.js',
    '/%E0%A4%A',
  ]) {
    const r = await get(port, p)
    assert.ok(r.status === 404 || r.status === 400, `${p} -> ${r.status}`)
    assert.doesNotMatch(r.body, /SECRET|"name"/, p)
  }

  for (const host of ['evil.com', `evil.com:${port}`, `127.0.0.1:${port + 1}`, 'localhost']) {
    const r = await get(port, '/api/health', host)
    assert.equal(r.status, 403, host)
  }
  assert.equal((await get(port, '/api/health', `localhost:${port}`)).status, 200)
})

test('missing ui dir: static 404, health works', async (t) => {
  const { server, port } = await startServer({ port: 0, uiDir: path.join(os.tmpdir(), 'engine-no-ui-here') })
  t.after(() => server.close())
  assert.equal((await get(port, '/')).status, 404)
  assert.equal((await get(port, '/api/health')).status, 200)
})
