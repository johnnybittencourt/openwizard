// Generated conversation titles ("Modelo de geração de texto" and "Instruções para títulos" of the Settings): once the
// first reply is in, the model the person chose (or the provider's cheapest helper model) writes a short title that replaces
// the first-message placeholder, unless the person renamed it meanwhile. Only the Claude CLI can answer a one-off prompt.
import { createHash } from 'node:crypto'
import { parseModelSelection } from '../shared/settings.js'
import type { Clock } from './clock.js'
import { tx, type Db } from './db.js'
import { execBin } from './git.js'
import { parseClaudeHelperUsage, recordHelperUsage } from './helperUsage.js'
import type { Bin, Conversation, Message, ProviderId, Settings } from './model.js'
import { convView, many, one, patch, emit, getConv } from './rows.js'
import { CHEAPEST_HELPER_MODEL, HELPER_ARGS, type HelperLogin } from './textgen.js'

const MAX_TITLE = 80
const CACHE_MAX = 128
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

export function titlePrompt(first: string, reply: string, instructions: string): string {
  return [
    'Write a short title for this conversation: at most 6 words, in the language of the first message, no quotes, no final period.',
    ...(instructions.trim() ? [`Extra instructions from the user: ${cut(instructions.trim(), 500)}`] : []),
    'Answer with the title only.',
    '',
    '<first_message>', cut(first.trim(), 600), '</first_message>',
    '<first_reply>', cut(reply.trim(), 600), '</first_reply>',
  ].join('\n')
}

/** The model's answer as a title: first line, quotes and markup dropped; null when nothing usable is left. */
export function cleanTitle(out: string): string | null {
  let text = out
  try {
    const j = JSON.parse(out) as { result?: unknown }
    if (typeof j.result === 'string') text = j.result
  } catch { /* plain text answer */ }
  const line = (text.split('\n').find((l) => l.trim()) ?? '').replace(/^#+\s*/, '').replace(/^(title|título)\s*:\s*/i, '').replace(/[*_`"“”]/g, '').replace(/\s+/g, ' ').trim().replace(/\.$/, '')
  return line ? [...line].slice(0, MAX_TITLE).join('') : null
}

export type TitlerDeps = { db: Db; clock: Clock; settings(): Settings; bin(p: ProviderId): Bin | undefined; cwd: string; closing(): boolean; login?: HelperLogin }

export function createTitler(d: TitlerDeps): { check(): void; idle(): Promise<void> } {
  const going = new Map<string, Promise<void>>()
  const cache = new Map<string, string>()
  const finish = (id: string, title: string | null): void =>
    tx(d.db, () => {
      const c = getConv(d.db, id)
      if (!c || c.title_pending !== 1) return
      patch(d.db, 'conversations', id, { title_pending: 0, ...(title && { title }) })
      emit({ db: d.db, clock: d.clock, now: d.clock.now() }, 'engine', 'conversation.changed', { conversation: convView(getConv(d.db, id)!) })
    })
  async function generate(c: Conversation): Promise<void> {
    const settings = d.settings()
    const agent = one<{ provider: ProviderId; model: string | null }>(d.db, 'SELECT provider, model FROM agents WHERE id = ?', c.agent_id)
    const chosen = parseModelSelection(String(settings.prefs.textGenerationModel ?? ''))
    const provider = chosen?.provider ?? agent?.provider
    const model = chosen?.model || CHEAPEST_HELPER_MODEL.claude!
    const bin = provider === 'claude' ? d.bin('claude') : undefined
    const env = d.login ? d.login({ conversationId: c.id }) : {}
    const first = one<Message>(d.db, `SELECT * FROM messages WHERE conversation_id = ? AND author = 'person' AND deleted_batch IS NULL ORDER BY n LIMIT 1`, c.id)
    const reply = one<Message>(d.db, `SELECT * FROM messages WHERE conversation_id = ? AND author = 'agent' AND kind = 'text' AND status = 'done' AND deleted_batch IS NULL ORDER BY n LIMIT 1`, c.id)
    if (!bin || !env || !first || !reply) return finish(c.id, null)
    const prompt = titlePrompt(first.text, reply.text, String(settings.prefs.threadTitleInstructions ?? ''))
    const key = createHash('sha256').update(`${model}\0${prompt}`).digest('hex')
    const cached = cache.get(key)
    if (cached) {
      recordHelperUsage(d.db, { kind: 'title', provider: 'claude', model, input: 0, output: 0, costUsd: 0, cached: true, at: d.clock.now() })
      return finish(c.id, cached)
    }
    const r = await execBin(bin, [...HELPER_ARGS, '--model', model],
      { cwd: d.cwd, env, timeoutMs: 60_000, input: prompt, maxOut: 65_536, claude: true })
    const title = r.code === 0 ? cleanTitle(r.out) : null
    if (r.code === 0) {
      const usage = parseClaudeHelperUsage(r.out, prompt, title)
      recordHelperUsage(d.db, { kind: 'title', provider: 'claude', model, ...usage, at: d.clock.now() })
      if (title) {
        if (cache.size >= CACHE_MAX) {
          const oldest = cache.keys().next().value
          if (oldest !== undefined) cache.delete(oldest)
        }
        cache.set(key, title)
      }
    }
    finish(c.id, title)
  }
  return {
    check() {
      if (d.closing()) return
      const rows = many<Conversation>(d.db, `SELECT c.* FROM conversations c WHERE c.title_pending = 1 AND c.deleted_at IS NULL AND EXISTS (SELECT 1 FROM messages m
        WHERE m.conversation_id = c.id AND m.author = 'agent' AND m.kind = 'text' AND m.status = 'done' AND m.deleted_batch IS NULL)`)
      for (const c of rows) {
        if (going.has(c.id)) continue
        const p = generate(c).catch(() => finish(c.id, null)).finally(() => void going.delete(c.id))
        going.set(c.id, p)
      }
    },
    idle: async () => void (await Promise.all([...going.values()])),
  }
}
