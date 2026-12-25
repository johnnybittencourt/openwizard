import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { fixedClock } from './clock.js'
import { decodeEvent, openDb, readEvents, type Db } from './db.js'
import { ACCOUNT_ENV, DEFAULT_SETTINGS, type Bin, type Caps, type LimitWindow, type ProviderId, type ProviderModelView } from './model.js'
import { CODEX_INIT_PARAMS } from './providers/codex.js'
import { facts, state, type StoreCtx } from './store.js'
import { createUsageProbe, parseAntigravityUsagePayload, parseAntigravityUsageText, parseClaudeUsagePayload, probeAntigravity, probeClaude, probeCodex } from './usageProbe.js'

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

test('facts.limits merges a single in-turn window without erasing the weekly window', (t) => {
  const s = setupStore(t)
  const reset5h = Date.UTC(2027, 0, 1, 5, 0)
  const reset7d = Date.UTC(2027, 0, 7, 0, 0)
  s.f.limits('claude', [
    { mins: 300, usedPercent: 42, resetsAt: reset5h },
    { mins: 10_080, usedPercent: 66, resetsAt: reset7d },
  ])
  s.f.limits('claude', [{ mins: 300, usedPercent: 48, resetsAt: reset5h }])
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
  assert.deepEqual(grouped.windows, [{ mins: 10_080, usedPercent: 40, resetsAt: Date.parse('2027-01-07T00:00:00.000Z'), label: 'Weekly' }])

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
