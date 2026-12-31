// OpenCode adapter against the fake server: real recordings (quota limit, resume after a restart, a free-model
// turn, permission and interrupt) and synthetic ones for edge orders (the turn after a drain, stray idles).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ownToolAsked } from '../../shared/agentTools.js'
import { BRAND } from '../../shared/brand.js'
import type { Level, OpenOpts, ProviderEvent, ProviderSession } from '../model.js'
import { CANCEL_NOTE } from './claude.js'
import { lentEnv, opencode, opencodeConfig } from './opencode.js'

const REC = fileURLToPath(new URL('../../../engine/providers/recordings/', import.meta.url))
const FAKE = fileURLToPath(new URL('./fake-cli.js', import.meta.url))
const K = `${BRAND.envPrefix}_FAKE_`

function setup(t: TestContext, rows?: object[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'opencode-test-'))
  const opened: ProviderSession[] = []
  t.after(async () => {
    await Promise.all(opened.map((s) => s.close())) // servers die before their folder goes
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const inlog = path.join(dir, 'inlog.jsonl')
  const synth = path.join(dir, 'synth.jsonl')
  if (rows) writeFileSync(synth, rows.map((r) => JSON.stringify(r)).join('\n'))
  const events: ProviderEvent[] = []
  const secrets = new Set<string>()
  const open = async (recording: string, more: Partial<OpenOpts> = {}, sink = events) => {
    const o: OpenOpts = { sessionRowId: 'row', started: false, cwd: dir, level: 'ask', systemPrompt: 'Responda curto.', env: process.env, secrets,
      model: 'opencode/deepseek-v4.1-flash-free', bin: { command: process.execPath, args: [FAKE], env: { [K + 'RECORDING']: recording, [K + 'INLOG']: inlog } }, ...more }
    const s = await opencode.open(o, (e) => sink.push(e))
    opened.push(s)
    return s
  }
  const log = () => readFileSync(inlog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>)
  const reqs = () => log().filter((e) => e.kind === 'req' && e.path !== '/event')
  return { dir, events, secrets, open, log, reqs, synth }
}
async function until(pred: () => unknown, ms = 8000) {
  for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('timed out')
}
const ends = (ev: ProviderEvent[]) => ev.filter((e): e is Extract<ProviderEvent, { t: 'end' }> => e.t === 'end')
const turn = (text: string) => ({ turnId: 't', deliveryIds: ['d'], text, level: 'ask' as Level })

const hdr = { kind: 'header', cli: 'opencode', cliVersion: '1.19.3', model: 'opencode/x', recordedAt: '2026-10-29', transport: 'http', args: [], scenario: 'synthetic', notes: '' }
const banner = { dir: 'out', dt: 0, line: 'opencode server listening on http://127.0.0.1:1' }
const exit = { kind: 'exit', code: 0, signal: null }
const S = 'ses_T1111111111'
const ev = (type: string, properties: object) => ({ dir: 'sse', dt: 0, data: JSON.stringify({ type, properties: { sessionID: S, ...properties } }) })
const req = (method: string, p: string, status: number, body: unknown = null) => [{ dir: 'req', method, path: p, body: null }, { dir: 'res', status, body }]
const msg = (id: string, role: string, more: object = {}) => ev('message.updated', { info: { id, role, sessionID: S, ...more } })
const part = (id: string, messageID: string, p: object) => ev('message.part.updated', { part: { id, messageID, sessionID: S, ...p } })
const status = (type: string, more: object = {}) => ev('session.status', { status: { type, ...more } })

test('quota retry ends the turn at once as limit, aborts once, our port, no --pure, secrets known', async (t) => {
  const x = setup(t)
  const s = await x.open(REC + 'opencode-serve-limit.jsonl')
  const sid = (x.events[0] as { id: string }).id
  assert.deepEqual(x.events[0], { t: 'session', id: sid })
  await s.send(turn('ok'))
  await until(() => ends(x.events).length)
  const [end] = ends(x.events)
  assert.equal(ends(x.events).length, 1)
  assert.deepEqual([end!.outcome, end!.failure?.class, end!.failure?.code, end!.failure?.source], ['failed', 'limit', 'free_tier_limit', 'status'])
  assert.ok(end!.failure!.message)
  assert.ok(x.events.findIndex((e) => e.t === 'ack') < x.events.findIndex((e) => e.t === 'end'))
  assert.ok(!x.events.some((e) => e.t === 'text')) // the prompt's own "ok" is not the agent's text
  const spawn = x.log().find((e) => e.kind === 'spawn')!
  assert.deepEqual(spawn.argv.filter((a: string) => !/^\d+$/.test(a)), ['serve', '--port', '--hostname', '127.0.0.1'])
  await until(() => x.reqs().some((e) => e.path.endsWith('/abort')))
  assert.deepEqual(x.reqs().map((e) => `${e.method} ${e.path.replace(sid, ':id')}`), ['POST /session', 'POST /session/:id/prompt_async', 'POST /session/:id/abort'])
  assert.deepEqual(x.reqs()[1]!.body, { model: { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' }, parts: [{ type: 'text', text: 'ok' }], system: 'Responda curto.' })
  assert.equal(x.secrets.size, 2) // the password and its Basic base64
})

test('a new server on the same folder resumes the session by id', async (t) => {
  const x = setup(t)
  const a = await x.open(REC + 'opencode-serve-limit.jsonl')
  const sid = (x.events[0] as { id: string }).id
  await a.close()
  const ev: ProviderEvent[] = []
  const b = await x.open(REC + 'opencode-serve-resume.jsonl', { nativeId: sid, started: true }, ev)
  assert.deepEqual(ev[0], { t: 'session', id: sid })
  await b.send(turn('ok'))
  await until(() => ends(ev).length)
  assert.equal(ends(ev)[0]!.failure?.class, 'limit') // events of the recorded id were routed to ours
  assert.equal(x.log().filter((e) => e.kind === 'spawn').length, 2)
  assert.ok(x.reqs().some((e) => e.method === 'GET' && e.path === `/session/${sid}`))
})

test('a session the server does not know is session_lost', async (t) => {
  const x = setup(t, [hdr, banner, { dir: 'req', method: 'GET', path: '/session/ses_GONE11111111', body: null }, { dir: 'res', status: 404, body: { name: 'NotFoundError' } }, exit])
  await assert.rejects(x.open(x.synth, { nativeId: 'ses_GONE11111111', started: true }), (e: { class?: string }) => e.class === 'session_lost')
})

test('a real free-model turn: the text once (delta, then the cumulative part), usage, idle = completed', async (t) => {
  const x = setup(t)
  const s = await x.open(REC + 'opencode-serve-turn.jsonl')
  await s.send(turn('Responda só: ok'))
  await until(() => ends(x.events).length)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(x.events.filter((e) => e.t === 'text').map((e) => (e as { delta: string }).delta).join(''), 'ok')
  assert.deepEqual(x.events.filter((e) => e.t === 'usage'), [{ t: 'usage', usage: { input: 22133, output: 2, reasoning: 0, cacheRead: 1792, cacheWrite: 0,
    costUsd: 0, costBasis: 'reported', contextTokens: 23925 } }])
  assert.deepEqual(ends(x.events), [{ t: 'end', outcome: 'completed' }])
})

test('a real permission: bash asks at level ask, our reject goes to the reply route, the tool fails, idle = completed', async (t) => {
  const x = setup(t)
  const s = await x.open(REC + 'opencode-serve-permission.jsonl')
  await s.send(turn('Rode o comando: echo oi'))
  await until(() => x.events.some((e) => e.t === 'request'))
  const r = x.events.find((e) => e.t === 'request') as Extract<ProviderEvent, { t: 'request' }>
  assert.deepEqual([r.kind, r.summary, r.id.startsWith('per_')], ['approval', 'bash: echo oi', true])
  await s.answer(r.id, { allow: false })
  await until(() => ends(x.events).length)
  assert.deepEqual(x.reqs().find((e) => e.path.includes('/permission/'))!.body, { reply: 'reject' })
  // The part runs before the ask, so the start comes first; the denied end takes acted_outward back (as in claude).
  assert.deepEqual(x.events.filter((e) => e.t === 'tool').map((e) => [(e as { phase: string }).phase, (e as { kind: string }).kind, (e as { ok?: boolean }).ok,
    (e as { undoOutward?: true }).undoOutward]), [['start', 'command', undefined, undefined], ['start', 'command', undefined, undefined], ['end', 'command', false, true]])
  assert.deepEqual(ends(x.events), [{ t: 'end', outcome: 'completed' }])
})

test('a real interrupt: abort acks, the aborted error is no failure, idle = interrupted; the late idle ends nothing', async (t) => {
  const x = setup(t)
  const s = await x.open(REC + 'opencode-serve-interrupt.jsonl')
  await s.send(turn('Conte de 1 a 300, um número por linha.'))
  await s.interrupt()
  await until(() => ends(x.events).length)
  await new Promise((r) => setTimeout(r, 100))
  assert.ok(x.events.some((e) => e.t === 'interruptAck'))
  assert.deepEqual(ends(x.events), [{ t: 'end', outcome: 'interrupted' }])
  assert.ok(!x.events.some((e) => e.t === 'text')) // reasoning is not the answer's text
})

test('a bash ask shows the command verbatim, never its patterns (they drop the operators); a cancel aborts, then clears the ask', async (t) => {
  const cmd = 'a && b | c > f'
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
    msg('msg_A1111111111', 'assistant'),
    part('prt_T1111111111', 'msg_A1111111111', { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'running', input: { command: cmd, workdir: 'sub' } } }),
    ev('permission.asked', { id: 'per_P1111111111', permission: 'bash', patterns: ['a', 'b', 'c'], metadata: { command: cmd }, always: [],
      tool: { messageID: 'msg_A1111111111', callID: 'call_1' } }),
    ev('permission.asked', { id: 'per_P2222222222', permission: 'external_directory', patterns: ['/x/*', '/y/*'], metadata: {}, always: [] }),
    ...req('POST', `/session/${S}/abort`, 200, true),
    part('prt_T1111111111', 'msg_A1111111111', { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'error', input: { command: cmd }, error: 'Tool execution aborted' } }),
    ...req('POST', '/permission/per_P1111111111/reply', 200, true),
    status('idle'), ev('session.idle', {}), exit])
  const s = await x.open(x.synth)
  await s.send(turn('rode'))
  await until(() => x.events.filter((e) => e.t === 'request').length === 2)
  const [bash, dir] = x.events.filter((e): e is Extract<ProviderEvent, { t: 'request' }> => e.t === 'request')
  assert.deepEqual(bash, { t: 'request', id: 'per_P1111111111', kind: 'approval', summary: 'bash: a && b | c > f', toolId: 'call_1',
    detail: { permission: 'bash', patterns: ['a', 'b', 'c'], metadata: { command: cmd }, tool: 'bash', input: { command: cmd, workdir: 'sub' } } })
  assert.equal(dir!.summary, 'external_directory: /x/*\n/y/*') // no command: each pattern on its own line
  await s.answer('per_P1111111111', { allow: false, cancelled: true })
  await until(() => ends(x.events).length)
  // OpenCode words every reject as "The user rejected permission…": the abort comes first, so the tool ends as aborted,
  // and the reject only clears the pending ask.
  const after = x.reqs().map((e) => `${e.method} ${e.path.replace(S, ':id')}`).slice(2)
  assert.deepEqual(after, ['POST /session/:id/abort', 'POST /permission/per_P1111111111/reply'])
  assert.deepEqual(x.reqs().find((e) => e.path.includes('/permission/'))!.body, { reply: 'reject', message: CANCEL_NOTE })
  // It never ran (acted_outward goes back), but nobody refused it: no denied flag. The turn was cut, not completed.
  const end = x.events.find((e) => e.t === 'tool' && e.phase === 'end') as Extract<ProviderEvent, { t: 'tool' }>
  assert.deepEqual([end.ok, end.denied, end.undoOutward, end.output], [false, undefined, true, 'Tool execution aborted'])
  assert.deepEqual(ends(x.events), [{ t: 'end', outcome: 'interrupted' }])
})

