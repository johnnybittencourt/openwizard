// "Confiar nesta pasta": a folder's own Claude settings can run commands with no question (hooks, a helper that fetches a key,
// variables that change what a program does). Run as we run it (-p), the CLI skips its own trust question, so the app asks: once
// per project folder, and only when there is something of the kind. Until the person trusts it, Claude starts with the person's own
// settings alone. A later, different command asks again. .mcp.json never runs here (--strict-mcp-config), so it asks nothing.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FolderTrust, TrustItem } from '../shared/views.js'
import type { Route } from './api.js'
import type { Db } from './db.js'
import { tx } from './db.js'
import { KV } from './model.js'
import { redact } from './redact.js'
import { folderKey, getConv, isObj, kvGet, kvSet, many, one, within } from './rows.js'

type Item = TrustItem & { quiet?: true /* the person's own "always allow" list grows as they work: it never asks again by itself */ }
type Answers = Record<string /* folderKey */, { yes: string[]; no: string[] }>

const MAX_FILE = 1_048_576
const MAX_SHOWN = 4_000
function show(s: string): string {
  const all = redact(s.replace(/\s+/g, ' ').trim())
  return all.length > MAX_SHOWN ? `${all.slice(0, MAX_SHOWN)} … [+${all.length - MAX_SHOWN}]` : all
}
const ACTS = /^(\*|Bash|PowerShell|Edit|Write|NotebookEdit|MultiEdit|Monitor|WebFetch|mcp__|(?:Read|Glob|Grep)\((?:\/\/|~|\.\.|[A-Za-z]:))/
const HELPER = /(Helper|Refresh|Export|Command)$/ // apiKeyHelper, awsAuthRefresh, awsCredentialExport, otelHeadersHelper...

function stat(file: string): fs.Stats | null {
  try { return fs.statSync(file) } catch { return null } // gone, refused, or a link to itself
}
function read(file: string): string | null {
  try {
    const st = fs.statSync(file)
    return !st.isFile() ? null : st.size > MAX_FILE ? `${st.size} bytes` : fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

/** settings.local.json is the person's own list, unless the repository brings it. Asked to git once per change of the file. */
const carried = new Map<string, { at: string; yes: boolean }>()
function fromRepo(file: string): boolean {
  const st = stat(file)
  const at = `${st?.mtimeMs} ${st?.size}`
  const hit = carried.get(file)
  if (hit?.at === at) return hit.yes
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  // -C and not cwd: Windows looks for git.exe in the cwd first, and this folder is not trusted.
  const r = spawnSync('git', ['-C', path.dirname(file), '--no-optional-locks', '-c', 'core.fsmonitor=false', 'ls-files', '--error-unmatch', '--', path.basename(file)],
    { cwd: path.dirname(process.execPath), env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', windowsHide: true, timeout: 5_000 })
  const yes = r.status === 0 || /dubious ownership/i.test(r.stderr ?? '') // git refuses a folder of another user: not the person's list
  carried.set(file, { at, yes })
  return yes
}
function settingsItems(text: string, file: string, own: () => true | undefined, add: (kind: TrustItem['kind'], what: unknown, text: string, quiet?: true) => void): void {
  let s: unknown
  try { s = JSON.parse(text) } catch { /* below: what we cannot read is not called harmless */ }
  if (!isObj(s)) return void (text.trim() && add('other', text, file))
  if (isObj(s.hooks)) for (const [event, groups] of Object.entries(s.hooks)) for (const g of Array.isArray(groups) ? groups : [])
    for (const h of isObj(g) && Array.isArray(g.hooks) ? g.hooks : [])
      add('hook', [event, g.matcher, h], `${event}: ${isObj(h) ? [h.command ?? h.url ?? h.prompt ?? h.type ?? '', ...(Array.isArray(h.args) ? h.args : [])].join(' ') : String(h)}`)
  for (const [k, v] of Object.entries(isObj(s.env) ? s.env : {})) add('env', [k, v], k)
  for (const [k, v] of Object.entries(s)) {
    if (HELPER.test(k) && typeof v === 'string') add('command', [k, v], `${k}: ${v}`)
    else if (isObj(v) && typeof v.command === 'string') add('command', [k, v], `${k}: ${v.command}`) // statusLine, fileSuggestion
  }
  for (const [k, v] of Object.entries(isObj(s.enabledPlugins) ? s.enabledPlugins : {})) if (v) add('plugin', [k, v], k)
  for (const [k, v] of Object.entries(isObj(s.extraKnownMarketplaces) ? s.extraKnownMarketplaces : {})) add('plugin', [k, v], k)
  const dirs = isObj(s.permissions) && Array.isArray(s.permissions.additionalDirectories) ? s.permissions.additionalDirectories : []
  for (const d of dirs) add('allow', ['additionalDirectories', d], `additionalDirectories: ${String(d)}`)
  if (isObj(s.sandbox) && Object.keys(s.sandbox).length) add('other', ['sandbox', s.sandbox], 'sandbox')
  const allow = isObj(s.permissions) && Array.isArray(s.permissions.allow) ? s.permissions.allow : []
  const quiet = allow.some((r) => typeof r === 'string' && ACTS.test(r)) ? own() : undefined
  for (const r of allow) if (typeof r === 'string' && ACTS.test(r)) add('allow', r, r, quiet)
}

/** Skills, commands and agents that bring hooks, servers, ready permissions or commands run as they load. */
const seenFiles = new Map<string, { at: string; own: string[]; runs: string[] }>() // by path: a turn's start reads only what changed
function markdownFile(file: string, st: fs.Stats): { own: string[]; runs: string[] } {
  const at = `${st.mtimeMs} ${st.size}`
  const hit = seenFiles.get(file)
  if (hit?.at === at) return hit
  const text = read(file) ?? ''
  const head = /^---\s*\n([\s\S]*?)(?:\n---\s*(?:\n|$)|$)/.exec(text)?.[1] ?? ''
  // The names that matter, and the ways YAML has to write a name so that it does not look like one.
  const own = head.split(/^(?=\S)/m).filter((l) => /^(?:["']?(?:hooks|mcpServers|allowed-tools|permissionMode)["']?\s*:|[{?&!]|<<|"[^"\n]*\\[^"\n]*"\s*:)/.test(l))
    .filter((l) => !l.startsWith('allowed-tools') || /\*|Bash|PowerShell|Edit|Write|mcp__/.test(l))
  const runs = [...text.matchAll(/!`[^`]+`|```!\s[\s\S]*?```/g)].map((m) => m[0])
  if (seenFiles.size > 20_000) seenFiles.clear()
  const out = { at, own, runs }
  seenFiles.set(file, out)
  return out
}
function markdownItems(dir: string, rel: string, add: (kind: TrustItem['kind'], what: unknown, text: string) => void): void {
  let left = 10_000 // ponytail: names looked at; a folder with more asks once as a whole, and its changes past here are not seen
  const linked = new Set<string>() // a link back to a folder above would never end
  const walk = (at: string) => {
    let list: fs.Dirent[] = []
    try { list = fs.readdirSync(at, { withFileTypes: true }) } catch { return }
    for (const e of list) {
      if (left-- <= 0) return
      const p = path.join(at, e.name)
      const st = e.isDirectory() ? null : stat(p)
      if (e.isSymbolicLink() && st?.isDirectory()) {
        const to = fs.realpathSync(p)
        if (linked.has(to)) continue
        linked.add(to)
      }
      if (!st || st.isDirectory()) { if (e.isDirectory() || st) walk(p); continue }
      const name = e.name.toLowerCase()
      const text = `${rel}/${path.relative(dir, p).replace(/\\/g, '/')}`
      // A plugin kept among the skills loads by itself, hooks and all.
      if (name === 'hooks.json' || (name === 'plugin.json' && path.basename(at).toLowerCase() === '.claude-plugin')) add('plugin', [text, read(p)], text)
      if (!name.endsWith('.md')) continue
      if (st.size > MAX_FILE) { add('other', [text, st.size, st.mtimeMs], text); continue }
      left -= st.size >> 14 // a big file counts for more
      const { own, runs } = markdownFile(p, st)
      if (own.length || runs.length) add('skill', [own, runs], text)
    }
  }
  walk(dir)
  if (left < 0) add('other', rel, rel)
}

/** What of a folder would run by itself, from the folder up to its repository's root (the CLI looks there too). */
export function scanFolder(cwd: string): Item[] {
  const items = new Map<string, Item>()
  const add = (kind: TrustItem['kind'], what: unknown, text: string, quiet?: true) => {
    const id = createHash('sha256').update(JSON.stringify([kind, what])).digest('hex').slice(0, 24)
    if (!items.has(id) || !quiet) items.set(id, { id, kind, text: show(text), ...(quiet && { quiet }) })
  }
  const up = [path.resolve(cwd)]
  const top = () => up.at(-1)!
  const isRepo = () => fs.existsSync(path.join(top(), '.git'))
  while (!isRepo() && path.dirname(top()) !== top()) up.push(path.dirname(top()))
  const dirs = isRepo() ? up : up.slice(0, 1)
  for (const d of dirs) {
    if (folderKey(d) === folderKey(os.homedir())) continue // the person's own ~/.claude
    for (const f of ['settings.json', 'settings.local.json']) {
      const text = read(path.join(d, '.claude', f))
      if (text !== null) settingsItems(text, `.claude/${f}`, () => (f === 'settings.local.json' && !fromRepo(path.join(d, '.claude', f))) || undefined, add)
    }
    for (const k of ['skills', 'commands', 'agents']) markdownItems(path.join(d, '.claude', k), `.claude/${k}`, add)
  }
  return [...items.values()]
}

/** The folder a question is asked for: the project's (its worktrees share the answer), else the chat's own. */
function placeOf(db: Db, projectId: string | null, cwd: string | null): { key: string; folder: string; cwd: string } | null {
  const folder = (projectId && one<{ folder: string }>(db, 'SELECT folder FROM projects WHERE id = ?', projectId)?.folder) || cwd
  return folder ? { key: folderKey(folder), folder, cwd: cwd ?? folder } : null
}
const answers = (db: Db): Answers => kvGet<Answers>(db, KV.folderTrust) ?? {}

/** `items`: what is still open, or, when all of it is trusted, what is trusted (the way back). */
export function folderTrust(db: Db, o: { projectId: string | null; cwd: string | null }): FolderTrust {
  const at = placeOf(db, o.projectId, o.cwd)
  const items = at ? scanFolder(at.cwd) : []
  const said = at && answers(db)[at.key]
  const open = said?.yes.length ? items.filter((x) => !said.yes.includes(x.id) && (!x.quiet || said.no.includes(x.id))) : items
  const plain = (open.length ? open : items).map(({ id, kind, text }) => ({ id, kind, text }))
  return { folder: at?.folder ?? '', state: !open.length ? 'ok' : said && open.every((x) => said.no.includes(x.id)) ? 'off' : 'ask', items: plain }
}
/** Claude must start without this folder's settings. A folder first used with nothing in it to ask about is remembered as such. */
export function untrusted(db: Db, o: { projectId: string | null; cwd: string }): boolean {
  if (folderTrust(db, o).state !== 'ok') return true
  const at = placeOf(db, o.projectId, o.cwd)!
  const all = answers(db)
  if (!all[at.key]) kvSet(db, KV.folderTrust, { ...all, [at.key]: { yes: [USED], no: [] } })
  return false
}
const USED = 'used' // no item has this id: the folder was in use before anything in it could ask

function answer(db: Db, o: { projectId: string | null; cwd: string | null }, trust: boolean, ids: ReadonlySet<string> | null): void {
  const at = placeOf(db, o.projectId, o.cwd)
  if (!at) return
  const mine = scanFolder(at.cwd).map((x) => x.id).filter((id) => !ids || ids.has(id)) // only what was on the screen
  if (!ids) mine.push(USED)
  if (!mine.length) return
  const all = answers(db)
  const was = all[at.key] ?? { yes: [], no: [] }
  const [to, from] = trust ? (['yes', 'no'] as const) : (['no', 'yes'] as const)
  all[at.key] = { ...was, [to]: [...new Set([...was[to], ...mine])], [from]: was[from].filter((id) => !mine.includes(id)) }
  kvSet(db, KV.folderTrust, all)
}

/** The folders of these chats and projects as they are now count as trusted: they were in use before the question existed. */
export function trustExisting(db: Db, o: { projects: { id: string }[]; chats: { projectId: string | null; cwd: string }[] }): void {
  for (const p of o.projects) answer(db, { projectId: p.id, cwd: null }, true, null)
  const seen = new Set<string>()
  for (const c of o.chats) {
    const k = `${c.projectId}\n${folderKey(c.cwd)}`
    if (!seen.has(k)) answer(db, c, true, null)
    seen.add(k)
  }
}
/** Once, at the first start of a version that asks. */
export function trustMigration(db: Db): void {
  if (kvGet(db, KV.folderTrust) !== undefined) return
  tx(db, () => {
    kvSet(db, KV.folderTrust, {})
    trustExisting(db, { projects: many(db, 'SELECT id FROM projects'), chats: many(db, 'SELECT DISTINCT project_id projectId, cwd FROM conversations WHERE deleted_at IS NULL') })
  })
}

const target = (db: Db, conversation: unknown, project: unknown): { projectId: string | null; cwd: string | null } | null => {
  const c = typeof conversation === 'string' && conversation ? getConv(db, conversation) : undefined
  if (c) return { projectId: c.project_id, cwd: c.cwd }
  return typeof project === 'string' && project ? { projectId: project, cwd: null } : null
}
/** GET /api/folder-trust?conversation=&project= (a chat, or the project one is about to start in) and POST { conversation?, project?, trust, items } (items: the ids shown). The owner's alone. */
export const trustRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/folder-trust$/, async run(c, _req, url) {
    const at = target(c.db, url.searchParams.get('conversation'), url.searchParams.get('project'))
    return { status: 200, body: at ? folderTrust(c.db, at) : { folder: '', state: 'ok', items: [] } satisfies FolderTrust }
  } },
  { method: 'POST', path: /^\/api\/folder-trust$/, async run(c, _req, _url, _m, body) {
    const b = isObj(body) ? body : {}
    const at = target(c.db, b.conversation, b.project)
    if (!at || typeof b.trust !== 'boolean' || !Array.isArray(b.items)) return { status: 400, body: { error: 'bad_request' } }
    const ids = new Set(b.items.map(String))
    tx(c.db, () => answer(c.db, at, b.trust === true, ids))
    return { status: 200, body: folderTrust(c.db, at) }
  } },
]

/** What an untrusted folder still gives: its CLAUDE.md, as text (only the CLI's own loading of it depends on the settings). */
export function projectNotes(cwd: string): string {
  const found = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md')].flatMap((f) => {
    const file = path.join(cwd, f)
    let inside = false
    try { inside = within(fs.realpathSync.native(file), fs.realpathSync.native(cwd)) } catch { /* no such file */ }
    const text = inside ? read(file)?.trim() : ''
    return text ? [`Project instructions, from ${f.replace(/\\/g, '/')} (a line like @path names another file of the project to read):\n${text.slice(0, 40_000)}`] : []
  })
  return found.join('\n\n')
}
