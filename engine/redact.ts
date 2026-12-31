// Secret redaction for everything a provider sends us (engine ingestion, failures, logs) and for recordings.
// One module for all of it: redact() for data, forLog() for log lines, hidePaths() for what another person reads.
import os from 'node:os'
import path from 'node:path'

type Rule = [RegExp, string | ((m: string) => string)]

// Ids that look random but are not secrets: provider-prefixed ids, UUIDs, git SHA-1.
const ID_PREFIX = /^(?:ses|msg|prt|evt|req|toolu|srvtoolu|call|resp|rs|fc|item|run|per|prj)_/
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IDENT = /^[a-z][a-z0-9]{0,11}(?:[_-][a-z0-9]{1,12}){2,}$/ // snake/kebab names like sdk_mcp_tools_list_v1
const TOKENS: Rule[] = [
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/g, '$1 <redacted>'],
  [/\bsk-[\w-]{16,}/g, '<redacted>'],
  [/\b[rs]k_(?:live|test)_\w{16,}/g, '<redacted>'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g, '<redacted>'],
  [/\bglpat-[\w-]{20,}/g, '<redacted>'],
  [/\bxox[abprse]-[\w-]{10,}/g, '<redacted>'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '<redacted>'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '<redacted>'],
  [/\bAIza[\w-]{35}\b/g, '<redacted>'],
  [/\beyJ[\w-]{8,2048}\.[\w-]{8,}\.[\w-]{8,}/g, '<redacted>'],
  [/\bya29\.[\w-]{20,}/g, '<redacted>'],
  [/\bGOCSPX-[\w-]{20,}/g, '<redacted>'],
  [/\b1\/\/0[\w-]{30,}/g, '<redacted>'],
  [/\bhooks\.slack\.com\/(services|workflows|triggers)\/[\w/-]+/g, 'hooks.slack.com/$1/<redacted>'],
  // These two start at fixed text, never at a repeated prefix: that would take quadratic time on long text.
  [/(\.webhook\.office\.com|\.logic\.azure\.com)(?::\d+)?\/[^\s"'<>\\]+/g, '$1/<redacted>'],
  // The password of user:password@host; a variable's name (${PASS}) stays.
  [/(:\/\/[^\s/:@"'<>\\]*:)(?!\$)[^\s/"'<>\\]+@/g, '$1<redacted>@'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '<redacted>'],
]
// ponytail: long mixed runs = secrets (base64/hex >= 32); prefixed ids, UUIDs, 40-hex SHAs and
// URL paths made of such pieces stay. A base64 secret starting with "/" in short pieces would slip through.
const LONG_RUN: Rule = [/(?<![\w+/=-])[A-Za-z0-9+/_=-]{32,}(?![\w+/=-])/g, (m) => (harmless(m) || (m.startsWith('/') && m.split('/').every((p) => p.length < 24 || harmless(p))) ? m : '<redacted>')]
function harmless(m: string) {
  return ID_PREFIX.test(m) || UUID.test(m) || IDENT.test(m) || /^[0-9a-f]{40}$/i.test(m) || !/\d/.test(m) || !/[A-Za-z]/.test(m)
}
/** An e-mail address. Not hidden in live chat (an agent writing to someone is the person's own work), only in logs. */
export const EMAIL = /(?<![\w.%+-])[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g

/** Known token formats. `longRuns` also hides any long random-looking run: recordings use it; live engine data
 *  does not, so an agent's answer with a sha256 or base64 blob is kept. */
export function scrubSecrets(s: string, longRuns = false): string {
  for (const [re, to] of longRuns ? [...TOKENS, LONG_RUN] : TOKENS) s = s.replace(re, to as string)
  return s
}

/** Exact secret values this engine holds (opencode password and its Basic base64, API keys read from env, the API token,
 *  connector and CLI tokens). The runtime passes this set as OpenOpts.secrets; adapters add theirs. */
export const knownSecrets = new Set<string>()

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Deep copy of v with f applied to every string. Non-strings keep their type. */
function mapStrings<T>(v: T, f: (s: string) => string): T {
  const walk = (x: unknown): unknown =>
    typeof x === 'string' ? f(x)
    : Array.isArray(x) ? x.map(walk)
    : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]))
    : x
  return walk(v) as T
}

/** Deep copy of v with every string scrubbed: known exact values first, then token formats. Non-strings keep their type. */
export function redact<T>(v: T, known: ReadonlySet<string> = knownSecrets): T {
  // ponytail: one regex per call; values under 6 chars are skipped (too short to be a secret, would shred text).
  const list = [...known].filter((k) => k.length >= 6).sort((a, b) => b.length - a.length).map(esc)
  const re = list.length ? new RegExp(list.join('|'), 'g') : null
  return mapStrings(v, (x) => scrubSecrets(re ? x.replace(re, '<redacted>') : x))
}

/** redact() for a provider's event. The address in a connector's "open this link" card stays as it came, a one-time code in it
 *  included: hidden, it would open nothing. One that carries a secret of ours is hidden like the rest. */
export function redactEvent<T extends object>(e: T, known: ReadonlySet<string> = knownSecrets): T {
  const out = redact(e, known)
  const link = (x: object) => { const d = (x as { t?: string; detail?: { tool?: string; input?: { url?: unknown } } | null }).detail; return d?.tool === 'connector_link' ? d.input : undefined }
  const from = link(e), to = link(out)
  if (from && to && typeof from.url === 'string' && ![...known].some((k) => k.length >= 6 && (from.url as string).includes(k))) to.url = from.url
  return out
}

/** Deep copy of v with each folder replaced by its label (longest first), and the home folder by "~": what another person
 *  reads (a share guest, a log) never carries a path of this machine nor the user name inside one. A folder matches as
 *  written, with "/" or with JSON-escaped "\\" separators; never as the start of a longer name ("/home/ana" ≠ "/home/anabel"). */
export function hidePaths<T>(v: T, folders: Readonly<Record<string, string>> = {}, home = os.homedir()): T {
  const pairs = new Map<string, string>()
  const add = (p: string, label: string) => {
    const clean = p.replace(/[\\/]+$/, '')
    if (clean.length < 2 || path.parse(p).root === p) return // never '' or a drive root: that would match everything
    for (const form of [clean, clean.replace(/\\/g, '/'), clean.replace(/\\/g, '\\\\')]) if (!pairs.has(form)) pairs.set(form, label)
  }
  for (const [p, label] of Object.entries(folders)) add(p, label)
  if (home) add(home, '~')
  if (!pairs.size) return v
  const forms = [...pairs.keys()].sort((a, b) => b.length - a.length)
  const re = new RegExp(`(?:${forms.map(esc).join('|')})(?![\\p{L}\\p{N}_.-])`, process.platform === 'win32' ? 'giu' : 'gu')
  const lookup = new Map([...pairs].map(([k, l]) => [process.platform === 'win32' ? k.toLowerCase() : k, l]))
  return mapStrings(v, (s) => s.replace(re, (m) => lookup.get(process.platform === 'win32' ? m.toLowerCase() : m) ?? m))
}

/** A log line from anything (an Error's stack, a message): secrets, e-mail addresses and the home folder hidden.
 *  Every console.error/warn of the engine goes through this. */
export function forLog(e: unknown): string {
  const s = e instanceof Error ? (e.stack ?? e.message) : typeof e === 'string' ? e : String(e)
  return hidePaths(redact(s)).replace(EMAIL, '<email>')
}
