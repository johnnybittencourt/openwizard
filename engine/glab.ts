// GitLab through the `glab` CLI and its own login (the token is never read back): what a failed call means, one REST or GraphQL
// call, which hosts the CLI is signed in to, and the sign-in and sign-out a person starts from Settings. The services that are
// connected (GitHub's gh, GitLab's glab) are one answer here, so every pull request surface asks the same question.
import type { Route, RouteCtx, RouteOut } from './api.js'
import { execBin, ghStatus, gitlabRepo, gitOut, guard, prCreateArgs, say, tail, underLock, type PrForm } from './git.js'
import type { Bin } from './model.js'
import { findCli } from './procs.js'
import { knownSecrets } from './redact.js'

export type FailCode = 'gh_missing' | 'gh_login' | 'glab_missing' | 'glab_login' | 'not_found' | 'forbidden' | 'rate_limited' | 'too_large' | 'changed' | 'other'
export type Fail = { ok: false; error: FailCode; text: string }

export type Glab = { bin: Bin | null; cwd: string }
export const glabOf = (c: Pick<RouteCtx, 'bins' | 'dirs'>): Glab => ({ bin: c.bins.glab ?? null, cwd: c.dirs.data })
export const findGlabCli = (env: NodeJS.ProcessEnv = process.env): Bin | null => findCli('glab', { env })

const ENV = { NO_PROMPT: '1', GLAB_SEND_TELEMETRY: 'false', GLAB_CHECK_UPDATE: 'false' }

/** What a failed `glab` said, as a refusal code the screen has a text for. */
export function glabError(code: number, err: string): Fail {
  const text = tail(err)
  if (code === -1 && !/timeout/.test(err)) return { ok: false, error: 'glab_missing', text }
  if (/glab auth login|invalid_grant|not authenticated|401 Unauthorized|no token found|HTTP 401/i.test(err)) return { ok: false, error: 'glab_login', text }
  if (/SHA does not match HEAD|sha_mismatch/i.test(err)) return { ok: false, error: 'changed', text } // first: the SHA it prints may contain 404, 403 or 429
  if (/rate.?limit|429/i.test(err)) return { ok: false, error: 'rate_limited', text }
  if (/404|not found/i.test(err)) return { ok: false, error: 'not_found', text }
  if (/403|forbidden|insufficient_scope/i.test(err)) return { ok: false, error: 'forbidden', text }
  if (/too.?large|diff_too_large/i.test(err)) return { ok: false, error: 'too_large', text }
  return { ok: false, error: 'other', text }
}

export async function glab(g: Glab, host: string | null, args: string[], o: { input?: string; timeoutMs?: number; maxOut?: number } = {}): Promise<{ ok: true; out: string } | Fail> {
  if (!g.bin) return { ok: false, error: 'glab_missing', text: '' }
  const r = await execBin(g.bin, args, { cwd: g.cwd, env: { ...ENV, ...(host ? { GITLAB_HOST: host } : {}) }, timeoutMs: o.timeoutMs ?? 30_000,
    ...(o.input === undefined ? {} : { input: o.input }), ...(o.maxOut ? { maxOut: o.maxOut } : {}) })
  return r.code === 0 ? { ok: true, out: r.out } : glabError(r.code, `${r.err}\n${r.out}`)
}

/** One REST call (`path` below /api/v4, or `graphql`). A body travels as JSON on stdin, never in argv. */
export async function glabApi(g: Glab, host: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, o: { timeoutMs?: number; maxOut?: number } = {}): Promise<{ ok: true; data: unknown; text: string } | Fail> {
  const r = await glab(g, host, ['api', path, ...(method === 'GET' ? [] : ['--method', method]), ...(body === undefined ? [] : ['--input', '-', '--header', 'Content-Type: application/json'])],
    { ...o, ...(body === undefined ? {} : { input: JSON.stringify(body) }) })
  if (!r.ok) return r
  const text = r.out.trim()
  if (!text) return { ok: true, data: null, text }
  try {
    return { ok: true, data: JSON.parse(text) as unknown, text }
  } catch {
    return { ok: true, data: null, text }
  }
}

// --- which hosts the CLI is signed in to --------------------------------------------------------------

