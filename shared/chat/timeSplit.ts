// Per-turn Time Split: splits a finished turn's wall-clock duration into working / tools / waiting-for-person from existing timestamps.
import type { AttentionView, ToolView, TurnSummaryView } from '../views.js'

export type TimeSplit = {
  totalMs: number
  workingMs: number
  toolsMs: number
  waitingMs: number
  workingPct: number
  toolsPct: number
  waitingPct: number
  /** True when the split reflects actual tool/attention timestamps (or a pure-text turn with 0 steps). */
  detailed: boolean
}

type Span = readonly [start: number, end: number]

function clampSpan(start: number, end: number, lo: number, hi: number): Span | null {
  const a = Math.max(lo, Math.min(hi, start))
  const b = Math.max(lo, Math.min(hi, end))
  return b > a ? [a, b] : null
}

function mergeSpans(spans: readonly Span[]): Span[] {
  if (!spans.length) return []
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out: Span[] = [sorted[0]!]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!
    const prev = out[out.length - 1]!
    if (cur[0] <= prev[1]) out[out.length - 1] = [prev[0], Math.max(prev[1], cur[1])]
    else out.push(cur)
  }
  return out
}

function spanDuration(spans: readonly Span[]): number {
  let sum = 0
  for (const [a, b] of spans) sum += b - a
  return sum
}

/** Subtracts merged `cut` intervals from merged `base` intervals so no millisecond is double-counted. */
function subtractSpans(base: readonly Span[], cut: readonly Span[]): Span[] {
  if (!base.length || !cut.length) return [...base]
  const out: Span[] = []
  for (const [b0, b1] of base) {
    let cur = b0
    for (const [c0, c1] of cut) {
      if (c1 <= cur) continue
      if (c0 >= b1) break
      if (c0 > cur) out.push([cur, c0])
      cur = Math.max(cur, c1)
      if (cur >= b1) break
    }
    if (cur < b1) out.push([cur, b1])
  }
  return out
}

/** Computes working / tools / waiting split for a finished turn using existing timestamps. Returns null if the turn is unfinished or has 0 ms duration. */
export function computeTimeSplit(
  turn: Pick<TurnSummaryView, 'id' | 'startedAt' | 'endedAt' | 'steps'>,
  tools: readonly ToolView[] = [],
  attention: readonly AttentionView[] = [],
): TimeSplit | null {
  if (turn.endedAt === null) return null
  const start = turn.startedAt
  const end = turn.endedAt
  const totalMs = Math.max(0, end - start)
  if (totalMs <= 0) return null

  const turnTools = tools.filter((t) => t.turnId === turn.id)
  const turnAttention = attention.filter((a) => a.turnId === turn.id)

  // If the turn had tool steps but they have not been fetched into memory yet, report non-detailed rather than inventing tool time.
  if (turn.steps > 0 && turnTools.length === 0) {
    return {
      totalMs,
      workingMs: totalMs,
      toolsMs: 0,
      waitingMs: 0,
      workingPct: 100,
      toolsPct: 0,
      waitingPct: 0,
      detailed: false,
    }
  }

  const attentionByTool = new Map<string, AttentionView>()
  for (const a of turnAttention) {
    if (a.toolId) attentionByTool.set(a.toolId, a)
  }

  const waitSpans: Span[] = []
  const toolSpans: Span[] = []

  for (const tool of turnTools) {
    const tEnd = tool.endedAt ?? end
    const a = (tool.attentionId ? turnAttention.find((x) => x.id === tool.attentionId) : undefined)
      ?? attentionByTool.get(tool.id)
    const waited = a && clampSpan(a.createdAt ?? tool.startedAt, Math.min(a.closedAt ?? tEnd, tEnd), start, end)
    if (waited) waitSpans.push(waited)
    // The whole call counts as tool time; the wait for the person is taken out of it below.
    const ran = tool.state !== 'denied' && clampSpan(tool.startedAt, tEnd, start, end)
    if (ran) toolSpans.push(ran)
  }

  const mergedWait = mergeSpans(waitSpans)
  const mergedTools = subtractSpans(mergeSpans(toolSpans), mergedWait)

  const waitingMs = spanDuration(mergedWait)
  const toolsMs = spanDuration(mergedTools)
  const workingMs = Math.max(0, totalMs - toolsMs - waitingMs)

  const workingPct = Math.round((workingMs / totalMs) * 100)
  const toolsPct = Math.round((toolsMs / totalMs) * 100)
  const waitingPct = Math.max(0, 100 - workingPct - toolsPct)

  return {
    totalMs,
    workingMs,
    toolsMs,
    waitingMs,
    workingPct,
    toolsPct,
    waitingPct,
    detailed: true,
  }
}
