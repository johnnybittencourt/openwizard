// E3 adapter paths against the real recordings: Claude steer (between tool steps, late, after a stop, during an
// approval), questions, plan mode, a real Write, todos; OpenCode questions and the plan agent; Codex steer and a question
// (real: asked as text, since codex offers request_user_input only outside Default mode; the card path is scripted). Each mapping is checked against what the CLI really printed and what it received (INLOG).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../../shared/brand.js'
import { isNeutralTool } from '../../shared/chat/tools.js'
import type { Bin, OpenOpts, ProviderEvent, ProviderSession, TurnInput } from '../model.js'
import { accepted, chat, fakeBins, fakeFs, lastTurn, readInlog, recordingPath, row, rows, run, tempDir, until, userLines,
  type FakeSpawn, type TestEngine } from '../testkit.js'
import { claude, claudeArgs, CLAUDE_PROMPT_FLAGS, PLAN_NOTE, questionViews, todoViews } from './claude.js'
import { codex, codexAnswers, codexQuestions } from './codex.js'
import type * as P from './codex-protocol.js'
import { leaks, parseRecording } from './recording.js'
import { opencode, opencodeConfig } from './opencode.js'

const dirs: string[] = []
const live: ProviderSession[] = []
after(async () => {
  await Promise.all(live.map((s) => s.close().catch(() => {})))
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

type Ev<K extends ProviderEvent['t']> = Extract<ProviderEvent, { t: K }>
/** Opens an adapter on the fake CLI fed from recordings; `inlog()` is what the CLI received. */
async function openOn(adapter: typeof claude, src: FakeSpawn[] | Bin, o: Partial<OpenOpts> = {}) {
  const dir = tempDir('e3-adapter-')
  dirs.push(dir)
  const inlogFile = path.join(dir, 'inlog.jsonl')
  let bin: Bin
  if (Array.isArray(src)) {
    const fake = fakeBins(dir, inlogFile)
    fake.push(adapter.id, ...src)
    bin = fake.bins[adapter.id]
  } else bin = src
  const events: ProviderEvent[] = []
  const s = await adapter.open({ sessionRowId: 's1', nativeId: adapter.id === 'claude' ? randomUUID() : undefined, started: false, cwd: dir,
    model: 'haiku', level: 'ask', systemPrompt: '', env: process.env, bin, secrets: new Set(), ...o }, (e) => events.push(e))
  live.push(s)
  const wait = async <K extends ProviderEvent['t']>(t: K, n = 1, ms = 20_000): Promise<Ev<K>> => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
      const hits = events.filter((e) => e.t === t)
      if (hits.length >= n) return hits[n - 1] as Ev<K>
    }
    throw new Error(`timeout waiting for ${t} #${n}; got ${JSON.stringify(events.filter((e) => e.t !== 'signal').map((e) => e.t))}`)
  }
  const sent = () => readInlog(inlogFile).flatMap((e) => (e.kind === 'in' ? [JSON.parse(e.line) as Record<string, any>] : []))
  return { s, dir, events, wait, sent, inlog: () => readInlog(inlogFile),
    text: () => events.flatMap((e) => (e.t === 'text' ? [e.delta] : [])).join(''),
    of: <K extends ProviderEvent['t']>(t: K) => events.filter((e) => e.t === t) as Ev<K>[] }
}
const turn = (text: string, o: Partial<TurnInput> = {}): TurnInput => ({ turnId: randomUUID(), deliveryIds: ['d1'], text, level: 'ask', ...o })
const recLines = (name: string) => parseRecording(fs.readFileSync(recordingPath(name), 'utf8'))
/** Every committed E3 recording, and that none still holds personal data. */
const E3 = ['claude-steer-late', 'claude-steer-then-stop', 'claude-steer-during-approval', 'claude-ask-question', 'claude-question-full',
  'claude-plan', 'claude-edit-file', 'claude-todos', 'claude-background', 'claude-background-send', 'opencode-serve-question', 'opencode-serve-plan', 'codex-steer', 'codex-question']

test('E3 recordings parse and are free of personal data', () => {
  for (const name of E3) {
    const text = fs.readFileSync(recordingPath(name), 'utf8')
    parseRecording(text)
    assert.deepEqual(leaks(text), [], name)
  }
})

// --- Claude: steer ---------------------------------------------------------------------------------------------

test('caps: claude steers between tool steps, plans and asks; codex native, asks as text; the rest restart', () => {
  assert.deepEqual([claude.caps.steer, claude.caps.plan, claude.caps.questions], ['tool', true, true])
  assert.ok(claude.caps.respawnOn.includes('plan'))
  assert.deepEqual([codex.caps.steer, codex.caps.plan, codex.caps.questions], ['native', false, false])
  assert.deepEqual([opencode.caps.steer, opencode.caps.plan, opencode.caps.questions], ['restart', true, true])
})

test('claude-steer-tool: the steer line joins the running turn: one turn, one end, the line written once', async () => {
  const c = await openOn(claude, ['claude-steer-tool'])
  await c.s.send(turn('Rode `sleep 4 && echo a` e depois diga fim.'))
  await c.wait('tool')
  await c.s.steer!(turn('Diga também: B', { deliveryIds: ['d2'] }))
  const end = await c.wait('end')
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(end.outcome, 'completed')
  assert.equal(c.of('end').length, 1)
  assert.deepEqual(c.of('steerRefused'), [])
  assert.match(c.text(), /fim[\s\S]*B$/)
  const steers = c.sent().filter((m) => m.type === 'user' && m.message?.content === 'Diga também: B')
  assert.equal(steers.length, 1)
  assert.match(steers[0]!.uuid, /^[0-9a-f-]{36}$/, 'a fresh uuid of our own')
})

