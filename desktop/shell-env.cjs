// macOS opens an app from the Finder with PATH=/usr/bin:/bin:/usr/sbin:/sbin: Homebrew, nvm and what the AIs run (node, gh, git
// tools) are missing. Ask the person's login shell for what a terminal would have.
const { spawn } = require('node:child_process')
const os = require('node:os')

const NAMES = ['PATH', 'SSH_AUTH_SOCK']
const mark = (name, end) => `__OW_${name}_${end ? 'END' : 'START'}__`
// Startup files may print anything, so each value is read from between its own marks.
const COMMAND = NAMES.map((n) => `printf '%s\\n' '${mark(n)}'; printenv ${n}; printf '%s\\n' '${mark(n, true)}'`).join('; ')

function readMarked(out) {
  const env = {}
  for (const n of NAMES) {
    const from = out.lastIndexOf(`${mark(n)}\n`), to = out.lastIndexOf(mark(n, true))
    const v = from >= 0 && to > from ? out.slice(from + mark(n).length + 1, to).trim() : ''
    if (v) env[n] = v
  }
  return env
}
const mergePath = (...lists) => [...new Set(lists.flatMap((l) => (l ?? '').split(':')).filter(Boolean))].join(':')

/** One shell's answer; {} when it fails or takes longer than `ms` (a startup file that waits for input, say). */
function ask(shell, ms) {
  return new Promise((resolve) => {
    let out = ''
    // detached: an interactive shell must not reach for the terminal the app may have been started from.
    const p = spawn(shell, ['-ilc', COMMAND], { stdio: ['ignore', 'pipe', 'ignore'], detached: true })
    const done = () => (clearTimeout(timer), resolve(readMarked(out)))
    const timer = setTimeout(() => {
      try { process.kill(-p.pid, 'SIGKILL') } catch {}
      done()
    }, ms)
    p.stdout.on('data', (d) => (out += d))
    p.on('error', done)
    p.on('close', done)
  })
}

/** What to add to the engine's environment: nothing outside macOS. */
async function shellEnv({ platform = process.platform, env = process.env, shells, ms = 5000 } = {}) {
  if (platform !== 'darwin') return {}
  let login
  try { login = os.userInfo().shell } catch {}
  for (const shell of new Set(shells ?? [env.SHELL, login, '/bin/zsh'].filter(Boolean))) {
    const got = await ask(shell, ms)
    if (got.PATH) return { ...got, PATH: mergePath(got.PATH, env.PATH) }
  }
  return { PATH: mergePath(env.PATH, '/opt/homebrew/bin:/usr/local/bin') }
}

module.exports = { shellEnv, readMarked }
