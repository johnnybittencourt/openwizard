// Fake Claude CLI for usageProbe tests: speaks stream-json control_request / control_response.
// Knobs via env (passed in bin.env so cleanEnv never strips them):
//   FAKE_USAGE_MODE=ok|unavailable|error|hang|exit
//   FAKE_USAGE_DELAY_MS=<ms>
//   FAKE_USAGE_LOG=<jsonl path>
//   FAKE_USAGE_REPLY=<json override for response.response>
//   FAKE_USAGE_MODELS=<json override for the model list>
import fs from 'node:fs'
import { createInterface } from 'node:readline'

const mode = process.env.FAKE_USAGE_MODE ?? 'ok'
const delayMs = Number(process.env.FAKE_USAGE_DELAY_MS ?? '0') || 0
const logFile = process.env.FAKE_USAGE_LOG ?? ''

const log = (entry) => {
  if (!logFile) return
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, at: Date.now(), ...entry }) + '\n')
}

log({ event: 'spawn', argv: process.argv.slice(2), configDir: process.env.CLAUDE_CONFIG_DIR ?? null })

if (mode === 'exit') process.exit(1)

const defaultReply = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 42, resets_at: '2027-01-01T05:00:00.000Z' },
    seven_day: { utilization: 66, resets_at: '2027-01-07T00:00:00.000Z' },
  },
}

const replyPayload = process.env.FAKE_USAGE_REPLY ? JSON.parse(process.env.FAKE_USAGE_REPLY) : defaultReply

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (!msg || typeof msg !== 'object' || msg.type !== 'control_request') return
  const requestId = msg.request_id
  const subtype = msg.request?.subtype
  log({ event: 'req', request_id: requestId, subtype })

  if (subtype === 'initialize') {
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: { models: process.env.FAKE_USAGE_MODELS ? JSON.parse(process.env.FAKE_USAGE_MODELS) : [
          { value: 'default', displayName: 'Default (recommended)', description: 'Use the default model' },
          { value: 'sonnet', displayName: 'Sonnet', description: 'Best for everyday tasks' },
          { value: 'opus', displayName: 'Opus', description: 'Most capable' },
        ] } },
    })
    return
  }

  if (subtype === 'get_usage') {
    if (mode === 'hang') return
    const respond = () => {
      if (mode === 'error') {
        send({
          type: 'control_response',
          response: { subtype: 'error', request_id: requestId, error: 'usage failed' },
        })
        return
      }
      if (mode === 'unavailable') {
        send({
          type: 'control_response',
          response: { subtype: 'success', request_id: requestId, response: { rate_limits_available: false } },
        })
        return
      }
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response: replyPayload },
      })
    }
    if (delayMs > 0) setTimeout(respond, delayMs)
    else respond()
  }
})

rl.on('close', () => {
  if (mode !== 'hang') process.exit(0)
})
