// Gallery of ready-made teams: library bots and plain AIs. Which AI each one uses is always the person's choice.
import type { Key } from '../../shared/i18n/index.js'
import type { TeamExport, TeamExportMember } from '../../shared/teamExport.js'
import type { TeamIconId } from '../../shared/views.js'
import { templateBot, type BotTemplate } from './botTemplates.js'

/** A library bot, or a plain AI with a short role. */
export type TeamTemplateMember = BotTemplate['id'] | { name: Key; role: Key }
export type TeamTemplate = { id: string; name: Key; icon: TeamIconId; description: Key; leader: TeamTemplateMember; members: readonly TeamTemplateMember[] }

export const TEAM_TEMPLATES: readonly TeamTemplate[] = [
  { id: 'dev', name: 'teams.dev.name', icon: 'code', description: 'teams.dev.desc',
    leader: { name: 'teams.dev.lead', role: 'teams.dev.leadRole' }, members: ['reviewer', 'qa'] },
  { id: 'product', name: 'teams.product.name', icon: 'product', description: 'teams.product.desc', leader: 'pm', members: ['jira', 'writer'] },
  { id: 'content', name: 'teams.content.name', icon: 'writing', description: 'teams.content.desc',
    leader: 'writer', members: ['researcher', { name: 'teams.content.review', role: 'teams.content.reviewRole' }] },
  { id: 'data', name: 'teams.data.name', icon: 'data', description: 'teams.data.desc',
    leader: { name: 'teams.data.lead', role: 'teams.data.leadRole' }, members: ['data', 'writer'] },
  { id: 'support', name: 'teams.support.name', icon: 'support', description: 'teams.support.desc', leader: 'support', members: ['researcher', 'writer'] },
  { id: 'second', name: 'teams.second.name', icon: 'compare', description: 'teams.second.desc',
    leader: { name: 'teams.second.lead', role: 'teams.second.leadRole' },
    members: [{ name: 'teams.second.a', role: 'teams.second.role' }, { name: 'teams.second.b', role: 'teams.second.role' }] },
]

export function teamOfTemplate(tpl: TeamTemplate, t: (key: Key) => string): TeamExport {
  const members = [tpl.leader, ...tpl.members].map((m, i): TeamExportMember => ({ key: `m${i + 1}`, provider: '', model: null,
    ...(typeof m === 'string' ? { name: '', role: '', bot: templateBot(m, t) } : { name: t(m.name), role: t(m.role) }) }))
  return { format: 'openwizard-team', v: 1, name: t(tpl.name), icon: tpl.icon, leader: 'm1', members,
    edges: members.slice(1).map((m) => ({ from: 'm1', to: m.key })) }
}
