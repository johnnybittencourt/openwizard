// Code block frame for chat Markdown: language/title header, wrap toggle, copy button, line numbers, and lightweight token highlighting.
import { Children, isValidElement, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { useT } from './i18n.js'
import { CheckIcon, CopyIcon } from './icons.js'
import { getClientSetting } from './settingsStore.js'
import { toast } from './store.js'

const CODE_FENCE_LANGUAGE_RE = /(?:^|\s)language-([^\s]+)/
const FENCE_TITLE_ATTR_RE = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|(\S+))/i
const FENCE_FILENAME_TOKEN_RE = /^[\w@][\w@./-]*\.[A-Za-z0-9]+$/

export function extractFenceLanguage(className: string | undefined): string {
  return className?.match(CODE_FENCE_LANGUAGE_RE)?.[1]?.toLowerCase() ?? ''
}

export function extractFenceTitle(meta: string | undefined): string | null {
  if (!meta) return null
  const attrMatch = FENCE_TITLE_ATTR_RE.exec(meta)
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3]
  if (attrTitle) return attrTitle
  return meta.split(/\s+/).find((candidate) => FENCE_FILENAME_TOKEN_RE.test(candidate)) ?? null
}

export function extractPreCodeMeta(node: unknown): string | undefined {
  const children = (
    node as
      | {
          children?: Array<{
            type?: string
            tagName?: string
            data?: { meta?: unknown }
            properties?: { dataCodeMeta?: unknown }
          }>
        }
      | undefined
  )?.children
  const codeNode = children?.find((child) => child?.type === 'element' && child.tagName === 'code')
  const meta = codeNode?.properties?.dataCodeMeta ?? codeNode?.data?.meta
  return typeof meta === 'string' && meta.trim().length > 0 ? meta.trim() : undefined
}

export function nodeToPlainText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child) => nodeToPlainText(child)).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeToPlainText(node.props.children)
  return ''
}

export function extractCodeBlock(
  children: ReactNode,
): { className: string | undefined; code: string } | null {
  const childNodes = Children.toArray(children)
  if (childNodes.length !== 1) return null
  const onlyChild = childNodes[0]
  if (!isValidElement<{ className?: string; children?: ReactNode; node?: { tagName?: string } }>(onlyChild)) {
    return null
  }
  if (onlyChild.type !== 'code' && onlyChild.props.node?.tagName !== 'code') return null
  return {
    className: onlyChild.props.className,
    code: nodeToPlainText(onlyChild.props.children),
  }
}

/** "Copiar" -> "Copiado" for 1.5 s; each button keeps its own state and clears its timer on unmount. */
export function CopyBtn(p: { get(): string; label: Key; testid: string }) {
  const t = useT()
  const [ok, setOk] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    }
  }, [])
  const click = () => void Promise.resolve().then(() => navigator.clipboard.writeText(p.get())).then(() => {
    setOk(true)
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      timer.current = null
      setOk(false)
    }, 1500)
  }, () => toast({ key: 'common.copyFailed' }))
  return (
    <button type="button" className="md-copy" data-testid={p.testid} onClick={click}>
      {ok ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
      <span aria-live="polite">{t(ok ? 'common.copied' : p.label)}</span>
    </button>
  )
}

// Lightweight synchronous line tokenizer (zero WASM/async overhead during streaming, themed via CSS tokens).
type TokKind = 'cm' | 'str' | 'kw' | 'num' | 'plain'
type Tok = { k: TokKind; v: string }

const HIGHLIGHT_LANGS = new Set([
  'ts', 'tsx', 'typescript', 'js', 'jsx', 'javascript', 'mjs', 'cjs',
  'json', 'jsonc', 'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'powershell', 'pwsh',
  'go', 'rs', 'rust', 'java', 'kt', 'c', 'cpp', 'cs', 'php', 'rb', 'ruby', 'sql', 'css', 'scss', 'yaml', 'yml',
])

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'defer',
  'def', 'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn',
  'for', 'from', 'func', 'function', 'if', 'impl', 'import', 'in', 'interface', 'let', 'match',
  'mut', 'new', 'nil', 'none', 'null', 'package', 'private', 'protected', 'pub', 'public',
  'raise', 'readonly', 'return', 'select', 'static', 'struct', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'use', 'var', 'void', 'where', 'while', 'yield',
])

