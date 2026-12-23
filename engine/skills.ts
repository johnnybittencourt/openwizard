// Routes for "Criar skill a partir desta conversa": draft via the conversation's own agent and save SKILL.md locally.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildSkillDraftPrompt,
  parseSkillMd,
  readSkillHeader,
  type SkillEntry,
  SkillError,
  skillFolders,
  type SkillWhere,
} from '../shared/skills.js'
import type { Route, RouteCtx } from './api.js'
import { findSecrets } from './brain/secrets.js'
import type { Conversation, Project } from './model.js'
import { getAgent, getConv, isObj, one, within } from './rows.js'
import { say, sayLang } from './say.js'

const isWhere = (v: unknown): v is SkillWhere => v === 'project' || v === 'personal'

function projectRootOf(c: RouteCtx, conv: Pick<Conversation, 'cwd' | 'project_id'>): string | null {
  if (conv.project_id) {
    const project = one<Project>(c.db, 'SELECT * FROM projects WHERE id = ?', conv.project_id)
    if (project?.folder) return project.folder
  }
  if (!conv.cwd) return null
  return within(conv.cwd, c.dirs.chats) ? null : conv.cwd
}

/** Checks the two refusals before writing a skill: blocking secrets (422) and symlinked target directories (400). */
export function checkSkillSave(content: string, folder: string, file: string): void {
  if (findSecrets(content, 'SKILL.md').some((f) => f.level === 'block')) {
    throw new SkillError(say('say.skill.secret'), 422)
  }
  const dir = path.dirname(file)
  for (const target of [path.dirname(folder), folder, dir, file]) {
    if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new SkillError(say('say.skill.link', { path: target }), 400)
    }
  }
}

const MAX_SKILLS = 500
const MAX_SKILL_BYTES = 64 * 1024

/** Skills in one folder (`<folder>/<name>/SKILL.md`), the ones the agent alone starts left out. Missing folder: none. */
export function listSkills(folder: string, scope: SkillEntry['scope']): SkillEntry[] {
  let dirs: string[]
  try {
    dirs = fs.readdirSync(folder).sort()
  } catch {
    return []
  }
  const out: SkillEntry[] = []
  for (const d of dirs) {
    const file = path.join(folder, d, 'SKILL.md')
    try {
      const fd = fs.openSync(file, 'r')
      const buf = Buffer.alloc(MAX_SKILL_BYTES)
      const n = fs.readSync(fd, buf, 0, MAX_SKILL_BYTES, 0)
      fs.closeSync(fd)
      const h = readSkillHeader(buf.subarray(0, n).toString('utf8'), d)
      if (h.userInvocable) out.push({ name: h.name, description: h.description, scope, path: file })
    } catch {} // not a skill folder
    if (out.length >= MAX_SKILLS) break
  }
  return out
}

