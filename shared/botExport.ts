// Portable bot file: persona, instructions and provider only. Accounts, keys, memory and chats never leave the machine.
import { MAX, PROVIDERS, type ProviderId } from './views.js'

export type BotExport = {
  format: 'openwizard-bot'; v: 1; name: string
  persona: { template: string; avatar: { shape: number; color: number }; expr: string; role?: string; description?: string; skills: string[] }
  instructions: string; provider: ProviderId | ''; model: string | null
}

export const MAX_SKILLS = 12
export const MAX_SKILL_CHARS = 40
/** `header`: the title over the skills list ('bots.skillsHeader'). */
export function buildInstructions(base: string, skills: readonly string[], header: string): string {
  const trimmed = base.trim()
  if (!skills.length) return trimmed
  const block = `${header}\n${skills.map((skill) => `- ${skill}`).join('\n')}`
  return trimmed ? `${trimmed}\n\n${block}` : block
}

const obj = (x: unknown): Record<string, unknown> | null => typeof x === 'object' && x !== null && !Array.isArray(x) ? x as Record<string, unknown> : null
const str = (x: unknown, max: number) => typeof x === 'string' ? x.slice(0, max) : ''
const int = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= 64 ? x : 1

function personaOf(x: unknown): BotExport['persona'] {
  const p = obj(x) ?? {}
  const av = obj(p.avatar) ?? {}
  const role = str(p.role, 80).trim()
  const description = str(p.description, 400).trim()
  return {
    template: str(p.template, 80), avatar: { shape: int(av.shape), color: int(av.color) }, expr: str(p.expr, 20) || 'feliz',
    ...(role && { role }), ...(description && { description }),
    skills: Array.isArray(p.skills) ? p.skills.filter((s): s is string => typeof s === 'string').slice(0, 12).map((s) => s.slice(0, 200)) : [],
  }
}

export function parseBotExport(json: string): BotExport | null {
  try { return readBotExport(JSON.parse(json)) } catch { return null }
}

export function readBotExport(raw: unknown): BotExport | null {
  const o = obj(raw)
  if (!o || o.format !== 'openwizard-bot' || o.v !== 1) return null
  const name = str(o.name, 80).trim()
  if (!name) return null
  const provider: ProviderId | '' = PROVIDERS.includes(o.provider as ProviderId) ? (o.provider as ProviderId) : ''
  const persona = personaOf(o.persona), instructions = str(o.instructions, 100_000)
  // What agent.create would refuse is refused here, before anything of the file is created.
  if (new TextEncoder().encode(instructions).length > MAX.instructionsBytes || JSON.stringify(persona).length > MAX.personaChars) return null
  return { format: 'openwizard-bot', v: 1, name, persona, instructions,
    provider, model: provider && typeof o.model === 'string' && o.model ? o.model.slice(0, 200) : null }
}

export function botImportTarget(bot: Pick<BotExport, 'provider' | 'model'>, ready: readonly ProviderId[]): { provider: ProviderId | ''; model: string | null } {
  return bot.provider && ready.includes(bot.provider) ? { provider: bot.provider, model: bot.model } : { provider: '', model: null }
}

export function botExportOf(a: { name: string; instructions: string; provider: ProviderId | ''; model: string | null; persona?: string | null }): BotExport {
  let persona: unknown = null
  try { persona = JSON.parse(a.persona ?? 'null') } catch { /* a bad persona exports as defaults */ }
  return { format: 'openwizard-bot', v: 1, name: a.name.trim(), persona: personaOf(persona), instructions: a.instructions, provider: a.provider, model: a.provider ? a.model || null : null }
}

// The skills list closes the instructions, in the language the bot was created in.
export const SKILLS_BLOCK = /(?:\r?\n\r?\n|^)(Suas habilidades:|Your skills:)(?:\r?\n- [^\r\n]*)*\s*$/

export const stripSkillsBlock = (instructions: string): string => instructions.replace(SKILLS_BLOCK, '').trimEnd()
