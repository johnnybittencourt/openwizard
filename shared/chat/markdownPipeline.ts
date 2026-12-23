// Zero-dependency CommonMark + GFM Markdown AST parser and URL sanitizer for chat messages.
// Safe by construction: raw HTML never executes (always literal text), unsafe URL schemes are blocked.
import { detectMarkdownSyntax, type MarkdownSyntaxHints } from './markdownSyntaxGates.js'
import { splitPathAndLine } from './openTarget.js'

export type MdAlign = 'left' | 'center' | 'right' | null

export type MdInline =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'strong'; readonly children: readonly MdInline[] }
  | { readonly type: 'em'; readonly children: readonly MdInline[] }
  | { readonly type: 'del'; readonly children: readonly MdInline[] }
  | { readonly type: 'code'; readonly value: string; readonly insideLink: boolean }
  | { readonly type: 'link'; readonly url: string; readonly title?: string; readonly children: readonly MdInline[] }
  | { readonly type: 'image'; readonly alt: string; readonly url: string; readonly title?: string }
  | { readonly type: 'br' }
  | { readonly type: 'footnoteRef'; readonly label: string; readonly index: number }
  | { readonly type: 'math'; readonly index: number }

export interface MdListItem {
  readonly checked: boolean | null
  readonly children: readonly MdBlock[]
}

export interface MdTableBlock {
  readonly type: 'table'
  readonly align: readonly MdAlign[]
  readonly head: readonly (readonly MdInline[])[]
  readonly rows: readonly (readonly (readonly MdInline[])[])[]
  readonly src: string
}

export type MdBlock =
  | { readonly type: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly children: readonly MdInline[] }
  | { readonly type: 'paragraph'; readonly children: readonly MdInline[] }
  | { readonly type: 'code'; readonly lang: string; readonly meta: string; readonly value: string }
  | { readonly type: 'blockquote'; readonly children: readonly MdBlock[] }
  | { readonly type: 'list'; readonly ordered: boolean; readonly start: number; readonly items: readonly MdListItem[] }
  | MdTableBlock
  | { readonly type: 'hr' }

export interface MdFootnoteEntry {
  readonly label: string
  readonly index: number
  readonly blocks: readonly MdBlock[]
}

export interface MdDocument {
  readonly blocks: readonly MdBlock[]
  readonly footnotes: readonly MdFootnoteEntry[]
}

interface LinkDef {
  readonly url: string
  readonly title?: string
}

