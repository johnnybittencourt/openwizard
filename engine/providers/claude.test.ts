import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import type { Bin, OpenOpts, ProviderEvent, ProviderSession, Usage } from '../model.js'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { accountHome } from '../store.js'
import { accepted, alive, chat, fakeBins, lastTurn, readInlog, recordingPath, row, rows, run, spawns, tempDir, until, type FakeSpawn } from '../testkit.js'
import { elicitCard } from './elicit.js'
import { redact } from '../redact.js'
import { CANCEL_NOTE, claude, claudeArgs, claudeRateLimitWindows, claudeWindows, CLAUDE_PROMPT_FLAGS, refusedWith } from './claude.js'

test('claudeWindows: 0..1 utilization becomes percent; unknown windows and out-of-range values are dropped', () => {
  assert.deepEqual(claudeWindows({ five_hour: { utilization: 0.42, resetsAt: 1793322000 }, seven_day: { utilization: 1793322000 },
    weird: { utilization: 0.5 } }), [{ mins: 300, usedPercent: 42, resetsAt: 1793322000000 }])
  assert.deepEqual(claudeWindows(undefined), [])
  assert.equal(claudeWindows({ five_hour: { utilization: 1.04 } })[0]?.usedPercent, 100, 'extra usage: full')
  assert.deepEqual(claudeRateLimitWindows({ rateLimitType: 'five_hour', utilization: 0.35, resetsAt: '2027-01-01T05:00:00.000Z' }),
    [{ mins: 300, usedPercent: 35, resetsAt: Date.parse('2027-01-01T05:00:00.000Z') }])
  assert.equal(claudeRateLimitWindows({ rateLimitType: 'five_hour', utilization: 1.04 })[0]?.usedPercent, 100)
  assert.deepEqual(claudeRateLimitWindows({ rateLimitType: 'five_hour', utilization: 2.5 }), [])
})

