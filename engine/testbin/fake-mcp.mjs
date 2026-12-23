// Minimal MCP stdio JSON-RPC server fixture for engine/connectors.test.ts.
// Answers initialize and tools/list; supports env knobs for failure/stderr testing.
import { createInterface } from 'node:readline'

if (process.env.FAKE_MCP_FAIL) {
  const detail = process.env.MY_TOKEN ? `boom with ${process.env.MY_TOKEN}` : (process.env.FAKE_MCP_STDERR || 'fake mcp failed')
  process.stderr.write(`${detail}\n`, () => process.exit(1))
} else if (process.env.FAKE_MCP_REQUIRE_ENV && !process.env[process.env.FAKE_MCP_REQUIRE_ENV]) {
  process.stderr.write(`missing env ${process.env.FAKE_MCP_REQUIRE_ENV}\n`, () => process.exit(1))
} else {
  const toolNames = (process.env.FAKE_MCP_TOOLS || 'list_issues,create_issue')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)

  createInterface({ input: process.stdin }).on('line', (line) => {
    let m
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (!m || typeof m !== 'object' || m.id === undefined) return
    if (m.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          protocolVersion: m.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-mcp', version: '1.0.0' },
        },
      })
      return
    }
    if (m.method === 'tools/list') {
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          tools: toolNames.map((name) => ({
            name,
            description: `Tool ${name}`,
            inputSchema: { type: 'object', properties: {} },
          })),
        },
      })
      return
    }
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } })
  })
}
