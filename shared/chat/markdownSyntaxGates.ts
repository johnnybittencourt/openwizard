// Fast syntax-gate predicates so the Markdown parser can skip passes for constructs absent from a block.

const REF_DEF_RE = /^ {0,3}\[(?!\^)[^\]\n]+\]:/m
const FOOTNOTE_RE = /\[\^[^\s\]\n]+\]/
const TABLE_HINT_RE = /\|/
const TASK_LIST_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]/m
const ENTITY_RE = /&(?:#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]+);/
const AUTOLINK_HINT_RE = /(?:https?:\/\/|www\.|@|<[A-Za-z])/i
const STRIKE_RE = /~~/

export interface MarkdownSyntaxHints {
  readonly hasRefDefs: boolean
  readonly hasFootnotes: boolean
  readonly hasTables: boolean
  readonly hasTaskLists: boolean
  readonly hasEntities: boolean
  readonly hasAutolinks: boolean
  readonly hasStrikethrough: boolean
}

export function detectMarkdownSyntax(source: string): MarkdownSyntaxHints {
  return {
    hasRefDefs: REF_DEF_RE.test(source),
    hasFootnotes: FOOTNOTE_RE.test(source),
    hasTables: TABLE_HINT_RE.test(source),
    hasTaskLists: TASK_LIST_RE.test(source),
    hasEntities: ENTITY_RE.test(source),
    hasAutolinks: AUTOLINK_HINT_RE.test(source),
    hasStrikethrough: STRIKE_RE.test(source),
  }
}
