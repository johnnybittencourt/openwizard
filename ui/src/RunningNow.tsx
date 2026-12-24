// Live "Rodando agora" header pill + popover: lists active/waiting chats with real step info and Stop controls.
// Purely derived from engine state (zero polling, spinner only while actively working).
import { useMemo, useState } from 'react'
import { friendlyStep } from '../../shared/chat/rows.js'
import type { AgentView, ConversationEntry } from '../../shared/views.js'
import { Pop } from './App.js'
import { BotAvatar, parseChannel, parsePersona } from './BotAvatar.js'
import { useT } from './i18n.js'
import { ChevronDownIcon, GitBranchIcon, ProviderMark, StopIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { chats } from './Sidebar.js'
import { stop, useEngineState } from './store.js'

const ACTIVE_TURN_STATES = new Set(['starting', 'running', 'stopping'])

export function RunningNowPill({ current }: { current: string | null }) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set())

  const { active, workingCount, waitingCount, agentsById } = useMemo(() => {
    const list = chats(s)
      .filter((c) => c.pendingAttention > 0 || (!!c.activeTurn && ACTIVE_TURN_STATES.has(c.activeTurn.state)))
      .sort((a, b) => (b.pendingAttention > 0 ? 1 : 0) - (a.pendingAttention > 0 ? 1 : 0) || (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
    const waiting = list.filter((c) => c.pendingAttention > 0).length
    const working = list.filter((c) => c.pendingAttention === 0 && !!c.activeTurn).length
    const agents = new Map<string, AgentView>((s?.agents ?? []).map((a) => [a.id, a]))
    return { active: list, workingCount: working, waitingCount: waiting, agentsById: agents }
  }, [s])

  if (!active.length) return null

  const haltTurn = (turnId: string) => {
    setStoppingIds((prev) => new Set(prev).add(turnId))
    void stop(turnId).then((r) => {
      if (r === null) {
        setStoppingIds((prev) => {
          const next = new Set(prev)
          next.delete(turnId)
          return next
        })
      }
    })
  }

  const primaryLabel = workingCount > 0
    ? t('running.pill', { n: active.length })
    : t('running.waiting', { n: waitingCount })

  const pillAria = waitingCount > 0 && workingCount > 0
    ? `${t('running.title')}: ${t('running.pill', { n: workingCount })}, ${t('running.waiting', { n: waitingCount })}`
    : `${t('running.title')}: ${primaryLabel}`

  return (
    <Pop
      className={`pill chip-btn run-now-pill${waitingCount > 0 && workingCount === 0 ? ' is-waiting' : ''}`}
      popClassName="run-now-pop-wrap"
      testid="running-now-pill"
      align="right"
      width={348}
      label={pillAria}
      title={pillAria}
      button={
        <>
          {workingCount > 0 ? (
            <span className="run-now-spin" aria-hidden="true" />
          ) : (
            <span className="run-now-dot" aria-hidden="true" />
          )}
          <span className="run-now-count">{active.length}</span>
          <span className="run-now-txt">{t('running.title')}</span>
          {waitingCount > 0 && workingCount > 0 && (
            <span className="run-now-wait-chip" title={t('running.waiting', { n: waitingCount })}>
              {waitingCount}
            </span>
          )}
          <ChevronDownIcon size={11} />
        </>
      }
    >
      {(close) => (
        <div className="run-now-pop" data-testid="running-now-pop" role="region" aria-label={t('running.aria')}>
          <div className="run-now-head">
            <span className="run-now-head-title">{t('running.title')}</span>
            <div className="run-now-head-stats">
              {workingCount > 0 && (
                <span className="run-now-badge" data-tone="working">
                  {t('execTree.workingCount', { n: workingCount })}
                </span>
              )}
              {waitingCount > 0 && (
                <span className="run-now-badge" data-tone="waiting">
                  {t('running.waiting', { n: waitingCount })}
                </span>
              )}
            </div>
          </div>

          <div className="run-now-list">
            {active.map((c: ConversationEntry) => {
              const agent = agentsById.get(c.agentId)
              const persona = parsePersona(agent?.persona)
              const ch = parseChannel(c.channel)
              const title = ch?.name ? `# ${ch.name}` : ch?.task || c.title || t('chat.newTitle')
              const waiting = c.pendingAttention > 0
              const turn = c.activeTurn
              const stopping = !turn || turn.state === 'stopping' || stoppingIds.has(turn.id)
              const model = c.model || agent?.model || ''
              const step = waiting
                ? t('side.waitingYou')
                : ((c.lastStep && friendlyStep(c.lastStep, lang)) || model || c.preview || t('side.working'))

              return (
                <div
                  key={c.id}
                  className="run-now-item"
                  data-testid="running-now-row"
                  data-status={waiting ? 'waiting' : 'working'}
                  data-current={c.id === current || undefined}
                >
                  <a
                    className="run-now-link"
                    href={`#/c/${encodeURIComponent(c.id)}`}
                    aria-current={c.id === current ? 'page' : undefined}
                    onClick={close}
                  >
                    <span className="run-now-av" aria-hidden="true">
                      {persona ? (
                        <BotAvatar
                          shape={persona.avatar.shape}
                          color={persona.avatar.color}
                          size={20}
                          expr={waiting ? 'curioso' : 'focado'}
                          hat={Array.isArray(ch?.members)}
                        />
                      ) : agent ? (
                        <ProviderMark provider={agent.provider} size={15} />
                      ) : null}
                    </span>
                    <span className="run-now-main">
                      <span className="run-now-row-top">
                        <span className="run-now-name" title={title}>{title}</span>
                        {waiting ? (
                          <span className="run-now-wait" data-testid="running-now-waiting">
                            {t('side.waitingYou')}
                          </span>
                        ) : c.worktree ? (
                          <span className="run-now-branch" title={c.worktree.branch}>
                            <GitBranchIcon size={10} />
                            <span>{c.worktree.branch}</span>
                          </span>
                        ) : null}
                      </span>
                      <span className="run-now-sub" title={step}>{step}</span>
                    </span>
                  </a>

                  {turn && (
                    <button
                      type="button"
                      className="run-now-stop"
                      data-testid="running-now-stop"
                      aria-label={t('side.stopTurn', { title })}
                      title={stopping ? t('running.stopping') : t('side.stopTurn', { title })}
                      disabled={stopping}
                      onClick={() => haltTurn(turn.id)}
                    >
                      <StopIcon size={11} />
                      <span>{stopping ? t('running.stopping') : t('running.stop')}</span>
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </Pop>
  )
}
