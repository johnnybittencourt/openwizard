import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fixedClock } from './clock.js'
import { decodeEvent, openDb, readEvents, type Db } from './db.js'
import { ACCOUNT_ENV, DEFAULT_SETTINGS, type Bin, type Caps, type LimitWindow, type ProviderId, type ProviderModelView, type ProviderSession } from './model.js'
import { CODEX_INIT_PARAMS } from './providers/codex.js'
import { loginOf } from './procs.js'
import { facts, state, type StoreCtx } from './store.js'
import { createUsageProbe, liveUsage, parseAntigravityUsagePayload, parseAntigravityUsageText, parseClaudeUsagePayload, probeAntigravity, probeClaude, probeCodex, probeOpencodeGo } from './usageProbe.js'

const testbin = (name: string): string =>
  fileURLToPath(new URL(import.meta.url.includes('/dist/engine/') ? `../../engine/testbin/${name}` : `./testbin/${name}`, import.meta.url))

const FAKE_CLAUDE = testbin('fake-claude-usage.mjs')
const FAKE_CODEX = testbin('fake-codex-usage.mjs')

const CAPS: Caps = {
  verified: true,
  resume: true,
  steer: 'restart',
  interruptAck: true,
  approvals: true,
  compact: 'native',
  usage: 'per_turn',
  effort: true,
  process: 'per_lane',
  respawnOn: [],
}

const makeBin = (script: string, env: Record<string, string> = {}): Bin => ({
  command: process.execPath,
  args: [script],
  env,
})

type LogEntry = Record<string, unknown>

const readLog = (file: string): LogEntry[] =>
  fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as LogEntry)
    : []

const hasProviderChanged = (db: Db, id: ProviderId): boolean =>
  readEvents(db).some((raw) => {
    const e = decodeEvent(raw)
    return e?.type === 'provider.changed' && e.data.provider.id === id
  })

function savedLimits(file: string): Map<ProviderId, LimitWindow[]> {
  let init: [ProviderId, LimitWindow[]][] = []
  try {
    init = JSON.parse(fs.readFileSync(file, 'utf8')) as [ProviderId, LimitWindow[]][]
  } catch {
    // file absent on first boot
  }
  const m = new Map<ProviderId, LimitWindow[]>(init)
  const origSet = m.set.bind(m)
  m.set = (k, v) => {
    origSet(k, v)
    fs.writeFileSync(file, JSON.stringify([...m]))
    return m
  }
  return m
}

function setupStore(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-probe-'))
  const db = openDb(path.join(dir, 'engine.db'))
  const limitsFile = path.join(dir, 'limits.json')
  const limits = savedLimits(limitsFile)
  const clock = fixedClock(Date.UTC(2026, 10, 29, 12, 0, 0))
  const ctx: StoreCtx = {
    db,
    clock,
    env: {},
    chatsDir: path.join(dir, 'chats'),
    dataDir: dir,
    settings: () => DEFAULT_SETTINGS,
    caps: (p) => (p === 'claude' || p === 'codex' || p === 'gemini' ? CAPS : undefined),
    bin: () => undefined,
    closing: () => false,
    detected: () => ({
      claude: { found: true, path: '/bin/claude', version: '2.1.302', login: 'ok', account: 'Pro' },
      codex: { found: true, path: '/bin/codex', version: '0.166.0', login: 'ok', account: 'ChatGPT' },
      gemini: { found: true, path: '/bin/gemini', version: '0.66.0', login: 'unknown', account: null },
    }),
    limits,
  }
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  return { dir, db, limitsFile, limits, clock, ctx, f: facts(ctx) }
}

test('parseClaudeUsagePayload: validates rate_limits_available, utilization range, and ISO resets_at', () => {
  assert.deepEqual(parseClaudeUsagePayload({
    rate_limits_available: true,
    rate_limits: {
      seven_day: { utilization: 65.6, resets_at: '2027-01-07T00:00:00.000Z' },
      five_hour: { utilization: 41.2, resets_at: '2027-01-01T05:00:00.000Z' },
      extra: { utilization: 50, resets_at: '2027-01-01T05:00:00.000Z' },
    },
  }), [
    { mins: 300, usedPercent: 41, resetsAt: Date.parse('2027-01-01T05:00:00.000Z') },
    { mins: 10_080, usedPercent: 66, resetsAt: Date.parse('2027-01-07T00:00:00.000Z') },
  ])
  assert.equal(parseClaudeUsagePayload({ rate_limits_available: false, rate_limits: { five_hour: { utilization: 10 } } }), null)
  assert.equal(parseClaudeUsagePayload({ rate_limits_available: true, rate_limits: { five_hour: { utilization: -1 } } }), null)
  assert.deepEqual(parseClaudeUsagePayload({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 104 }, seven_day: { utilization: 40 } } })?.map((w) => w.usedPercent),
    [100, 40], 'over the plan is full, not unknown')
  assert.equal(parseClaudeUsagePayload(null), null)
})

