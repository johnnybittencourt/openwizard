// The project log: entries appended at its end, and the older ones moved to a note per month so it stays small.
import { format, type Lang } from '../../shared/i18n/index.js'
import { olderFolder, projectLogPath } from '../../shared/projectLog.js'
import { forLog } from '../redact.js'
import { type Author, KnowledgeError, type Vault } from './vault.js'

export type Body = { scope?: unknown; path?: unknown; text?: unknown; hash?: unknown; force?: unknown; agentId?: unknown; conversationId?: unknown }
export type AppendBody = Body & { heading?: unknown; log?: unknown /* true: the project log, wherever it is, instead of a path */ }

export type AuthorCtx = {
  guest?: { name: string }
  caller?: { kind: string; agent?: { agentId: string; conversationId: string } }
}

// A share member always signs with their real name (never spoofing an agent); an AI signs as itself.
export const authorOf = (b: Body, c?: AuthorCtx): Author =>
  c?.guest ? { kind: 'user', name: c.guest.name }
    : c?.caller?.kind === 'token' && c.caller.agent
      ? { kind: 'agent', agentId: c.caller.agent.agentId, taskId: c.caller.agent.conversationId }
      : typeof b.agentId === 'string'
        ? { kind: 'agent', agentId: b.agentId, ...(typeof b.conversationId === 'string' && { taskId: b.conversationId }) }
        : { kind: 'user' }

const readIfThere = (v: Vault, path: unknown): ReturnType<Vault['read']> | undefined => {
  try {
    return v.read(path)
  } catch (e) {
    if (e instanceof KnowledgeError && e.status === 404) return undefined
    throw e
  }
}

/** Appends text (optionally under a Markdown heading) to a note, creating it if missing. The same section twice is written once with `once`. */
export function appendNote(v: Vault, b: AppendBody, once = false, author: Author = authorOf(b)) {
  if (typeof b.text !== 'string' || !b.text.trim()) throw new KnowledgeError('text required')
  const heading = typeof b.heading === 'string' ? b.heading.trim() : ''
  const section = heading ? `${heading.startsWith('#') ? heading : `## ${heading}`}\n\n${b.text.trim()}` : b.text.trim()
  v.sync()
  const cur = readIfThere(v, b.path)
  if (!cur) return v.create(b.path, `${section}\n`, author, b.force === true)
  if (once && `${cur.content.trimEnd()}\n\n`.includes(`${section}\n\n`)) return cur
  const prev = cur.content.trimEnd()
  const next = prev ? `${prev}\n\n${section}\n` : `${section}\n`
  return v.edit(b.path, next, cur.hash, author, b.force === true)
}

/** Appends an entry to the project's log and returns the log's path. */
export function appendLog(v: Vault, lang: Lang, b: AppendBody, once = false, author: Author = authorOf(b)): string {
  v.sync()
  const path = projectLogPath(v.list({ limit: 1000 }, 1000).notes, lang)
  appendNote(v, { ...b, path }, once, author)
  try {
    tidyLog(v, path, lang, author)
  } catch (e) {
    if (!(e instanceof KnowledgeError)) throw e
    console.error('[log]', forLog(e.message)) // the entry is in; the log only stays long
  }
  return path
}

/** Past this many bytes the log's older entries move out, until about half is left. */
export const LOG_MAX_BYTES = 32 * 1024
const LOG_KEEP_BYTES = LOG_MAX_BYTES / 2
const DATED = /^(?=## \d{4}-\d{2}-\d{2}\b)/m
const stuck = new Map<string, number>() // by log: its size when what is left was mostly the person's, to not look again at every entry

const sections = (text: string): string[] => text.split(DATED).map((s) => s.trim())

/** The dated entries of the log an AI or the app wrote and nobody changed since. Read from the newest revision back, only until
 *  each one's author is known: the history holds a whole copy of the log per entry. */
function writtenByAgents(v: Vault, path: string, text: string): Set<string> {
  const own = new Set<string>()
  const open = new Set(sections(text).filter((s) => s.startsWith('## ')))
  let by: Author | undefined // who wrote the revision after the one being read
  for (const r of v.revisions(path)) {
    if (r.hash === null) continue
    const then = new Set(sections(v.revisionContent(path, r.rev)))
    for (const s of open) if (!then.has(s)) (by?.kind === 'agent' && own.add(s), open.delete(s))
    if (!open.size) return own
    by = r.author
  }
  if (by?.kind === 'agent') for (const s of open) own.add(s)
  return own
}

/** Moves the oldest entries, word for word, to "<log>/<month>.md", linked from the log. What the person wrote or changed stays. */
export function tidyLog(v: Vault, path: string, lang: Lang, author: Author): void {
  const cur = v.read(path)
  let size = Buffer.byteLength(cur.content)
  const key = `${v.dir}\0${path}`
  if (size <= Math.max(LOG_MAX_BYTES, (stuck.get(key) ?? 0) + LOG_KEEP_BYTES)) return
  const parts = cur.content.split(DATED)
  const own = writtenByAgents(v, path, cur.content)
  const months = new Map<string, string[]>()
  const stay = parts.filter((s, i) => {
    const month = /^## (\d{4}-\d{2})/.exec(s)?.[1]
    if (!month || i === parts.length - 1 || size <= LOG_KEEP_BYTES || !own.has(s.trim())) return true
    size -= Buffer.byteLength(s)
    months.set(month, [...months.get(month) ?? [], s.trim()])
    return false
  })
  if (size > LOG_MAX_BYTES) stuck.set(key, size)
  else stuck.delete(key)
  if (!months.size) return
  const folder = olderFolder(path)
  // Copied first: an exit in between leaves an entry in both notes, never in none.
  for (const [month, entries] of months) {
    const to = `${folder}${month}.md`
    const old = readIfThere(v, to)
    const there = new Set(sections(old?.content ?? '')) // whole entries: one may be the start of another
    const text = [old?.content.trimEnd() ?? `# ${folder.split('/').at(-2)} ${month}`, ...entries.filter((e) => !there.has(e))].join('\n\n')
    if (old) v.edit(to, `${text}\n`, old.hash, author, true)
    else v.create(to, `${text}\n`, author, true)
  }
  const intro = /^## \d{4}-/.test(stay[0] ?? '') ? '' : stay.shift() ?? ''
  const links = [...months.keys()].map((m) => `[[${folder}${m}]]`).filter((l) => !intro.includes(l)).join(' ')
  const line = intro.split('\n').find((l) => l.includes(`[[${folder}`))
  const head = !links ? intro : line ? intro.replace(line, () => `${line.trimEnd()} ${links}`)
    : `${intro.trim() ? `${intro.trimEnd()}\n\n` : intro}${format(lang, 'autoNote.older')} ${links}\n\n`
  v.edit(path, head + stay.join(''), cur.hash, author, true)
}
