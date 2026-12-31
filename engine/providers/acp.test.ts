// The generic ACP client (gemini spec) against the fake CLI: the real no-login recording, plus hand-written
// scripts for turns, permissions, cancel and load until a logged-in gemini can be recorded.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../../shared/brand.js'
import type { Failure, OpenOpts, ProviderAdapter, ProviderEvent, ProviderSession, TurnInput } from '../model.js'
import { readInlog, recordingPath, tempDir } from '../testkit.js'
import { acp, acpMcpServers, acpModelsFromSession, antigravity, auggie, copilot, cursor, droid, editsCover, gemini, geminiArgs, goose, grok, kiro, qwen } from './acp.js'

const FAKE = fileURLToPath(new URL('./fake-cli.js', import.meta.url))
const knob = (k: string) => `${BRAND.envPrefix}_FAKE_${k}`

function setup(rec: string, o: Partial<OpenOpts> = {}, adapter: ProviderAdapter = gemini) {
  const dir = tempDir('acp-test-')
  const inlogFile = path.join(dir, 'inlog.jsonl')
  const events: ProviderEvent[] = []
  let wake = () => {}
  const opts: OpenOpts = { sessionRowId: 's1', started: false, cwd: dir, level: 'ask', systemPrompt: '', env: process.env, secrets: new Set(),
    bin: { command: process.execPath, args: [FAKE], env: { [knob('RECORDING')]: recordingPath(rec), [knob('INLOG')]: inlogFile } }, ...o }
  return {
    opts,
    inlogFile,
    events,
    open: () => adapter.open(opts, (e) => (events.push(e), wake())),
    until: (pred: (e: ProviderEvent) => boolean) =>
      new Promise<ProviderEvent>((ok) => (wake = () => { const e = events.find(pred); if (e) ok(e) })()),
    sent: () => readInlog(inlogFile).flatMap((e) => (e.kind === 'in' ? [JSON.parse(e.line)] : [])),
    async done(s?: ProviderSession) {
      await s?.close()
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}
const turn = (text = 'ok'): TurnInput => ({ turnId: randomUUID(), deliveryIds: ['d1'], text, level: 'ask' })
type End = Extract<ProviderEvent, { t: 'end' }>
const ended = (e: ProviderEvent) => e.t === 'end'
const later = (name: string) => !fs.existsSync(recordingPath(name)) && `waits for the ${name} recording (needs the gemini login)`

test('MCP servers: by URL for an agent that takes one, else by command, else left out', () => {
  const ours = { name: 'ow', url: 'http://127.0.0.1:1/api/mcp', headers: { A: 'b' }, command: 'node', args: ['mcp.js'], env: { C: 'd' } }
  const remote = { name: 'jira', url: 'https://jira.example.test/mcp' }
  assert.deepEqual(acpMcpServers([ours, remote], true), [
    { type: 'http', name: 'ow', url: ours.url, headers: [{ name: 'A', value: 'b' }] }, { type: 'http', name: 'jira', url: remote.url, headers: [] }])
  assert.deepEqual(acpMcpServers([ours, remote]), [{ name: 'ow', command: 'node', args: ['mcp.js'], env: [{ name: 'C', value: 'd' }] }])
  assert.deepEqual(acpMcpServers(), [])
})

test('gemini argv follows the level and the model', () => {
  assert.deepEqual(geminiArgs({ level: 'ask' }), ['--acp', '--approval-mode', 'default'])
  assert.deepEqual(geminiArgs({ level: 'edits', model: 'm' }), ['--acp', '-m', 'm', '--approval-mode', 'auto_edit', '--skip-trust'])
  assert.deepEqual(geminiArgs({ level: 'full' }).slice(-2), ['yolo', '--skip-trust'])
  assert.ok(!geminiArgs({ level: 'full', untrusted: true }).includes('--skip-trust'), 'the person was not asked yet about what the folder brings')
})

test("a guest's request: every AI opens, without the owner's connectors where it has a switch for that", async () => {
  const dir = tempDir('acp-guest-')
  const mcp = [{ name: 'openwizard', url: 'http://127.0.0.1:1/api/mcp' }]
  const rec = (name: string, version?: string) => script(dir, name, [ev('in', { id: 1, method: 'initialize' }),
    ev('out', { id: 1, result: { protocolVersion: 1, ...(version && { agentInfo: { name: 'x', version } }) } }),
    ev('in', { id: 2, method: 'session/new' }), ev('out', { id: 2, result: { sessionId: 'S1' } })])
  const argvOf = (c: ReturnType<typeof setup>) => readInlog(c.inlogFile).flatMap((e) => (e.kind === 'spawn' ? [e.argv] : []))
  const guest = async (adapter: ProviderAdapter, version?: string, o: Partial<OpenOpts> = {}) => {
    const c = setup(rec(adapter.id, version), { guest: true, mcp, env: { ...process.env, GEMINI_CLI_HOME: dir, GEMINI_CLI_SYSTEM_SETTINGS_PATH: path.join(dir, 'company.json') }, ...o }, adapter)
    try {
      await (await c.open()).close()
      return argvOf(c)[0]!
    } catch (e) {
      return { e: e as Failure, started: argvOf(c).length, asked: c.sent().map((m) => m.method) }
    } finally {
      await c.done()
    }
  }
  const only = ['--allowed-mcp-server-names', 'openwizard', '--extensions', 'none']
  try {
    assert.deepEqual((await guest(gemini) as string[]).slice(-4), only)
    assert.deepEqual((await guest(qwen, '0.31.1') as string[]).slice(-4), only)
    assert.deepEqual((await guest(gemini, undefined, { mcp: [] }) as string[]).slice(-3), ['none', '--extensions', 'none'], 'an empty list would allow all')
    assert.equal((await guest(kiro, '3.12.0') as string[]).at(-1), '--workspace-trust=untrusted')
    for (const a of [antigravity, cursor, copilot, grok, goose, auggie, droid]) assert.ok(Array.isArray(await guest(a)), a.id)
    const own = setup(rec('own'), { mcp }, gemini) // the owner's own request: as it was
    await (await own.open()).close()
    assert.deepEqual(argvOf(own)[0]!.slice(-3), ['--acp', '--approval-mode', 'default'])
    await own.done()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('no login: session/new is refused and open rejects with auth', async () => {
  const c = setup('gemini-acp-no-login')
  await assert.rejects(c.open(), (f: Failure) => f.class === 'auth' && f.code === '-32000')
  assert.deepEqual(c.sent().map((m) => m.method), ['initialize', 'session/new'])
  await c.done()
})

test('the generic client against a real ACP agent (opencode acp): a cancel answered end_turn is an interrupt', async () => {
  const c = setup('opencode-acp-limit')
  const agent = acp({ id: 'opencode', caps: gemini.caps, args: () => ['acp'] })
  const events: ProviderEvent[] = []
  const s = await agent.open(c.opts, (e) => void events.push(e))
  try {
    await s.send(turn())
    await s.interrupt()
    while (!events.some(ended)) await new Promise((ok) => setTimeout(ok, 20))
    assert.deepEqual(events.map((e) => e.t), ['session', 'models', 'ack', 'signal', 'signal', 'end'])
    assert.equal((events.at(-1) as End).outcome, 'interrupted')
    assert.ok((events[0] as { id: string }).id.startsWith('ses_'))
  } finally {
    await c.done(s)
  }
})

// A hand-written ACP agent script (same JSONL format as a recording).
function script(dir: string, name: string, body: object[]): string {
  const header = { kind: 'header', cli: 'gemini', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['--acp'], scenario: name, notes: 'synthetic' }
  const file = path.join(dir, `${name}.jsonl`)
  fs.writeFileSync(file, [header, ...body, { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null }].map((l) => JSON.stringify(l)).join('\n') + '\n')
  return file
}
const ev = (dir: 'in' | 'out', m: object) => ({ dir, dt: 0, line: JSON.stringify(m) })
const update = (u: object) => ev('out', { method: 'session/update', params: { sessionId: 'S1', update: u } })
const init = [ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })]

test('at the edits level a change is allowed only when every path it names is in the chat\'s folder', () => {
  const cwd = 'C:\\repo\\app', at = (kind: string, rawInput: object | null, more = {}) => editsCover({ kind, rawInput, ...more }, cwd)
  const inside = { TargetFile: 'C:\\repo\\app\\src\\a.ts' }, out = { TargetFile: 'C:\\repo\\b.ts' }
  for (const kind of ['edit', 'delete']) assert.deepEqual([at(kind, inside), at(kind, out), at(kind, null), at(kind, { TargetFile: '..\\b.ts' }), at(kind, { TargetFile: '.git/hooks/pre-commit' }),
    at(kind, inside, { locations: [{ path: 'C:\\other\\x' }] }), at(kind, null, { content: [{ type: 'diff', path: 'a.ts' }] })], [true, false, false, false, false, false, true], kind)
  const move = (to: string) => at('move', null, { locations: [{ path: 'a.ts' }, { path: to }] })
  assert.deepEqual([move('src/a.ts'), move('../a.ts'), at('move', inside)], [true, false, false], 'a move names both ends')
  assert.deepEqual([at('read', inside), at('search', {}), at('read', { AbsolutePath: 'C:\\other\\x' }), at('execute', inside), at('edit', { ...inside, CommandLine: 'x' })], [true, true, false, false, false])
})

test('spec extras: preferred auth method, model by rpc, edits level answers an edit itself and asks for a command (scripted)', async () => {
  const dir = tempDir('acp-spec-')
  const agent = acp({ id: 'grok', caps: gemini.caps, args: () => ['agent', 'stdio'], auth: ['cached_token'], modelByRpc: true, levelByAdapter: true })
  const perm = (id: number, kind: string) => ev('out', { id, method: 'session/request_permission', params: { sessionId: 'S1',
    toolCall: { toolCallId: `t${id}`, title: kind, kind, rawInput: { TargetFile: 'a.txt' } }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } })
  const c = setup(script(dir, 'spec', [
    ev('in', { id: 1, method: 'initialize' }),
    ev('out', { id: 1, result: { protocolVersion: 1, authMethods: [{ id: 'xai.api_key' }, { id: 'cached_token' }] } }),
    ev('in', { id: 2, method: 'authenticate' }), ev('out', { id: 2, result: {} }),
    ev('in', { id: 3, method: 'session/new' }), ev('out', { id: 3, result: { sessionId: 'S1' } }),
    ev('in', { id: 4, method: 'session/set_model' }), ev('out', { id: 4, result: {} }),
    ev('in', { id: 5, method: 'session/prompt' }),
    perm(10, 'edit'), ev('in', { id: 10, result: {} }),
    perm(11, 'execute'), ev('in', { id: 11, result: {} }),
    ev('out', { id: 5, result: { stopReason: 'end_turn' } }),
  ]), { level: 'edits', model: 'grok-4' }, agent)
  const s = await c.open()
  try {
    await s.send(turn())
    const req = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    assert.equal(req.summary, 'execute') // the edit never reached the person
    await s.answer(req.id, { allow: true })
    await c.until(ended)
    const sent = c.sent()
    assert.deepEqual(sent.find((m) => m.method === 'authenticate').params, { methodId: 'cached_token' })
    assert.deepEqual(sent.find((m) => m.method === 'session/set_model').params, { sessionId: 'S1', modelId: 'grok-4' })
    assert.deepEqual(sent.filter((m) => m.id === 10 || m.id === 11).map((m) => m.result.outcome.optionId), ['yes', 'yes'])
    assert.equal(c.events.filter((e) => e.t === 'request').length, 1)
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('turn: chunks, tool, permission, max_tokens, then cancel (scripted)', async () => {
  const dir = tempDir('acp-script-')
  const c = setup(script(dir, 'turn', [...init,
    ev('in', { id: 2, method: 'session/new' }), ev('out', { id: 2, result: { sessionId: 'S1' } }),
    ev('in', { id: 3, method: 'session/prompt' }),
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'o' } }),
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'echo oi', kind: 'execute', status: 'pending' }),
    ev('out', { id: 0, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 't1', title: 'echo oi' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } }),
    ev('in', { id: 0, result: {} }),
    ev('out', { id: 7, method: 'fs/read_text_file', params: { sessionId: 'S1', path: 'a.txt' } }),
    ev('in', { id: 7, error: {} }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'k' } }),
    ev('out', { id: 3, result: { stopReason: 'max_tokens' } }),
    ev('in', { id: 4, method: 'session/prompt' }),
    update({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'MCP tool log_entry', kind: 'execute', status: 'pending', rawInput: { ServerName: 'openwizard', ToolName: 'log_entry', Arguments: {} } }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '1 2' } }),
    ev('in', { method: 'session/cancel' }),
    ev('out', { id: 4, result: { stopReason: 'cancelled' } }),
  ]))
  const s = await c.open()
  try {
    await s.send(turn())
    const req = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([req.kind, req.summary, req.options], ['approval', 'echo oi', ['Allow', 'Reject']])
    await s.answer(req.id, { allow: false })
    const first = (await c.until(ended)) as End
    assert.deepEqual([first.outcome, first.notice], ['completed', { code: 'max_tokens' }])
    assert.deepEqual(c.events.map((e) => e.t), ['session', 'ack', 'signal', 'text', 'tool', 'request', 'tool', 'text', 'end'])
    assert.deepEqual(c.events.filter((e) => e.t === 'tool').map((e) => [(e as any).phase, (e as any).kind, (e as any).ok]),
      [['start', 'command', undefined], ['end', 'command', true]])
    await s.send(turn('Conte até 300.'))
    await c.until((e) => e.t === 'text' && e.delta === '1 2')
    const mcp = c.events.findLast((e) => e.t === 'tool')
    assert.ok(mcp?.t === 'tool')
    assert.deepEqual([mcp.name, mcp.kind], ['mcp__openwizard__log_entry', 'mcp'], 'not a command with nothing to show')
    await s.interrupt()
    assert.equal(((await c.until((e) => ended(e) && e !== first)) as End).outcome, 'interrupted')
    const sent = c.sent()
    assert.deepEqual(sent.find((m) => m.id === 0 && !m.method).result, { outcome: { outcome: 'selected', optionId: 'no' } })
    assert.equal(sent.find((m) => m.id === 7 && !m.method).error.code, -32601)
    assert.deepEqual(sent.find((m) => m.method === 'session/cancel').params, { sessionId: 'S1' })
    assert.deepEqual(sent.find((m) => m.method === 'initialize').params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false })
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test("a refusal's reason is told in the same turn, as the person's words (scripted)", async () => {
  const dir = tempDir('acp-reason-')
  const c = setup(script(dir, 'reason', [...init,
    ev('in', { id: 2, method: 'session/new' }), ev('out', { id: 2, result: { sessionId: 'S1' } }),
    ev('in', { id: 3, method: 'session/prompt' }),
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'a.txt', kind: 'edit', status: 'pending' }),
    ev('out', { id: 0, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 't1', title: 'a.txt' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } }),
    ev('in', { id: 0, result: {} }),
    ev('out', { id: 3, result: { stopReason: 'end_turn' } }),
    ev('in', { id: 4, method: 'session/prompt' }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'feito' } }),
    ev('out', { id: 4, result: { stopReason: 'end_turn' } }),
  ]))
  const s = await c.open()
  try {
    await s.send(turn())
    const req = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    await s.answer(req.id, { allow: false, note: 'Use b.txt' })
    assert.equal(((await c.until(ended)) as End).outcome, 'completed')
    assert.ok(c.events.some((e) => e.t === 'text' && e.delta === 'feito'), 'the turn went on with the reason before it ended')
    assert.equal(c.events.filter(ended).length, 1)
    const prompts = c.sent().filter((m) => m.method === 'session/prompt')
    assert.match(prompts[1].params.prompt[0].text, /the user said:\nUse b\.txt$/)
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

/** One scripted antigravity session: `body` follows its first prompt (id 3). */
async function agy(body: object[], more: Partial<OpenOpts> = {}) {
  const dir = tempDir('acp-agy-')
  const c = setup(script(dir, 'agy', [...init, ev('in', { id: 2, method: 'session/new' }), ev('out', { id: 2, result: { sessionId: 'S1' } }),
    ev('in', { id: 3, method: 'session/prompt' }), ...body]), more, antigravity)
  const s = await c.open()
  await s.send(turn())
  return { ...c, s, done: async () => (await c.done(s), fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })) }
}
const said = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const over = ev('out', { id: 3, result: { stopReason: 'end_turn' } })