test('claude-steer-late: a line that misses the run runs on its own; the turn waits for it (one end, usage of both, a blank line between)', async () => {
  const c = await openOn(claude, ['claude-steer-late'])
  await c.s.send(turn('Conte de 1 a 30 por extenso.'))
  await c.wait('text')
  await c.s.steer!(turn('Pare e diga só: B', { deliveryIds: ['d2'] }))
  await c.wait('end')
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(c.of('end').length, 1, 'the first result never ends our turn while the line is still queued')
  assert.equal(c.of('end')[0]!.outcome, 'completed')
  assert.equal(c.of('usage').length, 2, 'both runs are paid for')
  assert.deepEqual(c.of('steerRefused'), [])
  assert.match(c.text(), /trinta\n\nB$/)
  assert.equal(c.sent().filter((m) => m.message?.content === 'Pare e diga só: B').length, 1)
})

test('claude-steer-then-stop: a queued line is interrupted as it starts and handed back; the next turn is clean', async () => {
  const c = await openOn(claude, ['claude-steer-then-stop'])
  await c.s.send(turn('Rode `sleep 3 && echo a` e depois diga fim.'))
  await c.wait('tool')
  await c.s.steer!(turn('Diga também: B', { deliveryIds: ['d2'] }))
  await new Promise((r) => setTimeout(r, 100)) // the CLI queues it (as recorded) before the stop
  await c.s.interrupt()
  const first = await c.wait('end')
  assert.equal(first.outcome, 'interrupted')
  assert.deepEqual(c.of('steerRefused').map((e) => e.deliveryIds), [['d2']], 'never seen by the model: back to the engine')
  const i = c.events.indexOf(first)
  assert.ok(c.events.findIndex((e) => e.t === 'steerRefused') < i, 'handed back before the end')
  assert.equal(c.sent().filter((m) => m.type === 'control_request' && m.request?.subtype === 'interrupt').length, 2,
    'our stop, then one more the moment the queued line started')
  assert.equal(c.text(), '', 'nothing of the cancelled line reached the turn')
  await c.s.send(turn('Responda só: ok'))
  const second = await c.wait('end', 2)
  assert.equal(second.outcome, 'completed')
  assert.equal(c.events.slice(i + 1).filter((e) => e.t === 'text').map((e) => (e as Ev<'text'>).delta).join(''), 'ok')
})

/** What a person would see, in order: wakes (with what ended), text and ends. */
const told = (es: ProviderEvent[]) => es.reduce<string[]>((a, e) => {
  if (e.t === 'text') a.at(-1)?.startsWith('text:') ? (a[a.length - 1] += e.delta) : a.push(`text:${e.delta}`)
  else if (e.t === 'wake') a.push(`wake:${e.what ?? ''}`)
  else if (e.t === 'end') a.push(`end:${e.outcome}`)
  return a
}, [])

test('claude-background: a command that ends after the turn makes the CLI go on by itself: a wake that says what ended, then its own answer', async () => {
  const c = await openOn(claude, ['claude-background'])
  await c.s.send(turn('Rode em segundo plano.'))
  await c.wait('end', 2)
  assert.deepEqual(told(c.events), ['text:começou', 'end:completed', 'wake:Sleep 6 seconds then echo pronto', 'text:terminou', 'end:completed'])
  assert.equal(c.of('ack').length, 1, 'only our own line is acknowledged')
  assert.equal(c.of('usage').length, 2)
})

test('claude-background-send: our line written while the CLI is on that run of its own still gets its answer (one end, after both)', async () => {
  const c = await openOn(claude, ['claude-background-send'])
  await c.s.send(turn('Rode em segundo plano.'))
  await c.wait('wake')
  await c.s.send(turn('Diga só: B'))
  await c.wait('end', 2)
  await new Promise((r) => setTimeout(r, 200))
  assert.deepEqual(told(c.events), ['text:começou', 'end:completed', 'wake:Sleep 6 seconds then echo pronto', 'text:terminou\n\nB', 'end:completed'])
  assert.equal(c.of('ack').length, 2)
})

test('claude: our line written just before the CLI starts a run of its own: that run is no proof it was read, and its end is not ours', async () => {
  const life = (state: string) => `out({ type: 'command_lifecycle', command_uuid: id, state: '${state}' })`
  const answer = (text: string) => `out({ type: 'system', subtype: 'init', session_id: sid }), out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-${text}' } } }),
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '${text}' } } }), out({ type: 'result', subtype: 'success' })`
  const bin: Bin = { command: process.execPath, args: ['-e', `const out = (o) => console.log(JSON.stringify(o)); let n = 0, sid = process.argv[process.argv.indexOf('--session-id') + 1]
    require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const id = JSON.parse(l).uuid
      if (n++) ${answer('own')}
      ${life('queued')}, ${life('started')}, ${answer('mine')}, ${life('completed')} })`, '--'] }
  const c = await openOn(claude, bin)
  await c.s.send(turn('1'))
  await c.wait('end')
  await c.s.send(turn('2'))
  await c.wait('end', 2)
  assert.deepEqual(told(c.events), ['text:mine', 'end:completed', 'text:own\n\nmine', 'end:completed'])
  const kinds = c.events.map((e) => (e.t === 'text' ? e.delta : e.t))
  assert.ok(kinds.lastIndexOf('ack') > kinds.indexOf('own'), 'acknowledged by its own lifecycle, not by the other run')
})

