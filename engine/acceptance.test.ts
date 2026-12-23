// E1 acceptance criteria that run without provider quota. Blocked ones are written and skipped with a marker
// naming what unblocks them. The 17 rules live in rules.test.ts; adapter golden sequences in providers/*.test.ts.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fixedClock } from './clock.js'
import { cleanEnv, findCli } from './procs.js'
import { claudeArgs } from './providers/claude.js'
import { ACTIVE as ACTIVE_SQL } from './rows.js'
import { accepted, alive, chat, engineProcess, inLines, lastTurn, notices, row, rows, run, spawns, tempDir, until,
  userLines } from './testkit.js'

const ACTIVE = `state IN ${ACTIVE_SQL}`
const content = (u: Record<string, any>) => String(u.message?.content ?? '')

test('a crash mid-effect redoes only what can be repeated', { timeout: 300_000 }, async () => { // one engine run per failpoint
  // startTurn before markSent: requeued and sent exactly once.
  await run({ recordings: { claude: ['claude-turn', 'claude-turn'] } }, async (te) => {
    await chat(te)
    const fired = te.failAt('effect.claimed')
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await fired
    await te.crash()
    assert.equal(row(te, `SELECT state FROM effects WHERE id = 1`).state, 'retired')
    await te.idle()
    assert.equal(userLines(te).length, 1)
    assert.equal(row(te, 'SELECT state FROM deliveries').state, 'done')
  })
  // startTurn after markSent / after the write, before the ack: uncertain, never resent; "send again" sends once.
  for (const fp of ['turn.after_markSent', 'turn.after_write'] as const)
    await run({ recordings: { claude: ['claude-turn', 'claude-turn'] } }, async (te) => {
      await chat(te)
      const fired = te.failAt(fp)
      te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
      await fired
      await te.crash()
      await te.idle()
      const d = row(te, 'SELECT * FROM deliveries')
      assert.deepEqual([d.state, d.reason], ['interrupted', 'uncertain'], fp)
      assert.ok(notices(te).includes('uncertain'))
      accepted(te.cmd('delivery.resend', { deliveryId: d.id, messageId: 'm1b' }))
      await te.idle()
      const resent = lastTurn(te).id
      assert.equal(userLines(te).filter((u) => u.uuid === resent).length, 1, 'resend sends exactly once')
      assert.equal(userLines(te).filter((u) => u.uuid !== resent).length <= 1, true, 'the original went out at most once')
    })
  // interrupt: claimed or written, then the crash. The turn is never continued after a stop; at most one interrupt line.
  for (const fp of ['effect.claimed', 'turn.after_write'] as const)
    await run({ recordings: { claude: ['claude-interrupt'] } }, async (te) => {
      await chat(te)
      te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
      await te.idle()
      const fired = te.failAt(fp)
      te.cmd('turn.stop', { turnId: row(te, `SELECT id FROM turns WHERE ${ACTIVE}`).id })
      await fired
      await te.crash()
      await te.idle()
      assert.equal(row(te, `SELECT state FROM effects WHERE kind = 'interrupt'`).state, 'retired', fp)
      assert.ok(inLines(te, /"interrupt"/).length <= 1)
      assert.deepEqual(row(te, 'SELECT state, reason FROM deliveries'), { state: 'interrupted', reason: 'stopped' }, fp)
      assert.equal(rows(te, `SELECT 1 FROM messages WHERE kind = 'continue'`).length, 0)
    })
  // answer: claimed or written, then the crash. At most one control_response, never two.
  for (const fp of ['effect.claimed', 'turn.after_write'] as const)
    await run({ recordings: { claude: ['claude-approval-deny', 'claude-resume'] } }, async (te) => {
      await chat(te)
      te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode: mkdir teste-oi' })
      await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
      const fired = te.failAt(fp)
      te.cmd('attention.answer', { attentionId: row(te, 'SELECT id FROM attention').id, decision: 'deny' })
      await fired
      await te.crash()
      await te.idle()
      assert.equal(row(te, `SELECT state FROM effects WHERE kind = 'answer'`).state, 'retired', fp)
      assert.ok(inLines(te, /"control_response"/).length <= 1, fp)
    })
})

