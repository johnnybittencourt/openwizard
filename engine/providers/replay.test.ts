// Drives the fake CLI like an adapter would, with fresh client ids, against every recording.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../../shared/brand.js'
import { serveRecording } from './fake-http.js'
import { parseRecording, UUID } from './recording.js'

const dir = fileURLToPath(new URL('../../../engine/providers/recordings/', import.meta.url))
const fake = fileURLToPath(new URL('./fake-cli.js', import.meta.url))
const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
const load = (f: string) => parseRecording(readFileSync(dir + f, 'utf8'))
const REC = `${BRAND.envPrefix}_FAKE_RECORDING`

function run(file: string, args: string[], input: string[], env: Record<string, string> = {}) {
  const p = spawn(process.execPath, [fake, ...args], { env: { ...process.env, [REC]: path.resolve(dir, file), ...env }, stdio: 'pipe' })
  let out = ''
  let err = ''
  p.stdout.on('data', (d) => (out += d))
  p.stderr.on('data', (d) => (err += d))
  p.stdin.on('error', () => {})
  p.stdin.end(input.map((l) => l + '\n').join(''))
  return new Promise<{ code: number | null; out: string[]; err: string }>((ok) => p.on('close', (code) => ok({ code, out: out.split('\n').filter(Boolean), err })))
}

for (const f of files.filter((f) => load(f).header.transport === 'stdio')) {
  test(`replay ${f} with new client ids`, async () => {
    const rec = load(f)
    const map = new Map<string, string>()
    const nums = new Map<number, number>()
    // Client-chosen ids: argv UUIDs, jsonrpc id, control request_id, clientUserMessageId.
    const args = rec.header.args.map((a) => (UUID.test(a) ? (map.set(a, randomUUID()), map.get(a)!) : a))
    const inputs: string[] = []
    const expected: string[] = []
    const known = new Map(map)
    const swap = (line: string) => {
      let s = line
      for (const [a, b] of known) s = s.replaceAll(a, b)
      try {
        const m = JSON.parse(s) as Record<string, unknown>
        if (typeof m.id === 'number' && nums.has(m.id) && !('method' in m)) s = JSON.stringify({ ...m, id: nums.get(m.id) })
      } catch {}
      return s
    }
    for (const e of rec.events) {
      if (e.dir === 'out') expected.push(swap(e.line))
      if (e.dir !== 'in' || 'eof' in e) continue
      const o = JSON.parse(e.line) as Record<string, any>
      if (typeof o.id === 'number') nums.set(o.id, o.id + 1000), (o.id += 1000)
      for (const holder of [o, o.params ?? {}])
        for (const k of ['request_id', 'clientUserMessageId'])
          if (typeof holder[k] === 'string') known.set(holder[k], randomUUID()), (holder[k] = known.get(holder[k]))
      inputs.push(JSON.stringify(o))
    }
    const r = await run(f, args, inputs)
    assert.equal(r.code, rec.exit.code ?? 0, r.err)
    assert.deepEqual(r.out, expected)
  })
}

test('wrong input shape exits 3 with a clear error', async () => {
  const f = files.find((f) => load(f).header.transport === 'stdio')!
  const r = await run(f, load(f).header.args, ['{"type":"bogus"}'])
  assert.equal(r.code, 3)
  assert.match(r.err, /não corresponde à gravação/)
})

test('stdin closed early exits like the real CLI', async () => {
  const f = files.find((f) => load(f).header.transport === 'stdio')!
  const r = await run(f, load(f).header.args, [])
  assert.equal(r.code, load(f).exit.code ?? 0)
})

