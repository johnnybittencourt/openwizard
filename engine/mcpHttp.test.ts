import assert from 'node:assert/strict'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { mock } from 'node:test'
import { DELEGATE_WAIT_MS } from '../shared/agentTools.js'
import { createToolHost } from './mcpHttp.js'
import { openTools, type ToolSession } from './mcpTools.js'

type Reply = { id?: number; method?: string; result?: Record<string, unknown>; error?: { code: number } }

async function listen(on: RequestListener): Promise<{ url: string; close(): void }> {
  const s = createServer(on)
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok))
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => (s.closeAllConnections(), void s.close()) }
}

/** The tool host behind a server that knows its caller by header, over a stub of the local API. */
async function host(api: RequestListener, more: Partial<ToolSession> = {}) {
  const stub = await listen(api)
  const tools = createToolHost((conversation, agent) => (conversation === 'gone' ? null : { url: stub.url, token: 't', conversation, agent, ...more }))
  const s = await listen((req, res) => {
    const [conversationId, agentId] = String(req.headers['x-who'] ?? '').split(':')
    void tools(req, res, conversationId && agentId ? { conversationId, agentId } : undefined)
  })
  let id = 0
  const post = (body: unknown, who = 'c1:a1') => fetch(s.url, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(who && { 'x-who': who }) } })
  const rpc = (method: string, params: object = {}, who?: string) => post({ jsonrpc: '2.0', id: ++id, method, params }, who)
  const names = async (who?: string) => ((await (await rpc('tools/list', {}, who)).json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)
  return { url: s.url, post, rpc, names, get: () => fetch(s.url, { headers: { 'x-who': 'c1:a1' } }), close: () => (s.close(), stub.close()) }
}
const events = async (r: Response): Promise<Reply[]> => (await r.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)) as Reply)

test('tools over HTTP: a session per chat and agent, plain JSON answers, no stream to listen on', async () => {
  const h = await host((_, res) => res.end('{}'))
  try {
    assert.equal((await h.get()).status, 405)
    assert.equal((await h.rpc('ping', {}, '')).status, 403, 'only an agent calls it')
    assert.equal((await h.rpc('ping', {}, 'gone:a1')).status, 503)
    assert.equal((await h.post([1])).status, 400)
    const init = (await (await h.rpc('initialize', { protocolVersion: '2025-11-25' })).json()) as { result: { protocolVersion: string } }
    assert.equal(init.result.protocolVersion, '2025-11-25')
    assert.equal((await h.post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
    // A newer client asks this first and falls back to initialize on "method not found".
    assert.equal(((await (await h.rpc('server/discover')).json()) as Reply).error?.code, -32601)

    // What tool_search loads shows up for that chat only, and starts over with the agent's next process.
    const opencode = { clientInfo: { name: 'opencode' } }
    await h.rpc('initialize', opencode)
    await h.rpc('initialize', opencode, 'c2:a1')
    const first = await h.names()
    assert.ok(first.includes('tool_search') && !first.includes('notes_read'))
    const found = await events(await h.rpc('tools/call', { name: 'tool_search', arguments: { names: ['notes_read'] } }))
    assert.deepEqual(found.map((m) => m.method ?? 'reply'), ['notifications/tools/list_changed', 'reply'])
    assert.ok((await h.names()).includes('notes_read'))
    assert.ok(!(await h.names('c2:a1')).includes('notes_read'))
    await h.rpc('initialize', opencode)
    assert.ok(!(await h.names()).includes('notes_read'))
  } finally {
    h.close()
  }
})

test('OpenCode loads tools on demand (the browser ones at once with a browser tab open); any other CLI lists them all at once', async () => {
  let kind = 'files'
  const h = await host((_, res) => res.end(JSON.stringify({ snapshot: { tabs: [{ kind }] } })))
  const browser = (names: string[]) => names.filter((n) => n.startsWith('browser_'))
  try {
    // Codex never lists twice: a tool that waits for tool_search is one it can never call.
    for (const name of ['codex-mcp-client', 'claude-code', 'agy', 'some-other-cli']) {
      await h.rpc('initialize', { clientInfo: { name } })
      const names = await h.names()
      for (const t of ['search_notes', 'delegate_task', 'save_card', 'log_entry', 'notes_append', 'create_routine', 'browser_navigate', 'browser_upload']) assert.ok(names.includes(t), `${name}: ${t}`)
      assert.ok(!names.includes('tool_search'), `${name}: nothing left to search`)
    }

    await h.rpc('initialize', { clientInfo: { name: 'opencode' } })
    const list = ((await (await h.rpc('tools/list')).json()) as { result: { tools: { name: string; description: string }[] } }).result.tools
    assert.deepEqual(browser(list.map((t) => t.name)), [])
    assert.match(list.find((t) => t.name === 'tool_search')!.description, /web task.*"browser"/)
    // One search brings the whole set (a page opened is then read and clicked); the answer waits for the CLI to list again.
    const r = await h.rpc('tools/call', { name: 'tool_search', arguments: { query: 'browser' } })
    const all = browser(await h.names())
    assert.ok(all.includes('browser_navigate') && all.includes('browser_read') && all.includes('browser_click'))
    const [note, reply] = await events(r)
    assert.equal(note?.method, 'notifications/tools/list_changed')
    assert.match((reply?.result?.content as { text: string }[])[0]!.text, /"name":"browser_navigate"/)

    kind = 'browser'
    await h.rpc('initialize', { clientInfo: { name: 'opencode' } })
    assert.ok(browser(await h.names()).includes('browser_navigate'))
  } finally {
    h.close()
  }
})

test('tools that only read run side by side, and so does the delegation the person drew; Claude Code has the ones at hand loaded', async () => {
  const wire = async (eager: string[]) => {
    const h = await host((_, res) => res.end('{}'), { eager })
    try {
      await h.rpc('initialize', { clientInfo: { name: 'claude-code' } })
      const list = ((await (await h.rpc('tools/list')).json()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean }; _meta?: Record<string, unknown> }[] } }).result.tools
      const names = (on: (t: (typeof list)[number]) => unknown) => list.filter(on).map((t) => t.name)
      return { side: names((t) => t.annotations?.readOnlyHint), loaded: names((t) => t._meta?.['anthropic/alwaysLoad']) }
    } finally {
      h.close()
    }
  }
  const plain = await wire(['log_entry'])
  assert.ok(['read_chat', 'search_notes', 'list_cards', 'changes_read'].every((n) => plain.side.includes(n)))
  // Two calls that write, or that click and type on a page, keep their order.
  for (const n of ['save_card', 'log_entry', 'write_note', 'browser_click', 'browser_read', 'terminal_send', 'send_to_chat', 'delegate_task']) assert.ok(!plain.side.includes(n), n)
  assert.deepEqual(plain.loaded, ['log_entry'])
  assert.ok((await wire(['delegate_task'])).side.includes('delegate_task'))
})