test('steer with a crash before steer.after_markSent goes back to the queue', async () => {
  await run({ recordings: { codex: ['codex-steer', 'codex-resume-turn'] } }, async (te) => {
    await chat(te, { agent: { provider: 'codex', model: 'gpt-5.6-luna' } })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 50, um por linha.' })
    await te.idle()
    const fired = te.failAt('effect.claimed')
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Pare e diga só: B', mode: 'steer' }))
    await fired
    await te.crash()
    assert.equal(rows(te, `SELECT 1 FROM sends s JOIN deliveries d ON d.id = s.delivery_id WHERE d.message_id = 'm2'`).length, 0, 'never marked sent')
    await te.idle()
    // The cut turn stays cut; the steer runs once, as its own turn on the resumed thread.
    assert.deepEqual(rows(te, 'SELECT message_id, state, reason FROM deliveries ORDER BY created_at, rowid'),
      [{ message_id: 'm1', state: 'interrupted', reason: 'cut' }, { message_id: 'm2', state: 'done', reason: null }])
    assert.deepEqual(rows(te, 'SELECT state FROM turns ORDER BY rowid').map((t) => t.state), ['interrupted', 'completed'])
    assert.equal(inLines(te, /"turn\/steer"/).length, 0)
    const starts = inLines(te, /"turn\/start"/).map((l) => JSON.parse((l as { line: string }).line).params)
    assert.equal(starts.filter((p) => JSON.stringify(p.input).includes('Pare e diga só: B')).length, 1, 'sent exactly once')
    assert.equal(inLines(te, /"thread\/resume"/).length, 1, 'the same codex thread, resumed')
    assert.equal(row(te, `SELECT text FROM messages WHERE author = 'agent' ORDER BY n DESC LIMIT 1`).text, 'B')
  })
})

test('provider switch hands off the delta only, and the request is never cut', async () => {
  await run({ recordings: { claude: ['claude-two-turns', 'claude-resume'], codex: ['codex-limit'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: um' })
    await te.idle()
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Responda só: dois' })
    await te.idle()
    const uuid = row(te, `SELECT provider_session_id FROM sessions WHERE provider = 'claude'`).provider_session_id
    accepted(te.cmd('agent.update', { agentId: 'a1', provider: 'codex', model: 'gpt-6-luna' }))
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm3', text: 'pedido três' })
    await te.idle()
    // The recorded claude process has no third turn: let it go, so going back resumes the session from disk.
    const pid = spawns(te)[0]!.pid
    process.kill(pid)
    await until(() => !alive(pid), 'claude process gone')
    await new Promise((r) => setTimeout(r, 500)) // ponytail: let the adapter see the exit, else the next send races a dead pipe
    const sent = JSON.parse((inLines(te, /"turn\/start"/)[0] as { line: string }).line).params.input
    const text = JSON.stringify(sent)
    for (const s of ['Responda só: um', 'Responda só: dois', 'pedido três']) assert.ok(text.includes(s), `codex got: ${s}`)
    assert.equal(rows(te, `SELECT 1 FROM messages WHERE kind = 'handoff'`).length, 1, 'the handoff is a visible message')
    // Back to claude (the codex account is resting): the same claude session resumes with only what it has not seen.
    accepted(te.cmd('agent.update', { agentId: 'a1', provider: 'claude', model: 'haiku' }))
    accepted(te.cmd('rest.clear', { provider: 'codex' }))
    await until(() => lastTurn(te).provider === 'claude' && lastTurn(te).state === 'completed', 'back on claude') // a respawn inside send() is not seen by idle()
    await te.idle()
    const back = spawns(te).at(-1)!
    assert.ok(back.argv.includes('--resume') && back.argv.includes(uuid), 'claude resumes its own session')
    const last = content(userLines(te).at(-1)!)
    assert.match(last, /pedido três/)
    assert.doesNotMatch(last, /Responda só: um/, 'what the session already saw is not sent again')
  })
  // The request is never cut, even far over the budget.
  await run({ recordings: { claude: ['claude-turn'] } }, async (te) => {
    await chat(te)
    const big = 'á'.repeat(20_480) // 40 KB in UTF-8
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: big })
    await te.idle()
    assert.equal(content(userLines(te)[0]!), big, 'written byte for byte')
  })
})