const dirs: string[] = []
const open: ProviderSession[] = []
after(async () => {
  await Promise.all(open.map((s) => s.close()))
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** Opens the adapter on a fake CLI fed from recordings (each spawn takes the next one) or on a given bin. */
async function openOn(src: FakeSpawn[] | Bin, o: Partial<OpenOpts> = {}) {
  const dir = tempDir('claude-test-')
  dirs.push(dir)
  let bin: Bin
  if (Array.isArray(src)) {
    const fake = fakeBins(dir, path.join(dir, 'inlog.jsonl'))
    fake.push('claude', ...src)
    bin = fake.bins.claude
  } else bin = src
  const events: ProviderEvent[] = []
  const s = await claude.open({ sessionRowId: 's1', nativeId: randomUUID(), started: false, cwd: dir, model: 'haiku', level: 'ask',
    systemPrompt: '', env: process.env, bin, secrets: new Set(), ...o }, (e) => events.push(e))
  open.push(s)
  const until = async (pred: (e: ProviderEvent) => boolean, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
      const e = events.find(pred)
      if (e) return e
    }
    throw new Error(`timeout; got ${JSON.stringify(short(events))}`)
  }
  const ended = (n = 1) => until(() => events.filter((e) => e.t === 'end' || e.t === 'exit').length >= n)
  return { s, events, until, ended, dir }
}
const turn = (text: string) => ({ turnId: randomUUID(), deliveryIds: ['d1'], text, level: 'ask' as const })
/** Non-signal events as short strings; adjacent text deltas joined. */
const short = (es: ProviderEvent[]) => joinText(es.filter((e) => e.t !== 'signal')).map((e) =>
  e.t === 'text' ? `text:${e.delta}` : e.t === 'end' ? `end:${e.outcome}${e.failure ? ':' + e.failure.class : ''}`
  : e.t === 'tool' ? `tool:${e.phase}:${e.name}:${e.kind}${e.ok === undefined ? '' : ':' + e.ok}` : e.t)
const joinText = (es: ProviderEvent[]) => es.reduce<ProviderEvent[]>((a, e) => {
  const last = a.at(-1)
  if (e.t === 'text' && last?.t === 'text') a[a.length - 1] = { t: 'text', delta: last.delta + e.delta }
  else a.push(e)
  return a
}, [])
const usage = (es: ProviderEvent[]) => (es.find((e) => e.t === 'usage') as { usage: Usage } | undefined)?.usage
/** A stand-in CLI: waits for one stdin line, prints `out` lines and stderr, exits with `code`. */
const script = (out: object[], code = 0, err = ''): Bin => ({ command: process.execPath, args: ['-e',
  `process.stdin.once('data',()=>{${out.map((o) => `console.log(${JSON.stringify(JSON.stringify(o))});`).join('')}process.stderr.write(${JSON.stringify(err)},()=>process.exit(${code}))})`, '--'] })

test('claudeArgs: production argv per level, session flag, prompt only when set', () => {
  const base = { model: 'haiku', systemPrompt: '', nativeId: 'U', started: false } as const
  const ask = claudeArgs({ ...base, level: 'ask' })
  assert.deepEqual(ask.slice(0, 9), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages', '--model'])
  assert.deepEqual(ask.slice(ask.indexOf('--permission-mode'), ask.indexOf('--permission-mode') + 4), ['--permission-mode', 'manual', ...CLAUDE_PROMPT_FLAGS])
  assert.deepEqual(ask.slice(-2), ['--session-id', 'U'])
  assert.ok(!ask.includes('--append-system-prompt') && !ask.includes('--effort') && !ask.includes('--bare'))
  const edits = claudeArgs({ ...base, level: 'edits' })
  assert.equal(edits[edits.indexOf('--permission-mode') + 1], 'acceptEdits')
  const full = claudeArgs({ ...base, level: 'full', started: true, systemPrompt: 'Seja breve.', effort: 'low', model: '' })
  assert.equal(full[full.indexOf('--permission-mode') + 1], 'bypassPermissions')
  assert.ok(!full.includes(CLAUDE_PROMPT_FLAGS[0]!))
  assert.deepEqual(full.slice(-4), ['--append-system-prompt', 'Seja breve.', '--resume', 'U'])
  assert.equal(full[full.indexOf('--model') + 1], 'sonnet')
  assert.equal(full[full.indexOf('--effort') + 1], 'low')
  const lent = claudeArgs({ ...base, level: 'ask', lent: true })
  assert.deepEqual(lent.slice(lent.indexOf('--safe-mode'), lent.indexOf('--safe-mode') + 3), ['--safe-mode', '--tools', 'AskUserQuestion,ExitPlanMode'], 'lent to another project: nothing that acts or reads')
  assert.ok(!ask.includes('--safe-mode') && !ask.includes('--tools'))
})

test('claude-turn: ack by our uuid, session, text, reported usage, end', async () => {
  const { s, events, ended } = await openOn(['claude-turn'])
  await s.send(turn('Responda só: ok'))
  await ended()
  assert.deepEqual(short(events), ['ack', 'session', 'text:ok', 'usage', 'end:completed'])
  assert.deepEqual(usage(events), { input: 2, output: 4, cacheRead: 18608, cacheWrite: 12424, costUsd: 0.00267308, costBasis: 'reported',
    contextTokens: 31034, contextWindow: 1_000_000, cacheTtlMs: 3_600_000, model: 'claude-haiku-5-5' })
  await s.close()
})

test('claude-two-turns: one process, one ack and one end per turn', async () => {
  const { s, events, ended } = await openOn(['claude-two-turns'])
  const pid = s.pid
  await s.send(turn('Responda só: um'))
  await ended(1)
  await s.send(turn('Responda só: dois'))
  await ended(2)
  assert.equal(s.pid, pid)
  assert.deepEqual(short(events), ['ack', 'session', 'text:um', 'usage', 'end:completed', 'ack', 'session', 'text:dois', 'usage', 'end:completed'])
  // total_cost_usd is the running total: each turn costs only its own step.
  const costs = events.filter((e) => e.t === 'usage').map((e) => (e as { usage: Usage }).usage.costUsd!)
  assert.deepEqual(costs.map((c) => +c.toFixed(8)), [0.0022392, 0.00033071])
  await s.close()
})

test('claude-interrupt: interrupt ack is not the end; interrupted turn keeps stream usage', async () => {
  const { s, events, until, ended } = await openOn(['claude-interrupt'])
  await s.send(turn('Conte de 1 a 300'))
  await until((e) => e.t === 'text')
  await s.interrupt()
  await ended()
  assert.deepEqual(short(events), ['ack', 'session', 'text:um', 'interruptAck', 'usage', 'end:interrupted'])
  const u = usage(events)!
  assert.equal(u.costBasis, 'estimated')
  assert.ok(u.cacheRead! > 0 && u.cacheWrite! > 0, JSON.stringify(u))
  await s.close()
})

test('claude-interrupt-then-send: the process survives an interrupt and takes the next turn', async () => {
  const { s, events, until, ended } = await openOn(['claude-interrupt-then-send'])
  const pid = s.pid
  await s.send(turn('Conte de 1 a 300'))
  await until((e) => e.t === 'text')
  await s.interrupt()
  await ended(1)
  await s.send(turn('Responda só: ok'))
  await ended(2)
  assert.equal(s.pid, pid)
  assert.deepEqual(short(events).slice(-5), ['ack', 'session', 'text:ok', 'usage', 'end:completed'])
  await s.close()
})

for (const allow of [false, true])
  test(`claude-approval-${allow ? 'allow' : 'deny'}: can_use_tool becomes a request; the answer reaches the CLI`, async () => {
    const { s, events, until, ended, dir } = await openOn([`claude-approval-${allow ? 'allow' : 'deny'}`])
    await s.send(turn('mkdir'))
    const req = (await until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
    assert.equal(req.kind, 'approval')
    assert.match(req.summary, /^Bash: .*mkdir teste-oi/)
    await s.answer(req.id, { allow, ...(!allow && { note: 'Use outro nome' }) })
    await ended()
    const reply = readInlog(path.join(dir, 'inlog.jsonl')).flatMap((e) => (e.kind === 'in' ? [JSON.parse(e.line)] : [])).find((m) => m.type === 'control_response').response.response
    assert.deepEqual([reply.behavior, reply.message], allow ? ['allow', undefined] : ['deny', refusedWith('Use outro nome')]) // the person's words, not the tool's error
    const seq = short(events).filter((x) => !x.startsWith('text:'))
    // The start comes at once (never under-count); a denied tool is taken back at its end.
    assert.deepEqual(seq, ['ack', 'session', 'tool:start:Bash:command', 'tool:start:Bash:command', 'request', `tool:end:Bash:command:${allow}`, 'usage', 'end:completed'])
    assert.equal((events.find((e) => e.t === 'tool' && e.phase === 'end') as { undoOutward?: true }).undoOutward, allow ? undefined : true)
    assert.equal((events.at(-1) as { permissionDenials?: number }).permissionDenials, allow ? 0 : 1)
    await s.close()
  })

test('a request the CLI withdraws is told once: an approval and a question; an unknown id is only a sign of life', async () => {
  const ask = (request_id: string, tool_name: string, input: object) => ({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name, input, tool_use_id: `t-${request_id}` } })
  const gone = (request_id: string) => ({ type: 'control_cancel_request', request_id })
  const { s, events, ended } = await openOn(script([ask('r1', 'Bash', { command: 'ls' }), gone('r1'), gone('r1'), gone('zz'),
    ask('r2', 'AskUserQuestion', { questions: [{ question: 'Cor?', options: [{ label: 'Verde' }] }] }), gone('r2')]))
  await s.send(turn('oi'))
  await ended()
  assert.deepEqual(events.flatMap((e) => (e.t === 'request' || e.t === 'requestGone' ? [`${e.t}:${e.id}`] : [])), ['request:r1', 'requestGone:r1', 'request:r2', 'requestGone:r2'])
})

test('an answer that comes after the CLI withdrew the request, or a second one, is not written; every request still open gets its own', async () => {
  const ask = (request_id: string | number, tool_name: string, input: object) => ({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name, input } })
  const gone = (request_id: string) => ({ type: 'control_cancel_request', request_id })
  const color = { questions: [{ question: 'Cor?', options: [{ label: 'Verde' }] }] }
  const asks = [ask('r1', 'Bash', { command: 'ls' }), gone('r1'), ask('q1', 'AskUserQuestion', color), gone('q1'), ask('q2', 'AskUserQuestion', color), ask(7, 'Bash', { command: 'pwd' })]
  // Asks at the first message, copies every answer it gets to stderr and ends at the second message.
  const { s, until } = await openOn({ command: process.execPath, args: ['-e', `let n = 0
    require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
      if (JSON.parse(l).type === 'control_response') console.error(l)
      else if (n++) process.exit(1)
      else for (const m of ${JSON.stringify(asks)}) console.log(JSON.stringify(m))
    })`, '--'] })
  await s.send(turn('oi'))
  await until((e) => e.t === 'request' && e.id === '7')
  for (const id of ['r1', 'q1', 'q2', 'q2', '7', '7']) await s.answer(id, { allow: true })
  await s.steer!(turn('fim'))
  const exit = (await until((e) => e.t === 'exit')) as Extract<ProviderEvent, { t: 'exit' }>
  const said = exit.stderrTail.trim().split('\n').map((l) => JSON.parse(l).response)
  assert.deepEqual(said.map((r) => [r.request_id, r.response.behavior, r.response.updatedInput]), [['q2', 'deny', undefined], ['7', 'allow', { command: 'pwd' }]])
})

test("a connector's own question reaches the person and goes back as the MCP answer: a yes, a form, a link; what cannot be shown is cancelled", async () => {
  const ask = (request_id: string, more: object) => ({ type: 'control_request', request_id, request: { subtype: 'elicitation', mcp_server_name: 'agenda', message: 'Apagar a reunião?', ...more } })
  const schema = { type: 'object', required: ['titulo', 'dia'], properties: {
    titulo: { type: 'string', title: 'Título', default: 'Reunião' }, dia: { type: 'integer' }, avisar: { type: 'boolean' },
    cor: { type: 'string', enum: ['a', 'b'], enumNames: ['Azul', 'Bege'] }, quem: { type: 'array', items: { anyOf: [{ const: '1', title: 'Ana' }, { const: '2', title: 'Beto' }] } } } }
  const link = `https://agenda.example/entrar?state=eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}` // redaction hides such a code anywhere else
  const asks = [ask('ok', { mode: 'form', requested_schema: { type: 'object', properties: {} } }), ask('no', {}), ask('stop', {}), ask('form', { mode: 'form', requested_schema: schema }),
    ask('url', { mode: 'url', url: link, elicitation_id: 'e1' }), ask('js', { mode: 'url', url: 'javascript:alert(1)' }), ask('who', { mode: 'url', url: 'https://banco.example@mau.example/' }),
    ask('odd', { requested_schema: { type: 'object', properties: { x: { type: 'object' } } } }), ask('gone', {}), { type: 'control_cancel_request', request_id: 'gone' }, ask('last', {})]
  const cli = (level: 'ask' | 'full') => openOn({ command: process.execPath, args: ['-e', `let n = 0
    require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
      if (JSON.parse(l).type === 'control_response') console.error(l)
      else if (n++) process.exit(1)
      else for (const m of ${JSON.stringify(asks)}) console.log(JSON.stringify(m))
    })`, '--'] }, { level })
  const said = async (c: Awaited<ReturnType<typeof cli>>) => {
    await c.s.steer!(turn('fim'))
    const exit = (await c.until((e) => e.t === 'exit')) as Extract<ProviderEvent, { t: 'exit' }>
    return Object.fromEntries(exit.stderrTail.trim().split('\n').map((l) => JSON.parse(l).response).map((r) => [r.request_id, r.response]))
  }
  const c = await cli('ask')
  await c.s.send(turn('oi'))
  await c.until((e) => e.t === 'request' && e.id === 'last')
  const reqs = new Map(c.events.flatMap((e) => (e.t === 'request' ? [[e.id, e] as const] : [])))
  assert.deepEqual([...reqs].map(([id, e]) => `${id}:${e.kind}`), ['ok:approval', 'no:approval', 'stop:approval', 'form:question', 'url:approval', 'gone:approval', 'last:approval'])
  assert.deepEqual(reqs.get('url')!.detail, { tool: 'connector_link', input: { serverName: 'agenda', message: 'Apagar a reunião?', url: link } })
  assert.deepEqual(reqs.get('form')!.questions!.map((q) => [q.field, q.required, q.multi, q.options.map((o) => o.label)]), [['text', true, false, ['Reunião (Recommended)']],
    ['integer', true, false, []], ['boolean', undefined, false, ['true', 'false']], ['choice', undefined, false, ['Azul', 'Bege']], ['choice', undefined, true, ['Ana', 'Beto']]])
  assert.match(reqs.get('form')!.questions![0]!.text, /^Apagar a reunião\?\n\nTítulo$/)
  await c.s.answer('ok', { allow: true })
  await c.s.answer('no', { allow: false })
  await c.s.answer('stop', { allow: false, cancelled: true })
  await c.s.answer('form', { allow: true, answers: [{ id: '0', choices: ['Reunião (Recommended)'] }, { id: '1', choices: [], text: ' 7 ' }, { id: '2', choices: ['false'] }, { id: '4', choices: ['Beto'] }] })
  await c.s.answer('url', { allow: true })
  await c.s.answer('gone', { allow: true })
  assert.deepEqual(await said(c), { js: { action: 'cancel' }, who: { action: 'cancel' }, odd: { action: 'cancel' }, ok: { action: 'accept', content: {} }, no: { action: 'decline' },
    stop: { action: 'cancel' }, form: { action: 'accept', content: { titulo: 'Reunião', dia: 7, avisar: false, quem: ['2'] } }, url: { action: 'accept' } })
  // Full access answers a plain yes, like every other approval; what only the person can give is still asked.
  const f = await cli('full')
  await f.s.send(turn('oi'))
  await f.until((e) => e.t === 'request' && e.id === 'url')
  assert.deepEqual(f.events.flatMap((e) => (e.t === 'request' ? [e.id] : [])), ['form', 'url'])
  assert.deepEqual((await said(f)).no, { action: 'accept', content: {} })
})

test("a form's option that looks like a key is hidden on the card, and choosing it still sends its value", () => {
  const key = 'ghp_' + 'a'.repeat(36)
  const card = elicitCard({ server: 'x', message: 'Qual?', schema: { type: 'object', properties: { k: { type: 'string', enum: ['outra', key] } } } })!
  const shown = redact(card.questions!)[0]!.options.map((o) => o.label)
  assert.deepEqual(shown, ['outra', '<redacted>'])
  assert.deepEqual(card.reply({ allow: true, answers: [{ id: '0', choices: [shown[1]!] }] }), { action: 'accept', content: { k: key } })
})

test('a cancelled request (stop or steer with the card open) is a deny that says it was no refusal; the tool is not reported denied', async () => {
  const { s, events, until, ended, dir } = await openOn(['claude-approval-deny'])
  await s.send(turn('mkdir'))
  const req = (await until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
  await s.answer(req.id, { allow: false, cancelled: true })
  await ended()
  const wrote = readInlog(path.join(dir, 'inlog.jsonl')).flatMap((e) => (e.kind === 'in' ? [JSON.parse(e.line)] : []))
  assert.deepEqual(wrote.find((m) => m.type === 'control_response').response.response, { behavior: 'deny', message: CANCEL_NOTE })
  const end = events.find((e) => e.t === 'tool' && e.phase === 'end') as Extract<ProviderEvent, { t: 'tool' }>
  assert.deepEqual([end.ok, end.denied, end.undoOutward], [false, undefined, true]) // it never ran, but nobody refused it
})

test('a cancelled question is the same cancel deny (never the skip note); the question tool is not reported denied', async () => {
  const { s, events, until, ended, dir } = await openOn(['claude-ask-question'])
  await s.send(turn('Use a ferramenta AskUserQuestion para me perguntar qual cor eu prefiro, com as opções Azul e Verde. Depois diga só a cor escolhida.'))
  const req = (await until((e) => e.t === 'request')) as Extract<ProviderEvent, { t: 'request' }>
  assert.equal(req.kind, 'question')
  await s.answer(req.id, { allow: false, cancelled: true })
  await ended()
  const wrote = readInlog(path.join(dir, 'inlog.jsonl')).flatMap((e) => (e.kind === 'in' ? [JSON.parse(e.line)] : []))
  assert.deepEqual(wrote.find((m) => m.type === 'control_response').response.response, { behavior: 'deny', message: CANCEL_NOTE })
  const end = events.find((e) => e.t === 'tool' && e.phase === 'end' && e.id === req.toolId) as Extract<ProviderEvent, { t: 'tool' }>
  assert.equal(end.denied, undefined) // the recording's own result follows (it was answered); nobody refused it
})

test('acted_outward: a denied tool never counts as acted outward; an allowed one does', async () => {
  for (const allow of [false, true])
    await run({ recordings: { claude: [`claude-approval-${allow ? 'allow' : 'deny'}`] } }, async (te) => {
      await chat(te)
      te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' })
      await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
      assert.equal(lastTurn(te).acted_outward, 1, 'counted while asking: a crash now never repeats it')
      te.cmd('attention.answer', { attentionId: row(te, 'SELECT id FROM attention').id, decision: allow ? 'allow' : 'deny' })
      await te.idle()
      assert.deepEqual([lastTurn(te).state, lastTurn(te).acted_outward], ['completed', allow ? 1 : 0], allow ? 'allow' : 'deny')
    })
})

test('a tool the CLI may run without asking (Edit at level edits) starts at once: dying mid-Edit still counts it', async () => {
  const edit = { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'E1', name: 'Edit' } } }
  const { s, events, ended } = await openOn(script([edit], 9), { level: 'edits' })
  await s.send(turn('edite'))
  await ended()
  assert.deepEqual(short(events).filter((e) => e.startsWith('tool')), ['tool:start:Edit:file_change'])
})