test('what each ask says on the card: the file, the tool behind it, what "always" would cover', async (t) => {
  const asks = [
    { permission: 'edit', patterns: ['src/a.js'], metadata: { filepath: '/p/src/a.js', diff: '@@ -1 +1 @@\n-a\n+b' } },
    { permission: 'edit', patterns: ['keep.js', 'old.js', 'c.js'], metadata: { filepath: 'keep.js, old.js, c.js', diff: '-x', files: [{ filePath: '/p/keep.js', type: 'update' },
      { filePath: '/p/old.js', type: 'delete' }, { filePath: '/p/c.js', type: 'move', movePath: '/q/c.js' }] } },
    { permission: 'bash', patterns: ['npm test'], metadata: { command: 'npm test' }, always: ['npm test *'] },
    { permission: 'bash', patterns: ['a', 'b'], metadata: { command: 'a && b' }, always: ['a *', 'b *'] }, // two rules: no single start to offer
    { permission: 'external_directory', patterns: ['/x/y/*'], metadata: {} },
    { permission: 'openwizard_browser_click', patterns: ['*'], metadata: {} },
    { permission: 'openwizard_browser_click_all', patterns: ['*'], metadata: {} }, // a connector with a name like ours
    { permission: 'openwizard_create_routine', patterns: ['*'], metadata: {}, tool: { messageID: 'msg_A1111111111', callID: 'call_1' } }]
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
    msg('msg_A1111111111', 'assistant'),
    ...asks.map((a, i) => ev('permission.asked', { id: `per_P${i}111111111`, always: [], ...a })),
    // The input comes a moment after the ask (1.19.6): the card waits for it.
    part('prt_T1111111111', 'msg_A1111111111', { type: 'tool', callID: 'call_1', tool: 'openwizard_create_routine', state: { status: 'running', input: { name: 'Testes' } } }), exit])
  const s = await x.open(x.synth, { mcp: [{ name: 'openwizard', command: 'node' }, { name: 'openwizard_browser', command: 'node' }] })
  await s.send(turn('rode'))
  const got = () => x.events.filter((e): e is Extract<ProviderEvent, { t: 'request' }> => e.t === 'request').map((e) => e.detail as Record<string, any>)
  await until(() => got().length === asks.length)
  const step = x.events.find((e) => e.t === 'tool') as Extract<ProviderEvent, { t: 'tool' }>
  assert.deepEqual([step.name, step.kind], ['mcp__openwizard__create_routine', 'mcp'], 'the step reads like its card')
  assert.deepEqual(got().map((d) => [d.tool, d.input, d.starts]), [
    ['edit', { filePath: '/p/src/a.js', patch: '@@ -1 +1 @@\n-a\n+b' }, undefined],
    ['edit', { patch: '-x', changes: [{ path: '/p/keep.js', kind: { type: 'update' } }, { path: '/p/old.js', kind: { type: 'delete' } }, { path: '/p/c.js', kind: { type: 'move', move_path: '/q/c.js' } }] }, undefined],
    ['bash', { command: 'npm test' }, 'npm test'],
    ['bash', { command: 'a && b' }, undefined],
    ['read', { path: '/x/y' }, undefined],
    ['mcp__openwizard_browser__click', {}, undefined],
    ['mcp__openwizard_browser__click_all', {}, undefined],
    ['mcp__openwizard__create_routine', { name: 'Testes' }, undefined]])
  assert.deepEqual(got().map(ownToolAsked).filter(Boolean), ['create_routine'], 'the longest name wins: a connector called like ours never passes for ours')
})

