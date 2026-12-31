// The codex adapter against the fake CLI replaying real app-server recordings (and synthetic scripts for the paths
// a real session does not reach on demand: an accepted command, a cancel, an unknown server request).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../../shared/brand.js'
import { isRisky } from '../../shared/chat/risky.js'
import type { Failure, Level, OpenOpts, ProviderEvent, ProviderSession, TurnInput } from '../model.js'
import { readInlog, recordingPath, tempDir } from '../testkit.js'
import { codex, codexElicitationTool, codexMcpConfig, codexRateLimitWindows, codexThreadParams, codexTurnParams, shellScript } from './codex.js'

const FAKE = fileURLToPath(new URL('./fake-cli.js', import.meta.url))
const knob = (k: string) => `${BRAND.envPrefix}_FAKE_${k}`

function setup(rec: string, o: Partial<OpenOpts> = {}) {
  const dir = tempDir('codex-test-')
  const inlogFile = path.join(dir, 'inlog.jsonl')
  const events: ProviderEvent[] = []
  let wake = () => {}
  const opts: OpenOpts = { sessionRowId: 's1', started: false, cwd: dir, level: 'ask', systemPrompt: '', env: process.env, secrets: new Set(),
    bin: { command: process.execPath, args: [FAKE], env: { [knob('RECORDING')]: recordingPath(rec), [knob('INLOG')]: inlogFile } }, ...o }
  return {
    opts,
    events,
    open: () => codex.open(opts, (e) => (events.push(e), wake())),
    until: (pred: (e: ProviderEvent) => boolean) =>
      new Promise<ProviderEvent>((ok) => (wake = () => { const e = events.find(pred); if (e) ok(e) })()),
    /** Event kinds in order, runs of signals collapsed. */
    kinds: () => events.map((e) => e.t).filter((t, i, a) => t !== 'signal' || a[i - 1] !== 'signal'),
    inlog: () => readInlog(inlogFile),
    async done(s?: ProviderSession) {
      await s?.close()
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}
const turn = (level: Level = 'ask', text = 'ok'): TurnInput => ({ turnId: randomUUID(), deliveryIds: ['d1'], text, level, effort: 'low' })
const ended = (e: ProviderEvent) => e.t === 'end'

test('thread and turn params follow the level, and the turn row wins on every turn', () => {
  assert.deepEqual(codex.caps.respawnOn, [], 'the level rides on every turn/start: no respawn')
  const { developerInstructions, ...rest } = codexThreadParams({ cwd: '/w', model: 'm', level: 'ask', systemPrompt: '' })
  assert.deepEqual(rest, { cwd: '/w', model: 'm', approvalPolicy: 'untrusted', sandbox: 'workspace-write', ephemeral: false })
  assert.match(developerInstructions!, /^You have a working shell/)
  assert.match(codexThreadParams({ cwd: '/w', level: 'ask', systemPrompt: 'Seja breve.' }).developerInstructions!, /^Seja breve\.\n\nYou have a working shell/)
  const t = turn('ask')
  const ask = codexTurnParams('th', t)
  assert.equal(ask.clientUserMessageId, t.turnId)
  assert.deepEqual(ask.input, [{ type: 'text', text: 'ok', text_elements: [] }])
  assert.deepEqual([ask.approvalPolicy, ask.sandboxPolicy?.type], ['untrusted', 'workspaceWrite'])
  const edits = codexTurnParams('th', turn('edits'))
  assert.deepEqual([edits.approvalPolicy, edits.sandboxPolicy?.type], ['on-request', 'workspaceWrite'])
  const full = codexTurnParams('th', turn('full'))
  assert.deepEqual([full.approvalPolicy, full.sandboxPolicy], ['never', { type: 'dangerFullAccess' }])
})

test('usage limit: non-tool items are signals and the turn ends failed{limit} with the reset time', async () => {
  const c = setup('codex-limit')
  const s = await c.open()
  try {
    await s.send(turn())
    const end = (await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>
    assert.deepEqual(c.kinds(), ['session', 'signal', 'ack', 'signal', 'limitInfo', 'signal', 'end'])
    assert.equal(end.outcome, 'failed')
    assert.equal(end.failure?.class, 'limit')
    assert.equal(end.failure?.code, 'usageLimitExceeded')
    assert.equal(end.failure?.resetsAt, new Date(2026, 9, 31, 1, 0).getTime()) // "try again at Oct 31st, 2026 1:00 AM" (local; the sanitizer's fixed date)
    const sent = c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
    assert.deepEqual(sent.map((m) => m.method), ['initialize', 'initialized', 'model/list', 'thread/start', 'turn/start'])
    assert.equal(sent[4].params.approvalPolicy, 'untrusted')
    if (process.platform === 'win32') assert.equal(sent[3].params.cwd, fs.realpathSync.native(c.opts.cwd), 'never a short name (RUNNER~1)')
  } finally {
    await c.done(s)
  }
})

test('the separate allowance of one model never stands for the plan, nor its reset time; over 100% is full', async () => {
  assert.equal(codexRateLimitWindows({ primary: { usedPercent: 104, windowDurationMins: 300, resetsAt: null } })[0]?.usedPercent, 100)
  const dir = tempDir('codex-limits-')
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const limits = (limitName: string | null, usedPercent: number, resetsAt: number) => ev('out', { method: 'account/rateLimits/updated',
    params: { rateLimits: { limitId: limitName ? 'codex_other' : 'codex', limitName, primary: { usedPercent, windowDurationMins: 300, resetsAt }, secondary: null } } })
  const error = { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' }
  const file = path.join(dir, 'script.jsonl')
  fs.writeFileSync(file, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    limits(null, 104, 2_000_000_000), limits('Small Model', 100, 2_100_000_000), limits('Small Model', 3, 2_100_000_000),
    ev('out', { method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'failed', error } } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  const c = setup(file)
  const s = await c.open()
  try {
    await s.send(turn())
    const end = (await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>
    assert.deepEqual(c.events.flatMap((e) => (e.t === 'limitInfo' ? (e.windows ?? []).map((w) => w.usedPercent) : [])), [100])
    assert.equal(end.failure?.resetsAt, 2_000_000_000_000)
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a safety block (codexErrorInfo "other") ends failed{refused}, never a provider error', async () => {
  const dir = tempDir('codex-safety-')
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  // codex 0.166, live: counting to 300 in words tripped the server's output filter
  const error = { message: '{"type":"error","error":{"message":"regurg plugin blocked the output stream.","type":"invalid_request_error","param":null,"code":"safety_violation"},"status":400}', codexErrorInfo: 'other' }
  const file = path.join(dir, 'script.jsonl')
  fs.writeFileSync(file, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    ev('out', { method: 'error', params: { error, willRetry: false, threadId: 'th1', turnId: 'tu1' } }),
    ev('out', { method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'failed', error } } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  const c = setup(file)
  const s = await c.open()
  try {
    await s.send(turn())
    const end = (await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>
    assert.deepEqual([end.outcome, end.failure?.class, end.failure?.code], ['failed', 'refused', 'other'])
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('resume reopens the same thread in a new process', async () => {
  const id = '01a18a1c-b8fa-7ee0-85bc-f4ced192bc3b' // the recorded thread
  const c = setup('codex-resume', { started: true, nativeId: id })
  const s = await c.open()
  const resumed = c.inlog().flatMap((e) => (e.kind === 'in' ? [JSON.parse(e.line)] : [])).find((m) => m.method === 'thread/resume')
  const full = process.platform === 'win32' ? fs.realpathSync.native(c.opts.cwd) : c.opts.cwd
  await c.done(s)
  assert.deepEqual(c.events[0], { t: 'session', id })
  assert.equal(resumed.params.cwd ?? c.opts.cwd, full, 'a thread opened under a short name moves to the full one')
})

test('resuming an unknown thread rejects with session_lost', async () => {
  const c = setup('codex-resume-missing', { started: true, nativeId: randomUUID() })
  await assert.rejects(c.open(), (f: Failure) => f.class === 'session_lost' && f.code === '-32600')
  await c.done()
})

test('no login: reconnects are retrying{auth} and the end is failed{auth}', async () => {
  const c = setup('codex-no-login')
  const s = await c.open()
  try {
    await s.send(turn())
    const end = (await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>
    const retries = c.events.filter((e): e is Extract<ProviderEvent, { t: 'retrying' }> => e.t === 'retrying')
    assert.ok(retries.length >= 2)
    assert.deepEqual(retries.map((r) => r.attempt), retries.map((_, i) => i + 1))
    assert.ok(retries.every((r) => r.failure.class === 'auth'))
    assert.deepEqual([end.outcome, end.failure?.class], ['failed', 'auth'])
  } finally {
    await c.done(s)
  }
})

// A hand-written app-server script (same JSONL format as a recording) for an accepted command and an unknown request.
function script(dir: string): string {
  const ev = (dir: 'in' | 'out', m: object) => ({ dir, dt: 0, line: JSON.stringify(m) })
  const note = (method: string, params: object) => ev('out', { method, params })
  const item = (type: string, extra: object) => ({ item: { type, id: 'c1', ...extra }, threadId: 'th1', turnId: 'tu1' })
  const usage = { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 2 }
  const lines = [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    note('item/started', item('userMessage', {})),
    note('item/agentMessage/delta', { delta: 'Vou rodar.' }),
    ev('out', { id: 0, method: 'item/commandExecution/requestApproval', params: { command: 'echo oi', threadId: 'th1', turnId: 'tu1', itemId: 'c1' } }),
    ev('in', { id: 0, result: {} }),
    note('serverRequest/resolved', { threadId: 'th1', requestId: 0 }), // follows our own answer: nothing new
    ev('out', { id: 11, method: 'item/commandExecution/requestApproval', params: { command: 'echo b', threadId: 'th2', turnId: 'tu2', itemId: 'c9' } }),
    note('serverRequest/resolved', { threadId: 'th2', requestId: 11 }), // withdrawn, by a helper of its own
    ev('out', { id: 9, method: 'item/tool/call', params: {} }), // unknown to us: answered -32601
    ev('in', { id: 9, error: {} }),
    note('item/started', item('commandExecution', { command: 'echo oi', status: 'inProgress' })),
    note('item/completed', item('commandExecution', { command: 'echo oi', status: 'completed' })),
    note('item/started', { ...item('commandExecution', {}), item: { type: 'commandExecution', id: 'c2', command: 'npm run dev', status: 'inProgress' } }), // outlives the turn
    note('turn/plan/updated', { threadId: 'th1', turnId: 'tu1', explanation: null, plan: [{ step: 'a', status: 'completed' }, { step: 'b', status: 'inProgress' }, { step: 'c', status: 'pending' }] }),
    note('thread/tokenUsage/updated', { threadId: 'th1', turnId: 'tu1', tokenUsage: { last: usage, total: usage, modelContextWindow: 1000 } }),
    ev('in', { id: 5, method: 'turn/steer' }), ev('out', { id: 5, result: { turnId: 'tu1' } }),
    ev('in', { id: 6, method: 'turn/interrupt' }), ev('out', { id: 6, result: {} }),
    note('turn/completed', { threadId: 'th1', turn: { id: 'tu1', status: 'interrupted', error: null } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ]
  const file = path.join(dir, 'script.jsonl')
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return file
}

test('tools, approval answer, usage, steer and interrupt (scripted)', async () => {
  const dir = tempDir('codex-script-')
  const c = setup(script(dir))
  const s = await c.open()
  try {
    const t = turn()
    await s.send(t)
    const req = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([req.kind, req.summary], ['approval', 'echo oi'])
    await s.answer(req.id, { allow: true })
    await c.until((e) => e.t === 'usage')
    await s.steer!({ ...t, deliveryIds: ['d2'], text: 'Diga também: B' })
    await s.interrupt()
    const end = (await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>
    assert.equal(end.outcome, 'interrupted')
    assert.deepEqual(c.kinds(), ['session', 'ack', 'signal', 'text', 'request', 'signal', 'request', 'requestGone', 'tool', 'tool', 'tool', 'todos', 'usage', 'interruptAck', 'end'])
    assert.deepEqual(c.events.find((e) => e.t === 'requestGone'), { t: 'requestGone', id: '11' })
    assert.deepEqual(c.events.find((e) => e.t === 'todos'), { t: 'todos', items: [{ text: 'a', state: 'done' }, { text: 'b', state: 'active' }, { text: 'c', state: 'pending' }] })
    assert.equal(s.busy!(), true)
    assert.deepEqual(c.events.filter((e) => e.t === 'tool').map((e) => [(e as any).phase, (e as any).kind, (e as any).ok]),
      [['start', 'command', undefined], ['end', 'command', true], ['start', 'command', undefined]])
    assert.deepEqual((c.events.find((e) => e.t === 'usage') as any).usage,
      { input: 15, cacheRead: 5, cacheWrite: 0, output: 10, reasoning: 2, contextTokens: 20, contextWindow: 1000 })
    const sent = c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
    assert.deepEqual(sent.find((m) => m.id === 0 && !m.method).result, { decision: 'accept' })
    assert.equal(sent.find((m) => m.id === 9 && !m.method).error.code, -32601)
    const steer = sent.find((m) => m.method === 'turn/steer').params
    assert.deepEqual([steer.expectedTurnId, steer.clientUserMessageId], ['tu1', 'd2'])
    assert.deepEqual(sent.find((m) => m.method === 'turn/interrupt').params, { threadId: 'th1', turnId: 'tu1' })
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// Same traffic as a real gpt-6-luna turn that started a helper of its own (codex 0.179.0, 2026-12-23).
test('a helper of codex\'s own is one row: it never writes in the answer, never ends the turn, and stops with it', async () => {
  const dir = tempDir('codex-helper-')
  const ev = (dir: 'in' | 'out', m: object) => ({ dir, dt: 0, line: JSON.stringify(m) })
  const note = (method: string, params: object) => ev('out', { method, params })
  const on = (th: string, item: object) => ({ item, threadId: th, turnId: th === 'th1' ? 'tu1' : 'tu2' })
  const helper = (kind: string, th = 'th2') => on('th1', { type: 'subAgentActivity', id: `${kind}-${th}`, kind, agentThreadId: th, agentPath: `/root/menu_count_${th}` })
  const text = (th: string, t: string) => note('item/agentMessage/delta', { threadId: th, delta: t })
  const last = { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 2 }
  const lines = [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'helper', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    note('item/started', helper('started')), note('item/completed', helper('started')),
    note('turn/started', { threadId: 'th2', turn: { id: 'tu2' } }),
    note('item/started', on('th2', { type: 'commandExecution', id: 'c1', command: 'cat menu.js', status: 'inProgress' })),
    note('item/completed', on('th2', { type: 'commandExecution', id: 'c1', command: 'cat menu.js', status: 'completed' })),
    text('th2', 'SIX'), note('item/completed', on('th2', { type: 'agentMessage', id: 'm2', text: 'SIX' })),
    note('thread/tokenUsage/updated', { threadId: 'th2', turnId: 'tu2', tokenUsage: { last, total: last, modelContextWindow: 1000 } }),
    note('turn/completed', { threadId: 'th2', turn: { id: 'tu2', status: 'completed', error: null } }),
    note('item/started', helper('completed')), note('item/completed', helper('completed')),
    note('item/started', on('th1', { type: 'collabAgentToolCall', id: 'w1', tool: 'wait', status: 'inProgress', receiverThreadIds: [] })),
    text('th1', 'Six drinks.'),
    note('item/started', helper('started', 'th3')), note('turn/started', { threadId: 'th3', turn: { id: 'tu3' } }),
    ev('in', { id: 5, method: 'turn/interrupt' }), ev('out', { id: 5, result: {} }),
    ev('in', { id: 6, method: 'turn/interrupt' }), ev('out', { id: 6, result: {} }),
    note('turn/completed', { threadId: 'th1', turn: { id: 'tu1', status: 'interrupted', error: null } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ]
  const file = path.join(dir, 'helper.jsonl')
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  const c = setup(file)
  const s = await c.open()
  try {
    await s.send(turn())
    await c.until((e) => ended(e) || (e.t === 'tool' && e.id === 'started-th3'))
    // The helper's turn/started is the next line, and can come in a later chunk of the pipe.
    for (let i = 0; i < 1000 && !s.busy!(); i++) await new Promise((ok) => setTimeout(ok, 5))
    assert.equal(s.busy!(), true)
    await s.interrupt()
    assert.equal(((await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>).outcome, 'interrupted')
    assert.equal(said(c), 'Six drinks.')
    assert.deepEqual(c.events.filter((e) => e.t === 'tool').map((e: any) => [e.phase, e.id, e.kind, e.input?.description ?? e.output ?? null]), [
      ['start', 'started-th2', 'subagent', 'menu count th2'], ['start', 'c1', 'command', null], ['end', 'c1', 'command', null],
      ['end', 'started-th2', 'subagent', 'SIX'], ['start', 'started-th3', 'subagent', 'menu count th3']])
    assert.deepEqual(c.events.filter((e) => e.t === 'usage').map((e: any) => e.usage), [{ input: 15, cacheRead: 5, cacheWrite: 0, output: 10, reasoning: 2 }])
    assert.deepEqual(c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line)).filter((m) => m.method === 'turn/interrupt').map((m) => m.params),
      [{ threadId: 'th1', turnId: 'tu1' }, { threadId: 'th3', turnId: 'tu3' }])
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

const said = (c: ReturnType<typeof setup>) => c.events.map((e) => (e.t === 'text' ? e.delta : '')).join('')

// Real turns (gpt-5.6-luna, effort low, codex 0.166.0).
test('turn: text deltas, usage and completed; compact ends on its contextCompaction item', async () => {
  const c = setup('codex-turn')
  const s = await c.open()
  try {
    await s.send(turn('ask', 'Responda só: ok'))
    const end = (await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>
    assert.equal(end.outcome, 'completed')
    assert.equal(said(c), 'ok')
    assert.deepEqual((c.events.find((e) => e.t === 'usage') as Extract<ProviderEvent, { t: 'usage' }>).usage,
      { input: 9141, cacheRead: 6912, cacheWrite: 0, output: 5, reasoning: 0, contextTokens: 16053, contextWindow: 258400 })
    // The rate-limit windows are not full: no rejected limit notice from an ordinary turn.
    assert.ok(c.events.every((e) => e.t !== 'limitInfo' || e.status === 'ok'))
    await s.compact!(turn('ask', ''))
    assert.equal(((await c.until((e) => e.t === 'end' && e !== end)) as Extract<ProviderEvent, { t: 'end' }>).outcome, 'completed')
    // The compaction's report has only the new size: its cost is unknown, never zero.
    assert.deepEqual((c.events.filter((e) => e.t === 'usage').at(-1) as Extract<ProviderEvent, { t: 'usage' }>).usage, { contextTokens: 18842, contextWindow: 258400 })
  } finally {
    await c.done(s)
  }
})
test('steer: the message joins the running turn; its answer starts after a blank line', async () => {
  const c = setup('codex-steer')
  const s = await c.open()
  try {
    const t = turn('ask', 'Conte de 1 a 50, um por linha.')
    await s.send(t)
    await c.until((e) => e.t === 'text')
    await s.steer!({ ...t, deliveryIds: ['d2'], text: 'Pare e diga só: B' })
    assert.equal(((await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>).outcome, 'completed')
    // The steer comes back as a second agentMessage item in the same turn: never glued to the first ("50B").
    assert.match(said(c), /\n49\n50\n\nB$/)
    assert.equal(c.events.filter(ended).length, 1, 'one turn, one end')
    const steer = c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line)).find((m) => m.method === 'turn/steer')
    assert.equal(steer.params.clientUserMessageId, 'd2')
  } finally {
    await c.done(s)
  }
})
test('interrupt: ack first, then the end interrupted', async () => {
  const c = setup('codex-interrupt')
  const s = await c.open()
  try {
    await s.send(turn('ask', 'Conte de 1 a 300, um por linha.'))
    await c.until((e) => e.t === 'text')
    await s.interrupt()
    assert.equal(((await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>).outcome, 'interrupted')
    assert.ok(c.events.findIndex((e) => e.t === 'interruptAck') < c.events.findIndex(ended))
  } finally {
    await c.done(s)
  }
})
test('approval: a refused file change is declined and never runs', async () => {
  const c = setup('codex-approval')
  const s = await c.open()
  try {
    await s.send(turn('ask', 'Crie o arquivo a.txt com o texto oi.'))
    const req = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([req.kind, (req.detail as any).tool, req.toolId === (c.events.find((e) => e.t === 'tool') as any)?.id], ['approval', 'fileChange', true])
    assert.match(req.summary, /a.txt$/)
    await s.answer(req.id, { allow: false })
    assert.equal(((await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>).outcome, 'completed')
    const sent = c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
    assert.deepEqual(sent.find((m) => m.id === 0 && !m.method).result, { decision: 'decline' })
    const done = c.events.find((e) => e.t === 'tool' && e.phase === 'end') as Extract<ProviderEvent, { t: 'tool' }>
    assert.deepEqual([done.kind, done.ok, done.denied], ['file_change', false, true])
    // Text, the declined edit, then the model's reply: a tool row splits the two messages, so no blank line is added.
    assert.ok(!said(c).includes('\n\n'))
  } finally {
    await c.done(s)
  }
})

const WRAPPED = String.raw`"C:\\windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'a && b | c > f'`
test('the script inside the codex shell wrapper is what shows; anything else is kept as is', () => {
  assert.equal(shellScript(WRAPPED), 'a && b | c > f')
  assert.equal(shellScript(`/bin/bash -lc 'ls -la'`), 'ls -la')
  assert.equal(shellScript(`pwsh -NoProfile -Command 'echo oi'`), 'echo oi')
  assert.equal(shellScript(`/usr/bin/zsh -c 'ls'`), 'ls')
  // Quoted the POSIX way when the script has quotes of its own (codex 0.179 on Windows), through Git's bash too.
  assert.equal(shellScript(String.raw`bash -lc 'echo '\''x'\'''`), `echo 'x'`)
  assert.equal(shellScript(String.raw`"C:\\windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Add-Content -Path README.md -Value 'Os preços \"são\" em centavos.'"`),
    `Add-Content -Path README.md -Value 'Os preços "são" em centavos.'`)
  assert.equal(shellScript(String.raw`"C:\\Program Files\\Git\\usr\\bin\\bash.exe" -lc '$p = '"'src/a.js'; "'npm test'`), `$p = 'src/a.js'; npm test`)
  // A binary merely named like a shell is not codex's wrapper: the executable stays on the card and in isRisky's view.
  for (const raw of ['echo oi', `ssh -c 'aes' host`, `bash -lc 'npm test' extra`, `bash -lc "npm test`, String.raw`"C:\\tmp\\powershell.exe" -Command 'x'`,
    String.raw`"C:\Users\x\Downloads\powershell.exe" -Command 'echo ok'`, String.raw`C:\tmp\evilpwsh.exe -Command 'dir'`,
    `/tmp/evil/sh -c 'ls -la'`]) assert.equal(shellScript(raw), raw)
})
test('approvals show exactly what runs (the command and folder, the item\'s changes); a cancel is codex\'s cancel, never a refusal', async () => {
  const dir = tempDir('codex-cancel-')
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const note = (method: string, params: object) => ev('out', { method, params })
  const changes = [{ path: 'a.txt', kind: { type: 'add' }, diff: '+oi' }]
  const file = path.join(dir, 'script.jsonl')
  fs.writeFileSync(file, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    note('item/started', { item: { type: 'fileChange', id: 'f1', changes, status: 'inProgress' }, threadId: 'th1', turnId: 'tu1' }),
    ev('out', { id: 0, method: 'item/fileChange/requestApproval', params: { itemId: 'f1', reason: 'quero escrever', threadId: 'th1', turnId: 'tu1' } }),
    ev('in', { id: 0, result: {} }),
    ev('out', { id: 9, method: 'item/fileChange/requestApproval', params: { itemId: 'f1', reason: 'de novo', threadId: 'th1', turnId: 'tu1' } }),
    ev('in', { id: 5, method: 'turn/steer' }), ev('in', { id: 9, result: {} }), ev('out', { id: 5, result: { turnId: 'tu1' } }),
    // codex 0.166 on Windows: the script inside its PowerShell wrapper, the path's backslashes doubled
    ev('out', { id: 7, method: 'item/commandExecution/requestApproval', params: { command: WRAPPED, cwd: '/w', reason: 'testar', itemId: 'c1', threadId: 'th1', turnId: 'tu1' } }),
    ev('in', { id: 7, result: {} }),
    note('item/completed', { item: { type: 'commandExecution', id: 'c1', command: WRAPPED, status: 'declined' }, threadId: 'th1', turnId: 'tu1' }),
    note('turn/completed', { threadId: 'th1', turn: { id: 'tu1', status: 'interrupted', error: null } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  const c = setup(file)
  const s = await c.open()
  try {
    await s.send(turn())
    const edit = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([edit.summary, (edit.detail as any).tool, (edit.detail as any).input], ['a.txt', 'fileChange', { changes }])
    await s.answer(edit.id, { allow: true })
    const again = (await c.until((e) => e.t === 'request' && e.id !== edit.id)) as Extract<ProviderEvent, { t: 'request' }>
    await s.answer(again.id, { allow: false, note: 'Use b.txt' })
    const cmd = (await c.until((e) => e.t === 'request' && e.id !== edit.id && e.id !== again.id)) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([cmd.summary, (cmd.detail as any).tool, (cmd.detail as any).input], ['a && b | c > f', 'commandExecution', { command: 'a && b | c > f', cwd: '/w' }])
    assert.equal(isRisky({ summary: cmd.summary, detail: cmd.detail as { input?: unknown } }, '/w'), false, 'the wrapper shell path is not a path outside the folder')
    await s.answer(cmd.id, { allow: false, cancelled: true })
    await c.until(ended)
    const sent = c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
    // A refusal's answer has no room for the reason: it goes just before, so the model's next step reads both.
    const steer = sent.findIndex((m) => m.method === 'turn/steer')
    assert.match(sent[steer].params.input[0].text, /the user said:\nUse b\.txt$/)
    assert.deepEqual([sent[steer + 1].id, sent[steer + 1].result], [9, { decision: 'decline' }])
    assert.deepEqual([sent.find((m) => m.id === 0 && !m.method).result, sent.find((m) => m.id === 7 && !m.method).result], [{ decision: 'accept' }, { decision: 'cancel' }])
    const end = c.events.find((e) => e.t === 'tool' && e.phase === 'end') as Extract<ProviderEvent, { t: 'tool' }>
    assert.deepEqual([end.id, end.ok, end.denied, end.summary], ['c1', false, undefined, 'a && b | c > f']) // declined by the cancel: nobody refused it
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a cancelled question interrupts the turn before its empty answer (requestUserInput has no cancel); an answer is unchanged', async () => {
  const dir = tempDir('codex-qcancel-')
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const questions = [{ id: 'color', header: 'Cor', question: 'Qual cor?', isOther: false, isSecret: false, options: [{ label: 'Azul', description: '' }] }]
  const ask = (id: number, itemId: string) => ev('out', { id, method: 'item/tool/requestUserInput',
    params: { threadId: 'th1', turnId: 'tu1', itemId, isBlocking: true, autoResolutionMs: null, questions } })
  const file = path.join(dir, 'script.jsonl')
  fs.writeFileSync(file, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    ask(0, 'q0'), ev('in', { id: 0, result: {} }),
    ask(7, 'q1'), ev('in', { id: 5, method: 'turn/interrupt' }), ev('out', { id: 5, result: {} }), ev('in', { id: 7, result: {} }),
    ev('out', { method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'interrupted', error: null } } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  const c = setup(file)
  const s = await c.open()
  try {
    await s.send(turn())
    const first = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    await s.answer(first.id, { allow: true, answers: [{ id: 'color', choices: ['Azul'] }] })
    const second = (await c.until((e) => e.t === 'request' && e.id !== first.id)) as Extract<ProviderEvent, { t: 'request' }>
    await s.answer(second.id, { allow: false, cancelled: true })
    assert.equal(((await c.until(ended)) as Extract<ProviderEvent, { t: 'end' }>).outcome, 'interrupted')
    const sent = c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
    const at = (p: (m: any) => boolean) => sent.findIndex(p)
    assert.deepEqual(sent.find((m) => m.id === 0 && !m.method).result, { answers: { color: { answers: ['Azul'] } } })
    assert.ok(at((m) => m.method === 'turn/interrupt') < at((m) => m.id === 7 && !m.method), 'the interrupt goes first')
    assert.deepEqual(sent.find((m) => m.method === 'turn/interrupt').params, { threadId: 'th1', turnId: 'tu1' })
    assert.deepEqual(sent.find((m) => m.id === 7 && !m.method).result, { answers: { color: { answers: [] } } })
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('MCP servers reach codex in the thread config: by URL when they have one, else by command', () => {
  assert.deepEqual(codexMcpConfig([
    { name: 'openwizard', url: 'http://127.0.0.1:1/api/mcp', headers: { Authorization: 'Bearer t' }, waitMs: 3_900_000, command: 'node', args: ['mcp.js'] },
    { name: 'c db', command: 'npx', args: ['-y', 'db'], env: { KEY: 't"q' } },
  ]), {
    'mcp_servers.openwizard': { url: 'http://127.0.0.1:1/api/mcp', http_headers: { Authorization: 'Bearer t' }, tool_timeout_sec: 3_900 },
    'mcp_servers.c_db': { command: 'npx', args: ['-y', 'db'], env: { KEY: 't"q' } },
  })
  assert.deepEqual(codexMcpConfig([]), {})
  // A bot with a team hands work to it: codex's own helpers, which took the teammates' names, are off. Older ones refuse the option.
  const lead = [{ name: 'ow', url: 'http://127.0.0.1:1/api/mcp', team: true as const }]
  assert.deepEqual(['openwizard/0.179.0 (Windows)', 'openwizard/1.2.0 (x)', 'openwizard/0.144.1 (x)', undefined].map((v) => codexMcpConfig(lead, v)['agents.enabled']), [false, false, undefined, undefined])
})

test("a guest's request opens codex without the servers and apps of the owner's own config; it never opens when that cannot be read", async () => {
  const dir = tempDir('codex-guest-')
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const mcp = [{ name: 'openwizard', url: 'http://127.0.0.1:1/api/mcp' }]
  const script = (name: string, read: object, method: string) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, [
      { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
      ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
      ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
      ev('in', { id: 3, method: 'config/read' }), ev('out', { id: 3, ...read }),
      ev('in', { id: 4, method }), ev('out', { id: 4, result: { thread: { id: 'th1' } } }),
      { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n')
    return file
  }
  const read = { result: { config: { mcp_servers: { notion: { command: 'x' }, 'my.srv': { command: 'x' }, openwizard: { command: 'y' } } } } }
  try {
    for (const [method, o] of [['thread/start', {}], ['thread/resume', { started: true, nativeId: 'th1' }]] as const) {
      const c = setup(script(`${method.slice(7)}.jsonl`, read, method), { guest: true, mcp, ...o })
      const s = await c.open()
      const sent = c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
      await c.done(s)
      assert.deepEqual(sent.find((m) => m.method === method).params.config, { 'features.apps': false, 'features.plugins': false,
        // One table: codex splits a dotted key on every dot, so a server called "my.srv" has no key of its own.
        mcp_servers: { notion: { enabled: false }, 'my.srv': { enabled: false }, openwizard: { url: 'http://127.0.0.1:1/api/mcp', http_headers: {} } } })
      assert.equal(path.basename(sent.find((m) => m.method === 'config/read').params.cwd), path.basename(c.opts.cwd), "the folder's own servers are listed too")
    }
    const c = setup(script('old.jsonl', { error: { code: -32601, message: 'no method' } }, 'thread/start'), { guest: true, mcp })
    await assert.rejects(c.open())
    await c.done()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('mcpServer/elicitation/request in ask mode raises an approval card and replies accept/decline/cancel; full mode auto-accepts', async () => {
  const dir = tempDir('codex-elicit-')
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const elicit = (id: number, message: string) => ev('out', {
    id, method: 'mcpServer/elicitation/request',
    params: { threadId: 'th1', turnId: 'tu1', serverName: 'openwizard', mode: 'form', message },
  })
  const askFile = path.join(dir, 'ask.jsonl')
  fs.writeFileSync(askFile, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    elicit(10, 'Allow openwizard to run tool_search?'), ev('in', { id: 10, result: {} }),
    elicit(11, 'Allow openwizard to run write_file?'), ev('in', { id: 11, result: {} }),
    elicit(12, 'Allow openwizard to run delete_file?'), ev('in', { id: 12, result: {} }),
    ev('out', { method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'completed', error: null } } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')

  const fullFile = path.join(dir, 'full.jsonl')
  fs.writeFileSync(fullFile, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    elicit(20, 'Allow openwizard to run tool_search?'), ev('in', { id: 20, result: {} }),
    ev('out', { method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'completed', error: null } } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')

  const cAsk = setup(askFile)
  const sAsk = await cAsk.open()
  try {
    await sAsk.send(turn('ask'))
    const r1 = (await cAsk.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([r1.kind, r1.summary, (r1.detail as { tool?: string }).tool], ['approval', 'Allow openwizard to run tool_search?', 'tool_search'])
    await sAsk.answer(r1.id, { allow: true })
    const r2 = (await cAsk.until((e) => e.t === 'request' && e.id !== r1.id)) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([r2.kind, r2.summary, (r2.detail as { tool?: string }).tool], ['approval', 'Allow openwizard to run write_file?', 'write_file'])
    await sAsk.answer(r2.id, { allow: false })
    const r3 = (await cAsk.until((e) => e.t === 'request' && e.id !== r1.id && e.id !== r2.id)) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([r3.kind, r3.summary, (r3.detail as { tool?: string }).tool], ['approval', 'Allow openwizard to run delete_file?', 'delete_file'])
    await sAsk.answer(r3.id, { allow: false, cancelled: true })
    assert.equal(((await cAsk.until(ended)) as Extract<ProviderEvent, { t: 'end' }>).outcome, 'completed')
    const sent = cAsk.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
    assert.deepEqual(sent.find((m) => m.id === 10 && !m.method).result, { action: 'accept', content: null, _meta: null })
    assert.deepEqual(sent.find((m) => m.id === 11 && !m.method).result, { action: 'decline', content: null, _meta: null })
    assert.deepEqual(sent.find((m) => m.id === 12 && !m.method).result, { action: 'cancel', content: null, _meta: null })
  } finally {
    await cAsk.done(sAsk)
  }

  const cFull = setup(fullFile, { level: 'full' })
  const sFull = await cFull.open()
  try {
    await sFull.send(turn('full'))
    assert.equal(((await cFull.until(ended)) as Extract<ProviderEvent, { t: 'end' }>).outcome, 'completed')
    assert.equal(cFull.events.some((e) => e.t === 'request'), false, 'full mode auto-accepts without raising an approval card')
    const sent = cFull.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
    assert.deepEqual(sent.find((m) => m.id === 20 && !m.method).result, { action: 'accept', content: null, _meta: null })
  } finally {
    await cFull.done(sFull)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a connector\'s link and form reach the person at every level; the address opens nothing by itself, a bad one is declined', async () => {
  const dir = tempDir('codex-link-')
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const elicit = (id: number, more: object) => ev('out', { id, method: 'mcpServer/elicitation/request', params: { threadId: 'th1', turnId: 'tu1', serverName: 'agenda', _meta: null, message: 'Entre', ...more } })
  const file = path.join(dir, 'link.jsonl')
  fs.writeFileSync(file, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    elicit(10, { mode: 'url', elicitationId: 'e1', url: 'file:///C:/x' }), ev('in', { id: 10, result: {} }),
    elicit(11, { mode: 'url', elicitationId: 'e2', url: 'https://agenda.example/entrar?state=1' }), ev('in', { id: 11, result: {} }),
    elicit(12, { mode: 'form', requestedSchema: { type: 'object', properties: { dia: { type: 'integer' } }, required: ['dia'] } }), ev('in', { id: 12, result: {} }),
    ev('out', { method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'completed', error: null } } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  const c = setup(file, { level: 'full' })
  const s = await c.open()
  try {
    await s.send(turn('full'))
    const link = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    const d = link.detail as { tool: string; input: { url: string } }
    assert.deepEqual([link.id, link.kind, d.tool, d.input.url], ['11', 'approval', 'connector_link', 'https://agenda.example/entrar?state=1'])
    await s.answer(link.id, { allow: true })
    const form = (await c.until((e) => e.t === 'request' && e.id === '12')) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([form.kind, form.questions?.[0]?.field, form.questions?.[0]?.required], ['question', 'integer', true])
    await s.answer(form.id, { allow: true, answers: [{ id: '0', choices: [], text: '7' }] })
    await c.until(ended)
    const sent = c.inlog().filter((e) => e.kind === 'in').map((e) => JSON.parse((e as { line: string }).line))
    assert.deepEqual([10, 11, 12].map((id) => sent.find((m) => m.id === id && !m.method).result), [{ action: 'decline', content: null, _meta: null },
      { action: 'accept', content: null, _meta: null }, { action: 'accept', content: { dia: 7 }, _meta: null }])
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('codexElicitationTool extracts the real tool name from structured fields or the prompt message', () => {
  assert.equal(codexElicitationTool({ serverName: 'openwizard', message: 'Allow the openwizard MCP server to run tool "workspace_state"?' }), 'workspace_state')
  assert.equal(codexElicitationTool({ serverName: 'openwizard', message: 'Allow openwizard to run tool_search?' }), 'tool_search')
  assert.equal(codexElicitationTool({ serverName: 'openwizard', toolName: 'notes_read', message: 'Confirm?' }), 'notes_read')
  assert.equal(codexElicitationTool({ serverName: 'openwizard', _meta: { tool_name: 'browser_open' }, message: 'Confirm?' }), 'browser_open')
  assert.equal(codexElicitationTool({ serverName: 'openwizard', message: 'Confirm?' }), 'openwizard')
  assert.equal(codexElicitationTool({}), 'mcp')
})

test('codex: unread steer on Stop emits steerRefused; retry mid-draft emits retract; past reset window is ignored', async () => {
  const dir = tempDir('ow-codex-fixes-')
  const pastSec = Math.floor((Date.now() - 3_600_000) / 1000)
  const futureSec = Math.floor((Date.now() + 2 * 86_400_000) / 1000)
  const file = path.join(dir, 'script.jsonl')
  const rows = [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ id: 1, result: { userAgent: 'codex/0.166.0' } }) },
    { dir: 'in', dt: 0, line: JSON.stringify({ method: 'initialized' }) },
    { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ id: 2, result: { data: [] } }) },
    { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'thread/start', params: {} }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ id: 3, result: { thread: { id: 'th-1' } } }) },
    { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'turn/start', params: {} }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ id: 4, result: { turn: { id: 'pt-1' } } }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ method: 'item/started', params: { threadId: 'th-1', item: { type: 'userMessage', id: 'u1', clientId: 't1' } } }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'th-1', itemId: 'a1', delta: 'Hel' } }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ method: 'error', params: { threadId: 'th-1', willRetry: true, error: { message: 'stream dropped' } } }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'th-1', itemId: 'a2', delta: 'Hello' } }) },
    { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'turn/steer', params: {} }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ id: 5, result: {} }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, resetsAt: pastSec }, secondary: { usedPercent: 100, resetsAt: futureSec } } } }) },
    { dir: 'out', dt: 0, line: JSON.stringify({ method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'pt-1', status: 'interrupted' } } }) },
    { dir: 'in', dt: 0, eof: true },
    { kind: 'exit', code: 0, signal: null },
  ]
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const c = setup(file)
  const s = await c.open()
  try {
    await s.send({ turnId: 't1', deliveryIds: ['d1'], text: 'hi', level: 'ask' })
    await c.until((e) => e.t === 'text' && e.delta === 'Hello')
    await s.steer!({ turnId: 't1', deliveryIds: ['d2'], text: 'extra', level: 'ask' })
    await c.until(ended)
    const retractIdx = c.events.findIndex((e) => e.t === 'retract' && e.text === 'Hel')
    assert.ok(retractIdx >= 0, 'abandoned draft retracted before retried text')
    const lim = c.events.find((e) => e.t === 'limitInfo') as Extract<ProviderEvent, { t: 'limitInfo' }>
    assert.equal(lim.resetsAt, futureSec * 1000, 'past reset window ignored in favour of future secondary window')
    const srIdx = c.events.findIndex((e) => e.t === 'steerRefused')
    const endIdx = c.events.findIndex((e) => e.t === 'end')
    assert.ok(srIdx >= 0 && srIdx < endIdx, 'unread steer emitted steerRefused before end')
    assert.deepEqual((c.events[srIdx] as Extract<ProviderEvent, { t: 'steerRefused' }>).deliveryIds, ['d2'])
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('the plan numbers are asked on the same connection in the middle of a turn, which goes on', async () => {
  const c = setup('codex-turn', { bin: { command: process.execPath, args: ['-e', `require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
    const m = JSON.parse(l), out = (o) => console.log(JSON.stringify(o)), answer = (result) => out({ id: m.id, result })
    if (m.method === 'thread/start') answer({ thread: { id: 't' } })
    else if (m.method === 'turn/start') answer({ turn: { id: 'u' } })
    else if (m.method === 'account/rateLimits/read') { answer({ rateLimits: { primary: { usedPercent: 7 } }, params: m.params }); out({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } }) }
    else if (m.id) answer({ data: [] }) })`, '--'] } })
  const s = await c.open()
  await s.send(turn())
  await c.until((e) => e.t === 'ack')
  assert.deepEqual(await s.usage!(), { rateLimits: { primary: { usedPercent: 7 } }, params: null })
  await c.until(ended)
  assert.deepEqual(c.kinds(), ['session', 'ack', 'end'])
  await c.done(s)
})
