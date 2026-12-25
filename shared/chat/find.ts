// Accent- and case-blind text matching shared by the engine's search and the UI's find highlight.
// One implementation (normMap) so the engine's counts equal the highlights the UI draws.
import type { Lang } from '../i18n/index.js'

const MARK = /\p{M}/gu
const LATIN_MARK = /[\u0300-\u036f]/g, OTHER_MARKS = /[\u0483-\u1dff\u20d0-\uffff]/ // where every other mark lives: \p{M} is slow
const SPACE = /\s/u

/** Normalized text plus, for each of its UTF-16 units, the index of the source unit it came from.
 *  Per code point: locale lowercase, NFD, combining marks dropped ('İ' -> 'i̇' -> 'i' in en, 'i' in tr); whitespace runs -> ' '. */
export function normMap(s: string, lang: Lang | string): { s: string; map: number[] } {
  let out = ''
  const map: number[] = []
  const ascii = !/^(tr|az)\b/i.test(lang) // ASCII fast path; Turkic I/i case differently
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!
    const ch = String.fromCodePoint(cp)
    let n: string
    if (cp < 128 && ascii) n = cp >= 65 && cp <= 90 ? String.fromCharCode(cp + 32) : ch
    else n = ch.toLocaleLowerCase(lang).normalize('NFD').replace(MARK, '')
    if (SPACE.test(n)) n = out.endsWith(' ') ? '' : ' '
    for (let k = 0; k < n.length; k++) map.push(i)
    out += n
    i += ch.length
  }
  return { s: out, map }
}

/** normMap(s, lang).s, many times faster: a search reads whole histories. The final sigma is the one letter whose lower case depends on its neighbours. */
export function norm(s: string, lang: Lang | string): string {
  if (/^(tr|az|lt)\b/i.test(lang)) return normMap(s, lang).s
  const d = s.replaceAll('Σ', 'σ').toLowerCase().normalize('NFD')
  return d.replace(OTHER_MARKS.test(d) ? MARK : LATIN_MARK, '').replace(/\s+/g, ' ')
}

/** Non-overlapping occurrences of q in text, both normalized; an empty query counts nothing. */
export function countHits(text: string, q: string, lang: Lang | string): number {
  const needle = norm(q, lang).trim()
  if (!needle) return 0
  const hay = norm(text, lang)
  let n = 0
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++
  return n
}
