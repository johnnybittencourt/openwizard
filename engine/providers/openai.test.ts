// OpenAI-compatible adapter against the fake HTTP server. Synthetic streams until real Ollama recordings exist.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { freePort } from '../procs.js'
import type { Failure, OpenOpts, ProviderEvent } from '../model.js'
import { serveRecording, type Knobs } from './fake-http.js'
import { openai, sseLines } from './openai.js'
import { parseRecording } from './recording.js'

const REC = fileURLToPath(new URL('../../../engine/providers/recordings/', import.meta.url))
const hdr = { kind: 'header', cli: 'openai', cliVersion: '0', model: 'qwen2.5:0.5b', recordedAt: '2026-10-29', transport: 'http', args: [], scenario: 'synthetic', notes: '' }
const exit = { kind: 'exit', code: 0, signal: null }
const chunk = (o: object) => ({ dir: 'sse', dt: 0, data: JSON.stringify(o) })
const delta = (content: string) => chunk({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })
const STREAM = [hdr, { dir: 'req', method: 'POST', path: '/v1/chat/completions', body: null }, { dir: 'res', status: 200, body: null, stream: true },
  delta('o'), delta('k'), chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  chunk({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 } }), { dir: 'sse', dt: 0, data: '[DONE]' }, exit]

async function serve(t: TestContext, rows: object[], knobs: Knobs = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'openai-test-'))
  const inlog = path.join(dir, 'inlog.jsonl')
  const { server, url } = await serveRecording(parseRecording(rows.map((r) => JSON.stringify(r)).join('\n')), { knobs: { ...knobs, inlog } })
  t.after(() => (server.closeAllConnections(), server.close(), rmSync(dir, { recursive: true, force: true })))
  const reqs = () => (existsSync(inlog) ? readFileSync(inlog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>) : [])
  return { base: url + '/v1', reqs }
}
async function open(base: string, more: Partial<OpenOpts> = {}) {
  const events: ProviderEvent[] = []
  const o: OpenOpts = { sessionRowId: 'row', started: false, cwd: tmpdir(), level: 'ask', systemPrompt: 'Responda curto.', env: {}, secrets: new Set(),
    model: 'qwen2.5:0.5b', bin: { command: '', args: [] }, api: { base }, ...more }
  return { s: await openai.open(o, (e) => events.push(e)), events, o }
}
async function until(pred: () => unknown, ms = 5000) {
  for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error('timed out')
}
const turn = (text: string, history?: { role: 'user' | 'assistant'; content: string }[]) => ({ turnId: 't', deliveryIds: ['d'], text, level: 'ask' as const, history })

test('sseLines: events split by blank lines, multi-line data joined, CRLF and a last event without blank line', async () => {
  const got: string[] = []
  const enc = new TextEncoder()
  async function* body() {
    yield enc.encode('data: a\r\n\r\nda')
    yield enc.encode('ta: b1\ndata: b2\n\n: comment\n\ndata: c')
  }
  await sseLines(body(), (d) => got.push(d))
  assert.deepEqual(got, ['a', 'b1\nb2', 'c'])
})

test('a streamed turn: ack, text, usage (local = free), completed; the request carries history and include_usage', async (t) => {
  const srv = await serve(t, STREAM)
  const { s, events } = await open(srv.base)
  await s.send(turn('ok?', [{ role: 'user', content: 'antes' }, { role: 'assistant', content: 'sim' }]))
  await until(() => events.some((e) => e.t === 'end'))
  assert.deepEqual(events.filter((e) => e.t !== 'signal'), [
    { t: 'ack' }, { t: 'text', delta: 'o' }, { t: 'text', delta: 'k' },
    { t: 'usage', usage: { input: 12, output: 2, contextTokens: 12, costUsd: 0, costBasis: 'local' } },
    { t: 'end', outcome: 'completed' }])
  assert.deepEqual(srv.reqs()[0]!.body, { model: 'qwen2.5:0.5b', stream: true, stream_options: { include_usage: true }, messages: [
    { role: 'system', content: 'Responda curto.' }, { role: 'user', content: 'antes' }, { role: 'assistant', content: 'sim' }, { role: 'user', content: 'ok?' }] })
})

test('usage: cached tokens come inside prompt_tokens, so they leave the input', async (t) => {
  const srv = await serve(t, [...STREAM.slice(0, -3), chunk({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 700 } } }), ...STREAM.slice(-2)])
  const { s, events } = await open(srv.base)
  await s.send(turn('ok?'))
  await until(() => events.some((e) => e.t === 'end'))
  assert.deepEqual(events.find((e) => e.t === 'usage'), { t: 'usage', usage: { input: 300, output: 2, contextTokens: 1000, cacheRead: 700, costUsd: 0, costBasis: 'local' } })
})

