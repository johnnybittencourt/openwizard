// Recorded CLI sessions (JSONL) and the sanitizer that keeps them free of personal data.
//
// Line 1: header. Then events in order. Last line: exit.
//   stdio: {dir:"in"|"out"|"err", dt, line}  and {dir:"in", dt, eof:true} when the client closed stdin
//   http:  {dir:"req", method, path, body} / {dir:"res", status, body} / {dir:"sse", dt, data}
//          plus "out"/"err" lines the server printed. {dir:"res", status, stream:true} = an SSE response body:
//          the "sse" events after it, up to the next req, are that body (chat/completions), not GET /event.
// dt = ms since the previous timed event.
import os from 'node:os'
import { scrubSecrets } from '../redact.js'
import { PROVIDERS, type ProviderId } from '../../shared/views.js'

export { UUID } from '../redact.js'

export type Cli = ProviderId
export type Header = {
  kind: 'header'
  cli: Cli
  cliVersion: string
  model: string
  recordedAt: string
  transport: 'stdio' | 'http'
  args: string[]
  scenario: string
  notes: string
}
export type Event =
  | { dir: 'in' | 'out' | 'err'; dt: number; line: string }
  | { dir: 'in'; dt: number; eof: true }
  | { dir: 'req'; method: string; path: string; body: unknown }
  | { dir: 'res'; status: number; body: unknown; stream?: true }
  | { dir: 'sse'; dt: number; data: string }
export type Exit = { kind: 'exit'; code: number | null; signal: string | null }
export type Recording = { header: Header; events: Event[]; exit: Exit }

const CLIS: readonly string[] = PROVIDERS
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown) => typeof v === 'string'
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v)

export function parseRecording(text: string): Recording {
  const rows = text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim())
  const objs = rows.map((l, i) => {
    try {
      const o: unknown = JSON.parse(l)
      if (isObj(o)) return o
    } catch {}
    throw new Error(`recording line ${i + 1}: not a JSON object`)
  })
  const bad = (i: number, why: string): never => {
    throw new Error(`recording line ${i + 1}: ${why}`)
  }
  const h = objs[0]
  if (!h || h.kind !== 'header') bad(0, 'first line must be the header')
  const H = h as Record<string, unknown>
  if (!CLIS.includes(H.cli as string)) bad(0, 'bad cli')
  for (const k of ['cliVersion', 'model', 'scenario', 'notes']) if (!str(H[k])) bad(0, `header.${k} must be a string`)
  if (!str(H.recordedAt) || !/^\d{4}-\d{2}-\d{2}$/.test(H.recordedAt as string)) bad(0, 'header.recordedAt must be YYYY-MM-DD')
  if (H.transport !== 'stdio' && H.transport !== 'http') bad(0, 'header.transport must be stdio or http')
  if (!Array.isArray(H.args) || !H.args.every(str)) bad(0, 'header.args must be strings')
  const x = objs.at(-1)
  if (objs.length < 2 || !x || x.kind !== 'exit') bad(objs.length - 1, 'last line must be the exit')
  const X = x as Record<string, unknown>
  if (!(X.code === null || num(X.code)) || !(X.signal === null || str(X.signal))) bad(objs.length - 1, 'exit needs code and signal (or null)')

  const http = H.transport === 'http'
  let open = false // a req waiting for its res
  const events = objs.slice(1, -1).map((e, j) => {
    const i = j + 1
    if (!num(e.dt) && e.dir !== 'req' && e.dir !== 'res') bad(i, 'dt must be a number')
    switch (e.dir) {
      case 'in':
        if (http) bad(i, '"in" only in stdio recordings')
        if (e.eof !== true && !str(e.line)) bad(i, 'line must be a string')
        break
      case 'out':
      case 'err':
        if (!str(e.line)) bad(i, 'line must be a string')
        break
      case 'req':
        if (!http) bad(i, '"req" only in http recordings')
        if (open) bad(i, 'req before the previous res')
        if (!str(e.method) || !str(e.path)) bad(i, 'req needs method and path')
        open = true
        break
      case 'res':
        if (!open) bad(i, 'res without req')
        if (!num(e.status)) bad(i, 'res needs status')
        open = false
        break
      case 'sse':
        if (!http) bad(i, '"sse" only in http recordings')
        if (!str(e.data)) bad(i, 'sse needs data')
        break
      default:
        bad(i, `unknown dir ${JSON.stringify(e.dir)}`)
    }
    return e as Event
  })
  if (open) bad(objs.length - 1, 'last req has no res')
  return { header: H as Header, events, exit: X as Exit }
}