test('claude -> codex -> claude with a real codex answer', async () => {
  await run({ recordings: { claude: ['claude-two-turns', 'claude-resume'], codex: ['codex-turn'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: um' })
    await te.idle()
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Responda só: dois' })
    await te.idle()
    const uuid = row(te, `SELECT provider_session_id FROM sessions WHERE provider = 'claude'`).provider_session_id
    accepted(te.cmd('agent.update', { agentId: 'a1', provider: 'codex', model: 'gpt-5.6-luna' }))
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm3', text: 'Responda só: ok' })
    await until(() => lastTurn(te).provider === 'codex' && lastTurn(te).state === 'completed', 'codex answered')
    await te.idle()
    const pid = spawns(te)[0]!.pid // the recorded claude process has no third turn: going back resumes from disk
    process.kill(pid)
    await until(() => !alive(pid), 'claude process gone')
    await new Promise((r) => setTimeout(r, 500)) // ponytail: let the adapter see the exit, else the next send races a dead pipe
    const handed = JSON.stringify(JSON.parse((inLines(te, /"turn\/start"/)[0] as { line: string }).line).params.input)
    for (const t of ['Responda só: um', 'Responda só: dois']) assert.ok(handed.includes(t), `codex got: ${t}`)
    assert.equal(row(te, `SELECT text FROM messages WHERE author = 'agent' ORDER BY n DESC LIMIT 1`).text, 'ok')
    accepted(te.cmd('agent.update', { agentId: 'a1', provider: 'claude', model: 'haiku' }))
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm4', text: 'pedido quatro' })
    await until(() => lastTurn(te).provider === 'claude' && lastTurn(te).state === 'completed', 'back on claude')
    await te.idle()
    const back = spawns(te).at(-1)!
    assert.ok(back.argv.includes('--resume') && back.argv.includes(uuid), 'claude resumes its own session')
    const last = content(userLines(te).at(-1)!)
    assert.match(last, /\(codex\) · \d\d:\d\d\] ok/, 'the codex answer reaches claude')
    assert.match(last, /pedido quatro/)
    assert.doesNotMatch(last, /Responda só: um/, 'what the session already saw is not sent again')
  })
})

test('engine killed mid-turn and reopened loses nothing and repeats nothing (out of process)', async () => {
  const ep = engineProcess()
  try {
    ep.push('claude', { recording: 'claude-interrupt' }, 'claude-resume')
    await ep.start()
    const cwd = path.join(ep.dir, 'work')
    fs.mkdirSync(cwd)
    await ep.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'claude', model: 'haiku' })
    await ep.cmd('conversation.create', { conversationId: 'c1', agentId: 'a1', cwd })
    await ep.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    const agentText = async () => ((await ep.get('/api/conversations/c1')).messages as { author: string; text: string }[]).find((m) => m.author === 'agent')?.text
    let streamed = ''
    await until(async () => (streamed = (await agentText()) ?? '').length > 0, 'first text flushed')
    await ep.hardKill()
    await ep.start()
    await until(() => ep.inlog().filter((e) => e.kind === 'spawn').length === 2, 'continuation spawned')
    let snap: any
    await until(async () => (snap = await ep.get('/api/conversations/c1')) && !snap.turn && snap.messages.some((m: any) => m.kind === 'continue'), 'continuation done', 20_000)
    const msgs = snap.messages as { author: string; kind: string; text: string; status: string }[]
    assert.equal(msgs.filter((m) => m.author === 'person').length, 1)
    const cut = msgs.find((m) => m.author === 'agent')!
    assert.equal(cut.status, 'interrupted')
    assert.ok(cut.text.length > 0 && cut.text === streamed, 'the cut reply keeps exactly the flushed text')
    const second = ep.inlog().filter((e) => e.kind === 'spawn')[1]! as { argv: string[] }
    assert.ok(second.argv.includes('--resume'), 'continued in the same session')
    const users = ep.inlog().filter((e) => e.kind === 'in' && /"type":"user"/.test(e.line)) as { line: string }[]
    assert.equal(users.filter((u) => u.line.includes('Conte de 1 a 300.')).length, 1, 'the person text reached the provider once')
  } finally {
    await ep.cleanup()
  }
})