interface ParseContext {
  readonly defs: ReadonlyMap<string, LinkDef>
  readonly footnoteSources: ReadonlyMap<string, string>
  readonly footnoteOrder: string[]
  readonly footnoteIndices: Map<string, number>
  readonly mathPlaceholders: boolean
  readonly hints: MarkdownSyntaxHints
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/
const BLOCKED_SCHEME_RE = /^(?:javascript|vbscript|data|blob):/i
const ALLOWED_SCHEME_RE = /^(?:https?|mailto|file):/i
const ANY_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const UNFINISHED_DRIVE_PATH_RE = /(?:^|[\s([{"'])[A-Za-z]:(?:[\\/]\S*)?$/

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * URL sanitizer for rendered markdown links: allows safe web protocols (`http`, `https`, `mailto`),
 * `file:` URIs, fragment links, Windows drive paths, and relative/absolute local file paths (including `:line`),
 * while stripping unsafe or unknown schemes such as `javascript:` or `data:`.
 */
export function markdownUrlTransform(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  const unwrapped = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed
  if (!unwrapped) return ''
  const decoded = safeDecode(unwrapped)
  if (BLOCKED_SCHEME_RE.test(unwrapped) || BLOCKED_SCHEME_RE.test(decoded)) return ''
  if (ALLOWED_SCHEME_RE.test(unwrapped)) return unwrapped
  if (WINDOWS_DRIVE_RE.test(unwrapped) || WINDOWS_DRIVE_RE.test(decoded)) return unwrapped
  if (unwrapped.startsWith('#')) return unwrapped
  const { path: stripped } = splitPathAndLine(decoded)
  if (stripped && !ANY_SCHEME_RE.test(stripped)) return unwrapped
  return ''
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const QUOTE_RE = /^ {0,3}> ?/
const LIST_ITEM_RE = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/
const TASK_PREFIX_RE = /^\[([ xX])\][ \t]+/
const TABLE_SEP_RE = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/
const REF_DEF_LINE_RE = /^ {0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*(.+)$/
const FOOTNOTE_DEF_LINE_RE = /^ {0,3}\[\^([^\s\]\n]+)\]:[ \t]*(.*)$/

const isBlank = (line: string): boolean => line.trim().length === 0
const lineIndent = (line: string): number => {
  let n = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === ' ') n += 1
    else if (ch === '\t') n += 4 - (n % 4)
    else break
  }
  return n
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

function parseLinkDestinationAndTitle(raw: string): { url: string; title?: string } | null {
  const s = raw.trim()
  if (!s) return null
  let url = ''
  let idx = 0
  if (s[0] === '<') {
    const end = s.indexOf('>', 1)
    if (end < 0) return null
    url = s.slice(1, end)
    idx = end + 1
  } else {
    let depth = 0
    while (idx < s.length) {
      const ch = s[idx]!
      if (/\s/.test(ch)) break
      if (ch === '\\' && idx + 1 < s.length && !WINDOWS_DRIVE_RE.test(s)) {
        url += s[idx + 1]!
        idx += 2
        continue
      }
      if (ch === '(') depth++
      else if (ch === ')') {
        if (depth === 0) break
        depth--
      }
      url += ch
      idx++
    }
  }
  const rest = s.slice(idx).trim()
  if (!rest) return { url }
  const first = rest[0]
  const last = rest[rest.length - 1]
  if (
    rest.length >= 2 &&
    ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '(' && last === ')'))
  ) {
    return { url, title: rest.slice(1, -1) }
  }
  return null
}

/** Splits a GFM table row into cells, respecting escaped pipes (`\|`) and inline code spans. */
function splitTableRow(row: string): string[] {
  let s = row.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  let inCode = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch === '`') {
      let run = 1
      while (s[i + run] === '`') run++
      cur += s.slice(i, i + run)
      if (inCode === 0) inCode = run
      else if (inCode === run) inCode = 0
      i += run - 1
      continue
    }
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|'
      i++
      continue
    }
    if (ch === '|' && inCode === 0) {
      cells.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}

function isTableAt(lines: readonly string[], i: number, hasTables: boolean): boolean {
  if (!hasTables || i + 1 >= lines.length) return false
  const head = lines[i]!
  const sep = lines[i + 1]!
  if (!head.includes('|') || !sep.includes('|')) return false
  if (!TABLE_SEP_RE.test(sep)) return false
  return splitTableRow(head).length === splitTableRow(sep).length
}

function isBlockStarter(lines: readonly string[], i: number, ctx: ParseContext): boolean {
  const line = lines[i]!
  return (
    FENCE_OPEN_RE.test(line) ||
    ATX_HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    LIST_ITEM_RE.test(line) ||
    isTableAt(lines, i, ctx.hints.hasTables)
  )
}

function parseBlocks(lines: readonly string[], ctx: ParseContext, depth: number): MdBlock[] {
  const out: MdBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (isBlank(line)) {
      i++
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      const info = (fenceMatch[2] ?? '').trim()
      // Backtick fences cannot have backticks in the info string (CommonMark 4.5).
      if (!(marker[0] === '`' && info.includes('`'))) {
        const spaceIdx = info.search(/\s/)
        const lang = (spaceIdx >= 0 ? info.slice(0, spaceIdx) : info).toLowerCase()
        const meta = spaceIdx >= 0 ? info.slice(spaceIdx + 1).trim() : ''
        const body: string[] = []
        for (i++; i < lines.length; i++) {
          const cur = lines[i]!
          const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(cur)
          if (closeMatch && closeMatch[1]![0] === marker[0] && closeMatch[1]!.length >= marker.length) {
            i++
            break
          }
          body.push(cur)
        }
        out.push({ type: 'code', lang, meta, value: body.join('\n') })
        continue
      }
    }

    const headMatch = ATX_HEADING_RE.exec(line)
    if (headMatch) {
      const level = headMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6
      out.push({ type: 'heading', level, children: parseInline(headMatch[2] ?? '', ctx, false) })
      i++
      continue
    }

    if (HR_RE.test(line)) {
      out.push({ type: 'hr' })
      i++
      continue
    }

    if (QUOTE_RE.test(line)) {
      const quoted: string[] = []
      while (i < lines.length && QUOTE_RE.test(lines[i]!)) {
        quoted.push(lines[i]!.replace(QUOTE_RE, ''))
        i++
      }
      out.push({ type: 'blockquote', children: parseBlocks(quoted, ctx, depth + 1) })
      continue
    }

    if (isTableAt(lines, i, ctx.hints.hasTables)) {
      const start = i
      const headCells = splitTableRow(line)
      const colCount = headCells.length
      const align: MdAlign[] = splitTableRow(lines[i + 1]!).map((cell) => {
        const starts = cell.startsWith(':')
        const ends = cell.endsWith(':')
        if (starts && ends) return 'center'
        if (ends) return 'right'
        if (starts) return 'left'
        return null
      })
      const rows: (readonly MdInline[])[][] = []
      for (i += 2; i < lines.length && !isBlank(lines[i]!) && lines[i]!.includes('|'); i++) {
        const rawRow = splitTableRow(lines[i]!).slice(0, colCount)
        while (rawRow.length < colCount) rawRow.push('')
        rows.push(rawRow.map((cell) => parseInline(cell, ctx, false)))
      }
      out.push({
        type: 'table',
        align,
        head: headCells.map((cell) => parseInline(cell, ctx, false)),
        rows,
        src: lines.slice(start, i).join('\n'),
      })
      continue
    }

    if (LIST_ITEM_RE.test(line)) {
      i = parseList(lines, i, ctx, depth, out)
      continue
    }

    const paraLines: string[] = []
    while (i < lines.length && !isBlank(lines[i]!) && (paraLines.length === 0 || !isBlockStarter(lines, i, ctx))) {
      paraLines.push(lines[i]!.trimStart())
      i++
    }
    out.push({ type: 'paragraph', children: parseInline(paraLines.join('\n'), ctx, false) })
  }
  return out
}

function parseList(
  lines: readonly string[],
  startIdx: number,
  ctx: ParseContext,
  depth: number,
  out: MdBlock[],
): number {
  const first = LIST_ITEM_RE.exec(lines[startIdx]!)!
  const baseIndent = first[1]!.length
  const ordered = /\d/.test(first[2]!)
  const startNum = ordered ? Number.parseInt(first[2]!, 10) : 1
  const items: MdListItem[] = []
  let i = startIdx
  let closed = false

  while (!closed && i < lines.length) {
    const match = LIST_ITEM_RE.exec(lines[i]!)
    if (!match || match[1]!.length >= baseIndent + 2 || /\d/.test(match[2]!) !== ordered) break

    const rawFirst = match[3]!
    const taskMatch = ctx.hints.hasTaskLists ? TASK_PREFIX_RE.exec(rawFirst) : null
    const checked = taskMatch ? taskMatch[1]!.toLowerCase() === 'x' : null
    const firstText = taskMatch ? rawFirst.slice(taskMatch[0].length) : rawFirst

    const textLines = [firstText]
    const subLines: string[] = []
    for (i++; i < lines.length; i++) {
      const cur = lines[i]!
      if (isBlank(cur)) {
        let j = i + 1
        while (j < lines.length && isBlank(lines[j]!)) j++
        if (j < lines.length && lineIndent(lines[j]!) >= baseIndent + 2) {
          subLines.push('')
          continue
        }
        if (!(j < lines.length && LIST_ITEM_RE.test(lines[j]!))) closed = true
        i = j
        break
      }
      if (lineIndent(cur) >= baseIndent + 2) {
        subLines.push(cur)
      } else if (isBlockStarter(lines, i, ctx)) {
        break
      } else {
        textLines.push(cur.trim())
      }
    }

    const itemBlocks: MdBlock[] = [{ type: 'paragraph', children: parseInline(textLines.join('\n'), ctx, false) }]
    const nonBlankSub = subLines.filter((s) => !isBlank(s))
    if (nonBlankSub.length > 0 && depth < 4) {
      const minCut = Math.min(...nonBlankSub.map(lineIndent))
      const dedented = subLines.map((s) => {
        if (isBlank(s)) return ''
        let removed = 0
        let pos = 0
        while (pos < s.length && removed < minCut) {
          if (s[pos] === '\t') removed += 4 - (removed % 4)
          else if (s[pos] === ' ') removed += 1
          else break
          pos++
        }
        return s.slice(pos)
      })
      itemBlocks.push(...parseBlocks(dedented, ctx, depth + 1))
    } else if (nonBlankSub.length > 0) {
      itemBlocks.push({ type: 'paragraph', children: parseInline(nonBlankSub.map((s) => s.trim()).join('\n'), ctx, false) })
    }

    items.push({ checked, children: itemBlocks })
  }

  out.push({ type: 'list', ordered, start: startNum, items })
  return i
}

// --- Inline parsing ---

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  bull: '\u2022',
  middot: '\u00B7',
  times: '\u00D7',
  divide: '\u00F7',
  plusmn: '\u00B1',
  rarr: '\u2192',
  larr: '\u2190',
  uarr: '\u2191',
  darr: '\u2193',
}

const ASCII_PUNCT_RE = /[!-/:-@[-`{-~]/
const WORD_CHAR_RE = /[\p{L}\p{N}]/u
const ENTITY_AT_START_RE = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/
const ANGLE_URL_RE = /^<((?:https?|mailto):[^\s<>]+)>/i
const ANGLE_EMAIL_RE = /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)>/
const BARE_URL_RE = /^https?:\/\/[^\s<>]+/i
const BARE_WWW_RE = /^www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[^\s<>]*)?/i
const BARE_EMAIL_RE = /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/
const MATH_PLACEHOLDER_RE = /^\uE000(\d+)\uE001/

function decodeEntityAt(rest: string): { value: string; length: number } | null {
  const m = ENTITY_AT_START_RE.exec(rest)
  if (!m) return null
  if (m[1] !== undefined) {
    const code = Number.parseInt(m[1], 10)
    if (code === 0 || code > 0x10ffff) return { value: '\uFFFD', length: m[0].length }
    return { value: String.fromCodePoint(code), length: m[0].length }
  }
  if (m[2] !== undefined) {
    const code = Number.parseInt(m[2], 16)
    if (code === 0 || code > 0x10ffff) return { value: '\uFFFD', length: m[0].length }
    return { value: String.fromCodePoint(code), length: m[0].length }
  }
  const named = NAMED_ENTITIES[m[3]!]
  return named !== undefined ? { value: named, length: m[0].length } : null
}

/** Finds matching `]` starting after `[` at `openIdx`, respecting escapes, code spans, and nested brackets. */
function findClosingBracket(s: string, openIdx: number): number {
  let depth = 1
  for (let i = openIdx + 1; i < s.length; i++) {
    const ch = s[i]!
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '`') {
      let run = 1
      while (s[i + run] === '`') run++
      const close = findClosingBackticks(s, i + run, run)
      if (close >= 0) {
        i = close + run - 1
        continue
      }
      i += run - 1
      continue
    }
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findClosingBackticks(s: string, from: number, len: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] !== '`') continue
    let run = 1
    while (s[i + run] === '`') run++
    if (run === len) return i
    i += run - 1
  }
  return -1
}