for (const cancelled of [true, false])
  test(`a ${cancelled ? 'cancelled question aborts, then rejects (the model never hears a dismissal)' : 'skipped question only rejects'}`, async (t) => {
    const q = { question: 'Qual cor?', header: 'Cor', options: [{ label: 'Azul', description: '' }] }
    const tool = (state: object) => part('prt_T1111111111', 'msg_A1111111111', { type: 'tool', callID: 'call_q', tool: 'question', state })
    const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
      msg('msg_A1111111111', 'assistant'), tool({ status: 'running', input: { questions: [q] } }),
      ev('question.asked', { id: 'que_Q1111111111', questions: [q], tool: { messageID: 'msg_A1111111111', callID: 'call_q' } }),
      ...(cancelled ? req('POST', `/session/${S}/abort`, 200, true) : []),
      ...req('POST', '/question/que_Q1111111111/reject', 200, true),
      tool({ status: 'error', input: { questions: [q] }, error: cancelled ? 'Tool execution aborted' : 'dismissed' }),
      status('idle'), ev('session.idle', {}), exit])
    const s = await x.open(x.synth)
    await s.send(turn('pergunte'))
    await until(() => x.events.some((e) => e.t === 'request'))
    await s.answer('que_Q1111111111', { allow: false, ...(cancelled && { cancelled: true }) })
    await until(() => ends(x.events).length)
    const after = x.reqs().map((e) => `${e.method} ${e.path.replace(S, ':id')}`).slice(2)
    assert.deepEqual(after, [...(cancelled ? ['POST /session/:id/abort'] : []), 'POST /question/que_Q1111111111/reject'])
    const end = x.events.find((e) => e.t === 'tool' && e.phase === 'end') as Extract<ProviderEvent, { t: 'tool' }>
    assert.deepEqual([end.ok, end.denied], [false, undefined])
    assert.deepEqual(ends(x.events), [{ t: 'end', outcome: cancelled ? 'interrupted' : 'completed' }])
  })

