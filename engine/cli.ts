#!/usr/bin/env node
// Headless CLI for OpenWizard: `openwizard serve` (HTTP server + built UI + pairing) and `openwizard pair`.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../shared/brand.js'
import { isLocalLoopbackHost } from '../shared/routineNotify.js'
import { makeApi } from './api.js'
import { createPairingCode, type DeviceRole, formatPairingUrl, isDeviceRole } from './devices.js'
import { openEngine } from './engine.js'
import { MS } from './model.js'
import dataDir from './paths.js'
import { tell } from './say.js'
import { isObj } from './rows.js'
import { json, startServer, UI_DIR } from './server.js'
import { runService } from './service.js'

const ADMIN_TOKEN_FILE = 'admin-token'

export type ServeArgs = {
  host: string
  port: number
  publicUrl?: string
  trustProxy: boolean
}

export type PairArgs = {
  role: DeviceRole
}

const usage = (): string => tell('say.cli.usage', { cli: BRAND.cli, port: BRAND.port })

function takeFlagValue(args: string[], i: number, eqIdx: number): { value: string; next: number } {
  const cur = args[i] ?? ''
  if (eqIdx >= 0) return { value: cur.slice(eqIdx + 1), next: i }
  const val = args[i + 1]
  if (val === undefined) throw new Error(tell('say.cli.noValue', { flag: cur }))
  return { value: val, next: i + 1 }
}

/** --public-url (or OPENWIZARD_PUBLIC_URL): http(s) only, without a trailing slash. */
export function parsePublicUrl(value: string): string {
  const raw = value.trim()
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(tell('say.cli.badValue', { name: '--public-url', value: raw }))
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(tell('say.cli.urlScheme', { url: raw }))
  }
  return raw.replace(/\/+$/, '')
}

/** Flags win over the environment (OPENWIZARD_HOST, _PORT, _PUBLIC_URL, _TRUST_PROXY: what the container image sets). */
export function parseServeArgs(args: string[], env: NodeJS.ProcessEnv = process.env): ServeArgs {
  let host = env[`${BRAND.envPrefix}_HOST`]?.trim() || '127.0.0.1'
  const rawEnvPort = env[`${BRAND.envPrefix}_PORT`]
  let port = rawEnvPort ? Number(rawEnvPort) : BRAND.port
  const envPublic = env[`${BRAND.envPrefix}_PUBLIC_URL`]?.trim()
  let publicUrl: string | undefined = envPublic ? parsePublicUrl(envPublic) : undefined
  let trustProxy = env[`${BRAND.envPrefix}_TRUST_PROXY`] === '1'

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '-h' || arg === '--help') throw new Error('HELP')
    if (arg === '--trust-proxy') {
      trustProxy = true
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq >= 0 ? arg.slice(0, eq) : arg
    if (name === '--host') {
      const taken = takeFlagValue(args, i, eq)
      host = taken.value.trim()
      i = taken.next
      if (!host) throw new Error(tell('say.cli.noValue', { flag: '--host' }))
    } else if (name === '--port') {
      const taken = takeFlagValue(args, i, eq)
      port = Number(taken.value)
      i = taken.next
    } else if (name === '--public-url') {
      const taken = takeFlagValue(args, i, eq)
      publicUrl = parsePublicUrl(taken.value)
      i = taken.next
    } else {
      throw new Error(tell('say.cli.unknown', { arg }))
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(tell('say.cli.badPort', { port }))
  }
  if (publicUrl?.toLowerCase().startsWith('https://')) trustProxy = true
  return { host, port, ...(publicUrl ? { publicUrl } : {}), trustProxy }
}

export function parsePairArgs(args: string[]): PairArgs {
  // Pairing links are for the owner's own devices; people are invited to one project (Configurações > Pessoas e aparelhos).
  let role: DeviceRole = 'owner'
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '-h' || arg === '--help') throw new Error('HELP')
    const eq = arg.indexOf('=')
    const name = eq >= 0 ? arg.slice(0, eq) : arg
    if (name === '--role') {
      const taken = takeFlagValue(args, i, eq)
      if (taken.value === 'member') throw new Error(tell('say.cli.people'))
      if (!isDeviceRole(taken.value)) throw new Error(tell('say.cli.badValue', { name: '--role', value: taken.value }))
      role = taken.value
      i = taken.next
    } else {
      throw new Error(tell('say.cli.unknown', { arg }))
    }
  }
  return { role }
}

const digest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest()

