// Our own Markdown subset → AST. Safe by construction: no HTML, hrefs only http/https/mailto. Pure (UI + engine search).
export type Inl = { t: 'text'; v: string } | { t: 'strong' | 'em' | 'del'; c: Inl[] } | { t: 'code'; v: string }
  | { t: 'link'; href: string | null; c: Inl[]; file?: string /* no href: a path, opened beside the chat */ } | { t: 'img'; alt: string } | { t: 'br' }
export type Block = { t: 'h'; level: 1 | 2 | 3; c: Inl[] } | { t: 'p'; c: Inl[] }
  | { t: 'list'; ordered: boolean; start: number; items: { c: Inl[]; task: boolean | null; sub?: Block }[] }
  | { t: 'code'; lang: string; text: string; open: boolean }
  | { t: 'table'; align: ('l' | 'c' | 'r')[]; head: Inl[][]; rows: Inl[][][]; src: string }
  | { t: 'quote'; c: Block[] } | { t: 'hr' }
export type Table = Extract<Block, { t: 'table' }>

// ponytail: ceiling ~200 KB per message; above it the caller renders plain pre-wrap and parse skips all markup.
export const MD_MAX = 200_000

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/
const HEAD = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const QUOTE = /^ {0,3}> ?/
const ITEM = /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/
const SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const blank = (l: string) => !l.trim()
const indent = (l: string) => l.length - l.trimStart().length

export function parse(md: string): Block[] {
  if (md.length > MD_MAX) return [{ t: 'p', c: [{ t: 'text', v: md }] }]
  return blocks(md.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), 0)
}

const isTable = (ls: string[], i: number) => ls[i]!.includes('|') && i + 1 < ls.length && ls[i + 1]!.includes('|')
  && SEP.test(ls[i + 1]!) && cells(ls[i]!).length === cells(ls[i + 1]!).length
const starts = (ls: string[], i: number) => { const l = ls[i]!
  return FENCE.test(l) || HEAD.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l) || isTable(ls, i) }

function blocks(ls: string[], depth: number): Block[] {
  const out: Block[] = []
  let i = 0
  while (i < ls.length) {
    const l = ls[i]!
    let m: RegExpExecArray | null
    if (blank(l)) { i++; continue }
    if ((m = FENCE.exec(l))) {
      const mark = m[1]!, body: string[] = []
      let open = true
      for (i++; i < ls.length; i++) {
        const c = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(ls[i]!)
        if (c && c[1]![0] === mark[0] && c[1]!.length >= mark.length) { open = false; i++; break }
        body.push(ls[i]!)
      }
      if (open) while (body.length && blank(body.at(-1)!)) body.pop()
      out.push({ t: 'code', lang: m[2]!.toLowerCase(), text: body.join('\n'), open })
    } else if ((m = HEAD.exec(l))) {
      out.push({ t: 'h', level: Math.min(m[1]!.length, 3) as 1 | 2 | 3, c: inline(m[2] ?? '') }); i++
    } else if (HR.test(l)) { out.push({ t: 'hr' }); i++ }
    else if (QUOTE.test(l)) {
      const q: string[] = []
      while (i < ls.length && QUOTE.test(ls[i]!)) q.push(ls[i++]!.replace(QUOTE, ''))
      out.push({ t: 'quote', c: blocks(q, depth) })
    } else if (isTable(ls, i)) {
      const start = i, head = cells(l), n = head.length
      const align = cells(ls[i + 1]!).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'c' : 'r') : 'l') as 'l' | 'c' | 'r')
      const rows: Inl[][][] = []
      for (i += 2; i < ls.length && !blank(ls[i]!) && ls[i]!.includes('|'); i++) {
        const r = cells(ls[i]!).slice(0, n)
        while (r.length < n) r.push('')
        rows.push(r.map(inline))
      }
      out.push({ t: 'table', align, head: head.map(inline), rows, src: ls.slice(start, i).join('\n') })
    } else if (ITEM.test(l)) i = list(ls, i, depth, out)
    else {
      const p: string[] = []
      while (i < ls.length && !blank(ls[i]!) && (!p.length || !starts(ls, i))) p.push(ls[i++]!.trim())
      out.push({ t: 'p', c: inline(p.join('\n')) })
    }
  }
  return out
}

