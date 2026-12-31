import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { OPEN_TOOLS } from '../shared/agentTools.js'
import { BRAND } from '../shared/brand.js'
import { M365_TOOL_CAP } from '../shared/m365.js'
import { catalog } from './mcpTools.js'

type JsonRpcMessage = {
  jsonrpc?: string
  id?: number | string
  method?: string
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

type ToolWire = { name: string; description: string; inputSchema: Record<string, unknown> }

const MCP_ENTRY = fileURLToPath(new URL('./mcp.js', import.meta.url))

async function startStubApi(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const path = req.url ?? ''
    res.setHeader('content-type', 'application/json')
    if (path.endsWith('/agent/notes-read')) {
      res.end(JSON.stringify({ text: 'hello from notes' }))
      return
    }
    if (path === '/api/state') {
      res.end(JSON.stringify({ routines: [], conversations: [], projects: [], agents: [], providers: [] }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not_found' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('failed to bind stub server')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, (msg: JsonRpcMessage) => void>()
  readonly notifications: JsonRpcMessage[] = []
  private nextId = 1

  constructor(apiUrl: string, extraEnv: Record<string, string> = {}) {
    this.child = spawn(process.execPath, [MCP_ENTRY], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        [`${BRAND.envPrefix}_URL`]: apiUrl,
        [`${BRAND.envPrefix}_TOKEN`]: 'test-token',
        [`${BRAND.envPrefix}_CONVERSATION`]: 'conv-1',
        [`${BRAND.envPrefix}_M365`]: '',
        [`${BRAND.envPrefix}_EAGER_TOOLS`]: '',
        ...extraEnv,
      },
    })
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      if (!line.trim()) return
      const msg = JSON.parse(line) as JsonRpcMessage
      if (typeof msg.id === 'number') {
        const resolve = this.pending.get(msg.id)
        if (resolve) {
          this.pending.delete(msg.id)
          resolve(msg)
        }
      } else {
        this.notifications.push(msg)
      }
    })
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcMessage> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`timeout waiting for response to ${method} (id ${id})`))
      }, 10_000)
      this.pending.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`)
    })
  }

  close(): void {
    this.child.stdin.end()
    this.child.kill()
  }
}

test('mcp stdio server advertises listChanged, notifies on tool_search, exposes found tools, and executes deferred tools', async () => {
  const api = await startStubApi()
  const client = new StdioMcpClient(api.url)
  try {
    // 1. initialize declares capabilities.tools.listChanged = true.
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'opencode' } })
    const caps = init.result?.capabilities as { tools?: { listChanged?: boolean } } | undefined
    assert.equal(caps?.tools?.listChanged, true)
    // Server instructions reach every provider live, even chats whose system prompt predates the browser rule.
    const instructions = String(init.result?.instructions ?? '')
    assert.match(instructions, /browser_navigate/)
    assert.match(instructions, /pyautogui|keyboard/i)
    assert.match(instructions, /create_bot.*create_routine/, 'and what to use for a bot, instead of what the CLI starts where nobody sees it')

    // 2. Initial tools/list only contains eager tools (notes_read and list_routines are deferred).
    const initialList = await client.request('tools/list')
    const initialNames = ((initialList.result?.tools as ToolWire[] | undefined) ?? []).map((t) => t.name)
    assert.ok(initialNames.includes('tool_search'))
    assert.equal(initialNames.includes('notes_read'), false)
    assert.equal(initialNames.includes('list_routines'), false)

    // 3. Calling a known deferred tool before loading still succeeds (never "not found").
    const directCall = await client.request('tools/call', { name: 'list_routines', arguments: {} })
    assert.equal(directCall.result?.isError, undefined)
    const directContent = directCall.result?.content as { type: string; text: string }[] | undefined
    assert.equal(directContent?.[0]?.text, 'No routines yet.')

    // 4. tool_search loads found tools into the session and sends notifications/tools/list_changed.
    assert.equal(client.notifications.length, 0)
    const searchRes = await client.request('tools/call', { name: 'tool_search', arguments: { names: ['notes_read'] } })
    assert.equal(searchRes.result?.isError, undefined)
    assert.deepEqual(client.notifications, [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }])

    // 5. Next tools/list includes the found tool in stable order.
    const updatedList = await client.request('tools/list')
    const updatedNames = ((updatedList.result?.tools as ToolWire[] | undefined) ?? []).map((t) => t.name)
    assert.ok(updatedNames.includes('notes_read'))
    assert.equal(updatedNames.length, initialNames.length + 1)

    // 6. Searching the same already-loaded tool does not emit a redundant notification.
    await client.request('tools/call', { name: 'tool_search', arguments: { names: ['notes_read'] } })
    assert.equal(client.notifications.length, 1)

    // 7. Calling the found tool succeeds.
    const notesCall = await client.request('tools/call', { name: 'notes_read', arguments: {} })
    assert.equal(notesCall.result?.isError, undefined)
    const notesContent = notesCall.result?.content as { type: string; text: string }[] | undefined
    assert.equal(notesContent?.[0]?.text, JSON.stringify({ text: 'hello from notes' }))
  } finally {
    client.close()
    await api.close()
  }
})

test('bot session in a chat it does not own: no browser up front, open_chat/delegate_task hidden and refused', async () => {
  const api = await startStubApi()
  const client = new StdioMcpClient(api.url, { [`${BRAND.envPrefix}_BOT`]: '1', [`${BRAND.envPrefix}_HIDE`]: 'open_chat,delegate_task',
    [`${BRAND.envPrefix}_EAGER_TOOLS`]: 'list_chats,read_chat,post_progress' })
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'opencode' } })
    const names = (((await client.request('tools/list')).result?.tools as ToolWire[] | undefined) ?? []).map((t) => t.name)
    assert.ok(names.includes('post_progress'))
    assert.equal(names.includes('open_chat'), false)
    assert.equal(names.some((n) => n.startsWith('browser_')), false)
    const found = await client.request('tools/call', { name: 'tool_search', arguments: { names: ['open_chat', 'browser_click'] } })
    const res = JSON.parse((found.result?.content as { text: string }[])[0]!.text) as { matches: ToolWire[] }
    assert.deepEqual(res.matches.map((t) => t.name), ['browser_click'])
    const refused = await client.request('tools/call', { name: 'open_chat', arguments: { agent: 'x', message: 'y' } })
    assert.equal(refused.result?.isError, true)
    assert.match((refused.result?.content as { text: string }[])[0]!.text, /not available in a bot call; answer here/)
  } finally {
    client.close()
    await api.close()
  }
})

test('every tool of the app was decided: it runs without the CLI asking, or it still asks', () => {
  const names = catalog(Object.values(M365_TOOL_CAP)).map((t) => t.name)
  assert.deepEqual([...OPEN_TOOLS].filter((n) => !names.includes(n)), [])
  assert.deepEqual(names.filter((n) => !OPEN_TOOLS.has(n)).sort(), ['ask_chat', 'create_bot', 'create_routine', 'delegate_task', 'forget', 'm365_calendar_list',
    'm365_file_read', 'm365_files_search', 'm365_mail_read', 'm365_mail_search', 'm365_mail_send', 'm365_teams_chats', 'open_chat', 'run_routine',
    'send_to_chat', 'set_routine_enabled', 'start_worker', 'task_cancel'])
})
