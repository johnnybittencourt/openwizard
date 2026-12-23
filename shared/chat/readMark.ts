// Where the word being read aloud sits in the rendered message text (spoken chunks drop markup, so match by words).
import type { Lang } from '../i18n/index.js'
import { normMap, norm } from './find.js'

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu

/** The word starting at (or right after) charIndex in a spoken chunk. */
export function spokenWord(chunk: string, charIndex: number): string {
  WORD.lastIndex = charIndex
  return WORD.exec(chunk)?.[0] ?? ''
}

/** [start, end) in `full` of the first match of `needle` at or after source offset `from`, accent- and case-blind. */
export function locate(full: string, needle: string, from: number, lang: Lang): [number, number] | null {
  const q = norm(needle, lang).trim()
  if (!q) return null
  const { s, map } = normMap(full, lang)
  let k = 0
  while (k < map.length && map[k]! < from) k++
  const i = s.indexOf(q, k)
  if (i < 0) return null
  const last = map[i + q.length - 1]!
  return [map[i]!, last + full.codePointAt(last)! > 0xffff ? last + 2 : last + 1]
}

/** First and last word of a chunk, located in order: the sentence-level fallback when a voice sends no word boundaries. */
export function locateChunk(full: string, chunk: string, from: number, lang: Lang): [number, number] | null {
  const words = chunk.match(WORD) ?? []
  const a = words.length ? locate(full, words[0]!, from, lang) : null
  if (!a) return null
  const b = locate(full, words.at(-1)!, a[0], lang)
  return [a[0], b && b[1] - a[0] <= chunk.length * 2 ? b[1] : a[1]]
}

/** Index of the text node holding source offset i, given each node's start offset. */
export function nodeAt(starts: number[], i: number): number {
  let j = 0
  while (j < starts.length - 1 && starts[j + 1]! <= i) j++
  return j
}