test("a subagent's asks reach the person through its parent; its words and its end never do", async (t) => {
  const K = 'ses_K1111111111'
  const kid = (type: string, more: object = {}) => ev(type, { sessionID: K, ...more })
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
    msg('msg_A1111111111', 'assistant'), part('prt_T1111111111', 'msg_A1111111111', { type: 'tool', callID: 'call_1', tool: 'task', state: { status: 'running', input: { description: 'look' } } }),
    kid('session.created', { info: { id: K, parentID: S } }), kid('session.status', { status: { type: 'busy' } }),
    kid('message.updated', { info: { id: 'msg_K1111111111', role: 'assistant' } }),
    kid('message.part.updated', { part: { id: 'prt_K1111111111', messageID: 'msg_K1111111111', type: 'text', text: 'not the answer' } }),
    kid('message.part.updated', { part: { id: 'prt_K2222222222', messageID: 'msg_K1111111111', type: 'tool', callID: 'call_1', tool: 'openwizard_x', state: { status: 'running', input: { a: 1 } } } }),
    kid('permission.asked', { id: 'per_K1111111111', permission: 'openwizard_x', patterns: ['*'], metadata: {}, always: [], tool: { messageID: 'msg_K1111111111', callID: 'call_1' } }),
    ...req('POST', '/permission/per_K1111111111/reply', 200, true), kid('session.error', { error: { name: 'UnknownError', data: { message: 'x' } } }), kid('session.idle'),
    kid('question.asked', { id: 'que_K1111111111', questions: [{ question: 'Which?', options: [{ label: 'a' }] }] }),
    ...req('POST', '/question/que_K1111111111/reject', 200, true),
    part('prt_X1111111111', 'msg_A1111111111', { type: 'text', text: 'done' }), status('idle'), ev('session.idle', {}), exit])
  const s = await x.open(x.synth, { mcp: [{ name: 'openwizard', command: 'node' }] })
  await s.send(turn('go'))
  const asks = () => x.events.filter((e): e is Extract<ProviderEvent, { t: 'request' }> => e.t === 'request')
  await until(() => asks().length === 1)
  assert.deepEqual([asks()[0]!.toolId, (asks()[0]!.detail as any).tool, (asks()[0]!.detail as any).input], [undefined, 'mcp__openwizard__x', { a: 1 }])
  await s.answer('per_K1111111111', { allow: true })
  await until(() => asks().length === 2)
  assert.deepEqual(ends(x.events), [], "the subagent's error and idle end nothing")
  await s.answer('que_K1111111111', { allow: false })
  await until(() => ends(x.events).length)
  assert.deepEqual(ends(x.events), [{ t: 'end', outcome: 'completed' }])
  assert.deepEqual(x.events.flatMap((e) => (e.t === 'text' ? [e.delta] : [])), ['done'])
  assert.deepEqual([...new Set(x.events.flatMap((e) => (e.t === 'tool' ? [e.name] : [])))], ['task'])
})