test('claude-steer-during-approval: a line written while the card waits joins the turn after the tool', async () => {
  const c = await openOn(claude, ['claude-steer-during-approval'])
  await c.s.send(turn('Use a ferramenta Bash agora para executar: echo oi'))
  const req = await c.wait('request')
  assert.equal(req.kind, 'approval')
  await c.s.steer!(turn('Diga também: B', { deliveryIds: ['d2'] }))
  await new Promise((r) => setTimeout(r, 100))
  await c.s.answer(req.id, { allow: true })
  const end = await c.wait('end')
  await new Promise((r) => setTimeout(r, 200))
  assert.deepEqual([end.outcome, c.of('end').length, c.of('steerRefused').length], ['completed', 1, 0])
  assert.match(c.text(), /B$/)
})

// --- Claude: questions -------------------------------------------------------------------------------------------

test('claude-ask-question: AskUserQuestion is a question request; the answer goes back as updatedInput.answers', async () => {
  const c = await openOn(claude, ['claude-ask-question'])
  await c.s.send(turn('Use a ferramenta AskUserQuestion para me perguntar qual cor eu prefiro, com as opções Azul e Verde. Depois diga só a cor escolhida.'))
  const req = await c.wait('request')
  assert.equal(req.kind, 'question')
  assert.deepEqual(req.questions, [{ id: '0', header: 'Cor', text: 'Qual cor você prefere?', multi: false,
    options: [{ label: 'Azul', description: 'Escolher a cor azul' }, { label: 'Verde', description: 'Escolher a cor verde' }] }])
  await c.s.answer(req.id, { allow: true, answers: [{ id: '0', choices: ['Verde'] }] })
  const end = await c.wait('end')
  assert.equal(end.outcome, 'completed')
  assert.equal(c.text(), 'Verde')
  const reply = c.sent().find((m) => m.type === 'control_response')!.response
  assert.equal(reply.response.behavior, 'allow')
  assert.deepEqual(reply.response.updatedInput.answers, { 'Qual cor você prefere?': 'Verde' })
  assert.equal(reply.response.updatedInput.questions[0].question, 'Qual cor você prefere?', 'the input goes back whole')
  assert.ok(c.of('tool').every((t) => t.kind === 'read'), 'a question acts on nothing')
})

test('claude-question-full: at full the CLI offers no AskUserQuestion: no structured question, plain text', async () => {
  const c = await openOn(claude, ['claude-question-full'], { level: 'full' })
  await c.s.send(turn('Use a ferramenta AskUserQuestion para me perguntar qual cor eu prefiro, com as opções Azul e Verde. Depois diga só a cor escolhida.', { level: 'full' }))
  await c.wait('end')
  assert.deepEqual([c.of('request').length, c.of('tool').length], [0, 0])
  assert.ok(c.text().length > 0)
})

test('answers to a skipped question: deny with a note; multi choices and free text join', async () => {
  // A stand-in CLI: one AskUserQuestion with two questions, then it logs what it gets.
  const dir = tempDir('e3-q-')
  dirs.push(dir)
  const log = path.join(dir, 'in.log')
  const q = { type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu1',
    input: { questions: [{ question: 'Quais?', header: 'H', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] },
      { question: 'Nome?', options: [] }] } } }
  const bin: Bin = { command: process.execPath, args: ['-e', `const fs=require('fs');let n=0;require('readline').createInterface({input:process.stdin})
    .on('line',(l)=>{fs.appendFileSync(${JSON.stringify(log)},l+'\\n');if(n++)return;console.log(${JSON.stringify(JSON.stringify(q))});console.log(${JSON.stringify(JSON.stringify(q).replace('"r1"', '"r2"'))})})`, '--'] }
  const c = await openOn(claude, bin)
  await c.s.send(turn('x'))
  const r1 = await c.wait('request')
  assert.deepEqual(r1.questions!.map((x) => [x.id, x.multi, x.options.length]), [['0', true, 3], ['1', false, 0]])
  await c.s.answer('r1', { allow: true, answers: [{ id: '0', choices: ['a', 'c'] }, { id: '1', choices: [], text: 'Ana' }] })
  await c.wait('request', 2)
  await c.s.answer('r2', { allow: false })
  await until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').trim().split('\n').length >= 3, 'two answers')
  const [, a1, a2] = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).response)
  assert.deepEqual(a1.response.updatedInput.answers, { 'Quais?': 'a, c', 'Nome?': 'Ana' })
  assert.deepEqual(a2.response, { behavior: 'deny', message: 'The user skipped this question.' })
})

