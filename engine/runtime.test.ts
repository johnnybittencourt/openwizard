import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, mock, test } from 'node:test'
import type { Checkpoints } from './checkpoint.js'
import { fixedClock } from './clock.js'
import { openDb, tx, type Db } from './db.js'
import { checkInvariants } from './invariants.js'
import { armFailpoint, crashed, DEFAULT_SETTINGS, MAX, MS, type Caps, type Delivery, type Facts, type OpenOpts,
  type ProviderAdapter, type ProviderEvent, type ProviderSession, type Turn, type TurnInput } from './model.js'
import { onLost, type LostCtx } from './recovery.js'
import { knownSecrets } from './redact.js'
import { Coalescer, createRuntime, type Runtime, type RuntimeDeps } from './runtime.js'
import { accepted, CAPS as TK_CAPS, chat, lastTurn, openTestEngine, rows, scripted, tempDir, type ScriptedSession } from './testkit.js'

const START = Date.UTC(2026, 0, 1)
const CAPS: Caps = { verified: true, resume: true, steer: 'restart', interruptAck: true, approvals: true, compact: 'native',
  usage: 'per_turn', effort: true, process: 'per_lane', respawnOn: ['model', 'level', 'effort'] }
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}
const open: { dir: string; db: Db; rt: Runtime }[] = []
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.rt.close()
    o.db.close()
    fs.rmSync(o.dir, { recursive: true, force: true })
  }
})

type FakeSession = ProviderSession & { emit(e: ProviderEvent): void; sent: TurnInput[]; interrupts: number
  answers: [string, { allow: boolean }][]; closed: boolean }

function harness(o: { sleepGapMs?: number; caps?: Caps; cp?: Checkpoints; delegates?: boolean; cwd?: string; peer?: boolean; servers?: RuntimeDeps['servers'] } = {}) {
  const dir = tempDir()
  const db = openDb(path.join(dir, 'engine.db'))
  const clock = fixedClock(START)
  db.exec(`INSERT INTO agents (id, name, provider, model, created_at) VALUES ('a1', 'A', 'claude', 'sonnet', ${START});
    INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES ('c1', 'a1', '.', ${START});
    INSERT INTO sessions (id, conversation_id, agent_id, provider, provider_session_id, started, system_prompt, instructions_seen, created_at)
      VALUES ('s1', 'c1', 'a1', 'claude', 'u1', 1, '', '', ${START});`)
  const ctx: LostCtx = { clock, settings: DEFAULT_SETTINGS, caps: () => CAPS }
  const calls: string[] = [], work: string[] = []
  const run = (sql: string, ...a: (string | number | null)[]) => db.prepare(sql).run(...a)
  // Just enough of the store's Facts for the runtime to drive real rows.
  const login: { account?: string } = {}, extra: Partial<OpenOpts> = {}
  const facts: Facts = {
    claimStart: (id) => tx(db, () => {
      if (!run(`UPDATE effects SET state = 'running' WHERE id = ? AND state = 'pending'`, id).changes) return null
      const p = JSON.parse((db.prepare('SELECT payload FROM effects WHERE id = ?').get(id) as { payload: string }).payload)
      const level = (db.prepare(`SELECT level FROM agents WHERE id = 'a1'`).get() as { level: 'ask' }).level
      const turnId = `t${id}`
      run(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, kind, level, state, created_at)
        VALUES (?, ?, 'c1:a1', 'a1', 'c1', 's1', 'claude', 'normal', ?, 'starting', ?)`, turnId, p.deliveryIds[0], level, clock.now())
      run(`UPDATE deliveries SET turn_id = ? WHERE id = ?`, turnId, p.deliveryIds[0])
      const text = (db.prepare(`SELECT m.text FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.id = ?`).get(p.deliveryIds[0]) as { text: string }).text
      const open: OpenOpts = { sessionRowId: 's1', nativeId: 'u1', started: true, cwd: o.cwd ?? '.', level, systemPrompt: '', env: {},
        bin: { command: 'store-bin', args: [] }, secrets: new Set(), ...extra }
      return { turnId, open, ...login, input: { turnId, deliveryIds: p.deliveryIds, text, level }, sent: { deliveryIds: p.deliveryIds, seenN: 0 } }
    }),
    markSent: (t, s) => tx(db, () => (s.deliveryIds.forEach((d) => run(`INSERT INTO sends VALUES (?, 's1', ?, ?)`, d, t, clock.now())), calls.push('markSent'), true)),
    effectDone: (id, err) => tx(db, () => {
      run(`UPDATE effects SET state = ?, error = ? WHERE id = ? AND state = 'running'`, err ? 'failed' : 'done', err ? JSON.stringify(err) : null, id)
      if (err && run(`UPDATE turns SET state = 'failed', failure = ?, ended_at = ? WHERE id = ? AND state IN ('starting','running')`, JSON.stringify(err), clock.now(), `t${id}`).changes)
        run(`UPDATE deliveries SET state = 'failed' WHERE turn_id = ?`, `t${id}`)
    }),
    acked: (t) => tx(db, () => {
      run(`UPDATE turns SET state = 'running', acked_at = ? WHERE id = ? AND state = 'starting'`, clock.now(), t)
      run(`UPDATE deliveries SET state = 'running' WHERE turn_id = ?`, t)
    }),
    wake: () => null,
    finished: () => {},
    cut: () => false,
    sessionId: (_, id) => void calls.push(`session:${id}`),
    text: (_, chunk) => void calls.push(`text:${chunk}`),
    tool: (_, e) => void calls.push(`tool:${e.phase}`),
    request: (t, e) => tx(db, () => {
      run(`INSERT INTO attention (id, turn_id, conversation_id, kind, provider_request_id, summary, level, expires_at, created_at)
        VALUES (?, ?, 'c1', ?, ?, ?, 'ask', ?, ?)`, `q-${e.id}`, t, e.kind, e.id, e.summary, clock.now() + 600_000, clock.now())
      return `q-${e.id}`
    }),
    usage: () => void calls.push('usage'),
    limits: (p: string, w: { usedPercent: number }[]) => void calls.push(`limits:${p}:${w.map((x) => x.usedPercent).join(',')}`),
    ended: (t, e) => tx(db, () => {
      calls.push(`ended:${e.outcome}${e.failure ? `:${e.failure.class}` : ''}`)
      const st = e.outcome
      run(`UPDATE turns SET state = ?, failure = ?, end_reason = ?, ended_at = ? WHERE id = ?`, st, e.failure ? JSON.stringify(e.failure) : null, e.reason ?? null, clock.now(), t)
      run(`UPDATE deliveries SET state = ? WHERE turn_id = ? AND state IN ('starting','running')`, st === 'completed' ? 'done' : st, t)
      run(`UPDATE attention SET state = 'cancelled', closed_at = ? WHERE turn_id = ? AND state = 'pending'`, clock.now(), t)
    }),
    lost: (t, e) => tx(db, () => void (calls.push(`lost:${e.reason}`), onLost(db, t, e.reason, ctx, e.stderrTail))),
    slow: () => void calls.push('slow'),
    quiet: (_, since) => void calls.push(`quiet:${since}`),
    todos: (_, items) => void calls.push(`todos:${items.map((x) => x.state).join(',')}`),
    requestGone: (_, id) => void calls.push(`requestGone:${id}`),
    steerRefused: (_, ids) => void calls.push(`steerRefused:${ids.join(',')}`),
    cpOpen: () => false, cpSet: () => {}, cpRaw: () => {}, toolCp: () => {}, rewindSet: () => {}, rewindDone: () => {},
    rewindUndone: () => {}, action: () => {}, answeredAhead: () => false,
  }
  const opens: OpenOpts[] = []
  const sessions: FakeSession[] = []
  const adapter: ProviderAdapter = { id: 'claude', caps: o.caps ?? CAPS, async open(oo, emit) {
      opens.push(oo)
      const s: FakeSession = { pid: 1, spawned: { model: oo.model, level: oo.level, effort: oo.effort }, emit, sent: [], interrupts: 0,
        answers: [], closed: false,
        send: async (i) => void s.sent.push(i), interrupt: async () => void s.interrupts++,
        answer: async (id, d) => void s.answers.push([id, d]), close: async () => void (s.closed = true) }
      sessions.push(s)
      return s
    } }
  const rt = createRuntime({ db, clock, facts, settings: () => DEFAULT_SETTINGS, sleepGapMs: o.sleepGapMs ?? Infinity, cp: o.cp, servers: o.servers, delegates: () => o.delegates === true,
    bins: { claude: { command: 'fake', args: [] } }, adapters: { claude: adapter }, onWork: (p, account, on) => void work.push(`${p}:${account}:${on}`),
    adapterFor: () => (o.peer ? { ...adapter } : undefined) })
  open.push({ dir, db, rt })
  let n = 0
  const settled = async () => {
    await new Promise((r) => setImmediate(r))
    // openCli stats o.cwd asynchronously on libuv's threadpool: wait for it to finish opening or fail.
    const end = Date.now() + 2_000
    while (rt.live.get('s1')?.state === 'opening' && Date.now() < end) await new Promise((r) => setImmediate(r))
    await settle()
  }
  /** A queued person message the scheduler turned into a startTurn effect. */
  const send = async (text = 'oi', waitOpen = true) => {
    const i = ++n
    run(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES (?, 'c1', 'person', ?, ?)`, `m${i}`, text, clock.now())
    run(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, created_at, updated_at)
      VALUES (?, ?, 'c1', 'a1', 'c1:a1', 'person', ?, 'starting', ?, ?)`, `d${i}`, `m${i}`, `d${i}`, clock.now(), clock.now())
    const id = Number(run(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES ('startTurn', 'c1:a1', ?, ?, ?)`,
      JSON.stringify({ deliveryIds: [`d${i}`], provider: 'claude' }), clock.now(), clock.now()).lastInsertRowid)
    rt.wake()
    await (waitOpen ? settled() : settle())
    return { d: `d${i}`, t: `t${id}`, s: sessions.at(-1)! }
  }
  const effect = async (kind: 'interrupt' | 'answer', payload: object) => {
    run(`INSERT INTO effects (kind, lane, payload, created_at, updated_at) VALUES (?, 'c1:a1', ?, ?, ?)`, kind, JSON.stringify(payload), clock.now(), clock.now())
    rt.wake()
    await settle()
  }
  const turn = (id: string) => db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as Turn
  const dl = (id: string) => db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id) as Delivery
  const advance = (ms: number) => (clock.advance(ms), rt.tick(), check())
  const check = () => assert.deepEqual(checkInvariants(db, rt.live), [])
  return { login, extra, facts, db, clock, rt, calls, work, opens, sessions, send, settled, effect, turn, dl, advance, check }
}

