// The running turn at a glance: the step it is on and a tool-call loop, from its live tool rows. Pure.
import type { ToolVerb, ToolView } from '../views.js'
import { isNeutralTool } from './tools.js'

// ponytail: fixed thresholds (DECISIONS ADR-052); tune here if real turns trip them too early or too late.
const SAME = 3, REPEATS = 3, PERIODS = [2, 3], GRACE = 1000

type Verb = Exclude<ToolVerb, 'mcp'>
const verbOf = (t: ToolView): Verb => (t.verb === 'mcp' ? 'other' : t.verb)
const COUNT_ORDER: readonly Verb[] = ['command', 'edit', 'create', 'read', 'search', 'web', 'agent', 'other']

/** Non-neutral step counts by kind, in display order (e.g. [['command', 3], ['read', 2]]). */
export function kindCounts(tools: readonly ToolView[]): [Verb, number][] {
  const map = new Map<Verb, number>()
  for (const t of tools) {
    if (isNeutralTool(t.name)) continue
    const v = verbOf(t)
    map.set(v, (map.get(v) ?? 0) + 1)
  }
  return COUNT_ORDER.flatMap((v) => {
    const n = map.get(v)
    return n ? [[v, n] as [Verb, number]] : []
  })
}
// A command loop is named by its command, so every agent reads alike ('echo um', not Bash or commandExecution).
const labelOf = (t: ToolView) => (t.verb === 'command' && t.target ? (t.target.length > 40 ? `${t.target.slice(0, 39)}…` : t.target) : t.name)

/** What the turn is doing now: one step ("Editando notas.txt"), or n parallel ones of one verb ("Lendo 3 arquivos"). A tool
 *  whose input is still streaming (no input, no target yet) is left out, so the pill never says a bare "Rodando"; one
 *  that runs past GRACE with no input at all (a wait on subagents, say) shows its verb alone. */
export function stepOf(tools: ToolView[], now = -Infinity): { verb: Verb; target: string | null; title: string | null; n: number } | null {
  const running = tools.filter((t) => t.state === 'running' && !isNeutralTool(t.name) && (t.sig || t.target || now - t.startedAt >= GRACE))
  if (!running.length) return null
  const verb = verbOf(running[0]!)
  if (running.length >= 2 && running.every((t) => verbOf(t) === verb)) return { verb, n: running.length, target: null, title: null }
  const last = running.reduce((a, b) => (b.startedAt > a.startedAt ? b : a))
  const v = verbOf(last)
  const target = last.target && (v === 'read' || v === 'edit' || v === 'create') ? last.target.split(/[/\\]/).pop() || last.target : last.target
  return { verb: v, target, title: last.target, n: 1 }
}

/** The same call over and over, or a few calls repeating in the same order. Scans the whole turn, so it stays once seen. */
export function loopOf(tools: ToolView[]): { kind: 'same'; name: string; n: number } | { kind: 'cycle'; names: string[] } | null {
  const seq = tools.filter((t) => !isNeutralTool(t.name) && t.sig).sort((a, b) => a.startedAt - b.startedAt)
  let best: { name: string; n: number } | null = null
  for (let i = 0; i < seq.length; ) {
    let j = i + 1
    while (j < seq.length && seq[j]!.sig === seq[i]!.sig) j++
    if (j - i >= SAME && (!best || j - i > best.n)) best = { name: labelOf(seq[i]!), n: j - i }
    i = j
  }
  if (best) return { kind: 'same', ...best }
  for (const p of PERIODS)
    for (let s = 0; s + REPEATS * p <= seq.length; s++) {
      const head = seq.slice(s, s + p)
      if (head.every((t) => t.sig === head[0]!.sig)) continue
      let ok = true
      for (let i = s; i < s + (REPEATS - 1) * p && ok; i++) ok = seq[i]!.sig === seq[i + p]!.sig
      if (ok) return { kind: 'cycle', names: [...new Set(head.map(labelOf))] }
    }
  return null
}