test('questionViews caps every field by MAX; todoViews maps the states', () => {
  const long = 'x'.repeat(5000)
  const qs = questionViews(Array.from({ length: 40 }, () => ({ question: long, header: long,
    options: Array.from({ length: 12 }, () => ({ label: long, description: long })) })))
  assert.equal(qs.length, 32)
  assert.deepEqual([qs[0]!.text.length, qs[0]!.header!.length, qs[0]!.options.length, qs[0]!.options[0]!.label.length,
    qs[0]!.options[0]!.description!.length], [2000, 120, 9, 120, 2000])
  assert.deepEqual(questionViews('nope'), [])
  assert.deepEqual(todoViews([{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { text: 'c', status: 'x' }]),
    [{ text: 'a', state: 'done' }, { text: 'b', state: 'active' }, { text: 'c', state: 'pending' }])
  assert.equal(todoViews(Array.from({ length: 60 }, () => ({ content: 'a' }))).length, 50)
})

test('neutral tools: questions and plan mode stay out of the timeline', () => {
  for (const n of ['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'question', 'TodoWrite', 'todowrite', 'update_plan', 'ToolSearch']) assert.ok(isNeutralTool(n), n)
  for (const n of ['Write', 'Bash', 'questions', 'ask']) assert.ok(!isNeutralTool(n), n)
})

// --- Claude: plan mode -------------------------------------------------------------------------------------------

test('plan argv: --permission-mode plan with the prompt flags at every level', () => {
  for (const level of ['ask', 'edits', 'full'] as const) {
    const a = claudeArgs({ model: 'haiku', level, systemPrompt: '', nativeId: 'U', started: false, plan: true })
    const i = a.indexOf('--permission-mode')
    assert.deepEqual(a.slice(i, i + 4), ['--permission-mode', 'plan', ...CLAUDE_PROMPT_FLAGS], level)
    assert.equal(a.filter((x) => x === '--permission-mode').length, 1)
  }
  assert.ok(!claudeArgs({ model: 'haiku', level: 'full', systemPrompt: '', nativeId: 'U', started: false }).includes('plan'))
})

test('claude-plan: ExitPlanMode is answered by the adapter (deny with the note), the plan shows once, nothing acts', async () => {
  const c = await openOn(claude, ['claude-plan'], { plan: true })
  assert.deepEqual(c.s.spawned.plan, true)
  await c.s.send(turn('Planeje criar a.txt com o texto oi. Não crie ainda.', { plan: true }))
  const end = await c.wait('end')
  assert.equal(end.outcome, 'completed')
  assert.deepEqual(c.of('request'), [], 'never an attention')
  const spawn = c.inlog().find((e) => e.kind === 'spawn') as { argv: string[] }
  assert.deepEqual(spawn.argv.slice(spawn.argv.indexOf('--permission-mode'), spawn.argv.indexOf('--permission-mode') + 4),
    ['--permission-mode', 'plan', ...CLAUDE_PROMPT_FLAGS])
  const plan = recLines('claude-plan').events.flatMap((e) => {
    const m = 'line' in e && e.dir === 'out' ? JSON.parse(e.line) : null
    return m?.type === 'control_request' && m.request?.tool_name === 'ExitPlanMode' ? [String(m.request.input.plan).trim()] : []
  })[0]!
  assert.ok(plan.startsWith('# Plano'))
  assert.equal(c.text().split(plan).length - 1, 1, 'the plan text exactly once')
  assert.match(c.text(), /^# Plano[\s\S]*\n\nO plano está pronto/, 'the model\'s own words follow after a blank line')
  const reply = c.sent().find((m) => m.type === 'control_response')!.response
  assert.deepEqual(reply.response, { behavior: 'deny', message: PLAN_NOTE })
  assert.ok(c.of('tool').every((t) => t.kind === 'read'), 'the plan file write and ExitPlanMode act on nothing')
  assert.ok(c.of('tool').some((t) => t.name === 'ExitPlanMode' && t.phase === 'end' && t.denied))
  assert.ok(!fs.existsSync(path.join(c.dir, 'a.txt')))
  // Asked for haiku, billed on sonnet: usage names the model that really answered, with the reported cost.
  assert.deepEqual([c.of('usage')[0]!.usage.model, c.of('usage')[0]!.usage.costUsd], ['claude-sonnet-5-5', 0.073642])
})

// --- Claude: a real Write, todos -------------------------------------------------------------------------------

test('claude-edit-file: Write is a file change; FAKE_FS leaves the file the real CLI wrote', async () => {
  const rec = recLines('claude-edit-file').events.filter((e) => e.dir === 'out')
  const at = rec.findIndex((e) => 'line' in e && /"tool_result"/.test(e.line)) + 1 // the file exists once its result is out
  const c = await openOn(claude, [{ recording: 'claude-edit-file', env: { FS: fakeFs([{ at, write: { 'a.txt': 'oi' } }]) } }], { level: 'edits' })
  await c.s.send(turn('Crie a.txt com o texto oi.', { level: 'edits' }))
  const end = await c.wait('end')
  assert.equal(end.outcome, 'completed')
  const write = c.of('tool').filter((t) => t.name === 'Write')
  assert.deepEqual(write.map((t) => [t.phase, t.kind, t.ok]), [['start', 'file_change', undefined], ['start', 'file_change', undefined], ['end', 'file_change', true]])
  assert.match(write[1]!.summary ?? '', /a\.txt$/) // the recording's path is sanitized to <cwd>\a.txt
  assert.equal(fs.readFileSync(path.join(c.dir, 'a.txt'), 'utf8'), 'oi')
})

test('claude-todos: the tested CLI offers no task tool in -p (only ToolSearch, a read); TodoWrite input maps to todos', async () => {
  const c = await openOn(claude, ['claude-todos'])
  await c.s.send(turn('Faça uma lista de 3 tarefas curtas (a, b, c) com a sua ferramenta de tarefas e marque a primeira como feita. Não faça mais nada.'))
  await c.wait('end')
  assert.deepEqual([...new Set(c.of('tool').map((t) => `${t.name}:${t.kind}`))], ['ToolSearch:read'])
  assert.deepEqual(c.of('todos'), [])
  // TodoWrite (older and newer CLIs): its whole input becomes the turn's list.
  const todo = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tw1', name: 'TodoWrite', input: { todos: [
    { content: 'a', status: 'completed', activeForm: 'A' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] } }] } }
  const bin: Bin = { command: process.execPath, args: ['-e', `process.stdin.once('data',()=>{console.log(${JSON.stringify(JSON.stringify(todo))});
    console.log(${JSON.stringify(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }))})})`, '--'] }
  const d = await openOn(claude, bin)
  await d.s.send(turn('x'))
  const t = await d.wait('todos')
  assert.deepEqual(t.items, [{ text: 'a', state: 'done' }, { text: 'b', state: 'active' }, { text: 'c', state: 'pending' }])
})

