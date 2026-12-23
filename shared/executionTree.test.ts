import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptyConv, type Conv } from './chat/reduce.js'
import { buildExecutionTree, countTreeNodes, formatCost, formatElapsed, formatTokens, treeStats } from './executionTree.js'
import type { AgentView, ConversationEntry } from './views.js'

const agent = (id: string, name: string): AgentView => ({
  id,
  name,
  instructions: '',
  provider: 'claude',
  model: 'haiku',
  effort: null,
  level: 'ask',
  fallbacks: [],
  endpoint: null,
  apiKeyEnv: null,
  archived: false,
  color: 1,
})

const convEntry = (id: string, agentId: string, overrides: Partial<ConversationEntry> = {}): ConversationEntry => ({
  id,
  agentId,
  title: id,
  cwd: '/tmp/work',
  archived: false,
  projectId: 'p1',
  readN: 0,
  channel: null,
  lastMessageAt: 1000,
  queued: 0,
  unread: 0,
  preview: '',
  previewAuthor: null,
  pendingAttention: 0,
  lastTurn: null,
  prs: [],
  ...overrides,
})

test('buildExecutionTree builds leader -> members -> workers hierarchy with status, elapsed and last step', () => {
  const now = 65_000
  const agents = [agent('a-lead', 'Líder'), agent('a-dev', 'Dev'), agent('a-qa', 'QA')]
  const leader = convEntry('c-lead', 'a-lead', {
    title: '# entrega',
    channel: JSON.stringify({ name: 'entrega', members: ['c-dev', 'c-qa'] }),
    activeTurn: { id: 't-lead', state: 'running', provider: 'claude', model: 'haiku', kind: 'normal', level: 'ask', slow: false },
  })
  const dev = convEntry('c-dev', 'a-dev', {
    title: 'Dev',
    channel: JSON.stringify({ of: 'c-lead' }),
    pendingAttention: 1,
  })
  const qa = convEntry('c-qa', 'a-qa', {
    title: 'QA',
    channel: JSON.stringify({ of: 'c-lead' }),
    lastTurn: 'failed',
    preview: 'Falhou ao rodar testes',
  })
  const worker = convEntry('c-w1', 'a-dev', {
    title: 'Worker 1',
    channel: JSON.stringify({ worker_of: 'c-dev', task: 'Corrigir parser' }),
    lastMessageAt: 50_000,
  })

  const convs: Record<string, Conv> = {
    'c-lead': {
      ...emptyConv('c-lead'),
      liveTurnStart: { turnId: 't-lead', at: 5_000 },
      lastStep: { label: 'Read: src/app.ts', at: 60_000 },
    },
    'c-w1': {
      ...emptyConv('c-w1'),
      lastTurnTiming: { startedAt: 10_000, endedAt: 42_000 },
      lastStep: { label: 'Edit: src/parser.ts', at: 41_000 },
    },
  }

  const all = [leader, dev, qa, worker]
  const tree = buildExecutionTree(leader, all, agents, convs, now)
  assert.ok(tree)
  assert.equal(tree.convId, 'c-lead')
  assert.equal(tree.role, 'leader')
  assert.equal(tree.title, '# entrega')
  assert.equal(tree.status, 'working')
  assert.equal(tree.elapsedMs, 60_000)
  assert.equal(tree.lastStep, 'Read: src/app.ts')
  assert.equal(countTreeNodes(tree), 4)

  assert.equal(tree.children.length, 2)
  const devNode = tree.children[0]!
  assert.equal(devNode.convId, 'c-dev')
  assert.equal(devNode.role, 'member')
  assert.equal(devNode.status, 'waiting')
  assert.equal(devNode.children.length, 1)

  const workerNode = devNode.children[0]!
  assert.equal(workerNode.convId, 'c-w1')
  assert.equal(workerNode.role, 'worker')
  assert.equal(workerNode.title, 'Corrigir parser')
  assert.equal(workerNode.status, 'done')
  assert.equal(workerNode.elapsedMs, 32_000)
  assert.equal(workerNode.lastStep, 'Edit: src/parser.ts')

  const qaNode = tree.children[1]!
  assert.equal(qaNode.convId, 'c-qa')
  assert.equal(qaNode.status, 'failed')
  assert.equal(qaNode.lastStep, 'Falhou ao rodar testes')

  // Opening from a nested worker resolves back to the same channel leader root.
  const fromWorker = buildExecutionTree(worker, all, agents, convs, now)
  assert.equal(fromWorker?.convId, 'c-lead')
  assert.equal(countTreeNodes(fromWorker), 4)
})

