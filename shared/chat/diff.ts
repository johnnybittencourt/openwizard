// Pure helpers of the Mudanças tab: unified patch -> hunks, folded rows, side-by-side pairs, file tree, and the line
// comments written into the next message. No diff library: Git already made the patch; this only reads it.
import type { Key, Lang } from '../i18n/index.js'
import * as texts from '../i18n/e3/changes.js'
import { MAX, type CheckpointView, type DiffView } from '../views.js'
import type { DraftComment } from './drafts.js'

export type DiffLine = { k: ' ' | '+' | '-'; a: number | null /* old line no */; b: number | null /* new line no */; text: string
  noEol?: true /* "\ No newline at end of file" followed it */ }
export type Hunk = { a: number; b: number /* first old/new line no */; section: string; lines: DiffLine[] }
export type Patch = { binary: boolean; oldPath: string | null; path: string | null; rename: boolean; hunks: Hunk[] }

/** Git's C-quoted path ("a\tb", "\303\251") back to text; plain paths pass through. */
export function unquote(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"')) return p
  const bytes: number[] = []
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 }
  const body = p.slice(1, -1)
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!
    if (c !== '\\') {
      bytes.push(...new TextEncoder().encode(c))
      continue
    }
    const n = body[++i] ?? ''
    if (/[0-7]/.test(n)) bytes.push(parseInt(body.slice(i, i + 3), 8)), (i += 2)
    else bytes.push(esc[n] ?? n.charCodeAt(0))
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}
const side = (p: string): string | null => {
  const s = unquote(p.trim())
  return s === '/dev/null' ? null : s.replace(/^[ab]\//, '')
}

/** One file's unified diff (git diff -U<n>). Tolerates a patch cut mid-hunk; CR of CRLF lines is dropped for display. */
export function parsePatch(text: string): Patch {
  const out: Patch = { binary: false, oldPath: null, path: null, rename: false, hunks: [] }
  let h: Hunk | null = null
  let left = 0 // old + new lines the current hunk still owes
  let a = 0
  let b = 0
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (h && line.startsWith('\\')) {
      const last = h.lines.at(-1)
      if (last) last.noEol = true
      continue
    }
    if (h && left > 0 && /^[ +-]/.test(line)) {
      const k = line[0] as DiffLine['k']
      h.lines.push({ k, a: k === '+' ? null : a++, b: k === '-' ? null : b++, text: line.slice(1) })
      left -= k === ' ' ? 2 : 1
      continue
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line)
    if (m) {
      a = Number(m[1])
      b = Number(m[3])
      const oc = m[2] === undefined ? 1 : Number(m[2])
      const nc = m[4] === undefined ? 1 : Number(m[4])
      // an empty side ("-0,0") names the line before it; numbering starts after
      if (oc === 0) a++
      if (nc === 0) b++
      h = { a, b, section: m[5] ?? '', lines: [] }
      left = oc + nc
      out.hunks.push(h)
      continue
    }
    h = null
    if (line.startsWith('diff --git ')) continue
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') out.binary = true
    else if (line.startsWith('rename from ')) (out.oldPath = unquote(line.slice(12))), (out.rename = true)
    else if (line.startsWith('rename to ')) (out.path = unquote(line.slice(10))), (out.rename = true)
    else if (line.startsWith('--- ')) out.oldPath ??= side(line.slice(4))
    else if (line.startsWith('+++ ')) out.path ??= side(line.slice(4))
  }
  return out
}

export type Row = { t: 'line'; line: DiffLine }
  | { t: 'fold'; n: number; b: number /* first hidden new line no (the fold's key) */; lines: DiffLine[] | null /* null = not in the patch */ }

export const FOLD_MIN = 9 // more than 8 equal lines fold
const CONTEXT = 3

/** Rows to draw: gaps between hunks (not in the patch) and runs of more than 8 equal lines (full diffs) become folds.
 * open: fold keys (b) the person expanded. */