test("antigravity's own failure notice is a failure, never the answer; an answer that quotes one stays an answer (scripted)", async () => {
  const executor = '\n⚠ agent executor error: generating and executing: '
  for (const [body, cls, text] of [
    [[said(`${executor}provider stop reason\nOutput retries exhausted after 4 attempts\n`), over], 'provider', ''],
    [[said(`${executor}(code 429): Individual quota reached.`), over], 'limit', ''],
    [[said(`${executor}Error 429, Message: slow down`), over], 'rate', ''],
    [[said('⚠ UNAUTHENTICATED (code 401): sign in'), over], 'auth', ''],
    [[ev('out', { id: 3, error: { code: -32603, message: 'Internal error', data: { details: 'quota exceeded' } } })], 'limit', ''],
    [[ev('out', { id: 3, error: { code: -32603, message: 'Internal error' } })], 'provider', ''],
    [[said('It printed: ⚠ agent executor error: x'), over], undefined, 'It printed: ⚠ agent executor error: x'],
  ] as const) {
    const c = await agy([...body])
    try {
      const end = (await c.until(ended)) as End
      assert.deepEqual([end.outcome, end.failure?.class, c.events.flatMap((e) => (e.t === 'text' ? [e.delta] : [])).join('')], [cls ? 'failed' : 'completed', cls, text])
    } finally {
      await c.done()
    }
  }
})