export function makeSkillRoutes(opts: { readonly home?: () => string } = {}): Route[] {
  const homeOf = opts.home ?? os.homedir

  const skillsFor = (provider: Parameters<typeof skillFolders>[0]['provider'], projectRoot: string | null): SkillEntry[] => {
    const folders = skillFolders({ provider, home: homeOf(), projectRoot, join: path.join })
    const seen = new Set<string>()
    return [...(folders.project ? listSkills(folders.project, 'project') : []), ...listSkills(folders.personal, 'personal')].filter((x) => {
      const key = x.name.toLowerCase()
      return !seen.has(key) && !!seen.add(key)
    })
  }

  return [
    // The skills this conversation's agent can use: the project's first, then the personal ones, one per name.
    {
      method: 'GET',
      path: /^\/api\/conversations\/([^/]+)\/skills$/,
      async run(c, _req, _url, m) {
        const conv = getConv(c.db, m[1]!)
        if (!conv) return { status: 404, body: { error: 'not_found' } }
        const agent = getAgent(c.db, conv.agent_id)
        if (!agent) return { status: 404, body: { error: 'not_found' } }
        return { status: 200, body: { skills: agent.provider ? skillsFor(agent.provider, projectRootOf(c, conv)) : [] } }
      },
    },
    // The same for a draft that has no conversation yet: ?agent=<id>&project=<id> (both optional).
    {
      method: 'GET',
      path: /^\/api\/skills$/,
      async run(c, _req, url) {
        const agent = getAgent(c.db, url.searchParams.get('agent') ?? '')
        if (!agent) return { status: 404, body: { error: 'not_found' } }
        const projectId = url.searchParams.get('project')
        const project = projectId ? one<Project>(c.db, 'SELECT * FROM projects WHERE id = ?', projectId) : undefined
        return { status: 200, body: { skills: agent.provider ? skillsFor(agent.provider, project?.folder || null) : [] } }
      },
    },
    // The engine has no one-shot side-call helper (all model calls run through conversation deliveries/turns),
    // so drafting sends the prompt as a normal message into this conversation and returns { messageId, folders }
    // for the UI to pick up the agent's reply from the live event stream.
    {
      method: 'POST',
      path: /^\/api\/conversations\/([^/]+)\/skill\/draft$/,
      maxBody: 256 * 1024,
      async run(c, _req, _url, m, body) {
        const conv = getConv(c.db, m[1]!)
        if (!conv) return { status: 404, body: { error: 'not_found' } }
        const agent = getAgent(c.db, conv.agent_id)
        if (!agent) return { status: 404, body: { error: 'not_found' } }
        if (!agent.provider) return { status: 400, body: { error: 'no_ai' } }

        const hasMessages = !!one(
          c.db,
          `SELECT 1 FROM messages WHERE conversation_id = ? AND deleted_batch IS NULL
            AND author IN ('person', 'agent') AND kind = 'text' AND trim(text) <> '' LIMIT 1`,
          conv.id,
        )
        if (!hasMessages) {
          return {
            status: 400,
            body: { error: say('say.skill.noMessages') },
          }
        }

        const b = isObj(body) ? body : {}
        const previous = typeof b.previous === 'string' ? b.previous : undefined
        const feedback = typeof b.feedback === 'string' ? b.feedback : undefined
        const prompt = buildSkillDraftPrompt(
          previous !== undefined && feedback?.trim() ? { previous, feedback } : undefined, sayLang(),
        )

        const messageId = randomUUID()
        const res = c.engine.command({
          id: randomUUID(),
          type: 'message.send',
          payload: { conversationId: conv.id, messageId, text: prompt },
        })
        if ('error' in res) {
          return { status: res.error === 'closing' ? 503 : 400, body: { error: res.error } }
        }
        if (res.receipt.status === 'rejected') {
          return { status: 400, body: { error: res.receipt.error?.code ?? 'bad_request' } }
        }

        const folders = skillFolders({
          provider: agent.provider,
          home: homeOf(),
          projectRoot: projectRootOf(c, conv),
          join: path.join,
        })
        return { status: 200, body: { messageId, folders } }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/conversations\/([^/]+)\/skill\/save$/,
      maxBody: 256 * 1024,
      async run(c, _req, _url, m, body) {
        const conv = getConv(c.db, m[1]!)
        if (!conv) return { status: 404, body: { error: 'not_found' } }
        const agent = getAgent(c.db, conv.agent_id)
        if (!agent) return { status: 404, body: { error: 'not_found' } }
        if (!agent.provider) return { status: 400, body: { error: 'no_ai' } }

        const b = isObj(body) ? body : {}
        if (typeof b.content !== 'string') {
          return { status: 400, body: { error: say('say.skill.empty') } }
        }
        if (!isWhere(b.where)) {
          return { status: 400, body: { error: say('say.skill.badPlace') } }
        }
        const overwrite = b.overwrite === true

        let name: string
        try {
          name = parseSkillMd(b.content, sayLang()).name
        } catch (err) {
          if (err instanceof SkillError) return { status: err.status, body: { error: err.message } }
          throw err
        }

        const folders = skillFolders({
          provider: agent.provider,
          home: homeOf(),
          projectRoot: projectRootOf(c, conv),
          join: path.join,
        })
        const folder = folders[b.where]
        if (folder === null) {
          return { status: 400, body: { error: say('say.skill.noFolder') } }
        }

        const file = path.join(folder, name, 'SKILL.md')
        try {
          checkSkillSave(b.content, folder, file)
        } catch (err) {
          if (err instanceof SkillError) return { status: err.status, body: { error: err.message } }
          throw err
        }

        if (fs.existsSync(file) && !overwrite) {
          return {
            status: 409,
            body: { error: say('say.skill.exists', { name, folder }) },
          }
        }

        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, b.content, 'utf8')
        return { status: 200, body: { path: file, name } }
      },
    },
  ]
}

export const skillRoutes: Route[] = makeSkillRoutes()
