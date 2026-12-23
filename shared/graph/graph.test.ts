import assert from 'node:assert/strict'
import test from 'node:test'
import { filterGraph, matchesGraphQuery, parseGraphQuery } from './filter.js'
import { createFrameLoop } from './frameLoop.js'
import { assignGroups, autoGroupColors, autoGroupOf, presetGroups } from './groups.js'
import { applyGroupPull, ForceSimulation } from './simulation.js'
import { DEFAULT_GRAPH_SETTINGS, toGraphData, type GraphLink, type GraphNode } from './types.js'

const note = (id: string, extra: Partial<GraphNode> = {}): GraphNode => ({ id, label: id, kind: 'note', path: `${id}.md`, ...extra })
const forces = { center: 0.5187, repel: 10, link: 1, distance: 250 }

test('graph query: text, path:, file:, tag:, -term, quotes', () => {
  const n = note('Alpha', { path: 'projects/Alpha.md', tags: ['proj/x'] })
  const m = (q: string) => matchesGraphQuery(parseGraphQuery(q), n)
  assert.equal(m('alp'), true)
  assert.equal(m('path:projects'), true)
  assert.equal(m('path:other'), false)
  assert.equal(m('file:alpha.md'), true)
  assert.equal(m('file:projects'), false)
  assert.equal(m('tag:#proj'), true)
  assert.equal(m('tag:proj/x'), true)
  assert.equal(m('tag:pro'), false)
  assert.equal(m('-alpha'), false)
  assert.equal(m('-beta'), true)
  assert.equal(m('alpha -path:projects'), false)
  assert.equal(m('path:"projects"'), true)
  assert.equal(m(''), true)
})

test('graph filter: search drops nodes and their links; orphans toggle', () => {
  const nodes = [note('a'), note('b'), note('orphan'), { id: 'ghost', label: 'ghost', kind: 'unresolved' as const }]
  const links: GraphLink[] = [{ source: 'a', target: 'b' }, { source: 'a', target: 'ghost' }]
  const ids = (s = DEFAULT_GRAPH_SETTINGS) => filterGraph({ nodes, links }, s).nodes.map((n) => n.id)
  assert.deepEqual(ids(), ['a', 'b', 'orphan', 'ghost'])
  assert.ok(!ids({ ...DEFAULT_GRAPH_SETTINGS, showOrphans: false }).includes('orphan'))
  const r = filterGraph({ nodes, links }, { ...DEFAULT_GRAPH_SETTINGS, search: '-b' })
  assert.ok(!r.nodes.some((n) => n.id === 'b'))
  assert.ok(!r.links.some((l) => l.target === 'b'))
})

test('graph data: maps vault.graph() nodes and edges', () => {
  const d = toGraphData({ nodes: [{ id: '1', path: 'a.md', title: 'A', tags: ['x'] }, { id: 'missing:b', title: 'b', missing: true }], edges: [{ source: '1', target: 'missing:b' }] })
  assert.deepEqual(d.nodes, [{ id: '1', label: 'A', kind: 'note', path: 'a.md', tags: ['x'] }, { id: 'missing:b', label: 'b', kind: 'unresolved' }])
  assert.deepEqual(d.links, [{ source: '1', target: 'missing:b' }])
})

test('graph presets: folder and tag groups', () => {
  const ns = [note('a', { path: 'p/a.md', tags: ['x'] }), note('b', { path: 'p/b.md', tags: ['x'] })]
  assert.equal(presetGroups('folder', ns)[0]?.query, 'path:p/')
  assert.equal(presetGroups('tag', ns)[0]?.query, 'tag:#x')
})

test('graph groups: auto group is top folder, else first tag, else Other', () => {
  assert.equal(autoGroupOf(note('a', { path: 'projects/x/a.md' })), 'projects')
  assert.equal(autoGroupOf(note('b', { tags: ['#idea', 'x'] })), '#idea')
  assert.equal(autoGroupOf(note('c')), 'Other')
  assert.equal(autoGroupOf({ id: 'g', label: 'g', kind: 'unresolved' }), undefined)
})

test('graph groups: colors are stable per name and distinct', () => {
  const a = autoGroupColors(['work', 'home', 'ideas'])
  assert.deepEqual(a, autoGroupColors(['ideas', 'work', 'home', 'work']))
  assert.equal(new Set(a.values()).size, 3)
})