test('Coalescer: one flush per 100 ms window, at once at 8 KiB, nothing after cancel', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const out: string[] = []
    const c = new Coalescer((s) => out.push(s))
    for (let i = 0; i < 30; i++) c.push('a '), mock.timers.tick(250 / 30)
    mock.timers.tick(100)
    assert.equal(out.length, 3)
    assert.equal(out.join(''), 'a '.repeat(30))
    c.push('x'.repeat(8_192))
    assert.equal(out.length, 4)
    c.push('lost')
    c.cancel()
    mock.timers.tick(200)
    assert.equal(out.length, 4)
  } finally {
    mock.timers.reset()
  }
})

test('Coalescer: a word split across two windows is flushed whole (redaction sees the secret entire)', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const out: string[] = []
    const c = new Coalescer((s) => out.push(s))
    const secret = 'sk-canary0123456789abcdef'
    c.push('the key is ' + secret.slice(0, 9))
    mock.timers.tick(100)
    c.push(secret.slice(9) + ' ok')
    mock.timers.tick(100)
    mock.timers.tick(100)
    assert.equal(out.join(''), 'the key is ' + secret + ' ok')
    assert.ok(out.some((x) => x.includes(secret)), JSON.stringify(out))
  } finally {
    mock.timers.reset()
  }
})

test('disk full: a piece of the reply that could not be saved waits, in order, and a finished turn still ends as finished', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const h = harness()
    const a = await h.send()
    const full = () => Object.assign(new Error('database or disk is full'), { errcode: 13 })
    const { text, ended } = h.facts
    const once = (fn: () => void) => () => { h.facts.text = text; h.facts.ended = ended; fn() }
    a.s.emit({ t: 'ack' })
    h.facts.text = once(() => { throw full() })
    a.s.emit({ t: 'text', delta: 'um ' })
    mock.timers.tick(100)
    a.s.emit({ t: 'text', delta: 'dois ' })
    mock.timers.tick(1_000)
    const said = () => h.calls.filter((x) => x.startsWith('text:')).map((x) => x.slice(5)).join('')
    assert.equal(said(), 'um dois ')
    // The text of the end cannot be saved, then the end itself; the CLI leaves meanwhile.
    h.facts.text = () => { throw full() }
    a.s.emit({ t: 'text', delta: 'fim' })
    a.s.emit({ t: 'end', outcome: 'completed' })
    a.s.emit({ t: 'exit', code: 0, signal: null, stderrTail: '' })
    assert.equal(h.turn(a.t).state, 'running')
    h.facts.text = text
    h.facts.ended = once(() => { throw full() })
    h.advance(1_000)
    assert.equal(h.turn(a.t).state, 'running')
    h.advance(1_000)
    assert.deepEqual([h.turn(a.t).state, said()], ['completed', 'um dois fim'])
    // Anything else that fails is not kept: it would never pass.
    const b = await h.send()
    assert.notEqual(b.s, a.s, 'the process that left is not used again')
    b.s.emit({ t: 'ack' })
    h.facts.text = once(() => { throw new Error('bug') })
    b.s.emit({ t: 'text', delta: 'x ' })
    b.s.emit({ t: 'end', outcome: 'completed' })
    assert.equal(h.turn(b.t).state, 'completed')
  } finally {
    mock.timers.reset()
  }
})

