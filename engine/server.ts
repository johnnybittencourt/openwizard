import { createHash, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { BRAND } from '../shared/brand.js'
import { format, resolveLang } from '../shared/i18n/index.js'
import { agentOfToken } from './agentToken.js'
import type { AuthContext, DeviceRole } from './devices.js'

// dist/engine -> dist/ui; under tsx (engine/) the build output is still dist/ui.
export const UI_DIR = fileURLToPath(new URL(import.meta.url.includes('/dist/engine/') ? '../ui' : '../dist/ui', import.meta.url))

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  // The office preview's engines and bundled fonts.
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
}

export const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' blob:; frame-src http: https: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
}

function send(req: http.IncomingMessage, res: http.ServerResponse, status: number, type: string, body: string | Buffer, extra: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { ...HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...extra })
  res.end(req.method === 'HEAD' ? undefined : body)
}

export const json = (req: http.IncomingMessage, res: http.ServerResponse, status: number, v: unknown, extra?: http.OutgoingHttpHeaders): void =>
  send(req, res, status, 'application/json; charset=utf-8', JSON.stringify(v), extra)

const text = (req: http.IncomingMessage, res: http.ServerResponse, status: number, s: string, extra?: http.OutgoingHttpHeaders): void =>
  send(req, res, status, 'text/plain; charset=utf-8', s, extra)

async function readFile(file: string): Promise<Buffer | undefined> {
  try {
    return (await fs.stat(file)).isFile() ? await fs.readFile(file) : undefined
  } catch {
    return undefined
  }
}

/** A build file named after its content (assets/index-CAtAeRrF.js): another content gets another name. */
const HASHED = /^assets[\\/].+-[\w-]{8}\.\w+$/

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, uiDir: string, pathname: string): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return text(req, res, 405, 'method not allowed', { Allow: 'GET, HEAD' })
  let rel: string
  try {
    rel = decodeURIComponent(pathname)
  } catch {
    return text(req, res, 400, 'bad path')
  }
  if (rel.includes('\0')) return text(req, res, 400, 'bad path')
  // Decoded %2f and backslashes can smuggle ".." past the URL parser: resolve, then require it inside uiDir.
  const file = path.resolve(uiDir, '.' + rel)
  if (file !== uiDir && !file.startsWith(uiDir + path.sep)) return text(req, res, 404, 'not found')
  const ext = path.extname(rel).toLowerCase()
  const body = await readFile(file)
  if (body) return send(req, res, 200, TYPES[ext] ?? 'application/octet-stream', body, ext === '.html' ? { 'Cache-Control': 'no-cache' }
    : HASHED.test(path.relative(uiDir, file)) ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {})
  if (ext) return text(req, res, 404, 'not found')
  // SPA fallback: extension-less paths get the app shell.
  const index = await readFile(path.join(uiDir, 'index.html'))
  if (!index) return text(req, res, 404, format(resolveLang(String(req.headers['accept-language'] ?? '').split(',')), 'error.uiMissing'))
  send(req, res, 200, TYPES['.html']!, index, { 'Cache-Control': 'no-cache' })
}

/** Handles /api/* (except /api/health) after the Host guard; answers every request itself. */
export type ApiHandler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL, auth?: AuthContext) => void | Promise<void>

export type StartServerOpts = {
  port: number
  host?: string
  uiDir?: string
  api?: ApiHandler
  token?: string
  publicUrl?: string
  allowedHosts?: string[]
  authenticateCookie?: (cookieHeader: string | undefined) => { deviceId: string; role: DeviceRole } | null
}

const digest = (s: string): Buffer => createHash('sha256').update(s).digest()

/** Constant-time "Authorization: Bearer <token>" check (hashing first makes every compare the same length). */
function hasToken(header: string | undefined, want: Buffer): boolean {
  const m = /^Bearer ([\w-]+)$/.exec(header ?? '')
  return timingSafeEqual(digest(m?.[1] ?? ''), want) && !!m
}

function formatHostForHeader(h: string): string {
  const low = h.trim().toLowerCase()
  return low.includes(':') && !low.startsWith('[') ? `[${low}]` : low
}

function hasExplicitPort(host: string): boolean {
  if (host.startsWith('[')) return /\]:\d+$/.test(host)
  return host.indexOf(':') === host.lastIndexOf(':') && /:\d+$/.test(host)
}

