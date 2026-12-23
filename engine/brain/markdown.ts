// Obsidian-compatible Markdown, written from the file format (no Obsidian code): simple YAML frontmatter,
// [[wikilinks]] with #anchors and |aliases, #tags. Pure functions.

import { normTarget } from '../../shared/wikiLinks.js'

export interface Link {
  /** Normalized target: lowercase, forward slashes, no .md. What [[...]] resolves against. */
  target: string
  anchor?: string
  alias?: string
}

export interface Parsed {
  frontmatter: Record<string, unknown>
  body: string
  title: string
  links: Link[]
  tags: string[]
}

const FM = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/
// ![[x]] embeds count as links, like Obsidian's graph. Groups: 1 bang, 2 target, 3 #anchor, 4 alias.
const WIKILINK = /(!?)\[\[([^[\]\n|#^]*)(#[^[\]\n|]*)?(?:\|([^[\]\n]*))?\]\]/g
// A tag needs one non-digit (#2026 is not a tag); never after a word char, # or & (URL fragments, ##, &#123;).
const TAG = /(?<![\w#&/])#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gu
const ATTACHMENT = /\.(png|jpe?g|gif|svg|webp|bmp|pdf|mp3|mp4|webm|wav|ogg|m4a|mov|canvas|base)$/i

function scalar(v: string): unknown {
  const s = v.trim()
  if (/^".*"$/.test(s)) {
    try {
      return JSON.parse(s) as unknown
    } catch {
      return s.slice(1, -1)
    }
  }
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'")
  if (/^\[.*\]$/.test(s)) return s.slice(1, -1).split(',').map(scalar).filter((x) => x !== '')
  if (s === 'true' || s === 'false') return s === 'true'
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  return s
}

/**
 * ponytail: top-level `key: value`, inline [a, b] and `- item` lists. Nested maps and multi-line strings are skipped
 * (the file itself is never rewritten from this, so nothing is lost); use a YAML library if notes need them.
 */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = FM.exec(text)
  if (!m) return { data: {}, body: text }
  const data: Record<string, unknown> = {}
  let open: string | undefined
  for (const line of m[1]!.split(/\r?\n/)) {
    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item && open) {
      const cur = data[open]
      ;(Array.isArray(cur) ? cur : (data[open] = [] as unknown[]) as unknown[]).push(scalar(item[1]!))
      continue
    }
    const kv = /^([\w.-][\w .-]*?)\s*:(?:\s+(.*))?$/.exec(line)
    if (!kv) continue
    open = undefined
    const value = kv[2]?.trim() ?? ''
    if (value === '') {
      data[kv[1]!] = null
      open = kv[1]
    } else data[kv[1]!] = scalar(value)
  }
  return { data, body: text.slice(m[0].length) }
}

const blank = (s: string): string => s.replace(/[^\n]/g, ' ')

/** Code (fenced, inline) and HTML comments hold no links or tags. Same length as the input, so offsets still match. */
export function maskCode(s: string): string {
  return s
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))/gm, blank)
    .replace(/`[^`\n]+`/g, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
}

export { normTarget }

/** What [[name]] and [[folder/name]] resolve to for a vault path like 'Folder/Name.md'. */
export function noteKeys(rel: string): { name: string; key: string } {
  const key = normTarget(rel)
  return { key, name: key.slice(key.lastIndexOf('/') + 1) }
}

export function parseNote(text: string, rel: string): Parsed {
  const { data, body } = parseFrontmatter(text)
  const masked = maskCode(body)
  const links: Link[] = []
  for (const m of masked.matchAll(WIKILINK)) {
    const target = normTarget(m[2] ?? '')
    if (!target || ATTACHMENT.test(target)) continue
    links.push({ target, ...(m[3] && m[3].length > 1 ? { anchor: m[3].slice(1) } : {}), ...(m[4] !== undefined ? { alias: m[4] } : {}) })
  }
  const tags = new Set<string>()
  for (const m of masked.matchAll(TAG)) tags.add(m[1]!.toLowerCase())
  const fmTags = data.tags ?? data.tag
  for (const t of Array.isArray(fmTags) ? fmTags : typeof fmTags === 'string' ? fmTags.split(/[,\s]+/) : []) {
    const s = String(t).replace(/^#/, '').trim().toLowerCase()
    if (s) tags.add(s)
  }
  const heading = /^#[ \t]+(.+?)[ \t#]*$/m.exec(masked)?.[1]
  const base = rel.slice(rel.lastIndexOf('/') + 1).replace(/\.md$/i, '')
  const title = (typeof data.title === 'string' && data.title.trim()) || heading?.trim() || base
  return { frontmatter: data, body, title, links, tags: [...tags].sort() }
}

/** Rewrites each [[link]] (outside code) whose normalized target `replace` maps to a new target, keeping anchors and aliases. */
export function renameLinks(text: string, replace: (target: string) => string | undefined): string {
  const masked = maskCode(text)
  let out = ''
  let last = 0
  for (const m of masked.matchAll(WIKILINK)) {
    const replacement = replace(normTarget(m[2] ?? ''))
    if (replacement === undefined) continue
    // Outside code the masked text equals the original, so the groups are the original anchor and alias.
    out += text.slice(last, m.index) + `${m[1]}[[${replacement}${m[3] ?? ''}${m[4] !== undefined ? `|${m[4]}` : ''}]]`
    last = m.index + m[0].length
  }
  return out + text.slice(last)
}
