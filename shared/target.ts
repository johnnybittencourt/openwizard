// Single rule that decides which AI target (provider, model, accountId) runs for a conversation or delivery.
// Priority: conversation selection > team member override (captured at send time) > agent default.
// Used by both the engine (scheduler, store) and the UI views.
import type { ProviderId } from './views.js'

export type TargetSpec = {
  provider?: ProviderId | null
  model?: string | null
  accountId?: string | null
}

export type ResolvedTarget<P extends ProviderId | '' = ProviderId> = {
  provider: P
  model: string | null
  accountId: string | null
}

export type DeliveryTarget = {
  provider: ProviderId | ''
  model: string | null
  accountId: string | null
  /** 'step' = explicit routine step override (wins over conversation); 'team' = team override captured at send time. */
  source?: 'step' | 'team'
}

/**
 * Resolves the effective AI target (provider, model, accountId) using a single rule:
 * 1. Explicit routine step target (when `step` is set and `step.source !== 'team'`),
 * 2. Conversation selection (provider / model / accountId),
 * 3. Team member override (captured at send time or passed by views),
 * 4. Agent's default (provider / model / accountId).
 *
 * When a higher-priority layer switches the provider, model and accountId from lower-priority
 * layers for a different provider are not carried over.
 */
export function resolveTarget<P extends ProviderId | ''>(input: {
  agent: { provider: P; model?: string | null; accountId?: string | null }
  conversation?: TargetSpec | null
  team?: TargetSpec | null
  step?: DeliveryTarget | null
}): ResolvedTarget<P | ProviderId> {
  const { agent, conversation, team, step } = input
  if (step && step.source !== 'team') {
    return {
      provider: step.provider as P | ProviderId,
      model: step.model ?? null,
      accountId: step.accountId || null,
    }
  }
  const teamOverride = step?.source === 'team' ? step : (team ?? null)
  const teamProvider = teamOverride?.provider || null
  const baseProvider = teamProvider || agent.provider
  const convProvider = conversation?.provider || null
  const provider = (convProvider || baseProvider) as P | ProviderId

  const sameAsBase = !convProvider || convProvider === baseProvider
  const sameAsAgent = provider === agent.provider
  const sameAsTeam = teamOverride !== null && (teamProvider ? teamProvider === provider : sameAsAgent)

  const convModel = conversation?.model ? conversation.model.trim() || null : null
  const teamModel = sameAsTeam && teamOverride?.model ? teamOverride.model.trim() || null : null
  const agentModel = sameAsAgent && agent.model ? agent.model.trim() || null : null
  const model = convModel ?? (sameAsBase ? (teamModel ?? agentModel) : null)

  let accountId: string | null
  if (conversation && conversation.accountId !== undefined && conversation.accountId !== null) {
    accountId = conversation.accountId || null
  } else if (sameAsBase) {
    accountId = (sameAsTeam && teamOverride?.accountId ? teamOverride.accountId : null)
      ?? (sameAsAgent && agent.accountId ? agent.accountId : null)
      ?? null
  } else {
    accountId = null
  }

  return { provider, model, accountId }
}

/** Parses a stored delivery.target JSON string, returning null when absent or invalid. */
export function parseDeliveryTarget(raw: string | null | undefined): DeliveryTarget | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<DeliveryTarget> | null
    if (!parsed || typeof parsed !== 'object' || typeof parsed.provider !== 'string') return null
    return {
      provider: parsed.provider,
      model: typeof parsed.model === 'string' ? parsed.model : null,
      accountId: typeof parsed.accountId === 'string' ? parsed.accountId : null,
      ...(parsed.source === 'step' || parsed.source === 'team' ? { source: parsed.source } : {}),
    }
  } catch {
    return null
  }
}
