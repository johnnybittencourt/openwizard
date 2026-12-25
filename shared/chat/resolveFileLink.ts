// Pure file-link resolution helpers for assistant replies (relative to project root,
// relative to a folder mentioned earlier in the same reply, touched by the turn, or matched in workspace).
import { parseChatTarget } from './openTarget.js'

const FENCED_CODE_RE = /(```[\s\S]*?(?:```|$))/
const INLINE_CODE_RE = /`([^`\n]+)`/g
const MD_LINK_HREF_RE = /\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g
// Prose folder tokens like `docs/projeto` or `docs/projeto/` (2+ path segments, or trailing slash).
const PROSE_FOLDER_RE = /(?:^|[\s(["'`,;:])((?:\.{1,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)\/?(?=[\s)\]"'`,;:.!?]|$)/g
const HAS_EXT_RE = /\/?[^/]+\.[A-Za-z0-9_-]{1,10}$/
const HTTP_RE = /^https?:\/\//i

/** Normalizes a relative POSIX path: forward slashes, collapses `.` and `..`, strips leading `./` and trailing `/`. */
export function normalizeRelPath(p: string): string {
  const parts = p.trim().replace(/\\/g, '/').split('/')
  const out: string[] = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop()
      else out.push('..')
    } else {
      out.push(seg)
    }
  }
  return out.join('/')
}

function addFolderCandidate(out: string[], seen: Set<string>, raw: string): void {
  const trimmed = raw.trim().replace(/^file:\/\//i, '')
  if (!trimmed || HTTP_RE.test(trimmed) || trimmed.startsWith('#')) return
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) return
  const norm = normalizeRelPath(trimmed)
  if (!norm || norm.startsWith('..')) return

  const explicitDir = /[\\/]$/.test(trimmed)
  if (explicitDir) {
    if (!seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
    return
  }

  // If it looks like a file (has a known-shape extension), add its parent directory; otherwise add both it and its parent.
  if (HAS_EXT_RE.test(norm)) {
    const slash = norm.lastIndexOf('/')
    if (slash > 0) {
      const parent = norm.slice(0, slash)
      if (!seen.has(parent)) {
        seen.add(parent)
        out.push(parent)
      }
    }
    return
  }

  if (!seen.has(norm)) {
    seen.add(norm)
    out.push(norm)
  }
}

/**
 * Extracts folder paths mentioned in an assistant reply (inline code, markdown links, and prose),
 * in order of appearance, so a shorter path like `kanban/x.md` can resolve under `docs/projeto`.
 */
export function extractMentionedFolders(markdown: string): string[] {
  if (!markdown) return []
  const out: string[] = []
  const seen = new Set<string>()
  const segments = markdown.split(FENCED_CODE_RE)
  for (let i = 0; i < segments.length; i += 2) {
    const seg = segments[i] ?? ''
    for (const m of seg.matchAll(INLINE_CODE_RE)) {
      if (m[1]) addFolderCandidate(out, seen, m[1])
    }
    for (const m of seg.matchAll(MD_LINK_HREF_RE)) {
      if (m[1]) addFolderCandidate(out, seen, m[1])
    }
    for (const m of seg.matchAll(PROSE_FOLDER_RE)) {
      if (m[1]) addFolderCandidate(out, seen, m[1])
    }
  }
  return out
}

export type ResolveFileLinkInput = {
  rawPath: string
  cwd: string
  replyText?: string
  touchedFiles?: readonly string[]
}

/**
 * Builds ordered project-relative candidate paths for a clicked file link:
 * 1. The path itself (relative to cwd / worktree / project root)
 * 2. Matching files touched by the turn (exact or suffix match)
 * 3. The path joined under each folder mentioned in the same reply (e.g. `docs/projeto` + `kanban/x.md`)
 */
export function resolveFileLinkCandidates(input: ResolveFileLinkInput): string[] {
  const parsed = parseChatTarget(input.rawPath, input.cwd)
  if (!parsed || parsed.kind !== 'file') return []
  if (parsed.outside) return [parsed.path]

  const norm = normalizeRelPath(parsed.path)
  if (!norm) return []

  const out: string[] = []
  const seen = new Set<string>()
  const push = (p: string) => {
    const clean = normalizeRelPath(p)
    if (!clean || clean.startsWith('..')) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(clean)
  }

  // 1. Literal path relative to cwd / worktree / project root
  push(norm)

  // 2. Files touched by the turn (suffix match, case-insensitive)
  if (input.touchedFiles?.length) {
    const needle = norm.toLowerCase()
    const suffix = `/${needle}`
    for (const f of input.touchedFiles) {
      const nf = normalizeRelPath(f)
      const low = nf.toLowerCase()
      if (low === needle || low.endsWith(suffix)) push(nf)
    }
  }

  // 3. Folders mentioned in the same reply
  if (input.replyText) {
    for (const dir of extractMentionedFolders(input.replyText)) {
      // Avoid duplicating if norm already starts with dir/
      if (norm.toLowerCase().startsWith(`${dir.toLowerCase()}/`)) continue
      push(`${dir}/${norm}`)
    }
  }

  return out
}

/**
 * Picks the best matching workspace file for a relative path (port of production's workspace link match):
 * exact match first, then suffix match (`/<relPath>`), preferring the shallowest path.
 */
export function pickBestWorkspaceMatch(relPath: string, files: readonly string[]): string | null {
  const norm = normalizeRelPath(relPath)
  if (!norm || norm.startsWith('..')) return null
  const needle = norm.toLowerCase()
  const suffix = `/${needle}`

  const name = needle.slice(needle.lastIndexOf('/') + 1)
  let exactCi: string | null = null
  const suffixMatches: string[] = []

  for (const raw of files) {
    if (!raw.toLowerCase().includes(name)) continue // the list may be a whole repository
    const f = normalizeRelPath(raw)
    if (f === norm) return f
    const low = f.toLowerCase()
    if (low === needle) {
      if (!exactCi) exactCi = f
      continue
    }
    if (low.endsWith(suffix)) suffixMatches.push(f)
  }

  if (exactCi) return exactCi
  if (!suffixMatches.length) return null

  suffixMatches.sort((a, b) => {
    const depthA = a.split('/').length
    const depthB = b.split('/').length
    if (depthA !== depthB) return depthA - depthB
    return a.length - b.length || a.localeCompare(b)
  })
  return suffixMatches[0] ?? null
}