const HOST_LINE = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[a-f0-9:.]+\])(?::\d+)?$/iu
const LOGGED_IN = /Logged in to .+? as\s+([^\s(]+)/iu
export type GlabHost = { host: string; account: string | null }
/** The hosts `glab auth status` lists, each with the account it is signed in as (null: listed but not signed in). */
export function parseGlabHosts(text: string): GlabHost[] {
  const hosts: GlabHost[] = []
  let cur: { host: string; lines: string[] } | null = null
  const flush = () => { if (cur) hosts.push({ host: cur.host, account: LOGGED_IN.exec(cur.lines.join('\n'))?.[1]?.trim() || null }); cur = null }
  for (const raw of text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (raw.length === raw.trimStart().length && HOST_LINE.test(line)) { flush(); cur = { host: line.toLowerCase(), lines: [] } } else cur?.lines.push(line)
  }
  flush()
  return hosts
}

export type GlabStatus = { state: 'missing' | 'no_login' | 'ok'; hosts: GlabHost[] }
let cache: { at: number; bin: Bin | null; v: GlabStatus } | null = null
export const forgetGlab = (): void => void (cache = null)

/** Signed-in hosts, read from the CLI's own status (never its credential files); kept 60 s. */
export async function glabStatus(c: Pick<RouteCtx, 'bins' | 'dirs' | 'now'>): Promise<GlabStatus> {
  const bin = c.bins.glab ?? null
  if (!bin) return { state: 'missing', hosts: [] }
  const now = c.now()
  if (cache && cache.bin === bin && now - cache.at < 60_000) return cache.v
  const ask = (extra: string[]) => execBin(bin, ['auth', 'status', ...extra], { cwd: c.dirs.data, env: ENV, timeoutMs: 15_000 })
  // Without --all, newer glab checks only the current host; older glab lists every host and rejects --all.
  let r = await ask([])
  let hosts = parseGlabHosts(`${r.out}\n${r.err}`).filter((h) => h.account)
  if (!hosts.length && r.code !== -1) {
    r = await ask(['--all'])
    hosts = parseGlabHosts(`${r.out}\n${r.err}`).filter((h) => h.account)
  }
  const v: GlabStatus = r.code === -1 && !/timeout/.test(r.err) ? { state: 'missing', hosts: [] } : hosts.length ? { state: 'ok', hosts } : { state: 'no_login', hosts: [] }
  cache = { at: now, bin, v }
  return v
}

export type ServicesView = { github: 'missing' | 'no_login' | 'ok'; gitlab: GlabStatus }
/** Every service's state at once; GitHub's login check is the one the git chip already caches. */
export async function servicesView(c: RouteCtx): Promise<ServicesView> {
  const [github, gitlab] = await Promise.all([ghStatus(c), glabStatus(c)])
  return { github, gitlab }
}

// --- sign in and out from Settings ----------------------------------------------------------------------

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/i
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The token goes to `glab auth login --stdin`: kept out of argv, registered for redaction, never stored or sent back. */
async function login(c: RouteCtx, host: string, token: string): Promise<RouteOut> {
  if (!c.bins.glab) return say(409, { error: 'glab_missing' })
  knownSecrets.add(token)
  const r = await glab(glabOf(c), host, ['auth', 'login', '--hostname', host, '--stdin'], { input: `${token}\n`, timeoutMs: 30_000 })
  forgetGlab()
  if (!r.ok) return say(r.error === 'glab_missing' ? 409 : 400, { error: r.error === 'glab_login' ? 'bad_token' : r.error, text: r.text })
  const st = await glabStatus(c)
  return st.hosts.some((h) => h.host === host.toLowerCase()) ? say(200, st) : say(400, { error: 'bad_token' })
}

/** `glab mr checkout` of a merge request of this folder's own project (the GitLab side of the branch picker's "open PR"). */
export async function glabCheckout(c: RouteCtx, root: string, number: number, repo: string | null): Promise<RouteOut> {
  const st = await glabStatus(c)
  const url = (await gitOut(c, root, ['config', '--get', 'remote.origin.url'])).out.trim()
  const origin = gitlabRepo(url, new Set(st.hosts.map((h) => h.host)))
  if (!origin) return say(409, { error: 'not_github' })
  if (!c.bins.glab || st.state === 'missing') return say(409, { error: 'glab_missing' })
  if (st.state === 'no_login' || !st.hosts.some((h) => h.host === origin.split('/')[0])) return say(409, { error: 'glab_login' })
  if (repo !== null && repo.toLowerCase() !== origin.toLowerCase()) return say(409, { error: 'wrong_repo' })
  const bin = c.bins.glab
  return underLock(c, root, async () => {
    const r = await execBin(bin, ['mr', 'checkout', String(number), '--repo', origin.split('/').slice(1).join('/')], { cwd: root, env: { ...ENV, GITLAB_HOST: origin.split('/')[0]! }, timeoutMs: 120_000 })
    if (r.code === 0) return say(200, { branch: (await gitOut(c, root, ['branch', '--show-current'])).out.trim() })
    if (/already (checked out|used by worktree)/i.test(r.err)) return say(409, { error: 'branch_elsewhere' })
    if (/would be overwritten|local changes|unmerged/i.test(r.err)) return say(409, { error: 'branch_dirty' })
    if (/404|not found|could not find/i.test(r.err)) return say(409, { error: 'pr_unknown' })
    return say(409, { error: 'other', text: tail(r.err || r.out) })
  })
}

/** `host/group/project` of a GitLab origin URL, counting the hosts glab is signed in to; null for any other origin. */
export async function gitlabOrigin(c: RouteCtx, url: string): Promise<string | null> {
  return gitlabRepo(url, new Set((await glabStatus(c)).hosts.map((h) => h.host)))
}

/** `glab mr create` from the git panel's form (or --fill for the one click); an open one for the branch is returned as is. */
export async function glabCreateMr(c: RouteCtx, root: string, branch: string, form: PrForm | undefined): Promise<RouteOut> {
  const url = (await gitOut(c, root, ['config', '--get', 'remote.origin.url'])).out.trim()
  const origin = await gitlabOrigin(c, url)
  if (!origin) return say(409, { error: 'not_github' })
  const st = await glabStatus(c)
  if (!c.bins.glab || st.state === 'missing') return say(409, { error: 'glab_missing' })
  const host = origin.split('/')[0]!
  if (!st.hosts.some((h) => h.host === host)) return say(409, { error: 'glab_login' })
  const r = await execBin(c.bins.glab, prCreateArgs('gitlab', origin.split('/').slice(1).join('/'), branch, form),
    { cwd: root, env: { ...ENV, GITLAB_HOST: host }, timeoutMs: 60_000 })
  const m = mrUrl(r.code === 0 ? r.out : `${r.err}\n${r.out}`)
  if (m && (r.code === 0 || /already exists/i.test(r.err))) return say(200, { ...m, existed: r.code !== 0 })
  return say(409, { error: r.code === 0 ? 'other' : glabError(r.code, r.err).error, text: tail(r.err || r.out) })
}

/** The merge request link glab prints (`…/-/merge_requests/9`). */
export function mrUrl(text: string): { url: string; number: number } | null {
  const m = /(https?:\/\/\S+\/-\/merge_requests\/(\d+))/.exec(text)
  return m ? { url: m[1]!, number: Number(m[2]) } : null
}

export const glabRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/pulls\/services$/, async run(c) { return say(200, await servicesView(c)) } },
  { method: 'POST', path: /^\/api\/gitlab\/login$/, async run(c, _req, _url, _m, body) {
    const b = isObj(body) ? body : {}
    const host = typeof b.host === 'string' ? b.host.trim().toLowerCase() : ''
    const token = typeof b.token === 'string' ? b.token.trim() : ''
    if (!HOST.test(host) || token.length < 8 || token.length > 512 || /\s/.test(token)) return say(400, { error: 'bad_request' })
    return login(c, host, token)
  } },
  { method: 'POST', path: /^\/api\/gitlab\/logout$/, async run(c, _req, _url, _m, body) {
    const host = isObj(body) && typeof body.host === 'string' ? body.host.trim().toLowerCase() : ''
    if (!HOST.test(host)) return say(400, { error: 'bad_request' })
    const r = await glab(glabOf(c), host, ['auth', 'logout', '--hostname', host])
    forgetGlab()
    return r.ok ? say(200, await glabStatus(c)) : say(r.error === 'glab_missing' ? 409 : 502, { error: r.error, text: r.text })
  } },
]
