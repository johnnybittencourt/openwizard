// CommonMark + GFM Markdown renderer (never raw HTML execution).
// Memoizes finished blocks during streaming and caches parsed trees across remounts.
// Buttons and labels are marked data-find-skip so in-page search counts only rendered prose.
import { createContext, memo, useContext, useMemo, useRef, type ReactNode } from 'react'
import { MD_MAX } from '../../shared/chat/markdown.js'
import {
  createIncrementalMarkdownParser,
  type IncrementalMarkdownParser,
} from '../../shared/chat/markdownIncremental.js'
import { markdownUrlTransform } from '../../shared/chat/markdownPipeline.js'
import {
  createMarkdownRenderer,
  renderMarkdownDocument,
  type MarkdownComponents,
} from '../../shared/chat/markdownRenderer.js'
import { splitMarkdownBlocks } from '../../shared/chat/markdownStreamBlocks.js'
import { extractMath, type MathSpan } from '../../shared/chat/math.js'
import { isInlineCodePath, parseChatTarget, type FilePreviewKind } from '../../shared/chat/openTarget.js'
import { useT } from './i18n.js'
import { extractFenceTitle, MarkdownCodeBlock, nodeToPlainText } from './MarkdownCodeBlock.js'
import { MarkdownTable } from './MarkdownTable.js'
import { Formula } from './Math.js'
import { openChatTarget, openChatTargetMenu } from './openChatTarget.js'
import { useSetting } from './settingsStore.js'

const MathSpans = createContext<readonly MathSpan[]>([])
/** Where a link to a file (a path, not a web address) opens: the timeline puts it beside the chat. Elsewhere it stays text. */
export const MdFiles = createContext<((path: string) => void) | null>(null)
/** Where a link inside a note opens. Links only: a path written as code is not a note. */
export const MdNotes = createContext<((path: string) => void) | null>(null)
/** Conversation context for routing markdown links, file paths, and inline code paths into the side panel. */
export const MdTargetCtx = createContext<{ convId?: string; cwd?: string; replyText?: string } | null>(null)

const HTTP_RE = /^https?:\/\//i
const MAILTO_RE = /^mailto:/i

function MdTargetIcon({ kind }: { kind: FilePreviewKind | 'folder' }) {
  if (kind === 'folder') {
    return (
      <svg className="md-file-icon" data-kind={kind} width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.5 7A1.5 1.5 0 0 1 5 5.5h4l2 2h8A1.5 1.5 0 0 1 20.5 9v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z" />
      </svg>
    )
  }
  if (kind === 'video') {
    return (
      <svg className="md-file-icon" data-kind={kind} width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="5" width="18" height="14" rx="2.5" />
        <path d="m10 9.5 5 2.5-5 2.5z" fill="currentColor" stroke="none" />
      </svg>
    )
  }
  if (kind === 'markdown') {
    return (
      <svg className="md-file-icon" data-kind={kind} width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 17V7l4.5 5L12 7v10M18 7v10m0 0-3-3m3 3 3-3" />
      </svg>
    )
  }
  return (
    <svg className="md-file-icon" data-kind={kind} width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5z" />
      <path d="M13.5 3.5v5h5" />
    </svg>
  )
}

