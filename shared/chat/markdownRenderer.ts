// Shared cached CommonMark + GFM Markdown -> React element renderer with LRU cache for finished blocks.
// Zero external markdown dependencies: uses our own AST parser and React createElement (raw HTML never executes).
import { createElement, Fragment, type ComponentType, type ReactElement, type ReactNode } from 'react'
import {
  parseMarkdownDocument,
  type MdBlock,
  type MdDocument,
  type MdInline,
  type MdTableBlock,
} from './markdownPipeline.js'

export type MarkdownUrlTransform = (url: string, key: 'href' | 'src') => string

export interface MarkdownComponents {
  readonly h1?: ComponentType<{ readonly children?: ReactNode }>
  readonly h2?: ComponentType<{ readonly children?: ReactNode }>
  readonly h3?: ComponentType<{ readonly children?: ReactNode }>
  readonly h4?: ComponentType<{ readonly children?: ReactNode }>
  readonly h5?: ComponentType<{ readonly children?: ReactNode }>
  readonly h6?: ComponentType<{ readonly children?: ReactNode }>
  readonly a?: ComponentType<{ readonly href?: string; readonly title?: string; readonly children?: ReactNode }>
  readonly code?: ComponentType<{
    readonly inline?: boolean
    readonly className?: string
    readonly children?: ReactNode
  }>
  readonly pre?: ComponentType<{
    readonly code: string
    readonly language: string
    readonly meta: string
    readonly children?: ReactNode
  }>
  readonly table?: ComponentType<{ readonly tableSrc: string; readonly children?: ReactNode }>
  readonly img?: ComponentType<{ readonly alt?: string; readonly src?: string; readonly title?: string }>
  readonly li?: ComponentType<{ readonly className?: string; readonly children?: ReactNode }>
  readonly input?: ComponentType<{
    readonly type?: string
    readonly checked?: boolean
    readonly disabled?: boolean
    readonly readOnly?: boolean
  }>
  readonly math?: ComponentType<{ readonly index: number }>
}

export interface MarkdownRendererOptions {
  readonly components?: MarkdownComponents
  readonly urlTransform: MarkdownUrlTransform
  readonly mathPlaceholders?: boolean
}

// Elements are immutable, so remounts (conversation switches, scrolling) reuse the parsed tree.
const MAX_CACHED_CHARS = 500_000
const ENTRY_OVERHEAD_CHARS = 200
const rendered = new Map<string, ReactElement>()
let cachedChars = 0
let nextRendererId = 0

const entrySize = (key: string): number => key.length + ENTRY_OVERHEAD_CHARS

function remember(key: string, element: ReactElement): void {
  // Never let a single huge message evict the rest of the cache.
  if (entrySize(key) > MAX_CACHED_CHARS / 4) return
  rendered.set(key, element)
  cachedChars += entrySize(key)
  for (const oldest of rendered.keys()) {
    if (cachedChars <= MAX_CACHED_CHARS) break
    rendered.delete(oldest)
    cachedChars -= entrySize(oldest)
  }
}

function renderInlineList(
  nodes: readonly MdInline[],
  components: MarkdownComponents,
  urlTransform: MarkdownUrlTransform,
): ReactNode[] {
  return nodes.map((node, idx) => renderInline(node, idx, components, urlTransform))
}

function renderInline(
  node: MdInline,
  key: number,
  components: MarkdownComponents,
  urlTransform: MarkdownUrlTransform,
): ReactNode {
  switch (node.type) {
    case 'text':
      return node.value
    case 'br':
      return createElement('br', { key })
    case 'strong':
      return createElement('strong', { key }, ...renderInlineList(node.children, components, urlTransform))
    case 'em':
      return createElement('em', { key }, ...renderInlineList(node.children, components, urlTransform))
    case 'del':
      return createElement('del', { key }, ...renderInlineList(node.children, components, urlTransform))
    case 'code': {
      const CodeComp = components.code
      if (CodeComp) {
        return createElement(CodeComp, { key, inline: !node.insideLink }, node.value)
      }
      return createElement('code', { key }, node.value)
    }
    case 'link': {
      const safeHref = urlTransform(node.url, 'href')
      const children = renderInlineList(node.children, components, urlTransform)
      const AComp = components.a
      if (AComp) {
        return createElement(
          AComp,
          { key, ...(safeHref ? { href: safeHref } : {}), ...(node.title ? { title: node.title } : {}) },
          ...children,
        )
      }
      return createElement(
        'a',
        { key, ...(safeHref ? { href: safeHref } : {}), ...(node.title ? { title: node.title } : {}) },
        ...children,
      )
    }
    case 'image': {
      const safeSrc = urlTransform(node.url, 'src')
      const ImgComp = components.img
      if (ImgComp) {
        return createElement(ImgComp, {
          key,
          alt: node.alt,
          ...(safeSrc ? { src: safeSrc } : {}),
          ...(node.title ? { title: node.title } : {}),
        })
      }
      return createElement('img', {
        key,
        alt: node.alt,
        ...(safeSrc ? { src: safeSrc } : {}),
        ...(node.title ? { title: node.title } : {}),
      })
    }
    case 'footnoteRef':
      return createElement(
        'sup',
        { key },
        createElement('a', { href: `#fn-${node.label}`, id: `fnref-${node.label}` }, String(node.index)),
      )
    case 'math': {
      const MathComp = components.math
      return MathComp ? createElement(MathComp, { key, index: node.index }) : null
    }
  }
}