test('claude-session-lost: resume of an unknown id ends failed{session_lost} without an ack', async () => {
  const { s, events, ended } = await openOn(['claude-session-lost'], { started: true })
  await s.send(turn('ok'))
  await ended()
  assert.deepEqual(short(events), ['end:failed:session_lost'])
})

test('claude-session-in-use: --session-id refused as already in use => resume and resend once', async () => {
  const { s, events, ended } = await openOn(['claude-session-in-use', 'claude-resume'])
  const first = s.pid
  await s.send(turn('Qual foi a minha primeira mensagem?'))
  await ended()
  assert.notEqual(s.pid, first)
  assert.deepEqual(short(events), ['session', 'ack', 'session', 'text:Sua primeira mensagem foi: "Responda só: ok"', 'usage', 'end:completed'])
  await s.close()
})

test('claude-no-login: success+is_error is a failure, classed auth', async () => {
  const { s, events, ended } = await openOn(['claude-no-login'])
  await s.send(turn('ok'))
  await ended()
  assert.deepEqual(short(events), ['ack', 'session', 'end:failed:auth'])
})

test('claude-compact: /compact over stream-json ends completed with the compacted context size', async () => {
  const { s, events, ended } = await openOn(['claude-compact'], { started: true })
  await s.compact!(turn("/compact"))
  await ended()
  assert.deepEqual(short(events), ['ack', 'session', 'usage', 'end:completed'])
  assert.equal(usage(events)!.contextTokens, 2398)
  // modelUsage counts the whole session, and a resumed process does not know where this turn began: unknown, never that total.
  assert.deepEqual([usage(events)!.input, usage(events)!.output, usage(events)!.costUsd], [undefined, undefined, undefined])
  const end = events.at(-1) as Extract<ProviderEvent, { t: 'end' }>
  assert.equal(end.summary, 'dois', 'the summary the CLI wrote, without its wrapper and transcript path')
  await s.close()
})

