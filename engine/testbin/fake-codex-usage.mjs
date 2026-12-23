// Fake Codex app-server for usageProbe tests: speaks JSON-RPC 2.0 over stdio
// (initialize -> initialized -> account/rateLimits/read).
// Knobs via env (passed in bin.env so cleanEnv never strips them):
//   FAKE_USAGE_MODE=ok|error|hang|exit
//   FAKE_USAGE_DELAY_MS=<ms>
//   FAKE_USAGE_LOG=<jsonl path>
//   FAKE_USAGE_REPLY=<json override for account/rateLimits/read result>
import fs from 'node:fs'
import { createInterface } from 'node:readline'

const mode = process.env.FAKE_USAGE_MODE ?? 'ok'
const delayMs = Number(process.env.FAKE_USAGE_DELAY_MS ?? '0') || 0
const logFile = process.env.FAKE_USAGE_LOG ?? ''

const log = (entry) => {
  if (!logFile) return
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, at: Date.now(), ...entry }) + '\n')
}

log({ event: 'spawn', argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME ?? null })

if (mode === 'exit') process.exit(1)

const defaultReply = {
  rateLimits: {
    primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 54, windowDurationMins: 10_080, resetsAt: 1_800_500_000 },
  },
}

const replyPayload = process.env.FAKE_USAGE_REPLY ? JSON.parse(process.env.FAKE_USAGE_REPLY) : defaultReply

const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n')
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return
  log({ event: 'rpc', method: msg.method, id: msg.id ?? null, params: msg.params === undefined ? '__omitted__' : msg.params })

  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex/0.166.0' } })
    return
  }

  if (msg.method === 'initialized') return

  if (msg.method === 'model/list') {
    send({ id: msg.id, result: { data: [
      { id: 'm1', model: 'gpt-x', displayName: 'GPT X', description: 'fast', hidden: false },
      { id: 'm2', model: 'gpt-hidden', displayName: 'Hidden', description: '', hidden: true },
    ], nextCursor: null } })
    return
  }

  if (msg.method === 'account/read') {
    send({ id: msg.id, result: { account: { type: 'chatgpt', planType: process.env.FAKE_CODEX_PLAN ?? 'plus' }, requiresOpenaiAuth: false } })
    return
  }

  if (msg.method === 'account/rateLimits/read') {
    if (mode === 'hang') return
    const respond = () => {
      if (mode === 'error') {
        send({ id: msg.id, error: { code: -32000, message: 'not signed in' } })
        return
      }
      send({ id: msg.id, result: replyPayload })
    }
    if (delayMs > 0) setTimeout(respond, delayMs)
    else respond()
    return
  }

  if (msg.id !== undefined) {
    send({ id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } })
  }
})

rl.on('close', () => {
  if (mode !== 'hang') process.exit(0)
})