test('stop mid-stream: interruptAck then interrupted, never completed', async (t) => {
  const srv = await serve(t, STREAM, { stallAt: 1 })
  const { s, events } = await open(srv.base)
  await s.send(turn('conte'))
  await until(() => events.some((e) => e.t === 'text'))
  await s.interrupt()
  await until(() => events.some((e) => e.t === 'end'))
  assert.deepEqual(events.filter((e) => e.t !== 'signal').map((e) => e.t), ['ack', 'text', 'interruptAck', 'end'])
  assert.deepEqual(events.at(-1), { t: 'end', outcome: 'interrupted' })
})

test('a stream cut before the end is a network failure, not completed', async (t) => {
  const srv = await serve(t, STREAM, { closeAt: 1 })
  const { s, events } = await open(srv.base)
  await s.send(turn('ok'))
  await until(() => events.some((e) => e.t === 'end'))
  assert.equal((events.at(-1) as { failure?: Failure }).failure?.class, 'network')
})

const status = (status: number, body: unknown) => [hdr, { dir: 'req', method: 'POST', path: '/v1/chat/completions', body: null }, { dir: 'res', status, body }, exit]
for (const [code, body, cls] of [[404, { error: { message: 'model "nao-existe" not found, try pulling it first' } }, 'model_missing'],
  [401, { error: { message: 'bad key' } }, 'auth'], [429, { error: { message: 'insufficient_quota' } }, 'billing'], [429, { error: { message: 'slow down' } }, 'rate'],
  [503, 'overloaded', 'provider']] as const)
  test(`HTTP ${code} -> ${cls}`, async (t) => {
    const srv = await serve(t, status(code, body))
    const { s } = await open(srv.base)
    await assert.rejects(s.send(turn('ok')), (e: Failure) => e.class === cls && e.code === String(code))
  })

test('nothing listening on loopback -> no_start; the API key is read at call time and known as a secret', async () => {
  const port = await freePort()
  process.env.OPENWIZARD_TEST_KEY = 'sk-canary-0123456789abcdefABCDEF'
  try {
    const { s, o } = await open(`http://127.0.0.1:${port}/v1`, { api: { base: `http://127.0.0.1:${port}/v1`, keyEnv: 'OPENWIZARD_TEST_KEY' } })
    await assert.rejects(s.send(turn('ok')), (e: Failure) => e.class === 'no_start')
    assert.ok(o.secrets.has('sk-canary-0123456789abcdefABCDEF'))
    // A key never goes in clear text to another machine (refused before any request).
    const remote = await open('http://example.invalid/v1', { api: { base: 'http://example.invalid/v1', keyEnv: 'OPENWIZARD_TEST_KEY' } })
    await assert.rejects(remote.s.send(turn('ok')), (e: Failure) => e.class === 'refused')
  } finally {
    delete process.env.OPENWIZARD_TEST_KEY
  }
})

// Real Ollama recordings need Ollama installed: not approved yet. Skipped until the files exist.
const OLLAMA = 'needs Ollama (installation not approved yet)'
const has = (f: string) => existsSync(REC + f)
test('openai-ollama-stream replays: text, usage, [DONE]', { skip: !has('openai-ollama-stream.jsonl') && OLLAMA }, async (t) => {
  const srv = await serve(t, readFileSync(REC + 'openai-ollama-stream.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  const { s, events } = await open(srv.base)
  await s.send(turn('Responda só: ok'))
  await until(() => events.some((e) => e.t === 'end'))
  assert.ok(events.some((e) => e.t === 'text') && events.some((e) => e.t === 'usage'))
  assert.deepEqual(events.at(-1), { t: 'end', outcome: 'completed' })
})
test('openai-ollama-abort: stop after the first chunk ends interrupted', { skip: !has('openai-ollama-abort.jsonl') && OLLAMA }, async (t) => {
  const srv = await serve(t, readFileSync(REC + 'openai-ollama-abort.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)), { stallAt: 1 })
  const { s, events } = await open(srv.base)
  await s.send(turn('Conte de 1 a 100.'))
  await until(() => events.some((e) => e.t === 'text'))
  await s.interrupt()
  await until(() => events.some((e) => e.t === 'end'))
  assert.deepEqual(events.at(-1), { t: 'end', outcome: 'interrupted' })
})
test('openai-ollama-404model: the real 404 body classifies as model_missing', { skip: !has('openai-ollama-404model.jsonl') && OLLAMA }, async (t) => {
  const srv = await serve(t, readFileSync(REC + 'openai-ollama-404model.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  const { s } = await open(srv.base, { model: 'nao-existe' })
  await assert.rejects(s.send(turn('ok')), (e: Failure) => e.class === 'model_missing')
})
