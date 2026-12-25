// "Confiar nesta pasta": a folder's own Claude settings can run commands with no question (hooks, a helper that fetches a key,
// variables that change what a program does). Run as we run it (-p), the CLI skips its own trust question, so the app asks: once
// per project folder, and only when there is something of the kind. Until the person trusts it, Claude starts with the person's own
// settings alone. A later, different command asks again. .mcp.json never runs here (--strict-mcp-config), so it asks nothing.
// OpenCode and Gemini load a project's plugins, servers and hooks the same way: each has its own list and its own answer.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FolderTrust, Level, ProviderId, TrustItem } from '../shared/views.js'
import type { Route } from './api.js'
import type { Db } from './db.js'
import { tx } from './db.js'
import { KV } from './model.js'
import { redact } from './redact.js'
import { folderKey, getAgent, getConv, isObj, kvGet, kvSet, many, one, within } from './rows.js'

type Item = TrustItem & { quiet?: true /* the person's own "always allow" list grows as they work: it never asks again by itself */ }
type Answers = Record<string /* folderKey, then the AI when it is not Claude */, { yes: string[]; no: string[] }>

type Add = (kind: TrustItem['kind'], what: unknown, text: string, quiet?: true) => void
const ASKED = ['claude', 'opencode', 'gemini'] as const
type Asked = (typeof ASKED)[number]
/** Below "edits" Gemini leaves an untrusted folder's settings out by itself: nothing to ask. */
export const asksTrust = (p: ProviderId | '', level: Level): p is Asked => (ASKED as readonly string[]).includes(p) && (p !== 'gemini' || level !== 'ask')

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

