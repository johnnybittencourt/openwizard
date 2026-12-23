import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ANTIGRAVITY_AUTH_BROWSER_MARKER, loginOf } from './procs.js'
import { probeAntigravity } from './usageProbe.js'
import { ANTIGRAVITY_AUTH_STDOUT_PREFIX, antigravityCallbackUrl, readAntigravityAuthUrl, readSignIn, signInArgs, signOutCli, startAntigravitySignIn } from './signin.js'

test('sign-in: on a server Codex uses its device login; Claude is the same everywhere; others have none', () => {
  assert.deepEqual(signInArgs('codex', false), ['login'])
  assert.deepEqual(signInArgs('codex', true), ['login', '--device-auth'])
  assert.deepEqual(signInArgs('claude', true), signInArgs('claude', false))
  assert.equal(signInArgs('gemini', true), undefined)
})

test('sign-in output: the link and the one-time code, through colours and split chunks', () => {
  const printed = [
    'Follow these steps to sign in with ChatGPT using device code authorization:\n',
    '1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.example.com/codex/device\x1b[0m\n',
    '2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mK7QF-2MXPD\x1b[0m\n',
  ]
  assert.deepEqual(readSignIn(printed[0]!), {})
  assert.deepEqual(readSignIn(printed.slice(0, 2).join('')), { url: 'https://auth.example.com/codex/device' })
  assert.deepEqual(readSignIn(printed.join('')), { url: 'https://auth.example.com/codex/device', userCode: 'K7QF-2MXPD' })
  // A link with a code-looking part, a date and a plain word are not the code.
  assert.deepEqual(readSignIn('Browser did not open? https://x.test/oauth?state=ABCD-EFGH\nToday 2026-12-11 UTF-8'), { url: 'https://x.test/oauth?state=ABCD-EFGH' })
  assert.deepEqual(readSignIn('code: 1234-5678'), {})
})

// Production's Antigravity sign-in (antigravityAuthSupport.ts, antigravityCallback.ts), ported.
const GOOGLE = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=st1&redirect_uri=http%3A%2F%2F127.0.0.1%3A4567%2F&client_id=c'

test('antigravity sign-in URL: only a Google auth URL with one state and a loopback redirect, from stdout or the browser helper', () => {
  assert.equal(readAntigravityAuthUrl(`${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${GOOGLE}\n`), GOOGLE)
  assert.equal(readAntigravityAuthUrl(`noise\r\n${ANTIGRAVITY_AUTH_BROWSER_MARKER}${JSON.stringify(GOOGLE)}\r\n`), GOOGLE)
  assert.equal(readAntigravityAuthUrl(`${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${GOOGLE}`), undefined, 'a line is read once complete')
  for (const bad of [
    GOOGLE.replace('accounts.google.com', 'evil.test'),
    GOOGLE.replace('response_type=code', 'response_type=token'),
    GOOGLE.replace('127.0.0.1%3A4567', '127.0.0.1%3A80'),
    GOOGLE.replace('127.0.0.1', 'localhost'),
    `${GOOGLE}&state=two`,
    `${GOOGLE}#frag`,
  ]) assert.equal(readAntigravityAuthUrl(`${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${bad}\n`), undefined, bad)
  assert.equal(readAntigravityAuthUrl(`see ${GOOGLE}\n`), undefined, 'a link anywhere else is not the sign-in')
})

test('antigravity pasted redirect: same loopback origin and state, exactly one code or error', () => {
  assert.equal(antigravityCallbackUrl(GOOGLE, 'http://127.0.0.1:4567/?state=st1&code=abc')?.href, 'http://127.0.0.1:4567/?state=st1&code=abc')
  assert.ok(antigravityCallbackUrl(GOOGLE, ' http://127.0.0.1:4567/?state=st1&error=access_denied '))
  for (const bad of [
    'http://127.0.0.1:4568/?state=st1&code=abc',
    'http://127.0.0.1:4567/?state=other&code=abc',
    'http://127.0.0.1:4567/?state=st1',
    'http://127.0.0.1:4567/?state=st1&code=a&error=b',
    'http://127.0.0.1:4567/?state=st1&code=abc&iss=https://evil.test',
    'not a url',
  ]) assert.equal(antigravityCallbackUrl(GOOGLE, bad), undefined, bad)
})

