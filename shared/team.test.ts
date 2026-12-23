import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addTeamEdge,
  canDelegate,
  channelPeerNodeId,
  childrenOf,
  filterChannelPeers,
  getTeamLeaderMember,
  hasCycle,
  isLocalOwner,
  isTeamLeader,
  LOCAL_OWNER,
  memberId,
  migrateTeam,
  normalizeTeam,
  parseTeam,
  removeTeamEdge,
  resolveAgentInTeam,
  resolveTeam,
  setTeamLeader,
  unsetTeamLeader,
} from './team.js'
import type { TeamConfig } from './views.js'

test('normalizeTeam validates shape, trims model, and checks leader membership', () => {
  assert.deepEqual(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1', model: ' opus ', level: 'edits' }, { agentId: 'a2' }] }), {
    leaderId: 'a1',
    members: [
      { agentId: 'a1', model: 'opus', level: 'edits' },
      { agentId: 'a2', model: null, level: null },
    ],
  })
  assert.deepEqual(normalizeTeam({ leaderId: null, members: [] }), { leaderId: null, members: [] })
  assert.deepEqual(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1', model: '   ', level: null }] }), {
    leaderId: 'a1',
    members: [{ agentId: 'a1', model: null, level: null }],
  })
  // Rejects invalid shapes, unknown keys, duplicate agents, bad level, leader not in members.
  assert.equal(normalizeTeam(null), null)
  assert.equal(normalizeTeam([]), null)
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [] }), null)
  assert.equal(normalizeTeam({ leaderId: 'a9', members: [{ agentId: 'a1' }] }), null)
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1' }, { agentId: 'a1' }] }), null)
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1', level: 'root' }] }), null)
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1', extra: 1 }] }), null)
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1' }], extra: true }), null)
})

test('parseTeam safely handles null, empty, invalid JSON, and valid JSON', () => {
  assert.equal(parseTeam(null), null)
  assert.equal(parseTeam(undefined), null)
  assert.equal(parseTeam(''), null)
  assert.equal(parseTeam('not-json'), null)
  assert.equal(parseTeam('{"leaderId":"missing","members":[]}'), null)
  assert.deepEqual(parseTeam(JSON.stringify({ leaderId: 'b1', members: [{ agentId: 'b1', model: 'haiku', level: 'full' }] })), {
    leaderId: 'b1',
    members: [{ agentId: 'b1', model: 'haiku', level: 'full' }],
  })
})

test('resolveTeam inherits personal default when project team is null and overrides when set', () => {
  const personal: TeamConfig = { leaderId: 'b1', members: [{ agentId: 'b1', model: 'opus', level: 'edits' }] }
  const project: TeamConfig = { leaderId: 'b2', members: [{ agentId: 'b2', model: 'haiku', level: 'full' }] }

  assert.deepEqual(resolveTeam(null, personal), { team: personal, inherited: true })
  assert.deepEqual(resolveTeam(undefined, null), { team: { leaderId: null, members: [], edges: [] }, inherited: true })
  assert.deepEqual(resolveTeam(project, personal), { team: project, inherited: false })
})

test('resolveAgentInTeam applies personal default, project inheritance, project override, and conversation model precedence', () => {
  const agentA = { id: 'a1', model: 'sonnet', level: 'ask' as const }
  const agentB = { id: 'a2', model: 'sonnet', level: 'ask' as const }
  const personal: TeamConfig = {
    leaderId: 'a1',
    members: [
      { agentId: 'a1', model: 'opus', level: 'edits' },
      { agentId: 'a2', model: 'haiku', level: 'full' },
    ],
  }
  const projOverride: TeamConfig = {
    leaderId: 'a1',
    members: [{ agentId: 'a1', model: null, level: 'full' }],
  }

  // Outside a project: personal default applies.
  assert.deepEqual(resolveAgentInTeam(agentA, null, null, personal), {
    provider: null,
    accountId: null,
    model: 'opus',
    level: 'edits',
    member: personal.members[0]!,
  })

  // Inside a project without override: inherits personal default.
  assert.deepEqual(resolveAgentInTeam(agentA, 'p1', null, personal), {
    provider: null,
    accountId: null,
    model: 'opus',
    level: 'edits',
    member: personal.members[0]!,
  })

  // Inside a project with override: overrides level, inherits unspecified model from personal default.
  assert.deepEqual(resolveAgentInTeam(agentA, 'p1', projOverride, personal), {
    provider: null,
    accountId: null,
    model: 'opus',
    level: 'full',
    member: projOverride.members[0]!,
  })

  // Agent excluded from overridden project team falls back to agent's own model and level.
  assert.deepEqual(resolveAgentInTeam(agentB, 'p1', projOverride, personal), {
    provider: null,
    accountId: null,
    model: 'sonnet',
    level: 'ask',
    member: null,
  })

  // Conversation-level model override takes precedence over team model.
  assert.deepEqual(resolveAgentInTeam(agentA, 'p1', projOverride, personal, 'haiku'), {
    provider: null,
    accountId: null,
    model: 'haiku',
    level: 'full',
    member: projOverride.members[0]!,
  })
})

