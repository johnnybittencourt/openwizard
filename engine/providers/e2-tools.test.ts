// E2 tool facts from each adapter: target (summary), input, output and denied, on real recordings where they exist
// (claude, opencode) and hand-written scripts in the recording format where the account cannot record yet (codex, ACP).
// Then the two E2 recordings through the engine: the tool rows the timeline reads.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../../shared/brand.js'
import type { Bin, OpenOpts, ProviderAdapter, ProviderEvent, ProviderSession, TurnInput } from '../model.js'
import { accepted, chat, recordingPath, row, rows, run, tempDir, until } from '../testkit.js'
import { gemini } from './acp.js'
import { claude, outTail } from './claude.js'
import { codex } from './codex.js'
import { opencode } from './opencode.js'
import { leaks } from './recording.js'

const FAKE = fileURLToPath(new URL('./fake-cli.js', import.meta.url))
const knob = (k: string) => `${BRAND.envPrefix}_FAKE_${k}`
type Tool = Extract<ProviderEvent, { t: 'tool' }>
type Req = Extract<ProviderEvent, { t: 'request' }>

const dirs: string[] = []
const live: ProviderSession[] = []
after(async () => {
  await Promise.all(live.map((s) => s.close()))
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** Opens `adapter` on the fake CLI replaying `rec` (a recording name or a file); `send` runs one turn. */
async function open(adapter: ProviderAdapter, rec: string, o: Partial<OpenOpts> = {}) {
  const dir = tempDir('e2-tools-')
  dirs.push(dir)
  const events: ProviderEvent[] = []
  const bin: Bin = { command: process.execPath, args: [FAKE], env: { [knob('RECORDING')]: recordingPath(rec) } }
  const s = await adapter.open({ sessionRowId: 's1', nativeId: randomUUID(), started: false, cwd: dir, model: 'haiku', level: 'ask',
    systemPrompt: '', env: process.env, bin, secrets: new Set(), ...o }, (e) => void events.push(e))
  live.push(s)
  const wait = async (pred: (e: ProviderEvent) => boolean) => {
    for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
      const e = events.find(pred)
      if (e) return e
    }
    throw new Error(`timeout; got ${JSON.stringify(events.filter((e) => e.t !== 'signal'))}`)
  }
  const turn: TurnInput = { turnId: randomUUID(), deliveryIds: ['d1'], text: 'ok', level: 'ask' }
  return { s, events, wait, turn, dir, tools: () => events.filter((e): e is Tool => e.t === 'tool') }
}
const ended = (e: ProviderEvent) => e.t === 'end' || e.t === 'exit'

test('outTail keeps the last 8 KiB', () => {
  assert.equal(outTail('oi'), 'oi')
  const long = 'a'.repeat(10_000) + 'fim'
  assert.equal(Buffer.byteLength(outTail(long)), 8192)
  assert.ok(outTail(long).endsWith('fim'))
})

test('claude-read-tool: start, then start again with input and target, end with the file text', async () => {
  const c = await open(claude, 'claude-read-tool')
  await c.s.send(c.turn)
  await c.wait(ended)
  const [first, again, end] = c.tools()
  assert.deepEqual([first?.phase, first?.name, first?.input], ['start', 'Read', undefined])
  assert.equal(again?.phase, 'start')
  assert.match(String((again?.input as { file_path?: string }).file_path), /README\.md$/)
  assert.match(again!.summary!, /README\.md$/)
  assert.deepEqual([end?.phase, end?.ok, end?.denied], ['end', true, undefined])
  assert.match(end!.output!, /ok/)
  assert.equal(c.tools().length, 3, 'the input is sent once, not again at block stop')
})

test('claude-bash-echo: the request carries the tool id; output "oi"', async () => {
  const c = await open(claude, 'claude-bash-echo')
  await c.s.send(c.turn)
  const req = (await c.wait((e) => e.t === 'request')) as Req
  const start = c.tools()[0]!
  assert.equal(req.toolId, start.id)
  await c.s.answer(req.id, { allow: true })
  await c.wait(ended)
  const withInput = c.tools().find((t) => t.phase === 'start' && t.input)!
  assert.deepEqual([withInput.summary, (withInput.input as { command: string }).command], ['echo oi', 'echo oi'])
  const end = c.tools().at(-1)!
  assert.deepEqual([end.phase, end.ok, end.output, end.denied], ['end', true, 'oi', undefined])
})

test('claude-approval-deny: the denied tool ends denied, with the CLI text as output', async () => {
  const c = await open(claude, 'claude-approval-deny')
  await c.s.send(c.turn)
  const req = (await c.wait((e) => e.t === 'request')) as Req
  await c.s.answer(req.id, { allow: false, note: 'não precisa' })
  await c.wait(ended)
  const end = c.tools().at(-1)!
  assert.deepEqual([end.phase, end.ok, end.denied, end.undoOutward], ['end', false, true, true])
  assert.ok(end.output, 'the refusal text is the output')
})

test('claude spawns with --add-dir <attachDir>', async () => {
  const attachDir = tempDir('e2-attach-')
  dirs.push(attachDir)
  const inlog = path.join(attachDir, 'inlog.jsonl')
  const c = await open(claude, 'claude-turn', { attachDir, bin: { command: process.execPath, args: [FAKE],
    env: { [knob('RECORDING')]: recordingPath('claude-turn'), [knob('INLOG')]: inlog } } })
  await c.s.send(c.turn)
  await c.wait(ended)
  const argv: string[] = JSON.parse(fs.readFileSync(inlog, 'utf8').split('\n')[0]!).argv
  assert.equal(argv[argv.indexOf('--add-dir') + 1], attachDir)
})

test('opencode-serve-permission: input from part.state, error text as output, denied after a reject', async () => {
  const c = await open(opencode, 'opencode-serve-permission', { nativeId: undefined, model: 'opencode/deepseek-v4.1-flash-free' })
  await c.s.send(c.turn)
  const req = (await c.wait((e) => e.t === 'request')) as Req
  assert.ok(req.toolId, 'the request names its tool call')
  await c.s.answer(req.id, { allow: false })
  await c.wait(ended)
  const withInput = c.tools().find((t) => t.phase === 'start' && t.input)!
  assert.deepEqual(withInput.input, { command: 'echo oi' })
  assert.equal(withInput.id, req.toolId)
  const end = c.tools().at(-1)!
  assert.deepEqual([end.phase, end.ok, end.denied], ['end', false, true])
  assert.match(end.output!, /rejected/)
})

/** A hand-written stdio script in the recording format. */
function script(cli: 'codex' | 'gemini', lines: object[]): string {
  const dir = tempDir('e2-script-')
  dirs.push(dir)
  const header = { kind: 'header', cli, cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: [], scenario: 'e2', notes: 'synthetic' }
  const file = path.join(dir, `${cli}.jsonl`)
  fs.writeFileSync(file, [header, ...lines, { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null }].map((l) => JSON.stringify(l)).join('\n') + '\n')
  return file
}
const ev = (dir: 'in' | 'out', m: object) => ({ dir, dt: 0, line: JSON.stringify(m) })

test('codex: input from the item, output from aggregatedOutput, declined = denied, the request names the item', async () => {
  const note = (method: string, params: object) => ev('out', { method, params })
  const item = (id: string, status: string, extra: object = {}) => ({ item: { type: 'commandExecution', id, command: 'echo oi', cwd: '/w', status, aggregatedOutput: null, ...extra }, threadId: 'th1', turnId: 'tu1' })
  const c = await open(codex, script('codex', [
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    ev('out', { id: 0, method: 'item/commandExecution/requestApproval', params: { command: 'echo oi', threadId: 'th1', turnId: 'tu1', itemId: 'c1' } }),
    ev('in', { id: 0, result: {} }),
    note('item/started', item('c1', 'inProgress')),
    note('item/completed', item('c1', 'completed', { aggregatedOutput: 'oi\n', exitCode: 0 })),
    note('item/started', item('c2', 'inProgress')),
    note('item/completed', item('c2', 'declined')),
    note('turn/completed', { threadId: 'th1', turn: { id: 'tu1', status: 'completed', error: null } }),
  ]), { model: undefined })
  await c.s.send(c.turn)
  const req = (await c.wait((e) => e.t === 'request')) as Req
  assert.equal(req.toolId, 'c1')
  await c.s.answer(req.id, { allow: true })
  await c.wait(ended)
  const [s1, e1, , e2] = c.tools()
  assert.deepEqual([s1?.summary, s1?.input], ['echo oi', { command: 'echo oi', cwd: '/w' }])
  assert.deepEqual([e1?.ok, e1?.output, e1?.denied], [true, 'oi\n', undefined])
  assert.deepEqual([e2?.ok, e2?.denied], [false, true])
})

test('ACP: input from rawInput, title as summary, output, a rejected permission ends denied', async () => {
  const update = (u: object) => ev('out', { method: 'session/update', params: { sessionId: 'S1', update: u } })
  const c = await open(gemini, script('gemini', [
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: { protocolVersion: 1, agentCapabilities: {} } }),
    ev('in', { id: 2, method: 'session/new' }), ev('out', { id: 2, result: { sessionId: 'S1' } }),
    ev('in', { id: 3, method: 'session/prompt' }),
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'README.md', kind: 'read', status: 'pending', rawInput: { path: 'README.md' } }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }),
    update({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'echo oi', kind: 'execute', status: 'pending', rawInput: { command: 'echo oi' } }),
    ev('out', { id: 0, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 't2', title: 'echo oi' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } }),
    ev('in', { id: 0, result: {} }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' }),
    ev('out', { id: 3, result: { stopReason: 'end_turn' } }),
  ]), { model: undefined })
  await c.s.send(c.turn)
  const req = (await c.wait((e) => e.t === 'request')) as Req
  assert.equal(req.toolId, 't2')
  await c.s.answer(req.id, { allow: false })
  await c.wait(ended)
  const [s1, e1, , e2] = c.tools()
  assert.deepEqual([s1?.summary, s1?.input], ['README.md', { path: 'README.md' }])
  assert.deepEqual([e1?.ok, e1?.output], [true, 'ok'])
  assert.deepEqual([e2?.ok, e2?.denied], [false, true])
})

