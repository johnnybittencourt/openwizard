// The app's tools over HTTP (MCP Streamable HTTP, POST only): the CLIs call the engine itself, so a chat needs no helper
// process of its own. The agent's token says which chat and agent is calling.
import type http from 'node:http'
import { HttpError, readJson } from './api.js'
import { openTools, type ToolMessage, type ToolServer, type ToolSession } from './mcpTools.js'
import { MS } from './model.js'
import { isObj } from './rows.js'
import { HEADERS, json } from './server.js'

export type ToolHost = (req: http.IncomingMessage, res: http.ServerResponse, who?: { conversationId: string; agentId: string }) => Promise<void>

/** The largest body a tool's own route takes (engine/brain/routes.ts), and its JSON-RPC wrapping. */
const MAX_BODY = 8 * 1024 * 1024
// Close: a CLI's next call may come minutes later, right when an idle connection is being closed.
const HEAD = { 'Cache-Control': 'no-store', Connection: 'close' }

export function createToolHost(sessionOf: (conversationId: string, agentId: string) => ToolSession | null): ToolHost {
  // ponytail: one small entry per chat and agent that ran, kept until the engine closes.
  const open = new Map<string, ToolServer>()
  return async (req, res, who) => {
    if (req.method !== 'POST') return req.resume(), json(req, res, 405, { error: 'method_not_allowed' }, { ...HEAD, Allow: 'POST' })
    if (!who) return req.resume(), json(req, res, 403, { error: 'agent_only' }, HEAD)
    let m: ToolMessage
    try {
      const body = await readJson(req, MAX_BODY)
      if (!isObj(body)) throw new HttpError(400, 'bad_message')
      m = body
    } catch (e) {
      if (e instanceof HttpError) return json(req, res, e.status, { error: e.code }, HEAD)
      throw e
    }
    const key = `${who.conversationId}\n${who.agentId}`
    let tools = m.method === 'initialize' ? undefined : open.get(key)
    if (!tools) {
      const session = sessionOf(who.conversationId, who.agentId)
      if (!session) return json(req, res, 503, { error: 'unavailable' }, HEAD)
      open.set(key, (tools = openTools(session)))
    }
    if (m.method !== 'tools/call') {
      const reply = await tools(m, { notify: () => {} })
      if (reply) return json(req, res, 200, reply, HEAD)
      res.writeHead(202, { ...HEADERS, ...HEAD, 'Content-Length': 0 })
      return void res.end()
    }
    // A call may wait for minutes (another chat's answer, the person's approval): the headers go out at once and pings follow.
    const gone = new AbortController()
    const send = (x: unknown) => void res.write(`event: message\ndata: ${JSON.stringify(x)}\n\n`)
    res.writeHead(200, { ...HEADERS, ...HEAD, 'Content-Type': 'text/event-stream; charset=utf-8' })
    res.write(': open\n\n')
    const ping = setInterval(() => res.write(': ping\n\n'), MS.ssePing)
    res.on('close', () => {
      clearInterval(ping)
      gone.abort()
    })
    const reply = await tools(m, { notify: send, signal: gone.signal })
    if (res.destroyed) return
    send(reply)
    res.end()
  }
}