function renderTable(
  block: MdTableBlock,
  key: number,
  components: MarkdownComponents,
  urlTransform: MarkdownUrlTransform,
): ReactElement {
  const thead = createElement(
    'thead',
    null,
    createElement(
      'tr',
      null,
      ...block.head.map((cell, ci) => {
        const align = block.align[ci] ?? null
        return createElement(
          'th',
          { key: ci, ...(align ? { style: { textAlign: align } } : {}) },
          ...renderInlineList(cell, components, urlTransform),
        )
      }),
    ),
  )
  const tbody = createElement(
    'tbody',
    null,
    ...block.rows.map((row, ri) =>
      createElement(
        'tr',
        { key: ri },
        ...row.map((cell, ci) => {
          const align = block.align[ci] ?? null
          return createElement(
            'td',
            { key: ci, ...(align ? { style: { textAlign: align } } : {}) },
            ...renderInlineList(cell, components, urlTransform),
          )
        }),
      ),
    ),
  )
  const TableComp = components.table
  if (TableComp) {
    return createElement(TableComp, { key, tableSrc: block.src }, thead, tbody)
  }
  return createElement('table', { key }, thead, tbody)
}

function renderBlocks(
  blocks: readonly MdBlock[],
  components: MarkdownComponents,
  urlTransform: MarkdownUrlTransform,
): ReactElement[] {
  return blocks.map((block, idx) => renderBlock(block, idx, components, urlTransform))
}

function renderBlock(
  block: MdBlock,
  key: number,
  components: MarkdownComponents,
  urlTransform: MarkdownUrlTransform,
): ReactElement {
  switch (block.type) {
    case 'heading': {
      const tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      const Comp = components[tag]
      const children = renderInlineList(block.children, components, urlTransform)
      return Comp ? createElement(Comp, { key }, ...children) : createElement(tag, { key }, ...children)
    }
    case 'paragraph':
      return createElement('p', { key }, ...renderInlineList(block.children, components, urlTransform))
    case 'hr':
      return createElement('hr', { key })
    case 'blockquote':
      return createElement('blockquote', { key }, ...renderBlocks(block.children, components, urlTransform))
    case 'code': {
      const className = block.lang ? `language-${block.lang}` : undefined
      const codeEl = createElement('code', { ...(className ? { className } : {}) }, block.value)
      const PreComp = components.pre
      if (PreComp) {
        return createElement(
          PreComp,
          { key, code: block.value, language: block.lang, meta: block.meta },
          codeEl,
        )
      }
      return createElement('pre', { key }, codeEl)
    }
    case 'table':
      return renderTable(block, key, components, urlTransform)
    case 'list': {
      const listTag = block.ordered ? 'ol' : 'ul'
      const hasTask = block.items.some((item) => item.checked !== null)
      const listProps: Record<string, unknown> = { key }
      if (block.ordered && block.start !== 1) listProps.start = block.start
      if (hasTask) listProps.className = 'contains-task-list'
      const LiComp = components.li
      const InputComp = components.input
      return createElement(
        listTag,
        listProps,
        ...block.items.map((item, itemIdx) => {
          const itemChildren: ReactNode[] = []
          const isTask = item.checked !== null
          const checkbox = isTask
            ? InputComp
              ? createElement(InputComp, {
                  key: 'cb',
                  type: 'checkbox',
                  checked: item.checked === true,
                  disabled: true,
                  readOnly: true,
                })
              : createElement('input', {
                  key: 'cb',
                  type: 'checkbox',
                  checked: item.checked === true,
                  disabled: true,
                  readOnly: true,
                })
            : null

          const first = item.children[0]
          if (item.children.length === 1 && first?.type === 'paragraph') {
            if (checkbox) itemChildren.push(checkbox, ' ')
            itemChildren.push(...renderInlineList(first.children, components, urlTransform))
          } else {
            if (checkbox) itemChildren.push(checkbox, ' ')
            itemChildren.push(...renderBlocks(item.children, components, urlTransform))
          }

          const liClass = isTask ? 'task-list-item' : undefined
          if (LiComp) {
            return createElement(LiComp, { key: itemIdx, ...(liClass ? { className: liClass } : {}) }, ...itemChildren)
          }
          return createElement('li', { key: itemIdx, ...(liClass ? { className: liClass } : {}) }, ...itemChildren)
        }),
      )
    }
  }
}

export function renderMarkdownDocument(
  doc: MdDocument,
  components: MarkdownComponents,
  urlTransform: MarkdownUrlTransform,
): ReactElement {
  const children: ReactNode[] = [...renderBlocks(doc.blocks, components, urlTransform)]
  if (doc.footnotes.length > 0) {
    children.push(
      createElement(
        'section',
        { key: 'footnotes', className: 'footnotes' },
        createElement(
          'ol',
          null,
          ...doc.footnotes.map((fn) =>
            createElement(
              'li',
              { key: fn.label, id: `fn-${fn.label}` },
              ...renderBlocks(fn.blocks, components, urlTransform),
            ),
          ),
        ),
      ),
    )
  }
  return createElement(Fragment, null, ...children)
}

/** Creates a cached Markdown -> React renderer reusing an LRU cache across remounts and finished streaming blocks. */
export function createMarkdownRenderer({
  components = {},
  urlTransform,
  mathPlaceholders = false,
}: MarkdownRendererOptions): (text: string, cache: boolean) => ReactElement {
  const keyPrefix = `${nextRendererId++}\u0000`

  return (text: string, cache: boolean): ReactElement => {
    const key = keyPrefix + text
    const cached = rendered.get(key)
    if (cached !== undefined) {
      rendered.delete(key)
      rendered.set(key, cached)
      return cached
    }
    const doc = parseMarkdownDocument(text, { mathPlaceholders })
    const element = renderMarkdownDocument(doc, components, urlTransform)
    if (cache) remember(key, element)
    return element
  }
}