/** Parses inline `(destination "optional title")` starting at `openParenIdx`. */
function parseInlineLinkTarget(
  s: string,
  openParenIdx: number,
): { url: string; title?: string; endIdx: number } | null {
  if (s[openParenIdx] !== '(') return null
  let i = openParenIdx + 1
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n')) i++
  if (i >= s.length) return null
  if (s[i] === ')') return { url: '', endIdx: i + 1 }

  let url = ''
  if (s[i] === '<') {
    const start = i + 1
    let end = start
    while (end < s.length && s[end] !== '>' && s[end] !== '\n') {
      if (s[end] === '<') return null
      end++
    }
    if (s[end] !== '>') return null
    url = s.slice(start, end)
    i = end + 1
  } else {
    const start = i
    const isWinDrive = WINDOWS_DRIVE_RE.test(s.slice(start))
    let parenDepth = 0
    while (i < s.length) {
      const ch = s[i]!
      if (ch === ' ' || ch === '\t' || ch === '\n') break
      if (ch === '\\' && i + 1 < s.length && !isWinDrive && ASCII_PUNCT_RE.test(s[i + 1]!)) {
        url += s[i + 1]!
        i += 2
        continue
      }
      if (ch === '(') {
        parenDepth++
        url += ch
        i++
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth--
        url += ch
        i++
        continue
      }
      url += ch
      i++
    }
  }

  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n')) i++
  let title: string | undefined
  if (i < s.length && (s[i] === '"' || s[i] === "'" || s[i] === '(')) {
    const openQuote = s[i]!
    const closeQuote = openQuote === '(' ? ')' : openQuote
    i++
    let t = ''
    while (i < s.length && s[i] !== closeQuote) {
      if (s[i] === '\\' && i + 1 < s.length) {
        t += s[i + 1]!
        i += 2
        continue
      }
      t += s[i]!
      i++
    }
    if (s[i] !== closeQuote) return null
    title = t
    i++
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n')) i++
  }

  if (s[i] !== ')') return null
  return title !== undefined ? { url, title, endIdx: i + 1 } : { url, endIdx: i + 1 }
}