test('Coalescer: while saving fails, only the timer tries again, not every piece that arrives', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    let tries = 0, full = true
    const out: string[] = []
    const c = new Coalescer((s) => { tries++; if (full) throw new Error('full'); out.push(s) }, 100, 10)
    for (let i = 0; i < 50; i++) c.push('0123456789 ')
    assert.equal(tries, 1)
    full = false
    mock.timers.tick(1_000)
    mock.timers.tick(200)
    assert.equal(out.join(''), '0123456789 '.repeat(50))
    c.push('0123456789 ')
    assert.equal(out.at(-1), '0123456789 ', 'and at once again after that')
  } finally {
    mock.timers.reset()
  }
})

test('disk full: a turn whose process died ends as soon as it can be saved; nothing more is sent into one that already ended', async () => {
  const h = harness()
  const full = () => { throw Object.assign(new Error('full'), { errcode: 13 }) }
  const { lost, ended } = h.facts
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  h.facts.lost = full
  a.s.emit({ t: 'exit', code: 1, signal: null, stderrTail: 'x' })
  assert.equal(h.turn(a.t).state, 'running')
  h.facts.lost = lost
  h.advance(1_000)
  assert.notEqual(h.turn(a.t).state, 'running')
  assert.equal(h.rt.live.size, 0)

  const b = await h.send()
  b.s.emit({ t: 'ack' })
  h.facts.ended = full
  b.s.emit({ t: 'end', outcome: 'completed' })
  h.facts.ended = ended
  await h.effect('interrupt', { turnId: b.t }) // a steer and an answer look for the live turn the same way
  assert.equal(b.s.interrupts, 0)
  h.advance(1_000)
  assert.equal(h.turn(b.t).state, 'completed')
})

test('closing saves the last words the AI wrote; a crash does not', async () => {
  for (const [how, want] of [['close', 'falta uma palavra'], ['abandon', '']] as const) {
    const h = harness()
    const a = await h.send()
    a.s.emit({ t: 'ack' })
    a.s.emit({ t: 'text', delta: 'falta uma palavra' })
    await h.rt[how]()
    assert.equal(h.calls.filter((x) => x.startsWith('text:')).map((x) => x.slice(5)).join(''), want, how)
    assert.equal(h.turn(a.t).state, 'running')
  }
})

