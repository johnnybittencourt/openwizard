// Pure @-mention helpers: composer token detection/insertion and visual timeline scanning.

export type MentionToken = {
  /** Index of the '@' trigger character in text. */
  start: number
  /** Substring typed after '@' up to the caret (contains no whitespace). */
  query: string
}

export type MentionApplied = {
  text: string
  caret: number
}

export type MentionPart =
  | { kind: 'text'; text: string }
  | { kind: 'bot'; name: string; raw: string }
  | { kind: 'path'; path: string; raw: string }

const SPACE = /\s/
const WORD_OR_PATH = /[\p{L}\p{N}_/\\-]/u
const TRAILING_PUNCT = /[.,;:!?)\]}"']+$/
const PATH_CHARS = /^[\p{L}\p{N}_.~@+-][\p{L}\p{N}_.~@+/-]*$/u
const FILE_EXT = /\.[A-Za-z][A-Za-z0-9]{0,9}$/

/** Returns the active @-mention token ending at `caret`, or null if the caret is not inside one.
 *  A mention starts with '@' at index 0 or immediately after whitespace, and ends before whitespace. */
export function mentionAt(text: string, caret: number): MentionToken | null {
  if (caret <= 0) return null
  const pos = Math.min(caret, text.length)
  for (let i = pos - 1; i >= 0; i--) {
    const ch = text.charAt(i)
    if (SPACE.test(ch)) return null
    if (ch === '@') {
      if (i > 0 && !SPACE.test(text.charAt(i - 1))) return null
      return { start: i, query: text.slice(i + 1, pos) }
    }
  }
  return null
}

/** Replaces the active @-mention token `[start, caret)` with `@<insert> ` (without doubling an existing following space). */
export function applyMention(text: string, start: number, caret: number, insert: string): MentionApplied {
  const s = Math.max(0, Math.min(start, text.length))
  const e = Math.max(s, Math.min(caret, text.length))
  const before = text.slice(0, s)
  const after = text.slice(e)
  const clean = insert.endsWith(' ') ? insert.slice(0, -1) : insert
  const token = clean.startsWith('@') ? clean : `@${clean}`
  const sep = after.startsWith(' ') ? '' : ' '
  return {
    text: `${before}${token}${sep}${after}`,
    caret: before.length + token.length + 1,
  }
}

function looksLikePath(candidate: string): boolean {
  if (!candidate || candidate.includes('://') || candidate.startsWith('//')) return false
  if (!PATH_CHARS.test(candidate)) return false
  if (candidate.includes('/')) {
    const parts = candidate.split('/')
    return parts.length >= 2 && parts.some((p) => p.length > 0 && p !== '.' && p !== '..') && parts.at(-1) !== ''
  }
  return candidate.length >= 3 && FILE_EXT.test(candidate) && !candidate.startsWith('.')
}

/** Splits plain user message text into plain segments, matched channel bot mentions, and path-like mentions.
 *  Purely visual: concatenating every part's raw/text reproduces the original string exactly. */