// --- sanitizer ---------------------------------------------------------------------------------

export type SanitizeCtx = { home: string; user: string; host: string; paths?: [string, string][]; recordedAt?: string }
export const localCtx = (): SanitizeCtx => ({ home: os.homedir(), user: os.userInfo().username, host: os.hostname() })

type Rule = [RegExp, string | ((m: string) => string)]
const SEP = String.raw`(?:\\|/|%5[cC]|%2[fF])+` // any slash style: raw, JSON-escaped, URL-encoded
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A path in any slash style, with C: / c%3A / git-bash /c drive forms. */
function pathRe(p: string): RegExp {
  const segs = p.split(/[\\/]+/).filter(Boolean)
  const drive = /^[A-Za-z]:$/.test(segs[0] ?? '') ? segs.shift()![0] : null
  const head = drive ? `(?:${drive}(?::|%3[aA])|/${drive})?` : ''
  return new RegExp(head + segs.map((s) => SEP + esc(s)).join('') + '(?![\\w-])', 'gi')
}
// Whole word; punctuation is loose so "jane.doe" also hits "jane-doe" (Claude's per-folder project names).
const word = (s: string) => new RegExp(`(?<![A-Za-z0-9])${esc(s).replace(/\\\.|[_-]/g, '[^A-Za-z0-9]')}(?![A-Za-z0-9])`, 'gi')

function rules(ctx: SanitizeCtx): Rule[] {
  const r: Rule[] = []
  for (const [p, label] of ctx.paths ?? []) r.push([pathRe(p), label])
  if (ctx.home) r.push([pathRe(ctx.home), '<home>'])
  // Any other user home (Windows 8.3 short names, other accounts, macOS, Linux).
  r.push([new RegExp(String.raw`(?<![\w.-])(?:[A-Za-z](?::|%3[aA]))?(?:${SEP})?(?:Users|home)${SEP}(?!<)[\w.~$-]+`, 'g'), '<home>'])
  if (ctx.user) r.push([word(ctx.user), '<user>'])
  if (ctx.host) r.push([word(ctx.host), '<host>'])
  r.push([/[\w.+-]+@(?:[\w-]+\.)+[A-Za-z]{2,}/g, '<email>'])
  r.push([/Upgrade to [A-Z][^.,()]*?to continue using [A-Za-z]+(?: \([^)]*\))?/g, '<plan>']) // names the plan; 'try again at' stays
  // The exact reset dates the quota cycle (and, in local time, the zone): it becomes recordedAt + 1 day, 1:00 AM, same shape.
  const at = new Date((fixedNumber(ctx.recordedAt) + 86_400) * 1000)
  const day = at.getUTCDate()
  const nth = day % 10 < 4 && (day < 11 || day > 13) ? ['th', 'st', 'nd', 'rd'][day % 10] : 'th'
  r.push([/(try again at )[A-Z][a-z]{2} \d{1,2}(?:st|nd|rd|th), \d{4} \d{1,2}:\d{2} [AP]M/g,
    `$1${at.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${day}${nth}, ${at.getUTCFullYear()} 1:00 AM`])
  return r
}

const scrub = (s: string, rs: Rule[]) => scrubSecrets(rs.reduce((t, [re, to]) => t.replace(re, to as string), s), true)

