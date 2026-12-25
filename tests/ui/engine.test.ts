// desktop/engine.cjs against tiny fake engines: ready line (split across writes), early exit, silence, stop, saved port.
// Then the real built engine: the per-launch API token (ADR-039).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const require = createRequire(import.meta.url)
// dist/tests/ui -> repo root
const { askBeforeClose, restartDelay, startEngine, startOnSavedPort, stopEngine } = require(path.join(import.meta.dirname, '..', '..', '..', 'desktop', 'engine.cjs'))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-test-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))
// What the real engine does with OPENWIZARD_STDIN_LIFELINE=1: stdin EOF = shut down cleanly.
const LIFELINE = `process.stdin.on('end', () => process.exit(0)).resume()\n`
const fake = (name: string, code: string): string => {
  const file = path.join(dir, `${name}.cjs`)
  fs.writeFileSync(file, code)
  return file
}

test('an engine that dies comes back after 1, 5 and 15 s, then waits for a person until 5 quiet minutes passed', () => {
  const t = 1_000_000
  assert.deepEqual([[], [t], [t, t + 2_000], [t, t + 2_000, t + 9_000]].map((x) => restartDelay(x, t + 60_000)), [1_000, 5_000, 15_000, null])
  assert.equal(restartDelay([t, t + 2_000, t + 9_000], t + 9_000 + 5 * 60_000), 1_000)
})

test('closing asks only while an AI works, never when quitting, shutting down or in an automatic run', () => {
  assert.equal(askBeforeClose({ busy: true }), true)
  assert.equal(askBeforeClose({ busy: false }), false)
  for (const k of ['quitting', 'shuttingDown', 'automatic']) assert.equal(askBeforeClose({ busy: true, [k]: true }), false, k)
})

test('resolves on the listening line, even split across writes, and stops the engine', async () => {
  const script = fake('ok', LIFELINE + `process.stdout.write('booting\\nlistening http://127.0.0.1:12')
setTimeout(() => process.stdout.write('345\\n'), 50)
setInterval(() => {}, 1000)`)
  const { child, url } = await startEngine(script)
  assert.equal(url, 'http://127.0.0.1:12345')
  assert.equal(child.exitCode, null)
  await stopEngine(child)
  assert.equal(child.exitCode, 0, 'closing stdin let it exit by itself')
})

test('stop closes stdin first; an engine that ignores it is killed after the wait', async () => {
  const mark = path.join(dir, 'lifeline')
  const clean = fake('clean', `process.stdin.on('end', () => {
  require('fs').writeFileSync(${JSON.stringify(mark)}, String(process.env.OPENWIZARD_STDIN_LIFELINE))
  process.exit(0)
}).resume()
process.stdout.write('listening http://127.0.0.1:1\\n')
setInterval(() => {}, 1000)`)
  const a = await startEngine(clean)
  await stopEngine(a.child)
  assert.equal(fs.readFileSync(mark, 'utf8'), '1')
  const deaf = fake('deaf', `process.stdout.write('listening http://127.0.0.1:1\\n')
setInterval(() => {}, 1000)`)
  const b = await startEngine(deaf)
  const t0 = Date.now()
  await stopEngine(b.child, 300)
  assert.ok(b.child.exitCode !== 0 && Date.now() - t0 >= 250, 'killed, not exited')
})

test('rejects with the reason and stderr when the engine exits first', async () => {
  const script = fake('dies', `console.error('Porta em uso'); process.exit(3)`)
  await assert.rejects(startEngine(script), (err: Error & { detail: string }) => {
    assert.match(err.message, /fechou \(código 3\)\. Clique em Tentar de novo/)
    assert.match(err.detail, /Porta em uso/)
    return true
  })
})

