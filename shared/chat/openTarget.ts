// Shared classifier and parser for every clickable target in a conversation:
// local files (relative/absolute, Unix/Windows, file://, :line / #L<n>, inside or outside project),
// folders, Markdown/image/PDF files, GitHub/GitLab PRs, and web URLs.
import { parsePullUrl } from '../pulls.js'

export type FilePreviewKind = 'markdown' | 'image' | 'pdf' | 'video' | 'docx' | 'xlsx' | 'pptx' | 'text'

export type ChatTarget =
  | { kind: 'pr'; url: string; raw: string }
  | { kind: 'url'; url: string; raw: string }
  | { kind: 'folder'; path: string; outside: boolean; raw: string }
  | {
      kind: 'file'
      /** Project-relative POSIX path when inside the project, or normalized absolute path when outside. */
      path: string
      outside: boolean
      line?: number
      fileKind: FilePreviewKind
      raw: string
    }

const MD_EXT = /\.(?:md|markdown|mdx)$/i
const IMG_EXT = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i
const PDF_EXT = /\.pdf$/i
const VIDEO_EXT = /\.(?:mp4|webm|mov)$/i
const OFFICE_EXT = /\.(docx|xlsx|pptx)$/i

export function filePreviewKind(filePath: string): FilePreviewKind {
  const clean = filePath.split(/[?#]/, 1)[0] ?? filePath
  if (MD_EXT.test(clean)) return 'markdown'
  if (IMG_EXT.test(clean)) return 'image'
  if (PDF_EXT.test(clean)) return 'pdf'
  if (VIDEO_EXT.test(clean)) return 'video'
  const office = OFFICE_EXT.exec(clean)?.[1]?.toLowerCase()
  if (office) return office as 'docx' | 'xlsx' | 'pptx'
  return 'text'
}

const WIN_DRIVE = /^[a-zA-Z]:[\\/]/
const HTTP_URL = /^https?:\/\//i
const BLOCKED_SCHEME = /^(?:javascript|vbscript|data|mailto|tel|blob):/i

/** Strips `:line`, `:line:col`, `:line-end`, `#L42`, `#L42-L50`, `#L42C5` without touching Windows drive colons (`C:`). */
export function splitPathAndLine(input: string): { path: string; line?: number } {
  let s = input.trim()
  let line: number | undefined

  // #L42, #L42-L50, #L42C3
  const hashIdx = s.indexOf('#')
  if (hashIdx > 0) {
    const frag = s.slice(hashIdx + 1)
    const m = /^L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.exec(frag)
    if (m) {
      const n = Number(m[1])
      if (Number.isInteger(n) && n > 0) line = n
    }
    s = s.slice(0, hashIdx)
  }

  // Strip query string if any
  const qIdx = s.indexOf('?')
  if (qIdx > 0) s = s.slice(0, qIdx)

  // :42, :42:10, :42-50 (skip drive letter prefix like C:\...)
  const minPrefix = WIN_DRIVE.test(s) ? 2 : 0
  const tail = s.slice(minPrefix)
  const colonMatch = /:(\d+)(?::\d+|-\d+)?$/.exec(tail)
  if (colonMatch) {
    const n = Number(colonMatch[1])
    if (Number.isInteger(n) && n > 0) {
      line ??= n
      s = s.slice(0, s.length - colonMatch[0].length)
    }
  }

  return line ? { path: s, line } : { path: s }
}

/** Converts a `file://` URI into a local filesystem path. */
function fromFileUri(raw: string): string {
  const withoutScheme = raw.replace(/^file:\/\//i, '')
  let decoded: string
  try {
    decoded = decodeURIComponent(withoutScheme)
  } catch {
    decoded = withoutScheme
  }
  // file:///C:/foo -> C:/foo
  if (/^\/[a-zA-Z]:[\\/]/.test(decoded)) return decoded.slice(1)
  // file://localhost/foo -> /foo
  if (/^localhost\//i.test(decoded)) return decoded.slice('localhost'.length)
  return decoded
}

function decodeEscapes(s: string): string {
  if (!/%[0-9a-f]{2}/i.test(s)) return s
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\\\') || WIN_DRIVE.test(p)
}

/** Normalizes slashes to `/` and collapses `.` and `..` segments cleanly. */
function normalizePosix(p: string): string {
  const unc = p.startsWith('//') || p.startsWith('\\\\')
  const drive = WIN_DRIVE.test(p) ? p.slice(0, 2) : ''
  const body = drive ? p.slice(2) : unc ? p.slice(2) : p
  const abs = !drive && !unc && (body.startsWith('/') || body.startsWith('\\'))
  const parts = body.replace(/\\/g, '/').split('/')
  const out: string[] = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop()
      else if (!abs && !drive && !unc) out.push('..')
    } else {
      out.push(seg)
    }
  }
  if (drive) return `${drive}/${out.join('/')}`
  if (unc) return `//${out.join('/')}`
  if (abs) return `/${out.join('/')}`
  return out.join('/')
}

/** Resolves a local path (absolute or relative) against `cwd`, telling whether it is inside or outside the project. */
export function resolveAgainstCwd(rawPath: string, cwd: string): { path: string; outside: boolean } {
  const normCwd = cwd ? normalizePosix(cwd).replace(/\/+$/, '') : ''
  const winCwd = WIN_DRIVE.test(normCwd)
  const eq = (a: string, b: string) => (winCwd || WIN_DRIVE.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b)
  const startsWithDir = (full: string, dir: string): string | null => {
    if (!dir) return null
    if (eq(full, dir)) return ''
    const prefix = `${dir}/`
    const match = winCwd || WIN_DRIVE.test(full)
      ? full.toLowerCase().startsWith(prefix.toLowerCase())
      : full.startsWith(prefix)
    return match ? full.slice(prefix.length) : null
  }

  if (isAbsolutePath(rawPath)) {
    const abs = normalizePosix(rawPath).replace(/\/+$/, '') || (rawPath.startsWith('/') ? '/' : rawPath)
    const rel = startsWithDir(abs, normCwd)
    if (rel !== null) return { path: rel, outside: false }
    return { path: abs, outside: true }
  }

  const relNorm = normalizePosix(rawPath)
  if (!relNorm) return { path: '', outside: false }
  if (!relNorm.startsWith('..')) return { path: relNorm, outside: false }
  if (!normCwd) return { path: relNorm, outside: true }

  const joined = normalizePosix(`${normCwd}/${relNorm}`).replace(/\/+$/, '')
  const rel = startsWithDir(joined, normCwd)
  if (rel !== null) return { path: rel, outside: false }
  return { path: joined, outside: true }
}

/**
 * Classifies any clickable chat target (markdown link href, inline code path, file chip, tool target, PR/web URL)
 * into a structured target for the unified side-panel opener. Returns null for unsafe or empty targets.
 */
export function parseChatTarget(raw: string, cwd = ''): ChatTarget | null {
  const trimmed = raw.trim()
  if (!trimmed || BLOCKED_SCHEME.test(trimmed)) return null

  if (HTTP_URL.test(trimmed)) {
    if (parsePullUrl(trimmed)) return { kind: 'pr', url: trimmed, raw: trimmed }
    return { kind: 'url', url: trimmed, raw: trimmed }
  }

  // Markdown hrefs arrive percent-encoded ("Plano%20de%20teste.md"); decode so the path names the real file.
  const isUri = /^file:\/\//i.test(trimmed)
  const { path: split, line } = splitPathAndLine(isUri ? fromFileUri(trimmed) : trimmed)
  const stripped = isUri ? split : decodeEscapes(split)
  if (!stripped) return null

  const trailingSlash = /[\\/]+$/.test(stripped) && stripped.length > 1 && !/^[a-zA-Z]:[\\/]$/.test(stripped)
  const clean = trailingSlash ? stripped.replace(/[\\/]+$/, '') : stripped
  const resolved = resolveAgainstCwd(clean, cwd)

  if (trailingSlash || (!resolved.outside && resolved.path === '')) {
    return { kind: 'folder', path: resolved.path, outside: resolved.outside, raw: trimmed }
  }

  return {
    kind: 'file',
    path: resolved.path,
    outside: resolved.outside,
    ...(line ? { line } : {}),
    fileKind: filePreviewKind(resolved.path),
    raw: trimmed,
  }
}

const KNOWN_FILE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'cjs', 'mjs', 'json', 'jsonc',
  'md', 'markdown', 'mdx', 'txt', 'log', 'csv', 'tsv',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'svg',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'pdf', 'mp4', 'webm', 'mov', 'docx', 'xlsx', 'pptx',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'php', 'sql',
  'vue', 'svelte', 'astro', 'prisma', 'graphql', 'gql', 'lock', 'dockerfile',
])