export function fold(hunks: readonly Hunk[], open: ReadonlySet<number> = new Set()): Row[] {
  const rows: Row[] = []
  let nextB = 1
  for (const h of hunks) {
    const gap = h.b - nextB
    if (gap > 0 && !open.has(nextB)) rows.push({ t: 'fold', n: gap, b: nextB, lines: null })
    const ls = h.lines
    for (let i = 0; i < ls.length; ) {
      if (ls[i]!.k !== ' ') {
        rows.push({ t: 'line', line: ls[i++]! })
        continue
      }
      let j = i
      while (j < ls.length && ls[j]!.k === ' ') j++
      const atStart = i === 0 && h.b === 1
      const atEnd = j === ls.length
      const from = i + (atStart ? 0 : CONTEXT)
      const to = j - (atEnd ? 0 : CONTEXT)
      const hidden = ls.slice(from, Math.max(from, to))
      const key = hidden[0]?.b ?? 0
      if (hidden.length >= FOLD_MIN && !open.has(key)) {
        for (const l of ls.slice(i, from)) rows.push({ t: 'line', line: l })
        rows.push({ t: 'fold', n: hidden.length, b: key, lines: hidden })
        for (const l of ls.slice(to, j)) rows.push({ t: 'line', line: l })
      } else for (const l of ls.slice(i, j)) rows.push({ t: 'line', line: l })
      i = j
    }
    nextB = h.b + ls.filter((l) => l.k !== '-').length
  }
  return rows
}

export type SplitRow = { t: 'pair'; l: DiffLine | null; r: DiffLine | null; li: number | null; ri: number | null /* indexes in rows */ }
  | { t: 'fold'; fold: Extract<Row, { t: 'fold' }>; i: number }

/** Side by side: equal lines on both sides; each run of removals pairs with the additions right after it. */
export function pairSplit(rows: readonly Row[]): SplitRow[] {
  const out: SplitRow[] = []
  for (let i = 0; i < rows.length; ) {
    const r = rows[i]!
    if (r.t === 'fold') {
      out.push({ t: 'fold', fold: r, i: i++ })
      continue
    }
    if (r.line.k === ' ') {
      out.push({ t: 'pair', l: r.line, r: r.line, li: i, ri: i })
      i++
      continue
    }
    const dels: number[] = []
    const adds: number[] = []
    while (i < rows.length && rows[i]!.t === 'line' && (rows[i] as { line: DiffLine }).line.k === '-') dels.push(i++)
    while (i < rows.length && rows[i]!.t === 'line' && (rows[i] as { line: DiffLine }).line.k === '+') adds.push(i++)
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      const li = dels[k] ?? null
      const ri = adds[k] ?? null
      const line = (x: number | null) => (x === null ? null : (rows[x] as { line: DiffLine }).line)
      out.push({ t: 'pair', l: line(li), r: line(ri), li, ri })
    }
  }
  return out
}

export type TreeRow<T> = { depth: number; name: string; path: string; file: T | null }

/** Files as a flat tree to draw: folders first, by name; a folder whose only child is a folder shows as "a/b". */
export function fileTree<T extends { path: string }>(files: readonly T[]): TreeRow<T>[] {
  type Node = { name: string; path: string; dirs: Map<string, Node>; files: T[] }
  const root: Node = { name: '', path: '', dirs: new Map(), files: [] }
  for (const f of files) {
    const parts = f.path.split('/')
    let n = root
    for (const p of parts.slice(0, -1)) {
      let d = n.dirs.get(p)
      if (!d) n.dirs.set(p, (d = { name: p, path: n.path ? `${n.path}/${p}` : p, dirs: new Map(), files: [] }))
      n = d
    }
    n.files.push(f)
  }
  const out: TreeRow<T>[] = []
  const by = (x: string, y: string) => x.localeCompare(y, 'en', { sensitivity: 'base', numeric: true })
  const walk = (n: Node, depth: number) => {
    for (const d0 of [...n.dirs.values()].sort((x, y) => by(x.name, y.name))) {
      let d = d0
      let name = d.name
      while (d.dirs.size === 1 && !d.files.length) {
        d = [...d.dirs.values()][0]!
        name += `/${d.name}`
      }
      out.push({ depth, name, path: d.path, file: null })
      walk(d, depth + 1)
    }
    for (const f of [...n.files].sort((x, y) => by(x.path, y.path))) out.push({ depth, name: f.path.split('/').at(-1)!, path: f.path, file: f })
  }
  walk(root, 0)
  return out
}

// --- the tab's state line --------------------------------------------------------------------------

const UNAVAILABLE: Record<string, Key> = { no_git: 'diff.noGit', git_old: 'diff.gitOld', untrusted: 'rew.why.untrusted', too_many: 'diff.tooLarge',
  too_big: 'diff.tooLarge', slow: 'diff.slow', late: 'diff.late', imported: 'diff.imported', home: 'diff.home', not_repo: 'error.not_repo', no_turns: 'diff.noTurn',
  no_checkpoint: 'diff.noCheckpoint' }