function MdLink({ href, title, children }: { readonly href?: string; readonly title?: string; readonly children?: ReactNode }) {
  const openNote = useContext(MdNotes)
  const openFile = useContext(MdFiles) ?? openNote
  const targetCtx = useContext(MdTargetCtx)
  const canOpenFile = !!openFile || !!targetCtx
  const cleanHref = typeof href === 'string' ? href.trim() : ''

  if (!cleanHref) {
    return <span>{children}</span>
  }

  if (HTTP_RE.test(cleanHref)) {
    return (
      <a
        href={cleanHref}
        title={title}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          if (openChatTarget({ convId: targetCtx?.convId, cwd: targetCtx?.cwd, target: cleanHref })) {
            e.preventDefault()
          }
        }}
        onContextMenu={(e) => openChatTargetMenu(e, { convId: targetCtx?.convId, cwd: targetCtx?.cwd, target: cleanHref })}
      >
        {children}
      </a>
    )
  }

  if (MAILTO_RE.test(cleanHref)) {
    return (
      <a href={cleanHref} title={title} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    )
  }

  if (cleanHref.startsWith('#')) {
    return <a href={cleanHref} title={title}>{children}</a>
  }

  const parsed = parseChatTarget(cleanHref, targetCtx?.cwd ?? '')
  if (parsed && (parsed.kind === 'file' || parsed.kind === 'folder') && canOpenFile) {
    const openLocal = () => {
      if (targetCtx?.convId) {
        openChatTarget({ convId: targetCtx.convId, cwd: targetCtx.cwd, target: cleanHref, replyText: targetCtx.replyText })
      } else if (openFile) {
        openFile(cleanHref)
      } else {
        openChatTarget({ convId: targetCtx?.convId, cwd: targetCtx?.cwd, target: cleanHref, replyText: targetCtx?.replyText })
      }
    }
    const iconKind: FilePreviewKind | 'folder' = parsed.kind === 'folder' ? 'folder' : parsed.fileKind
    return (
      <button
        type="button"
        className="md-file"
        data-testid="md-file-link"
        title={cleanHref}
        onClick={openLocal}
        onContextMenu={(e) => openChatTargetMenu(e, { convId: targetCtx?.convId, cwd: targetCtx?.cwd, target: cleanHref })}
      >
        <MdTargetIcon kind={iconKind} />
        <span>{children}</span>
      </button>
    )
  }

  return <span>{children}</span>
}

function MdCode({
  inline,
  className,
  children,
}: {
  readonly inline?: boolean
  readonly className?: string
  readonly children?: ReactNode
}) {
  const openFile = useContext(MdFiles)
  const targetCtx = useContext(MdTargetCtx)
  const canOpenFile = !!openFile || !!targetCtx

  if (inline) {
    const raw = nodeToPlainText(children)
    if (canOpenFile && isInlineCodePath(raw)) {
      const openLocal = () => {
        if (targetCtx?.convId) {
          openChatTarget({ convId: targetCtx.convId, cwd: targetCtx.cwd, target: raw, replyText: targetCtx.replyText })
        } else if (openFile) {
          openFile(raw)
        } else {
          openChatTarget({ convId: targetCtx?.convId, cwd: targetCtx?.cwd, target: raw, replyText: targetCtx?.replyText })
        }
      }
      return (
        <button
          type="button"
          className="md-file md-code-file"
          data-testid="md-code-file"
          title={raw}
          onClick={openLocal}
          onContextMenu={(e) => openChatTargetMenu(e, { convId: targetCtx?.convId, cwd: targetCtx?.cwd, target: raw })}
        >
          <code>{children}</code>
        </button>
      )
    }
    return <code>{children}</code>
  }

  return <code className={className}>{children}</code>
}

function MdPre({ code, language, meta }: { readonly code: string; readonly language: string; readonly meta: string }) {
  const fenceTitle = extractFenceTitle(meta || undefined)
  return <MarkdownCodeBlock code={code} language={language} fenceTitle={fenceTitle} />
}

function MdTable({ tableSrc, children }: { readonly tableSrc: string; readonly children?: ReactNode }) {
  return <MarkdownTable tableSrc={tableSrc}>{children}</MarkdownTable>
}

function MdImg({ alt }: { readonly alt?: string }) {
  const t = useT()
  return <span className="md-img">{t('md.image', { alt: alt ?? '' })}</span>
}

function MdLi({ className, children }: { readonly className?: string; readonly children?: ReactNode }) {
  const isTask = typeof className === 'string' && className.includes('task-list-item')
  return <li className={isTask ? 'md-task' : className}>{children}</li>
}

function MdInput({
  type,
  checked,
}: {
  readonly type?: string
  readonly checked?: boolean
  readonly disabled?: boolean
  readonly readOnly?: boolean
}) {
  return <input type={type ?? 'checkbox'} checked={Boolean(checked)} disabled readOnly />
}

