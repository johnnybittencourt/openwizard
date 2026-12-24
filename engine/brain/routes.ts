// Segundo Cérebro over the local API: one vault per project ('geral' = chats without a project). Notes are Markdown
// files next to the chats folder (Obsidian can open them); the index lives in the data dir.
import { HttpError, type Route, type RouteCtx } from '../api.js'
import { type BrainTask, type CardStatus, cardFromNote, cardShortId, COLUMNS, descriptionOf, movedCardText, newCardPath, orderForDrop, serializeCard, type Card } from '../../shared/kanban.js'
import { Crash } from '../model.js'
import { getConv, many, one } from '../rows.js'
import { projectLogPath } from '../../shared/projectLog.js'
import { capForMemory, closeMemory, LOOSE, openMemory, type MemoryAuthor } from './memory.js'
import { closeVaults, KnowledgeError, openVault, type Vault } from './vault.js'

export { closeMemory, closeVaults }

/** The open vault of a scope (a project id or 'geral'); 404 for an unknown project. */
export function vaultFor(c: Pick<RouteCtx, 'dirs' | 'db'>, scope: unknown): Vault {
  if (typeof scope !== 'string' || (scope !== 'geral' && !one(c.db, 'SELECT 1 FROM projects WHERE id = ?', scope))) throw new HttpError(404, 'no_project')
  return openVault(c.dirs, scope)
}

/** Every scope to look through: the active projects, then 'geral'. */
const scopesOf = (c: Pick<RouteCtx, 'db'>): { scope: string; projectName: string | null }[] => [
  ...many<{ scope: string; projectName: string }>(c.db, 'SELECT id scope, name projectName FROM projects WHERE archived_at IS NULL ORDER BY created_at, id'),
  { scope: 'geral', projectName: null }]

/** The project an agent's memory is limited to: its own chat's, never what the request says. undefined for the person, who sees all. */
const memoryProject = (c: Pick<RouteCtx, 'db' | 'caller'>): string | undefined =>
  c.caller?.kind === 'token' && c.caller.agent ? getConv(c.db, c.caller.agent.conversationId)?.project_id ?? LOOSE : undefined

/** The app's text for a refusal (error.<code> in shared/i18n); `error` keeps the English line agents read. */
const codeOf = (e: KnowledgeError): string =>
  e.status === 404 ? 'brain_gone' : e.status === 409 ? 'brain_conflict' : e.status === 413 ? 'brain_too_big' : 'brain_refused'

const run = <T>(fn: () => T): { status: number; body: unknown } => {
  try {
    return { status: 200, body: fn() }
  } catch (e) {
    if (e instanceof KnowledgeError) return { status: e.status, body: { error: e.message, code: codeOf(e), ...e.extra } }
    throw e
  }
}
type Body = { scope?: unknown; path?: unknown; text?: unknown; hash?: unknown; force?: unknown; agentId?: unknown; conversationId?: unknown }
// Written through our MCP server: the revision names the agent and its chat.
const authorOf = (b: Body) => typeof b.agentId === 'string'
  ? { kind: 'agent' as const, agentId: b.agentId, ...(typeof b.conversationId === 'string' && { taskId: b.conversationId }) } : { kind: 'user' as const }

/** Every card of the board (notes under kanban/ the board wrote), each with its description. */
export function cards(v: Vault): (Card & { description: string })[] {
  v.sync()
  return v.list({ folder: 'kanban', limit: 1000 }, 1000).notes.flatMap((n) => {
    const note = v.read(n.path)
    const c = cardFromNote({ ...note, mtime: n.mtime })
    return c ? [{ ...c, description: descriptionOf(note.content).trim() }] : []
  })
}
const isStatus = (x: unknown): x is CardStatus => COLUMNS.some((c) => c.status === x)
type CardBody = Body & { title?: unknown; description?: unknown; status?: unknown; assignee?: unknown; before?: unknown; done?: unknown; thread?: unknown; images?: unknown; was?: unknown }

