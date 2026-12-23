// The provider CLIs' own sign-in, run hidden by the engine (engine.ts signIn). On a server there is no browser to open, so the
// CLI's link-and-code login runs instead and the app shows the link and the code it printed (no SSH needed).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import type { Bin, ProviderId } from './model.js'
import { ANTIGRAVITY_AUTH_BROWSER_MARKER, cliRun, killTree, spawnCli } from './procs.js'

/** Each CLI's official sign-in. Claude prints its link and waits for the code pasted back; Codex on a server uses its
 *  device login (a link plus a one-time code), since its browser login waits for a callback on the server's own loopback. */
export function signInArgs(provider: ProviderId, headless: boolean): string[] | undefined {
  if (provider === 'claude') return ['auth', 'login', '--claudeai']
  if (provider === 'codex') return headless ? ['login', '--device-auth'] : ['login']
  return undefined
}

/** Each CLI's official sign-out command when it ships one. */
export function signOutArgs(provider: ProviderId): string[] | undefined {
  if (provider === 'claude') return ['auth', 'logout']
  if (provider === 'codex') return ['logout']
  if (provider === 'opencode') return ['auth', 'logout']
  return undefined
}

/** Signs out a provider instance (using its own config dir via `env`). Antigravity keeps its login in file storage under
 *  its profile (production's AGY_ACP_FORCE_FILE_STORAGE), so removing the token file is the sign-out. */