test('a folder that is gone opens no CLI here, but a guest\'s AI has the folder on their machine', async () => {
  const dir = tempDir()
  try {
    const cwd = path.join(dir, 'gone')
    const here = harness({ cwd })
    const { t } = await here.send()
    assert.deepEqual([here.opens.length, JSON.parse(here.turn(t).failure!).code], [0, 'cwd_unavailable'])
    const guest = harness({ cwd, peer: true })
    await guest.send()
    assert.equal(guest.opens.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('an app that closes while the folder is being checked opens no CLI', async () => {
  const h = harness()
  void h.send('oi', false)
  while (!h.rt.live.has('s1')) await new Promise((r) => setImmediate(r))
  await h.rt.close()
  await new Promise((r) => setTimeout(r, 100)) // the check answers from another thread
  assert.equal(h.opens.length, 0)
})

test('a turn: open with our bin and secrets, markSent before the write, coalesced text, end; the process is reused', async () => {
  const h = harness()
  const a = await h.send('Responda só: ok')
  assert.equal(h.opens[0]?.bin.command, 'fake')
  assert.equal(h.opens[0]?.secrets, knownSecrets)
  assert.deepEqual(a.s.sent.map((i) => i.text), ['Responda só: ok'])
  assert.deepEqual(h.calls, ['markSent'])
  assert.equal(h.rt.live.get('s1')?.state, 'busy')
  a.s.emit({ t: 'session', id: 'u1' })
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'text', delta: 'o' })
  a.s.emit({ t: 'text', delta: 'k' })
  h.check()
  a.s.emit({ t: 'usage', usage: { input: 1 } })
  a.s.emit({ t: 'limitInfo', status: 'ok', windows: [{ mins: 300, usedPercent: 42, resetsAt: null }] })
  a.s.emit({ t: 'end', outcome: 'completed' })
  assert.deepEqual(h.calls, ['markSent', 'session:u1', 'text:ok', 'usage', 'limits:claude:42', 'ended:completed'])
  assert.deepEqual(h.work, ['claude:null:true', 'claude:null:false'], 'the usage bar hears when to read again')
  assert.equal(h.rt.live.get('s1')?.state, 'idle')
  h.check()
  const b = await h.send('de novo')
  assert.equal(b.s, a.s)
  assert.equal(h.opens.length, 1)
})

test('a run of the provider\'s own that ends while our message is still to be written does not end our turn', async () => {
  let go = () => {}
  const saved = new Promise<void>((r) => (go = r))
  const cp = { beforeTurn: async (id: string) => void (id !== 't1' && (await saved)), afterTurn: async () => {}, afterTool: async () => {} } as unknown as Checkpoints
  const h = harness({ cp })
  const a = await h.send('1')
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  const b = await h.send('2')
  assert.equal(a.s.sent.length, 1, 'still saving the restore point')
  a.s.emit({ t: 'wake' })
  a.s.emit({ t: 'text', delta: 'own' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  assert.equal(h.turn(b.t).state, 'starting')
  go()
  await settle()
  assert.equal(a.s.sent.length, 2, 'our message still goes')
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'text', delta: 'mine' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  assert.equal(h.turn(b.t).state, 'completed')
  assert.equal(h.calls.filter((x) => x.startsWith('text:')).map((x) => x.slice(5)).join(''), 'own\n\nmine')
  h.check()
})

test('a level change respawns the process and waits for the old close() before opening the new one', async () => {
  const h = harness()
  const a = await h.send()
  let releaseClose = () => {}
  const origClose = a.s.close.bind(a.s)
  a.s.close = () => new Promise<void>((ok) => { releaseClose = () => void origClose().then(ok) })
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.db.exec(`UPDATE agents SET level = 'full'`)
  await h.send(undefined, false)
  assert.equal(h.opens.length, 1, 'new process waits until old close() settles')
  releaseClose()
  await h.settled()
  assert.equal(h.opens.length, 2)
  const b = h.sessions.at(-1)!
  assert.equal(a.s.closed, true)
  assert.notEqual(b, a.s)
  assert.equal(b.spawned.level, 'full')
})

test('a process that never finishes closing does not hold the next message', async (t) => {
  const h = harness()
  const a = await h.send()
  a.s.close = () => new Promise<void>(() => {}) // something it started still holds its pipes
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.db.exec(`UPDATE agents SET level = 'full'`)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await h.send(undefined, false)
  assert.equal(h.opens.length, 1)
  t.mock.timers.tick(MS.closeGrace + 1_000)
  await h.settled()
  assert.equal(h.opens.length, 2)
  t.mock.timers.reset()
})

test('exact future limitInfo resetsAt beats rounded reset time from limit failure text', async () => {
  const h = harness()
  const a = await h.send('hi')
  a.s.emit({ t: 'ack' })
  const exact = h.clock.now() + 2 * 3_600_000
  a.s.emit({ t: 'limitInfo', status: 'rejected', resetsAt: exact })
  a.s.emit({ t: 'end', outcome: 'failed', failure: { class: 'limit', message: 'hit your limit', resetsAt: exact + 3_600_000, source: 'text' } })
  assert.equal(JSON.parse(h.turn(a.t).failure!).resetsAt, exact)

  // A limitInfo reset already in the past does not overwrite the failure's own time.
  const h2 = harness()
  const b = await h2.send('hi')
  b.s.emit({ t: 'ack' })
  const future = h2.clock.now() + 3 * 3_600_000
  b.s.emit({ t: 'limitInfo', status: 'rejected', resetsAt: h2.clock.now() - 60_000 })
  b.s.emit({ t: 'end', outcome: 'failed', failure: { class: 'limit', message: 'hit your limit', resetsAt: future, source: 'text' } })
  assert.equal(JSON.parse(h2.turn(b.t).failure!).resetsAt, future)
})

test('a login that changed: the next turn opens the CLI again and resumes; another login, or a running turn, is left alone', async () => {
  const h = harness()
  const { s } = await h.send()
  s.emit({ t: 'ack' })
  h.rt.relogin('claude', 'work')
  s.emit({ t: 'end', outcome: 'completed' })
  await h.send('dois')
  assert.equal(h.opens.length, 1)
  s.emit({ t: 'ack' })
  h.rt.relogin('claude', null)
  assert.equal(s.closed, false, 'the running turn goes on')
  s.emit({ t: 'limitInfo', status: 'ok', windows: [{ mins: 300, usedPercent: 99, resetsAt: null }] })
  assert.ok(!h.calls.some((x) => x.startsWith('limits:')), 'its usage is of the login of before')
  s.emit({ t: 'end', outcome: 'completed' })
  await h.send('três')
  assert.equal(h.opens.length, 2)
  assert.equal(s.closed, true)
  assert.equal(h.opens[1]!.nativeId, 'u1')

  h.opens.length = 0
  h.sessions.at(-1)!.emit({ t: 'ack' })
  h.sessions.at(-1)!.emit({ t: 'end', outcome: 'completed' })
  h.login.account = 'work'
  await h.send('quatro')
  assert.equal(h.opens.length, 1, 'the chat moved to another account: never the process of the old one')
})

test("a guest's turn never runs in the process that was opened with the owner's connectors, nor the owner's in hers", async () => {
  const h = harness({ caps: { ...CAPS, respawnOn: [] } })
  const turn = async () => {
    const a = await h.send()
    a.s.emit({ t: 'ack' })
    a.s.emit({ t: 'end', outcome: 'completed' })
    await settle()
    return a.s
  }
  const own = await turn()
  h.extra.guest = true
  const hers = await turn()
  assert.deepEqual([own.closed, hers === own, await turn() === hers], [true, false, true])
  delete h.extra.guest
  h.extra.mcp = [{ name: 'notion', command: 'x' }]
  assert.notEqual(await turn(), hers)
  assert.equal(h.opens.length, 3)
  // The connector was turned off meanwhile: the process that was opened with it still has it.
  delete h.extra.mcp
  h.extra.guest = true
  assert.equal(h.opens[2]!.mcp?.length, 1)
  await turn()
  assert.equal(h.opens.length, 4)
})

test('without respawnOn level, a level change reaches the next send in the same process', async () => {
  const h = harness({ caps: { ...CAPS, respawnOn: [] } })
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.db.exec(`UPDATE agents SET level = 'full'`)
  const b = await h.send()
  assert.equal(b.s, a.s)
  assert.equal(h.opens.length, 1)
  assert.deepEqual(a.s.sent.map((i) => i.level), ['ask', 'full'])
})

test('stop between write and ack waits for the ack, then interrupts; without an ack the turn is uncertain', async () => {
  const h = harness()
  const a = await h.send()
  h.db.exec(`UPDATE turns SET stop_requested_at = ${h.clock.now()} WHERE id = '${a.t}'`)
  await h.effect('interrupt', { turnId: a.t })
  assert.equal(a.s.interrupts, 0)
  a.s.emit({ t: 'ack' })
  await settle()
  assert.equal(a.s.interrupts, 1)

  const k = harness()
  const b = await k.send()
  k.db.exec(`UPDATE turns SET stop_requested_at = ${k.clock.now()} WHERE id = '${b.t}'`)
  await k.effect('interrupt', { turnId: b.t })
  k.advance(MS.stopGrace)
  await settle()
  assert.deepEqual([k.turn(b.t).state, k.dl(b.d).state, k.dl(b.d).reason], ['interrupted', 'interrupted', 'uncertain'])
  assert.equal(b.s.interrupts, 0)
  assert.equal(b.s.closed, true)
  assert.equal(k.db.prepare(`SELECT state FROM effects WHERE kind = 'interrupt'`).get()?.state, 'done')
  k.check()
})

test('a stale interrupt never hits the next turn', async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  const b = await h.send()
  b.s.emit({ t: 'ack' })
  await h.effect('interrupt', { turnId: a.t })
  assert.equal(b.s.interrupts, 0)
  assert.equal(h.turn(b.t).state, 'running')
})

test('silence is not an end: interrupt at 5 min, stalled after the grace; any frame resets it', async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  h.advance(299_000)
  a.s.emit({ t: 'signal' })
  h.advance(2_000)
  assert.deepEqual([h.turn(a.t).state, a.s.interrupts], ['running', 0])
  h.advance(299_000)
  assert.deepEqual([h.turn(a.t).state, a.s.interrupts], ['stopping', 1])
  h.advance(MS.stopGrace)
  assert.deepEqual([h.turn(a.t).state, JSON.parse(h.turn(a.t).failure!).class], ['failed', 'stalled'])
  assert.equal(a.s.closed, true)
  assert.equal(h.rt.live.size, 0)
})

test('deadlines: no line after the write is no_start, no ack is uncertain, slow once, quota retry ends now', async () => {
  const r = harness()
  const a = await r.send()
  r.advance(MS.ready)
  assert.deepEqual(r.calls.at(-1), 'ended:failed:no_start')

  const k = harness()
  const b = await k.send()
  b.s.emit({ t: 'signal' })
  k.advance(MS.ack)
  assert.deepEqual([k.turn(b.t).state, k.turn(b.t).end_reason, k.dl(b.d).reason], ['interrupted', 'uncertain', 'uncertain'])
  assert.equal(k.calls.filter((c) => c === 'markSent').length, 1) // never resent

  const s = harness()
  const c = await s.send()
  c.s.emit({ t: 'ack' })
  s.advance(MS.firstReply)
  s.advance(MS.firstReply)
  assert.equal(s.calls.filter((x) => x === 'slow').length, 1)
  c.s.emit({ t: 'retrying', attempt: 1, failure: { class: 'limit', message: 'usage limit', source: 'protocol' } })
  assert.equal(s.calls.at(-1), 'ended:failed:limit')
  assert.equal(c.s.closed, true)
  void a
})

test('a reconnect that recovered never ends the turn; one with nothing after it does', async () => {
  const h = harness()
  const a = await h.send()
  const retrying = () => a.s.emit({ t: 'retrying', attempt: 1, failure: { class: 'network', message: 'reconnecting', source: 'protocol' } })
  a.s.emit({ t: 'ack' })
  for (let i = 0; i < 4; i++) { // hiccups spread over a long task never add up
    retrying()
    a.s.emit({ t: 'text', delta: 'ok' })
    h.advance(MS.retryingWindow)
    assert.equal(h.turn(a.t).state, 'running')
  }
  retrying()
  h.advance(1_000)
  a.s.emit({ t: 'signal' }) // thinking again: the silence limit takes over
  h.advance(MS.retryingWindow)
  assert.equal(h.turn(a.t).state, 'running')
  retrying()
  h.advance(MS.retryingWindow)
  assert.equal(h.calls.at(-1), 'ended:failed:network')
})

test('exit without an end is lost, never completed; the cut continues in the same session', async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'text', delta: 'meio' })
  a.s.emit({ t: 'exit', code: 1, signal: null, stderrTail: 'boom' })
  assert.deepEqual(h.calls.slice(-2), ['text:meio', 'lost:exit'])
  assert.equal(h.turn(a.t).state, 'failed')
  assert.equal((h.db.prepare(`SELECT pin_session FROM deliveries WHERE kind = 'continue'`).get() as Delivery).pin_session, 's1')
  assert.equal(h.rt.live.size, 0)
  h.check()
})