test('antigravity sign-in runs agy acp on the profile with file storage, catches the link, finishes on session/new', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-signin-'))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  const home = path.join(d, 'profile')
  const fake = path.join(d, 'fake-agy.mjs')
  // Like agy: on session/new without a token it prints the Google link, waits for the loopback redirect, then writes the token.
  fs.writeFileSync(fake, `
    import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import readline from 'node:readline'
    const [, , sub, , dir, , appDir] = process.argv
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const m = JSON.parse(line)
      if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } })
      const srv = http.createServer((req, res) => {
        res.end('ok'); srv.close()
        fs.writeFileSync(path.join(dir, appDir, 'acp_token.json'), JSON.stringify({ refresh_token: 'rt', args: [sub, process.env.AGY_ACP_FORCE_FILE_STORAGE, process.env.GEMINI_HOME] }))
        send({ id: m.id, result: { sessionId: 's1' } })
      }).listen(0, '127.0.0.1', () => {
        const u = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=st9&redirect_uri=' + encodeURIComponent('http://127.0.0.1:' + srv.address().port + '/')
        process.stdout.write(${JSON.stringify(ANTIGRAVITY_AUTH_STDOUT_PREFIX)} + u + '\\n')
      })
    })
  `)
  let url: string | undefined
  const done = new Promise<boolean>((resolve) => {
    startAntigravitySignIn({ command: process.execPath, args: [fake] }, home, {}, {
      url: (u) => {
        url = u
        const cb = antigravityCallbackUrl(u, `${new URL(u).searchParams.get('redirect_uri')}?state=st9&code=abc`)!
        void fetch(cb).catch(() => {})
      },
      done: resolve,
    })
  })
  assert.equal(await done, true)
  assert.match(url!, /^https:\/\/accounts\.google\.com\//)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'antigravity-acp', 'acp_token.json'), 'utf8')).args, ['acp', '1', path.resolve(home)])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'antigravity-acp', 'settings.json'), 'utf8')), { auth: { type: 'oauth-personal' } })
})

test('antigravity already signed in (OS keychain): session/new answers with no token file → signed in; usage numbers too; nothing → not checked', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-keychain-'))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  const home = path.join(d, 'profile')
  const fake = path.join(d, 'fake-agy.mjs')
  fs.writeFileSync(fake, `
    import readline from 'node:readline'
    if (process.argv[2] === 'usage') {
      console.log(JSON.stringify({ windows: [{ mins: 300, usedPercent: 10, label: 'g' }] }))
      process.exit(0)
    }
    if (process.argv[2] !== 'acp') process.exit(1)
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const m = JSON.parse(line)
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 's' } }) + '\\n')
    })
  `)
  const bin = { command: process.execPath, args: [fake] }
  const profileEnv = { GEMINI_HOME: home }
  assert.deepEqual(await loginOf('antigravity', bin, profileEnv), { login: 'unknown', account: null })
  assert.equal(await new Promise<boolean>((done) => startAntigravitySignIn(bin, home, {}, { url: () => {}, done })), true)
  assert.equal(fs.existsSync(path.join(home, 'antigravity-acp', 'acp_token.json')), false)
  assert.deepEqual(await loginOf('antigravity', bin, profileEnv), { login: 'ok', account: 'Google' })
  let seen: unknown = null
  const windows = await probeAntigravity(bin, { env: { ...process.env, ...profileEnv }, timeoutMs: 30_000, onAccount: (l) => { seen = l } })
  assert.equal(windows?.length, 1)
  assert.deepEqual(seen, { login: 'ok', account: 'Google' })
  assert.deepEqual(await signOutCli('antigravity', bin, profileEnv), { ok: true })
  assert.deepEqual(await loginOf('antigravity', bin, profileEnv), { login: 'unknown', account: null })
})