function MdMath({ index }: { readonly index: number }) {
  const spans = useContext(MathSpans)
  const sp = spans[index]
  return sp ? <Formula tex={sp.tex} display={sp.display} /> : null
}

const MD_COMPONENTS: MarkdownComponents = {
  h1: ({ children }) => <h3 className="md-h1">{children}</h3>,
  h2: ({ children }) => <h4 className="md-h2">{children}</h4>,
  h3: ({ children }) => <h5 className="md-h3">{children}</h5>,
  h4: ({ children }) => <h5 className="md-h3">{children}</h5>,
  h5: ({ children }) => <h5 className="md-h3">{children}</h5>,
  h6: ({ children }) => <h5 className="md-h3">{children}</h5>,
  a: MdLink,
  code: MdCode,
  pre: MdPre,
  table: MdTable,
  img: MdImg,
  li: MdLi,
  input: MdInput,
  math: MdMath,
}

const SHARED_RENDERERS = {
  plain: createMarkdownRenderer({
    components: MD_COMPONENTS,
    urlTransform: markdownUrlTransform,
    mathPlaceholders: false,
  }),
  math: createMarkdownRenderer({
    components: MD_COMPONENTS,
    urlTransform: markdownUrlTransform,
    mathPlaceholders: true,
  }),
}

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  math,
  cache,
  incrementalParser,
}: {
  text: string
  math: boolean
  cache: boolean
  incrementalParser: IncrementalMarkdownParser | null
}) {
  return useMemo(() => {
    if (incrementalParser) {
      const doc = incrementalParser.parse(text, math)
      return renderMarkdownDocument(doc, MD_COMPONENTS, markdownUrlTransform)
    }
    return (math ? SHARED_RENDERERS.math : SHARED_RENDERERS.plain)(text, cache)
  }, [text, math, cache, incrementalParser])
})

export function Markdown(p: { text: string; streaming?: boolean }) {
  const parentTargetCtx = useContext(MdTargetCtx)
  const targetCtx = useMemo(
    () => (parentTargetCtx ? { ...parentTargetCtx, replyText: p.text } : null),
    [parentTargetCtx, p.text],
  )
  const math = useSetting('mathRenderingEnabled') === true
  const incParserRef = useRef<IncrementalMarkdownParser | null>(null)

  const tooLarge = p.text.length > MD_MAX
  const extracted = useMemo(
    () => (tooLarge ? null : math ? extractMath(p.text) : { text: p.text, spans: [] as MathSpan[] }),
    [p.text, math, tooLarge],
  )

  const source = extracted?.text ?? ''
  const streamingBlocks = useMemo(
    () => (p.streaming === true && !tooLarge ? splitMarkdownBlocks(source) : null),
    [p.streaming, tooLarge, source],
  )

  const useIncremental =
    p.streaming === true &&
    !tooLarge &&
    streamingBlocks === null &&
    /(?:^|\n) {0,3}(?:`{3}|~{3})/.test(source)

  if (useIncremental && !incParserRef.current) {
    incParserRef.current = createIncrementalMarkdownParser()
  } else if (!p.streaming && incParserRef.current) {
    incParserRef.current.reset()
    incParserRef.current = null
  }

  if (tooLarge || !extracted) {
    return (
      <div className="md" aria-busy={p.streaming || undefined}>
        <div className="md-plain">{p.text}</div>
      </div>
    )
  }

  const blocks = streamingBlocks ?? [source]
  const activeIncremental = useIncremental ? incParserRef.current : null

  const content = (
    <div className="md" aria-busy={p.streaming || undefined}>
      <MathSpans.Provider value={extracted.spans}>
        {blocks.map((blockText, index) => (
          <MarkdownBlock
            key={index}
            text={blockText}
            math={math && extracted.spans.length > 0}
            cache={!p.streaming || index < blocks.length - 1}
            incrementalParser={activeIncremental}
          />
        ))}
      </MathSpans.Provider>
    </div>
  )
  return targetCtx ? <MdTargetCtx.Provider value={targetCtx}>{content}</MdTargetCtx.Provider> : content
}
