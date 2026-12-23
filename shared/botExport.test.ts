import assert from 'node:assert/strict'
import { it } from 'node:test'
import { botExportOf, botImportTarget, parseBotExport } from './botExport.js'
import { normalizeTeam } from './team.js'
import { botAlreadyHere, parseTeamExport, teamExportOf, teamOfExport } from './teamExport.js'
import type { TeamConfig } from './views.js'

const agent = {
  id: 'a1', name: 'Revisor', instructions: 'Review diffs.', provider: 'claude' as const, model: 'haiku', accountId: 'acc-1',
  apiKeyEnv: 'SECRET_ENV', persona: JSON.stringify({ template: 'reviewer', avatar: { shape: 2, color: 3 }, expr: 'focado', role: 'QA', skills: ['diffs'], memory: 'x' }),
}

it('botExportOf round-trips through parseBotExport without accounts, keys or memory', () => {
  const out = botExportOf(agent)
  const back = parseBotExport(JSON.stringify(out))
  assert.deepEqual(back, out)
  assert.equal(back?.name, 'Revisor')
  assert.deepEqual(back?.persona, { template: 'reviewer', avatar: { shape: 2, color: 3 }, expr: 'focado', role: 'QA', skills: ['diffs'] })
  const flat = JSON.stringify(back)
  for (const k of ['accountId', 'apiKey', 'memory', 'conversations', 'acc-1', 'SECRET_ENV']) assert.ok(!flat.includes(k), k)
})

it('parseBotExport rejects wrong format, version, provider or junk and strips unknown keys', () => {
  const good = botExportOf(agent)
  assert.equal(parseBotExport('not json'), null)
  assert.equal(parseBotExport(JSON.stringify({ ...good, format: 'other' })), null)
  assert.equal(parseBotExport(JSON.stringify({ ...good, v: 2 })), null)
  assert.equal(parseBotExport(JSON.stringify({ ...good, provider: 'nope' }))?.provider, '')
  assert.equal(parseBotExport(JSON.stringify({ ...good, name: ' ' })), null)
  const dirty = parseBotExport(JSON.stringify({ ...good, accountId: 'x', apiKey: 'k', memory: 'm', conversations: [1],
    persona: { ...good.persona, memory: 'm' } }))
  assert.deepEqual(dirty, good)
})

it('botImportTarget keeps the file provider only when it is ready here; otherwise the bot comes with no AI', () => {
  const bot = botExportOf(agent)
  assert.deepEqual(botImportTarget(bot, ['claude', 'codex']), { provider: 'claude', model: 'haiku' })
  assert.deepEqual(botImportTarget(bot, ['codex']), { provider: '', model: null })
  assert.deepEqual(botImportTarget(parseBotExport(JSON.stringify({ ...bot, provider: '' }))!, ['claude']), { provider: '', model: null })
})

const agents = [
  { ...agent, archived: false },
  { id: 'claude', name: 'Claude', instructions: '', provider: 'claude' as const, model: 'sonnet', archived: false },
  { id: 'guest', name: 'De outra pessoa', instructions: 'secret', provider: 'codex' as const, model: null, persona: '{}', archived: false, peer: { personId: 'p', name: 'Bia', online: true } as never },
]
const team: TeamConfig = { leaderId: 'n1', name: 'Dupla', icon: 'compare', members: [
  { id: 'n1', agentId: 'claude', name: 'Quem compara', role: 'Compara', model: 'opus', accountId: 'acc-1', level: 'full', owner: 'local' },
  { id: 'a1', agentId: 'a1', provider: 'codex', accountId: 'acc-2', model: 'gpt-5' },
  { id: 'n3', agentId: 'guest' }], edges: [{ from: 'n1', to: 'a1' }, { from: 'n1', to: 'n3' }], layout: { n1: { x: 1, y: 2 } } }