test('an expired question is denied to the live provider; idle sessions close after 10 min', async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'request', id: 'r1', kind: 'approval', summary: 'Bash: echo oi' })
  h.advance(MS.silence) // a pending question pauses the silence watchdog
  assert.equal(a.s.interrupts, 0)
  h.advance(DEFAULT_SETTINGS.attentionTtlMs)
  assert.equal(h.db.prepare(`SELECT state FROM attention`).get()?.state, 'expired')
  await settle()
  assert.deepEqual(a.s.answers, [['r1', { allow: false, note: undefined }]])
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.advance(DEFAULT_SETTINGS.idleCloseMs - 1)
  assert.equal(h.rt.live.size, 1)
  h.advance(1)
  assert.deepEqual([h.rt.live.size, a.s.closed], [0, true])
})

test('an idle CLI that is a whole server closes after a minute', async () => {
  const h = harness({ caps: { ...CAPS, process: 'per_folder_level' } })
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.advance(MS.serverIdle - 1)
  assert.equal(h.rt.live.size, 1)
  h.advance(1)
  assert.deepEqual([h.rt.live.size, a.s.closed], [0, true])
})

test('an idle session with something still running stays open until it ends, or for four hours at most', async () => {
  const idle = async () => {
    const h = harness()
    const a = await h.send()
    a.s.emit({ t: 'ack' })
    a.s.emit({ t: 'end', outcome: 'completed' })
    a.s.busy = () => true
    h.advance(DEFAULT_SETTINGS.idleCloseMs)
    assert.equal(h.rt.live.size, 1)
    return { h, a }
  }
  const x = await idle()
  x.a.s.busy = () => false
  x.h.advance(1)
  assert.deepEqual([x.h.rt.live.size, x.a.s.closed], [0, true])
  const y = await idle()
  y.h.advance(MS.idlePin)
  assert.deepEqual([y.h.rt.live.size, y.a.s.closed], [0, true])
})

test('an AI that used no tool has no server of its own: its idle session closes without a look', async () => {
  let looks = 0
  const h = harness({ servers: { of: async () => (looks++, [{ port: 3334, pid: 7 }]), stop: () => {} } }) // a connector that listens
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.advance(DEFAULT_SETTINGS.idleCloseMs)
  await settle()
  assert.deepEqual([looks, h.rt.live.size, a.s.closed], [0, 0, true])
})

test('an idle session whose AI left a server running stays while it runs: looked at only when it would close, every 10 min', async () => {
  let found = [{ port: 5173, pid: 7 }], looks = 0
  const stopped: number[] = []
  const h = harness({ servers: { of: async (r) => (assert.equal(r.pid, 1), looks++, found), stop: (l) => void stopped.push(...l.map((x) => x.pid)) } })
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'tool', phase: 'start', id: 'u1', name: 'Bash', kind: 'command' })
  a.s.emit({ t: 'tool', phase: 'end', id: 'u1', name: 'Bash', kind: 'command', ok: true })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.advance(DEFAULT_SETTINGS.idleCloseMs - 1)
  await settle()
  assert.equal(looks, 0)
  h.advance(1)
  await settle()
  h.advance(MS.keptCheck - 1)
  await settle()
  assert.deepEqual([looks, h.rt.live.size, a.s.closed], [1, 1, false])
  // The next message goes to the same process, and the idle time counts again from its end.
  const b = await h.send()
  assert.equal(h.opens.length, 1)
  b.s.emit({ t: 'ack' })
  b.s.emit({ t: 'end', outcome: 'completed' })
  h.advance(DEFAULT_SETTINGS.idleCloseMs)
  await settle()
  assert.deepEqual([looks, h.rt.live.size], [2, 1])
  found = []
  h.advance(MS.keptCheck)
  await settle()
  assert.deepEqual([looks, h.rt.live.size, a.s.closed, stopped], [3, 0, true, []])
})

test('a computer too busy to tell whether a server runs: the session is not closed on a guess, it is looked at again soon', async () => {
  let looks = 0
  const h = harness({ servers: { of: async () => { if (++looks === 1) throw new Error('timed out'); return [] }, stop: () => {} } })
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'tool', phase: 'start', id: 'u1', name: 'Bash', kind: 'command' })
  a.s.emit({ t: 'tool', phase: 'end', id: 'u1', name: 'Bash', kind: 'command', ok: true })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.advance(DEFAULT_SETTINGS.idleCloseMs)
  await settle()
  assert.deepEqual([looks, h.rt.live.size, a.s.closed], [1, 1, false])
  h.advance(MS.keptRetry)
  await settle()
  assert.deepEqual([looks, h.rt.live.size, a.s.closed], [2, 0, true])
})

