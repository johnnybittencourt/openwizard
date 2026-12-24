// What a bot is told about itself, pure: identity, tools, SOUL, fenced memory and rules (shape of the reference buildBotPreamble).
import { createHash } from 'node:crypto'
import { format, type Lang } from '../shared/i18n/index.js'

export const BOT_TOOLS = ['list_chats', 'read_chat', 'search_chats', 'send_to_chat', 'ask_chat', 'task_status'] as const
export const BOT_MEMORY_LINES = 40
const INDEX_ROWS = 20

/** Text between markers it cannot close. */
function fence(text: string): string {
  const n = Math.max(3, ...[...text.matchAll(/>+/g)].map((m) => m[0].length + 1))
  return `${'<'.repeat(n)}\n${text}\n${'>'.repeat(n)}`
}

export function buildBotPreamble(a: { name: string; project: string; path: string; tools: readonly string[]; role?: string
  instructions: string; memory: string; lang: Lang; others?: readonly string[]
  leads?: boolean /* has team members to hand work to with delegate_task */
  lent?: boolean /* a guest's: it runs on their machine with no tools */
  own?: boolean /* the chat is its own, not one it was called into */ }): { text: string; hash: string } {
  const t = (k: Parameters<typeof format>[1], v?: Record<string, string | number>) => format(a.lang, k, v)
  const tools = a.tools.map((n) => t(`bot.tool.${n}` as Parameters<typeof format>[1]))
  const memory = a.memory.trim().split('\n').slice(0, BOT_MEMORY_LINES).join('\n')
  const soul = [a.role && t('bot.role', { role: a.role }), a.instructions.trim()].filter(Boolean).join('\n') || t('bot.empty')
  const rules = [t('bot.rule.final'), t(a.own ? 'bot.rule.own' : 'bot.rule.once'), ...(a.lent ? [] : [t('bot.rule.read')]), t('bot.rule.stay', { project: a.project }),
    t('bot.rule.handoff', { delegate: t(a.leads ? 'bot.rule.delegate' : 'bot.rule.noDelegate') }), ...(a.lent ? [] : [t('bot.rule.memory')])]
  const head = [t('bot.identity', { name: a.name, project: a.project, path: a.path }),
    a.others?.length ? t('bot.others', { names: a.others.map((n) => `@${n}`).join(', ') }) : ''].filter(Boolean).join('\n')
  const text = [
    head,
    `## ${t('bot.tools')}\n\n${[t(a.lent ? 'bot.toolsLent' : 'bot.toolsOwn'), ...tools, t(a.leads ? 'bot.toolsLead' : 'bot.toolsDiscipline')].map((l) => `- ${l}`).join('\n')}`,
    `## ${t('bot.soul')}\n\n${soul}`,
    `## ${t('bot.memory')}\n\n${fence(memory || t('bot.empty'))}`,
    `## ${t('bot.rules')}\n\n${rules.map((l) => `- ${l}`).join('\n')}`,
  ].join('\n\n')
  return { text, hash: createHash('sha1').update(text).digest('hex') }
}

/** Current chat plus other chats of the project, newest first, so a bot can read_chat without a list_chats round trip. */
export function projectIndex(
  rows: { id: string; title: string; agent: string; at: number }[],
  lang: Lang,
  here: { id: string; title: string },
): string {
  const head = format(lang, 'bot.here', { title: here.title || '…', id: here.id })
  if (!rows.length) return head
  const line = (r: (typeof rows)[number]) =>
    `- ${r.id} · ${r.title || '…'} · ${r.agent} · ${new Date(r.at).toISOString().slice(0, 16).replace('T', ' ')}`
  return `${head}\n${format(lang, 'bot.index')}\n${rows.slice(0, INDEX_ROWS).map(line).join('\n')}`
}
