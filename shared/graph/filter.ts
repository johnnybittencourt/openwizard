import type { GraphLink, GraphNode, GraphSettings } from './types.js'

export interface GraphData {
  readonly nodes: readonly GraphNode[]
  readonly links: readonly GraphLink[]
}

/** One search term. Terms are ANDed; `-term` excludes. */
export interface Term {
  readonly negate: boolean
  readonly op: 'text' | 'path' | 'tag' | 'file'
  readonly value: string
}

// ponytail: AND-only (no OR / parentheses / regex / [prop:value]), add when users ask.
export function parseGraphQuery(query: string): Term[] {
  const terms: Term[] = []
  const re = /(-?)(?:(path|tag|file):("[^"]*"|\S*)|("[^"]*"|\S+))/gi
  for (const m of query.matchAll(re)) {
    const negate = m[1] === '-'
    const unquote = (s: string) => s.replace(/^"|"$/g, '').toLowerCase()
    if (m[2] !== undefined) {
      const value = unquote(m[3]!)
      if (value) terms.push({ negate, op: m[2].toLowerCase() as Term['op'], value })
    } else {
      const value = unquote(m[4]!)
      if (value) terms.push({ negate, op: 'text', value })
    }
  }
  return terms
}

const stripHash = (s: string) => s.replace(/^#/, '').toLowerCase()

function termMatches(term: Term, node: GraphNode): boolean {
  const label = node.label.toLowerCase()
  const path = (node.path ?? '').toLowerCase()
  switch (term.op) {
    case 'path':
      return path.includes(term.value)
    case 'file':
      return (path ? path.slice(path.lastIndexOf('/') + 1) : label).includes(term.value)
    case 'tag': {
      const wanted = stripHash(term.value)
      // `tag:proj` also matches nested `proj/alpha`.
      return (node.tags ?? []).map(stripHash).some((t) => t === wanted || t.startsWith(`${wanted}/`))
    }
    default:
      return label.includes(term.value) || path.includes(term.value)
  }
}

export function matchesGraphQuery(terms: readonly Term[], node: GraphNode): boolean {
  return terms.every((t) => termMatches(t, node) !== t.negate)
}

/** Search hides what does not match (and its links); orphans can be hidden. */
export function filterGraph(data: GraphData, s: Pick<GraphSettings, 'search' | 'showOrphans'>): GraphData {
  const terms = parseGraphQuery(s.search)
  const ids = new Set(data.nodes.filter((n) => matchesGraphQuery(terms, n)).map((n) => n.id))
  const links = data.links.filter((l) => ids.has(l.source) && ids.has(l.target))
  let nodes = data.nodes.filter((n) => ids.has(n.id))
  if (!s.showOrphans) {
    const linked = new Set(links.flatMap((l) => [l.source, l.target]))
    nodes = nodes.filter((n) => linked.has(n.id))
  }
  return { nodes, links }
}