test('claude probe: spawns with stream-json args, sends ow-init + ow-usage, stores both windows and emits provider.changed', async (t) => {
  const s = setupStore(t)
  const logFile = path.join(s.dir, 'claude.jsonl')
  const probe = createUsageProbe({
    bin: (p) => (p === 'claude' ? makeBin(FAKE_CLAUDE, { FAKE_USAGE_LOG: logFile }) : undefined),
    accounts: () => [{ provider: 'claude', accountId: null, env: {} }],
    isProviderBusy: () => false,
    onLimits: (provider, windows) => s.f.limits(provider, windows),
  })
  t.after(() => probe.stop())

  await probe.probeAll()

  const want: LimitWindow[] = [
    { mins: 300, usedPercent: 42, resetsAt: Date.parse('2027-01-01T05:00:00.000Z') },
    { mins: 10_080, usedPercent: 66, resetsAt: Date.parse('2027-01-07T00:00:00.000Z') },
  ]
  assert.deepEqual(state(s.ctx).providers.find((p) => p.id === 'claude')?.limits, want)
  assert.deepEqual(JSON.parse(fs.readFileSync(s.limitsFile, 'utf8')), [['claude', want]])
  assert.ok(hasProviderChanged(s.db, 'claude'))

  const log = readLog(logFile)
  const spawn = log.find((e) => e.event === 'spawn')
  assert.deepEqual(spawn?.argv, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config'], 'no hook and no MCP server of the person')
  assert.deepEqual(
    log.filter((e) => e.event === 'req').map((e) => [e.request_id, e.subtype]),
    [['ow-init', 'initialize'], ['ow-usage', 'get_usage']],
  )
})

test('OpenCode models: the timed round asks once, a round somebody asked for always does', async (t) => {
  const s = setupStore(t), log = path.join(s.dir, 'oc.log'), script = path.join(s.dir, 'oc.cjs')
  fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'x'); console.log('opencode/some-model')`)
  const probe = createUsageProbe({ bin: (p) => (p === 'opencode' ? makeBin(script) : undefined), accounts: () => [], isProviderBusy: () => false, onLimits: () => {}, onModels: () => {} })
  t.after(() => probe.stop())
  await probe.probeAll(true)
  await probe.probeAll(true)
  assert.equal(fs.readFileSync(log, 'utf8'), 'x')
  await probe.probeAll()
  assert.equal(fs.readFileSync(log, 'utf8'), 'xx')
})

test('codex probe: spawns app-server, sends initialize + initialized + account/rateLimits/read (params: null), stores both windows', async (t) => {
  const s = setupStore(t)
  const logFile = path.join(s.dir, 'codex.jsonl')
  const probe = createUsageProbe({
    bin: (p) => (p === 'codex' ? makeBin(FAKE_CODEX, { FAKE_USAGE_LOG: logFile }) : undefined),
    accounts: () => [{ provider: 'codex', accountId: null, env: {} }],
    isProviderBusy: () => false,
    onLimits: (provider, windows) => s.f.limits(provider, windows),
  })
  t.after(() => probe.stop())

  await probe.probeAll()

  const want: LimitWindow[] = [
    { mins: 300, usedPercent: 28, resetsAt: 1_800_000_000_000 },
    { mins: 10_080, usedPercent: 54, resetsAt: 1_800_500_000_000 },
  ]
  assert.deepEqual(state(s.ctx).providers.find((p) => p.id === 'codex')?.limits, want)
  assert.ok(hasProviderChanged(s.db, 'codex'))

  const log = readLog(logFile)
  const spawn = log.find((e) => e.event === 'spawn')
  assert.deepEqual(spawn?.argv, ['app-server'])
  const rpcs = log.filter((e) => e.event === 'rpc')
  assert.deepEqual(rpcs.map((e) => e.method), ['initialize', 'initialized', 'account/rateLimits/read'])
  assert.deepEqual(rpcs[0]?.params, CODEX_INIT_PARAMS)
  assert.equal(rpcs[2]?.params, null)
})

test('per-account env: passes CLAUDE_CONFIG_DIR and CODEX_HOME for extra accounts', async (t) => {
  const s = setupStore(t)
  const claudeLog = path.join(s.dir, 'claude-acc.jsonl')
  const codexLog = path.join(s.dir, 'codex-acc.jsonl')
  const claudeWorkDir = path.join(s.dir, 'accounts', 'claude-work')
  const codexWorkDir = path.join(s.dir, 'accounts', 'codex-work')
  const received: { provider: ProviderId; accountId: string | null; count: number }[] = []

  const baseEnv: NodeJS.ProcessEnv = { ...process.env }
  delete baseEnv.CLAUDE_CONFIG_DIR
  delete baseEnv.CODEX_HOME

  const probe = createUsageProbe({
    env: baseEnv,
    bin: (p) =>
      p === 'claude' ? makeBin(FAKE_CLAUDE, { FAKE_USAGE_LOG: claudeLog })
      : p === 'codex' ? makeBin(FAKE_CODEX, { FAKE_USAGE_LOG: codexLog })
      : undefined,
    accounts: () => [
      { provider: 'claude', accountId: null, env: {} },
      { provider: 'claude', accountId: 'claude-work', env: { [ACCOUNT_ENV.claude!]: claudeWorkDir } },
      { provider: 'codex', accountId: null, env: {} },
      { provider: 'codex', accountId: 'codex-work', env: { [ACCOUNT_ENV.codex!]: codexWorkDir } },
    ],
    isProviderBusy: () => false,
    onLimits: (provider, windows, accountId) => void received.push({ provider, accountId, count: windows.length }),
  })
  t.after(() => probe.stop())

  await probe.probeAll()

  assert.deepEqual(
    readLog(claudeLog).filter((e) => e.event === 'spawn').map((e) => e.configDir),
    [null, claudeWorkDir],
  )
  assert.deepEqual(
    readLog(codexLog).filter((e) => e.event === 'spawn').map((e) => e.codexHome),
    [null, codexWorkDir],
  )
  assert.equal(received.length, 4)
  assert.ok(received.every((r) => r.count === 2))
})

test('timeout and unavailable responses leave the store unchanged', async (t) => {
  const s = setupStore(t)
  const initialClaude: LimitWindow[] = [{ mins: 300, usedPercent: 15, resetsAt: Date.UTC(2027, 0, 1) }]
  const initialCodex: LimitWindow[] = [{ mins: 300, usedPercent: 20, resetsAt: Date.UTC(2027, 0, 1) }]
  s.f.limits('claude', initialClaude)
  s.f.limits('codex', initialCodex)
  const eventsBefore = readEvents(s.db).length

  const hangProbe = createUsageProbe({
    timeoutMs: 250,
    bin: (p) =>
      p === 'claude' ? makeBin(FAKE_CLAUDE, { FAKE_USAGE_MODE: 'hang' })
      : p === 'codex' ? makeBin(FAKE_CODEX, { FAKE_USAGE_MODE: 'hang' })
      : undefined,
    accounts: () => [
      { provider: 'claude', accountId: null },
      { provider: 'codex', accountId: null },
    ],
    isProviderBusy: () => false,
    onLimits: (provider, windows) => s.f.limits(provider, windows),
  })
  t.after(() => hangProbe.stop())

  await hangProbe.probeAll()

  assert.deepEqual(state(s.ctx).providers.find((p) => p.id === 'claude')?.limits, initialClaude)
  assert.deepEqual(state(s.ctx).providers.find((p) => p.id === 'codex')?.limits, initialCodex)
  assert.equal(readEvents(s.db).length, eventsBefore, 'timeout emits no provider.changed event')

  const unavail = await probeClaude(makeBin(FAKE_CLAUDE, { FAKE_USAGE_MODE: 'unavailable' }), { timeoutMs: 2_000 })
  assert.equal(unavail, null)
  const codexErr = await probeCodex(makeBin(FAKE_CODEX, { FAKE_USAGE_MODE: 'error' }), { timeoutMs: 2_000 })
  assert.equal(codexErr, null)
})

test('probes never overlap for the same account', async (t) => {
  const s = setupStore(t)
  const logFile = path.join(s.dir, 'overlap.jsonl')
  const probe = createUsageProbe({
    bin: (p) => (p === 'claude' ? makeBin(FAKE_CLAUDE, { FAKE_USAGE_DELAY_MS: '350', FAKE_USAGE_LOG: logFile }) : undefined),
    accounts: () => [{ provider: 'claude', accountId: null }],
    isProviderBusy: () => false,
    onLimits: (provider, windows) => s.f.limits(provider, windows),
  })
  t.after(() => probe.stop())

  const acc = { provider: 'claude' as const, accountId: null }
  const p1 = probe.probeAccount(acc)
  assert.equal(probe.isInFlight('claude', null), true)
  const p2 = probe.probeAccount(acc)
  const p3 = probe.probeAll()

  const [r1, r2] = await Promise.all([p1, p2, p3])
  assert.equal(r1?.length, 2)
  assert.equal(r2, null, 'overlapping probe returns null without spawning')
  assert.equal(probe.isInFlight('claude', null), false)
  assert.equal(readLog(logFile).filter((e) => e.event === 'spawn').length, 1, 'only one child spawned')

  // Once finished, a subsequent probe runs normally.
  const r4 = await probe.probeAccount(acc)
  assert.equal(r4?.length, 2)
  assert.equal(readLog(logFile).filter((e) => e.event === 'spawn').length, 2)
})

test('skips a login with an active turn (not the others of that provider) and skips unsupported providers', async (t) => {
  const s = setupStore(t)
  const claudeLog = path.join(s.dir, 'busy-claude.jsonl')
  const codexLog = path.join(s.dir, 'busy-codex.jsonl')
  const read: string[] = []
  const probe = createUsageProbe({
    bin: (p) =>
      p === 'claude' ? makeBin(FAKE_CLAUDE, { FAKE_USAGE_LOG: claudeLog })
      : p === 'codex' ? makeBin(FAKE_CODEX, { FAKE_USAGE_LOG: codexLog })
      : makeBin(FAKE_CLAUDE, { FAKE_USAGE_LOG: claudeLog }),
    accounts: () => [
      { provider: 'claude', accountId: null },
      { provider: 'claude', accountId: 'work' },
      { provider: 'codex', accountId: null },
      { provider: 'gemini', accountId: null },
    ],
    isProviderBusy: (p, accountId) => p === 'claude' && accountId === null,
    onLimits: (provider, windows, accountId) => {
      read.push(`${provider}:${accountId}`)
      s.f.limits(provider, windows, accountId)
    },
  })
  t.after(() => probe.stop())

  await probe.probeAll()

  assert.equal(readLog(claudeLog).filter((e) => e.event === 'spawn').length, 1, 'busy claude and unsupported gemini were never spawned')
  assert.deepEqual(read.sort(), ['claude:work', 'codex:null'])
  assert.equal(readLog(codexLog).filter((e) => e.event === 'spawn').length, 1)
  assert.equal(state(s.ctx).providers.find((p) => p.id === 'claude')?.limits?.length, 0)
  assert.equal(state(s.ctx).providers.find((p) => p.id === 'codex')?.limits?.length, 2)
})

test('an early reset or a new plan lets go what the limit held, once and only for that login', (t) => {
  const s = setupStore(t)
  s.ctx.accountLimits = () => accounts
  const accounts = new Map<string, LimitWindow[]>()
  const at = s.clock.now()
  const rest = (account: string, reason: string) => s.db.prepare(`INSERT OR REPLACE INTO rests (provider, account_id, model, reason, until, at) VALUES ('codex', ?, ?, ?, ?, ?)`)
    .run(account, reason === 'limit' ? '' : 'm', reason, at + 86_400_000, at)
  const rests = () => (s.db.prepare('SELECT account_id a, reason r FROM rests ORDER BY a, r').all() as { a: string; r: string }[]).map((x) => `${x.a}:${x.r}`)
  const now = (usedPercent: number, account: string | null) => s.f.limits('codex', [{ mins: 300, usedPercent, resetsAt: at + 3_600_000 }], account)
  for (const [login, other] of [[null, 'work'], ['work', null]] as const) {
    s.db.exec('DELETE FROM rests')
    for (const a of ['', 'work']) rest(a, 'limit'), rest(a, 'billing')
    const mine = login ?? ''
    now(60, login)
    now(5, login)
    assert.equal(rests().length, 4, 'not full before: that limit is another one')
    now(100, login)
    now(99, login)
    now(100, other)
    assert.equal(rests().length, 4)
    now(100, login)
    now(5, login)
    assert.deepEqual(rests(), ['', 'work'].flatMap((a) => (a === mine ? [`${a}:billing`] : [`${a}:billing`, `${a}:limit`])))
    now(5, other)
  }
})

test('stop kills in-flight probes and prevents updating the store', async (t) => {
  const s = setupStore(t)
  let wrote = false
  const probe = createUsageProbe({
    bin: (p) => (p === 'claude' ? makeBin(FAKE_CLAUDE, { FAKE_USAGE_DELAY_MS: '5000' }) : undefined),
    accounts: () => [{ provider: 'claude', accountId: null }],
    isProviderBusy: () => false,
    onLimits: () => {
      wrote = true
    },
  })

  const pending = probe.probeAccount({ provider: 'claude', accountId: null })
  await new Promise((r) => setTimeout(r, 80))
  probe.stop()
  const res = await pending
  assert.equal(res, null)
  assert.equal(wrote, false)
})

test('a probe never cuts Claude while it renews its sign-in, nor does closing the app', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-lock-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const lock = path.join(dir, '.oauth_refresh.lock')
  let pid = 0
  const probe = createUsageProbe({
    bin: () => makeBin(FAKE_CLAUDE, { FAKE_USAGE_MODE: 'hang', FAKE_USAGE_LOG: path.join(dir, 'log.jsonl') }),
    accounts: () => [], isProviderBusy: () => false, onLimits: () => {},
  })
  void probe.probeAccount({ provider: 'claude', accountId: 'a', env: { CLAUDE_CONFIG_DIR: dir } })
  while (!(pid = Number(readLog(path.join(dir, 'log.jsonl')).find((e) => e.event === 'req')?.pid ?? 0))) await new Promise((r) => setTimeout(r, 20))
  fs.mkdirSync(lock)
  let stopped = false
  const stop = probe.stop().then(() => (stopped = true))
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(stopped, false)
  process.kill(pid, 0) // still there, or this throws
  fs.rmdirSync(lock)
  await stop
})

test('facts.limits merges a single in-turn window without erasing the weekly window', (t) => {
  const s = setupStore(t)
  const reset5h = Date.UTC(2027, 0, 1, 5, 0)
  const reset7d = Date.UTC(2027, 0, 7, 0, 0)
  s.f.limits('claude', [
    { mins: 300, usedPercent: 42, resetsAt: reset5h },
    { mins: 10_080, usedPercent: 66, resetsAt: reset7d },
  ])
  s.f.limits('claude', [{ mins: 300, usedPercent: 48, resetsAt: reset5h }])
  s.f.limits('claude', [{ mins: 300, usedPercent: 47, resetsAt: reset5h }]) // the same reading, rounded the other way
  for (const usedPercent of [48, 47]) s.f.limits('codex', [{ mins: 300, usedPercent, resetsAt: reset5h }])
  assert.equal(state(s.ctx).providers.find((p) => p.id === 'codex')?.limits?.[0]?.usedPercent, 47, 'one source only: less is less')
  assert.deepEqual(state(s.ctx).providers.find((p) => p.id === 'claude')?.limits, [
    { mins: 300, usedPercent: 48, resetsAt: reset5h },
    { mins: 10_080, usedPercent: 66, resetsAt: reset7d },
  ])
})

test('parseClaudeUsagePayload keeps the plan windows of their own, labelled; facts.limits keeps them apart and stamps limitsAt', (t) => {
  const reset = Date.parse('2027-01-07T00:00:00.000Z')
  const got = parseClaudeUsagePayload({
    rate_limits_available: true,
    rate_limits: { seven_day: { utilization: 20, resets_at: '2027-01-07T00:00:00.000Z' }, seven_day_opus: { utilization: 70, resets_at: '2027-01-07T00:00:00.000Z' } },
  })
  assert.deepEqual(got, [{ mins: 10_080, usedPercent: 20, resetsAt: reset }, { mins: 10_080, usedPercent: 70, resetsAt: reset, label: 'Opus' }])
  const s = setupStore(t)
  s.ctx.limitsAt = new Map()
  s.f.limits('claude', got!)
  assert.equal(state(s.ctx).providers.find((p) => p.id === 'claude')?.limits?.length, 2)
  assert.equal(state(s.ctx).providers.find((p) => p.id === 'claude')?.limitsAt, s.clock.now())
})

test('the probes read each CLI own model list, even when the usage answer is empty', async () => {
  const claude: ProviderModelView[] = []
  await probeClaude(makeBin(FAKE_CLAUDE, { FAKE_USAGE_MODE: 'unavailable' }), { timeoutMs: 2_000, onModels: (m) => claude.push(...m) })
  assert.deepEqual(claude, [
    { id: 'sonnet', name: 'Sonnet', description: 'Best for everyday tasks' },
    { id: 'opus', name: 'Opus', description: 'Most capable' },
  ]) // the CLI's "default" entry is left out
  const codex: ProviderModelView[] = []
  await probeCodex(makeBin(FAKE_CODEX), { timeoutMs: 2_000, onModels: (m) => codex.push(...m) })
  assert.deepEqual(codex, [{ id: 'gpt-x', name: 'GPT X', description: 'fast' }]) // hidden models stay hidden
})

test('codex tells its numbers without waiting for its model list and its account', async () => {
  const cli = `require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l)
    if (m.method === 'initialize' || m.method === 'account/rateLimits/read') console.log(JSON.stringify({ id: m.id, result: { rateLimits: { primary: { usedPercent: 9 } } } })) })`
  let kill = () => {}
  const told = new Promise<LimitWindow[]>((ok) => void probeCodex({ command: process.execPath, args: ['-e', cli, '--'] },
    { onWindows: ok, onModels: () => {}, onAccount: () => {}, onSpawn: (c) => (kill = () => void c.kill()) }))
  assert.equal((await told)[0]!.usedPercent, 9)
  kill()
})

test('codex probe reports ChatGPT subscription plan via onAccount', async () => {
  let seen: { login: string; account: string | null } | null = null
  const windows = await probeCodex(makeBin(FAKE_CODEX, { FAKE_CODEX_PLAN: 'promax' }), {
    timeoutMs: 2_000,
    onAccount: (l) => { seen = l },
  })
  assert.equal(windows?.length, 2)
  assert.deepEqual(seen, { login: 'ok', account: 'ChatGPT Pro 200' })
})

test('antigravity probe parses agy usage --json quota windows, plan tier, and models per GEMINI_HOME', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-probe-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const fakeAgy = path.join(dir, 'fake-agy.mjs')
  fs.writeFileSync(fakeAgy, `
    if (process.argv[2] === 'usage') {
      const tier = (process.env.GEMINI_HOME || '').includes('ultra') ? 'google_ai_ultra' : 'google_ai_pro'
      console.log(JSON.stringify({
        tier,
        windows: [{ mins: 300, usedPercent: 35, resetsAt: '2027-01-01T05:00:00.000Z', label: 'gemini-2.5-pro' }],
        models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      }))
      process.exit(0)
    }
    process.exit(1)
  `)
  const ultraHome = path.join(dir, 'ultra-home')
  fs.mkdirSync(path.join(ultraHome, 'antigravity-acp'), { recursive: true })
  fs.writeFileSync(path.join(ultraHome, 'antigravity-acp', 'acp_token.json'), JSON.stringify({ refresh_token: 'rt' }))
  let seenAccount: { login: string; account: string | null } | null = null
  const seenModels: ProviderModelView[] = []
  const windows = await probeAntigravity(makeBin(fakeAgy), {
    env: { ...process.env, GEMINI_HOME: ultraHome },
    timeoutMs: 2_000,
    onAccount: (l) => { seenAccount = l },
    onModels: (m) => seenModels.push(...m),
  })
  assert.deepEqual(windows, [{ mins: 300, usedPercent: 35, resetsAt: Date.parse('2027-01-01T05:00:00.000Z'), label: 'gemini-2.5-pro' }])
  assert.deepEqual(seenAccount, { login: 'ok', account: 'Google AI Ultra' })
  assert.deepEqual(seenModels, [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }])

  const parsed = parseAntigravityUsagePayload({
    plan: 'google_ai_pro',
    buckets: [{ modelId: 'gemini-2.5-flash', remainingFraction: 0.75, resetTime: '2027-01-02T00:00:00.000Z' }],
  })
  assert.equal(parsed.plan, 'Google AI Pro')
  assert.deepEqual(parsed.windows, [{ mins: 300, usedPercent: 25, resetsAt: Date.parse('2027-01-02T00:00:00.000Z'), label: 'gemini-2.5-flash' }])
})

test('antigravity ACP model probe uses agy acp --gemini-dir args and file-storage env', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const argLog = path.join(dir, 'args.json')
  const fakeAgy = path.join(dir, 'fake-agy-acp.mjs')
  fs.writeFileSync(fakeAgy, `
    import fs from 'node:fs'
    import readline from 'node:readline'
    if (process.argv[2] === 'usage') {
      console.log(JSON.stringify({ tier: 'google_ai_pro', windows: [] }))
      process.exit(0)
    }
    fs.writeFileSync(${JSON.stringify(argLog)}, JSON.stringify({
      argv: process.argv.slice(2),
      forceFile: process.env.AGY_ACP_FORCE_FILE_STORAGE,
      disableUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
    }))
    const rl = readline.createInterface({ input: process.stdin })
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }))
      } else if (msg.method === 'session/new') {
        console.log(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { models: { availableModels: [{ modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }] } },
        }))
      }
    })
  `)
  const gemHome = path.join(dir, 'gem-home')
  fs.mkdirSync(path.join(gemHome, 'antigravity-acp'), { recursive: true })
  fs.writeFileSync(path.join(gemHome, 'antigravity-acp', 'acp_token.json'), JSON.stringify({ refresh_token: 'rt' }))
  const seenModels: ProviderModelView[] = []
  await probeAntigravity(makeBin(fakeAgy), {
    env: { ...process.env, GEMINI_HOME: gemHome },
    timeoutMs: 3_000,
    onModels: (m) => seenModels.push(...m),
  })
  assert.deepEqual(seenModels, [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', efforts: [] }])
  const recorded = JSON.parse(fs.readFileSync(argLog, 'utf8')) as { argv: string[]; forceFile: string; disableUpdate: string }
  assert.deepEqual(recorded.argv, ['acp', '--gemini-dir', gemHome, '--app-data-dir', 'antigravity-acp'])
  assert.equal(recorded.forceFile, '1')
  assert.equal(recorded.disableUpdate, 'true')
})

test('parseAntigravityUsagePayload parses groups/buckets and createUsageProbe skips disabled accounts', async (t) => {
  const grouped = parseAntigravityUsagePayload({
    plan: 'google_ai_pro',
    groups: [{
      displayName: 'Gemini',
      buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.6, resetTime: '2027-01-07T00:00:00.000Z', displayName: 'Weekly' }],
    }],
  })
  assert.equal(grouped.plan, 'Google AI Pro')
  assert.deepEqual(grouped.windows, [{ mins: 10_080, usedPercent: 40, resetsAt: Date.parse('2027-01-07T00:00:00.000Z') }])

  // What `agy usage --json` really prints: the numbers sit under command.data, in snake_case.
  const real = parseAntigravityUsagePayload({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.6, reset_time: '2027-01-07T00:00:00Z' },
      { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.25, reset_time: '2027-01-01T05:00:00Z' }] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9, reset_time: '2027-01-07T00:00:00Z' },
      { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
  ] } } })
  assert.deepEqual(real.windows, [
    { mins: 10_080, usedPercent: 40, resetsAt: Date.parse('2027-01-07T00:00:00Z') },
    { mins: 300, usedPercent: 75, resetsAt: Date.parse('2027-01-01T05:00:00Z') },
    { mins: 10_080, usedPercent: 10, resetsAt: Date.parse('2027-01-07T00:00:00Z'), label: 'Claude + GPT' },
    { mins: 300, usedPercent: 0, resetsAt: null, label: 'Claude + GPT' },
  ])

  const s = setupStore(t)
  const logFile = path.join(s.dir, 'disabled.jsonl')
  const probe = createUsageProbe({
    bin: (p) => (p === 'claude' ? makeBin(FAKE_CLAUDE, { FAKE_USAGE_LOG: logFile }) : undefined),
    accounts: () => [{ provider: 'claude', accountId: null, env: {} }],
    isProviderBusy: () => false,
    isAccountEnabled: () => false,
    onLimits: (provider, windows) => s.f.limits(provider, windows),
  })
  t.after(() => probe.stop())
  await probe.probeAll()
  assert.equal(readLog(logFile).length, 0)
})

test('parseAntigravityUsageText parses Five Hour and Weekly Limit Remaining lines and probeAntigravity falls back to plain agy usage', async (t) => {
  const now = Date.UTC(2027, 0, 1, 12, 0, 0)
  const parsed = parseAntigravityUsageText([
    '\x1b[1mPlan: Google AI Ultra\x1b[0m',
    'Five Hour Limit Remaining: 73% (resets in 2h 15m)',
    'Weekly Limit Remaining: 95% (resets in 4d 12h)',
  ].join('\n'), now)
  assert.equal(parsed.plan, 'Google AI Ultra')
  assert.deepEqual(parsed.windows, [
    { mins: 300, usedPercent: 27, resetsAt: now + (2 * 60 + 15) * 60_000 },
    { mins: 10_080, usedPercent: 5, resetsAt: now + (4 * 24 + 12) * 3_600_000 },
  ])

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-text-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const fakeAgy = path.join(dir, 'fake-agy-text.mjs')
  fs.writeFileSync(fakeAgy, `
    if (process.argv.includes('--json')) process.exit(1)
    if (process.argv[2] === 'usage') {
      console.log('Tier: google_ai_pro')
      console.log('Five Hour Limit Remaining: 62% (resets in 1h 30m)')
      console.log('Weekly Limit Remaining: 84%')
      process.exit(0)
    }
    process.exit(1)
  `)
  const textHome = path.join(dir, 'text-home')
  fs.mkdirSync(path.join(textHome, 'antigravity-acp'), { recursive: true })
  fs.writeFileSync(path.join(textHome, 'antigravity-acp', 'acp_token.json'), JSON.stringify({ refresh_token: 'rt' }))
  let seenAccount: { login: string; account: string | null } | null = null
  const windows = await probeAntigravity(makeBin(fakeAgy), {
    env: { ...process.env, GEMINI_HOME: textHome },
    timeoutMs: 2_000,
    onAccount: (l) => { seenAccount = l },
  })
  assert.equal(windows?.length, 2)
  assert.equal(windows?.[0]?.mins, 300)
  assert.equal(windows?.[0]?.usedPercent, 38)
  assert.equal(windows?.[1]?.mins, 10_080)
  assert.equal(windows?.[1]?.usedPercent, 16)
  assert.deepEqual(seenAccount, { login: 'ok', account: 'Google AI Pro' })
})

test('probeAntigravity without acp_token.json spawns nothing and reports needs login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notoken-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const marker = path.join(dir, 'spawned.txt')
  const fakeAgy = path.join(dir, 'fake-agy-nospawn.mjs')
  fs.writeFileSync(fakeAgy, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'spawned'); process.exit(0)`)
  let seenAccount: { login: string; account: string | null } | null = null
  let spawned = false
  const windows = await probeAntigravity(makeBin(fakeAgy), {
    env: { ...process.env, GEMINI_HOME: path.join(dir, 'empty-profile') },
    timeoutMs: 2_000,
    onSpawn: () => { spawned = true },
    onAccount: (l) => { seenAccount = l },
    onModels: () => { spawned = true },
  })
  assert.equal(windows, null)
  assert.equal(spawned, false)
  assert.equal(fs.existsSync(marker), false, 'agy must not be spawned when acp_token.json is missing')
  assert.equal(seenAccount, null, 'a missing token file is not a sign-out (agy keeps credentials in the OS keychain)')
})

