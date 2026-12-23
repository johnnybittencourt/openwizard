// Graph groups: user rules (queries) first, else automatic (top folder, else first tag, else "Other"), stable colors.
import { matchesGraphQuery, type Term } from './filter.js'
import type { GraphColorGroup, GraphNode } from './types.js'

const OTHER_GROUP = 'Other'
const PALETTE_SIZE = 12

function hslToHex(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l)
  const f = (n: number) => {
    const k = (n + h / 30) % 12
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(255 * c).toString(16).padStart(2, '0')
  }
  return `#${f(0)}${f(8)}${f(4)}`
}

/** Golden-angle hues: distinct neighbours, deterministic. */
export function groupColorAt(i: number): string {
  return hslToHex((i * 137.5) % 360, 0.6, 0.6)
}

export type GroupPreset = 'folder' | 'tag'

/** Ready-made color groups by top folder or tag (12 biggest). */
export function presetGroups(preset: GroupPreset, nodes: readonly GraphNode[]): GraphColorGroup[] {
  const counts = new Map<string, number>()
  const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1)
  for (const n of nodes) {
    if (n.kind !== 'note') continue
    if (preset === 'folder') {
      const i = n.path?.indexOf('/') ?? -1
      if (i > 0) bump(n.path!.slice(0, i))
    } else for (const t of n.tags ?? []) bump(t.replace(/^#/, ''))
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([key], i) => ({ query: preset === 'folder' ? `path:${key}/` : `tag:#${key}`, color: groupColorAt(i) }))
}

/** Automatic group of a note; unresolved links have none. */
export function autoGroupOf(node: GraphNode): string | undefined {
  if (node.kind !== 'note') return undefined
  const slash = node.path?.indexOf('/') ?? -1
  if (slash > 0) return node.path!.slice(0, slash)
  const tag = node.tags?.[0]?.replace(/^#/, '')
  return tag ? `#${tag}` : OTHER_GROUP
}

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

/** Colors by name hash; collisions move to the next free slot (names sorted, so it is deterministic). */
export function autoGroupColors(names: readonly string[]): Map<string, string> {
  const taken = new Set<number>()
  const out = new Map<string, string>()
  for (const name of [...new Set(names)].sort()) {
    let slot = hash(name) % PALETTE_SIZE
    for (let i = 0; i < PALETTE_SIZE && taken.has(slot); i++) slot = (slot + 1) % PALETTE_SIZE
    taken.add(slot)
    out.set(name, groupColorAt(slot))
  }
  return out
}

export interface LegendEntry {
  readonly name: string
  readonly color: string
  readonly count: number
}

export interface GroupAssignment {
  /** Per node: legend index, or -1 (no group: drawn in its kind color). */
  readonly group: Int32Array
  readonly colors: readonly (string | undefined)[]
  readonly legend: readonly LegendEntry[]
}

/** User groups (query rules) win; then the automatic group, recolored by `overrides`. Legend: biggest first. */
export function assignGroups(nodes: readonly GraphNode[], userGroups: readonly GraphColorGroup[], parsed: readonly Term[][], overrides: Readonly<Record<string, string>> = {}): GroupAssignment {
  const names = nodes.map((n) => {
    const u = userGroups.findIndex((_, i) => parsed[i]!.length > 0 && matchesGraphQuery(parsed[i]!, n))
    return u >= 0 ? userGroups[u]!.query : autoGroupOf(n)
  })
  const userColors = new Map<string, string>()
  for (const g of userGroups) if (!userColors.has(g.query)) userColors.set(g.query, g.color)
  const auto = autoGroupColors(names.filter((x): x is string => x !== undefined && !userColors.has(x)))
  const index = new Map<string, number>()
  const legend: LegendEntry[] = []
  const counts: number[] = []
  const group = new Int32Array(nodes.length).fill(-1)
  names.forEach((name, i) => {
    if (name === undefined) return
    let g = index.get(name)
    if (g === undefined) {
      g = legend.length
      index.set(name, g)
      legend.push({ name, color: userColors.get(name) ?? overrides[name] ?? auto.get(name)!, count: 0 })
      counts.push(0)
    }
    counts[g]!++
    group[i] = g
  })
  const full = legend.map((e, i) => ({ ...e, count: counts[i]! }))
  const order = full.map((_, i) => i).sort((a, b) => full[b]!.count - full[a]!.count || full[a]!.name.localeCompare(full[b]!.name))
  const remap = new Int32Array(full.length)
  order.forEach((old, pos) => (remap[old] = pos))
  for (let i = 0; i < group.length; i++) if (group[i]! >= 0) group[i] = remap[group[i]!]!
  const sorted = order.map((i) => full[i]!)
  return { group, colors: [...group].map((g) => (g >= 0 ? sorted[g]!.color : undefined)), legend: sorted }
}