test('rejects and kills an engine that never says it is listening', async () => {
  const pidFile = path.join(dir, 'silent.pid')
  const script = fake('silent', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
process.stdout.write('listening http://127.0.0.1:1')
setInterval(() => {}, 1000)`)
  await assert.rejects(startEngine(script, { timeout: 3000 }) /* node itself can take >500 ms to start on a loaded machine */, /não respondeu/)
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  for (let i = 0; i < 60 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100))
  assert.equal(alive(pid), false)
})

test('an engine copying or changing data before it opens is never cut by the clock, and says so once', async () => {
  const script = fake('copying', LIFELINE + `process.stdout.write('copying data\\n')
setTimeout(() => process.stdout.write('listening http://127.0.0.1:7777\\n'), 4000)
setInterval(() => {}, 1000)`)
  let copies = 0
  const { child, url } = await startEngine(script, { timeout: 3000, copyTimeout: 100 /* the old second limit */, onCopy: () => copies++ })
  await stopEngine(child)
  assert.deepEqual([url, copies], ['http://127.0.0.1:7777', 1])
})

test('keeps the saved port between launches; a taken one gets a new port, saved', async () => {
  const portFile = path.join(dir, 'port')
  const busy = path.join(dir, 'busy')
  // Port 0 = "pick one": 5555, or 6666 once 5555 is taken.
  const script = fake('ports', LIFELINE + `const fs = require('fs')
const p = process.env.OPENWIZARD_PORT
if (p === '5555' && fs.existsSync(${JSON.stringify(busy)})) process.exit(1)
process.stdout.write('listening http://127.0.0.1:' + (p !== '0' ? p : fs.existsSync(${JSON.stringify(busy)}) ? 6666 : 5555) + '\\n')
setInterval(() => {}, 1000)`)
  const launch = async () => {
    const { child, url } = await startOnSavedPort(script, portFile)
    await stopEngine(child)
    return url
  }
  assert.equal(await launch(), 'http://127.0.0.1:5555')
  assert.equal(fs.readFileSync(portFile, 'utf8'), '5555')
  assert.equal(await launch(), 'http://127.0.0.1:5555')
  fs.writeFileSync(busy, '')
  // The page's storage goes with it; when that fails the old port stays saved, so nothing is orphaned.
  const { child } = await startOnSavedPort(script, portFile, { onMove: () => Promise.reject(new Error('x')) })
  await stopEngine(child)
  assert.equal(fs.readFileSync(portFile, 'utf8'), '5555')
  assert.equal(await launch(), 'http://127.0.0.1:6666')
  assert.equal(fs.readFileSync(portFile, 'utf8'), '6666')
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('the real engine: per-launch token from the launcher, 401 without it, never printed (ADR-039)', async () => {
  const main = path.join(import.meta.dirname, '..', '..', 'engine', 'main.js') // dist/engine/main.js
  const env = { OPENWIZARD_HOME: path.join(dir, 'home-desktop'), OPENWIZARD_PORT: '0' }
  let out = ''
  const { child, url, token } = await startEngine(main, { env, onOutput: (d: Buffer) => (out += d) })
  try {
    assert.match(token, /^[\w-]{43}$/)
    assert.equal((await fetch(`${url}/api/state`)).status, 401)
    assert.equal((await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${token}x` } })).status, 401)
    assert.equal((await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${token}` } })).status, 200)
  } finally {
    await stopEngine(child)
  }
  assert.ok(!out.includes(token) && !out.includes('#token='), `the token reached the output: ${out}`)
  const again = await startEngine(main, { env })
  await stopEngine(again.child)
  assert.notEqual(again.token, token, 'a new token every launch')
})

test('the real engine alone (browser): prints a one-time URL with the token in the fragment', async () => {
  const main = path.join(import.meta.dirname, '..', '..', 'engine', 'main.js')
  const child = spawn(process.execPath, [main], {
    env: { ...process.env, OPENWIZARD_HOME: path.join(dir, 'home-browser'), OPENWIZARD_PORT: '0', OPENWIZARD_STDIN_LIFELINE: '1', OPENWIZARD_TOKEN: undefined },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  try {
    let out = ''
    const m = await new Promise<RegExpExecArray>((resolve, reject) => {
      child.stdout.on('data', (d) => {
        const r = /^open (http:\/\/127\.0\.0\.1:\d+)\/#token=([\w-]{43})\r?\n/m.exec((out += d))
        if (r) resolve(r)
      })
      child.on('exit', () => reject(new Error(out)))
    })
    assert.ok(!/[?&]token=/.test(out), 'never in a query')
    assert.equal((await fetch(`${m[1]}/api/state`, { headers: { authorization: `Bearer ${m[2]}` } })).status, 200)
    assert.equal((await fetch(`${m[1]}/api/state`)).status, 401)
  } finally {
    await stopEngine(child)
  }
})
