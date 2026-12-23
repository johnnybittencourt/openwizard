import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { BRAND } from '../shared/brand.js'
import { makeApi } from './api.js'
import { openEngine } from './engine.js'
import { MS } from './model.js'
import dataDir from './paths.js'
import { tell } from './say.js'
import { useSecretKey } from './secretFile.js'
import { startServer } from './server.js'

const rawPort = process.env[`${BRAND.envPrefix}_PORT`]
const port = rawPort ? Number(rawPort) : BRAND.port
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(tell('say.cli.badValue', { name: `${BRAND.envPrefix}_PORT`, value: rawPort ?? '' }))
  process.exit(1)
}

// Per-launch API token (ADR-039): a launcher that needs it (the desktop) hands one over in the env; alone, we make one.
// Dropped from our env at once, so no child process inherits it.
const tokenVar = `${BRAND.envPrefix}_TOKEN`
const given = process.env[tokenVar]
delete process.env[tokenVar]
if (given !== undefined && !/^[\w-]{32,}$/.test(given)) {
  console.error(tell('say.cli.badToken', { name: tokenVar }))
  process.exit(1)
}
const token = given ?? randomBytes(32).toString('base64url')
// The desktop's key for sealing our own secrets (engine/secretFile.ts), from the system keychain; dropped from the env too.
const keyVar = `${BRAND.envPrefix}_SECRET_KEY`
const rawKey = process.env[keyVar]
delete process.env[keyVar]
const sealKey = rawKey ? Buffer.from(rawKey, 'base64url') : null
if (sealKey && sealKey.length !== 32) {
  console.error(tell('say.cli.badValue', { name: keyVar, value: '***' }))
  process.exit(1)
}
useSecretKey(sealKey)

const dir = dataDir()
fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
// A second engine on this data dir is refused here (the lease's LeaseHeld says so in the person's words).
const engine = await openEngine({ dataDir: dir }).catch((e: Error) => {
  console.error(e.message)
  process.exit(1)
})
const api = makeApi(engine)
const { server, port: real } = await startServer({ port, api: api.handle, token, authenticateCookie: api.authenticateCookie }).catch(async (e: NodeJS.ErrnoException) => {
  await engine.close()
  console.error(e.code === 'EADDRINUSE' ? tell('say.cli.portTaken', { port, name: `${BRAND.envPrefix}_PORT` }) : e.message)
  process.exit(1)
})
console.log(`listening http://127.0.0.1:${real}`)
engine.connect(`http://127.0.0.1:${real}`, token) // agents reach routines through our MCP server
// Browser use: the one place the token is shown, in the URL fragment (never sent to a server; the page moves it to
// sessionStorage and strips it). Under tsx (npm run dev) the page comes from the vite dev server.
if (given === undefined) {
  const page = import.meta.url.includes('/dist/engine/') ? `http://127.0.0.1:${real}` : `http://localhost:${BRAND.devPort}`
  console.log(`open ${page}/#token=${token}`)
}

// Clean shutdown: the engine answers 503 to commands while it closes its sessions, then the server goes.
// Turns still running stay active in the db; the next boot recovers and continues them.
let stopping = false
const stop = (): void => {
  if (stopping) return
  stopping = true
  setTimeout(() => process.exit(0), MS.shutdownCap + 2_000).unref() // a stuck close never keeps the process alive
  void engine.close().finally(() => {
    api.close()
    server.close()
    server.closeAllConnections()
    process.exit(0)
  })
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
// The desktop holds our stdin: EOF means it asked us to stop, or it died.
if (process.env[`${BRAND.envPrefix}_STDIN_LIFELINE`] === '1') process.stdin.on('end', stop).on('error', stop).resume()