test('an event stream that drops with its server alive ends that server: the turn is lost at once and the next send opens another', async (t) => {
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'), status('busy'), exit])
  const s = await x.open(x.synth, { bin: { command: process.execPath, args: [FAKE], env: { [K + 'RECORDING']: x.synth, [K + 'INLOG']: path.join(x.dir, 'inlog.jsonl'), [K + 'CLOSE_AT']: '1' } } })
  await s.send(turn('go'))
  await until(() => x.events.some((e) => e.t === 'exit'))
  await s.send(turn('again'))
  assert.equal(x.log().filter((e) => e.kind === 'spawn').length, 2)
})

test('its task list reaches the pill, without what it gave up', async (t) => {
  const todos = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'no', status: 'cancelled' }, { content: 'c', status: 'pending' }]
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'), ev('todo.updated', { todos }), status('idle'), exit])
  await (await x.open(x.synth)).send(turn('go'))
  await until(() => ends(x.events).length)
  assert.deepEqual(x.events.find((e) => e.t === 'todos'), { t: 'todos', items: [{ text: 'a', state: 'done' }, { text: 'b', state: 'active' }, { text: 'c', state: 'pending' }] })
})

for (const ask of ['question', 'permission'] as const)
  test(`a failed abort on a cancelled ${ask} still clears it (the ${ask} never stays pending), then fails`, async (t) => {
    const q = { question: 'Qual cor?', header: 'Cor', options: [{ label: 'Azul', description: '' }] }
    const [id, asked, clear] = ask === 'question'
      ? ['que_Q1111111111', ev('question.asked', { id: 'que_Q1111111111', questions: [q] }), '/question/que_Q1111111111/reject']
      : ['per_P1111111111', ev('permission.asked', { id: 'per_P1111111111', permission: 'bash', patterns: ['ls'], metadata: {}, always: [] }), '/permission/per_P1111111111/reply']
    const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
      asked, ...req('POST', `/session/${S}/abort`, 500, false), ...req('POST', clear, 200, true), status('idle'), ev('session.idle', {}), exit])
    const s = await x.open(x.synth)
    await s.send(turn('rode'))
    await until(() => x.events.some((e) => e.t === 'request'))
    await assert.rejects(s.answer(id, { allow: false, cancelled: true }), { message: 'opencode abort: 500 false' })
    assert.deepEqual(x.reqs().map((e) => `${e.method} ${e.path.replace(S, ':id')}`).slice(2), ['POST /session/:id/abort', `POST ${clear}`])
  })

test('a turn: cumulative text and deltas, tools, a permission answered, usage, idle = completed; then stop = interrupted', async (t) => {
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }),
    ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'), msg('msg_U1111111111', 'user'), part('prt_U1111111111', 'msg_U1111111111', { type: 'text', text: 'oi' }),
    msg('msg_A1111111111', 'assistant'), part('prt_X1111111111', 'msg_A1111111111', { type: 'text', text: 'Ol' }),
    ev('message.part.delta', { messageID: 'msg_A1111111111', partID: 'prt_X1111111111', field: 'text', delta: 'á' }),
    part('prt_X1111111111', 'msg_A1111111111', { type: 'text', text: 'Olá mundo' }),
    part('prt_T1111111111', 'msg_A1111111111', { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'running', input: {}, title: 'echo oi' } }),
    ev('permission.asked', { id: 'per_P1111111111', permission: 'bash', patterns: ['echo oi'], metadata: {}, always: [] }),
    ...req('POST', '/permission/per_P1111111111/reply', 200, true),
    part('prt_T1111111111', 'msg_A1111111111', { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'error', input: {}, error: 'rejected' } }),
    msg('msg_A1111111111', 'assistant', { time: { created: 1, completed: 2 }, cost: 0.001, tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 5, write: 0 } } }),
    status('idle'), ev('session.idle', {}),
    ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
    ...req('POST', `/session/${S}/abort`, 200, true), ev('session.error', { error: { name: 'MessageAbortedError', data: { message: 'aborted' } } }), status('idle'), ev('session.idle', {}), exit])
  const s = await x.open(x.synth)
  await s.send(turn('oi'))
  await until(() => x.events.some((e) => e.t === 'request'))
  assert.deepEqual(x.events.find((e) => e.t === 'request'), { t: 'request', id: 'per_P1111111111', kind: 'approval', summary: 'bash: echo oi',
    detail: { permission: 'bash', patterns: ['echo oi'], metadata: {} } })
  await s.answer('per_P1111111111', { allow: false, note: 'não' })
  await until(() => ends(x.events).length)
  assert.equal(x.events.filter((e) => e.t === 'text').map((e) => (e as { delta: string }).delta).join(''), 'Olá mundo')
  assert.deepEqual(x.events.filter((e) => e.t === 'tool'), [
    { t: 'tool', phase: 'start', id: 'call_1', name: 'bash', kind: 'command', summary: 'echo oi' },
    { t: 'tool', phase: 'end', id: 'call_1', name: 'bash', kind: 'command', ok: false, output: 'rejected' }])
  assert.deepEqual(x.events.find((e) => e.t === 'usage'), { t: 'usage', usage: { input: 10, output: 3, reasoning: 0, cacheRead: 5, cacheWrite: 0, costUsd: 0.001, costBasis: 'reported', contextTokens: 15 } })
  assert.deepEqual(ends(x.events), [{ t: 'end', outcome: 'completed' }])
  assert.deepEqual(x.reqs().find((e) => e.path.includes('/permission/'))!.body, { reply: 'reject', message: 'não' })

  await s.send(turn('conte até 300'))
  await until(() => x.reqs().filter((e) => e.path.endsWith('prompt_async')).length === 2)
  await new Promise((r) => setTimeout(r, 100))
  await s.interrupt()
  await until(() => ends(x.events).length === 2)
  assert.ok(x.events.some((e) => e.t === 'interruptAck'))
  assert.deepEqual(ends(x.events)[1], { t: 'end', outcome: 'interrupted' }) // the abort error is not a failure; idle ends it
})