function stripTrailingAutolinkPunct(raw: string): string {
  let u = raw
  while (u.length > 0) {
    const last = u[u.length - 1]!
    if (/[.,;:!?'"\]]/.test(last)) {
      u = u.slice(0, -1)
      continue
    }
    if (last === ')') {
      const opens = (u.match(/\(/g) ?? []).length
      const closes = (u.match(/\)/g) ?? []).length
      if (closes > opens) {
        u = u.slice(0, -1)
        continue
      }
    }
    break
  }
  return u
}

function findEmphasisClose(s: string, from: number, delim: string): number {
  const len = delim.length
  const ch = delim[0]!
  for (let j = s.indexOf(delim, from); j >= 0; j = s.indexOf(delim, j + 1)) {
    if (j === from) continue
    const before = s[j - 1] ?? ' '
    if (/\s/.test(before) || before === '\\') continue
    if (len === 1 && (s[j + 1] === ch || before === ch)) continue
    if (ch === '_' && WORD_CHAR_RE.test(s[j + len] ?? ' ')) continue
    return j
  }
  return -1
}

function parseInline(s: string, ctx: ParseContext, insideLink: boolean): MdInline[] {
  const out: MdInline[] = []
  let buf = ''
  const flush = (): void => {
    if (buf) {
      out.push({ type: 'text', value: buf })
      buf = ''
    }
  }
  const push = (node: MdInline): void => {
    flush()
    out.push(node)
  }

  for (let i = 0; i < s.length;) {
    const ch = s[i]!
    const prev = i > 0 ? s[i - 1]! : ' '

    // Math placeholder token emitted by extractMath()
    if (ctx.mathPlaceholders && ch === '\uE000') {
      const m = MATH_PLACEHOLDER_RE.exec(s.slice(i))
      if (m) {
        push({ type: 'math', index: Number(m[1]) })
        i += m[0].length
        continue
      }
    }

    // Backslash escape (preserving Windows drive backslashes like C:\Users\me\.env)
    if (ch === '\\' && i + 1 < s.length) {
      const next = s[i + 1]!
      if (next === '\n') {
        push({ type: 'br' })
        i += 2
        continue
      }
      if (ASCII_PUNCT_RE.test(next)) {
        if (UNFINISHED_DRIVE_PATH_RE.test(buf)) {
          buf += '\\'
          i++
          continue
        }
        buf += next
        i += 2
        continue
      }
    }

    // Hard break on two trailing spaces + newline
    if (ch === '\n') {
      if (buf.endsWith('  ')) {
        buf = buf.replace(/ +$/, '')
        push({ type: 'br' })
      } else {
        buf += '\n'
      }
      i++
      continue
    }

    // HTML entities
    if (ch === '&' && ctx.hints.hasEntities) {
      const ent = decodeEntityAt(s.slice(i))
      if (ent) {
        buf += ent.value
        i += ent.length
        continue
      }
    }

    // Inline code span
    if (ch === '`') {
      let run = 1
      while (s[i + run] === '`') run++
      const close = findClosingBackticks(s, i + run, run)
      if (close >= 0) {
        let codeVal = s.slice(i + run, close).replace(/\n/g, ' ')
        if (codeVal.length >= 2 && codeVal.startsWith(' ') && codeVal.endsWith(' ') && /[^ ]/.test(codeVal)) {
          codeVal = codeVal.slice(1, -1)
        }
        push({ type: 'code', value: codeVal, insideLink })
        i = close + run
        continue
      }
      buf += s.slice(i, i + run)
      i += run
      continue
    }

    // Image ![alt](url) or ![alt][ref]
    if (ch === '!' && s[i + 1] === '[') {
      const closeBracket = findClosingBracket(s, i + 1)
      if (closeBracket >= 0) {
        const alt = s.slice(i + 2, closeBracket)
        if (s[closeBracket + 1] === '(') {
          const target = parseInlineLinkTarget(s, closeBracket + 1)
          if (target) {
            push({ type: 'image', alt, url: target.url, ...(target.title !== undefined ? { title: target.title } : {}) })
            i = target.endIdx
            continue
          }
        } else if (s[closeBracket + 1] === '[') {
          const closeRef = findClosingBracket(s, closeBracket + 1)
          if (closeRef >= 0) {
            const refKey = normalizeLabel(s.slice(closeBracket + 2, closeRef) || alt)
            const def = ctx.defs.get(refKey)
            if (def) {
              push({ type: 'image', alt, url: def.url, ...(def.title !== undefined ? { title: def.title } : {}) })
              i = closeRef + 1
              continue
            }
          }
        }
      }
    }

    // Footnote reference [^label]
    if (!insideLink && ch === '[' && s[i + 1] === '^' && ctx.hints.hasFootnotes) {
      const fnMatch = /^\[\^([^\s\]\n]+)\]/.exec(s.slice(i))
      if (fnMatch) {
        const label = normalizeLabel(fnMatch[1]!)
        if (ctx.footnoteSources.has(label)) {
          let index = ctx.footnoteIndices.get(label)
          if (index === undefined) {
            ctx.footnoteOrder.push(label)
            index = ctx.footnoteOrder.length
            ctx.footnoteIndices.set(label, index)
          }
          push({ type: 'footnoteRef', label, index })
          i += fnMatch[0].length
          continue
        }
      }
    }

    // Links: inline [text](url), full ref [text][ref], collapsed [ref][], shortcut [ref]
    if (!insideLink && ch === '[') {
      const closeBracket = findClosingBracket(s, i)
      if (closeBracket >= 0) {
        const labelText = s.slice(i + 1, closeBracket)
        if (s[closeBracket + 1] === '(') {
          const target = parseInlineLinkTarget(s, closeBracket + 1)
          if (target) {
            push({
              type: 'link',
              url: target.url,
              ...(target.title !== undefined ? { title: target.title } : {}),
              children: parseInline(labelText, ctx, true),
            })
            i = target.endIdx
            continue
          }
        } else if (ctx.defs.size > 0) {
          if (s[closeBracket + 1] === '[') {
            const closeRef = findClosingBracket(s, closeBracket + 1)
            if (closeRef >= 0) {
              const refLabel = s.slice(closeBracket + 2, closeRef)
              const def = ctx.defs.get(normalizeLabel(refLabel || labelText))
              if (def) {
                push({
                  type: 'link',
                  url: def.url,
                  ...(def.title !== undefined ? { title: def.title } : {}),
                  children: parseInline(labelText, ctx, true),
                })
                i = closeRef + 1
                continue
              }
            }
          }
          const shortcutDef = ctx.defs.get(normalizeLabel(labelText))
          if (shortcutDef) {
            push({
              type: 'link',
              url: shortcutDef.url,
              ...(shortcutDef.title !== undefined ? { title: shortcutDef.title } : {}),
              children: parseInline(labelText, ctx, true),
            })
            i = closeBracket + 1
            continue
          }
        }
      }
    }

    // Angle-bracket autolinks <https://...> and <me@example.com>
    if (!insideLink && ch === '<' && ctx.hints.hasAutolinks) {
      const rest = s.slice(i)
      const urlAuto = ANGLE_URL_RE.exec(rest)
      if (urlAuto) {
        const url = urlAuto[1]!
        push({ type: 'link', url, children: [{ type: 'text', value: url }] })
        i += urlAuto[0].length
        continue
      }
      const mailAuto = ANGLE_EMAIL_RE.exec(rest)
      if (mailAuto) {
        const email = mailAuto[1]!
        push({ type: 'link', url: `mailto:${email}`, children: [{ type: 'text', value: email }] })
        i += mailAuto[0].length
        continue
      }
    }

    // GFM bare autolinks (http(s)://, www., email)
    if (!insideLink && ctx.hints.hasAutolinks && !WORD_CHAR_RE.test(prev) && prev !== '\\') {
      const lowerCh = ch.toLowerCase()
      if (lowerCh === 'h') {
        const m = BARE_URL_RE.exec(s.slice(i))
        if (m) {
          const url = stripTrailingAutolinkPunct(m[0]!)
          if (url.length > 'http://'.length) {
            push({ type: 'link', url, children: [{ type: 'text', value: url }] })
            i += url.length
            continue
          }
        }
      } else if (lowerCh === 'w') {
        const m = BARE_WWW_RE.exec(s.slice(i))
        if (m) {
          const raw = stripTrailingAutolinkPunct(m[0]!)
          push({ type: 'link', url: `http://${raw}`, children: [{ type: 'text', value: raw }] })
          i += raw.length
          continue
        }
      } else if (/[A-Za-z0-9._+-]/.test(ch)) {
        const m = BARE_EMAIL_RE.exec(s.slice(i))
        if (m) {
          const email = m[0]!
          const after = s[i + email.length] ?? ' '
          if (!WORD_CHAR_RE.test(after) && after !== '@') {
            push({ type: 'link', url: `mailto:${email}`, children: [{ type: 'text', value: email }] })
            i += email.length
            continue
          }
        }
      }
    }

    // Strikethrough & Emphasis
    if (ch === '~' || ch === '*' || ch === '_') {
      const rest = s.slice(i)
      const delim =
        rest.startsWith('~~') && ctx.hints.hasStrikethrough
          ? '~~'
          : rest.startsWith('**')
            ? '**'
            : rest.startsWith('__')
              ? '__'
              : ch === '*' || ch === '_'
                ? ch
                : ''
      if (
        delim &&
        !/\s/.test(s[i + delim.length] ?? ' ') &&
        (delim === '**' || delim === '~~' || delim === '*' || !WORD_CHAR_RE.test(prev))
      ) {
        const close = findEmphasisClose(s, i + delim.length, delim)
        if (close > 0) {
          const inner = parseInline(s.slice(i + delim.length, close), ctx, insideLink)
          push({
            type: delim === '~~' ? 'del' : delim.length === 2 ? 'strong' : 'em',
            children: inner,
          })
          i = close + delim.length
          continue
        }
      }
    }

    buf += ch
    i++
  }

  flush()
  return out
}

