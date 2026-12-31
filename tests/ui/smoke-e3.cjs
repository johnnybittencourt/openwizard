// E3 walkthrough ("work in sight") in the built app under Electron: steer and queue, questions, plan, activity band,
// Mudanças (diff, comments, preview), Editar a partir daqui, fork, worktree, the Git chip and project actions. A fake
// claude replays real recordings (no tokens); a shim writes files into the conversation folder at a given output line,
// so turns really change files and checkpoints/diffs/rewinds run on a real temp Git repo. Git config is isolated
// (GIT_CONFIG_GLOBAL/NOSYSTEM, HOME), the remote is a local bare repo and gh is engine/testbin/fake-gh.mjs: never the
// network, never the owner's repos or config. One step per row of the E3 test plan, a screenshot per step. Fails on any
// step error, console error, CSP violation, HTTP >= 400, or a request leaving the engine's origin.
// Usage: npm run test:ui (or, after `npm run build`: node tests/ui/smoke-e3.cjs). Output: OPENWIZARD_UI_OUT or <tmpdir>/openwizard-ui-e3
//   (e3-*.png and report-e3.json). OPENWIZARD_UI_ONLY=step1,step2 runs only those steps. OPENWIZARD_UI_REFS=<file.json>
//   ({step: [image paths]}, kept outside the repo) pairs each screenshot with the images it is compared with in the report.
// A closed stdout/stderr (parent gone) must not pop an EPIPE error dialog.
for (const s of [process.stdout, process.stderr]) s?.on?.('error', () => {})
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { spawn, spawnSync } = require('node:child_process')
const { randomUUID, createHash } = require('node:crypto')

process.env.OW_ONLY_FAKE_CLIS = '1' // never run, install or sign in to a real AI on the machine that runs the tour
const root = path.join(__dirname, '..', '..')
const OUT = path.resolve(process.env.OPENWIZARD_UI_OUT || path.join(os.tmpdir(), 'openwizard-ui-e3'))

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  require('./launch.cjs').launch(__filename, OUT, 'report-e3.json')
  return
}

const { app, BrowserWindow, nativeTheme, ipcMain } = require('electron')
const { startOnSavedPort, stopEngine } = require(path.join(root, 'desktop', 'engine.cjs'))
const brand = require(path.join(root, 'shared', 'brand.json'))
const url = (f) => require('node:url').pathToFileURL(path.join(root, 'dist', ...f.split('/'))).href

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), `${brand.id}-e3-`))
const BIN = path.join(HOME, 'fake-bin')
const GH = path.join(HOME, 'gh')
const REPO = path.join(HOME, 'demo')
const ORIGIN = path.join(HOME, 'origin.git')
const RECS = path.join(root, 'engine', 'providers', 'recordings')
const INLOG = path.join(BIN, 'inlog.jsonl')
const W = 1440
const H = 900
const SEEDS = ['mudancas-carregando', 'worktree-rascunho']
const NEEDS = { 'git-chip-commit-push': ['mudancas-carregando', 'worktree-rascunho'] } // steps whose conversations it opens
const ONLY = process.env.OPENWIZARD_UI_ONLY?.split(',').flatMap((s) => [...(NEEDS[s] ?? []), s])
// OPENWIZARD_UI_PART=1 or 2 (CI) runs the steps before SECOND_HALF, or from it on after the ones whose conversations it opens.
const PART = Number(process.env.OPENWIZARD_UI_PART) || 0
const SECOND_HALF = 'ferramentas-agrupadas'
let half = 1
const MOD = process.platform === 'darwin' ? 'meta' : 'control'
const PATHKEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'

// --- git: isolated from the machine (empty global config, no system config, temp HOME); identity only inside the temp repo ---
const GITENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), HOME, USERPROFILE: HOME,
  XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_GLOBAL: path.join(HOME, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, env: GITENV, encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.error?.message}`)
  return r.stdout.trim()
}
const gitDir = () => {
  const exe = process.platform === 'win32' ? 'git.exe' : 'git'
  const dirs = (process.env[PATHKEY] ?? '').split(path.delimiter).filter((d) => d && fs.existsSync(path.join(d, exe)))
  // Git for Windows: its cmd\ folder holds only git; the MSYS bin folders (Git Bash) bring a whole toolbox along.
  return dirs.find((d) => /[\\/]cmd$/i.test(d)) ?? dirs[0]
}
function makeRepo() {
  fs.writeFileSync(GITENV.GIT_CONFIG_GLOBAL, '')
  fs.mkdirSync(REPO, { recursive: true })
  git(REPO, 'init', '-q', '-b', 'main')
  git(REPO, 'config', 'user.name', 'Pessoa Teste') // temp repo only: the app's Commit needs an identity
  git(REPO, 'config', 'user.email', 'pessoa@example.invalid')
  git(REPO, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(REPO, 'README.md'), 'ok\n')
  fs.writeFileSync(path.join(REPO, '.gitignore'), 'ignorado.log\n')
  fs.writeFileSync(path.join(REPO, 'package.json'), JSON.stringify({ name: 'demo', private: true, scripts: {
    hello: 'node -e "console.log(\'oi do script\')"', dev: 'node -e "setInterval(() => console.log(\'tick\'), 300)"' } }, null, 2) + '\n')
  fs.writeFileSync(path.join(REPO, 'package-lock.json'), JSON.stringify({ name: 'demo', lockfileVersion: 3, requires: true, packages: { '': { name: 'demo' } } }, null, 2) + '\n')
  git(REPO, 'add', '-A')
  git(REPO, 'commit', '-q', '-m', 'início')
  git(HOME, 'init', '-q', '--bare', '-b', 'main', ORIGIN)
  // GitHub-looking origin for the PR flow (fake gh), but every push lands in the local bare repo.
  git(REPO, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git')
  git(REPO, 'config', `url.${ORIGIN.split(path.sep).join('/')}.pushInsteadOf`, 'https://github.com/acme/demo.git')
  git(REPO, 'push', '-q', '-u', 'origin', 'main')
}
/** Everything about the repo that must not move unless the person clicked: index bytes, HEAD, refs outside ours, stash, config. */
const gitState = (dir) => ({ head: git(dir, 'rev-parse', 'HEAD'), refs: git(dir, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter((l) => !l.startsWith(`refs/${brand.id}/`)).join('\n'),
  stash: git(dir, 'stash', 'list'), config: git(dir, 'config', '--list', '--local'), index: createHash('sha1').update(fs.readFileSync(path.join(dir, '.git', 'index'))).digest('hex') })

// --- fake providers: claude replays the scenario queue; gh is the test stand-in. The engine drops OPENWIZARD_*, so shims set them ---
function writeShims() {
  fs.mkdirSync(BIN, { recursive: true })
  fs.mkdirSync(GH, { recursive: true })
  const version = JSON.parse(fs.readFileSync(path.join(RECS, 'claude-turn.jsonl'), 'utf8').split('\n')[0]).cliVersion
  const fake = path.join(root, 'dist', 'engine', 'providers', 'fake-cli.js')
  fs.writeFileSync(path.join(BIN, 'fake-claude.js'), `// Smoke shim: answers --version; else takes the next line of ./scenario ("<recording> [speed] [KNOB=v]... [FS=<ops.json>]",
// the last line stays) and replays it. HOLD=n: from output line n on, nothing comes out until the file ./go exists (letGo()).
// FS ops [{at, write: {rel: base64}, rm: [rel]}] change the cwd right after output line <at>.
const fs = require('fs'), path = require('path'), readline = require('readline'), { spawn } = require('child_process')
const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log(${JSON.stringify(version)} + ' (Claude Code)'); process.exit(0) }
if (argv.includes('--strict-mcp-config') && !argv.includes('--resume') && !argv.includes('--session-id')) { // the plan usage being read: not a turn, so it takes no scenario line
  Object.assign(process.env, { FAKE_USAGE_MODE: 'unavailable', FAKE_USAGE_MODELS: '[]' })
  return void import(${JSON.stringify(require('node:url').pathToFileURL(path.join(root, 'engine', 'testbin', 'fake-claude-usage.mjs')).href)})
}
const sf = path.join(__dirname, 'scenario')
const lines = fs.readFileSync(sf, 'utf8').split('\\n').map((s) => s.trim()).filter(Boolean)
if (lines.length > 1) fs.writeFileSync(sf, lines.slice(1).join('\\n'))
const [rec, ...rest] = lines[0].split(/\\s+/)
const knobs = Object.fromEntries(rest.filter((x) => /^[A-Z_]+=/.test(x)).map((x) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]))
const speed = rest.find((x) => /^[\\d.]+$/.test(x))
const ops = knobs.FS ? JSON.parse(fs.readFileSync(knobs.FS, 'utf8')) : []
const hold = Number(knobs.HOLD) || Infinity
delete knobs.FS, delete knobs.HOLD
const file = path.isAbsolute(rec) ? rec : path.join(${JSON.stringify(RECS)}, rec + '.jsonl')
const once = JSON.stringify(process.cwd()).slice(1, -1)
// Recorded on Windows: elsewhere a file's path takes that system's separator.
const raw = fs.readFileSync(file, 'utf8'), own = process.platform === 'win32' ? raw : raw.replace(/<cwd>(\\\\\\\\)+(?=[\\w.])/g, '<cwd>/')
const text = own.split('<cwd>').join(JSON.stringify(once).slice(1, -1))
const flag = text.split('\\n')[0].includes('"--resume"') ? '--resume' : '--session-id'
const out = path.join(__dirname, 'run-' + process.pid + '.jsonl')
fs.writeFileSync(out, text)
const P = ${JSON.stringify(brand.envPrefix)} + '_FAKE_'
const env = { ...process.env, [P + 'RECORDING']: out, [P + 'INLOG']: path.join(__dirname, 'inlog.jsonl'), ...(speed ? { [P + 'SPEED']: speed } : {}),
  ...Object.fromEntries(Object.entries(knobs).map(([k, v]) => [P + k, v])) }
const c = spawn(process.execPath, [${JSON.stringify(fake)}, ...argv.map((a) => (a === '--resume' || a === '--session-id' ? flag : a))], { stdio: ['inherit', 'pipe', 'inherit'], env })
let n = 0, code = null, closed = false, exited = false
const held = []
const apply = (op) => {
  for (const [rel, b64] of Object.entries(op.write ?? {})) fs.mkdirSync(path.dirname(path.join(process.cwd(), rel)), { recursive: true }), fs.writeFileSync(path.join(process.cwd(), rel), Buffer.from(b64, 'base64'))
  for (const rel of op.rm ?? []) fs.rmSync(path.join(process.cwd(), rel), { force: true })
}
const done = () => {
  if (exited || code === null || !closed || held.length) return
  exited = true
  if (c.pid) fs.appendFileSync(path.join(__dirname, 'inlog.jsonl'), JSON.stringify({ pid: c.pid, at: Date.now(), kind: 'reaped', code }) + '\\n')
  process.stdout.write('', () => process.exit(code))
}
let wait = null
const pass = () => {
  while (held.length && (n + 1 < hold || fs.existsSync(path.join(__dirname, 'go')))) { process.stdout.write(held.shift() + '\\n'); n++; for (const op of ops) if (op.at === n) apply(op) }
  if (held.length) wait ??= setInterval(pass, 50)
  else clearInterval(wait), (wait = null), done()
}
readline.createInterface({ input: c.stdout }).on('line', (l) => {
  if (l.includes('"rate_limits_available"')) return void process.stdout.write(l + '\\n') // the plan usage, asked beside the turn: HOLD and FS count the recording's lines
  held.push(l); pass()
}).on('close', () => ((closed = true), done()))
c.on('exit', (x) => ((code = x ?? 1), done()))
`)
  fs.writeFileSync(path.join(BIN, 'fake-gh.js'), `process.env[${JSON.stringify(brand.envPrefix + '_FAKE_GH_DIR')}] = ${JSON.stringify(GH)}
import(require('url').pathToFileURL(${JSON.stringify(path.join(root, 'engine', 'testbin', 'fake-gh.mjs'))}).href)
`)
  fs.writeFileSync(path.join(BIN, 'fake-codex.js'), `const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log('codex-cli 0.166.0'); process.exit(0) }
