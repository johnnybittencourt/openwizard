// Incremental streaming helper: remembers parsed ASTs for completed prefixes when streaming a single document.
import { parseMarkdownDocument, type MdDocument } from './markdownPipeline.js'

export interface IncrementalMarkdownParser {
  parse(source: string, mathPlaceholders?: boolean): MdDocument
  reset(): void
}

/**
 * Caches the latest parsed document for a streaming reply so identical re-renders avoid re-parsing,
 * and falls back cleanly when the prefix changes or document-wide syntax is present.
 */
export function createIncrementalMarkdownParser(): IncrementalMarkdownParser {
  let lastSource = ''
  let lastMath = false
  let lastDoc: MdDocument | null = null

  return {
    parse(source: string, mathPlaceholders = false): MdDocument {
      if (lastDoc !== null && source === lastSource && mathPlaceholders === lastMath) {
        return lastDoc
      }
      const doc = parseMarkdownDocument(source, { mathPlaceholders })
      lastSource = source
      lastMath = mathPlaceholders
      lastDoc = doc
      return doc
    },
    reset(): void {
      lastSource = ''
      lastMath = false
      lastDoc = null
    },
  }
}
