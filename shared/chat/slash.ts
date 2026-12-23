// The composer's "/" and "$" menus, pure. "/" lists commands and (setting showSkillsInSlashMenu) the skills as /skill:<name>;
// "$" always lists the skills. Picking a skill writes $<name>, which the agent reads itself.
export type SlashToken = { kind: 'command' | 'skill'; start: number; query: string }
export type SlashSkill = { name: string; description: string; scope: 'project' | 'personal' }
export type SlashCommand = 'model' | 'clear' | 'compact' | 'usage-limits' | 'side' | 'btw'
export type SlashItem =
  | { kind: 'command'; id: string; command: SlashCommand; label: string; description: string }
  | { kind: 'skill'; id: string; skill: SlashSkill; label: string; description: string }

const SPACE = /\s/
/** $5, €9.99 and $10k are money, not skills. */
const MONEY = /^\.?[0-9][0-9,._]*(?:[kKmMbBtT]|[eE][0-9]+)?[.,;:!?)]*$/

/** The "/word" or "$word" token ending at the caret, or null. A "/" word holding another "/" is a path, not a command. */
export function slashAt(text: string, caret: number): SlashToken | null {
  const end = Math.max(0, Math.min(caret, text.length))
  let start = end
  while (start > 0 && !SPACE.test(text.charAt(start - 1))) start--
  const token = text.slice(start, end)
  if (token.startsWith('/')) {
    let wordEnd = end
    while (wordEnd < text.length && !SPACE.test(text.charAt(wordEnd))) wordEnd++
    return text.slice(start + 1, wordEnd).includes('/') ? null : { kind: 'command', start, query: token.slice(1) }
  }
  if (/^\p{Sc}/u.test(token)) {
    const query = token.replace(/^\p{Sc}/u, '')
    return MONEY.test(query) ? null : { kind: 'skill', start, query }
  }
  return null
}

/** "/side question" or "/btw question": a question in a side chat. The prompt may be empty (the side chat then opens with a bare box). */
export function parseSideCommand(text: string): { prompt: string } | null {
  const m = /^\/(?:side|btw)(?:\s+([\s\S]*))?$/i.exec(text.trim())
  return m ? { prompt: (m[1] ?? '').trim() } : null
}

/** Replaces the token [start, caret) with `insert` (a trailing space swallows one space that already follows). */
export function applySlash(text: string, start: number, caret: number, insert: string): { text: string; caret: number } {
  const before = text.slice(0, start)
  const after = text.slice(caret)
  const rest = insert.endsWith(' ') && after.startsWith(' ') ? after.slice(1) : after
  return { text: `${before}${insert}${rest}`, caret: before.length + insert.length }
}

// The ranking the file search uses: exact, prefix, word boundary, substring, then fuzzy; shorter values first.
function scoreSubsequence(value: string, query: string): number | null {
  let qi = 0, first = -1, prev = -1, gap = 0
  for (let vi = 0; vi < value.length; vi++) {
    if (value[vi] !== query[qi]) continue
    if (first === -1) first = vi
    if (prev !== -1) gap += vi - prev - 1
    prev = vi
    if (++qi === query.length) return first * 2 + gap * 3 + (vi - first + 1 - query.length) + Math.min(64, value.length - query.length)
  }
  return null
}
type Base = { exact: number; prefix: number; boundary: number; includes: number; fuzzy?: number }
function score(value: string, query: string, base: Base): number | null {
  if (!value || !query) return null
  const pen = Math.min(64, Math.max(0, value.length - query.length))
  if (value === query) return base.exact
  if (value.startsWith(query)) return base.prefix + pen
  let b: number | null = null
  for (const m of ['-', '_', '/']) {
    const i = value.indexOf(`${m}${query}`)
    if (i !== -1 && (b === null || i + 1 < b)) b = i + 1
  }
  if (b !== null) return base.boundary + b * 2 + pen
  const i = value.indexOf(query)
  if (i !== -1) return base.includes + i * 2 + pen
  if (base.fuzzy === undefined) return null
  const f = scoreSubsequence(value, query)
  return f === null ? null : base.fuzzy + f
}
const best = (xs: (number | null)[]): number | null => xs.reduce<number | null>((a, x) => (x === null ? a : a === null ? x : Math.min(a, x)), null)

function scoreItem(item: SlashItem, q: string): number | null {
  if (item.kind === 'skill') {
    if (q === 'skill') return 0
    const sq = q.startsWith('skill:') ? q.slice(6) : q
    const s = sq ? best([
      score(item.skill.name.toLowerCase(), sq, { exact: 0, prefix: 2, boundary: 4, includes: 6, fuzzy: 100 }),
      score(item.skill.description.toLowerCase(), sq, { exact: 30, prefix: 32, boundary: 34, includes: 36 }),
      score(item.skill.scope, sq, { exact: 40, prefix: 42, boundary: 44, includes: 46 }),
    ]) : 0
    return s !== null ? s : 'skill'.startsWith(q) ? Number.MAX_SAFE_INTEGER : null
  }
  return best([
    score(item.command, q, { exact: 0, prefix: 2, boundary: 4, includes: 6, fuzzy: 100 }),
    score(item.description.toLowerCase(), q, { exact: 20, prefix: 22, boundary: 24, includes: 26 }),
  ])
}

/** Ranked by match; with no query, the list as given (commands first, then skills). */
export function searchSlash(items: readonly SlashItem[], query: string): SlashItem[] {
  const q = query.trim().replace(/^\/+/, '').toLowerCase()
  if (!q) return [...items]
  return items.flatMap((item, i) => {
    const s = scoreItem(item, q)
    return s === null ? [] : [{ item, s, i }]
  }).sort((a, b) => a.s - b.s || a.i - b.i).map((x) => x.item)
}
