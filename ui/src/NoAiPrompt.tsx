import { useState } from 'react'
import type { AgentView, ProviderId } from '../../shared/views.js'
import { readyProvidersOf } from './Bots.js'
import { command } from './engine.js'
import { useT } from './i18n.js'
import { PROVIDER_NAMES } from './status.js'
import { failed, useEngineState, useStore } from './store.js'

export function NoAiPrompt({ convId }: { convId: string }) {
  const t = useT()
  const s = useEngineState()
  const queue = useStore((app) => app.convs[convId]?.queue)
  const [openId, setOpenId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const fallbackAgentId = s?.conversations.find((x) => x.id === convId)?.agentId
  const seen = new Set<string>()
  const bots: AgentView[] = []
  for (const q of queue ?? []) {
    if (q.holdReason !== 'no_ai') continue
    const id = q.agentId ?? fallbackAgentId
    if (!id || seen.has(id)) continue
    seen.add(id)
    const agent = s?.agents.find((a) => a.id === id)
    if (agent) bots.push(agent)
  }
  if (!bots.length) return null

  const ready = readyProvidersOf(s?.providers ?? [])

  return (
    <>
      {bots.map((agent) => (
        <div key={agent.id} className="noai" data-testid="no-ai-prompt" role="status">
          <span>{t('bots.noAiPrompt', { bot: agent.name })}</span>
          {!ready.length ? (
            <a className="btn" data-testid="no-ai-connect" href="#/configuracoes/provedores">{t('bots.noAiConnect')}</a>
          ) : openId === agent.id ? (
            <select
              className="bot-input bot-input-select noai-select"
              data-testid="no-ai-select"
              aria-label={t('bots.aiField')}
              defaultValue=""
              disabled={busyId === agent.id}
              onChange={(e) => {
                const provider = e.target.value as ProviderId | ''
                if (!provider) return
                setBusyId(agent.id)
                void command('agent.update', { agentId: agent.id, provider }).then((r) => { if (!r?.ok) failed(r) }).finally(() => {
                  setBusyId((cur) => (cur === agent.id ? null : cur))
                  setOpenId((cur) => (cur === agent.id ? null : cur))
                })
              }}
            >
              <option value="">{t('bots.aiUnset')}</option>
              {ready.map((p) => (
                <option key={p.id} value={p.id}>
                  {PROVIDER_NAMES[p.id]}
                </option>
              ))}
            </select>
          ) : (
            <button
              type="button"
              className="btn"
              data-testid="no-ai-pick"
              onClick={() => setOpenId(agent.id)}
            >
              {t('bots.noAiPick')}
            </button>
          )}
        </div>
      ))}
    </>
  )
}