function hasBearer(header: string | undefined, want: Buffer): boolean {
  const m = /^Bearer ([\w-]+)$/.exec(header ?? '')
  return timingSafeEqual(digest(m?.[1] ?? ''), want) && !!m
}

function writeAdminTokenFile(dir: string, info: { port: number; token: string }): string {
  const file = path.join(dir, ADMIN_TOKEN_FILE)
  const tmp = path.join(dir, `.${ADMIN_TOKEN_FILE}.${process.pid}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(info), { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
  return file
}

/** Tiny loopback-only admin endpoint protected by `<dataDir>/admin-token` (0o600) for `openwizard pair`. */
export async function startAdminServer(opts: {
  dataDir: string
  createLink: (role: DeviceRole) => { url: string; code?: string; expiresAt: number }
}): Promise<{ server: http.Server; port: number; tokenFile: string; close(): void }> {
  const adminToken = randomBytes(32).toString('base64url')
  const want = digest(adminToken)

  const server = http.createServer((req, res) => {
    const host = String(req.headers.host ?? '').toLowerCase()
    const addr = server.address() as AddressInfo | null
    const adminPort = addr?.port ?? 0
    if (host !== `127.0.0.1:${adminPort}` && host !== `localhost:${adminPort}`) {
      req.resume()
      return json(req, res, 403, { error: 'forbidden_host' })
    }
    if (!hasBearer(req.headers.authorization, want)) {
      req.resume()
      return json(req, res, 401, { error: 'unauthorized' })
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/pair') {
      req.resume()
      return json(req, res, 404, { error: 'not_found' })
    }
    if (req.method !== 'POST') {
      req.resume()
      return json(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      if ((size += c.length) <= 4096) chunks.push(c)
    })
    req.on('end', () => {
      if (size > 4096) return json(req, res, 413, { error: 'too_large' })
      let parsed: unknown = {}
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw) {
        try {
          parsed = JSON.parse(raw)
        } catch {
          return json(req, res, 400, { error: 'bad_json' })
        }
      }
      const rawRole = isObj(parsed) ? parsed.role : undefined
      if (rawRole !== undefined && rawRole !== 'owner') return json(req, res, 400, { error: isDeviceRole(rawRole) ? 'per_project' : 'bad_role' })
      try {
        return json(req, res, 200, opts.createLink('owner'), { 'Cache-Control': 'no-store' })
      } catch {
        return json(req, res, 500, { error: 'internal' })
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  const tokenFile = writeAdminTokenFile(opts.dataDir, { port, token: adminToken })

  const close = () => {
    try {
      fs.rmSync(tokenFile, { force: true })
    } catch {
      // best effort
    }
    server.close()
    server.closeAllConnections()
  }

  return { server, port, tokenFile, close }
}

export async function requestPairingLink(dir: string, role: DeviceRole): Promise<{ url: string; code?: string; expiresAt: number }> {
  const file = path.join(dir, ADMIN_TOKEN_FILE)
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    throw new Error(tell('say.cli.noServer', { file: ADMIN_TOKEN_FILE, cli: BRAND.cli }))
  }
  let info: unknown
  try {
    info = JSON.parse(raw)
  } catch {
    throw new Error(tell('say.cli.badFile', { file: ADMIN_TOKEN_FILE, cli: BRAND.cli }))
  }
  if (!isObj(info) || typeof info.port !== 'number' || typeof info.token !== 'string' || !info.token) {
    throw new Error(tell('say.cli.badFile', { file: ADMIN_TOKEN_FILE, cli: BRAND.cli }))
  }
  const body = JSON.stringify({ role })
  const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: info.port as number,
        path: '/pair',
        method: 'POST',
        headers: {
          host: `127.0.0.1:${info.port}`,
          authorization: `Bearer ${info.token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (r) => {
        let out = ''
        r.setEncoding('utf8').on('data', (c: string) => (out += c))
        r.on('end', () => resolve({ status: r.statusCode ?? 0, body: out }))
      },
    )
    req.setTimeout(10_000, () => req.destroy(new Error(tell('say.cli.late'))))
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') {
        reject(new Error(tell('say.cli.notRunning', { cli: BRAND.cli })))
      } else {
        reject(err)
      }
    })
    req.end(body)
  })
  if (res.status !== 200) {
    throw new Error(tell('say.cli.noLink', { status: res.status }))
  }
  const parsed: unknown = JSON.parse(res.body)
  if (!isObj(parsed) || typeof parsed.url !== 'string' || typeof parsed.expiresAt !== 'number') {
    throw new Error(tell('say.cli.badAnswer'))
  }
  return { url: parsed.url, expiresAt: parsed.expiresAt, ...(typeof parsed.code === 'string' && { code: parsed.code }) }
}

