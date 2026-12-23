// Budgeted context handoff, pure: whole messages only, newest first, the person's request never cut.
// A resumed session gets only what it has not seen; a stateless provider gets the picked messages as chat history.
import { format, type Lang } from '../shared/i18n/index.js'
import type { MessageAuthor } from './model.js'

export const BUDGET = 16_000 // tokens, counted as 1 token per UTF-8 byte
export type Msg = { n: number; author: MessageAuthor; text: string; at: number; agent?: string; provider?: string
  files?: { name: string; size: number; path: string }[] /* attachments: listed by path, the agent opens them itself */ }
export type ChatMsg = { role: 'user' | 'assistant'; content: string }
export type BuiltInput = { text: string; history?: ChatMsg[]; included: number[]; omitted: number; bytes: number }

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8')
export const sizeLabel = (b: number): string => (b < 1024 ? `${b} B` : b < 2 ** 20 ? `${Math.round(b / 1024)} KB` : `${(b / 2 ** 20).toFixed(1)} MB`)

export function buildInput(a: {
  session: { started: boolean; seenN: number; stateless: boolean }
  messages: Msg[] // the conversation, n ascending: kinds text|continue, done|interrupted, non-empty text
  request: Msg[] // this turn's deliveries, whole
  noteOnce?: string // instructions changed since the freeze and/or cut notes
  budget?: number
  requestFirst?: boolean // bot turns: the request leads, and is repeated after the context when 2,000 chars or fewer
  lang?: Lang
  tzOffsetMin?: number // local = UTC + offset; for the [· hh:mm] stamps
}): BuiltInput {
  const lang = a.lang ?? 'pt-BR'
  const t = (k: Parameters<typeof format>[1], v?: Record<string, string | number>) => format(lang, k, v)
  const tz = a.tzOffsetMin ?? -new Date().getTimezoneOffset()
  // The stored text stays what the person typed; the agent also gets where each attached file is.
  const body = (m: Msg): string => m.text + (m.files?.length
    ? `\n\n${t('agent.attachments')}\n${m.files.map((f) => `- ${f.name} (${sizeLabel(f.size)}): ${f.path}`).join('\n')}` : '')
  const render = (m: Msg): string => {
    const who = m.author === 'person' ? t('handoff.person')
      : m.author === 'agent' ? `${m.agent ?? t('handoff.agent')}${m.provider ? ` (${m.provider})` : ''}` : t('handoff.system')
    return `[${who} · ${new Date(m.at + tz * 60_000).toISOString().slice(11, 16)}] ${body(m)}`
  }
  const ask = a.request.map(body).join('\n\n')
  const req = ask + (a.noteOnce ? `\n\n${t('handoff.note', { note: a.noteOnce })}` : '')
  const wrap = (lines: string[], omitted: number, req: string): string => {
    const ctx = `${omitted ? t('handoff.headOmitted', { n: omitted }) : t('handoff.head')}\n<<<\n${lines.join('\n')}\n>>>`
    return a.requestFirst
      ? `${t('handoff.request')}\n${req}\n\n${ctx}${ask.length <= 2000 ? `\n\n${t('handoff.request')}\n${ask}` : ''}`
      : `${ctx}\n\n${t('handoff.request')}\n${req}`
  }

  const first = a.request[0]?.n ?? Infinity
  const resumed = a.session.started && !a.session.stateless
  const pool = a.messages.filter((m) => m.n < first && (!resumed || m.n > a.session.seenN))
  const none: BuiltInput = { text: req, included: [], omitted: pool.length, bytes: 0 }
  if (!pool.length) return none // a resumed turn with nothing new costs nothing extra
  // Wrapper overhead with room for a long omitted count and the "…" gap line.
  let room = (a.budget ?? BUDGET) - (a.session.stateless ? bytes(req) : bytes(wrap(['…'], 99_999, req)) + 1)
  if (room <= 0) return none // nothing fits: the request goes alone, raw

  const size = (m: Msg) => bytes(render(m)) + 1
  const picked: Msg[] = []
  for (let i = pool.length - 1; i >= 0; i--) { // newest first, whole, contiguous
    const b = size(pool[i]!)
    if (b > room) break
    picked.unshift(pool[i]!)
    room -= b
  }
  const anchor = pool.find((m) => m.author === 'person') // the original ask anchors the context
  if (anchor && !picked.includes(anchor) && size(anchor) <= room) picked.unshift(anchor)
  const omitted = pool.length - picked.length
  const used = picked.reduce((s, m) => s + size(m), 0)
  const included = picked.map((m) => m.n)
  if (a.session.stateless) {
    const history = picked.map((m): ChatMsg => ({ role: m.author === 'agent' ? 'assistant' : 'user', content: body(m) }))
    return { text: req, history, included, omitted, bytes: used }
  }
  const lines = picked.map(render)
  if (picked[1] && pool.indexOf(picked[1]) !== pool.indexOf(picked[0]!) + 1) lines.splice(1, 0, '…') // anchor gap
  return { text: wrap(lines, omitted, req), included, omitted, bytes: used }
}