// --- through the engine: routing, acted_outward, INLOG -----------------------------------------------------------

const agentOf = (te: TestEngine) => row(te, `SELECT * FROM turns ORDER BY rowid DESC LIMIT 1`)

test('engine: a native steer between tool steps: one turn, both delivered, the line once (rule 2)', async () => {
  await run({ recordings: { claude: ['claude-steer-tool'] } }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode `sleep 4 && echo a` e depois diga fim.' }))
    await until(() => (JSON.parse(agentOf(te)?.open_tools ?? '[]') as unknown[]).length > 0, 'tool open')
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Diga também: B', mode: 'steer' }))
    await until(() => lastTurn(te).state === 'completed', 'turn completed')
    await te.idle()
    assert.equal(rows(te, 'SELECT 1 FROM turns').length, 1)
    assert.deepEqual(rows(te, `SELECT state FROM deliveries ORDER BY created_at, rowid`).map((d) => d.state), ['done', 'done'])
    assert.equal(userLines(te).filter((u) => u.message?.content === 'Diga também: B').length, 1)
    assert.ok(rows(te, 'SELECT count(*) n FROM sends GROUP BY delivery_id, session_id').every((r) => r.n === 1))
    assert.match(row(te, `SELECT text FROM messages WHERE author = 'agent'`).text, /fim[\s\S]*B/)
  })
})

test('engine: steer then stop: the steer goes back to the queue held "stopped"; Retomar fila sends it as the next turn', async () => {
  await run({ recordings: { claude: ['claude-steer-then-stop'] } }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode `sleep 3 && echo a` e depois diga fim.' }))
    await until(() => (JSON.parse(agentOf(te)?.open_tools ?? '[]') as unknown[]).length > 0, 'tool open')
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Diga também: B', mode: 'steer' }))
    await until(() => row(te, `SELECT state FROM deliveries WHERE message_id = 'm2'`).state === 'running', 'steer taken')
    accepted(te.cmd('turn.stop', { turnId: lastTurn(te).id }))
    await until(() => lastTurn(te).state === 'interrupted', 'stopped')
    await te.idle()
    const d2 = row(te, `SELECT * FROM deliveries WHERE message_id = 'm2'`)
    assert.deepEqual([d2.state, d2.hold_reason, d2.turn_id], ['queued', 'stopped', null])
    assert.equal(row(te, `SELECT state FROM deliveries WHERE message_id = 'm1'`).state, 'interrupted')
    assert.equal(rows(te, `SELECT 1 FROM sends WHERE delivery_id = ?`, d2.id).length, 0, 'never reached the model')
    accepted(te.cmd('queue.resume', { conversationId: 'c1' }))
    await until(() => row(te, `SELECT state FROM deliveries WHERE message_id = 'm2'`).state === 'done', 'resent and answered')
    await te.idle()
    assert.equal(rows(te, 'SELECT 1 FROM turns').length, 2, 'the cancelled run never became a turn')
  })
})

test('engine: work Claude left in the background ends after the turn: what ended and its answer are in the chat, as a turn of its own', async () => {
  await run({ recordings: { claude: ['claude-background'] } }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode em segundo plano.' }))
    await until(() => rows(te, `SELECT 1 FROM turns WHERE state = 'completed'`).length === 2, 'both turns')
    await te.idle()
    assert.deepEqual(rows(te, 'SELECT author, kind, text, meta FROM messages ORDER BY rowid').map((m) => [m.author, m.kind, m.kind === 'notice' ? JSON.parse(m.meta) : m.text]), [
      ['person', 'text', 'Rode em segundo plano.'], ['agent', 'text', 'começou'],
      ['system', 'notice', { code: 'background', params: { what: 'Sleep 6 seconds then echo pronto' } }], ['agent', 'text', 'terminou']])
    assert.deepEqual(rows(te, 'SELECT state FROM deliveries ORDER BY rowid').map((d) => d.state), ['done', 'done'])
    assert.equal(userLines(te).length, 1, 'nothing was sent for it')
    assert.equal(rows(te, 'SELECT 1 FROM usage WHERE cost_usd > 0').length, 2, 'and it is counted')
  })
})

