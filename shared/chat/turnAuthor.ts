// Per-turn author resolution: each reply shows the AI (provider/model/agent) that wrote it,
// never the conversation's current agent after an AI switch or in a multi-agent channel.
import type { AgentView, ProviderId, TurnView } from '../views.js'
import type { TurnRow } from './rows.js'

export type TurnAuthor = {
  agent: AgentView | null
  provider: ProviderId | null
  providerName: string
  model: string
  displayName: string
  isBot: boolean
}

export function resolveTurnAuthor(
  row: Pick<TurnRow, 'id' | 'sum' | 'm'>,
  liveTurn: TurnView | null,
  agentsById: ReadonlyMap<string, AgentView>,
  fallbackAgent: AgentView | null,
  providerNames: Partial<Record<ProviderId, string>>,
): TurnAuthor {
  const live = liveTurn?.id === row.id ? liveTurn : null
  const agentId = row.m?.agentId ?? row.sum?.agentId ?? live?.agentId ?? null
  const agent = (agentId ? agentsById.get(agentId) : undefined) ?? fallbackAgent
  const provider: ProviderId | null = row.sum?.provider ?? live?.provider ?? (agent?.provider || null)
  const providerName = provider ? (providerNames[provider] ?? provider) : ''
  const model = row.sum?.model ?? live?.model ?? agent?.model ?? ''
  const isBot = !!agent?.persona
  let displayName = providerName
  if (agent) {
    if (isBot) {
      displayName = agent.name
    } else if (provider && agent.provider && agent.provider !== provider && agent.name === (providerNames[agent.provider] ?? agent.provider)) {
      displayName = providerName
    } else {
      displayName = agent.name
    }
  }
  return { agent, provider, providerName, model, displayName, isBot }
}