it('a team file round-trips: bots, roles, links, icon and AIs; no accounts, levels, ids or guests', () => {
  const out = teamExportOf(team, agents, 'x')
  assert.deepEqual(parseTeamExport(JSON.stringify(out)), out)
  assert.deepEqual([out.name, out.icon, out.leader, out.edges], ['Dupla', 'compare', 'm1', [{ from: 'm1', to: 'm2' }]])
  assert.deepEqual(out.members.map((m) => [m.name, m.role, m.provider, m.model, m.bot?.name]),
    [['Quem compara', 'Compara', 'claude', 'opus', undefined], ['', '', 'codex', 'gpt-5', 'Revisor']])
  const gone = teamExportOf(team, agents.map((a) => ({ ...a, archived: a.id === 'a1' })), 'x')
  assert.deepEqual([gone.members.length, gone.edges], [1, []], 'a deleted bot stays behind')
  const flat = JSON.stringify(out)
  for (const k of ['accountId', 'acc-', 'level', 'owner', 'SECRET_ENV', 'memory', 'De outra pessoa', 'secret']) assert.ok(!flat.includes(k), k)
})

it('parseTeamExport refuses broken files and drops what it does not know', () => {
  const good = teamExportOf(team, agents, 'x')
  const parse = (patch: object) => parseTeamExport(JSON.stringify({ ...good, ...patch }))
  const m = good.members
  for (const bad of [{ format: 'openwizard-bot' }, { v: 2 }, { name: ' ' }, { members: [] }, { members: [m[0], m[0]] }, { leader: 'nope' }, { edges: [{ from: 'm1', to: 'x' }] },
    { edges: [{ from: 'm1', to: 'm2' }, { from: 'm2', to: 'm1' }] }, { members: [m[0], { ...m[1], bot: { name: 'x' } }] }]) assert.equal(parse(bad), null, JSON.stringify(bad))
  assert.equal(parseTeamExport('nope'), null)
  assert.deepEqual(parse({ secret: 1, members: m.map((x) => ({ ...x, accountId: 'a', level: 'full' })) }), good)
  // What creating the bot would refuse is refused with the file, before any other bot of it exists.
  const bot = m[1]!.bot!
  for (const big of [{ instructions: 'é'.repeat(4_097) }, { persona: { ...bot.persona, skills: Array(12).fill('x'.repeat(200)) } }])
    assert.equal(parse({ members: [m[0], { ...m[1], bot: { ...bot, ...big } }] }), null)
  assert.equal(parse({ icon: '<svg>' })!.icon, undefined)
  assert.equal(parse({ members: [{ ...m[0], provider: 'nope' }, m[1]] })!.members[0]!.provider, '')
})

it('adding a team reuses the bots already here and gives each member its own node and AI', () => {
  const file = teamExportOf(team, agents, 'x')
  const bot = file.members[1]!.bot!
  assert.equal(botAlreadyHere(bot, agents, false)?.id, 'a1')
  const edited = { ...bot, instructions: 'other' }
  assert.equal(botAlreadyHere(edited, agents, false), undefined, 'a file brings its own version')
  assert.equal(botAlreadyHere(edited, agents, true)?.id, 'a1', 'the library reuses the edited bot')
  assert.equal(botAlreadyHere(bot, agents.map((a) => ({ ...a, archived: true })), true), undefined)
  let n = 0
  const saved = teamOfExport({ ...file, members: [...file.members, { key: 'm9', name: 'Outra', role: '', provider: '', model: null }] },
    new Map([['m1', 'claude'], ['m2', 'a1'], ['m9', 'claude']]),
    new Map([['m1', { provider: 'claude' as const, accountId: 'acc', model: 'opus' }], ['m2', { provider: '' as const, accountId: 'x', model: 'y' }]]), () => `n${++n}`)
  assert.deepEqual(normalizeTeam(saved), saved)
  assert.deepEqual([saved.leaderId, saved.name, saved.icon, saved.edges], ['n1', 'Dupla', 'compare', [{ from: 'n1', to: 'a1' }]])
  assert.deepEqual(saved.members.map((m) => [m.id, m.agentId, m.provider, m.accountId, m.model]),
    [['n1', 'claude', 'claude', 'acc', 'opus'], ['a1', 'a1', undefined, undefined, null], ['n2', 'claude', undefined, undefined, null]])
})
