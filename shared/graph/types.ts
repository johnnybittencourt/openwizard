// Brain graph: data and settings. Pure (no DOM), so the engine's node:test suite covers it; the canvas lives in ui/src/graph.

export type GraphNodeKind = 'note' | 'unresolved'
export type GraphStyle = 'classic' | 'living'

export interface GraphNode {
  readonly id: string
  readonly label: string
  readonly kind: GraphNodeKind
  readonly path?: string
  readonly tags?: readonly string[]
}

export interface GraphLink {
  readonly source: string
  readonly target: string
}

export interface GraphColorGroup {
  readonly query: string
  /** "#rrggbb" picked by the user. */
  readonly color: string
}

/** Obsidian's graph.json keys we use, plus group pull and legend color picks (per scope, then group name). */
export interface GraphSettings {
  readonly style: GraphStyle
  readonly search: string
  readonly showOrphans: boolean
  readonly colorGroups: readonly GraphColorGroup[]
  readonly showArrow: boolean
  readonly textFadeMultiplier: number
  readonly nodeSizeMultiplier: number
  readonly lineSizeMultiplier: number
  readonly centerStrength: number
  readonly repelStrength: number
  readonly linkStrength: number
  readonly linkDistance: number
  readonly groupPull: number
  readonly groupColors: Readonly<Record<string, Readonly<Record<string, string>>>>
}

export const DEFAULT_GRAPH_SETTINGS: GraphSettings = {
  style: 'living',
  search: '',
  showOrphans: true,
  colorGroups: [],
  showArrow: false,
  textFadeMultiplier: 0,
  nodeSizeMultiplier: 1,
  lineSizeMultiplier: 1,
  centerStrength: 0.518713248970312,
  repelStrength: 10,
  linkStrength: 1,
  linkDistance: 250,
  groupPull: 0.5,
  groupColors: {},
}

export const GRAPH_RANGES = {
  textFadeMultiplier: { min: -3, max: 3, step: 0.1 },
  nodeSizeMultiplier: { min: 0.1, max: 5, step: 0.1 },
  lineSizeMultiplier: { min: 0.1, max: 5, step: 0.1 },
  centerStrength: { min: 0, max: 1, step: 0.01 },
  repelStrength: { min: 0, max: 20, step: 0.1 },
  linkStrength: { min: 0, max: 1, step: 0.01 },
  linkDistance: { min: 30, max: 500, step: 1 },
  groupPull: { min: 0, max: 1, step: 0.01 },
} as const

/** GET /api/brain/graph (vault.graph()) to graph nodes and links. */
export function toGraphData(body: { nodes: { id: string; path?: string; title: string; tags?: string[]; missing?: true }[]; edges: { source: string; target: string }[] }): { nodes: GraphNode[]; links: GraphLink[] } {
  return {
    nodes: body.nodes.map((n) => ({
      id: n.id,
      label: n.title || n.path || n.id,
      kind: n.missing ? 'unresolved' : 'note',
      ...(n.path !== undefined && { path: n.path }),
      ...(n.tags?.length && { tags: n.tags }),
    })),
    links: body.edges,
  }
}