// Fields whose values identify the person, their account, plan or quota, or this machine's setup.
const PERSONAL_KEY =
  /^(?:account|organi[sz]ation|org(?:_|id|$)|user(?:_?(?:id|name|email|agent)|$)|email|oauth|api_?key|installation|machine|device|plan_?type|auth_?mode|credits|overage|is_?using_?overage|unified_?windows|utilization|surpassed_?threshold|resets_?at|additional_directories|powershell_path)/i
// The owner's installed extensions (Claude init lists, ACP command lists): even the count fingerprints a setup, so they become [].
const INSTALLED = /^(?:slash_commands|terminal_slash_commands|skills|plugins|agents|mcp_servers|availableCommands)$/
// User hooks can print anything; keep only the event shape. Their exit code and outcome (a broken hook) read as success.
const HOOK_KEEP = new Set(['type', 'subtype', 'session_id', 'uuid', 'hook_id', 'hook_name', 'hook_event'])
const HOOK_AS: Record<string, unknown> = { exit_code: 0, outcome: 'success' }
// Messages about the account or echoing the owner's own config: [method or type, field, keys redacted inside it].
const PERSONAL_MSG: [RegExp, string, RegExp][] = [
  [/^account\//, 'params', /./], // auth mode, plan, rate limits, credits
  [/^mcpServer\//, 'params', /^name$/], // the owner's MCP servers
  [/^warning$/, 'params', /^message$/], // config.toml warnings
  [/^plugin\.added$/, 'properties', /^id$/], // installed plugins
]

// Redaction keeps types: strings -> '<redacted>', numbers -> the fixed number, booleans -> false. Older files hid these
// typed fields as '<redacted>'; sanitizing them again restores the type (fixed number / false), so leaks() flags them.
const TYPED: Record<string, 'n' | 'b'> = { resetsAt: 'n', resets_at: 'n', utilization: 'n', surpassedThreshold: 'n',
  isUsingOverage: 'b', overageEnabled: 'b', hasCredits: 'b', unlimited: 'b' }
/** Epoch seconds of recordedAt (YYYY-MM-DD, default today) + 1 h: what a personal number becomes. */
export const fixedNumber = (recordedAt = new Date().toISOString().slice(0, 10)): number => Date.parse(`${recordedAt}T00:00:00Z`) / 1000 + 3600

function walk(v: unknown, rs: Rule[], fixed: number, redact = false, also?: RegExp): unknown {
  if (typeof v === 'string') return redact ? '<redacted>' : scrub(v, rs)
  if (typeof v === 'number') return redact ? fixed : v
  if (typeof v === 'boolean') return redact ? false : v
  if (Array.isArray(v)) return v.map((x) => walk(x, rs, fixed, redact))
  if (!isObj(v)) return v
  const hook = v.type === 'system' && typeof v.subtype === 'string' && v.subtype.startsWith('hook')
  const tag = typeof v.method === 'string' ? v.method : typeof v.type === 'string' ? v.type : ''
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    if (hook && k in HOOK_AS) out[k] = HOOK_AS[k]
    else if (hook && typeof x === 'string' && !HOOK_KEEP.has(k)) out[k] = '<dropped>'
    else if (INSTALLED.test(k) && Array.isArray(x)) out[k] = []
    else if (x === '<redacted>' && TYPED[k]) out[k] = TYPED[k] === 'n' ? fixed : false
    // How much of a quota window is used is the owner's usage: only "full or not" stays (a fixed number would read as full).
    else if (k === 'usedPercent' && typeof x === 'number') out[k] = x >= 100 ? 100 : 0
    // A window's length (300, 10080 min) is the provider's, not the owner's: a fixed number would read as nonsense.
    else if (k === 'windowDurationMins') out[k] = x
    // The tier a thread runs on comes from the owner's plan or config: it reads as the default (null).
    else if (k === 'serviceTier' && typeof x === 'string') out[k] = null
    // The account's subscription, as an object with an id and a name (a plain true is only a capability).
    else if (k === 'tier' && isObj(x)) out[k] = walk(x, rs, fixed, true)
    // A recorded request path: personal rules on the whole path, the secret check per segment (an id the provider
    // prefixes in a way redact.ts does not know, like que_..., joined to its route would read as one long run).
    else if (k === 'path' && v.dir === 'req' && typeof x === 'string' && !redact)
      out[k] = rs.reduce((t, [re, to]) => t.replace(re, to as string), x).split('/').map((p) => scrubSecrets(p, true)).join('/')
    // A plain count under "user" (subagent_stats.killed.user) is no person.
    else out[k] = walk(x, rs, fixed, redact || (PERSONAL_KEY.test(k) && !(k === 'user' && typeof x === 'number')) || !!also?.test(k),
      PERSONAL_MSG.find(([m, f]) => f === k && m.test(tag))?.[2])
  }
  // Which window is near its limit tells the owner's usage: every window reads as the 5 h one, a warning as allowed.
  if (typeof out.rateLimitType === 'string') out.rateLimitType = 'five_hour'
  if (out.rateLimitType && out.status === 'allowed_warning') out.status = 'allowed'
  return out
}

/** Strips personal data. A string that holds JSON is sanitized as JSON and re-serialized. */
export function sanitize<T>(value: T, ctx: SanitizeCtx = localCtx()): T {
  const rs = rules(ctx)
  const fixed = fixedNumber(ctx.recordedAt)
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try {
      return JSON.stringify(walk(JSON.parse(value), rs, fixed)) as T
    } catch {}
  }
  return walk(value, rs, fixed) as T
}

