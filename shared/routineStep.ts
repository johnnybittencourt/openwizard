import type { FlowStep, ProviderId } from './views.js'

export type FlowAgentStep = Extract<FlowStep, { kind: 'agent' }>

export type RoutineAgentLike = {
  id: string
  name: string
  provider: ProviderId | ''
  model: string | null
  accountId?: string | null
  archived?: boolean
}

export type ResolvedFlowStep = {
  /** Base agent id (step.agentId if found & active, else routine's agent). */
  agentId: string
  /** Display name of the base agent. */
  agentName: string
  /** Effective provider for this step. */
  provider: ProviderId | ''
  /** Explicit account id, or null for the provider's default login. */
  accountId: string | null
  /** Explicit model id, or null for the provider's default model. */
  model: string | null
  /** True when the step overrides the routine's default agent/provider/account/model. */
  isOverride: boolean
}

/**
 * Resolves the effective agent, provider, account, and model for an Agent step in a routine.
 * Precedence: step override > chosen bot/agent (step.agentId) > routine's main agent.
 * Changing provider without specifying accountId or model clears inherited values from the old provider.
 */
export function resolveFlowStep(
  step: Pick<FlowAgentStep, 'agentId' | 'provider' | 'accountId' | 'model'>,
  routineAgent: RoutineAgentLike,
  agents: readonly RoutineAgentLike[],
): ResolvedFlowStep {
  const pickedAgent = step.agentId ? agents.find((a) => a.id === step.agentId && !a.archived) : undefined
  const base = pickedAgent ?? routineAgent
  const provider = step.provider || base.provider
  const sameProvider = provider === base.provider
  const accountId = step.accountId !== undefined
    ? (step.accountId || null)
    : (sameProvider ? (base.accountId ?? null) : null)
  const model = step.model !== undefined
    ? (step.model?.trim() || null)
    : (sameProvider ? (base.model?.trim() || null) : null)
  const isOverride = Boolean(
    (step.agentId && step.agentId !== routineAgent.id)
    || step.provider
    || step.accountId !== undefined
    || step.model !== undefined,
  )
  return {
    agentId: base.id,
    agentName: base.name,
    provider,
    accountId,
    model,
    isOverride,
  }
}

/**
 * Checks whether a resolved step's provider/account login is enabled.
 * Returns the disabled login key ('default:<provider>' or '<accountId>') if disabled, or null if enabled.
 */
export function disabledLoginOfStep(
  resolved: Pick<ResolvedFlowStep, 'provider' | 'accountId'>,
  providers: readonly { id: ProviderId; enabled?: boolean }[],
  accounts: readonly { id: string; enabled?: boolean }[],
): string | null {
  if (resolved.accountId) {
    const acc = accounts.find((a) => a.id === resolved.accountId)
    if (acc && acc.enabled === false) return acc.id
    return null
  }
  if (!resolved.provider) return null
  const prov = providers.find((p) => p.id === resolved.provider)
  if (prov && prov.enabled === false) return `default:${resolved.provider}`
  return null
}
