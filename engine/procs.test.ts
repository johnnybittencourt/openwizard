import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { execBin } from './git.js'
import { ANTIGRAVITY_AUTH_BROWSER_MARKER, ARGV_CAP, cleanEnv, cliVersion, detectProviders, findAntigravityManaged, findCli, cliAt, formatAntigravityTier, formatClaudePlan, formatCodexPlan, freePort, killTree, killTreeSafely, lines, loginOf, parseAntigravityAuth, signInsSaved,
  noBrowserEnv, parseAntigravityCliStatus, parseClaudeAuth, parseCodexLogin, parseOpencodeAuth, readOpencodeAuthEmail, spawnCli, stderrTail, toBin, useReaper, type Login } from './procs.js'

test('login parsers: plan + e-mail, never tokens; unknown when the output is not understood', () => {
  const claude = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'a@b.c', orgName: 'Org', subscriptionType: 'team' })
  assert.deepEqual(parseClaudeAuth(claude), { login: 'ok', account: 'Team', email: 'a@b.c' })
  assert.deepEqual(parseClaudeAuth('{"loggedIn":false}'), { login: 'no', account: null })
  assert.deepEqual(parseClaudeAuth('Usage: claude …'), { login: 'unknown', account: null })
  assert.deepEqual(parseCodexLogin({ code: 0, out: 'Logged in using ChatGPT\n' }), { login: 'ok', account: 'ChatGPT' })
  assert.deepEqual(parseCodexLogin({ code: 1, out: 'Not logged in\n' }), { login: 'no', account: null })
  assert.deepEqual(parseCodexLogin({ code: null, out: '' }), { login: 'unknown', account: null })
  assert.deepEqual(parseOpencodeAuth('┌  Credentials ~/.local/share/opencode/auth.json\n│\n└  2 credentials'), { login: 'ok', account: null })
  assert.deepEqual(parseOpencodeAuth('└  0 credentials'), { login: 'unknown', account: null }) // free models still work
})

const WIN = process.platform === 'win32'
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'procs-test-'))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
async function gone(pid: number, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (!alive(pid)) return true
  return false
}
/** node child that starts a sleeping grandchild and prints its pid. */
const PARENT = `const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});console.log(c.pid);setTimeout(()=>{},60000)`

test('cleanEnv drops editor, agent, npm, engine and API-key variables', () => {
  const env = cleanEnv({ PATH: '/bin', HOME: '/h', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'x', CLAUDE_CODE_GIT_BASH_PATH: 'g', CLAUDE_CONFIG_DIR: 'c',
    ELECTRON_RUN_AS_NODE: '1', VSCODE_PID: '1', OPENWIZARD_HOME: 'h', NODE_OPTIONS: '--x', NODE_INSPECT_RESUME_ON_START: '1', npm_config_x: '1',
    ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'k', OPENAI_API_KEY: 'k', GEMINI_API_KEY: 'k', GOOGLE_API_KEY: 'k',
    GOOGLE_APPLICATION_CREDENTIALS: 'k', OPENROUTER_API_KEY: 'k', OPENCODE_SERVER_PASSWORD: 'k', ANTHROPIC_BASE_URL: 'u' })
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CONFIG_DIR', 'HOME', 'PATH'])
})