test('resolveAgentInTeam resolves member provider and accountId without leaking another provider account', () => {
  const agent = { id: 'a1', provider: 'claude' as const, accountId: 'acc-claude-1', model: 'sonnet', level: 'ask' as const }
  const personal: TeamConfig = {
    leaderId: 'a1',
    members: [{ agentId: 'a1', provider: 'codex', accountId: 'acc-codex-1', model: 'gpt-5', level: 'edits' }],
  }
  const projSameProvider: TeamConfig = {
    leaderId: 'a1',
    members: [{ agentId: 'a1', provider: 'codex', model: null, level: null }],
  }
  const projOtherProvider: TeamConfig = {
    leaderId: 'a1',
    members: [{ agentId: 'a1', provider: 'gemini', model: null, level: null }],
  }
  const projAccountOnly: TeamConfig = {
    leaderId: 'a1',
    members: [{ agentId: 'a1', accountId: 'acc-claude-2', model: null, level: null }],
  }

  // Personal team overrides provider and accountId.
  assert.deepEqual(resolveAgentInTeam(agent, null, null, personal), {
    provider: 'codex',
    accountId: 'acc-codex-1',
    model: 'gpt-5',
    level: 'edits',
    member: personal.members[0]!,
  })

  // Project team keeps same provider: inherits personal team's accountId for that provider.
  assert.deepEqual(resolveAgentInTeam(agent, 'p1', projSameProvider, personal), {
    provider: 'codex',
    accountId: 'acc-codex-1',
    model: 'gpt-5',
    level: 'edits',
    member: projSameProvider.members[0]!,
  })

  // Project team switches provider: does not inherit codex or claude accountId.
  assert.deepEqual(resolveAgentInTeam(agent, 'p1', projOtherProvider, personal), {
    provider: 'gemini',
    accountId: null,
    model: null,
    level: 'edits',
    member: projOtherProvider.members[0]!,
  })

  // Project team sets only accountId (no personal team): keeps agent provider and uses member accountId.
  assert.deepEqual(resolveAgentInTeam(agent, 'p1', projAccountOnly, null), {
    provider: 'claude',
    accountId: 'acc-claude-2',
    model: 'sonnet',
    level: 'ask',
    member: projAccountOnly.members[0]!,
  })
})

test('two members sharing an agent: each node resolves its own AI, and a chat with no node is no member', () => {
  const claude = { id: 'claude', provider: 'claude' as const, accountId: null, model: 'sonnet', level: 'ask' as const }
  const team: TeamConfig = { leaderId: 'n3', edges: [{ from: 'n3', to: 'n1' }, { from: 'n3', to: 'n2' }], members: [
    { id: 'n1', agentId: 'claude', model: 'haiku' }, { id: 'n2', agentId: 'claude', provider: 'codex' }, { id: 'n3', agentId: 'claude', model: 'opus' }] }
  const ai = (node?: string) => { const r = resolveAgentInTeam(claude, 'p1', team, null, null, null, node); return [r.provider, r.model] }
  assert.deepEqual([ai('n1'), ai('n2'), ai('n3'), ai()], [['claude', 'haiku'], ['codex', null], ['claude', 'opus'], ['claude', 'sonnet']])
  assert.equal(channelPeerNodeId({ agentId: 'claude' }, team), null)
  assert.equal(channelPeerNodeId({ agentId: 'other', channel: '{"node":"n2"}' }, team), null, 'the chat was handed to another agent')
  assert.equal(channelPeerNodeId({ agentId: 'claude', channel: '{"worker_of":"c1","node":"n2"}' }, team), 'n2')
})

test('normalizeTeam keeps a name and an icon of the list, and refuses anything else there', () => {
  const base = { leaderId: null, members: [{ agentId: 'a1' }] }
  const team = normalizeTeam({ ...base, name: ' Produto ', icon: 'product' })!
  assert.deepEqual([team.name, team.icon], ['Produto', 'product'])
  assert.deepEqual([migrateTeam(team).name, setTeamLeader(team, { agentId: 'a1' }).icon], ['Produto', 'product'])
  assert.deepEqual(Object.keys(normalizeTeam({ ...base, name: '  ' })!), ['leaderId', 'members'])
  for (const bad of [{ name: 'x'.repeat(81) }, { name: 3 }, { icon: 'rocket.png' }, { icon: null }]) assert.equal(normalizeTeam({ ...base, ...bad }), null)
})