test('the late idle after a quota abort never ends the next turn', async (t) => {
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }),
    ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'), status('retry', { attempt: 1, message: 'Free usage exceeded', next: 1, action: { reason: 'free_tier_limit', provider: 'opencode', title: 't', message: 'm', label: 'l' } }),
    ...req('POST', `/session/${S}/abort`, 200, true), status('idle'), ev('session.idle', {}),
    ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'), msg('msg_A2222222222', 'assistant'), part('prt_Y2222222222', 'msg_A2222222222', { type: 'text', text: 'ok' }), status('idle'), ev('session.idle', {}), exit])
  const s = await x.open(x.synth)
  await s.send(turn('ok'))
  await until(() => ends(x.events).length)
  await s.send(turn('de novo')) // waits for the drain, then prompts
  await until(() => ends(x.events).length === 2)
  assert.deepEqual(ends(x.events).map((e) => e.failure?.class ?? e.outcome), ['limit', 'completed'])
  assert.equal(x.events.filter((e) => e.t === 'text').map((e) => (e as { delta: string }).delta).join(''), 'ok')
  assert.equal(x.reqs().filter((e) => e.path.endsWith('/abort')).length, 1)
})

test('one server per (folder, level), shared and ref-counted; never --pure; the level config', async (t) => {
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', '/session', 200, { id: 'ses_T2222222222' }), exit])
  const a = await x.open(x.synth)
  const b = await x.open(x.synth)
  assert.equal(a.pid, b.pid)
  const c = await x.open(x.synth, { level: 'edits' })
  assert.notEqual(c.pid, a.pid)
  assert.equal(x.log().filter((e) => e.kind === 'spawn').length, 2)
  assert.ok(x.log().every((e) => !e.argv?.includes('--pure')))
  await a.close()
  assert.doesNotThrow(() => process.kill(b.pid!, 0)) // b still uses it
  await b.close()
  await until(() => {
    try {
      return process.kill(b.pid!, 0) && false
    } catch {
      return true
    }
  })
  assert.deepEqual(JSON.parse(opencodeConfig('ask')).permission, { edit: 'ask', bash: 'ask', webfetch: 'ask', external_directory: 'ask', question: 'allow' })
  assert.equal(JSON.parse(opencodeConfig('edits')).permission.edit, 'allow')
  // Below full, every tool of a server asks: opencode alone would run them (a routine, another AI's turn) with nobody asked.
  const servers = [{ name: 'openwizard', command: 'node' }, { name: 'meu banco', url: 'http://127.0.0.1:1/x' }]
  for (const level of ['ask', 'edits'] as const) {
    const p = JSON.parse(opencodeConfig(level, servers)).permission
    assert.deepEqual([p['openwizard_*'], p['meu_banco_*']], ['ask', 'ask'], level)
  }
  assert.equal(JSON.parse(opencodeConfig('full', servers)).permission, 'allow')
  assert.equal(JSON.parse(opencodeConfig('full')).permission, 'allow')
  // A guest's request: no server of the owner's own opencode config, whose allow rules come before ours (the last match wins).
  const guest = JSON.parse(opencodeConfig('ask', servers.slice(0, 1), undefined, true)).permission
  assert.deepEqual([guest['*_*'], guest['openwizard_*'], guest.external_directory], ['deny', 'ask', 'ask'])
  assert.deepEqual([Object.keys(guest)[0], Object.keys(Object.assign({ 'notion_*': 'allow' }, guest))[1]], ['*_*', '*_*'])
  // Our MCP server in opencode's mcp block (opencode 1.19.6 `mcp list` showed it connected); none: no block.
  assert.deepEqual(JSON.parse(opencodeConfig('ask', [{ name: 'openwizard', command: 'node', args: ['mcp.js'], env: { A: 'b' } }])).mcp,
    { openwizard: { type: 'local', command: ['node', 'mcp.js'], environment: { A: 'b' }, enabled: true } })
  // By URL when it has one; opencode gives up on a call after 60 s unless told otherwise.
  assert.deepEqual(JSON.parse(opencodeConfig('ask', [{ name: 'openwizard', url: 'http://127.0.0.1:1/api/mcp', headers: { A: 'b' }, waitMs: 5, command: 'node' }])).mcp,
    { openwizard: { type: 'remote', url: 'http://127.0.0.1:1/api/mcp', headers: { A: 'b' }, enabled: true, timeout: 5 } })
  assert.equal(JSON.parse(opencodeConfig('ask')).mcp, undefined)
  // Lent to another person's project: every tool denied whatever the level, and the person's own config left out.
  // '**' too: opencode merges by key and the last rule wins, so their '*' followed by an allowed bash would beat our '*'.
  const lent = JSON.parse(opencodeConfig('full', [], true)).permission
  assert.deepEqual(lent, { '*': 'deny', '**': 'deny', question: 'allow' })
  assert.deepEqual(Object.keys(Object.assign({ '*': 'allow', bash: 'allow' }, lent)).slice(-2), ['**', 'question'])
  // No home of theirs (~/.opencode) nor a config they point to; the login stays where it is.
  const own = path.join('/peer/l1', '.config')
  const env = lentEnv('/peer/l1', {})
  assert.deepEqual([env.HOME, env.USERPROFILE, env.XDG_CONFIG_HOME, env.OPENCODE_CONFIG, env.OPENCODE_CONFIG_DIR], [own, own, own, '', ''])
  assert.equal(env.XDG_DATA_HOME, path.join(homedir(), '.local', 'share'))
  assert.equal(lentEnv('/peer/l1', { XDG_DATA_HOME: '/data' }).XDG_DATA_HOME, '/data')
})

