// The real ui/src/store.ts in Node, on a fake page: when it draws and which chats stay loaded.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'vite'
import type { AppState } from '../shared/chat/reduce.js'

type Store = { show(id: string): () => void; appNow(): AppState; useEngineState(): unknown; loadOlder(id: string): Promise<boolean>; onSwitch(f: () => void): void; reconnect(): void }
const REACT = `export const useRef = (current) => ({ current })
export const useSyncExternalStore = (sub, get) => { globalThis.unsubscribe = sub(() => globalThis.drew++); return get() }`

test('the store draws text once per frame and keeps only the last chats left, never through a gap in the stream', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let frames: (() => void)[] = []
  let out!: ReadableStreamDefaultController<Uint8Array>
  let seq = 10
  let streams = 0
  const waiting = new Map<string, Promise<void>>() // a page (its URL) that answers only when told
  const msg = (n: number, o: object = {}) => ({ n, id: `m${n}`, author: 'agent', kind: 'text', text: `t${n}`, meta: {}, status: 'done', rev: 1, turnId: null, createdAt: n, attachments: [], ...o })
  const conv = (id: string) => ({ id, agentId: 'a', title: id, readN: 0, projectId: null })
  const json = (b: object) => new Response(JSON.stringify(b))
  const page = { drew: 0, unsubscribe: () => {}, location: { hash: '', pathname: '/', search: '' }, document: { hasFocus: () => true }, localStorage: undefined, addEventListener: () => {},
    requestAnimationFrame: (f: () => void) => frames.push(f), cancelAnimationFrame: () => void (frames = []),
    fetch: async (u: string) => {
      if (u === '/api/events') return streams++, new Response(new ReadableStream<Uint8Array>({ start: (c) => void (out = c) }))
      if (u === '/api/state') return json({ seq, agents: [], providers: [], projects: [], settings: {},
        conversations: Array.from({ length: 9 }, (_, i) => ({ ...conv(`c${i}`), unread: 0, queued: 0, preview: '', previewAuthor: 'agent', pendingAttention: 0 })) })
      const older = u.includes('?before=')
      const now = seq
      await waiting.get(u)
      return json({ seq: now, conversation: conv(/conversations\/(c\d)/.exec(u)![1]!), messages: older ? [msg(1)] : [msg(60), msg(61, { status: 'streaming' })], hasMore: !older,
        queue: [], turn: null, attention: [], session: null, rests: [], turns: [], tools: [], project: null })
    } }
  const g = globalThis as unknown as typeof page & { window: unknown }
  Object.assign(g, page, { window: globalThis })
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)) }
  const send = (id: string, type: string, data: object) => {
    const e = { seq: ++seq, stream: `conv:${id}`, type, at: 1, data }
    out.enqueue(new TextEncoder().encode(`id: ${e.seq}\nevent: ${type}\ndata: ${JSON.stringify(e)}\n\n`))
    return settle()
  }
  const write = (append: string) => send('c0', 'message.delta', { id: 'm61', rev: seq, append })

  const vite = await createServer({ configFile: false, logLevel: 'error', appType: 'custom', optimizeDeps: { noDiscovery: true }, ssr: { noExternal: ['react'] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    plugins: [{ name: 'fake-react', enforce: 'pre', resolveId: (id) => (id === 'react' ? '\0react' : null), load: (id) => (id === '\0react' ? REACT : null) }] })
  t.after(() => vite.close())
  const S = await vite.ssrLoadModule('/ui/src/store.ts') as Store
  const chat = (id: string) => S.appNow().convs[id]!
  const visit = async (id: string) => { const leave = S.show(id); await settle(); leave() }
  let left = 0
  S.onSwitch(() => left++)
  S.useEngineState()
  t.after(() => g.unsubscribe())
  await settle()

  await visit('c0')
  assert.deepEqual([chat('c0').loaded, left], [true, 1], 'held, and the draft hook ran')
  out.close()
  await settle()
  S.reconnect()
  await settle()
  assert.deepEqual([streams, chat('c0').loaded], [2, false], 'a stream that did not resume left a gap')

  let leave = S.show('c0')
  await settle()
  g.drew = 0
  await write('a')
  await write('b')
  assert.deepEqual([chat('c0').messages[1]!.text, g.drew, frames.length], ['t61ab', 0, 1], 'stored at once, drawn with the next frame')
  frames[0]!()
  assert.equal(g.drew, 1)
  await write('c')
  t.mock.timers.tick(100)
  assert.equal(g.drew, 2, 'a hidden window has no frames')
  await write('d')
  await send('c0', 'message.done', { id: 'm61', rev: seq, status: 'done' })
  assert.deepEqual([g.drew, frames.length], [3, 0], 'any other event draws at once, the waiting text with it')
  t.mock.timers.tick(100)
  assert.equal(g.drew, 3)

  let answer!: () => void
  const hold = (u: string) => waiting.set(u, new Promise((r) => (answer = r)))
  hold('/api/conversations/c0?before=60')
  const older = S.loadOlder('c0')
  for (let n = 62; n < 112; n++) await send('c0', 'message.created', { message: msg(n) })
  leave()
  assert.deepEqual([chat('c0').messages.length, chat('c0').messages[0]!.n], [50, 62])
  answer()
  await older
  assert.equal(chat('c0').messages.length, 50, 'an older page asked before the cut would leave a hole')

  hold('/api/conversations/c8')
  S.show('c8')()
  answer()
  await settle()
  assert.equal(chat('c8').loaded, false, 'a page that arrives after its chat was left')

  for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) await visit(id)
  const loaded = () => ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'].filter((id) => chat(id).loaded)
  assert.deepEqual(loaded(), ['c1', 'c2', 'c3', 'c4', 'c5'], 'the last 5')
  leave = S.show('c1')
  assert.equal(chat('c1').loaded, true, 'going back paints at once')
  out.enqueue(new TextEncoder().encode('event: reset\ndata: {"seq":3}\n\n'))
  await settle()
  assert.deepEqual(loaded(), ['c1'], 'a reset keeps the open chat only')
  leave()
})