test('a compaction after a turn in the same process is charged only for its own share', async () => {
  const used = (inputTokens: number, outputTokens: number, cacheReadInputTokens: number) => ({ haiku: { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens: 0 } })
  const { s, events, ended } = await openOn(script([{ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 4, output_tokens: 10, cache_read_input_tokens: 21030 }, modelUsage: used(4, 10, 21030) },
    { type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 900 } },
    { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 0 }, modelUsage: used(2033, 75, 52061) }]))
  await s.send(turn('ok'))
  await ended(2)
  const u = events.filter((e) => e.t === 'usage').map((e) => (e as Extract<ProviderEvent, { t: 'usage' }>).usage)
  assert.deepEqual([u[1]!.input, u[1]!.output, u[1]!.cacheRead, u[1]!.contextTokens], [2029, 65, 31031, 900])
})

test('the summary for the note comes without the reminders the CLI adds to it', async () => {
  const { s, events, ended } = await openOn(script([{ type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 900 } },
    { type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation.\n\n<system-reminder>\ntools\n</system-reminder>\nResumo: dois' } },
    { type: 'result', subtype: 'success', is_error: false, usage: {} }]))
  await s.compact!(turn('/compact'))
  await ended()
  assert.equal(events.find((e) => e.t === 'end')?.summary, 'Resumo: dois')
})

