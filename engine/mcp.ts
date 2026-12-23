// The app's tools (mcpTools.ts) over stdio, for agents that cannot reach a URL: spawned by the agent's CLI with
// <BRAND>_URL, <BRAND>_TOKEN and <BRAND>_CONVERSATION; one JSON-RPC message per line.
import { createInterface } from 'node:readline'
import { BRAND } from '../shared/brand.js'
import { openTools, type ToolMessage } from './mcpTools.js'

const env = (k: string) => process.env[`${BRAND.envPrefix}_${k}`] ?? ''
const list = (k: string) => env(k).split(',').filter(Boolean)
const send = (m: unknown) => void process.stdout.write(`${JSON.stringify(m)}\n`)
const tools = openTools({ url: env('URL'), token: env('TOKEN'), conversation: env('CONVERSATION'), agent: env('AGENT'), m365: list('M365'),
  eager: list('EAGER_TOOLS'), bot: env('BOT') === '1', hide: list('HIDE') })

createInterface({ input: process.stdin }).on('line', async (l) => {
  let m: ToolMessage
  try {
    m = JSON.parse(l) as ToolMessage
  } catch {
    return
  }
  const reply = await tools(m, { notify: send })
  if (reply) send(reply)
})
