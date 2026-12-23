// One-off text a model writes for the app ("Modelo de geração de texto" of the Settings): branch names, commit messages,
// pull request text and prompt suggestions. Defaults to the cheapest model of the provider, sends short context, caches
// identical prompts, and records helper tokens separately from conversation usage.
import { createHash } from 'node:crypto'
import { parseModelSelection } from '../shared/settings.js'
import type { HelperUsageKind } from '../shared/views.js'
import type { Clock } from './clock.js'
import type { Db } from './db.js'
import { execBin } from './git.js'
import { parseClaudeHelperUsage, recordHelperUsage } from './helperUsage.js'
import type { Bin, ProviderId, Settings } from './model.js'
import { slug } from './rows.js'

/** Cheapest model per provider, used by default for internal helper calls when the user has not chosen a specific one. */
export const CHEAPEST_HELPER_MODEL: Partial<Record<ProviderId, string>> = {
  claude: 'haiku',
  codex: 'gpt-5-mini',
  gemini: 'gemini-2.5-flash',
}

export const cheapestHelperModel = (provider: ProviderId): string | null => CHEAPEST_HELPER_MODEL[provider] ?? null

export type WriterOpts = {
  cwd?: string
  model?: string /* provider:model of a setting; empty = the text generation model, else cheapest helper model */
  conversationId?: string /* whose Claude account writes it; else the newest Claude chat of cwd */
  kind?: HelperUsageKind
  noCache?: boolean
}
export type Writer = (prompt: string, o?: WriterOpts) => Promise<string | null>

/** Every one-off run: the person's own settings only. The folder may be someone else's code, whose settings can run commands. */
export const HELPER_ARGS: readonly string[] = ['-p', '--output-format', 'json', '--setting-sources', 'user', '--strict-mcp-config']
/** The environment of the Claude login a helper may use; null = none (see helperLogin). */
export type HelperLogin = (o: { conversationId?: string; cwd?: string; unasked?: boolean }) => Record<string, string> | null

/** The model's answer as plain text: the JSON `result` of --output-format json, else the raw output. */
export function plainAnswer(out: string): string | null {
  let text = out
  try {
    const j = JSON.parse(out) as { result?: unknown }
    if (typeof j.result === 'string') text = j.result
  } catch { /* plain text answer */ }
  return text.trim() || null
}

const CACHE_MAX = 128
const CACHE_TTL_MS = 30 * 60_000

export function createWriter(d: { bin(p: ProviderId): Bin | undefined; settings(): Settings; cwd: string; db?: Db; clock?: Clock; login?: HelperLogin }): Writer {
  const cache = new Map<string, { text: string; at: number }>()
  return async (prompt, o = {}) => {
    const prefs = d.settings().prefs
    const chosen = parseModelSelection(o.model || String(prefs.textGenerationModel ?? ''))
    if (chosen && chosen.provider !== 'claude') return null
    const bin = d.bin('claude')
    const env = d.login ? d.login({ conversationId: o.conversationId, cwd: o.cwd, unasked: !chosen }) : {}
    if (!bin || !env) return null
    const model = chosen?.model || CHEAPEST_HELPER_MODEL.claude!
    const kind: HelperUsageKind = o.kind ?? 'other'
    const now = (d.clock ?? Date).now()
    const key = createHash('sha256').update(`${kind}\0${model}\0${prompt}`).digest('hex')
    if (!o.noCache) {
      const hit = cache.get(key)
      if (hit && now - hit.at < CACHE_TTL_MS) {
        if (d.db) {
          recordHelperUsage(d.db, { kind, provider: 'claude', model, input: 0, output: 0, costUsd: 0, cached: true, at: now })
        }
        return hit.text
      }
      if (hit) cache.delete(key)
    }
    const r = await execBin(bin, [...HELPER_ARGS, '--model', model],
      { cwd: o.cwd ?? d.cwd, env, timeoutMs: 60_000, input: prompt, maxOut: 262_144 })
    if (r.code !== 0) return null
    const ans = plainAnswer(r.out)
    if (d.db) {
      const usage = parseClaudeHelperUsage(r.out, prompt, ans)
      recordHelperUsage(d.db, { kind, provider: 'claude', model, ...usage, at: (d.clock ?? Date).now() })
    }
    if (ans && !o.noCache) {
      if (cache.size >= CACHE_MAX) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(key, { text: ans, at: now })
    }
    return ans
  }
}

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

// --- branch names ("Nomes de ramo": static = prefix + short name, semantic = a model names it, custom = the person's instructions) ---

export function branchPrompt(text: string, instructions: string): string {
  return [
    'Name a git branch for the work described below: 2 to 5 lowercase words joined by hyphens, ASCII letters, digits and hyphens only, no prefix.',
    ...(instructions.trim() ? [`Naming instructions from the user: ${cut(instructions.trim(), 500)}`] : []),
    'Answer with the branch name only.',
    '',
    '<task>', cut(text.trim(), 800), '</task>',
  ].join('\n')
}

/** The model's answer as the short part of a branch name; null when nothing usable is left. */
export function cleanBranch(answer: string | null): string | null {
  const line = (answer ?? '').split('\n').find((l) => l.trim()) ?? ''
  return slug(line.replace(/^(branch|ramo)\s*:\s*/i, '').replace(/[`"']/g, '')) || null
}

// --- commit messages and pull request text ("Estilo de escrita do controle de versão") ---

export type WriteKind = 'commit' | 'pr'
export function writingPrompt(kind: WriteKind, o: { mode: string; instructions: string; changes: string; log: string; template: string | null }): string {
  const style = o.mode === 'conventional_commits'
    ? 'Write it in the Conventional Commits style (type(scope): subject).'
    : o.mode === 'custom' && o.instructions.trim()
      ? `Follow these instructions from the user: ${cut(o.instructions.trim(), 1_000)}`
      : "Match the style of the repository's recent commit subjects shown below."
  return [
    kind === 'commit'
      ? 'Write a git commit message for the changes below: a subject line of at most 72 characters, then a blank line and a short body only if it adds something.'
      : 'Write a pull request for the changes below: the first line is the title (at most 72 characters), then a blank line, then the description in Markdown.',
    style,
    ...(kind === 'pr' && o.template ? ['Fill in the repository pull request template below, keeping its headings.', '<template>', cut(o.template, 2_000), '</template>'] : []),
    'Answer with the text only, no code fence, no commentary.',
    '',
    '<recent_commits>', cut(o.log.trim(), 1_000), '</recent_commits>',
    '<changes>', cut(o.changes.trim(), 6_000), '</changes>',
  ].join('\n')
}

/** Title and body of the written pull request text (first line, then the rest). */
export function splitTitle(text: string): { title: string; body: string } {
  const [first = '', ...rest] = text.replace(/^```\w*\n?|\n?```$/g, '').trim().split('\n')
  return { title: first.replace(/^#+\s*/, '').trim().slice(0, 256), body: rest.join('\n').trim() }
}