function cells(row: string): string[] {
  const s = row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '')
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'))
}

/** One list at the indent of ls[i]; pushes it (and any extra blocks an item held) to out; returns the next line. */
function list(ls: string[], i: number, depth: number, out: Block[]): number {
  const first = ITEM.exec(ls[i]!)!, base = first[1]!.length, ordered = /\d/.test(first[2]!)
  const b: Extract<Block, { t: 'list' }> = { t: 'list', ordered, start: ordered ? parseInt(first[2]!, 10) : 1, items: [] }
  out.push(b)
  let end = false
  while (!end && i < ls.length) {
    const m = ITEM.exec(ls[i]!)
    if (!m || m[1]!.length >= base + 2 || /\d/.test(m[2]!) !== ordered) break
    const task = /^\[([ xX])\]\s+/.exec(m[3]!)
    const text = [task ? m[3]!.slice(task[0].length) : m[3]!], sub: string[] = []
    for (i++; i < ls.length; i++) {
      const l = ls[i]!
      if (blank(l)) {
        let j = i + 1
        while (j < ls.length && blank(ls[j]!)) j++
        if (j < ls.length && indent(ls[j]!) >= base + 2) { sub.push(''); continue }
        if (!(j < ls.length && ITEM.test(ls[j]!))) end = true
        i = j; break
      }
      if (indent(l) >= base + 2) sub.push(l)
      else if (starts(ls, i)) break
      else text.push(l.trim()) // lazy continuation
    }
    if (depth >= 2) text.push(...sub.filter((s) => !blank(s)).map((s) => s.trim()))
    const cut = Math.min(...sub.filter((s) => !blank(s)).map(indent))
    const inner = depth >= 2 ? [] : blocks(sub.map((s) => s.slice(cut)), depth + 1)
    const c = inline(text.join('\n'))
    for (let p = inner[0]; p?.t === 'p'; p = inner[0]) c.push({ t: 'br' }, ...(inner.shift() as { c: Inl[] }).c)
    b.items.push({ c, task: task ? task[1] !== ' ' : null, ...(inner[0] && { sub: inner.shift()! }) })
    if (inner.length) { out.push(...inner); break } // more than one nested block: the list closes here
  }
  return i
}