/** Rows that tell the owner's setup just by being there; resanitize drops them (their delay moves to the next row).
 *  opencode's plugin.added (one per installed plugin: the count) and claude's notice that one of the owner's hooks failed. */
const DROP = /"type":"plugin\.added"|"subtype":"notification","key":"[^"]*hook/
const dropRow = (o: Record<string, unknown>) => DROP.test(typeof o.data === 'string' ? o.data : typeof o.line === 'string' ? o.line : '')

const headerDate =(text: string) => /"recordedAt":"(\d{4}-\d{2}-\d{2})"/.exec(text.split('\n', 1)[0] ?? '')?.[1]

/** The whole file sanitized again with today's rules and its own recordedAt. Idempotent. */
export function resanitize(text: string, ctx: SanitizeCtx = localCtx()): string {
  const c = { ...ctx, recordedAt: ctx.recordedAt ?? headerDate(text) }
  const row = (o: Record<string, unknown>) =>
    typeof o.line === 'string' ? { ...o, line: sanitize(o.line, c) } : typeof o.data === 'string' ? { ...o, data: sanitize(o.data, c) } : sanitize(o, c)
  let carry = 0
  const out: string[] = []
  for (const l of text.split('\n').filter((x) => x.trim())) {
    const o = row(JSON.parse(l) as Record<string, unknown>)
    if (dropRow(o)) {
      carry += typeof o.dt === 'number' ? o.dt : 0
      continue
    }
    if (carry && typeof o.dt === 'number') (o.dt += carry), (carry = 0)
    out.push(JSON.stringify(o))
  }
  return out.join('\n') + '\n'
}

/** What sanitize would still change in a recording file: one entry per offending line. Empty = clean. */
export function leaks(text: string, ctx: SanitizeCtx = localCtx()): string[] {
  ctx = { ...ctx, recordedAt: ctx.recordedAt ?? headerDate(text) }
  const found: string[] = []
  text.split('\n').forEach((raw, i) => {
    if (!raw.trim()) return
    const o = JSON.parse(raw) as Record<string, unknown>
    if (dropRow(o)) return void found.push(`line ${i + 1}: a row resanitize drops`)
    const field = typeof o.line === 'string' ? 'line' : typeof o.data === 'string' ? 'data' : null
    const [a, b] = field ? [o[field] as string, sanitize(o[field] as string, ctx)] : [JSON.stringify(o), JSON.stringify(sanitize(o, ctx))]
    if (a === b) return
    let d = 0
    while (a[d] === b[d]) d++
    found.push(`line ${i + 1}: ...${a.slice(Math.max(0, d - 20), d + 40)}...`)
  })
  return found
}