/** A card's images as sent: vault paths under attachments/, at most 20, no repeats. */
const imagesOf = (x: unknown): string[] | undefined => Array.isArray(x)
  ? [...new Set(x.filter((p): p is string => typeof p === 'string' && /^attachments\/[\w-][\w.-]*\.(png|jpg|gif|webp)$/.test(p) && !p.includes('..')))].slice(0, 20) : undefined

/** Creates a card (no path) or changes one; a new status puts it at the end of that column. */
export function saveCard(v: Vault, b: CardBody, now = Date.now()) {
  const all = cards(v)
  const cur = typeof b.path === 'string' ? all.find((c) => c.path === b.path) : undefined
  if (b.path !== undefined && !cur) throw new KnowledgeError('no such card', 404)
  const status = isStatus(b.status) ? b.status : cur?.status ?? 'backlog'
  const title = typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 200) : cur?.title
  if (!title) throw new KnowledgeError('a card needs a title')
  // `was`: the description the person had in front of them. Someone else's text written since is never replaced unseen.
  if (cur && typeof b.was === 'string' && typeof b.description === 'string' && cur.description !== b.was && cur.description !== b.description)
    throw new KnowledgeError('the card changed since it was opened', 409, { description: cur.description })
  const order = cur && cur.status === status ? cur.order : orderForDrop(all, cur?.path ?? '', status, null)
  const done = typeof b.done === 'string' ? b.done.trim().slice(0, 500) : cur?.done
  const threadId = typeof b.thread === 'string' ? b.thread.trim() : cur?.threadId ?? ''
  const text = serializeCard({ title, status, order, assignee: typeof b.assignee === 'string' ? b.assignee : cur?.assignee ?? '',
    threadId, ...(done ? { done } : {}), createdAt: cur?.createdAt ?? now, images: imagesOf(b.images) ?? cur?.images }, typeof b.description === 'string' ? b.description : cur?.description ?? '')
  const p = cur?.path ?? newCardPath(now)
  return cur ? v.edit(p, text, cur.hash || v.read(p).hash, authorOf(b)) : v.create(p, text, authorOf(b))
}

type AppendBody = Body & { heading?: unknown; log?: unknown /* true: the project log, wherever it is, instead of a path */ }

/** Appends text (optionally under a Markdown heading) to a note, creating it if missing. */
export function appendNote(v: Vault, b: AppendBody) {
  if (typeof b.text !== 'string' || !b.text.trim()) throw new KnowledgeError('text required')
  const heading = typeof b.heading === 'string' ? b.heading.trim() : ''
  const section = heading ? `${heading.startsWith('#') ? heading : `## ${heading}`}\n\n${b.text.trim()}` : b.text.trim()
  v.sync()
  let cur: ReturnType<Vault['read']> | undefined
  try {
    cur = v.read(b.path)
  } catch (e) {
    if (!(e instanceof KnowledgeError && e.status === 404)) throw e
  }
  if (!cur) return v.create(b.path, `${section}\n`, authorOf(b), b.force === true)
  const prev = cur.content.trimEnd()
  const next = prev ? `${prev}\n\n${section}\n` : `${section}\n`
  return v.edit(b.path, next, cur.hash, authorOf(b), b.force === true)
}