test("a guest's request: opencode starts again with the owner's servers off and their own tools denied", async (t) => {
  const seen = (mcp: object, ids: string[]) => [...req('GET', '/config', 200, { mcp }), ...req('GET', '/experimental/tool/ids', 200, ids),
    ...req('GET', '/agent', 200, [{ name: 'build' }, { name: 'mine' }]), ...req('POST', '/session', 200, { id: S })]
  const mcp = [{ name: 'openwizard', url: 'http://127.0.0.1:1/api/mcp' }]
  const spawns = (x: ReturnType<typeof setup>) => x.log().filter((e) => e.kind === 'spawn').length
  // Nothing of the owner's: one start.
  const none = setup(t, [hdr, banner, ...seen({ openwizard: {}, old: { enabled: false } }, ['read', 'bash']), exit])
  await none.open(none.synth, { guest: true, mcp })
  assert.equal(spawns(none), 1)
  // Their own tools, one of them in the place of a built-in: a second start, which denies both to every agent.
  const tools = setup(t, [hdr, banner, ...seen({ openwizard: {} }, ['read', 'webfetch', 'webfetch', 'jira']), exit])
  await tools.open(tools.synth, { guest: true, mcp })
  assert.equal(spawns(tools), 2)
  // A server of theirs that is still on after the second start, or an opencode that cannot say what it has: it answers all the same.
  const on = setup(t, [hdr, banner, ...seen({ notion: { type: 'local' } }, ['read']), exit])
  await on.open(on.synth, { guest: true, mcp })
  assert.equal(spawns(on), 2)
  const old = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), exit])
  await old.open(old.synth, { guest: true, mcp })
  assert.equal(spawns(old), 1)
  // Busy for a moment: asked again. One question it never answers does not hide what the others say.
  const busy = setup(t, [hdr, banner, ...req('GET', '/config', 503, {}), ...seen({ notion: { type: 'local' } }, ['read']), exit])
  await busy.open(busy.synth, { guest: true, mcp })
  assert.equal(spawns(busy), 2)
  const half = setup(t, [hdr, banner, ...req('GET', '/config', 200, { mcp: { notion: { type: 'local' } } }), ...req('POST', '/session', 200, { id: S }), exit])
  await half.open(half.synth, { guest: true, mcp })
  assert.equal(spawns(half), 2)
  const odd = setup(t, [hdr, banner, ...req('GET', '/config', 200, { mcp: {} }), ...req('GET', '/experimental/tool/ids', 200, ['read', null]), ...req('GET', '/agent', 200, [null, {}]),
    ...req('POST', '/session', 200, { id: S }), exit])
  await odd.open(odd.synth, { guest: true, mcp })
  assert.equal(spawns(odd), 1, 'an answer in another shape never refuses the guest')
  const cfg = JSON.parse(opencodeConfig('ask', mcp, undefined, true, undefined, { tools: ['webfetch', 'jira', 'write'], agents: ['build', 'mine'], mcp: ['notion'] }))
  // A name written with '?' is a key of ours alone: it comes after every rule of the owner's, and the last match wins.
  const permission = { 'webfetc?': 'deny', 'jir?': 'deny', 'edi?': 'deny' }
  assert.deepEqual(cfg.agent, { build: { permission }, mine: { permission } })
  assert.deepEqual([cfg.mcp.notion, cfg.mcp.openwizard.enabled], [{ enabled: false }, true])
})

