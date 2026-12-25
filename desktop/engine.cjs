// The engine as a child process: start it, wait for its "listening" line, stop it with its whole tree.
// Shared by the desktop shell (main.cjs) and the UI smoke (tests/ui/smoke.cjs).
const { spawn, spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const brand = require('../shared/brand.json')
const { format } = require('../dist/shared/i18n/index.js')

const READY = /^listening (http:\/\/127\.0\.0\.1:\d+)\r?\n/m
const COPYING = /^copying data\r?\n/m // a copy, a restore or a change of the database: it blocks the engine, for minutes with a lot of data

/**
 * Runs `script` with this executable as Node (ELECTRON_RUN_AS_NODE; plain Node ignores it). We hold its stdin: closing it
 * (stopEngine, or this process dying) makes the engine shut down cleanly by itself. Resolves { child, url, token } on
 * the listening line ("copying data" before it calls onCopy and lifts the time limit: killed halfway, the work would start from zero every time), with the per-launch API token handed to the engine in its env (ADR-039); rejects with a reason in `lang` (err.detail = the engine's last stderr) if it exits or stays silent.
 */
function startEngine(script, { env = {}, timeout = 15_000, onOutput, onCopy, lang = 'pt-BR' } = {}) {
  const token = randomBytes(32).toString('base64url')
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1', [`${brand.envPrefix}_STDIN_LIFELINE`]: '1', [`${brand.envPrefix}_TOKEN`]: token },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'], // ipc: the engine asks the shell to look at a page (engine/browse.ts)
    windowsHide: true,
  })
  child.stdin.on('error', () => {}) // EPIPE once the engine is gone
  return new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    let done = false
    let copying = false
    const fail = (key, vars) => {
      if (done) return
      done = true
      clearTimeout(timer)
      void stopEngine(child, 2000)
      reject(Object.assign(new Error(format(lang, key, vars)), { detail: err.slice(-2000) }))
    }
    const timer = setTimeout(() => fail('error.engineTimeout', { s: Math.round(timeout / 1000) }), timeout)
    // Always drained: a full pipe would block the engine.
    child.stdout.on('data', (d) => {
      onOutput?.(d)
      if (done) return
      out += d
      if (!copying && COPYING.test(out)) {
        copying = true
        clearTimeout(timer)
        onCopy?.()
      }
      const m = READY.exec(out)
      if (!m) return
      done = true
      clearTimeout(timer)
      resolve({ child, url: m[1], token })
    })
    child.stderr.on('data', (d) => {
      onOutput?.(d)
      err = (err + d).slice(-4000)
    })
    child.on('error', (e) => fail('error.engineSpawn', { reason: e.message }))
    child.on('exit', (code, signal) => fail('error.engineExited', { code: code ?? signal }))
  })
}

/**
 * startEngine on the port saved in `portFile`, so the page keeps its origin (and its localStorage) across launches.
 * A random port when there is none yet or that one fails (taken by something else). `onMove(old, new)` then carries the
 * page's storage to the new address; the new port is saved once that worked, so a failure leaves the old one to try next time.
 */
async function startOnSavedPort(script, portFile, opts = {}) {
  const at = (port) => startEngine(script, { ...opts, env: { ...opts.env, [`${brand.envPrefix}_PORT`]: String(port) } })
  let saved = 0
  try {
    saved = Number(fs.readFileSync(portFile, 'utf8'))
  } catch {
    // first run
  }
  const started = (saved > 0 && saved < 65536 && (await at(saved).catch(() => null))) || (await at(0))
  const port = new URL(started.url).port
  try {
    if (saved > 0 && saved < 65536 && port !== String(saved)) await opts.onMove?.(`http://127.0.0.1:${saved}`, new URL(started.url).origin)
    if (port !== String(saved)) fs.writeFileSync(portFile, port)
  } catch {
    // unsaved: the next launch tries the old port, or picks one again
  }
  return started
}

/** How long to wait before starting again an engine that died by itself, given when it did before; null = it keeps dying, a person decides. */
const restartDelay = (exits, now) => [1_000, 5_000, 15_000][exits.filter((t) => now - t < 5 * 60_000).length] ?? null

/** Closing now would cut an AI at work. Never asked while the computer shuts down or in an automatic run: nobody would answer. */
const askBeforeClose = ({ busy, quitting, shuttingDown, automatic }) => Boolean(busy && !quitting && !shuttingDown && !automatic)

/** Ends the engine: closes its stdin (it shuts down cleanly), then after `wait` ms kills the tree (taskkill /T /F, or SIGKILL). */
function stopEngine(child, wait = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const kill = () => {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
      else child.kill('SIGKILL')
    }
    const timer = setTimeout(() => (kill(), setTimeout(resolve, 500)), wait)
    child.once('exit', () => (clearTimeout(timer), resolve()))
    child.stdin.end()
  })
}

module.exports = { askBeforeClose, restartDelay, startEngine, startOnSavedPort, stopEngine }