/** What `serve` and `pair` print: the link to paste in the app (or open in a browser) and the short code to type. */
export function pairingLines(link: { url: string; code?: string; expiresAt: number }, role: DeviceRole): string[] {
  const until = new Date(link.expiresAt).toLocaleTimeString()
  const u = new URL(link.url)
  const loopback = isLocalLoopbackHost(u.hostname.replace(/^\[|\]$/g, ''))
  const port = u.port || BRAND.port
  return [
    tell('say.cli.link', { role, until }),
    `  ${link.url}`,
    ...(link.code ? [tell('say.cli.code', { code: link.code })] : []),
    tell(link.code ? 'say.cli.howCode' : 'say.cli.how'),
    ...(!loopback ? [] : [tell('say.cli.thisMachine', { port })]),
  ]
}

function formatConnectHost(host: string): string {
  const low = host.trim().toLowerCase()
  if (low === '0.0.0.0' || low === '::') return '127.0.0.1'
  return low.includes(':') && !low.startsWith('[') ? `[${low}]` : low
}

async function runServe(args: string[]): Promise<void> {
  const opts = parseServeArgs(args)
  const token = randomBytes(32).toString('base64url')
  const dir = dataDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  // headless: provider sign-ins print a link and a code for the app instead of opening a browser here.
  const engine = await openEngine({ dataDir: dir, headless: true }).catch((e: Error) => {
    console.error(e.message)
    process.exit(1)
  })

  const api = makeApi(engine, {
    ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}),
    trustProxy: opts.trustProxy,
  })

  const { server, port: real } = await startServer({
    port: opts.port,
    host: opts.host,
    uiDir: UI_DIR,
    api: api.handle,
    token,
    ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}),
    authenticateCookie: api.authenticateCookie,
  }).catch(async (e: NodeJS.ErrnoException) => {
    await engine.close()
    console.error(e.code === 'EADDRINUSE' ? tell('say.cli.portTaken', { port: opts.port, name: '--port' }) : e.message)
    process.exit(1)
  })

  const connectHost = formatConnectHost(opts.host)
  const localUrl = `http://${connectHost}:${real}`
  const pairBaseUrl = opts.publicUrl ?? localUrl
  engine.connect(localUrl, token)

  // Links printed here are for people to type too: short codes (the app's own "Gerar link" keeps the long ones).
  const createLink = (role: DeviceRole) => {
    const { code, expiresAt } = createPairingCode(engine.db, role, engine.clock.now(), undefined, true)
    return { url: formatPairingUrl(pairBaseUrl, code), code, expiresAt }
  }
  const admin = await startAdminServer({ dataDir: dir, createLink }).catch(async (e: Error) => {
    api.close()
    server.close()
    server.closeAllConnections()
    await engine.close()
    console.error(e.message)
    process.exit(1)
  })

  console.log(`listening ${localUrl}`)
  if (opts.publicUrl) console.log(`public    ${opts.publicUrl}`)
  for (const line of pairingLines(createLink('owner'), 'owner')) console.log(line)
  console.log(tell('say.cli.again', { command: `${BRAND.cli} pair --role owner` }))
  if (!isLocalLoopbackHost(opts.host) && !(opts.publicUrl && opts.publicUrl.toLowerCase().startsWith('https://'))) {
    console.warn(tell('say.cli.open'))
  }

  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    setTimeout(() => process.exit(0), MS.shutdownCap + 2_000).unref()
    admin.close()
    void engine.close().finally(() => {
      api.close()
      server.close()
      server.closeAllConnections()
      process.exit(0)
    })
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

async function runPair(args: string[]): Promise<void> {
  const { role } = parsePairArgs(args)
  const dir = dataDir()
  for (const line of pairingLines(await requestPairingLink(dir, role), role)) console.log(line)
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2)
  if (!sub || sub === '-h' || sub === '--help') {
    console.log(usage())
    process.exit(0)
  }
  try {
    if (sub === 'serve') {
      await runServe(rest)
    } else if (sub === 'pair') {
      await runPair(rest)
    } else if (sub === 'service') {
      runService(rest)
    } else {
      console.error(`${tell('say.cli.badCommand', { command: sub })}\n`)
      console.error(usage())
      process.exit(1)
    }
  } catch (e) {
    if (e instanceof Error && e.message === 'HELP') {
      console.log(usage())
      process.exit(0)
    }
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(entry)
  } catch {
    return false
  }
}

if (isDirectRun()) void main()
