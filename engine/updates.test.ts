import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { InstallKind, ProviderId } from './model.js'
import type { RouteCtx } from './api.js'
import { createInstaller, createUpdates, isNewer, npmLatest, officialInstaller, runPlannedUpdate, updateCommand, updateRoutes, type UpdatePlan, type UpdateRun, type UpdateStart } from './updates.js'

test('update checks: versions compare by number, the registry answer is validated, nothing is asked while the setting is off', async () => {
  assert.deepEqual([['1.10.0', '1.9.3'], ['1.2.3', '1.2.3'], ['2.0', '1.9.9'], ['1.0.0', '1.0.1']].map(([a, b]) => isNewer(a!, b!)), [true, false, true, false])
  assert.equal(updateCommand('claude', 'npm'), 'npm install -g @anthropic-ai/claude-code@latest')
  assert.equal(updateCommand('claude', 'self'), 'claude update')
  assert.equal(updateCommand('claude', 'manager'), null)
  assert.equal(updateCommand('claude', 'unknown'), null)
  assert.equal(updateCommand('opencode', 'self'), 'opencode upgrade')
  assert.equal(updateCommand('codex', 'self'), null)
  assert.equal(updateCommand('cursor', 'npm'), null)
  const seen: string[] = []
  const reply = (body: unknown, ok = true) => (async (url: string | URL | Request) => (seen.push(String(url)), { ok, json: async () => body })) as unknown as typeof fetch
  assert.equal(await npmLatest('@openai/codex', reply({ version: '0.5.1' })), '0.5.1')
  assert.match(seen[0]!, /registry\.npmjs\.org\/@openai%2Fcodex\/latest$/)
  assert.equal(await npmLatest('x', reply({ version: 'nope' })), null)
  assert.equal(await npmLatest('x', reply({}, false)), null)
  let on = false, changes = 0
  const asked: string[] = []
  const u = createUpdates({ enabled: () => on, installed: () => ({ claude: '1.0.0', codex: '2.0.0', cursor: '9.9.9' } as Partial<Record<ProviderId, string>>),
    fetchLatest: async (pkg) => (asked.push(pkg), pkg.includes('claude') ? '1.1.0' : '2.0.0'), onChange: () => void changes++ })
  await u.check()
  assert.deepEqual([asked.length, u.latest('claude')], [0, undefined])
  on = true
  await u.check()
  assert.deepEqual([asked, u.latest('claude'), u.latest('codex'), changes], [['@anthropic-ai/claude-code', '@openai/codex'], '1.1.0', undefined, 1])
  await u.check()
  assert.equal(changes, 1, 'the same answer is no change')
  on = false
  assert.equal(u.latest('claude'), undefined, 'off hides it again')
})

test('an in-app update: runs once at a time, uses the planned command, refuses unsupported installs, and reports outcome', async () => {
  const installed: Record<string, string> = { claude: '1.0.0', codex: '2.0.0', gemini: '0.5.0' }
  const installs: Record<string, InstallKind> = { claude: 'self', codex: 'npm', gemini: 'manager' }
  const outcome: Record<string, UpdateRun & { bumpTo?: string }> = { claude: { ok: true, message: null, bumpTo: '1.1.0' }, codex: { ok: true, message: null } }
  const seenPlans: UpdatePlan[] = []
  let changes = 0
  let release: () => void = () => {}
  const u = createUpdates({
    enabled: () => true,
    installed: () => installed as Partial<Record<ProviderId, string>>,
    installOf: (p) => installs[p] ?? 'unknown',
    fetchLatest: async (pkg) => (pkg.includes('claude') ? '1.1.0' : pkg.includes('codex') ? '2.5.0' : '0.6.0'),
    onChange: () => void changes++,
    run: async (p, plan) => { seenPlans.push(plan); await new Promise<void>((ok) => (release = ok)); return outcome[p]! },
    redetect: async () => { const b = outcome.claude!.bumpTo; if (b && u.stateOf('claude')?.status === 'running') installed.claude = b },
    now: () => 7,
  })
  assert.equal(u.update('claude').started, 'no_update', 'nothing was found yet')
  await u.check()
  assert.equal(u.update('gemini').started, 'unsupported_install', 'manager install has no safe in-app plan')
  const first = u.update('claude')
  assert.deepEqual([first.started, u.update('claude').started, u.stateOf('claude')?.status], ['yes', 'busy', 'running'])
  assert.deepEqual(seenPlans[0], { kind: 'self', command: 'claude update', argv: ['claude', 'update'] })
  release()
  await first.done
  assert.deepEqual([u.stateOf('claude'), u.latest('claude'), installed.claude], [{ status: 'succeeded', message: null, finishedAt: 7 }, undefined, '1.1.0'])
  const second = u.update('codex')
  assert.deepEqual(seenPlans[1], { kind: 'npm', command: 'npm install -g @openai/codex@latest', argv: ['npm', 'install', '-g', '@openai/codex@latest'] })
  release()
  await second.done
  assert.deepEqual([u.stateOf('codex')?.status, u.latest('codex')], ['unchanged', '2.5.0'], 'it ran, but the CLI is still behind: still offered')
  outcome.codex = { ok: false, message: 'EACCES: permission denied' }
  const third = u.update('codex')
  release()
  await third.done
  assert.deepEqual([u.stateOf('codex')?.status, u.stateOf('codex')?.message], ['failed', 'EACCES: permission denied'])
  assert.ok(changes >= 6, 'every step reaches the screen')
  assert.equal(createUpdates({ enabled: () => false, installed: () => ({}), fetchLatest: async () => null, onChange() {} }).update('claude').started, 'no_update')
})

