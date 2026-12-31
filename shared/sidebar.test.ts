import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planPinOrder, planProjectMove, reorderIds, nextAfterPark, adjacentConv, compareConvOrder, fallbackAfterLeave, leavesAfterPark, orderProjects, convStatusPill, filterConvsByTitle, newThreadTarget, withTasks } from './sidebar.js'
import type { ConversationEntry } from './views.js'

const NOW = 1_000_000
const conv = (id: string, over: Partial<ConversationEntry> = {}): ConversationEntry => ({
  id, projectId: 'p1', channel: null, archived: false, pinnedAt: null, lastMessageAt: 0, snoozedUntil: null, settledAt: null,
  pendingAttention: 0, activeTurn: null, queued: 0, prs: [], importedAt: null, autoSettle: null, ...over,
} as unknown as ConversationEntry)

test('pinned first by newest pin, then newest activity', () => {
  const list = [conv('old', { lastMessageAt: 1 }), conv('pinA', { pinnedAt: 5 }), conv('new', { lastMessageAt: 9 }), conv('pinB', { pinnedAt: 7 })]
  assert.deepEqual(list.sort(compareConvOrder).map((c) => c.id), ['pinB', 'pinA', 'new', 'old'])
})

test('project activity ignores archived chats and hidden workers; ties by name', () => {
  const projects = [{ id: 'vis', name: 'Visible' }, { id: 'arc', name: 'Archived-only' }, { id: 'wrk', name: 'Worker-only' }, { id: 'b', name: 'B' }]
  const convs = [
    conv('a', { projectId: 'vis', lastMessageAt: 2 }),
    conv('x', { projectId: 'arc', lastMessageAt: 10, archived: true }),
    conv('w', { projectId: 'wrk', lastMessageAt: 10, channel: JSON.stringify({ worker_of: 'a' }) }),
  ]
  assert.deepEqual(orderProjects(projects, convs, 'updated_at', []).map((p) => p.id), ['vis', 'arc', 'b', 'wrk'])
})

test('manual project order keeps unranked projects after, in given order', () => {
  const projects = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }, { id: 'd', name: 'D' }]
  assert.deepEqual(orderProjects(projects, [], 'manual', ['c', 'a']).map((p) => p.id), ['c', 'a', 'b', 'd'])
})

test('fallback after leave skips chats leaving in the same action and other projects', () => {
  const convs = [conv('gone', { lastMessageAt: 5 }), conv('newest', { lastMessageAt: 10 }), conv('next', { lastMessageAt: 7 }), conv('elsewhere', { projectId: 'p2', lastMessageAt: 20 })]
  assert.equal(fallbackAfterLeave(convs, 'gone', new Set(['gone', 'newest']), undefined, NOW), 'next')
  assert.equal(fallbackAfterLeave(convs, 'missing', new Set(), undefined, NOW), null)
})

for (const [kind, over] of [
  ['snoozed', { snoozedUntil: NOW + 1000 }],
  ['settled', { settledAt: 100, lastMessageAt: 50 }],
  ['archived', { archived: true }],
  ['worker', { channel: JSON.stringify({ worker_of: 'gone' }) }],
] as const) {
  test(`fallback after leave skips a ${kind} chat`, () => {
    const convs = [conv('gone', { lastMessageAt: 1 }), conv('hidden', { lastMessageAt: 9, ...over }), conv('visible', { lastMessageAt: 2 })]
    assert.equal(fallbackAfterLeave(convs, 'gone', new Set(), undefined, NOW), 'visible')
  })
}

test('parking navigates only for the open chat that really left', () => {
  const s = (o: Partial<ConversationEntry>) => ({ settledAt: null, snoozedUntil: null, pendingAttention: 0, ...o })
  const cases: [Parameters<typeof leavesAfterPark>, boolean][] = [
    [['settle', 't', 't', s({ settledAt: 1 }), NOW], true],
    [['settle', 't', 't', s({}), NOW], false],
    [['settle', 't', 'other', s({ settledAt: 1 }), NOW], false],
    [['snooze', 't', 't', s({ snoozedUntil: NOW + 1 }), NOW], true],
    [['snooze', 't', 't', s({}), NOW], false],
    [['snooze', 't', 't', s({ snoozedUntil: NOW - 1 }), NOW], false],
    [['snooze', 't', 't', s({ snoozedUntil: NOW + 1, pendingAttention: 1 }), NOW], false],
    [['snooze', 't', 'other', s({ snoozedUntil: NOW + 1 }), NOW], false],
    [['snooze', 't', 't', null, NOW], false],
  ]
  for (const [args, want] of cases) assert.equal(leavesAfterPark(...args), want, JSON.stringify(args))
})

