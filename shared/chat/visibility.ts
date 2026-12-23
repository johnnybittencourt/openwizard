// What the conversation shows of a turn, per the "Chamadas de ferramentas" and "Exibição da resposta" settings. Pure: the timeline
// builds its rows as always and these cut them down.
import type { Item, Row, TurnRow } from './rows.js'

export type ToolVisibility = 'showAll' | 'hideSuccessful' | 'hideAll' | 'zen'
export type StreamingMode = 'live' | 'paragraph' | 'turn'

/** Hide successful keeps what failed, was denied or is still running; Zen keeps only a finished turn's last text. Approvals,
 *  questions and the person's steers always stay. */
function turnWith(r: TurnRow, mode: Exclude<ToolVisibility, 'showAll'>): TurnRow {
  const lastText = r.items.map((i) => i.k).lastIndexOf('text')
  const keep = (i: Item, at: number): boolean => {
    if (i.k === 'tool') return mode === 'hideSuccessful' && i.tool.state !== 'ok'
    if (i.k === 'group') return mode === 'hideSuccessful' && i.failed > 0
    if (i.k === 'text') return mode !== 'zen' || (!r.active && at === lastText)
    return true
  }
  return { ...r, items: r.items.filter(keep), fold: null, header: null }
}

export const applyToolVisibility = <P>(list: Row<P>[], mode: ToolVisibility): Row<P>[] =>
  mode === 'showAll' ? list : list.map((r) => (r.k === 'turn' ? turnWith(r, mode) : r))

/** Hiding tool calls needs every step of a turn on hand, not the folded sentence: Zen alone keeps the folded form (its tail is the answer). */
export const unfoldsFor = (mode: ToolVisibility): boolean => mode === 'hideSuccessful' || mode === 'hideAll'

/** A reply still being written: live shows every character, paragraph only the paragraphs already closed by a blank line,
 *  turn nothing until the turn ends. A finished reply always shows whole. */
export function streamedText(text: string, streaming: boolean, mode: StreamingMode): string {
  if (!streaming || mode === 'live') return text
  if (mode === 'turn') return ''
  const cut = text.lastIndexOf('\n\n')
  if (cut === -1) return ''
  const head = text.slice(0, cut)
  // Never inside an open code block: it would flash raw and then reflow.
  return (head.match(/^```/gm) ?? []).length % 2 ? head.slice(0, head.lastIndexOf('```')).trimEnd() : head
}