test('output recorded after stdin closed still plays', async (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'fake-cli-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const header = { kind: 'header', cli: 'codex', cliVersion: '1', model: 'm', recordedAt: '2026-10-29', transport: 'stdio', args: [], scenario: 'eof', notes: '' }
  const rows = [header, { dir: 'in', dt: 0, line: '{"id":1,"method":"ping"}' }, { dir: 'out', dt: 0, line: '{"id":1,"result":{}}' }, { dir: 'in', dt: 0, eof: true }, { dir: 'err', dt: 0, line: 'shutting down' }, { dir: 'out', dt: 0, line: '{"method":"bye"}' }, { kind: 'exit', code: 0, signal: null }]
  writeFileSync(path.join(tmp, 'eof.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'))
  const r = await run(path.join(tmp, 'eof.jsonl'), [], ['{"id":7,"method":"ping"}'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(r.out, ['{"id":7,"result":{}}', '{"method":"bye"}'])
  assert.match(r.err, /shutting down/)
})

const sseData = async (res: Response, n: number) => {
  const got: string[] = []
  const dec = new TextDecoder()
  let buf = ''
  for await (const chunk of res.body!) {
    buf += dec.decode(chunk as Uint8Array, { stream: true })
    for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) got.push(buf.slice(0, i).replace(/^data: /, ''))
    if (got.length >= n) break
  }
  return got
}

for (const f of files.filter((f) => load(f).header.transport === 'http')) {
  test(`fake http serves ${f} and checks the password`, async () => {
    const rec = load(f)
    const { server, url } = await serveRecording(rec, { password: 'pw' })
    const auth = (pw: string) => ({ authorization: 'Basic ' + Buffer.from(`opencode:${pw}`).toString('base64'), 'content-type': 'application/json' })
    try {
      assert.equal((await fetch(url + '/session', { method: 'POST', headers: auth('wrong') })).status, 401)
      const sse = await fetch(url + '/event', { headers: auth('pw') })
      let body = false // sse after a streamed res is that response's body, not /event
      const want = rec.events.flatMap((e) => ((body = e.dir === 'res' ? !!e.stream : e.dir === 'req' ? false : body), e.dir === 'sse' && !body ? [e.data] : []))
      const streamed = sseData(sse, want.length)
      for (const [i, e] of rec.events.entries()) {
        if (e.dir !== 'req') continue
        const r = await fetch(url + e.path, { method: e.method, headers: auth('pw'), body: e.body === null ? undefined : JSON.stringify(e.body) })
        const res = rec.events.slice(i).find((x) => x.dir === 'res')!
        assert.equal(r.status, res.dir === 'res' ? res.status : 0)
        const text = await r.text()
        if (res.dir === 'res' && !res.stream) assert.deepEqual(text ? JSON.parse(text) : null, res.body)
      }
      assert.deepEqual(await streamed, want)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  test(`fake cli runs ${f} as a server with the real port in its banner`, async () => {
    const p = spawn(process.execPath, [fake], { env: { ...process.env, [REC]: dir + f, OPENCODE_SERVER_PASSWORD: 'pw' }, stdio: 'pipe' })
    try {
      const url = await new Promise<string>((ok) => p.stdout.on('data', (d) => /http:\/\/127\.0\.0\.1:\d+/.test(String(d)) && ok(/http:\/\/127\.0\.0\.1:\d+/.exec(String(d))![0])))
      const q = load(f).events.find((e) => e.dir === 'req')!
      if (q.dir !== 'req') return
      assert.equal((await fetch(url + q.path, { method: q.method })).status, 401)
      const r = await fetch(url + q.path, { method: q.method, headers: { authorization: 'Basic ' + Buffer.from('opencode:pw').toString('base64') }, body: q.body === null ? undefined : JSON.stringify(q.body) })
      assert.ok(r.status < 300, String(r.status))
    } finally {
      p.kill()
    }
  })
}

// --- fake buttons and the INLOG oracle ---------------------------------------------------------------

const KNOB = `${BRAND.envPrefix}_FAKE_`
const tmpRec = (t: { after: (f: () => void) => void }, rows: object[]) => {
  const d = mkdtempSync(path.join(tmpdir(), 'fake-cli-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  writeFileSync(path.join(d, 'r.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'))
  return { file: path.join(d, 'r.jsonl'), inlog: path.join(d, 'inlog.jsonl') }
}
const stdioHeader = { kind: 'header', cli: 'claude', cliVersion: '1', model: 'm', recordedAt: '2026-10-29', transport: 'stdio', args: [], scenario: 'k', notes: '' }
const five = [stdioHeader, { dir: 'in', dt: 0, line: '{"type":"go"}' }, ...[1, 2, 3, 4, 5].map((n) => ({ dir: 'out', dt: 0, line: `{"n":${n}}` })), { kind: 'exit', code: 0, signal: null }]
const inlogOf = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>)

test('the plan usage asked in the middle of a turn is answered beside the recording, which goes on', async (t) => {
  for (const [ask, answer] of [
    ['{"type":"control_request","request_id":"u1","request":{"subtype":"get_usage","skip_behaviors":true}}', '{"type":"control_response","response":{"subtype":"success","request_id":"u1","response":{"rate_limits_available":false}}}'],
    ['{"id":9,"method":"account/rateLimits/read","params":null}', '{"id":9,"result":{"rateLimits":null}}'],
  ] as const) {
    const { file, inlog } = tmpRec(t, five)
    const r = await run(file, [], [ask, '{"type":"go"}'], { [KNOB + 'INLOG']: inlog })
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(r.out, [answer, '{"n":1}', '{"n":2}', '{"n":3}', '{"n":4}', '{"n":5}'])
    assert.equal(inlogOf(inlog).filter((e) => e.kind === 'in').length, 2)
  }
})

test('the plan usage read by its own process takes no queued recording', async (t) => {
  const q = mkdtempSync(path.join(tmpdir(), 'fake-cli-'))
  t.after(() => rmSync(q, { recursive: true, force: true }))
  writeFileSync(path.join(q, '00000.json'), JSON.stringify({ recording: path.resolve(dir, 'claude-turn.jsonl') }))
  const p = spawn(process.execPath, [fileURLToPath(new URL('../testkit.js', import.meta.url)), q, '-p', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config'], { stdio: 'pipe' })
  let out = ''
  p.stdout.on('data', (d) => (out += d))
  p.stdin.on('error', () => {})
  p.stdin.end('{"type":"control_request","request_id":"u1","request":{"subtype":"get_usage"}}\n')
  await new Promise((ok) => p.on('close', ok))
  assert.match(out, /"rate_limits_available":false/)
  assert.deepEqual(readdirSync(q), ['00000.json'])
})

test('DUP_AT writes that line twice; INLOG has argv, every stdin line and eof', async (t) => {
  const { file, inlog } = tmpRec(t, five)
  const r = await run(file, ['--flag', 'x'], ['{"type":"go"}'], { [KNOB + 'DUP_AT']: '2', [KNOB + 'INLOG']: inlog })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(r.out, ['{"n":1}', '{"n":2}', '{"n":2}', '{"n":3}', '{"n":4}', '{"n":5}'])
  const log = inlogOf(inlog).filter((e) => !['wait', 'stall', 'exit'].includes(e.kind)) // quiet marks, see testkit idle()
  assert.deepEqual(log.map((e) => e.kind).slice(0, 2), ['spawn', 'in']) // 'eof' only if stdin closed before the fake left
  assert.deepEqual(log[0]!.argv, ['--flag', 'x'])
  assert.equal(log[1]!.line, '{"type":"go"}')
  assert.ok(log.every((e) => typeof e.pid === 'number' && typeof e.at === 'number'))
})

test('EXIT_AT dies abruptly with 137 after n lines', async (t) => {
  const { file } = tmpRec(t, five)
  const r = await run(file, [], ['{"type":"go"}'], { [KNOB + 'EXIT_AT']: '2' })
  assert.equal(r.code, 137)
  assert.deepEqual(r.out, ['{"n":1}', '{"n":2}'])
})

for (const knob of ['STALL_AT', 'CLOSE_AT'])
  test(`${knob} goes quiet after n lines and stays alive${knob === 'CLOSE_AT' ? ' with stdout closed' : ''}`, async (t) => {
    const { file, inlog } = tmpRec(t, five)
    const p = spawn(process.execPath, [fake], { env: { ...process.env, [REC]: file, [KNOB + knob]: '2', [KNOB + 'INLOG']: inlog }, stdio: 'pipe' })
    t.after(() => p.kill())
    let out = ''
    let closed = false
    p.stdout.on('data', (d) => (out += d)).on('end', () => (closed = true))
    const kinds = () => (existsSync(inlog) ? inlogOf(inlog).map((e) => e.kind) : [])
    const until = async (ok: () => boolean) => { for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)) }
    p.stdin.write('{"type":"go"}\n')
    await until(() => kinds().includes('stall'))
    p.stdin.write('{"type":"later"}\n') // still logged while quiet
    await until(() => kinds().filter((k) => k === 'in').length === 2 && (closed || knob !== 'CLOSE_AT' || process.platform === 'win32')) // EOF lands after 'stall'
    await new Promise((r) => setTimeout(r, 100)) // nothing more may come out
    assert.equal(out, '{"n":1}\n{"n":2}\n')
    assert.equal(p.exitCode, null)
    if (process.platform !== 'win32') assert.equal(closed, knob === 'CLOSE_AT') // Windows keeps the pipe open
    assert.deepEqual(inlogOf(inlog).map((e) => e.line).filter(Boolean), ['{"type":"go"}', '{"type":"later"}'])
  })

test('SPAWN_CHILD starts a sleeping grandchild and names it on stderr', async (t) => {
  const { file } = tmpRec(t, five)
  const r = await run(file, [], ['{"type":"go"}'], { [KNOB + 'SPAWN_CHILD']: '1' })
  const pid = Number(/fake-cli: child (\d+)/.exec(r.err)?.[1])
  assert.ok(pid > 0, r.err)
  assert.doesNotThrow(() => process.kill(pid, 0)) // alive after the fake left
  process.kill(pid)
})

const httpRec = [
  { ...stdioHeader, cli: 'openai', transport: 'http' },
  { dir: 'req', method: 'POST', path: '/v1/chat/completions', body: { stream: true } },
  { dir: 'res', status: 200, body: null, stream: true },
  { dir: 'sse', dt: 0, data: '{"d":"a"}' },
  { dir: 'sse', dt: 0, data: '{"d":"b"}' },
  { dir: 'sse', dt: 0, data: '[DONE]' },
  { dir: 'req', method: 'GET', path: '/session/ses_AAAAAAAAAAAA', body: null },
  { dir: 'res', status: 200, body: { id: 'ses_AAAAAAAAAAAA' } },
  { dir: 'sse', dt: 0, data: '{"properties":{"sessionID":"ses_AAAAAAAAAAAA"}}' },
  { kind: 'exit', code: 0, signal: null },
]

test('fake http streams a response body, keeps it off /event, rewrites ids from the request path, logs requests', async (t) => {
  const { file, inlog } = tmpRec(t, httpRec)
  const { server, url } = await serveRecording(parseRecording(readFileSync(file, 'utf8')), { knobs: { inlog } })
  t.after(() => (server.closeAllConnections(), server.close()))
  const events = sseData(await fetch(url + '/event'), 1)
  const r = await fetch(url + '/v1/chat/completions', { method: 'POST', body: '{"stream":true}' })
  assert.match(r.headers.get('content-type')!, /event-stream/)
  assert.equal(await r.text(), 'data: {"d":"a"}\n\ndata: {"d":"b"}\n\ndata: [DONE]\n\n')
  assert.deepEqual(await (await fetch(url + '/session/ses_BBBBBBBBBBBB')).json(), { id: 'ses_BBBBBBBBBBBB' })
  assert.deepEqual(await events, ['{"properties":{"sessionID":"ses_BBBBBBBBBBBB"}}'])
  assert.deepEqual(inlogOf(inlog).map((e) => [e.kind, e.method, e.path, e.body]), [
    ['req', 'GET', '/event', null], ['req', 'POST', '/v1/chat/completions', { stream: true }], ['req', 'GET', '/session/ses_BBBBBBBBBBBB', null]])
})

test('STALL_AT on a streamed body: the stream stays open after n events', async (t) => {
  const { file } = tmpRec(t, httpRec)
  const { server, url } = await serveRecording(parseRecording(readFileSync(file, 'utf8')), { knobs: { stallAt: 1 } })
  t.after(() => (server.closeAllConnections(), server.close()))
  const ctl = new AbortController()
  const r = await fetch(url + '/v1/chat/completions', { method: 'POST', body: '{}', signal: ctl.signal })
  const got = sseData(r, 2).catch(() => 'aborted')
  setTimeout(() => ctl.abort(), 400)
  assert.equal(await got, 'aborted') // never got a second event nor an end
})