test('engine: a command Codex left running says in the chat that it ended or failed, with no turn for it; one of a stopped turn says nothing', async () => {
  const dir = tempDir('codex-left-')
  dirs.push(dir)
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const item = (method: string, n: number, run: string, exitCode = 0) => ev('out', { method, params: { threadId: 'th1', turnId: `tu${n}`, item: { type: 'commandExecution',
    id: `c${n}-${run}`, command: `pwsh -NoProfile -Command '${run}'`, cwd: '/w', ...(method === 'item/completed' ? { status: exitCode ? 'failed' : 'completed', exitCode } : { status: 'inProgress' }) } } })
  const over = (n: number, status: string) => ev('out', { method: 'turn/completed', params: { threadId: 'th1', turn: { id: `tu${n}`, status } } })
  const file = path.join(dir, 'script.jsonl')
  fs.writeFileSync(file, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }), item('item/started', 1, 'npm test'), over(1, 'interrupted'),
    ev('in', { id: 5, method: 'turn/start' }), ev('out', { id: 5, result: { turn: { id: 'tu2' } } }), item('item/started', 2, 'npm run build'), item('item/started', 2, 'npm run lint'), over(2, 'completed'),
    item('item/completed', 1, 'npm test'), item('item/completed', 2, 'npm run build'), item('item/completed', 2, 'npm run lint', 1),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  await run({ recordings: { codex: [file] } }, async (te) => {
    await chat(te, { agent: { provider: 'codex', model: 'gpt-6-luna' } })
    for (const [m, state] of [['m1', 'interrupted'], ['m2', 'completed']] as const) {
      accepted(te.cmd('message.send', { conversationId: 'c1', messageId: m, text: 'Rode em segundo plano.' }))
      await until(() => rows(te, `SELECT 1 FROM turns WHERE state = '${state}'`).length === 1, state)
      await te.idle()
    }
    const told = () => rows(te, `SELECT meta FROM messages WHERE kind = 'notice'`).map((m) => JSON.parse(m.meta)).filter((m) => m.code.startsWith('background'))
    await until(() => told().length > 1, 'what ended')
    assert.deepEqual(told(), [{ code: 'background', params: { what: 'npm run build' } }, { code: 'backgroundFailed', params: { what: 'npm run lint' } }])
    assert.equal(rows(te, 'SELECT 1 FROM turns').length, 2, 'nothing is spent on it')
  })
})

test('engine: a plan turn spawns in plan mode, keeps acted_outward 0 and stores no attention', async () => {
  await run({ recordings: { claude: ['claude-plan'] } }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Planeje criar a.txt com o texto oi. Não crie ainda.', plan: true }))
    await until(() => lastTurn(te).state === 'completed', 'plan turn done')
    await te.idle()
    const t = lastTurn(te)
    assert.deepEqual([t.plan, t.acted_outward], [1, 0])
    assert.equal(rows(te, 'SELECT 1 FROM attention').length, 0)
    const spawn = te.inlog().find((e) => e.kind === 'spawn') as { argv: string[] }
    assert.ok(spawn.argv.join(' ').includes(['--permission-mode', 'plan', ...CLAUDE_PROMPT_FLAGS].join(' ')))
    assert.match(row(te, `SELECT text FROM messages WHERE author = 'agent'`).text, /^# Plano/)
  })
})

test('engine: Implementar after a plan respawns without plan mode, resuming the same session', async () => {
  await run({ recordings: { claude: ['claude-plan', 'claude-resume'] } }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Planeje criar a.txt com o texto oi. Não crie ainda.', plan: true }))
    await until(() => lastTurn(te).state === 'completed', 'plan turn done')
    await te.idle()
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Implemente o plano.' }))
    await until(() => rows(te, `SELECT 1 FROM turns WHERE state = 'completed'`).length === 2, 'second turn done')
    await te.idle()
    const [a, b] = te.inlog().filter((e) => e.kind === 'spawn') as { argv: string[] }[]
    assert.ok(a!.argv.includes('plan') && !b!.argv.includes('plan'))
    assert.equal(b!.argv[b!.argv.indexOf('--resume') + 1], a!.argv[a!.argv.indexOf('--session-id') + 1])
    assert.deepEqual(rows(te, 'SELECT plan FROM turns ORDER BY rowid').map((t) => t.plan), [1, 0])
  })
})

test('engine: a question turn: attention with questions, answered with 1 choice, acted_outward 0', async () => {
  await run({ recordings: { claude: ['claude-ask-question'] } }, async (te) => {
    await chat(te)
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Use a ferramenta AskUserQuestion para me perguntar qual cor eu prefiro, com as opções Azul e Verde. Depois diga só a cor escolhida.' }))
    await until(() => rows(te, `SELECT 1 FROM attention WHERE state = 'pending'`).length === 1, 'question pending')
    const a = row(te, 'SELECT * FROM attention')
    assert.equal(a.kind, 'question')
    assert.deepEqual(JSON.parse(a.detail).questions.map((q: { text: string }) => q.text), ['Qual cor você prefere?'])
    accepted(te.cmd('attention.answer', { attentionId: a.id, decision: 'allow', answers: [{ id: '0', choices: ['Verde'] }] }))
    await until(() => lastTurn(te).state === 'completed', 'answered turn done')
    await te.idle()
    assert.equal(lastTurn(te).acted_outward, 0)
    const reply = te.inlog().flatMap((e) => (e.kind === 'in' ? [JSON.parse(e.line)] : [])).find((m) => m.type === 'control_response')
    assert.deepEqual(reply.response.response.updatedInput.answers, { 'Qual cor você prefere?': 'Verde' })
  })
})