test('adjacent chat stops at the ends and starts from the matching end', () => {
  const ids = ['a', 'b', 'c']
  assert.equal(adjacentConv(ids, 'b', 1), 'c')
  assert.equal(adjacentConv(ids, 'b', -1), 'a')
  assert.equal(adjacentConv(ids, 'c', 1), null)
  assert.equal(adjacentConv(ids, 'a', -1), null)
  assert.equal(adjacentConv(ids, null, 1), 'a')
  assert.equal(adjacentConv(ids, null, -1), 'c')
  assert.equal(adjacentConv(ids, 'zz', 1), null)
  assert.equal(adjacentConv([], null, 1), null)
})

test('after parking the open chat: next card across projects, wrapping, skipping parked and co-parking chats', () => {
  const order = ['a', 'b', 'c', 'd', 'e']
  assert.equal(nextAfterPark(order, 'b', new Set()), 'c')
  assert.equal(nextAfterPark(order, 'b', new Set(['c', 'd'])), 'e')
  assert.equal(nextAfterPark(order, 'e', new Set()), 'a')
  assert.equal(nextAfterPark(order, 'd', new Set(['e', 'a'])), 'b')
  assert.equal(nextAfterPark(order, 'a', new Set(['b', 'c', 'd', 'e'])), null)
  assert.equal(nextAfterPark(order, 'zz', new Set()), null)
})