export type DiffState = 'loading' | { key: Key; retry?: true; empty?: true } | null
/** What the Mudanças tab shows instead of the file list (null = the list). "Nothing changed" (empty) is only about the
 *  files: the not-tracked section still shows under it. */
export function diffState(p: { loaded: boolean; kind: 'last' | 'turn' | 'tool' | 'conversation' | 'uncommitted'; q: string | null
  cp: Pick<CheckpointView, 'state' | 'skip'> | null | undefined /* the scope's turn checkpoint */; data: DiffView | 'loading' | 'failed' }): DiffState {
  if (!p.loaded && p.kind === 'last') return 'loading' // the snapshot brings the turns
  if (!p.q) return { key: 'diff.noTurn' }
  if (p.cp?.state === 'pending') return 'loading'
  if (p.cp?.state === 'skipped') return { key: UNAVAILABLE[p.cp.skip ?? ''] ?? 'diff.failed' }
  if (p.data === 'loading') return 'loading'
  if (p.data === 'failed') return { key: 'diff.failed', retry: true }
  if (p.data.unavailable === 'pending') return 'loading' // checkpoint.changed refetches
  if (p.data.unavailable) return UNAVAILABLE[p.data.unavailable] ? { key: UNAVAILABLE[p.data.unavailable]! } : { key: 'diff.failed', retry: true }
  if (!p.data.files.length) return { key: p.kind === 'last' || p.kind === 'turn' ? 'diff.none' : 'diff.noneHere', empty: true }
  return null
}

// --- line comments ---------------------------------------------------------------------------------

// DraftComment (drafts.ts): snippet = the commented lines as shown ("+ x", "- y", "  z" in a diff; plain in a file).
export const COMMENT = { max: MAX.comments, textBytes: MAX.commentBytes, snippetLines: MAX.snippetLines, snippetBytes: 4096 } as const

/** Cuts to at most max UTF-8 bytes without splitting a character. */
export function cutBytes(s: string, max: number): string {
  const b = new TextEncoder().encode(s)
  if (b.length <= max) return s
  let end = max
  while (end > 0 && (b[end]! & 0xc0) === 0x80) end-- // never start inside a multi-byte sequence
  return new TextDecoder().decode(b.subarray(0, end))
}

export const lineLabel = (from: number, to: number): string => (from === to ? `L${from}` : `L${Math.min(from, to)}–L${Math.max(from, to)}`)

/** The message text the agent gets: each comment (header, quoted lines, the comment) before the person's text. */
export function withComments(text: string, comments: readonly DraftComment[], lang: Lang): string {
  if (!comments.length) return text
  const head = (lang === 'en' ? texts.en : texts.pt)['diff.commentFor']
  const blocks = comments.slice(0, COMMENT.max).map((c) => {
    const quoted: string[] = []
    let bytes = 0
    const snippet = c.snippet ?? []
    let cut = snippet.length > COMMENT.snippetLines
    for (const l of snippet.slice(0, COMMENT.snippetLines)) {
      const q = `> ${l}`
      const room = COMMENT.snippetBytes - bytes
      const size = new TextEncoder().encode(q).length + 1
      if (size > room) {
        if (room > 3) quoted.push(cutBytes(q, room - 1))
        cut = true
        break
      }
      quoted.push(q)
      bytes += size
    }
    if (cut) quoted.push('> …')
    const label = head.replace('{path}', c.path).replace('{lines}', lineLabel(c.from, c.to))
    return [label, ...quoted, cutBytes(c.text.trim(), COMMENT.textBytes)].join('\n')
  })
  return [...blocks, text].filter((s) => s.trim()).join('\n\n')
}

/** Did one of these sent message texts carry this comment? withComments wrote its header (either language) and its text. */
export function sentIn(sent: readonly string[], c: DraftComment): boolean {
  const heads = [texts.pt, texts.en].map((x) => x['diff.commentFor'].replace('{path}', c.path).replace('{lines}', lineLabel(c.from, c.to)))
  const body = cutBytes(c.text.trim(), COMMENT.textBytes).slice(0, 200)
  return sent.some((m) => heads.some((h) => m.includes(h)) && m.includes(body))
}

/** Reads the lines a person picked: index range (inclusive) over drawn lines -> label numbers and quoted lines. */
export function pick(lines: readonly DiffLine[], diff: boolean): { from: number; to: number; snippet: string[] } {
  const no = (l: DiffLine) => l.b ?? l.a ?? 0
  return { from: no(lines[0]!), to: no(lines.at(-1)!), snippet: lines.map((l) => (diff ? `${l.k} ${l.text}` : l.text)) }
}