/** A fake agy: usage answers at once, acp (the model list) never does. Every start is a line of the log. */
function fakeAgy(dir: string, acp = 'setInterval(() => {}, 1000)') {
  const script = path.join(dir, 'agy.cjs'), log = path.join(dir, 'agy.log'), home = path.join(dir, 'agy-home')
  fs.mkdirSync(path.join(home, 'antigravity-acp'), { recursive: true })
  fs.writeFileSync(path.join(home, 'antigravity-acp', 'acp_token.json'), JSON.stringify({ refresh_token: 'rt' }))
  fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n')
    if (process.argv[2] === 'acp') { ${acp} }
    else console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.5 }] }] } } }))`)
  return { bin: makeBin(script), account: { provider: 'antigravity' as const, accountId: null, env: { GEMINI_HOME: home } },
    runs: (what: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l === what).length : 0) }
}
const until = async (ok: () => boolean, what: string) => {
  for (const end = Date.now() + 15_000; !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) assert.fail(`never: ${what}`)
}

test('Antigravity signed in by its own terminal has its usage read once a turn of it answered, never before', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-keychain-'))
  const a = fakeAgy(dir, 'process.exit(0)'), read: number[] = []
  fs.rmSync(path.join(dir, 'agy-home', 'antigravity-acp'), { recursive: true })
  const probe = createUsageProbe({ bin: () => a.bin, accounts: () => [a.account], isProviderBusy: () => false,
    onLimits: (_p, w) => void read.push(w[0]!.usedPercent), initialDelayMs: 3_600_000, settleMs: 5 })
  t.after(async () => { await probe.stop(); fs.rmSync(dir, { recursive: true, force: true }) })
  probe.start()
  assert.equal(await probe.probeAccount(a.account), null)
  assert.equal(a.runs('usage'), 0, 'no sign of a login: agy is not opened')
  probe.turn('antigravity', null, false, true)
  await until(() => read.length > 0, 'the usage after an answer')
  assert.deepEqual(read, [50])
})

test('Antigravity signed out by its own terminal: one empty read, then agy is left alone until it answers again', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-out-'))
  const a = fakeAgy(dir, 'process.exit(0)')
  fs.rmSync(path.join(dir, 'agy-home', 'antigravity-acp'), { recursive: true })
  const out = path.join(dir, 'agy.cjs')
  fs.writeFileSync(out, fs.readFileSync(out, 'utf8').replace('else console.log', 'else if (0) console.log'))
  let readAt = 1
  const probe = createUsageProbe({ bin: () => a.bin, accounts: () => [a.account], isProviderBusy: () => false, onLimits: () => {}, onModels: () => {},
    readAt: () => readAt, onLoginGone: () => void (readAt = 0) })
  t.after(async () => { await probe.stop(); fs.rmSync(dir, { recursive: true, force: true }) })
  assert.equal(await probe.probeAccount(a.account), null)
  const once = a.runs('usage')
  assert.ok(once > 0)
  assert.equal(a.runs('acp'), 0, 'no session opened, which would ask to sign in')
  assert.equal(await probe.probeAccount(a.account), null)
  assert.equal(a.runs('usage'), once)
})

test('Antigravity is read while it works, without its model list, and again at a pace until the turn ends', async (t) => {
  const s = setupStore(t), agy = fakeAgy(s.dir)
  let busy = true, visible = true, reads = 0
  const probe = createUsageProbe({
    bin: (p) => (p === 'antigravity' ? agy.bin : undefined), accounts: () => [agy.account],
    isProviderBusy: () => busy, isVisible: () => visible, onLimits: () => void reads++, onModels: () => {},
    initialDelayMs: 600_000, workingMs: 30, settleMs: 5, gapMs: 0,
  })
  t.after(() => probe.stop())
  assert.equal((await probe.probeAccount(agy.account))?.length, 1, 'a turn at work does not hide the numbers')
  probe.start()
  probe.turn('antigravity', null, true)
  await until(() => reads >= 3, 'read again during the turn')
  visible = false
  await until(() => !probe.isInFlight('antigravity', null), 'the read under way ends')
  await new Promise((r) => setTimeout(r, 120))
  const hidden = reads
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(reads, hidden, 'nothing runs with the window hidden')
  visible = true
  probe.onVisible()
  await until(() => reads > hidden, 'read when the window is back')
  assert.equal(agy.runs('acp'), 0, 'no second sign-in beside a turn')
})

test('the numbers are told before the slow model list, which a timed round asks only once an hour', async (t) => {
  const s = setupStore(t), agy = fakeAgy(s.dir)
  let reads = 0
  const probe = createUsageProbe({
    bin: (p) => (p === 'antigravity' ? agy.bin : undefined), accounts: () => [agy.account],
    isProviderBusy: () => false, onLimits: () => void reads++, onModels: () => {},
  })
  t.after(() => probe.stop())
  void probe.probeAccount(agy.account)
  await until(() => agy.runs('acp') === 1, 'the model list is asked')
  assert.equal(reads, 1, 'told already')
  assert.equal(probe.isInFlight('antigravity', null), true)
})

test('a timed read after each turn does not open the model list again: not within the hour, nor right after it failed', async (t) => {
  const answers = `require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l)
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'session/new' ? { sessionId: 's', models: { currentModelId: 'g', availableModels: [{ modelId: 'g', name: 'G' }] } } : {} })) })`
  for (const [acp, intervalMs, listed] of [[answers, 0, 1], ['process.exit(1)', undefined, 0]] as const) {
    const s = setupStore(t), agy = fakeAgy(s.dir, acp)
    let lists = 0
    const probe = createUsageProbe({ bin: (p) => (p === 'antigravity' ? agy.bin : undefined), accounts: () => [agy.account],
      isProviderBusy: () => false, onLimits: () => {}, onModels: () => void lists++, intervalMs, timeoutMs: 5_000 })
    t.after(() => probe.stop())
    await probe.probeAccount(agy.account, true)
    await probe.probeAccount(agy.account, true)
    assert.deepEqual([agy.runs('usage'), agy.runs('acp'), lists], [2, 1, listed])
    await probe.probeAccount(agy.account)
    assert.equal(agy.runs('acp'), 2, 'asked by a person: always')
  }
})

test('a turn that ends has its login read again soon, once for several ends, and never two of an AI at once', async (t) => {
  const s = setupStore(t), log = path.join(s.dir, 'ends.jsonl')
  const accounts = [{ provider: 'claude' as const, accountId: null }, { provider: 'claude' as const, accountId: 'work' }, { provider: 'codex' as const, accountId: null }]
  const read: string[] = []
  let told = 0
  const probe = createUsageProbe({
    bin: (p) => (p === 'claude' ? makeBin(FAKE_CLAUDE, { FAKE_USAGE_LOG: log, FAKE_USAGE_DELAY_MS: '100' }) : makeBin(FAKE_CODEX)),
    accounts: () => accounts, isProviderBusy: () => false, readAt: () => told,
    onLimits: (p, _w, a) => {
      assert.equal(probe.isInFlight(p, a), true)
      read.push(`${p}:${a}`)
    },
    initialDelayMs: 600_000, settleMs: 10, gapMs: 60_000,
  })
  t.after(() => probe.stop())
  probe.turn('claude', null, false)
  probe.start()
  for (let i = 0; i < 3; i++) probe.turn('claude', null, false), probe.turn('claude', 'work', false)
  told = Date.now()
  probe.turn('codex', null, false) // it told its own numbers with the last answer
  await until(() => read.length === 2, 'both logins read')
  probe.turn('claude', null, false) // read a moment ago: waits for the gap
  await probe.probeAll(true) // so does the timed round, but for codex
  assert.deepEqual(read, ['claude:null', 'claude:work', 'codex:null'])
  const at = readLog(log).filter((e) => e.event === 'spawn')
  assert.equal(at.length, 2)
})

test('the CLI open for a login is asked during its turn and after it, and never a second one beside the turn', async (t) => {
  const s = setupStore(t), log = path.join(s.dir, 'live.jsonl')
  const accounts = [{ provider: 'claude' as const, accountId: null }, { provider: 'codex' as const, accountId: null }]
  const five = { five_hour: { utilization: 12, resets_at: '2027-01-01T05:00:00.000Z' } }
  let busy = true, answers = true
  const read: string[] = []
  const make = () => createUsageProbe({
    bin: (p) => makeBin(p === 'claude' ? FAKE_CLAUDE : FAKE_CODEX, { FAKE_USAGE_LOG: log }), accounts: () => accounts, isProviderBusy: () => busy,
    live: (p) => async () => (!answers ? null : p === 'claude' ? { rate_limits_available: true, rate_limits: five } : { rateLimits: { primary: { usedPercent: 34 } } }),
    onLimits: (p, w) => void read.push(`${p}:${w[0]!.usedPercent}`), onModels: () => {},
    initialDelayMs: 600_000, workingMs: 20, settleMs: 5, gapMs: 60_000, liveGapMs: 0,
  })
  const probe = make()
  t.after(() => probe.stop())
  const spawns = () => readLog(log).filter((e) => e.event === 'spawn').length
  await probe.probeAll()
  assert.deepEqual(read.sort(), ['claude:12', 'codex:34'])
  probe.start()
  probe.turn('claude', null, true)
  await until(() => read.filter((x) => x === 'claude:12').length >= 3, 'read again during the turn')
  answers = false
  await until(() => !probe.isInFlight('claude', null), 'the read under way ends')
  await probe.refresh()
  assert.equal(spawns(), 0, 'no answer beside a turn: still no second process')
  await probe.stop() // its timers would read once more
  busy = false
  read.length = 0
  await make().refresh()
  assert.deepEqual([read.sort(), spawns()], [['claude:42', 'codex:28'], 2], 'nothing runs: a CLI is started')
})

test('of the CLIs open for a login, only the one at work is asked, and none while one opens', () => {
  const open = (name: string, state: 'opening' | 'idle' | 'busy' | 'closing', o: { account?: string; stale?: boolean; provider?: ProviderId; silent?: boolean } = {}) =>
    ({ provider: 'claude' as ProviderId, ...o, state, session: (o.silent ? {} : { usage: () => name }) as unknown as ProviderSession })
  const idle = open('idle', 'idle'), busy = open('busy', 'busy')
  const asked = (...all: ReturnType<typeof open>[]) => liveUsage(all, 'claude', null)?.() as unknown
  assert.equal(asked(idle, busy), 'busy')
  assert.equal(asked(idle), 'idle')
  assert.equal(asked(idle, open('new', 'opening')), undefined)
  assert.equal(asked(busy, open('new', 'opening')), undefined)
  assert.equal(asked(idle, open('old', 'busy', { stale: true })), undefined, 'still at work on the login of before')
  assert.equal(asked(idle, open('mute', 'busy', { silent: true })), undefined)
  assert.equal(asked(idle, open('work', 'opening', { account: 'work' }), open('codex', 'busy', { provider: 'codex' })), 'idle', 'another login holds nobody')
  assert.equal(asked(open('gone', 'closing')), undefined)
})

test('a Claude login is never read beside its own sign-in check, nor beside a turn that began meanwhile', async (t) => {
  const s = setupStore(t), log = path.join(s.dir, 'order.txt'), go = path.join(s.dir, 'go')
  const cli: Bin = { command: process.execPath, args: ['-e', `const fs = require('fs'), check = process.argv.includes('auth'), say = (x) => fs.appendFileSync(${JSON.stringify(log)}, x + ' ')
    say(check ? 'check' : 'read')
    if (check) { const i = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) { clearInterval(i); say('checked') } }, 5) }`, '--'] }
  let busy = false
  const probe = createUsageProbe({ bin: () => cli, accounts: () => [], isProviderBusy: () => busy, onLimits: () => {} })
  t.after(() => probe.stop())
  const order = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim() : '')
  for (const [turn, want] of [[false, 'check checked read'], [true, 'check checked']] as const) {
    fs.rmSync(log, { force: true })
    fs.rmSync(go, { force: true })
    busy = false
    const checked = loginOf('claude', cli)
    await until(() => order() === 'check', 'the check runs')
    const read = probe.probeAccount({ provider: 'claude', accountId: null })
    await new Promise((ok) => setTimeout(ok, 500)) // long enough for a read that does not wait to begin
    busy = turn
    fs.writeFileSync(go, '')
    await Promise.all([checked, read])
    assert.equal(order(), want)
  }
})

test('the CLI open for a Claude login waits for the sign-in check under way, and is looked for again after it', async (t) => {
  const s = setupStore(t), go = path.join(s.dir, 'go')
  const cli: Bin = { command: process.execPath, args: ['-e', `const fs = require('fs'); const i = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) clearInterval(i) }, 5)`, '--'] }
  const asked: string[] = []
  let at = 'idle'
  const probe = createUsageProbe({ bin: () => cli, accounts: () => [], isProviderBusy: () => true, onLimits: () => {},
    live: () => { const name = at; return async () => void asked.push(name) } })
  t.after(() => probe.stop())
  const checked = loginOf('claude', cli)
  const read = probe.probeAccount({ provider: 'claude', accountId: null })
  await new Promise((ok) => setTimeout(ok, 100))
  assert.deepEqual(asked, [])
  at = 'busy'
  fs.writeFileSync(go, '')
  await Promise.all([checked, read])
  assert.deepEqual(asked, ['busy'])
})

test('a login that does not answer holds the next one of that AI only a moment', async (t) => {
  setupStore(t)
  const read: (string | null)[] = []
  const probe = createUsageProbe({
    bin: () => ({ command: process.execPath, args: ['-e', `process.env.CLAUDE_CONFIG_DIR === 'slow' ? setInterval(() => {}, 1000) : import(${JSON.stringify(pathToFileURL(FAKE_CLAUDE).href)})`, '--'] }),
    accounts: () => [{ provider: 'claude', accountId: null, env: { CLAUDE_CONFIG_DIR: 'slow' } }, { provider: 'claude', accountId: 'work' }],
    isProviderBusy: () => false, onLimits: (_p, _w, a) => void read.push(a), laneMs: 20, timeoutMs: 600_000,
  })
  t.after(() => probe.stop())
  void probe.refresh()
  await until(() => read.length === 1, 'the second login is read')
  assert.deepEqual([read, probe.isInFlight('claude', null)], [['work'], true])
})

test('OpenCode has numbers only with a Go key, each account with its own', async (t) => {
  const s = setupStore(t), go = path.join(s.dir, 'go'), other = path.join(s.dir, 'other')
  for (const [dir, auth] of [[go, { 'opencode-go': { type: 'api', key: 'k1' } }], [other, { openai: { type: 'api', key: 'k2' } }]] as const) {
    fs.mkdirSync(path.join(dir, 'opencode'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'opencode', 'auth.json'), JSON.stringify(auth))
  }
  const asked: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, o: { headers: { authorization: string } }) => {
    asked.push(`${url} ${o.headers.authorization}`)
    return Response.json({ usage: { rolling: { status: 'ok', percent: 12.4, resetsAt: '2027-01-01T05:00:00.000Z' }, weekly: { percent: 30 }, monthly: { percent: 140, resetsAt: '2027-02-01T00:00:00.000Z' } } })
  })
  assert.equal(await probeOpencodeGo({ env: { XDG_DATA_HOME: other } }), null)
  assert.equal(await probeOpencodeGo({ env: { XDG_DATA_HOME: path.join(s.dir, 'absent') } }), null)
  assert.deepEqual(asked, [])
  assert.deepEqual(await probeOpencodeGo({ env: { XDG_DATA_HOME: go } }), [
    { mins: 300, usedPercent: 12, resetsAt: Date.parse('2027-01-01T05:00:00.000Z') },
    { mins: 10_080, usedPercent: 30, resetsAt: null },
    { mins: 43_200, usedPercent: 100, resetsAt: Date.parse('2027-02-01T00:00:00.000Z') },
  ])
  assert.deepEqual(asked, ['https://opencode.ai/zen/go/v1/usage Bearer k1'])
})

test('a login with an API key, or signed out, does not show the numbers of a plan read before', (t) => {
  const s = setupStore(t)
  s.f.limits('claude', [{ mins: 300, usedPercent: 48, resetsAt: s.clock.now() + 60_000 }])
  const shown = (login: 'ok' | 'no', account: string | null) => {
    s.ctx.detected = () => ({ claude: { id: 'claude', found: true, path: null, install: 'unknown', version: '1.0.0', tested: true, login, account } }) as never
    return state(s.ctx).providers.find((p) => p.id === 'claude')!.limits!.length
  }
  assert.deepEqual([shown('ok', 'Max'), shown('ok', 'API'), shown('no', null)], [1, 0, 0])
})