test('a stray idle before our busy belongs to an earlier prompt: one end, after the real answer', async (t) => {
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }),
    ...req('POST', `/session/${S}/prompt_async`, 204), status('idle'), ev('session.idle', {}), status('busy'),
    msg('msg_A3333333333', 'assistant'), part('prt_Z3333333333', 'msg_A3333333333', { type: 'text', text: 'ok' }), status('idle'), ev('session.idle', {}), exit])
  const s = await x.open(x.synth)
  await s.send(turn('oi'))
  await until(() => ends(x.events).length)
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(ends(x.events), [{ t: 'end', outcome: 'completed' }])
  assert.equal(x.events.filter((e) => e.t === 'text').map((e) => (e as { delta: string }).delta).join(''), 'ok')
})

test('server-wide events (the 10 s heartbeat) are not proof of life for a turn', async (t) => {
  const beat = { dir: 'sse', dt: 0, data: JSON.stringify({ type: 'server.heartbeat', properties: {} }) }
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }), ...req('POST', `/session/${S}/prompt_async`, 204), beat, beat, beat, exit])
  const s = await x.open(x.synth)
  await s.send(turn('oi'))
  await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(x.events.map((e) => e.t).filter((t) => t !== 'exit'), ['session', 'ack'])
  assert.deepEqual(opencode.caps.respawnOn, ['level', 'untrusted'], 'a level change, or an answer about the folder, reopens on another server')
})

test('OpenCode ContextOverflowError during compaction completes after session.compacted, skips summary text, and fails if idle without compaction', async (t) => {
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }),
    ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
    ev('session.error', { error: { name: 'ContextOverflowError', data: { message: 'context length exceeded' } } }),
    ev('message.updated', { info: { id: 'msg_SUM1', sessionID: S, role: 'assistant', summary: true } }),
    part('prt_SUM1', 'msg_SUM1', { type: 'text', text: 'internal summary should not appear' }),
    ev('session.compacted', {}),
    msg('msg_REAL1', 'assistant'),
    part('prt_REAL1', 'msg_REAL1', { type: 'text', text: 'kept working' }),
    status('idle'), ev('session.idle', {}), exit])
  const s = await x.open(x.synth)
  await s.send(turn('long'))
  await until(() => ends(x.events).length)
  assert.deepEqual(ends(x.events), [{ t: 'end', outcome: 'completed' }])
  assert.equal(x.events.filter((e) => e.t === 'text').map((e) => (e as { delta: string }).delta).join(''), 'kept working')

  const x2 = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }),
    ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
    ev('session.error', { error: { name: 'ContextOverflowError', data: { message: 'context length exceeded' } } }),
    status('idle'), ev('session.idle', {}), exit])
  const s2 = await x2.open(x2.synth)
  await s2.send(turn('long2'))
  await until(() => ends(x2.events).length)
  const e2 = ends(x2.events)[0] as Extract<ProviderEvent, { t: 'end' }>
  assert.equal(e2.outcome, 'failed')
  assert.equal(e2.failure?.class, 'context_overflow')
})

test('OpenCode bash tool with non-zero metadata.exit is reported failed with Exit code N prefix', async (t) => {
  const x = setup(t, [hdr, banner, ...req('POST', '/session', 200, { id: S }),
    ...req('POST', `/session/${S}/prompt_async`, 204), status('busy'),
    msg('msg_B1', 'assistant'),
    part('prt_B1', 'msg_B1', { type: 'tool', callID: 'c1', tool: 'bash', state: { status: 'completed', output: 'boom', metadata: { exit: 2 } } }),
    part('prt_B2', 'msg_B1', { type: 'tool', callID: 'c2', tool: 'bash', state: { status: 'completed', output: 'ok', metadata: { exit: 0 } } }),
    status('idle'), ev('session.idle', {}), exit])
  const s = await x.open(x.synth)
  await s.send(turn('run'))
  await until(() => ends(x.events).length)
  const endedTools = x.events.filter((e) => e.t === 'tool' && e.phase === 'end') as Extract<ProviderEvent, { t: 'tool' }>[]
  assert.deepEqual([endedTools[0]?.ok, endedTools[0]?.output], [false, 'Exit code 2\nboom'])
  assert.deepEqual([endedTools[1]?.ok, endedTools[1]?.output], [true, 'ok'])
})