export function parseMentions(text: string, botNames: readonly string[]): MentionPart[] {
  if (!text || !text.includes('@')) return text ? [{ kind: 'text', text }] : []
  const bots = [...new Set(botNames.filter((n) => n.trim().length > 0))]
    .sort((a, b) => b.length - a.length)
    .map((name) => ({ name, low: name.toLocaleLowerCase() }))

  const parts: MentionPart[] = []
  let bufStart = 0
  const flush = (end: number) => {
    if (end > bufStart) parts.push({ kind: 'text', text: text.slice(bufStart, end) })
  }

  for (let i = 0; i < text.length; ) {
    if (text.charAt(i) !== '@') {
      i++
      continue
    }
    const prev = i > 0 ? text.charAt(i - 1) : ''
    if (i > 0 && !/[\s([{]/.test(prev)) {
      i++
      continue
    }

    // 1. Match known channel agents (longest name first, case-insensitive, word/path boundary after).
    let matchedBot: { name: string; end: number } | null = null
    for (const bot of bots) {
      const end = i + 1 + bot.name.length
      if (end > text.length) continue
      const slice = text.slice(i + 1, end)
      if (slice.toLocaleLowerCase() !== bot.low) continue
      const next = end < text.length ? text.charAt(end) : ''
      if (next && WORD_OR_PATH.test(next)) continue
      matchedBot = { name: bot.name, end }
      break
    }
    if (matchedBot) {
      flush(i)
      parts.push({ kind: 'bot', name: matchedBot.name, raw: text.slice(i, matchedBot.end) })
      i = matchedBot.end
      bufStart = i
      continue
    }

    // 2. Match @path tokens that look like a file path (has '/' or a file extension).
    let rawEnd = i + 1
    while (rawEnd < text.length && !SPACE.test(text.charAt(rawEnd))) rawEnd++
    const rawBody = text.slice(i + 1, rawEnd)
    const stripped = rawBody.replace(TRAILING_PUNCT, '')
    if (looksLikePath(stripped)) {
      const end = i + 1 + stripped.length
      flush(i)
      parts.push({ kind: 'path', path: stripped, raw: text.slice(i, end) })
      i = end
      bufStart = i
      continue
    }

    i++
  }

  flush(text.length)
  return parts
}

type NamedBot = { id: string; name: string }

/** The longest bot name spelled right after the '@' at `at` (case-insensitive, word/path boundary after). */
function botAt<T extends NamedBot>(text: string, at: number, bots: readonly T[]): { bot: T; end: number } | null {
  let best: { bot: T; end: number } | null = null
  for (const bot of bots) {
    const name = bot.name.trim()
    if (!name || (best && name.length <= best.end - at - 1)) continue
    const end = at + 1 + name.length
    if (text.slice(at + 1, end).toLocaleLowerCase() !== name.toLocaleLowerCase()) continue
    const next = text.charAt(end)
    if (next && WORD_OR_PATH.test(next)) continue
    best = { bot, end }
  }
  return best
}

const pushUnique = <T extends NamedBot>(out: T[], bot: T) => {
  if (!out.some((b) => b.id === bot.id)) out.push(bot)
}

/** What may join two names in a call: a space, a comma, "&", "e" or "and". */
const JOINT = /^\s*[,&]?\s*(?:(?:e|and)\s+)?(?=@)/iu

/** The bots a text calls before saying anything else: `@A @B, and @C question` → [A, B, C]. A name mid-prose calls nobody. */
export function openingCalls<T extends NamedBot>(text: string, bots: readonly T[]): T[] {
  const called: T[] = []
  let rest = text.trimStart()
  while (rest.startsWith('@')) {
    const hit = botAt(rest, 0, bots)
    if (!hit) break
    pushUnique(called, hit.bot)
    const joint = JOINT.exec(rest.slice(hit.end))?.[0]
    if (!joint) break
    rest = rest.slice(hit.end + joint.length)
  }
  return called
}

// Code, '>' quote lines and @path tokens are data, never an address; blanked to keep offsets.
const UNADDRESSED = /```[\s\S]*?(?:```|(?![\s\S]))|~~~[\s\S]*?(?:~~~|(?![\s\S]))|`[^`\n]*`|^[ \t]*>.*$|@(?:[\\/~]|[a-zA-Z]:[\\/])\S*/gmu

/** Every bot `@Name` anywhere in the text (in order, deduped), ignoring code, quotes and @paths. */
export function findMentionsAnywhere<T extends NamedBot>(text: string, bots: readonly T[]): T[] {
  const clean = text.replace(UNADDRESSED, (m) => ' '.repeat(m.length))
  const out: T[] = []
  for (let i = clean.indexOf('@'); i >= 0; i = clean.indexOf('@', i + 1)) {
    if (i > 0 && !/[\s([{]/.test(clean.charAt(i - 1))) continue
    const hit = botAt(clean, i, bots)
    if (hit) pushUnique(out, hit.bot)
  }
  return out
}

/** What may stand before an address: a bullet, bold. */
const LEAD = /^\s*(?:(?:[-*]|\d+\.)\s+)?[*_]*/
/** Where one may open: a line, or a sentence of it ("Round 1 is done. @Name, do round 2"). */
const OPENINGS = /\r?\n|(?<=[.!?…:]["'”’»)*_]*)[ \t]+(?=[*_]*@)/u

/** "Grão — @Name, do you like it?": spoken to after a dash. Without the comma or colon the name is only talked about. */
const AFTER_DASH = /[ \t][—–-][ \t]+(?=([*_]*)@)/gu

/** Bots a bot reply hands work to: addressed at the start of a line or sentence or after a dash, ignoring code, quotes and @paths. */
export function handoffMentions<T extends NamedBot>(text: string, bots: readonly T[]): T[] {
  const clean = text.replace(UNADDRESSED, (m) => ' '.repeat(m.length))
    .replace(AFTER_DASH, (dash: string, bold: string, at: number, all: string) => {
      const hit = botAt(all, at + dash.length + bold.length, bots)
      return hit && /^[*_]*[,:]/.test(all.slice(hit.end, hit.end + 8)) ? '\n' : dash
    })
  const out: T[] = []
  for (const part of clean.split(OPENINGS)) for (const bot of openingCalls(part.replace(LEAD, ''), bots)) pushUnique(out, bot)
  return out
}

/** Lower case and no accents: "revisao" finds "Revisão". */
const plain = (s: string | null | undefined) => (s ?? '').trim().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

/** The bots the '@' picker offers for what was typed, best first: the nearer to the start of the name a word matches,
 *  the higher; then a match inside a word, then the role, then the description. */
export function botsForPicker<T extends { name: string; role?: string | null; description?: string | null }>(bots: readonly T[], typed: string): T[] {
  const wanted = plain(typed)
  if (!wanted) return [...bots]
  const place = (bot: T): number => {
    const name = plain(bot.name)
    if (name === wanted) return -1
    const inside = name.indexOf(wanted)
    for (let i = inside; i >= 0; i = name.indexOf(wanted, i + 1)) if (!/[\p{L}\p{N}]/u.test(name.charAt(i - 1))) return i
    if (inside >= 0) return 1000 + inside
    if (plain(bot.role).includes(wanted)) return 2000
    return plain(bot.description).includes(wanted) ? 3000 : Infinity
  }
  const placed = new Map(bots.map((bot) => [bot, place(bot)]))
  return bots.filter((bot) => placed.get(bot)! < Infinity).sort((a, b) => placed.get(a)! - placed.get(b)!)
}

/** Picked bot ids whose `@Name` is still in the text, in picked order (an edited-away chip is no longer a call). */
export function pruneMentions<T extends NamedBot>(text: string, picked: readonly string[], bots: readonly T[]): string[] {
  const live = new Set(findMentionsAnywhere(text, bots.filter((b) => picked.includes(b.id))).map((b) => b.id))
  return picked.filter((id) => live.has(id))
}