test('the E2 recordings are clean (leaks)', () => {
  for (const f of ['claude-read-tool', 'claude-bash-echo']) assert.deepEqual(leaks(fs.readFileSync(recordingPath(f), 'utf8')), [], f)
})

test('through the engine: claude-read-tool gives one ok read row with its target and output', async () => {
  await run({ recordings: { claude: ['claude-read-tool'] } }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Leia o README.md e diga a primeira palavra.' }))
    await until(() => row(te, 'SELECT state FROM turns')?.state === 'completed', 'turn completed')
    const tools = rows(te, 'SELECT name, verb, state, target, output, text_at FROM tool_calls')
    assert.equal(tools.length, 1, JSON.stringify(tools))
    assert.deepEqual([tools[0]!.name, tools[0]!.verb, tools[0]!.state, tools[0]!.text_at], ['Read', 'read', 'ok', 0])
    assert.match(tools[0]!.target, /README\.md$/)
    assert.match(tools[0]!.output, /ok/)
  })
})

test('through the engine: claude-bash-echo asks, approve, one ok command row "echo oi" with output "oi"', async () => {
  await run({ recordings: { claude: ['claude-bash-echo'] } }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Use a ferramenta Bash agora para executar: echo oi' }))
    await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
    const att = row(te, 'SELECT id, tool_id FROM attention')
    accepted(te.cmd('attention.answer', { attentionId: att.id, decision: 'allow' }))
    await until(() => row(te, 'SELECT state FROM turns')?.state === 'completed', 'turn completed')
    const tools = rows(te, 'SELECT id, verb, state, target, output FROM tool_calls')
    assert.deepEqual(tools.map((t) => [t.verb, t.state, t.target, t.output]), [['command', 'ok', 'echo oi', 'oi']])
    assert.equal(att.tool_id, tools[0]!.id)
  })
})