// --- OpenCode --------------------------------------------------------------------------------------------------

test('opencode config: questions allowed at ask and edits (full allows everything)', () => {
  assert.equal(JSON.parse(opencodeConfig('ask')).permission.question, 'allow')
  assert.equal(JSON.parse(opencodeConfig('edits')).permission.question, 'allow')
  assert.equal(JSON.parse(opencodeConfig('full')).permission, 'allow')
})

test('opencode-serve-question: question.asked is a question request; the reply posts one label list per question', async () => {
  const c = await openOn(opencode as typeof claude, ['opencode-serve-question'], { model: 'opencode/deepseek-v4.1-flash-free' })
  await c.s.send(turn('Use a ferramenta question para me perguntar qual cor eu prefiro, com as opções Azul e Verde. Depois diga só a cor escolhida.'))
  const req = await c.wait('request')
  assert.equal(req.kind, 'question')
  assert.deepEqual(req.questions, [{ id: '0', header: 'Cor preferida', text: 'Qual cor você prefere?', multi: false,
    options: [{ label: 'Azul', description: 'Prefiro azul' }, { label: 'Verde', description: 'Prefiro verde' }] }])
  assert.ok(req.toolId)
  await c.s.answer(req.id, { allow: true, answers: [{ id: '0', choices: ['Verde'] }] })
  const reply = c.inlog().find((e) => e.kind === 'req' && /\/question\/.+\/reply$/.test(e.path)) as { path: string; body: unknown }
  assert.equal(reply.path, `/question/${req.id}/reply`)
  assert.deepEqual(reply.body, { answers: [['Verde']] })
  assert.ok(c.of('tool').every((t) => t.kind === 'read'))
})

test('opencode: a plan turn goes to the plan agent; other prompts name no agent', async () => {
  const c = await openOn(opencode as typeof claude, ['opencode-serve-plan'], { model: 'opencode/deepseek-v4.1-flash-free' })
  await c.s.send(turn('Planeje criar a.txt com o texto oi. Não crie ainda.', { plan: true }))
  await until(() => c.inlog().some((e) => e.kind === 'req' && e.path.endsWith('/prompt_async')), 'prompt sent')
  const prompts = c.inlog().filter((e) => e.kind === 'req' && e.path.endsWith('/prompt_async')) as { body: Record<string, unknown> }[]
  assert.equal(prompts[0]!.body.agent, 'plan')
  const plain = await openOn(opencode as typeof claude, ['opencode-serve-turn'], { model: 'opencode/deepseek-v4.1-flash-free' })
  await plain.s.send(turn('Responda só: ok'))
  await until(() => plain.inlog().some((e) => e.kind === 'req' && e.path.endsWith('/prompt_async')), 'prompt sent')
  const body = (plain.inlog().find((e) => e.kind === 'req' && e.path.endsWith('/prompt_async')) as { body: Record<string, unknown> }).body
  assert.ok(!('agent' in body))
})

// --- Codex: questions (scripted) and steer shape -------------------------------------------------------------

const FAKE = fileURLToPath(new URL('./fake-cli.js', import.meta.url))
const knob = (k: string) => `${BRAND.envPrefix}_FAKE_${k}`

test('codex questions: requestUserInput normalized; the reply is {[id]: {answers}} (generated types)', () => {
  const p: P.ToolRequestUserInputParams = { threadId: 'th', turnId: 'tu', itemId: 'it', isBlocking: true, autoResolutionMs: null, questions: [
    { id: 'color', header: 'Cor', question: 'Qual cor?', isOther: false, isSecret: false, options: [{ label: 'Azul', description: 'a' }, { label: 'Verde', description: 'v' }] },
    { id: 'name', header: 'Nome', question: 'Seu nome?', isOther: true, isSecret: false, options: null }] }
  assert.deepEqual(codexQuestions(p), [
    { id: 'color', header: 'Cor', text: 'Qual cor?', multi: false, options: [{ label: 'Azul', description: 'a' }, { label: 'Verde', description: 'v' }] },
    { id: 'name', header: 'Nome', text: 'Seu nome?', multi: false, options: [] }])
  const yes: P.ToolRequestUserInputResponse = codexAnswers(p, { allow: true, answers: [{ id: 'color', choices: ['Verde'] }, { id: 'name', choices: [], text: 'Ana' }] })
  assert.deepEqual(yes, { answers: { color: { answers: ['Verde'] }, name: { answers: ['Ana'] } } })
  assert.deepEqual(codexAnswers(p, { allow: false, answers: [{ id: 'color', choices: ['Verde'] }] }), { answers: { color: { answers: [] }, name: { answers: [] } } })
})