test('a message that arrives during the look keeps its process', async () => {
  let tell = (_: never[]) => {}
  const h = harness({ servers: { of: () => new Promise((ok) => (tell = ok)), stop: () => {} } })
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'tool', phase: 'start', id: 'u1', name: 'Bash', kind: 'command' })
  a.s.emit({ t: 'tool', phase: 'end', id: 'u1', name: 'Bash', kind: 'command', ok: true })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.advance(DEFAULT_SETTINGS.idleCloseMs)
  const b = await h.send()
  tell([])
  await settle()
  assert.deepEqual([b.s.closed, h.rt.live.size, h.opens.length], [false, 1, 1])
})

test('a kept session goes with its server when the chat is deleted or archived, or when five newer ones are kept', async () => {
  const kept = async () => {
    const stopped: number[] = []
    const h = harness({ servers: { of: async (r) => [{ port: 5173, pid: r.id === 's1' ? 7 : 8 }], stop: (l) => void stopped.push(...l.map((x) => x.pid)) } })
    const a = await h.send()
    a.s.emit({ t: 'ack' })
    a.s.emit({ t: 'tool', phase: 'start', id: 'u1', name: 'Bash', kind: 'command' })
    a.s.emit({ t: 'tool', phase: 'end', id: 'u1', name: 'Bash', kind: 'command', ok: true })
    a.s.emit({ t: 'end', outcome: 'completed' })
    h.advance(DEFAULT_SETTINGS.idleCloseMs)
    await settle()
    assert.equal(h.rt.live.size, 1)
    return { h, a, stopped }
  }
  for (const col of ['deleted_at', 'archived_at']) {
    const x = await kept()
    x.h.db.prepare(`UPDATE conversations SET ${col} = 1`).run()
    x.h.advance(1)
    await settle()
    assert.deepEqual([x.h.rt.live.size, x.a.s.closed, x.stopped], [0, true, [7]], col)
  }
  // A server that is a background task of the AI: deleting the chat ends it now, archiving lets the task finish.
  for (const [col, left] of [['archived_at', 1], ['deleted_at', 0]] as const) {
    const stopped: number[] = []
    const h = harness({ servers: { of: async () => [{ port: 5173, pid: 7 }], stop: (l) => void stopped.push(...l.map((x) => x.pid)) } })
    const a = await h.send()
    a.s.emit({ t: 'ack' })
    a.s.emit({ t: 'tool', phase: 'start', id: 'u1', name: 'Bash', kind: 'command' })
    a.s.emit({ t: 'tool', phase: 'end', id: 'u1', name: 'Bash', kind: 'command', ok: true })
    a.s.emit({ t: 'end', outcome: 'completed' })
    a.s.busy = () => true
    h.db.prepare(`UPDATE conversations SET ${col} = 1`).run()
    h.advance(1)
    await settle()
    assert.deepEqual([h.rt.live.size, stopped], [left, left ? [] : [7]], col)
  }
  const y = await kept()
  const live = y.h.rt.live as Map<string, any>
  const mine = live.get('s1')
  for (let i = 1; i <= MAX.keptServers; i++) live.set(`x${i}`, { ...mine, sid: `x${i}`, kept: i < MAX.keptServers ? mine.kept : undefined,
    lastActivity: mine.lastActivity + (i < MAX.keptServers ? i : 0), session: { ...mine.session, pid: 100 + i } })
  live.get(`x${MAX.keptServers}`).lastActivity = mine.lastActivity
  mine.lastActivity -= 1 // the one longest without a message
  y.h.rt.tick()
  await settle()
  assert.deepEqual([[...live.keys()], y.stopped], [['x1', 'x2', 'x3', 'x4', 'x5'], [7]])
})

