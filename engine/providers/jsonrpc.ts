// JSON-RPC 2.0 over newline-delimited stdio, shared by the codex and ACP adapters: requests with a deadline,
// notifications, and server requests (an unknown method gets -32601, so every request is answered).
import type { ChildProcess } from 'node:child_process'
import { MS, type Failure, type OpenOpts, type ProviderEvent } from '../model.js'
import { killTree, lines, spawnCli, stderrTail } from '../procs.js'
import { failure } from '../failure.js'

export { failure }

export type Id = number | string
export class RpcError extends Error {
  constructor(message: string, readonly code?: number, readonly data?: unknown) {
    super(message)
  }
}
export type Handlers = {
  notify(method: string, params: any): void
  /** undefined = we do not know this method: answered with -32601. */
  request(method: string, params: any, id: Id): Promise<unknown> | undefined
}
export type Rpc = ReturnType<typeof rpc>

export function rpc(write: (line: string) => void, h: Handlers) {
  let next = 0
  let chain = Promise.resolve()
  const pending = new Map<Id, { ok(v: unknown): void; fail(e: Error): void; t: NodeJS.Timeout }>()
  const send = (m: object) => write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
  return {
    request<T = any>(method: string, params?: unknown, ms: number = MS.rpc): Promise<T> {
      const id = ++next
      return new Promise<T>((ok, fail) => {
        const t = setTimeout(() => (pending.delete(id), fail(new RpcError(`${method}: no answer in ${ms} ms`))), ms)
        t.unref()
        pending.set(id, { ok: ok as (v: unknown) => void, fail, t })
        send({ id, method, params })
      })
    },
    notify: (method: string, params?: unknown) => send({ method, params }),
    /** One line from the peer, handled after the previous one's answer callbacks ran: an ack emitted from a
     *  response always precedes the notifications printed after it. Non-JSON lines are noise and dropped. */
    feed: (line: string) => void (chain = chain.then(() => handle(line))),
    /** Resolves when every fed line was handled. */
    drained: () => chain,
    /** Rejects every pending request (process gone or closing). */
    close(why = 'closed') {
      for (const p of pending.values()) clearTimeout(p.t), p.fail(new RpcError(why))
      pending.clear()
    },
  }
  function handle(line: string) {
    let m: any
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (!m || typeof m !== 'object') return
    if (typeof m.method === 'string' && m.id != null) {
      const r = h.request(m.method, m.params ?? {}, m.id)
      if (!r) send({ id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } })
      else r.then((result) => send({ id: m.id, result }), (e) => send({ id: m.id, error: { code: -32603, message: String(e?.message ?? e) } }))
    } else if (typeof m.method === 'string') h.notify(m.method, m.params ?? {})
    else {
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      clearTimeout(p.t)
      if (m.error) p.fail(new RpcError(String(m.error.message ?? 'error'), m.error.code, m.error.data))
      else p.ok(m.result)
    }
  }
}


/** A CLI speaking JSON-RPC on stdio. An exit we did not ask for is reported as an event (never an end) once `live()` was called;
 *  before that (handshake) it only rejects the pending requests, so open() rejects with no_start. */
export function stdioPeer(o: OpenOpts, args: string[], h: Handlers, emit: (e: ProviderEvent) => void) {
  const p: ChildProcess = spawnCli(o.bin, args, { cwd: o.cwd, env: o.env })
  const tail = stderrTail(p.stderr)
  const r = rpc((l) => void p.stdin?.write(l), h)
  void lines(p.stdout!, r.feed)
  let live = false
  let gone = false
  let closing: Promise<void> | undefined
  const exited = new Promise<void>((ok) => {
    const end = (code: number | null, signal: string | null, err?: Error) => {
      if (gone) return
      gone = true
      // After the last line was handled: an end printed just before exiting stays an end.
      void r.drained().catch(() => {}).then(() => {
        r.close(err ? `spawn: ${err.message}` : `process exited (${code ?? signal}): ${tail()}`)
        if (live && !closing) emit({ t: 'exit', code, signal, stderrTail: tail() }) // an exit we asked for is not news
        ok()
      })
    }
    p.on('error', (e) => end(null, null, e))
    p.on('close', (code, signal) => end(code, signal))
  })
  return {
    p,
    rpc: r,
    tail,
    exited,
    live: () => void (live = true),
    /** stdin EOF, killTree after the grace; idempotent. */
    close(): Promise<void> {
      closing ??= (async () => {
        p.stdin?.end()
        const t = setTimeout(() => killTree(p), MS.closeGrace)
        await exited
        clearTimeout(t)
      })()
      return closing
    },
  }
}

/** Handshake errors as the Failure open() rejects with. */
export const startFailure = (e: unknown, tail: string): Failure =>
  e instanceof Error ? failure('no_start', `${e.message}${tail && !e.message.includes(tail) ? `\n${tail}` : ''}`) : (e as Failure)
