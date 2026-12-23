import type { FlowLayout } from '../../shared/views.js'

export const W = 264 // node width; ports sit on the header row, so no height is ever measured
export const GAP = 64
const ROW = 240
type P = { x: number; y: number }

/** Where a node sits: its saved spot, else a two-column zigzag (1 2 / 4 3 / 5 6…) that stays readable at 100 %. */
export const posOf = (layout: FlowLayout, id: string, i: number): P => {
  if (layout[id]) return layout[id]
  const row = Math.floor(i / 2), col = row % 2 ? 1 - (i % 2) : i % 2
  return { x: 40 + col * (W + GAP * 2), y: 40 + row * ROW }
}

/** Where the next node goes: beside a dragged last node, else the zigzag's next slot; lower while another node is there. */
export function nextSlot(layout: FlowLayout, ids: string[]): P {
  const taken = ids.map((id, i) => posOf(layout, id, i))
  const last = layout[ids.at(-1)!]
  const p = last ? { x: last.x + W + GAP * 2, y: last.y } : { ...posOf({}, '', ids.length) }
  while (taken.some((q) => Math.abs(q.x - p.x) < W && Math.abs(q.y - p.y) < ROW)) p.y += ROW
  return p
}