test('the page notices an event stream that went silent, answered or not, and asks again; closing it is final', async (t) => {
  const vite = await createServer({ configFile: false, logLevel: 'error', appType: 'custom', optimizeDeps: { noDiscovery: true }, ssr: { noExternal: ['react'] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    plugins: [{ name: 'fake-react', enforce: 'pre', resolveId: (id) => (id === 'react' ? '\0react' : null), load: (id) => (id === '\0react' ? REACT : null) }] })
  t.after(() => vite.close())
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)) }
  let asked = 0
  let answers = true
  let out!: ReadableStreamDefaultController<Uint8Array>
  Object.assign(globalThis, { window: globalThis, location: { hash: '', pathname: '/', search: '' }, fetch: (_u: string, init: RequestInit) => new Promise<Response>((ok, no) => {
    asked++
    if (answers) ok(new Response(new ReadableStream<Uint8Array>({ start: (c) => void (out = c) })))
    const body = answers ? out : null
    init.signal!.addEventListener('abort', () => (no(new Error('aborted')), body?.error(new Error('aborted'))))
  }) })
  const E = await vite.ssrLoadModule('/ui/src/engine.ts') as { listen(h: object): { close(): void } }
  let down = 0
  const stream = E.listen({ onOpen: () => {}, onEvent: () => {}, onDown: () => down++ })
  await settle()
  const pass = async (n: number, ping = false) => {
    for (let i = 0; i < n; i++) {
      if (ping) out.enqueue(new TextEncoder().encode(': ping\n\n'))
      await settle()
      t.mock.timers.tick(15_000)
      await settle()
    }
  }
  await pass(10, true)
  assert.deepEqual([asked, down], [1, 0], 'pings are enough')
  answers = false
  await pass(3)
  assert.deepEqual([asked, down], [1, 1], 'a minute of silence')
  t.mock.timers.tick(2_000)
  await settle()
  await pass(4)
  assert.deepEqual([asked, down], [2, 2], 'nor does it wait forever for an answer')
  stream.close()
  await pass(4)
  assert.equal(asked, 2)
})