test('an idle session stays for a queued message, also one whose rest is over; a running rest lets it close', async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  h.db.prepare(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m9', 'c1', 'person', 'de novo', ?)`).run(START)
  h.db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, created_at, updated_at)
    VALUES ('d9', 'm9', 'c1', 'a1', 'c1:a1', 'person', 'd9', 'queued', ?, ?)`).run(START, START)
  const hold = (until: number) => h.db.prepare(`UPDATE deliveries SET hold_reason = 'rest', hold_until = ? WHERE id = 'd9'`).run(until)
  h.advance(DEFAULT_SETTINGS.idleCloseMs)
  assert.equal(h.rt.live.size, 1)
  hold(h.clock.now()) // over: it starts at the next pump, on this CLI
  h.advance(1)
  assert.equal(h.rt.live.size, 1)
  hold(h.clock.now() + 3_600_000) // no login for an hour: the next try spawns afresh
  h.advance(1)
  assert.deepEqual([h.rt.live.size, a.s.closed], [0, true])

  const n = harness() // a bot with no AI holds its message until someone picks one; that does not keep this CLI up
  const b = await n.send()
  b.s.emit({ t: 'ack' })
  b.s.emit({ t: 'end', outcome: 'completed' })
  n.db.prepare(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('m9', 'c1', 'person', 'de novo', ?)`).run(START)
  n.db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, hold_reason, created_at, updated_at)
    VALUES ('d9', 'm9', 'c1', 'a1', 'c1:a1', 'person', 'd9', 'queued', 'no_ai', ?, ?)`).run(START, START)
  n.advance(DEFAULT_SETTINGS.idleCloseMs)
  assert.deepEqual([n.rt.live.size, b.s.closed], [0, true])
})

test('a sleep jump shifts in-memory deadlines and fails nothing', async () => {
  const h = harness({ sleepGapMs: 30_000 })
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  h.advance(2 * 3_600_000)
  assert.deepEqual([h.turn(a.t).state, a.s.interrupts, a.s.closed], ['running', 0, false])
})

test('quiet: a notice at 90 s without a frame, once; any frame clears it; never with a question; an open tool too', async () => {
  const quiet = (h: ReturnType<typeof harness>) => h.calls.filter((c) => c.startsWith('quiet:'))
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'text', delta: 'oi' })
  const last = h.clock.now()
  h.advance(89_000)
  assert.deepEqual(quiet(h), [])
  h.advance(1_000)
  assert.deepEqual(quiet(h), [`quiet:${last}`])
  assert.equal(h.rt.quiet(a.t), last)
  h.advance(30_000)
  assert.equal(quiet(h).length, 1, 'once')
  a.s.emit({ t: 'text', delta: ' de novo' })
  assert.deepEqual(quiet(h).at(-1), 'quiet:null')
  assert.equal(h.rt.quiet(a.t), undefined)
  h.advance(299_000)
  assert.deepEqual([h.turn(a.t).state, quiet(h).length], ['running', 3], 'a new quiet spell, its own notice')
  h.advance(1_000) // the E1 interrupt is unchanged: 5 min after the last frame
  assert.deepEqual([h.turn(a.t).state, a.s.interrupts], ['stopping', 1])

  const q = harness()
  const b = await q.send()
  b.s.emit({ t: 'ack' })
  b.s.emit({ t: 'request', id: 'r1', kind: 'approval', summary: 'Bash' })
  q.advance(200_000)
  assert.deepEqual(quiet(q), [], 'a pending question')
  const closed = q.clock.now() + 500
  q.db.prepare(`UPDATE attention SET state = 'answered', decision = 'allow', closed_at = ? WHERE id = 'q-r1'`).run(closed)
  q.advance(MS.quiet)
  assert.deepEqual(quiet(q), [], 'counts from closed_at')
  q.advance(500)
  assert.deepEqual(quiet(q), [`quiet:${closed}`])

  const k = harness()
  const c = await k.send()
  c.s.emit({ t: 'ack' })
  c.s.emit({ t: 'tool', phase: 'start', id: 'u1', name: 'Bash', kind: 'command' })
  const started = k.clock.now()
  k.advance(200_000) // a long quiet command: the notice, but the E1 interrupt waits for the longer tool silence
  assert.deepEqual([quiet(k), c.s.interrupts], [[`quiet:${started}`], 0], 'an open tool')
})

test('quiet: a sleep jump re-emits the shifted frame time; the snapshot carries it', async () => {
  const h = harness({ sleepGapMs: 30_000 })
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  const last = h.clock.now()
  for (let i = 0; i < 9; i++) h.advance(10_000)
  assert.deepEqual(h.calls.filter((c) => c.startsWith('quiet:')), [`quiet:${last}`])
  h.advance(3_600_000)
  assert.deepEqual(h.calls.filter((c) => c.startsWith('quiet:')).at(-1), `quiet:${last + 3_600_000}`)
  assert.equal(h.rt.quiet(a.t), last + 3_600_000)

  const ack = { send: (s: ScriptedSession) => void setImmediate(() => (s.emit({ t: 'ack' }), s.emit({ t: 'text', delta: 'oi' }))) }
  const sc = scripted(TK_CAPS, ack)
  const te = await openTestEngine({ adapters: { codex: sc.adapter } })
  try {
    await chat(te, { agent: { provider: 'codex', model: 'm' } })
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'oi' }))
    await te.idle()
    const at = te.clock.now()
    te.advance(MS.quiet)
    const ev = rows(te, `SELECT data FROM events WHERE type = 'turn.quiet'`).map((e) => JSON.parse(e.data))
    assert.deepEqual(ev.map((d) => [d.turnId, d.since]), [[lastTurn(te).id, at]])
    assert.equal(te.engine.snapshot('c1')!.turn!.quietSince, at)
    sc.sessions[0]!.emit({ t: 'text', delta: '!' })
    assert.equal(JSON.parse(rows(te, `SELECT data FROM events WHERE type = 'turn.quiet' ORDER BY seq DESC`)[0]!.data).since, null)
    assert.equal(te.engine.snapshot('c1')!.turn!.quietSince, undefined)
  } finally {
    await te.close()
  }
})

test('after detach no fact is written; a crash in a flush timer never escapes', async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  h.rt.detach()
  a.s.emit({ t: 'text', delta: 'x' })
  a.s.emit({ t: 'end', outcome: 'completed' })
  assert.deepEqual(h.calls, ['markSent'])
  assert.equal(h.turn(a.t).state, 'running') // left for the next boot

  const k = harness()
  const b = await k.send()
  b.s.emit({ t: 'ack' })
  const fired = armFailpoint('delta.before_flush')
  try {
    b.s.emit({ t: 'text', delta: 'parcial' })
    assert.equal(await fired, 'delta.before_flush')
    assert.equal(crashed(), true)
    await k.rt.idle()
  } finally {
    void armFailpoint(undefined)
  }
  assert.ok(!k.calls.some((c) => c.startsWith('text:')))
})

test('idle() settles once the worker and the provider are quiet', async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'text', delta: 'ok' })
  await h.rt.idle()
  assert.deepEqual(h.calls.slice(-1), ['text:ok'])
})

// --- E3: restore points, answers, todos, steer handed back --------------------------------------------------------

/** A Checkpoints that logs each call into the harness calls (the order against markSent and the end is the point). */
function cpLog(calls: string[], o: { before?: (read: () => void) => Promise<void> } = {}): Checkpoints {
  return {
    beforeTurn: async (id, read = () => {}) => void (calls.push(`before:${id}`), await o.before?.(read)),
    afterTool: (id, tool) => void calls.push(`afterTool:${id}:${tool}`),
    afterTurn: async (id) => void calls.push(`after:${id}`),
  }
}

test('checkpoints: before ahead of the write, after every outward tool end (not reads, not denied), after the end', async () => {
  const calls: string[] = []
  const h = harness({ cp: cpLog(calls) })
  const a = await h.send()
  assert.deepEqual(calls, [`before:${a.t}`])
  assert.deepEqual(h.calls, ['markSent'], 'the write comes after the before capture')
  a.s.emit({ t: 'ack' })
  for (const [id, kind, denied] of [['r', 'read'], ['w', 'file_change'], ['x', 'command', true], ['g', 'subagent']] as const) {
    a.s.emit({ t: 'tool', phase: 'start', id, name: id, kind })
    a.s.emit({ t: 'tool', phase: 'end', id, name: id, kind, ok: true, ...(denied && { denied }) })
  }
  a.s.emit({ t: 'end', outcome: 'completed' })
  await settle()
  assert.deepEqual(calls, [`before:${a.t}`, `afterTool:${a.t}:w`, `afterTool:${a.t}:g`, `after:${a.t}`])
  assert.ok(h.calls.indexOf('ended:completed') >= 0)
})

test('checkpoints: the write waits for the folder to be read, not for the point to be saved; a failing one never fails the turn', async () => {
  const calls: string[] = []
  let read = () => {}, saved = () => {}
  let fail = false
  const h = harness({ cp: cpLog(calls, { before: (onRead) => (fail ? Promise.reject(new Error('git broke'))
    : new Promise<void>((ok) => ((read = onRead), (saved = ok)))) }) })
  const a = await h.send()
  assert.equal(a.s.sent.length, 0, 'nothing written while the folder is being read')
  read()
  await settle()
  assert.deepEqual(a.s.sent.map((i) => i.text), ['oi'], 'sent although the point is still being saved')
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'tool', phase: 'start', id: 'w', name: 'w', kind: 'file_change' })
  a.s.emit({ t: 'tool', phase: 'end', id: 'w', name: 'w', kind: 'file_change', ok: true })
  a.s.emit({ t: 'exit', code: 1, signal: null, stderrTail: '' })
  await settle()
  assert.deepEqual(calls, [`before:${a.t}`], 'the later captures compare with a saved point')
  saved()
  await settle()
  assert.deepEqual(calls, [`before:${a.t}`, `afterTool:${a.t}:w`, `after:${a.t}`], 'a lost turn still gets its after')
  fail = true
  const b = await h.send('dois')
  assert.deepEqual(b.s.sent.at(-1)?.text, 'dois', 'a failed before capture is skipped, the turn goes on')
  h.check()
})

test("a CLI's question about the app's own tool is answered at once; what starts other work still reaches the person", async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  const ask = (id: string, detail: object) => a.s.emit({ t: 'request', id, kind: 'approval', summary: id, detail })
  // As recorded from Claude Code, Codex and Antigravity.
  ask('claude', { tool: 'mcp__openwizard__browser_click', input: { ref: 'e4' } })
  ask('codex', { serverName: 'openwizard', tool: 'search_notes', input: { serverName: 'openwizard', message: 'Allow the openwizard MCP server to run tool "search_notes"?' } })
  ask('antigravity', { tool: 'execute', input: { Arguments: { query: 'menu' }, ServerName: 'openwizard', ToolName: 'tool_search' } })
  const asked = [['delegate', { tool: 'mcp__openwizard__delegate_task', input: {} }], ['mail', { tool: 'mcp__openwizard__m365_mail_read', input: {} }],
    ['shell', { tool: 'Bash', input: { command: 'mcp__openwizard__browser_click' } }], ['other', { tool: 'mcp__notes__search_notes', input: {} }],
    ['otherCodex', { tool: 'search_notes', input: { serverName: 'notes' } }], ['otherAgy', { tool: 'execute', input: { ServerName: 'notes', ToolName: 'tool_search' } }]] as const
  for (const [id, detail] of asked) ask(id, detail)
  await settle()
  assert.deepEqual(a.s.answers, [['claude', { allow: true }], ['codex', { allow: true }], ['antigravity', { allow: true }]])
  assert.deepEqual((h.db.prepare('SELECT provider_request_id id FROM attention ORDER BY rowid').all() as { id: string }[]).map((x) => x.id), asked.map(([id]) => id))
})

test('handing work to the member the person put under this AI is not asked about', async () => {
  const h = harness({ delegates: true })
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'request', id: 'd', kind: 'approval', summary: 'd', detail: { tool: 'mcp__openwizard__delegate_task', input: { agent: 'Theo' } } })
  a.s.emit({ t: 'request', id: 'r', kind: 'approval', summary: 'r', detail: { tool: 'mcp__openwizard__create_routine', input: {} } })
  await settle()
  assert.deepEqual(a.s.answers, [['d', { allow: true }]])
  assert.equal((h.db.prepare('SELECT count(*) n FROM attention').get() as { n: number }).n, 1, 'a routine still asks')
})

test('answers reach the session; todos and a handed-back steer become facts', async () => {
  const h = harness()
  const a = await h.send()
  a.s.emit({ t: 'ack' })
  a.s.emit({ t: 'request', id: 'q1', kind: 'question', summary: 'Cor?', questions: [{ id: '0', text: 'Cor?', options: [{ label: 'Verde' }], multi: false }] })
  await h.effect('answer', { attentionId: 'q-q1', turnId: a.t, requestId: 'q1', allow: true, answers: [{ id: '0', choices: ['Verde'] }] })
  assert.deepEqual(a.s.answers, [['q1', { allow: true, note: undefined, answers: [{ id: '0', choices: ['Verde'] }] }]])
  a.s.emit({ t: 'todos', items: [{ text: 'a', state: 'done' }, { text: 'b', state: 'pending' }] })
  a.s.emit({ t: 'steerRefused', deliveryIds: ['d9'] })
  a.s.emit({ t: 'requestGone', id: 'q1' })
  assert.deepEqual(h.calls.filter((c) => /^(todos|steerRefused|requestGone)/.test(c)), ['todos:done,pending', 'steerRefused:d9', 'requestGone:q1'])
})

test('what an agent types into a page never reaches the facts: input, summary and result, however the CLI names the tool', async () => {
  const seen: unknown[] = []
  const h = harness()
  const a = await h.send()
  const { tool, request } = h.facts
  h.facts.tool = (id, e) => (seen.push(e), tool(id, e))
  h.facts.request = (id, e) => (seen.push(e), request(id, e))
  a.s.emit({ t: 'ack' })
  const calls = [['mcp__openwizard__browser_type', { ref: 'e1', text: 'S3GREDO' }], ['openwizard/browser_fill', { fields: [{ ref: 'e1', value: 'S3GREDO' }] }],
    ['openwizard_browser_type', { ref: 'e1', text: 'S3GREDO' }], ['execute', { ServerName: 'openwizard', ToolName: 'browser_type', Arguments: { text: 'S3GREDO' } }],
    ['browser_type(ref: e1, text: S3GREDO)', undefined]] as const
  for (const [i, [name, input]] of calls.entries()) {
    a.s.emit({ t: 'tool', phase: 'start', id: `u${i}`, name, kind: 'mcp', input, summary: 'S3GREDO' })
    a.s.emit({ t: 'tool', phase: 'end', id: `u${i}`, name, kind: 'mcp', ok: true, output: 'S3GREDO' })
  }
  a.s.emit({ t: 'request', id: 'q1', kind: 'approval', summary: 'S3GREDO', detail: { tool: 'mcp__other__browser_type', input: { text: 'S3GREDO' } } })
  a.s.emit({ t: 'request', id: 'q2', kind: 'approval', summary: 'browser_type(ref: e1, text: S3GREDO)', detail: { toolCall: { title: 'browser_type(ref: e1, text: S3GREDO)' } } })
  a.s.emit({ t: 'request', id: 'q3', kind: 'approval', summary: 'x', detail: { tool: 'execute', input: { ToolName: 'browser_type', ServerName: 'x', Arguments: { text: 'S3GREDO' } }, toolCall: { args: { text: 'S3GREDO' }, rawInput: { Arguments: { text: 'S3GREDO' } } } } })
  a.s.emit({ t: 'tool', phase: 'end', id: 'r1', name: 'mcp__openwizard__browser_read', kind: 'mcp', ok: true, output: '- [e1] input (value="S3GREDO\\"S3GREDO", focused)\n- [e2] input "Nome"' })
  a.s.emit({ t: 'tool', phase: 'end', id: 'r2', name: 'openwizard/browser_read', kind: 'mcp', ok: true, output: JSON.stringify([{ text: '(value="S3GREDO\\"S3GREDO") fim' }]) })
  a.s.emit({ t: 'tool', phase: 'start', id: 'b', name: 'Bash', kind: 'command', input: { command: 'ls' }, summary: 'ls' })
  assert.equal(seen.length, calls.length * 2 + 6)
  assert.ok(!JSON.stringify(seen).includes('S3GREDO'))
  assert.deepEqual((seen.at(-1) as { input?: unknown }).input, { command: 'ls' })
  assert.match(JSON.stringify(seen), /\[e2\] input .*Nome/)
  const shell = { t: 'request', id: 'q4', kind: 'approval', summary: 'grep browser_type a.txt', detail: { tool: 'Bash', input: { command: 'grep browser_type a.txt' } } } as const
  a.s.emit(shell)
  assert.deepEqual(seen.at(-1), shell, 'a command that only mentions the tool is shown whole')
})
