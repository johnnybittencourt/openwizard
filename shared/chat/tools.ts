// What a tool call means for the timeline, from the provider's tool name and input. Pure: engine and UI share it.
import type { ToolKind, ToolVerb } from '../views.js'

const VERBS: Record<string, ToolVerb> = {
  read: 'read', notebookread: 'read', view: 'read', ls: 'read', list: 'read', todoread: 'other', todowrite: 'other',
  grep: 'search', glob: 'search', find: 'search', codesearch: 'search', toolsearch: 'search', lsp: 'search',
  edit: 'edit', multiedit: 'edit', notebookedit: 'edit', patch: 'edit', apply_patch: 'edit', filechange: 'edit',
  write: 'create', create: 'create',
  bash: 'command', shell: 'command', commandexecution: 'command', powershell: 'command', execute: 'command', terminal_send: 'command',
  webfetch: 'web', websearch: 'web', fetch: 'web',
  task: 'agent', agent: 'agent',
}
const BY_KIND: Record<ToolKind, ToolVerb> = { read: 'read', command: 'command', file_change: 'edit', mcp: 'mcp', subagent: 'agent', other: 'other' }

export function toolVerb(name: string, kind: ToolKind): ToolVerb {
  const n = name.toLowerCase()
  if (n.startsWith('mcp__') || kind === 'mcp') return 'mcp'
  return VERBS[n] ?? BY_KIND[kind] ?? 'other'
}

/** "mcp__claude_ai_Linear__list_issues" -> "Linear · list issues"; other names as given. */
export function toolTitle(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  if (!m) return name
  const words = (x: string) => x.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim()
  return `${m[1]!.replace(/^claude_ai_/, '')} · ${words(m[2]!).toLowerCase()}`
}

/** What an agent is doing, in one line: "Bash: npm test", "openwizard · delegate task". */
export const stepLabel = (name: string, target?: string | null): string => (target ? `${toolTitle(name)}: ${target}` : toolTitle(name))

/** Todo lists, plan mode, questions and the CLI loading its own tools: bookkeeping or talk, not work; the timeline hides them (the plan card and the
 *  question panel show what matters). */
export const isNeutralTool = (name: string): boolean =>
  /^(todo(write|read)|exitplanmode|enterplanmode|askuserquestion|question|update_plan|toolsearch)$/i.test(name)

const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null)
const str = (x: unknown): string | null => (typeof x === 'string' && x.trim() ? x.trim() : null)

/** `p` relative to `cwd` when inside it (either slash, drive letters case-insensitive); else as given. */
export function relative(p: string, cwd: string): string {
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '')
  const a = norm(p)
  const b = norm(cwd)
  const fold = /^[a-z]:/i.test(b) ? (s: string) => s.toLowerCase() : (s: string) => s
  if (b && fold(a) === fold(b)) return '.'
  return b && fold(a).startsWith(fold(b) + '/') ? a.slice(b.length + 1) : p
}

/** The same field under each AI's spelling: file_path, filePath, TargetFile, CommandLine... */
const fields = (input: unknown): Record<string, unknown> =>
  Object.fromEntries(Object.entries(obj(input) ?? {}).map(([k, v]) => [k.toLowerCase().replace(/_/g, ''), v]))

/** What a tool input names, whatever the provider's field names: the command line, the paths, a URL, why and where. */
export function toolInput(input: unknown) {
  const i = fields(input)
  const files = [i.filepath, i.notebookpath, i.targetfile, i.absolutepath, i.path, ...(Array.isArray(i.changes) ? i.changes.flatMap((c) => [obj(c)?.path, obj(obj(c)?.kind)?.move_path /* where the file goes */]) : [])]
  return { cmd: Array.isArray(i.command) ? i.command.map(String).join(' ') : str(i.command) ?? str(i.cmd) ?? str(i.commandline),
    files: files.map(str).filter((p): p is string => !!p), url: str(i.url), why: str(i.description) ?? str(i.toolsummary),
    dir: str(i.cwd) ?? str(i.workdir) ?? str(i.dirpath) }
}

/** A patch in one text (OpenCode's apply_patch) names its files in its own lines. To show and compare only: what may run
 *  without asking is judged by toolInput's files, never by text a parser may read in another way. */
function patchFiles(input: unknown): string[] {
  const i = fields(input), patch = str(i.patchtext) ?? str(i.patch) ?? str(i.input) ?? ''
  return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) => m[1]!.trim()).filter(Boolean)
}

/** The one thing a tool works on: a path (relative to cwd), a pattern, a URL or a command line. null when unknown. */
export function toolTarget(name: string, input: unknown, cwd: string): string | null {
  const i = obj(input)
  if (!i) return null
  const { cmd, files: named } = toolInput(i), files = named.length || cmd ? named : patchFiles(i)
  if (cmd) return cmd.replace(/\s+/g, ' ').trim().slice(0, 500)
  // Bounded: it can come from a guest's own AI, and everything downstream goes file by file.
  if (files.length && !str(i.pattern)) return [...new Set(files.slice(0, 1000).map((f) => relative(f, cwd).slice(0, 300)))].slice(0, 50).join(', ')
  const other = str(i.pattern) ?? str(i.query) ?? str(i.url) ?? str(i.description) ?? str(i.prompt)
  return other ? other.slice(0, 500) : files[0] ? relative(files[0], cwd).slice(0, 300) : null
}

const lines = (s: unknown): number => (typeof s === 'string' && s ? s.replace(/\n$/, '').split('\n').length : 0)
const diffLines = (d: string) => ({ added: (d.match(/^\+(?!\+\+)/gm) ?? []).length, removed: (d.match(/^-(?!--)/gm) ?? []).length })

/** Lines added/removed by an edit or create tool; null for any other tool.
 *  ponytail: whole old/new line counts, not an LCS diff (a one-word edit of a 3-line block reads +3 -3). */
export function editStats(name: string, input: unknown): { added: number; removed: number } | null {
  const v = toolVerb(name, 'other')
  const i = obj(input)
  if ((v !== 'edit' && v !== 'create') || !i) return typeof input === 'string' && v === 'edit' ? diffLines(input) : null
  if (typeof i.patch === 'string' || typeof i.input === 'string') return diffLines(String(i.patch ?? i.input))
  if (Array.isArray(i.changes)) return i.changes.reduce<{ added: number; removed: number }>((s, c) => {
    const d = diffLines(String(obj(c)?.diff ?? ''))
    return { added: s.added + d.added, removed: s.removed + d.removed }
  }, { added: 0, removed: 0 })
  return editPairs(i).reduce((s, e) => ({ added: s.added + lines(e.now), removed: s.removed + lines(e.was) }), { added: 0, removed: 0 })
}

/** Old and new text of each edit (one edit, or Claude's edits[]); a create has only new text. */
export function editPairs(input: unknown): { was: unknown; now: unknown }[] {
  const i = obj(input)
  return !i ? [] : (Array.isArray(i.edits) ? i.edits : [i]).map(fields).map((e) =>
    ({ was: e.oldstring ?? e.target, now: e.newstring ?? e.replacement ?? e.content ?? e.newsource }))
}

/** Shortens a long path or command on one line with a middle ellipsis, keeping both the start and the end readable. */
export function middleEllipsis(text: string, max = 56): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max || max < 5) return clean
  const tail = Math.max(2, Math.floor((max - 1) * 0.45))
  const head = Math.max(2, max - 1 - tail)
  return `${clean.slice(0, head)}…${clean.slice(-tail)}`
}