export function buildAllowedHosts(opts: { port: number; host: string; publicUrl?: string; allowedHosts?: string[]; env?: NodeJS.ProcessEnv }): Set<string> {
  const { port } = opts
  const set = new Set<string>([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
  if (port === 80) {
    set.add('127.0.0.1')
    set.add('localhost')
    set.add('[::1]')
  }
  const bind = opts.host.trim().toLowerCase()
  if (bind && bind !== '0.0.0.0' && bind !== '::') {
    const f = formatHostForHeader(bind)
    set.add(`${f}:${port}`)
    if (port === 80) set.add(f)
  }
  if (opts.publicUrl) {
    try {
      const u = new URL(opts.publicUrl)
      set.add(u.host.toLowerCase())
      if (!u.port) {
        const defPort = u.protocol === 'https:' ? 443 : 80
        set.add(`${u.hostname.toLowerCase()}:${defPort}`)
      }
    } catch {
      // invalid URL ignored here (CLI validates upfront)
    }
  }
  const env = opts.env ?? process.env
  const envList = (env[`${BRAND.envPrefix}_ALLOWED_HOSTS`] ?? '').split(',')
  for (const raw of [...(opts.allowedHosts ?? []), ...envList]) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    set.add(entry)
    if (!hasExplicitPort(entry)) set.add(`${formatHostForHeader(entry)}:${port}`)
  }
  return set
}

/**
 * Starts the engine HTTP server (default 127.0.0.1). port 0 picks a free one; the real port is returned.
 * With `token` (ADR-039), every /api request (except /api/pair/redeem, /api/share/join and /api/peer/*) must carry either the Bearer token or a valid
 * non-revoked device session cookie (plus `X-OpenWizard: 1` for non-GET/HEAD cookie requests), or gets 401/403.
 */
export async function startServer(opts: StartServerOpts): Promise<{ server: http.Server; port: number }> {
  const uiDir = path.resolve(opts.uiDir ?? UI_DIR)
  const bindHost = opts.host ?? '127.0.0.1'
  const want = opts.token === undefined ? null : digest(opts.token)
  let hosts = new Set<string>()
  const server = http.createServer((req, res) => {
    // DNS-rebinding guard: a page on another name that resolves to this server sends its own Host.
    if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return json(req, res, 403, { error: 'forbidden_host' })
    const url = new URL(req.url ?? '/', 'http://localhost')
    const { pathname } = url
    if (pathname === '/oauth/callback' || pathname.startsWith('/hooks/r/')) {
      if (opts.api) return void opts.api(req, res, url)
      return text(req, res, 404, 'not found')
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      // Codes and peer links authenticate themselves (one-use codes, a peer token checked in the API): no session yet.
      if (pathname === '/api/pair/redeem' || pathname === '/api/share/join' || pathname.startsWith('/api/peer/')) {
        if (opts.api) return void opts.api(req, res, url)
        return json(req, res, 404, { error: 'not_found' })
      }
      let auth: AuthContext = { kind: 'token', role: 'owner', deviceId: null }
      if (want) {
        if (hasToken(req.headers.authorization, want)) {
          auth = { kind: 'token', role: 'owner', deviceId: null }
        } else if (opts.token && agentOfToken(opts.token, req.headers.authorization)) {
          auth = { kind: 'token', role: 'owner', deviceId: null, agent: agentOfToken(opts.token, req.headers.authorization)! }
        } else {
          const dev = opts.authenticateCookie?.(req.headers.cookie) ?? null
          if (!dev) {
            req.resume()
            return json(req, res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
          }
          if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-openwizard'] !== '1') {
            req.resume()
            return json(req, res, 403, { error: 'forbidden_csrf' })
          }
          auth = { kind: 'cookie', role: dev.role, deviceId: dev.deviceId }
        }
      }
      if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) return json(req, res, 200, { ok: true, version: pkg.version })
      if (opts.api) return void opts.api(req, res, url, auth)
      return json(req, res, 404, { error: 'not_found' })
    }
    serveStatic(req, res, uiDir, pathname).catch(() => {
      if (!res.headersSent) text(req, res, 500, 'internal error')
      else res.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, bindHost, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  hosts = buildAllowedHosts({ port, host: bindHost, publicUrl: opts.publicUrl, allowedHosts: opts.allowedHosts })
  return { server, port }
}