test('clean shutdown keeps turns for recovery', async () => {
  await run({ recordings: { claude: ['claude-interrupt', 'claude-resume'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    await te.idle()
    const t = row(te, `SELECT * FROM turns WHERE ${ACTIVE}`)
    await te.engine.close()
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(te.dir, 'data', 'engine.db'), { readOnly: true })
    assert.equal((db.prepare('SELECT state FROM turns WHERE id = ?').get(t.id) as { state: string }).state, 'running', 'no fact written on the way out')
    assert.equal((db.prepare('SELECT state FROM deliveries').get() as { state: string }).state, 'running')
    assert.equal((db.prepare(`SELECT count(*) n FROM turns WHERE state = 'failed'`).get() as { n: number }).n, 0)
    db.close()
    await te.restart()
    await te.idle()
    const first = row(te, 'SELECT * FROM turns WHERE id = ?', t.id)
    assert.deepEqual([first.state, first.end_reason], ['interrupted', 'cut'])
    assert.equal(lastTurn(te).kind, 'continue')
    assert.equal(lastTurn(te).state, 'completed')
  })
})

test('one model call per message; the argv is the base plus the engine flags', async () => {
  await run({ recordings: { claude: ['claude-two-turns'] } }, async (te) => {
    await chat(te)
    for (const [id, text] of [['m1', 'Responda só: um'], ['m2', 'Responda só: dois']]) {
      te.cmd('message.send', { conversationId: 'c1', messageId: id!, text: text! })
      await te.idle()
    }
    assert.equal(spawns(te).length, 1, 'the second turn reuses the process')
    assert.equal(userLines(te).length, 2)
    assert.deepEqual(rows(te, 'SELECT call_kind FROM usage ORDER BY id').map((u) => u.call_kind), ['agent', 'agent'])
    const argv = spawns(te)[0]!.argv
    assert.ok(!argv.includes('--append-system-prompt'), 'empty instructions add no system prompt')
    const s = row(te, 'SELECT provider_session_id FROM sessions').provider_session_id
    assert.deepEqual(argv, claudeArgs({ model: 'haiku', level: 'ask', systemPrompt: '', nativeId: s, started: false,
      attachDir: path.join(te.dir, 'data', 'attachments', 'c1') }))
  })
})

// Live: what one turn costs through the engine vs the same prompt in a plain terminal `claude -p`. Spends a few cents.
test('live tokens per turn equal the terminal', { skip: process.env.OPENWIZARD_LIVE === '1' ? false : 'live only (OPENWIZARD_LIVE=1): spends real tokens' }, async () => {
  const bin = findCli('claude')
  assert.ok(bin, 'claude on PATH')
  const prompt = 'Responda só: ok'
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'a6-'))
  const plain = (extra: string[]) => {
    // --mcp-config is variadic: the extra flags go before the options, never right before the prompt.
    const r = spawnSync(bin.command, [...bin.args, '-p', ...extra, '--output-format', 'json', '--model', 'haiku', prompt],
      { cwd, env: cleanEnv(process.env), encoding: 'utf8', windowsHide: true, timeout: 120_000 })
    assert.ok(r.stdout, `claude -p ${extra.join(' ')}: status ${r.status} ${r.error ?? ''} ${String(r.stderr).slice(-300)}`)
    const o = JSON.parse(r.stdout)
    const u = o.usage
    return { input: u.input_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, output: u.output_tokens, costUsd: o.total_cost_usd,
      sid: String(o.session_id) }
  }
  const STRICT = ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']
  const terminal = plain([])
  const strict = plain(STRICT)
  const strict2 = plain([...STRICT, '--resume', strict.sid]) // the second turn resumes, like the engine's second turn
  const dir = tempDir('a6-live-')
  try {
    // The engine with the real CLI (no fake): two turns, empty instructions. Level full: the ask/edits levels add
    // --permission-prompt-tool stdio, which the CLI itself prices at ~1.5k prompt tokens a turn (measured 1486, 30/10;
    // see docs/TESTING.md); the plain terminal cannot take that flag, so like with like is full vs plain.
    const live = await (await import('./engine.js')).openEngine({ dataDir: dir, chatsDir: cwd })
    try {
      live.command({ id: 'k1', type: 'agent.create', payload: { agentId: 'a1', name: 'a1', provider: 'claude', model: 'haiku', level: 'full' } })
      live.command({ id: 'k2', type: 'conversation.create', payload: { conversationId: 'c1', agentId: 'a1', cwd } })
      const turn = async (n: number) => {
        live.command({ id: `k${2 + n}`, type: 'message.send', payload: { conversationId: 'c1', messageId: `m${n}`, text: prompt } })
        const t0 = Date.now()
        while ((live.db.prepare(`SELECT count(*) n FROM turns WHERE state = 'completed'`).get() as { n: number }).n < n && Date.now() - t0 < 120_000)
          await new Promise((r) => setTimeout(r, 200))
      }
      await turn(1)
      await turn(2)
      const [u1, u2] = live.db.prepare('SELECT input, cache_read cacheRead, cache_write cacheWrite, output, cost_usd costUsd FROM usage ORDER BY at, rowid').all() as Record<string, number>[]
      const total = (x: { input?: number; cacheRead?: number; cacheWrite?: number }) => (x.input ?? 0) + (x.cacheRead ?? 0) + (x.cacheWrite ?? 0)
      console.log(JSON.stringify({ terminal, strictMcp: strict, resumed: strict2, engine: [{ ...u1 }, { ...u2 }], mcpDelta: total(terminal) - total(strict) }))
      // The design's criterion: ±2% of the terminal minus the reported MCP delta (= the strict run), first and resumed turn.
      // costUsd of a resumed plain run is the session's running total, not that call's.
      for (const [u, base] of [[u1!, total(strict)], [u2!, total(strict2)]] as const)
        assert.ok(Math.abs(total(u) - base) <= base * 0.02, `engine ${total(u)} vs terminal ${base} (±2%)`)
    } finally {
      await live.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test('an interrupted claude turn keeps its stream usage', async () => {
  await run({ recordings: { claude: ['claude-interrupt'] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300.' })
    await te.idle()
    te.cmd('turn.stop', { turnId: row(te, `SELECT id FROM turns WHERE ${ACTIVE}`).id })
    await te.idle()
    const u = row(te, 'SELECT * FROM usage')
    assert.ok(u.cache_read > 0 && u.cache_write > 0, JSON.stringify(u))
    assert.ok(u.cost_basis === 'estimated' && u.cost_usd > 0, JSON.stringify(u)) // priced by the model the CLI reported
  })
})

test('first reply, no start, and a computer sleep', async () => {
  // Acked, then silent: "slow" once at 20 s, never a failure.
  await run({ recordings: { claude: [{ recording: 'claude-turn', env: { STALL_AT: '6' } }] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await te.idle()
    assert.equal(lastTurn(te).state, 'running')
    te.advance(20_001)
    te.advance(1_000)
    assert.equal(rows(te, `SELECT 1 FROM events WHERE type = 'turn.slow'`).length, 1)
    assert.equal(lastTurn(te).state, 'running')
  })
  // Nothing at all after the write for 60 s: no_start.
  await run({ recordings: { claude: [{ recording: 'claude-turn', env: { STALL_AT: '0' } }] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await te.idle()
    te.advance(60_001)
    await te.idle()
    assert.equal(JSON.parse(lastTurn(te).failure).class, 'no_start')
  })
  // A 2 h jump (the computer slept) shifts the deadlines and fails nothing.
  await run({ sleepGapMs: 30_000, recordings: { claude: [{ recording: 'claude-turn', env: { STALL_AT: '6' } }] } }, async (te) => {
    await chat(te)
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await te.idle()
    te.advance(2 * 3_600_000)
    await te.idle()
    assert.equal(lastTurn(te).state, 'running')
  })
})

test('limits of codex and opencode become a limit notice, never an endless wait', async () => {
  await run({ clock: fixedClock(new Date(2026, 10, 26, 12, 0).getTime()), recordings: { codex: ['codex-limit'] } }, async (te) => {
    await chat(te, { agent: { provider: 'codex', model: 'gpt-6-luna' } })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'ok' })
    await te.idle()
    assert.equal(JSON.parse(lastTurn(te).failure).class, 'limit')
    assert.ok(notices(te).includes('limit'))
    assert.ok(row(te, 'SELECT hold_until FROM deliveries').hold_until > te.clock.now(), 'waits for a known time')
  })
  // opencode: covered in rules.test.ts (rule 10).
})

// What the start of E1 owed the owner. Codex: real turns (gpt-5.6-luna). The rest needs a login or install not granted yet.
test('codex text, steer, interrupt and approval turns', async () => {
  const agent = { provider: 'codex' as const, model: 'gpt-5.6-luna' }
  await run({ recordings: { codex: ['codex-turn'] } }, async (te) => {
    await chat(te, { agent })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await until(() => lastTurn(te)?.state === 'completed', 'turn completed')
    await te.idle()
    assert.equal(row(te, `SELECT text FROM messages WHERE author = 'agent'`).text, 'ok')
    const u = row(te, 'SELECT input, output, cache_read FROM usage')
    assert.deepEqual([u.input, u.output, u.cache_read], [9141, 5, 6912])
  })
  await run({ recordings: { codex: ['codex-steer'] } }, async (te) => {
    await chat(te, { agent })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 50, um por linha.' })
    await te.idle()
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm2', text: 'Pare e diga só: B', mode: 'steer' }))
    await until(() => lastTurn(te).state === 'completed', 'turn completed')
    await te.idle()
    assert.equal(rows(te, 'SELECT 1 FROM turns').length, 1, 'the steer joined the running turn')
    assert.deepEqual(rows(te, 'SELECT state FROM deliveries ORDER BY created_at, rowid').map((d) => d.state), ['done', 'done'])
    assert.equal(inLines(te, /"turn\/steer"/).length, 1)
    assert.match(row(te, `SELECT text FROM messages WHERE author = 'agent'`).text, /\n50\n\nB$/)
  })
  await run({ recordings: { codex: ['codex-interrupt'] } }, async (te) => {
    await chat(te, { agent })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Conte de 1 a 300, um por linha.' })
    await te.idle()
    accepted(te.cmd('turn.stop', { turnId: row(te, `SELECT id FROM turns WHERE ${ACTIVE}`).id }))
    await until(() => lastTurn(te).state === 'interrupted', 'turn interrupted')
    await te.idle()
    assert.equal(inLines(te, /"turn\/interrupt"/).length, 1)
    assert.deepEqual(row(te, 'SELECT state, reason FROM deliveries'), { state: 'interrupted', reason: 'stopped' })
  })
  await run({ recordings: { codex: ['codex-approval'] } }, async (te) => {
    await chat(te, { agent })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Crie o arquivo a.txt com o texto oi.' })
    await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
    accepted(te.cmd('attention.answer', { attentionId: row(te, 'SELECT id FROM attention').id, decision: 'deny' }))
    await until(() => lastTurn(te).state === 'completed', 'turn completed')
    await te.idle()
    assert.deepEqual(row(te, 'SELECT state, decision FROM attention'), { state: 'answered', decision: 'deny' })
    const answers = inLines(te, /"decision"/).map((l) => JSON.parse((l as { line: string }).line).result)
    assert.deepEqual(answers, [{ decision: 'decline' }])
  })
})
test('opencode turn and permission with a free model', async () => {
  const agent = { provider: 'opencode' as const, model: 'opencode/deepseek-v4.1-flash-free' }
  await run({ recordings: { opencode: ['opencode-serve-turn'] } }, async (te) => {
    await chat(te, { agent })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Responda só: ok' })
    await until(() => lastTurn(te)?.state === 'completed', 'turn completed')
    await te.idle()
    assert.equal(row(te, `SELECT text FROM messages WHERE author = 'agent'`).text, 'ok')
    const u = row(te, 'SELECT input, output, cache_read, cost_usd FROM usage')
    assert.deepEqual([u.input, u.output, u.cache_read, u.cost_usd], [22133, 2, 1792, 0])
  })
  await run({ recordings: { opencode: ['opencode-serve-permission'] } }, async (te) => {
    await chat(te, { agent })
    te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Rode o comando: echo oi' })
    await until(() => !!row(te, `SELECT 1 FROM attention WHERE state = 'pending'`), 'approval pending')
    accepted(te.cmd('attention.answer', { attentionId: row(te, 'SELECT id FROM attention').id, decision: 'deny' }))
    await until(() => lastTurn(te).state === 'completed', 'turn completed')
    await te.idle()
    assert.deepEqual(row(te, 'SELECT state, decision FROM attention'), { state: 'answered', decision: 'deny' })
    assert.deepEqual(te.inlog().filter((e) => e.kind === 'req' && e.path.startsWith('/permission/')).map((e) => (e as { body: unknown }).body), [{ reply: 'reject' }])
  })
})
test('gemini first turn through the ACP client', { skip: 'BLOCKED: needs the owner to log in to gemini once; gemini stays "não verificado"' }, () => {})
test('OpenAI-compatible local model (stream, abort, missing model)', { skip: 'BLOCKED: needs Ollama installed (Ollama install not approved yet)' }, () => {})