/** The local calendar day (YYYY-MM-DD): the engine runs on the person's machine, so this is the day they see. */
export function localDay(ms: number): string {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

const fileName = (title: string): string =>
  title.replace(/[<>:"|?*\\/\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 100)

/** Folders the app manages: the board's cards and the image store are never written by "save to the brain". */
const reservedFolder = (p: string): string | undefined => {
  const [first, ...rest] = p.split('/')
  return rest.length > 0 && ['kanban', 'attachments'].includes((first ?? '').toLowerCase()) ? first : undefined
}
const refuseReserved = (p: string): void => {
  const folder = reservedFolder(p)
  if (folder !== undefined) throw new KnowledgeError(`notes cannot be written under ${folder}/`)
}
const readIfThere = (v: Vault, p: string) => {
  try {
    return v.read(p)
  } catch (e) {
    if (e instanceof KnowledgeError && e.status === 404) return undefined
    throw e
  }
}

type SaveBody = Body & { title?: unknown; replace?: unknown }

/**
 * "Salvar no cérebro": a new title creates the note; an existing one gets the text appended under a dated heading
 * (a second save on the same day goes under that day's heading), or is replaced with `replace`. By title, the note is
 * the one of that path, else the one note anywhere with that title or name; several are an error listing them, never a guess.
 */
export function saveToBrain(v: Vault, b: SaveBody, now = Date.now()): { path: string; title: string; action: 'created' | 'appended' | 'replaced' } {
  if (typeof b.text !== 'string' || !b.text.trim()) throw new KnowledgeError('text required')
  const title = typeof b.title === 'string' ? b.title.trim() : ''
  const byPath = typeof b.path === 'string' && b.path.trim() !== ''
  if (!byPath && !fileName(title)) throw new KnowledgeError('pass a title or a path')
  const asked = (byPath ? String(b.path) : `${fileName(title)}.md`).trim().replace(/\\/g, '/')
  refuseReserved(asked)
  // "~" is how a Windows short name (ATTACH~1) reaches a folder under another spelling.
  if (asked.includes('/') && (asked.split('/')[0] ?? '').includes('~')) throw new KnowledgeError('the first folder of a note path cannot contain "~"')
  v.sync()
  let existing = readIfThere(v, asked)
  if (!existing && !byPath) {
    const matches = [...new Set([...v.findByTitle(title), ...v.findByTitle(fileName(title))])].filter((p) => reservedFolder(p) === undefined).sort()
    if (matches.length > 1) throw new KnowledgeError(`several notes are named "${title.slice(0, 80)}": ${matches.slice(0, 10).join(', ')}. Pass the path of the one to save to.`, 409)
    if (matches.length === 1) existing = readIfThere(v, matches[0]!)
  }
  const author = authorOf(b), force = b.force === true
  if (!existing) {
    const saved = v.create(asked, b.text, author, force)
    // Whatever spelling got it there, a note that landed in a reserved folder does not stay.
    if (reservedFolder(saved.path) !== undefined) {
      v.remove(saved.path, saved.path, author)
      refuseReserved(saved.path)
    }
    return { path: saved.path, title: saved.title, action: 'created' }
  }
  refuseReserved(existing.path)
  if (b.replace === true) {
    const saved = v.edit(existing.path, b.text, existing.hash, author, force)
    return { path: saved.path, title: saved.title, action: 'replaced' }
  }
  const today = localDay(now)
  const body = existing.content.replace(/\s+$/, '')
  const last = [...body.matchAll(/^## .*$/gm)].at(-1)?.[0]
  const text = last === `## ${today}` ? `${body}\n\n${b.text.trim()}\n` : `${body}\n\n## ${today}\n\n${b.text.trim()}\n`
  const saved = v.edit(existing.path, text, existing.hash, author, force)
  return { path: saved.path, title: saved.title, action: 'appended' }
}

/** Pending proposals of every vault (active projects and 'geral'), newest first, each with its vault. */
export function allProposals(c: Pick<RouteCtx, 'dirs' | 'db'>) {
  return scopesOf(c).flatMap(({ scope, projectName }) => {
    try {
      return vaultFor(c, scope).proposals('pending').map((p) => ({ ...p, scope, projectName }))
    } catch (e) {
      if (e instanceof Crash) throw e
      return [] // an unreadable vault has nothing to show
    }
  }).sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
}

/** Every Kanban task across all active projects plus 'geral'; unreadable vaults are skipped silently. */
export function allTasks(c: Pick<RouteCtx, 'dirs' | 'db'>): BrainTask[] {
  const out: BrainTask[] = []
  for (const { scope, projectName } of scopesOf(c)) {
    try {
      const v = vaultFor(c, scope)
      for (const card of cards(v)) {
        out.push({
          scope,
          projectName,
          path: card.path,
          id: cardShortId(card.path),
          title: card.title,
          status: card.status,
          assignee: card.assignee,
          threadId: card.threadId,
          done: card.done ?? '',
          order: card.order,
          createdAt: card.createdAt,
          mtime: card.updatedAt,
        })
      }
    } catch (e) {
      if (e instanceof Crash) throw e
      // Skip unreadable vaults silently.
    }
  }
  out.sort((a, b) => b.mtime - a.mtime || b.createdAt - a.createdAt || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return out
}

export const brainRoutes: Route[] = [
  { method: 'GET', path: /^\/api\/brain\/tasks$/, run: async (c) => run(() => ({ tasks: allTasks(c) })) },
  { method: 'GET', path: /^\/api\/brain\/board$/, run: async (c, _r, url) => {
    const v = vaultFor(c, url.searchParams.get('scope'))
    return run(() => ({ cards: cards(v) }))
  } },
  { method: 'POST', path: /^\/api\/brain\/card$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as CardBody
    const v = vaultFor(c, b.scope)
    return run(() => saveCard(v, b))
  } },
  // Drag and drop: into a column, before a card (null: at the end). Only the moved card is rewritten.
  { method: 'POST', path: /^\/api\/brain\/card\/move$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as CardBody
    const v = vaultFor(c, b.scope)
    if (!isStatus(b.status) || typeof b.path !== 'string') throw new HttpError(400, 'bad_move')
    const status = b.status, p = b.path
    return run(() => {
      const note = v.read(p)
      const text = movedCardText({ ...note, mtime: 0 }, status, orderForDrop(cards(v), p, status, typeof b.before === 'string' ? b.before : null))
      if (text === null) throw new KnowledgeError('no such card', 404)
      return v.edit(p, text, note.hash, authorOf(b))
    })
  } },
  { method: 'GET', path: /^\/api\/brain\/notes$/, run: async (c, _r, url) => {
    const v = vaultFor(c, url.searchParams.get('scope'))
    return run(() => (v.sync(), v.list({ limit: 1000 }, 1000)))
  } },
  { method: 'GET', path: /^\/api\/brain\/note$/, run: async (c, _r, url) => {
    const v = vaultFor(c, url.searchParams.get('scope'))
    return run(() => v.read(url.searchParams.get('path')))
  } },
  // History: every revision of a note (who, when, what), one revision's text, and going back to one (a new revision).
  { method: 'GET', path: /^\/api\/brain\/revisions$/, run: async (c, _r, url) => {
    const v = vaultFor(c, url.searchParams.get('scope'))
    const rev = url.searchParams.get('rev')
    return run(() => (rev === null ? { revisions: v.revisions(url.searchParams.get('path')) }
      : { content: v.revisionContent(url.searchParams.get('path'), Number(rev)) }))
  } },
  { method: 'POST', path: /^\/api\/brain\/rollback$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body & { rev?: unknown }
    const v = vaultFor(c, b.scope)
    if (!Number.isInteger(b.rev)) throw new HttpError(400, 'bad_rev')
    return run(() => v.rollback(b.path, b.rev as number, b.hash, authorOf(b)))
  } },
  { method: 'GET', path: /^\/api\/brain\/search$/, run: async (c, _r, url) => {
    const v = vaultFor(c, url.searchParams.get('scope'))
    return run(() => v.search(url.searchParams.get('q') ?? '', { limit: 50 }))
  } },
  { method: 'GET', path: /^\/api\/brain\/graph$/, run: async (c, _r, url) => {
    const v = vaultFor(c, url.searchParams.get('scope'))
    return run(() => v.graph({ limit: 2000 }))
  } },
  // hash present = an edit of what the client read (409 when the note changed since); absent = a new note.
  { method: 'POST', path: /^\/api\/brain\/note$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body
    const v = vaultFor(c, b.scope)
    if (typeof b.text !== 'string') throw new HttpError(400, 'text_required')
    const text = b.text
    return run(() => (b.hash === undefined ? v.create(b.path, text, authorOf(b), b.force === true) : v.edit(b.path, text, b.hash, authorOf(b), b.force === true)))
  } },
  // Append under an optional heading, creating the note if missing (used by log_entry).
  { method: 'POST', path: /^\/api\/brain\/append$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as AppendBody
    const v = vaultFor(c, b.scope)
    if (typeof b.text !== 'string' || !b.text.trim()) throw new HttpError(400, 'text_required')
    return run(() => {
      if (b.log !== true) return appendNote(v, b)
      v.sync()
      const path = projectLogPath(v.list({ limit: 1000 }, 1000).notes, c.engine.state().settings.lang)
      appendNote(v, { ...b, path })
      return { path }
    })
  } },
  { method: 'POST', path: /^\/api\/brain\/remove$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body
    const v = vaultFor(c, b.scope)
    return run(() => (v.remove(b.path, typeof b.path === 'string' ? b.path.trim().replaceAll('\\', '/') : b.path), { ok: true }))
  } },
  // Rename or move: history follows the note and [[links]] in other notes are rewritten (vault.rename).
  { method: 'POST', path: /^\/api\/brain\/rename$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body & { to?: unknown }
    const v = vaultFor(c, b.scope)
    return run(() => v.rename(b.path, b.to, authorOf(b)))
  } },

  // "Salvar no cérebro" (a message, a selection, an agent asked to): create, append under today's heading, or replace.
  { method: 'POST', path: /^\/api\/brain\/save$/, maxBody: 1_200_000, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as SaveBody
    const v = vaultFor(c, b.scope)
    return run(() => saveToBrain(v, b, c.now()))
  } },

  // Proposals: an agent's note waits until the person approves (optionally edited), or rejects it.
  { method: 'GET', path: /^\/api\/brain\/proposals$/, run: async (c, _r, url) => {
    if (url.searchParams.get('all') === '1') return run(() => ({ proposals: allProposals(c) }))
    const v = vaultFor(c, url.searchParams.get('scope'))
    const status = url.searchParams.get('status')
    return run(() => ({ proposals: v.proposals(status === 'pending' || status === 'approved' || status === 'rejected' ? status : undefined) }))
  } },
  { method: 'POST', path: /^\/api\/brain\/propose$/, maxBody: 300_000, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body & { summary?: unknown }
    const v = vaultFor(c, b.scope)
    if (typeof b.text !== 'string' || typeof b.agentId !== 'string' || !b.agentId) throw new HttpError(400, 'text_and_agent_required')
    const text = b.text, agentId = b.agentId
    return run(() => (v.sync(), v.propose({ path: b.path, content: text, agentId, ...(typeof b.conversationId === 'string' && { conversationId: b.conversationId }),
      ...(typeof b.summary === 'string' && { summary: b.summary }) })))
  } },
  { method: 'POST', path: /^\/api\/brain\/proposal\/approve$/, maxBody: 1_200_000, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body & { id?: unknown }
    const v = vaultFor(c, b.scope)
    if (!Number.isInteger(b.id)) throw new HttpError(400, 'bad_id')
    if (b.text !== undefined && typeof b.text !== 'string') throw new HttpError(400, 'bad_text')
    return run(() => v.approve(b.id as number, b.force === true, typeof b.text === 'string' ? b.text : undefined))
  } },
  { method: 'POST', path: /^\/api\/brain\/proposal\/reject$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body & { id?: unknown; reason?: unknown }
    const v = vaultFor(c, b.scope)
    if (!Number.isInteger(b.id)) throw new HttpError(400, 'bad_id')
    return run(() => ({ proposal: v.reject(b.id as number, b.reason) }))
  } },

  // Images for notes and cards (png, jpg, gif, webp; 5 MB). Sent and read as base64 JSON.
  { method: 'POST', path: /^\/api\/brain\/attachment$/, maxBody: 7_100_000, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body & { name?: unknown; base64?: unknown }
    const v = vaultFor(c, b.scope)
    return run(() => v.writeAttachment(b.name, b.base64))
  } },
  { method: 'GET', path: /^\/api\/brain\/attachment$/, run: async (c, _r, url) => {
    const v = vaultFor(c, url.searchParams.get('scope'))
    return run(() => v.readAttachment(url.searchParams.get('path')))
  } },
  { method: 'POST', path: /^\/api\/brain\/attachment\/remove$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as Body
    const v = vaultFor(c, b.scope)
    return run(() => (v.deleteAttachment(b.path), { ok: true }))
  } },

  // Personal and per-bot memory: stored in <dataDir>/brain/memory.sqlite.
  { method: 'GET', path: /^\/api\/memory$/, run: async (c, _r, url) => {
    const agent = url.searchParams.get('agent')?.trim() || undefined
    const q = url.searchParams.get('q')
    const rawLimit = url.searchParams.get('limit')
    const limit = rawLimit ? Number(rawLimit) : undefined
    const m = openMemory(c.dirs.data)
    return run(() => ({
      facts: q !== null && q.trim() ? m.search(q, agent, Number.isFinite(limit) ? limit : undefined, memoryProject(c)) : m.list(agent, memoryProject(c)),
      cap: capForMemory(agent),
    }))
  } },
  { method: 'POST', path: /^\/api\/memory$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as { text?: unknown; essential?: unknown; agentId?: unknown; authorAgentId?: unknown; conversationId?: unknown; projectId?: unknown; about?: unknown }
    if (typeof b.text !== 'string') throw new HttpError(400, 'text_required')
    const text = b.text
    const owner = typeof b.agentId === 'string' && b.agentId.trim() ? b.agentId.trim() : undefined
    const convId = typeof b.conversationId === 'string' && b.conversationId.trim() ? b.conversationId.trim() : undefined
    const authorAgent = typeof b.authorAgentId === 'string' && b.authorAgentId.trim()
      ? b.authorAgentId.trim()
      : (owner && convId ? owner : undefined)
    const me = c.caller?.kind === 'token' ? c.caller.agent : undefined
    const author: MemoryAuthor = me // an AI signs as itself, whatever the request says
      ? { kind: 'agent', agentId: me.agentId, conversationId: me.conversationId }
      : authorAgent
      ? { kind: 'agent', agentId: authorAgent, ...(convId ? { conversationId: convId } : {}) }
      : { kind: 'user' }
    const own = memoryProject(c)
    const projectId = own === undefined ? (typeof b.projectId === 'string' ? b.projectId : null) // the person's undo puts it back
      : b.about === 'person' ? null : own
    const m = openMemory(c.dirs.data)
    return run(() => m.add({
      text,
      author,
      ...(projectId ? { projectId } : {}),
      ...(owner ? { agentId: owner } : {}),
      ...(b.essential === true && !(me && !projectId) ? { essential: true } : {}),
    }))
  } },
  { method: 'POST', path: /^\/api\/memory\/remove$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as { id?: unknown }
    if (!Number.isInteger(b.id)) throw new HttpError(400, 'bad_id')
    const id = b.id as number
    const m = openMemory(c.dirs.data)
    return run(() => {
      if (!m.delete(id)) throw new KnowledgeError('no such memory', 404)
      return { ok: true }
    })
  } },
  { method: 'POST', path: /^\/api\/memory\/update$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as { id?: unknown; text?: unknown; essential?: unknown; everywhere?: unknown }
    if (!Number.isInteger(b.id)) throw new HttpError(400, 'bad_id')
    if (b.text !== undefined && typeof b.text !== 'string') throw new HttpError(400, 'bad_text')
    if (b.essential !== undefined && typeof b.essential !== 'boolean') throw new HttpError(400, 'bad_essential')
    const id = b.id as number
    const patch = {
      ...(typeof b.text === 'string' ? { text: b.text } : {}),
      ...(typeof b.essential === 'boolean' ? { essential: b.essential } : {}),
      ...(b.everywhere === true ? { everywhere: true } : {}),
    }
    const m = openMemory(c.dirs.data)
    return run(() => {
      const updated = m.update(id, patch)
      if (!updated) throw new KnowledgeError('no such memory', 404)
      return updated
    })
  } },
  { method: 'POST', path: /^\/api\/memory\/tidy$/, run: async (c, _r, _u, _m, body) => {
    const b = (body ?? {}) as { fuzzy?: unknown }
    const fuzzy = b.fuzzy !== false
    const m = openMemory(c.dirs.data)
    return run(() => m.consolidate(fuzzy))
  } },
]