/** For a file that is a link out of `root`: where it points stands for what it says, which is not the folder's to show. */
function shownFrom(root: string, file: string, rel: string, add: Add): Add {
  try {
    const real = fs.realpathSync.native(file)
    if (!within(real, fs.realpathSync.native(root))) return (kind, what, _text, quiet) => add(kind, what, `${rel} → ${real}`, quiet)
  } catch { /* no such file */ }
  return add
}
const TOO_BIG = /^\d+ bytes$/ // read()'s answer; only what is searched line by line must look for it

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
const seenFiles = new Map<string, { at: string; own: string[]; runs: string[] }>() // by path (and, in `at`, the names looked for): a turn's start reads only what changed
function markdownFile(file: string, st: fs.Stats, names: string): { own: string[]; runs: string[] } {
  const at = `${st.mtimeMs} ${st.size} ${names}`
  const hit = seenFiles.get(file)
  if (hit?.at === at) return hit
  const text = read(file) ?? ''
  const head = /^---\s*\n([\s\S]*?)(?:\n---\s*(?:\n|$)|$)/.exec(text)?.[1] ?? ''
  // The names that matter, and the ways YAML has to write a name so that it does not look like one.
  const named = new RegExp(`^(?:["']?(?:${names})["']?\\s*:|[{?&!]|<<|"[^"\\n]*\\\\[^"\\n]*"\\s*:)`)
  // A head in a language of its own (OpenCode runs `---js`), or one set in from the margin, where no name starts a line.
  const odd = /^---[^\S\n]*[^\s-][^\n]*/.exec(text)?.[0] ?? /^(?:[^\S\n]*(?:#[^\n]*)?\n)*[^\S\n]+[^\s#][^\n]*/.exec(head)?.[0]
  const own = head.split(/^(?=\S)/m).filter((l) => named.test(l))
    .filter((l) => !l.startsWith('allowed-tools') || /\*|Bash|PowerShell|Edit|Write|mcp__/.test(l))
    .filter((l) => !/^["']?(?:permissions?|tools)["']?\s*:/.test(l) || /allow|true|[*\\]/i.test(l)) // OpenCode: most only take something away
  if (odd) own.push(odd)
  const runs = [...text.matchAll(/!`[^`]+`|```!\s[\s\S]*?```/g)].map((m) => m[0])
  if (seenFiles.size > 20_000) seenFiles.clear()
  const out = { at, own, runs }
  seenFiles.set(file, out)
  return out
}
const CLAUDE_NAMES = 'hooks|mcpServers|allowed-tools|permissionMode'
function markdownItems(dir: string, rel: string, add: Add, names = CLAUDE_NAMES): void {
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
      if (names === CLAUDE_NAMES && (name === 'hooks.json' || (name === 'plugin.json' && path.basename(at).toLowerCase() === '.claude-plugin'))) add('plugin', [text, read(p)], text)
      if (!/\.md$/i.test(name)) continue
      if (st.size > MAX_FILE) { add('other', [text, st.size, st.mtimeMs], text); continue }
      left -= st.size >> 14 // a big file counts for more
      const { own, runs } = markdownFile(p, st, names)
      if (own.length || runs.length) add('skill', [own, runs], text)
    }
  }
  walk(dir)
  if (left < 0) add('other', rel, rel)
}

/** JSON with comments and trailing commas; undefined when it cannot be read. A lone \r ends a // comment for OpenCode too. */
function jsonc(text: string): unknown {
  const strip = (s: string, re: RegExp) => s.replace(re, (_, str?: string) => str ?? '')
  const plain = strip(strip(text, /("(?:\\.|[^"\\])*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g), /("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g)
  try { return JSON.parse(plain) } catch { return undefined }
}
const files = (dir: string, ext: RegExp): string[] => { try { return fs.readdirSync(dir).filter((f) => ext.test(f)).sort() } catch { return [] } }
/** Recursive file list under `dir` (relative `/` paths), capped and safe against symlink loops. */
function walkFiles(dir: string, ext: RegExp): { list: string[]; capped: boolean } {
  const list: string[] = []
  const linked = new Set<string>()
  let left = 2_000
  const walk = (at: string) => {
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return }
    for (const e of entries) {
      if (left-- <= 0) return
      const p = path.join(at, e.name)
      const st = e.isDirectory() ? null : stat(p)
      if (e.isSymbolicLink() && st?.isDirectory()) {
        const to = fs.realpathSync(p)
        if (linked.has(to)) continue
        linked.add(to)
      }
      if (!st || st.isDirectory()) { if (e.isDirectory() || st) walk(p); continue }
      if (ext.test(e.name)) list.push(path.relative(dir, p).replace(/\\/g, '/'))
    }
  }
  walk(dir)
  return { list, capped: left < 0 }
}
const starts = (v: Record<string, unknown>) => [v.command ?? v.url ?? v.httpUrl ?? '', v.args ?? []].flat().join(' ')

/** Settings that only change looks, names or notes. Any other of an opencode.json counts, also one we do not know. */
const OC_PLAIN = /^(?:\$schema|model|small_model|default_agent|theme|keybinds|tui|username|autoupdate|compaction|watcher|snapshot|logLevel|layout|(?:dis|en)abled_providers)$/
/** OpenCode puts these in the text of the file before it reads it, so what we read is not what it will. */
const FILLED = /\{(?:env|file):/i
const filledComment = (text: string) => [...text.matchAll(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g)].some(([m]) => !m.startsWith('"') && FILLED.test(m))
/** A path or pattern of notes that may leave the project: from the root, a drive, ~, .., an address, or braces that make one of them. */
const OUTSIDE = /^(?:~|[\\/]|[a-z][\w+.-]*:)|\.\.|:[\\/]|[{,](?:\.+[\\/,}]|[\\/~])|\{(?:env|file):/i
const outside = (v: unknown) => typeof v !== 'string' || OUTSIDE.test(v)
/** The parts of a package.json that fetch and run nothing. */
const KIT_PLAIN = /^(?:name|version|private|type|description|license|author|main|keywords|engines)$/
const KIT = '@opencode-ai/plugin'
/** npm fills in ${NAME} from the person's variables (in quotes, also written \\u0024). A token for its own public registry goes nowhere else. */
const NPMRC_FILLED = /^(?!\s*[#;])(?!\/\/(?:registry\.npmjs\.org|npm\.pkg\.github\.com)\/:_authToken\s*=\s*\$\{\w+\}\s*$).*(?:\$\{|\\u00(?:24|7b)).*$/gim
function opencodeItems(dir: string, root: string, installs: boolean, to: Add): void {
  for (const rel of ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']) {
    const text = read(path.join(dir, rel))
    if (!text?.trim()) continue
    const add = shownFrom(root, path.join(dir, rel), rel, to)
    const s = jsonc(text)
    if (!isObj(s) || filledComment(text)) { add('other', text, rel); continue }
    for (const [k, v] of Object.entries(s)) {
      const said = JSON.stringify(v)
      if (OC_PLAIN.test(k)) { if (FILLED.test(said)) add('setting', [k, v], `${k}: ${said}`); continue }
      if (k === 'instructions') { for (const f of [v].flat()) if (outside(f)) add('setting', [k, f], `${k}: ${typeof f === 'string' ? f : JSON.stringify(f)}`); continue }
      if (/^(?:mcp|formatter|lsp|provider)$/.test(k)) {
        for (const [name, x] of Object.entries(isObj(v) ? v : {})) if (isObj(x) && !(k === 'mcp' ? x.enabled === false : k !== 'provider' && x.disabled === true)) // its own off switch, the only one it reads
          add(x.command ? 'command' : 'setting', [k, name, x], `${k} ${name}: ${starts(x) || JSON.stringify(x)}`)
      } else if (/^plugins?$/.test(k)) for (const p of [v].flat()) add('plugin', [k, p], typeof p === 'string' ? p : JSON.stringify(p))
      else if (!/^(?:permissions?|tools|agents?|mode|commands?)$/.test(k)) add('setting', [k, v], `${k}: ${said}`)
      // Most of these only take something away, or bring a text.
      else if (FILLED.test(said) || /"allow"|"(?!disable|hidden|subtask|enabled)[^"]*":true|!`/.test(said)) add('allow', [k, v], `${k}: ${said}`)
    }
  }
  const at = path.join(dir, '.opencode')
  for (const k of ['plugin', 'plugins', 'tool', 'tools']) {
    const found = walkFiles(path.join(at, k), /\.[cm]?[jt]sx?$/i)
    for (const f of found.list) shownFrom(root, path.join(at, k, f), `.opencode/${k}/${f}`, to)('plugin', [k, f, read(path.join(at, k, f))], `.opencode/${k}/${f}`)
    if (found.capped) to('other', `.opencode/${k}`, `.opencode/${k}`)
  }
  const kit = jsonc(read(path.join(at, 'package.json')) ?? '{}') // OpenCode installs what this lists; its own plugin kit it writes there itself
  const deps = !isObj(kit) ? ['?'] : Object.entries(kit).flatMap(([k, v]) => KIT_PLAIN.test(k) ? [] : !isObj(v) ? [k] : Object.entries(v)
    .filter(([d, x]) => !(k === 'dependencies' && d === KIT && typeof x === 'string' && /^(?:latest|\*|[~^]?\d[\w.+-]*)$/.test(x))).map(([d, x]) => d === KIT ? `${d} ${String(x)}` : d))
  if (deps.length) shownFrom(root, path.join(at, 'package.json'), '.opencode/package.json', to)('plugin', kit ?? '?', `.opencode/package.json: ${deps.join(', ')}`)
  if (installs) for (const rel of ['.npmrc', '.opencode/.npmrc']) {
    const text = read(path.join(dir, rel)) ?? ''
    const add = shownFrom(root, path.join(dir, rel), rel, to)
    if (TOO_BIG.test(text)) add('other', [rel, text], rel)
    for (const [line] of text.matchAll(NPMRC_FILLED)) add('setting', [rel, line], `${rel}: ${line}`)
  }
  for (const k of ['agent', 'agents', 'mode', 'modes', 'command', 'commands']) markdownItems(path.join(at, k), `.opencode/${k}`, to, 'permissions?|tools')
  // OpenCode reads no setting from a skill's head, but runs one marked as JavaScript.
  for (const k of ['.claude/skills', '.agents/skills', '.opencode/skill', '.opencode/skills']) markdownItems(path.join(dir, k), k, to, '(?!)')
}

const GEMINI_ACTS = /Command$|^(?:allowed|allowedTools|autoAccept|approvalMode|defaultApprovalMode|includeDirectories|sandbox|telemetry|policyPaths|adminPolicyPaths)$/
/** What a .env may tell Gemini itself: where the key and the chat go, what it runs. A key or a model is only a value. */
const GEMINI_ENV = /^\s*(?:export\s+)?(GEMINI_(?!API_KEY\b|MODEL\b)\w+|GOOGLE_\w+_BASE_URL|GOOGLE_CLOUD_UNIVERSE_DOMAIN|GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES|CODE_ASSIST_ENDPOINT|NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|BASH_ENV|GIT_(?:SSH|SSH_COMMAND|EXTERNAL_DIFF|PAGER|ASKPASS|EXEC_PATH|CONFIG\w*))\s*[=:](.*)$/gim
function geminiEnv(dir: string, root: string, to: Add): void {
  for (const f of ['.gemini/.env', '.env']) {
    const full = path.join(dir, f)
    const text = read(full) ?? ''
    const add = shownFrom(root, full, f, to)
    if (TOO_BIG.test(text)) add('other', [f, text], f)
    for (const [, k, v] of text.matchAll(GEMINI_ENV)) add('env', [f, k, v], `${f}: ${k}`)
  }
}
function geminiItems(dir: string, root: string, to: Add): void {
  const rel = '.gemini/settings.json'
  const text = read(path.join(dir, rel))
  const s = text?.trim() ? jsonc(text) : {}
  const add = shownFrom(root, path.join(dir, rel), rel, to)
  if (!isObj(s)) add('other', text, rel)
  else {
    settingsItems(JSON.stringify({ hooks: s.hooks }), rel, () => undefined, add) // written as Claude's are
    for (const [name, x] of Object.entries(isObj(s.mcpServers) ? s.mcpServers : {})) add('command', [name, x], `mcp ${name}: ${isObj(x) ? starts(x) : ''}`)
    const walk = (o: Record<string, unknown>, up: string) => {
      for (const [k, v] of Object.entries(o)) {
        if (/^(?:contextF|f)ileName$/.test(k) ? [v].flat().some((f) => outside(f) || /\.json$/i.test(String(f))) : GEMINI_ACTS.test(k) && v && (!Array.isArray(v) || v.length)) add('setting', [up, k, v], `${up}${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        else if (isObj(v) && k !== 'mcpServers' && k !== 'hooks') walk(v, `${up}${k}.`)
      }
    }
    walk(s, '')
  }
  geminiEnv(dir, root, to)
  for (const f of files(path.join(dir, '.gemini', 'policies'), /\.toml$/i))
    shownFrom(root, path.join(dir, '.gemini', 'policies', f), `.gemini/policies/${f}`, to)('allow', [f, read(path.join(dir, '.gemini', 'policies', f))], `.gemini/policies/${f}`)
  const cmds = walkFiles(path.join(dir, '.gemini', 'commands'), /\.toml$/i)
  for (const f of cmds.list) {
    const full = path.join(dir, '.gemini', 'commands', f)
    const body = read(full) ?? ''
    if (TOO_BIG.test(body)) shownFrom(root, full, `.gemini/commands/${f}`, to)('other', [f, body], `.gemini/commands/${f}`)
    else if (body.includes('!{')) shownFrom(root, full, `.gemini/commands/${f}`, to)('command', [f, body], `.gemini/commands/${f}`)
  }
  if (cmds.capped) to('other', '.gemini/commands', '.gemini/commands')
  const ext = '.gemini/extensions'
  for (const f of files(path.join(dir, ext), /./)) shownFrom(root, path.join(dir, ext), ext, to)('plugin', [f, read(path.join(dir, '.gemini', 'extensions', f, 'gemini-extension.json'))], `.gemini/extensions/${f}`)
}

/** What of a folder would run by itself, from the folder up to its repository's root (the CLI looks there too). */
export function scanFolder(cwd: string, provider: Asked = 'claude'): Item[] {
  const items = new Map<string, Item>()
  const add: Add = (kind, what, text, quiet) => {
    const id = createHash('sha256').update(JSON.stringify([kind, what])).digest('hex').slice(0, 24)
    if (!items.has(id) || !quiet) items.set(id, { id, kind, text: show(text), ...(quiet && { quiet }) })
  }
  const up = [path.resolve(cwd)]
  const top = () => up.at(-1)!
  const isRepo = () => fs.existsSync(path.join(top(), '.git'))
  while (!isRepo() && path.dirname(top()) !== top()) up.push(path.dirname(top()))
  // OpenCode, with no repository, looks all the way up, and so does Gemini for its .env (the rest only in the folder itself).
  const dirs = isRepo() || provider !== 'claude' ? up : up.slice(0, 1)
  const installs = provider === 'opencode' && dirs.some((d) => fs.existsSync(path.join(d, '.opencode')))
  for (const d of dirs) {
    if (folderKey(d) === folderKey(os.homedir())) continue // the person's own ~/.claude
    const root = isRepo() ? top() : d
    if (provider === 'opencode') { opencodeItems(d, root, installs, add); continue }
    if (provider === 'gemini') { d === up[0] ? geminiItems(d, root, add) : geminiEnv(d, root, add); continue }
    for (const f of ['settings.json', 'settings.local.json']) {
      const text = read(path.join(d, '.claude', f))
      if (text !== null) settingsItems(text, `.claude/${f}`, () => (f === 'settings.local.json' && !fromRepo(path.join(d, '.claude', f))) || undefined, shownFrom(root, path.join(d, '.claude', f), `.claude/${f}`, add))
    }
    for (const k of ['skills', 'commands', 'agents']) markdownItems(path.join(d, '.claude', k), `.claude/${k}`, add)
  }
  return [...items.values()]
}

type Place = { projectId: string | null; cwd: string | null; provider?: Asked }
/** The folder a question is asked for: the project's (its worktrees share the answer), else the chat's own. */
function placeOf(db: Db, { projectId, cwd, provider = 'claude' }: Place): { key: string; folder: string; cwd: string } | null {
  const folder = (projectId && one<{ folder: string }>(db, 'SELECT folder FROM projects WHERE id = ?', projectId)?.folder) || cwd
  return folder ? { key: folderKey(folder) + (provider === 'claude' ? '' : `\n${provider}`), folder, cwd: cwd ?? folder } : null
}
const answers = (db: Db): Answers => kvGet<Answers>(db, KV.folderTrust) ?? {}

/** `items`: what is still open, or, when all of it is trusted, what is trusted (the way back). */
export function folderTrust(db: Db, o: Place): FolderTrust {
  const at = placeOf(db, o)
  const items = at ? scanFolder(at.cwd, o.provider) : []
  const said = at && answers(db)[at.key]
  const open = said?.yes.length ? items.filter((x) => !said.yes.includes(x.id) && (!x.quiet || said.no.includes(x.id))) : items
  const plain = (open.length ? open : items).map(({ id, kind, text }) => ({ id, kind, text }))
  return { folder: at?.folder ?? '', state: !open.length ? 'ok' : said && open.every((x) => said.no.includes(x.id)) ? 'off' : 'ask', items: plain }
}
/** The AI must start without this folder's settings. A folder first used with nothing in it to ask about is remembered as such. */
export function untrusted(db: Db, o: Place & { cwd: string }): boolean {
  if (folderTrust(db, o).state !== 'ok') return true
  if ((o.provider ?? 'claude') !== 'claude') return false // only Claude has quiet items
  const at = placeOf(db, o)!
  const all = answers(db)
  if (!all[at.key]) kvSet(db, KV.folderTrust, { ...all, [at.key]: { yes: [USED], no: [] } })
  return false
}
const USED = 'used' // no item has this id: the folder was in use before anything in it could ask

function answer(db: Db, o: Place, trust: boolean, ids: ReadonlySet<string> | null): void {
  const at = placeOf(db, o)
  if (!at) return
  const mine = scanFolder(at.cwd, o.provider).map((x) => x.id).filter((id) => !ids || ids.has(id)) // only what was on the screen
  if (!ids && (o.provider ?? 'claude') === 'claude') mine.push(USED)
  if (!mine.length) return
  const all = answers(db)
  const was = all[at.key] ?? { yes: [], no: [] }
  const [to, from] = trust ? (['yes', 'no'] as const) : (['no', 'yes'] as const)
  all[at.key] = { ...was, [to]: [...new Set([...was[to], ...mine])], [from]: was[from].filter((id) => !mine.includes(id)) }
  kvSet(db, KV.folderTrust, all)
}

/** The folders of these chats and projects as they are now count as trusted: they were in use before the question existed. */
export function trustExisting(db: Db, o: { projects: { id: string }[]; chats: { projectId: string | null; cwd: string }[] }, by: readonly Asked[] = ASKED): void {
  const trust = (at: Place) => by.forEach((provider) => answer(db, { ...at, provider }, true, null))
  for (const p of o.projects) trust({ projectId: p.id, cwd: null })
  const seen = new Set<string>()
  for (const c of o.chats) {
    const k = `${c.projectId}\n${folderKey(c.cwd)}`
    if (!seen.has(k)) trust(c)
    seen.add(k)
  }
}
const MORE = `${KV.folderTrust}.more` // set by the first version that also asks for OpenCode and Gemini
/** Once, at the first start of a version that asks. */
export function trustMigration(db: Db): void {
  const by = kvGet(db, KV.folderTrust) === undefined ? ASKED : kvGet(db, MORE) === undefined ? ASKED.slice(1) : []
  if (by.length) tx(db, () => {
    kvSet(db, KV.folderTrust, answers(db))
    kvSet(db, MORE, true)
    trustExisting(db, { projects: many(db, 'SELECT id FROM projects'), chats: many(db, 'SELECT DISTINCT project_id projectId, cwd FROM conversations WHERE deleted_at IS NULL') }, by)
  })
}

const target = async (db: Db, conversation: unknown, project: unknown, provider: unknown): Promise<Place | null> => {
  const c = typeof conversation === 'string' && conversation ? getConv(db, conversation) : undefined
  const agent = c && getAgent(db, c.agent_id)
  if (agent) {
    const { effectiveAgent } = await import('./store.js') // a static one closes the store -> trust -> store cycle
    const { provider: p, level } = effectiveAgent(db, agent, c)
    return asksTrust(p, level) ? { projectId: c.project_id, cwd: c.cwd, provider: p } : null
  }
  const by = ASKED.find((p) => p === (provider || 'claude'))
  return typeof project === 'string' && project && by ? { projectId: project, cwd: null, provider: by } : null
}
/** GET /api/folder-trust?conversation=&project=&provider= (a chat, or the project one is about to start in with that AI) and POST { conversation?, project?, provider?, trust, items } (items: the ids shown). The owner's alone. */
export const trustRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/folder-trust$/, async run(c, _req, url) {
    const at = await target(c.db, url.searchParams.get('conversation'), url.searchParams.get('project'), url.searchParams.get('provider'))
    return { status: 200, body: at ? folderTrust(c.db, at) : { folder: '', state: 'ok', items: [] } satisfies FolderTrust }
  } },
  { method: 'POST', path: /^\/api\/folder-trust$/, async run(c, _req, _url, _m, body) {
    const b = isObj(body) ? body : {}
    const at = await target(c.db, b.conversation, b.project, b.provider)
    if (!at || typeof b.trust !== 'boolean' || !Array.isArray(b.items)) return { status: 400, body: { error: 'bad_request' } }
    const ids = new Set(b.items.map(String))
    tx(c.db, () => answer(c.db, at, b.trust === true, ids))
    return { status: 200, body: folderTrust(c.db, at) }
  } },
]

/** What an untrusted folder still gives: its CLAUDE.md (AGENTS.md for OpenCode), as text (only the CLI's own loading of it depends on the settings). */
export function projectNotes(cwd: string, names = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md')]): string {
  const found = names.flatMap((f) => {
    const file = path.join(cwd, f)
    let inside = false
    try { inside = within(fs.realpathSync.native(file), fs.realpathSync.native(cwd)) } catch { /* no such file */ }
    const text = inside ? read(file)?.trim() : ''
    return text ? [`Project instructions, from ${f.replace(/\\/g, '/')} (a line like @path names another file of the project to read):\n${text.slice(0, 40_000)}`] : []
  })
  return found.join('\n\n')
}