test('graph groups: user groups win, overrides recolor, legend sorted by size', () => {
  const nodes = [note('a', { path: 'work/a.md' }), note('b', { path: 'work/b.md' }), note('c', { path: 'home/c.md' }), note('d', { path: 'work/d.md', tags: ['#vip'] }), { id: 'g', label: 'g', kind: 'unresolved' as const }]
  const user = [{ query: 'tag:#vip', color: '#ff0000' }]
  const r = assignGroups(nodes, user, user.map((g) => parseGraphQuery(g.query)), { home: '#00ff00' })
  assert.deepEqual(r.legend.map((e) => [e.name, e.count]), [['work', 2], ['home', 1], ['tag:#vip', 1]])
  assert.equal(r.colors[2], '#00ff00')
  assert.equal(r.colors[3], '#ff0000')
  assert.equal(r.colors[4], undefined)
  assert.deepEqual([...r.group], [0, 0, 1, 2, -1])
})

test('graph sim: group pull moves nodes toward their centroid only', () => {
  const vx = new Float64Array(3)
  applyGroupPull(Float64Array.from([0, 10, 100]), new Float64Array(3), vx, new Float64Array(3), Int32Array.from([0, 0, 1]), new Float64Array(6), 0.5)
  assert.deepEqual([...vx], [2.5, -2.5, 0])
})

test('graph sim: group pull forms islands', () => {
  const n = 40
  const group = Int32Array.from({ length: n }, (_, i) => i % 2)
  const spread = (pull: number) => {
    const sim = new ForceSimulation(n, [], { ...forces, groupPull: pull })
    sim.setGroups(group, 2)
    sim.settle(600)
    let same = 0
    let other = 0
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        const d = Math.hypot(sim.x[i]! - sim.x[j]!, sim.y[i]! - sim.y[j]!)
        if (group[i] === group[j]) same += d
        else other += d
      }
    return same / other
  }
  assert.ok(spread(1) < spread(0) * 0.8)
})

test('graph sim: settles finite; linked nodes end closer than unlinked', () => {
  const sim = new ForceSimulation(6, [[0, 1], [1, 2], [2, 0], [3, 4], [4, 5], [5, 3]], forces)
  sim.settle(600)
  assert.equal(sim.settled, true)
  const d = (a: number, b: number) => Math.hypot(sim.x[a]! - sim.x[b]!, sim.y[a]! - sim.y[b]!)
  assert.ok([...sim.x, ...sim.y].every(Number.isFinite))
  assert.ok(d(0, 1) < d(0, 4))
})

test('graph sim: a pinned node holds; neighbours follow', () => {
  const sim = new ForceSimulation(3, [[0, 1], [1, 2]], forces)
  sim.settle()
  const before = sim.x[1]!
  sim.pinned = 0
  sim.pinX = sim.x[0]! + 2000
  sim.pinY = sim.y[0]!
  sim.reheat(0.5)
  for (let i = 0; i < 60; i++) sim.tick()
  assert.ok(Math.abs(sim.x[0]! - sim.pinX) < 1e-6)
  assert.ok(sim.x[1]! > before + 100)
  sim.pinned = -1
  assert.equal(sim.settled, false)
})

test('graph sim: 2000 nodes stay finite', () => {
  const n = 2000
  const links: [number, number][] = []
  for (let i = 1; i < n; i++) links.push([i, Math.floor(Math.random() * i)])
  const sim = new ForceSimulation(n, links, forces)
  for (let i = 0; i < 20; i++) sim.tick()
  assert.ok([...sim.x].every(Number.isFinite))
})

test('graph frame loop: zero frames once settled, none while hidden', () => {
  const queue: (() => void)[] = []
  const sim = new ForceSimulation(30, [[0, 1]], forces)
  let frames = 0
  const loop = createFrameLoop(() => (frames++, sim.tick(), !sim.settled), (cb) => queue.push(cb), () => {})
  const flush = () => { while (queue.length > 0) queue.shift()!() }
  loop.request()
  flush()
  assert.equal(sim.settled, true)
  const settled = frames
  flush()
  assert.equal(frames - settled, 0)
  loop.request()
  flush()
  assert.equal(frames - settled, 1)
  loop.setVisible(false)
  loop.request()
  assert.equal(queue.length, 0)
  loop.setVisible(true)
  flush()
  assert.equal(frames - settled, 2)
})