test('codex: a question over app-server reaches the app and the answer goes back (scripted)', async () => {
  const dir = tempDir('codex-q-')
  dirs.push(dir)
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const questions = [{ id: 'color', header: 'Cor', question: 'Qual cor?', isOther: false, isSecret: false, options: [{ label: 'Azul', description: '' }, { label: 'Verde', description: '' }] }]
  const file = path.join(dir, 'script.jsonl')
  fs.writeFileSync(file, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    ev('out', { id: 0, method: 'item/tool/requestUserInput', params: { threadId: 'th1', turnId: 'tu1', itemId: 'q1', isBlocking: true, autoResolutionMs: null, questions } }),
    ev('in', { id: 0, result: {} }),
    ev('in', { id: 5, method: 'turn/steer' }), ev('out', { id: 5, result: { turnId: 'tu1' } }),
    ev('out', { method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'completed', error: null } } }),
    { dir: 'in', dt: 0, eof: true }, { kind: 'exit', code: 0, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  const inlogFile = path.join(dir, 'inlog.jsonl')
  const events: ProviderEvent[] = []
  const s = await codex.open({ sessionRowId: 's1', started: false, cwd: dir, level: 'ask', systemPrompt: '', env: process.env, secrets: new Set(),
    bin: { command: process.execPath, args: [FAKE], env: { [knob('RECORDING')]: file, [knob('INLOG')]: inlogFile } } }, (e) => events.push(e))
  live.push(s)
  const t = turn('ok')
  await s.send(t)
  await until(() => events.some((e) => e.t === 'request'), 'question')
  const req = events.find((e) => e.t === 'request') as Ev<'request'>
  assert.deepEqual([req.kind, req.questions?.[0]?.id, req.toolId], ['question', 'color', 'q1'])
  await s.answer(req.id, { allow: true, answers: [{ id: 'color', choices: ['Verde'] }] })
  await s.steer!({ ...t, deliveryIds: ['d2'], text: 'Diga também: B' })
  await until(() => events.some((e) => e.t === 'end'), 'end')
  const sent = readInlog(inlogFile).flatMap((e) => (e.kind === 'in' ? [JSON.parse(e.line)] : []))
  assert.deepEqual(sent.find((m) => m.id === 0 && !m.method).result, { answers: { color: { answers: ['Verde'] } } })
  const steer: P.TurnSteerParams = sent.find((m) => m.method === 'turn/steer').params
  assert.deepEqual(steer, { threadId: 'th1', expectedTurnId: 'tu1', clientUserMessageId: 'd2', input: [{ type: 'text', text: 'Diga também: B', text_elements: [] }] })
})

test('codex: a steer that gets no answer (the process went away) is a network failure, never a provider refusal', async () => {
  const dir = tempDir('codex-s-')
  dirs.push(dir)
  const ev = (d: 'in' | 'out', m: object) => ({ dir: d, dt: 0, line: JSON.stringify(m) })
  const file = path.join(dir, 'script.jsonl')
  fs.writeFileSync(file, [
    { kind: 'header', cli: 'codex', cliVersion: 'test', model: 'm', recordedAt: '2026-01-01', transport: 'stdio', args: ['app-server'], scenario: 'script', notes: 'synthetic' },
    ev('in', { id: 1, method: 'initialize' }), ev('out', { id: 1, result: {} }), ev('in', { method: 'initialized' }),
    ev('in', { id: 2, method: 'model/list' }), ev('out', { id: 2, result: { data: [] } }),
    ev('in', { id: 3, method: 'thread/start' }), ev('out', { id: 3, result: { thread: { id: 'th1' } } }),
    ev('in', { id: 4, method: 'turn/start' }), ev('out', { id: 4, result: { turn: { id: 'tu1' } } }),
    ev('in', { id: 5, method: 'turn/steer' }), { kind: 'exit', code: 1, signal: null },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  const events: ProviderEvent[] = []
  const s = await codex.open({ sessionRowId: 's1', started: false, cwd: dir, level: 'ask', systemPrompt: '', env: process.env, secrets: new Set(),
    bin: { command: process.execPath, args: [FAKE], env: { [knob('RECORDING')]: file } } }, (e) => events.push(e))
  live.push(s)
  const t = turn('ok')
  await s.send(t)
  await until(() => events.some((e) => e.t === 'ack'), 'ack')
  await assert.rejects(s.steer!({ ...t, deliveryIds: ['d2'], text: 'B' }), (e: { class: string; source: string }) =>
    e.class === 'network' && e.source === 'status')
})

test('codex: a real question arrives as text (no request_user_input in Default mode); a real steer joins the turn', async () => {
  const q = await openOn(codex as typeof claude, ['codex-question'], { model: 'gpt-5.6-luna' })
  await q.s.send(turn('Antes de responder, use a ferramenta request_user_input para me perguntar qual cor prefiro (Azul ou Verde). Depois responda só a cor.'))
  assert.equal((await q.wait('end')).outcome, 'completed')
  assert.deepEqual(q.of('request'), [], 'codex 0.166 refuses the tool in Default mode: no card, nothing to answer')
  assert.match(q.text(), /Azul ou Verde\?$/)
  assert.ok(!q.sent().some((m) => m.id !== undefined && !m.method && m.result), 'no server request was answered')
  const st = await openOn(codex as typeof claude, ['codex-steer'], { model: 'gpt-5.6-luna' })
  const t = turn('Conte de 1 a 50, um por linha.')
  await st.s.send(t)
  await st.wait('text')
  await st.s.steer!({ ...t, deliveryIds: ['d2'], text: 'Pare e diga só: B' })
  assert.equal((await st.wait('end')).outcome, 'completed')
  assert.match(st.text(), /^1\n2\n[\s\S]*\n50\n\nB$/)
  const steer: P.TurnSteerParams = st.sent().find((m) => m.method === 'turn/steer')!.params
  assert.deepEqual([steer.clientUserMessageId, steer.input], ['d2', [{ type: 'text', text: 'Pare e diga só: B', text_elements: [] }]])
})