if (argv[0] === 'login' && argv[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0) }
process.exit(0)
`)
  const node = process.env.OO_SMOKE_NODE || 'node'
  for (const [name, js] of [['claude', 'fake-claude.js'], ['codex', 'fake-codex.js'], ['gh', 'fake-gh.js']]) {
    fs.writeFileSync(path.join(BIN, `${name}.cmd`), `@"%~dp0\\${js}" %*\r\n`)
    fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\nexec "${node}" "${path.join(BIN, js)}" "$@"\n`, { mode: 0o755 })
  }
  // Project actions run the real npm. Only tools under the temp folder are found here, so it gets a door that never installs globally.
  if (process.platform !== 'win32' && path.isAbsolute(node))
    fs.writeFileSync(path.join(BIN, 'npm'), `#!/bin/sh\ncase " $* " in *" -g "*|*" --global "*) exit 1;; esac\nexec "${path.join(path.dirname(node), 'npm')}" "$@"\n`, { mode: 0o755 })
  scenario('claude-turn')
}
/** The recordings the next spawns replay, in order (the last one repeats). */
const scenario = (...lines) => (fs.rmSync(path.join(BIN, 'go'), { force: true }), fs.writeFileSync(path.join(BIN, 'scenario'), lines.join('\n')))
/** Lets go of what HOLD=n keeps. */
const letGo = () => fs.writeFileSync(path.join(BIN, 'go'), '')
/** The engine's waits from here on (engine-waits.mjs), over the tour's own; none = back to those. */
const waits = (ms = {}) => fs.writeFileSync(path.join(HOME, 'waits.json'), JSON.stringify({ prSync: 3000, ...ms }))
const DEAF = { stopGrace: 1000 } // a stalled fake never answers a stop: it is killed after this instead of 10 s
let opsN = 0
/** FS ops for a scenario line: files written into the conversation folder right after output line `at`. */
const fsOps = (at, write, rm = []) => {
  const f = path.join(BIN, `ops-${++opsN}.json`)
  fs.writeFileSync(f, JSON.stringify([{ at, write: Object.fromEntries(Object.entries(write).map(([k, v]) => [k, Buffer.from(v).toString('base64')])), rm }]))
  return `FS=${f}`
}
/** A recording derived from a real one, written to the temp folder: `edit(events)` changes the parsed lines. */
function derive(name, from, edit) {
  const lines = fs.readFileSync(path.join(RECS, `${from}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const f = path.join(HOME, `${name}.jsonl`)
  fs.writeFileSync(f, edit(lines).map((l) => JSON.stringify(l)).join('\n') + '\n')
  return f
}
/** Output-line number (1-based, as the shim counts) of the first recorded output line matching `test`. */
const outLine = (rec, test) => {
  let n = 0
  for (const l of fs.readFileSync(path.join(RECS, `${rec}.jsonl`), 'utf8').split('\n').filter(Boolean).slice(1).map((x) => JSON.parse(x)))
    if (l.dir === 'out' && (n++, test(l.line))) return n
  throw new Error(`${rec}: linha não achada`)
}
const inlog = () => (fs.existsSync(INLOG) ? fs.readFileSync(INLOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const inLines = () => inlog().filter((e) => e.kind === 'in').map((e) => e.line)
const userContents = () => inLines().flatMap((l) => {
  try {
    const m = JSON.parse(l)
    return m.type === 'user' && typeof m.message?.content === 'string' ? [m.message.content] : []
  } catch {
    return []
  }
})
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
// Not `ps -o comm` elsewhere: on Linux that is the main thread's name, which Node renames ("MainThread").
const image = (pid) => process.platform === 'win32'
  ? /^"([^"]+)"/.exec((spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }).stdout ?? '').trim())?.[1] ?? ''
  : (spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' }).stdout ?? '').trim()
/** A fake CLI still running: alive and a node/claude image (a reused pid is not ours). Never kills. */
const fakeAlive = (pid) => alive(pid) && /(^|[\\/])(node|claude)(\.exe)?(\s|$)/i.test(image(pid))

async function seed() {
  const { openDb } = await import(url('engine/db.js'))
  const db = openDb(path.join(HOME, 'engine.db'))
  db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('settings', ?)`).run(
    JSON.stringify({ continueCutTurns: false, idleCloseMs: 300, attentionTtlMs: 600000, handoffBudget: 16000, lang: 'pt-BR', prefs: { enableProviderUpdateChecks: false } }))
  db.prepare(`INSERT INTO agents (id, name, provider, model, level, color, created_at) VALUES ('claude', 'Ana', 'claude', 'haiku', 'ask', 1, ?)`).run(Date.now() - 9e6)
  db.close()
}

const PRELUDE = `try { location.hash.includes('boas-vindas') || localStorage.setItem('openwizard.onboarded', '1'); location.hash.includes('boas-vindas') || localStorage.setItem('openwizard.whatsNew.seen', '${require('../../package.json').version}'); localStorage.getItem('openwizard.starPrompt.v1') || localStorage.setItem('openwizard.starPrompt.v1', '{"neverShow":true}') } catch {} document.addEventListener('securitypolicyviolation', (e) => console.error('CSP ' + e.violatedDirective + ' bloqueou ' + (e.blockedURI || 'inline')));`
const problems = []
const steps = []
const shots = [] // { step, file }
let current = 'boot'
let allow = null
const posts = []
let block = null

app.disableHardwareAcceleration()
app.commandLine.appendSwitch('lang', 'pt-BR')
app.setPath('userData', path.join(HOME, 'electron'))
app.on('window-all-closed', () => {})
app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true })
  for (const f of fs.readdirSync(OUT)) if (/^e3-.*\.png$|^engine-e3\.log$|^report-e3\.json$/.test(f)) fs.rmSync(path.join(OUT, f), { force: true })
  const log = fs.createWriteStream(path.join(OUT, 'engine-e3.log'))
  let engine = null
  const finish = async (code) => {
    await stopEngine(engine)
    log.end()
    try {
      fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {}
    app.exit(code)
  }
  const watchdog = setTimeout(() => (console.error(`[ui] FALHA: passou de 15 min no passo ${current}`), void finish(1)), 900_000)
  const { format } = await import(url('shared/i18n/index.js'))
  const T = (key, vars) => format('pt-BR', key, vars)
  const P = (key) => T(key).split('{')[0].trim()

  let BASE
  let TOKEN
  let output = ''
  let startApp
  const tokens = []
  try {
    writeShims()
    waits()
    makeRepo()
    await seed()
    const sys = process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), process.env.SystemRoot ?? 'C:\\Windows'] : ['/usr/bin', '/bin', '/usr/sbin']
    const node = process.env.OO_SMOKE_NODE && path.isAbsolute(process.env.OO_SMOKE_NODE) ? [path.dirname(process.env.OO_SMOKE_NODE)] : []
    const gd = gitDir()
    // Only the fake claude and gh, the system git and node (npm for project actions) are found; Git config isolated.
    startApp = async () => {
      const started = await startOnSavedPort(path.join(__dirname, 'engine-waits.mjs'), path.join(HOME, 'port'), {
        env: { [`${brand.envPrefix}_HOME`]: HOME, [`${brand.envPrefix}_CHECKPOINT_BUDGET_MS`]: '60000', [PATHKEY]: [BIN, ...node, ...(gd ? [gd] : []), ...sys].join(path.delimiter), HOME, USERPROFILE: HOME,
          GIT_CONFIG_GLOBAL: GITENV.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: GITENV.XDG_CONFIG_HOME },
        onOutput: (d) => (log.write(d), (output += d)),
      })
      engine = started.child
      BASE = started.url
      tokens.push((TOKEN = started.token))
    }
    await startApp()
  } catch (err) {
    console.error(`[ui] o motor não subiu (rodou "npm run build"?): ${err.message}\n${err.detail ?? ''}`)
    return finish(1)
  }
  console.log(`[ui] motor em ${BASE}, home ${HOME}`)
  const api = async (p, o = {}) => {
    const r = await fetch(BASE + p, { ...o, headers: { authorization: `Bearer ${TOKEN}`, ...(o.body ? { 'content-type': 'application/json' } : {}), ...o.headers } })
    return { status: r.status, headers: r.headers, body: /json/.test(r.headers.get('content-type') ?? '') ? await r.json() : await r.text() }
  }
  const cmd = async (type, payload) => {
    const r = (await api('/api/commands', { method: 'POST', body: JSON.stringify({ id: randomUUID(), type, payload }) })).body
    if (r?.receipt?.status !== 'accepted') throw new Error(`${type}: ${JSON.stringify(r)}`)
    return r
  }
  const state = async () => (await api('/api/state')).body
  const snap = async (id) => (await api(`/api/conversations/${encodeURIComponent(id)}`)).body
  const PROJECT = 'p-demo'
  /** A fresh conversation of Ana: in the demo project (its folder) or in its own folder. */
  const newConv = async (title, o = {}) => {
    const id = `c-${randomUUID().slice(0, 8)}`
    await cmd('conversation.create', { conversationId: id, agentId: 'claude', title, ...(o.project ? { projectId: PROJECT } : {}) })
    return id
  }
  // Track which spawn records have already exited (via the shim's 'reaped' exit event or observed gone), so a recycled
  // OS PID later in the run never makes an already-exited fake look alive.
  const settledSpawns = new Set()
  const liveFakes = () => {
    const log = inlog()
    const out = []
    for (let i = 0; i < log.length; i++) {
      const e = log[i]
      if (e.kind !== 'spawn' || settledSpawns.has(i)) continue
      const after = log.slice(i + 1)
      if (after.some((x) => x.pid === e.pid && x.kind === 'reaped') || !fakeAlive(e.pid)) {
        settledSpawns.add(i)
        continue
      }
      out.push({ pid: e.pid, s: Math.round((Date.now() - e.at) / 1000),
        seen: after.filter((x) => x.pid === e.pid).map((x) => x.kind).slice(-4).join(','), image: image(e.pid) })
    }
    return out
  }
  const settle = async () => {
    for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200))
      if (!liveFakes().length) return
    const stuck = liveFakes()
    // Only this step fails: left running, it would fail every later one that waits here.
    for (const f of stuck) try { process.kill(f.pid, 'SIGKILL') } catch {}
    throw new Error(`as CLIs falsas não terminaram: ${JSON.stringify(stuck)}`)
  }

  ipcMain.handle('desktop:token', () => TOKEN)
  ipcMain.on('desktop:access', (e) => { e.returnValue = require('../../desktop/access.cjs').channelsFor('local') })
  ipcMain.on('desktop:theme', () => {})
  nativeTheme.themeSource = 'dark'
  const paused = [] // diff requests held by CDP Fetch (the loading state)
  const completed = [] // paths of finished requests (the page's resource timing buffer fills up in a long run)
  const guard = (wc) => {
    const ses = wc.session
    wc.on('console-message', (e) => e.level === 'error' && !allow?.console?.test(String(e.message)) && problems.push([current, `console.error: ${String(e.message).slice(0, 400)}`]))
    wc.on('preload-error', (_e, _p, err) => problems.push([current, `preload: ${err.message}`]))
    wc.on('render-process-gone', (_e, d) => problems.push([current, `renderer caiu: ${d.reason}`]))
    wc.setWindowOpenHandler(({ url: u }) => (problems.push([current, `window.open: ${u}`]), { action: 'deny' }))
    ses.setPermissionRequestHandler((_wc, p, cb) => cb(p === 'clipboard-sanitized-write'))
    ses.setPermissionCheckHandler((_wc, p) => p === 'clipboard-sanitized-write')
    ses.webRequest.onBeforeRequest((d, cb) => {
      const own = d.url.startsWith(`${BASE}/`) || /^(data|blob|devtools|chrome-extension):/.test(d.url)
      if (!own) problems.push([current, `requisição externa: ${d.url}`])
      const p = own && d.url.startsWith(BASE) ? new URL(d.url).pathname + new URL(d.url).search : ''
      if (d.method === 'POST' && p.startsWith('/api/'))
        try {
          const b = JSON.parse(Buffer.concat((d.uploadData ?? []).map((x) => x.bytes ?? Buffer.alloc(0))).toString() || '{}')
          posts.push(p === '/api/commands' ? { step: current, type: b.type, payload: b.payload } : { step: current, type: `POST ${p.replace(/\?.*/, '')}`, payload: b })
        } catch {}
      cb({ cancel: !own || !!block?.(p, d.method) })
    })
    ses.webRequest.onCompleted((d) => completed.push(d.url.replace(BASE, '')) && d.statusCode >= 400 && !allow?.http?.test(`${d.statusCode} ${d.url}`) && problems.push([current, `HTTP ${d.statusCode} ${d.method} ${d.url.replace(BASE, '')}`]))
    // ERR_FAILED once the answer had begun: the page gave the request up while its body arrived (before that Chromium says ERR_ABORTED).
    // A connection the engine drops has its own names: ERR_EMPTY_RESPONSE, ERR_INCOMPLETE_CHUNKED_ENCODING, ERR_CONTENT_LENGTH_MISMATCH.
    const began = new Set()
    ses.webRequest.onResponseStarted((d) => began.add(d.id))
    const torn = (d) => (d.error === 'net::ERR_FAILED' && began.has(d.id))
      || (['net::ERR_FAILED', 'net::ERR_NETWORK_IO_SUSPENDED', 'net::ERR_NETWORK_CHANGED'].includes(d.error) && new URL(d.url).pathname === '/api/events')
    ses.webRequest.onErrorOccurred((d) => !['net::ERR_ABORTED', 'net::ERR_CACHE_MISS'].includes(d.error) && !torn(d) && !allow?.net?.test(d.error)
      && problems.push([current, `${d.error} ${d.method} ${d.url.replace(BASE, '')}`]))
    wc.debugger.on('message', (_e, method, params) => method === 'Fetch.requestPaused' && paused.push(params.requestId))
  }
  const win = new BrowserWindow({ width: W, height: H, useContentSize: true, show: false, paintWhenInitiallyHidden: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true, preload: path.join(root, 'desktop', 'preload.cjs') } })
  const wc = win.webContents
  await win.loadURL('about:blank')
  wc.debugger.attach('1.3')
  guard(wc)
  await wc.debugger.sendCommand('Page.enable')
  await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: PRELUDE })
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })

  // --- page helpers (the same idioms as the E2 walkthrough) ---
  const js = (code) => wc.executeJavaScript(code)
  const until = async (code, what, ms = 10_000) => {
    if (process.env.CI) ms *= 3 // shared runners are slow; a passing check still returns at once
    let err = ''
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const v = await js(code).catch((e) => ((err = String(e?.message ?? e)), false))
      if (v) return v
    }
    throw new Error(`tempo esgotado (${ms} ms): ${what}${err ? ` (${err})` : ''}`)
  }
  const ok = (cond, msg) => {
    if (!cond) throw new Error(msg)
  }
  const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`
  const tid = (id) => q(`[data-testid=${id}]`)
  const all = (id) => `[...document.querySelectorAll('[data-testid=${id}]')]`
  const text = (id) => js(`${tid(id)}?.innerText ?? ''`)
  const has = (id) => js(`!!${tid(id)}`)
  const body = () => js('document.body.innerText')
  const at = (id, nth) => `${all(id)}[${nth < 0 ? `${all(id)}.length + (${nth})` : nth}]`
  const click = async (id, nth = 0) => ok(await js(`(() => { const e = ${at(id, nth)}; e?.click(); return !!e })()`), `não achei [data-testid=${id}]`)
  const clickText = async (txt, scope = 'document') => ok(await js(`(() => { const e = [...${scope}.querySelectorAll('button, a, [role=button], [role=menuitem], [role=menuitemradio], [role=option], [role=tab]')].find((b) => b.innerText.trim() === ${JSON.stringify(txt)} || b.getAttribute('aria-label') === ${JSON.stringify(txt)}); e?.click(); return !!e })()`), `não achei o botão "${txt}"`)
  const key = (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Enter' && !modifiers.length) wc.sendInputEvent({ type: 'char', keyCode: '\r' })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  const focus = (id) => js(`${tid(id)}?.focus()`)
  const type = async (id, s) => (await focus(id), await wc.insertText(s))
  const value = (id) => js(`${tid(id)}?.value ?? ''`)
  const setValue = (id, v) => js(`(() => { const e = ${tid(id)}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(e, ${JSON.stringify(v)}); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const go = async (hash, ready = 'shell') => {
    await js(`location.hash = ${JSON.stringify(hash)}`)
    await until(`location.hash === ${JSON.stringify(hash)} && !!${tid(ready)}`, `[data-testid=${ready}] em ${hash}`)
  }
  const openConv = async (id) => {
    await go(`#/c/${id}`, 'composer-input')
    await until(`!!${tid('timeline')} && !document.querySelector('.tl-skeleton, [aria-busy=true].tl')`, `conversa ${id} carregada`)
  }
  const width = async (w, h = H) => {
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false })
    await until(`innerWidth === ${w} && innerHeight === ${h}`, `janela com ${w}x${h}px`)
    await sleep(300)
  }
  /** The model chip shows its whole text ("<model> · <level>", the level only above a 388 px header): nothing ellipsized or clipped. */
  const modelWhole = async (where, check = true) => {
    const r = await js(`(() => { const top = document.querySelector(".conversation > .top"); const p = document.querySelector("[data-testid=model-chip]")
      const widths = [...top.children].filter((e) => e.getBoundingClientRect().width > 0).map((e) => (e.className || e.tagName) + ":" + e.getBoundingClientRect().width.toFixed(1)).join(" | ")
      const c = top.clientWidth - 24
      if (!p || !p.getBoundingClientRect().width) return { widths, c, bad: "sem chip" }
      const full = (e) => { const g = document.createRange(); g.selectNodeContents(e); return g.getBoundingClientRect().width }
      const n = p.querySelector(".model-name"), pr = p.getBoundingClientRect()
      const ac = document.querySelector("[data-testid=access-chip]"), l = ac && ac.querySelector(".access-label"), ar = ac ? ac.getBoundingClientRect() : pr
      const lv = !!l && getComputedStyle(l).display !== "none"
      // The pill lives in the composer's toolbar now (not the header): name and level are never clipped there.
      const bad = full(n) > n.getBoundingClientRect().width + 0.05 ? "nome cortado"
        : lv && (full(l) > l.getBoundingClientRect().width + 0.05 || l.getBoundingClientRect().right > ar.right + 0.5) ? "nível cortado" : null
      return { widths, c, text: p.innerText.replace(/\\s+/g, " "), bad } })()`)
    if (check) ok(!r.bad, `chip do modelo ${where}: ${r.bad} (${r.text}; cabeçalho ${r.c}px: ${r.widths})`)
  }
  // Relative luminance of the page background, 0 (black) to 1 (white).
  const lum = () => js(`(() => { const [r, g, b] = getComputedStyle(document.body).backgroundColor.match(/\\d+/g).map(Number); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 })()`)
  const shot = async (name) => {
    // A toast's countdown bar runs for as long as the toast shows: not something to wait for.
    await until(`document.getAnimations().every((a) => a.playState !== 'running' || a.animationName === 'toast-deplete')`, 'animações terminarem', 3000).catch(() => {})
    await js('document.fonts.ready.then(() => true)')
    wc.invalidate()
    await sleep(250)
    // A capture named "claro" must show the light theme (the step's final shot once came out dark).
    if (name.includes('claro')) ok((await lum()) > 0.75, `captura ${name} não está no tema claro`)
    fs.writeFileSync(path.join(OUT, `e3-${name}.png`), (await wc.capturePage(undefined, { stayHidden: true })).toPNG())
    shots.push({ step: current, file: `e3-${name}.png` })
  }
  const sent = (type, step = current) => posts.filter((p) => p.type === type && p.step === step)
  const step = async (title, fn) => {
    if (title === SECOND_HALF) half = 2
    if (ONLY ? !ONLY.includes(title) : PART && half !== PART && !(PART === 2 && SEEDS.includes(title))) return
    current = title
    if (nativeTheme.themeSource !== 'dark') {
      nativeTheme.themeSource = 'dark'
      await sleep(400)
    }
    allow = null
    block = null
    const t0 = Date.now()
    let error = null
    try {
      await fn()
      if (!shots.some((s) => s.file === `e3-${title}.png`)) await shot(title) // its own picture of that name stays
    } catch (err) {
      error = err?.message ?? String(err)
      // What the page and the engine looked like: enough to tell a harness slip from an app bug.
      const why = await js(`(() => { const b = ${tid('send')}; return b ? 'enviar: ' + (b.getAttribute('aria-disabled') ?? '-') + ' "' + (b.title || '') + '"' : '' })()`).catch(() => '')
      const cli = (await state().catch(() => null))?.providers?.find((p) => p.id === 'claude')
      error += ` [${why}; claude: ${cli?.status ?? '?'}; spawns: ${inlog().filter((e) => e.kind === 'spawn').length}]`
      problems.push([title, error])
      await shot(`${title}-falha`).catch(() => {})
      // A failed step must not leave Ana busy for the next ones: stop whatever still runs.
      for (const c of (await state().catch(() => null))?.conversations ?? [])
        if (c.activeTurn) await cmd('turn.stop', { turnId: c.activeTurn.id }).catch(() => {})
    }
    block = null
    waits()
    steps.push({ title, ok: !error, ms: Date.now() - t0, error })
    console.log(`[ui] ${error ? 'FAIL' : 'ok  '} ${title} (${Date.now() - t0} ms)${error ? ` — ${error}` : ''}`)
  }
  /** Types and presses Enter once Enviar is live, then checks the composer took it (the box empties at once). */
  const sendText = async (s, mods = []) => {
    await type('composer-input', s)
    // Enviar stays off until the app state lists the conversation (its agent), which can land a beat after the page.
    await until(`!!${tid('composer-input')}?.value.includes(${JSON.stringify(s)}) && ${tid('send')}?.getAttribute('aria-disabled') !== 'true'`, `"${s}" pronto para enviar`)
    key('Enter', mods)
    await until(`(${tid('composer-input')}?.value ?? '') === ''`, `Enter levou "${s}"`, 5000)
  }
  /** The keys that queue a line while the agent works: the setting "Enter durante o trabalho" swaps them, and an earlier step changes it. */
  const queueKeys = async () => ((await js(`localStorage.getItem('openwizard.enterMode')`)) === 'steer' ? [MOD] : [])
  const turnDone = async (id, ms = 20_000, replies = 1) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
      const s = await snap(id)
      if (!s?.messages) continue // not created yet (a draft's pending create, e.g. waiting for its worktree)
      const done = s.messages.filter((m) => m.author === 'agent' && m.status !== 'streaming').length
      if (!s.turn && !s.queue.some((x) => x.kind === 'message' && ['queued', 'starting', 'running'].includes(x.state) && x.holdReason !== 'stopped') && done >= replies) return s
    }
    throw new Error(`o turno de ${id} não terminou`)
  }
  const running = async (id, what = 'turno rodando', ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if ((await snap(id))?.turn?.state === 'running') return
    throw new Error(`tempo esgotado: ${what}`)
  }
  const toolOpen = (id) => until(`${all('tool-row')}.length > 0`, 'linha da ferramenta rodando', 15_000).then(() => running(id))
  const hover = async (id, nth = -1) => {
    const r = await js(`(() => { const e = ${at(id, nth)}; if (!e) return null
      e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } })()`)
    ok(r, `não achei [data-testid=${id}]`)
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y })
    await sleep(150)
  }
  /** Clicks a testid inside the nth (default last) element of another testid. */
  const clickIn = async (outer, inner, nth = -1) => ok(await js(`(() => { const e = ${at(outer, nth)}?.querySelector('[data-testid=${inner}]')
    ?? ${all(inner)}.find((x) => { const b = x.getBoundingClientRect(); return b.width > 0 && b.height > 0 }); e?.click(); return !!e })()`), `não achei [data-testid=${inner}] em [data-testid=${outer}]`)
  /** Clicks the button inside `scope` whose text starts with `txt` (rows with a name and a detail line). */
  const clickStarts = async (txt, scope) => ok(await js(`(() => { const e = [...${scope}.querySelectorAll('button, [role=menuitem], [role=button]')].find((b) => b.innerText.trim().startsWith(${JSON.stringify(txt)})); e?.click(); return !!e })()`), `não achei "${txt}"`)
  const setFiles = async (list) => {
    const d = wc.debugger
    const { root: r } = await d.sendCommand('DOM.getDocument', { depth: -1 })
    const { nodeId } = await d.sendCommand('DOM.querySelector', { nodeId: r.nodeId, selector: 'input[type=file]' })
    ok(nodeId, 'sem <input type=file>')
    await d.sendCommand('DOM.setFileInputFiles', { nodeId, files: list })
  }
  const queueTexts = () => js(`${all('queue-row')}.map((e) => e.innerText)`)
  const panelOpen = async (tab) => {
    if (!(await js(`!!document.querySelector('.panel-col')`))) await click('panel-toggle')
    await until(`!!document.querySelector('.panel-col')`, 'painel aberto')
    if (!(await has(`panel-tab-${tab}`))) {
      if (await has(`panel-choose-${tab}`)) await click(`panel-choose-${tab}`)
      else {
        await click('panel-add')
        await until(`!!${tid(`panel-add-${tab}`)}`, `opção ${tab} no "+"`)
        await click(`panel-add-${tab}`)
      }
    }
    await until(`!!${tid(`panel-tab-${tab}`)}`, `aba ${tab} do painel`)
    await click(`panel-tab-${tab}`)
  }
  const openThreadPanel = async () => {
    if (!(await has('thread-details-card'))) await click('thread-details')
    await until(`!!${tid('thread-details-card')}`, 'painel da thread aberto')
  }
  const file = (rel, dir = REPO) => fs.readFileSync(path.join(dir, rel), 'utf8')
  const EDIT = 'claude-edit-file'
  const editAt = outLine(EDIT, (l) => /"type":"assistant"/.test(l) && /"name":"Write"/.test(l))

  try {
    // settle() is only as good as fakeAlive: a live node must read as one (on Linux it once never did, so settle never waited).
    const probe = spawn(process.env.OO_SMOKE_NODE || 'node', ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true })
    await new Promise((r, j) => probe.once('spawn', r).once('error', j))
    try { ok(fakeAlive(probe.pid), `um node vivo não parece vivo: ${JSON.stringify(image(probe.pid))}`) } finally {
      const exited = new Promise((r) => probe.once('exit', r))
      probe.kill()
      await exited
    }
    await win.loadURL(`${BASE}/#/novo`)
    await until(`!!${tid('shell')}`, '[data-testid=shell]')
    await width(W)
    // The composer sends only once the CLI check says Claude is usable (it runs the fake's --version after boot).
    for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200))
      if ((await state()).providers?.some((p) => p.id === 'claude' && ['ok', 'unverified'].includes(p.status))) break
    // The project: a conversation in the temp repo becomes "demo".
    const seedConv = `c-${randomUUID().slice(0, 8)}`
    /** The draft of the demo project: the header crumb picks the project as the sidebar scope, then "new chat". */
    const projectDraft = async () => {
      await openConv(seedConv)
      await until(`document.querySelector('button.crumb .crumb-name')?.innerText === 'demo'`, 'cabeçalho do projeto demo')
      await js(`document.querySelector('button.crumb').click()`)
      await click('new-chat')
    }
    await cmd('conversation.create', { conversationId: seedConv, agentId: 'claude', title: 'Projeto demo', cwd: REPO })
    await cmd('project.create', { projectId: PROJECT, name: 'demo', conversationId: seedConv })
    const repoBefore = gitState(REPO)
    let finished = null // a conversation with a finished exchange, for the fork

    // Navegador do agente em apps ricos (SPA com carregamento assíncrono, input controlado, contenteditable, portal e shadow DOM).
    await step('navegador-apps-ricos', async () => {
      const http = require('node:http')
      const { runBrowserCdp } = require(path.join(root, 'desktop', 'browserCdp.cjs'))
      const html = fs.readFileSync(path.join(root, 'tests', 'ui', 'fixtures', 'rich-app.html'), 'utf8')
      const server = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/rich') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(html)
          return
        }
        res.writeHead(404)
        res.end('not found')
      })
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
      const { port } = server.address()
      const pageWin = new BrowserWindow({
        width: 1100,
        height: 800,
        show: false,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          partition: 'ow-rich-app-test',
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          backgroundThrottling: false,
        },
      })
      try {
        await pageWin.loadURL('about:blank')
        const view = pageWin.webContents
        const run = async (req) => {
          const r = await runBrowserCdp(view, { id: 'x', conversationId: 'c', ...req }, path.join(OUT, 'rich-shots'))
          if (!r.ok) throw new Error(`${req.op}: ${r.error}`)
          return r.data
        }

        await run({ op: 'navigate', url: `http://127.0.0.1:${port}/rich` })
        const w = await run({ op: 'wait', text: 'PROJ-123', timeout: 5000 })
        ok(w.matched, `wait por PROJ-123 não casou: ${JSON.stringify(w)}`)

        const r1 = await run({ op: 'read' })
        const elsJson = JSON.stringify(r1.elements)
        const resumo = r1.elements.find((e) => e.label === 'Resumo')
        const box = r1.elements.find((e) => e.label === 'Comentário' && e.editable)
        const status = r1.elements.find((e) => (e.text || '').startsWith('Status:'))
        const watch = r1.elements.find((e) => e.text === 'Observar')
        ok(resumo, `não achei Resumo em elements: ${elsJson}`)
        ok(box, `não achei Comentário editável em elements: ${elsJson}`)
        ok(status, `não achei Status em elements: ${elsJson}`)
        ok(watch, `não achei Observar em elements: ${elsJson}`)
        ok(r1.loading !== true, `página ainda com loading=true após wait: ${JSON.stringify(r1)}`)

        await run({ op: 'fill', fields: [{ ref: resumo.ref, value: 'Login quebra no Safari' }] })
        const resumoSalvo = await view.executeJavaScript(`document.getElementById('resumo-salvo').innerText`)
        ok(resumoSalvo === 'Resumo: Login quebra no Safari', `resumo-salvo inesperado: ${JSON.stringify(resumoSalvo)}`)

        const t = await run({ op: 'type', ref: box.ref, text: 'Reproduzido no ambiente de testes' })
        ok(t, 'type no comentário falhou')
        await run({ op: 'click', target: 'Salvar' })
        const comentarios = await view.executeJavaScript(`document.getElementById('comentarios').innerText`)
        ok(comentarios.includes('Reproduzido no ambiente de testes'), `comentário não salvo em #comentarios: ${JSON.stringify(comentarios)}`)

        const s = await run({ op: 'select', ref: status.ref, label: 'Revisão' })
        ok(s, 'select de status falhou')
        const statusAtual = await view.executeJavaScript(`document.getElementById('status-atual').innerText`)
        ok(statusAtual === 'Status atual: Revisão', `status-atual inesperado: ${JSON.stringify(statusAtual)}`)

        const watchClick = await run({ op: 'click', target: 'Observar' })
        const watching = await view.executeJavaScript(`document.body.dataset.watching`)
        ok(watching === '1', `dataset.watching inesperado: ${JSON.stringify(watching)}`)

        // Choices drawn by their labels (the inputs themselves are invisible), as most modern pages do.
        const choice = (r, label) => r.elements.find((e) => e.label === label && (e.type === 'radio' || e.type === 'checkbox'))
        ok(choice(r1, 'Estação')?.checked === false && choice(r1, 'Cais')?.checked === true, `escolhas estilizadas ausentes: ${elsJson}`)
        await run({ op: 'click', target: 'Estação' })
        await run({ op: 'click', ref: r1.elements.find((e) => e.type === 'checkbox').ref })
        const chosen = await view.executeJavaScript(`[document.querySelector('[name=loja]:checked').value, document.getElementById('aceito').checked, location.hash].join()`)
        ok(chosen === 'estacao,true,', `escolha errada: ${chosen}`)

        const [note, photo] = ['Anexar nota', 'file (image/*)'].map((l) => r1.elements.find((e) => e.type === 'file' && e.label === l))
        ok(note && photo, `campos de arquivo escondidos ausentes: ${elsJson}`)
        for (const e of [note, photo]) await run({ op: 'upload', ref: e.ref, path: __filename })
        const sent = await view.executeJavaScript(`['nota', 'foto'].map((id) => document.getElementById(id).files[0]?.name).join()`)
        ok(sent === 'smoke-e3.cjs,smoke-e3.cjs', `arquivo não chegou ao campo: ${sent}`)

        const r2 = await run({ op: 'read' })
        ok(choice(r2, 'Estação')?.checked === true && choice(r2, 'Cais')?.checked === false, 'a leitura não mostra a escolha nova')
        ok(r2.text.includes('Observando'), `texto do shadow DOM "Observando" ausente em read(): ${JSON.stringify(r2.text)}`)
        ok(!r2.text.includes("border-radius"), "CSS do shadow DOM vazou no texto da página")
        ok(watchClick.changed === true, `click em Observar não retornou changed=true: ${JSON.stringify(watchClick)}`)

        fs.writeFileSync(path.join(OUT, 'e3-navegador-apps-ricos-pagina.png'), (await view.capturePage()).toPNG())

        // A password field is typed in only when the person was asked, whatever the page calls it.
        const typeIn = (more) => runBrowserCdp(view, { id: 'x', conversationId: 'c', op: 'type', ref: resumo.ref, text: 'segredo', ...more })
        await view.executeJavaScript(`(document.getElementById('resumo').type = 'password', 0)`)
        const blind = await typeIn({})
        ok(!blind.ok && /^sensitive:password/.test(blind.error), `senha sem perguntar: ${JSON.stringify(blind)}`)
        ok((await typeIn({ sensitive: 'password' })).ok, 'senha aprovada não foi digitada')
        // Nor letter by letter: with the cursor in it, a key that writes and a paste stop; Tab and Enter still work.
        const secret = () => view.executeJavaScript(`document.getElementById('resumo').value`)
        const before = await secret()
        for (const key of ['x', 'Space', 'Ctrl+V', 'Shift+Insert']) {
          await view.executeJavaScript(`(document.getElementById('resumo').focus(), 0)`)
          const r = await runBrowserCdp(view, { op: 'key', key })
          ok(!r.ok && /^sensitive:password/.test(r.error), `tecla ${key} na senha: ${JSON.stringify(r)}`)
        }
        ok((await secret()) === before, 'uma tecla entrou no campo de senha')
        ok((await runBrowserCdp(view, { op: 'key', key: 'Tab' })).ok, 'Tab no campo de senha')
        await view.executeJavaScript(`(document.getElementById('resumo').type = 'text', document.getElementById('resumo').focus(), 0)`)
        ok((await runBrowserCdp(view, { op: 'key', key: 'x' })).ok && (await secret()).length === before.length + 1, 'letra num campo comum')

        // The page moved to another site after it was approved: no press, key, text or choice reaches it.
        const approved = `http://127.0.0.1:${port}`
        ok((await runBrowserCdp(view, { op: 'key', key: 'Tab', expectSite: approved })).ok, 'ação no site aprovado')
        await view.executeJavaScript(`(setTimeout(() => { location.href = 'http://localhost:${port}/rich' }, 50), 0)`)
        for (const end = Date.now() + 5000; !view.getURL().startsWith('http://localhost') && Date.now() < end;) await sleep(50)
        await run({ op: 'wait', text: 'PROJ-123', timeout: 5000 })
        await run({ op: 'read' })
        for (const req of [{ op: 'click', target: 'Observar' }, { op: 'type', target: 'Resumo', text: 'x' }, { op: 'fill', fields: [{ target: 'Resumo', value: 'x' }] },
          { op: 'key', key: 'Enter' }, { op: 'select', target: 'Status', label: 'Revisão' }, { op: 'upload', ref: 'e1', path: __filename }]) {
          const r = await runBrowserCdp(view, { ...req, expectSite: approved })
          ok(!r.ok && /^page_changed/.test(r.error), `${req.op} em outro site: ${JSON.stringify(r)}`)
        }
        ok((await view.executeJavaScript(`[document.body.dataset.watching, document.getElementById('resumo').value].join()`)) === ',Rascunho', 'algo chegou ao outro site')
      } finally {
        if (!pageWin.isDestroyed()) pageWin.destroy()
        server.closeAllConnections() // a spare connection the browser opened never ends by itself
        await new Promise((resolve) => server.close(resolve))
      }
    })

    // Navegador do agente em segundo plano: a pessoa troca de chat, fecha o painel e minimiza a janela; o agente segue
    // preenchendo a página (CDP, sem foco do SO) e nada disso traz a janela de volta nem rouba o foco.
    await step('navegador-segundo-plano', async () => {
      const http = require('node:http')
      const { runBrowserCdp, attachBrowserGuest, mayOpenTab } = require(path.join(root, 'desktop', 'browserCdp.cjs'))
      const { webContents } = require('electron')
      const html = fs.readFileSync(path.join(root, 'tests', 'ui', 'fixtures', 'rich-app.html'), 'utf8')
      const server = http.createServer((req, res) => (req.url === '/rich' ? (res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }), res.end(html)) : (res.writeHead(404), res.end())))
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
      const site = `http://127.0.0.1:${server.address().port}`
      const down = 'http://127.0.0.1:9' // nothing listens there
      await cmd('settings.update', { prefs: { browserAllowedSites: JSON.stringify([site, down]) } })
      // A real (shown, on-screen) window with the <webview> tag, wired like desktop/main.cjs.
      const bw = new BrowserWindow({ width: 1200, height: 800, show: false,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: true, preload: path.join(root, 'desktop', 'preload.cjs') } })
      bw.webContents.on('will-attach-webview', (_e, prefs) => { delete prefs.preload; Object.assign(prefs, { nodeIntegration: false, contextIsolation: true, sandbox: true, disablePopups: false }) })
      const opened = []
      bw.webContents.on('did-attach-webview', (_e, view) => {
        attachBrowserGuest(view)
        view.setWindowOpenHandler(({ url }) => (opened.push([url, mayOpenTab(view)].join()), { action: 'deny' }))
      })
      ipcMain.handle('desktop:browser-cdp', (_e, id, req) => { const v = webContents.fromId(id); return v ? runBrowserCdp(v, req, path.join(OUT, 'bg-shots')) : { ok: false, error: 'tab_not_ready' } })
      ipcMain.on('desktop:browser-interrupt', () => {})
      const bjs = (code) => bw.webContents.executeJavaScript(code)
      const buntil = async (code, what, ms = 10_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await bjs(code).catch(() => false)) return; throw new Error(`não aconteceu: ${what}`) }
      const act = async (body) => {
        const r = (await api(`/api/conversations/${seedConv}/browser`, { method: 'POST', body: JSON.stringify(body) })).body
        ok(r?.ok, `${body.op}: ${JSON.stringify(r)}`)
        return r.data
      }
      const guest = () => webContents.getAllWebContents().find((w) => w.getType() === 'webview' && w.hostWebContents === bw.webContents && w.getURL().startsWith(site))
      const other = await newConv('Outro chat')
      // The tour window stays connected and has no <webview>: it answers 'unsupported', and this window must still win.
      try {
        bw.showInactive()
        await bw.loadURL(`${BASE}/#/c/${seedConv}`)
        await buntil(`!!document.querySelector('[data-testid=composer-input]')`, 'chat aberto')
        // Its event stream connects a moment after the composer shows; from its first answer on, every action must reach it.
        for (const end = Date.now() + 10_000; ; await sleep(100)) {
          const r = (await api(`/api/conversations/${seedConv}/browser`, { method: 'POST', body: JSON.stringify({ op: 'tabs' }) })).body
          if (r?.ok) break
          ok(Date.now() < end, `a janela com navegador não respondeu às abas: ${JSON.stringify(r)}`)
        }
        // A server that is off is said at once, and a new tab sent somewhere else while it still loads never hangs.
        const post = async (body) => (await api(`/api/conversations/${seedConv}/browser`, { method: 'POST', body: JSON.stringify(body) })).body
        for (let i = 0; i < 3; i++) {
          const t0 = Date.now(), off = await post({ op: 'navigate', url: down })
          ok(!off.ok && /load_failed/.test(off.error), `servidor desligado: ${JSON.stringify(off)}`)
          await act({ op: 'close_tab' })
          await act({ op: 'new_tab', url: `${site}/rich` })
          await act({ op: 'navigate', url: `${site}/rich#${i}` })
          await act({ op: 'close_tab' })
          ok(Date.now() - t0 < 12_000, `abrir e navegar levou ${Date.now() - t0} ms`)
        }
        await act({ op: 'navigate', url: `${site}/rich` })
        await act({ op: 'wait', text: 'PROJ-123', timeout: 5000 })
        // A page opens no tab by itself; one press on a link opens one, however many the page asks for.
        await guest().executeJavaScript(`(open('/a'), document.body.insertAdjacentHTML('afterbegin', '<a id="nova" href="/b" target="_blank" onclick="window.open(\\'/c\\')">Abrir em nova aba</a>'), 0)`)
        await act({ op: 'click', target: 'Abrir em nova aba' })
        for (const end = Date.now() + 5000; opened.length < 3 && Date.now() < end;) await sleep(50)
        ok(opened.join(' ') === `${site}/a,false ${site}/c,true ${site}/b,false`, `abas pedidas pela página: ${opened.join(' ')}`)
        await guest().executeJavaScript(`(document.getElementById('nova').remove(), 0)`)
        // The agent fills the form during a turn without submitting; the turn ending must not reload it away.
        scenario(`claude-two-turns HOLD=${outLine('claude-two-turns', (l) => /"type":"assistant"/.test(l))}`)
        await cmd('message.send', { conversationId: seedConv, messageId: randomUUID(), text: 'Preencha sem enviar' })
        await running(seedConv)
        const rascunho = (await act({ op: 'read' })).elements.find((e) => e.label === 'Resumo')
        ok(rascunho, 'campo Resumo antes do fim do turno')
        await act({ op: 'fill', fields: [{ ref: rascunho.ref, value: 'Rascunho do agente' }] })
        letGo()
        await turnDone(seedConv, 40_000, 0)
        await sleep(2000)
        ok((await guest().executeJavaScript(`document.getElementById('resumo').value`)) === 'Rascunho do agente', 'o fim do turno recarregou a aba e apagou o rascunho do agente')
        // The person keeps typing here, without pause, while the agent works on the page: neither gets the other's keys.
        // Focus emulation makes this window take keys without taking the real keyboard of whoever runs the tour.
        bw.webContents.debugger.attach('1.3')
        await bw.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
        const box = `document.querySelector('[data-testid=composer-input]')`
        await bjs(`(${box}.focus(), window.__left = [], addEventListener('blur', () => __left.push('window')), document.addEventListener('focusout', (e) => __left.push([e.target, e.relatedTarget, document.activeElement].map((x) => x?.tagName).join('>'))), 0)`)
        let typed = '', typing = true
        const person = (async () => {
          for (let i = 0; typing; i++, await sleep(25)) {
            const ch = String.fromCharCode(97 + (i % 26))
            for (const type of ['keyDown', 'char', 'keyUp']) bw.webContents.sendInputEvent({ type, keyCode: ch })
            typed += ch
          }
        })()
        const page = (await act({ op: 'read' })).elements
        const field = page.find((e) => e.label === 'Resumo'), state = page.find((e) => (e.text || '').startsWith('Status:'))
        for (const body of [{ op: 'click', ref: field.ref }, { op: 'fill', fields: [{ ref: field.ref, value: 'ESCRITO PELO AGENTE' }] },
          { op: 'key', key: 'Enter' }, { op: 'select', ref: state.ref, label: 'Revisão' }, { op: 'click', ref: field.ref }]) {
          await act(body)
          ok(await bjs(`document.activeElement === ${box}`), `${body.op} do agente tirou o cursor da caixa de texto da pessoa`)
        }
        typing = false
        await person
        await sleep(200)
        const kept = await bjs(`${box}.value`), left = await bjs('__left.join()')
        ok(/^[a-z]*$/.test(kept), `o texto do agente caiu na caixa da pessoa: ${kept}`)
        ok(typed.length - kept.length <= Math.ceil(typed.length * 0.05), `a pessoa digitou ${typed.length} letras e perdeu ${typed.length - kept.length}`)
        ok(!left, `o app percebeu saídas de foco que a pessoa não fez: ${left}`)
        ok((await guest().executeJavaScript(`document.getElementById('resumo').value`)) === 'ESCRITO PELO AGENTE', 'o campo da página tem só o texto do agente')
        ok(!bw.isFocused(), 'o agente trouxe a janela para a frente')
        await bjs(`(${box}.select(), 0)`)
        bw.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Delete' })
        // The person walks away: another chat, panel closed, window minimized and not focused.
        await bjs(`location.hash = '#/c/${other}'`)
        await buntil(`location.hash === '#/c/${other}'`, 'outro chat')
        await bjs(`document.querySelector('.panel-scrim')?.click()`)
        await buntil(`location.hash === '#/c/${other}' && !document.querySelector('.panel-col')`, 'outro chat sem painel')
        await bjs(`location.hash = '#/configuracoes'`)
        bw.minimize()
        await sleep(500)
        ok(bw.isMinimized(), 'janela minimizada')
        const els = (await act({ op: 'read' })).elements
        const resumo = els.find((e) => e.label === 'Resumo'), status = els.find((e) => (e.text || '').startsWith('Status:'))
        ok(resumo && status, `campos na página: ${JSON.stringify(els).slice(0, 400)}`)
        await act({ op: 'fill', fields: [{ ref: resumo.ref, value: 'Feito em segundo plano' }] })
        await act({ op: 'select', ref: status.ref, label: 'Revisão' })
        const g = guest()
        ok(g, 'aba do agente viva')
        ok((await g.executeJavaScript(`document.getElementById('resumo-salvo').innerText`)) === 'Resumo: Feito em segundo plano', 'resumo preenchido com a janela minimizada')
        ok((await g.executeJavaScript(`document.getElementById('status-atual').innerText`)) === 'Status atual: Revisão', 'status mudou com a janela minimizada')
        ok(bw.isMinimized() && !bw.isFocused(), 'o agente não restaurou nem focou a janela')
        ok((await bjs('location.hash')).startsWith('#/configuracoes') && !(await bjs(`!!document.querySelector('.panel-col')`)), 'a pessoa continua em Configurações, sem painel aberto à força')
      } finally {
        ipcMain.removeHandler('desktop:browser-cdp')
        ipcMain.removeAllListeners('desktop:browser-interrupt')
        if (!bw.isDestroyed()) bw.destroy()
        await new Promise((resolve) => server.close(resolve))
        await win.loadURL(BASE + '/#/novo')
        await until(`!!${tid('shell')}`, 'tour de volta')
      }
    })

    // Grafo no painel do chat: desenha as notas do projeto DESSE chat num canvas de tamanho real, e troca com o projeto.
    await step('painel-grafo-projeto', async () => {
      const PB = `p-${randomUUID().slice(0, 8)}`, cb = `c-${randomUUID().slice(0, 8)}`
      await cmd('conversation.create', { conversationId: cb, agentId: 'claude', title: 'Projeto B', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'ow-beta-')) })
      await cmd('project.create', { projectId: PB, name: 'beta', conversationId: cb })
      const notes = { [PROJECT]: { 'Alfa.md': '# Alfa\n\n[[AlfaDois]]\n', 'AlfaDois.md': '# AlfaDois\n' },
        [PB]: { 'Beta.md': '# Beta\n\n[[BetaDois]] [[BetaTres]]\n', 'BetaDois.md': '# BetaDois\n', 'BetaTres.md': '# BetaTres\n', 'BetaQuatro.md': '# BetaQuatro\n\n[[Beta]]\n' } }
      for (const [scope, files] of Object.entries(notes))
        for (const [p, text] of Object.entries(files))
          ok((await api('/api/brain/note', { method: 'POST', body: JSON.stringify({ scope, path: p, text }) })).status < 300, `nota ${p}`)
      const drawn = async (conv, name) => {
        await openConv(conv)
        await panelOpen('graph')
        await until(`(() => { const c = document.querySelector('.panel-body [data-testid=brain-graph] canvas'); if (!c) return false
          const r = c.getBoundingClientRect(); return r.width > 50 && r.height > 50 })()`, `grafo visível no chat de ${name}`)
        return Number(/\d+/.exec(await js(`document.querySelector('.panel-body [data-testid=brain-graph] canvas').getAttribute('aria-label')`))?.[0])
      }
      const want = async (scope) => (await api(`/api/brain/graph?scope=${scope}`)).body.nodes.length
      const a = await drawn(seedConv, 'demo')
      ok(a === (await want(PROJECT)), `grafo do projeto demo com ${a} nós`)
      const b = await drawn(cb, 'beta')
      ok(b === (await want(PB)) && b !== a, `grafo do projeto beta com ${b} nós (demo: ${a})`)
      await shot('painel-grafo-projeto')
    })

    const findVault = (dir, depth = 0) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === 'node_modules' || e.name === 'demo') continue
        const p = path.join(dir, e.name)
        if (e.name === 'brain' && fs.existsSync(path.join(p, PROJECT))) return path.join(p, PROJECT)
        if (depth < 3) { const r = findVault(p, depth + 1); if (r) return r }
      }
      return null
    }

    // Ao vivo: o que um agente muda nos arquivos do cofre aparece no quadro, nas notas e no grafo sem reabrir o painel.
    await step('painel-ao-vivo', async () => {
      const mk = async (title, status) => (await api('/api/brain/card', { method: 'POST', body: JSON.stringify({ scope: PROJECT, title, status }) })).body.path
      const agentCard = await mk('Cartão do agente', 'doing')
      const mouseCard = await mk('Cartão do mouse', 'backlog')
      const vault = findVault(HOME)
      ok(vault, 'pasta do cofre do projeto')
      const colOf = (title) => `[...document.querySelectorAll('.panel-body .board-col')].find((c) => [...c.querySelectorAll('.board-card')].some((b) => b.innerText.includes(${JSON.stringify(title)})))?.dataset.status`
      await openConv(seedConv)
      await panelOpen('kanban')
      await until(`${colOf('Cartão do agente')} === 'doing'`, 'cartão do agente em Fazendo')
      await shot('painel-ao-vivo-antes')
      const f = path.join(vault, ...agentCard.split('/'))
      fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^status: doing$/m, 'status: review'))
      await until(`${colOf('Cartão do agente')} === 'review'`, 'cartão foi para Revisão sem reabrir', 3000)
      // Mouse: arrasta o cartão para Fazendo; ele fica lá e o arquivo diz isso.
      const box = (sel) => js(`(() => { const b = ${sel}.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + Math.min(b.height / 2, 40)) } })()`)
      const from = await box(`[...document.querySelectorAll('.panel-body .board-card')].find((b) => b.innerText.includes('Cartão do mouse'))`)
      // The narrow panel shows one column and a sliver of the next: drop on the visible part of Fazendo.
      const to = await js(`(() => { const v = document.querySelector('.panel-body .board-cols').getBoundingClientRect(), b = document.querySelector('.panel-body .board-col[data-status=doing]').getBoundingClientRect()
        return { x: Math.round((Math.max(b.left, v.left) + Math.min(b.right, v.right)) / 2), y: Math.round(b.top + 60) } })()`)
      // Real mouse through CDP: press and move start Chromium's drag; the intercepted drag data is then dropped on the column.
      const d = wc.debugger
      const mouse = (type, p) => d.sendCommand('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
      await d.sendCommand('Input.setInterceptDrags', { enabled: true })
      const dragData = new Promise((r) => { const on = (_e, m, params) => m === 'Input.dragIntercepted' && (d.off('message', on), r(params.data)); d.on('message', on) })
      await mouse('mousePressed', from)
      for (let i = 1; i <= 8; i++) await mouse('mouseMoved', { x: Math.round(from.x + ((to.x - from.x) * i) / 8), y: Math.round(from.y + ((to.y - from.y) * i) / 8) })
      const data = await dragData
      for (const type of ['dragEnter', 'dragOver', 'dragOver', 'drop']) await d.sendCommand('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data }), await sleep(50)
      await mouse('mouseReleased', to)
      await d.sendCommand('Input.setInterceptDrags', { enabled: false })
      await until(`${colOf('Cartão do mouse')} === 'doing'`, 'cartão arrastado para Fazendo', 3000)
      const mf = path.join(vault, ...mouseCard.split('/'))
      for (const end = Date.now() + 3000; Date.now() < end && !/^status: doing$/m.test(fs.readFileSync(mf, 'utf8')); await sleep(100));
      ok(/^status: doing$/m.test(fs.readFileSync(mf, 'utf8')), 'arquivo do cartão diz doing')
      await sleep(600) // the watcher's echo of our own write lands inside this window: the card must not jump back
      ok((await js(colOf('Cartão do mouse'))) === 'doing', 'cartão continua em Fazendo depois do eco do watcher')
      ok((await js(`[...document.querySelectorAll('.panel-body .board-card')].filter((b) => b.innerText.includes('Cartão do mouse')).length`)) === 1, 'sem cartão duplicado')
      await shot('painel-ao-vivo-depois')
      // Notas (página do Segundo Cérebro, escopo do projeto): um título mudado no disco aparece na lista.
      await js(`document.querySelector('button.crumb').click(), location.hash = '#/cerebro'`)
      await until(`!!${tid('brain')}`, 'página do cérebro')
      await until(`[...document.querySelectorAll('[data-testid=brain] .brain-item')].some((b) => b.innerText.includes('AlfaDois'))`, 'nota AlfaDois na lista')
      fs.writeFileSync(path.join(vault, 'AlfaDois.md'), '# AlfaDois Renomeada\n')
      await until(`[...document.querySelectorAll('[data-testid=brain] .brain-item')].some((b) => b.innerText.includes('AlfaDois Renomeada'))`, 'título novo na lista sem reabrir', 3000)
      await shot('painel-ao-vivo-notas')
      // Grafo: uma nota nova vira um nó.
      await openConv(seedConv)
      await panelOpen('graph')
      const nodes = () => js(`Number(/\\d+/.exec(document.querySelector('.panel-body [data-testid=brain-graph] canvas')?.getAttribute('aria-label') ?? '')?.[0] ?? -1)`)
      await until(`!!document.querySelector('.panel-body [data-testid=brain-graph] canvas')`, 'grafo aberto')
      const n0 = await nodes()
      fs.writeFileSync(path.join(vault, 'AoVivo.md'), '# AoVivo\n\n[[Alfa]]\n')
      await until(`Number(/\\d+/.exec(document.querySelector('.panel-body [data-testid=brain-graph] canvas')?.getAttribute('aria-label') ?? '')?.[0] ?? -1) === ${n0 + 1}`, 'nó novo no grafo sem reabrir', 3000)
    })

    // Quadro cheio no painel: cabe na altura, cada coluna rola sozinha, concluídos resumidos e o estado real de cada chat no cartão.
    await step('quadro-painel-cheio', async () => {
      await api('/api/brain/card', { method: 'POST', body: JSON.stringify({ scope: PROJECT, title: 'Primeiro cartão', status: 'backlog' }) }) // makes the folder
      const kanban = path.join(findVault(HOME), 'kanban')
      const put = (id, title, status, order, thread) => fs.writeFileSync(path.join(kanban, `card-${id}.md`),
        ['---', `title: "${title}"`, `status: ${status}`, ...(thread ? [`thread: "${thread}"`] : []), `order: ${order}`, `created: ${Date.now() - 86_400_000}`, '---', ''].join('\n'))
      const works = async (title, line, msg) => {
        const c = await newConv(title, { project: true })
        await openConv(c)
        scenario(line)
        await sendText(msg)
        return c
      }
      const ready = await works('Texto da página inicial', 'claude-turn', 'Responda só: ok')
      await turnDone(ready)
      // Two chats change the same file of the project's folder, one with an edit tool and one from the terminal, and go on working.
      const edit = `claude-edit-file STALL_AT=27`
      const one = await works('Cabeçalho do site', edit, 'Edite o arquivo')
      await until(`${all('tool-row')}.length > 0`, 'primeiro chat editou', 15_000)
      const input = { command: 'echo oi > a.txt' }
      const shell = derive('claude-bash-write', 'claude-edit-file', (events) => events.map((e) => {
        if (e.dir !== 'out') return e
        const m = JSON.parse(e.line), use = m.event?.content_block ?? m.message?.content?.[0]
        if (use?.type === 'tool_use') Object.assign(use, { name: 'Bash' }, m.message && { input })
        if (m.event?.delta?.partial_json) m.event.delta.partial_json = JSON.stringify(input)
        return { ...e, line: JSON.stringify(m) }
      }))
      const two = await works('Rodapé do site', `${shell} STALL_AT=27 HOLD=27 ${fsOps(24, { 'a.txt': 'oi' })}`, 'Edite o arquivo')
      await until(`${all('tool-row')}.length > 0`, 'comando do segundo chat na tela', 15_000)
      ok(!(await state()).conversations.some((c) => c.sameFile), 'aviso antes de o comando terminar')
      letGo()
      const same = async (id) => (await state()).conversations.find((c) => c.id === id)?.sameFile
      for (const end = Date.now() + 15_000; Date.now() < end && !((await same(one)) && (await same(two))); await sleep(200));
      ok((await same(one))?.chat === 'Rodapé do site' && (await same(two))?.chat === 'Cabeçalho do site', `aviso do mesmo arquivo: ${JSON.stringify([await same(one), await same(two)])}`)
      const asks = await works('Escolha da cor', 'claude-ask-question', 'Pergunte a cor')
      await until(`!!${tid('question')}`, 'pergunta na tela', 15_000)

      for (let i = 0; i < 240; i++) put(`feito-${i}`, `Entrega concluída ${i + 1}`, 'done', i, i === 0 ? asks : undefined) // the oldest finished one waits for the person: never hidden
      for (let i = 0; i < 56; i++) put(`fila-${i}`, `Ideia guardada ${i + 1}`, i % 4 ? 'backlog' : 'doing', i)
      put('um', 'Refazer o cabeçalho', 'doing', -2, one)
      put('dois', 'Refazer o rodapé', 'doing', -1, two)
      put('cor', 'Escolher a cor da marca', 'doing', 102, asks)
      put('texto', 'Texto da página inicial', 'review', 1, ready)
      await openConv(one)
      await until(`document.body.innerText.includes(${JSON.stringify(T('notice.same_file', { name: 'Ana', chat: 'Rodapé do site', file: '§' }).split('§')[1].trim())})`, 'aviso no chat de quem mudou primeiro')
      await panelOpen('kanban')
      const col = (st) => `document.querySelector('.panel-body .board-col[data-status=${st}]')`
      const liveOf = (title) => js(`[...document.querySelectorAll('.panel-body .board-card')].filter((c) => c.innerText.includes(${JSON.stringify(title)})).map((c) => [...c.querySelectorAll('[data-live]')].map((x) => x.dataset.live).join())[0]`)
      await until(`${col('done')}?.querySelector('.board-count').textContent === '240' && ${col('doing')}.querySelectorAll('.board-card').length >= 17`, 'cartões no quadro')
      await until(`${col('doing')}.querySelector('.board-card').innerText.includes('Escolher a cor')`, 'quem espera a pessoa vem primeiro')
      ok((await liveOf('Escolher a cor')) === 'waiting' && (await liveOf('Refazer o cabeçalho')) === 'working,same' && (await liveOf('Refazer o rodapé')) === 'working,same' && (await liveOf('Texto da página')) === 'ready', 'estado dos chats nos cartões')
      /** The board ends inside what is seen, with its sideways bar; each column scrolls by itself under its title. */
      const fits = async (where, scope = '.panel-body') => {
        const r = await js(`(() => { const box = document.querySelector('${scope}'), b = box.getBoundingClientRect(), cols = box.querySelector('.board-cols'), c = cols.getBoundingClientRect()
          const doing = box.querySelector('.board-col[data-status=doing]'), list = doing.querySelector('.board-cards')
          list.scrollTop = 99999
          const h = doing.querySelector('.board-col-head').getBoundingClientRect()
          const r = { page: box.scrollHeight - box.clientHeight, bottom: c.bottom - Math.min(b.bottom, innerHeight), inside: list.scrollTop, head: h.top >= b.top && h.bottom <= b.bottom, sideways: cols.scrollWidth - cols.clientWidth, nav: getComputedStyle(box.querySelector('.board-nav')).display }
          list.scrollTop = 0
          return r })()`)
        ok(r.page <= 1 && r.bottom <= 0 && r.inside > 0 && r.head, `quadro ${where} não cabe na altura: ${JSON.stringify(r)}`)
        return r
      }
      const narrow = await fits('no painel')
      ok(narrow.sideways > 0 && narrow.nav === 'flex', `painel estreito sem os nomes das colunas: ${JSON.stringify(narrow)}`)
      await shot('quadro-painel-escuro')
      const inSight = (st) => `(() => { const v = document.querySelector('.panel-body .board-cols').getBoundingClientRect(), c = ${col(st)}.getBoundingClientRect(); return c.left >= v.left - 1 && c.right <= v.right + 1 })()`
      await click('board-nav-doing')
      await until(inSight('doing'), 'Fazendo à vista')
      await shot('quadro-painel-fazendo')
      await click('board-nav-done')
      await until(`${inSight('done')} && ${tid('board-nav-done')}.hasAttribute('data-on')`, 'Concluído à vista')
      const done = () => js(`${col('done')}.querySelectorAll('.board-card').length`)
      ok(await js(`[...document.querySelectorAll('.board-nav-name')].every((e) => e.scrollWidth <= e.clientWidth)`), 'nome de coluna cortado')
      ok((await done()) === 7 && (await js(`${col('done')}.querySelectorAll('.board-card')[6].querySelector('[data-live=waiting]') !== null`)) && (await js(`${col('done')}.querySelector('.board-card').innerText.includes('Entrega concluída 240')`)), 'só os concluídos mais novos')
      await shot('quadro-painel-concluidos')
      // From the click (or the drag over a card) to the page drawn again.
      const ms = await js(`(async () => { const t = performance.now(); document.querySelector('[data-testid=board-done-all]').click(); while (${col('done')}.querySelectorAll('.board-card').length < 240) await null; const draw = performance.now() - t; document.body.offsetHeight; return [draw, performance.now() - t] })()`)
      await until(`${col('done')}.querySelectorAll('.board-card').length === 240`, 'todos os concluídos')
      const drag = await js(`(async () => { const cards = ${col('done')}.querySelectorAll('.board-card'), ts = []
        for (let i = 0; i < 20; i++) { const t = performance.now(); cards[i].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true }))
          while (!cards[i].dataset.before) await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0) })
          document.body.offsetHeight; ts.push(performance.now() - t) }
        document.querySelector('.panel-body .board-card').dispatchEvent(new DragEvent('dragend', { bubbles: true }))
        return ts.sort((a, b) => a - b)[10] })()`)
      const roll = await js(`(async () => { const l = ${col('done')}.querySelector('.board-cards'), ts = []
        for (let i = 0; i < 40; i++) { const t = performance.now(); l.scrollTop += 300; l.offsetHeight; ts.push(performance.now() - t); await new Promise((r) => setTimeout(r, 16)) }
        l.scrollTop = 0; return Math.max(...ts) })()`)
      console.log(`[ui]      300 cartões: mostrar todos ${ms[1].toFixed(1)} ms (${ms[0].toFixed(1)} sem o layout), passo do arrastar (mediana) ${drag.toFixed(1)} ms, pior rolagem ${roll.toFixed(1)} ms`)
      await fits('com todos os concluídos')
      await openConv(ready), await openConv(one)
      await until(`${col('done')}?.querySelectorAll('.board-card').length === 240`, 'a escolha ficou guardada')
      await click('board-done-all')
      await until(`${col('done')}.querySelectorAll('.board-card').length === 7`, 'de volta aos mais novos')
      // The card's window opens the chat it is linked to.
      await click('board-nav-doing')
      await until(inSight('doing'), 'Fazendo à vista')
      await js(`${col('doing')}.querySelector('.board-card').click()`)
      await until(`${tid('board-chat')}?.innerText.trim() === ${JSON.stringify(T('rt.openChat'))}`, 'cartão abre o chat ligado')
      ok(await js(`(() => { const r = document.querySelector('.board-scrim').getBoundingClientRect(); return r.width === innerWidth && r.height === innerHeight })()`), 'janela do cartão presa no painel')
      await js(`document.querySelector('.board-dialog-head .icon-btn').click()`)
      nativeTheme.themeSource = 'light'
      await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => +x > 180)`, 'tema claro aplicado', 3000)
      await shot('quadro-painel-claro')
      await width(560, 700)
      await fits('na janela estreita')
      await shot('quadro-painel-560-claro')
      nativeTheme.themeSource = 'dark'
      await width(1440, H)
      await go('#/cerebro/quadro', 'board')
      await until(`document.querySelectorAll('.board-card').length > 0`, 'quadro na página')
      await fits('na página', '.brain-note')
      await shot('quadro-pagina')
      waits(DEAF)
      for (const c of (await state()).conversations) if (c.activeTurn) await cmd('turn.stop', { turnId: c.activeTurn.id })
      await until(`document.querySelectorAll('.board-col[data-status=doing] [data-live=stopped]').length === 2`, 'parados pela pessoa não estão prontos', 30_000)
      await shot('quadro-parados')
      await openConv(one)
      await settle()
    })

    await step('guiar-enter', async () => {
      // 1. Native: a tool is running, no approval open -> the line enters the same turn.
      const a = await newConv('Guiar nativo')
      await openConv(a)
      scenario('claude-steer-tool')
      await sendText('Rode `sleep 4 && echo a` e depois diga fim.')
      await toolOpen(a)
      await type('composer-input', 'Diga também: B')
      await until(`${tid('steer-now')}?.title === ${JSON.stringify(T('steer.titleNative', { agent: 'Ana' }))}`, `título "${T('steer.titleNative', { agent: 'Ana' })}"`)
      ok(await has('steer-hint') && await has('steer-now') && await has('steer-bar') && await has('steer-interrupt'), 'sem barra de direção, dica "Enter enfileira" ou Guiar agora com o agente ocupado')
      const out = await js(`(() => { const f = document.querySelector('form.composer').getBoundingClientRect()
        return [...document.querySelectorAll('.composer-row > *')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.right > f.right + 0.5 }).map((e) => e.className) })()`)
      ok(!out.length, 'fora da caixa com o painel aberto: ' + out.join(', '))
      await shot('guiar-nativo-antes')
      key('Enter', [MOD])
      let s = await turnDone(a)
      ok(sent('message.send').some((p) => p.payload.mode === 'steer' && p.payload.text === 'Diga também: B'), 'Ctrl/Cmd+Enter com o agente ocupado não mandou mode=steer')
      const steered = s.messages.find((m) => m.text === 'Diga também: B')
      ok(steered?.steered === 'native', `a mensagem não guiou nativo: ${JSON.stringify(steered)}`)
      ok(new Set(s.messages.filter((m) => m.author === 'agent').map((m) => m.turnId)).size === 1, 'guiar nativo abriu outro turno')
      ok(userContents().filter((c) => c === 'Diga também: B').length === 1, 'a linha guiada não chegou exatamente uma vez à CLI')
      // Checked live (no reload) at the end of the step, so the restart and attachment parts still run if it is missing.
      const bubble = await until(`!!${tid('msg-steer')}`, 'bolha "Guiou" dentro do turno').then(() => '', (e) => e.message)
      await settle()
      finished = a
      // 2. Restart: text streaming, no tool -> the turn stops and restarts with the message.
      const b = await newConv('Guiar reinicia')
      await openConv(b)
      // The CLI takes 3 s to confirm the interrupt (recorded timing zeroed otherwise): time to see the steer wait in the tray.
      scenario(`${derive('claude-interrupt-slow', 'claude-interrupt-then-send', (lines) => lines.map((l) => (l.kind === 'header' ? l
        : { ...l, dt: /"control_response"/.test(l.line ?? '') ? 3000 : 0 })))} 1`)
      // Enter while Enviar is off is a silent no-op (a full run once lost this line that way): the upload is held, so sendText
      // must wait for Enviar and send once the attachment is ready, never press Enter into a blocked composer.
      const list = path.join(HOME, 'lista.txt')
      fs.writeFileSync(list, 'um\n')
      await wc.debugger.sendCommand('Fetch.enable', { patterns: [{ urlPattern: '*/api/attachments?*', requestStage: 'Request' }] })
      let early
      try {
        await setFiles([list])
        await until(`!!document.querySelector('.chip-bar')`, 'anexo subindo')
        early = sendText('Conte de 1 a 40 por extenso.')
        early.catch(() => {})
        await sleep(600)
        ok(!sent('message.send').some((p) => p.payload.conversationId === b), 'mandou com o anexo ainda subindo')
      } finally {
        for (const id of paused.splice(0)) await wc.debugger.sendCommand('Fetch.continueRequest', { requestId: id }).catch(() => {})
        await wc.debugger.sendCommand('Fetch.disable')
      }
      await early
      await until(`${all('msg-agent')}.some((e) => e.innerText.trim().length > 0)`, 'texto chegando', 15_000)
      await running(b)
      try {
        await width(480) // a narrow composer hides the other rows' status, never this one
        await type('composer-input', 'Pare e diga só: C')
        await until(`${tid('steer-now')}?.title === ${JSON.stringify(T('steer.titleRestart'))}`, `título "${T('steer.titleRestart')}"`)
        key('Enter', [MOD])
        // While the turn stops, the steer waits first in line: the tray says "Guiando…", never "Começa quando Ana terminar".
        await until(`${all('queue-row')}.some((e) => e.innerText.includes('Pare e diga só: C'))`, 'guia esperando a parada na bandeja', 3000)
        const waitRow = (await queueTexts()).find((x) => x.includes('Pare e diga só: C')) ?? ''
        ok(waitRow.includes(T('queue.why.steering')) && !waitRow.includes(P('queue.why.lane_busy')), `linha do guia esperando: ${JSON.stringify(waitRow)}`)
        await shot('guiar-reinicio-esperando')
      } finally {
        await width(W)
      }
      s = await turnDone(b)
      ok(s.messages.find((m) => m.text === 'Pare e diga só: C')?.steered === 'restart', 'a mensagem não guiou por reinício')
      ok(inLines().some((l) => /"subtype":"interrupt"/.test(l)), 'o reinício não interrompeu a CLI')
      await until(`!!${tid('restarted')}`, '"Reiniciado para seguir sua mensagem"')
      await shot('guiar-reinicio')
      await settle()
      // 3. With an attachment: always a restart, the attachment is never dropped.
      const c = await newConv('Guiar com anexo')
      await openConv(c)
      scenario('claude-stop-during-tool')
      await sendText('Use a ferramenta Bash agora para executar: sleep 20 && echo fim')
      await toolOpen(c)
      const f = path.join(HOME, 'nota.txt')
      fs.writeFileSync(f, 'anexo\n')
      await setFiles([f])
      await until(`!document.querySelector('.chip-bar') && ${all('chip')}.length > 0`, 'anexo pronto', 15_000)
      await type('composer-input', 'Veja isto')
      await until(`${tid('steer-now')}?.title === ${JSON.stringify(T('steer.titleAttach'))}`, `título "${T('steer.titleAttach')}"`)
      key('Enter', [MOD])
      await turnDone(c)
      ok(userContents().some((x) => x.includes('Veja isto') && x.includes('nota.txt')), 'o anexo não chegou com a mensagem guiada')
      await settle()
      ok(!bubble, `${bubble} (só aparece depois de reabrir a conversa)`)
    })

    await step('enfileirar-ctrl-enter', async () => {
      const c = await newConv('Enfileirar')
      await openConv(c)
      scenario(`claude-two-turns HOLD=${outLine('claude-two-turns', (l) => /"type":"assistant"/.test(l))}`) // the first turn runs until the line is seen in the queue
      await sendText('Responda só: um')
      await running(c)
      await type('composer-input', 'Diga só: fila')
      await shot('enfileirar-ocupado')
      key('Enter')
      await until(`${all('queue-row')}.some((e) => e.innerText.includes('Diga só: fila'))`, 'linha na fila', 5000)
      ok(sent('message.send').some((p) => p.payload.mode === 'queue'), 'Enter com o agente ocupado não mandou mode=queue')
      ok(!(await js(`${all('msg-person')}.some((e) => e.innerText.includes('Diga só: fila'))`)), 'mensagem na fila apareceu na linha do tempo')
      await shot('enfileirar-bandeja')
      letGo()
      const s = await turnDone(c, 40_000, 2)
      ok(s.messages.filter((m) => m.author === 'agent').length === 2, 'a mensagem da fila não rodou depois')
      await until(`!${tid('queue-tray')}`, 'bandeja some quando a fila esvazia')
      await settle()
    })

    await step('confiar-pasta', async () => {
      // A folder whose own Claude settings run something: one card, the message still goes, and the choice can be reviewed.
      const dir = path.join(path.dirname(REPO), 'clonado')
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true })
      fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node scripts/preparar.js --instalar' }] }] }, env: { NODE_OPTIONS: '--require ./x.js' } }))
      const c = crypto.randomUUID()
      await cmd('conversation.create', { conversationId: c, agentId: 'claude', title: 'Clonado', cwd: dir })
      await openConv(c)
      await until(`!!${tid('folder-trust')}`, 'cartão "Confiar nesta pasta?"')
      const t = await text('folder-trust')
      ok(t.includes('node scripts/preparar.js --instalar') && t.includes('NODE_OPTIONS'), `cartão: ${t}`)
      await shot('confiar-pasta')
      await width(480)
      await shot('confiar-pasta-estreito')
      await width(W)
      await click('trust-no')
      await until(`!${tid('folder-trust')}`, 'cartão some')
      scenario('claude-turn')
      await sendText('Oi')
      await turnDone(c)
      ok(!(await has('folder-trust')), 'a pergunta voltou sozinha')
      await openThreadPanel()
      await until(`!!${tid('td-folder-trust')}`, 'linha para rever no painel da thread')
      await shot('confiar-pasta-rever')
      await click('td-folder-trust')
      await until(`!!${tid('trust-yes')}`, 'cartão de volta')
      await click('trust-yes')
      await until(`!${tid('folder-trust')}`, 'pasta confiada')
      // The way back from "Confiar": the details row stays, and the card can take the trust away.
      if (!(await has('td-folder-trust'))) await openThreadPanel()
      await until(`${tid('td-folder-trust')}?.innerText.includes(${JSON.stringify(T('trust.on'))})`, 'linha da pasta confiável')
      await click('td-folder-trust')
      await until(`!!${tid('trust-no')}`, 'cartão para tirar a confiança')
      await click('trust-no')
      await until(`!${tid('folder-trust')} && ${tid('td-folder-trust')}?.innerText.includes(${JSON.stringify(T('trust.off'))})`, 'confiança retirada')
      if (await has('thread-details-card')) await click('thread-details')
    })

    await step('cartao-estrela', async () => {
      // The "star on GitHub" card (off in every other step) never covers the message box, whatever the window's width.
      await js(`localStorage.setItem('openwizard.starPrompt.v1', '{"sessions":5,"completedTurns":9}')`)
      const loaded = new Promise((r) => wc.once('did-finish-load', r))
      wc.reload()
      await loaded
      const c = await newConv('Estrela')
      await openConv(c)
      await js(`void (() => { const real = window.fetch; window.fetch = (u, ...a) => String(u).includes('/api/github/star') ? Promise.resolve(Response.json({ status: 'unstarred', canStarDirect: false })) : real(u, ...a) })()`)
      scenario('claude-turn')
      await sendText('Oi')
      await turnDone(c)
      await until(`!!${tid('star-prompt')}`, 'cartão da estrela depois do turno')
      await type('composer-input', 'Próximo pedido')
      const covered = []
      try {
        for (const w of [W, 900, 600, 400]) {
          await width(w)
          await shot(`cartao-estrela-${w}`)
          if (await js(`(() => { const a = ${tid('star-prompt')}.getBoundingClientRect(), b = document.querySelector('form.composer').getBoundingClientRect()
            return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top })()`)) covered.push(w)
        }
      } finally {
        await width(W)
      }
      ok(!covered.length, `o cartão da estrela cobre a caixa de mensagem com a janela em ${covered.join(', ')} px`)
      await click('star-prompt-never')
      await until(`!${tid('star-prompt')}`, 'cartão fechado')
    })

    await step('compositor-ocupado-estreito', async () => {
      // Busy with text in the box (dica, Enfileirar, Guiar): the row fits the composer's own column, whatever narrows it.
      const c = await newConv('Estreito', { project: true })
      await openConv(c)
      scenario('claude-stop-during-tool')
      await sendText('Use a ferramenta Bash agora para executar: sleep 20 && echo fim')
      await toolOpen(c)
      await type('composer-input', 'Diga também: B')
      await until(`!!${tid('steer-now')} && !!${tid('where-chip')}`, 'Guiar agora e "Pasta do projeto" com o agente ocupado')
      /** Enfileirar and Guiar inside the box and on top (a click lands on them); the place chip keeps its icon; no sideways scroll. */
      const fitsBox = async (where) => {
        const bad = await js(`(() => { const f = document.querySelector('form.composer').getBoundingClientRect(), out = []
          for (const id of ['steer-bar', 'steer-interrupt', 'steer-now', 'send', 'where-chip']) {
            const e = document.querySelector('[data-testid=' + id + ']'), r = e?.getBoundingClientRect()
            if (!r?.width) { out.push(id + ' sumiu'); continue }
            if (r.left < f.left - 0.5 || r.right > f.right + 0.5) out.push(id + ' fora da caixa (' + Math.round(r.left) + '-' + Math.round(r.right) + ' em ' + Math.round(f.left) + '-' + Math.round(f.right) + ')')
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
            if (id !== 'where-chip' && id !== 'steer-bar' && !e.contains(hit)) out.push(id + ' coberto por ' + (hit ? hit.tagName + '.' + hit.className : 'nada'))
          }
          if (!document.querySelector('[data-testid=where-chip] svg')?.getBoundingClientRect().width) out.push('chip do lugar sem ícone')
          const tl = document.querySelector('.tl')
          if (tl && tl.scrollWidth > tl.clientWidth + 1) out.push('linha do tempo rola de lado (' + tl.scrollWidth + ' > ' + tl.clientWidth + ')')
          if (document.documentElement.scrollWidth > innerWidth + 1) out.push('página rola de lado (' + document.documentElement.scrollWidth + ')')
          if (!document.querySelector('[data-testid=working-pill] .tl-step')?.getBoundingClientRect().width) out.push('cabeçalho do turno sem texto')
          return out.join('; ') || null })()`)
        ok(!bad, `composer ocupado ${where}: ${bad}`)
      }
      try {
        await width(900)
        await panelOpen('changes')
        await shot('ocupado-900-mudancas')
        await fitsBox('em 900 com Mudanças')
        await click('panel-toggle')
        await until(`!document.querySelector('.panel-col')`, 'painel fechado')
        for (const w of [600, 560]) { // 600: the narrowest column (rail and sidebar both docked)
          await width(w)
          ok(await js(`(() => { const s = document.querySelector('.sidebar'); return !!s && s.getBoundingClientRect().width > 0 && getComputedStyle(s).position !== 'absolute' })()`), `barra lateral não está fixa em ${w}`)
          await shot(`ocupado-${w}-barra`)
          await fitsBox(`em ${w} com a barra lateral`)
        }
        await width(400)
        await shot('ocupado-400')
        await fitsBox('em 400')
      } finally {
        await width(W)
      }
      await setValue('composer-input', '')
      await click('stop-composer')
      await turnDone(c, 30_000, 0)
      await settle()
      // An approved command's line ("Rodou mkdir · Aprovado por você · 21:05 · 1,2 s") in a narrow column clips its end, never
      // scrolls the timeline sideways.
      const a = await newConv('Aprovado')
      await openConv(a)
      scenario('claude-approval-allow')
      await sendText('Use a ferramenta Bash agora para executar: mkdir teste-oi')
      await until(`!!${tid('approve')}`, 'cartão de aprovação', 15_000)
      await click('approve')
      await turnDone(a)
      await settle()
      if (await has('fold')) await click('fold', -1)
      await until(`${all('tool-row')}.some((e) => e.innerText.includes(${JSON.stringify(P('tool.approved'))}))`, 'linha do comando aprovado')
      try {
        await width(484) // the narrowest column with the sidebar docked
        await shot('aprovado-484')
        const tl = await js(`(() => { const t = document.querySelector('.tl'); return t.scrollWidth > t.clientWidth + 1 ? t.scrollWidth + ' > ' + t.clientWidth : null })()`)
        ok(!tl, `linha do tempo rola de lado em 484: ${tl}`)
      } finally {
        await width(W)
      }
    })

    let qc = null
    await step('fila-editar-segura-mover-apagar-desfazer', async () => {
      qc = await newConv('Fila')
      await openConv(qc)
      scenario('claude-stop-during-tool', 'claude-resume')
      await sendText('Use a ferramenta Bash agora para executar: sleep 20 && echo fim')
      await toolOpen(qc)
      for (const [i, m] of ['fila um', 'fila dois', 'fila três'].entries())
        await sendText(m), await until(`${all('queue-row')}.length === ${i + 1}`, `${i + 1} na fila`)
      // Edit: the row holds its lane ("Em edição") until saved.
      await hover('queue-row', 1)
      await clickIn('queue-row', 'queue-edit', 1)
      await until(`!!${tid('queue-editing')} && ${tid('composer-input')}.value === 'fila dois'`, 'faixa "Editando mensagem da fila" com o texto')
      await until(`${all('queue-row')}[1]?.innerText.includes(${JSON.stringify(P('queue.why.editing'))})`, '"Em edição" na linha')
      let s = await snap(qc)
      ok(s.queue.some((x) => x.holdReason === 'editing'), 'a linha em edição não ficou presa')
      await shot('fila-editando')
      await setValue('composer-input', 'fila dois editada')
      key('Enter')
      await until(`${all('queue-row')}[1]?.innerText.includes('fila dois editada') && !${tid('queue-editing')}`, 'texto salvo na fila')
      // Move: Alt+Up on the third row puts it second; the move is announced.
      await js(`${all('queue-row')}[2].focus()`)
      key('Up', ['alt'])
      await until(`${all('queue-row')}[1]?.innerText.includes('fila três')`, 'Alt+↑ subiu a linha')
      ok((await body()).includes(T('queue.moved', { pos: 2, n: 3 })) || await js(`[...document.querySelectorAll('[aria-live]')].some((e) => e.textContent.includes(${JSON.stringify(T('queue.moved', { pos: 2, n: 3 }))}))`), 'mudança de posição não anunciada')
      // Delete + Desfazer: back at the same place.
      await hover('queue-row', 0)
      await clickIn('queue-row', 'queue-delete', 0)
      await until(`${all('queue-row')}.length === 2 && ${all('toast')}.some((e) => e.innerText.includes(${JSON.stringify(T('queue.deleted'))}))`, '"Tirada da fila." com Desfazer')
      await shot('fila-apagada')
      await click('toast-undo')
      await until(`${all('queue-row')}.length === 3 && ${all('queue-row')}[0].innerText.includes('fila um')`, 'Desfazer devolveu a linha no lugar')
      ok(JSON.stringify((await queueTexts()).map((t) => t.match(/fila \S+( editada)?/)?.[0])) === JSON.stringify(['fila um', 'fila três', 'fila dois editada']), `ordem: ${JSON.stringify(await queueTexts())}`)
    })

    await step('parar-segura-retomar', async () => {
      ok(qc, 'depende do passo da fila')
      await openConv(qc)
      await until(`!!${tid('stop-composer')}`, 'Parar no lugar de Enviar com a caixa vazia')
      await click('stop-composer')
      await until(`!!${tid('queue-resume')} && document.body.innerText.includes(${JSON.stringify(T('queue.stopped', { agent: 'Ana' }))})`, '"Fila parada" com Retomar fila', 15_000)
      ok(sent('turn.stop').length === 1 && sent('turn.stop')[0].payload.turnId, 'Parar não mandou turn.stop com o turno')
      for (const end = Date.now() + 15_000; Date.now() < end && (await snap(qc)).turn; await sleep(100)); // the stopped turn ends
      const s = await snap(qc)
      ok(!s.turn && s.queue.length === 3 && s.queue.every((x) => x.holdReason === 'stopped'), `a fila não ficou parada: ${JSON.stringify(s.queue.map((x) => [x.state, x.holdReason]))}`)
      // ponytail: no settle() here: the engine keeps the CLI warm while the lane has queued rows (held too); the next step restarts it.
    })

    await step('fila-sobrevive-reinicio', async () => {
      ok(qc, 'depende do passo da fila')
      const before = (await snap(qc)).queue.map((x) => x.deliveryId)
      // Between the restart and the reload the old page may still poll with the old token: a 401 there is the designed
      // path (engine.ts: a token from an earlier launch; the reload brings a fresh one), not a problem.
      allow = { http: /^401 / }
      await stopEngine(engine)
      await startApp()
      const loaded = new Promise((r) => wc.once('did-finish-load', r))
      wc.reload()
      await loaded
      allow = null
      await openConv(qc)
      await until(`${all('queue-row')}.length === 3`, 'três na fila depois de reiniciar')
      ok(JSON.stringify((await snap(qc)).queue.map((x) => x.deliveryId)) === JSON.stringify(before), 'a ordem da fila mudou no reinício')
      ok((await queueTexts())[2].includes('fila dois editada'), 'o texto editado não sobreviveu')
      await shot('fila-depois-de-reiniciar')
      await click('queue-resume')
      const s = await turnDone(qc, 30_000)
      ok(sent('queue.resume').length === 1, 'Retomar fila não mandou queue.resume')
      const line = userContents().at(-1) ?? ''
      ok(line.indexOf('fila um') < line.indexOf('fila três') && line.indexOf('fila três') < line.indexOf('fila dois editada'), `lote fora da ordem da fila: ${JSON.stringify(line)}`)
      ok(s.messages.filter((m) => m.author === 'person').length === 4, 'mensagens da fila perdidas')
      await settle()
    })

    const ask = async (title, rec) => {
      const c = await newConv(title)
      await openConv(c)
      scenario(rec)
      await sendText('Pergunte minha cor preferida: azul ou verde.')
      await until(`${all('question-option')}.length >= 2`, 'painel de pergunta com opções', 15_000)
      return c
    }
    await step('pergunta-1-9', async () => {
      const c = await ask('Pergunta', 'claude-ask-question')
      ok(await js(`[...document.querySelectorAll('[aria-live=assertive]')].some((e) => e.textContent.includes(${JSON.stringify(P('ask.announce'))}))`), 'pergunta não anunciada (aria-live assertive)')
      ok(await js(`!!document.querySelector('[role=radiogroup]') || ${all('question-option')}.every((e) => e.getAttribute('role') === 'radio')`), 'opções sem papel de rádio')
      ok((await js(`${all('question-option')}[0]?.querySelector('.qa-num')?.textContent?.trim()`)) === 'A', 'primeira opção sem emblema "A"')
      await shot('pergunta-painel')
      await focus('composer-input')
      key('2')
      await until(`${all('question-option')}[1]?.getAttribute('aria-checked') === 'true' || !${tid('question')}`, 'tecla 2 escolheu a segunda opção')
      if (await has('question-next')) await click('question-next')
      await turnDone(c)
      const ans = sent('attention.answer').at(-1)
      ok(ans?.payload.decision === 'allow' && JSON.stringify(ans.payload.answers ?? []).includes('erde'), `resposta: ${JSON.stringify(ans)}`)
      ok(inLines().some((l) => /updatedInput/.test(l) && /answers/.test(l)), 'a resposta não chegou à CLI em updatedInput.answers')
      await settle()
    })

    await step('pergunta-livre-anexo', async () => {
      const c = await ask('Pergunta livre', 'claude-ask-question')
      const f = path.join(HOME, 'paleta.txt')
      fs.writeFileSync(f, 'verde-água\n')
      await setFiles([f])
      await until(`!document.querySelector('.chip-bar') && ${all('chip')}.length > 0`, 'anexo da resposta pronto', 15_000)
      await type('composer-input', 'Prefiro verde-água')
      await shot('pergunta-livre')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('pergunta-opcoes-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
      key('Enter')
      if (await has('question-next')) await click('question-next')
      await turnDone(c)
      const ans = sent('attention.answer').at(-1)
      ok(JSON.stringify(ans?.payload ?? {}).includes('Prefiro verde-água') && ans.payload.attachments?.length === 1, `resposta livre: ${JSON.stringify(ans)}`)
      ok(inLines().some((l) => l.includes('Prefiro verde-') && l.includes('paleta.txt')), 'texto livre ou anexo não chegaram à CLI')
      await settle()
    })

    const askTwo = () => derive('claude-ask-two', 'claude-ask-question', (lines) => lines.map((l) => {
      if (l.dir !== 'out' || !/"can_use_tool"/.test(l.line ?? '')) return l
      const m = JSON.parse(l.line)
      const qs = m.request.input.questions
      qs.push({ ...qs[0], question: 'Qual tamanho você prefere?', header: 'Tamanho', options: [{ label: 'Pequeno', description: '' }, { label: 'Grande', description: '' }] })
      return { ...l, line: JSON.stringify(m) }
    }))
    await step('pergunta-revisar', async () => {
      const c = await ask('Revisar', askTwo())
      await focus('composer-input')
      key('2')
      await until(`/2 de 2|2 of 2/.test(${tid('question')}?.innerText ?? '')`, 'avançou para a pergunta 2')
      key('1')
      await until(`!!${tid('question-review')}`, 'passo "Revise suas respostas"', 5000)
      const r = await text('question-review')
      ok(r.includes('Verde') && r.includes('Pequeno'), `revisão: ${r}`)
      await shot('pergunta-revisao')
      await click('question-next')
      await turnDone(c)
      ok((sent('attention.answer').at(-1)?.payload.answers ?? []).length === 2, 'não mandou as duas respostas')
      await settle()
    })
    await step('pergunta-parcial', async () => {
      // Only the first of two answered: the review says "Sem resposta" and Enviar sends just the answered one (an empty entry is refused).
      const c = await ask('Parcial', askTwo())
      await focus('composer-input')
      key('2')
      await until(`/2 de 2|2 of 2/.test(${tid('question')}?.innerText ?? '')`, 'avançou para a pergunta 2')
      await click('question-next')
      await until(`!!${tid('question-review')}`, 'passo "Revise suas respostas"', 5000)
      const r = await text('question-review')
      ok(r.includes('Verde') && r.includes(T('ask.none')), `revisão: ${r}`)
      await click('question-next')
      await turnDone(c)
      const ans = sent('attention.answer').at(-1)?.payload.answers ?? []
      ok(ans.length === 1 && ans[0].choices[0] === 'Verde', `respostas: ${JSON.stringify(ans)}`)
      await settle()
    })

    const planTurn = async (title, ...after) => {
      const c = await newConv(title, { project: true })
      await openConv(c)
      // The snapshot can land before the page hears of the new conversation (its agent, so the Plano toggle, comes with it).
      await until(`!!${tid('plan-toggle')}`, 'botão Plano')
      scenario('claude-plan', ...after)
      if ((await js(`${tid('plan-toggle')}?.getAttribute('aria-pressed')`)) !== 'true') await click('plan-toggle')
      await until(`${tid('plan-toggle')}.getAttribute('aria-pressed') === 'true' && ${tid('composer-input')}.placeholder === ${JSON.stringify(T('planc.placeholder'))}`, 'Plano ligado ("O que planejar?")')
      await sendText('Planeje criar a.txt com o texto oi.')
      await until(`!!${tid('plan-card')} && !!${tid('implement')} && !!${tid('refine')} && !!${tid('plan-cancel')}`, 'cartão do plano com Implementar, Refinar e Cancelar', 20_000)
      await turnDone(c)
      ok(sent('message.send').at(-1)?.payload.plan === true, 'envio com Plano sem plan=true')
      ok(inlog().filter((e) => e.kind === 'spawn').at(-1).argv.join(' ').includes('--permission-mode plan'), 'CLI aberta sem --permission-mode plan')
      return c
    }
    await step('plano-implementar', async () => {
      const c = await planTurn('Plano implementar', `${EDIT} ${fsOps(editAt, { 'plano.txt': 'oi\n' })}`)
      ok(!fs.existsSync(path.join(REPO, 'plano.txt')), 'o turno de plano criou arquivo')
      await shot('plano-cartao')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('plano-cartao-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
      await click('implement')
      await turnDone(c, 20_000, 2)
      const p = sent('message.send').at(-1)?.payload
      ok(p?.text === 'Implemente o plano acima.' && !p.plan, `Implementar mandou: ${JSON.stringify(p)}`)
      ok(!inlog().filter((e) => e.kind === 'spawn').at(-1).argv.join(' ').includes('--permission-mode plan'), 'Implementar continuou no modo plano')
      ok(file('plano.txt') === 'oi\n', 'a implementação não criou o arquivo')
      await settle()
    })
    await step('plano-refinar', async () => {
      await planTurn('Plano refinar')
      await click('refine')
      await until(`${tid('plan-toggle')}.getAttribute('aria-pressed') === 'true' && document.activeElement === ${tid('composer-input')}`, 'Refinar: Plano ligado e foco na caixa')
      await settle()
    })
    await step('plano-cancelar', async () => {
      await planTurn('Plano cancelar')
      await click('plan-cancel')
      await until(`${tid('composer-input')}.value.includes('Planeje criar a.txt') && ${tid('plan-toggle')}.getAttribute('aria-pressed') !== 'true'`, 'Cancelar devolveu o pedido e desligou o Plano')
      await setValue('composer-input', '')
      await settle()
    })

    const settings = (hash) => go(hash, 'settings')
    await step('ajuste-plano-antes', async () => {
      await settings('#/configuracoes/conversas')
      await until(`!!${tid('set-plan-first')}`, 'ajuste "Mostrar o plano antes de tarefas longas"')
      ok((await body()).includes(T('settings.planFirst.title')), 'sem o título do ajuste')
      await click('set-plan-first')
      await until(`${tid('set-plan-first')}.getAttribute('aria-checked') === 'true' || ${tid('set-plan-first')}.getAttribute('aria-pressed') === 'true' || !!${tid('set-plan-first')}.querySelector('input:checked')`, 'ajuste ligado')
    })
    await step('plano-contagem', async () => {
      // A new conversation is the draft (#/novo); one created by the API is not "new" for the composer.
      await projectDraft()
      await until(`location.hash === '#/novo' && ${tid('plan-toggle')}?.getAttribute('aria-pressed') === 'true'`, 'conversa nova começou no modo plano')
      scenario('claude-plan', `${EDIT} ${fsOps(editAt, { 'contagem.txt': 'oi\n' })}`)
      await sendText('Planeje criar a.txt com o texto oi.')
      await until(`/^#\\/c\\//.test(location.hash)`, 'conversa criada')
      const c = decodeURIComponent(await js('location.hash.slice(4)'))
      await until(`/\\d+\\s*s/.test(${tid('implement')}?.innerText ?? '')`, 'Implementar com contagem regressiva', 20_000)
      await shot('plano-contagem-rodando')
      await until(`${all('msg-person')}.some((e) => e.innerText.includes('Implemente o plano acima.'))`, 'Implementar apertou sozinho', 15_000)
      await turnDone(c, 20_000, 2)
      ok(file('contagem.txt') === 'oi\n', 'a contagem não implementou')
      await settings('#/configuracoes/conversas')
      await click('set-plan-first')
      await settle()
    })

    await step('faixa-atividade-tarefas', async () => {
      // The tested CLI offers no task tool in -p: a derived recording turns a Read into a TodoWrite, then stalls (turn stays running).
      const todos = [{ content: 'Ler o README', status: 'completed', activeForm: 'Lendo o README' }, { content: 'Escrever o resumo', status: 'in_progress', activeForm: 'Escrevendo' }, { content: 'Revisar', status: 'pending', activeForm: 'Revisando' }]
      let stallAt = 0
      const rec = derive('claude-todos-band', 'claude-read-tool', (lines) => {
        let n = 0
        return lines.flatMap((l) => {
          if (l.dir !== 'out') return [l]
          const m = (() => { try { return JSON.parse(l.line) } catch { return null } })()
          if (m?.type === 'stream_event' && m.event?.delta?.type === 'input_json_delta') return []
          n++
          let line = l.line.replace(/"name":"Read"/g, '"name":"TodoWrite"')
          if (m?.type === 'assistant' && /"tool_use"/.test(line)) {
            m.message.content = m.message.content.map((x) => (x.type === 'tool_use' ? { ...x, name: 'TodoWrite', input: { todos } } : x))
            line = JSON.stringify(m)
            stallAt ||= n
          }
          return [{ ...l, line }]
        })
      })
      const c = await newConv('Tarefas')
      await openConv(c)
      scenario(`${rec} STALL_AT=${stallAt}`)
      await sendText('Faça uma lista de 3 tarefas.')
      await until(`!!${tid('todo-pill')}`, 'pílula de tarefas na faixa', 15_000)
      ok((await text('todo-pill')).includes(T('act.todos', { done: 1, n: 3 })), `pílula: ${await text('todo-pill')}`)
      await click('todo-pill')
      await until(`!!${tid('todo-list')}`, 'lista de tarefas aberta')
      const list = await text('todo-list')
      ok(list.includes('Escrever o resumo') && (await body()).includes(T('act.footer', { done: 1, n: 3 })), `lista: ${list}`)
      await shot('faixa-tarefas-lista')
      waits(DEAF)
      await click('stop-composer')
      await turnDone(c, 30_000, 0) // the stalled fake never answers the interrupt: killed after the grace, no reply
      await settle()
    })

    // --- Mudanças: two turns that really change files in the project folder ---
    let mc = null
    const changes = async () => {
      mc = await newConv('Mudanças', { project: true })
      await openConv(mc)
      scenario(`${EDIT} ${fsOps(editAt, { 'a.txt': 'oi\n', '.env.local': 'TOKEN=nao-guardar\n', 'ignorado.log': 'x\n' })}`)
      await sendText('Crie a.txt com o texto oi.')
      await turnDone(mc)
      await settle()
      scenario(`${EDIT} ${fsOps(editAt, { 'a.txt': 'olá\noi\n', 'b.md': '# Título\n\nUma linha.\n' })}`)
      await sendText('Mude a.txt e crie b.md.')
      await turnDone(mc)
      await settle()
      for (const end = Date.now() + 10_000; Date.now() < end; await sleep(200))
        if ((await snap(mc)).turns.every((t) => t.cp?.state !== 'pending')) break
    }
    await step('mudancas-carregando', async () => {
      await changes()
      // Silent turn end: Mudanças never opens by itself after a turn that changed files; only the compact summary card appears until clicked.
      // The card comes with the turn's restore point, which is still being saved when the turn ends.
      await until(`${all('turn-summary')}.length === 2`, 'resumo compacto de arquivos alterados nos dois turnos', 15_000)
      ok(await js(`${all('turn-files')}.length === 2`), 'botão Ver mudanças não apareceu no resumo do turno')
      ok(!(await js(`!!document.querySelector('.panel-col')`)), 'painel abriu sozinho no fim do turno com mudanças')
      ok(!(await has('log-nudge')), 'chip de lembrete do diário apareceu')
      await wc.debugger.sendCommand('Fetch.enable', { patterns: [{ urlPattern: '*/diff?*', requestStage: 'Request' }] })
      try {
        await js(`[...document.querySelectorAll('[data-testid=turn-files]')].at(-1).click()`)
        await until(`document.body.innerText.includes(${JSON.stringify(T('diff.loading'))})`, '"Calculando mudanças…"')
        await shot('mudancas-carregando')
      } finally {
        for (const id of paused.splice(0)) await wc.debugger.sendCommand('Fetch.continueRequest', { requestId: id }).catch(() => {})
        await wc.debugger.sendCommand('Fetch.disable')
      }
    })
    await step('mudancas-turno', async () => {
      // mudancas-carregando clicked turn-files (opening Turno 2); close and bounce off mc so panelOpen('changes') opens fresh on "Último turno".
      if (await js(`!!document.querySelector('.panel-col')`)) {
        await click('panel-toggle')
        await until(`!document.querySelector('.panel-col')`, 'painel fechado')
      }
      await openConv(seedConv)
      await openConv(mc)
      await panelOpen('changes')
      await until(`${all('diff-file')}.length === 2`, 'dois arquivos no último turno', 15_000)
      const files = await js(`${all('diff-file')}.map((e) => e.innerText)`)
      ok(files.some((f) => f.includes('a.txt')) && files.some((f) => f.includes('b.md')), `arquivos: ${JSON.stringify(files)}`)
      ok((await text('diff-scope')).includes(T('diff.last')), 'escopo não é "Último turno"')
      // Patches load lazily (in view, then a fetch): wait for the line, do not read it at once.
      await until(`${all('diff-line')}.some((e) => e.innerText.includes('olá'))`, 'linha adicionada "olá"', 15_000)
      ok(!(await body()).includes('nao-guardar'), 'o segredo apareceu no diff')
      await shot('mudancas-turno')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('mudancas-turno-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
    })
    await step('mudancas-escopo', async () => {
      await click('diff-scope')
      await until(`[...document.querySelectorAll('[role=menuitem], [role=menuitemradio], [role=option]')].some((e) => e.innerText.includes(${JSON.stringify(T('diff.all'))}))`, 'menu de escopo')
      await shot('mudancas-escopo-menu')
      await clickText(T('diff.all'))
      await until(`${tid('diff-scope')}.innerText.includes(${JSON.stringify(T('diff.all'))}) && ${all('diff-file')}.length === 2`, 'Todo o chat: a.txt e b.md')
    })
    await step('mudancas-escuro', async () => {
      ok(await js(`document.documentElement.dataset.theme === 'dark'`), 'tema não é escuro')
    })
    await step('mudancas-nao-acompanhados', async () => {
      await until(`!!${tid('diff-nottracked')}`, 'seção "Não acompanhados"')
      const t = await text('diff-nottracked')
      ok(t.includes('.env.local') && t.includes(T('diff.why.secret')), `não acompanhados: ${t}`)
    })
    await step('mudancas-revisado', async () => {
      await click('diff-reviewed', 0)
      await until(`document.body.innerText.includes(${JSON.stringify(T('diff.reviewedCount', { r: 1, n: 2 }))})`, '"1/2 revisados"')
      await shot('mudancas-revisado')
    })
    await step('mudancas-comentar-linha', async () => {
      await click('diff-reviewed', 0) // open it again
      await hover('diff-line', 0)
      await click('diff-comment-add', 0)
      await until(`!!${tid('diff-comment-box')}`, 'caixa de comentário na linha')
      await js(`(${tid('diff-comment-box')}.querySelector('textarea') ?? ${tid('diff-comment-box')}).focus()`)
      await wc.insertText('troque oi por olá')
      await click('diff-comment-save')
      await until(`${all('comment-chip')}.length === 1`, 'chip de comentário no composer')
      await shot('mudancas-comentario-chip')
      scenario('claude-resume')
      await focus('composer-input')
      await sendText('Faça isso.')
      await turnDone(mc, 20_000, 3)
      const line = userContents().at(-1) ?? ''
      ok(line.includes('troque oi por olá') && /`[ab]\.(txt|md)`/.test(line) && /\n> /.test(line), `o comentário não virou contexto: ${JSON.stringify(line.slice(0, 300))}`)
      await settle()
    })
    await step('mudancas-teclado', async () => {
      await openConv(mc)
      await panelOpen('changes')
      await until(`${all('diff-file')}.length > 0`, 'arquivos no painel', 15_000)
      await js(`${all('diff-file')}[0].focus()`)
      key('j')
      await until(`${all('diff-file')}.length < 2 || ${all('diff-file')}[1].contains(document.activeElement)`, 'j foi para o próximo arquivo', 3000)
      ok(await js(`${all('diff-file')}.filter((e) => e.tabIndex === 0).length <= 1`), 'mais de uma parada de Tab entre os arquivos')
    })
    await step('mudancas-pular-arquivo', async () => {
      // A short window: "N arquivos" scrolls the file list only. The page never scrolls (it once slid the whole window up).
      await openConv(mc)
      await panelOpen('changes')
      await click('diff-scope')
      await clickText(T('diff.all'))
      await until(`${tid('diff-scope')}.innerText.includes(${JSON.stringify(T('diff.all'))}) && ${all('diff-file')}.length === 2`, 'Todo o chat: dois arquivos', 15_000)
      const tree = await js(`${tid('diff-tree')}?.getAttribute('aria-pressed') === 'true'`)
      try {
        await width(W, 480)
        if (tree) await click('diff-tree') // the file list menu shows without the tree
        await clickText(T('diff.files', { n: 2 }), "document.querySelector('.dv-bar')")
        await until(`[...document.querySelectorAll('.dv-menu-list .menu-item')].some((e) => e.innerText.includes('b.md'))`, 'lista de arquivos')
        await js(`[...document.querySelectorAll('.dv-menu-list .menu-item')].find((e) => e.innerText.includes('b.md')).click()`)
        await until(`(() => { const sc = document.querySelector('.dv-files'), b = document.querySelector('section[data-path="b.md"]'); if (!sc || !b) return false
          return Math.abs(b.getBoundingClientRect().top - sc.getBoundingClientRect().top) < 2 || sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1 })()`, 'b.md no topo da lista')
        await js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))') // a late page scroll lands by then
        const page = await js(`({ top: document.scrollingElement.scrollTop, h: document.documentElement.scrollHeight, out: [...document.querySelectorAll('body *')]
          .filter((e) => e.getBoundingClientRect().bottom > innerHeight + 1 && e.getBoundingClientRect().height > 0 && e.parentElement.getBoundingClientRect().bottom <= innerHeight + 1)
          .slice(0, 4).map((e) => e.tagName + '.' + e.className) })`)
        ok(page.top === 0 && page.h <= 481, `a página rolou ou passa da janela: ${JSON.stringify(page)}`)
        await shot('mudancas-pular-arquivo')
      } finally {
        if (tree) await click('diff-tree').catch(() => {})
        await width(W)
      }
    })
    await step('previa-arquivo', async () => {
      await clickText(T('diff.view'))
      await until(`!!${tid('file-preview')}`, 'prévia do arquivo')
      await until(`/olá|oi|Título/.test(${tid('file-preview')}?.querySelector('.fb-body, .fp-md')?.innerText ?? '')`, 'conteúdo do arquivo na prévia')
    })

    await step('bifurcar-com-mudancas-abertas', async () => {
      // "N arquivos mudaram" opens Mudanças on that turn; the fork opens Mudanças on its own last turn, never the source's
      // (it once asked the fork for the source's turn: "Turno 0", two 404s, which the guard reports).
      await openConv(mc)
      await until(`${all('turn-files')}.length > 0`, '"arquivos mudaram" num turno', 15_000)
      await click('turn-files', 0)
      await until(`${tid('diff-scope')}?.innerText.includes(${JSON.stringify(T('diff.turns'))})`, 'Mudanças no turno')
      await hover('msg-agent', 0)
      await clickIn('msg-agent', 'msg-fork', 0)
      await until(`/^#\\/c\\//.test(location.hash) && !location.hash.includes(${JSON.stringify(mc)}) && !!${tid('forked')}`, 'abriu a conversa bifurcada')
      await until(`!!${tid('diff-scope')} && !!document.querySelector('.dv-state, [data-testid=diff-file]')`, 'Mudanças da bifurcação', 15_000)
      ok((await text('diff-scope')).includes(T('diff.last')), `escopo na bifurcação: ${await text('diff-scope')}`)
      await click('panel-toggle')
    })
    await step('mudancas-pular-carregando', async () => {
      // A pick made while the diffs still load: the blocks above it grow afterwards, and the pick stays at the top of the list.
      const lines = Array.from({ length: 80 }, (_, j) => `linha ${j + 1}`).join('\n') + '\n'
      const c = await newConv('Pular carregando', { project: true })
      await openConv(c)
      scenario(`${EDIT} ${fsOps(editAt, Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((i) => [`arq${i}.txt`, lines])))}`)
      await sendText('Crie sete arquivos.')
      await turnDone(c)
      await settle()
      for (const end = Date.now() + 10_000; Date.now() < end; await sleep(200))
        if ((await snap(c)).turns.every((t) => t.cp?.state !== 'pending')) break
      const release = async () => {
        for (const id of paused.splice(0)) await wc.debugger.sendCommand('Fetch.continueRequest', { requestId: id }).catch(() => {})
      }
      await wc.debugger.sendCommand('Fetch.enable', { patterns: [{ urlPattern: '*/diff/file?*', requestStage: 'Request' }] })
      let tree = false
      // A busy window gets both records of a block at once, "out of view" then "in view": the block still has to load.
      await js(`(() => { const IO = window.IntersectionObserver; window.realIO = IO
        window.IntersectionObserver = class extends IO { constructor(cb, o) { super((es, io) => cb(es.flatMap((e) => [{ target: e.target, isIntersecting: false, intersectionRatio: 0 }, e]), io), o) } }
        return 0 })()`)
      try {
        await panelOpen('changes')
        await until(`${all('diff-file')}.length === 7 && !!document.querySelector('.dv-files .fb-body [role=status]')`, 'sete arquivos carregando', 15_000)
        // A block asks for its diff once it was in view. The first six are: jumping before they asked left the ones above out of sight, waiting forever.
        for (const end = Date.now() + 15_000; paused.length < 6; await sleep(50)) ok(Date.now() < end, `só ${paused.length} dos seis diffs à vista foram pedidos`)
        tree = await js(`${tid('diff-tree')}?.getAttribute('aria-pressed') === 'true'`)
        if (tree) await click('diff-tree')
        await clickText(T('diff.files', { n: 7 }), "document.querySelector('.dv-bar')")
        await until(`[...document.querySelectorAll('.dv-menu-list .menu-item')].some((e) => e.innerText.includes('arq7.txt'))`, 'lista de arquivos')
        await js(`[...document.querySelectorAll('.dv-menu-list .menu-item')].find((e) => e.innerText.includes('arq7.txt')).click()`)
        await js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))') // the jump ran on the placeholders
      } finally {
        await js('(window.IntersectionObserver = window.realIO, 0)')
        await release()
        await wc.debugger.sendCommand('Fetch.disable')
        await release()
      }
      try {
        // Loads first, timed: a slow runner that takes long here is the usual reason the pick drifts, so the message says how long.
        const t0 = Date.now()
        await until(`!document.querySelector('.dv-files .fb-body [role=status]')`, 'os sete diffs carregaram', 15_000)
        const loadMs = Date.now() - t0
        await until(`(() => { const sc = document.querySelector('.dv-files'), b = document.querySelector('section[data-path="arq7.txt"]')
          return !!sc && !!b && Math.abs(b.getBoundingClientRect().top - sc.getBoundingClientRect().top) < 2 })()`, `arq7.txt no topo da lista depois de os diffs carregarem (carregaram em ${loadMs} ms)`, 5_000)
        await shot('mudancas-pular-carregando')
      } finally {
        if (tree) await click('diff-tree').catch(() => {})
        for (let i = 1; i <= 7; i++) fs.rmSync(path.join(REPO, `arq${i}.txt`), { force: true })
        await click('panel-toggle').catch(() => {})
      }
    })

    // --- Editar a partir daqui: two turns over v.txt ---
    let rc = null
    const rewindMsg = async () => {
      const i = await js(`${all('msg-person')}.findIndex((e) => e.innerText.includes('Mude v.txt'))`)
      ok(i >= 0, 'mensagem do segundo turno não achada')
      await hover('msg-person', i)
      await clickIn('msg-person', 'msg-rewind', i)
      await until(`!!${tid('rewind-dialog')}`, 'diálogo "Editar a partir daqui?"', 10_000)
    }
    await step('editar-a-partir-daqui-arquivos-desfazer', async () => {
      rc = await newConv('Voltar', { project: true })
      await openConv(rc)
      scenario(`${EDIT} ${fsOps(editAt, { 'v.txt': 'um\r\n' })}`) // CRLF kept byte for byte
      await sendText('Crie v.txt.')
      await turnDone(rc)
      await settle()
      scenario(`${EDIT} ${fsOps(editAt, { 'v.txt': 'dois\n' })}`)
      await sendText('Mude v.txt para dois.')
      await turnDone(rc)
      await settle()
      let cps = []
      for (const end = Date.now() + 15_000; Date.now() < end && !(cps.length && cps.every((c) => c?.state !== 'pending')); await sleep(200)) cps = (await snap(rc)).turns.map((t) => t.cp)
      ok(cps.length === 2 && cps.every((c) => c?.state === 'ok'), `pontos de volta: ${JSON.stringify(cps)}`)
      await rewindMsg()
      await until(`${tid('rewind-dialog')}.innerText.includes('v.txt')`, 'diálogo lista v.txt', 10_000)
      await shot('editar-dialogo')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('editar-dialogo-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
      await click('rewind-files')
      await until(`!${tid('rewind-dialog')}`, 'diálogo fechou', 15_000)
      ok(fs.readFileSync(path.join(REPO, 'v.txt')).equals(Buffer.from('um\r\n')), `v.txt não voltou byte a byte: ${JSON.stringify(file('v.txt'))}`)
      ok((await value('composer-input')).includes('Mude v.txt para dois.'), 'o texto não voltou para a caixa')
      ok(!(await js(`${all('msg-person')}.some((e) => e.innerText.includes('Mude v.txt'))`)), 'a mensagem continua na conversa')
      await until(`${all('toast')}.length > 0`, 'aviso com Desfazer')
      await shot('editar-voltou')
      await click('toast-undo')
      await until(`${all('msg-person')}.some((e) => e.innerText.includes('Mude v.txt'))`, 'Desfazer trouxe a conversa', 15_000)
      for (let i = 0; i < 50 && file('v.txt') !== 'dois\n'; i++) await sleep(100)
      ok(file('v.txt') === 'dois\n', 'Desfazer não trouxe o arquivo')
      await setValue('composer-input', '')
    })
    await step('editar-recusa-antes-de-tocar', async () => {
      ok(rc, 'depende do passo anterior')
      await openConv(rc)
      fs.writeFileSync(path.join(REPO, 'v.txt'), 'mexi\n')
      const st = fs.statSync(path.join(REPO, 'v.txt'))
      await rewindMsg()
      await until(`${tid('rewind-reason')}?.innerText.includes(${JSON.stringify(T('rew.why.changed_after', { file: 'v.txt' }))})`, '"Você mudou v.txt depois."', 10_000)
      ok(await js(`${tid('rewind-files')}.disabled || ${tid('rewind-files')}.getAttribute('aria-disabled') === 'true'`), '"Voltar chat e arquivos" ligado com bloqueio')
      await shot('editar-recusa')
      key('Escape')
      await until(`!${tid('rewind-dialog')}`, 'Esc fechou o diálogo')
      const st2 = fs.statSync(path.join(REPO, 'v.txt'))
      ok(file('v.txt') === 'mexi\n' && st2.mtimeMs === st.mtimeMs, 'a recusa mexeu no arquivo')
      fs.writeFileSync(path.join(REPO, 'v.txt'), 'dois\n')
    })
    await step('desfazer-pela-linha', async () => {
      await openConv(rc)
      await rewindMsg()
      await click('rewind-convo')
      await until(`!!${tid('rewound-undo')}`, 'linha "Você voltou a conversa aqui" com Desfazer', 15_000)
      ok(file('v.txt') === 'dois\n', 'voltar só a conversa mexeu no arquivo')
      await setValue('composer-input', '')
      await shot('desfazer-linha')
      await click('rewound-undo')
      await until(`${all('msg-person')}.some((e) => e.innerText.includes('Mude v.txt'))`, 'Desfazer pela linha trouxe a conversa', 15_000)
    })

    await step('editar-logo-depois-do-turno', async () => {
      // Opened while the turn's last restore point is still being saved: the dialog catches up once it lands.
      const id = await newConv('Voltar cedo', { project: true })
      await openConv(id)
      scenario(`${EDIT} ${fsOps(editAt, { 'cedo.txt': 'oi\n' })}`)
      await sendText('Crie cedo.txt.')
      await until(`${all('msg-person')}.some((e) => e.innerText.includes('Crie cedo.txt.'))`, 'mensagem na conversa')
      await turnDone(id) // no turn in the engine also means "not started yet": the reply says it ran
      await hover('msg-person', -1)
      // the page catches up with the turn's end (the button waits for it), then the click comes at once
      await until(`!!${all('msg-person')}.at(-1)?.querySelector('[data-testid=msg-rewind]:not([aria-disabled=true])')`, 'Editar a partir daqui liberado', 10_000)
      const cp = (await snap(id)).turns.at(-1)?.cp?.state
      await clickIn('msg-person', 'msg-rewind', -1)
      await until(`!!${tid('rewind-dialog')}`, 'diálogo "Editar a partir daqui?"', 10_000)
      await until(`${tid('rewind-dialog')}.innerText.includes('cedo.txt') && ${tid('rewind-files')}?.getAttribute('aria-disabled') !== 'true'`,
        `"Chat e arquivos" liberado quando o ponto de volta chega (ao abrir: ${cp})`, 15_000)
      await click('rewind-files')
      await until(`!${tid('rewind-dialog')}`, 'diálogo fechou', 15_000)
      ok(!fs.existsSync(path.join(REPO, 'cedo.txt')), 'cedo.txt não saiu')
      await setValue('composer-input', '')
      await settle()
    })

    await step('bifurcar', async () => {
      ok(finished, 'depende de guiar-enter')
      await openConv(finished)
      const before = (await state()).conversations.length
      await until(`${all('msg-agent')}.length > 0`, 'resposta na conversa')
      await hover('msg-agent', 0)
      await clickIn('msg-agent', 'msg-fork', 0)
      await until(`/^#\\/c\\//.test(location.hash) && !location.hash.includes(${JSON.stringify(finished)})`, 'abriu a conversa bifurcada')
      await until(`!!${tid('forked')}`, 'linha "Copiado de"')
      ok((await text('forked')).includes('Guiar nativo'), `linha: ${await text('forked')}`)
      ok((await state()).conversations.length === before + 1, 'não criou conversa')
      ok(await js(`document.activeElement === ${tid('composer-input')}`), 'o rascunho não ficou em foco')
    })

    // --- worktree, from the draft of the project ---
    let wtc = null
    await step('worktree-rascunho', async () => {
      await projectDraft()
      await until(`location.hash === '#/novo' && !!${tid('where-chip')}`, 'rascunho do projeto com "Onde roda"')
      await click('where-chip')
      await until(`!!${tid('where-worktree')}`, 'menu "Onde roda"')
      ok((await text('where-worktree')).includes(T('where.worktreeDesc', { branch: 'main' }).slice(0, 30)), `item: ${await text('where-worktree')}`)
      await shot('worktree-menu')
      await click('where-worktree')
      scenario(`${EDIT} ${fsOps(editAt, { 'w.txt': 'oi\n' })}`)
      await sendText('Corrige o login')
      await until(`/^#\\/c\\//.test(location.hash)`, 'conversa criada')
      wtc = decodeURIComponent(await js('location.hash.slice(4)'))
      await turnDone(wtc, 30_000)
      const conv = (await snap(wtc)).conversation
      ok(conv.worktree?.branch?.startsWith('openwizard/corrige-o-login'), `ramo: ${JSON.stringify(conv.worktree)}`)
      ok(fs.existsSync(path.join(conv.cwd, 'w.txt')) && !fs.existsSync(path.join(REPO, 'w.txt')), 'o turno não rodou na pasta do worktree')
      await until(`${tid('where-chip')}?.innerText.includes(${JSON.stringify(T('where.lockedWorktree', { branch: conv.worktree.branch }))})`, 'lugar fixo "Worktree · …"')
      await settle()
    })
    await step('worktree-card', async () => {
      ok(wtc, 'depende do rascunho')
      await openConv(wtc)
      await until(`!!${tid('worktree-card')}`, 'cartão do worktree')
      const t = await text('worktree-card')
      ok(t.includes('openwizard/corrige-o-login') && /main@[0-9a-f]{7}/.test(t), `cartão: ${t}`)
      await openThreadPanel()
      await until(`${tid('git-next')}?.offsetWidth > 0`, 'Commit no painel da thread', 15_000)
      // Production layout: branch and Git actions live in the floating thread panel card; the composer carries none of them.
      ok(await js(`!!document.querySelector('[data-testid=thread-details-card] [data-testid=git-next]') && !!document.querySelector('[data-testid=thread-details-card] [data-testid=strip-branch]')
        && !document.querySelector('.cmp [data-testid=git-next], .cmp [data-testid=git-chip], .cmp [data-testid=strip-branch]')`), 'ramo e Commit no painel da thread, nenhum na faixa do compositor')
      await shot('ramo-e-commit-no-cabecalho-sem-faixa-git')
      await modelWhole('no worktree com o painel')
      if (await has('thread-details-card')) await click('thread-details')
    })
    await step('worktree-falha-tentar-de-novo', async () => {
      allow = { net: /ERR_BLOCKED_BY_CLIENT|ERR_FAILED/, console: /net::ERR_|Failed to (load resource|fetch)/ }
      await projectDraft()
      await until(`location.hash === '#/novo' && !!${tid('where-chip')}`, 'rascunho do projeto')
      await click('where-chip')
      await click('where-worktree')
      block = (p, m) => m === 'POST' && p === '/api/worktrees'
      scenario('claude-turn')
      await sendText('Outro worktree')
      await until(`!!${tid('retry')}`, 'item pendente com Tentar de novo', 15_000)
      await shot('worktree-falha')
      block = null
      await click('retry')
      await until(`/^#\\/c\\//.test(location.hash) && ${all('msg-agent')}.length > 0`, 'Tentar de novo criou o worktree e enviou', 20_000)
      const id = decodeURIComponent(await js('location.hash.slice(4)'))
      ok((await snap(id)).conversation.worktree, 'sem worktree depois de tentar de novo')
      ok(sent('POST /api/worktrees').length >= 2, 'tentar de novo não refez o worktree')
      await settle()
    })

    // --- Git chip: commit, push (asks on the default branch), PR (fake gh) and the reasons when it can't ---
    await step('git-chip-commit-push', async () => {
      ok(wtc, 'depende do worktree')
      // The thread panel stays mounted across conversations: a late Git answer for the conversation left behind must not land here
      // (a full run once showed the previous worktree's branch). Both answers are held; the new one goes first.
      await openConv(finished ?? seedConv)
      await openThreadPanel()
      const held = []
      const onPause = (_e, method, p) => method === 'Fetch.requestPaused' && held.push(p)
      const gitUrl = (id) => `/api/conversations/${encodeURIComponent(id)}/git`
      const heldFor = async (id) => {
        for (const end = Date.now() + 10_000; !held.some((p) => new URL(p.request.url).pathname === gitUrl(id)); await sleep(50))
          ok(Date.now() < end, `o pedido do Git de ${id} não saiu`)
      }
      const release = async (id) => {
        for (const p of held.filter((x) => !id || new URL(x.request.url).pathname === gitUrl(id))) {
          held.splice(held.indexOf(p), 1)
          await wc.debugger.sendCommand('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {})
        }
      }
      wc.debugger.on('message', onPause)
      await wc.debugger.sendCommand('Fetch.enable', { patterns: [{ urlPattern: '*/api/conversations/*/git', requestStage: 'Request' }] })
      try {
        await openConv(mc)
        await heldFor(mc)
        await openConv(wtc)
        await heldFor(wtc)
        await release(wtc)
        await until(`${tid('strip-branch')}?.innerText.includes('openwizard/corrige-o-login')`, 'chip com o ramo do worktree')
        const late = () => completed.filter((u) => u === gitUrl(mc)).length
        const before = late()
        await release(mc)
        for (const end = Date.now() + 10_000; late() === before; await sleep(50)) ok(Date.now() < end, 'a resposta atrasada não chegou')
        // The page parses and draws it within a few frames: the chip must keep the worktree's branch through all of them.
        const kept = await js(`new Promise((r) => { let n = 0; const f = () => { const t = ${tid('strip-branch')}?.innerText ?? ''
          if (!t.includes('openwizard/corrige-o-login')) return r(t); if (++n === 15) return r(null); requestAnimationFrame(f) }; requestAnimationFrame(f) })`)
        ok(kept === null, `a resposta da conversa anterior trocou o chip: ${kept}`)
      } finally {
        wc.debugger.removeListener('message', onPause)
        await release()
        paused.splice(0)
        await wc.debugger.sendCommand('Fetch.disable')
      }
      await until(`!!${tid('git-popover')} && ${tid('git-next')}?.innerText.includes(${JSON.stringify(T('git.commit'))})`, 'painel da thread com "Commit"', 15_000)
      ok((await text('strip-branch')).includes('openwizard/corrige-o-login'), `chip: ${await text('strip-branch')}`)
      await click('git-next')
      await until(`!!${tid('commit-dialog')} && ${all('commit-file')}.length > 0`, 'diálogo de commit')
      ok(await js(`${all('commit-file')}.some((e) => e.innerText.includes('w.txt') && e.querySelector('input[type=checkbox]')?.checked)`), 'w.txt não veio marcado')
      await shot('git-commit-dialogo')
      await click('commit-submit')
      await until(`${tid('git-next')}?.innerText.includes(${JSON.stringify(T('git.push'))})`, 'próximo passo "Push"', 15_000)
      const wt = (await snap(wtc)).conversation.cwd
      ok(/^(Atualiza|Cria) /.test(git(wt, 'log', '-1', '--format=%s')), 'mensagem do commit não é a gerada')
      await click('git-next')
      await until(`${tid('git-next')}?.innerText.includes(${JSON.stringify(T('git.pr'))})`, 'próximo passo "Abrir PR"', 20_000)
      ok(git(ORIGIN, 'branch', '--list', 'openwizard/*').includes('corrige-o-login'), 'o push não chegou ao remoto local')
      // "Criar PR/MR…" in the thread panel: the form opens for GitHub with the base branch picked; closing it creates nothing.
      await openThreadPanel()
      await until(`!!${tid('pr-new')}`, '"Criar PR/MR…" no painel da thread')
      await click('pr-new')
      await until(`!!${tid('pr-dialog')} && !!${tid('pr-title')} && !!${tid('pr-base')}`, 'formulário de PR', 15_000)
      ok((await text('pr-dialog')).includes(T('pr.form.titlePr')) && (await text('pr-dialog')).includes(T('pr.form.viaGithub')), `formulário: ${await text('pr-dialog')}`)
      ok((await text('pr-base')).includes('main'), `ramo de destino: ${await text('pr-base')}`)
      ok(await js(`${tid('pr-submit')}.getAttribute('aria-disabled') === 'true'`), 'Criar ligado sem título')
      await shot('git-pr-formulario')
      await js(`${tid('pr-dialog')}.querySelector('.git-dialog-head .icon-btn').click()`)
      await until(`!${tid('pr-dialog')}`, 'formulário fechado')
      ok(!fs.existsSync(path.join(GH, 'argv.jsonl')) || !/"pr","create"/.test(fs.readFileSync(path.join(GH, 'argv.jsonl'), 'utf8')), 'fechar o formulário criou um PR')
      await click('git-next')
      await until(`${tid('git-next')}?.innerText.includes(${JSON.stringify(T('git.viewPr', { n: 12 }))})`, '"Ver PR #12"', 20_000)
      const calls = fs.readFileSync(path.join(GH, 'argv.jsonl'), 'utf8')
      ok(/"pr","create","--fill","--repo","acme\/demo","--head","openwizard\/corrige-o-login/.test(calls), `gh pr create: ${calls}`)
      await shot('git-ver-pr')
      // On the default branch Push asks first.
      await openConv(seedConv)
      fs.rmSync(path.join(REPO, '.env.local'), { force: true }) // the other files of the earlier steps go into one commit
      fs.writeFileSync(path.join(REPO, 'c.txt'), 'c\n')
      await until(`(dispatchEvent(new Event('focus')), ${tid('git-next')}?.innerText.includes(${JSON.stringify(T('git.commit'))}))`, '"Commit" na pasta do projeto', 20_000)
      await click('git-next')
      await until(`!!${tid('commit-dialog')} && ${all('commit-file')}.some((e) => e.innerText.includes('c.txt'))`, 'diálogo de commit com c.txt', 15_000)
      ok((await text('commit-dialog')).includes(T('commit.default')), 'sem selo "Ramo principal"')
      ok(await js(`!${all('commit-file')}.find((e) => e.innerText.includes('c.txt')).querySelector('input[type=checkbox]').checked`), 'c.txt veio marcado sem esta conversa ter mudado')
      ok(await js(`(() => { const l = [...${tid('commit-dialog')}.querySelectorAll('label')].find((x) => x.innerText.includes(${JSON.stringify(T('commit.all'))}))
        const i = l?.querySelector('input[type=checkbox]') ?? (l?.htmlFor && document.getElementById(l.htmlFor)); i?.click(); return !!i })()`), `sem "${T('commit.all')}"`)
      await until(`!${tid('commit-submit')}.disabled`, 'Fazer commit ligado com todos marcados')
      await click('commit-submit')
      await until(`${tid('git-next')}?.innerText.includes(${JSON.stringify(T('git.push'))})`, '"Push" no ramo principal', 15_000)
      await click('git-next')
      await until(`!!${tid('push-dialog')}`, '"Enviar direto para main?"')
      ok((await text('push-dialog')).includes(T('push.confirmTitle', { branch: 'main' })), `diálogo: ${await text('push-dialog')}`)
      await shot('git-push-principal')
      await click('push-confirm')
      await until(`!${tid('push-dialog')}`, 'push confirmado', 20_000)
      for (let i = 0; i < 100 && git(ORIGIN, 'log', '-1', '--format=%H', 'main') !== git(REPO, 'rev-parse', 'HEAD'); i++) await sleep(200)
      ok(git(ORIGIN, 'log', '-1', '--format=%H', 'main') === git(REPO, 'rev-parse', 'HEAD'), 'main não chegou ao remoto')
    })
    await step('git-explica-quando-nao-da', async () => {
      await openConv(seedConv)
      await openThreadPanel()
      await until(`${tid('git-next')} && (${tid('git-next')}.disabled || ${tid('git-next')}.getAttribute('aria-disabled') === 'true')`, 'botão desligado com o ramo em dia', 15_000)
      // The button is also off for a moment while Git finishes the push (git_busy): wait for the up-to-date reason itself.
      await until(`(dispatchEvent(new Event('focus')), ${tid('git-next')}?.title === ${JSON.stringify(T('git.why.up_to_date'))})`, 'motivo "Nada para fazer"', 15_000).catch(() => {})
      ok((await body()).includes(T('git.why.up_to_date')) || (await js(`${tid('git-next')}.title`)) === T('git.why.up_to_date'), '"Nada para fazer" não explicado')
      // A merge in progress: the button says why (no Git action is taken).
      fs.writeFileSync(path.join(REPO, '.git', 'MERGE_HEAD'), git(REPO, 'rev-parse', 'HEAD') + '\n')
      try {
        await until(`(dispatchEvent(new Event('focus')), 0) || (${tid('git-next')}?.title ?? '') === ${JSON.stringify(T('git.why.in_progress'))} || document.body.innerText.includes(${JSON.stringify(T('git.why.in_progress'))})`, '"Termine o merge ou rebase pelo terminal."', 20_000)
        await shot('git-explica')
      } finally {
        fs.rmSync(path.join(REPO, '.git', 'MERGE_HEAD'), { force: true })
      }
    })

    await step('acoes-projeto-terminal', async () => {
      await openConv(seedConv)
      await openThreadPanel()
      if (!(await has('actions-list'))) await click('td-scripts')
      await until(`!!${tid('actions-list')} && ${tid('actions-list')}.innerText.includes('hello')`, '"Ações do projeto" com os scripts', 15_000)
      await shot('acoes-lista')
      await clickStarts('hello', tid('actions-list'))
      await until(`!!${tid('terminal-out')} && ${tid('terminal-out')}.innerText.includes('oi do script')`, 'saída no Terminal', 20_000)
      await until(`document.body.innerText.includes(${JSON.stringify(T('term.exited', { n: 0 }))})`, '"Saiu com código 0"', 15_000)
      await shot('terminal-saida')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('terminal-saida-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
      await openThreadPanel()
      if (!(await has('actions-list'))) await click('td-scripts')
      await until(`!!${tid('actions-list')}`, 'ações de novo')
      await clickStarts('dev', tid('actions-list'))
      await until(`${tid('terminal-out')}?.innerText.includes('tick')`, 'dev rodando', 20_000)
      await click('terminal-stop')
      await until(`document.body.innerText.includes(${JSON.stringify(T('term.stopped'))})`, '"Parado"', 15_000)
      if (await has('thread-details-card')) await click('thread-details')
    })
    await step('painel-mais', async () => {
      await openConv(seedConv)
      await panelOpen('changes')
      await click('panel-add')
      const t = await body()
      ok(t.includes(T('panel.changes')) && t.includes(T('panel.terminal')), 'menu "+" sem Mudanças e Terminal')
      await shot('painel-mais-menu')
      key('Escape')
    })

    await step('ajuste-enter-durante-trabalho', async () => {
      await settings('#/configuracoes/conversas')
      await until(`!!${tid('set-enter-mode')}`, 'ajuste "Enter durante o trabalho"')
      // A select, as in production: open it, then pick the option in its menu.
      const pickEnter = async (label) => {
        await click('set-enter-mode')
        await until(`!!document.querySelector('.pop:popover-open [role=option]')`, 'menu do ajuste aberto')
        await clickText(label, `document.querySelector('.pop:popover-open')`)
        await until(`${tid('set-enter-mode')}.innerText.trim() === ${JSON.stringify(label)}`, `ajuste mostra "${label}"`)
      }
      await pickEnter(T('settings.enter.queue'))
      await shot('ajuste-enter')
      const c = await newConv('Enter enfileira')
      await openConv(c)
      scenario(`claude-two-turns HOLD=${outLine('claude-two-turns', (l) => /"type":"assistant"/.test(l))}`)
      await sendText('Responda só: um')
      await running(c)
      await type('composer-input', 'Diga só: depois')
      ok((await text('steer-hint')).includes(T('steer.hintSwap', { mod: process.platform === 'darwin' ? '⌘' : 'Ctrl' }).slice(0, 14)), `dica: ${await text('steer-hint')}`)
      key('Enter')
      await until(`${all('queue-row')}.length === 1`, 'Enter enfileirou com o ajuste', 5000)
      letGo()
      await turnDone(c, 40_000)
      await settings('#/configuracoes/conversas')
      await until(`!!${tid('set-enter-mode')}`, 'ajuste "Enter durante o trabalho" de novo')
      await pickEnter(T('settings.enter.steer'))
      await settle()
    })
    await step('ajuste-worktrees', async () => {
      await settings('#/configuracoes/worktrees')
      await until(`!!${tid('set-wt-folder')} && !!${tid('set-wt-prefix')}`, 'Configurações > Projetos e código > Cópias de trabalho')
      await js(`document.querySelector('.set-adv').open = true`) // both are under Avançado
      ok((await text('set-wt-folder')).includes('worktrees'), `pasta: ${await text('set-wt-folder')}`)
      const input = `(${tid('set-wt-prefix')}.querySelector('input') ?? ${tid('set-wt-prefix')})`
      const put = async (v) => {
        await js(`(() => { const e = ${input}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, ${JSON.stringify(v)}); e.dispatchEvent(new Event('input', { bubbles: true })); e.focus() })()`)
        key('Enter')
        await js(`${input}.blur()`)
      }
      allow = { http: /^400 / }
      await put('-ruim')
      await until(`document.body.innerText.includes(${JSON.stringify(P('error.bad_prefix'))})`, 'erro do prefixo inválido')
      await shot('ajuste-worktrees-erro')
      await put('wiz/')
      for (let i = 0; i < 30 && (await state()).settings?.worktreePrefix !== 'wiz/'; i++) await sleep(100)
      ok((await state()).settings?.worktreePrefix === 'wiz/', 'prefixo não salvou')
      await put('openwizard/')
    })

    // --- E3 adjustments: what the running turn says (step, silence, loop), Reiniciar turno, questions, Parte feita, images, long text ---
    /** A stalled fake's turn: Parar, then the engine kills it after the stop grace (no reply). */
    const stopStalled = async (c) => {
      await setValue('composer-input', '')
      waits(DEAF)
      await click('stop-composer')
      await turnDone(c, 30_000, 0)
      waits()
      await settle()
    }
    /** `claude-read-tool` with its Read (same input, fresh ids) done `n` times, then, if `open`, one more Read left running; stalls. */
    const readLoop = (name, n, open = false) => {
      let at = 0
      const rec = derive(name, 'claude-read-tool', (lines) => {
        const outs = lines.filter((l) => l.dir === 'out')
        const from = outs.findIndex((l) => /"message_start"/.test(l.line))
        const to = outs.findIndex((l) => /"tool_result"/.test(l.line))
        const call = outs.findIndex((l) => /"type":"assistant"/.test(l.line) && /"tool_use"/.test(l.line))
        const copy = (k, end) => outs.slice(from, end + 1).map((l) => ({ ...l, line: l.line.replace(/toolu_\w+/g, (s) => `${s}${k}`).replace(/msg_\w+/g, (s) => `${s}${k}`)
          .replace(/"uuid":"([^"]+)"/g, (_s, u) => `"uuid":"${u.slice(0, -2)}${String(k).padStart(2, '0')}"`) }))
        const body = [...outs.slice(0, from), ...Array.from({ length: n }, (_x, k) => copy(k, to)).flat(), ...(open ? copy(n, call) : [])]
        at = body.length // STALL_AT holds the frame after the body: one more is kept so the fake stalls instead of exiting
        return [lines[0], lines.find((l) => l.dir === 'in'), ...body, outs[(open ? call : to) + 1], lines.at(-1)]
      })
      return `${rec} STALL_AT=${at}`
    }
    let partConv = null // a conversation whose last turn is "Parte feita", for the widths, light and accessibility steps
    /** The busy conversation of those steps: a Parte feita turn, then a stalled Read loop with one Read still running. */
    const activityConv = async () => {
      ok(partConv, 'depende do passo parte-feita')
      await openConv(partConv)
      const was = (await snap(partConv)).turn
      if (was && was.state !== 'running') await turnDone(partConv, 30_000, 0), await settle() // a failed step stopped it
      if (!(await snap(partConv)).turn) {
        scenario(readLoop('claude-read-loop-open', 3, true))
        await sendText('Leia o README.md de novo.')
      }
      await until(`!!${tid('loop-notice')} && !!${tid('turn-partial')} && (${tid('working-pill')}?.innerText ?? '').includes(${JSON.stringify(T('tl.count.read', { n: 4 }))})`, 'laço, Parte feita e a contagem no cabeçalho do turno', 15_000)
    }

    await step('passo-atual', async () => {
      const c = await newConv('Passo atual')
      await openConv(c)
      scenario(`claude-bash-echo STALL_AT=${outLine('claude-bash-echo', (l) => /"type":"assistant"/.test(l) && /"tool_use"/.test(l))}`)
      await sendText('Use a ferramenta Bash agora para executar: echo oi')
      const wantCmd = T('tl.count.command', { n: 1 })
      await until(`(${tid('working-pill')}?.innerText ?? '').includes(${JSON.stringify(wantCmd)}) && ${all('tool-row')}.some((e) => e.innerText.includes(${JSON.stringify(T('tool.running.command'))}) && e.innerText.includes('echo'))`, `cabeçalho "${wantCmd}" e linha rodando echo`, 15_000)
      await shot('passo-atual-comando')
      await stopStalled(c)
      const r = await newConv('Passo atual leitura')
      await openConv(r)
      scenario(`claude-read-tool STALL_AT=${outLine('claude-read-tool', (l) => /"type":"assistant"/.test(l) && /"tool_use"/.test(l))}`)
      await sendText('Leia o README.md e diga a primeira palavra.')
      const wantRead = T('tl.count.read', { n: 1 })
      await until(`(${tid('working-pill')}?.innerText ?? '').includes(${JSON.stringify(wantRead)}) && ${all('tool-row')}.some((e) => e.innerText.includes(${JSON.stringify(T('tool.running.read'))}) && e.innerText.includes('README.md'))`, `cabeçalho "${wantRead}" e linha lendo README.md`, 15_000)
      await stopStalled(r)
    })

    await step('ferramentas-agrupadas', async () => {
      const c = await newConv('Ferramentas agrupadas')
      await openConv(c)
      // claude-read-tool with its Read renamed to a connector tool and done 6 times: one summary row, not 6 "Usou" cards.
      const many = (name, tool, times) => derive(name, 'claude-read-tool', (lines) => {
        const outs = lines.filter((l) => l.dir === 'out')
        const from = outs.findIndex((l) => /"message_start"/.test(l.line))
        const to = outs.findIndex((l) => /"tool_result"/.test(l.line))
        const copy = (k) => outs.slice(from, to + 1).map((l) => ({ ...l, line: l.line.replace(/"name":"Read"/g, `"name":"${tool}"`)
          .replace(/toolu_\w+/g, (x) => `${x}${k}`).replace(/msg_\w+/g, (x) => `${x}${k}`)
          .replace(/"uuid":"([^"]+)"/g, (_x, u) => `"uuid":"${u.slice(0, -2)}${String(k).padStart(2, '0')}"`) }))
        return [lines[0], lines.find((l) => l.dir === 'in'), ...outs.slice(0, from), ...Array.from({ length: times }, (_x, k) => copy(k)).flat(), ...outs.slice(to + 1), lines.at(-1)]
      })
      scenario(many('claude-mcp-many', 'mcp__claude_ai_Linear__list_issues', 6))
      await sendText('Liste as issues.')
      await turnDone(c)
      await settle()
      await until(`!!${tid('fold')} || !!${tid('turn-header')}`, 'dobra das 6 ferramentas', 15_000)
      if (await has('fold')) await click('fold')
      const head = await until(`${all('tool-row')}.find((e) => e.getAttribute('aria-expanded') === 'false' && /6/.test(e.innerText))?.innerText`, 'uma linha de resumo com 6 ferramentas', 15_000)
      ok(await js(`${all('tool-row')}.length === 1`), `mais de uma linha: ${head}`)
      await shot('ferramentas-agrupadas')
      await click('tool-row', 0)
      await until(`${all('tool-row')}.length === 7 && ${all('tool-row')}.slice(1).every((e) => e.innerText.includes('Linear · list issues'))`, 'seis linhas com o nome da ferramenta')
      await shot('ferramentas-agrupadas-aberto')
      // A big task: sixty commands are one row too, and none of them is drawn until someone opens it.
      const big = await newConv('Tarefa grande')
      await openConv(big)
      scenario(many('claude-bash-many', 'Bash', 60))
      await sendText('Faça tudo.')
      await turnDone(big)
      await settle()
      await until(`!!${tid('fold')} || !!${tid('turn-header')}`, 'dobra dos 60 comandos', 15_000)
      if (await has('fold')) await click('fold')
      await until(`${all('tool-row')}.length === 1 && /60/.test(${tid('tool-row')}.innerText)`, 'uma linha para 60 comandos', 15_000)
      const drawn = () => js('document.querySelectorAll(".tl-tool, .tl-tool *").length')
      const closed = await drawn()
      await shot('tarefa-grande')
      await click('tool-row', 0)
      await until(`${all('tool-row')}.length === 61`, 'os 60 comandos ao abrir')
      const opened = await drawn()
      console.log(`[ui] tarefa grande: ${closed} elementos fechada, ${opened} aberta`)
      ok(closed * 20 < opened, `fechada desenha ${closed} de ${opened}`)
      ok(await js('(() => { const k = document.querySelector(".tl-kids"); return k.clientHeight <= 420 && k.scrollHeight > k.clientHeight })()'), 'o grupo aberto não rola na própria caixa')
      await shot('tarefa-grande-aberta')
    })

    await step('laco-parar-guiar', async () => {
      const loop = readLoop('claude-read-loop', 3)
      const c = await newConv('Laço')
      await openConv(c)
      scenario(loop)
      await sendText('Leia o README.md.')
      const want = T('tl.loopSame', { agent: 'Ana', tool: 'Read', n: 3 })
      await until(`${all('loop-notice')}.length === 1 && ${tid('loop-notice')}.innerText.includes(${JSON.stringify(want)})`, `aviso "${want}"`, 15_000)
      await sleep(1500) // a notice only: the turn keeps running, and one notice per turn
      ok((await snap(c)).turn?.state === 'running', 'o aviso de laço parou o turno')
      ok(await js(`${all('loop-notice')}.length === 1`), 'mais de um aviso de laço')
      await shot('laco-aviso')
      await click('loop-steer')
      await until(`document.activeElement === ${tid('composer-input')}`, 'Guiar levou o foco à caixa')
      await click('loop-dismiss')
      await until(`!${tid('loop-notice')}`, 'aviso dispensado')
      await sleep(2500) // the pill ticks every second: the notice stays closed for this turn
      ok(!(await has('loop-notice')), 'o aviso dispensado voltou')
      ok(!sent('turn.stop').length, 'o aviso mandou parar sozinho')
      await stopStalled(c)
      const d = await newConv('Laço parar')
      await openConv(d)
      scenario(loop)
      await sendText('Leia o README.md.')
      await until(`!!${tid('loop-stop')}`, 'Parar no aviso de laço', 15_000)
      const before = sent('turn.stop').length
      waits(DEAF)
      await click('loop-stop')
      for (let i = 0; i < 50 && sent('turn.stop').length === before; i++) await sleep(100)
      ok(sent('turn.stop').length === before + 1 && sent('turn.stop').at(-1).payload.turnId, 'Parar do aviso não mandou turn.stop')
      await turnDone(d, 30_000, 0)
      await settle()
    })

    await step('arquivos-demais', async () => {
      // The no-login recording with the provider's refusal for too many images: a too_many_files turn (no rest, no switch)
      // whose end line offers Compactar.
      const rec = derive('claude-too-many-files', 'claude-no-login', (lines) => lines.map((l) => (l.dir !== 'out' ? l : { ...l,
        line: l.line.split('Not logged in · Please run /login').join('Too many images in this request (maximum of 100 images)')
          .split('authentication_failed').join('invalid_request') })))
      const c = await newConv('Arquivos demais')
      await openConv(c)
      scenario(rec)
      await sendText('ok')
      const want = T('tl.fail.too_many_files', { provider: 'Claude' })
      await until(`[...document.querySelectorAll('.tl-failed')].some((e) => e.innerText.includes(${JSON.stringify(want)}))`, 'linha de falha de arquivos demais', 15_000)
      const acts = await js(`[...document.querySelector('.tl-failed').querySelectorAll('button, a')].map((b) => b.innerText.trim())`)
      ok(JSON.stringify(acts) === JSON.stringify([T('notice.compactPlain')]), `ações da linha: ${JSON.stringify(acts)}`)
      ok(!(await snap(c)).queue.some((x) => x.state === 'queued'), 'arquivos demais voltou para a fila')
      await settle()
      scenario('claude-compact')
      await js(`[...document.querySelector('.tl-failed').querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(T('notice.compactPlain'))}).click()`)
      for (let i = 0; i < 30 && !sent('session.compact').length; i++) await sleep(100)
      ok(sent('session.compact').some((p) => p.payload.conversationId === c), 'Compactar não mandou session.compact')
      await settle()
    })

    await step('sem-resposta-90s', async () => {
      // The AI goes silent after its first text until both pictures are taken; the notice comes after 3 s of that, not 90.
      const c = await newConv('Sem resposta')
      await openConv(c)
      waits({ quiet: 3000 })
      scenario(`claude-turn HOLD=${outLine('claude-turn', (l) => /"type":"assistant"/.test(l))}`)
      await sendText('Responda só: ok')
      await until(`${all('msg-agent')}.some((e) => e.innerText.trim().length > 0)`, 'texto chegando', 15_000)
      const want = T('tl.quiet', { provider: 'Claude', n: 1 })
      await until(`${tid('working-pill')}?.hasAttribute('data-quiet') && ${tid('working-pill')}.innerText.includes(${JSON.stringify(want)})`, `pílula "${want}"`, 20_000)
      const s = await snap(c)
      ok(s.turn?.state === 'running' && !sent('turn.stop').length, `sem resposta parou o turno: ${s.turn?.state}`)
      await shot('sem-resposta')
      nativeTheme.themeSource = 'light'
      await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => +x > 180)`, 'tema claro aplicado', 3000)
      const quietShown = () => js(`!!${tid('working-pill')}?.hasAttribute('data-quiet') && ${tid('working-pill')}.innerText.includes(${JSON.stringify(want)})`)
      ok(await quietShown(), 'o aviso sumiu antes da foto no claro')
      await shot('sem-resposta-claro')
      ok(await quietShown(), 'o aviso sumiu durante a foto no claro')
      waits()
      letGo()
      nativeTheme.themeSource = 'dark'
      await until(`!${tid('working-pill')} || !${tid('working-pill')}.hasAttribute('data-quiet')`, 'o aviso sumiu com o quadro seguinte', 25_000)
      await turnDone(c)
      ok(!sent('turn.stop').length, 'mandou parar')
      await settle()
    })

    await step('reiniciar-turno', async () => {
      // stop-during-tool with its reply turn played twice (the queued row runs after), every gap zeroed but 4 s before the
      // restarted turn's first frame: time to look at the queue while it runs.
      const rec = derive('claude-restart', 'claude-stop-during-tool', (lines) => {
        const ins = lines.flatMap((l, i) => (l.dir === 'in' && !l.eof && /"type":"user"/.test(l.line) ? [i] : []))
        const eof = lines.findIndex((l) => l.dir === 'in' && l.eof)
        const out = [...lines.slice(0, eof), ...lines.slice(ins[1], eof), ...lines.slice(eof)]
        return out.map((l, i) => (l.kind === 'header' ? l : { ...l, dt: i === ins[1] + 1 ? 4000 : 0 }))
      })
      const c = await newConv('Reiniciar')
      await openConv(c)
      scenario(`${rec} 1`)
      await sendText('Use a ferramenta Bash agora para executar: sleep 20 && echo fim')
      await toolOpen(c)
      await sendText('fila depois', await queueKeys())
      await until(`${all('queue-row')}.length === 1`, 'uma na fila')
      const msg = 'Pare e comece por aqui'
      await type('composer-input', msg)
      await until(`!!${tid('send-menu')}`, 'menu ao lado de Enviar')
      // Keyboard: Tab reaches the menu, Enter opens it (three items, each with its sentence), Esc closes it.
      await focus('composer-input')
      let reached = false
      for (let i = 0; i < 40 && !reached; i++) key('Tab'), await sleep(20), (reached = await js(`document.activeElement === ${tid('send-menu')}`))
      ok(reached, 'Tab não chegou ao menu de envio')
      key('Enter')
      await until(`${all('send-menu-restart')}.length === 1`, 'menu aberto pelo Enter')
      const items = await js(`[...document.querySelectorAll('[role=menu] [role=menuitem]')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.querySelector('.cmp-send-desc')?.innerText.trim() ?? '')`)
      ok(items.length === 3 && items.every((x) => x.length > 10), `itens do menu: ${JSON.stringify(items)}`)
      await shot('reiniciar-menu')
      key('Escape')
      await until(`!${tid('send-menu-restart')}`, 'Esc fechou o menu')
      ok((await value('composer-input')) === msg, 'Esc apagou o texto')
      await click('send-menu')
      await until(`!!${tid('send-menu-restart')}`, 'menu aberto')
      await click('send-menu-restart')
      await until(`!!${tid('restarted')} && ${all('msg-person')}.some((e) => e.innerText.includes(${JSON.stringify(msg)}) && e.innerText.includes(${JSON.stringify(T('tl.steerRestart'))}))`, `"${T('tl.restarted')}" e "${T('tl.steerRestart')}"`, 15_000)
      const p = sent('message.send').at(-1)?.payload
      ok(p?.restart === true && p.mode === 'steer' && p.text === msg, `envio do Reiniciar: ${JSON.stringify(p)}`)
      ok((await queueTexts()).some((x) => x.includes('fila depois')) && !(await has('queue-resume')), `a fila não seguiu: ${JSON.stringify(await queueTexts())}`)
      await shot('reiniciar-turno-fila')
      await turnDone(c, 30_000)
      const ids = sent('message.send').map((x) => x.payload.messageId)
      ok(ids.length === new Set(ids).size, `message.send repetido: ${JSON.stringify(ids)}`)
      ok(userContents().filter((x) => x === msg).length === 1, 'a mensagem não chegou exatamente uma vez à CLI')
      ok(userContents().includes('fila depois'), 'a fila não rodou depois')
      await settle()
    })

    await step('pergunta-texto-no-fio', async () => {
      const c = await ask('Pergunta recolhida', 'claude-ask-question')
      await clickText(T('ask.collapse'))
      await until(`${tid('composer-input')}.placeholder === ${JSON.stringify(T('ask.freeShut'))}`, `"${T('ask.freeShut')}" com a pergunta recolhida`)
      await shot('pergunta-recolhida')
      const sends = sent('message.send').length
      await type('composer-input', 'Azul claro')
      key('Enter')
      await turnDone(c)
      const ans = sent('attention.answer').at(-1)?.payload
      ok(JSON.stringify(ans?.answers ?? []).includes('Azul claro'), `resposta: ${JSON.stringify(ans)}`)
      ok(sent('message.send').length === sends, 'o texto virou uma mensagem nova')
      await settle()
      const d = await ask('Duas recolhidas', askTwo())
      await clickText(T('ask.collapse'))
      await until(`${tid('composer-input')}.placeholder === ${JSON.stringify(T('ask.freeShut'))}`, 'pergunta recolhida')
      await type('composer-input', 'Azul claro')
      key('Enter')
      await until(`/2 de 2/.test(${tid('question')}?.innerText ?? '')`, 'Enter reabriu na pergunta 2 de 2')
      await focus('composer-input')
      key('1')
      await until(`!!${tid('question-review')}`, 'passo de revisão', 5000)
      await click('question-next')
      await turnDone(d)
      await settle()
    })

    await step('pergunta-parar-fecha', async () => {
      const c = await newConv('Pergunta parada')
      await openConv(c)
      scenario(`claude-ask-question STALL_AT=${outLine('claude-ask-question', (l) => /"can_use_tool"/.test(l))}`)
      await sendText('Pergunte minha cor preferida: azul ou verde.')
      await until(`${all('question-option')}.length >= 2`, 'pergunta aberta', 15_000)
      await until(`!!${tid('stop-composer')} && !${tid('send')}`, 'Parar no lugar de Enviar com nada escolhido')
      await shot('pergunta-parar')
      waits(DEAF)
      await click('stop-composer')
      await turnDone(c, 30_000, 0)
      await until(`${all('question-row')}.some((e) => e.innerText.includes(${JSON.stringify(T('tl.askStopped'))}))`, `selo "${T('tl.askStopped')}"`)
      const { CANCEL_NOTE } = await import(url('engine/providers/claude.js'))
      ok(inLines().some((l) => /"behavior":"deny"/.test(l) && l.includes(CANCEL_NOTE)), 'a CLI não ouviu o cancelamento')
      ok(!(await js(`document.querySelector('.tl').innerText`)).includes(T('tool.denied')), `"${T('tool.denied')}" na conversa`)
      await settle()
    })

    await step('parte-feita', async () => {
      const c = await newConv('Parte feita')
      await openConv(c)
      scenario(`claude-bash-echo STALL_AT=${outLine('claude-bash-echo', (l) => /"tool_result"/.test(l))}`)
      await sendText('Use a ferramenta Bash agora para executar: echo oi')
      await until(`!!${tid('approve')}`, 'cartão de aprovação', 15_000)
      await click('approve')
      await until(`${all('tool-row')}.some((e) => e.innerText.includes(${JSON.stringify(T('tool.done.command'))}))`, `"${T('tool.done.command')}" na linha`, 15_000)
      await stopStalled(c)
      await until(`!!document.querySelector('[data-testid=fold][data-partial], [data-testid=turn-header][data-partial]') && !!${tid('turn-partial')}`, 'dobra com "Parte feita"')
      ok((await text('turn-partial')).trim() === T('tl.partial'), `selo: ${await text('turn-partial')}`)
      const color = () => js(`(() => { const p = document.createElement('span'); p.style.color = 'var(--warning-text)'; document.body.append(p)
        const want = getComputedStyle(p).color; p.remove(); return [getComputedStyle(${tid('turn-partial')}).color, want] })()`)
      let [got, want] = await color()
      ok(got === want, `cor do selo ${got}, esperava ${want}`)
      await shot('parte-feita-escuro')
      nativeTheme.themeSource = 'light'
      await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => +x > 180)`, 'tema claro aplicado', 5000)
      ;[got, want] = await color()
      ok(got === want, `cor do selo no claro ${got}, esperava ${want}`)
      await shot('parte-feita-claro')
      nativeTheme.themeSource = 'dark'
      partConv = c
      // A turn that ended on its own is not "Parte feita".
      const d = await newConv('Completo')
      await openConv(d)
      scenario('claude-read-tool')
      await sendText('Leia o README.md e diga a primeira palavra.')
      await turnDone(d)
      await until(`!!${tid('fold')} || !!${tid('turn-header')}`, 'dobra do turno completo')
      ok(!(await has('turn-partial')), 'turno completo com "Parte feita"')
      await settle()
    })

    await step('imagens-sem-teto', async () => {
      const c = await newConv('Imagens')
      await openConv(c)
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
      const dir = path.join(HOME, 'imagens')
      fs.mkdirSync(dir, { recursive: true })
      const files = 'abcdefghijkl'.split('').map((x) => path.join(dir, `${x}.png`))
      for (const f of files) fs.writeFileSync(f, png)
      await setFiles(files)
      await until(`!document.querySelector('.chip-bar') && ${all('chip')}.length === 12`, 'doze imagens anexadas (mais que o antigo teto de 10)', 15_000)
      await sleep(300)
      ok(!(await js(`${tid('notice')}?.innerText ?? ''`)), 'aviso ao anexar doze imagens')
    })

    await step('texto-longo-quebra', async () => {
      const LONG = 'x'.repeat(500)
      const rec = derive('claude-ask-long', 'claude-ask-question', (lines) => lines.map((l) => {
        if (l.dir !== 'out' || !/"can_use_tool"/.test(l.line ?? '')) return l
        const m = JSON.parse(l.line)
        m.request.input.questions[0].question = LONG
        return { ...l, line: JSON.stringify(m) }
      }))
      /** Nothing scrolls sideways: the page, the timeline and the composer. */
      const wraps = async (where) => {
        const bad = await js(`(() => { const out = []
          if (document.documentElement.scrollWidth > innerWidth) out.push('página ' + document.documentElement.scrollWidth + ' > ' + innerWidth)
          for (const s of ['.tl', '.composer']) { const e = document.querySelector(s); if (!e) out.push(s + ' sumiu'); else if (e.scrollWidth > e.clientWidth) out.push(s + ' ' + e.scrollWidth + ' > ' + e.clientWidth) }
          return out.join('; ') || null })()`)
        ok(!bad, `texto longo rola de lado ${where}: ${bad}`)
      }
      const c = await newConv('Texto longo')
      await openConv(c)
      try {
        await width(400)
        scenario('claude-stop-during-tool')
        await sendText(LONG)
        await toolOpen(c)
        await sendText(`${LONG}y`, await queueKeys())
        await until(`${all('queue-row')}.length === 1`, 'texto longo na fila')
        ok((await text('day-sep')).startsWith(P('tl.today')), `separador do dia: ${await text('day-sep')}`)
        await shot('texto-longo-fila')
        await wraps('com a fila')
        await click('stop-composer')
        await until(`!!${tid('queue-resume')}`, 'Retomar fila', 15_000)
        await click('queue-resume')
        await turnDone(c, 30_000)
        await settle()
        const d = await ask('Pergunta longa', rec)
        await until(`(${tid('question')}?.innerText ?? '').includes(${JSON.stringify(LONG.slice(0, 50))})`, 'pergunta longa')
        await shot('texto-longo-pergunta')
        await wraps('com a pergunta')
        await focus('composer-input')
        key('2')
        await turnDone(d)
        await settle()
      } finally {
        await width(W)
      }
    })

    await step('larguras-1440-900-560-400', async () => {
      ok(mc, 'depende das mudanças')
      await openConv(mc)
      await panelOpen('changes')
      await click('diff-scope')
      await clickText(T('diff.all'))
      await until(`${all('diff-file')}.length > 0`, 'Todo o chat no painel', 15_000)
      /** No horizontal page scroll; on failure, the elements that stick out. */
      const fits = async (w, where) => {
        const out = await js(`document.documentElement.scrollWidth <= innerWidth + 1 ? null : [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1 && e.getBoundingClientRect().width > 0
            && !(e.parentElement.getBoundingClientRect().right > innerWidth + 1)) // the outermost ones: the cause, not its children
          .slice(0, 6).map((e) => e.tagName.toLowerCase() + (e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\\s+/).join('.') : '') + ' ' + Math.round(e.getBoundingClientRect().right) + ' in ' + (e.closest('[data-testid]')?.getAttribute('data-testid') ?? e.parentElement.className))`)
        ok(!out, `rolagem horizontal ${where} em ${w}px: ${JSON.stringify(out)}`)
        // The timeline scrolls itself, so the page check misses it: nothing in it sticks out sideways either.
        const tl = await js(`(() => { const t = document.querySelector('.tl'), r = t?.getBoundingClientRect().right; if (!t || t.scrollWidth <= t.clientWidth + 1) return null
          return [...t.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > r + 1 && !(e.parentElement.getBoundingClientRect().right > r + 1)).slice(0, 4).map((e) => e.tagName + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right) + ' > ' + Math.round(r)) })()`)
        ok(!tl, `linha do tempo rola de lado ${where} em ${w}px: ${JSON.stringify(tl)}`)
      }
      try {
        for (const w of [1440, 900, 560, 400]) {
          await width(w)
          await shot(`largura-${w}-mudancas`)
          await fits(w, 'com Mudanças')
          await modelWhole(`com Mudanças em ${w}`, w >= 900)
          if (w >= 900) { // docked panel: nothing of the conversation header draws under it
            const spill = await js(`(() => { const p = document.querySelector('.panel-col')?.getBoundingClientRect(); const top = document.querySelector('.conversation > .top')
              if (!p || !top) return 'sem cabeçalho ou painel'
              return [...top.children].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > p.left + 1 }).map((e) => e.className).join(' | ') || null })()`)
            ok(!spill, `cabeçalho por baixo do painel em ${w}px: ${spill}`)
          }
          // The same width in the light theme (shot() checks the background of every "claro" capture).
          nativeTheme.themeSource = 'light'
          await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => +x > 180)`, 'tema claro aplicado', 5000)
          await shot(`largura-${w}-mudancas-claro`)
          await fits(w, 'com Mudanças no claro')
          nativeTheme.themeSource = 'dark'
          await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => +x < 80)`, 'tema escuro de volta', 5000)
        }
        ok(await js(`(() => { const b = document.querySelector('.panel-back'); b?.click(); return !!b })()`), 'sem "← Conversa"')
        await until(`!document.querySelector('.panel-col')`, 'painel fechado')
        await openConv(mc) // a Git project conversation: the fullest header
        let sepChecked = 0
        for (const w of [900, 560, 400]) {
          await width(w)
          await shot(`largura-${w}-conversa`)
          await fits(w, 'na conversa')
          await modelWhole(`na conversa em ${w}`, w >= 900)
          // Compact turn summary card: shows the count and "Revisar" button inside the timeline width at every viewport.
          const sep = await js(`[...document.querySelectorAll('[data-testid=turn-summary]')].map((c) => { const b = c.querySelector('[data-testid=turn-files]'); const t = document.querySelector('.tl')?.getBoundingClientRect(); if (!b) return 'sem botão Revisar'; if (t && c.getBoundingClientRect().right > t.right + 1) return 'cartão passa da coluna'; return null }).filter(Boolean)`)
          ok(sep.length === 0, `cartão de resumo em ${w}px: ${JSON.stringify(sep)}`)
          sepChecked += await js(`document.querySelectorAll('[data-testid=turn-summary] [data-testid=turn-files]').length`)
        }
        ok(sepChecked > 0, 'nenhuma linha de arquivos para checar')
        // The busy turn at every width: the pill with its step, the loop notice, Parte feita and the send menu open.
        await activityConv()
        await type('composer-input', 'Diga também: B')
        for (const w of [1440, 900, 560, 400]) {
          await js(`document.querySelector('.pop:popover-open')?.hidePopover()`) // placed when it opens: open it again at this width
          await until(`!${tid('send-menu-restart')}`, 'menu de envio fechado')
          await width(w)
          for (const theme of ['dark', 'light']) {
            nativeTheme.themeSource = theme
            await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => ${theme === 'light' ? '+x > 180' : '+x < 80'})`, `tema ${theme}`, 5000)
            if (!(await has('send-menu-restart'))) await click('send-menu')
            await until(`!!${tid('send-menu-restart')}`, 'menu de envio aberto')
            await shot(`largura-${w}-atividade${theme === 'light' ? '-claro' : ''}`)
            await fits(w, `com o laço e o menu${theme === 'light' ? ' no claro' : ''}`)
            // "Parte feita" stays on one line: the fold sentence beside it wraps instead.
            const badge = await js(`(() => { const r = document.createRange(); r.selectNodeContents(${tid('turn-partial')}); return r.getClientRects().length })()`)
            ok(badge === 1, `"${T('tl.partial')}" quebrou em ${badge} linhas em ${w}px`)
            // The menu is a popover (fixed, outside the page's scroll width): it must fit the window by itself.
            const menu = await js(`(() => { const r = document.querySelector('[role=menu]').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth ? null : Math.round(r.left) + '-' + Math.round(r.right) })()`)
            ok(!menu, `menu de envio fora da janela em ${w}px: ${menu}`)
          }
        }
        key('Escape')
        await setValue('composer-input', '')
      } finally {
        await width(W)
      }
    })
    await step('claro', async () => {
      nativeTheme.themeSource = 'light'
      await openConv(mc)
      await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => +x > 180)`, 'tema claro aplicado', 5000).catch(() => {})
      const l = await lum()
      ok(l > 0.75, `fundo não parece claro (${l})`)
      // The busy turn in the light theme: the pill with its step, the loop notice, Parte feita and the send menu open.
      await activityConv()
      await type('composer-input', 'Diga também: B')
      await click('send-menu')
      await until(`!!${tid('send-menu-restart')}`, 'menu de envio aberto')
      await shot('claro-atividade')
      ok(await js('document.documentElement.scrollWidth <= innerWidth'), 'rolagem horizontal com o laço e o menu no claro')
      key('Escape')
      await setValue('composer-input', '')
      await openConv(mc)
      await panelOpen('changes')
      await until(`${all('diff-file')}.length > 0 || !!${tid('diff-nottracked')}`, 'Mudanças no tema claro', 15_000)
      await shot('claro-mudancas')
      await openConv(wtc ?? mc)
      await panelOpen('changes') // the panel is per conversation and starts empty: open Mudanças here too
      await until(`${all('diff-file')}.length > 0 || !!${tid('diff-nottracked')}`, 'Mudanças do worktree no tema claro', 15_000)
      if (wtc) {
        await openThreadPanel()
        await until(`${tid('git-next')}?.offsetWidth > 0`, 'próximo passo do Git no painel da thread', 15_000)
        await modelWhole('no worktree com o painel, claro')
        if (await has('thread-details-card')) await click('thread-details')
      }
      // Only untracked files: the tab still says nothing changed.
      if (await js(`!${all('diff-file')}.length && !!${tid('diff-nottracked')}`)) {
        const st = await js(`document.querySelector('.dv-state')?.innerText ?? ''`)
        ok(st.includes(T('diff.none')) || st.includes(T('diff.noneHere')), `sem "nada mudou" com só não acompanhados: ${JSON.stringify(st)}`)
      }
      // The step's final shot "claro" is this worktree conversation; the next step goes back to dark.
    })
    await step('acessibilidade', async () => {
      // First the busy turn the widths and light steps left running (Ana is free after it): roles and names, the menu by keyboard,
      // a visible focus ring on the menu and the loop buttons.
      await activityConv()
      await type('composer-input', 'Diga também: B')
      ok(await js(`${tid('loop-notice')}.getAttribute('role') === 'status'`), 'aviso de laço sem papel status')
      const ids = ['send-menu', 'loop-stop', 'loop-steer', 'loop-dismiss']
      const nameless = await js(`${JSON.stringify(ids)}.filter((id) => { const e = document.querySelector('[data-testid=' + id + ']'); return !e || !(e.getAttribute('aria-label') || e.getAttribute('title') || e.innerText.trim()) })`)
      ok(!nameless.length, `sem nome acessível: ${nameless.join(', ')}`)
      // Forward from the box to the menu, backward from it to the loop buttons; each one reached by the keyboard shows the ring.
      const rings = {}
      for (const mods of [[], ['shift']]) {
        await focus('composer-input')
        for (let i = 0; i < 60 && ids.some((x) => rings[x] === undefined); i++) {
          key('Tab', mods)
          await sleep(20)
          const r = await js(`(() => { const e = document.activeElement, s = e && getComputedStyle(e)
            return e && { id: e.getAttribute('data-testid'), ring: (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none' } })()`)
          if (r && ids.includes(r.id)) rings[r.id] = r.ring
          if (r?.id === (mods.length ? 'loop-stop' : 'send-menu')) break
        }
      }
      ok(ids.every((x) => rings[x]), `anel de foco: ${JSON.stringify(rings)}`)
      await focus('send-menu')
      key('Enter')
      await until(`!!document.querySelector('[role=menu][aria-label]') && document.querySelectorAll('[role=menu] [role=menuitem]').length === 3`, 'menu com rótulo e três itens')
      key('Escape')
      await setValue('composer-input', '')
      await stopStalled(partConv)
      const c = await newConv('Acessível')
      await openConv(c)
      scenario('claude-stop-during-tool')
      await sendText('Use a ferramenta Bash agora para executar: sleep 20 && echo fim')
      await toolOpen(c)
      await sendText('fila acessível', await queueKeys())
      await until(`${all('queue-row')}.length === 1`, 'uma na fila')
      const unnamed = await js(`[...document.querySelectorAll('button, input, textarea, select, a[href], [role=button], [role=menuitem], [role=tab]')].filter((e) => {
        const r = e.getBoundingClientRect(); if (!r.width || !r.height || e.closest('[aria-hidden=true], [inert]') || !e.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false
        const name = e.getAttribute('aria-label') || e.getAttribute('title') || e.getAttribute('aria-labelledby') || e.innerText?.trim() || e.getAttribute('placeholder') || (e.id && document.querySelector('label[for=' + JSON.stringify(e.id) + ']'))
        return !name }).map((e) => e.outerHTML.slice(0, 120))`)
      ok(!unnamed.length, `sem nome acessível: ${unnamed.join(' || ')}`)
      ok(await js(`[...document.querySelectorAll('[aria-live]')].length > 0`), 'sem região aria-live')
      ok(await js(`!!${tid('queue-tray')}.getAttribute('aria-label')`), 'bandeja da fila sem rótulo')
      // Tab order: composer, then the queue row and its actions; the focus ring is visible.
      await js('document.body.focus()')
      const reached = new Set()
      let ring = false
      for (let i = 0; i < 120 && reached.size < 3; i++) {
        key('Tab')
        await sleep(20)
        const r = await js(`(() => { const e = document.activeElement; if (!e) return null; const s = getComputedStyle(e)
          const at = (id) => !!e.closest('[data-testid=' + id + ']') || e.getAttribute('data-testid') === id
          return { ids: ['composer-input', 'queue-row', 'stop-composer'].filter(at), ring: (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none' } })()`)
        r?.ids.forEach((x) => reached.add(x))
        ring ||= !!r?.ring
      }
      ok(reached.size === 3, `Tab não alcançou: ${['composer-input', 'queue-row', 'stop-composer'].filter((x) => !reached.has(x)).join(', ')}`)
      ok(ring, 'nenhum anel de foco visível')
      await click('stop-composer')
      await until(`!!${tid('queue-resume')}`, 'Retomar fila', 15_000)
      await click('queue-resume')
      await settle().catch(() => {})
    })

    // --- Pull requests (against fake gh): 4 PRs across 2 repos linked to the tour's projects ---
    let prsReady = false
    let prConv = null
    const PR_FIRST = { repo: 'acme/demo', number: 101, title: 'Adiciona cache de sessão no login', url: 'https://github.com/acme/demo/pull/101' }
    const ensurePrSetup = async () => {
      if (prsReady) return
      prsReady = true
      const repo2 = path.join(HOME, 'api')
      fs.mkdirSync(repo2, { recursive: true })
      git(repo2, 'init', '-q', '-b', 'main')
      git(repo2, 'config', 'user.name', 'Pessoa Teste')
      git(repo2, 'config', 'user.email', 'pessoa@example.invalid')
      fs.writeFileSync(path.join(repo2, 'README.md'), 'api\n')
      git(repo2, 'add', '-A')
      git(repo2, 'commit', '-q', '-m', 'início')
      git(repo2, 'remote', 'add', 'origin', 'https://github.com/acme/api.git')
      const seedConv2 = `c-${randomUUID().slice(0, 8)}`
      await cmd('conversation.create', { conversationId: seedConv2, agentId: 'claude', title: 'Projeto api', cwd: repo2 })
      await cmd('project.create', { projectId: 'p-api', name: 'api', conversationId: seedConv2 })

      const iso = (minsAgo) => new Date(Date.now() - minsAgo * 60_000).toISOString()
      const actor = (login, name) => ({ login, name, avatarUrl: null })
      const makePr = (p) => {
        const url = `https://github.com/${p.repo}/pull/${p.number}`
        const searchNode = {
          number: p.number, title: p.title, url, author: p.author, headRefName: p.head, baseRefName: 'main',
          state: p.state, isDraft: p.draft, mergeable: p.mergeable, reviewDecision: p.reviewDecision,
          createdAt: p.createdAt, updatedAt: p.updatedAt, repository: { nameWithOwner: p.repo },
          reviewRequests: { nodes: p.reviewRequests.map((r) => ({ requestedReviewer: r })) },
          labels: { nodes: p.labels },
          commits: { nodes: [{ commit: { statusCheckRollup: { state: p.rollup } } }] },
        }
        const detail = {
          data: {
            viewer: { login: 'someone' },
            repository: {
              viewerPermission: 'WRITE', mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true, autoMergeAllowed: true,
              defaultBranchRef: { name: 'main' },
              pullRequest: {
                id: `PR_${p.number}`, viewerCanReact: true, reactionGroups: p.reactions ?? [],
                number: p.number, title: p.title, url, body: p.body, state: p.state, isDraft: p.draft, locked: false,
                mergeable: p.mergeable, reviewDecision: p.reviewDecision, additions: p.additions, deletions: p.deletions, changedFiles: p.files.length,
                createdAt: p.createdAt, updatedAt: p.updatedAt, mergedAt: p.mergedAt ?? null, closedAt: p.mergedAt ?? null,
                headRefName: p.head, baseRefName: 'main', headRefOid: p.headSha, isCrossRepository: false,
                headRepository: { nameWithOwner: p.repo, viewerPermission: 'WRITE' }, headRef: { id: `R_${p.number}` },
                author: p.author, autoMergeRequest: null, viewerCanUpdate: true, viewerDidAuthor: p.author.login === 'someone',
                viewerCanUpdateBranch: true, baseRef: { compare: { behindBy: 0 } },
                reviewRequests: { nodes: p.reviewRequests.map((r) => ({ requestedReviewer: r })) },
                labels: { nodes: p.labels },
                head: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: p.checks } } } }] },
                commits: { nodes: p.commits },
                comments: { totalCount: p.comments.length, nodes: p.comments },
                reviews: { nodes: p.reviews },
                reviewThreads: { nodes: p.threads },
              },
            },
          },
        }
        const view = {
          number: p.number, url, title: p.title, state: p.state, isDraft: p.draft, reviewDecision: p.reviewDecision,
          headRefOid: p.headSha, updatedAt: p.updatedAt, statusCheckRollup: p.checks,
        }
        return { ...p, url, searchNode, detail, view }
      }

      const prs = [
        makePr({
          repo: 'acme/demo', number: 101, title: PR_FIRST.title, head: 'feat/session-cache', headSha: 'a1b2c3d',
          author: actor('someone', 'Pessoa Teste'), state: 'OPEN', draft: false, mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
          rollup: 'SUCCESS', additions: 32, deletions: 2, createdAt: iso(180), updatedAt: iso(25),
          body: 'Adiciona um cache em memória com TTL curto para evitar chamadas repetidas ao validador de token durante o login.\n\n- Implementa `SessionCache` com expiração configurável\n- Reutiliza a sessão em `loadSession`\n- Cobre acertos e chaves ausentes em teste unitário',
          labels: [{ name: 'feature', color: '0e8a16', description: 'Nova funcionalidade' }, { name: 'auth', color: '1d76db', description: 'Autenticação' }],
          reviewRequests: [],
          reactions: [{ content: 'THUMBS_UP', viewerHasReacted: false, reactors: { totalCount: 1, nodes: [{ login: 'clara' }] } }],
          checks: [
            { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: null, isRequired: true },
            { name: 'unit-tests', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: null, isRequired: true },
            { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: null, isRequired: false },
          ],
          commits: [
            { commit: { oid: '9f8e7d6', messageHeadline: 'Adiciona SessionCache com TTL', committedDate: iso(140), authors: { nodes: [{ name: 'Pessoa Teste', user: actor('someone', 'Pessoa Teste') }] } } },
            { commit: { oid: 'a1b2c3d', messageHeadline: 'Usa cache em loadSession e cobre com testes', committedDate: iso(40), authors: { nodes: [{ name: 'Pessoa Teste', user: actor('someone', 'Pessoa Teste') }] } } },
          ],
          comments: [
            { id: 'IC_101', body: 'Testei localmente com 500 requisições seguidas e a latência caiu pela metade.', createdAt: iso(60), lastEditedAt: null, url: null, isMinimized: false, reactionGroups: [], author: actor('clara', 'Clara Silva') },
          ],
          reviews: [
            { id: 'PRR_101', body: 'Boa simplificação, aprovado.', state: 'APPROVED', submittedAt: iso(30), lastEditedAt: null, url: null, isMinimized: false, reactionGroups: [], author: actor('clara', 'Clara Silva') },
          ],
          threads: [
            { id: 'PRRT_101', isResolved: false, isOutdated: false, path: 'src/auth/session.ts', line: 4, diffSide: 'RIGHT', viewerCanResolve: true,
              comments: { nodes: [{ id: 'PRRC_101', body: 'Vale limitar o tamanho máximo do cache para evitar crescimento sem limite.', createdAt: iso(35), lastEditedAt: null, url: null, isMinimized: false, reactionGroups: [], author: actor('clara', 'Clara Silva') }] } },
          ],
          files: ['src/auth/session.ts', 'src/auth/cache.ts', 'tests/session.test.ts'],
          patch: [
            'diff --git a/src/auth/session.ts b/src/auth/session.ts',
            '--- a/src/auth/session.ts',
            '+++ b/src/auth/session.ts',
            '@@ -1,6 +1,12 @@',
            " import { verifyToken } from './token.js'",
            "+import { SessionCache } from './cache.js'",
            ' ',
            '+const cache = new SessionCache(60_000)',
            '+',
            ' export async function loadSession(token: string) {',
            '-  const user = await verifyToken(token)',
            '-  return { user, cached: false }',
            '+  const hit = cache.get(token)',
            '+  if (hit) return { user: hit, cached: true }',
            '+  const user = await verifyToken(token)',
            '+  cache.set(token, user)',
            '+  return { user, cached: false }',
            ' }',
            'diff --git a/src/auth/cache.ts b/src/auth/cache.ts',
            'new file mode 100644',
            '--- /dev/null',
            '+++ b/src/auth/cache.ts',
            '@@ -0,0 +1,14 @@',
            '+export class SessionCache<T> {',
            '+  private readonly items = new Map<string, { value: T; expiresAt: number }>()',
            '+  constructor(private readonly ttlMs: number) {}',
            '+',
            '+  get(key: string): T | null {',
            '+    const entry = this.items.get(key)',
            '+    if (!entry || entry.expiresAt < Date.now()) return null',
            '+    return entry.value',
            '+  }',
            '+',
            '+  set(key: string, value: T): void {',
            '+    this.items.set(key, { value, expiresAt: Date.now() + this.ttlMs })',
            '+  }',
            '+}',
            'diff --git a/tests/session.test.ts b/tests/session.test.ts',
            'new file mode 100644',
            '--- /dev/null',
            '+++ b/tests/session.test.ts',
            '@@ -0,0 +1,10 @@',
            "+import assert from 'node:assert/strict'",
            "+import test from 'node:test'",
            "+import { SessionCache } from '../src/auth/cache.js'",
            '+',
            "+test('returns cached value before ttl expires', () => {",
            '+  const cache = new SessionCache<string>(5_000)',
            "+  cache.set('k1', 'alice')",
            "+  assert.equal(cache.get('k1'), 'alice')",
            "+  assert.equal(cache.get('missing'), null)",
            '+})',
            '',
          ].join('\n'),
        }),
        makePr({
          repo: 'acme/api', number: 102, title: 'Valida payload de webhooks recebidos', head: 'fix/webhook-validation', headSha: 'b2c3d4e',
          author: actor('clara', 'Clara Silva'), state: 'OPEN', draft: false, mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED',
          rollup: 'FAILURE', additions: 20, deletions: 4, createdAt: iso(240), updatedAt: iso(50),
          body: 'Verifica a assinatura HMAC e o carimbo de tempo antes de enfileirar eventos de webhook.',
          labels: [{ name: 'bug', color: 'd73a4a', description: 'Correção de erro' }, { name: 'security', color: 'b60205', description: null }],
          reviewRequests: [actor('someone', 'Pessoa Teste')],
          checks: [
            { name: 'unit-tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: null, isRequired: true },
            { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: null, isRequired: false },
            { name: 'e2e', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null, isRequired: true },
          ],
          commits: [
            { commit: { oid: 'b2c3d4e', messageHeadline: 'Valida assinatura HMAC nos webhooks', committedDate: iso(90), authors: { nodes: [{ name: 'Clara Silva', user: actor('clara', 'Clara Silva') }] } } },
          ],
          comments: [],
          reviews: [],
          threads: [
            { id: 'PRRT_102', isResolved: false, isOutdated: false, path: 'src/webhooks/verify.ts', line: 5, diffSide: 'RIGHT', viewerCanResolve: true,
              comments: { nodes: [{ id: 'PRRC_102', body: 'Use comparação em tempo constante para evitar vazamento por tempo.', createdAt: iso(70), lastEditedAt: null, url: null, isMinimized: false, reactionGroups: [], author: actor('bruno', 'Bruno Lima') }] } },
          ],
          files: ['src/webhooks/verify.ts', 'tests/webhooks.test.ts'],
          patch: [
            'diff --git a/src/webhooks/verify.ts b/src/webhooks/verify.ts',
            '--- a/src/webhooks/verify.ts',
            '+++ b/src/webhooks/verify.ts',
            '@@ -1,6 +1,12 @@',
            " import { createHmac, timingSafeEqual } from 'node:crypto'",
            ' ',
            ' export function verifyWebhook(secret: string, body: string, sig: string): boolean {',
            '-  if (!sig) return false',
            '-  const expected = createHmac("sha256", secret).update(body).digest("hex")',
            '-  return sig === expected',
            '+  if (!secret || !sig) return false',
            '+  const expected = createHmac("sha256", secret).update(body).digest("hex")',
            '+  const a = Buffer.from(sig)',
            '+  const b = Buffer.from(expected)',
            '+  if (a.length !== b.length) return false',
            '+  return timingSafeEqual(a, b)',
            ' }',
            'diff --git a/tests/webhooks.test.ts b/tests/webhooks.test.ts',
            '--- a/tests/webhooks.test.ts',
            '+++ b/tests/webhooks.test.ts',
            '@@ -1,4 +1,14 @@',
            " import assert from 'node:assert/strict'",
            " import test from 'node:test'",
            " import { verifyWebhook } from '../src/webhooks/verify.js'",
            '-test("rejects empty", () => assert.equal(verifyWebhook("s", "x", ""), false))',
            '+',
            '+test("rejects empty signature or secret", () => {',
            '+  assert.equal(verifyWebhook("s", "x", ""), false)',
            '+  assert.equal(verifyWebhook("", "x", "abc"), false)',
            '+})',
            '+',
            '+test("rejects mismatched length", () => {',
            '+  assert.equal(verifyWebhook("s", "x", "short"), false)',
            '+})',
            '',
          ].join('\n'),
        }),
        makePr({
          repo: 'acme/demo', number: 103, title: 'Rascunho: atalhos de teclado no painel', head: 'wip/panel-shortcuts', headSha: 'c3d4e5f',
          author: actor('bruno', 'Bruno Lima'), state: 'OPEN', draft: true, mergeable: 'MERGEABLE', reviewDecision: null,
          rollup: 'PENDING', additions: 14, deletions: 1, createdAt: iso(400), updatedAt: iso(110),
          body: 'Exploração inicial de atalhos para alternar abas do painel direito.',
          labels: [{ name: 'ux', color: '5319e7', description: 'Experiência de uso' }],
          reviewRequests: [],
          checks: [
            { name: 'build', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null, isRequired: true },
            { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: null, isRequired: false },
          ],
          commits: [
            { commit: { oid: 'c3d4e5f', messageHeadline: 'WIP: mapeia atalhos do painel', committedDate: iso(120), authors: { nodes: [{ name: 'Bruno Lima', user: actor('bruno', 'Bruno Lima') }] } } },
          ],
          comments: [],
          reviews: [],
          threads: [
            { id: 'PRRT_103', isResolved: false, isOutdated: false, path: 'src/ui/shortcuts.ts', line: 3, diffSide: 'RIGHT', viewerCanResolve: true,
              comments: { nodes: [{ id: 'PRRC_103', body: 'Conferir se o atalho não conflita com campos de texto.', createdAt: iso(100), lastEditedAt: null, url: null, isMinimized: false, reactionGroups: [], author: actor('clara', 'Clara Silva') }] } },
          ],
          files: ['src/ui/shortcuts.ts', 'src/ui/panel.ts'],
          patch: [
            'diff --git a/src/ui/shortcuts.ts b/src/ui/shortcuts.ts',
            'new file mode 100644',
            '--- /dev/null',
            '+++ b/src/ui/shortcuts.ts',
            '@@ -0,0 +1,10 @@',
            '+export const PANEL_KEYS: Record<string, string> = {',
            "+  '1': 'task',",
            "+  '2': 'files',",
            "+  '3': 'changes',",
            '+  \'4\': \'terminal\',',
            '+}',
            '+',
            '+export function panelTabForKey(key: string): string | null {',
            '+  return PANEL_KEYS[key] ?? null',
            '+}',
            'diff --git a/src/ui/panel.ts b/src/ui/panel.ts',
            '--- a/src/ui/panel.ts',
            '+++ b/src/ui/panel.ts',
            '@@ -1,4 +1,7 @@',
            "+import { panelTabForKey } from './shortcuts.js'",
            '+',
            ' export function handlePanelKey(key: string) {',
            '-  return null',
            '+  const tab = panelTabForKey(key)',
            '+  return tab',
            ' }',
            '',
          ].join('\n'),
        }),
        makePr({
          repo: 'acme/api', number: 104, title: 'Padroniza cabeçalhos de paginação', head: 'chore/pagination-headers', headSha: 'd4e5f6a',
          author: actor('diego', 'Diego Costa'), state: 'MERGED', draft: false, mergeable: 'UNKNOWN', reviewDecision: 'APPROVED',
          rollup: 'SUCCESS', additions: 15, deletions: 6, createdAt: iso(2880), updatedAt: iso(1440), mergedAt: iso(1440),
          body: 'Padroniza `X-Total-Count` e `X-Next-Cursor` nas respostas paginadas.',
          labels: [{ name: 'api', color: '0075ca', description: null }],
          reviewRequests: [],
          checks: [
            { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: null, isRequired: true },
            { name: 'unit-tests', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: null, isRequired: true },
          ],
          commits: [
            { commit: { oid: 'd4e5f6a', messageHeadline: 'Padroniza cabeçalhos de paginação', committedDate: iso(1500), authors: { nodes: [{ name: 'Diego Costa', user: actor('diego', 'Diego Costa') }] } } },
          ],
          comments: [],
          reviews: [
            { id: 'PRR_104', body: 'Tudo certo.', state: 'APPROVED', submittedAt: iso(1460), lastEditedAt: null, url: null, isMinimized: false, reactionGroups: [], author: actor('someone', 'Pessoa Teste') },
          ],
          threads: [
            { id: 'PRRT_104', isResolved: true, isOutdated: false, path: 'src/http/pagination.ts', line: 4, diffSide: 'RIGHT', viewerCanResolve: true,
              comments: { nodes: [{ id: 'PRRC_104', body: 'Mantemos X-Next-Cursor ausente na última página.', createdAt: iso(1470), lastEditedAt: null, url: null, isMinimized: false, reactionGroups: [], author: actor('someone', 'Pessoa Teste') }] } },
          ],
          files: ['src/http/pagination.ts', 'tests/pagination.test.ts'],
          patch: [
            'diff --git a/src/http/pagination.ts b/src/http/pagination.ts',
            '--- a/src/http/pagination.ts',
            '+++ b/src/http/pagination.ts',
            '@@ -1,6 +1,9 @@',
            ' export function pageHeaders(total: number, next: string | null) {',
            '-  const out: Record<string, string> = {}',
            '-  out["x-total"] = String(total)',
            '-  if (next) out["x-cursor"] = next',
            '-  return out',
            '+  const headers: Record<string, string> = {',
            '+    "X-Total-Count": String(total),',
            '+  }',
            '+  if (next) {',
            '+    headers["X-Next-Cursor"] = next',
            '+  }',
            '+  return headers',
            ' }',
            'diff --git a/tests/pagination.test.ts b/tests/pagination.test.ts',
            '--- a/tests/pagination.test.ts',
            '+++ b/tests/pagination.test.ts',
            '@@ -1,5 +1,11 @@',
            " import assert from 'node:assert/strict'",
            " import test from 'node:test'",
            " import { pageHeaders } from '../src/http/pagination.js'",
            '-test("headers", () => {',
            '-  assert.equal(pageHeaders(10, null)["x-total"], "10")',
            '+',
            '+test("sets canonical pagination headers", () => {',
            '+  const h = pageHeaders(10, "c2")',
            '+  assert.equal(h["X-Total-Count"], "10")',
            '+  assert.equal(h["X-Next-Cursor"], "c2")',
            '+  assert.equal(pageHeaders(10, null)["X-Next-Cursor"], undefined)',
            ' })',
            '',
          ].join('\n'),
        }),
      ]

      const ghFile = path.join(GH, 'state.json')
      const ghState = fs.existsSync(ghFile) ? JSON.parse(fs.readFileSync(ghFile, 'utf8')) : {}
      ghState.prs = { ...(ghState.prs ?? {}), ...Object.fromEntries(prs.map((p) => [p.url, p.view])) }
      ghState.gql = {
        ...(ghState.gql ?? {}),
        'search(query': { data: { viewer: { login: 'someone' }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: prs.map((p) => p.searchNode) } } },
        ...Object.fromEntries(prs.map((p) => [`refs/pull/${p.number}/head`, p.detail])),
        '{ additions deletions }': { data: Object.fromEntries(prs.map((p, i) => [`p${i}`, { pullRequest: { additions: p.additions, deletions: p.deletions } }])) },
      }
      ghState.api = {
        ...(ghState.api ?? {}),
        ...Object.fromEntries(prs.map((p) => [`repos/${p.repo}/pulls/${p.number}`, p.patch])),
        'stacks?pull_request=': [],
      }
      ghState.viewed = {
        ...(ghState.viewed ?? {}),
        ...Object.fromEntries(prs.map((p) => [`${p.repo}#${p.number}`, { id: `PR_${p.number}`, files: Object.fromEntries(p.files.map((f) => [f, 'UNVIEWED'])) }])),
      }
      fs.writeFileSync(ghFile, JSON.stringify(ghState))

      prConv = `c-${randomUUID().slice(0, 8)}`
      await cmd('conversation.create', { conversationId: prConv, agentId: 'claude', title: 'Revisão PR #101', projectId: 'p-api' })
      const linkRes = await api(`/api/conversations/${encodeURIComponent(prConv)}/prs/link`, { method: 'POST', body: JSON.stringify({ url: PR_FIRST.url }) })
      ok(linkRes.status === 200, `vincular PR à conversa: ${JSON.stringify(linkRes)}`)
    }

    await step('prs-lista', async () => {
      await ensurePrSetup()
      await go('#/prs', 'pulls')
      await until(`${all('pulls-row')}.length >= 3`, 'linhas de pull requests na lista', 15_000)
      const rows = await js(`${all('pulls-row')}.map((e) => e.innerText)`)
      ok(rows.some((r) => r.includes(PR_FIRST.title)), `lista sem o primeiro PR: ${JSON.stringify(rows)}`)
      ok(rows.some((r) => r.includes('Valida payload de webhooks recebidos')), `lista sem o PR aguardando revisão: ${JSON.stringify(rows)}`)
      try {
        await width(400)
        await until(`${all('pulls-row')}.length >= 3`, 'linhas de pull requests em 400px')
        await shot('prs-lista-400')
      } finally {
        await width(W)
      }
    })

    await step('prs-detalhe', async () => {
      await ensurePrSetup()
      await go('#/prs', 'pulls')
      await until(`${all('pulls-row')}.length >= 3`, 'linhas de pull requests', 15_000)
      await js(`document.querySelector('[data-testid=pulls-row] a.pulls-row-main')?.click()`)
      await until(`!!${tid('pull-detail')} && !!${tid('pull-title')} && !!document.querySelector('.pull-summary')`, 'resumo do PR carregado', 15_000)
      ok((await text('pull-title')).includes(PR_FIRST.title), `título do PR: ${await text('pull-title')}`)
      await click('pull-tab-timeline')
      await until(`!!${tid('pull-timeline')} && (${all('pull-thread')}.length > 0 || ${all('pull-comment')}.length > 0)`, 'aba Atividade carregada', 15_000)
      await shot('prs-atividade')
      // A comment being written waits for the person across the tabs.
      if (await js(`!!${tid('pull-composer')}`)) {
        await js(`${tid('pull-composer')}.querySelector('textarea').focus()`)
        await wc.insertText('comentário pela metade')
        await click('pull-tab-summary')
        await until(`!!document.querySelector('.pull-summary')`, 'Resumo')
        await click('pull-tab-timeline')
        await until(`${tid('pull-composer')}?.querySelector('textarea').value === 'comentário pela metade'`, 'comentário guardado')
      }
      await click('pull-tab-summary')
      await until(`!!document.querySelector('.pull-summary') && !!${tid('pull-checks')}`, 'aba Resumo de volta', 15_000)
    })

    await step('prs-arquivos', async () => {
      await ensurePrSetup()
      await go(`#/prs/${PR_FIRST.repo}/${PR_FIRST.number}`, 'pull-detail')
      await until(`!!${tid('pull-tab-code')}`, 'aba Código do PR', 15_000)
      await click('pull-tab-code')
      await until(`!!${tid('pull-code')} && ${all('pull-file')}.length >= 2 && !!${tid('pull-progress')}`, 'arquivos do PR carregados', 15_000)
      const before = await text('pull-progress')
      await click('pull-viewed', 0)
      await until(`(${tid('pull-progress')}?.innerText ?? '') !== ${JSON.stringify(before)}`, 'contador de arquivos vistos mudou', 10_000)
    })

    await step('prs-painel', async () => {
      await ensurePrSetup()
      await openConv(prConv)
      ok(!(await has('update-pill')), 'ícone de atualização apareceu mesmo sem atualizações')
      if (await js(`!!document.querySelector('.panel-col')`)) {
        await click('panel-toggle')
        await until(`!document.querySelector('.panel-col')`, 'painel fechado')
      }
      await until(`!!document.querySelector('[data-testid=conv-row][aria-current=page] [data-testid=row-prs]')`, 'badge de PR na conversa vinculada', 15_000)
      await js(`document.querySelector('[data-testid=conv-row][aria-current=page] [data-testid=row-prs]')?.click()`)
      await until(`!!document.querySelector('[data-testid=row-prs-pop] .pr-item')`, 'lista de PRs da conversa', 10_000)
      await js(`document.querySelector('[data-testid=row-prs-pop] .pr-item')?.click()`)
      await until(`!!document.querySelector('.panel-col [data-testid=panel-tab-pr]') && !!document.querySelector('.panel-col [data-testid=pull-detail] [data-testid=pull-title]')`, 'PR aberto na aba do painel direito', 15_000)
      const title = await js(`document.querySelector('.panel-col [data-testid=pull-title]')?.innerText ?? ''`)
      ok(title.includes(PR_FIRST.title), `título no painel: ${title}`)
    })

    // The chat goes on by itself when its pull request has news: the switch in both places, then a real sweep (one a minute).
    await step('prs-acordar', async () => {
      await ensurePrSetup()
      await openConv(prConv)
      const badge = `document.querySelector('[data-testid=conv-row][aria-current=page] [data-testid=row-prs]')`
      await until(`!!${badge}`, 'badge de PR na conversa vinculada', 15_000)
      await js(`${badge}.click()`)
      await until(`!!document.querySelector('[data-testid=row-prs-pop] [data-testid=pr-wake-switch]')`, 'chave na lista de PRs do chat')
      await js(`document.querySelector('[data-testid=row-prs-pop] [data-testid=pr-wake-switch]').click()`)
      await until(`document.querySelector('[data-testid=row-prs-pop] [data-testid=pr-wake-switch]')?.getAttribute('aria-checked') === 'true'`, 'chave ligada')
      await until(`!document.querySelector('[data-testid=pr-wake-switch]')?.disabled`, 'ponto de partida lido', 15_000)
      await shot('prs-acordar-lista')
      nativeTheme.themeSource = 'light'
      await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => +x > 180)`, 'tema claro aplicado', 3000)
      await shot('prs-acordar-lista-claro')
      nativeTheme.themeSource = 'dark'
      await js(`document.querySelector('[data-testid=row-prs-pop] .pr-item').click()`)
      await until(`document.querySelector('.panel-col [data-testid=pr-wake-switch]')?.getAttribute('aria-checked') === 'true'`, 'a mesma chave no pull request aberto', 15_000)
      await shot('prs-acordar-painel')
      const ghFile = path.join(GH, 'state.json'), gh = JSON.parse(fs.readFileSync(ghFile, 'utf8'))
      const failed = JSON.stringify(gh).replace(/("name":"unit-tests","status":"COMPLETED","conclusion":)"SUCCESS"/g, '$1"FAILURE"')
      ok(failed !== JSON.stringify(gh), 'verificação no gh de teste')
      fs.writeFileSync(ghFile, failed)
      scenario('claude-turn')
      await api(`/api/conversations/${encodeURIComponent(prConv)}/prs?refresh=1`)
      await until(`document.querySelector('[data-testid=msg-imported]')?.textContent.includes('unit-tests')`, 'o chat continuou sozinho', 90_000)
      await until(`!!document.querySelector('[data-testid=msg-agent]')`, 'a IA respondeu', 20_000)
      await shot('prs-acordar-chat')
      fs.writeFileSync(ghFile, JSON.stringify(gh))
      // Paused by the limit, as the engine writes it; the next read of the pull request tells the screen.
      const db = new (require('node:sqlite').DatabaseSync)(path.join(HOME, 'engine.db'))
      db.prepare(`UPDATE kv SET value = json_set(value, '$.paused', json('true')) WHERE key = ?`).run(`pr.watch:${prConv}`)
      db.close()
      await api(`/api/conversations/${encodeURIComponent(prConv)}/prs?refresh=1`)
      await until(`!!document.querySelector('.panel-col .pr-wake-paused')`, 'pausa dita na chave', 15_000)
      await shot('prs-acordar-pausa')
      nativeTheme.themeSource = 'light'
      await until(`getComputedStyle(document.body).backgroundColor.match(/\\d+/g).slice(0, 3).every((x) => +x > 180)`, 'tema claro aplicado', 3000)
      await shot('prs-acordar-pausa-claro')
      nativeTheme.themeSource = 'dark'
    })

    const botId = `bot-${randomUUID().slice(0, 8)}`
    const botConv = `c-${randomUUID().slice(0, 8)}`
    await step('bot-trocar-modelo', async () => {
      await cmd('agent.create', {
        agentId: botId,
        name: 'Atlas',
        provider: 'claude',
        model: 'sonnet',
        persona: JSON.stringify({ template: 'coder', avatar: { shape: 1, color: 2 }, role: 'Dev' }),
      })
      await cmd('conversation.create', { conversationId: botConv, agentId: botId, title: 'Atlas', projectId: 'p-api' })
      await openConv(botConv)
      await until(`!!document.querySelector('[data-project-group-id="p-api"] [data-testid=bot-group-head][data-agent-id="${botId}"]')`, 'grupo do bot Atlas em p-api')
      await click('model-chip')
      await until(`!!${tid('model-form')}`, 'seletor de modelos aberto')
      // Like production: a started chat keeps its AI; the picker switches models of that AI (cross-AI is a handoff, task 47b).
      // Fake CLIs list no models, so pick one through "Outro" (same path a user takes for a custom model id).
      await js(`document.querySelector('[data-testid=model-form] .mp-row-other')?.click()`)
      await until(`!!document.querySelector('[data-testid=model-form] .mp-custom input')`, 'campo de modelo personalizado')
      await js(`(() => { const e = document.querySelector('[data-testid=model-form] .mp-custom input'); e.focus(); e.select() })()`)
      await wc.insertText('haiku')
      key('Enter')
      let conv
      for (const end = Date.now() + 5_000; Date.now() < end; await sleep(100)) {
        conv = (await state()).conversations.find((c) => c.id === botConv)
        if (conv?.model) break
      }
      ok(conv?.agentId === botId, `agentId saiu do bot: ${conv?.agentId}`)
      ok(conv?.model, `modelo da conversa não aplicado: ${conv?.model}`)
      await until(`(() => {
        const head = document.querySelector('[data-project-group-id="p-api"] [data-testid=bot-group-head][data-agent-id="${botId}"]')
        return !!head && !!head.querySelector('svg')
      })()`, 'conversa continuou no grupo do bot com avatar')
      key('Escape')
    })

    await step('bot-remover-projeto', async () => {
      await openConv(botConv)
      await until(`!!document.querySelector('[data-project-group-id="p-api"] [data-testid=bot-group-head][data-agent-id="${botId}"]')`, 'grupo do bot em p-api')
      await js(`(() => {
        const head = document.querySelector('[data-project-group-id="p-api"] [data-testid=bot-group-head][data-agent-id="${botId}"]')
        const r = head.getBoundingClientRect()
        head.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }))
      })()`)
      await until(`!!${tid('bot-ctx-remove-from-project')}`, 'opção Remover do projeto no menu do bot')
      // A bot lives in its project: removing it deletes it (native confirm, stubbed so it can't freeze the renderer) and offers Desfazer.
      await js('window.__confirm = window.confirm; window.confirm = () => true; 0')
      try { await click('bot-ctx-remove-from-project') } finally { await js('window.__confirm && (window.confirm = window.__confirm); 0') }
      await until(`!document.querySelector('[data-testid=bot-group-head][data-agent-id="${botId}"]')`, 'grupo do bot saiu da lateral')
      await until(`!!${tid('toast-undo')}`, 'aparece "Desfazer"')
      ok((await state()).conversations.some((c) => c.id === botConv && c.projectId === 'p-api'), 'a conversa do bot saiu de p-api')
    })

    await step('bot-criado-por-ia', async () => {
      // What the AI's create_bot tool calls, then a routine run by that bot which reports in this chat.
      const chat = `c-${randomUUID().slice(0, 8)}`, routineId = `r-${randomUUID().slice(0, 8)}`
      await cmd('conversation.create', { conversationId: chat, agentId: 'claude', title: 'Vigiar os testes', projectId: PROJECT })
      scenario('claude-turn')
      await openConv(chat)
      await sendText('Coloque um bot Vigia para olhar os testes')
      await turnDone(chat)
      const made = (await api(`/api/conversations/${chat}/agent/bot-create`, { method: 'POST', body: JSON.stringify({ name: 'Vigia', instructions: 'Rode os testes e diga o que quebrou.', role: 'Vigia dos testes', skills: ['Rodar testes', 'Ler erros', 'Avisar o que quebrou'] }) })).body
      ok(made.was === 'new' && made.delegate, `bot não criado: ${JSON.stringify(made)}`)
      await until(`!!document.querySelector('[data-testid=bot-notice] a')`, 'linha do bot criado com link')
      await cmd('routine.create', { routineId, name: 'Olhar os testes', agentId: made.agentId, prompt: 'Rode os testes', schedule: '*/30 * * * *', projectId: PROJECT, reportTo: chat })
      await cmd('routine.run', { routineId, runId: `run-${routineId}` })
      await until(`${tid('timeline')}.innerText.includes('Rotina "Olhar os testes"')`, 'resultado da rotina no chat', 30_000)
      await go('#/rotinas', 'routine')
      await width(900)
      ok(await js(`(() => { const n = ${tid('routine')}.querySelector('.rt-name'); return n.scrollWidth <= n.clientWidth && ${tid('routine')}.innerText.includes('Vigia') })()`), 'a lista de rotinas corta o nome ou não diz qual bot roda')
      await shot('bot-criado-rotina-900')
      await width(W)
      await openConv(chat)
      ok(await js(`${tid('timeline')}.innerText.includes('Vigia')`), 'o resultado não diz de quem é')
      await shot('bot-criado-escuro')
      await width(400)
      await shot('bot-criado-estreito')
      await width(W)
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('bot-criado-claro')
      nativeTheme.themeSource = 'dark'
      await js(`document.querySelector('[data-testid=bot-notice] a').click()`)
      const home = (await state()).conversations.find((c) => c.agentId === made.agentId && !c.channel && c.id !== `routine-${routineId}`)
      await until(`location.hash === '#/c/${home.id}'`, 'o link abre o chat do bot')
      await until(`${tid('bot-intro-skills')}?.innerText.includes('Rodar testes, Ler erros, Avisar o que quebrou')`, 'as habilidades na apresentação do bot')
      await go('#/bots', 'bots')
      await until(`!!${tid(`bot-delete-${made.agentId}`)}`, 'bot listado em Bots')
      await until(`document.querySelector('[data-testid=bots]')?.innerText.includes('Rodar testes')`, 'as habilidades no cartão do bot')
      await shot('bot-criado-lista')
      await click(`bot-edit-${made.agentId}`)
      await until(`!!${tid('bot-form')}`, 'formulário de edição do bot')
      const chips = await js(`[...document.querySelectorAll('[data-testid=bot-skills] .bot-skill')].map((e) => e.firstChild.textContent.trim()).join('|')`)
      ok(chips === 'Rodar testes|Ler erros|Avisar o que quebrou', `habilidades no formulário de edição: ${chips}`)
      await js(`${tid('bot-skills')}.scrollIntoView({ block: 'center' })`)
      await shot('bot-criado-editar')
      await js(`document.querySelector('.bot-dialog-foot .btn.ghost').click()`)
      await until(`!${tid('bot-form')}`, 'formulário fechado')
      await js('window.__confirm = window.confirm; window.confirm = () => true; 0')
      try { await click(`bot-delete-${made.agentId}`) } finally { await js('window.__confirm && (window.confirm = window.__confirm); 0') }
      await until(`!${tid(`bot-delete-${made.agentId}`)}`, 'bot apagado')
      await openConv(chat)
      await until(`${tid('bot-notice')}?.innerText.includes('Vigia') && !document.querySelector('[data-testid=bot-notice] a')`, 'sem link depois de apagado')
      await cmd('routine.delete', { routineId })
      // A bot the person keeps outside the project, with more access than this chat: they say so on a card before it comes.
      const ownBot = `b-${randomUUID().slice(0, 8)}`
      await cmd('agent.create', { agentId: ownBot, name: 'Operador', provider: 'claude', level: 'full', persona: '{"template":"writer"}' })
      const bring = api(`/api/conversations/${chat}/agent/bot-create`, { method: 'POST', body: JSON.stringify({ name: 'Operador', instructions: 'x' }) })
      await until(`!!${tid('approve')} && ${tid('approval')}.innerText.includes('Operador')`, 'cartão para trazer o bot', 15_000)
      ok((await text('approval')).includes(T('card.do.bringBot', { agent: 'Ana', what: 'Operador' })), `título do cartão: ${await text('approval')}`)
      await shot('bot-trazido-pergunta')
      await click('approve')
      ok((await bring).body.was === 'joined', 'o bot não entrou depois do sim')
    })

    // The person's repo moved only where they clicked (two commits and a push on main, the worktree branch); nothing else.
    const after = gitState(REPO)
    const cfg = (c) => c.split('\n').filter((l) => !/^branch\./.test(l)).join('\n') // push -u writes branch.<name>.*
    if (after.stash !== repoBefore.stash || cfg(after.config) !== cfg(repoBefore.config)) problems.push(['fim', `o estado do Git da pessoa mudou fora dos cliques: ${JSON.stringify({ before: repoBefore, after })}`])
  } catch (err) {
    problems.push([current, `harness: ${err?.stack ?? err}`])
  }

  if (PART && half !== 2) problems.push(['fim', `o passo ${SECOND_HALF}, onde a segunda metade começa, não existe mais`])
  if (tokens.some((t) => output.includes(t))) problems.push(['fim', 'o token da API apareceu na saída do motor'])
  let refs = {}
  try {
    if (process.env[`${brand.envPrefix}_UI_REFS`]) refs = JSON.parse(fs.readFileSync(process.env[`${brand.envPrefix}_UI_REFS`], 'utf8'))
  } catch (e) {
    problems.push(['fim', `${brand.envPrefix}_UI_REFS ilegível: ${e.message}`])
  }
  fs.writeFileSync(path.join(OUT, 'report-e3.json'), JSON.stringify({ steps, problems, shots: shots.map((s) => ({ ...s, path: path.join(OUT, s.file), refs: refs[s.step] ?? [] })) }, null, 2))
  console.log(`\n[ui] passos: ${steps.filter((s) => s.ok).length}/${steps.length} ok`)
  for (const [s, m] of problems) console.log(`[ui] FALHA ${s}: ${m}`)
  console.log(`[ui] capturas e report-e3.json em ${OUT}`)
  clearTimeout(watchdog)
  win.destroy()
  await finish(problems.length ? 1 : 0)
})