// Drag and drop. Production (Sidebar.drag.test.ts) mostly tests dnd-kit collision geometry, which we do not use; what
// carries over is the drop result: reordered ids, what moves, and pin order keys (threadSort.test.ts planPinnedReorder).
test('reorderIds places before/after the target; self or missing ids change nothing', () => {
  assert.deepEqual(reorderIds(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b'])
  assert.deepEqual(reorderIds(['a', 'b', 'c'], 'a', 'c', 'after'), ['b', 'c', 'a'])
  assert.deepEqual(reorderIds(['a', 'b', 'c'], 'a', 'b', 'after'), ['b', 'a', 'c'])
  assert.deepEqual(reorderIds(['a', 'b'], 'a', 'a', 'after'), ['a', 'b'])
  assert.deepEqual(reorderIds(['a', 'b'], 'x', 'a', 'before'), ['a', 'b'])
})

test('a drop moves the whole selection only when the dragged chat is in it, skipping chats already there', () => {
  const convs = [conv('a', { projectId: 'p1' }), conv('b', { projectId: 'p2' }), conv('c', { projectId: null })]
  assert.deepEqual(planProjectMove('a', new Set(['b', 'c']), convs, 'p2'), [{ id: 'a', from: 'p1' }])
  assert.deepEqual(planProjectMove('a', new Set(['a', 'b', 'c']), convs, 'p2'), [{ id: 'a', from: 'p1' }, { id: 'c', from: null }])
  assert.deepEqual(planProjectMove('a', new Set(), convs, null), [{ id: 'a', from: 'p1' }])
  assert.deepEqual(planProjectMove('c', new Set(), convs, null), [])
})

const applyPins = (order: { id: string; pinnedAt: number }[], plan: { id: string; at: number }[]) => {
  const at = new Map(order.map((p) => [p.id, p.pinnedAt]))
  for (const p of plan) at.set(p.id, p.at)
  return [...at].sort((x, y) => y[1] - x[1]).map(([id]) => id)
}

test('pin reorder writes one value between the neighbours, at the top, and at the bottom', () => {
  const pins = (ids: string[], at: number[]) => ids.map((id, i) => ({ id, pinnedAt: at[i]! }))
  const mid = pins(['a', 'm', 'b'], [900, 10, 100])
  const plan = planPinOrder(mid, 'm')
  assert.equal(plan.length, 1)
  assert.deepEqual(applyPins(mid, plan), ['a', 'm', 'b'])
  const top = pins(['m', 'a', 'b'], [10, 900, 100])
  assert.deepEqual(applyPins(top, planPinOrder(top, 'm')), ['m', 'a', 'b'])
  const bottom = pins(['a', 'b', 'm'], [900, 100, 950])
  assert.deepEqual(applyPins(bottom, planPinOrder(bottom, 'm')), ['a', 'b', 'm'])
  assert.deepEqual(planPinOrder(pins(['a'], [5]), 'a'), [])
})

test('pin reorder keeps hidden pinned rows\' slots free (production: hidden slots stay available)', () => {
  const order = [{ id: 'a', pinnedAt: 200 }, { id: 'm', pinnedAt: 999 }, { id: 'b', pinnedAt: 100 }]
  const plan = planPinOrder(order, 'm', new Set([150]))
  assert.equal(plan.length, 1)
  assert.ok(plan[0]!.at > 100 && plan[0]!.at < 200 && plan[0]!.at !== 150)
})

test('pin reorder with no room renumbers in the shown order without reusing hidden values', () => {
  const order = [{ id: 'a', pinnedAt: 101 }, { id: 'm', pinnedAt: 5 }, { id: 'b', pinnedAt: 100 }]
  const reserved = new Set([1101, 2101])
  const plan = planPinOrder(order, 'm', reserved)
  assert.deepEqual(applyPins(order, plan), ['a', 'm', 'b'])
  assert.ok(plan.every((p) => !reserved.has(p.at)))
  assert.equal(new Set(plan.map((p) => p.at)).size, plan.length)
})

// Ported from production Sidebar.logic.test.ts "resolveThreadStatusPill": approval beats working beats failed beats done;
// failed and done only while unseen (our `unread` is the visit marker).
test('status pill priority and unseen rule, like production', () => {
  const running = { id: 't', state: 'running' } as unknown as ConversationEntry['activeTurn']
  assert.equal(convStatusPill(conv('a', { pendingAttention: 1, activeTurn: running })), 'approval')
  assert.equal(convStatusPill(conv('a', { activeTurn: running, lastTurn: 'failed', unread: 2 })), 'working')
  assert.equal(convStatusPill(conv('a', { lastTurn: 'failed', unread: 1 })), 'failed', 'failed, not done, when the unseen run failed')
  assert.equal(convStatusPill(conv('a', { lastTurn: 'failed', unread: 0 })), null, 'drops the failed pill once seen')
  assert.equal(convStatusPill(conv('a', { lastTurn: null, unread: 1 })), 'done')
  assert.equal(convStatusPill(conv('a', { lastTurn: null, unread: 0 })), null, 'no completed state without an unseen reply')
})

test('sidebar search: every word of the query in the title, case and accents ignored', () => {
  const list = [conv('a', { title: 'Corrigir Migração do banco' }), conv('b', { title: 'Tela de login' }), conv('c', { title: '' })]
  assert.deepEqual(filterConvsByTitle(list, '  migracao  CORRIGIR ').map((c) => c.id), ['a'])
  assert.deepEqual(filterConvsByTitle(list, '').map((c) => c.id), ['a', 'b', 'c'])
  assert.deepEqual(filterConvsByTitle(list, 'xyz'), [])
})

// Production resolveThreadActionProjectRef + resolveNewThreadModelSelectionOverride: the open thread's project, else the
// current scope; the open thread's AI carries over (a project's own default, here its team leader, still wins in the composer).
test('new thread lands in the open chat project and carries its AI', () => {
  assert.deepEqual(newThreadTarget(conv('a', { projectId: 'p2', agentId: 'ag1' }), 'p1'), { projectId: 'p2', agentId: 'ag1' })
  assert.deepEqual(newThreadTarget(conv('a', { projectId: null, agentId: 'ag1' }), 'p1'), { projectId: null, agentId: 'ag1' })
  assert.deepEqual(newThreadTarget(undefined, 'p1'), { projectId: 'p1', agentId: null })
})

test('a bot\'s group has the tasks its chats handed out, whichever AI does them, and theirs', () => {
  const [home, task, sub, other] = [conv('home', { agentId: 'bot' }), conv('task', { agentId: 'codex' }), conv('sub', { agentId: 'bot' }), conv('other')]
  const tasks = new Map([['home', [task]], ['task', [sub]], ['elsewhere', [other]]])
  assert.deepEqual(withTasks([home], tasks).map((c) => c.id), ['home', 'task', 'sub'])
  assert.deepEqual(withTasks([other], tasks).map((c) => c.id), ['other'])
})
