// OpenAI-compatible adapter (Ollama, LM Studio, any /v1 base): stateless chat/completions over fetch + SSE.
// No process of ours: we never start or kill the server. History comes in TurnInput.history (handoff).
import { Crash, type Caps, type Failure, type OpenOpts, type ProviderAdapter, type ProviderEvent,
  type ProviderSession, type TurnInput } from '../model.js'
import { classify, failure } from '../failure.js'
import { redact } from '../redact.js'
import { inputWithoutCache } from '../usage.js'

export const OPENAI_PRESETS = { ollama: 'http://127.0.0.1:11434/v1', lmstudio: 'http://127.0.0.1:1234/v1' } as const

/** Calls onData once per SSE event (its data lines joined by \n); resolves when the body ends. */
export async function sseLines(body: AsyncIterable<Uint8Array> | null, onData: (data: string) => void): Promise<void> {
  if (!body) return
  const dec = new TextDecoder()
  let buf = ''
  let data: string[] = []
  const line = (l: string) => {
    if (l === '') {
      if (data.length) onData(data.join('\n'))
      data = []
    } else if (l.startsWith('data:')) data.push(l.slice(5).replace(/^ /, ''))
  }
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true })
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) line(buf.slice(0, i).replace(/\r$/, ''))
  }
  line(buf)
  line('')
}

const caps: Caps = { verified: false /* until a real stream recording */, resume: false, steer: 'restart', interruptAck: false,
  approvals: false, compact: 'handoff', usage: 'per_turn', effort: false, process: 'none', respawnOn: [], plan: false, questions: false }

const isLoopback = (base: string) => /^https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(base)
/** HTTP error -> failure (the shared classifier: status, then the body text). */
export const statusFailure = (status: number, text: string): Failure =>
  classify({ code: String(status), status, message: text || `status ${status}` })

async function open(o: OpenOpts, emitRaw: (e: ProviderEvent) => void): Promise<ProviderSession> {
  const emit = (e: ProviderEvent) => emitRaw(redact(e, o.secrets))
  const base = (o.api?.base || OPENAI_PRESETS.ollama).replace(/\/+$/, '')
  const local = isLoopback(base)
  let ctl: AbortController | null = null
  let stop = false

  async function stream(res: Response, c: AbortController) {
    let done = false
    let maxTokens = false
    let f: Failure | undefined
    try {
      await sseLines(res.body as AsyncIterable<Uint8Array> | null, (data) => {
        if (data === '[DONE]') return void (done = true)
        let m: any
        try {
          m = JSON.parse(data)
        } catch {
          return
        }
        if (m.error) return void (f = statusFailure(Number(m.error.code) || 500, String(m.error.message ?? JSON.stringify(m.error))))
        const ch = m.choices?.[0]
        if (typeof ch?.delta?.content === 'string' && ch.delta.content) emit({ t: 'text', delta: ch.delta.content })
        if (ch?.finish_reason) (done = true), (maxTokens = ch.finish_reason === 'length')
        if (m.usage) {
          const u = m.usage
          emit({ t: 'usage', usage: { input: inputWithoutCache(u.prompt_tokens ?? null, u.prompt_tokens_details?.cached_tokens ?? null, null) ?? undefined, output: u.completion_tokens, contextTokens: u.prompt_tokens,
            ...(u.prompt_tokens_details?.cached_tokens !== undefined ? { cacheRead: u.prompt_tokens_details.cached_tokens } : {}),
            ...(local ? { costUsd: 0, costBasis: 'local' as const } : {}) } })
        }
        if (!m.usage && !ch?.delta?.content) emit({ t: 'signal' })
      })
    } catch (e) {
      if (e instanceof Crash) throw e
      if (!stop) f ??= failure('network', (e as Error).message)
    }
    if (ctl === c) ctl = null
    if (stop) return emit({ t: 'end', outcome: 'interrupted' })
    if (!f && !done) f = failure('network', 'stream ended before the answer finished')
    emit(f ? { t: 'end', outcome: 'failed', failure: f } : { t: 'end', outcome: 'completed', ...(maxTokens ? { notice: { code: 'max_tokens' as const } } : {}) })
  }

  return {
    spawned: { model: o.model, level: o.level },
    async send(i: TurnInput) {
      if (ctl) throw failure('protocol', 'openai: a turn is already running')
      // The key is read at call time from the named variable (never stored) and hidden everywhere;
      // it never travels in clear text off this machine.
      const key = o.api?.key || (o.api?.keyEnv ? process.env[o.api.keyEnv] : undefined)
      if (key && !local && !/^https:/i.test(base)) throw failure('refused', 'openai: an API key goes only to an https or local endpoint')
      if (key) o.secrets.add(key)
      const c = (ctl = new AbortController())
      stop = false
      const messages = [...(o.systemPrompt ? [{ role: 'system', content: o.systemPrompt }] : []), ...(i.history ?? []), { role: 'user', content: i.text }]
      let res: Response
      try {
        res = await fetch(`${base}/chat/completions`, { method: 'POST', signal: c.signal,
          headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({ model: i.model ?? o.model, stream: true, stream_options: { include_usage: true }, messages }) })
      } catch (e) {
        ctl = null
        const code = String((e as { cause?: { code?: string } }).cause?.code ?? '')
        throw failure(local && code === 'ECONNREFUSED' ? 'no_start' : 'network', `${(e as Error).message} ${code}`.trim(), code ? { code } : {})
      }
      if (!res.ok) {
        ctl = null
        throw statusFailure(res.status, await res.text().catch(() => ''))
      }
      emit({ t: 'ack' }) // response headers = the server took the turn
      void stream(res, c)
    },
    async interrupt() {
      if (!ctl) return
      stop = true
      emit({ t: 'interruptAck' })
      ctl.abort()
    },
    async answer() {
      throw failure('protocol', 'openai: no requests to answer') // approvals: false
    },
    async close() {
      stop = true
      ctl?.abort()
    },
  }
}

export const openai: ProviderAdapter = { id: 'openai', caps, lends: true /* it has no tools at all */, open }