test('runPlannedUpdate spawns argv without a shell and reports missing tools cleanly', async () => {
  const missing = await runPlannedUpdate('claude', { kind: 'self', command: 'claude update', argv: ['claude', 'update'] }, os.tmpdir(), () => null)
  assert.equal(missing.ok, false)
  assert.match(missing.message ?? '', /claude was not found/i)

  const okRun = await runPlannedUpdate(
    'claude',
    { kind: 'self', command: 'claude update', argv: ['claude', 'update'] },
    os.tmpdir(),
    () => ({ command: process.execPath, args: ['-e', 'process.exit(process.argv[1] === "update" ? 0 : 2)'] }),
  )
  assert.deepEqual(okRun, { ok: true, message: null })

  const failRun = await runPlannedUpdate(
    'opencode',
    { kind: 'self', command: 'opencode upgrade', argv: ['opencode', 'upgrade'] },
    os.tmpdir(),
    () => ({ command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(1)'] }),
  )
  assert.equal(failRun.ok, false)
  assert.match(failRun.message ?? '', /boom/)
})

test('the update routes: a bad provider is a 400, nothing to update or unsupported install a 409, a run starts with a 200', async () => {
  const fake = (started: UpdateStart) => ({ updates: { update: () => ({ started, done: Promise.resolve() }), check: async () => {} } }) as unknown as RouteCtx
  const post = (path: string, c: RouteCtx, body: unknown) => { const r = updateRoutes.find((x) => x.path.test(path))!; return r.run(c, null as never, new URL(`http://x${path}`), r.path.exec(path)!, body) }
  assert.equal((await post('/api/providers/update', fake('yes'), { provider: 'nope' })).status, 400)
  assert.deepEqual(await post('/api/providers/update', fake('no_update'), { provider: 'claude' }), { status: 409, body: { error: 'no_update' } })
  assert.deepEqual(await post('/api/providers/update', fake('unsupported_install'), { provider: 'claude' }), { status: 409, body: { error: 'unsupported_install' } })
  assert.deepEqual((await post('/api/providers/update', fake('yes'), { provider: 'claude' })).body, { started: true })
  assert.deepEqual((await post('/api/providers/update', fake('busy'), { provider: 'claude' })).body, { started: false })
  assert.equal((await post('/api/providers/check-updates', fake('yes'), {})).status, 200)
  assert.equal((await post('/api/providers/update', {} as RouteCtx, { provider: 'claude' })).status, 503)
})

const script = (code: string) => ({ command: process.execPath, args: ['-e', code] })
const until = async (done: () => boolean) => {
  for (const end = Date.now() + 15_000; !done(); await new Promise((ok) => setTimeout(ok, 20))) assert.ok(Date.now() < end, 'timed out')
}
const setup = (code: string | null, o: { found?: () => boolean; limitMs?: number; startMs?: number } = {}) => {
  const log: string[] = []
  const installer = createInstaller({ bin: () => (code === null ? { command: path.join(os.tmpdir(), 'no-such-program'), args: [] } : script(code)), redetect: async () => void log.push('look'), found: () => o.found?.() ?? true,
    installed: (p) => void log.push(`sign in ${p}`), onChange: () => {}, limitMs: o.limitMs, startMs: o.startMs })
  return { log, installer }
}

test('installing a CLI: success looks for it again and then signs in; one at a time; a failure or a program that never shows up keeps its reason', async () => {
  const good = setup("console.log('ow-ready'); setTimeout(() => {}, 300)")
  assert.deepEqual([good.installer.start('claude'), good.installer.start('claude'), good.installer.start('codex')], [{ ok: true }, { ok: true }, { ok: false, code: 'busy' }])
  assert.deepEqual(good.installer.stateOf('claude'), { status: 'running' })
  await until(() => !good.installer.stateOf('claude'))
  assert.deepEqual(good.log, ['look', 'sign in claude'])

  for (const [code, o, want] of [
    ["console.log('ow-ready'); console.error('irm : no such host\\nAt line:1 char:1\\n+ irm https://x'); process.exit(1)", {}, { code: 'failed', message: 'irm : no such host' }],
    ["console.log('ow-ready')", {}, { code: 'not_found' }],
    ['process.exit(93)', {}, { code: 'blocked' }],
    [null, {}, { code: 'blocked' }],
    ["console.error('This program is blocked by group policy.'); process.exit(1)", {}, { code: 'blocked' }],
    ['setTimeout(() => {}, 60000)', { startMs: 300 }, { code: 'blocked' }],
    ["console.log('ow-ready'); setTimeout(() => {}, 60000)", { limitMs: 1_500 }, { code: 'timeout' }],
  ] as const) {
    let byHand = false
    const bad = setup(code, { ...o, found: () => byHand })
    bad.installer.start('codex')
    await until(() => bad.installer.stateOf('codex')?.status === 'failed')
    assert.deepEqual(bad.installer.stateOf('codex'), { status: 'failed', ...want })
    assert.ok(!bad.log.includes('sign in codex'))
    byHand = true
    assert.equal(bad.installer.stateOf('codex'), undefined, 'installed another way: the old failure is over')
  }
})

test('cancelling an install ends its process, leaves no failure and lets another start', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-install-'))
  const pidFile = path.join(dir, 'pid')
  try {
    const s = setup(`require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log('ow-ready'); setTimeout(() => {}, 60000)`)
    s.installer.start('claude')
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '')
    s.installer.cancel('codex')
    assert.equal(s.installer.stateOf('claude')?.status, 'running', "only its own")
    s.installer.cancel('claude')
    assert.equal(s.installer.stateOf('claude'), undefined)
    await until(() => { try { return !process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0) } catch { return true } })
    assert.deepEqual([s.log, s.installer.start('codex')], [[], { ok: true }])
    s.installer.cancel('codex')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the real installer is one fixed https command, and with fake CLIs it can never be chosen", async () => {
  const before = process.env.OW_ONLY_FAKE_CLIS
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-install-'))
  try {
    delete process.env.OW_ONLY_FAKE_CLIS
    for (const [p, url] of [['claude', 'https://claude.ai/install'], ['codex', 'https://chatgpt.com/codex/install']] as const) {
      const win = officialInstaller(p, {}, 'win32')!, mac = officialInstaller(p, {}, 'darwin')!
      assert.match(win.command, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/)
      assert.ok(win.args.at(-1)!.includes(`irm ${url}.ps1 `) && mac.args.at(-1)!.includes(`${url}.sh)`))
      for (const platform of ['win32', 'darwin', 'linux'] as const) assert.equal(officialInstaller(p, { OW_ONLY_FAKE_CLIS: '1' }, platform), null)
      process.env.OW_ONLY_FAKE_CLIS = '1'
      for (const env of [{}, { OW_ONLY_FAKE_CLIS: '0' }, { PATH: dir }]) assert.equal(officialInstaller(p, env, 'win32'), null, 'the process says fakes only, whatever the engine got')
      delete process.env.OW_ONLY_FAKE_CLIS
    }
    const fake = path.join(dir, process.platform === 'win32' ? 'install-claude.exe' : 'install-claude')
    fs.writeFileSync(fake, '')
    await new Promise(setImmediate) // folders are listed once per burst (engine/procs.ts)
    assert.equal(officialInstaller('claude', { PATH: dir, OW_ONLY_FAKE_CLIS: '1' })?.command, fake)
  } finally {
    if (before === undefined) delete process.env.OW_ONLY_FAKE_CLIS
    else process.env.OW_ONLY_FAKE_CLIS = before
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