const HASH_COMMENT_LANGS = new Set(['py', 'python', 'sh', 'bash', 'zsh', 'shell', 'powershell', 'pwsh', 'rb', 'ruby', 'yaml', 'yml'])
const TOK_RE = /\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b/g
const HASH_TOK_RE = /#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b/g

function tokenizeLine(line: string, lang: string): Tok[] {
  if (!HIGHLIGHT_LANGS.has(lang) || line.length > 800) return [{ k: 'plain', v: line }]
  const re = HASH_COMMENT_LANGS.has(lang) ? HASH_TOK_RE : TOK_RE
  re.lastIndex = 0
  const out: Tok[] = []
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(line))) {
    if (m.index > last) out.push({ k: 'plain', v: line.slice(last, m.index) })
    const v = m[0]!
    let k: TokKind = 'plain'
    if (v.startsWith('//') || v.startsWith('#')) k = 'cm'
    else if (v[0] === '"' || v[0] === "'" || v[0] === '`') k = 'str'
    else if (v[0]! >= '0' && v[0]! <= '9') k = 'num'
    else if (KEYWORDS.has(v.toLowerCase())) k = 'kw'
    out.push({ k, v })
    last = m.index + v.length
  }
  if (last < line.length) out.push({ k: 'plain', v: line.slice(last) })
  return out
}

// Lines already split into tokens, shared by every block: a block being written splits only its new line, and one shown again none.
const LINE_CACHE_MAX = 5000
const lineCache = new Map<string, Tok[]>()
function tokensOf(line: string, lang: string): Tok[] {
  const key = `${lang}\n${line}`
  let toks = lineCache.get(key)
  if (!toks) {
    if (lineCache.size >= LINE_CACHE_MAX) lineCache.clear() // ponytail: starts over when full; drop the oldest if that ever shows
    lineCache.set(key, (toks = tokenizeLine(line, lang)))
  }
  return toks
}

export function MarkdownCodeBlock({
  code,
  language,
  fenceTitle,
}: {
  code: string
  language: string
  fenceTitle: string | null
}) {
  const t = useT()
  const [wrapped, setWrapped] = useState(() => getClientSetting('wordWrap') === true)
  const normalized = code.endsWith('\n') ? code.slice(0, -1) : code
  const label = language === 'mermaid' ? t('md.diagram') : language
  const lines = useMemo(() => normalized.split('\n').map((line, i) => (
    <span key={i} className="md-ln">
      {tokensOf(line, language).map((tok, j) =>
        tok.k === 'plain' ? tok.v : <span key={j} className={`md-tok-${tok.k}`}>{tok.v}</span>,
      )}
      {'\n'}
    </span>
  )), [normalized, language])

  return (
    <div className="md-code" data-language={language || undefined} data-wrap={wrapped ? 'true' : 'false'}>
      <div className="md-code-head" data-find-skip="">
        {fenceTitle ? (
          <span className="md-code-title" title={fenceTitle}>{fenceTitle}</span>
        ) : label ? (
          <span className="md-lang">{label}</span>
        ) : null}
        <span className="md-code-actions">
          <button
            type="button"
            className="md-copy"
            aria-pressed={wrapped}
            onClick={() => setWrapped((v) => !v)}
          >
            <span>{t('diff.wrap')}</span>
          </button>
          <CopyBtn get={() => normalized} label="common.copy" testid="code-copy" />
        </span>
      </div>
      <pre>
        <code>
          {lines}
        </code>
      </pre>
    </div>
  )
}
