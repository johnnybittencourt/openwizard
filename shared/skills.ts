// Pure helpers for "Criar skill a partir desta conversa": cleaning model replies,
// hand-parsed SKILL.md frontmatter validation, target folder mapping and drafting prompt.
import { format, type Lang } from './i18n/index.js'
import type { ProviderId } from './views.js'

export type SkillWhere = 'project' | 'personal'
export type SkillFolders = { readonly personal: string; readonly project: string | null }
export type ParsedSkill = { readonly name: string; readonly description: string }

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

export class SkillError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
    this.name = 'SkillError'
  }
}

/** The model may wrap the file in a code fence; the file itself must start with its frontmatter. */
export function cleanSkillReply(reply: string): string {
  let text = reply.trim()
  const fence = /^```[\w-]*\r?\n([\s\S]*?)\r?\n```$/.exec(text)
  if (fence) text = (fence[1] ?? '').trim()
  return `${text}\n`
}

function parseScalar(raw: string, lang: Lang): string {
  const v = raw.trim()
  if (v.length === 0) return ''
  if (v.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(v)
      if (typeof parsed !== 'string') throw new SkillError(format(lang, 'say.skill.yaml'), 400)
      return parsed
    } catch {
      throw new SkillError(format(lang, 'say.skill.yaml'), 400)
    }
  }
  if (v.startsWith("'")) {
    if (!/^'([^']|'')*'$/.test(v)) throw new SkillError(format(lang, 'say.skill.yaml'), 400)
    return v.slice(1, -1).replace(/''/g, "'")
  }
  if (/^[\[\]{}]/.test(v)) throw new SkillError(format(lang, 'say.skill.yaml'), 400)
  return v
}

function parseFrontmatter(block: string, lang: Lang = 'pt-BR'): Record<string, string> {
  const lines = block.split(/\r?\n/)
  const out: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (!line.trim() || /^\s*#/.test(line)) continue
    const match = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line)
    if (!match) throw new SkillError(format(lang, 'say.skill.yaml'), 400)
    const key = match[1] ?? ''
    const rest = (match[2] ?? '').trim()
    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const folded = rest.startsWith('>')
      const parts: string[] = []
      while (i + 1 < lines.length) {
        const next = lines[i + 1] ?? ''
        if (next.trim() === '') {
          parts.push('')
          i++
        } else if (/^[\t ]+/.test(next)) {
          parts.push(next.trim())
          i++
        } else {
          break
        }
      }
      out[key] = folded ? parts.filter(Boolean).join(' ') : parts.join('\n').trim()
    } else {
      out[key] = parseScalar(rest, lang)
    }
  }
  return out
}

/** Returns the skill's name and description, or throws a 400 SkillError explaining what is missing. */
export function parseSkillMd(content: string, lang: Lang = 'pt-BR'): ParsedSkill {
  const match = FRONTMATTER.exec(content)
  if (!match) throw new SkillError(format(lang, 'say.skill.start'), 400)
  const record = parseFrontmatter(match[1] ?? '', lang)
  const name = (record.name ?? '').trim()
  const description = (record.description ?? '').trim()
  if (!SKILL_NAME.test(name)) {
    throw new SkillError(format(lang, 'say.skill.name'), 400)
  }
  if (description.length === 0) {
    throw new SkillError(format(lang, 'say.skill.description'), 400)
  }
  if (content.slice(match[0].length).trim().length === 0) {
    throw new SkillError(format(lang, 'say.skill.steps'), 400)
  }
  return { name, description }
}

/** One skill found in a skills folder, for the composer's slash and $ menus. */
export type SkillEntry = { readonly name: string; readonly description: string; readonly scope: SkillWhere; readonly path: string }

/** The listing's lenient read of a SKILL.md: a missing or broken frontmatter falls back to the folder name.
 *  `user-invocable: false` marks a skill only the agent starts (kept out of the menus). */
export function readSkillHeader(content: string, folderName: string): { name: string; description: string; userInvocable: boolean } {
  const match = FRONTMATTER.exec(content)
  let record: Record<string, string> = {}
  try {
    record = match ? parseFrontmatter(match[1] ?? '') : {}
  } catch {} // broken YAML: the folder name still lists it
  return {
    name: (record.name ?? '').trim() || folderName,
    description: (record.description ?? '').trim(),
    userInvocable: (record['user-invocable'] ?? '').trim().toLowerCase() !== 'false',
  }
}

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  const head = base.replace(/[\\/]+$/, '')
  const tail = parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, '')).filter(Boolean)
  return [head, ...tail].join(sep)
}

/** Claude reads `.claude/skills`; every other provider reads `.agents/skills`. */
export function skillFolders(input: {
  readonly provider: ProviderId
  readonly home: string
  readonly projectRoot: string | null
  readonly join?: (...parts: string[]) => string
}): SkillFolders {
  const dir = input.provider === 'claude' ? '.claude' : '.agents'
  const j = input.join ?? joinPath
  return {
    personal: j(input.home, dir, 'skills'),
    project: input.projectRoot ? j(input.projectRoot, dir, 'skills') : null,
  }
}

/** The request sent to the conversation's own agent to draft or revise a SKILL.md, in the app's language. */
export function buildSkillDraftPrompt(input?: {
  readonly previous?: string
  readonly feedback?: string
}, lang: Lang = 'pt-BR'): string {
  const rules = format(lang, 'say.skill.write')
  if (input?.previous !== undefined && input.feedback?.trim()) {
    return [
      rules,
      `${format(lang, 'say.skill.draft')}\n<draft>\n${input.previous}\n</draft>`,
      `${format(lang, 'say.skill.feedback')}\n<feedback>\n${input.feedback.trim()}\n</feedback>`,
      format(lang, 'say.skill.revise'),
    ].join('\n\n')
  }
  return rules
}