test('normalizeTeam validates optional role and owner fields and preserves backward compatibility', () => {
  assert.deepEqual(
    normalizeTeam({
      leaderId: 'a1',
      members: [
        { agentId: 'a1', role: '  Revisor de código  ', owner: ' local ' },
        { agentId: 'a2', role: '   ', owner: 'Clara' },
      ],
    }),
    {
      leaderId: 'a1',
      members: [
        { agentId: 'a1', model: null, level: null, role: 'Revisor de código', owner: LOCAL_OWNER },
        { agentId: 'a2', model: null, level: null, owner: 'Clara' },
      ],
    },
  )
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1', role: 123 }] }), null)
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1', role: 'x'.repeat(121) }] }), null)
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1', owner: 42 }] }), null)
  assert.equal(normalizeTeam({ leaderId: 'a1', members: [{ agentId: 'a1', owner: 'x'.repeat(121) }] }), null)
  assert.equal(isLocalOwner(undefined), true)
  assert.equal(isLocalOwner(null), true)
  assert.equal(isLocalOwner(LOCAL_OWNER), true)
  assert.equal(isLocalOwner('Clara'), false)
})

test('org chart allows multiple members with the same provider and model via distinct node ids', () => {
  const raw = {
    leaderId: 'lead',
    members: [
      { id: 'lead', agentId: 'claude', name: 'Líder', provider: 'claude', model: 'opus', level: 'full' },
      { id: 'c1', agentId: 'claude', name: 'Claude 1', provider: 'claude', model: 'sonnet', level: 'edits' },
      { id: 'c2', agentId: 'claude', name: 'Claude 2', provider: 'claude', model: 'sonnet', level: 'edits' },
      { id: 'bot1', agentId: 'bot-theo', name: 'Theo', model: null, level: null },
    ],
    edges: [
      { from: 'lead', to: 'c1' },
      { from: 'lead', to: 'c2' },
      { from: 'c1', to: 'bot1' },
    ],
    layout: { lead: { x: 0, y: 40 }, c1: { x: -120, y: 240 } },
  }
  const norm = normalizeTeam(raw)
  assert.ok(norm)
  assert.equal(norm.members.length, 4)
  assert.deepEqual(childrenOf(norm, 'lead'), ['c1', 'c2'])
  assert.deepEqual(childrenOf(norm, 'c1'), ['bot1'])
  assert.equal(canDelegate(norm, 'lead', 'c1'), true)
  assert.equal(canDelegate(norm, 'lead', 'bot1'), false)
  assert.equal(canDelegate(norm, 'c1', 'bot1'), true)
})

test('org chart refuses cycles and self-loops on normalizeTeam and addTeamEdge', () => {
  assert.equal(hasCycle([{ from: 'a', to: 'a' }]), true)
  assert.equal(hasCycle([{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]), true)
  assert.equal(hasCycle([{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'a' }]), true)
  assert.equal(hasCycle([{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }, { from: 'b', to: 'd' }, { from: 'c', to: 'd' }]), false)

  // normalizeTeam rejects cyclic graphs
  assert.equal(normalizeTeam({
    leaderId: 'a',
    members: [{ id: 'a', agentId: 'claude' }, { id: 'b', agentId: 'claude' }],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }],
  }), null)

  // addTeamEdge refuses cycles and duplicates, removeTeamEdge drops edges
  const base: TeamConfig = {
    leaderId: 'a',
    members: [{ id: 'a', agentId: 'claude' }, { id: 'b', agentId: 'claude' }, { id: 'c', agentId: 'claude' }],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
  }
  assert.equal(addTeamEdge(base, 'c', 'a'), null)
  assert.equal(addTeamEdge(base, 'a', 'b'), null)
  assert.equal(addTeamEdge(base, 'a', 'a'), null)
  const withShortcut = addTeamEdge(base, 'a', 'c')
  assert.ok(withShortcut)
  assert.deepEqual(childrenOf(withShortcut, 'a'), ['b', 'c'])
  const removed = removeTeamEdge(withShortcut, 'a', 'c')
  assert.deepEqual(childrenOf(removed, 'a'), ['b'])
})

test('migrateTeam turns a legacy flat team into nodes and edges without losing fields', () => {
  const legacy: TeamConfig = {
    leaderId: 'a1',
    members: [
      { agentId: 'a1', model: 'opus', level: 'full', role: 'Arquiteto', owner: 'local' },
      { agentId: 'a2', model: 'sonnet', level: 'edits', role: 'Revisor', owner: 'Clara' },
      { agentId: 'a3', model: null, level: null },
    ],
  }
  const migrated = migrateTeam(legacy)
  assert.equal(migrated.leaderId, 'a1')
  assert.deepEqual(migrated.members.map(memberId), ['a1', 'a2', 'a3'])
  assert.equal(migrated.members[0]?.role, 'Arquiteto')
  assert.equal(migrated.members[1]?.owner, 'Clara')
  assert.deepEqual(migrated.edges, [
    { from: 'a1', to: 'a2' },
    { from: 'a1', to: 'a3' },
  ])
})

