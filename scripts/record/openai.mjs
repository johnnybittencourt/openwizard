// OpenAI-compatible scenarios against a local Ollama: /v1/chat/completions with stream + include_usage.
// Ollama is never started or stopped here; it must already run with the model pulled (`ollama pull qwen2.5:0.5b`).
import { DRY, freshDir, json, need, which } from './common.mjs'

const BASE = 'http://127.0.0.1:11434'
const MODEL = 'qwen2.5:0.5b'

async function chat(model, text, abortAfterFirst = false) {
  const bin = need(which('ollama'), 'ollama')
  const body = { model, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: text }] }
  if (DRY) {
    console.log(JSON.stringify(['POST', `${BASE}/v1/chat/completions`, body]))
    process.exit(0)
  }
  const events = []
  let last = Date.now()
  const push = (e) => {
    const now = Date.now()
    events.push(e.dir === 'sse' ? { dir: 'sse', dt: now - last, data: e.data } : e)
    last = now
  }
  const ctl = new AbortController()
  push({ dir: 'req', method: 'POST', path: '/v1/chat/completions', body })
  const r = await fetch(`${BASE}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal })
  if (!r.ok || !/event-stream/.test(r.headers.get('content-type') ?? '')) {
    const t = await r.text()
    push({ dir: 'res', status: r.status, body: t === '' ? null : (json(t) ?? t) })
  } else {
    push({ dir: 'res', status: r.status, body: null, stream: true })
    const { sseLines } = await import('../../dist/engine/providers/openai.js')
    await sseLines(r.body, (data) => {
      push({ dir: 'sse', data })
      if (abortAfterFirst && events.filter((e) => e.dir === 'sse').length === 1) ctl.abort()
    }).catch(() => {}) // our own abort
  }
  return { bin, args: [], cwd: freshDir('openai'), s: { events }, exit: { kind: 'exit', code: 0, signal: null }, model, transport: 'http' }
}

export const scenarios = {
  'ollama-stream': async () => ({ ...(await chat(MODEL, 'Responda só: ok')), notes: 'Ollama /v1/chat/completions com stream e include_usage: chunks, uso e [DONE].' }),
  'ollama-abort': async () => ({ ...(await chat(MODEL, 'Conte de 1 a 100, um número por linha.', true)), notes: 'Mesmo pedido longo, cancelado pelo cliente depois do primeiro chunk.' }),
  'ollama-404model': async () => ({ ...(await chat('nao-existe', 'ok')), notes: 'Modelo inexistente: corpo do 404.' }),
}
