// "Renderizar fórmulas": $...$ and $$...$$ in a message become placeholders before the Markdown parse (so `_` and `*` inside
// a formula are not emphasis) and are drawn by KaTeX afterwards. Code fences and code spans are never touched.
export type MathSpan = { tex: string; display: boolean }
export const MATH_MARK = /(\d+)/

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const INLINE = /\$\$([^\n]+?)\$\$|(?<![\\$])\$(?!\s)([^\n$]*?[^\s\\$])\$(?![\d$])/g

/** Replaces formulas with private-use placeholders; `spans[i]` is the formula behind placeholder i. */
export function extractMath(md: string): { text: string; spans: MathSpan[] } {
  if (!md.includes('$')) return { text: md, spans: [] }
  const spans: MathSpan[] = []
  const mark = (tex: string, display: boolean) => `${spans.push({ tex: tex.trim(), display }) - 1}`
  const out: string[] = []
  const lines = md.split('\n')
  let fence: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!
    const f = FENCE.exec(l)
    if (fence) {
      out.push(l)
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && !l.slice(f[0].length).trim()) fence = null
      continue
    }
    if (f) {
      fence = f[1]!
      out.push(l)
      continue
    }
    if (l.trim() === '$$') { // a display block over several lines
      const end = lines.findIndex((x, j) => j > i && x.trim() === '$$')
      if (end > i) {
        out.push(mark(lines.slice(i + 1, end).join('\n'), true))
        i = end
        continue
      }
    }
    // inline code stays as it is: only the text between code spans is searched
    out.push(l.split(/(`+[^`]*`+)/).map((part, k) => (k % 2 ? part : part.replace(INLINE, (_m, d: string | undefined, s: string | undefined) => (d !== undefined ? mark(d, true) : mark(s!, false))))).join(''))
  }
  return { text: out.join('\n'), spans }
}
