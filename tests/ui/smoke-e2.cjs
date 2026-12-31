// E2 walkthrough: the everyday chat in the built app under Electron, on a seeded data dir and a fake claude that replays
// real recordings (no real CLI turn, no tokens). One step per row of the E2 test plan, a screenshot per step (1440 dark,
// plus light and widths). Fails on any step error, console error, CSP violation, HTTP >= 400, or a request leaving the
// engine's origin (deliberate cuts are allowed only inside their own step).
// Usage: npm run test:ui (or, after `npm run build`: node tests/ui/smoke-e2.cjs). Output: OPENWIZARD_UI_OUT or <tmpdir>/openwizard-ui-e2.
//   OPENWIZARD_UI_ONLY=step1,step2 runs only those steps (and the ones they need are the caller's business).
// A closed stdout/stderr (parent gone) must not pop an EPIPE error dialog.
for (const s of [process.stdout, process.stderr]) s?.on?.('error', () => {})
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
// Twelve hours from now: a routine these steps leave on must not start by itself in the middle of another one.
const FAR_CRON = `30 ${(new Date().getHours() + 12) % 24} * * *`

process.env.OW_ONLY_FAKE_CLIS = '1' // never run, install or sign in to a real AI on the machine that runs the tour
const root = path.join(__dirname, '..', '..')
const OUT = path.resolve(process.env.OPENWIZARD_UI_OUT || path.join(os.tmpdir(), 'openwizard-ui-e2'))

// Started from plain Node: relaunch under Electron, telling the shim which node runs the fake CLI.
if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  require('./launch.cjs').launch(__filename, OUT, 'report-e2.json')
  return
}

const { app, BrowserWindow, nativeTheme, clipboard, ipcMain, powerMonitor, powerSaveBlocker } = require('electron')
const { startOnSavedPort, stopEngine } = require(path.join(root, 'desktop', 'engine.cjs'))
const brand = require(path.join(root, 'shared', 'brand.json'))
const url = (f) => require('node:url').pathToFileURL(path.join(root, 'dist', ...f.split('/'))).href

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), `${brand.id}-e2-`))
const BIN = path.join(HOME, 'fake-bin')
const RECS = path.join(root, 'engine', 'providers', 'recordings')
const INLOG = path.join(BIN, 'inlog.jsonl')
const W = 1440
const H = 900
const ONLY = process.env.OPENWIZARD_UI_ONLY?.split(',')
// OPENWIZARD_UI_PART=1 or 2 (CI) runs the steps before SECOND_HALF, or from it on.
const PART = Number(process.env.OPENWIZARD_UI_PART) || 0
const SECOND_HALF = 'chave-na-caixa'
let half = 1
const MOD = process.platform === 'darwin' ? 'meta' : 'control'
const PATHKEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'

// --- git: isolated from the machine (empty global config, no system config, temp HOME); restore points use the private bare repo ---
const GITENV = { XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_GLOBAL: path.join(HOME, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
const gitDir = () => {
  const exe = process.platform === 'win32' ? 'git.exe' : 'git'
  const dirs = (process.env[PATHKEY] ?? '').split(path.delimiter).filter((d) => d && fs.existsSync(path.join(d, exe)))
  // Git for Windows: its cmd\ folder holds only git; the MSYS bin folders (Git Bash) bring a whole toolbox along.
  return dirs.find((d) => /[\\/]cmd$/i.test(d)) ?? dirs[0]
}

/** The plan usage of the main Claude login: saved from an earlier run (seed) and what the CLI answers when asked again. */
const PLAN = { rate_limits_available: true, rate_limits: {
  five_hour: { utilization: 70, resets_at: Date.now() + 2 * 3_600_000 },
  seven_day: { utilization: 40, resets_at: Date.now() + 3 * 86_400_000 },
  seven_day_opus: { utilization: 55, resets_at: Date.now() + 3 * 86_400_000 },
} }

// --- fake provider: a shim at a fixed path; the engine's cleanEnv drops OPENWIZARD_*, so the shim sets them itself ---
function writeShim() {
  fs.mkdirSync(BIN, { recursive: true })
  const version = JSON.parse(fs.readFileSync(path.join(RECS, 'claude-turn.jsonl'), 'utf8').split('\n')[0]).cliVersion
  const fake = path.join(root, 'dist', 'engine', 'providers', 'fake-cli.js')
  fs.writeFileSync(path.join(BIN, 'fake-claude.js'), `// Smoke shim: answers --version and auth subcommands (per CLAUDE_CONFIG_DIR), else replays the recording named in ./scenario ("<name or file> [speed]").
const fs = require('fs'), path = require('path'), { spawn } = require('child_process')
const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log(${JSON.stringify(version)} + ' (Claude Code)'); process.exit(0) }
if (argv[0] === 'auth') {
  const cfg = process.env.CLAUDE_CONFIG_DIR || ''
  const dir = cfg || __dirname
  fs.mkdirSync(dir, { recursive: true })
  const outFlag = path.join(dir, '.signed-out')
  const inFlag = path.join(dir, '.signed-in')
  if (argv[1] === 'status') {
    const loggedIn = cfg ? (fs.existsSync(inFlag) && !fs.existsSync(outFlag)) : !fs.existsSync(outFlag)
    console.log(JSON.stringify(loggedIn ? { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'claude_max_subscription' } : { loggedIn: false }))
    process.exit(0)
  }
  if (argv[1] === 'logout') {
    fs.rmSync(inFlag, { force: true })
    fs.writeFileSync(outFlag, '1')
    console.log('Logged out')
    process.exit(0)
  }
  if (argv[1] === 'login') {
    if (fs.existsSync(path.join(__dirname, 'slow-login'))) { console.log('If the browser did not open, visit https://claude.ai/oauth/fake'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000) }
    fs.rmSync(outFlag, { force: true })
    fs.writeFileSync(inFlag, '1')
    console.log('Logged in')
    process.exit(0)
  }
}
// The plan usage being read: the numbers seed() saved, for the main login only.
if (argv.includes('--strict-mcp-config') && !argv.includes('--resume') && !argv.includes('--session-id')) {
  Object.assign(process.env, { FAKE_USAGE_MODE: process.env.CLAUDE_CONFIG_DIR ? 'unavailable' : 'ok', FAKE_USAGE_MODELS: '[]', FAKE_USAGE_REPLY: ${JSON.stringify(JSON.stringify(PLAN))} })
  return void import(${JSON.stringify(require('node:url').pathToFileURL(path.join(root, 'engine', 'testbin', 'fake-claude-usage.mjs')).href)})
}
const [rec, speed] = fs.readFileSync(path.join(__dirname, 'scenario'), 'utf8').trim().split(/\\s+/)
const file = path.isAbsolute(rec) ? rec : path.join(${JSON.stringify(RECS)}, rec + '.jsonl')
// Recorded paths read <cwd>: this run's folder (escaped for a JSON string inside a JSON string).
const once = JSON.stringify(process.cwd()).slice(1, -1)
const text = fs.readFileSync(file, 'utf8').split('<cwd>').join(JSON.stringify(once).slice(1, -1))
// A started session spawns with --resume, a new one with --session-id: speak the recording's flag.
const flag = text.split('\\n')[0].includes('"--resume"') ? '--resume' : '--session-id'
const out = path.join(__dirname, 'run-' + process.pid + '.jsonl')
fs.writeFileSync(out, text)
const P = ${JSON.stringify(brand.envPrefix)} + '_FAKE_'
const env = { ...process.env, [P + 'RECORDING']: out, [P + 'INLOG']: path.join(__dirname, 'inlog.jsonl'), ...(speed ? { [P + 'SPEED']: speed } : {}) }
const c = spawn(process.execPath, [${JSON.stringify(fake)}, ...argv.map((a) => (a === '--resume' || a === '--session-id' ? flag : a))], { stdio: 'inherit', env })
// ./dev-server: this AI leaves a web server running, started a while after it opened and before the idle close (1.5 s here).
if (fs.existsSync(path.join(__dirname, 'dev-server'))) setTimeout(() => spawn(process.execPath, ['-e', "require('http').createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1')"], { stdio: 'ignore', windowsHide: true }), 1000)
c.on('exit', (code) => {
  if (c.pid) fs.appendFileSync(path.join(__dirname, 'inlog.jsonl'), JSON.stringify({ pid: c.pid, at: Date.now(), kind: 'reaped', code }) + '\\n')
  process.exit(code ?? 1)
})
`)
  fs.writeFileSync(path.join(BIN, 'fake-codex.js'), `const fs = require('fs'), path = require('path'), { spawn } = require('child_process')
const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log('codex-cli 0.166.0'); process.exit(0) }
if (argv[0] === 'login' && argv[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0) }
if (argv[0] === 'app-server') {
  const file = path.join(${JSON.stringify(RECS)}, 'codex-turn.jsonl')
  const once = JSON.stringify(process.cwd()).slice(1, -1)
  const text = fs.readFileSync(file, 'utf8').split('<cwd>').join(JSON.stringify(once).slice(1, -1))
  const out = path.join(__dirname, 'run-codex-' + process.pid + '.jsonl')
  fs.writeFileSync(out, text)
  const P = ${JSON.stringify(brand.envPrefix)} + '_FAKE_'
  const env = { ...process.env, [P + 'RECORDING']: out, [P + 'INLOG']: path.join(__dirname, 'inlog.jsonl') }
  const c = spawn(process.execPath, [${JSON.stringify(fake)}, ...argv], { stdio: 'inherit', env })
  c.on('exit', (code) => {
    if (c.pid) fs.appendFileSync(path.join(__dirname, 'inlog.jsonl'), JSON.stringify({ pid: c.pid, at: Date.now(), kind: 'reaped', code }) + '\\n')
    process.exit(code ?? 1)
  })
} else {
  process.exit(0)
}
`)
  fs.writeFileSync(path.join(BIN, 'fake-agy.js'), `const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log('0.1.0'); process.exit(0) }
if (argv[0] === 'usage' && !argv.includes('--json')) {
  console.log('Plan: Google AI Pro')
  console.log('Five Hour Limit Remaining: 65% (resets in 2h 10m)')
  console.log('Weekly Limit Remaining: 88% (resets in 4d 6h)')
  process.exit(0)
}
if (argv[0] === 'usage') { process.exit(1) }
process.exit(0)
`)
  const node = process.env.OO_SMOKE_NODE || 'node'
  for (const [name, js] of [['claude', 'fake-claude.js'], ['codex', 'fake-codex.js'], ['agy', 'fake-agy.js']]) {
    fs.writeFileSync(path.join(BIN, `${name}.cmd`), `@"%~dp0\\${js}" %*\r\n`)
    fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\nexec "${node}" "${path.join(BIN, js)}" "$@"\n`, { mode: 0o755 })
  }
  scenario('claude-turn')
}
const scenario = (s) => fs.writeFileSync(path.join(BIN, 'scenario'), s)
const inlog = () => (fs.existsSync(INLOG) ? fs.readFileSync(INLOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
/** The `message.content` of every stream-json user line the fake CLIs received. */
const userContents = () => inlog().flatMap((e) => {
  if (e.kind !== 'in') return []
  try {
    const m = JSON.parse(e.line)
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
/** The executable name (Windows) or command line (elsewhere) of a live pid ('' when gone or unknown). Not `ps -o comm`:
 *  on Linux that is the main thread's name, which Node renames ("MainThread"): no fake looked alive and settle() never waited. */
const image = (pid) => {
  const { spawnSync } = require('node:child_process')
  if (process.platform === 'win32') {
    const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }).stdout ?? ''
    return /^"([^"]+)"/.exec(out.trim())?.[1] ?? ''
  }
  return (spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' }).stdout ?? '').trim()
}
/** A fake CLI still running: the pid is alive AND is a node/claude process (a reused pid of another program is not ours). Never kills. */
const fakeAlive = (pid) => alive(pid) && /(^|[\\/])(node|claude)(\.exe)?(\s|$)/i.test(image(pid))

// --- seeds: complete rows (delivery, session, completed turn, agent reply with its turn), then the engine invariants ---
const CONV = { laranja: 'c-laranja', md: 'c-md', ctx: 'c-ctx', falha: 'c-falha', parou: 'c-parou', arquivo: 'c-arquivo', longo: 'c-longo' }
const MD = [
  '## Resumo', '', 'Veja a **tabela** e o código:', '', '| Fruta | Preço |', '|:--|--:|', '| laranja | 2,50 |', '| "uva, verde" | 4 |', '',
  '```js', 'console.log("oi")', '```', '', '```mermaid', 'graph TD; A-->B', '```', '',
  '$$', '\\frac{1}{2} + \\sqrt{x}', '$$', '',
  'Um [link perigoso](javascript:alert(1)) e <script>alert(1)</script> como texto.',
].join('\n')
async function seed() {
  const { openDb } = await import(url('engine/db.js'))
  const { checkInvariants } = await import(url('engine/invariants.js'))
  const db = openDb(path.join(HOME, 'engine.db'))
  const run = (sql, ...p) => db.prepare(sql).run(...p)
  const now = Date.now()
  run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('settings', ?)`,
    JSON.stringify({ continueCutTurns: false, idleCloseMs: 1500, handoffBudget: 16000, lang: 'pt-BR', prefs: { enableProviderUpdateChecks: false } }))
  run(`INSERT INTO agents (id, name, provider, model, level, color, created_at) VALUES ('claude', 'Ana', 'claude', 'haiku', 'ask', 1, ?)`, now - 9e6)
  // Two weeks of usage, so the Uso page has cards, a daily chart and breakdowns to show (no conversation needed: rows outlive them).
  for (let d = 0; d < 14; d++)
    for (let k = 0; k < 1 + (d * 7) % 4; k++)
      run(`INSERT INTO usage (agent_id, conversation_id, provider, model, call_kind, input, output, cache_read, cache_write, cost_usd, cost_basis, at)
        VALUES ('claude', NULL, 'claude', ?, 'agent', ?, ?, ?, ?, ?, 'estimated', ?)`, k % 2 ? 'claude-haiku-5-5' : 'claude-sonnet-5-5',
        8000 + d * 900 + k * 500, 1200 + d * 150, 20000 + d * 2500, 3000 + k * 400, 0.04 + d * 0.006 + k * 0.01, now - d * 86_400_000 - k * 3_600_000)
  // Plan windows the footer shows: Claude (5 h urgent + weekly + opus), Codex, and Antigravity.
  fs.writeFileSync(path.join(HOME, 'limits.json'), JSON.stringify([
    ['claude', [
      { mins: 300, usedPercent: 70, resetsAt: PLAN.rate_limits.five_hour.resets_at },
      { mins: 10080, usedPercent: 40, resetsAt: PLAN.rate_limits.seven_day.resets_at },
      { mins: 10080, usedPercent: 55, resetsAt: PLAN.rate_limits.seven_day_opus.resets_at, label: 'Opus' },
    ]],
    ['codex', [
      { mins: 300, usedPercent: 31, resetsAt: now + 90 * 60_000 },
      { mins: 10080, usedPercent: 12, resetsAt: now + 5 * 86_400_000 },
    ]],
    ['antigravity', [
      { mins: 300, usedPercent: 35, resetsAt: now + 130 * 60_000 },
      { mins: 10080, usedPercent: 12, resetsAt: now + 4 * 86_400_000 },
      { mins: 300, usedPercent: 0, resetsAt: null, label: 'Claude + GPT' },
      { mins: 10080, usedPercent: 20, resetsAt: now + 6 * 86_400_000, label: 'Claude + GPT' },
    ]],
  ]))
  fs.writeFileSync(path.join(HOME, 'limits-at.json'), JSON.stringify([['claude', now], ['codex', now], ['antigravity', now]]))
  const conv = (id, title, at, ctx) => {
    const cwd = path.join(HOME, 'work', id)
    fs.mkdirSync(cwd, { recursive: true })
    run(`INSERT INTO conversations (id, agent_id, title, cwd, created_at) VALUES (?, 'claude', ?, ?, ?)`, id, title, cwd, at)
    run(`INSERT INTO sessions (id, conversation_id, agent_id, provider, provider_session_id, started, model, system_prompt, instructions_seen,
      context_tokens, context_window, created_at) VALUES (?, ?, 'claude', 'claude', ?, 1, 'haiku', '', '', ?, ?, ?)`,
      `s-${id}`, id, randomUUID(), ctx?.[0] ?? null, ctx?.[1] ?? null, at)
  }
  let k = 0
  /** One finished exchange: person message, delivery, send, completed (or failed) turn, agent reply, its tools. */
  const exchange = (c, person, reply, at, o = {}) => {
    const i = k++
    const [m, d, t, a] = [`m${i}`, `d${i}`, `t${i}`, `a${i}`]
    const state = o.failed ? 'failed' : o.end ? 'interrupted' : 'completed'
    run(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES (?, ?, 'person', ?, ?)`, m, c, person, at)
    run(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, turn_id, created_at, updated_at)
      VALUES (?, ?, ?, 'claude', ?, 'person', ?, ?, ?, ?, ?)`, d, m, c, `${c}:claude`, d, o.failed ? 'failed' : 'done', t, at, at)
    run(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, model, kind, level, state, end_reason, acted, failure,
      written_at, acked_at, first_output_at, created_at, ended_at) VALUES (?, ?, ?, 'claude', ?, ?, 'claude', 'haiku', 'normal', 'ask', ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      t, d, `${c}:claude`, c, `s-${c}`, state, o.end ?? null, o.failed ? JSON.stringify({ class: 'crashed', message: 'fechou', source: 'exit' }) : null, at, at, at + 500, at, at + 30_000)
    run(`INSERT INTO sends (delivery_id, session_id, turn_id, at) VALUES (?, ?, ?, ?)`, d, `s-${c}`, t, at)
    run(`INSERT INTO messages (id, conversation_id, author, agent_id, turn_id, text, status, created_at) VALUES (?, ?, 'agent', 'claude', ?, ?, ?, ?)`,
      a, c, t, reply, o.failed ? 'failed' : 'done', at + 1000)
    for (const [j, x] of (o.tools ?? []).entries())
      run(`INSERT INTO tool_calls (turn_id, id, name, kind, verb, target, state, text_at, output, exit_code, started_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`, t, `tool-${i}-${j}`, x.name, x.kind, x.verb, x.target, x.state, x.output ?? null, x.exit ?? null, at + 100, at + 2000)
    for (const [j, x] of (o.tools ?? []).entries()) if (x.ask)
      run(`INSERT INTO attention (id, turn_id, conversation_id, kind, provider_request_id, summary, level, state, expires_at, created_at, closed_at, tool_id)
        VALUES (?, ?, ?, 'approval', ?, ?, 'ask', ?, ?, ?, ?, ?)`, `at-${i}-${j}`, t, c, `r-${i}-${j}`, x.target, x.ask, at + 600_000, at + 100, at + 2000, `tool-${i}-${j}`)
  }
  // 120 messages a minute apart, from yesterday; 11 text hits + 1 tool target = 12 "laranja" hits (accents and case vary).
  const day = now - 86_400_000
  conv(CONV.laranja, 'Receitas com laranja', day - 60_000)
  const hits = new Set([1, 3, 5, 8, 12, 40, 50, 53, 55, 57, 58])
  const word = ['laranja', 'Laranja', 'LARANJA', 'laránja']
  for (let i = 0; i < 60; i++)
    exchange(CONV.laranja, `Pergunta ${i + 1}`, hits.has(i) ? `Resposta ${i + 1}: suco de ${word[i % 4]}.` : `Resposta ${i + 1}.`, day + i * 120_000,
      i === 59 ? { tools: [{ name: 'Read', kind: 'read', verb: 'read', target: 'laranja.md', state: 'ok', output: 'ok' }] } : {})
  conv(CONV.md, 'Tabela e código', now - 7e6)
  exchange(CONV.md, 'Mostre uma tabela e um código.', MD, now - 7e6)
  // The agent created a file in its folder (no restore point): the reply ends with its chip, which opens it beside the chat.
  conv(CONV.arquivo, 'Relatório criado', now - 8e6)
  fs.writeFileSync(path.join(HOME, 'work', CONV.arquivo, 'relatorio.md'), '# Relatório\n\nTexto do agente.\n')
  fs.writeFileSync(path.join(HOME, 'work', CONV.arquivo, 'codigo.ts'), 'export const a = 1\nexport const b = 2\nexport const c = 3\n')
  const outsideFile = path.join(HOME, 'fora.txt')
  fs.writeFileSync(outsideFile, 'texto fora do projeto\n')
  const spacedFile = path.join(HOME, 'Project log.md')
  fs.writeFileSync(spacedFile, '# Diário do projeto\n\nRegistro com espaço no nome.\n')
  exchange(CONV.arquivo, 'Escreva o relatório.', 'Pronto: relatorio.md.', now - 8e6, { tools: [
    { name: 'Write', kind: 'file_change', verb: 'create', target: 'relatorio.md', state: 'ok', output: 'ok' }] })
  exchange(CONV.arquivo, 'Mostre os links.', `Veja [código](codigo.ts:2), inline \`codigo.ts:3\`, [fora](${outsideFile.replace(/\\/g, '/')}), [Diário do projeto](<${spacedFile.replace(/\\/g, '/')}>) e http://localhost:4321 .`, now - 7_900_000, { tools: [
    { name: 'Read', kind: 'read', verb: 'read', target: 'codigo.ts', state: 'ok', output: 'ok' }] })
  conv(CONV.ctx, 'Contexto longo', now - 6e6, [170_000, 200_000])
  exchange(CONV.ctx, 'Resuma o projeto.', 'Resumo pronto.', now - 6e6)
  conv(CONV.longo, 'Planejamento do site', now - 9e6, [250_000, 1_000_000])
  exchange(CONV.longo, 'Qual banco vamos usar?', 'Decidimos usar SQLite.', now - 9e6)
  conv(CONV.falha, 'Passo que falhou', now - 5e6)
  exchange(CONV.falha, 'Rode os testes.', 'Os testes falharam.', now - 5e6, { failed: true, tools: [
    { name: 'Bash', kind: 'command', verb: 'command', target: 'npm test', state: 'failed', output: 'Exit code 1\nfalhou', exit: 1 },
    { name: 'Bash', kind: 'command', verb: 'command', target: 'rm x', state: 'denied' }] })
  // Parar with the card open: the request is called off, the command never ran (cut tool, cancelled request).
  conv(CONV.parou, 'Parou no pedido', now - 4e6)
  exchange(CONV.parou, 'Rode o deploy.', 'Parei.', now - 4e6, { end: 'stopped', tools: [
    { name: 'Bash', kind: 'command', verb: 'command', target: './deploy.sh', state: 'cut', ask: 'cancelled' }] })
  // A project whose chats are all a month old (auto-settled): they stay under the project, folded, never "no chats yet".
  const oldFolder = path.resolve(HOME, 'work', 'antigo')
  fs.mkdirSync(oldFolder, { recursive: true })
  run(`INSERT INTO projects (id, name, folder, created_at) VALUES ('p-antigo', 'Projeto antigo', ?, ?)`,
    process.platform === 'win32' ? oldFolder.toLowerCase() : oldFolder, now - 60 * 86_400_000)
  for (const [i, id] of ['c-antigo-1', 'c-antigo-2'].entries()) {
    conv(id, `Conversa antiga ${i + 1}`, now - (40 + i) * 86_400_000)
    exchange(id, 'Oi.', 'Olá.', now - (30 + i) * 86_400_000)
    run(`UPDATE conversations SET project_id = 'p-antigo' WHERE id = ?`, id)
  }
  const bad = checkInvariants(db, { has: () => false })
  db.close()
  if (bad.length) throw new Error(`sementes violam invariantes: ${bad.join('; ')}`)
}

// Before any page script: CSP violations become console errors.
const PRELUDE = `try { location.hash.includes('boas-vindas') || localStorage.setItem('openwizard.onboarded', '1'); location.hash.includes('boas-vindas') || localStorage.setItem('openwizard.whatsNew.seen', '${require('../../package.json').version}'); localStorage.getItem('openwizard.starPrompt.v1') || localStorage.setItem('openwizard.starPrompt.v1', '{"neverShow":true}') } catch {} document.addEventListener('securitypolicyviolation', (e) => console.error('CSP ' + e.violatedDirective + ' bloqueou ' + (e.blockedURI || 'inline')));`
// The browser window (no preload): fake speech synthesis, read via voiceHooks.
const VOICE = `(() => {
  const log = window.__voiceLog = { utts: [], cancels: 0, end() { const u = log.utts.at(-1); u && u.onend && u.onend() } }
  window.__voices = [{ name: 'Voz Natural', lang: 'pt-BR', localService: true, default: true, voiceURI: 'pt' }]
  const synth = { speaking: false, getVoices: () => window.__voices, addEventListener() {}, removeEventListener() {},
    speak(u) { log.utts.push(u) }, cancel() { log.cancels++ } }
  class Utt { constructor(text) { this.text = text; this.lang = ''; this.voice = null; this.rate = 1; this.onend = this.onerror = null } }
  window.__openwizardVoice = { synth: () => synth, Utterance: () => Utt }
})()`

const problems = [] // [step, message]
const steps = []
let current = 'boot'
let allow = null // per step: { net: RegExp, http: RegExp, console: RegExp } deliberate failures
const posts = [] // command bodies the pages sent: { step, type, payload }
const gets = [] // GET paths the pages asked: { step, path }
const answered = [] // when each command POST got its answer: { at }
const perms = [] // permission requests: { win, permission }
let block = null // (url, method) => true cancels the request
let lose = null // same: the request arrives, its answer does not

app.disableHardwareAcceleration()
app.commandLine.appendSwitch('lang', 'pt-BR')
app.setPath('userData', path.join(HOME, 'electron'))
app.on('window-all-closed', () => {})
app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true })
  for (const f of fs.readdirSync(OUT)) if (/^e2-.*\.png$|^engine-e2\.log$|^report-e2\.json$/.test(f)) fs.rmSync(path.join(OUT, f), { force: true })
  const log = fs.createWriteStream(path.join(OUT, 'engine-e2.log'))
  let engine = null
  let devRelay = null // the local relay (same protocol as the hosted one): invites go through it as over the internet
  const finish = async (code) => {
    await stopEngine(engine)
    await devRelay?.close().catch(() => {})
    log.end()
    try {
      fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {}
    app.exit(code)
  }
  const watchdog = setTimeout(() => (console.error(`[ui] FALHA: passou de 15 min no passo ${current}`), void finish(1)), 900_000)
  const { format } = await import(url('shared/i18n/index.js'))
  const T = (key, vars) => format('pt-BR', key, vars)
  const P = (key) => T(key).split('{')[0].trim() // the fixed start of a text with placeholders

  let BASE
  let TOKEN
  let output = ''
  let startApp
  const CP_BUDGET = 60_000 // how long the engine may read a folder before a message goes to the AI (production: 5 s)
  const tokens = []
  try {
    writeShim()
    fs.writeFileSync(GITENV.GIT_CONFIG_GLOBAL, '')
    await seed()
    const sys = process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), process.env.SystemRoot ?? 'C:\\Windows'] : ['/usr/bin', '/bin', '/usr/sbin' /* macOS keeps lsof there */]
    const node = process.env.OO_SMOKE_NODE && path.isAbsolute(process.env.OO_SMOKE_NODE) ? [path.dirname(process.env.OO_SMOKE_NODE)] : []
    const gd = gitDir()
    devRelay = await (await import(url('relay/dev.js'))).startDevRelay()
    // Only the fake claude and the system git are found: PATH and the home the CLI lookup searches both point inside the temp folder.
    startApp = async () => {
      const started = await startOnSavedPort(path.join(root, 'dist', 'engine', 'main.js'), path.join(HOME, 'port'), {
        env: { [`${brand.envPrefix}_HOME`]: HOME, [`${brand.envPrefix}_CHECKPOINT_BUDGET_MS`]: String(CP_BUDGET), [`${brand.envPrefix}_RELAY_URL`]: devRelay.url, [PATHKEY]: [BIN, ...node, ...(gd ? [gd] : []), ...sys].join(path.delimiter), HOME, USERPROFILE: HOME,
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
  const cmd = async (type, payload) => (await api('/api/commands', { method: 'POST', body: JSON.stringify({ id: randomUUID(), type, payload }) })).body
  const state = async () => (await api('/api/state')).body
  const snap = async (id) => (await api(`/api/conversations/${encodeURIComponent(id)}`)).body
  /** A fresh conversation of Ana in its own folder. */
  const newConv = async (title = 'Conversa de teste') => {
    const id = `c-${randomUUID().slice(0, 8)}`
    const r = await cmd('conversation.create', { conversationId: id, agentId: 'claude', title })
    if (r?.receipt?.status !== 'accepted') throw new Error(`conversation.create: ${JSON.stringify(r)}`)
    return id
  }
  /** Every fake CLI started so far has exited (the 1.5 s idle close), so the next send spawns a fresh one. */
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
  // The app's own keep-awake over the system's real blocker: `holds` is what Electron says is held on this computer.
  const asked = []
  const holds = () => asked.filter((a) => powerSaveBlocker.isStarted(a.id)).map((a) => a.kind)
  let refuseAwake = false
  const awake = require(path.join(root, 'desktop', 'awake.cjs')).keepAwake({
    blocker: { stop: (id) => powerSaveBlocker.stop(id), isStarted: (id) => powerSaveBlocker.isStarted(id), start: (kind) => {
      if (refuseAwake) throw new Error('recusado')
      const id = powerSaveBlocker.start(kind)
      asked.push({ id, kind })
      return id
    } },
    file: path.join(HOME, 'awake.json'), tell: (s) => win.webContents.send('desktop:awake', s) })
  ipcMain.handle('desktop:awake-get', () => awake.state())
  ipcMain.on('desktop:awake-set', (_e, mode) => awake.set(mode))
  nativeTheme.themeSource = 'dark'
  const guard = (wc, label) => {
    const ses = wc.session
    wc.on('console-message', (e) => e.level === 'error' && !allow?.console?.test(String(e.message)) && problems.push([current, `${label} console.error: ${String(e.message).slice(0, 400)}`]))
    wc.on('preload-error', (_e, _p, err) => problems.push([current, `preload: ${err.message}`]))
    wc.on('render-process-gone', (_e, d) => problems.push([current, `${label} renderer caiu: ${d.reason}`]))
    wc.setWindowOpenHandler(({ url: u }) => (problems.push([current, `window.open: ${u}`]), { action: 'deny' }))
    const may = (p) => p === 'clipboard-sanitized-write' || (label === 'navegador' && p === 'media')
    ses.setPermissionRequestHandler((_wc, permission, cb) => (perms.push({ win: label, permission, step: current }), cb(may(permission))))
    ses.setPermissionCheckHandler((_wc, permission) => may(permission)) // checks (device lists) are not requests
    ses.webRequest.onBeforeRequest((d, cb) => {
      const own = d.url.startsWith(`${BASE}/`) || d.url.startsWith('http://localhost:4321/') /* the browser step's dev server */ || /^(data|blob|devtools|chrome-extension):/.test(d.url)
      if (!own) problems.push([current, `requisição externa: ${d.url}`])
      const p = own && d.url.startsWith(BASE) ? new URL(d.url).pathname + new URL(d.url).search : ''
      if (d.method === 'POST' && p === '/api/commands')
        try {
          const b = JSON.parse(Buffer.concat((d.uploadData ?? []).map((x) => x.bytes ?? Buffer.alloc(0))).toString())
          posts.push({ step: current, win: label, type: b.type, payload: b.payload })
        } catch {}
      if (d.method === 'GET' && p.startsWith('/api/')) gets.push({ step: current, path: p })
      cb({ cancel: !own || !!block?.(p, d.method) })
    })
    ses.webRequest.onHeadersReceived((d, cb) => cb({ cancel: !!lose?.(d.url.replace(BASE, ''), d.method) })) // done by the engine, the answer lost on the way
    ses.webRequest.onCompleted((d) => (d.method === 'POST' && d.url === `${BASE}/api/commands` && answered.push({ at: Date.now() }), d.statusCode >= 400) && !allow?.http?.test(`${d.statusCode} ${d.url}`) && problems.push([current, `HTTP ${d.statusCode} ${d.method} ${d.url.replace(BASE, '')}`]))
    // ERR_FAILED once the answer had begun: the page gave the request up while its body arrived (see smoke-e3.cjs).
    const began = new Set()
    ses.webRequest.onResponseStarted((d) => began.add(d.id))
    const torn = (d) => (d.error === 'net::ERR_FAILED' && began.has(d.id))
      || (['net::ERR_FAILED', 'net::ERR_NETWORK_IO_SUSPENDED', 'net::ERR_NETWORK_CHANGED'].includes(d.error) && new URL(d.url).pathname === '/api/events')
    ses.webRequest.onErrorOccurred((d) => !['net::ERR_ABORTED', 'net::ERR_CACHE_MISS'].includes(d.error) && !torn(d) && !allow?.net?.test(d.error)
      && problems.push([current, `${label}: ${d.error} ${d.method} ${d.url.replace(BASE, '')}`]))
  }
  const makeWindow = async (o) => {
    const win = new BrowserWindow({ width: W, height: H, useContentSize: true, show: false, paintWhenInitiallyHidden: true,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true, ...o.prefs } })
    guard(win.webContents, o.label)
    await win.loadURL('about:blank')
    win.webContents.debugger.attach('1.3')
    await win.webContents.debugger.sendCommand('Page.enable') // without it the script below never runs
    await win.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: o.prelude })
    // An offscreen window never has focus: without this the page would not mark reads nor use the clipboard.
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    return win
  }
  const win = await makeWindow({ label: 'desktop', prelude: PRELUDE, prefs: { preload: path.join(root, 'desktop', 'preload.cjs') } })

  // --- page helpers, on the current window (`on` switches it) ---
  let wc = win.webContents
  const on = (w) => (wc = w.webContents)
  const js = (code) => wc.executeJavaScript(code)
  const until = async (code, what, ms = 10_000) => {
    if (process.env.CI) ms *= 3 // shared runners are slow; a passing check still returns at once
    let err = '' // a script that throws is not a pass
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
  const visible = (id) => js(`(() => { const e = ${tid(id)}; if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' })()`)
  const click = async (id, nth = 0) => ok(await js(`(() => { const e = ${all(id)}[${nth < 0 ? `${all(id)}.length + (${nth})` : nth}]; e?.click(); return !!e })()`), `não achei [data-testid=${id}]`)
  const clickText = async (txt, scope = 'document') => ok(await js(`(() => { const e = [...${scope}.querySelectorAll('button, a, [role=button], [role=menuitem]')].find((b) => b.innerText.trim() === ${JSON.stringify(txt)}); e?.click(); return !!e })()`), `não achei o botão "${txt}"`)
  const key = (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Enter' && !modifiers.length) wc.sendInputEvent({ type: 'char', keyCode: '\r' })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  const focus = (id) => js(`${tid(id)}?.focus()`)
  const type = async (id, s) => {
    await focus(id)
    await wc.insertText(s)
  }
  const value = (id) => js(`${tid(id)}?.value ?? ''`)
  const go = async (hash, ready = 'shell') => {
    await js(`location.hash = ${JSON.stringify(hash)}`)
    await until(`location.hash === ${JSON.stringify(hash)} && !!${tid(ready)}`, `[data-testid=${ready}] em ${hash}`)
  }
  const openConv = async (id) => {
    await go(`#/c/${id}`, 'composer-input')
    await until(`!!${tid('timeline')} && !document.querySelector('.tl-skeleton, [aria-busy=true].tl') && (${all('msg-person')}.length + ${all('msg-agent')}.length > 0 || document.body.innerText.includes(${JSON.stringify(T('chat.empty'))}))`, `conversa ${id} carregada`)
  }
  const media = (features) => wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features })
  const width = async (w) => {
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: H, deviceScaleFactor: 1, mobile: false })
    await until(`innerWidth === ${w}`, `janela com ${w}px`)
    await sleep(300)
  }
  // Relative luminance of the page background, 0 (black) to 1 (white).
  const lum = () => js(`(() => { const [r, g, b] = getComputedStyle(document.body).backgroundColor.match(/\\d+/g).map(Number); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 })()`)
  let tookOwn = false
  const shot = async (name) => {
    if (name === current) tookOwn = true
    // A toast's countdown bar runs for as long as the toast shows: not something to wait for.
    await until(`document.getAnimations().every((a) => a.playState !== 'running' || a.animationName === 'toast-deplete')`, 'animações terminarem', 3000).catch(() => {})
    await js('document.fonts.ready.then(() => true)')
    wc.invalidate()
    await sleep(250)
    // A capture named "claro" must show the light theme (the step's final shot once came out dark).
    if (name.includes('claro')) ok((await lum()) > 0.75, `captura ${name} não está no tema claro`)
    fs.writeFileSync(path.join(OUT, `e2-${name}.png`), (await wc.capturePage(undefined, { stayHidden: true })).toPNG())
  }
  const sent = (type, step = current) => posts.filter((p) => p.type === type && p.step === step)
  const step = async (title, fn) => {
    if (title === SECOND_HALF) half = 2
    if (ONLY ? !ONLY.includes(title) : PART && half !== PART) return
    current = title
    tookOwn = false
    if (nativeTheme.themeSource !== 'dark') {
      nativeTheme.themeSource = 'dark'
      await sleep(400)
    }
    allow = null
    block = lose = null
    const t0 = Date.now()
    let error = null
    try {
      await fn()
      if (!tookOwn) await shot(title)
    } catch (err) {
      error = err?.message ?? String(err)
      problems.push([title, error])
      await shot(`${title}-falha`).catch(() => {})
    }
    block = null
    steps.push({ title, ok: !error, ms: Date.now() - t0, error })
    console.log(`[ui] ${error ? 'FAIL' : 'ok  '} ${title} (${Date.now() - t0} ms)${error ? ` — ${error}` : ''}`)
  }
  /** Sends text from the composer of the open conversation (Enter), once Enviar is live; checks the box emptied. */
  const sendText = async (s) => {
    await type('composer-input', s)
    // Enter into a blocked composer is a silent no-op (the E3 walkthrough once lost a line that way).
    await until(`!!${tid('composer-input')}?.value.includes(${JSON.stringify(s)}) && ${tid('send')}?.getAttribute('aria-disabled') !== 'true'`, `"${s}" pronto para enviar`)
    key('Enter')
    await until(`(${tid('composer-input')}?.value ?? '') === ''`, `Enter levou "${s}"`, 5000)
  }
  const lastAgent = () => js(`${all('msg-agent')}.at(-1)?.innerText ?? ''`)
  const turnDone = async (id) => {
    for (const end = Date.now() + 15_000; Date.now() < end; await sleep(200)) {
      const s = await snap(id)
      if (s && !s.turn && s.messages.some((m) => m.author === 'agent' && m.status !== 'streaming')) return s
    }
    throw new Error(`o turno de ${id} não terminou`)
  }

  /** After the turn: open its fold (badges and blocks live under it) and wait for `want`. */
  const unfold = async (c, want, what) => {
    await turnDone(c)
    // The engine can be done before the page hears it (slow CI): the page folds the turn when it does, closing a row opened earlier.
    await until(`!${tid('working-pill')}`, 'o turno terminou na tela')
    await until(`!${tid('fold')} || ${tid('fold')}.getAttribute('aria-expanded') === 'true' || (${tid('fold')}.click(), false)`, 'abrir a dobra')
    await until(`document.body.innerText.includes(${JSON.stringify(want)})`, what, 10_000)
  }
  /** Moves the mouse over an element (actions show on hover). */
  const hover = async (id, nth = -1) => {
    const r = await js(`(() => { const l = ${all(id)}; const e = l[${nth} < 0 ? l.length + (${nth}) : ${nth}]; if (!e) return null
      e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } })()`)
    ok(r, `não achei [data-testid=${id}]`)
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y })
    await sleep(150)
  }
  /** A real mouse click (user activation: the clipboard needs it). */
  const press = async (id, nth = 0) => {
    const at = () => js(`(() => { const l = ${all(id)}; const e = l[${nth} < 0 ? l.length + (${nth}) : ${nth}]; if (!e) return null
      e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } })()`)
    // The page may still be growing: a click where the button just was lands on its neighbour.
    let r = await at()
    for (let i = 0, was = null; r && i < 30 && !(was && was.x === r.x && was.y === r.y); i++) (was = r), await sleep(100), (r = await at())
    ok(r, `não achei [data-testid=${id}]`)
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: r.x, y: r.y, button: 'left', clickCount: 1 })
    await sleep(100)
  }
  const fileChips = `${all('chip')}.filter((e) => !e.parentElement.closest('[data-testid=chip]') && /\\d+(,\\d+)?\\s(B|KB|MB)/.test(e.innerText))`
  const panelOpen = async (tab) => {
    if (!(await js(`!!document.querySelector('.panel-col')`))) await click('panel-toggle')
    await until(`!!document.querySelector('.panel-col')`, 'painel aberto')
    if (!(await js(`!!${tid(`panel-tab-${tab}`)}`))) {
      if (await js(`!!${tid(`panel-choose-${tab}`)}`)) await click(`panel-choose-${tab}`)
      else {
        await click('panel-add')
        await until(`!!${tid(`panel-add-${tab}`)}`, `opção ${tab} no "+"`)
        await click(`panel-add-${tab}`)
      }
    }
    await until(`!!${tid(`panel-tab-${tab}`)}`, `aba ${tab} do painel`)
    await click(`panel-tab-${tab}`)
  }

  try {
    // settle() is only as good as fakeAlive: a live node must read as one (on Linux it once never did, so settle never waited).
    const probe = spawn(process.env.OO_SMOKE_NODE || 'node', ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true })
    await new Promise((r, j) => probe.once('spawn', r).once('error', j))
    try { ok(fakeAlive(probe.pid), `um node vivo não parece vivo: ${JSON.stringify(image(probe.pid))}`) } finally { probe.kill() }
    await win.loadURL(`${BASE}/#/novo`)
    await until(`!!${tid('shell')}`, '[data-testid=shell]')
    await width(W)
    let drafted = null // the conversation the first send from #/novo created
    let streamed = null // a conversation with one exchange made by the app

    await step('rascunho-novo', async () => {
      await go('#/novo', 'composer-input')
      ok(await visible('composer-input'), 'caixa de mensagem invisível no rascunho')
      const body = await js('document.body.innerText')
      ok(body.includes(T('chat.heroNone')), `sem "${T('chat.heroNone')}"`)
      // Centered composer: its middle is within 40 px of the conversation's middle.
      const mid = await js(`(() => { const a = ${tid('composer-input')}.getBoundingClientRect(), b = ${tid('conversation')}.getBoundingClientRect(); return Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2) })()`)
      ok(mid < 40, `caixa fora do centro (${mid}px)`)
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('rascunho-novo-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
    })

    await step('abrir-pasta', async () => {
      fs.mkdirSync(path.join(HOME, 'loja-online'))
      const folder = fs.realpathSync.native(path.join(HOME, 'loja-online')) // the temp folder may come as a Windows short name; the app stores the full one
      let picked = null
      const projects = (await state()).projects.length
      let windows = 0
      ipcMain.handle('desktop:pick-folder', async () => (windows++, await sleep(200), picked))
      await go('#/novo', 'composer-input')
      await type('composer-input', 'Responda só: ok')
      await js(`(${tid('open-folder')}.click(), ${tid('open-folder')}.click())`) // a double click; the person closed the folder window
      await sleep(500)
      ok(windows === 1, `${windows} janelas de pasta`)
      ok((await state()).projects.length === projects && (await value('composer-input')) === 'Responda só: ok', 'fechar a janela mudou algo')
      picked = HOME
      await click('open-folder')
      await until(`${tid('folder-error')}?.innerText === ${JSON.stringify(T('error.folder_home'))}`, 'pasta pessoal recusada')
      await js(`${tid('folder-dialog')}.close()`)
      picked = folder
      // A file still on its way when the project changes goes along, and holds the send button until it arrives.
      await js(`(() => { const send = XMLHttpRequest.prototype.send; XMLHttpRequest.prototype.send = function (b) { XMLHttpRequest.prototype.send = send; window.__go = () => send.call(this, b) }
        const i = document.querySelector('.composer input[type=file]'); const dt = new DataTransfer(); dt.items.add(new File(['x'], 'nota.txt', { type: 'text/plain' })); i.files = dt.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await until(`document.querySelector('.composer').innerText.includes('nota') && !!window.__go`, 'envio do arquivo começou')
      await click('side-plus')
      await until(`!!${tid('side-plus-folder')}`, 'menu + da barra lateral')
      await shot('abrir-pasta-menu')
      await click('side-plus-folder')
      await until(`${tid('open-folder')}?.innerText.trim() === 'loja-online'`, 'a pasta virou o projeto')
      ok((await value('composer-input')) === 'Responda só: ok', `texto perdido: ${await value('composer-input')}`)
      ok(await js(`${tid('send')}.getAttribute('aria-disabled') === 'true' && document.querySelector('.composer').innerText.includes('nota')`), 'o arquivo a caminho ficou para trás')
      await js('window.__go()')
      await until(`${tid('send')}.getAttribute('aria-disabled') !== 'true' && document.querySelector('.composer').innerText.includes('nota')`, 'o arquivo chegou ao rascunho do projeto')
      await sleep(300)
      await shot('abrir-pasta')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('abrir-pasta-claro')
      nativeTheme.themeSource = 'dark'
      scenario('claude-turn')
      await js(`${tid('composer-input')}.focus()`)
      key('Enter')
      await until(`/^#\\/c\\//.test(location.hash)`, 'o envio abriu a conversa')
      await until(`${all('msg-agent')}.some((e) => /ok/.test(e.innerText))`, 'resposta "ok"')
      ok((await state()).conversations.some((c) => path.resolve(c.cwd) === folder), 'a conversa não ficou na pasta escolhida')
      await go('#/novo', 'composer-input')
      ok(await has('home-activity'), 'atividade depois do primeiro chat')
      await click('draft-no-project')
      await until(`${tid('open-folder')}?.innerText.trim() === ${JSON.stringify(T('proj.openFolder'))}`, 'sem projeto de novo')
      ok(!(await value('composer-input')), 'o texto enviado voltou')
      ipcMain.removeHandler('desktop:pick-folder')
    })

    await step('sem-projeto-vira-projeto', async () => {
      await go('#/novo', 'composer-input')
      const body = await js('document.body.innerText')
      ok(body.includes(T('chat.heroNone')) && body.includes(T('side.noProject')), 'rascunho sem projeto não diz "O que vamos fazer?" / "Sem projeto"')
      const before = new Set((await state()).conversations.map((c) => c.id))
      scenario('claude-turn')
      await sendText('Responda só: ok')
      await until(`/^#\\/c\\//.test(location.hash)`, 'a rota foi para a conversa nova')
      let st // the route switches before the conversation is created: wait for it
      for (const end = Date.now() + 5000; Date.now() < end && !drafted; await sleep(100)) {
        st = await state()
        drafted = st.conversations.find((c) => !before.has(c.id))?.id
      }
      ok(st.agents.some((a) => a.id === 'claude'), 'agente claude não existe')
      ok(drafted, 'o primeiro envio não criou a conversa')
      await until(`${all('msg-agent')}.some((e) => /ok/.test(e.innerText))`, 'resposta "ok"')
      const conv = (await snap(drafted)).conversation
      fs.writeFileSync(path.join(conv.cwd, 'plantado.txt'), 'fica aqui')
      await click('conv-menu')
      await click('make-project')
      await until(`[...document.querySelectorAll('button')].some((b) => b.innerText.trim() === ${JSON.stringify(T('proj.create'))})`, 'popover "Criar projeto"')
      await shot('virar-projeto-popover')
      await clickText(T('proj.create'))
      let p
      for (const end = Date.now() + 5000; Date.now() < end && !p; await sleep(200)) {
        const s = await state()
        const c = s.conversations.find((x) => x.id === drafted)
        p = c?.projectId && s.projects.find((x) => x.id === c.projectId)
      }
      ok(p, 'a conversa não virou projeto')
      const norm = (f) => path.resolve(f).toLowerCase()
      ok(norm(p.folder) === norm(conv.cwd), `pasta do projeto ${p.folder} != ${conv.cwd}`)
      ok(fs.readFileSync(path.join(conv.cwd, 'plantado.txt'), 'utf8') === 'fica aqui', 'o arquivo plantado mudou')
      ok((await snap(drafted)).conversation.cwd === conv.cwd, 'a pasta da conversa mudou')
    })

    await step('projeto-so-com-encerradas', async () => {
      await go('#/novo', 'composer-input')
      // The project with only month-old chats lists them under itself, in production's folded "N em espera" pill (never "Nenhuma conversa ainda").
      const group = `${all('project-group')}.find((g) => g.innerText.includes('Projeto antigo'))`
      await until(`!!${group}?.querySelector('[data-testid=project-settled-toggle]')`, 'pílula "em espera" dentro do projeto antigo')
      const head = await js(`(() => { const g = ${group}; return { empty: !!g.querySelector('.group-empty'), rows: g.querySelectorAll('[data-testid=conv-row]').length,
        label: g.querySelector('[data-testid=project-settled-toggle]').innerText, global: ${all('side-settled')}.some((s) => s.innerText.includes('Conversa antiga')) } })()`)
      ok(!head.empty, 'o projeto antigo aparece como vazio')
      ok(head.rows === 0, `as encerradas deviam começar dobradas (${head.rows} linhas)`)
      ok(head.label.includes(T('side.standby', { n: 2 })), `rótulo "${head.label}" sem "${T('side.standby', { n: 2 })}"`)
      ok(!head.global, 'as conversas antigas foram para a seção global de encerradas')
      await js(`${group}.querySelector('[data-testid=project-settled-toggle]').click()`)
      await until(`${group}.querySelectorAll('[data-testid=conv-row]').length === 2 && ${group}.innerText.includes('Conversa antiga 1')`, 'as duas conversas antigas abertas no lugar')
      await shot('projeto-so-com-encerradas-aberto')
      await js(`${group}.querySelector('[data-testid=project-settled-toggle]').click()`) // folded again: later steps pick the first visible row
      await until(`${group}.querySelectorAll('[data-testid=conv-row]').length === 0`, 'dobrada de novo')
    })

    await step('subagentes-nao-viram-linhas', async () => {
      // Like production: a project with one chat and several subagent workers lists exactly one row (workers nest under
      // their parent, an orphan worker stays hidden) and counts one chat when folded.
      const parent = await newConv('Chat com subagentes')
      const projectId = randomUUID()
      await cmd('project.create', { projectId, name: 'Projeto com subagentes', conversationId: parent })
      const workerIds = []
      for (const [i, of] of [parent, parent, parent, 'c-pai-sumido'].entries()) {
        const id = `w-${randomUUID().slice(0, 8)}`
        workerIds.push(id)
        const r = await cmd('conversation.create', { conversationId: id, agentId: 'claude', projectId, title: `Subagente ${i + 1}`,
          channel: JSON.stringify({ worker_of: of, task: `Subagente ${i + 1}` }) })
        ok(r?.receipt?.status === 'accepted', `subagente ${i + 1} não foi criado: ${JSON.stringify(r)}`)
      }
      await go('#/novo', 'composer-input')
      const group = `${all('project-group')}.find((g) => g.innerText.includes('Projeto com subagentes'))`
      const top = `[...${group}.querySelectorAll('[data-testid=conv-row]')].filter((r) => !r.closest('.worker-children'))`
      await until(`!!${group} && ${top}.length === 1 && ${group}.querySelectorAll('.worker-children [data-testid=conv-row]').length === 3`, 'uma linha só, com os três subagentes aninhados nela')
      ok(!(await js(`${group}.innerText.includes('Subagente 4')`)), 'o subagente órfão virou uma linha solta')
      await shot('subagentes-aninhados')
      await js(`${group}.querySelector('.group-btn').click()`)
      await until(`${group}.querySelector('.group-count')?.innerText.trim() === '1'`, 'o projeto dobrado conta um chat, não os subagentes')
      // Like production: the parent shows a card per subagent; the card opens it as a normal chat with a way back.
      await openConv(parent)
      await until(`${all('subagent-card')}.length === 3 && ${all('subagent-card')}.every((c) => /Subagente [123]/.test(c.innerText))`, 'o chat principal mostra um cartão por subagente')
      ok(!(await js(`${all('subagent-card')}.some((c) => c.innerText.includes('Subagente 4'))`)), 'o subagente órfão apareceu como cartão de outro chat')
      ok(!(await js(`!!${tid('subagent-back')}`)), 'o chat principal mostra o link de volta')
      await shot('subagente-cartao')
      const opened = await js(`${all('subagent-card')}[0].dataset.convId`)
      ok(workerIds.slice(0, 3).includes(opened), `cartão aponta para ${opened}, não para um subagente do chat`)
      await click('subagent-card')
      await until(`decodeURIComponent(location.hash.slice(4)) === ${JSON.stringify(opened)} && !!${tid('composer-input')} && !!${tid('timeline')} && !!${tid('subagent-back')}`, 'o cartão abre o subagente como chat normal, com o link de volta')
      ok((await js(`${tid('subagent-back')}.innerText`)).includes(T('subag.back')), 'link de volta sem o texto')
      await shot('subagente-aberto')
      await click('subagent-back')
      await until(`decodeURIComponent(location.hash.slice(4)) === ${JSON.stringify(parent)} && ${all('subagent-card')}.length === 3`, 'o link de volta retorna à conversa principal')
    })

    await step('pedido-da-tarefa-no-chat-principal', async () => {
      // A task of the chat, and a task of that task, ask for something: both are answered in the main chat, which says who asks.
      const main = await newConv('Chat que distribui')
      const task = async (of, name) => {
        const id = `w-${randomUUID().slice(0, 8)}`
        await cmd('conversation.create', { conversationId: id, agentId: 'claude', channel: JSON.stringify({ worker_of: of, task: name }) })
        return id
      }
      const first = await task(main, 'Criar a pasta')
      const second = await task(first, 'Escolher a cor')
      await openConv(main)
      ok(!(await has('task-asks')), 'pedido de tarefa sem nenhuma tarefa pedindo')
      scenario('claude-approval-allow')
      await cmd('message.send', { conversationId: first, messageId: randomUUID(), text: 'crie a pasta' })
      await until(`!!${tid('task-ask')} && !!${tid('approve')}`, 'o cartão da tarefa no chat principal', 15_000)
      ok((await text('task-ask')).includes('Criar a pasta'), `o cartão não diz qual tarefa pede: ${await text('task-ask')}`)
      ok((await text('approve-chat')).includes('nesta tarefa'), `a permissão é da tarefa, não deste chat: ${await text('approve-chat')}`)
      scenario('claude-ask-question')
      await cmd('message.send', { conversationId: second, messageId: randomUUID(), text: 'pergunte a cor' })
      await until(`${all('task-ask')}.length === 2 && ${all('question-option')}.length >= 2`, 'a pergunta da tarefa da tarefa', 15_000)
      await sleep(300)
      await shot('pedido-da-tarefa')
      // Letters go to no card while the focus is in none of them; the chat's own box stays free.
      await js(`document.activeElement?.blur()`)
      key('a')
      await sleep(300)
      ok(!sent('attention.answer').length && (await has('approve')), 'a letra solta respondeu a tarefa')
      const loaded = new Promise((r) => wc.once('did-finish-load', r))
      wc.reload()
      await loaded
      await until(`${all('task-ask')}.length === 2`, 'os pedidos continuam depois de recarregar', 15_000)
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(300)
      await shot('pedido-da-tarefa-claro')
      await js(`delete document.documentElement.dataset.theme`)
      await js(`${all('task-ask')}[1].scrollIntoView({ block: 'end' })`)
      await sleep(200)
      await shot('pergunta-da-tarefa')
      scenario('claude-turn') // the tasks' results wake the chats that handed them out
      await click('question-option', 1)
      await until(`${all('task-ask')}.length === 1 && !${tid('question')}`, 'a pergunta foi respondida no chat principal', 15_000)
      ok(Object.values((await snap(second)).attention).every((x) => x.state === 'answered'), 'a resposta não chegou à tarefa')
      // Answered elsewhere: it leaves this chat too.
      const [q] = Object.values((await snap(first)).attention).filter((x) => x.state === 'pending')
      await cmd('attention.answer', { attentionId: q.id, decision: 'allow' })
      await until(`!${tid('task-asks')}`, 'respondido em outro lugar, some daqui', 15_000)
      await settle()
    })

    await step('enviar-e-transmitir', async () => {
      streamed = await newConv('Transmissão')
      await openConv(streamed)
      scenario('claude-two-turns 1') // recorded timing: the text grows
      const seen = []
      await js(`window.__bubbleAt = 0; new MutationObserver((_, o) => { if (${all('msg-person')}.some((e) => e.innerText.includes('Responda só: um'))) window.__bubbleAt = Date.now(), o.disconnect() }).observe(document.body, { childList: true, subtree: true, characterData: true })`)
      const t0 = Date.now()
      await sendText('Responda só: um')
      await until(`window.__bubbleAt`, 'a bolha apareceu')
      let receipt
      for (let i = 0; i < 50 && !receipt; i++, await sleep(100)) receipt = answered.find((x) => x.at >= t0)?.at
      const bubbleAt = await js('window.__bubbleAt')
      ok(receipt && bubbleAt <= receipt, `a bolha (${bubbleAt - t0} ms) veio depois do recibo (${receipt - t0} ms)`)
      for (const end = Date.now() + 12_000; Date.now() < end; await sleep(50)) {
        const t = await lastAgent()
        if (t && t !== seen.at(-1)) seen.push(t)
        if (/um/.test(t) && !(await snap(streamed)).turn) break
      }
      ok(seen.length >= 1 && /um/.test(seen.at(-1)), `a resposta não chegou: ${JSON.stringify(seen)}`)
      ok(await js(`!!document.querySelector('[aria-live=polite], [role=status]')`), 'sem região aria-live')
      ok(await visible('day-sep'), 'sem separador de dia')
      ok(!(await js(`!!${tid('unread-line')}`)), 'linha NOVAS acima de uma resposta vista ao vivo')
      ok(await js(`${all('msg-actions')}.length > 0`), 'sem ações da mensagem')
      await js(`${all('msg-agent')}.at(-1).dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`)
      await settle()
    })

    await step('trocar-de-chat-nao-perde-rascunho', async () => {
      const a = streamed
      const b = CONV.md
      await openConv(a)
      await type('composer-input', 'rascunho que fica')
      await openConv(b)
      await openConv(a)
      ok((await value('composer-input')) === 'rascunho que fica', `rascunho perdido na troca: "${await value('composer-input')}"`)
      const loaded = new Promise((r) => wc.once('did-finish-load', r))
      wc.reload()
      await loaded
      await until(`!!${tid('composer-input')}`, 'caixa depois de recarregar')
      ok((await value('composer-input')) === 'rascunho que fica', 'rascunho perdido ao recarregar')
      await openConv(b)
      await until(`${all('conv-row')}.some((r) => r.querySelector('[data-testid=row-draft-chip]')?.getAttribute('aria-label') === ${JSON.stringify(T('side.draftChip'))} && r.title.includes('rascunho que fica'))`, 'lateral com chip "Rascunho" e texto no tooltip')
      await openConv(a)
      await js(`(() => { const e = ${tid('composer-input')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    })

    await step('lateral-busca-status-arquivar', async () => {
      const c = await newConv('Zeta aprovação')
      scenario('claude-approval-allow')
      await openConv(c)
      await sendText('Use a ferramenta Bash agora para executar: mkdir teste-oi')
      await until(`!!${tid('approval')}`, 'cartão de aprovação', 15_000)
      const row = `${all('conv-row')}.find((r) => r.dataset.convId === ${JSON.stringify(c)})`
      await until(`${row}?.querySelector('[data-testid=row-pill]')?.dataset.pill === 'approval'`, 'pílula "Esperando você" na linha')
      const search = (q) => js(`(() => { const e = ${tid('side-search')}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, ${JSON.stringify(q)}); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await search('zeta APROVACAO')
      await until(`${all('conv-row')}.length === 1 && !!${row}`, 'a busca deixa só a conversa pelo título')
      await js(`${row}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }))`)
      await until(`!!${tid('conv-menu-archive')}`, 'menu da conversa')
      ok(await js(`${tid('conv-menu-archive')}.disabled && ${tid('conv-menu-archive')}.title === ${JSON.stringify(T('side.archiveBusy'))}`), 'arquivar não está desabilitado com dica enquanto roda')
      await shot('lateral-busca-status-arquivar')
      key('Escape')
      await js(`document.documentElement.style.setProperty('--side-w', '200px')`)
      await sleep(200)
      ok(await js(`${row}.querySelector('.row-name').getBoundingClientRect().width >= 60`), 'o título encolheu demais na lateral estreita')
      await js(`(() => { const x = document.createElement('span'); x.id = 'fake-chip'; x.className = 'row-prs'; x.style.cssText = 'width:30px;height:10px'; ${row}.querySelector('.row-meta').prepend(x) })()`)
      await sleep(100)
      ok(await js(`(() => { const r = ${row}, n = r.querySelector('.row-name').getBoundingClientRect(); return [...r.querySelector('.row-meta').children].every((e) => { const b = e.getBoundingClientRect(), o = r.getBoundingClientRect(); return b.width === 0 || (b.left >= n.right - 0.5 && b.right <= o.right + 0.5) }) })()`), 'um item da direita ficou por cima do título na lateral estreita')
      ok(await js(`(() => { let e = ${row}; while (e && e !== document.body) { if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== 'visible') return false; e = e.parentElement } return true })()`), 'a lateral rola na horizontal na largura estreita')
      await shot('lateral-estreita-chips')
      await js(`document.getElementById('fake-chip')?.remove()`)
      await shot('lateral-estreita-pilula')
      await js(`document.documentElement.style.removeProperty('--side-w')`)
      await search('')
      await until(`${all('conv-row')}.length > 1`, 'busca limpa volta a lista')
      const projectId = (await state()).conversations.find((x) => x.id === c).projectId
      await click('new-chat')
      await until(`location.hash === '#/novo'`, 'nova conversa aberta')
      ok((await js(`localStorage.getItem('openwizard.scope')`)) === (projectId ?? 'none'), 'nova conversa não ficou no projeto da conversa aberta')
      await openConv(c)
      await click('deny')
      await until(`!!${tid('deny-note')}`, 'campo do motivo')
      await click('deny')
      await settle()
    })

    await step('ime-nao-envia', async () => {
      await openConv(streamed)
      await type('composer-input', 'compondo')
      const n = posts.length
      await js(`(() => { const e = ${tid('composer-input')}
        e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
        const k = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }); Object.defineProperty(k, 'keyCode', { get: () => 229 }); e.dispatchEvent(k) })()`)
      await sleep(600)
      ok(!posts.slice(n).some((p) => p.type === 'message.send'), 'Enter durante composição enviou')
      ok((await value('composer-input')).includes('compondo'), 'o texto sumiu')
      await js(`(() => { const e = ${tid('composer-input')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    })

    await step('falha-e-tentar-de-novo', async () => {
      allow = { net: /ERR_BLOCKED_BY_CLIENT|ERR_FAILED/, console: /net::ERR_|Failed to (load resource|fetch)/ }
      // An archived chat has no message box: only the way back, which brings the box in.
      const arch = await newConv('Arquivada')
      await openConv(arch)
      await cmd('conversation.archive', { conversationId: arch, archived: true })
      await until(`!!${tid('archived-footer')} && !${tid('composer-input')}`, 'chat arquivado sem caixa de mensagem')
      await click('archived-restore')
      await until(`!!${tid('composer-input')} && !${tid('archived-footer')}`, 'caixa de volta depois de restaurar')
      // Network cut: no answer at all -> "Não confirmada." -> retry with the same ids -> one message.
      const conv = await newConv('Rede cortada')
      await openConv(conv)
      scenario('claude-turn')
      block = (p, m) => m === 'POST' && p === '/api/commands'
      await sendText('sem rede')
      await until(`${all('send-state')}.some((e) => e.innerText.includes(${JSON.stringify(T('tl.unconfirmed'))}))`, '"Não confirmada."')
      const loaded = new Promise((r) => wc.once('did-finish-load', r))
      wc.reload()
      await loaded
      await until(`${all('send-state')}.some((e) => e.innerText.includes(${JSON.stringify(T('tl.unconfirmed'))}))`, 'item não confirmado depois de recarregar')
      block = null
      const tries = sent('message.send').length
      await click('retry')
      await until(`${all('msg-agent')}.some((e) => /ok/.test(e.innerText))`, 'resposta depois de tentar de novo')
      const sends = sent('message.send').filter((p) => p.payload.conversationId === conv)
      ok(sends.length >= 2 && new Set(sends.map((p) => p.payload.messageId)).size === 1, `tentar de novo trocou o messageId: ${JSON.stringify(sends.map((p) => p.payload.messageId))}`)
      ok(tries < sent('message.send').length, 'tentar de novo não enviou')
      const msgs = (await snap(conv)).messages.filter((m) => m.author === 'person')
      ok(msgs.length === 1, `${msgs.length} mensagens da pessoa depois de tentar de novo`)
      await settle()
    })

    await step('primeira-mensagem-nao-enviada', async () => {
      // The first message of a new chat never reached the engine and the app was closed: it opens on it, in the new-chat box.
      allow = { net: /ERR_BLOCKED_BY_CLIENT|ERR_FAILED/, console: /net::ERR_|Failed to (load resource|fetch)/ }
      await go('#/novo', 'composer-input')
      block = (p, m) => m === 'POST' && p === '/api/commands'
      await sendText('não saiu daqui')
      await until(`${all('send-state')}.length > 0`, 'mensagem não enviada')
      block = null
      await wc.loadURL('about:blank')
      await wc.loadURL(`${BASE}/`)
      await until(`location.hash === '#/novo' && ${tid('composer-input')}?.value === 'não saiu daqui'`, 'mensagem de volta na caixa')
      await js(`${tid('composer-input')}.select()`)
      wc.delete()
      await until(`${tid('composer-input')}.value === ''`, 'caixa limpa')
    })

    let readConv = null
    await step('linha-de-ferramenta', async () => {
      readConv = await newConv('Ler o README')
      await openConv(readConv)
      scenario('claude-read-tool 1')
      const seen = new Set()
      await sendText('Leia o README.md e diga a primeira palavra.')
      for (const end = Date.now() + 15_000; Date.now() < end; await sleep(50)) {
        const t = await js(`${all('tool-row')}.map((e) => e.innerText).join(' | ')`)
        if (t.includes(T('tool.running.read'))) seen.add('lendo')
        if (t.includes(T('tool.done.read'))) seen.add('leu')
        if (await js(`!!${tid('fold')}`)) break
      }
      ok(seen.has('lendo'), `nunca mostrou "${T('tool.running.read')}"`)
      const fold = await until(`${tid('fold')}?.innerText`, 'dobra do turno')
      ok(fold.includes(P('tl.worked')) && fold.includes(T('tl.act.read', { n: 1 })), `dobra: "${fold}"`)
      await settle()
      // The folder is under the temp HOME, not a Git repo: the restore point runs in the private bare repo, on every OS.
      let cp
      for (const end = Date.now() + 10_000; Date.now() < end && cp?.state !== 'ok'; await sleep(200)) cp = (await snap(readConv)).turns.at(-1)?.cp
      ok(cp?.state === 'ok', `ponto de restauração: ${JSON.stringify(cp)}`)
    })

    await step('detalhe-so-ao-abrir', async () => {
      await openConv(readConv)
      const loaded = new Promise((r) => wc.once('did-finish-load', r))
      wc.reload() // a fresh page: the fold's steps are not in memory
      await loaded
      await until(`!!${tid('fold')}`, 'dobra depois de recarregar')
      const turnGets = () => gets.filter((g) => /^\/api\/turns\/[^/?]+$/.test(g.path) && g.step === current)
      ok(turnGets().length === 0, `pediu /api/turns antes de abrir: ${JSON.stringify(turnGets())}`)
      await click('fold')
      await until(`${all('tool-row')}.some((e) => /README\\.md/.test(e.innerText) && e.innerText.includes(${JSON.stringify(T('tool.done.read'))}))`, 'linha "Leu README.md" depois de abrir')
      await sleep(300)
      await shot('dobra-passos')
      ok(turnGets().length === 1, `${turnGets().length} pedidos de /api/turns depois de abrir (esperado 1)`)
      await click('tool-row', -1)
      await until(`!!${tid('tool-detail')} && !!${tid('tool-args')} && !!${tid('tool-result')}`, 'cartão de ferramenta aberto com argumentos e resultado')
      await shot('tool-call-card')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('tool-call-card-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
    })

    await step('aprovacao-aprovar', async () => {
      const c = await newConv('Rodar echo')
      await openConv(c)
      scenario('claude-bash-echo')
      // Enter leaves the focus in the emptied composer, where the next message may already be on its way.
      await sendText('Use a ferramenta Bash agora para executar: echo oi')
      await until(`!!${tid('approval')}`, 'cartão de aprovação', 15_000)
      const card = await text('approval')
      ok(card.includes(T('card.command', { agent: 'Ana' })), `título do cartão: ${card}`)
      ok(card.includes(T('card.fCommand')) && card.includes('echo oi'), 'cartão sem "Comando" echo oi')
      ok(card.includes(T('card.you')), 'cartão sem "O trabalho espera a sua resposta"')
      // The card never takes the box: the first letter of the next message is text, not an approval.
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' })
      wc.sendInputEvent({ type: 'char', keyCode: 'a' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' })
      await sleep(300)
      ok(await js(`document.activeElement === ${tid('composer-input')}`), 'o cartão tirou o foco da caixa')
      ok((await value('composer-input')) === 'a', `a letra não ficou na caixa: ${JSON.stringify(await value('composer-input'))}`)
      ok(!sent('attention.answer').length && await has('approval'), 'a letra digitada aprovou o pedido')
      ok(await js(`${tid('approval')}.querySelector('[role=status]')?.textContent.includes(${JSON.stringify(T('card.command', { agent: 'Ana' }))})`), 'o leitor de tela não ouve o pedido')
      key('Backspace')
      ok(await js(`${all('tool-row')}.some((e) => e.innerText.includes(${JSON.stringify(T('tool.waiting'))}))`), 'a linha da ferramenta não diz "Esperando aprovação" enquanto o cartão espera')
      await shot('aprovacao-cartao')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('aprovacao-cartao-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
      // A key still held from an earlier card (only repeats arrive) answers nothing; a new press does.
      const repeat = (keyCode) => wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: ['isAutoRepeat'] })
      await js('document.activeElement.blur()')
      repeat('a'), repeat('c')
      await js(`${tid('approval')}.focus()`)
      repeat('Enter')
      await sleep(300)
      ok(!sent('attention.answer').length, 'a repetição de uma tecla segurada respondeu ao pedido')
      await js('document.activeElement.blur()')
      key('a')
      await until(`!${tid('approval')}`, 'o cartão fechou', 15_000)
      ok(sent('attention.answer').some((p) => p.payload.decision === 'allow'), 'A não aprovou')
      await unfold(c, P('tool.approved'), '"Aprovado por você"')
      if (await js(`${tid('tool-row')}.getAttribute('aria-expanded') !== 'true'`)) await click('tool-row', -1)
      await until(`/\\$ echo oi[\\s\\S]*\\noi\\b/.test(${all('msg-agent')}.at(-1).innerText)`, 'bloco do terminal "$ echo oi" com a saída "oi"')
      await until(`!!${tid('turn-time-split')} && ${tid('turn-time-split')}.querySelectorAll('.tl-split-seg').length >= 1`, 'faixa de divisão do tempo no turno concluído')
      await shot('time-split')
      await shot('ferramenta-terminal')
      await settle()
    })

    let deniedConv = null
    await step('aprovacao-recusar-com-motivo', async () => {
      deniedConv = await newConv('Recusar mkdir')
      await openConv(deniedConv)
      scenario('claude-approval-deny')
      await sendText('Use a ferramenta Bash agora para executar: mkdir teste-oi')
      await until(`!!${tid('deny')}`, 'botão Recusar', 15_000)
      await click('deny')
      await until(`!!${tid('deny-note')}`, 'campo do motivo')
      await type('deny-note', 'não precisa')
      key('Enter')
      await unfold(deniedConv, T('tool.denied'), '"Recusado por você"')
      // The answer's badge reads "Recusado por você" before the tool itself ends denied (only then the reason shows).
      await until(`${all('tool-row')}.some((e) => e.innerText.includes(${JSON.stringify(T('tool.denied'))}) && /não precisa/.test(e.innerText))`, 'linha recusada com "— não precisa"')
      ok(inlog().some((e) => e.kind === 'in' && e.line.includes('"deny"') && e.line.includes('não precisa')), 'o motivo não chegou à CLI')
      await settle()
    })

    await step('recusa-diferente-de-falha', async () => {
      await openConv(CONV.falha)
      // One line for the run of steps: it says how many failed and what was refused, and opens to show which.
      const head = await until(`${all('tool-row')}.length === 1 && ${tid('tool-row')}.innerText`, 'uma linha para os passos')
      ok(/1 falhou/.test(head) && /recus/.test(head), `o resumo não diz a falha e a recusa: ${head}`)
      await click('tool-row', 0)
      const colors = await until(`(() => { const rows = ${all('tool-row')}; const f = rows.find((e) => e.innerText.includes(${JSON.stringify(T('tool.failed'))}));
        const d = rows.find((e) => e.innerText.includes(${JSON.stringify(T('tool.denied'))})); if (!f || !d) return null
        const c = (e) => getComputedStyle([...e.querySelectorAll('*')].find((x) => x.childElementCount === 0 && /falhou|Recusado/.test(x.textContent)) ?? e).color
        return f.getAttribute('aria-expanded') === 'true' && /saiu com 1/.test(f.closest('[data-testid=msg-agent]').innerText) && { f: c(f), d: c(d) } })()`, 'linhas falhou (aberta sozinha, "saiu com 1") e recusado')
      ok(colors.f !== colors.d, `falhou e recusado com a mesma cor ${colors.f}`)
    })

    await step('parar-cancela-pedido', async () => {
      // A command whose request Parar called off never ran: "Não executou · Cancelado ao parar", never "Rodou … Cortado".
      await openConv(CONV.parou)
      await unfold(CONV.parou, 'deploy.sh', 'linha do comando cancelado')
      const row = await js(`${all('tool-row')}.find((e) => e.innerText.includes('deploy.sh'))?.innerText ?? ''`)
      ok(row.includes(T('tool.notRun')) && row.includes(T('tool.cancelStop')), `linha: ${JSON.stringify(row)}`)
      ok(![T('tool.done.command'), T('tool.cut'), T('tool.cancelled')].some((x) => row.includes(x)), `linha diz que rodou ou foi cortada: ${JSON.stringify(row)}`)
    })

    await step('segurar-para-aprovar', async () => {
      const risky = path.join(HOME, 'claude-approval-risky.jsonl')
      fs.writeFileSync(risky, fs.readFileSync(path.join(RECS, 'claude-approval-allow.jsonl'), 'utf8').split('mkdir teste-oi').join('rm -rf x'))
      const c = await newConv('Arriscado')
      await openConv(c)
      scenario(risky)
      await sendText('Use a ferramenta Bash agora para executar: rm -rf x')
      await until(`!!${tid('approve')}`, 'cartão arriscado', 15_000)
      ok((await text('approval-risk')).trim() === T('card.risk.high'), `sem selo de risco "${T('card.risk.high')}": ${await text('approval')}`)
      ok((await text('approve')).includes(T('card.hold')), `botão: ${await text('approve')}`)
      await click('approve')
      await until(`${tid('approve')}.innerText.includes(${JSON.stringify(T('card.confirm'))})`, 'um clique arma "Confirmar"')
      await sleep(400)
      ok(!sent('attention.answer').length, 'um clique só aprovou')
      await until(`${tid('approve')}.innerText.includes(${JSON.stringify(T('card.hold'))})`, '"Confirmar" volta depois de 5 s', 8000)
      // A held key with auto-repeat released before 800 ms does not approve.
      await focus('approve')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
      for (let i = 0; i < 4; i++) await sleep(60), wc.sendInputEvent({ type: 'keyDown', keyCode: 'Space', modifiers: ['isAutoRepeat'] })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
      await sleep(500)
      ok(!sent('attention.answer').length, 'tecla com repetição aprovou antes de 800 ms')
      const r = await js(`(() => { const b = ${tid('approve')}.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } })()`)
      wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 })
      await sleep(1000)
      wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 })
      await until(`!${tid('approval')}`, 'segurar 800 ms aprovou', 15_000)
      await unfold(c, P('tool.approved'), '"Aprovado por você"')
      ok(sent('attention.answer').length === 1, `${sent('attention.answer').length} respostas (esperado 1)`)
      await settle()
    })

    await step('parar-por-id', async () => {
      const c = await newConv('Parar')
      await openConv(c)
      scenario('claude-stop-during-tool')
      await sendText('Use a ferramenta Bash agora para executar: sleep 20 && echo fim')
      // Parar shows from the start, while the restore point is taken; a stop before the write is "Você parou aqui.", not this.
      await until(`${all('tool-row')}.length > 0 && !!${tid('stop')}`, 'linha da ferramenta e botão Parar', 15_000)
      await click('stop')
      await sleep(200)
      await js(`${tid('stop')}?.click()`)
      await until(`document.body.innerText.includes(${JSON.stringify(P('tl.stoppedAfter'))})`, '"Você parou depois de"', 15_000)
      await js(`${tid('stop')}?.click()`)
      await sleep(300)
      ok(sent('turn.stop').length === 1, `${sent('turn.stop').length} pedidos de parar (esperado 1)`)
      ok(sent('turn.stop')[0].payload.turnId, 'parar sem turnId')
      await settle()
    })

    const toastUndo = async (what) => {
      await until(`!!${tid('toast-undo')}`, `aviso de ${what}`) // an earlier step's toast may still be up
      ok(await js(`!!${tid('toast')}?.querySelector('[data-testid=toast-bar]')`), 'aviso sem barra de tempo')
    }
    const personTexts = (c) => snap(c).then((s) => s.messages.filter((m) => m.author === 'person').map((m) => m.text))
    // "Salvar no cérebro" on a reply: appended to one note of the chat's vault (no project: the general one), with a toast.
    await step('salvar-no-cerebro', async () => {
      const c = await newConv('Cérebro')
      scenario('claude-two-turns')
      await openConv(c)
      await sendText('Responda só: um')
      await turnDone(c)
      await settle()
      const reply = (await snap(c)).messages.filter((m) => m.author !== 'person').map((m) => m.text).find((t) => t.trim()) ?? ''
      ok(reply, 'sem resposta para salvar')
      await hover('msg-agent', 0), await click('msg-brain', 0)
      await until(`${all('toast')}.some((e) => e.innerText.includes(${JSON.stringify(`${P('brain.saveTitle')}.md`)}))`, 'aviso Salvo em')
      await shot('salvar-no-cerebro')
      const note = await api(`/api/brain/note?scope=geral&path=${encodeURIComponent(`${P('brain.saveTitle')}.md`)}`)
      ok(note.status === 200 && note.body.content.includes(reply.trim().split('\n')[0]), `nota sem a resposta: ${JSON.stringify(note.body).slice(0, 200)}`)
    })

    await step('apagar-tem-desfazer-8s', async () => {
      const c = await newConv('Apagar')
      scenario('claude-two-turns')
      await openConv(c)
      await sendText('Responda só: um')
      await turnDone(c)
      await settle()
      const order = () => js(`${all('msg-person')}.map((e) => e.innerText).join('|') + '#' + ${all('msg-agent')}.length`)
      const before = await order()
      await hover('msg-person', 0), await click('msg-delete', 0)
      await toastUndo('mensagem apagada')
      await until(`!${all('msg-person')}.length`, 'a mensagem sumiu')
      await shot('aviso-desfazer')
      await click('toast-undo')
      await until(`${all('msg-person')}.length === 1`, 'Desfazer trouxe a mensagem')
      ok((await order()) === before, 'a mensagem voltou em outro lugar')
      // Ctrl+Z undoes the newest live toast (focus outside a text field).
      await hover('msg-person', 0), await click('msg-delete', 0)
      await toastUndo('mensagem apagada')
      await js('document.activeElement?.blur()')
      key('Z', [MOD])
      await until(`${all('msg-person')}.length === 1`, 'Ctrl+Z trouxe a mensagem')
      // Two deletes, two toasts, both undoable.
      await until(`!${all('toast')}.length`, 'avisos anteriores fecharem', 10_000)
      await hover('msg-person', 0), await click('msg-delete', 0)
      await sleep(300)
      await hover('msg-agent', 0), await click('msg-delete', 0)
      await until(`${all('toast')}.length === 2`, 'dois avisos')
      await click('toast-undo', 0)
      await click('toast-undo', 0)
      await until(`${all('msg-person')}.length === 1 && ${all('msg-agent')}.length >= 1`, 'as duas voltaram')
      // After 8 s it stays deleted; the engine still restores it.
      await hover('msg-person', 0), await click('msg-delete', 0)
      for (let i = 0; i < 30 && sent('message.delete').length < 5; i++) await sleep(100)
      const batch = sent('message.delete').at(-1).payload.batchId
      await sleep(8500)
      ok(!(await js(`${all('toast')}.length`)), 'o aviso não saiu depois de 8 s')
      ok(!(await personTexts(c)).length, 'a mensagem não ficou apagada')
      const back = await cmd('message.restore', { batchId: batch })
      ok(back?.receipt?.status === 'accepted', `restaurar pela API: ${JSON.stringify(back)}`)
      await until(`${all('msg-person')}.length === 1`, 'restauração pela API apareceu').catch(async (e) => { throw new Error(`${e.message}; no motor: ${JSON.stringify(await personTexts(c))}, apagados: ${JSON.stringify(sent('message.delete').map((p) => [p.payload.messageId.slice(0, 8), p.payload.batchId.slice(0, 8)]))}, linhas: ${JSON.stringify(new (require('node:sqlite').DatabaseSync)(path.join(HOME, 'engine.db'), { readOnly: true }).prepare('SELECT substr(id, 1, 8) id, author, substr(deleted_batch, 1, 8) b FROM messages WHERE conversation_id = ?').all(c))}`) })
    })

    await step('limpar-tem-desfazer-8s', async () => {
      const c = streamed
      await openConv(c)
      const n = await until(`${all('msg-person')}.length`, 'mensagens da conversa')
      ok(n > 0, 'conversa vazia')
      const clear = async () => {
        await click('conv-menu')
        await until(`!!${tid('conv-menu-clear')}`, 'item "Limpar chat"')
        await click('conv-menu-clear')
        await toastUndo('conversa limpa')
        await until(`!${all('msg-person')}.length`, 'a conversa ficou vazia')
      }
      await clear()
      await click('toast-undo')
      await until(`${all('msg-person')}.length === ${n}`, 'Desfazer trouxe a conversa')
      await until(`!${all('toast')}.length`, 'aviso fechar', 10_000)
      await clear()
      await js('document.activeElement?.blur()')
      key('Z', [MOD])
      await until(`${all('msg-person')}.length === ${n}`, 'Ctrl+Z trouxe a conversa')
      await until(`!${all('toast')}.length`, 'aviso fechar', 10_000)
      await clear()
      const batch = sent('conversation.clear').at(-1).payload.batchId
      await sleep(8500)
      ok(!(await personTexts(c)).length, 'a conversa não ficou limpa')
      const back = await cmd('message.restore', { batchId: batch })
      ok(back?.receipt?.status === 'accepted', `restaurar pela API: ${JSON.stringify(back)}`)
      await until(`${all('msg-person')}.length === ${n}`, 'restauração pela API apareceu')
    })

    await step('abrir-aos-poucos-e-busca', async () => {
      // Upper rows still joining (frames held): a message that arrives while the person reads higher up moves nothing.
      await openConv(CONV.md)
      await js(`(() => { const real = window.requestAnimationFrame, held = []; window.requestAnimationFrame = (f) => held.push(f)
        window.__frames = () => { window.requestAnimationFrame = real; held.forEach((f) => real(f)) } })()`)
      try {
        await js(`location.hash = '#/c/${CONV.laranja}'`)
        await until(`${tid('timeline')}?.dataset.partial !== undefined`, 'chat ainda sem as linhas de cima')
        await js(`(() => { const e = ${tid('timeline')}; e.scrollTop = 100; const c = e.getBoundingClientRect()
          window.__row = [...e.firstElementChild.children].find((r) => r.getBoundingClientRect().top > c.top) })()`)
        await sleep(300)
        const y = await js('window.__y = Math.round(window.__row.getBoundingClientRect().top)')
        scenario('claude-resume')
        await cmd('message.send', { conversationId: CONV.laranja, messageId: randomUUID(), text: 'Chegou no meio' })
        await until(`${tid('timeline')}.innerText.includes('Chegou no meio')`, 'mensagem nova')
        ok(Math.abs(await js('window.__row.getBoundingClientRect().top') - y) < 3, 'a mensagem nova moveu a leitura')
        await js('window.__frames()')
        await until(`${tid('timeline')}.dataset.partial === undefined`, 'linhas de cima')
        ok(Math.abs(await js('window.__row.getBoundingClientRect().top') - y) < 3, 'as linhas de cima moveram a leitura')
      } finally { await js('window.__frames(), delete window.__row') }
      await until(`${tid('timeline')}.dataset.partial === undefined`, 'linhas de cima')
      for (let i = 0; i < 75 && !((await snap(CONV.laranja)).messages.at(-1).author === 'agent' && !(await snap(CONV.laranja)).turn); i++) await sleep(200) // the turn may not have started yet
      await settle()
      // At the end of the chat, find goes to a match already loaded higher up.
      await js(`${tid('timeline')}.scrollTop = 1e9`)
      await sleep(300)
      const text = (await snap(CONV.laranja)).messages[2].text.split('\n')[0].slice(0, 40)
      key('F', [MOD])
      await until(`!!${tid('find')}`, 'barra de busca')
      await type('find', text)
      await until(`(() => { const h = CSS.highlights.get('find-current'), r = h && [...h][0].getBoundingClientRect(), c = ${tid('timeline')}.getBoundingClientRect(); return !!r && r.top >= c.top && r.bottom <= c.bottom })()`, `o acerto à vista (${text})`)
      key('Escape')
    })

    await step('ctrl-f-3-de-12', async () => {
      await openConv(CONV.laranja)
      await js(`${tid('timeline')}.focus()`)
      key('F', [MOD])
      await until(`!!${tid('find')}`, 'barra de busca')
      await type('find', 'laranja')
      await js(`(() => { const e = ${tid('find')}; return e.tagName === 'INPUT' || e.querySelector('input')?.focus() })()`)
      await until(`/1 de 12/.test(${tid('find-count')}?.innerText ?? '')`, '"1 de 12"')
      const older = () => gets.filter((g) => g.step === current && /^\/api\/conversations\/[^/]+\?before=/.test(g.path)).length
      key('Enter')
      key('Enter')
      await until(`/3 de 12/.test(${tid('find-count')}?.innerText ?? '')`, '"3 de 12"')
      let openedFold = false
      for (let i = 0; i < 12 && !openedFold; i++) {
        openedFold = await js(`${all('tool-row')}.some((e) => /laranja\\.md/.test(e.innerText) && e.getBoundingClientRect().height > 0)`)
        if (!openedFold) key('Enter'), await sleep(400)
      }
      ok(openedFold, 'o acerto no turno dobrado não abriu a dobra')
      ok(older() > 0, 'a busca não carregou a página anterior')
      key('Escape')
      await until(`!${tid('find')}`, 'Esc fechou a busca')
    })

    await step('ctrl-k', async () => {
      await openConv(CONV.laranja)
      await js('document.activeElement?.blur()')
      key('K', [MOD])
      await until(`document.activeElement?.tagName === 'INPUT'`, 'campo do Ir para…')
      await wc.insertText('tabela')
      await sleep(200)
      key('Enter')
      await until(`location.hash === '#/c/${CONV.md}'`, 'Enter abriu "Tabela e código"')
    })

    await step('busca-nas-mensagens', async () => {
      await openConv(CONV.md)
      await js('document.activeElement?.blur()')
      key('K', [MOD])
      await until(`!!document.querySelector('.goto-input')`, 'campo da paleta')
      await wc.insertText('SUCO laranja') // in no title, and in another order than in the messages
      await until(`[...document.querySelectorAll('.goto-group')].at(-1)?.innerText.toLowerCase() === ${JSON.stringify(T('cmd.group.messages').toLowerCase())}`, 'grupo "Nas mensagens"')
      const row = `[...document.querySelectorAll('.goto-list [role=option]')].at(-1)`
      ok(await js(`${row}.innerText.includes('Receitas com laranja') && /suco de/.test(${row}.innerText)`), 'a linha não mostra o chat e o trecho')
      await shot('busca-nas-mensagens-lista')
      await js(`${row}.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
      await until(`location.hash === '#/c/${CONV.laranja}'`, 'o clique abriu o chat')
      await until(`${tid('find')}?.querySelector('input').value === 'laranja' && /11 de 12/.test(${tid('find-count')}?.innerText ?? '')`, 'a busca do chat preenchida, na mensagem achada')
      await until(`(() => { const h = CSS.highlights.get('find-current'), r = h && [...h][0].getBoundingClientRect(), c = ${tid('timeline')}.getBoundingClientRect(); return !!r && r.top >= c.top && r.bottom <= c.bottom })()`, 'o acerto à vista')
      await shot('busca-nas-mensagens')
      key('Escape')
    })

    await step('paleta', async () => {
      await openConv(CONV.laranja)
      await js('document.activeElement?.blur()')
      key('K', [MOD])
      await until(`!!document.querySelector('.goto-input')`, 'campo da paleta')
      await wc.insertText('rotinas')
      await until(`document.querySelector('.goto-list [role=option]')?.innerText.toLowerCase().includes('rotinas')`, 'opção Rotinas na paleta')
      await shot('paleta')
      key('Enter')
      await until(`location.hash === '#/rotinas'`, 'Enter abriu Rotinas')
    })

    await step('anexos', async () => {
      const dir = path.join(HOME, 'arquivos')
      fs.mkdirSync(dir, { recursive: true })
      const png = (await wc.capturePage(undefined, { stayHidden: true })).toPNG()
      const files = Array.from({ length: 11 }, (_, i) => path.join(dir, i === 0 ? 'relatorio.csv' : i === 1 ? 'notas.md' : i === 10 ? 'foto.png' : `extra-${i}.txt`))
      files.forEach((f, i) => fs.writeFileSync(f, i === 0 ? 'a,b\n1,2\n' : i === 10 ? png : `arquivo ${i}\n`))
      const setFiles = async (list) => {
        const d = wc.debugger
        const { root: r } = await d.sendCommand('DOM.getDocument', { depth: -1 })
        const { nodeId } = await d.sendCommand('DOM.querySelector', { nodeId: r.nodeId, selector: 'input[type=file]' })
        ok(nodeId, 'sem <input type=file>')
        await d.sendCommand('DOM.setFileInputFiles', { nodeId, files: list })
      }
      // A draft attachment before the conversation exists survives the first send.
      await go('#/novo', 'composer-input')
      await until(`document.body.innerText.includes(${JSON.stringify(T('chat.heroNone'))}) && !${all('msg-person')}.length`, 'rascunho novo aberto')
      const paste = (kb) => js(`(() => { const d = new DataTransfer(); d.setData('text/plain', 'x'.repeat(${kb} * 1024)); return ${tid('composer-input')}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })()`)
      ok(await paste(1), 'um texto pequeno colado deve continuar na caixa')
      ok(!(await paste(300)), 'um texto grande colado deve virar arquivo')
      await until(`${fileChips}.length === 1 && ${fileChips}[0].textContent.includes('texto-colado')`, 'texto colado virou anexo', 15_000)
      await until(`!document.querySelector('.chip-bar')`, 'texto colado subiu', 15_000)
      await shot('texto-colado')
      await js(`${fileChips}[0].querySelector('button[aria-label^="Remover"]').click()`)
      await until(`${fileChips}.length === 0`, 'texto colado removido')
      await setFiles(files.slice(0, 2))
      await until(`${fileChips}.length === 2`, 'dois anexos com tamanho', 15_000)
      await setFiles(files.slice(2, 10))
      await until(`${fileChips}.length === 10`, 'dez anexos', 15_000)
      await setFiles(files.slice(10)) // no count limit
      await until(`${fileChips}.length === 11`, 'onze anexos', 15_000)
      await shot('anexos-caixa')
      await until(`!document.querySelector('.chip-bar')`, 'anexos terminaram de subir', 15_000) // a send while one uploads is blocked
      await until(`!!document.querySelector('.composer button .cmp-att-img')`, 'miniatura da imagem na caixa')
      await js(`document.querySelector('.composer button:has(.cmp-att-img)').click()`)
      await until(`!!${tid('image-dialog')}`, 'diálogo da imagem abriu')
      await until(`${tid('image-dialog')}?.querySelector('img')?.complete && ${tid('image-dialog')}.querySelector('img').naturalWidth > 440`, 'imagem ampliada em tamanho real')
      ok(!(await js(`!!${tid('image-dialog')}.querySelector('[data-testid=image-dialog-download]')`)), 'diálogo da caixa de mensagem não deve ter botão de baixar')
      await shot('anexo-ampliado')
      key('Escape')
      await until(`!${tid('image-dialog')}`, 'diálogo da imagem fechou')
      ok(await js(`${fileChips}.length === 11 && !!document.querySelector('.composer .cmp-att-img')`), 'anexo de imagem sumiu após fechar o diálogo')
      scenario('claude-turn')
      await sendText('Veja os anexos.')
      await until(`/^#\\/c\\//.test(location.hash)`, 'conversa criada')
      const conv = decodeURIComponent(await js(`location.hash.slice(4)`))
      await until(`${all('msg-person')}.some((e) => [...e.querySelectorAll('[data-testid=chip]')].filter((x) => !x.parentElement.closest('[data-testid=chip]')).length === 11)`, 'anexos na bolha', 15_000)
      await turnDone(conv)
      await until(`!!document.querySelector('[data-testid=msg-person] button .tl-att-img')`, 'miniatura da imagem na mensagem')
      await js(`document.querySelector('[data-testid=msg-person] button:has(.tl-att-img)').click()`)
      await until(`!!${tid('image-dialog')} && ${tid('image-dialog')}.querySelector('img')?.complete && ${tid('image-dialog')}.querySelector('img').naturalWidth > 440`, 'imagem da mensagem em tamanho real')
      ok(await js(`document.querySelector('.tl-att-img').src.length < 200000`), 'o chat guardou a imagem inteira em vez da miniatura')
      ok(await js(`!!${tid('image-dialog')}.querySelector('[data-testid=image-dialog-download]')`), 'diálogo da mensagem enviada sem botão de baixar')
      key('Escape')
      await until(`!${tid('image-dialog')}`, 'diálogo da imagem da mensagem fechou')
      const line = userContents().find((c) => c.includes('Veja os anexos.')) ?? ''
      ok(line.includes('relatorio.csv') && line.includes('notas.md') && /attachments/.test(line), `a CLI não recebeu os caminhos: ${JSON.stringify(userContents().slice(-2)).slice(0, 600)}`)
      await panelOpen('files')
      // Projeto first: the folder as a tree; then Ctrl+P finds a file by name and opens it in the panel.
      const cwd = (await api('/api/state')).body.conversations.find((c) => c.id === conv).cwd
      const appTs = [
        "import { readFile } from 'node:fs/promises'",
        '',
        '/** Loads the user and retries twice on a network error. */',
        'export async function fetchUser(id: string, retries = 2): Promise<User> {',
        '  try {',
        '    const res = await fetch(`/api/users/${id}`)',
        "    if (!res.ok) throw new Error(`status ${res.status}`)",
        '    return (await res.json()) as User',
        '  } catch (err) {',
        '    if (retries > 0) return fetchUser(id, retries - 1)',
        '    throw err',
        '  }',
        '}',
        '',
        'export type User = { id: string; name: string; admin: boolean }',
        "export const app = { name: 'meu-app', version: 3 }",
      ].join('\n') + '\n'
      for (const [f, text] of [['src/app.ts', appTs], ['src/lib/util.ts', 'export {}\n'], ['README.md', '# Projeto\n'], ['package.json', '{}\n']])
        fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true }), fs.writeFileSync(path.join(cwd, f), text)
      await click('files-conv')
      await click('files-project')
      await until(`!!document.querySelector('[data-testid=project-tree] .tree-row')`, 'árvore do projeto')
      await shot('explorador')
      // Production parity: a dragged row carries "[name](path)", Atualizar re-lists, open folders survive (localStorage).
      const dragged = await js(`(() => { const r = [...document.querySelectorAll('[data-testid=project-tree] .tree-row')].find((b) => b.title === 'README.md'); const dt = new DataTransfer(); r.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt })); return dt.getData('text/plain') })()`)
      ok(dragged === '[README.md](README.md)', `menção arrastada: ${dragged}`)
      fs.writeFileSync(path.join(cwd, 'NOVO.md'), '# novo\n')
      await click('tree-refresh')
      await until(`[...document.querySelectorAll('[data-testid=project-tree] .tree-row')].some((b) => b.title === 'NOVO.md')`, 'Atualizar mostra arquivo novo')
      await js(`[...document.querySelectorAll('[data-testid=project-tree] .tree-row')].find((b) => b.title === 'src').click()`)
      await until(`(localStorage.getItem('openwizard.fileTreeOpenDirs') ?? '').includes('"src"')`, 'pasta aberta guardada')
      await shot('explorador-pasta-aberta')
      // Search inside the files (Conteúdo): the line that has the text, by file.
      await click('tree-mode-text')
      await js(`(() => { const i = ${tid('tree-find')}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'export'); i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await until(`!!document.querySelector('[data-testid=tree-found] .tree-hit')`, 'busca no conteúdo')
      await shot('explorador-conteudo')
      await js(`(() => { const i = ${tid('tree-find')}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ''); i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await js(`dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ${MOD === 'meta' ? 'metaKey' : 'ctrlKey'}: true }))`)
      await until(`!!${tid('quick-open')} && !!document.querySelector('.qo-list [role=option]')`, 'abrir arquivo (Ctrl+P)')
      await shot('abrir-arquivo')
      await wc.insertText('app.ts')
      await until(`document.querySelector('.qo-list [role=option] .qo-name')?.textContent === 'app.ts'`, 'app.ts no topo')
      await js(`document.querySelector('.qo-list [role=option]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
      await until(`!${tid('quick-open')} && !!${tid('file-preview')}`, 'arquivo aberto no painel')
      await until(`document.querySelectorAll('[data-testid=file-preview] .monaco-editor .view-line').length > 0 || !!document.querySelector('[data-testid=file-preview] .fp-md')`, 'editor de código renderizado')
      await shot('arquivo-aberto')
      await js(`${tid('file-preview')}.querySelector('.icon-btn').click()`)
      await until(`!!${tid('files-conv')}`, 'de volta à lista')
      await click('files-conv')
      await until(`${all('file-row')}.length === 11`, 'aba Arquivos com 11 arquivos')
      const list = (await api(`/api/conversations/${encodeURIComponent(conv)}/attachments`)).body
      const r = await api(`/api/attachments/${list[0].id}`)
      ok(r.status === 200 && /attachment/.test(r.headers.get('content-disposition') ?? '') && /sandbox/.test(r.headers.get('content-security-policy') ?? '')
        && r.headers.get('x-content-type-options') === 'nosniff', `cabeçalhos do download: ${[...r.headers].join('; ')}`)
      await shot('anexos-painel')
      await click('panel-toggle')
      await settle()
    })

    await step('arquivo-ao-lado', async () => {
      // A file the agent created: its chip opens it beside the chat (.md starts in Markdown preview with an edit toggle);
      // typing marks it unsaved, Ctrl+S writes the disk, Markdown has its preview, and a change made by another program is a conflict.
      await openConv(CONV.arquivo)
      ok(!(await has('update-pill')), 'ícone de atualização apareceu mesmo sem atualizações')
      const cwd = (await api('/api/state')).body.conversations.find((c) => c.id === CONV.arquivo).cwd
      const file = path.join(cwd, 'relatorio.md')
      const chip = `document.querySelector('.tl-changed [data-testid=chip]')`
      const ed = `document.querySelector('.panel-col [data-testid=file-preview]')`
      /** A real click at the start of the first line (the editor takes the focus, cursor at 1:1), then the text typed. */
      const typeIn = async (s) => {
        const r = await js(`(() => { const b = ${ed}.querySelector('.monaco-editor .view-line').getBoundingClientRect(); return { x: Math.round(b.left + 1), y: Math.round(b.top + b.height / 2) } })()`)
        for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: r.x, y: r.y, button: 'left', clickCount: 1 })
        await until(`${ed}.querySelector('.monaco-editor').classList.contains('focused')`, 'editor com foco')
        await wc.insertText(s)
      }
      await until(`!!${chip}?.querySelector('.chip-main')`, 'chip do arquivo criado')
      await js(`${chip}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }))`)
      await until(`!!${tid('chip-menu-open')} && !!${tid('chip-menu-copy')}`, 'menu do arquivo: abrir e copiar caminho')
      key('Escape')
      await until(`!${tid('chip-menu')}`, 'menu fechou')
      await js(`${chip}.querySelector('.chip-main').click()`)
      await until(`!!${ed}?.querySelector('.fp-md .md')`, 'relatorio.md abriu em prévia Markdown por padrão', 15_000)
      ok(await js(`${ed}.querySelector('[data-testid=fp-md]')?.getAttribute('aria-pressed') === 'true'`), 'botão Markdown não está ativo por padrão')
      ok(await js(`${tid('panel-tab-file')}?.getAttribute('aria-selected') === 'true' && ${tid('panel-tab-file')}.innerText.includes('relatorio.md')`), 'a aba do arquivo não está ativa')
      ok(await js(`!!${tid('composer-input')} && !${tid('file-main')}`), 'o arquivo tomou o lugar da conversa')
      await js(`${ed}.querySelector('[data-testid=fp-text]').click()`)
      await until(`!!${ed}?.querySelector('.monaco-editor .view-line')`, 'alternou para o editor', 15_000)
      ok(!(await js(`!!${ed}.querySelector('[data-testid=fp-dirty]')`)), 'abriu já marcado como não salvo')
      await shot('arquivo-ao-lado')
      // Typing: the dot says unsaved; Ctrl+S saves to disk and the dot goes away.
      await typeIn('Editado. ')
      await until(`!!${ed}.querySelector('[data-testid=fp-dirty]')`, 'marca de não salvo')
      await until(`!${ed}.querySelector('[data-testid=fp-save]').disabled`, 'Salvar habilitado')
      key('S', [MOD])
      await until(`!${ed}.querySelector('[data-testid=fp-dirty]')`, 'salvou (Ctrl+S)')
      ok(fs.readFileSync(file, 'utf8') === 'Editado. # Relatório\n\nTexto do agente.\n', `disco: ${JSON.stringify(fs.readFileSync(file, 'utf8'))}`)
      await shot('arquivo-salvo')
      // Markdown: the preview renders the saved text (two paragraphs now: the heading mark is after "Editado."), then back to the editor.
      await js(`${ed}.querySelector('[data-testid=fp-md]').click()`)
      await until(`(() => { const p = [...${ed}.querySelectorAll('.fp-md .md p')]; return p.length === 2 && p[0].innerText.startsWith('Editado. # Relatório') && !${ed}.querySelector('.monaco-editor') })()`, 'prévia do Markdown')
      await js(`${ed}.querySelector('[data-testid=fp-text]').click()`)
      await until(`!!${ed}.querySelector('.monaco-editor .view-line')`, 'de volta ao editor')
      // Another program writes it meanwhile: the save is refused with the choices, nothing written; "Recarregar" brings the disk's text.
      fs.writeFileSync(file, 'de fora\n')
      allow = { http: /^409 .*\/file$/, console: /409/ } // the refused save is the point
      await typeIn('meu ')
      await until(`!!${ed}.querySelector('[data-testid=fp-dirty]')`, 'marca de não salvo de novo')
      key('S', [MOD])
      await until(`!!${ed}.querySelector('[data-testid=fp-conflict]')`, 'conflito com o disco')
      ok(fs.readFileSync(file, 'utf8') === 'de fora\n', 'o conflito escreveu no disco')
      await shot('arquivo-conflito')
      await js(`${ed}.querySelector('[data-testid=fp-reload]').click()`)
      // Monaco draws spaces as U+00A0, hence \s and not a plain space.
      await until(`!${ed}.querySelector('[data-testid=fp-conflict]') && !${ed}.querySelector('[data-testid=fp-dirty]') && /de\\sfora/.test(${ed}.querySelector('.monaco-editor .view-lines')?.innerText ?? '')`, 'texto do disco recarregado')
      await click('panel-toggle')
    })

    await step('arquivo-nao-salvo', async () => {
      // Files in the main area: a content hit opens at its line, coming back to the window keeps the place, typed text
      // survives a restart of the page, a refused save is said, and a file in another encoding is read-only.
      await openConv(CONV.arquivo)
      const cwd = (await api('/api/state')).body.conversations.find((c) => c.id === CONV.arquivo).cwd
      const long = path.join(cwd, 'longo.txt')
      fs.writeFileSync(long, Array.from({ length: 400 }, (_, i) => (i === 299 ? 'agulhaUnica' : `linha ${i + 1}`)).join('\n'))
      fs.writeFileSync(path.join(cwd, 'antigo.prg'), Buffer.from('* Relat\u00f3rio de cobran\u00e7a', 'latin1'))
      const main = tid('file-main')
      const openHit = async (q) => {
        await panelOpen('files')
        await until(`!!${tid('tree-mode-text')}`, 'busca de arquivos')
        await click('tree-mode-text')
        await js(`(() => { const e = ${tid('tree-find')}; e.focus(); e.select() })()`)
        await wc.insertText(q)
        await until(`!!document.querySelector('.tree-hit')`, `conteúdo: ${q}`, 15_000)
        await js(`document.querySelector('.tree-hit').click()`)
      }
      const seen = `(${main}?.querySelector('.view-lines')?.innerText ?? '')`
      await openHit('agulhaUnica')
      await until(`${seen}.includes('agulhaUnica')`, 'abre na linha do resultado', 15_000)
      await js(`${main}.querySelector('.monaco-editor').dataset.same = '1'; dispatchEvent(new Event('focus'))`)
      await sleep(800)
      ok(await js(`${main}.querySelector('.monaco-editor').dataset.same === '1' && ${seen}.includes('agulhaUnica')`), 'voltar à janela remontou o arquivo')
      await js(`${main}.querySelector('.monaco-editor .inputarea, .monaco-editor .native-edit-context')?.focus()`)
      await until(`${main}.querySelector('.monaco-editor').classList.contains('focused')`, 'editor com foco')
      await wc.insertText('NAO SALVO ')
      await until(`!!${tid('fp-dirty')}`, 'marca de não salvo')
      await js('location.reload()')
      await sleep(1500)
      await until(`!!${tid('composer-input')}`, 'página de volta', 20_000)
      await openHit('agulhaUnica')
      await until(`!!${tid('fp-dirty')} && /NAO\\sSALVO/.test(${seen})`, 'o texto não salvo voltou depois de recarregar', 15_000)
      await shot('arquivo-nao-salvo')
      fs.rmSync(long)
      allow = { http: /^404 .*\/file/, console: /404/ }
      await click('fp-save')
      await until(`!!document.querySelector('.shell-toasts [data-testid=toast]')`, 'aviso com um arquivo aberto na área principal')
      await shot('aviso-sobre-arquivo')
      fs.writeFileSync(long, 'x')
      await openHit('cobran')
      await until(`!!${tid('fp-not-utf8')} && ${seen}.includes('cobrança')`, 'arquivo antigo só leitura, com acentos', 15_000)
      ok(!(await js(`!!${tid('fp-save')}`)), 'Salvar num arquivo que não é UTF-8')
      await shot('arquivo-nao-utf8')
      // Ctrl+W closes the file first; the chat stays.
      key('W', [MOD])
      await until(`!${main} && location.hash === ${JSON.stringify('#/c/' + encodeURIComponent(CONV.arquivo))}`, 'Ctrl+W fecha os arquivos, não o chat')
      await click('panel-toggle')
    })

    await step('imagem-zoom', async () => {
      // An image opened from the explorer: Ctrl+wheel zooms around the cursor, drag pans, reopening resets to fit.
      await openConv(CONV.arquivo)
      const cwd = (await api('/api/state')).body.conversations.find((c) => c.id === CONV.arquivo).cwd
      fs.writeFileSync(path.join(cwd, 'zoom.png'), (await wc.capturePage(undefined, { stayHidden: true })).toPNG())
      await panelOpen('files')
      await click('files-project')
      await click('tree-refresh')
      const row = `[...document.querySelectorAll('[data-testid=project-tree] .tree-row')].find((b) => b.title === 'zoom.png')`
      await until(`!!${row}`, 'zoom.png na árvore')
      await js(`${row}.click()`)
      const box = `document.querySelector('[data-testid=fp-image]')`
      await until(`${box}?.querySelector('img')?.complete && ${box}.querySelector('img').naturalWidth > 0`, 'imagem aberta no painel', 15_000)
      await shot('imagem-ajustada')
      const rect = () => js(`(() => { const r = ${box}.querySelector('img').getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height } })()`)
      const a = await rect()
      const cx = Math.round(a.l + a.w * 0.3), cy = Math.round(a.t + a.h * 0.6)
      wc.sendInputEvent({ type: 'mouseMove', x: cx, y: cy })
      for (let i = 0; i < 4; i++) wc.sendInputEvent({ type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: 120, modifiers: ['control'] })
      await until(`Number(${box}.dataset.zoom) > 1.2`, 'Ctrl+roda aumentou o zoom')
      const b = await rect()
      ok(Math.abs((cx - b.l) / b.w - 0.3) < 0.02 && Math.abs((cy - b.t) / b.h - 0.6) < 0.02, `ponto sob o cursor mudou: ${JSON.stringify({ a, b })}`)
      await shot('imagem-zoom')
      let c = await rect()
      for (let prev = ''; (await js(`${box}.dataset.zoom`)) !== prev; c = await rect()) {
        prev = await js(`${box}.dataset.zoom`)
        await sleep(100)
      }
      for (const [type, x] of [['mouseDown', cx], ['mouseMove', cx - 80], ['mouseUp', cx - 80]]) wc.sendInputEvent({ type, x, y: cy, button: 'left', clickCount: 1 })
      await until(`(() => { const r = ${box}.querySelector('img').getBoundingClientRect(); return Math.abs(r.left - (${c.l} - 80)) < 2 })()`, 'arrastar move a imagem')
      await shot('imagem-arrastada')
      await js(`${tid('file-preview')}.querySelector('.icon-btn').click()`)
      await until(`!${box}`, 'imagem fechou')
      await js(`${row}.click()`)
      await until(`${box}?.dataset.zoom === '1.00'`, 'reabrir volta ao ajuste')
      await js(`${tid('file-preview')}.querySelector('.icon-btn').click()`)
      await until(`!${box}`, 'imagem fechou de novo')
      await click('panel-toggle')
    })

    await step('office-preview', async () => {
      // Word, Excel and PowerPoint open in the panel (production's viewer): pages/slides/cells paint on canvases, sheet tabs, slide counter.
      await openConv(CONV.arquivo)
      const cwd = (await api('/api/state')).body.conversations.find((c) => c.id === CONV.arquivo).cwd
      for (const ext of ['xlsx', 'docx', 'pptx']) fs.copyFileSync(path.join(__dirname, 'fixtures', `office-sample.${ext}`), path.join(cwd, `office-sample.${ext}`))
      await panelOpen('files')
      await click('files-project')
      await click('tree-refresh')
      const office = `document.querySelector('[data-testid=fp-office]')`
      // A canvas the engine painted: sized, with at least one non-white pixel.
      const painted = (scope) => `[...${scope}.querySelectorAll('canvas')].some((c) => { if (!c.width || !c.height || !c.getBoundingClientRect().width) return false; try { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) if (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250) return true } catch { return true } return false })`
      const open = async (name) => {
        const row = `[...document.querySelectorAll('[data-testid=project-tree] .tree-row')].find((b) => b.title === '${name}')`
        await until(`!!${row}`, `${name} na árvore`)
        await js(`${row}.click()`)
        await until(`${office}?.dataset.kind === '${name.split('.').pop()}'`, `${name} abriu no visualizador do Office`, 20_000)
      }
      const close = async () => {
        await js(`${tid('file-preview')}.querySelector('.icon-btn').click()`)
        await until(`!${office}`, 'visualizador fechou')
      }
      await open('office-sample.xlsx')
      await until(`[...${office}.querySelectorAll('[role=tab]')].map((t) => t.textContent).join('|') === 'Centros|Resumo'`, 'abas das planilhas', 20_000)
      await until(painted(office), 'células pintadas', 20_000)
      ok(!(await js(`!!document.querySelector('[data-testid=fp-office-error]')`)), 'planilha sem erro')
      await shot('office-xlsx')
      await js(`[...${office}.querySelectorAll('[role=tab]')][1].click()`)
      await until(`${office}.querySelectorAll('[role=tab]')[1].getAttribute('aria-selected') === 'true'`, 'segunda aba selecionada')
      await close()
      await open('office-sample.docx')
      await until(`!!${office}.querySelector('[role=group][aria-label="Página 1"]') && ${painted(office)}`, 'página do Word pintada', 20_000)
      await shot('office-docx')
      await close()
      await open('office-sample.pptx')
      await until(`/Slide 1 de 3/.test(${office}.textContent) && ${painted(office)}`, 'slide pintado e contador', 20_000)
      await js(`${office}.querySelector('[aria-label="Próximo slide"]').click()`)
      await until(`/Slide 2 de 3/.test(${office}.textContent)`, 'próximo slide')
      await shot('office-pptx')
      await close()
      await click('panel-toggle')
    })

    await step('chat-abre-no-painel', async () => {
      // Every clickable item in chat opens inside the side panel (markdown link, inline code path, tool chip, outside-project read-only, HTTP URL),
      // with no external window.open and no clipboard copy on left-click.
      const { clipboard } = require('electron')
      const http = require('node:http')
      const srv = http.createServer((_q, r) => r.end('<!doctype html><title>Link no painel</title><body><h1>Dentro do app</h1></body>'))
      await new Promise((res, rej) => srv.once('error', rej).listen(4321, '127.0.0.1', res))
      try {
        await openConv(CONV.arquivo)
        const ed = `document.querySelector('.panel-col [data-testid=file-preview]')`
        await clipboard.writeText('sentinel-nao-copiar')

        // 1. Markdown file link with :line -> opens codigo.ts in Monaco
        await until(`!!document.querySelector('[data-testid=md-file-link]')`, 'link de arquivo no markdown')
        await js(`[...document.querySelectorAll('[data-testid=md-file-link]')].find((b) => b.title.includes('codigo.ts')).click()`)
        await until(`!!${ed}?.querySelector('.monaco-editor .view-line') && ${ed}.querySelector('.fp-path')?.textContent === 'codigo.ts'`, 'link markdown abriu codigo.ts no editor', 15_000)

        // 2. Inline code path -> opens codigo.ts in Monaco
        await until(`!!document.querySelector('[data-testid=md-code-file]')`, 'caminho em código inline')
        await js(`document.querySelector('[data-testid=md-code-file]').click()`)
        await until(`!!${ed}?.querySelector('.monaco-editor .view-line') && ${ed}.querySelector('.fp-path')?.textContent === 'codigo.ts'`, 'código inline abriu codigo.ts no editor', 10_000)

        // 3. Outside-project file link -> opens read-only with notice (no save button, no clipboard copy)
        await js(`[...document.querySelectorAll('[data-testid=md-file-link]')].find((b) => b.title.includes('fora.txt')).click()`)
        await until(`!!${ed}?.querySelector('[data-testid=fp-outside-notice]') && !${ed}.querySelector('[data-testid=fp-save]')`, 'arquivo fora do projeto abriu somente leitura com aviso', 15_000)

        // 3b. Markdown <...> link with spaces in path -> renders as clickable link and opens in side panel
        await js(`[...document.querySelectorAll('[data-testid=md-file-link]')].find((b) => b.textContent.includes('Diário do projeto')).click()`)
        await until(`!!${ed}?.querySelector('[data-testid=fp-outside-notice]') && ${ed}.querySelector('.fp-path')?.textContent.includes('Project log.md')`, 'link <...> com espaço no caminho abriu no painel', 15_000)

        // 4. Tool-call file chip -> opens codigo.ts in Monaco
        await js(`[...document.querySelectorAll('[data-testid=fold]')].at(-1)?.click()`)
        await until(`!!document.querySelector('[data-testid=tool-file-chip]')`, 'chip de arquivo na chamada de ferramenta')
        await js(`[...document.querySelectorAll('[data-testid=tool-file-chip]')].find((e) => e.textContent.includes('codigo.ts')).click()`)
        await until(`!!${ed}?.querySelector('.monaco-editor .view-line') && ${ed}.querySelector('.fp-path')?.textContent === 'codigo.ts'`, 'chip de ferramenta abriu codigo.ts no editor', 10_000)

        // 5. Plain HTTP URL -> opens inside the in-app browser panel (never external browser)
        await js(`document.querySelector('.md a[href^="http://localhost:4321"]').click()`)
        await until(`document.querySelector('[data-testid=browser-page]')?.src?.includes('localhost:4321')`, 'URL abriu no navegador do painel', 15_000)

        // 6. Right-click context menu on URL offers "Abrir no navegador do sistema" and "Copiar link"
        // The page still loading beside it can take the focus, which closes any open menu: right-click again until it stays.
        await until(`(${tid('chat-target-menu')} || document.querySelector('.md a[href^="http://localhost:4321"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 300 })), !!${tid('chat-target-menu')} && !!${tid('ctx-open-external')} && !!${tid('ctx-copy')})`, 'menu de contexto do link com abrir externo e copiar')
        key('Escape')
        await until(`!${tid('chat-target-menu')}`, 'menu de contexto fechou')

        // Clipboard was never overwritten by any left-click
        ok((await clipboard.readText()) === 'sentinel-nao-copiar', `área de transferência mudou no clique: ${JSON.stringify(await clipboard.readText())}`)
        await click('panel-toggle')
      } finally {
        srv.close()
      }
    })

    await step('navegador', async () => {
      // A dev server on one of the usual ports: the panel offers it, and the page opens beside the chat.
      const http = require('node:http')
      const srv = http.createServer((_q, r) => r.end('<!doctype html><title>Meu app</title><body style="font:16px system-ui;padding:24px;background:#f4f1ea">'
        + '<h1>Meu app</h1><p>Rodando em localhost:4321</p><button>Entrar</button></body>'))
      await new Promise((ok, no) => srv.once('error', no).listen(4321, '127.0.0.1', ok))
      try {
        await openConv(CONV.md)
        await panelOpen('browser')
        await until(`!!document.querySelector('[data-testid=browser-port]')`, 'servidor local oferecido')
        await js(`[...document.querySelectorAll('[data-testid=browser-port]')].find((b) => b.textContent.includes('4321')).click()`)
        await until(`document.querySelector('[data-testid=browser-page]')?.src?.includes('4321')`, 'página aberta no painel')
        await sleep(600) // the page paints in its own process
        ok(await js(`!!document.querySelector('[data-testid=browser-page]')`), 'o painel fechou sozinho depois de abrir a página')
        await shot('navegador')
        await sleep(300)
        await click('panel-toggle')
      } finally {
        srv.close()
      }
    })

    await step('navegador-abas', async () => {
      // "+" of the browser opens a second tab after the current one, on the start page; its own x closes it again.
      const shownBrowser = `[...document.querySelectorAll('[data-testid=browser]')].find((b) => !b.hasAttribute('data-off'))`
      await openConv(CONV.md)
      await panelOpen('browser')
      await until(`!!${shownBrowser}?.querySelector('[data-testid=browser-new-tab]')`, 'botão de nova aba')
      const before = await js(`${all('panel-tab-browser')}.length`)
      await js(`${shownBrowser}.querySelector('[data-testid=browser-new-tab]').click()`)
      await until(`${all('panel-tab-browser')}.length === ${before + 1}`, 'segunda aba do navegador')
      await until(`document.querySelector('.ptab[data-active] [data-testid=panel-tab-browser]') && !!${shownBrowser}?.querySelector('[data-testid=browser-empty]')`, 'aba nova ativa, na página inicial')
      await shot('navegador-abas')
      await js(`document.querySelector('.ptab[data-active] .ptab-x').click()`)
      await until(`${all('panel-tab-browser')}.length === ${before}`, 'aba nova fechada')
      ok(await js(`!!document.querySelector('.panel-col [data-testid=panel-tab-browser]')`), 'a primeira aba do navegador sumiu junto')
      await click('panel-toggle')
      // The re-shown page can keep the window's keyboard focus; synthetic clicks don't take it back, and the next step's clipboard needs it.
      wc.focus()
      await settle()
    })

    await step('markdown-tabela-codigo', async () => {
      const math = (v) => js(`localStorage.setItem('openwizard.settings.values', JSON.stringify({ ...JSON.parse(localStorage.getItem('openwizard.settings.values') ?? '{}'), mathRenderingEnabled: ${v} })), 0`)
      const reload = async () => {
        const loaded = new Promise((r) => wc.once('did-finish-load', r))
        wc.reload()
        await loaded
      }
      await until(`!!${tid('shell')}`, 'a página').catch(() => go('#/', 'shell'))
      await math(true)
      await reload()
      await openConv(CONV.md)
      await until(`!!${tid('table-copy-csv')}`, 'tabela com Copiar como CSV')
      await clipboard.writeText('')
      await press('table-copy-csv')
      for (let i = 0; i < 20 && !(await clipboard.readText()); i++) await sleep(100)
      ok((await clipboard.readText()).replace(/\r\n/g, '\n').trim() === 'Fruta,Preço\nlaranja,"2,50"\n"""uva, verde""",4', `CSV: ${JSON.stringify(await clipboard.readText())}`)
      await press('table-copy-md')
      await sleep(400)
      ok((await clipboard.readText()).includes('| Fruta | Preço |') && (await clipboard.readText()).includes('|:--|--:|'), `Markdown: ${JSON.stringify(await clipboard.readText())}`)
      await press('code-copy', 0)
      await sleep(400)
      ok((await clipboard.readText()).trim() === 'console.log("oi")', `código: ${JSON.stringify(await clipboard.readText())}`)
      // Drawn, with its own letters and stylesheet: a new version of the library changes all three.
      await until(`!!document.querySelector('[data-testid=msg-agent] .md-math-block .mfrac') && [...document.fonts].some((f) => /KaTeX_Main/.test(f.family) && f.status === 'loaded')
        && getComputedStyle(document.querySelector('[data-testid=msg-agent] .katex-mathml')).position === 'absolute'`, 'fórmula desenhada')
      const card = await js(`${all('msg-agent')}.at(-1).innerText`)
      ok(card.includes(T('md.diagram')), 'bloco mermaid sem "Diagrama"')
      ok(card.includes('<script>alert(1)</script>'), '<script> não aparece como texto')
      ok(await js(`!document.querySelector('[data-testid=msg-agent] script') && ![...document.querySelectorAll('[data-testid=msg-agent] a')].some((a) => /^javascript:/i.test(a.getAttribute('href') ?? ''))`), 'javascript: virou link ou <script> virou elemento')
      ok(card.includes('link perigoso'), 'o texto do link sumiu')
      await shot('markdown-tabela-codigo')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('markdown-tabela-codigo-claro')
      await width(560)
      await js(`document.querySelector('.md-math-block').scrollIntoView({ block: 'center' })`)
      try { await shot('markdown-tabela-codigo-estreito') } finally {
        await width(W)
        nativeTheme.themeSource = 'dark'
        await math(false)
        await reload()
        await sleep(400)
      }
    })

    await step('markdown-streaming-e-video', async () => {
      // Streamed reply with <...> spaced paths, parentheses in URLs, autolinks, table, and task list:
      // must render with zero stray [ ] ( ) < > characters, and clicking the .mp4 link opens the side-panel video player.
      const mp4File = path.join(HOME, 'Teaser da loja - Vertical com final longo.mp4')
      // Minimal ISO BMFF ftyp box (valid MP4 header) so /file/raw serves video/mp4 cleanly.
      fs.writeFileSync(mp4File, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]))
      const mp4Posix = mp4File.replace(/\\/g, '/')
      const spacedPosix = path.join(HOME, 'Project log.md').replace(/\\/g, '/')
      const reply = [
        `[Baixar o teaser com o final sincronizado](<${mp4Posix}>)`,
        '',
        `Veja o [Diário do projeto](<${spacedPosix}>), o artigo [Wiki](https://en.wikipedia.org/wiki/Markdown_(markup_language)) e <https://example.com/auto>.`,
        '',
        '| Item | Status |',
        '|:--|:--|',
        '| Teaser | Pronto |',
        '',
        '- [x] Sincronizar final',
        '- [ ] Publicar',
      ].join('\n')
      const baseLines = fs.readFileSync(path.join(RECS, 'claude-turn.jsonl'), 'utf8').trim().split('\n')
      const chunks = []
      for (let i = 0; i < reply.length; i += 24) chunks.push(reply.slice(i, i + 24))
      const recLines = []
      for (const raw of baseLines) {
        const entry = JSON.parse(raw)
        if (entry.dir === 'out' && typeof entry.line === 'string') {
          const msg = JSON.parse(entry.line)
          if (msg.type === 'stream_event' && msg.event?.type === 'content_block_delta') {
            for (const chunk of chunks) {
              const copy = structuredClone(msg)
              copy.event.delta.text = chunk
              recLines.push(JSON.stringify({ ...entry, dt: 5, line: JSON.stringify(copy) }))
            }
            continue
          }
          if (msg.type === 'assistant' && Array.isArray(msg.message?.content) && msg.message.content[0]) {
            msg.message.content[0].text = reply
            recLines.push(JSON.stringify({ ...entry, line: JSON.stringify(msg) }))
            continue
          }
          if (msg.type === 'result') {
            msg.result = reply
            recLines.push(JSON.stringify({ ...entry, line: JSON.stringify(msg) }))
            continue
          }
        }
        recLines.push(raw)
      }
      const recFile = path.join(HOME, 'claude-md-stream.jsonl')
      fs.writeFileSync(recFile, recLines.join('\n') + '\n')
      const c = await newConv('Markdown transmitido')
      await openConv(c)
      scenario(recFile)
      await sendText('Envie o teaser e o resumo.')
      await turnDone(c)
      await until(`document.querySelector('[data-testid=msg-agent] .md')?.innerText.includes('Baixar o teaser com o final sincronizado')`, 'resposta transmitida com link do teaser', 15_000)
      const mdText = await js(`document.querySelector('[data-testid=msg-agent] .md').innerText`)
      ok(!/[\[\]()<>]/.test(mdText), `caracteres soltos [ ] ( ) < > encontrados no texto renderizado: ${JSON.stringify(mdText)}`)
      ok(mdText.includes('Diário do projeto') && mdText.includes('Wiki') && mdText.includes('Sincronizar final') && mdText.includes('Publicar'), `conteúdo incompleto: ${JSON.stringify(mdText)}`)
      // Click the .mp4 link -> opens side panel with <video controls>
      await js(`[...document.querySelectorAll('[data-testid=md-file-link]')].find((b) => b.textContent.includes('Baixar o teaser com o final sincronizado')).click()`)
      await until(`!!document.querySelector('.panel-col [data-testid=fp-video] video[controls]') && document.querySelector('.panel-col [data-testid=fp-video] video')?.getAttribute('src')?.startsWith('blob:')`, 'player de vídeo aberto no painel lateral', 15_000)
      await shot('markdown-streaming-e-video')
      await click('panel-toggle')
      await settle()
    })

    await step('novas', async () => {
      // Away: an agent reply arrives in another conversation -> unread pill in the sidebar, NOVAS line on reopen.
      await openConv(CONV.md)
      scenario('claude-resume')
      await cmd('message.send', { conversationId: CONV.laranja, messageId: randomUUID(), text: 'Mais uma pergunta?' })
      await turnDone(CONV.laranja)
      await settle()
      await until(`${all('conv-row')}.some((r) => r.innerText.includes('Receitas com laranja') && [...r.querySelectorAll('[aria-label]')].some((x) => /não lida/.test(x.getAttribute('aria-label'))))`, 'selo de não lidas na lateral')
      await openConv(CONV.laranja)
      await until(`!!${tid('unread-line')}`, 'linha NOVAS')
      await shot('novas-linha')
      // Scrolled up: the next reply becomes the "1 nova mensagem" pill.
      await js(`${tid('timeline')}.scrollTop = 0`)
      await sleep(400)
      scenario('claude-resume')
      await cmd('message.send', { conversationId: CONV.laranja, messageId: randomUUID(), text: 'E agora?' })
      await until(`${tid('new-pill')}?.innerText.includes(${JSON.stringify(T('tl.newPill', { n: 1 }))})`, `pílula "${T('tl.newPill', { n: 1 })}"`, 15_000)
        .catch(async (e) => { // once on Linux CI: was it the reply or the scroll?
          const s = await snap(CONV.laranja)
          const at = await js(`(() => { const e = ${tid('timeline')}; return e && [e.scrollTop, e.scrollHeight, e.clientHeight] })()`)
          throw new Error(`${e.message}; no motor: ${JSON.stringify({ last: s?.messages.slice(-2).map((m) => [m.author, m.status, m.text.slice(0, 20)]), turn: s?.turn?.state ?? null,
            queue: s?.queue?.map((q) => [q.state, q.holdReason ?? null]) })}, rolagem: ${JSON.stringify(at)}`)
        })
      await shot('novas-pilula')
      await settle()
    })

    /** A turn that says something long, reads a file, then goes on writing a line every 100 ms for about `lines` / 10 seconds. */
    const slowWriter = (lines) => {
      const rec = fs.readFileSync(path.join(RECS, 'claude-read-tool.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const at = (n) => ({ ...rec[n], dt: 0, line: JSON.parse(rec[n].line) }) // 11..25 the tool's message, 29..38 the text's
      const say = (id, dt, texts) => [29, 30, ...texts.map(() => 31), 35, 36, 37, 38].map((n, i) => {
        const e = structuredClone(at(n))
        const m = e.line.message ?? e.line.event.message
        if (m) m.id = id
        if (n === 31) e.dt = dt, e.line.event.delta.text = texts[i - 2]
        if (n === 35) e.line.message.content[0].text = texts.join('')
        if (n === 37 && id === 'msg_before') e.line.event.delta.stop_reason = 'tool_use'
        return { ...e, line: JSON.stringify(e.line) }
      })
      const out = [...rec.slice(0, 11), ...say('msg_before', 0, Array.from({ length: 40 }, (_, i) => `Antes ${i + 1}\n\n`)), ...rec.slice(11, 29),
        ...say('msg_after', 100, Array.from({ length: lines }, (_, i) => `Depois ${i + 1}\n\n`)), ...rec.slice(39)].map((e) => (e.dt === 100 ? e : { ...e, ...(e.dt && { dt: 0 }) }))
      const file = path.join(HOME, `claude-slow-${lines}.jsonl`)
      fs.writeFileSync(file, out.map((e) => JSON.stringify(e)).join('\n') + '\n')
      return `${file} 1`
    }
    const TL = tid('timeline')
    const said = (t) => `[...document.querySelectorAll('[data-testid=msg-agent] p')].find((p) => p.textContent.trim() === ${JSON.stringify(t)})`

    await step('ler-enquanto-responde', async () => {
      const c = await newConv('Leitura durante a resposta')
      await openConv(c)
      scenario(slowWriter(70))
      await sendText('Escreva bastante.')
      await until("!!" + said('Depois 5'), 'a resposta crescendo', 15_000)
      ok(await js(`${TL}.scrollHeight - ${TL}.scrollTop - ${TL}.clientHeight <= 4`), 'a conversa não acompanhou o fim')
      // A small move up stays where the person left it, however much is written below.
      const small = await js(`${TL}.scrollTop -= 30, ${TL}.scrollTop`)
      await until("!!" + said('Depois 12'), 'mais texto')
      const after = await js(`${TL}.scrollTop`)
      ok(Math.abs(after - small) < 2, `a leitura voltou para o fim: ${small} -> ${after}`)
      await until(`!!${tid('to-bottom')}`, 'botão de ir ao fim quando o texto se afasta')
      // Back at the end it follows again, then the person reads what was said before the step.
      await click('to-bottom')
      const n = await js(`document.querySelectorAll('[data-testid=msg-agent] p').length`)
      await until(`document.querySelectorAll('[data-testid=msg-agent] p').length > ${n} + 3`, 'mais texto')
      ok(await js(`${TL}.scrollHeight - ${TL}.scrollTop - ${TL}.clientHeight <= 4`), 'de volta ao fim, não acompanhou')
      await js(`${said('Antes 20')}.scrollIntoView({ block: 'center' })`)
      await sleep(200)
      const y = await js(`${said('Antes 20')}.getBoundingClientRect().top`)
      ok((await snap(c)).turn, 'o turno acabou antes da leitura')
      await turnDone(c)
      await until(`!${tid('working-pill')}`, 'o turno terminou na tela')
      await sleep(400)
      const y2 = await js(`${said('Antes 20')}?.getBoundingClientRect().top ?? null`)
      ok(y2 !== null, 'o texto que a pessoa lia sumiu quando a IA terminou')
      ok(Math.abs(y2 - y) < 10, `a leitura mudou de lugar: ${y} -> ${y2}`)
      await settle()
      // Following the end, or back there before it ends: the turn folds as always.
      const c2 = await newConv('Volta ao fim')
      await openConv(c2)
      scenario(slowWriter(30))
      await sendText('Escreva um pouco.')
      await until("!!" + said('Depois 5'), 'a resposta crescendo', 15_000)
      // Text can land before the page hears of the scroll (a slow machine): the person who went up stays there.
      await js(`window.__hold = (e) => e.stopImmediatePropagation(), addEventListener('scroll', window.__hold, true), ${TL}.scrollTop = 0`)
      try { await until("!!" + said('Depois 9'), 'texto antes do aviso de rolagem') } finally { await js(`removeEventListener('scroll', window.__hold, true)`) }
      ok(await js(`${TL}.scrollTop < 40`), 'o texto novo levou de volta ao fim quem tinha subido')
      await js(`${TL}.dispatchEvent(new Event('scroll'))`)
      await until(`!!${tid('to-bottom')}`, 'botão de ir ao fim')
      await click('to-bottom')
      await turnDone(c2)
      await until(`${tid('fold')}?.getAttribute('aria-expanded') === 'false' && !${said('Antes 20')}`, 'o turno dobrou ao terminar')
      await settle()
    })

    await step('mais-antigas-sem-pular', async () => {
      const load = async (label) => {
        await openConv(CONV.laranja)
        await sleep(1200) // read: no NOVAS line in the middle of the measure
        await openConv(CONV.md)
        await openConv(CONV.laranja)
        await until(`${TL}.dataset.partial === undefined`, 'linhas de cima')
        await js(`(() => { const real = window.fetch; window.__older = 0
          window.fetch = (u, ...a) => !String(u).includes('before=') ? real(u, ...a) : (window.__older++, new Promise((r) => setTimeout(r, 900)).then(() => real(u, ...a)))
          window.__unfetch = () => { window.fetch = real } })()`)
        try {
          const rows = await js(`${all('msg-person')}.length`)
          const y = await js(`${TL}.scrollTop = 60, window.__row = ${all('msg-person')}[1], window.__row.getBoundingClientRect().top`)
          await until(`${all('msg-person')}.length > ${rows} + 5`, `${label}: a página mais antiga`)
          await sleep(500)
          const r = await js('({ y: window.__row.getBoundingClientRect().top, on: window.__row.isConnected, n: window.__older })')
          ok(r.on && Math.abs(r.y - y) < 6, `${label}: a leitura pulou: ${y} -> ${r.y}`)
          ok(r.n === 1, `${label}: ${r.n} páginas pedidas (esperado 1)`)
        } finally { await js('window.__unfetch(), delete window.__row') }
      }
      await load('parado')
      scenario(slowWriter(60))
      await cmd('message.send', { conversationId: CONV.laranja, messageId: randomUUID(), text: 'Escreva enquanto leio.' })
      for (const end = Date.now() + 15_000; Date.now() < end && (await snap(CONV.laranja))?.turn?.state !== 'running'; await sleep(100));
      await load('respondendo')
      ok((await snap(CONV.laranja)).turn, 'o turno acabou antes da página chegar')
      await turnDone(CONV.laranja)
      await settle()
    })

    await step('contexto-e-compactar', async () => {
      await openConv(CONV.ctx)
      const chip = await until(`${tid('compact-chip')}?.innerText`, 'chip de contexto')
      const label = await js(`${tid('compact-chip')}?.getAttribute('aria-label') ?? ''`)
      ok(chip.includes('85%') && label.includes(T('hdr.context', { pct: 85 })), `chip: "${chip}" (${label})`)
      ok(await js(`!!${tid('compact-chip')}?.querySelector('svg circle')`), 'chip de contexto sem anel SVG')
      await click('compact-chip')
      await until(`[...document.querySelectorAll('button')].some((b) => b !== ${tid('compact-chip')} && b.innerText.trim() === ${JSON.stringify(T('hdr.compact'))})`, 'popover com Compactar')
      ok((await js('document.body.innerText')).includes('200k'), 'popover sem "de 200k"')
      ok(await js(`!!${tid('ctx-map-bar')} && !!${tid('ctx-row-instructions')} && !!${tid('ctx-row-messages')} && !!${tid('ctx-row-files')} && !!${tid('ctx-row-tools')} && !!${tid('ctx-row-free')} && !!${tid('ctx-compact')}`), 'mapa de contexto incompleto no popover')
      ok(await js(`document.querySelectorAll('[data-testid=context-pop] .ctx-cell').length === 80`), 'popover de contexto sem grade de células')
      await shot('contexto-popover')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('contexto-popover-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
      scenario('claude-compact')
      await js(`[...document.querySelectorAll('button')].find((b) => b !== ${tid('compact-chip')} && b.innerText.trim() === ${JSON.stringify(T('hdr.compact'))}).click()`)
      for (let i = 0; i < 30 && !sent('session.compact').length; i++) await sleep(100)
      ok(sent('session.compact').some((p) => p.payload.conversationId === CONV.ctx && p.payload.save), 'Guardar e resumir não mandou session.compact')
      await sleep(1500)
      await settle()
    })

    await step('guardar-e-resumir', async () => {
      const claro = async (name) => {
        await shot(name)
        nativeTheme.themeSource = 'light'
        await sleep(400)
        await shot(`${name}-claro`)
        nativeTheme.themeSource = 'dark'
        await sleep(400)
      }
      await openConv(CONV.longo)
      await until(`!!${tid('long-context')}`, 'faixa de contexto longo')
      ok((await text('long-context')).includes(T('cmp.long.title', { tokens: '250k' })), `faixa: ${await text('long-context')}`)
      for (const w of [900, 560, W]) {
        await width(w)
        const box = await js(`(() => { const b = ${tid('long-context')}, x = b.querySelector('.cb-title'); return [b.getBoundingClientRect().height, x.getBoundingClientRect().height, x.scrollWidth - x.clientWidth] })()`)
        ok(box[0] < 42 && box[1] < 24, `a faixa ocupa mais de uma linha com ${w}px: ${box}`)
        if (w >= 900) ok(box[2] <= 0, `título cortado com ${w}px`)
        await claro(w === W ? 'guardar-faixa' : `guardar-faixa-${w}`)
      }
      await click('conv-menu')
      await until(`!!${tid('conv-menu-compact')}`, 'Guardar e resumir no menu do chat')
      await shot('guardar-menu')
      await click('conv-menu')
      // Closed, it stays closed when the chat opens again; the header still does it.
      await js(`${tid('long-context')}.querySelector('.cb-dismiss').click()`)
      await until(`!${tid('long-context')}`, 'faixa fechada')
      await openConv(CONV.md)
      await openConv(CONV.longo)
      await sleep(400)
      ok(!(await has('long-context')), 'a faixa fechada voltou')
      await js(`localStorage.removeItem('openwizard.longContextClosed:${CONV.longo}')`)
      await openConv(CONV.md)
      await openConv(CONV.longo)
      scenario('claude-compact')
      await until(`!!${tid('long-context-save')}`, 'botão da faixa')
      await click('long-context-save')
      await until(`!!${tid('compact-notice')}`, 'linha do resultado', 20_000)
      const line = await text('compact-notice')
      ok(line.includes(T('notice.compactedSize', { before: '250k', after: '2k' })) && line.includes(T('notice.compactNote')), `linha: ${line}`)
      ok(await js(`document.querySelectorAll('.tl-agent').length === 1`), 'o resumo deixou um cartão vazio')
      ok(!(await has('long-context')), 'a faixa ficou depois do resumo')
      ok((await js('document.body.innerText')).includes('Decidimos usar SQLite.'), 'as mensagens sumiram')
      await claro('guardar-resultado')
      await click('compact-open')
      await until(`document.body.innerText.includes('Planejamento do site') && document.body.innerText.includes('dois')`, 'nota aberta')
      await claro('guardar-nota')
      await settle()
    })

    await step('faixas', async () => {
      allow = { net: /ERR_BLOCKED_BY_CLIENT|ERR_FAILED|ERR_CONNECTION|ERR_SOCKET_NOT_CONNECTED/, console: /net::ERR_|Failed to (load resource|fetch)|401/, http: /^401 / }
      const c = await newConv('Sem login')
      // Sign out the default Claude login: provider status becomes needs_login (auth errors do not create a usage-limit rest).
      await api('/api/signout', { method: 'POST', body: JSON.stringify({ provider: 'claude' }) })
      try {
        await openConv(c)
        await until(`!!${tid('provider-band')}`, 'faixa do provedor', 15_000)
        ok((await text('provider-band')).includes(T('band.needsLogin', { provider: 'Claude' })), `faixa: ${await text('provider-band')}`)
        await shot('faixa-provedor')
        await clickText(T('band.seeProviders'), tid('provider-band'))
        await until(`/provedores/.test(location.hash)`, 'Ver provedores abriu Provedores')
      } finally {
        await api('/api/signin', { method: 'POST', body: JSON.stringify({ provider: 'claude' }) })
      }
      await openConv(c)
      await until(`!${tid('provider-band')}`, 'faixa sai depois do login', 15_000)
      // An update this copy refuses comes back at every check: told once per version.
      const refusal = async (version) => (wc.send('desktop:update', { state: 'refused', reason: 'no_key', version }), await sleep(300), js(`${tid('update-refused')}?.innerText ?? ''`))
      ok((await refusal('9.9.8')).includes('9.9.8'), 'atualização recusada não apareceu')
      await shot('faixa-atualizacao-recusada')
      await js(`${tid('update-refused')}.querySelector('button').click()`)
      ok(await refusal('9.9.8') === '', 'a mesma recusa voltou depois de fechada')
      ok((await refusal('9.9.9')).includes('9.9.9'), 'a recusa de outra versão não apareceu')
      await js(`${tid('update-refused')}.querySelector('button').click()`)
      scenario('claude-turn')
      await cmd('message.send', { conversationId: c, messageId: randomUUID(), text: 'ok' })
      const answered = (s) => !!s && !s.turn && s.messages.some((m) => m.author === 'agent' && m.status === 'done')
      const reach = async (is, ms, what) => {
        for (const end = Date.now() + ms; !is(await snap(c)); await sleep(200)) if (Date.now() > end) throw new Error(what)
      }
      await reach((s) => !!s?.turn || answered(s), 15_000, 'o "ok" ficou parado depois do login')
      await reach((s) => (!!s?.turn && s.turn.state !== 'starting') || answered(s), CP_BUDGET, 'o "ok" não chegou à IA depois do login')
      await reach(answered, 15_000, 'o "ok" não foi respondido depois do login')
      await settle()
      // Engine gone for more than 3 s -> offline band. A new launch has a new token: the page reloads like the desktop does.
      const before = BASE
      await stopEngine(engine)
      try {
        await until(`!!${tid('offline-band')}`, 'faixa sem conexão', 10_000)
        await shot('faixa-offline')
      } finally {
        await startApp()
      }
      ok(BASE === before, `o motor voltou em outra origem: ${BASE}`)
      const loaded = new Promise((r) => wc.once('did-finish-load', r))
      wc.reload()
      await loaded
      await until(`!!${tid('shell')} && !${tid('offline-band')}`, 'faixa sem conexão some ao voltar', 15_000)
    })

    await step('conectar-ia', async () => {
      allow = { net: /ERR_BLOCKED_BY_CLIENT|ERR_FAILED|ERR_CONNECTION|ERR_SOCKET_NOT_CONNECTED|ERR_EMPTY_RESPONSE/, console: /net::ERR_|Failed to (load resource|fetch)|401/, http: /^401 / }
      const names = ['claude', 'codex', 'agy'].flatMap((n) => [n, `${n}.cmd`])
      const move = (from, to) => { for (const n of names) if (fs.existsSync(path.join(BIN, from + n))) fs.renameSync(path.join(BIN, from + n), path.join(BIN, to + n)) }
      const slow = path.join(BIN, 'slow-login')
      const restart = async () => {
        await stopEngine(engine)
        await startApp()
        const loaded = new Promise((r) => wc.once('did-finish-load', r))
        wc.reload()
        await loaded
      }
      const both = async (name) => {
        await shot(name)
        nativeTheme.themeSource = 'light'
        await sleep(400)
        await shot(`${name}-claro`)
        nativeTheme.themeSource = 'dark'
        await sleep(400)
      }
      const refreshes = () => js(`performance.getEntriesByType('resource').filter((e) => e.name.endsWith('/api/providers/refresh')).length`)
      // Fake installers only: the engine finds them by name under the temp folder and never the vendors' own.
      const fake = (name, code) => {
        fs.writeFileSync(path.join(BIN, `${name}.js`), code)
        fs.writeFileSync(path.join(BIN, `${name}.cmd`), `@"%~dp0\\${name}.js" %*\r\n`)
        fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\nexec "${process.env.OO_SMOKE_NODE || 'node'}" "${path.join(BIN, `${name}.js`)}"\n`, { mode: 0o755 })
      }
      const installer = (id, code) => fake(`install-${id}`, `const fs = require('fs')\nconsole.log('ow-ready')\n${code}`)
      fake('opencode', 'setTimeout(() => {}, 5000)') // slow to answer: the first look for the CLIs is still going when the page opens
      installer('codex', `console.error('Failed to download: the remote name could not be resolved'); process.exit(1)`)
      installer('claude', `setTimeout(() => { for (const n of ['claude', 'claude.cmd']) fs.renameSync(__dirname + '/off-' + n, __dirname + '/' + n) }, 4000)`)
      move('', 'off-')
      fs.writeFileSync(path.join(BIN, '.signed-out'), '1')
      fs.writeFileSync(slow, '')
      try {
        await go('#/novo', 'composer-input')
        await restart()
        await until(`${tid('connect-ai')}?.innerText === ${JSON.stringify(T('cmp.ai.checking'))}`, 'procurando')
        await shot('conectar-ia-procurando')
        await until(`!!${tid('connect-claude')} && !!${tid('connect-codex')}`, 'cartão de conectar', 15_000)
        for (const n of ['opencode', 'opencode.cmd']) fs.rmSync(path.join(BIN, n), { force: true })
        ok(!(await has('provider-band')), 'a faixa antiga apareceu junto com o cartão')
        await type('composer-input', 'Explique este projeto')
        const before = posts.length
        await click('send')
        await until(`document.activeElement === ${tid('connect-ai')}`, 'Enviar leva ao cartão')
        ok(posts.length === before && (await value('composer-input')) === 'Explique este projeto', 'Enviar sem IA mandou ou perdeu o texto')
        await both('conectar-ia')
        await click('connect-codex-go')
        await until(`!!document.querySelector('.cai-fail')`, 'motivo da falha', 15_000)
        ok((await text('connect-codex')).includes('the remote name could not be resolved'), `motivo: ${await text('connect-codex')}`)
        await both('conectar-ia-falhou')
        await click('connect-claude-go')
        await until(`${tid('connect-claude-go')}?.innerText === ${JSON.stringify(T('cmp.ai.installing'))}`, 'baixando')
        await shot('conectar-ia-baixando')
        await until(`${tid('connect-claude-go')}?.innerText === ${JSON.stringify(T('cmp.ai.waiting'))} && !!document.querySelector('.cai-more')`, 'aguardando o navegador', 20_000)
        await js(`document.querySelector('.cai-more').open = true`)
        await shot('conectar-ia-entrando')
        await until(`!${tid('connect-ai')}`, 'cartão some quando a IA fica pronta', 20_000)
        ok((await value('composer-input')) === 'Explique este projeto', 'o texto digitado se perdeu')
        await shot('conectar-ia-pronta')
        const calm = await refreshes()
        await js(`dispatchEvent(new Event('focus'))`)
        await sleep(300)
        ok((await refreshes()) === calm, 'com IA pronta, voltar à janela procurou de novo')
        scenario('claude-turn')
        await click('send')
        await until(`${all('msg-agent')}.length > 0 && !${tid('working-pill')}`, 'resposta', 20_000)
        await until(`!!document.querySelector('[data-testid=turn-time-split]')`, 'tempo da resposta')
        await both('resposta-pronta')
        await settle()
        const chat = await js('location.hash')
        const splits = await js(`${all('turn-time-split')}.length`)
        const said = await js(`${all('msg-agent')}.length`)
        scenario('claude-interrupt')
        await type('composer-input', 'Conte de 1 a 300 por extenso, um número por linha.')
        await click('send')
        await until(`${all('msg-agent')}.length > ${said} && !!${tid('stop')}`, 'texto chegando e botão Parar', 20_000)
        await click('stop')
        await until(`!${tid('working-pill')} && !!document.querySelector('.tl-end')`, 'resposta parada', 20_000)
        await shot('resposta-parada')
        ok((await js(`${all('turn-time-split')}.length`)) === splits, 'uma resposta parada diz que respondeu')
        await settle()
        // Installed by hand while the app was open: coming back to the window is enough.
        move('', 'off-')
        await go('#/novo', 'composer-input')
        await restart()
        await until(`!!${tid('connect-claude')}`, 'cartão de novo', 15_000)
        await go(chat, 'composer-input')
        await until(`${tid('send')}?.title === ${JSON.stringify(T('cmp.noProvider'))}`, 'conversa sem IA', 15_000)
        await focus('composer-input')
        key('Enter')
        await sleep(300)
        ok((await js('location.hash')) === chat, 'Enter na caixa vazia saiu da conversa')
        await type('composer-input', 'Oi')
        await click('send')
        await until(`location.hash === '#/configuracoes/provedores'`, 'com texto, Enviar leva a Provedores')
        await go('#/novo', 'composer-input')
        installer('claude', 'process.exit(93)')
        await click('connect-claude-go')
        await until(`!!${tid('connect-claude')}?.querySelector('.cai-help')`, 'instalador bloqueado', 15_000)
        ok((await text('connect-claude')).includes('Node.js'), 'o comando não diz que precisa do Node.js')
        await both('conectar-ia-bloqueado')
        fs.writeFileSync(path.join(BIN, '.signed-out'), '1')
        for (const n of ['claude', 'claude.cmd']) fs.renameSync(path.join(BIN, `off-${n}`), path.join(BIN, n))
        await js(`dispatchEvent(new Event('focus'))`)
        await until(`${tid('connect-claude-go')}?.innerText === ${JSON.stringify(T('providers.acct.signIn'))}`, 'instalado por fora: Entrar', 15_000)
        await shot('conectar-ia-instalado-por-fora')
        ok(!(await js(`!!document.querySelector('.cai-fail')`)), 'a falha antiga ficou no cartão')
        move('off-', '')
        await js(`dispatchEvent(new Event('focus'))`)
        await until(`!${tid('connect-ai')}`, 'voltar à janela achou a IA', 15_000)
        // Enter while the app still looks for the AIs: the message goes by itself once one is found.
        fs.rmSync(path.join(BIN, '.signed-out'), { force: true })
        fake('opencode', 'setTimeout(() => {}, 5000)')
        fs.writeFileSync(slow, '')
        await go('#/novo', 'composer-input')
        await restart()
        await until(`${tid('connect-ai')}?.innerText === ${JSON.stringify(T('cmp.ai.checking'))}`, 'procurando de novo')
        for (const n of ['opencode', 'opencode.cmd']) fs.rmSync(path.join(BIN, n), { force: true })
        scenario('claude-turn')
        await type('composer-input', 'Oi, cheguei cedo')
        await focus('composer-input')
        key('Enter')
        await sleep(200)
        ok((await value('composer-input')) === 'Oi, cheguei cedo', 'Enter cedo demais apagou o texto')
        await shot('enter-antes-de-achar-ia')
        await until(`location.hash !== '#/novo' && ${all('msg-agent')}.length > 0 && !${tid('working-pill')}`, 'a mensagem foi sozinha quando a IA apareceu', 25_000)
        await settle()
      } finally {
        move('off-', '')
        fs.rmSync(slow, { force: true })
        fs.rmSync(path.join(BIN, '.signed-out'), { force: true })
        await api('/api/providers/refresh', { method: 'POST', body: '{}' })
      }
    })

    await step('compositor-sem-microfone', async () => {
      await openConv(CONV.md)
      ok(!(await js(`!!${tid('mic')}`)), 'o botão de microfone voltou ao compositor')
      // Feedback: a taller box (three lines before typing) that grows further before it scrolls.
      const box = await js(`(() => { const e = ${tid('composer-input')}, cs = getComputedStyle(e); return { h: e.getBoundingClientRect().height, lh: parseFloat(cs.lineHeight), max: cs.maxHeight } })()`)
      ok(box.h >= box.lh * 2.9, `caixa baixa: ${JSON.stringify(box)}`)
      await shot('compositor-mais-alto-sem-faixa-git')
    })

    await step('chave-na-caixa', async () => {
      const KEY = `sk-proj-${'a1B2c3D4'.repeat(4)}`
      const c = await newConv('Chave na caixa')
      await openConv(c)
      await type('composer-input', `Teste o acesso com ${KEY}`)
      await until(`!!${tid('secret-notice')}`, 'aviso de chave na caixa')
      ok((await text('secret-notice')).includes(T('cmp.key.title')), await text('secret-notice'))
      await shot('chave-na-caixa')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('chave-na-caixa-claro')
      nativeTheme.themeSource = 'dark'
      // Closed: not asked again about the same key, still asked about another; and it never holds a send back.
      await js(`${tid('secret-notice')}.querySelector('.cb-dismiss').click()`)
      await until(`!${tid('secret-notice')}`, 'aviso fechado')
      await wc.insertText(' agora')
      await sleep(400)
      ok(!(await js(`!!${tid('secret-notice')}`)), 'a mesma chave foi avisada de novo')
      await wc.insertText(' e a senha: Tr0vao!azul')
      await until(`!!${tid('secret-notice')}`, 'aviso da outra chave')
      // Typed on and corrected, it is still about to be sent; back from another chat too.
      await wc.insertText('9')
      await sleep(300)
      key('Backspace')
      await sleep(300)
      ok(await js(`!!${tid('secret-notice')}`), 'o aviso sumiu ao corrigir a senha')
      await openConv(await newConv('Outro chat'))
      await openConv(c)
      await until(`!!${tid('secret-notice')}`, 'aviso de volta com a senha ainda na caixa')
      const sent = () => posts.filter((p) => p.type === 'message.send' && p.payload.text.includes('Tr0vao!azul')).length
      const before = sent()
      key('Enter')
      await until(`${tid('composer-input')}.value === '' && !${tid('secret-notice')}`, 'Enter enviou com o aviso aberto')
      ok(sent() === before + 1, 'a mensagem não foi')
      await turnDone(c)
    })

    await step('arquivo-de-chaves-estragado', async () => {
      allow = { net: /ERR_BLOCKED_BY_CLIENT|ERR_FAILED|ERR_CONNECTION|ERR_SOCKET_NOT_CONNECTED|ERR_EMPTY_RESPONSE/, console: /net::ERR_|Failed to (load resource|fetch)|401/, http: /^(401|503) / }
      const reload = async () => {
        const loaded = new Promise((r) => wc.once('did-finish-load', r))
        wc.reload()
        await loaded
        await until(`!!${tid('shell')} && !${tid('offline-band')}`, 'página de volta', 15_000)
      }
      await stopEngine(engine)
      for (const f of ['keys.json', 'connectors.json']) fs.writeFileSync(path.join(HOME, f), Buffer.alloc(80))
      await startApp()
      await reload()
      await until(`!!${tid('band-lost-keys')} && !!${tid('band-lost-connectors')}`, 'avisos dos arquivos estragados', 10_000)
      await shot('arquivo-de-chaves-estragado')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('arquivo-de-chaves-estragado-claro')
      nativeTheme.themeSource = 'dark'
      for (const k of ['keys', 'connectors']) await js(`${tid(`band-lost-${k}`)}.querySelector('button').click()`)
      await reload()
      await sleep(500)
      ok(!(await js(`!!${tid('band-lost-keys')} || !!${tid('band-lost-connectors')}`)), 'o aviso fechado voltou')
      ok(fs.readdirSync(HOME).filter((f) => /^(keys|connectors)\.json\.unreadable-/.test(f)).length === 2, 'os arquivos estragados não foram guardados')
      tookOwn = true
    })

    // --- the browser window: no preload, the token in the address, fake voice ---
    const voiceWin = await makeWindow({ label: 'navegador', prelude: PRELUDE + '\n' + VOICE, prefs: { partition: 'voz' } })
    const desk = wc
    on(voiceWin)
    await voiceWin.loadURL(`${BASE}/#token=${TOKEN}`)
    await until(`!!${tid('shell')}`, 'janela do navegador abriu', 15_000)
    await width(W)
    await step('abrir-pasta-caminho', async () => {
      // No system window here: one path field, and a refusal says why.
      const folder = path.join(HOME, 'Loja física')
      fs.mkdirSync(folder)
      await go('#/novo', 'composer-input')
      await type('composer-input', 'texto digitado')
      key('K', [MOD]) // the command palette opens the same field
      await until(`!!document.querySelector('.goto-input')`, 'campo da paleta')
      await wc.insertText('abrir pasta')
      await until(`document.querySelector('.goto-list [role=option]')?.innerText.includes(${JSON.stringify(T('proj.openFolder'))})`, 'Abrir pasta na paleta')
      await shot('paleta-abrir-pasta')
      key('Enter')
      await until(`!!${tid('folder-path')}`, 'campo do caminho')
      await type('folder-path', path.join(HOME, 'nada'))
      await click('folder-submit')
      await until(`${tid('folder-error')}?.innerText === ${JSON.stringify(T('error.folder_missing'))}`, 'pasta inexistente recusada')
      await shot('abrir-pasta-caminho')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('abrir-pasta-caminho-claro')
      nativeTheme.themeSource = 'dark'
      await js(`${tid('folder-path')}.select()`)
      await type('folder-path', `"${folder}"`)
      await click('folder-submit')
      await until(`!${tid('folder-dialog')} && ${tid('open-folder')}?.innerText.trim() === 'Loja física'`, 'a pasta virou o projeto')
      ok((await value('composer-input')) === 'texto digitado', 'texto perdido')
      await js(`${tid('composer-input')}.select()`)
      wc.delete()
      await click('draft-no-project')
    })

    await step('ler-em-voz-alta', async () => {
      await openConv(CONV.md)
      const read = async () => {
        await hover('msg-agent'), await click('msg-read', -1)
        await until(`!!${tid('reading-bar')}`, 'barra de leitura')
      }
      await read()
      const utts = await js(`window.__voiceLog.utts.map((u) => ({ lang: u.lang, n: u.text.length }))`)
      ok(utts.length > 0 && utts.every((u) => u.lang === 'pt-BR' && u.n <= 200), `falas: ${JSON.stringify(utts)}`)
      ok((await text('reading-bar')).includes(T('voice.reading', { agent: 'Ana' })), `barra: ${await text('reading-bar')}`)
      await shot('leitura-barra')
      const cancels = () => js('window.__voiceLog.cancels')
      let n = await cancels()
      await click('reading-stop')
      await until(`!${tid('reading-bar')}`, 'Parar fechou a barra')
      ok((await cancels()) > n, 'Parar não cancelou a fala')
      // A new send stops it.
      const c = await newConv('Leitura')
      scenario('claude-two-turns')
      await openConv(c)
      await sendText('Responda só: um')
      await turnDone(c)
      await settle()
      await read()
      n = await cancels()
      scenario('claude-resume')
      await sendText('Responda só: dois')
      await until(`!${tid('reading-bar')}`, 'um envio parou a leitura')
      ok((await cancels()) > n, 'o envio não cancelou a fala')
      await turnDone(c)
      await settle()
      // A new turn in the conversation being read stops it.
      await read()
      n = await cancels()
      scenario('claude-resume')
      await cmd('message.send', { conversationId: c, messageId: randomUUID(), text: 'Outra?' })
      await until(`!${tid('reading-bar')}`, 'um turno novo parou a leitura', 15_000)
      ok((await cancels()) > n, 'o turno novo não cancelou a fala')
      await turnDone(c)
      await settle()
      // No voice in the app's language: the install text.
      await js(`window.__voices = [{ name: 'English', lang: 'en-US', localService: true, default: true, voiceURI: 'en' }]`)
      await hover('msg-agent'), await click('msg-read', -1)
      const want = process.platform === 'darwin' ? T('voice.noLangVoiceMac') : T('voice.noLangVoice')
      await until(`document.body.innerText.includes(${JSON.stringify(want)})`, 'aviso para instalar a voz')
    })

    on(BrowserWindow.fromWebContents(desk))

    await step('abas-e-tela-dividida', async () => {
      const a = await newConv('Aba um'), b = await newConv('Aba dois')
      await openConv(a)
      await until(`${tid('conv-header-title')}?.innerText.includes('Aba um')`, 'aba um aberta')
      await openConv(b)
      await until(`${tid('conv-header-title')}?.innerText.includes('Aba dois')`, 'aba dois aberta')
      await js('document.activeElement?.blur()')
      key('\\', [MOD])
      await until(`!!${tid('pane-2')} && ${tid('pane-2')}.innerText.includes('Aba um')`, 'tela dividida com a aba um')
      ok(await visible('pane-2') && (await js(`${all('composer-input')}.length`)) === 2, 'duas conversas, cada uma com a sua caixa')
      await shot('abas-dividida')
      key('\\', [MOD])
      await until(`!${tid('pane-2')}`, 'divisão fechada')
    })

    await step('contas', async () => {
      // Created by command: in this tour the CLIs are fakes, so no sign-in is started (it would spawn one).
      await cmd('account.create', { accountId: 'acc-trabalho', provider: 'claude', label: 'Trabalho' })
      await js(`location.hash = '#/configuracoes/provedores'`)
      // As in production: each login is a row of the list (Claude's default, then the Trabalho account right under it).
      await until(`!!${tid('provider-claude')} && ${tid('account-acc-trabalho')}?.innerText.includes('Trabalho')`, 'a conta Trabalho na lista, como linha própria')
      ok(await js(`${tid('provider-claude')}.nextElementSibling === ${tid('account-acc-trabalho')}`), 'a conta Trabalho logo abaixo do Claude')
      await shot('provedores')
      await js(`${tid('account-acc-trabalho')}.querySelector('.prov-row-select').click()`)
      await until(`${tid('acc-rename')}?.value === 'Trabalho'`, 'a conta Trabalho aberta ao lado')
      ok(await js(`!!${tid('acc-add-claude')} && !!${tid('acc-signin')}`), '"Adicionar outra conta" e o login da conta')
      ok((await text('provider-detail')).includes(T('providers.account')), 'a linha Conta do login')
      await shot('contas')
      // One sign-in flow up to the CLI's login: Adicionar outra conta → Rótulo → "Continuar para o login" (not pressed: the
      // CLIs of this tour are fakes, a login would spawn one).
      await click('acc-add-claude')
      await until(`!!${tid('acc-new')} && !!${tid('acc-new')}.querySelector('input')`, 'Adicionar provedor com o Claude escolhido')
      ok((await text('acc-new')).includes(T('providers.toSignIn')), 'o botão segue para o login')
      await shot('provedor-login')
      await clickText(T('common.back'), tid('acc-new'))
      await until(`!!${tid('providers-add-cancel')}`, 'a escolha do provedor')
      ok(await js(`${tid('prov-option-claude')}?.getAttribute('aria-checked') === 'true'`), 'o Claude marcado na escolha')
      await click('providers-add-cancel')
      await until(`!${tid('acc-new')}`, 'Adicionar provedor fechado')

      // Toggle off/on default provider + "Ligar" banner in chat.
      await click('provider-enabled-claude')
      await until(`${tid('provider-enabled-claude')}?.getAttribute('aria-checked') === 'false'`, 'Claude desligado na lista')
      await openConv(CONV.md)
      await until(`!!${tid('provider-band')} && !!${tid('provider-enable-btn')}`, 'faixa de provedor desligado com botão Ligar')
      await click('provider-enable-btn')
      await until(`!${tid('provider-band')}`, 'botão Ligar religou o provedor')

      // Sign-in and sign-out on the extra account via the fake CLI, then remove + re-add.
      await js(`location.hash = '#/configuracoes/provedores'`)
      await until(`!!${tid('account-acc-trabalho')}`, 'conta Trabalho visível')
      await js(`${tid('account-acc-trabalho')}.querySelector('.prov-row-select').click()`)
      await until(`${tid('acc-rename')}?.value === 'Trabalho'`, 'conta Trabalho selecionada')
      await click('acc-signin')
      await until(`!!${tid('acc-signout')} && ${tid('provider-status')}?.innerText.includes('Max')`, 'login da conta Trabalho concluiu com plano Max', 15_000)
      await js('window.__confirm = window.confirm; window.confirm = () => true; 0')
      try {
        await click('acc-signout')
        await until(`!${tid('acc-signout')} && ${tid('provider-status')}?.innerText.includes(${JSON.stringify(T('providers.st.unauthenticated'))})`, 'logout da conta Trabalho concluiu', 15_000)
        await click('acc-delete')
        await until(`!${tid('account-acc-trabalho')}`, 'conta Trabalho removida')
        // Re-add an extra account via the UI flow (label -> submit -> signs in with fake CLI).
        await click('acc-add-claude')
        await until(`!!${tid('acc-new')} && !!${tid('acc-new')}.querySelector('input')`, 'formulário de nova conta aberto')
        await js(`(() => { const el = ${tid('acc-new')}.querySelector('input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, 'Trabalho'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
        await js(`${tid('acc-new')}.querySelector('button[type=submit]').click()`)
        await until(`!${tid('acc-new')} && document.querySelectorAll('[data-testid^="account-"]').length === 1 && document.querySelector('[data-testid^="account-"]')?.innerText.includes('Trabalho')`, 'conta readicionada sem duplicatas', 15_000)
      } finally {
        await js('window.__confirm && (window.confirm = window.__confirm); 0').catch(() => {})
      }
    })

    await step('provedor-binario', async () => {
      // Production's binary path: a custom executable per provider; an invalid one is a clear error, never a silent fallback.
      await go('#/configuracoes/provedores', 'providers')
      await js(`${tid('provider-claude')}.querySelector('.prov-row-select').click()`)
      await until(`!!${tid('provider-binary-input')} && !!${tid('provider-binary-path')}`, 'o campo do binário e o caminho que roda')
      const real = await text('provider-binary-path')
      ok(/fake|claude/i.test(real), `caminho completo mostrado (${real})`)
      await shot('provedor-binario')
      const bad = process.platform === 'win32' ? 'C:\\nao\\existe\\claude.exe' : '/nao/existe/claude'
      await type('provider-binary-input', bad)
      await js(`${tid('provider-binary-input')}.blur()`)
      await until(`${tid('provider-binary-error')}?.innerText.includes(${JSON.stringify(T('providers.pathErr.cli_path_missing', { path: bad }))})`, 'erro claro do binário inválido', 15_000)
      ok((await text('provider-status')).includes(T('providers.pathErr.cli_path_missing', { path: bad })), 'o status mostra o erro')
      await shot('provedor-binario-invalido')
      await js(`(() => { const el = ${tid('provider-binary-input')}; el.focus(); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); el.blur() })()`)
      await until(`!${tid('provider-binary-error')} && ${tid('provider-binary-path')}?.innerText === ${JSON.stringify(real)}`, 'vazio volta ao binário do PATH', 15_000)
    })

    await step('experimental', async () => {
      // The old address still opens Backup e sistema > Sistema.
      await go('#/configuracoes/experimental', 'set-diagnostico')
      await shot('experimental')
      await go('#/configuracoes/conversas', 'set-conversas')
      ok(await js(`!!${tid('set-promptSuggestionsEnabled')}`), 'Sugerir a próxima mensagem mora em Chats')
    })

    await step('servidores-adicionar', async () => {
      // Configurações > Servidores, with the desktop shell's server calls answered in this process. The pairing is real: this
      // tour's engine plays the server, a short code is redeemed over HTTP and its session then answers /api/health.
      const code = 'K7QF-2MXP'
      const db = new (require('node:sqlite').DatabaseSync)(path.join(HOME, 'engine.db'))
      db.exec('PRAGMA busy_timeout = 5000')
      db.prepare(`INSERT INTO pairing_codes (code_hash, role, expires_at, used_at) VALUES (?, 'owner', ?, NULL)`)
        .run(require('node:crypto').createHash('sha256').update(code.replace('-', '')).digest('hex'), Date.now() + 600_000)
      db.close()
      const servers = []
      const sessions = new Map()
      ipcMain.handle('desktop:envs-list', () => ({ current: 'local', items: servers }))
      ipcMain.handle('desktop:envs-pair', async (_e, link, name) => {
        const u = new URL(link)
        const r = await fetch(`${u.origin}/api/pair/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: u.hash.slice(1), deviceName: 'tour' }) })
        const b = await r.json().catch(() => null)
        if (!r.ok) return { ok: false, error: b?.error ?? 'failed' }
        const env = { id: 'srv-1', name: name || u.host, origin: u.origin, addedAt: Date.now() }
        sessions.set(env.id, /^ow_session=([\w-]+)/.exec(r.headers.getSetCookie()[0] ?? '')?.[1] ?? '')
        servers.push(env)
        return { ok: true, env }
      })
      ipcMain.handle('desktop:envs-status', async (_e, id) => {
        const env = servers.find((x) => x.id === id)
        const r = await fetch(`${env.origin}/api/health`, { headers: { cookie: `ow_session=${sessions.get(id)}` } })
        return r.ok ? 'online' : r.status === 401 ? 'unpaired' : 'offline'
      })
      ipcMain.handle('desktop:envs-remove', (_e, id) => (servers.splice(servers.findIndex((x) => x.id === id), 1), { ok: true }))
      try {
        await go('#/configuracoes/servidores', 'set-servers')
        ok(await js(`${tid('servers-guide')}?.href.endsWith('docs/user/servidor-remoto.md')`), 'o guia aparece, no idioma do app')
        await until(`!!${tid('servers-empty')}`, 'nenhum servidor ainda')
        await click('servers-add-open')
        await until(`!!${tid('servers-add-input')}`, 'o formulário de adicionar')
        await type('servers-add-input', 'aaaa bbbb')
        await until(`!!${tid('servers-add-address')}`, 'um código pede o endereço')
        await type('servers-add-address', new URL(BASE).host)
        await click('servers-add-submit')
        await until(`${tid('servers-add-error')}?.innerText.includes(${JSON.stringify(T('env.err.invalid_code'))})`, 'um código errado é recusado')
        await js(`(() => { const e = ${tid('servers-add-input')}; e.focus(); e.select() })()`)
        await wc.insertText(code) // replaces the wrong code
        await type('servers-add-name', 'VPS de teste')
        await click('servers-add-submit')
        await until(`${all('server-row')}.length === 1 && ${tid('server-row')}.innerText.includes('VPS de teste')`, 'o servidor na lista')
        await until(`${tid('server-status-srv-1')}?.innerText === ${JSON.stringify(T('env.status.online'))}`, 'o servidor no ar com a sessão pareada')
        ok(!(await js(`!!${tid('servers-add-form')}`)), 'o formulário fecha depois de parear')
        await shot('servidores-adicionar')
        // ends in 0: the script's value goes back over IPC, and a function cannot be cloned
        await js('window.__confirm = window.confirm; window.confirm = () => true; 0')
        await click('server-remove-srv-1')
        await until(`!!${tid('servers-empty')}`, 'o servidor removido')
      } finally {
        await js('window.__confirm && (window.confirm = window.__confirm); 0').catch(() => {})
        for (const c of ['list', 'pair', 'status', 'remove']) ipcMain.removeHandler(`desktop:envs-${c}`)
      }
    })

    await step('limite-troca', async () => {
      await cmd('account.create', { accountId: 'acc-trabalho', provider: 'claude', label: 'Trabalho' }) // refused if the last step made it: fine
      for (const end = Date.now() + 30_000; Date.now() < end && !(await state()).accounts.some((x) => x.label === 'Trabalho' && ['ok', 'unknown'].includes(x.login)); await sleep(200)); // its sign-in is checked first
      const c = await newConv('No limite')
      // The engine reads rests from the db; a settings change makes the page refetch the state (no reload: a hidden window
      // keeps its old frame after one).
      const db = new (require('node:sqlite').DatabaseSync)(path.join(HOME, 'engine.db'))
      db.exec('PRAGMA busy_timeout = 5000') // the engine writes too: wait for its turn instead of failing with "database is locked"
      db.prepare(`INSERT OR REPLACE INTO rests (provider, model, reason, until, at) VALUES ('claude', '', 'limit', ?, ?)`).run(Date.now() + 2 * 3_600_000, Date.now())
      db.close()
      await openConv(c)
      await cmd('settings.update', { continueCutTurns: false })
      await until(`!!${tid('limit-switch')} && ${tid('limit-switch')}.innerText.includes('Trabalho')`, 'banner com "Usar conta Trabalho"')
      // ponytail: no capture here (this hidden window does not repaint the banner a server event brought); the E1 tour's
      // e1-descanso shot shows it.
      try {
        await clickText(T('limit.useAccount', { label: 'Trabalho' }), tid('limit-switch'))
        await until(`!${tid('limit-switch')}`, 'a troca liberou o limite')
        // Like production: the switch changes this conversation only, never the agent.
        const st = await state()
        const conv = st.conversations.find((x) => x.id === c)
        ok(st.accounts.find((a) => a.id === conv?.accountId)?.label === 'Trabalho', `a conversa foi para a conta Trabalho: ${conv?.accountId}`)
        ok(!st.agents.find((a) => a.id === 'claude').accountId, 'o agente Claude não mudou de conta')
      } finally {
        // A failed switch must not leave Claude resting for 2h: every later step needs its turns.
        const db2 = new (require('node:sqlite').DatabaseSync)(path.join(HOME, 'engine.db'))
        db2.exec('PRAGMA busy_timeout = 5000')
        db2.prepare(`DELETE FROM rests WHERE provider = 'claude'`).run()
        db2.close()
        await cmd('agent.update', { agentId: 'claude', accountId: null }) // back to the default for the steps after
      }
    })

    await step('mensagem-de-outro-chat', async () => {
      const c = await newConv('Backend')
      scenario('claude-turn')
      await cmd('message.send', { conversationId: c, messageId: `m-${c}`, text: '[Do chat "Planejamento"]\nQual o formato da API de pedidos?' })
      await openConv(c)
      await until(`${tid('msg-from')}?.innerText.includes('Planejamento') && !${tid('msg-person')}.innerText.includes('[Do chat')`, 'etiqueta "do chat Planejamento" e o texto limpo')
      await shot('mensagem-de-outro-chat')
      await turnDone(c) // the next step changes the scenario: this turn's CLI must have read its own
    })

    await step('pergunta-opcoes-letras', async () => {
      await settle()
      const c = await newConv('Pergunta letras')
      await openConv(c)
      scenario('claude-ask-question')
      await sendText('Pergunte minha cor preferida: azul ou verde.')
      await until(`${all('question-option')}.length >= 2`, 'painel de pergunta com opções', 15_000)
      ok((await js(`${all('question-option')}[0]?.querySelector('.qa-num')?.textContent?.trim()`)) === 'A', 'primeira opção sem emblema "A"')
      await click('question-option', 1)
      await until(`!${tid('question')}`, 'pergunta respondida', 10_000)
      await turnDone(c)
      await settle()
    })

    await step('pergunta-espera-digitar', async () => {
      const asks = async (id) => Object.values((await snap(id).catch(() => null))?.attention ?? {}).some((a) => a.kind === 'question' && a.state === 'pending')
      /** Types word by word until the question is waiting and a few words more; returns what was typed. */
      const typeThrough = async (id) => {
        let typed = ''
        const word = async (w) => { typed += w, await wc.insertText(w), await sleep(120) }
        await focus('composer-input')
        for (let i = 0; i < 150 && !(await asks(id)); i++) await word(`m${i} `)
        ok(await asks(id), 'a pergunta não chegou')
        for (const w of ['resto ', 'da ', 'frase']) await word(w)
        ok((await value('composer-input')) === typed, `a frase se partiu: ${JSON.stringify(await value('composer-input'))}`)
        ok(!(await has('question')), 'a pergunta tomou a caixa no meio da frase')
        return typed
      }
      const c = await newConv('Pergunta no meio da frase')
      await openConv(c)
      scenario('claude-ask-question 0.5')
      await sendText('Pergunte minha cor preferida.')
      const typed = await typeThrough(c)
      await shot('pergunta-espera-digitar')
      await until(`!!${tid('question')}`, 'a pergunta aparece quando a pessoa para', 5000)
      ok((await value('composer-input')) === '', 'a pergunta abriu com o rascunho como resposta')
      ok(!sent('attention.answer').length, 'a frase foi enviada como resposta')
      // Once on screen it stays, even while the answer is typed.
      await type('composer-input', 'roxo')
      ok(await has('question'), 'escrever a resposta escondeu a pergunta')
      await click('question-option', 1)
      await until(`!${tid('question')}`, 'pergunta respondida', 10_000)
      ok((await value('composer-input')) === typed, 'o rascunho não voltou')
      await turnDone(c)
      await settle()
      // Sent before the question shows: it waits in line, whatever the key (a steer would end the turn and the question).
      for (const go of [() => key('Enter', [MOD]), () => press('send')]) {
        const c2 = await newConv('Envio com pergunta à espera')
        await openConv(c2)
        scenario('claude-ask-question 0.5')
        await sendText('Pergunte minha cor preferida.')
        const typed2 = await typeThrough(c2)
        await go()
        await until(`!!${tid('question')}`, 'a pergunta aparece depois do envio', 5000)
        const p = sent('message.send').find((x) => x.payload.conversationId === c2 && x.payload.text === typed2)?.payload
        ok(p?.mode === 'queue' && !p.restart, `o envio não foi para a fila: ${JSON.stringify(p)}`)
        let s = await snap(c2)
        for (const end = Date.now() + 5000; !s.queue.some((x) => x.state === 'queued') && Date.now() < end; s = await snap(c2)) await sleep(50) // the box shows it before the engine has it
        ok(await asks(c2) && s.turn, 'o envio encerrou o turno e a pergunta')
        const row = s.queue.find((x) => x.state === 'queued')
        ok(row, `a mensagem não está na fila: ${JSON.stringify({ queue: s.queue, turn: s.turn?.state })}`)
        await cmd('delivery.cancel', { deliveryId: row.deliveryId })
        await click('question-option', 1)
        await until(`!${tid('question')}`, 'pergunta respondida', 10_000)
        await turnDone(c2)
        await settle()
      }
    })

    await step('lateral-redimensiona', async () => {
      await js(`location.hash = '#/'`), await until(`!!${tid('sidebar')}`, 'lateral')
      const width = () => js(`Math.round(${tid('sidebar')}.getBoundingClientRect().width)`)
      const w0 = await width()
      const drag = (dx) => js(`(() => { const r = ${tid('sidebar')}.querySelector('.resizer'), b = r.getBoundingClientRect(), x = b.left + 3
        r.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: x }))
        r.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x + ${dx} }))
        r.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x + ${dx} })) })()`)
      await drag(80)
      ok((await width()) === w0 + 80, `arrastar 80px: ${w0} -> ${await width()}`)
      await drag(1000)
      ok((await width()) === 420, `o máximo segura em 420px: ${await width()}`)
      wc.reload(), await sleep(300), await until(`!!${tid('sidebar')}`, 'lateral depois de recarregar')
      ok((await width()) === 420, 'a largura volta depois de recarregar')
      await js(`${tid('sidebar')}.querySelector('.resizer').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      ok((await width()) === w0, `clique duplo volta ao padrão: ${await width()}`)
    })

    await step('rotinas', async () => {
      await click('nav-routines')
      await until(`location.hash === '#/rotinas' && !!${tid('routines')}`, 'ícone do rodapé abre tarefas agendadas')
      await shot('rotinas-vazio') // no routine yet: the template cards
      await click('routine-new'), await until(`!!${tid('routine-form')}`, 'formulário da rotina')
      await wc.insertText('Resumo da manhã') // the name field takes focus
      await js(`document.querySelector('[data-testid=routine-form] textarea').focus()`), await wc.insertText('Responda só: ok')
      await shot('rotina-editor')
      await click('routine-kind-custom')
      await until(`!!${tid('routine-cron')}`, 'campo de cron')
      await js(`${tid('routine-cron')}.select()`), await wc.insertText('banana')
      await until(`${tid('routine-save')}.disabled && document.body.innerText.includes(${JSON.stringify(T('error.bad_schedule'))})`, 'cron inválido recusado na hora')
      await js(`${tid('routine-cron')}.select()`), await wc.insertText(FAR_CRON)
      await until(`!${tid('routine-save')}.disabled`, 'cron válido')
      await js(`${tid('routine-check-command')}.focus()`), await wc.insertText('node verificar.cjs')
      await click('routine-check-give')
      await js(`${tid('routine-check')}.scrollIntoView({ block: 'center' })`)
      await shot('rotinas-form')
      await js(`${tid('routine-save')}.click(); ${tid('routine-save')}.click()`) // a double click makes one
      // A new routine opens straight in its flow editor: trigger + one agent.
      await until(`!!${tid('flow-editor')} && ${all('flow-node')}.length === 2`, 'editor do fluxo com gatilho e agente')
      for (const k of ['approval', 'notify']) { // '+ Adicionar passo' at the end of the flow
        await click('flow-add'), await until(`!!${tid('flow-add-' + k)}`, 'menu de adicionar'), await click('flow-add-' + k)
        await until(`!!${tid('flow-inspector')}`, 'o passo novo abre na edição')
      }
      await until(`${all('flow-node')}.length === 4 && ${tid('flow-save')}.innerText.includes(${JSON.stringify(T('flow.saved'))})`, 'quatro nós, salvos sozinhos')
      const r = (await state()).routines.find((x) => x.name === 'Resumo da manhã')
      ok((await state()).routines.filter((x) => x.name === r.name).length === 1, 'clique duplo criou duas rotinas')
      ok(JSON.stringify(r.steps.map((x) => x.kind)) === '["agent","approval","notify"]', `passos salvos: ${JSON.stringify(r.steps)}`)
      await shot('fluxo-editor')
      scenario('claude-turn')
      await click('flow-run')
      ok(!(await js(`!!document.querySelector('[data-testid=conv-row][href$="${encodeURIComponent(r.conversationId)}"]')`)), 'a conversa da rotina não aparece entre os chats')
      await until(`!!${tid('flow-approve')}`, 'o agente terminou e a aprovação espera no nó', 20_000)
      await click('flow-approve')
      await until(`${all('flow-run-chip')}[0]?.dataset.state === 'done'`, 'execução concluída', 15_000)
      await shot('fluxo-executado')
      await js(`location.hash = '#/rotinas'`), await until(`${all('routine')}.some((x) => x.innerText.includes('Resumo da manhã'))`, 'cartão na lista')
      await shot('rotinas-lista')
      // Calendário: the run that just finished and the next planned ones, in this week.
      // The check before a scheduled run: tested by hand (no AI), its answers in the list and in the history.
      ok(r.check?.command === 'node verificar.cjs' && r.check.give, `verificação salva: ${JSON.stringify(r.check)}`)
      const checkCwd = (await state()).conversations.find((c) => c.id === r.conversationId).cwd
      fs.writeFileSync(path.join(checkCwd, 'verificar.cjs'), `console.log('Nenhum pedido novo desde ontem.'); process.exitCode = 1`)
      await js(`${all('routine')}.find((x) => x.innerText.includes('Resumo da manhã')).querySelector('.rt-name').click()`)
      await until(`!!${tid('routine-check-test')}`, 'verificação no formulário')
      await click('routine-check-test')
      await until(`${tid('routine-check-result')}?.innerText.includes('Nenhum pedido novo')`, 'teste da verificação', 15_000)
      await js(`${tid('routine-check')}.scrollIntoView({ block: 'center' })`)
      await shot('rotina-verificacao')
      key('Escape')
      // Checks of scheduled times, and a command that came with a restored copy, as the engine writes them.
      const now = Date.now(), db = new (require('node:sqlite').DatabaseSync)(path.join(HOME, 'engine.db'))
      db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(JSON.stringify({ ...r.check, off: now, log: [{ state: 'failed', why: 'exit', code: 7, n: 1, from: now + 2, at: now + 2, text: 'sem acesso' },
        { state: 'skipped', code: 1, n: 14, from: now - 9e6, at: now + 1 }] }), `routine.check:${r.id}`)
      db.close()
      await cmd('routine.update', { routineId: r.id, quiet: true })
      await until(`${tid('routine-check-last')}?.innerText.includes('7')`, 'o cartão diz por que a IA não rodou')
      await shot('rotina-verificacao-cartao')
      await js(`${all('routine')}.find((x) => x.innerText.includes('Resumo da manhã')).querySelector('.rt-name').click()`)
      await until(`!!${tid('routine-check-allow')}`, 'comando de uma cópia pede a liberação')
      await js(`${tid('routine-check')}.scrollIntoView({ block: 'center' })`)
      await shot('rotina-verificacao-liberar')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('rotina-verificacao-liberar-claro')
      nativeTheme.themeSource = 'dark'
      await click('routine-check-allow')
      await until(`!${tid('routine-check-allow')}`, 'comando liberado')
      key('Escape')
      await js(`location.hash = '#/rotinas/${encodeURIComponent(r.id)}'`)
      await until(`${all('flow-check-chip')}.length === 2`, 'verificações no histórico')
      await shot('rotina-verificacao-historico')
      await js(`location.hash = '#/rotinas'`), await until(`!!${tid('routines')}`, 'lista')
      await click('rt-view-week')
      await until(`!!document.querySelector('[data-testid=rt-week] .cal-chip[data-state=done]')`, 'execução no calendário')
      await shot('rotinas-calendario')
      await click('rt-view-month')
      await shot('rotinas-calendario-mes')
    })

    await step('bots', async () => {
      // On by default: with no bot the page leads to the gallery, which creates one (an agent with a persona) and shows it among the person's own.
      ok(await js(`!!document.querySelector('[data-testid=nav-bots]')`), 'bots ligados por padrão')
      await js(`localStorage.setItem('openwizard.bots', '1'); location.hash = '#/bots'`)
      await win.reload()
      await until(`!!${tid('bots')} && !!document.querySelector('[data-testid=nav-bots]')`, 'página de bots')
      if (!(await state()).agents.some((a) => a.persona && !a.archived)) {
        await until(`!!${tid('bots-empty')}`, 'estado vazio leva à galeria')
        ok(!(await has('bots-search')), 'busca apareceu sem bots')
        await shot('bots-vazio')
        await click('bots-tab-channels')
        await until(`!!${tid('channels-need-bots')}`, 'sem bots, a aba de canais leva à galeria')
        ok(!(await has('channel-new')) && !(await has('channel-form')), 'dá para abrir um canal que não tem como ser criado')
        await shot('bots-canais-sem-bots')
        await click('bots-tab-yours')
        await until(`!!${tid('bots-open-gallery')}`, 'de volta a Seus bots')
        await click('bots-open-gallery')
      } else await click('bot-new')
      await until(`location.hash === '#/bots/galeria' && !!${tid('bot-tpl-reviewer')}`, 'galeria aberta')
      ok(await js(`${tid('bots-tab-gallery')}.getAttribute('aria-current') === 'page' && !document.querySelector('.bot-card-own')`), 'os bots da pessoa aparecem na galeria')
      await shot('bots-galeria')
      await click('bot-tpl-reviewer')
      await until(`!!${tid('bot-form')}`, 'formulário do bot')
      await js(`document.querySelector('[data-testid=bot-shapes] button:nth-child(2)').click(); document.querySelector('[data-testid=bot-form]').scrollIntoView()`)
      await until(`document.querySelector('[data-testid=bot-shapes] button:nth-child(2)').getAttribute('aria-pressed') === 'true'`, 'escolhe a forma')
      await shot('bots-form')
      await js(`(() => { const el = document.querySelector('[data-testid=bot-ai]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'claude'); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      // The connection drops with the bot made and only the answer lost, then its chat fails: Criar again finishes that bot, not a second one.
      allow = { net: /ERR_BLOCKED_BY_CLIENT|ERR_FAILED/, console: /net::ERR_|Failed to (load resource|fetch)/ }
      const botsBefore = (await state()).agents.length
      lose = (p, m) => m === 'POST' && p === '/api/commands'
      await click('bot-create')
      await until("!!document.querySelector('[data-testid=bot-form] .pop-error')", 'erro sem resposta do motor')
      lose = null
      ok((await state()).agents.length === botsBefore + 1, 'o bot foi criado, só a resposta se perdeu')
      await sleep(600) // past the double-click guard
      const seen = new Set()
      block = (p, m) => m === 'POST' && p === '/api/commands' && (seen.add(posts.at(-1)?.type), seen.has('conversation.create'))
      await click('bot-create')
      await until("document.querySelector('[data-testid=bot-form]').getAttribute('aria-busy') !== 'true' && !!document.querySelector('[data-testid=bot-form] .pop-error')", 'erro ao criar a conversa do bot')
      block = null
      await sleep(600) // past the double-click guard
      await click('bot-create')
      await until(`location.hash.startsWith('#/bots/ver/') && !!document.querySelector('.bot-card-own[data-wanted] .bot-card-open:focus')`, 'o bot novo aparece em Seus bots, com o foco')
      ok(!(await has('bot-form')), 'o formulário continuou aberto')
      ok((await state()).agents.length === botsBefore + 1, 'tentar de novo criou outro bot')
      await shot('bots-novo-nos-seus')
      key('Enter')
      await until(`/^#\\/c\\//.test(location.hash)`, 'conversa do bot aberta')
      await sleep(500)
      await shot('bots-conversa')
      await js(`location.hash = '#/bots'`)
      await until(`document.querySelectorAll('.bot-card-own').length > 0 && !${tid('bot-tpl-dev')}`, 'seus bots, sem a galeria')
      await shot('bots-seus')
      // Channel: a second bot, then a channel in a project led by the first one (hat) with the other as member.
      await go('#/bots/galeria', 'bot-tpl-dev')
      await click('bot-tpl-dev')
      await until(`!!${tid('bot-form')}`, 'formulário do segundo bot')
      await js(`(() => { const el = document.querySelector('[data-testid=bot-ai]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'claude'); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await click('bot-create')
      await until(`!!document.querySelector('.bot-card-own[data-wanted]')`, 'segundo bot em Seus bots')
      await js(`document.querySelector('.bot-card-own[data-wanted] .bot-card-open').click()`)
      await until(`location.hash.startsWith('#/c/')`, 'segundo bot aberto')
      const theoConv = decodeURIComponent((await js('location.hash')).slice(4))
      await cmd('project.create', { projectId: randomUUID(), name: 'site', conversationId: theoConv })
      await js(`location.hash = '#/bots'`)
      await until(`!!${tid('bots-tab-channels')}`, 'aba de canais')
      await click('bots-tab-channels')
      await until(`!!${tid('channel-new')}`, 'seção de canais')
      await click('channel-new')
      await until(`!!${tid('channel-form')}`, 'formulário do canal')
      await js(`(() => { const f = document.querySelector('[data-testid=channel-form]');
        const set = (el, v) => { Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) };
        set(f.querySelector('input[type=text], input:not([type])'), 'lançamento-site')
        const sel = [...f.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value)); if (sel) set(sel, [...sel.options].find((o) => o.value).value)
        f.querySelectorAll('[data-testid^=channel-bot-] input, input[data-testid^=channel-bot-]').forEach((c) => { if (!c.checked) c.click() }) })()`)
      await sleep(200)
      await shot('canal-form')
      await click('channel-create')
      await until(`location.hash.startsWith('#/c/') && !!${tid('timeline')}`, 'canal aberto')
      await sleep(400)
      ok(!(await has('channel-activity')) && !(await has('channel-agents')), 'caixas acima do chat voltaram')
      await shot('canal')
      // Seed real handoff + tool call + context usage + worker sub-chat, then open the Execution Tree panel.
      const chLeaderId = decodeURIComponent((await js('location.hash')).slice(4))
      const chSt = await state()
      const chLeader = chSt.conversations.find((c) => c.id === chLeaderId)
      const chMembers = chLeader?.channel ? (JSON.parse(chLeader.channel).members ?? []) : []
      const chMemberId = chMembers[0]
      const chMember = chSt.conversations.find((c) => c.id === chMemberId)
      ok(!!chLeader && !!chMember, 'canal criado sem líder ou membro no estado')
      const chWorkerId = randomUUID()
      await cmd('conversation.create', {
        conversationId: chWorkerId,
        agentId: chMember.agentId,
        projectId: chLeader.projectId,
        channel: JSON.stringify({ worker_of: chMemberId, task: 'Auditar performance do checkout' }),
      })
      scenario('claude-read-tool')
      await cmd('message.send', {
        conversationId: chMemberId,
        messageId: randomUUID(),
        text: '[Do chat "# lançamento-site"]\nRevisar acessibilidade do formulário',
      })
      for (const end = Date.now() + 15_000; Date.now() < end; await sleep(100)) {
        if ((await snap(chMemberId)).turns.some((t) => t.state === 'completed')) break
      }
      await settle()
      scenario('claude-turn')
      // Sub-Agents/Tree panel and channel header button were removed; channel roster and subagent cards stay.
      ok(!(await has('channel-tree-btn')), 'botão da árvore no cabeçalho do canal ainda existe')
      // @-mentions in the channel composer: typing '@' opens the popover listing Theo, Enter inserts '@Theo '.
      await type('composer-input', '@')
      await until(`!!${tid('mention-pop')} && ${tid('mention-pop')}.innerText.includes('Theo')`, 'menu de menções lista Theo')
      const theoIdx = await js(`[...${tid('mention-pop')}.querySelectorAll('[role=option]')].findIndex((o) => o.innerText.includes('Theo'))`)
      ok(theoIdx >= 0, 'Theo não está nas opções de menção')
      for (let k = 0; k < theoIdx; k++) key('Down')
      await until(`${tid('mention-pop')}?.querySelector('[aria-selected="true"]')?.innerText.includes('Theo')`, 'Theo selecionado nas menções')
      await shot('mencao')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(150)
      await shot('mencao-claro')
      await js(`delete document.documentElement.dataset.theme`)
      key('Enter')
      await until(`(${tid('composer-input')}?.value ?? '').startsWith('@Theo ')`, 'Enter inseriu "@Theo "')
      await js(`(() => { const e = ${tid('composer-input')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await until(`(${tid('composer-input')}?.value ?? '') === ''`, 'caixa limpa após menção')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(200)
      await shot('canal-claro')
      await js(`location.hash = '#/bots'`)
      await until(`!!${tid('bots')}`, 'bots no claro')
      await sleep(300)
      await shot('bots-claro')
      await js(`history.back()`)
      await until(`location.hash.startsWith('#/c/')`, 'volta ao canal')
      await js(`delete document.documentElement.dataset.theme`)
      // Another direct chat with a bot from its group's "+": a new conversation opens.
      const before = await js('location.hash')
      await click('bot-new-chat')
      await until(`location.hash.startsWith('#/c/') && location.hash !== ${JSON.stringify(before)}`, 'novo chat com o bot')
      await js(`localStorage.removeItem('openwizard.bots')`)
    })

    await step('bot-excluir', async () => {
      // Owner rule: a bot lives in its project. Removing it from the project deletes it for good; "Desfazer" brings it back.
      const st0 = await state()
      const src = st0.agents.find((a) => a.persona && !a.archived)
      ok(!!src, 'nenhum bot para copiar a persona')
      const atlas = randomUUID(), atlasConv = randomUUID(), proj = randomUUID()
      await cmd('agent.create', { agentId: atlas, name: 'Atlas', provider: 'claude', persona: src.persona })
      await cmd('conversation.create', { conversationId: atlasConv, agentId: atlas })
      await cmd('project.create', { projectId: proj, name: 'atlas-proj', conversationId: atlasConv })
      await js(`localStorage.setItem('openwizard.bots', '1'); location.hash = '#/bots'`)
      await until(`!!${tid('bot-delete-' + atlas)}`, 'Atlas na lista com "Remover do projeto"')
      await js('window.__confirm = window.confirm; window.confirm = () => true; 0')
      try { await click('bot-delete-' + atlas) } finally { await js('window.__confirm && (window.confirm = window.__confirm); 0') }
      await until(`!${tid('bot-delete-' + atlas)}`, 'Atlas some da lista')
      await until(`!!${tid('toast-undo')}`, 'aparece "Desfazer"')
      ok((await state()).conversations.some((c) => c.id === atlasConv && c.projectId === proj), 'a conversa do Atlas continua no projeto')
      ok(!(await js(`[...document.querySelectorAll('.sidebar, nav, aside')].some((e) => e.innerText.includes('Atlas\\nRevisor'))`)), 'Atlas ainda aparece como bot na lateral')
      await shot('bot-excluido')
      await click('toast-undo')
      await until(`!!${tid('bot-delete-' + atlas)}`, 'Desfazer traz o Atlas de volta')
      await sleep(200)
      await shot('bot-restaurado')
      await js(`localStorage.removeItem('openwizard.bots')`)
    })

    await step('equipe-projeto', async () => {
      // Project settings keeps only the link to the dedicated Equipe page. As in production, the page lists the projects and
      // a row opens that project's page (overview, icon, actions, team).
      await js(`location.hash = '#/configuracoes/projetos'`)
      await until(`!!${tid('set-projects')} && !!${tid('personal-team')} && !!${tid('set-project')}`, 'lista de projetos e equipe padrão nas configurações de projetos')
      await click('set-project')
      await until(`!!${tid('set-project-page')} && !!${tid('edit-project-team')}`, 'link Editar na página Equipe na página do projeto')
      ok(await js(`${tid('edit-project-team')}.innerText.includes('Editar na página Equipe')`), 'texto do link para a página Equipe')
      await click('edit-project-team')
      await until(`!!${tid('team-page')} && !!${tid('team-project-picker')} && !!${tid('team-graph')}`, 'página Equipe com seletor de projeto e grafo')
      await click('nav-more')
      await until(`${tid('nav-team')}?.getAttribute('aria-current') === 'page'`, 'Equipe marcada no menu Mais')
      await js(`document.querySelector('.pop:popover-open')?.hidePopover()`)

      // Build a 1-leader + 2 Claude + 1 bot org chart on the canvas (reusing routines canvas controls).
      await js(`document.querySelector('[data-testid=team-add]').click()`)
      await until(`!!document.querySelector('.pop:popover-open [data-testid=team-add-provider-submit]')`, 'menu de adicionar provedor')
      await js(`document.querySelector('.pop:popover-open [data-testid=team-add-provider-submit]').click()`)
      await until(`document.querySelectorAll('[data-testid=team-node]').length === 1 && !document.querySelector('[data-testid=team-add]')?.disabled`, 'líder no organograma')
      // Add 2 more Claude members (duplicate provider/model allowed).
      await js(`document.querySelector('[data-testid=team-add]').click()`)
      await until(`!!document.querySelector('.pop:popover-open [data-testid=team-add-provider-submit]')`, 'menu do segundo Claude')
      await js(`document.querySelector('.pop:popover-open [data-testid=team-add-provider-submit]').click()`)
      await until(`document.querySelectorAll('[data-testid=team-node]').length === 2 && !document.querySelector('[data-testid=team-add]')?.disabled`, 'segundo membro no organograma')
      await js(`document.querySelector('[data-testid=team-add]').click()`)
      await until(`!!document.querySelector('.pop:popover-open [data-testid=team-add-provider-submit]')`, 'menu do terceiro Claude')
      await js(`document.querySelector('.pop:popover-open [data-testid=team-add-provider-submit]').click()`)
      await until(`document.querySelectorAll('[data-testid=team-node]').length === 3 && !document.querySelector('[data-testid=team-add]')?.disabled`, 'terceiro membro no organograma')
      // Add 1 custom bot.
      await js(`document.querySelector('[data-testid=team-add]').click()`)
      await until(`!!document.querySelector('.pop:popover-open [data-testid^=team-add-]:not([data-testid=team-add-provider]):not([data-testid=team-add-provider-submit]):not([data-testid=team-add-account]):not([data-testid=team-add-model])')`, 'menu de bots')
      await js(`document.querySelector('.pop:popover-open .team-add-item').click()`)
      await until(`document.querySelectorAll('[data-testid=team-node]').length === 4 && !!${tid('team-fit')}`, 'quatro membros (1 líder + 2 Claude + 1 bot) e botão Enquadrar')
      await click('team-fit')

      // Click the first member node to open the side edit sheet: set role, model and access level.
      await js(`document.querySelectorAll('[data-testid=team-node]')[0].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`)
      await js(`document.querySelectorAll('[data-testid=team-node]')[0].dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))`)
      await until(`!!${tid('team-sheet')} && !!${tid('team-sheet-role')} && !${tid('team-sheet-role')}.disabled`, 'painel lateral de edição do membro')
      await js(`(() => { const el = ${tid('team-sheet-role')}; el.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'Revisor de código'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      key('Enter')
      await until(`document.querySelectorAll('[data-testid=team-node]')[0]?.innerText.includes('Revisor de código') && !${tid('team-sheet-model')}?.disabled`, 'função Revisor de código aplicada')
      await click('team-sheet-model')
      await until(`!!document.querySelector('.pop:popover-open [role=option]')`, 'opções de modelo da equipe')
      await js(`[...document.querySelectorAll('.pop:popover-open [role=option]')].find((o) => /opus/i.test(o.innerText))?.click()`)
      await until(`${tid('team-sheet-model')}?.innerText.includes('Opus') && !${tid('team-sheet-access')}?.disabled`, 'modelo opus aplicado')
      await click('team-sheet-access')
      await until(`!!document.querySelector('.pop:popover-open [role=option]')`, 'opções de acesso da equipe')
      await js(`[...document.querySelectorAll('.pop:popover-open [role=option]')].find((o) => /Pode editar/.test(o.innerText))?.click()`)
      await until(`${tid('team-sheet-access')}?.innerText.includes('Pode editar') && !${tid('team-sheet-access')}?.disabled`, 'acesso pode editar aplicado')

      const st = await state()
      const proj = st.projects.find((p) => p.team && p.team.members.length === 4)
      ok(!!proj, 'equipe do projeto com 4 membros não persistiu no estado')
      ok(proj.team.members[0].role === 'Revisor de código', `função esperada Revisor de código, veio ${proj.team.members[0].role}`)
      ok(proj.team.members[0].model === 'opus', `modelo esperado opus, veio ${proj.team.members[0].model}`)
      ok(proj.team.members[0].level === 'edits', `nível esperado edits, veio ${proj.team.members[0].level}`)
      ok(proj.team.members[0].owner === 'local', `owner esperado local, veio ${proj.team.members[0].owner}`)
      ok(Array.isArray(proj.team.edges) && proj.team.edges.length === 3, `esperava 3 arestas de delegação, veio ${JSON.stringify(proj.team.edges)}`)
      ok((await js('document.documentElement.scrollWidth')) <= W + 1, 'rolagem horizontal na página Equipe')
      await sleep(200)
      await shot('equipe-projeto')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(200)
      await shot('equipe-projeto-claro')
      await js(`delete document.documentElement.dataset.theme`)

      // "Pessoas" lens: org chart with the local person owning all 4 members; click opens the same sheet.
      await click('team-lens-people')
      await until(`!!${tid('team-org')} && document.querySelectorAll('[data-testid=team-org-person]').length === 1 && document.querySelectorAll('[data-testid=team-org-agent]').length === 4`, 'organograma com uma pessoa e quatro agentes')
      ok((await js(`${tid('team-org-summary')}.innerText`)).includes('1 pessoa'), 'resumo do organograma sem contagem de pessoas')
      await js(`document.querySelectorAll('[data-testid=team-org-agent]')[0].click()`)
      await until(`!!${tid('team-sheet')}`, 'painel lateral aberto pelo organograma')
      await sleep(200)
      await shot('equipe-pessoas')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(200)
      await shot('equipe-pessoas-claro')
      await js(`delete document.documentElement.dataset.theme`)
      await click('team-lens-graph')
      await until(`!!${tid('team-graph')}`, 'volta ao grafo')

      // Channel turn delegating along the drawn org-chart edges (leader -> child member).
      const leadNode = proj.team.members[0]
      const childNode = proj.team.members[1]
      const orgLeadConvId = randomUUID()
      const orgChildConvId = randomUUID()
      await cmd('conversation.create', {
        conversationId: orgChildConvId,
        agentId: childNode.agentId,
        projectId: proj.id,
        title: `#org-canal · ${childNode.name || 'Membro'}`,
        channel: JSON.stringify({ of: orgLeadConvId, node: childNode.id }),
      })
      await cmd('conversation.create', {
        conversationId: orgLeadConvId,
        agentId: leadNode.agentId,
        projectId: proj.id,
        title: '# org-canal',
        channel: JSON.stringify({ name: 'org-canal', members: [orgChildConvId], node: leadNode.id }),
      })
      scenario('claude-turn')
      await cmd('message.send', {
        conversationId: orgChildConvId,
        messageId: randomUUID(),
        text: '[Do chat "# org-canal"]\nDelegação seguindo a aresta do organograma',
      })
      for (const end = Date.now() + 15_000; Date.now() < end; await sleep(100)) {
        if ((await snap(orgChildConvId)).turns.some((t) => t.state === 'completed')) break
      }
      await settle()
    })

    await step('equipe-pronta', async () => {
      // A ready-made team: pick it, say who uses which AI, add; then edit, export, import and add again without copies of the bots.
      const dir = path.join(HOME, 'work', 'equipes')
      fs.mkdirSync(dir, { recursive: true })
      const conv = `c-equipes-${randomUUID().slice(0, 6)}`
      const projId = `p-equipes-${randomUUID().slice(0, 6)}`
      await cmd('conversation.create', { conversationId: conv, agentId: 'claude', title: 'Equipes', cwd: dir })
      ok((await cmd('project.create', { projectId: projId, name: 'Loja nova', conversationId: conv }))?.receipt?.status === 'accepted', 'project.create')
      const setAi = (sel, v) => js(`(() => { const el = document.querySelector('${sel}'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      const team = async () => (await state()).projects.find((p) => p.id === projId).team
      const bots = async () => (await state()).agents.filter((a) => a.persona && !a.archived).map((a) => a.id).sort()
      const light = async (name) => {
        nativeTheme.themeSource = 'light'
        await sleep(400)
        await shot(name)
        nativeTheme.themeSource = 'dark'
        await sleep(400)
      }
      const before = await bots()
      await js(`location.hash = '#/equipe/${projId}'`)
      await until(`!!${tid('team-page')}`, 'página Equipe')
      await until(`!!${tid('team-gallery')} || !!${tid('team-gallery-open')}`, 'equipes prontas')
      if (!(await has('team-gallery'))) await click('team-gallery-open')
      await until(`document.querySelectorAll('[data-testid^=team-tpl-]').length === 6`, 'seis equipes prontas')
      await shot('equipes-prontas')
      await light('equipes-prontas-claro')
      await width(480)
      ok((await js('document.documentElement.scrollWidth')) <= 481, 'rolagem horizontal na galeria estreita')
      await shot('equipes-prontas-480')
      await width(W)

      await click('team-tpl-dev')
      await until(`!!${tid('team-setup')} && ${all('team-ai')}.length === 3`, 'diálogo com três membros')
      ok(await js(`${all('team-ai')}.every((e) => e.value === '')`), 'algum membro veio com IA escolhida')
      ok(!(await js(`${tid('team-ai')}.innerText`)).includes('OpenAI'), 'oferece uma IA que a pessoa não tem')
      await click('team-setup-add')
      await until(`document.activeElement?.dataset.aiOf === 'm1' && document.activeElement.getAttribute('aria-invalid') === 'true'`, 'sem IA para a IA direta: foco no campo que falta')
      ok(JSON.stringify(await bots()) === JSON.stringify(before) && !(await team()), 'criou algo antes de confirmar')
      await shot('equipe-pronta-falta-ia')
      await setAi('[data-testid=team-ai-all]', 'claude|')
      await until(`${all('team-ai')}.every((e) => e.value === 'claude|')`, 'mesma IA para todos')
      await setAi('[data-ai-of=m2]', 'codex|')
      await setAi('[data-ai-of=m3]', '')
      await until(`${all('team-model')}.length === 2`, 'modelo aparece em quem tem IA')
      await setAi('[data-member=m1] [data-testid=team-model]', 'opus')
      await shot('equipe-pronta-dialogo')
      await light('equipe-pronta-dialogo-claro')
      await width(480)
      await shot('equipe-pronta-dialogo-480')
      await width(W)
      await click('team-setup-add')
      await until(`!${tid('team-setup')} && ${all('team-node')}.length === 3 && !!${tid('team-talk')}`, 'equipe no organograma, com o próximo passo')
      const saved = await team()
      ok(saved.name === 'Desenvolvimento' && saved.icon === 'code', `nome e ícone: ${saved.name} ${saved.icon}`)
      const [lead, caio, bento] = saved.members
      ok(saved.leaderId === lead.id && lead.agentId === 'claude' && lead.provider === 'claude' && lead.model === 'opus' && lead.name === 'Programação', `líder: ${JSON.stringify(lead)}`)
      ok(caio.provider === 'codex' && !bento.provider && saved.edges.length === 2, `membros: ${JSON.stringify(saved)}`)
      const after = await bots()
      ok([caio, bento].every((m) => after.includes(m.agentId)), 'bots da biblioteca não criados')
      await shot('equipe-pronta-adicionada')
      await light('equipe-pronta-adicionada-claro')
      await width(480)
      ok((await js('document.documentElement.scrollWidth')) <= 481, 'rolagem horizontal na equipe estreita')
      await click('team-fit')
      await shot('equipe-pronta-adicionada-480')
      ok(await js(`${tid('team-share')}.offsetHeight >= ${tid('team-share')}.scrollHeight`), 'botão Compartilhar cortado')
      await width(W)

      // Reload, then rename, change the icon and move the leader's role: name and icon survive every edit.
      win.webContents.reload()
      await until(`${tid('team-name')}?.value === 'Desenvolvimento' && !!document.querySelector('[data-testid=team-icon] [data-icon=code]')`, 'nome e ícone depois de recarregar')
      await js(`(() => { const el = ${tid('team-name')}; el.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'Time da loja'); el.dispatchEvent(new Event('input', { bubbles: true })); el.blur() })()`)
      await until(`!${tid('team-icon')}.disabled && ${tid('team-name')}.value === 'Time da loja'`, 'nome salvo')
      for (const end = Date.now() + 5000; Date.now() < end && (await team()).name !== 'Time da loja'; await sleep(100));
      await click('team-icon')
      await until(`!!document.querySelector('.pop:popover-open [data-testid=team-icon-launch]')`, 'ícones')
      await shot('equipe-pronta-icones')
      await click('team-icon-launch')
      await until(`!!document.querySelector('[data-testid=team-icon] [data-icon=launch]') && !${tid('team-icon')}.disabled`, 'ícone novo')
      await js(`document.querySelector('[data-testid=team-node][data-agent-id="${bento.agentId}"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 300 }))`)
      await until(`!!${tid('team-ctx-make-leader')}`, 'menu do membro')
      await click('team-ctx-make-leader')
      await until(`!!${tid('confirm-leader-confirm')}`, 'confirmar líder')
      await click('confirm-leader-confirm')
      await until(`!${tid('confirm-leader')} && !!${tid('team-leader-ai')}`, 'líder sem IA: o próximo passo é escolher a IA')
      await click('team-leader-ai')
      await until(`${tid('team-sheet-provider')}?.innerText.includes('A definir')`, 'painel do líder com a IA a definir')
      await shot('equipe-lider-sem-ia')
      const edited = await team()
      ok(edited.name === 'Time da loja' && edited.icon === 'launch' && edited.leaderId === bento.id, `edições perderam o nome ou o ícone: ${JSON.stringify(edited)}`)
      ok(edited.edges.length === 2 && edited.edges.every((e) => e.from === bento.id), `o líder novo não ficou com as ligações: ${JSON.stringify(edited.edges)}`)

      // Export (caught before the download), then import over it: asks first, keeps one copy of each bot.
      await js(`(() => { const make = URL.createObjectURL; URL.createObjectURL = (b) => { b.text().then((x) => { window.__team = x }); return make.call(URL, b) }; const go = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) window.__teamFile = this.download; else go.call(this) } })()`)
      await click('team-export')
      const file = await until(`window.__team`, 'arquivo da equipe')
      ok((await js('window.__teamFile')) === 'Time-da-loja.openwizard-team.json', 'nome do arquivo')
      ok(!/accountId|agentId|"level"|"owner"/.test(file), 'arquivo com dados que não devem sair')
      const foreign = JSON.parse(file)
      foreign.members[1].provider = 'goose' // an AI this machine does not have
      const importFile = (json) => js(`(() => { const i = document.querySelector('[data-testid=team-import] input'); const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(json)}], 't.json', { type: 'application/json' })); i.files = dt.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await click('team-gallery-open')
      await until(`!!${tid('team-import')}`, 'botão Importar equipe')
      await importFile('{"format":"openwizard-bot"}')
      await until(`document.body.innerText.includes('não é uma equipe')`, 'arquivo errado é recusado')
      await importFile(JSON.stringify(foreign))
      await until(`${all('team-ai')}.length === 3`, 'prévia da equipe importada')
      ok((await js(`${all('team-ai')}.map((e) => e.value).join()`)) === 'claude|,,', 'IA que falta aqui não ficou a definir')
      await shot('equipe-importar')
      await click('team-setup-add')
      await until(`!!${tid('confirm-team-replace')}`, 'pergunta antes de trocar')
      ok((await team()).members[1].provider === 'codex', 'trocou sem perguntar')
      await shot('equipe-trocar')
      await click('confirm-team-replace-confirm')
      await until(`!${tid('team-setup')} && ${all('team-node')}.length === 3`, 'equipe importada')
      const imported = await team()
      ok(imported.name === 'Time da loja' && !imported.members[1].provider && imported.members[0].model === 'opus', `importada: ${JSON.stringify(imported)}`)
      ok(JSON.stringify(await bots()) === JSON.stringify(after), 'importar duplicou bots')

      // The same ready-made team again: the bots are reused. The gallery steps aside for the other views.
      await click('team-gallery-open')
      await until(`!!${tid('team-tpl-dev')}`, 'galeria com equipe existente')
      await click('team-lens-people')
      await until(`!${tid('team-gallery')} && !!${tid('team-org')}`, 'Pessoas fecha a galeria')
      await click('team-lens-graph')
      await click('team-gallery-open')
      await until(`!!${tid('team-tpl-dev')}`, 'galeria com equipe existente')
      await click('team-tpl-dev')
      await until(`${all('team-setup-row')}.filter((e) => e.innerText.includes('será reutilizado')).length === 2`, 'bots marcados como reutilizados')
      await setAi('[data-testid=team-ai-all]', 'claude|')
      await click('team-setup-add')
      await until(`!!${tid('confirm-team-replace')}`, 'pergunta de novo')
      await click('confirm-team-replace-confirm')
      await until(`!${tid('team-setup')} && ${tid('team-name')}?.value === 'Desenvolvimento' && !!${tid('team-talk')}`, 'equipe trocada')
      ok(JSON.stringify(await bots()) === JSON.stringify(after), 'adicionar duas vezes duplicou bots')
      ok(before.includes(caio.agentId) || (await state()).agents.find((a) => a.id === caio.agentId).provider === '', 'a IA do bot mudou')

      await click('team-talk')
      await until(`location.hash.startsWith('#/c/') && !!${tid('composer-input')}`, 'chat com o líder')
      const chat = decodeURIComponent((await js('location.hash')).slice(4))
      const c = (await state()).conversations.find((x) => x.id === chat)
      ok(c.agentId === 'claude' && c.projectId === projId, `chat do líder: ${JSON.stringify(c)}`)
      await until(`${tid('chat-team')}?.innerText.includes('Desenvolvimento · Programação, líder') && ${tid('composer-input')}.outerHTML.includes('Programação')`, 'o chat diz de qual equipe é e quem responde')
      await light('equipe-chat-lider-claro')
      await width(480)
      await shot('equipe-chat-lider-480')
      await width(W)
      await shot('equipe-chat-lider')
      // Later steps count the bots: this step's own go away.
      for (const id of after.filter((x) => !before.includes(x))) await cmd('agent.archive', { agentId: id, archived: true })
    })

    await step('compartilhamento', async () => {
      // The project whose team the step above built: Equipe → Compartilhar opens Configurações → Compartilhamento.
      const proj = (await state()).projects.find((p) => p.team && p.team.members.length >= 2)
      ok(!!proj, 'projeto com equipe para compartilhar')
      await go(`#/equipe/${encodeURIComponent(proj.id)}`, 'team-page')
      await until(`!!${tid('team-share')}`, 'botão Compartilhar na barra da Equipe')
      await click('team-share')
      await until(`!!${tid('set-sharing')} && !!${tid('share-new')} && !!${tid('share-mode')}`, 'página Compartilhamento')
      ok((await text('share-mode')).includes(T('share.mode.peer')), `modo par a par no app: ${await text('share-mode')}`)
      // Share the project with "Editar a equipe" on, then a one-hour, one-use invite link.
      await click('share-new-target')
      await until(`!!document.querySelector('.pop:popover-open [role=option]')`, 'opções do que compartilhar')
      ok(await js(`(() => { const o = [...document.querySelectorAll('.pop:popover-open [role=option]')].find((x) => x.innerText.includes(${JSON.stringify(proj.name)})); o?.click(); return !!o })()`), `projeto ${proj.name} na lista`)
      await click('share-new-scope-team')
      await until(`${tid('share-new-scope-team')}.getAttribute('aria-checked') === 'true'`, 'escopo Editar a equipe ligado')
      await click('share-create')
      await until(`${all('share-card')}.length === 1 && ${tid('share-card')}.innerText.includes(${JSON.stringify(proj.name)})`, 'compartilhamento criado')
      await until(`${tid('share-invite-btn')}.getBoundingClientRect().bottom <= innerHeight`, 'o cartão com Gerar convite aparece na tela')
      await click('share-invite-ttl')
      await until(`!!document.querySelector('.pop:popover-open [role=option]')`, 'opções de validade')
      await js(`[...document.querySelectorAll('.pop:popover-open [role=option]')].find((o) => o.innerText.includes(${JSON.stringify(T('share.ttl.1h'))}))?.click()`)
      await until(`${tid('share-invite-ttl')}.innerText.includes(${JSON.stringify(T('share.ttl.1h'))})`, 'validade de 1 hora')
      await click('share-invite-btn')
      await until(`!!${tid('share-invite-link-code')}`, 'convite')
      // An invite is for one project: the box names it.
      const invFor = await text('share-invite-link-project')
      ok(invFor.includes(proj.name) && invFor.includes(P('share.inviteFor')), `convite diz o projeto: ${invFor}`)
      // The short code people type or paste (it goes through the relay), above the web link of this host.
      const shortCode = (await text('share-invite-link-code')).trim()
      ok(/^OW(-[0-9A-Z]{4}){4}$/.test(shortCode), `código curto no convite: ${shortCode}`)
      ok(await js(`!!${tid('share-invite-link-code-copy')}`), 'botão de copiar o código')
      const relayState = await js(`${tid('share-relay')}?.dataset.state ?? ''`)
      ok(['online', 'connecting', 'off'].includes(relayState), `retransmissão ligada no Compartilhamento: ${relayState}`)
      await js(`${tid('share-invite-link')}.scrollIntoView({ block: 'center' })`)
      await shot('convite-projeto')
      ok(await js(`!${tid('share-invite-link-url')} && !${tid('share-invite-link-local')}`), 'pela retransmissão: sem o link da web, que só abre neste computador, e sem aviso')

      // Maria opens it in her own browser (no cookie lands in this window) and leaves a message: without "Usar minhas IAs"
      // it waits for the owner.
      const joined = await fetch(`${BASE}/api/share/join`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: shortCode, name: 'Maria', deviceName: 'Chrome' }) })
      ok(joined.status === 200, `entrar pelo convite: ${joined.status}`)
      const cookie = String(joined.headers.get('set-cookie') ?? '').split(';')[0]
      const conv = (await state()).conversations.find((c) => c.projectId === proj.id && !c.archived && !c.deleted)
      ok(!!conv, 'conversa no projeto compartilhado')
      // Her window, in a session of its own: a new chat with the project's team can be sent, and nothing offers what a guest cannot do.
      {

        const her = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: { partition: 'guest-tour' } })
        const hers = (code) => her.webContents.executeJavaScript(code)
        try {
          const [name, value] = [cookie.slice(0, cookie.indexOf('=')), cookie.slice(cookie.indexOf('=') + 1)]
          await her.webContents.session.cookies.set({ url: BASE, name, value })
          await her.loadURL(`${BASE}/#/novo`)
          const wait = async (code, what) => {
            for (let i = 0; i < 80; i++) {
              if (await hers(code).catch(() => false)) return
              await sleep(100)
            }
            throw new Error(`convidada: ${what}`)
          }
          await wait(`!!${tid('guest-band')} && !!document.querySelector('.draft textarea')`, 'novo chat')
          await wait(`(document.querySelector('.hero-proj')?.innerText ?? '') === ${JSON.stringify(proj.name)}`, 'novo chat já no projeto compartilhado')
          ok(await hers(`!${tid('attach')} && !${tid('draft-no-project')}`), 'convidada sem clipe e sem Sem projeto')
          await hers(`${tid('guest-connect')}.click()`)
          await wait(`!!${tid('guest-connect-hint')} && !${tid('guest-peer-make')}`, 'onde emprestar as IAs, sem link que aponta para este computador')
          await hers(`${tid('guest-connect')}.click()`)
          await hers(`document.querySelector('.draft textarea').focus()`)
          await her.webContents.insertText('Oi da Maria')
          await wait(`${tid('send')}?.getAttribute('aria-disabled') !== 'true'`, 'botão Enviar ligado')
          fs.writeFileSync(path.join(OUT, 'e2-convidada-novo.png'), (await her.webContents.capturePage()).toPNG())
          await hers(`${tid('send')}.click()`)
          await wait(`location.hash.startsWith('#/c/')`, 'chat criado')
          // The chat opens before the engine has the message: closed now, it would go back to her box instead of reaching the owner.
          for (let i = 0; !JSON.stringify((await api('/api/shares')).body).includes('Oi da Maria'); i++) ok(i < 80, 'convidada: a primeira mensagem espera o dono'), await sleep(100)
        } finally {
          her.destroy()
        }
      }
      const held = await (await fetch(`${BASE}/api/commands`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-openwizard': '1' },
        body: JSON.stringify({ id: randomUUID(), type: 'message.send', payload: { conversationId: conv.id, messageId: randomUUID(), text: 'Posso revisar o README?' } }) })).json()
      ok(held.receipt?.error?.code === 'held_for_owner', `mensagem da convidada espera o dono: ${JSON.stringify(held)}`)
      await until(`${all('share-person')}.length === 1 && ${tid('share-person')}.innerText.includes('Maria') && !!${tid('share-pending')}`, 'Maria e a mensagem dela no compartilhamento')
      ok((await text('share-person-peer')).includes(T('share.peer.none')), 'Maria sem IAs conectadas ainda')
      await js(`${tid('share-audit')}.open = true`)
      await until(`${all('share-audit-row')}.length >= 5`, 'registro do compartilhamento')
      const actions = await js(`${all('share-audit-row')}.map((e) => e.dataset.action)`)
      ok(JSON.stringify(actions.slice(0, 5)) === JSON.stringify(['held', 'held', 'joined', 'invited', 'created']), `registro: ${actions.join(', ')}`)
      ok((await js('document.documentElement.scrollWidth')) <= W + 1, 'rolagem horizontal no Compartilhamento')
      // What each person may do and lending AIs are folded: the names of what is on stay in sight, the rest one click away.
      ok((await js(`${tid('share-card-scopes')}.open`)) === false && (await text('share-card-scopes')).includes(T('share.scope.team')), 'permissões resumidas no cartão')
      ok(await js(`${tid('peer-links-fold')}.open === false`), 'Minhas IAs em projetos de outros recolhido')
      await click('share-new-target')
      await js(`document.querySelector('.pop:popover-open')?.hidePopover()`)
      for (const w of [900, W]) {
        await width(w)
        for (const theme of ['dark', 'light']) {
          await js(`document.documentElement.dataset.theme = '${theme}'`)
          for (const [at, id] of [['topo', 'sharing-intro'], ['novo', 'share-new'], ['aparelhos', 'set-devices']]) {
            await js(`${tid(id)}.scrollIntoView({ block: 'start', behavior: 'instant' })`)
            await shot(`compartilhar-${at}-${theme === 'light' ? 'claro' : 'escuro'}-${w}`)
          }
        }
        await js(`delete document.documentElement.dataset.theme`)
      }
      await js(`${tid('share-card-scopes')}.open = true`)
      await js(`${tid('share-card')}.scrollIntoView({ block: 'start' })`)
      ok(await visible('share-scope-run'), 'permissões abertas no cartão')
      await shot('compartilhar-permissoes')
      await js(`${tid('share-card-scopes')}.open = false`)
      await sleep(200)
      await shot('compartilhamento')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(200)
      await shot('compartilhamento-claro')
      await js(`delete document.documentElement.dataset.theme`)

      // Equipe → Pessoas: Maria gets her own column (no AI yet) with the state of her machine.
      await go(`#/equipe/${encodeURIComponent(proj.id)}`, 'team-page')
      await until(`!!${tid('team-share')} && ${tid('team-share')}.innerText.includes('1')`, 'botão Compartilhar conta 1 pessoa')
      await click('team-lens-people')
      await until(`document.querySelectorAll('[data-testid=team-org-person]').length === 2 && !!document.querySelector('[data-testid=team-org-person][data-guest]')`, 'organograma com a convidada')
      ok((await js(`document.querySelector('[data-testid=team-org-person][data-guest]').innerText`)).includes('Maria'), 'coluna da Maria')
      ok((await text('team-org-peer')).includes(T('share.peer.none')), `linha da máquina: ${await text('team-org-peer')}`)
      ok((await text('team-org-summary')).includes('2 pessoas'), 'resumo conta a convidada')
      await sleep(200)
      await shot('equipe-convidada')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(200)
      await shot('equipe-convidada-claro')
      await js(`delete document.documentElement.dataset.theme`)
      await click('team-lens-graph')
      await until(`!!${tid('team-graph')}`, 'volta ao grafo')

      // In the conversation the owner sees her message above the composer, and dismisses it.
      await openConv(conv.id)
      await until(`!!${tid('share-held')} && ${tid('share-held')}.innerText.includes('Maria')`, 'mensagem da convidada acima do composer')
      await click('share-held-dismiss')
      await until(`!${tid('share-held')}`, 'mensagem descartada')
      ok(!(await snap(conv.id)).messages.some((m) => m.text.includes('Posso revisar')), 'nada chegou ao agente')

      // The owner's AI asks to run something: Maria's screen shows the request and who it waits for, with no button nor shortcut.
      const asks = `c-${randomUUID().slice(0, 8)}`
      await cmd('conversation.create', { conversationId: asks, agentId: 'claude', projectId: proj.id, title: 'Rodar echo' })
      scenario('claude-bash-echo')
      await cmd('message.send', { conversationId: asks, messageId: randomUUID(), text: 'Use a ferramenta Bash agora para executar: echo oi' })
      allow = { http: /^403 |^409 .*\/api\/brain\/card$/, console: /403|409/ } // her page also asks for things that are the owner's only
      const desk = wc
      const maria = await makeWindow({ label: 'convidada', prelude: PRELUDE, prefs: { partition: 'maria' } })
      const [cookieName, ...cookieValue] = cookie.split('=')
      await maria.webContents.session.cookies.set({ url: BASE, name: cookieName, value: cookieValue.join('='), httpOnly: true, sameSite: 'strict' })
      on(maria)
      await maria.loadURL(`${BASE}/#/c/${asks}`)
      await until(`!!${tid('approval')} && ${tid('approval')}.innerText.includes(${JSON.stringify(T('card.owner'))})`, 'cartão da convidada diz que espera o dono', 15_000)
      // Her Settings: the bottom row and the menu work, with no owner-only page (Compartilhar, with the relay address).
      await js(`location.hash = '#/configuracoes/compartilhar'`)
      await until(`!!${tid('settings')} && ${tid('nav-geral')}?.getAttribute('aria-current') === 'page'`, 'convidada cai em Geral')
      ok(!(await has('nav-compartilhar')) && !(await has('row-relayUrl')) && (await has('nav-conversas')), 'a convidada não vê Pessoas e aparelhos')
      await sleep(200)
      await shot('configuracoes-convidada')
      await click('settings-close')
      await js(`location.hash = ${JSON.stringify('#/c/' + asks)}`)
      await until(`!${tid('settings')} && !!${tid('approval')}`, 'convidada de volta ao chat')
      ok(!(await has('approve')) && !(await has('deny')), 'a convidada não tem botão de permitir nem recusar')
      key('a')
      key('r')
      await sleep(300)
      ok((await has('approval')) && !(await has('deny-note')) && !sent('attention.answer').some((p) => p.win === 'convidada'), 'atalhos A e R não respondem pela convidada')
      await shot('aprovacao-convidada')
      // A question of the owner's AI she may not answer: the row says who it waits for, and her composer stays a message field.
      const asksHer = `c-${randomUUID().slice(0, 8)}`
      await cmd('conversation.create', { conversationId: asksHer, agentId: 'claude', projectId: proj.id, title: 'Cor preferida' })
      scenario('claude-ask-question')
      await cmd('message.send', { conversationId: asksHer, messageId: randomUUID(), text: 'Pergunte minha cor preferida: azul ou verde.' })
      await maria.loadURL(`${BASE}/?q#/c/${asksHer}`)
      await until(`(${tid('question-row')}?.innerText ?? '').includes(${JSON.stringify(P('tl.askOwner'))})`, 'a pergunta diz que espera o dono', 15_000)
      ok(!(await has('question')) && (await has('composer-input')), 'a convidada não tem o painel de resposta')
      await shot('pergunta-convidada')
      // The project's Segundo Cérebro and Kanban: Maria edits a note and a card while the owner looks at them.
      const brain = async (p, body) => { const r = await api(`/api/brain/${p}`, { method: 'POST', body: JSON.stringify({ scope: proj.id, ...body }) }); ok(r.status === 200, `${p}: ${JSON.stringify(r.body)}`); return r.body }
      await brain('note', { path: 'plano.md', text: '# Plano\n\nPrimeira versão do dono.\n' })
      const card = await brain('card', { title: 'Página inicial', status: 'doing', assignee: 'Ana', description: 'Banner e preços.' })
      const idea = await brain('propose', { path: 'ideia.md', text: '# Ideia da IA\n', agentId: 'claude' })
      const noteHash = `#/cerebro/nota/${encodeURIComponent(proj.id)}/plano.md`
      const cardIs = (words) => `[...document.querySelectorAll('.board-card')].find((e) => e.innerText.includes(${JSON.stringify(words)}))`
      const write = async (sel, words) => {
        await js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); e.select() })()`)
        await wc.insertText(words)
      }
      const reads = `document.querySelector('.brain-read')?.innerText ?? ''`
      on({ webContents: desk })
      await js(`location.hash = ${JSON.stringify(noteHash)}`)
      await until(`(${reads}).includes('Primeira versão')`, 'a nota aberta no dono')
      on(maria)
      await js(`location.hash = ${JSON.stringify(noteHash)}`)
      await until(`(${reads}).includes('Primeira versão') && !!${tid('brain-edit')}`, 'a convidada abre a nota e pode editar')
      await click('brain-edit')
      await until(`!!document.querySelector('.brain-editor')`, 'editor da convidada')
      await write('.brain-editor', '# Plano\n\nMaria escreveu esta versão.\n')
      await click('brain-save')
      await until(`(${reads}).includes('Maria escreveu') && !!${tid('brain-more')}`, 'nota da convidada salva')
      await click('brain-more')
      await until(`!!${tid('brain-history')} && !!${tid('brain-delete-owner-only')} && !${tid('brain-delete')}`, 'menu da convidada: só o dono exclui')
      await shot('cerebro-convidada')
      await click('brain-history')
      await until(`!!${tid('brain-hist')} && ${tid('brain-hist')}.innerText.includes('Maria')`, 'histórico com o nome dela')
      // The owner saves while she types: nothing of hers is lost, nothing of the owner's is overwritten before she saw it.
      const saved = async () => (await api(`/api/brain/note?scope=${encodeURIComponent(proj.id)}&path=plano.md`)).body
      const ownerWrites = async (text) => brain('note', { path: 'plano.md', text, hash: (await saved()).hash })
      const wasAllowed = allow
      allow = { http: /^40[39] /, console: /40[39]/ } // both refusals are the point
      const both409 = async (hers, theirs) => {
        await click('brain-edit')
        await until(`!!document.querySelector('.brain-editor')`, 'editor de novo')
        await write('.brain-editor', hers)
        await ownerWrites(theirs)
        await click('brain-save')
        await until(`${tid('conflict-text')}?.innerText.includes(${JSON.stringify(theirs)}) && document.querySelector('.brain-editor').value === ${JSON.stringify(hers)}`, 'nota: os dois textos na tela')
        ok((await saved()).content === theirs, 'nota: nada gravado por cima')
      }
      await both409('Texto dela', 'DB_PASSWORD=hunter2Xy')
      await shot('nota-conflito')
      await click('brain-theirs')
      await until(`!${tid('conflict')} && (${reads}).includes('DB_PASSWORD')`, 'nota: fica o que estava salvo')
      await both409('Maria escreveu por escolha', 'Mais uma do dono')
      await click('brain-overwrite')
      await until(`!${tid('conflict')} && (${reads}).includes('por escolha')`, 'nota: a dela foi salva')
      ok((await saved()).content === 'Maria escreveu por escolha', 'nota: gravada por escolha')
      // The version that held a password is the owner's to read.
      await click('brain-more')
      await click('brain-history')
      await until(`document.querySelectorAll('.brain-revs .brain-item').length === 5`, 'cinco versões')
      await js(`document.querySelectorAll('.brain-revs .brain-item')[2].click()`)
      await until(`${tid('brain-rev-hidden')}?.innerText.includes(${JSON.stringify(P('error.brain_old_secret'))}) && !${tid('brain-restore')}`, 'versão com senha não aparece para ela')
      await shot('versao-escondida')
      allow = wasAllowed
      on({ webContents: desk })
      await until(`(${reads}).includes('Maria escreveu')`, 'o dono vê a nota dela sem recarregar')
      await click('brain-more')
      await click('brain-history')
      await until(`!!${tid('brain-hist')} && ${tid('brain-hist')}.innerText.includes('Maria')`, 'o dono vê quem escreveu')
      await shot('cerebro-dono-ve')
      await click('brain-tab-board')
      await until(`!!${cardIs('Página inicial')}`, 'quadro do dono')
      on(maria)
      await click('brain-tab-board')
      await until(`!!${cardIs('Página inicial')}`, 'quadro da convidada')
      await js(`${cardIs('Página inicial')}.click()`)
      await until(`!!document.querySelector('.board-dialog-title')`, 'cartão aberto')
      await write('.board-dialog-title', 'Página inicial nova')
      await shot('cartao-convidada')
      ok(!(await has('board-delete')) && (await has('board-delete-owner-only')), 'convidada: excluir é do dono')
      // Meanwhile the owner changes another field, then the same one: the first stays, the second is asked.
      await brain('card', { path: card.path, assignee: 'Bia' })
      await js(`document.querySelector('.board-dialog button[type=submit]').click()`)
      await until(`!document.querySelector('.board-dialog') && !!${cardIs('Página inicial nova')}`, 'cartão da convidada salvo')
      on({ webContents: desk })
      await until(`!!${cardIs('Página inicial nova')}`, 'o dono vê o cartão dela sem recarregar')
      const both = (await api(`/api/brain/board?scope=${encodeURIComponent(proj.id)}`)).body.cards.find((c) => c.path === card.path)
      ok(both.assignee === 'Bia' && both.title === 'Página inicial nova', `as duas mudanças ficam: ${JSON.stringify(both)}`)
      await shot('quadro-dono-ve')
      on(maria)
      await js(`${cardIs('Página inicial nova')}.click()`)
      await until(`!!document.querySelector('.board-dialog-title')`, 'cartão aberto de novo')
      await write('.board-dialog-title', 'Título da Maria')
      await brain('card', { path: card.path, title: 'Título do dono' })
      await js(`document.querySelector('.board-dialog button[type=submit]').click()`)
      await until(`!!${tid('board-theirs')} && !!${tid('board-mine')}`, 'os dois mudaram o título: ela escolhe')
      await shot('cartao-conflito')
      await click('board-theirs')
      await until(`document.querySelector('.board-dialog-title').value === 'Título do dono'`, 'o título do dono entra')
      await js(`document.querySelector('.board-dialog-head .icon-btn').click()`)
      await click('brain-tab-proposals')
      await until(`!!${tid('brain-proposal-owner-only')} && !${tid('brain-proposal-approve')}`, 'propostas: quem decide é o dono')
      // Only reading: the same places, with nothing to edit.
      const share = (await api('/api/shares')).body.shares[0]
      ok((await api(`/api/shares/${share.id}/scopes`, { method: 'POST', body: JSON.stringify({ scopes: ['view'] }) })).status === 200, 'só ver')
      await maria.loadURL(`${BASE}/?v${noteHash}`)
      await until(`(${reads}).includes('Maria escreveu')`, 'só ver: a nota abre')
      ok(!(await has('brain-edit')) && !(await has('brain-new')), 'só ver: nada para editar na nota')
      await shot('cerebro-so-ver')
      await click('brain-tab-board')
      await until(`!!${cardIs('Título do dono')}`, 'só ver: quadro')
      ok(!(await js(`!!document.querySelector('.board-col-add') || !!document.querySelector('.board-card[draggable=true]')`)), 'só ver: sem criar nem arrastar')
      await js(`${cardIs('Título do dono')}.click()`)
      await until(`document.querySelector('.board-dialog-title')?.readOnly === true && !document.querySelector('.board-dialog button[type=submit]')`, 'só ver: cartão só de leitura')
      await shot('quadro-so-ver')
      ok((await api(`/api/shares/${share.id}/scopes`, { method: 'POST', body: JSON.stringify({ scopes: share.scopes }) })).status === 200, 'permissões de volta')
      on({ webContents: desk })
      // Later steps count notes, cards and proposals.
      await brain('proposal/reject', { id: idea.id })
      await brain('remove', { path: card.path })
      await brain('remove', { path: 'plano.md' })
      maria.destroy()
      await openConv(asks)
      await until(`!!${tid('approve')}`, 'o dono tem o botão')
      await click('approve')
      await until(`!${tid('approval')}`, 'o dono aprovou', 15_000)
      await openConv(asksHer)
      await until(`${all('question-option')}.length >= 2`, 'o dono responde a pergunta', 15_000)
      await click('question-option', 1)
      await until(`!${tid('question')}`, 'pergunta respondida pelo dono', 10_000)
      await settle()

      // Joining from the app: the sidebar "+" opens "Entrar em projeto compartilhado"; one paste of the invite's app link (this
      // machine plays the guest of its own share) puts the project under "Compartilhados comigo" with the owner's initial.
      const sh = (await api('/api/shares')).body.shares[0]
      const inv = (await api(`/api/shares/${sh.id}/invite`, { method: 'POST', body: JSON.stringify({ ttl: '1h', from: 'João' }) })).body
      ok(String(inv.app).startsWith(`${brand.id}://join?`) && inv.url.includes('/join#'), `convite com link do app: ${JSON.stringify(inv)}`)
      ok(!String(inv.app).includes('host='), `o link do app leva só o código: ${inv.app}`)
      // The guest side goes through the local relay: the owner's engine must be on it first.
      for (let i = 0; i < 100 && (await api('/api/shares')).body.relay !== 'online'; i++) await sleep(100)
      ok((await api('/api/shares')).body.relay === 'online', 'dono conectado à retransmissão')
      await click('side-plus')
      await until(`!!${tid('side-plus-join')}`, 'menu + da barra lateral')
      await click('side-plus-join')
      await until(`!!${tid('join-app-dialog')} && ${tid('join-app-ais')}.getAttribute('aria-checked') === 'true'`, 'diálogo Entrar em projeto compartilhado, IAs ligadas')
      await type('join-app-invite', inv.app)
      await type('join-app-name', 'Rui')
      // Off: otherwise this machine would lend its own AIs to its own share.
      await click('join-app-ais')
      await until(`${tid('join-app-ais')}.getAttribute('aria-checked') === 'false'`, 'Usar minhas IAs desligado')
      await click('join-app-submit')
      await until(`!${tid('join-app-dialog')} && ${all('shared-row')}.length === 1`, 'projeto em Compartilhados comigo', 15_000)
      const sharedText = await text('side-shared')
      ok(sharedText.includes(proj.name) && sharedText.includes('João'), `linha do projeto e do dono: ${sharedText}`)
      ok((await text('shared-owner')).trim() === 'J', 'inicial do dono')
      const mine = (await state()).joined
      ok(mine?.length === 1 && mine[0].useAIs === false && mine[0].aisAllowed === true && mine[0].personName === 'Rui', `entrada guardada: ${JSON.stringify(mine)}`)
      // The app link carries only the code, so the join went through the relay: the row says so.
      ok(mine[0].via === 'relay' && (await js(`${tid('shared-via')}.dataset.via`)) === 'relay' && sharedText.includes(T('join.via.relay')), `conectado via internet: ${sharedText}`)
      await sleep(200)
      await shot('compartilhados-comigo')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(200)
      await shot('compartilhados-comigo-claro')
      await js(`delete document.documentElement.dataset.theme`)
      // Leaving (API: the menu asks with a native confirm) ends Rui on the host and the group goes.
      ok((await api(`/api/joined/${mine[0].id}/leave`, { method: 'POST', body: '{}' })).status === 200, 'sair do projeto')
      await until(`!${tid('side-shared')}`, 'Compartilhados comigo some ao sair')

      // Ending the share shuts her out at once (API: the page asks with a native confirm).
      ok((await api(`/api/shares/${sh.id}/revoke`, { method: 'POST', body: '{}' })).status === 200, 'encerrar compartilhamento')
      ok((await fetch(`${BASE}/api/state`, { headers: { cookie, 'x-openwizard': '1' } })).status === 401, 'convidada sai na hora')
    })

    await step('inicio', async () => {
      await js(`location.hash = '#/novo'`)
      await until(`!!${tid('home-cards')} && document.querySelectorAll('[data-testid=home-cards] a[href^="#/c/"]').length > 0`, 'cards da tela inicial')
      // Production layout: heatmap, then recent chats / Segundo Cérebro / this month; no shortcut cards or stats strip.
      await until(`!!${tid('home-activity')} && !!${tid('home-recent')} && !!${tid('home-brain')} && !!${tid('home-stats')}`, 'atividade + três cartões')
      ok(!(await js(`!!${tid('home-starters')}`)), 'atalhos extras ainda na tela inicial')
      ok((await js(`document.querySelectorAll('[data-testid=home-recent] a[href^="#/c/"]').length`)) <= 3, 'mais de 3 chats recentes')
      await sleep(600)
      await shot('inicio')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(200)
      await shot('inicio-claro')
      await js(`delete document.documentElement.dataset.theme`)
    })

    await step('notas', async () => {
      // The private notepad: typed text is saved and comes back after switching tabs.
      await js(`location.hash = '#/c/' + encodeURIComponent(document.querySelector('[data-testid=conv-row]').getAttribute('href').slice(4))`)
      await until(`!!${tid('composer')} || !!document.querySelector('.composer')`, 'conversa aberta')
      // A read that fails never looks like empty notes.
      await js(`window.__f = window.fetch; window.fetch = (u, o) => (/notepad/.test(String(u)) ? Promise.reject(new Error('x')) : window.__f(u, o)); 0`)
      await panelOpen('notes')
      await until(`!!${tid('notepad-retry')} && !${tid('notepad-edit')}`, 'erro ao abrir as notas')
      await js('window.fetch = window.__f; 0')
      await click('notepad-retry')
      await until(`!!${tid('notepad-edit')}`, 'bloco de notas vazio')
      await click('notepad-edit')
      await until(`!!${tid('notepad')}`, 'editor de notas')
      await type('notepad', 'Lembrar: revisar o deploy antes de sexta.')
      await until(`/Salvo|Saved/.test(document.querySelector('.notepad-status')?.textContent ?? '')`, 'notas salvas')
      await panelOpen('files')
      await panelOpen('notes')
      await until(`(document.querySelector('[data-testid=notepad-view]')?.innerText ?? '').includes('Lembrar')`, 'notas voltam formatadas')
      await shot('notas')
      // Task sheet: create a task linked to this chat; the ticket shows its title, status and "Pronto quando".
      await panelOpen('task')
      await until(`!!${tid('task-create')}`, 'ficha sem tarefa')
      await click('task-create')
      await type('task-create-title', 'Revisar o deploy')
      await type('task-create-done', 'O deploy de sexta passa sem erro')
      await js(`document.querySelector('[data-testid=task-create-title]').form.requestSubmit()`)
      await until(`!!${tid('task-status')} && document.querySelector('[data-testid=task-sheet]').innerText.includes('Revisar o deploy')`, 'ficha da tarefa')
      await sleep(300)
      await shot('tarefa')
      // "Pronto quando" changed by someone else while it is being written here: leaving the field writes nothing, both texts stay in sight.
      const found = async () => {
        for (const sc of [...(await api('/api/state')).body.projects.map((p) => p.id), 'geral']) {
          const card = (await api(`/api/brain/board?scope=${encodeURIComponent(sc)}`)).body?.cards?.find((c) => c.title === 'Revisar o deploy')
          if (card) return { scope: sc, card }
        }
      }
      const { scope: sheetScope } = await found()
      const theyWrite = async (done) => ok((await api('/api/brain/card', { method: 'POST', body: JSON.stringify({ scope: sheetScope, path: (await found()).card.path, done }) })).status === 200, 'outra pessoa grava')
      const doneSaved = async () => (await found()).card.done
      allow = { http: /^409 .*\/api\/brain\/card$/, console: /409/ } // the refused save is the point
      const typeOver = async (mine, theirs) => {
        await click('task-done')
        await js(`${tid('task-done-input')}.select()`)
        await type('task-done-input', mine)
        await theyWrite(theirs)
        await js(`${tid('task-done-input')}.blur()`)
        await until(`!!${tid('conflict')} && ${tid('conflict-text')}.innerText.includes(${JSON.stringify(theirs)}) && ${tid('task-done-input')}.value === ${JSON.stringify(mine)}`, 'os dois textos na tela')
        await js(`${tid('task-done-input')}.focus(); ${tid('task-done-input')}.blur()`)
        await sleep(300)
        ok(await doneSaved() === theirs, 'sair do campo não grava por cima')
      }
      await typeOver('Texto meu', 'Texto de outra pessoa')
      await shot('tarefa-conflito')
      await panelOpen('notes')
      await panelOpen('task')
      await until(`!!${tid('conflict')} && ${tid('task-done-input')}?.value === 'Texto meu'`, 'o texto digitado volta com a ficha')
      await click('task-done-theirs')
      await until(`!${tid('conflict')} && ${tid('task-done')}?.innerText.includes('Texto de outra pessoa')`, 'fica o que estava salvo')
      await typeOver('Agora o meu', 'Outra mudança')
      await click('task-done-mine')
      await until(`!${tid('conflict')} && ${tid('task-done')}?.innerText.includes('Agora o meu')`, 'o meu foi salvo')
      for (let i = 0; i < 20 && await doneSaved() !== 'Agora o meu'; i++) await sleep(100)
      ok(await doneSaved() === 'Agora o meu', 'gravado por escolha')
      // Old #/tarefas link redirects to Segundo Cérebro > Kanban, which shows the "Kanban" tab and the newly created card.
      await js(`location.hash = '#/tarefas'`)
      await until(`location.hash === '#/cerebro/quadro' && !!${tid('brain')} && ${tid('brain-tab-board')}?.innerText.trim() === 'Kanban'`, 'redireciona para Segundo Cérebro > Kanban')
      await until(`${tid('brain-tab-board')}?.getAttribute('aria-pressed') === 'true' && document.body.innerText.includes('Revisar o deploy')`, 'tarefa no Kanban do Segundo Cérebro')
      await sleep(300)
      await shot('cerebro-kanban')
    })

    await step('memoria', async () => {
      // Personal memory: a fact added in Configurações > Memória shows in the list with its author.
      await js(`location.hash = '#/configuracoes/memoria'`)
      await until(`!!${tid('set-memory')} && !!${tid('memory-add')}`, 'página de memória')
      await type('memory-add', 'Prefiro respostas curtas e em português.')
      await js(`document.querySelector('[data-testid=memory-add]').form.requestSubmit()`)
      await until(`${all('memory-item')}.some((e) => e.innerText.includes('respostas curtas'))`, 'fato salvo')
      await shot('memoria')
      const shows = (txt) => `${all('memory-item')}.some((e) => e.innerText.includes(${JSON.stringify(txt)}))`
      // The page's first list arrives late, after a fact was added: the fact stays on screen.
      await js(`location.hash = '#/configuracoes/aparencia'`)
      await until(`!${tid('memory-add')}`, 'fora da página de memória')
      await js(`void (() => { const real = window.fetch; window.fetch = async (u, ...a) => {
        const r = await real(u, ...a)
        if (!String(u).includes('/api/memory?') || window.lateList) return r
        window.lateList = 'held'
        await new Promise((go) => setTimeout(go, 1500))
        setTimeout(() => { window.lateList = 'in' }, 200)
        return r
      } })()`)
      await js(`location.hash = '#/configuracoes/memoria'`)
      await until(`!!${tid('memory-add')} && window.lateList === 'held'`, 'página de memória com a primeira lista atrasada')
      await type('memory-add', 'O deploy é na terça.')
      await js(`document.querySelector('[data-testid=memory-add]').form.requestSubmit()`)
      await until(shows('O deploy é na terça.'), 'fato novo na tela')
      await until(`window.lateList === 'in'`, 'a lista atrasada chegou')
      ok(await js(shows('O deploy é na terça.')), 'a lista atrasada apagou da tela o fato que acabou de ser salvo')
      // Written or removed elsewhere (an AI, another window): the open page follows.
      const other = (await api('/api/memory', { method: 'POST', body: JSON.stringify({ text: 'Anotado por fora.' }) })).body
      await until(shows('Anotado por fora.'), 'fato de fora na página aberta', 3000)
      await api('/api/memory/remove', { method: 'POST', body: JSON.stringify({ id: other.id }) })
      await until(`!${shows('Anotado por fora.')}`, 'fato removido por fora saiu da página aberta', 3000)
      // Learned in one project: the row says which, and one click makes it valid in all of them.
      const home = (await api('/api/state')).body.projects[0]
      await api('/api/memory', { method: 'POST', body: JSON.stringify({ text: 'O cliente paga às sextas.', projectId: home.id }) })
      await until(`${tid('memory-project')}?.innerText.includes(${JSON.stringify(home.name)})`, 'o projeto do fato aparece na linha')
      await shot('memoria-projeto')
      await click('memory-everywhere')
      await until(`!${tid('memory-project')} && ${shows('O cliente paga às sextas.')}`, 'fato valendo em todos os projetos')
    })

    await step('diario-sozinho', async () => {
      // The project log writes itself unless the person turns that off, on the page of the AIs' memory.
      await go('#/configuracoes/memoria', 'set-autoNotes')
      ok(await js(`${tid('set-autoNotes')}.getAttribute('aria-checked') === 'true'`), 'anotar sozinho vem ligado')
      await shot('diario-sozinho')
      await click('set-autoNotes')
      await until(`${tid('set-autoNotes')}.getAttribute('aria-checked') === 'false'`, 'desligado')
      ok((await api('/api/state')).body.settings.prefs.autoNotes === false, 'o motor sabe que está desligado')
      await click('reset-autoNotes')
      await until(`${tid('set-autoNotes')}.getAttribute('aria-checked') === 'true'`, 'ligado de novo')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('diario-sozinho-claro')
      await width(420)
      await shot('diario-sozinho-claro-estreito')
      await width(W)
    })

    await step('conectores', async () => {
      // A local MCP connector (our fake stdio server): saved, then "Testar conexão" lists its tools.
      await js(`location.hash = '#/configuracoes/conectores'`)
      await until(`!!${tid('connector-new')}`, 'página de conectores')
      await shot('conectores')
      await click('connector-new')
      await until(`!!${tid('connector-form')}`, 'formulário do conector')
      const mcpFake = JSON.stringify('"' + path.join(root, 'engine', 'testbin', 'fake-mcp.mjs') + '"')
      await js(`(() => { const f = document.querySelector('[data-testid=connector-form]')
        const set = (el, v) => { Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) }
        set(f.querySelector('input'), 'Teste local')
        set(f.querySelector('input[placeholder="Ex.: npx"]'), 'node')
        set(f.querySelector('input[placeholder="Ex.: -y …"]'), ${mcpFake}) })()`)
      await click('connector-save')
      await until(`${all('connector-item')}.some((e) => e.innerText.includes('Teste local'))`, 'conector salvo')
      await js(`document.querySelector('[data-testid=connector-item] [data-testid=connector-test]')?.click()`)
      await until(`/ferramenta/.test(document.querySelector('[data-testid=connector-item]')?.innerText ?? '')`, 'teste de conexão', 20_000)
      await shot('conector-testado')
      await js(`document.querySelector('[data-testid=connector-search]')?.scrollIntoView()`)
      await shot('conectores-lista')
      await click('connector-cat-notion')
      await until(`!!${tid('connector-detail')}`, 'detalhe do conector')
      await sleep(300)
      await shot('conector-detalhe')
      // A service that needs something from the person says so before connecting, and a refusal is told in words.
      await js(`document.querySelector('.conn-crumb-btn').click()`)
      await click('connector-cat-datadog')
      await until(`/US1/.test(${tid('connector-note')}?.innerText ?? '')`, 'aviso do serviço')
      await sleep(300)
      await shot('conector-aviso')
      await js(`(() => { const real = window.fetch; window.fetch = (u, o) => String(u).endsWith('/api/connectors/signin')
        ? (window.fetch = real, Promise.resolve(new Response(JSON.stringify({ error: 'registration_failed', text: ${JSON.stringify('O serviço não aceitou o OpenWizard (HTTP 400). Alguns só aceitam apps que eles mesmos aprovaram. Se ele oferecer uma chave de acesso, use o conector Personalizado.')} }), { status: 502 })))
        : real(u, o) })()`)
      await click('connector-connect')
      await until(`/não aceitou/.test(document.querySelector('.conn-detail-err')?.innerText ?? '')`, 'recusa em palavras simples')
      await shot('conector-recusa')
      await js(`document.querySelector('.conn-crumb-btn').click()`)
      // Waiting for the browser: one Cancel, and it takes back the connector that was only waiting.
      await click('connector-cat-notion')
      await until(`!!${tid('connector-connect')}`, 'detalhe do Notion')
      const savedConns = async () => (await api('/api/connectors')).body.connectors.length
      const connsBefore = await savedConns()
      await js(`(() => { const real = window.fetch, open = window.open; window.open = () => null
        window.__undo = () => { window.fetch = real; window.open = open }
        const say = (x) => Promise.resolve(new Response(JSON.stringify(x), { status: 200, headers: { 'content-type': 'application/json' } }))
        window.fetch = (u, o) => /\\/connectors\\/signin\\/cancel$/.test(String(u)) ? (window.__cancelled = true, say({ ok: true }))
          : /\\/connectors\\/signin$/.test(String(u)) ? say({ flowId: 'tour', url: 'about:blank', handsTo: '' })
          : /\\/connectors\\/signin\\//.test(String(u)) ? say({ phase: 'waiting' }) : real(u, o) })()`)
      await click('connector-connect')
      const cancels = `[...${tid('connector-detail')}.querySelectorAll('button')].filter((b) => b.innerText.trim() === ${JSON.stringify(T('common.cancel'))})`
      await until(`!!${tid('connector-detail')}.querySelector('.conn-banner')`, 'aguardando o navegador')
      ok((await js(`${cancels}.length`)) === 1, `botões Cancelar na espera: ${await js(`${cancels}.length`)}`)
      ok((await savedConns()) === connsBefore + 1, 'conector à espera do login')
      for (const w of [W, 900]) {
        await width(w)
        await shot(`conector-aguardando-${w}`)
        nativeTheme.themeSource = 'light'
        await sleep(400)
        await shot(`conector-aguardando-claro-${w}`)
        nativeTheme.themeSource = 'dark'
        await sleep(400)
      }
      await width(W)
      await js(`${cancels}[0].click()`)
      await until(`!!${tid('connector-connect')} && !${tid('connector-detail')}.querySelector('.conn-banner') && window.__cancelled`, 'Cancelar volta ao Conectar')
      for (let i = 0; (await savedConns()) !== connsBefore; i++) ok(i < 50, 'o conector cancelado ficou salvo'), await sleep(100)
      // A saved one signing in again: still one Cancel, and cancelling keeps the connector.
      const again = await api('/api/connectors', { method: 'POST', body: JSON.stringify({ name: 'Notion', kind: 'remote', brand: 'notion', catalogId: 'notion', auth: 'oauth', url: 'https://mcp.notion.com/mcp', enabled: true, projects: null, agents: null }) })
      await js(`location.hash = '#/configuracoes/memoria'`)
      await until(`!${tid('connector-detail')}`, 'saiu dos conectores')
      await js(`location.hash = '#/configuracoes/conectores'`)
      await until(`!!${tid('connector-cat-notion')}`, 'de volta aos conectores')
      await click('connector-cat-notion')
      await until(`!!${tid('connector-detail')}?.querySelector('[data-testid=connector-item]')`, 'Notion salvo no detalhe')
      await click('connector-connect')
      await until(`${cancels}.length > 0`, 'aguardando o novo login')
      ok((await js(`${cancels}.length`)) === 1, `botões Cancelar no novo login: ${await js(`${cancels}.length`)}`)
      await shot('conector-novo-login')
      await js(`${cancels}[0].click()`)
      await until(`${cancels}.length === 0`, 'novo login cancelado')
      ok((await savedConns()) === connsBefore + 1, 'cancelar o novo login apagou o conector salvo')
      await api('/api/connectors/remove', { method: 'POST', body: JSON.stringify({ id: again.body.connector.id }) })
      await js(`window.__undo()`)
      await js(`document.querySelector('.conn-crumb-btn').click()`)
      await click('connector-cat-monday')
      await until(`/monday MCP/.test(${tid('connector-note')}?.innerText ?? '')`, 'aviso do monday.com')
      await js(`document.querySelector('.conn-crumb-btn').click()`)
      await click('connector-cat-figma')
      await click('connector-connect')
      await until(`/Enable desktop MCP server/.test(document.querySelector('.conn-dialog-scroll')?.innerText ?? '')`, 'passos do Figma')
      await sleep(300)
      await shot('conector-figma')
      await js(`document.querySelector('.conn-dialog-close').click()`)
      await js(`document.querySelector('.conn-crumb-btn')?.click()`)
      await until(`!!${tid('connector-cat-make')}`, 'lista de conectores')
      await js(`${tid('connector-cat-make')}.scrollIntoView({ block: 'center' })`)
      await shot('conectores-novos')
    })

    await step('uso', async () => {
      // After the replayed turns there is real usage: cards, the daily token chart, by project and by agent.
      await js(`location.hash = '#/uso'`)
      await until(`!!${tid('use-metric-cost')}`, 'página de uso')
      await click('use-metric-cost')
      await until(`!!${tid('usage')} && !!document.querySelector('.use-table tbody tr td')`, 'página de uso')
      await shot('uso')
      await click('use-metric-limits')
      await until(`!!(${tid('use-plans')} || ${tid('empty-state')})`, 'aba de limites')
      await shot('uso-limites')
    })

    await step('acessibilidade', async () => {
      const c = await newConv('Acessível')
      scenario('claude-approval-allow')
      await openConv(c)
      await sendText('Use a ferramenta Bash agora para executar: mkdir teste-oi')
      await until(`!!${tid('approval')}`, 'cartão de aprovação', 15_000)
      await js(`${tid('timeline')}.focus()`)
      key('F', [MOD])
      await until(`!!${tid('find')}`, 'barra de busca')
      const unnamed = await js(`[...document.querySelectorAll('button, input, textarea, select, a[href], [role=button]')].filter((e) => {
        const r = e.getBoundingClientRect(); if (!r.width || !r.height || e.closest('[aria-hidden=true]')) return false
        const name = e.getAttribute('aria-label') || e.getAttribute('title') || e.getAttribute('aria-labelledby') || e.innerText?.trim() || e.getAttribute('placeholder') || (e.id && document.querySelector('label[for=' + JSON.stringify(e.id) + ']'))
        return !name }).map((e) => e.outerHTML.slice(0, 120))`)
      ok(!unnamed.length, `sem nome acessível: ${unnamed.join(' || ')}`)
      // Tab reaches the composer, the approval card, the message actions and the find bar; the ring is visible.
      await js(`document.body.focus()`)
      const reached = new Set()
      let ring = false
      for (let i = 0; i < 120 && reached.size < 4; i++) {
        key('Tab')
        await sleep(20)
        const r = await js(`(() => { const e = document.activeElement; if (!e) return null; const s = getComputedStyle(e)
          const at = (id) => !!e.closest('[data-testid=' + id + ']') || e.getAttribute('data-testid') === id
          return { ids: ['composer-input', 'approval', 'msg-actions', 'find'].filter(at), ring: (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none' } })()`)
        r?.ids.forEach((x) => reached.add(x))
        ring ||= !!r?.ring
      }
      ok(reached.size === 4, `Tab não alcançou: ${['composer-input', 'approval', 'msg-actions', 'find'].filter((x) => !reached.has(x)).join(', ')}`)
      ok(ring, 'nenhum anel de foco visível')
      ok(await js(`${all('conv-row')}.every((r) => [...r.querySelectorAll('.dot, [class*=dot]')].every((d) => d.getAttribute('aria-label') || d.closest('[aria-hidden=true]')))`), 'ponto de status sem rótulo')
      key('Escape')
      await click('approve')
      await turnDone(c)
      await settle()
    })

    await step('larguras-900-560-400-1180-1024', async () => {
      await openConv(CONV.md)
      await click('model-chip') // model and access level change from the header pill
      await until(`!!${tid('model-effort')}?.querySelector('[role=radio][aria-checked=true]')`, 'popover de modelo e nível')
      await shot('modelo-popover')
      key('Escape')
      await until(`!${tid('model-form')}`, 'Esc fechou o popover de modelo')
      await click('access-chip')
      await until(`!!${tid('access-form')}`, 'popover de nível de acesso')
      await shot('acesso-popover')
      key('Escape')
      await until(`!${tid('access-form')}`, 'Esc fechou o popover de acesso')
      const geo = () => js(`(() => { const c = ${tid('timeline')}.getBoundingClientRect(), k = ${tid('composer-input')}.getBoundingClientRect(); return { w: Math.round(c.width), l: Math.round(c.left), kl: k.left, kr: k.right, kb: k.bottom } })()`)
      for (const w of [900, 560, 400]) {
        await width(w)
        const sw = await js('document.documentElement.scrollWidth')
        ok(sw <= w + 1, `rolagem horizontal em ${w}px (${sw}px)`)
        const g = await geo()
        ok(g.kl >= 0 && g.kr <= w + 1 && g.kb <= H + 1, `caixa cortada em ${w}px: ${JSON.stringify(g)}`)
        ok(g.w >= 240, `coluna de texto com ${g.w}px em ${w}px`)
        await shot(`largura-${w}`)
        if (w > 599) continue
        for (const id of ['sidebar-toggle', 'panel-toggle']) {
          if (!(await js(`!!${tid(id)}`))) continue
          const before = await geo()
          await click(id)
          await sleep(400)
          const after = await geo()
          ok(after.w === before.w && after.l === before.l, `abrir ${id} em ${w}px mudou a conversa: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
          await shot(`largura-${w}-${id}`)
          key('Escape')
          await sleep(300)
        }
      }
      for (const w of [1180, 1024]) {
        await width(w)
        await panelOpen('files')
        await sleep(300)
        const g = await geo()
        ok(g.w >= 560, `coluna com ${g.w}px em ${w}px com o painel aberto`)
        await shot(`largura-${w}-painel`)
        await click('panel-toggle')
      }
      await width(W)
    })

    await step('estreitas', async () => {
      // The newer pages at phone-ish widths: no horizontal scroll, captures for review.
      const pages = [['bots', '#/bots'], ['bots-galeria', '#/bots/galeria'], ['bots-canais', '#/bots/canais'], ['rotinas', '#/rotinas'], ['conectores', '#/configuracoes/conectores'], ['memoria', '#/configuracoes/memoria']]
      for (const w of [560, 400]) {
        await width(w)
        for (const [name, hash] of pages) {
          await js(`location.hash = ${JSON.stringify(hash)}`)
          await sleep(500)
          const sw = await js('document.documentElement.scrollWidth')
          ok(sw <= w + 1, `rolagem horizontal em ${name} a ${w}px (${sw}px)`)
          await shot(`estreita-${w}-${name}`)
        }
      }
      await width(W)
    })

    await step('claro', async () => {
      nativeTheme.themeSource = 'light'
      await openConv(CONV.md)
      await sleep(400)
      const l = await lum()
      ok(l > 0.75, `fundo não parece claro (${l})`)
      await shot('claro-markdown')
      await click('model-chip')
      await until(`!!${tid('model-form')}`, 'popover de modelo no tema claro')
      await shot('modelo-popover-claro')
      key('Escape')
      await until(`!${tid('model-form')}`, 'Esc fechou popover de modelo no claro')
      await click('access-chip')
      await until(`!!${tid('access-form')}`, 'popover de acesso no tema claro')
      await shot('acesso-popover-claro')
      key('Escape')
      await until(`!${tid('access-form')}`, 'Esc fechou popover de acesso no claro')
      for (const w of [900, 560, 400]) await width(w), await sleep(300), await shot(`claro-largura-${w}`)
      await width(W)
      await openConv(CONV.falha)
      await shot('claro-falha')
    })

    await step('abas-muitas', async () => {
      // Production header: breadcrumb "<projeto> / <título>" with double-click inline rename, three right-side toggles with
      // shortcut tooltips, and split via Mod+\ (no open-chat tab strip in the header).
      const a = await newConv('Conversa cabeçalho A')
      const b = await newConv('Conversa cabeçalho B')
      await openConv(a)
      await until(`${tid('conv-header-title')}?.innerText.trim() === 'Conversa cabeçalho A'`, 'título da conversa no cabeçalho')
      ok(!(await js(`!!${tid('tabs')}`)), 'faixa de abas de conversas não deve aparecer no cabeçalho')
      await openConv(b)
      await until(`${tid('conv-header-title')}?.innerText.trim() === 'Conversa cabeçalho B'`, 'título atualizou ao trocar de conversa')
      // Double-click title to rename inline.
      await js(`${tid('conv-header-title')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      await until(`!!${tid('conv-title-input')}`, 'campo de renomear no cabeçalho')
      await js(`(() => { const e = ${tid('conv-title-input')}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, 'Título renomeado'); e.dispatchEvent(new Event('input', { bubbles: true })); e.focus() })()`)
      key('Enter')
      await until(`!${tid('conv-title-input')} && ${tid('conv-header-title')}?.innerText.trim() === 'Título renomeado'`, 'título renomeado no cabeçalho')
      // Three right-side toggles with shortcut tooltips.
      const tips = await js(`({ td: ${tid('thread-details')}?.title ?? '', term: ${tid('terminal-toggle')}?.title ?? '', panel: ${tid('panel-toggle')}?.title ?? '' })`)
      ok(/Shift\+B|⇧B/.test(tips.td), `tooltip do painel da thread sem atalho: ${tips.td}`)
      ok(/\+J|⌘J/.test(tips.term), `tooltip do terminal sem atalho: ${tips.term}`)
      ok(/Alt\+B|⌥B/.test(tips.panel), `tooltip do painel direito sem atalho: ${tips.panel}`)
      // Mod+J opens the Terminal tab in the panel, and closes it on second press.
      await js('document.activeElement?.blur()')
      key('J', [MOD])
      await until(`!!${tid('panel-tab-terminal')}`, 'Mod+J abriu a aba Terminal')
      key('J', [MOD])
      await until(`!document.querySelector('.panel-col')`, 'Mod+J fechou o painel do Terminal')
      // Mod+\ opens the previous conversation beside this one, and closes the split on second press.
      key('\\', [MOD])
      await until(`!!${tid('pane-2')}`, 'Mod+\\ abriu conversa ao lado')
      await shot('abas-faixa')
      key('\\', [MOD])
      await until(`!${tid('pane-2')}`, 'Mod+\\ fechou conversa dividida')
      await cmd('conversation.archive', { conversationId: a, archived: true })
      await cmd('conversation.archive', { conversationId: b, archived: true })
    })

    await step('nao-dormir', async () => {
      const kind = process.platform === 'win32' ? 'prevent-display-sleep' : 'prevent-app-suspension'
      const held = (want, what) => ok(JSON.stringify(holds()) === JSON.stringify(want), `${what}: ${JSON.stringify(holds())}`)
      const open = async (textNow, what) => {
        await click('awake')
        await until(`(${tid('awake-now')}?.innerText ?? '').startsWith(${JSON.stringify(textNow)})`, what)
      }
      const shut = async () => {
        key('Escape')
        await until(`!${tid('awake-now')}`, 'menu fechado')
      }
      await openConv(CONV.md)
      awake.start(powerMonitor)
      held([], 'parado não segura nada')
      await open('Em espera', 'diz que espera um trabalho')
      await shot('nao-dormir-espera')
      await shut()
      awake.busy(true)
      held([kind], 'com trabalho segura')
      await until(`${tid('awake')}.classList.contains('awake-on')`, 'botão aceso')
      powerMonitor.emit('resume')
      powerMonitor.emit('unlock-screen')
      held([kind], 'depois de acordar segura uma vez só')
      await open('Ativo agora', 'diz que está ativo')
      await shot('nao-dormir')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('nao-dormir-claro')
      await width(700)
      if (!(await has('awake-now'))) await open('Ativo agora', 'aberto na janela estreita')
      const box = await js(`(() => { const r = ${tid('awake-now')}.closest('.pop').getBoundingClientRect(); return [r.left, r.top, innerWidth - r.right, innerHeight - r.bottom] })()`)
      ok(box.every((v) => v >= 0), `menu fora da janela estreita: ${box}`)
      await shot('nao-dormir-estreito')
      await width(W)
      nativeTheme.themeSource = 'dark'
      if (await has('awake-now')) await shut()
      awake.busy(false)
      held([], 'solta quando o trabalho acaba')
      await click('awake')
      await until(`!!${tid('awake-always')}`, 'modos')
      await click('awake-always')
      await until(`${tid('awake')}.classList.contains('awake-on')`, 'sempre: aceso')
      held([kind], 'sempre')
      refuseAwake = true
      powerMonitor.emit('resume')
      held([], 'recusado')
      await open('Não está ativo', 'conta que o sistema recusou')
      await shot('nao-dormir-recusado')
      refuseAwake = false
      await click('awake-always')
      await until(`${tid('awake')}.classList.contains('awake-on')`, 'escolher de novo tenta outra vez')
      await click('awake')
      await until(`!!${tid('awake-off')}`, 'modos')
      await click('awake-off')
      await until(`!${tid('awake')}.classList.contains('awake-on')`, 'normal: apagado')
      held([], 'normal')
      awake.set('always')
      held([kind], 'sempre, antes de sair')
      awake.quit()
      held([], 'solta ao sair')
    })

    await step('uso-na-base', async () => {
      await openConv(CONV.md)
      await until(`!!${tid('usage-pop')} && ${tid('usage-pop')}.innerText.includes('70%')`, 'uso no rodapé com 70%')
      const barText = await text('usage-pop')
      ok(barText.includes('40%'), `o rodapé não mostra a semanal: ${barText}`)
      ok(!/Usado/i.test(barText), `o rodapé não deve mostrar o rótulo Usado: ${barText}`)
      ok(!/\b\d+h\b/.test(barText), `o rodapé compacto não deve mostrar tempo de reset: ${barText}`)
      const provs = await js(`[...document.querySelectorAll('[data-testid=usage-item]')].map((e) => e.getAttribute('data-provider'))`)
      ok(provs.includes('claude') && provs.includes('codex') && provs.includes('antigravity'), `rodapé deve mostrar Claude, Codex e Antigravity: ${JSON.stringify(provs)}`)
      await click('usage-pop')
      await until(`!!${tid('usage-popover')} && ${all('usage-row')}.length >= 3`, 'lista de uso com Claude, Codex e Antigravity')
      await hover('usage-row', 0)
      await until(`!!${tid('usage-side')}`, 'painel lateral com todas as janelas')
      const side = await text('usage-side')
      ok(/opus/i.test(side) && /70%/.test(side) && /40%/.test(side) && /55%/.test(side), `janelas: ${side}`)
      ok(/atualizado (agora|há)/.test(side), `sem a idade dos números depois de abrir: ${side}`)
      await shot('uso-lista')
      await hover('usage-row', 2)
      await until(`${tid('usage-side')}.innerText.includes('Claude + GPT')`, 'Antigravity mostra os dois grupos')
      await shot('uso-antigravity')
      await click('usage-refresh')
      await until(`${tid('usage-refresh')}.disabled && ${tid('usage-refresh')}.innerText.includes('Lendo')`, 'Atualizar lê na hora e mostra que está lendo')
      await shot('uso-lendo')
      await until(`!${tid('usage-refresh')}.disabled`, 'leitura terminada')
      key('Escape')
      await until(`!${tid('usage-popover')}`, 'lista fechada')
      await go('#/uso', 'usage')
      await click('use-metric-cost')
      await until(`!!${tid('use-breakdown')}`, 'página de uso com detalhamento por dia')
      await shot('uso-pagina')
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await shot('uso-pagina-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(400)
    })

    await step('lateral-side-btw', async () => {
      const c = await newConv('Principal')
      scenario('claude-turn')
      await openConv(c)
      await sendText('/side qual é a cor do céu?')
      await until(`!!${tid('pane-2')} && ${tid('pane-2')}.innerText.length > 0`, 'conversa lateral ao lado')
      await until(`${tid('pane-2')}.innerText.includes('qual é a cor do céu?')`, 'a pergunta foi para a lateral')
      ok(!(await js(`${tid('timeline')}.innerText.includes('qual é a cor do céu?')`)), 'a pergunta não deveria ir para a conversa principal')
      await shot('lateral-side')
      await js(`document.querySelector('[data-testid=pane-2] .pane-close')?.click()`)
      await until(`!${tid('pane-2')}`, 'divisão fechada')
      await click('thread-details')
      await until(`!!${tid('td-side-chats')}`, 'a lateral na lista de detalhes')
      key('Escape')
      await until(`!${tid('thread-details-card')}`, 'detalhes fechados')
    })

    await step('servidor-da-ia', async () => {
      const c = await newConv('Site da padaria')
      scenario('claude-read-tool') // a server counts as the AI's only after it used a tool
      fs.writeFileSync(path.join(BIN, 'dev-server'), '')
      await openConv(c)
      await sendText('Rode o site para eu ver.')
      await turnDone(c)
      fs.rmSync(path.join(BIN, 'dev-server'))
      await js(`document.querySelector('.conversation > .top [data-testid=conv-menu]').click()`)
      await until(`!!${tid('server-stop')} || ((${tid('servers-none')} || ${tid('local-server')}) && ${tid('servers-refresh')}.click(), false)`, 'o servidor da IA com o botão Parar no menu "..."', 30_000) // it may still be starting: looks again
      ok(await js(`${tid('server-stop')}.closest('.td-server').innerText.includes(${JSON.stringify(T('td.serverMine'))})`), 'não diz que foi a IA deste chat')
      await js(`${tid('server-stop')}.scrollIntoView({ block: 'center' })`)
      await shot('servidor-da-ia')
      nativeTheme.themeSource = 'light'
      await sleep(300)
      await shot('servidor-da-ia-claro')
      nativeTheme.themeSource = 'dark'
      await click('server-stop')
      await until(`!!${tid('servers-refresh')} && !${tid('server-stop')} && (!!${tid('servers-none')} || !!${tid('local-server')})`, 'parou e saiu da lista', 20_000)
      key('Escape')
    })

    await step('conector-pergunta', async () => {
      const rec = fs.readFileSync(path.join(RECS, 'claude-approval-allow.jsonl'), 'utf8').trim().split('\n')
      const asks = (name, request) => {
        const file = path.join(HOME, `claude-conector-${name}.jsonl`)
        fs.writeFileSync(file, rec.map((l) => {
          const e = JSON.parse(l)
          const m = e.dir === 'out' && JSON.parse(e.line)
          if (m?.type !== 'control_request') return l
          return JSON.stringify({ ...e, line: JSON.stringify({ ...m, request: { subtype: 'elicitation', mcp_server_name: 'agenda', ...request } }) })
        }).join('\n') + '\n')
        return file
      }
      const c = await newConv('Agenda')
      await openConv(c)
      const url = 'https://agenda.example/entrar?pedido=1234'
      scenario(asks('link', { mode: 'url', message: 'Entre na sua conta para eu ver os horários.', url, elicitation_id: 'e1' }))
      await sendText('Marque uma reunião amanhã.')
      await until(`!!${tid('approve-link')}`, 'cartão do link', 15_000)
      ok((await text('approval-url')).trim() === url, `endereço: ${await text('approval-url')}`)
      await shot('conector-link')
      nativeTheme.themeSource = 'light'
      await sleep(300)
      await shot('conector-link-claro')
      await click('deny')
      await until(`!${tid('approve-link')}`, 'link recusado')
      const d = await newConv('Agenda nova')
      await openConv(d)
      scenario(asks('form', { mode: 'form', message: 'Faltam os dados da reunião.', requested_schema: { type: 'object', required: ['titulo', 'pessoas'], properties: {
        titulo: { type: 'string', title: 'Título' }, pessoas: { type: 'integer', title: 'Quantas pessoas?' }, sala: { type: 'string', title: 'Sala', enum: ['a', 'b'], enumNames: ['Azul', 'Verde'] } } } }))
      await sendText('Marque uma reunião amanhã.')
      await until(`!!document.querySelector('.qa')`, 'formulário do conector', 15_000)
      await shot('conector-formulario-claro')
      nativeTheme.themeSource = 'dark'
      await sleep(300)
      await shot('conector-formulario')
      // The recording waits for another answer: both turns end here, or the next steps meet them still running.
      for (const id of [c, d]) {
        const turnId = (await snap(id))?.turn?.id
        if (turnId) await cmd('turn.stop', { turnId })
      }
      await settle()
    })

    await step('detalhes-abrir-em-e-servidores', async () => {
      await openConv(CONV.md)
      await click('thread-details')
      await until(`!!${tid('thread-details-card')} && !!${tid('td-open-in')} && !!${tid('td-scripts')} && !!${tid('git-init')}`, 'painel da thread com Abrir em, scripts e Inicializar Git')
      await shot('detalhes-abrir-em')
      key('Escape')
      await until(`!${tid('thread-details-card')}`, 'detalhes fechados')
      await js(`document.querySelector('.conversation > .top [data-testid=conv-menu]').click()`) // the sidebar rows have a conv-menu too
      await until(`!!${tid('open-in-files')} && !!${tid('servers-refresh')}`, 'Abrir em e servidores no menu "..."')
      await until(`!!${tid('servers-none')} || ${all('local-server')}.length > 0`, 'procura de servidores terminou', 20_000)
      key('Escape')
    })

    await step('painel-via-ferramenta', async () => {
      const c = await newConv('Painel agente')
      await openConv(c)
      const r = await fetch(`${BASE}/api/conversations/${encodeURIComponent(c)}/panel`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'open', kind: 'notes' }),
      })
      ok(r.status === 200, `POST /panel respondeu ${r.status}`)
      await until(`!!${tid('panel-tab-notes')} && ${tid('panel-tab-notes')}.getAttribute('aria-selected') === 'true'`, 'aba Notas aberta pelo motor')
      await shot('painel-notas-agente')
      await cmd('conversation.archive', { conversationId: c, archived: true })
    })
    await step('fim-do-turno-silencioso', async () => {
      // Turn with no file changes: side panel must stay closed, no changed-files summary, and no diary nudge/chip.
      const c = await newConv('Turno silencioso')
      await openConv(c)
      if (await js(`!!document.querySelector('.panel-col')`)) await click('panel-toggle')
      await until(`!document.querySelector('.panel-col')`, 'painel fechado antes do turno')
      scenario('claude-turn')
      await sendText('Responda com uma frase curta.')
      await until(`document.querySelectorAll('[data-testid=msg-agent]').length >= 1 && !${tid('stop')}`, 'resposta do turno silencioso terminou', 20_000)
      await settle()
      await sleep(300)
      ok(!(await js(`!!document.querySelector('.panel-col')`)), 'painel abriu sozinho em turno sem mudanças')
      ok(!(await has('log-nudge')), 'chip "Nada anotado no diário ainda" apareceu')
      ok(!(await has('log-noted')), 'chip de diário apareceu sem anotação')
      ok(!(await has('turn-summary')), 'card de arquivos alterados apareceu sem mudanças')
      await cmd('conversation.archive', { conversationId: c, archived: true })
    })
    await step('polimento-agentes', async () => {
      // 1. Model Picker: production's size and rows: one line per model, no speed / quality / cost bars.
      await openConv(CONV.md)
      await click('model-chip')
      await until(`!!${tid('model-form')} && ${tid('model-form')}.querySelectorAll('[role=option]').length >= 1`, 'seletor de modelos com a lista')
      const mp = await js(`(() => { const f = ${tid('model-form')}, r = f.getBoundingClientRect(), row = f.querySelector('[role=option]').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), row: Math.round(row.height), bars: f.querySelectorAll('.mp-pips, [data-testid=mp-metrics]').length } })()`)
      ok(mp.bars === 0, `seletor sem barras de velocidade/qualidade/custo (${mp.bars})`)
      ok(mp.w <= 560 && (mp.w < 540 || mp.h <= 360),`seletor do tamanho da produção (${mp.w}x${mp.h})`)
      ok(mp.row <= 36, `linha de modelo em uma linha só (${mp.row}px)`)
      await shot('model-picker-bars')
      key('Escape')
      await until(`!${tid('model-form')}`, 'seletor de modelos fechado')

      // 2. Running Now: active agents strip shows background turn with Stop control.
      const bg = await newConv('Turno em segundo plano')
      await openConv(bg)
      scenario('claude-stop-during-tool')
      await sendText('Use a ferramenta Bash agora para executar: sleep 20 && echo fim')
      await until(`!!${tid('running-now-pill')}`, 'pill rodando agora apareceu', 15_000)
      await openConv(CONV.md)
      // "Rodando agora" lives only in the header pill: the sidebar no longer repeats it
      await until(`!!${tid('running-now-pill')} && !${tid('active-agents-strip')}`, 'turno em segundo plano só no pill rodando agora')
      await shot('running-now')
      await click('running-now-pill')
      await until(`!!${tid('running-now-pop')} && ${tid('running-now-pop')}.innerText.includes('Turno em segundo plano') && !!${tid('running-now-stop')}`, 'popover rodando agora com lista viva e parar')
      await sleep(150)
      await shot('running-now-pop')
      await js(`document.documentElement.dataset.theme = 'light'`)
      await sleep(150)
      await shot('running-now-pop-claro')
      await js(`delete document.documentElement.dataset.theme`)
      const stopsBefore = sent('turn.stop').length
      await click('running-now-stop')
      for (let i = 0; i < 40 && sent('turn.stop').length === stopsBefore; i++) await sleep(100)
      ok(sent('turn.stop').length > stopsBefore, 'parar no popover rodando agora não mandou turn.stop')
      key('Escape')
      await until(`!${tid('running-now-pill')}`, 'pill rodando agora limpou após parar', 15_000)
      await settle()
      await cmd('conversation.archive', { conversationId: bg, archived: true })

      // 3. Consistent empty state in a fresh chat: soft tile icon + one line + one action.
      const emptyC = await newConv('Conversa vazia')
      await openConv(emptyC)
      await until(`!!document.querySelector('.tl-empty-wrap [data-testid=empty-state] .empty-state-icon') && !!document.querySelector('.tl-empty-wrap [data-testid=empty-state] button')`, 'estado vazio consistente na conversa')
      await shot('empty-state-chat')
      await cmd('conversation.archive', { conversationId: emptyC, archived: true })
    })
    await step('encerrar-e-reabrir', async () => {
      // Create a fresh conversation in p-antigo (which already has 2 auto-settled chats in "2 em espera").
      const c = `c-settle-${randomUUID().slice(0, 8)}`
      const created = await cmd('conversation.create', { conversationId: c, agentId: 'claude', title: 'Conversa para encerrar', projectId: 'p-antigo' })
      ok(created?.receipt?.status === 'accepted', `conversation.create: ${JSON.stringify(created)}`)
      await openConv(c)
      const group = `${all('project-group')}.find((g) => g.innerText.includes('Projeto antigo'))`
      const pill = `${group}?.querySelector('[data-testid=project-settled-toggle]')`
      await until(`${pill}?.innerText.includes(${JSON.stringify(T('side.standby', { n: 2 }))})`, 'pill 2 em espera antes de encerrar')
      // Settle from the header "..." menu.
      await js(`document.querySelector('.conversation > .top [data-testid=conv-menu]').click()`)
      await until(`!!${tid('conv-menu-settle')}`, 'item Encerrar chat no menu')
      await click('conv-menu-settle')
      await until(`${pill}?.innerText.includes(${JSON.stringify(T('side.standby', { n: 3 }))})`, 'pill cresceu para 3 em espera')
      await until(`!!${tid('settled-footer')} && !!${tid('settled-reopen')}`, 'rodapé de conversa encerrada apareceu')
      await shot('conversa-encerrada')
      // Reopen from the settled footer.
      await click('settled-reopen')
      await until(`!${tid('settled-footer')} && ${pill}?.innerText.includes(${JSON.stringify(T('side.standby', { n: 2 }))})`, 'reaberta pelo rodapé e pill voltou para 2 em espera')
      await cmd('conversation.archive', { conversationId: c, archived: true })
    })
    await step('enviar-durante-resposta-enfileira', async () => {
      const c = await newConv('Fila padrão')
      await openConv(c)
      scenario('claude-two-turns 4')
      await sendText('Responda só: um')
      for (const end = Date.now() + 15_000; Date.now() < end && (await snap(c))?.turn?.state !== 'running'; await sleep(100));
      ok((await snap(c))?.turn?.state === 'running', 'primeiro turno não começou')
      await type('composer-input', 'Diga só: fila')
      key('Enter')
      await until(`${all('queue-row')}.some((e) => e.innerText.includes('Diga só: fila'))`, 'chip na fila apareceu', 5000)
      ok(sent('message.send').some((p) => p.payload.mode === 'queue' && p.payload.text === 'Diga só: fila'), 'Enter durante resposta não enviou mode=queue')
      ok(!sent('turn.stop').length, 'Enter durante resposta interrompeu o turno')
      await shot('enviar-enfileirado')
      for (const end = Date.now() + 40_000; Date.now() < end; await sleep(200)) {
        const s = await snap(c)
        if (!s?.turn && s?.messages?.filter((m) => m.author === 'agent' && m.status !== 'streaming').length >= 2) break
      }
      const s = await snap(c)
      ok(s.messages.filter((m) => m.author === 'agent' && m.status !== 'streaming').length === 2, 'mensagem da fila não foi enviada após o turno terminar')
      await until(`!${tid('queue-tray')}`, 'bandeja da fila sumiu ao terminar', 5000)
      await settle()
      await cmd('conversation.archive', { conversationId: c, archived: true })
    })
    await step('equipe-lider-bot-e-adicionar-membro', async () => {
      // Seed two bots and a project where Bot A is initially leader, then right-click Bot B -> Tornar líder -> confirm -> hat moves.
      // Also verify Adicionar membro popover stays open when changing model in the nested SelectMenu.
      const projId = `p-lider-${randomUUID().slice(0, 6)}`
      const seedConv = `c-lider-${randomUUID().slice(0, 6)}`
      const botA = `bot-a-${randomUUID().slice(0, 6)}`
      const botB = `bot-b-${randomUUID().slice(0, 6)}`
      const projDir = path.join(HOME, projId)
      fs.mkdirSync(projDir, { recursive: true })
      const rConv = await cmd('conversation.create', { conversationId: seedConv, agentId: 'claude', title: 'Equipe Líder', cwd: projDir })
      ok(rConv?.receipt?.status === 'accepted', `conversation.create: ${JSON.stringify(rConv)}`)
      const rProj = await cmd('project.create', { projectId: projId, name: 'Equipe Líder', conversationId: seedConv })
      ok(rProj?.receipt?.status === 'accepted', `project.create: ${JSON.stringify(rProj)}`)
      const rA = await cmd('agent.create', {
        agentId: botA,
        name: 'Theo',
        provider: 'claude',
        instructions: 'Bot A',
        persona: JSON.stringify({ template: 'dev', avatar: { shape: 1, color: 1 }, expr: 'feliz', skills: [] }),
      })
      ok(rA?.receipt?.status === 'accepted', `agent.create A: ${JSON.stringify(rA)}`)
      const rB = await cmd('agent.create', {
        agentId: botB,
        name: 'Luna',
        provider: 'claude',
        instructions: 'Bot B',
        persona: JSON.stringify({ template: 'review', avatar: { shape: 2, color: 2 }, expr: 'feliz', skills: [] }),
      })
      ok(rB?.receipt?.status === 'accepted', `agent.create B: ${JSON.stringify(rB)}`)
      const rTeam = await cmd('project.team', {
        projectId: projId,
        team: {
          leaderId: botA,
          members: [
            { id: botA, agentId: botA, model: null, level: null },
            { id: botB, agentId: botB, model: null, level: null },
          ],
          edges: [{ from: botA, to: botB }],
        },
      })
      ok(rTeam?.receipt?.status === 'accepted', `project.team: ${JSON.stringify(rTeam)}`)
      await js(`location.hash = '#/equipe'`)
      await until(`!!${tid('team-page')}`, 'página Equipe aberta')
      await click('team-project-picker')
      await until(`[...document.querySelectorAll('[role=option]')].some((o) => o.innerText.includes('Equipe Líder'))`, 'projeto Equipe Líder no seletor')
      await js(`[...document.querySelectorAll('[role=option]')].find((o) => o.innerText.includes('Equipe Líder')).click()`)
      await until(`!!document.querySelector('[data-testid=team-node][data-agent-id="${botA}"] [data-hat]') && !document.querySelector('[data-testid=team-node][data-agent-id="${botB}"] [data-hat]')`, 'chapéu inicialmente em Theo e não em Luna')

      // Right-click Luna -> Tornar líder -> confirm dialog naming both -> hat moves to Luna and leaves Theo.
      await js(`document.querySelector('[data-testid=team-node][data-agent-id="${botB}"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 300 }))`)
      await until(`!!${tid('team-node-ctx')} && !!${tid('team-ctx-make-leader')}`, 'menu de contexto com Tornar líder')
      await click('team-ctx-make-leader')
      await until(`!!${tid('confirm-leader')} && ${tid('confirm-leader')}.innerText.includes('Luna') && ${tid('confirm-leader')}.innerText.includes('Theo')`, 'confirmação citando Luna e Theo')
      await js(`document.querySelector('[data-testid=confirm-leader] .btn.primary').click()`)
      await until(`!!document.querySelector('[data-testid=team-node][data-agent-id="${botB}"] [data-hat]') && !document.querySelector('[data-testid=team-node][data-agent-id="${botA}"] [data-hat]')`, 'chapéu movido para Luna e removido de Theo')
      await shot('equipe-lider-bot')

      // Adicionar membro: opening the Modelo SelectMenu inside the Pop must NOT close the popover.
      await click('team-add')
      await until(`!!${tid('team-add-model')} && !!${tid('team-add-provider-submit')}`, 'popover Adicionar membro aberto')
      await click('team-add-model')
      await until(`!!document.querySelector('[role=listbox] [role=option]') && !!${tid('team-add-provider-submit')}`, 'lista de modelos abriu sem fechar o popover')
      await js(`(() => { const opts = [...document.querySelectorAll('[role=listbox] [role=option]')]; const pick = opts.find((o) => /opus/i.test(o.innerText)) || opts[1] || opts[0]; pick?.click() })()`)
      await until(`!!${tid('team-add-provider-submit')}`, 'popover continuou aberto após escolher o modelo')
      const beforeNodes = await js(`${all('team-node')}.length`)
      await click('team-add-provider-submit')
      await until(`${all('team-node')}.length === ${beforeNodes + 1}`, 'novo nó adicionado ao organograma')
      await until(`[...document.querySelectorAll('[data-testid=team-node] .rt-node-model')].some((e) => /opus/i.test(e.innerText))`, 'novo nó com o modelo escolhido no popover')
      await shot('equipe-adicionar-membro-modelo')
    })
    await step('rotina-multi-ia', async () => {
      const rtId = `rt-multi-${randomUUID().slice(0, 6)}`
      const created = await cmd('routine.create', {
        routineId: rtId,
        name: 'Rotina Multi-IA',
        agentId: 'claude',
        schedule: FAR_CRON,
        steps: [
          { id: 's1', kind: 'agent', prompt: 'Passo 1 no Claude' },
          { id: 's2', kind: 'agent', prompt: 'Passo 2 no Codex', provider: 'codex' },
        ],
      })
      ok(created?.receipt?.status === 'accepted', `routine.create: ${JSON.stringify(created)}`)
      const convId = created.receipt.result.conversationId
      scenario('claude-turn')
      await js(`location.hash = '#/rotinas/${rtId}'`)
      await until(`!!${tid('flow-editor')} && ${all('flow-node')}.length === 3`, 'editor de fluxo com gatilho + 2 passos')
      await until(`[...document.querySelectorAll('[data-testid=flow-node]')][2]?.innerText.includes('Codex')`, 'card do passo 2 mostra Codex')
      // Click step 2 to inspect its per-step AI picker
      await js(`document.querySelectorAll('[data-testid=flow-node]')[2].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`)
      await js(`document.querySelectorAll('[data-testid=flow-node]')[2].dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))`)
      await until(`!!${tid('flow-step-provider')} && ${tid('flow-step-provider')}.innerText.includes('Codex')`, 'inspetor do passo 2 com seletor de provedor em Codex')
      await shot('rotina-multi-ia')
      await click('flow-run')
      for (const end = Date.now() + 45_000; Date.now() < end; await sleep(300)) {
        const st = await state()
        const rt = st.routines?.find((r) => r.id === rtId)
        if (rt?.runs?.[0]?.state === 'done' || rt?.runs?.[0]?.state === 'failed') break
      }
      const st = await state()
      const rt = st.routines?.find((r) => r.id === rtId)
      ok(rt?.runs?.[0]?.state === 'done', `execução da rotina multi-IA não concluiu: ${JSON.stringify(rt?.runs?.[0])}`)
      const s = await snap(convId)
      const providers = new Set((s?.turns ?? []).map((t) => t.provider))
      ok(providers.has('claude') && providers.has('codex'), `esperava turnos de claude e codex, veio: ${JSON.stringify([...providers])}`)
      ok(rt.runs[0].steps[0].state === 'done' && rt.runs[0].steps[1].state === 'done', 'os dois passos não concluíram')
      ok((s?.turns ?? []).length >= 2, `esperava pelo menos 2 turnos na conversa da rotina, vieram ${(s?.turns ?? []).length}`)
      await settle()
      await cmd('routine.delete', { routineId: rtId })
    })
    await step('atalhos-bot-projeto-e-hash', async () => {
      const seedConvId = `conv-atalho-${randomUUID().slice(0, 6)}`
      const projId = `proj-atalho-${randomUUID().slice(0, 6)}`
      const rConv = await cmd('conversation.create', { conversationId: seedConvId, agentId: 'claude', title: 'Conversa Atalho' })
      ok(rConv?.receipt?.status === 'accepted', `conversation.create: ${JSON.stringify(rConv)}`)
      const rProj = await cmd('project.create', { projectId: projId, name: 'Projeto Atalho', conversationId: seedConvId })
      ok(rProj?.receipt?.status === 'accepted', `project.create: ${JSON.stringify(rProj)}`)

      await js(`location.hash = '#/c/${seedConvId}'`)
      await until(`!!document.querySelector('[data-project-group-id="${projId}"] .group-head')`, 'projeto Atalho na barra lateral')
      await js(`document.querySelector('[data-project-group-id="${projId}"] .group-head').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 220 }))`)
      await until(`!!${tid('project-ctx-menu')} && !!${tid('project-ctx-create-bot')}`, 'menu de contexto do projeto com Criar bot deste projeto')
      await click('project-ctx-create-bot')
      await until(`!!${tid('bot-form')}`, 'diálogo de criação de bot aberto')
      const suggested = await js(`document.querySelector('[data-testid=bot-form] input[type=text]')?.value ?? ''`)
      ok(suggested.includes('Projeto Atalho'), `nome sugerido esperado com Projeto Atalho, veio: ${suggested}`)
      await js(`(() => { const el = document.querySelector('[data-testid=bot-ai]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'claude'); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await js(`document.querySelector('[data-testid=bot-form] button[type=submit]').click()`)
      await until(`!${tid('bot-form')}`, 'diálogo de criação fechou após criar bot')
      await until(`document.querySelector('[data-project-group-id="${projId}"]')?.innerText.includes('Projeto Atalho Bot')`, 'bot listado no projeto na barra lateral')

      // Open the seed conversation, type @ -> pick the created bot -> it answers once under the request; '#' stays plain text.
      scenario('claude-turn')
      await js(`location.hash = '#/c/${seedConvId}'`)
      await until(`!!${tid('composer-input')}`, 'composer pronto')
      await js(`(() => { const el = ${tid('composer-input')}; el.focus(); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(el, '@Projeto'); el.setSelectionRange(8, 8); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await until(`!!${tid('mention-pop')} && ${tid('mention-pop')}.innerText.includes('Projeto Atalho Bot')`, 'menu @ listou o bot do projeto')
      await js(`document.querySelector('[data-testid=mention-pop] [role=option]').click()`)
      await until(`(${tid('composer-input')}?.value ?? '').startsWith('@Projeto Atalho Bot ')`, '@ inseriu o nome do bot')
      await js(`(() => { const el = ${tid('composer-input')}; const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(el, el.value + 'oi'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await click('send')
      await until(`[...document.querySelectorAll('[data-testid=msg-agent]')].length >= 1`, 'bot respondeu na conversa')
      await until(`[...document.querySelectorAll('.tl-author')].some((e) => e.innerText.includes('Projeto Atalho Bot') && !!e.querySelector('[data-testid=author-provider]'))`, 'resposta do membro mostra o bot e a marca do provedor')
      await settle()
      ok(!(await has('conv-member-chip')), 'chip de membro (#) ainda existe')
      await shot('atalhos-bot-projeto-e-hash')
    })
    await step('bots-at-call', async () => {
      // Owner rule: @calling a bot is one bubble under the request (avatar, quiet working line, Stop); nothing above the chat, no new chat.
      const st0 = await state()
      const src = st0.agents.find((a) => a.persona && !a.archived)
      const persona = src?.persona ?? JSON.stringify({ template: 'reviewer', avatar: { shape: 2, color: 3 }, expr: 'feliz', skills: [] })
      const rev = randomUUID(), conv = randomUUID(), proj = randomUUID()
      await cmd('agent.create', { agentId: rev, name: 'Revisora', provider: 'claude', persona })
      await cmd('conversation.create', { conversationId: conv, agentId: 'claude', title: 'Chamada com @' })
      await cmd('project.create', { projectId: proj, name: 'loja-demo', conversationId: conv })
      await cmd('project.team', { projectId: proj, team: { leaderId: rev, members: [{ id: rev, agentId: rev, model: null, level: null }], edges: [] } })
      const convsBefore = (await state()).conversations.length
      await js(`location.hash = '#/c/${conv}'`)
      await until(`!!${tid('composer-input')}`, 'composer pronto')
      await js(`(() => { const el = ${tid('composer-input')}; el.focus(); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(el, '@Revi'); el.setSelectionRange(5, 5); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await until(`!!${tid('mention-bot-' + rev)}`, 'menu @ lista a Revisora')
      await shot('bots-at-picker')
      await click('mention-bot-' + rev)
      await until(`(${tid('composer-input')}?.value ?? '') === '@Revisora '`, '@ inseriu "@Revisora "')
      await js(`(() => { const el = ${tid('composer-input')}; const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(el, el.value + 'revise o checkout #42'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      scenario('claude-two-turns 1')
      await click('send')
      for (let end = Date.now() + 5000; Date.now() < end && !sent('message.send').length; await sleep(100));
      ok(sent('message.send').some((p) => (p.payload.mentions ?? []).includes(rev)), `message.send sem mentions da Revisora: ${JSON.stringify(sent('message.send').map((p) => p.payload))}`)
      await until(`!!${tid('bot-working')}`, 'bolha da Revisora com "trabalhando" e Parar', 15000)
      ok(await has('bot-stop'), 'sem botão Parar na bolha')
      ok(!(await has('channel-activity')) && !(await has('channel-agents')), 'caixa acima do chat apareceu')
      ok(await js(`[...document.querySelectorAll('.tl-author')].some((e) => e.innerText.includes('Revisora'))`), 'bolha sem nome da Revisora')
      await shot('bots-at-working')
      await until(`!${tid('bot-working')}`, 'Revisora terminou', 40000)
      await settle()
      ok((await state()).conversations.length === convsBefore, 'uma chamada com @ criou conversa nova')
      ok(!(await js(`document.body.innerText.includes('NO_REPLY')`)), 'NO_REPLY visível')
      await shot('bots-at-done')
    })
    await step('bots-drag', async () => {
      // Drag a chat onto a bot group in the sidebar: the chat is handed to that bot, with Undo.
      const st0 = await state()
      const src = st0.agents.find((a) => a.persona && !a.archived)
      const persona = src?.persona ?? JSON.stringify({ template: 'dev', avatar: { shape: 1, color: 2 }, expr: 'feliz', skills: [] })
      const bot = randomUUID(), botConv = randomUUID(), conv = randomUUID(), proj = randomUUID()
      await cmd('agent.create', { agentId: bot, name: 'Arrasto', provider: 'claude', persona })
      await cmd('conversation.create', { conversationId: botConv, agentId: bot, title: 'Arrasto' })
      await cmd('project.create', { projectId: proj, name: 'arrasto-proj', conversationId: botConv })
      await cmd('conversation.create', { conversationId: conv, agentId: 'claude', title: 'Chat para arrastar', projectId: proj })
      await js(`location.hash = '#/c/${conv}'`)
      await until(`!!document.querySelector('[data-drop-bot="${bot}"]') && !!document.querySelector('a.conv-row[data-conv-id="${conv}"]')`, 'grupo do bot e o chat na lateral')
      const pt = (sel) => js(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 14)) } })()`)
      await js(`document.querySelector('a.conv-row[data-conv-id="${conv}"]').scrollIntoView({ block: 'center' }); 0`)
      await sleep(150)
      const a = await pt(`a.conv-row[data-conv-id="${conv}"]`)
      const b = await pt(`[data-drop-bot="${bot}"]`)
      // A real mouse: synthetic pointer events hid the browser's own link drag, which cancels ours.
      const mouse = (type, x, y) => (wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1, ...(type !== 'mouseUp' && { modifiers: ['leftButtonDown'] }) }), sleep(30))
      await mouse('mouseDown', a.x, a.y)
      for (let i = 1; i <= 8; i++) await mouse('mouseMove', Math.round(a.x + ((b.x - a.x) * i) / 8), Math.round(a.y + ((b.y - a.y) * i) / 8))
      await until(`document.querySelector('[data-drop-bot="${bot}"]')?.dataset.dropTarget === 'true'`, 'grupo do bot destacado como alvo')
      await shot('bots-drag-over')
      await mouse('mouseUp', b.x, b.y)
      await until(`!!${tid('toast-undo')}`, 'toast com Desfazer')
      for (let end = Date.now() + 5000; Date.now() < end && (await state()).conversations.find((c) => c.id === conv)?.agentId !== bot; await sleep(100));
      ok((await state()).conversations.find((c) => c.id === conv)?.agentId === bot, 'chat não passou para o bot')
      await shot('bots-drag-done')
      await click('toast-undo')
      for (let end = Date.now() + 5000; Date.now() < end && (await state()).conversations.find((c) => c.id === conv)?.agentId !== 'claude'; await sleep(100));
      ok((await state()).conversations.find((c) => c.id === conv)?.agentId === 'claude', 'Desfazer não devolveu o chat')
    })
    await step('bots-export', async () => {
      // Export and Import on the Bots page; the file never carries accounts, keys, memory or chats.
      const st0 = await state()
      const bot = st0.agents.find((a) => a.persona && !a.archived)
      ok(!!bot, 'nenhum bot para exportar')
      await js(`location.hash = '#/bots'`)
      await until(`!!${tid('bot-export-' + bot.id)} && !!${tid('bot-import')}`, 'botões Exportar e Importar')
      await js(`document.querySelector('[data-testid="bot-export-${bot.id}"]').scrollIntoView({ block: 'center' })`)
      await sleep(200)
      await shot('bots-export')
      const n0 = (await state()).agents.length
      const file = JSON.stringify({ format: 'openwizard-bot', v: 1, name: 'Importada', persona: JSON.parse(bot.persona), instructions: 'Oi', provider: 'claude', model: null, accountId: 'x', memory: 'y' })
      await js(`(() => { const i = document.querySelector('[data-testid=bot-import] input'); const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(file)}], 'b.json', { type: 'application/json' })); i.files = dt.files; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      for (let end = Date.now() + 5000; Date.now() < end && (await state()).agents.length === n0; await sleep(100));
      const imp = (await state()).agents.find((a) => a.name === 'Importada')
      ok(!!imp && !imp.accountId, 'importação não criou o bot ou trouxe a conta')
      await shot('bots-import')
    })
    await step('bot-ia-a-definir', async () => {
      // A template bot comes with no AI ("A definir"); calling it asks, inline, to choose one, and then it answers.
      const setVal = (sel, v) => js(`(() => { const el = document.querySelector('${sel}'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await go('#/bots/galeria', 'bot-tpl-support')
      await click('bot-tpl-support')
      await until(`!!${tid('bot-ai')}`, 'campo IA no formulário')
      ok((await js(`${tid('bot-ai')}.value`)) === '', 'modelo de bot veio com IA pré-escolhida')
      ok((await js(`${tid('bot-ai')}.selectedOptions[0].text`)) === 'A definir', 'opção "A definir" ausente')
      await js(`${tid('bot-ai')}.scrollIntoView({ block: 'center' })`)
      await shot('bot-ia-form-a-definir')
      await click('bot-create')
      await until(`!!document.querySelector('.bot-card-own[data-wanted]')`, 'bot em Seus bots')
      await js(`document.querySelector('.bot-card-own[data-wanted] .bot-card-open').click()`)
      await until(`location.hash.startsWith('#/c/')`, 'conversa do bot aberta')
      const convId = decodeURIComponent((await js('location.hash')).slice(4))
      const st = await state()
      const botId = st.conversations.find((c) => c.id === convId).agentId
      ok(st.agents.find((a) => a.id === botId).provider === '', 'bot criado com provedor')
      await js(`location.hash = '#/bots'`)
      await until(`[...document.querySelectorAll('[data-testid=bot-ai-label]')].some((e) => e.innerText.includes('IA padrão: A definir'))`, 'cartão mostra "IA padrão: A definir"')
      await js(`[...document.querySelectorAll('[data-testid=bot-ai-label]')].find((e) => e.innerText.includes('A definir')).scrollIntoView({ block: 'center' })`)
      await shot('bot-ia-cartao-a-definir')
      await js(`location.hash = '#/c/${convId}'`)
      await until(`!!${tid('composer-input')}`, 'composer pronto')
      await js(`(() => { const el = ${tid('composer-input')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, 'me ajuda com um erro'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await click('send')
      await until(`!!${tid('no-ai-prompt')} && ${tid('no-ai-prompt')}.innerText.includes('Escolha uma IA para Lia responder')`, 'aviso para escolher a IA')
      ok(!(await snap(convId)).turns.length, 'bot sem IA começou um turno')
      await shot('bot-ia-aviso')
      await click('no-ai-pick')
      await until(`!!${tid('no-ai-select')}`, 'seletor de IA')
      await shot('bot-ia-seletor')
      scenario('claude-turn')
      await setVal('[data-testid=no-ai-select]', 'claude')
      await until(`[...document.querySelectorAll('[data-testid=msg-agent]')].length >= 1`, 'bot respondeu depois de escolher a IA', 20000)
      await settle()
      for (let end = Date.now() + 30_000; Date.now() < end && !(await snap(convId)).turns.some((t) => t.state === 'completed'); await sleep(200));
      ok((await snap(convId)).turns.some((t) => t.state === 'completed'), 'turno da Lia não terminou')
      ok(!(await has('no-ai-prompt')), 'aviso continuou depois de escolher')
      ok((await state()).agents.find((a) => a.id === botId).provider === 'claude', 'IA escolhida não ficou no bot')
      await shot('bot-ia-respondeu')
    })
    await step('autor-por-turno-troca-ia', async () => {
      const convId = `conv-switch-${randomUUID().slice(0, 6)}`
      const rConv = await cmd('conversation.create', { conversationId: convId, agentId: 'claude', title: 'Troca de IA' })
      ok(rConv?.receipt?.status === 'accepted', `conversation.create: ${JSON.stringify(rConv)}`)
      scenario('claude-turn')
      await js(`location.hash = '#/c/${convId}'`)
      await until(`!!${tid('composer-input')}`, 'composer pronto')
      await js(`(() => { const el = ${tid('composer-input')}; const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(el, 'primeira com claude'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await click('send')
      await until(`[...document.querySelectorAll('[data-testid=msg-agent]')].length === 1`, 'primeira resposta do Claude')
      await settle()
      const sw = await cmd('conversation.model', { conversationId: convId, model: '', provider: 'codex' })
      ok(sw?.receipt?.status === 'accepted', `conversation.model: ${JSON.stringify(sw)}`)
      await js(`(() => { const el = ${tid('composer-input')}; const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(el, 'segunda com codex'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await click('send')
      await until(`[...document.querySelectorAll('[data-testid=msg-agent]')].length === 2`, 'segunda resposta do Codex')
      await settle()
      const authors = await js(`[...document.querySelectorAll('.tl-author')].map((e) => ({ provider: e.dataset.provider, text: e.innerText.trim() }))`)
      ok(authors.length >= 2, `esperava 2 autores, vieram ${JSON.stringify(authors)}`)
      ok(authors[0].provider === 'claude', `1a resposta deve manter claude: ${JSON.stringify(authors[0])}`)
      ok(authors[1].provider === 'codex', `2a resposta deve mostrar codex: ${JSON.stringify(authors[1])}`)
      await shot('autor-por-turno-troca-ia')
    })
    voiceWin.destroy()

    await step('bots-muitos', async () => {
      // A hundred bots in three projects: search and project narrow the list, a link to one bot shows it, and typing stays quick. Last: it leaves them behind.
      const roles = ['Revisor de código', 'Redatora', 'Analista de dados', 'Suporte'], names = ['Loja', 'Aplicativo', 'Site']
      const projects = []
      let first = null, loose = null
      for (let i = 1; i <= 100; i++) {
        const agentId = randomUUID(), conversationId = randomUUID(), name = `Assistente ${String(i).padStart(3, '0')}`
        first ??= agentId
        if (i === 100) loose = agentId
        await cmd('agent.create', { agentId, name, provider: 'claude', persona: JSON.stringify({ template: '', avatar: { shape: (i % 9) + 1, color: (i % 8) + 1 }, expr: 'feliz', skills: i === 77 ? ['Tradução', 'Glossário', 'Revisão final'] : ['Resumos', 'Listas'], role: roles[i % 4], description: 'Bot de exemplo para uma lista longa.' }) })
        if (i === 100) break // no chat, no project
        await cmd('conversation.create', { conversationId, agentId, title: name, ...(projects[i % 3] && { projectId: projects[i % 3] }) })
        if (!projects[i % 3]) await cmd('project.create', { projectId: (projects[i % 3] = randomUUID()), name: names[i % 3], conversationId })
      }
      const cards = () => js(`document.querySelectorAll('.bot-card-own').length`)
      const choose = (v) => js(`(() => { const el = ${tid('bots-project')}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      const search = (v) => js(`(() => { const el = ${tid('bots-search')}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await go('#/bots', 'bots-search')
      await until(`document.querySelectorAll('.bot-card-own').length >= 100`, 'cem bots na lista')
      const total = await cards()
      ok(await js(`[...document.querySelectorAll('.bot-card-own')].some((c) => c.innerText.includes('Theo') && c.querySelector('[data-testid^=bot-delete-]').innerText === 'Excluir')`), 'bot de dois projetos diz "Remover do projeto", mas sai de todos')
      await shot('bots-muitos')
      await choose(projects[0])
      await until(`document.querySelectorAll('.bot-card-own').length === 33`, 'só os bots do projeto Loja')
      ok(await js(`[...document.querySelectorAll('.bot-card-own .bot-card-project')].every((e) => e.textContent === 'Loja')`), 'bot de outro projeto na lista')
      await shot('bots-muitos-projeto')
      await choose('')
      // The page's own frames around each keystroke; printed, not asserted (the machine decides).
      const ms = await js(`(async () => { const el = ${tid('bots-search')}, set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set, out = []
        for (const q of ['t', 'tr', 'tra', '', 'traducao']) { const t = performance.now(); set.call(el, q); el.dispatchEvent(new Event('input', { bubbles: true })); document.body.offsetHeight; out.push(Math.round(performance.now() - t)) } return out })()`)
      console.log(`[ui] busca com ${total} bots, ms por tecla: ${ms.join(', ')}`)
      await until(`document.querySelectorAll('.bot-card-own').length === 1 && ${tid('bots-shown')}.innerText.startsWith('1 de ')`, 'busca por habilidade, sem acento')
      await shot('bots-muitos-busca')
      await search('nada disso existe')
      await until(`!!${tid('bots-none')}`, 'aviso de nenhum bot encontrado')
      await shot('bots-muitos-nada')
      // A link to a bot clears what would hide it.
      await go(`#/bots/ver/${loose}`, 'bots-search')
      await until(`document.querySelector('.bot-card-own[data-wanted]')?.id === 'bot-${loose}' && document.activeElement?.innerText === 'Assistente 100'`, 'o link mostra o bot e leva o foco')
      ok(await js(`(() => { const r = document.activeElement.getBoundingClientRect(); return r.top > 0 && r.bottom < innerHeight })()`), 'o bot do link ficou fora da vista')
      await shot('bots-muitos-link')
      await choose('-')
      await until(`!!document.getElementById('bot-${loose}') && !document.getElementById('bot-${first}')`, 'só os bots sem projeto')
      await choose('')
      for (const w of [560, 400]) {
        await width(w)
        await go('#/bots', 'bots-search')
        ok((await js('document.documentElement.scrollWidth')) <= w + 1, `rolagem horizontal a ${w}px`)
        await js(`${tid('bots')}.scrollTop = 0`)
        await shot(`bots-muitos-${w}`)
      }
      await width(W)
      nativeTheme.themeSource = 'light'
      await sleep(400)
      await width(W)
      await js(`${tid('bots')}.scrollTop = 0`)
      await shot('bots-muitos-claro')
      await go('#/bots/galeria', 'bot-new-blank')
      await shot('bots-galeria-claro')
      const palette = async (label) => {
        await js('document.activeElement?.blur()')
        key('K', [MOD])
        await until(`!!document.querySelector('.goto-input')`, 'paleta aberta')
        await wc.insertText(label)
        await until(`document.querySelector('.goto-list [role=option]')?.innerText.includes(${JSON.stringify(label)})`, `"${label}" na paleta`)
        key('Enter')
      }
      await palette('Novo bot')
      await until(`!!${tid('bot-form')}`, 'a paleta abre o bot novo')
      await js(`document.querySelector('.bot-dialog-foot .btn.ghost').click()`)
      await until(`!${tid('bot-form')}`, 'formulário fechado')
      await palette('Novo canal')
      await until(`location.hash === '#/bots/canais' && !!${tid('channel-form')}`, 'formulário do canal com muitos bots')
      await shot('bots-canais-claro')
      nativeTheme.themeSource = 'dark'
      await go('#/bots', 'bots-search')
    })
  } catch (err) {
    problems.push([current, `harness: ${err?.stack ?? err}`])
  }

  if (PART && half !== 2) problems.push(['fim', `o passo ${SECOND_HALF}, onde a segunda metade começa, não existe mais`])
  if (tokens.some((t) => output.includes(t))) problems.push(['fim', 'o token da API apareceu na saída do motor'])
  fs.writeFileSync(path.join(OUT, 'report-e2.json'), JSON.stringify({ steps, problems }, null, 2))
  console.log(`\n[ui] passos: ${steps.filter((s) => s.ok).length}/${steps.length} ok`)
  for (const [s, m] of problems) console.log(`[ui] FALHA ${s}: ${m}`)
  console.log(`[ui] capturas e report-e2.json em ${OUT}`)
  clearTimeout(watchdog)
  win.destroy()
  await finish(problems.length ? 1 : 0)
})