test('filterChannelPeers restricts channel delegation to direct org-chart children', () => {
  const team: TeamConfig = {
    leaderId: 'lead',
    members: [
      { id: 'lead', agentId: 'claude' },
      { id: 'mid', agentId: 'claude' },
      { id: 'leaf', agentId: 'bot-1' },
    ],
    edges: [
      { from: 'lead', to: 'mid' },
      { from: 'mid', to: 'leaf' },
    ],
  }
  const leadConv = { id: 'c-lead', agentId: 'claude', channel: JSON.stringify({ name: 'ops', members: ['c-mid', 'c-leaf'], node: 'lead' }) }
  const midConv = { id: 'c-mid', agentId: 'claude', channel: JSON.stringify({ of: 'c-lead', node: 'mid' }) }
  const leafConv = { id: 'c-leaf', agentId: 'bot-1', channel: JSON.stringify({ of: 'c-lead', node: 'leaf' }) }
  const unrelated = { id: 'c-other', agentId: 'claude', channel: null }

  assert.deepEqual(
    filterChannelPeers(leadConv, [midConv, leafConv, unrelated], team).map((c) => c.id),
    ['c-mid', 'c-other'],
  )
  assert.deepEqual(
    filterChannelPeers(midConv, [leadConv, leafConv], team).map((c) => c.id),
    ['c-leaf'],
  )
  assert.deepEqual(
    filterChannelPeers(leafConv, [leadConv, midConv], team).map((c) => c.id),
    [],
  )
})

test('single-leader rule: setTeamLeader moves role from previous leader to a bot and unsetTeamLeader clears it', () => {
  const initial: TeamConfig = {
    leaderId: 'claude',
    members: [
      { id: 'claude', agentId: 'claude', model: null, level: null },
      { id: 'bot-a', agentId: 'bot-a', name: 'Theo', model: null, level: null },
    ],
    edges: [{ from: 'claude', to: 'bot-a' }],
  }

  assert.equal(isTeamLeader(initial, 'claude'), true)
  assert.equal(isTeamLeader(initial, 'bot-a'), false)
  assert.equal(getTeamLeaderMember(initial)?.agentId, 'claude')

  // Move leadership to bot-a: old leader loses the role, only bot-a is leader.
  const moved = setTeamLeader(initial, { agentId: 'bot-a' })
  assert.equal(moved.leaderId, 'bot-a')
  assert.equal(isTeamLeader(moved, 'bot-a'), true)
  assert.equal(isTeamLeader(moved, 'claude'), false)
  assert.equal(moved.members.filter((m) => memberId(m) === moved.leaderId).length, 1)

  // Making a bot not yet in members leader adds it and moves the role from bot-a.
  const added = setTeamLeader(moved, { agentId: 'bot-b', name: 'Luna' })
  assert.equal(added.leaderId, 'bot-b')
  assert.equal(isTeamLeader(added, 'bot-b'), true)
  assert.equal(isTeamLeader(added, 'bot-a'), false)
  assert.equal(added.members.length, 3)

  // The links follow: the new leader delegates to whom the old one did, and to it.
  assert.deepEqual([moved.edges, childrenOf(added, 'bot-b')], [[{ from: 'bot-a', to: 'claude' }], ['bot-a', 'claude']])
  const deep: TeamConfig = { leaderId: 'a', members: ['a', 'b', 'c', 'd'].map((id) => ({ id, agentId: id })), layout: { a: { x: 0, y: 0 }, c: { x: 5, y: 9 } },
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'd' }] }
  const led = { edges: [{ from: 'c', to: 'a' }, { from: 'c', to: 'b' }, { from: 'c', to: 'd' }], layout: { a: { x: 5, y: 9 }, c: { x: 0, y: 0 } } }
  for (const from of [deep, { ...deep, leaderId: null }]) {
    const next = setTeamLeader(from, { nodeId: 'c', agentId: 'c' })
    assert.deepEqual({ edges: next.edges, layout: next.layout }, led)
    assert.ok(normalizeTeam(next))
  }

  // Reverse action: unsetTeamLeader clears leadership without picking another leader.
  const cleared = unsetTeamLeader(added, { agentId: 'bot-b' })
  assert.equal(cleared.leaderId, null)
  assert.equal(isTeamLeader(cleared, 'bot-b'), false)
  assert.equal(getTeamLeaderMember(cleared), null)
  assert.ok(normalizeTeam(cleared))
})