test("antigravity's questions reach the person even with full access; the choice, the typed words or the skip go back (scripted)", async () => {
  const q = ev('out', { id: 10, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 'interaction_1', title: 'Which branch?', rawInput: {} },
    options: [{ optionId: '1', name: 'main', kind: 'allow_once' }, { optionId: '2', name: 'dev', kind: 'allow_once' }] } })
  const next = [ev('in', { id: 4, method: 'session/prompt' }), ev('out', { id: 4, result: { stopReason: 'end_turn' } })]
  for (const [answer, outcome, more] of [
    [{ allow: true, answers: [{ id: '0', choices: ['dev'] }] }, { outcome: 'selected', optionId: '2' }, []],
    [{ allow: true, answers: [{ id: '0', choices: [], text: 'a new one' }] }, { outcome: 'cancelled' }, next],
    [{ allow: false }, { outcome: 'cancelled' }, []],
  ] as const) {
    const c = await agy([q, ev('in', { id: 10, result: {} }), over, ...more], { level: 'full' })
    try {
      const r = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
      assert.deepEqual([r.kind, r.questions], ['question', [{ id: '0', text: 'Which branch?', options: [{ label: 'main' }, { label: 'dev' }], multi: false }]])
      assert.ok(!c.sent().some((m) => m.id === 10), 'nothing answered for the person')
      await c.s.answer(r.id, answer as unknown as Parameters<ProviderSession['answer']>[1])
      await c.until(ended)
      assert.deepEqual(c.sent().find((m) => m.id === 10).result, { outcome })
      const prompts = c.sent().filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text)
      assert.equal(prompts.length, more.length ? 2 : 1)
      if (more.length) assert.match(prompts[1], /Which branch\?[^]*a new one$/)
    } finally {
      await c.done()
    }
  }
})

