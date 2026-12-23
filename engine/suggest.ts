// "Sugestões de prompt" (Labs): after a turn, a model predicts the next message the person would send; the empty composer shows it
// and Tab takes it. One extra request per turn, only while the setting is on.
import { pick } from '../shared/settings.js'
import type { Route } from './api.js'
import { say } from './git.js'
import { KV, type Message, type Settings } from './model.js'
import { kvGet, many } from './rows.js'

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

export function suggestionPrompt(history: readonly { author: string; text: string }[]): string {
  return [
    'Predict the next message the user will send in this conversation with a coding agent: one short message, in the same language as the user, written as the user would.',
    'If nothing is obvious, answer with NONE. Answer with the message only.',
    '',
    ...history.flatMap((m) => [`<${m.author}>`, cut(m.text.trim(), 600), `</${m.author}>`]),
  ].join('\n')
}

/** The model's answer as a message to offer; null for NONE, an empty answer or anything that reads like a refusal to guess. */
export function cleanSuggestion(answer: string | null): string | null {
  const text = (answer ?? '').trim().replace(/^["“]|["”]$/g, '').trim()
  return !text || /^none\.?$/i.test(text) || text.length > 300 || text.includes('\n') ? null : text
}

export const suggestRoutes: Route[] = [{
  method: 'POST', path: /^\/api\/conversations\/([^/]+)\/suggest$/,
  async run(c, _req, _url, m) {
    const prefs = kvGet<Partial<Settings>>(c.db, KV.settings)?.prefs
    if (pick(prefs, 'promptSuggestionsEnabled') !== true) return say(409, { error: 'off' })
    if (!c.write) return say(409, { error: 'no_writer' })
    const rows = many<Message>(c.db, `SELECT * FROM messages WHERE conversation_id = ? AND kind = 'text' AND status IN ('done','interrupted') AND text <> ''
      AND deleted_batch IS NULL ORDER BY n DESC LIMIT 4`, m[1]!).reverse()
    if (!rows.length || rows.at(-1)!.author !== 'agent') return say(409, { error: 'no_suggestion' })
    const text = cleanSuggestion(await c.write(suggestionPrompt(rows.map((r) => ({ author: r.author === 'agent' ? 'agent' : 'user', text: r.text }))), { kind: 'suggest', conversationId: m[1]! }))
    return text ? say(200, { text }) : say(409, { error: 'no_suggestion' })
  },
}]