/** Parses a CommonMark + GFM Markdown document into a structured AST with reference links and footnotes resolved. */
export function parseMarkdownDocument(
  rawSource: string,
  options?: { readonly mathPlaceholders?: boolean },
): MdDocument {
  const withoutBom = rawSource.startsWith('\uFEFF') ? rawSource.slice(1) : rawSource
  const normalized = withoutBom.replace(/\r\n?/g, '\n')
  const hints = detectMarkdownSyntax(normalized)

  const rawLines = normalized.split('\n')
  const defs = new Map<string, LinkDef>()
  const footnoteSources = new Map<string, string>()

  let bodyLines: string[] = rawLines
  if (hints.hasRefDefs || hints.hasFootnotes) {
    bodyLines = []
    let fence: { char: string; len: number } | null = null
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i]!
      if (fence !== null) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
        if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) {
          fence = null
        }
        bodyLines.push(line)
        continue
      }
      const openFence = FENCE_OPEN_RE.exec(line)
      if (openFence && !(openFence[1]![0] === '`' && (openFence[2] ?? '').includes('`'))) {
        fence = { char: openFence[1]![0]!, len: openFence[1]!.length }
        bodyLines.push(line)
        continue
      }

      if (hints.hasFootnotes) {
        const fnDef = FOOTNOTE_DEF_LINE_RE.exec(line)
        if (fnDef) {
          const label = normalizeLabel(fnDef[1]!)
          const fnLines = [fnDef[2]!]
          while (i + 1 < rawLines.length) {
            const next = rawLines[i + 1]!
            if (isBlank(next)) {
              if (i + 2 < rawLines.length && lineIndent(rawLines[i + 2]!) >= 2) {
                fnLines.push('')
                i++
                continue
              }
              break
            }
            if (lineIndent(next) >= 2) {
              fnLines.push(next.replace(/^(?: {2,4}|\t)/, ''))
              i++
              continue
            }
            break
          }
          if (!footnoteSources.has(label)) {
            footnoteSources.set(label, fnLines.join('\n'))
          }
          continue
        }
      }

      if (hints.hasRefDefs) {
        const refDef = REF_DEF_LINE_RE.exec(line)
        if (refDef) {
          const parsed = parseLinkDestinationAndTitle(refDef[2]!)
          if (parsed) {
            const key = normalizeLabel(refDef[1]!)
            if (!defs.has(key)) defs.set(key, parsed)
            continue
          }
        }
      }

      bodyLines.push(line)
    }
  }

  const ctx: ParseContext = {
    defs,
    footnoteSources,
    footnoteOrder: [],
    footnoteIndices: new Map(),
    mathPlaceholders: options?.mathPlaceholders === true,
    hints,
  }

  const blocks = parseBlocks(bodyLines, ctx, 0)
  const footnotes: MdFootnoteEntry[] = ctx.footnoteOrder.map((label, idx) => {
    const src = footnoteSources.get(label) ?? ''
    return {
      label,
      index: idx + 1,
      blocks: parseBlocks(src.split('\n'), ctx, 0),
    }
  })

  return { blocks, footnotes }
}