const KNOWN_FILENAMES = new Set([
  'dockerfile', 'makefile', 'procfile', 'gemfile', 'rakefile',
  'readme', 'license', 'changelog', '.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.nvmrc',
])

const NON_PATH_IDENTS = new Set([
  'console.log', 'window.open', 'document.body', 'process.env', 'module.exports',
  'object.keys', 'array.from', 'json.parse', 'json.stringify', 'math.max', 'math.min',
])

/**
 * Conservative detector for inline `code` spans that represent a local file or folder path.
 * Avoids false positives on flags, commands, URLs, version strings, IP addresses, and JS member expressions.
 */
export function isInlineCodePath(raw: string): boolean {
  const s = raw.trim()
  if (!s || s.length > 260) return false
  if (HTTP_URL.test(s) || BLOCKED_SCHEME.test(s) || /^file:\/\//i.test(s)) return false
  if (/^-{1,2}[a-z0-9]/i.test(s)) return false
  if (/[\r\n\t<>|*?"]/.test(s)) return false

  const { path: p } = splitPathAndLine(s)
  if (!p) return false

  // Reject spaces unless it is an explicit absolute path with a file extension (e.g. C:\Program Files\app\a.md)
  if (/\s/.test(p)) {
    if (!isAbsolutePath(p)) return false
    const ext = p.split('.').pop()?.toLowerCase() ?? ''
    return KNOWN_FILE_EXTS.has(ext)
  }

  // Reject bare numbers, versions (v1.2.3), or IPv4 addresses (127.0.0.1)
  if (/^v?\d+(?:\.\d+)+$/i.test(p)) return false
  if (NON_PATH_IDENTS.has(p.toLowerCase())) return false

  // Explicit absolute paths (Unix /foo/bar or Windows C:\foo\bar)
  if (WIN_DRIVE.test(p)) return p.length > 3
  if (p.startsWith('/')) {
    const segs = p.split('/').filter(Boolean)
    if (segs.length < 2) return false
    return true
  }

  // Relative paths with a slash (./foo, ../bar, src/App.tsx, docs/)
  if (p.includes('/') || p.includes('\\')) {
    // Reject MIME types like text/plain or application/json and scoped npm names like @scope/pkg unless they have an extension or trailing slash
    if (p.startsWith('@') && !/\.[a-z0-9]{1,10}$/i.test(p) && !/[\\/]$/.test(p)) return false
    if (/^(?:text|image|audio|video|application|multipart|font)\/[a-z0-9.+-]+$/i.test(p)) return false
    return true
  }

  // Single-segment filename (README.md, package.json, Makefile, .gitignore)
  const lower = p.toLowerCase()
  if (KNOWN_FILENAMES.has(lower)) return true
  const dot = lower.lastIndexOf('.')
  if (dot > 0 && dot < lower.length - 1) {
    const ext = lower.slice(dot + 1)
    return KNOWN_FILE_EXTS.has(ext)
  }
  return false
}