const PUNCT = /[!-/:-@[-`{-~]/
const WORD = /[\p{L}\p{N}]/u
const URL_RE = /^https?:\/\/[^\s<>]+/
const TRIGGER = '\\\n`![h*_~'

export function safeHref(u: string): string | null {
  try { const x = new URL(u); return ['http:', 'https:', 'mailto:'].includes(x.protocol) ? x.href : null } catch { return null }
}

/** A link to a file the agent wrote ("docs/a.md", "src/a.ts:12", "C:\x\a.md#L3"): preserves line info; rejects URL schemes. */
export function fileHref(u: string): string | null {
  const s = u.trim()
  if (!s) return null
  const isWin = /^[a-z]:[\\/]/i.test(s)
  const base = s.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, '')
  const body = isWin ? base.slice(2) : base
  const lineMatch = /:\d+(?::\d+|-\d+)?$/.exec(body)
  const noLine = lineMatch ? body.slice(0, -lineMatch[0].length) : body
  if (lineMatch && !isWin && !/[\\/.]/.test(noLine)) return null
  if (!noLine || /[?#]/.test(noLine) || noLine.includes(':')) return null
  return s
}

export function inline(s: string): Inl[] {
  const out: Inl[] = []
  let buf = ''
  const push = (n: Inl) => { if (buf) out.push({ t: 'text', v: buf }); buf = ''; out.push(n) }
  for (let i = 0; i < s.length;) {
    const ch = s[i]!, prev = s[i - 1] ?? ' '
    if (!TRIGGER.includes(ch)) { buf += ch; i++; continue }
    const rest = s.slice(i)
    let m: RegExpExecArray | null
    if (ch === '\\' && PUNCT.test(s[i + 1] ?? '')) { buf += s[i + 1]; i += 2; continue }
    if (ch === '\n') { buf = buf.trimEnd(); push({ t: 'br' }); i++; continue }
    if (ch === '`') {
      const run = /^`+/.exec(rest)![0], end = run.length <= 2 ? s.indexOf(run, i + run.length) : -1
      if (end > 0 && s[end + run.length] !== '`') {
        const v = s.slice(i + run.length, end)
        push({ t: 'code', v: /^ .* $/.test(v) ? v.slice(1, -1) : v }); i = end + run.length; continue
      }
      buf += run; i += run.length; continue
    }
    if ((m = /^!\[([^\]]*)\]\([^)]*\)/.exec(rest))) { push({ t: 'img', alt: m[1]! }); i += m[0].length; continue }
    if (ch === '[' && (m = /^\[((?:\\.|[^\]\\])*)\]\(\s*(?:<([^<>\r\n]*)>|((?:[^()\s<>]|\([^()\s]*\))*))(?:\s+"[^"]*")?\s*\)/.exec(rest))) {
      const raw = m[2] ?? m[3] ?? ''
      const href = safeHref(raw), file = href ? null : fileHref(raw)
      push({ t: 'link', href, c: inline(m[1]!), ...(file && { file }) }); i += m[0].length; continue
    }
    if (ch === 'h' && !WORD.test(prev) && (m = URL_RE.exec(rest))) {
      const url = m[0].replace(/[.,;:!?)\]'"]+$/, '')
      push({ t: 'link', href: safeHref(url), c: [{ t: 'text', v: url }] }); i += url.length; continue
    }
    const d = rest.startsWith('~~') ? '~~' : rest.startsWith('**') ? '**' : rest.startsWith('__') ? '__' : ch === '*' || ch === '_' ? ch : ''
    if (d && !/\s/.test(s[i + d.length] ?? ' ') && (d[0] === '*' && d.length === 2 || d === '~~' || !WORD.test(prev))) {
      const end = close(s, i + d.length, d)
      if (end > 0) {
        push({ t: d === '~~' ? 'del' : d.length === 2 ? 'strong' : 'em', c: inline(s.slice(i + d.length, end)) })
        i = end + d.length; continue
      }
    }
    buf += ch; i++
  }
  if (buf) out.push({ t: 'text', v: buf })
  return out
}

function close(s: string, from: number, d: string): number {
  for (let j = s.indexOf(d, from + 1); j > 0; j = s.indexOf(d, j + 1)) {
    if (/\s/.test(s[j - 1]!) || s[j - 1] === '\\') continue
    if (d.length === 1 && (s[j + 1] === d || s[j - 1] === d)) continue // part of ** inside *…*
    if ((d[0] === '_' || d.length === 1) && WORD.test(s[j + d.length] ?? ' ')) continue
    return j
  }
  return -1
}

function plainInl(c: Inl[]): string {
  return c.map((n) => n.t === 'text' ? n.v : n.t === 'code' ? n.v : n.t === 'br' ? '\n'
    : n.t === 'img' ? n.alt : plainInl(n.c)).join('')
}

/** Text in rendered order: link text (not the URL), image alt, code text, no fence markers. Search runs on this. */
export function plainText(b: Block[]): string {
  return b.map((x): string => {
    switch (x.t) {
      case 'h': case 'p': return plainInl(x.c)
      case 'code': return x.text
      case 'quote': return plainText(x.c)
      case 'hr': return ''
      case 'list': return x.items.map((it) => plainInl(it.c) + (it.sub ? '\n' + plainText([it.sub]) : '')).join('\n')
      case 'table': return [x.head, ...x.rows].map((r) => r.map((c) => plainInl(c)).join('\t')).join('\n')
    }
  }).filter(Boolean).join('\n')
}


export function tableToCsv(b: Table): string {
  const q = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
  return [b.head, ...b.rows].map((r) => r.map((c) => q(plainInl(c))).join(',')).join('\r\n')
}

export const tableToMd = (b: Table): string => b.src