test("antigravity's update_steps is its task list, not a step (scripted)", async () => {
  const steps = [{ title: 'a', status: 'done' }, { title: 'b', status: 'in_progress' }, { title: 'c', status: 'pending' }]
  const c = await agy([update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run update_steps', kind: 'other', status: 'pending', rawInput: { steps } }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }), over])
  try {
    await c.until(ended)
    assert.deepEqual(c.events.filter((e) => e.t === 'todos'), [{ t: 'todos', items: [{ text: 'a', state: 'done' }, { text: 'b', state: 'active' }, { text: 'c', state: 'pending' }] }])
    assert.deepEqual(c.events.flatMap((e) => (e.t === 'tool' ? [e.name] : [])), ['update_plan', 'update_plan'])
  } finally {
    await c.done()
  }
})

test("antigravity's own helper AI is a named step, like the other AIs' helpers (scripted)", async () => {
  const c = await agy([update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run invoke_subagent', kind: 'other', status: 'pending', rawInput: { Subagents: [{ TypeName: 'research', Role: 'Researcher', Prompt: 'Read it' }] } }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }), over])
  try {
    await c.until(ended)
    assert.deepEqual(c.events.flatMap((e) => (e.t === 'tool' ? [[e.phase, e.name, e.kind, (e.input as { description?: string } | undefined)?.description]] : [])),
      [['start', 'subAgent', 'subagent', 'Researcher'], ['end', 'subAgent', 'subagent', undefined]])
  } finally {
    await c.done()
  }
})

test("a permission shows the call's raw input, not only its title; a cancelled one answers ACP's cancelled, never reported denied (scripted)", async () => {
  const dir = tempDir('acp-cancel-')
  const raw = { command: 'a && b | c > f', description: 'testar' }
  const c = setup(script(dir, 'cancel', [...init,
    ev('in', { id: 2, method: 'session/new' }), ev('out', { id: 2, result: { sessionId: 'S1' } }),
    ev('in', { id: 3, method: 'session/prompt' }),
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Shell', kind: 'execute', status: 'pending' }),
    ev('out', { id: 0, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 't1', title: 'Shell', kind: 'execute', rawInput: raw },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } }),
    ev('in', { id: 0, result: {} }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' }),
    ev('out', { id: 3, result: { stopReason: 'cancelled' } }),
  ]))
  const s = await c.open()
  try {
    await s.send(turn())
    const req = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    assert.deepEqual([req.summary, (req.detail as any).tool, (req.detail as any).input], ['Shell', 'execute', raw])
    await s.answer(req.id, { allow: false, cancelled: true })
    await c.until(ended)
    assert.deepEqual(c.sent().find((m) => m.id === 0 && !m.method).result, { outcome: { outcome: 'cancelled' } })
    const end = c.events.find((e) => e.t === 'tool' && (e as any).phase === 'end') as Extract<ProviderEvent, { t: 'tool' }>
    assert.deepEqual([end.ok, end.denied], [false, undefined])
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a new session gets the instructions with its first request (after any slash command), once (scripted)', async () => {
  const dir = tempDir('acp-intro-')
  const said = [ev('out', { id: 3, result: { stopReason: 'end_turn' } }), ev('in', { id: 4, method: 'session/prompt' }), ev('out', { id: 4, result: { stopReason: 'end_turn' } }),
    ev('in', { id: 5, method: 'session/prompt' }), ev('out', { id: 5, result: { stopReason: 'end_turn' } })]
  const c = setup(script(dir, 'intro', [...init, ev('in', { id: 2, method: 'session/new' }), ev('out', { id: 2, result: { sessionId: 'S1' } }),
    ev('in', { id: 3, method: 'session/prompt' }), ...said]), { systemPrompt: 'You lead Malu.' })
  const s = await c.open()
  try {
    for (const [i, text] of ['/help', 'first', 'second'].entries()) {
      await s.send(turn(text))
      while (c.events.filter(ended).length <= i) await new Promise((ok) => setTimeout(ok, 10))
    }
    assert.deepEqual(c.sent().filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text), ['/help', 'You lead Malu.\n\n---\n\nfirst', 'second'])
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a session that only took a /command is loaded with its instructions still to go (scripted)', async () => {
  const dir = tempDir('acp-intro-load-')
  const c = setup(script(dir, 'intro-load', [...init, ev('in', { id: 2, method: 'session/load' }), ev('out', { id: 2, result: {} }),
    ev('in', { id: 3, method: 'session/prompt' }), ev('out', { id: 3, result: { stopReason: 'end_turn' } })]),
  { systemPrompt: 'You lead Malu.', started: true, nativeId: 'S1', introPending: true })
  const s = await c.open()
  try {
    await s.send(turn('first'))
    while (!c.events.some(ended)) await new Promise((ok) => setTimeout(ok, 10))
    assert.equal(c.sent().find((m) => m.method === 'session/prompt')!.params.prompt[0].text, 'You lead Malu.\n\n---\n\nfirst')
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('load: history replay is ignored, the model is set again, a failed load is session_lost (scripted)', async () => {
  const dir = tempDir('acp-script-')
  const ok = setup(script(dir, 'load', [...init,
    ev('in', { id: 2, method: 'session/load' }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } }),
    ev('out', { id: 2, result: { models: { currentModelId: 'other', availableModels: [] } } }),
    ev('in', { id: 3, method: 'session/set_model' }), ev('out', { id: 3, result: {} }),
  ]), { started: true, nativeId: 'S1', model: 'm' })
  const s = await ok.open()
  assert.deepEqual(ok.sent().find((m) => m.method === 'session/set_model').params, { sessionId: 'S1', modelId: 'm' })
  await ok.done(s)
  assert.deepEqual(ok.events, [{ t: 'session', id: 'S1' }])
  const bad = setup(script(dir, 'load-missing', [...init,
    ev('in', { id: 2, method: 'session/load' }), ev('out', { id: 2, error: { code: -32603, message: 'session not found' } })]),
  { started: true, nativeId: 'S9' })
  await assert.rejects(bad.open(), (f: Failure) => f.class === 'session_lost')
  await bad.done()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

test('acpModelsFromSession: per-model effort levels from thought_level option and legacy model suffixes', () => {
  const models = acpModelsFromSession(
    {
      configOptions: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-3-pro',
          options: [
            { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
            { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
            { value: 'plain-model', name: 'Plain' },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    },
    new Map([['plain-model', null]]),
  )
  assert.deepEqual(models, [
    { id: 'gemini-3-pro', name: 'Gemini 3 Pro', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    { id: 'gemini-3-flash', name: 'Gemini 3 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'plain-model', name: 'Plain', efforts: [] },
  ])

  const legacy = acpModelsFromSession({
    models: {
      currentModelId: 'gemini-flash-high',
      availableModels: [
        { modelId: 'gemini-flash-low', name: 'Flash Low' },
        { modelId: 'gemini-flash-high', name: 'Flash High' },
        { modelId: 'other-model', name: 'Other' },
      ],
    },
  })
  assert.deepEqual(legacy, [
    { id: 'gemini-flash-low', name: 'Flash Low', efforts: ['low', 'high'], defaultEffort: 'low' },
    { id: 'gemini-flash-high', name: 'Flash High', efforts: ['low', 'high'], defaultEffort: 'high' },
    { id: 'other-model', name: 'Other', efforts: [] },
  ])
})

test('thinking option: session reports per-model efforts and selecting an effort sends session/set_config_option (scripted)', async () => {
  const dir = tempDir('acp-effort-')
  const agent = acp({ id: 'antigravity', caps: antigravity.caps, args: () => ['acp'], modelByRpc: true, levelByAdapter: true })
  const configOptions = [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-3-pro',
      options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
    },
  ]
  const c = setup(script(dir, 'effort', [...init,
    ev('in', { id: 2, method: 'session/new' }), ev('out', { id: 2, result: { sessionId: 'S1', configOptions } }),
    ev('in', { id: 3, method: 'session/set_config_option' }),
    ev('out', { id: 3, result: { configOptions: [configOptions[0], { ...configOptions[1], currentValue: 'high' }] } }),
    ev('in', { id: 4, method: 'session/set_config_option' }),
    ev('out', { id: 4, result: { configOptions } }),
    ev('in', { id: 5, method: 'session/prompt' }),
    ev('out', { id: 5, result: { stopReason: 'end_turn' } }),
  ]), { effort: 'high' }, agent)
  const s = await c.open()
  try {
    const modelsEv = c.events.find((e) => e.t === 'models') as Extract<ProviderEvent, { t: 'models' }> | undefined
    assert.ok(modelsEv)
    assert.deepEqual(modelsEv.models, [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro', efforts: ['low', 'high'], defaultEffort: 'high' }])
    await s.send({ ...turn('hi'), effort: 'low' })
    await c.until(ended)
    const setOpts = c.sent().filter((m) => m.method === 'session/set_config_option').map((m) => m.params)
    assert.deepEqual(setOpts, [
      { sessionId: 'S1', configId: 'thought_level', value: 'high' },
      { sessionId: 'S1', configId: 'thought_level', value: 'low' },
    ])
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('legacy thinking suffix: selecting an effort picks the matching legacy model id (scripted)', async () => {
  const dir = tempDir('acp-legacy-effort-')
  const agent = acp({ id: 'antigravity', caps: antigravity.caps, args: () => ['acp'], modelByRpc: true, levelByAdapter: true })
  const c = setup(script(dir, 'legacy-effort', [...init,
    ev('in', { id: 2, method: 'session/new' }),
    ev('out', { id: 2, result: { sessionId: 'S1', models: { currentModelId: 'gemini-flash-low', availableModels: [
      { modelId: 'gemini-flash-low', name: 'Flash Low' },
      { modelId: 'gemini-flash-high', name: 'Flash High' },
    ] } } }),
    ev('in', { id: 3, method: 'session/set_model' }), ev('out', { id: 3, result: {} }),
  ]), { model: 'gemini-flash', effort: 'high' }, agent)
  const s = await c.open()
  try {
    assert.deepEqual(c.sent().find((m) => m.method === 'session/set_model').params, { sessionId: 'S1', modelId: 'gemini-flash-high' })
  } finally {
    await c.done(s)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

// Real recordings: gemini (API key) and antigravity (Google sign-in), the same four scenarios through the same client.
// load: gemini was recorded with a model, so the adapter sets it again after the load; agy with its default.
// What each prompt spent, from the recordings: agy counts the cached tokens apart from the input, gemini inside it.
const window = 1_048_576
const SPENT = {
  'gemini-turn': { input: 11365, output: 0, reasoning: 58, contextTokens: 11365, contextWindow: window },
  'gemini-load': { input: 11375, output: 14, reasoning: 68, contextTokens: 11389, contextWindow: window },
  'gemini-permission': { input: 12977, output: 88, cacheRead: 21744, reasoning: 2679, contextTokens: 11831, contextWindow: window },
  'antigravity-turn': { input: 10547, output: 29, cacheRead: 0, cacheWrite: 0, reasoning: 27, contextTokens: 10576, contextWindow: window },
  'antigravity-load': { input: 2296, output: 65, cacheRead: 8490, cacheWrite: 0, reasoning: 52, contextTokens: 10851, contextWindow: window },
  'antigravity-permission': { input: 10549, output: 69, cacheRead: 0, cacheWrite: 0, reasoning: 29, contextTokens: 10618, contextWindow: window },
}
const spent = (events: ProviderEvent[]) => events.flatMap((e) => (e.t === 'usage' ? [e.usage] : []))
for (const [cli, adapter, loadModel] of [['gemini', gemini, 'gemini-2.5-flash-lite'], ['antigravity', antigravity, undefined]] as const) {
test(`${cli}: logged-in turn: chunks and end_turn`, { skip: later(`${cli}-acp-turn`) }, async () => {
  const c = setup(`${cli}-acp-turn`, {}, adapter)
  const s = await c.open()
  try {
    await s.send(turn('Responda só: ok'))
    assert.equal(((await c.until(ended)) as End).outcome, 'completed')
    assert.ok(c.events.some((e) => e.t === 'text'))
    assert.deepEqual(spent(c.events), [SPENT[`${cli}-turn`]])
  } finally {
    await c.done(s)
  }
})
test(`${cli}: load in a new process answers about the first message`, { skip: later(`${cli}-acp-load`) }, async () => {
  const c = setup(`${cli}-acp-load`, { started: true, nativeId: 'recorded', ...(loadModel ? { model: loadModel } : {}) }, adapter)
  const s = await c.open()
  try {
    await s.send(turn('Qual foi a minha primeira mensagem?'))
    assert.equal(((await c.until(ended)) as End).outcome, 'completed')
    assert.deepEqual(c.sent().map((m) => m.method).slice(1, 4).filter((m) => m !== 'session/set_model'), ['session/load', 'session/prompt'])
    const text = c.events.flatMap((e) => (e.t === 'text' ? [e.delta] : [])).join('')
    assert.deepEqual(spent(c.events), [SPENT[`${cli}-load`]])
    assert.match(text, /Responda só: ok/) // the answer of this prompt; the replayed history is not shown
  } finally {
    await c.done(s)
  }
})
test(`${cli}: cancel ends the prompt interrupted`, { skip: later(`${cli}-acp-cancel`) }, async () => {
  const c = setup(`${cli}-acp-cancel`, {}, adapter)
  const s = await c.open()
  try {
    await s.send(turn('Sem usar ferramentas, escreva aqui um poema longo sobre o mar.'))
    await c.until((e) => e.t === 'text')
    await s.interrupt()
    assert.equal(((await c.until(ended)) as End).outcome, 'interrupted')
    assert.ok(c.sent().some((m) => m.method === 'session/cancel'))
  } finally {
    await c.done(s)
  }
})
test(`${cli}: permission request refused`, { skip: later(`${cli}-acp-permission`) }, async () => {
  const c = setup(`${cli}-acp-permission`, {}, adapter)
  const s = await c.open()
  try {
    await s.send(turn('Rode o comando: echo oi'))
    const req = (await c.until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    await s.answer(req.id, { allow: false })
    await c.until(ended)
    assert.deepEqual(spent(c.events), [SPENT[`${cli}-permission`]])
    assert.ok(c.sent().some((m) => m.result?.outcome?.outcome === 'selected'))
  } finally {
    await c.done(s)
  }
})
}

test('ACP: thought between texts inserts paragraph break; max_turn_requests gives max_steps; Kiro -32000 model error is provider; refused model emits notice', async () => {
  const dir = tempDir('ow-acp-fixes-')
  try {
    // 1. Thought between texts + max_turn_requests + refused model notice
    const f1 = path.join(dir, 't1.jsonl')
    const rows1 = [
      { kind: 'header', cli: 'kiro', cliVersion: 'test', model: 'a', recordedAt: '2026-01-01', transport: 'stdio', args: ['acp'], scenario: 'script', notes: 'synthetic' },
      { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ id: 1, result: { protocolVersion: 1 } }) },
      { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ id: 2, result: { sessionId: 's1', models: { currentModelId: 'a', availableModels: [{ modelId: 'a' }, { modelId: 'b' }] } } }) },
      { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/set_model', params: {} }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ id: 3, error: { code: -32602, message: 'model not available' } }) },
      { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: {} }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'first thought' } } } }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I will check.' } } } }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } } }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The problem is X.' } } } }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ id: 4, result: { stopReason: 'end_turn' } }) },
      { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: {} }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ id: 5, result: { stopReason: 'max_turn_requests' } }) },
      { dir: 'in', dt: 0, eof: true },
      { kind: 'exit', code: 0, signal: null },
    ]
    fs.writeFileSync(f1, rows1.map((r) => JSON.stringify(r)).join('\n') + '\n')
    const c1 = setup(f1, { model: 'b' }, kiro)
    const s1 = await c1.open()
    try {
      await s1.send(turn('p1'))
      const end1 = (await c1.until(ended)) as End
      const txt = c1.events.filter((e) => e.t === 'text').map((e) => (e as { delta: string }).delta).join('')
      assert.equal(txt, 'I will check.\n\nThe problem is X.')
      assert.deepEqual(end1.notice, { code: 'model_refused', params: { model: 'b', using: 'a' } })
      await s1.send(turn('p2'))
      await c1.until(() => c1.events.filter(ended).length === 2)
      const end2 = c1.events.filter(ended)[1] as End
      assert.deepEqual(end2.notice, { code: 'max_steps' })
    } finally {
      await c1.done(s1)
    }

    // 2. Kiro -32000 model error with retryErrorType is not 'auth'
    const f2 = path.join(dir, 't2.jsonl')
    const rows2 = [
      { kind: 'header', cli: 'kiro', cliVersion: 'test', model: 'a', recordedAt: '2026-01-01', transport: 'stdio', args: ['acp'], scenario: 'script', notes: 'synthetic' },
      { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ id: 1, result: { protocolVersion: 1 } }) },
      { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ id: 2, result: { sessionId: 's2' } }) },
      { dir: 'in', dt: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: {} }) },
      { dir: 'out', dt: 0, line: JSON.stringify({ id: 3, error: { code: -32000, message: 'model overloaded', data: { errorType: 'ModelOverloadedError', retryErrorType: 'transient' } } }) },
      { dir: 'in', dt: 0, eof: true },
      { kind: 'exit', code: 0, signal: null },
    ]
    fs.writeFileSync(f2, rows2.map((r) => JSON.stringify(r)).join('\n') + '\n')
    const c2 = setup(f2, {}, kiro)
    const s2 = await c2.open()
    try {
      await s2.send(turn('p'))
      const end = (await c2.until(ended)) as End
      assert.equal(end.outcome, 'failed')
      assert.notEqual(end.failure?.class, 'auth')
    } finally {
      await c2.done(s2)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