test('tool_search where the browser tools wait (OpenCode): only a web search loads them', async () => {
  for (const bot of [false, true]) {
    /** A new session searches: what it answered and the browser tools it lists afterwards. */
    const search = async (args: object) => {
      const h = await host((_, res) => res.end('{}'), { bot })
      try {
        await h.rpc('initialize', { clientInfo: { name: 'opencode' } })
        await h.names()
        const r = await h.rpc('tools/call', { name: 'tool_search', arguments: args })
        const listed = (await h.names()).filter((n) => n.startsWith('browser_'))
        return { text: await r.text(), listed }
      } finally {
        h.close()
      }
    }
    for (const query of ['read note', 'send message to chat', 'file', 'workspace state', 'panel']) {
      const { text, listed } = await search({ query })
      assert.deepEqual(listed, [], query)
      assert.doesNotMatch(text, /name\\":\\"browser_/, `${query}: a tool it cannot call is not offered`)
    }
    for (const query of ['website', 'abrir site', 'google search', 'click button']) assert.ok((await search({ query })).listed.includes('browser_navigate'), query)
    assert.ok((await search({ names: ['browser_click'] })).listed.includes('browser_navigate'))
    const index = await search({})
    assert.match(index.text, /browser_navigate/)
    assert.match(index.text, /eagerCount\\":5,/)
  }
})

test('a slow tool answers its headers at once, so the CLI keeps waiting for the result', async () => {
  let release = () => {}
  const held = new Promise<void>((ok) => (release = ok))
  const h = await host((_, res) => void held.then(() => res.end(JSON.stringify({ text: 'hello from notes' }))))
  try {
    const r = await h.rpc('tools/call', { name: 'notes_read', arguments: {} }) // resolves on the headers: the tool is still held
    assert.match(String(r.headers.get('content-type')), /^text\/event-stream/)
    release()
    const [reply] = await events(r)
    assert.deepEqual(reply?.result, { content: [{ type: 'text', text: JSON.stringify({ text: 'hello from notes' }) }] })
  } finally {
    h.close()
  }
})

test('delegate_task given up by the CLI, closed or cancelled, hands the answer over to the chat', async () => {
  for (const how of ['closed', 'cancelled']) {
    let polled = () => {}, released = (_: string) => {}
    const polling = new Promise<void>((ok) => (polled = ok)), release = new Promise<string>((ok) => (released = ok))
    const h = await host((req, res) => {
      if (req.url!.endsWith('/agent/delegate')) return void res.end(JSON.stringify({ ok: true, taskId: 'sub', messageId: 'm1', title: 'Sub' }))
      if (req.url!.endsWith('/agent/task-release')) {
        let body = ''
        req.on('data', (c) => (body += c)).on('end', () => (res.end('{"ok":true}'), released(body)))
        return
      }
      res.end(JSON.stringify({ messages: [], queue: [], turns: [], attention: [] }))
      polled()
    })
    try {
      const gone = new AbortController()
      const r = await fetch(h.url, { method: 'POST', signal: gone.signal, headers: { 'content-type': 'application/json', 'x-who': 'c1:a1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'delegate_task', arguments: { agent: 'x', task: 'y' } } }) })
      await polling
      if (how === 'closed') gone.abort()
      else await h.post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 77 } })
      assert.deepEqual(JSON.parse(await release), { taskId: 'sub', messageId: 'm1' }, how)
      if (how === 'cancelled') await r.text()
    } finally {
      h.close()
    }
  }
})

test('waiting for a task looks less often as it goes on, and says what comes next', async () => {
  let reads = 0, pending = false, released = 0
  const answer = (x: unknown) => ({ json: async () => x })
  const fetched = mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/agent/delegate')) return answer({ ok: true, taskId: 'sub', messageId: 'm1', title: 'Sub' })
    if (url.endsWith('/agent/task-release')) return (released = Date.now()), answer({ ok: true })
    reads++
    return answer({ messages: [], queue: [], turns: [], attention: pending ? [{ state: 'pending' }] : [] })
  })
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const tools = openTools({ url: 'http://x', token: 't', conversation: 'c1', agent: 'a1' })
    const ask = async (wait = true) => {
      reads = 0
      let out: string | undefined
      void tools({ id: 1, method: 'tools/call', params: { name: 'delegate_task', arguments: { agent: 'x', task: 'y', wait } } }, { notify: () => {} })
        .then((r) => (out = (r!.result as { content: { text: string }[] }).content[0]!.text))
      const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
      await settle()
      for (let ms = 0; ms < 310_000 && out === undefined; ms += 500) {
        if (ms === 60_000) assert.ok(reads <= 47, `${reads} reads in a minute`)
        mock.timers.tick(500)
        await settle()
      }
      return out!
    }
    const from = Date.now()
    assert.match(await ask(), /"Sub" is still working; its result will arrive here as a message/)
    // In its last 10 s the engine sends the result as a message (handedOver): looking until then would tell it twice.
    assert.ok(released - from < DELEGATE_WAIT_MS - 10_000)
    pending = true
    assert.match(await ask(), /"Sub" is waiting for the person's OK/)
    assert.match(JSON.parse(await ask(false)).next, /arrive here as a message/)
  } finally {
    mock.timers.reset()
    fetched.mock.restore()
  }
})

test('nobody waits for the call anymore: asking another chat stops looking for its answer', async () => {
  const seen: string[] = []
  const chat = (id: string) => ({ id, title: id, agentId: 'a1', projectId: 'p1', archived: false })
  const stub = await listen((req, res) => {
    seen.push(req.url!)
    res.end(JSON.stringify(req.url === '/api/state' ? { conversations: [chat('c1'), chat('c2')], projects: [], agents: [], routines: [] }
      : { receipt: { status: 'accepted', result: {} } }))
  })
  try {
    const tools = openTools({ url: stub.url, token: 't', conversation: 'c1', agent: 'a1' })
    await tools({ id: 1, method: 'tools/call', params: { name: 'ask_chat', arguments: { chat: 'c2', message: 'oi' } } }, { notify: () => {}, signal: AbortSignal.abort() })
    assert.deepEqual(seen, ['/api/state', '/api/commands'], 'sent, and the answer never polled')
  } finally {
    stub.close()
  }
})