test('buildExecutionTree returns null for plain conversation without channel or workers', () => {
  const plain = convEntry('c-plain', 'a1')
  assert.equal(buildExecutionTree(plain, [plain], [agent('a1', 'Ana')], {}, 10_000), null)
})

test('buildExecutionTree handles plain conversation with worker sub-chats and guards against cycles', () => {
  const root = convEntry('c-root', 'a1', { title: 'Principal' })
  const child = convEntry('c-w', 'a1', { channel: JSON.stringify({ worker_of: 'c-root', task: 'Subtarefa' }) })
  const tree = buildExecutionTree(root, [root, child], [agent('a1', 'Ana')], {}, 20_000)
  assert.ok(tree)
  assert.equal(tree.convId, 'c-root')
  assert.equal(tree.children.length, 1)
  assert.equal(tree.children[0]!.title, 'Subtarefa')

  // Cycle guard: two conversations pointing to each other must terminate.
  const cycA = convEntry('c-a', 'a1', { channel: JSON.stringify({ worker_of: 'c-b', task: 'A' }) })
  const cycB = convEntry('c-b', 'a1', { channel: JSON.stringify({ worker_of: 'c-a', task: 'B' }) })
  const cycTree = buildExecutionTree(cycA, [cycA, cycB], [agent('a1', 'Ana')], {}, 20_000)
  assert.ok(cycTree)
  assert.equal(countTreeNodes(cycTree), 2)
})

test('formatElapsed formats seconds, minutes and hours', () => {
  assert.equal(formatElapsed(null), null)
  assert.equal(formatElapsed(0), '0s')
  assert.equal(formatElapsed(45_000), '45s')
  assert.equal(formatElapsed(65_000), '1m 05s')
  assert.equal(formatElapsed(3_665_000), '1h 01m')
})

test('execution tree surfaces model, context, tool verbs, handoffs, cost and stats', () => {
  const agents = [agent('a-lead', 'Líder'), agent('a-dev', 'Dev')]
  const leader = convEntry('c-lead', 'a-lead', {
    title: '# release',
    channel: JSON.stringify({ name: 'release', members: ['c-dev'] }),
    contextTokens: 44_000,
    contextWindow: 200_000,
    toolVerbs: ['read', 'command'],
    costUsd: 0.12,
    activeTurn: { id: 't1', state: 'running', provider: 'claude', model: 'opus', kind: 'normal', level: 'ask', slow: false },
    turnStartedAt: 10_000,
  })
  const dev = convEntry('c-dev', 'a-dev', {
    title: 'Dev',
    channel: JSON.stringify({ of: 'c-lead' }),
    contextTokens: 88_000,
    contextWindow: 200_000,
    toolVerbs: ['edit', 'search'],
    lastStep: 'Edit: src/checkout.ts',
    handoff: { from: '# release', summary: 'Corrigir crash no checkout', at: 15_000 },
    costUsd: 0.08,
    pendingAttention: 1,
  })
  const worker = convEntry('c-w', 'a-dev', {
    title: 'Testes',
    channel: JSON.stringify({ worker_of: 'c-dev', task: 'Rodar suite de checkout' }),
    lastTurnMs: 18_000,
  })

  const tree = buildExecutionTree(leader, [leader, dev, worker], agents, {}, 40_000)
  assert.ok(tree)
  assert.equal(tree.model, 'opus')
  assert.equal(tree.contextTokens, 44_000)
  assert.equal(tree.contextWindow, 200_000)
  assert.deepEqual(tree.toolVerbs, ['read', 'command'])
  assert.equal(tree.elapsedMs, 30_000)

  const devNode = tree.children[0]!
  assert.equal(devNode.handoff, 'Corrigir crash no checkout')
  assert.equal(devNode.handoffFrom, '# release')
  assert.equal(devNode.lastStep, 'Edit: src/checkout.ts')
  assert.equal(devNode.pendingAttention, 1)

  const workerNode = devNode.children[0]!
  assert.equal(workerNode.handoff, 'Rodar suite de checkout')
  assert.equal(workerNode.elapsedMs, 18_000)

  const stats = treeStats(tree)
  assert.equal(stats.total, 3)
  assert.equal(stats.working, 1)
  assert.equal(stats.waiting, 1)
  assert.equal(stats.failed, 0)
  assert.equal(Number(stats.costUsd.toFixed(2)), 0.2)

  assert.equal(formatTokens(960), '960')
  assert.equal(formatTokens(44_200), '44k')
  assert.equal(formatTokens(1_500_000), '1.5M')
  assert.equal(formatCost(0), null)
  assert.equal(formatCost(0.004), '<$0.01')
  assert.equal(formatCost(0.2), '$0.20')
})
