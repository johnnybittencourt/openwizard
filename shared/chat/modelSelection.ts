// Model picker and "switch AI" decisions for a conversation, kept pure so the composer only renders them.
// Every switch changes the conversation's selection (conversation.model), never the agent.
import type { AccountView, AgentView, ProviderId, ProviderStatus } from '../views.js'

export type RailAi = { id: string; name: string; provider: ProviderId; agent?: AgentView }

/**
 * The picker rail of a conversation: one AI per provider, never bots. The conversation's own agent
 * comes first and stands for its provider (a bot shows as its provider's name).
 */
export function conversationRail(input: {
  convAgent: AgentView
  options: readonly RailAi[]
  isBot: (agent: AgentView | undefined) => boolean
  providerName: (p: ProviderId) => string
  convProvider?: ProviderId | null
}): { ais: RailAi[]; activeId: string } {
  const { convAgent } = input
  const seen = new Set<ProviderId>()
  const ais: RailAi[] = []
  if (convAgent.provider) {
    ais.push({ id: convAgent.id, name: input.isBot(convAgent) ? input.providerName(convAgent.provider) : convAgent.name, provider: convAgent.provider, agent: convAgent })
    seen.add(convAgent.provider)
  }
  for (const o of input.options) {
    if (input.isBot(o.agent) || seen.has(o.provider)) continue
    seen.add(o.provider)
    ais.push(o)
  }
  const p = input.convProvider
  const activeId = convAgent.provider
    ? (p && p !== convAgent.provider ? (ais.find((a) => a.provider === p)?.id ?? convAgent.id) : convAgent.id)
    : ((p ? ais.find((a) => a.provider === p)?.id : undefined) ?? ais[0]?.id ?? '')
  return { ais, activeId }
}

/** conversation.model payload for picking a rail AI: its provider (null = back to the agent's own), default model. */
export function aiSwitchSelection(target: Pick<RailAi, 'provider'>, convAgent: Pick<AgentView, 'provider'>): { model: string; provider: ProviderId | null } {
  return { model: '', provider: target.provider === convAgent.provider ? null : target.provider }
}

/**
 * Why a started conversation cannot move to another provider, or null when it can.
 * Production: allowed when not started, same provider, or the adapter hands history off (Claude, Codex).
 * Here every provider gets the history hand-off, so only places with no single conversation selection block it.
 */
export function aiSwitchBlockReason(input: {
  started: boolean
  currentProvider: ProviderId | ''
  nextProvider: ProviderId | ''
  supportsHandoff?: boolean
  channel?: boolean
  routine?: boolean
}): 'channel' | 'routine' | 'no_handoff' | null {
  if (input.channel) return 'channel'
  if (input.routine) return 'routine'
  if (!input.started || input.currentProvider === input.nextProvider || input.supportsHandoff !== false) return null
  return 'no_handoff'
}

export type LimitSwitch =
  | { kind: 'account'; provider: ProviderId; accountId: string | null; label: string | null /* null = the default login */ }
  | { kind: 'provider'; provider: ProviderId }

const limited = (p: ProviderStatus, now: number, accountId?: string | null) =>
  p.rests.some((r) => r.until > now && (r.reason === 'limit' || r.reason === 'billing')
    && (accountId === undefined || (r.accountId ?? null) === accountId))

/**
 * One-click ways out of a usage limit for the conversation's current target. Like production,
 * another ready account of the same provider comes first, then other ready providers (at most 2).
 */
export function limitSwitches(input: {
  provider: ProviderId
  accountId: string | null
  providers: readonly ProviderStatus[]
  accounts: readonly AccountView[]
  now: number
}): LimitSwitch[] {
  const { provider, accountId, now } = input
  const current = input.providers.find((p) => p.id === provider)
  const out: LimitSwitch[] = []
  if (accountId && current && current.enabled !== false && current.login !== 'no' && !limited(current, now, null))
    out.push({ kind: 'account', provider, accountId: null, label: null })
  for (const a of input.accounts) {
    if (a.provider !== provider || a.id === accountId || a.enabled === false || a.login === 'no') continue
    if (current && limited(current, now, a.id)) continue
    out.push({ kind: 'account', provider, accountId: a.id, label: a.label })
  }
  const others = input.providers.filter((p) => p.id !== provider && p.id !== 'openai' && !p.caps.chatOnly && p.found
    && p.enabled !== false && p.status === 'ok' && !limited(p, now))
  return [...out, ...others.slice(0, 2).map((p): LimitSwitch => ({ kind: 'provider', provider: p.id }))]
}

/** conversation.model payload for a limit switch, given the conversation's current model. */
export function limitSwitchSelection(s: LimitSwitch, current: { provider: ProviderId | null; model: string | null }): { model: string; provider: ProviderId | null; accountId: string | null } {
  return s.kind === 'account'
    ? { model: current.model ?? '', provider: current.provider, accountId: s.accountId }
    : { model: '', provider: s.provider, accountId: null }
}