test('npm .cmd shims resolve to node + script or to the native exe (both shim styles)', { skip: !WIN && 'npm .cmd shims exist only on Windows (searchPath looks for them there)' }, () => {
  const d = tmp()
  fs.mkdirSync(path.join(d, 'node_modules', 'a'), { recursive: true })
  fs.writeFileSync(path.join(d, 'node_modules', 'a', 'cli.js'), '')
  fs.writeFileSync(path.join(d, 'node_modules', 'a', 'b.exe'), '')
  fs.writeFileSync(path.join(d, 'a.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\a\\cli.js" %*\r\n')
  fs.writeFileSync(path.join(d, 'b.cmd'), '@ECHO off\r\n"%~dp0\\node_modules\\a\\b.exe"   %*\r\n')
  fs.writeFileSync(path.join(d, 'c.cmd'), '"%dp0%\\node_modules\\missing.js" %*')
  assert.deepEqual(toBin(path.join(d, 'a.cmd')), { command: process.execPath, args: [path.join(d, 'node_modules', 'a', 'cli.js')] })
  assert.deepEqual(toBin(path.join(d, 'b.cmd')), { command: path.join(d, 'node_modules', 'a', 'b.exe'), args: [] })
  assert.equal(toBin(path.join(d, 'c.cmd')), null)
  fs.rmSync(d, { recursive: true, force: true })
})

test('findCli searches PATH and returns null when absent', () => {
  const d = tmp()
  const file = path.join(d, WIN ? 'fakecli.exe' : 'fakecli')
  fs.writeFileSync(file, '')
  assert.deepEqual(findCli('fakecli', { env: { PATH: d }, home: d }), { command: file, args: [], path: file })
  assert.equal(findCli('nothere', { env: { PATH: d }, home: d }), null)
  fs.rmSync(d, { recursive: true, force: true })
})

// Production: a custom binary path (Settings > provider > binário) wins, and an invalid one is an error, never a silent fallback.
test('cliAt: a custom path or command name resolves to what runs; invalid is an error', () => {
  const d = tmp()
  const file = path.join(d, WIN ? 'fakecli.exe' : 'fakecli')
  fs.writeFileSync(file, '')
  const env = { PATH: d }
  assert.deepEqual(cliAt(file, { env, home: d }), { command: file, args: [], path: file })
  assert.deepEqual(cliAt(`  ${file}  `, { env, home: d }), { command: file, args: [], path: file })
  assert.deepEqual(cliAt('fakecli', { env, home: d }), { command: file, args: [], path: file }) // a bare name: PATH
  assert.deepEqual(cliAt(path.join(d, 'missing', 'claude'), { env, home: d }), { error: 'cli_path_missing' })
  assert.deepEqual(cliAt(d, { env, home: d }), { error: 'cli_path_missing' }) // a folder is not a binary
  assert.deepEqual(cliAt('nothere', { env, home: d }), { error: 'cli_path_not_found' })
  fs.rmSync(d, { recursive: true, force: true })
})

test('spawnCli: no shell, clean env + bin.env, registers with the reaper; killTree takes the grandchild too', async () => {
  const seen: string[] = []
  useReaper({ add: (p) => seen.push(`add ${p}`), del: (p) => seen.push(`del ${p}`) })
  const p = spawnCli({ command: process.execPath, args: ['-e', `console.log(JSON.stringify([process.env.X, process.env.OPENAI_API_KEY ?? null, process.env.no_proxy])); ${PARENT}`], env: { X: 'kept' } },
    [], { cwd: os.tmpdir(), env: { ...process.env, OPENAI_API_KEY: 'sk-nope', HTTPS_PROXY: 'http://proxy.test:1', no_proxy: 'corp.test' } })
  const out: string[] = []
  void lines(p.stdout!, (l) => out.push(l))
  while (out.length < 2) await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(JSON.parse(out[0]!), ['kept', null, 'corp.test,127.0.0.1,localhost'], 'a proxy never gets the calls to our own tools')
  const grandchild = Number(out[1])
  assert.ok(alive(grandchild))
  killTree(p)
  assert.ok(await gone(p.pid!), 'child gone')
  assert.ok(await gone(grandchild), 'grandchild gone')
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(seen, [`add ${p.pid}`, `del ${p.pid}`])
  useReaper(null)
})

test('spawnCli refuses an argv over the Windows cap', { skip: !WIN && 'Windows only' }, () => {
  assert.throws(() => spawnCli({ command: process.execPath, args: [] }, ['x'.repeat(ARGV_CAP)], { cwd: os.tmpdir() }), (e: { class?: string }) => e.class === 'no_start')
})

test('killTree never touches a child that already exited', async () => {
  const p = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise((r) => p.on('exit', r))
  killTree(p) // must not throw nor taskkill a reused pid
})

test('killTreeSafely waits while Claude renews the sign-in of its own account, never long, and not for a lock left behind', async (t) => {
  const d = tmp()
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const lock = path.join(d, '.oauth_refresh.lock')
  const start = (claude: boolean, dir = d) => spawnCli({ command: process.execPath, args: ['-e', 'setTimeout(()=>{},60000)'] }, [], { cwd: d, env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, ...(claude && { claude: true }) })
  const state = (p: Promise<void>) => Promise.race([p.then(() => 'killed'), new Promise((r) => setTimeout(r, 150)).then(() => 'waiting')])

  fs.mkdirSync(lock)
  const p = start(true)
  const end = killTreeSafely(p.pid!)
  assert.equal(await state(end), 'waiting')
  assert.ok(alive(p.pid!), 'renewing: left alone')
  fs.rmdirSync(lock)
  await end
  assert.ok(await gone(p.pid!), 'saved: now it goes')

  fs.mkdirSync(lock)
  const stuck = start(true)
  await killTreeSafely(stuck)
  assert.ok(await gone(stuck.pid!), 'a renewal that never ends holds nothing up')

  // A helper text at its time limit, and what is still open when the app quits.
  fs.utimesSync(lock, new Date(), new Date())
  const helper = execBin({ command: process.execPath, args: ['-e', "console.log(process.pid);setTimeout(()=>{},60000)"] }, [], { cwd: d, env: { CLAUDE_CONFIG_DIR: d }, timeoutMs: 500, claude: true })
  await new Promise((r) => setTimeout(r, 700))
  assert.equal(await state(signInsSaved()), 'waiting')
  assert.equal(await state(helper.then(() => {})), 'waiting', 'over its time, but renewing')
  fs.rmdirSync(lock)
  await signInsSaved()
  assert.equal((await helper).code, -1)
  fs.mkdirSync(lock)

  const own = path.join(d, 'other')
  fs.mkdirSync(own)
  for (const [what, q] of [['another program', start(false)], ["another account's Claude", start(true, own)]] as const) {
    assert.equal(await state(killTreeSafely(q)), 'killed', what)
    assert.ok(await gone(q.pid!), what)
  }
  fs.utimesSync(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
  const old = start(true)
  assert.equal(await state(killTreeSafely(old)), 'killed', 'an old lock')
  assert.ok(await gone(old.pid!))
})

test('lines strips CR and flushes the last line; stderrTail keeps the last bytes, redacted', async () => {
  const s = new PassThrough()
  const got: string[] = []
  const done = lines(s, (l) => got.push(l))
  s.end('a\r\nb\nc')
  await done
  assert.deepEqual(got, ['a', 'b', 'c'])
  // U+2028 / U+2029 inside a JSON line must not split the message, and split multi-byte UTF-8 chunks reassemble cleanly.
  const u = new PassThrough()
  const ugot: string[] = []
  const udone = lines(u, (l) => ugot.push(l))
  const payload = JSON.stringify({ text: 'a\u2028b\u2029c', emoji: '🧙' })
  const raw = Buffer.from(`${payload}\n`, 'utf8')
  const mid = raw.indexOf(0xf0) + 2 // split inside the 4-byte UTF-8 sequence
  u.write(raw.subarray(0, mid))
  u.end(raw.subarray(mid))
  await udone
  assert.equal(ugot.length, 1)
  assert.deepEqual(JSON.parse(ugot[0]!), { text: 'a\u2028b\u2029c', emoji: '🧙' })
  const e = new PassThrough()
  const tail = stderrTail(e)
  e.write('x'.repeat(5000))
  e.write(' token sk-ant-0123456789abcdefghij end')
  await new Promise((r) => setImmediate(r))
  const t = tail()
  assert.ok(t.length <= 2048 + 20 && t.endsWith('token <redacted> end'), t.slice(-60))
})

test('freePort gives a loopback port we can listen on', async () => {
  const port = await freePort()
  const s = net.createServer()
  await new Promise<void>((ok) => s.listen(port, '127.0.0.1', ok))
  await new Promise((r) => s.close(r))
})

test('findCli detects a fake .cmd shim on PATH (including extensionless npm bin scripts and quoted PATH)', async () => {
  const d = tmp()
  try {
    const binScript = path.join(d, 'node_modules', 'opencode-ai', 'bin', 'opencode')
    fs.mkdirSync(path.dirname(binScript), { recursive: true })
    fs.writeFileSync(binScript, '#!/usr/bin/env node\nconsole.log("1.4.2")\n')
    const cmdPath = path.join(d, 'opencode.cmd')
    fs.writeFileSync(
      cmdPath,
      '@ECHO off\r\nGOTO start\r\n:start\r\n"%_prog%"  "%DP0%\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n',
    )

    const found = findCli('opencode', {
      env: { Path: `"${d}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      home: d,
      platform: 'win32',
    })
    assert.ok(found, 'expected opencode.cmd shim to be found')
    assert.equal(found.path, cmdPath)
    assert.equal(found.command, process.execPath)
    assert.deepEqual(found.args, [binScript])
    assert.equal(await cliVersion(found), '1.4.2')

    // General .bat wrapper without %dp0% falls back to ComSpec /d /c <file>.
    const batPath = path.join(d, 'customtool.bat')
    fs.writeFileSync(batPath, '@ECHO off\r\necho 2.0.0\r\n')
    const foundBat = findCli('customtool', {
      env: { PATH: d, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      home: d,
      platform: 'win32',
    })
    assert.deepEqual(foundBat, {
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/c', batPath],
      path: batPath,
    })
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('the timed check asks a CLI again only when its file or its login changed; a check somebody asked for always does', async () => {
  const d = tmp()
  try {
    const log = path.join(d, 'asked.log'), auth = path.join(d, 'data', 'opencode', 'auth.json'), script = path.join(d, 'node_modules', 'opencode-ai', 'bin', 'opencode')
    for (const f of [auth, script]) fs.mkdirSync(path.dirname(f), { recursive: true })
    const cli = (version: string) => fs.writeFileSync(script, `#!/usr/bin/env node\nconst a = process.argv.slice(2).join(' ')
require('node:fs').appendFileSync(${JSON.stringify(log)}, a + '\\n'); console.log(a === '--version' ? '${version}' : '0 credentials')\n`)
    cli('1.4.2')
    if (WIN) fs.writeFileSync(path.join(d, 'opencode.cmd'), '"%_prog%"  "%DP0%\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n')
    else fs.chmodSync(script, 0o755), fs.symlinkSync(script, path.join(d, 'opencode'))
    const env = { PATH: WIN ? d : `${d}:${path.dirname(process.execPath)}`, XDG_DATA_HOME: path.join(d, 'data'), OW_ONLY_FAKE_CLIS: '1' }
    const asked = async (timed: boolean) => {
      fs.writeFileSync(log, '')
      const row = (await detectProviders(true, { env, timed })).find((r) => r.id === 'opencode')
      return [row?.version, row?.login, ...fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).sort()]
    }
    assert.deepEqual(await asked(false), ['1.4.2', 'unknown', '--version', 'auth list'])
    assert.deepEqual(await asked(true), ['1.4.2', 'unknown'])
    fs.writeFileSync(auth, '{}')
    assert.deepEqual(await asked(true), ['1.4.2', 'unknown', '--version', 'auth list'], 'a login made elsewhere')
    cli('1.10.10')
    assert.deepEqual(await asked(true), ['1.10.10', 'unknown', '--version', 'auth list'], 'an update')
    assert.deepEqual(await asked(false), ['1.10.10', 'unknown', '--version', 'auth list'])
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('no check, by itself or by the button, asks a Claude login while a turn uses it', async () => {
  const d = tmp()
  try {
    const log = path.join(d, 'asked.log'), script = path.join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
    fs.mkdirSync(path.dirname(script), { recursive: true })
    fs.writeFileSync(script, `#!/usr/bin/env node\nconst a = process.argv.slice(2).join(' ')
require('node:fs').appendFileSync(${JSON.stringify(log)}, a + '\\n'); console.log(a === '--version' ? '2.1.0' : JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }))\n`)
    if (WIN) fs.writeFileSync(path.join(d, 'claude.cmd'), '"%_prog%"  "%DP0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n')
    else fs.chmodSync(script, 0o755), fs.symlinkSync(script, path.join(d, 'claude'))
    const env = { PATH: WIN ? d : `${d}:${path.dirname(process.execPath)}`, OW_ONLY_FAKE_CLIS: '1' }
    const asked = async (held?: Login, timed = true) => {
      fs.writeFileSync(log, '')
      const row = (await detectProviders(true, { env, timed, held: (id) => (id === 'claude' ? held : undefined) })).find((r) => r.id === 'claude')
      return [row?.login, fs.readFileSync(log, 'utf8').includes('auth status')]
    }
    const known: Login = { login: 'ok', account: 'Max' }
    for (const timed of [false, true]) {
      assert.deepEqual(await asked(undefined, timed), ['ok', true])
      assert.deepEqual(await asked(known, timed), ['ok', false], 'what it said before stands')
      assert.deepEqual(await asked({ login: 'unknown', account: null }, timed), ['unknown', false], 'never asked before: it waits for the next check')
    }
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('findCli locates managed Antigravity runtime and parseAntigravityAuth checks API key and GEMINI_HOME token', () => {
  const d = tmp()
  try {
    const releaseId = 'a'.repeat(64)
    const managedDir = path.join(d, '.openwizard', 'tools', 'antigravity-acp', 'win32-x64')
    const versionDir = path.join(managedDir, 'versions', releaseId)
    fs.mkdirSync(versionDir, { recursive: true })
    const exePath = path.join(versionDir, 'agy.exe')
    fs.writeFileSync(exePath, '')
    fs.writeFileSync(path.join(managedDir, 'active.json'), JSON.stringify({ releaseId }))
    fs.writeFileSync(
      path.join(versionDir, '.install-complete.json'),
      JSON.stringify({ releaseId, version: '0.9.1', executable: { name: 'agy.exe' }, harness: null }),
    )

    const found = findCli('agy', { env: { PATH: '' }, home: d, platform: 'win32', arch: 'x64' })
    assert.deepEqual(found, { command: exePath, args: [], path: exePath, version: '0.9.1' })

    // Legacy server + harness layout.
    const legacyHome = path.join(d, 'legacy-home')
    const legacyManaged = path.join(legacyHome, '.t3', 'tools', 'antigravity-acp', 'linux-x64')
    const legacyVer = path.join(legacyManaged, 'versions', releaseId)
    fs.mkdirSync(legacyVer, { recursive: true })
    const srvPath = path.join(legacyVer, 'agy_acp_server.par')
    const harnessPath = path.join(legacyVer, 'localharness_external')
    fs.writeFileSync(srvPath, '')
    fs.writeFileSync(harnessPath, '')
    fs.writeFileSync(path.join(legacyManaged, 'active.json'), JSON.stringify({ releaseId }))
    fs.writeFileSync(
      path.join(legacyVer, '.install-complete.json'),
      JSON.stringify({ releaseId, version: '0.8.0', executable: { name: 'agy_acp_server.par' }, harness: { name: 'localharness_external' } }),
    )
    const foundLegacy = findAntigravityManaged({ home: legacyHome, platform: 'linux', arch: 'x64' })
    assert.deepEqual(foundLegacy, {
      command: srvPath,
      args: [],
      env: { ANTIGRAVITY_HARNESS_PATH: harnessPath },
      path: srvPath,
      version: '0.8.0',
    })

    // Auth parser: API key, per-instance GEMINI_HOME token, empty explicit GEMINI_HOME, and default missing.
    assert.deepEqual(parseAntigravityAuth({ GEMINI_API_KEY: 'AIza-secret' }, d), { login: 'ok', account: 'API' })
    assert.deepEqual(parseAntigravityAuth({ GOOGLE_API_KEY: 'AIza-google' }, d), { login: 'ok', account: 'API' })

    const agyHome = path.join(d, 'agy-profile')
    assert.deepEqual(parseAntigravityAuth({ GEMINI_HOME: agyHome }, d), { login: 'no', account: null })
    fs.mkdirSync(path.join(agyHome, 'antigravity-acp'), { recursive: true })
    fs.writeFileSync(path.join(agyHome, 'antigravity-acp', 'acp_token.json'), '{"access_token":"tok"}')
    assert.deepEqual(parseAntigravityAuth({ GEMINI_HOME: agyHome }, d), { login: 'ok', account: 'Google' })
    assert.deepEqual(parseAntigravityAuth({}, d), { login: 'unknown', account: null })
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('plan/subscription parsers recognize Claude, Codex and Antigravity tiers', () => {
  assert.equal(formatClaudePlan('pro'), 'Pro')
  assert.equal(formatClaudePlan('claude_max_subscription'), 'Max')
  assert.equal(formatClaudePlan('max_5x'), 'Max')
  assert.equal(formatClaudePlan('claude_max_20x_subscription'), 'Ultra')
  assert.equal(formatClaudePlan('max_20x'), 'Ultra')
  assert.equal(formatClaudePlan('enterprise'), 'Enterprise')
  assert.equal(formatClaudePlan('free'), 'Free')
  assert.equal(formatClaudePlan(undefined, 'api_key'), 'API')
  assert.equal(formatClaudePlan(undefined, 'claude.ai'), 'Claude.ai')
  assert.deepEqual(parseClaudeAuth(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'claude_max_20x_subscription' })), { login: 'ok', account: 'Ultra' })

  assert.equal(formatCodexPlan('plus'), 'ChatGPT Plus')
  assert.equal(formatCodexPlan('pro'), 'ChatGPT Pro')
  assert.equal(formatCodexPlan('prolite'), 'ChatGPT Pro 100')
  assert.equal(formatCodexPlan('promax'), 'ChatGPT Pro 200')
  assert.equal(formatCodexPlan('team'), 'ChatGPT Team')
  assert.equal(formatCodexPlan('business'), 'ChatGPT Business')
  assert.equal(formatCodexPlan('enterprise'), 'ChatGPT Enterprise')
  assert.equal(formatCodexPlan('edu'), 'ChatGPT Edu')
  assert.equal(formatCodexPlan('free'), 'ChatGPT Free')
  assert.equal(formatCodexPlan('go'), 'ChatGPT Go')

  assert.equal(formatAntigravityTier('google_ai_pro'), 'Google AI Pro')
  assert.equal(formatAntigravityTier('google_ai_ultra'), 'Google AI Ultra')
  assert.deepEqual(parseAntigravityCliStatus({ code: 0, out: JSON.stringify({ loggedIn: true, tier: 'google_ai_pro' }) }), { login: 'ok', account: 'Google AI Pro' })
  assert.deepEqual(parseAntigravityCliStatus({ code: 1, out: 'Not logged in' }), { login: 'no', account: null })
})

test('findCli locates fake agy outside PATH under %LOCALAPPDATA%\\Programs\\agy and reads per-instance tier', async () => {
  const d = tmp()
  try {
    const localAppData = path.join(d, 'LocalAppData')
    const agyDir = path.join(localAppData, 'Programs', 'agy')
    fs.mkdirSync(agyDir, { recursive: true })
    const exePath = path.join(agyDir, 'agy.exe')
    fs.writeFileSync(exePath, '')

    const found = findCli('agy', {
      env: { PATH: '', LOCALAPPDATA: localAppData, PATHEXT: '.EXE;.CMD;.BAT' },
      home: d,
      platform: 'win32',
    })
    assert.deepEqual(found, { command: exePath, args: [], path: exePath })

    const agyHome = path.join(d, 'agy-pro')
    fs.mkdirSync(path.join(agyHome, 'antigravity-acp'), { recursive: true })
    fs.writeFileSync(path.join(agyHome, 'antigravity-acp', 'acp_token.json'), JSON.stringify({ access_token: 'tok', tier: 'google_ai_pro' }))
    assert.deepEqual(parseAntigravityAuth({ GEMINI_HOME: agyHome }, d), { login: 'ok', account: 'Google AI Pro' })

    const codexDir = path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin') // where Codex's own Windows installer puts it
    fs.mkdirSync(codexDir, { recursive: true })
    fs.writeFileSync(path.join(codexDir, 'codex.exe'), '')
    await new Promise(setImmediate) // folders are listed once per burst: an install is seen from the next one on
    assert.equal(findCli('codex', { env: { PATH: '', LOCALAPPDATA: localAppData, PATHEXT: '.EXE;.CMD;.BAT' }, home: d, platform: 'win32' })?.path, path.join(codexDir, 'codex.exe'))

    // Case-insensitive env lookup for localappdata
    const foundLower = findCli('agy', {
      env: { PATH: '', localappdata: localAppData, PATHEXT: '.EXE;.CMD;.BAT' },
      home: d,
      platform: 'win32',
    })
    assert.deepEqual(foundLower, { command: exePath, args: [], path: exePath })
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('loginOf detects Codex ChatGPT plan from CODEX_HOME/auth.json JWT and extended tier/plan fields', async () => {
  const d = tmp()
  try {
    const codexHome = path.join(d, 'codex-home')
    fs.mkdirSync(codexHome, { recursive: true })
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })).toString('base64url')
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { id_token: `${header}.${payload}.sig` } }))

    const script = path.join(d, 'fake-codex.mjs')
    fs.writeFileSync(script, 'console.log("Logged in using ChatGPT")')
    const res = await loginOf('codex', { command: process.execPath, args: [script] }, { CODEX_HOME: codexHome })
    assert.deepEqual(res, { login: 'ok', account: 'ChatGPT Plus' })

    assert.deepEqual(parseClaudeAuth(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', plan: 'max' })), { login: 'ok', account: 'Max' })
    assert.equal(formatClaudePlan(undefined, 'claude.ai'), 'Claude.ai')
    assert.equal(formatClaudePlan(undefined, 'oauth'), 'Claude.ai')
    assert.deepEqual(parseAntigravityCliStatus({ code: 0, out: JSON.stringify({ logged_in: true, userTier: 'google_ai_ultra' }) }), { login: 'ok', account: 'Google AI Ultra' })

    // Antigravity token file without tier falls through to agy auth status / usage for the subscription tier
    const agyHome = path.join(d, 'agy-home')
    fs.mkdirSync(path.join(agyHome, 'antigravity-acp'), { recursive: true })
    fs.writeFileSync(path.join(agyHome, 'antigravity-acp', 'acp_token.json'), JSON.stringify({ refresh_token: 'rt' }))
    const agyScript = path.join(d, 'fake-agy.mjs')
    fs.writeFileSync(agyScript, 'console.log(JSON.stringify({ loggedIn: true, tier: "google_ai_pro" }))')
    assert.deepEqual(await loginOf('antigravity', { command: process.execPath, args: [agyScript] }, { GEMINI_HOME: agyHome }), { login: 'ok', account: 'Google AI Pro' })

    // Gemini detects oauth_creds.json under GEMINI_CLI_HOME
    const gemCliHome = path.join(d, 'gem-cli-home')
    fs.mkdirSync(path.join(gemCliHome, '.gemini'), { recursive: true })
    fs.writeFileSync(path.join(gemCliHome, '.gemini', 'oauth_creds.json'), JSON.stringify({ refresh_token: 'rt' }))
    assert.deepEqual(await loginOf('gemini', { command: process.execPath, args: ['-e', ''] }, { GEMINI_CLI_HOME: gemCliHome }), { login: 'ok', account: 'Google' })
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('CLIs get the node/electron BROWSER helper so probes and turns never open the system browser', async () => {
  const env = noBrowserEnv()
  const { BROWSER, ELECTRON_RUN_AS_NODE } = env
  const sep = process.platform === 'win32' ? ';' : ':'
  assert.ok(BROWSER && !BROWSER.includes(sep), `BROWSER usable by Python: ${BROWSER}`)
  assert.ok(BROWSER.includes(ANTIGRAVITY_AUTH_BROWSER_MARKER), 'BROWSER helper writes marker to stderr')
  assert.ok(BROWSER.endsWith("'%s'"), 'BROWSER helper ends with quoted %s placeholder')
  assert.equal(ELECTRON_RUN_AS_NODE, '1')

  // Windows paths are converted to forward slashes and quoted; paths with ';' fall back to empty string.
  const winEnv = noBrowserEnv('win32', 'C:\\Program Files\\OpenWizard\\OpenWizard.exe')
  assert.ok(winEnv.BROWSER?.startsWith("'C:/Program Files/OpenWizard/OpenWizard.exe' '-e'"))
  assert.equal(winEnv.ELECTRON_RUN_AS_NODE, '1')
  assert.deepEqual(noBrowserEnv('win32', 'C:\\bad;dir\\node.exe'), { BROWSER: '' })

  // Only Antigravity gets the helper. In any other child ELECTRON_RUN_AS_NODE would make the person's own Electron project start as plain Node.
  const script = path.join(tmp(), 'antigravity', 'env.js')
  fs.mkdirSync(path.dirname(script))
  fs.writeFileSync(script, 'console.log(JSON.stringify({browser:process.env.BROWSER??null,asNode:process.env.ELECTRON_RUN_AS_NODE??null}))')
  const plain = path.join(path.dirname(path.dirname(script)), 'env.js')
  fs.copyFileSync(script, plain)
  const readEnv = async (extra: NodeJS.ProcessEnv, file = script): Promise<{ browser: string | null; asNode: string | null }> => {
    const p = spawnCli(
      { command: process.execPath, args: [file] },
      [],
      { cwd: os.tmpdir(), env: { ...process.env, ...extra } },
    )
    let out = ''
    p.stdout?.on('data', (c) => { out += c })
    await new Promise((r) => p.once('close', r))
    return JSON.parse(out.trim()) as { browser: string | null; asNode: string | null }
  }
  const guarded = await readEnv({ BROWSER: 'real-browser' })
  assert.equal(guarded.browser, BROWSER)
  assert.equal(guarded.asNode, '1')
  assert.deepEqual(await readEnv({ BROWSER: 'real-browser' }, plain), { browser: 'real-browser', asNode: null })
  const allowed = await readEnv({ BROWSER: 'real-browser', OW_ALLOW_BROWSER: '1' })
  assert.equal(allowed.browser, 'real-browser')
})

test('loginOf for Antigravity without acp_token.json spawns nothing and reports sign-in not checked', async () => {
  const d = tmp()
  try {
    const marker = path.join(d, 'spawned.txt')
    const agyScript = path.join(d, 'fake-agy-nospawn.mjs')
    fs.writeFileSync(agyScript, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'spawned'); console.log('{"loggedIn":true}')`)
    const emptyProfile = path.join(d, 'empty-profile')
    const res = await loginOf('antigravity', { command: process.execPath, args: [agyScript] }, { GEMINI_HOME: emptyProfile })
    assert.deepEqual(res, { login: 'unknown', account: null })
    assert.equal(fs.existsSync(marker), false, 'agy must not be spawned when acp_token.json is missing')
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

test('account e-mail parsers extract e-mail for Claude, Codex, Antigravity, OpenCode and Gemini without leaking tokens', async () => {
  const d = tmp()
  try {
    // Claude: `claude auth status` JSON output
    assert.deepEqual(
      parseClaudeAuth(JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        email: 'dev@example.com',
        orgName: 'Empresa',
        subscriptionType: 'claude_team_subscription',
        accessToken: 'sk-ant-oat01-secret-token',
      })),
      { login: 'ok', account: 'Team', email: 'dev@example.com' },
    )

    // Codex: `codex login status` plain output with e-mail
    assert.deepEqual(
      parseCodexLogin({ code: 0, out: 'Logged in using ChatGPT (codex@example.com)\n' }),
      { login: 'ok', account: 'ChatGPT', email: 'codex@example.com' },
    )

    // Codex: `CODEX_HOME/auth.json` JWT id_token with e-mail and plan
    const codexHome = path.join(d, 'codex-email')
    fs.mkdirSync(codexHome, { recursive: true })
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({
      email: 'plus@example.com',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' },
    })).toString('base64url')
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
      tokens: { id_token: `${header}.${payload}.sig`, access_token: 'eyJhbGciOiJSUzI1NiJ9.secret.sig' },
    }))
    const codexScript = path.join(d, 'fake-codex-email.mjs')
    fs.writeFileSync(codexScript, 'console.log("Logged in using ChatGPT")')
    assert.deepEqual(
      await loginOf('codex', { command: process.execPath, args: [codexScript] }, { CODEX_HOME: codexHome }),
      { login: 'ok', account: 'ChatGPT Plus', email: 'plus@example.com' },
    )

    // Antigravity: `agy auth status` JSON and plain text
    assert.deepEqual(
      parseAntigravityCliStatus({ code: 0, out: JSON.stringify({ loggedIn: true, email: 'agy@example.com', tier: 'google_ai_pro', token: 'ya29.secret' }) }),
      { login: 'ok', account: 'Google AI Pro', email: 'agy@example.com' },
    )
    assert.deepEqual(
      parseAntigravityCliStatus({ code: 0, out: 'Authenticated as agy-text@example.com (Google AI Ultra)\n' }),
      { login: 'ok', account: 'Google AI Ultra', email: 'agy-text@example.com' },
    )

    // Antigravity: token file + google_accounts.json fallback
    const agyHome = path.join(d, 'agy-email')
    fs.mkdirSync(path.join(agyHome, 'antigravity-acp'), { recursive: true })
    fs.writeFileSync(path.join(agyHome, 'antigravity-acp', 'acp_token.json'), JSON.stringify({ access_token: 'ya29.secret', tier: 'google_ai_pro' }))
    fs.writeFileSync(path.join(agyHome, 'google_accounts.json'), JSON.stringify({ active: 'agy-file@example.com' }))
    assert.deepEqual(parseAntigravityAuth({ GEMINI_HOME: agyHome }, d), { login: 'ok', account: 'Google AI Pro', email: 'agy-file@example.com' })

    // OpenCode: `opencode auth list` + XDG_DATA_HOME/opencode/auth.json
    assert.deepEqual(
      parseOpencodeAuth('┌  Credentials ~/.local/share/opencode/auth.json\n│  ● openai (oauth · oc@example.com)\n└  1 credential'),
      { login: 'ok', account: null, email: 'oc@example.com' },
    )
    const xdgHome = path.join(d, 'xdg-data')
    fs.mkdirSync(path.join(xdgHome, 'opencode'), { recursive: true })
    fs.writeFileSync(path.join(xdgHome, 'opencode', 'auth.json'), JSON.stringify({
      openai: { type: 'oauth', access: 'sk-secret-token', email: 'oc-file@example.com' },
    }))
    assert.equal(readOpencodeAuthEmail({ XDG_DATA_HOME: xdgHome }, d), 'oc-file@example.com')
    const ocScript = path.join(d, 'fake-oc.mjs')
    fs.writeFileSync(ocScript, 'console.log("┌  Credentials\\n└  1 credential")')
    assert.deepEqual(
      await loginOf('opencode', { command: process.execPath, args: [ocScript] }, { XDG_DATA_HOME: xdgHome }),
      { login: 'ok', account: null, email: 'oc-file@example.com' },
    )

    // Gemini: oauth_creds.json + google_accounts.json
    const gemHome = path.join(d, 'gem-email')
    fs.mkdirSync(path.join(gemHome, '.gemini'), { recursive: true })
    fs.writeFileSync(path.join(gemHome, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: 'ya29.secret' }))
    fs.writeFileSync(path.join(gemHome, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'gem@example.com' }))
    assert.deepEqual(
      await loginOf('gemini', { command: process.execPath, args: ['-e', ''] }, { GEMINI_CLI_HOME: gemHome }),
      { login: 'ok', account: 'Google', email: 'gem@example.com' },
    )
  } finally {
    fs.rmSync(d, { recursive: true, force: true })
  }
})
