// Gallery of ready-made bot templates. Their texts live in shared/i18n/e5/library.ts, in both languages; a bot keeps the text it was created with.
import { botExportOf, type BotExport } from '../../shared/botExport.js'
import type { Key } from '../../shared/i18n/index.js'

type T = (key: Key) => string

const TEMPLATES = [
  { id: 'support', avatar: { shape: 5, color: 2 } },
  { id: 'reviewer', avatar: { shape: 6, color: 5 } },
  { id: 'researcher', avatar: { shape: 8, color: 1 } },
  { id: 'pm', avatar: { shape: 3, color: 3 } },
  { id: 'dev', avatar: { shape: 9, color: 6 } },
  { id: 'writer', avatar: { shape: 2, color: 4 } },
  { id: 'data', avatar: { shape: 7, color: 7 } },
  { id: 'qa', avatar: { shape: 4, color: 8 } },
  { id: 'jira', avatar: { shape: 1, color: 3 } },
] as const

export type BotTemplate = {
  id: (typeof TEMPLATES)[number]['id']
  name: string
  role: string
  description: string
  instructions: string
  skills: string[]
  suggestions: string[]
  avatar: { shape: number; color: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 }
}

/** The library in the person's language. */
export const botTemplates = (t: T): BotTemplate[] => TEMPLATES.map(({ id, avatar }) => ({
  id,
  avatar,
  name: t(`bots.tpl.${id}.name`),
  role: t(`teams.role.${id}`),
  description: t(`bots.tpl.${id}.desc`),
  instructions: t(`bots.tpl.${id}.instructions`),
  skills: t(`bots.tpl.${id}.skills`).split('\n'),
  suggestions: t(`bots.tpl.${id}.suggestions`).split('\n'),
}))

/** The library bot a persona came from; undefined when it is not one. */
export const botTemplate = (t: T, id: string): BotTemplate | undefined => botTemplates(t).find((tpl) => tpl.id === id)

/** `header`: the title over the skills list ('bots.skillsHeader'). */
export function buildInstructions(base: string, skills: readonly string[], header: string): string {
  const trimmed = base.trim()
  if (!skills.length) return trimmed
  const block = `${header}\n${skills.map((skill) => `- ${skill}`).join('\n')}`
  return trimmed ? `${trimmed}\n\n${block}` : block
}

/** A library bot as the bot file describes one: ready to create, with no AI chosen. */
export function templateBot(id: BotTemplate['id'], t: T): BotExport {
  const { name, role, description, skills, avatar, instructions } = botTemplate(t, id)!
  return botExportOf({ name, instructions: buildInstructions(instructions, skills, t('bots.skillsHeader')), provider: '', model: null,
    persona: JSON.stringify({ template: id, avatar, expr: 'feliz', skills, role, description }) })
}