test('a compaction that did not happen ends failed, never completed', async () => {
  const done = { type: 'result', subtype: 'success', is_error: false, usage: {} }
  for (const lines of [[{ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Not enough messages' }, done], [done]]) {
    const { s, events, ended } = await openOn(script(lines))
    await s.compact!(turn('/compact'))
    await ended()
    assert.equal(short(events).find((x) => x.startsWith('end')), 'end:failed:provider')
  }
})

test('a process gone without result is exit (lost), never an end', async () => {
  const { s, events, ended } = await openOn(script([{ type: 'system', subtype: 'status' }], 3, 'boom'))
  await s.send(turn('ok'))
  await ended()
  assert.deepEqual(short(events), ['exit'])
  assert.deepEqual({ ...events.at(-1) }, { t: 'exit', code: 3, signal: null, stderrTail: 'boom' })
})

test('result mapping order: aborted without stop is crashed; is_error beats success; max_tokens notice', async () => {
  const cases: [object, string, unknown?][] = [
    [{ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' }, 'end:failed:crashed'],
    [{ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' }, 'end:failed:crashed'],
    [{ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'prompt_too_long', result: 'x' }, 'end:failed:context_overflow'],
    [{ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }, 'end:failed:auth'],
    [{ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 429 }, 'end:failed:rate'],
    [{ type: 'result', subtype: 'success', is_error: false, usage: {} }, 'end:completed'],
  ]
  for (const [r, want] of cases) {
    const { s, events, ended } = await openOn(script([r]))
    await s.send(turn('ok'))
    await ended()
    assert.equal(short(events).find((x) => x.startsWith('end')), want, JSON.stringify(r)) // the fake CLI exits after it
  }
  const delta = { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 9 } } }
  const { s, events, ended } = await openOn(script([delta, { type: 'result', subtype: 'success', is_error: false }]))
  await s.send(turn('ok'))
  await ended()
  assert.deepEqual((events.find((e) => e.t === 'end') as { notice?: unknown }).notice, { code: 'max_tokens' })
})

test('a stop during a tool (aborted_tools) is an interrupt, like a stop while streaming', async () => {
  const bin: Bin = { command: process.execPath, args: ['-e', `require('readline').createInterface({input:process.stdin}).on('line',(l)=>{
    const m=JSON.parse(l);if(m.type==='user')console.log(JSON.stringify({type:'command_lifecycle',command_uuid:m.uuid,state:'queued'}));
    else console.log(JSON.stringify({type:'result',subtype:'error_during_execution',is_error:true,terminal_reason:'aborted_tools'}))})`, '--'] }
  const { s, events, ended } = await openOn(bin)
  await s.send(turn('run sleep'))
  await s.interrupt()
  await ended()
  assert.deepEqual(short(events), ['ack', 'end:interrupted'])
  await s.close()
})

test('claude-stop-during-tool: a stop while Bash runs ends interrupted (aborted_tools); the same process takes the next turn', async () => {
  const { s, events, until, ended } = await openOn(['claude-stop-during-tool'])
  const pid = s.pid
  await s.send(turn('Use a ferramenta Bash agora para executar: sleep 20 && echo fim'))
  await until((e) => e.t === 'tool' && e.phase === 'start')
  await s.interrupt()
  await ended(1)
  assert.deepEqual(short(events).filter((e) => e !== 'limitInfo'), ['ack', 'session', 'tool:start:Bash:command', 'tool:start:Bash:command', 'interruptAck', 'tool:end:Bash:command:false', 'usage', 'end:interrupted'])
  assert.equal(usage(events)!.costBasis, 'estimated')
  await s.send(turn('Responda só: ok'))
  await ended(2)
  assert.equal(s.pid, pid)
  assert.deepEqual(short(events).slice(-5), ['ack', 'session', 'text:ok', 'usage', 'end:completed'])
  await s.close()
})

test('a refused or discarded line ends the turn as a protocol failure at once (never acked, never stalls)', async () => {
  for (const state of ['refused', 'discarded']) {
    const { s, events, ended } = await openOn(script([{ type: 'command_lifecycle', command_uuid: 'U', state }]))
    const t = { ...turn('ok'), turnId: 'U' }
    await s.send(t)
    await ended()
    assert.deepEqual(short(events).filter((x) => !x.startsWith('exit')), ['end:failed:protocol'], state)
  }
})

test('a rate-limit warning becomes limitInfo:warning with its reset (the sanitizer turns real warnings into allowed)', async () => {
  const warn = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1_793_322_000, rateLimitType: 'five_hour' } }
  const { s, events, ended } = await openOn(script([warn, { type: 'result', subtype: 'success', is_error: false }]))
  await s.send(turn('ok'))
  await ended()
  assert.deepEqual(events.find((e) => e.t === 'limitInfo'), { t: 'limitInfo', status: 'warning', resetsAt: 1_793_322_000_000 })
  await s.close()
})

test('claude-full and claude-system-prompt: the level and the prompt reach the argv; one completed turn each', async () => {
  for (const [rec, o, flag] of [['claude-full', { level: 'full' }, 'bypassPermissions'], ['claude-system-prompt', { systemPrompt: 'P' }, '--append-system-prompt']] as const) {
    const { s, events, ended } = await openOn([rec], o)
    await s.send(turn('Responda só: ok'))
    await ended()
    assert.deepEqual(short(events).filter((e) => e !== 'limitInfo'), ['ack', 'session', 'text:ok', 'usage', 'end:completed'], rec)
    assert.ok(readInlog(path.join(dirs.at(-1)!, 'inlog.jsonl')).some((e) => e.kind === 'spawn' && e.argv.includes(flag)), rec)
    await s.close()
  }
})

test('claude-steer-tool: a second user line sent mid-tool joins the same turn (one result answers both)', async () => {
  // Recorded proof for a later native steer on claude; E1 keeps steer = restart (see DECISIONS).
  const dir = tempDir('claude-test-')
  dirs.push(dir)
  const fake = fakeBins(dir, path.join(dir, 'inlog.jsonl'))
  fake.push('claude', 'claude-steer-tool')
  const p = spawn(fake.bins.claude.command, [...fake.bins.claude.args, '-p'], { env: { ...process.env, ...fake.bins.claude.env } })
  const out: Record<string, any>[] = []
  createInterface({ input: p.stdout! }).on('line', (l) => out.push(JSON.parse(l)))
  const rec = fs.readFileSync(recordingPath('claude-steer-tool'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const ins = rec.filter((r) => r.dir === 'in' && r.line).map((r) => String(r.line))
  p.stdin!.write(ins[0] + '\n')
  await until(() => out.some((m) => m.type === 'stream_event' && m.event?.content_block?.type === 'tool_use'), 'tool_use')
  p.stdin!.write(ins[1] + '\n') // mid-tool, as recorded
  await until(() => out.some((m) => m.type === 'result'), 'result')
  p.stdin!.end()
  await new Promise((ok) => p.once('exit', ok))
  const results = out.filter((m) => m.type === 'result')
  assert.equal(results.length, 1)
  assert.match(results[0]!.result, /fim[\s\S]*B/)
  assert.deepEqual(out.filter((m) => m.type === 'user' && typeof m.message?.content === 'string').length, 2, 'both lines replayed')
})

test('every unknown control_request gets an error answer; secrets are redacted before emit', async () => {
  const dir = tempDir('claude-test-')
  dirs.push(dir)
  const log = path.join(dir, 'in.log')
  // Prints a hook callback request and a text with a known secret, logs what it receives, then a result.
  const bin: Bin = { command: process.execPath, args: ['-e', `const fs=require('fs');const rl=require('readline').createInterface({input:process.stdin});
    let n=0;rl.on('line',(l)=>{fs.appendFileSync(${JSON.stringify(log)},l+'\\n');if(n++)return;
    console.log(JSON.stringify({type:'control_request',request_id:'r1',request:{subtype:'hook_callback'}}));
    console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'key=supersecret123'}}}));
    setTimeout(()=>console.log(JSON.stringify({type:'result',subtype:'success',is_error:false})),200)})`, '--'] }
  const { s, events, ended } = await openOn(bin, { secrets: new Set(['supersecret123']) })
  await s.send(turn('ok'))
  await ended()
  assert.ok(short(events).includes('text:key=<redacted>'))
  const got = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(got[1], { type: 'control_response', response: { subtype: 'error', request_id: 'r1', error: 'unsupported' } })
  await s.close()
})

test('busy while the CLI lists background tasks, also after the turn', async () => {
  const tasks = (...ids: string[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash' })) })
  const bin: Bin = { command: process.execPath, args: ['-e', `let n=0;require('readline').createInterface({input:process.stdin}).on('line',()=>{
    console.log(n++?${JSON.stringify(JSON.stringify(tasks()))}:${JSON.stringify(JSON.stringify(tasks('b1')))});
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false}))})`, '--'] }
  const { s, ended } = await openOn(bin)
  assert.equal(s.busy!(), false)
  await s.send(turn('ok'))
  await ended()
  assert.equal(s.busy!(), true)
  await s.send(turn('ok'))
  await ended(2)
  assert.equal(s.busy!(), false)
})

test('close is polite (stdin EOF), idempotent', async () => {
  const { s } = await openOn(['claude-turn'])
  const session: ProviderSession = s
  await Promise.all([session.close(), session.close()])
})

test('closing the app while Claude renews the sign-in of the account at work waits for it, then ends it', async () => {
  await run({ recordings: { claude: ['claude-turn', 'claude-approval-allow'] } }, async (te) => {
    accepted(te.cmd('account.create', { accountId: 'work', provider: 'claude', label: 'Trabalho' }))
    await until(() => spawns(te).length === 1, 'the look at its sign-in, which takes the first recording')
    await chat(te, { agent: { accountId: 'work' } })
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' }))
    await until(() => rows(te, `SELECT id FROM attention WHERE state = 'pending'`).length === 1, 'the approval')
    const pid = [...te.engine.live.values()][0]!.session!.pid!
    const lock = path.join(accountHome({ chatsDir: path.join(te.dir, 'chats') }, 'work'), '.oauth_refresh.lock')
    fs.mkdirSync(lock)
    const closed = te.engine.close()
    await new Promise((r) => setTimeout(r, 250))
    assert.ok(alive(pid), 'renewing: left alone')
    fs.rmdirSync(lock)
    await closed
    await until(() => !alive(pid), 'claude gone', 3_000)
  })
})

test('the check button never asks an account its turn is using; a sign-in that just ended is checked all the same', async () => {
  await run({ recordings: { claude: ['claude-turn', 'claude-approval-allow'] } }, async (te) => {
    accepted(te.cmd('account.create', { accountId: 'work', provider: 'claude', label: 'Trabalho' }))
    await until(() => spawns(te, 'status').length === 1, 'the look at its sign-in')
    await chat(te, { agent: { accountId: 'work' } })
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' }))
    await until(() => rows(te, `SELECT id FROM attention WHERE state = 'pending'`).length === 1, 'the approval')
    const signed = path.join(te.dir, 'signed.jsonl') // a CLI that ends well at once
    fs.writeFileSync(signed, fs.readFileSync(recordingPath('claude-turn'), 'utf8').trim().split('\n').filter((_, i, all) => i === 0 || i === all.length - 1).join('\n'))
    te.push('claude', signed, signed, signed)
    await te.engine.refreshProviders!()
    assert.equal(spawns(te, 'status').length, 1)
    assert.deepEqual(await te.engine.signIn!('claude', 'work'), { ok: true })
    await until(() => spawns(te, 'login').length === 1, 'the sign-in')
    await until(() => spawns(te, 'status').length === 2, 'the check after it')
    // Never confirmed as signed in, it was only "not checked" during the turn: once that is over it is asked.
    accepted(te.cmd('attention.answer', { attentionId: (rows(te, `SELECT id FROM attention WHERE state = 'pending'`)[0] as { id: string }).id, decision: 'allow' }))
    await until(() => spawns(te, 'status').length === 3, 'the check the turn held back')
  })
})

test('model change via agent.update respawns claude with the new --model on the next turn', async () => {
  await run({ recordings: { claude: ['claude-turn', 'claude-resume'] } }, async (te) => {
    await chat(te, { agent: { model: 'haiku' } })
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' }))
    await te.idle()
    assert.equal(lastTurn(te).state, 'completed')
    const s1 = spawns(te)
    assert.equal(s1.length, 1)
    assert.equal(s1[0]!.argv[s1[0]!.argv.indexOf('--model') + 1], 'haiku')

    accepted(te.cmd('agent.update', { agentId: 'a1', model: 'opus' }))
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Responda só: ok' }))
    await te.idle()
    assert.equal(lastTurn(te).state, 'completed')
    assert.equal(lastTurn(te).model, 'opus')
    const s2 = spawns(te)
    assert.equal(s2.length, 2)
    assert.equal(s2[1]!.argv[s2[1]!.argv.indexOf('--model') + 1], 'opus')
    assert.ok(s2[1]!.argv.includes('--resume'))
  })
})

test('conversation.agent switches an idle conversation to another agent and hands off history', async () => {
  await run({ recordings: { claude: ['claude-turn', 'claude-turn'] } }, async (te) => {
    await chat(te, { agentId: 'a1', agent: { model: 'haiku' } })
    accepted(te.cmd('agent.create', { agentId: 'a2', name: 'Agent 2', provider: 'claude', model: 'opus' }))
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Primeira pergunta' }))
    await te.idle()

    accepted(te.cmd('conversation.agent', { conversationId: 'c1', agentId: 'a2' }))
    assert.equal(row(te, 'SELECT agent_id FROM conversations WHERE id = ?', 'c1').agent_id, 'a2')
    assert.equal(rows(te, `SELECT id FROM sessions WHERE conversation_id = 'c1' AND state = 'open'`).length, 0)

    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Segunda pergunta' }))
    await te.idle()
    assert.equal(lastTurn(te).agent_id, 'a2')
    assert.equal(lastTurn(te).model, 'opus')
    assert.equal(rows(te, `SELECT id FROM messages WHERE conversation_id = 'c1' AND kind = 'handoff'`).length, 1)
    const s = spawns(te)
    assert.equal(s.length, 2)
    assert.equal(s[1]!.argv[s[1]!.argv.indexOf('--model') + 1], 'opus')
  })
})

test('a non-streaming Claude reply that arrives whole in result is emitted instead of discarded', async () => {
  const { s, events, ended } = await openOn(script([
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Whole answer.' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Whole answer.', usage: { input_tokens: 10, output_tokens: 4 } },
  ]))
  await s.send(turn('hi'))
  await ended()
  const texts = events.filter((e) => e.t === 'text').map((e) => (e as Extract<ProviderEvent, { t: 'text' }>).delta).join('')
  assert.equal(texts, 'Whole answer.')
  assert.ok(events.some((e) => e.t === 'end' && e.outcome === 'completed'))
  await s.close()

  // Streamed text before a tool followed by an unstreamed final result emits both separated by a blank line.
  const r2 = await openOn(script([
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'I will look.' } } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Done.', usage: { input_tokens: 10, output_tokens: 4 } },
  ]))
  await r2.s.send(turn('hi'))
  await r2.ended()
  const texts2 = r2.events.filter((e) => e.t === 'text').map((e) => (e as Extract<ProviderEvent, { t: 'text' }>).delta).join('')
  assert.equal(texts2, 'I will look.\n\nDone.')
  await r2.s.close()
})

test('the plan numbers are asked on the same process in the middle of a turn, which goes on', async () => {
  const cli: Bin = { command: process.execPath, args: ['-e', `let id
    require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l), out = (o) => console.log(JSON.stringify(o))
      if (m.type === 'user') { id = m.uuid; return out({ type: 'command_lifecycle', command_uuid: id, state: 'started' }) }
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { asked: m.request } } })
      out({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: {} }) })`, '--'] }
  const { s, events, until, ended } = await openOn(cli)
  await s.send(turn('go'))
  await until((e) => e.t === 'ack')
  assert.deepEqual(await s.usage!(), { asked: { subtype: 'get_usage', skip_behaviors: true } })
  await ended()
  assert.deepEqual(short(events), ['ack', 'text:done', 'usage', 'end:completed'])
  await s.close()
  assert.equal(await s.usage!(), null, 'gone: no answer, no error')
})
