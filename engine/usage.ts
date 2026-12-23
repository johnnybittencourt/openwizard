// One usage row per turn: tokens, cost and the kind of call. NULL = unknown, never 0.
import prices from '../shared/prices.json' with { type: 'json' }
import type { CallKind, Turn, TurnKind, Usage } from './model.js'

type Rates = { in: number; out: number; cacheRead?: number; cacheWrite5m?: number; cacheWrite1h?: number }
type Price = Rates & { longContext?: Rates & { threshold: number }; source: string }
const TABLE: Record<string, Price> = prices.models

export const callKind = (k: TurnKind): CallKind => (k === 'normal' ? 'agent' : k)

/** Estimated USD from shared/prices.json, keyed by the resolved model id (never an alias).
 *  null = no price: unknown model, no token counts, or a used factor without a price. */
export function estimate(model: string | null | undefined, u: Usage): { costUsd: number; ref: string } | null {
  const p = model ? TABLE[model] : undefined
  if (!p || (u.input === undefined && u.output === undefined)) return null
  const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
  const r: Rates = p.longContext && prompt > p.longContext.threshold ? p.longContext : p
  const write = (u.cacheTtlMs ?? 0) >= 3_600_000 ? r.cacheWrite1h : r.cacheWrite5m
  let usd = 0
  for (const [n, rate] of [[u.input, r.in], [u.output, r.out], [u.cacheRead, r.cacheRead], [u.cacheWrite, write]] as const) {
    if (!n) continue
    if (rate === undefined) return null
    usd += (n * rate) / 1e6
  }
  return { costUsd: usd, ref: `prices.json@${prices.checkedAt}:${model}` }
}

/** The app we import from and OpenAI-style APIs count cache tokens inside their input; ours is only what no cache served.
 *  An input smaller than its own cache is not such a total: left as it is. */
export function inputWithoutCache(input: number | null, cacheRead: number | null, cacheWrite: number | null): number | null {
  const cache = (cacheRead ?? 0) + (cacheWrite ?? 0)
  return input === null || input < cache ? input : input - cache
}

const COUNTERS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'costUsd'] as const

/** This turn's usage from a cumulative counter: now minus the session's mark (usage_mark).
 *  A counter that went down means the provider restarted it: take it whole. */
export function diffCumulative(now: Usage, mark: Usage | null): Usage {
  if (!mark || COUNTERS.some((k) => now[k] !== undefined && mark[k] !== undefined && now[k]! < mark[k]!)) return { ...now }
  const out: Usage = { ...now }
  for (const k of COUNTERS) if (now[k] !== undefined) out[k] = now[k]! - (mark[k] ?? 0)
  return out
}

export type UsageRow = { turn_id: string; agent_id: string; conversation_id: string; session_id: string; provider: string
  model: string | null; call_kind: CallKind; input: number | null; output: number | null; cache_read: number | null
  cache_write: number | null; reasoning: number | null; context_tokens: number | null; cost_usd: number | null
  cost_basis: string | null; price_ref: string | null; at: number }

/** The usage table row for a turn. `resolved` = the model id the provider reported (prices are keyed by it). */
export function usageRow(t: Pick<Turn, 'id' | 'agent_id' | 'conversation_id' | 'session_id' | 'provider' | 'model' | 'kind'>,
  u: Usage, at: number, resolved?: string): UsageRow {
  const model = resolved ?? t.model
  const est = u.costUsd === undefined ? estimate(model, u) : null
  return {
    turn_id: t.id, agent_id: t.agent_id, conversation_id: t.conversation_id, session_id: t.session_id, provider: t.provider,
    model, call_kind: callKind(t.kind), input: u.input ?? null, output: u.output ?? null, cache_read: u.cacheRead ?? null,
    cache_write: u.cacheWrite ?? null, reasoning: u.reasoning ?? null, context_tokens: u.contextTokens ?? null,
    cost_usd: u.costUsd ?? est?.costUsd ?? null,
    cost_basis: u.costUsd !== undefined ? (u.costBasis ?? 'reported') : est ? 'estimated' : null,
    price_ref: est?.ref ?? null, at,
  }
}