export async function signOutCli(provider: ProviderId, bin: Bin | undefined, env: NodeJS.ProcessEnv = {}, home: string = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir()): Promise<{ ok: boolean; code?: string }> {
  if (provider === 'antigravity') {
    const geminiHome = env.GEMINI_HOME?.trim() || path.join(home, '.gemini')
    for (const rel of [['antigravity-acp', 'acp_token.json'], ['antigravity-acp', 'ow_signed_in'], ['antigravity', 'oauth_creds.json'], ['oauth_creds.json']]) {
      try {
        fs.rmSync(path.join(geminiHome, ...rel), { force: true })
      } catch {}
    }
    return { ok: true }
  }
  if (provider === 'gemini') {
    const geminiHome = env.GEMINI_CLI_HOME?.trim() || home
    try {
      fs.rmSync(path.join(geminiHome, '.gemini', 'oauth_creds.json'), { force: true })
    } catch {}
    return { ok: true }
  }
  const args = signOutArgs(provider)
  if (!args) return { ok: false, code: 'unsupported' }
  if (!bin) return { ok: false, code: 'missing' }
  const res = await cliRun(bin, args, 15_000, env)
  return res.code === 0 ? { ok: true } : { ok: false, code: 'failed' }
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g
const URL_RE = /https:\/\/[^\s"'<>]+/
/** A one-time code as the CLIs print it (ABCD-12345): two upper-case groups, at least one letter, outside any link. */
const CODE_RE = /(?<![\w-])([A-Z0-9]{4,6}-[A-Z0-9]{4,6})(?![\w-])/g

/** What the sign-in printed so far: the first link and the one-time code, if any. */
export function readSignIn(out: string): { url?: string; userCode?: string } {
  const text = out.replace(ANSI, '')
  const url = URL_RE.exec(text)?.[0]
  const code = [...text.replace(new RegExp(URL_RE.source, 'g'), ' ').matchAll(CODE_RE)].map((m) => m[1]!).find((c) => /[A-Z]/.test(c))
  return { ...(url && { url }), ...(code && { userCode: code }) }
}

// --- Antigravity: production's sign-in (antigravityAuthSupport.ts / AntigravityAuth.ts / antigravityCallback.ts) ---
export const ANTIGRAVITY_AUTH_STDOUT_PREFIX = 'Open the following link to authenticate the ACP server: '

/** Production's parseAntigravityAuthorizationUrl: a Google OAuth code request with one state and a 127.0.0.1 redirect. */
function validAuthUrl(raw: string): string | undefined {
  if (raw.length > 16_384 || /\s/.test(raw)) return undefined
  let url: URL, redirect: URL
  try {
    url = new URL(raw)
    redirect = new URL(url.searchParams.get('redirect_uri') ?? '')
  } catch {
    return undefined
  }
  const q = url.searchParams
  const state = q.get('state')
  const ok = url.origin === 'https://accounts.google.com' && url.pathname === '/o/oauth2/v2/auth' && !url.username && !url.password && !url.hash
    && q.getAll('state').length === 1 && q.getAll('redirect_uri').length === 1 && q.getAll('response_type').length === 1 && q.get('response_type') === 'code'
    && !!state && state.length <= 512 && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(q.get('redirect_uri')!) && Number(redirect.port) >= 1_024
  return ok ? raw : undefined
}

/** The sign-in link from agy's output: its stdout prompt line, or our BROWSER helper's marker line on stderr. Whole lines only. */
export function readAntigravityAuthUrl(out: string): string | undefined {
  for (const raw of out.split('\n').slice(0, -1)) {
    const line = raw.replace(/\r$/, '')
    let candidate: string | undefined
    if (line.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) candidate = line.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length)
    else if (line.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)) {
      try {
        const v: unknown = JSON.parse(line.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
        if (typeof v === 'string') candidate = v
      } catch {}
    }
    const url = candidate && validAuthUrl(candidate)
    if (url) return url
  }
  return undefined
}

/** Production's validateAntigravityCallbackUrl: a redirect pasted from another machine, checked against the pending link. */
export function antigravityCallbackUrl(authUrl: string, pasted: string): URL | undefined {
  try {
    const pending = new URL(authUrl).searchParams
    const expected = new URL(pending.get('redirect_uri')!)
    const cb = new URL(pasted.trim())
    const q = cb.searchParams
    const codes = q.getAll('code'), errors = q.getAll('error'), iss = q.getAll('iss')
    const ok = cb.protocol === 'http:' && cb.hostname === '127.0.0.1' && cb.origin === expected.origin && cb.pathname === expected.pathname
      && !cb.username && !cb.password && !cb.hash && q.getAll('state').length === 1 && q.get('state') === pending.get('state')
      && ((codes.length === 1 && !!codes[0] && !errors.length) || (errors.length === 1 && !!errors[0] && !codes.length))
      && iss.length <= 1 && (!iss.length || iss[0] === 'https://accounts.google.com')
    return ok ? cb : undefined
  } catch {
    return undefined
  }
}

/** Runs `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp` with file storage; initialize + session/new make agy
 *  ask for Google sign-in (its link is caught: spawnCli's BROWSER helper keeps the system browser shut). session/new answering
 *  means the token is in <profile>/antigravity-acp/acp_token.json; agy is then stopped. */
export function startAntigravitySignIn(bin: Bin, home: string, env: NodeJS.ProcessEnv, on: { url(url: string): void; done(ok: boolean): void }): ChildProcess {
  const geminiHome = path.resolve(home)
  const acpDir = path.join(geminiHome, 'antigravity-acp')
  fs.mkdirSync(acpDir, { recursive: true, mode: 0o700 })
  // Names the method so a native logout clears only its credentials; never holds a credential.
  fs.writeFileSync(path.join(acpDir, 'settings.json'), `${JSON.stringify({ auth: { type: 'oauth-personal' } })}\n`)
  const p = spawnCli(bin, ['acp', '--gemini-dir', geminiHome, '--app-data-dir', 'antigravity-acp'], {
    cwd: os.tmpdir(),
    env: { ...env, GEMINI_HOME: geminiHome, AGY_ACP_FORCE_FILE_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', PYTHONUNBUFFERED: '1' },
  })
  const send = (id: number, method: string, params: unknown) => p.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  let result: boolean | undefined
  const finish = (ok: boolean) => {
    if (result !== undefined) return
    result = ok
    on.done(ok)
    killTree(p)
  }
  let seen = false
  const look = (text: string) => {
    if (seen) return
    const url = readAntigravityAuthUrl(text)
    if (url) {
      seen = true
      on.url(url)
    }
  }
  let out = ''
  p.stdout?.on('data', (c: Buffer) => {
    out += String(c)
    const lines = out.split('\n')
    out = lines.pop()!.slice(-16_384)
    for (const line of lines) {
      look(`${line}\n`)
      let m: { id?: unknown; result?: unknown; error?: unknown }
      try {
        m = JSON.parse(line)
      } catch {
        continue
      }
      if (m.error && (m.id === 1 || m.id === 2)) finish(false)
      else if (m.id === 1) send(2, 'session/new', { cwd: os.tmpdir(), mcpServers: [] })
      else if (m.id === 2) {
        // agy signed in through the OS keychain answers at once and writes no token file: remember it per profile.
        fs.writeFileSync(path.join(acpDir, 'ow_signed_in'), '')
        finish(true)
      }
    }
  })
  let err = ''
  p.stderr?.on('data', (c: Buffer) => {
    err = (err + String(c)).slice(-32_768)
    look(err)
  })
  p.on('error', () => finish(false))
  p.on('close', () => finish(false))
  send(1, 'initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
  return p
}
