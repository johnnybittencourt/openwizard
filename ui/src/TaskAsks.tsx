// Requests and questions of the tasks this chat handed out (theirs too), answered here with the same card their own chat shows.
import { useMemo, useRef } from 'react'
import { parseChannelMeta, tasksAsking } from '../../shared/executionTree.js'
import type { AttentionView, ConversationEntry } from '../../shared/views.js'
import { Approval } from './Approval.js'
import { useT } from './i18n.js'
import { Questions, useAsk, useWaitsOwner } from './Questions.js'
import { useStore } from './store.js'

export function TaskAsks({ convId }: { convId: string }) {
  const list = useStore((s) => s.state?.conversations)
  const asks = useMemo(() => tasksAsking(list ?? [], convId).filter(({ a }) => !/^exitplanmode$/i.test(a.detail?.tool ?? '')), [list, convId])
  if (!asks.length) return null
  return <div className="task-asks" data-testid="task-asks" onKeyDown={(e) => e.key === 'Escape' && e.stopPropagation() /* in the composer it stops this chat's turn */}>{asks.map(({ task, a }) => <TaskAsk key={a.id} task={task} a={a} />)}</div>
}

function TaskAsk({ task, a }: { task: ConversationEntry; a: AttentionView }) {
  const t = useT()
  // A bot called into the task's chat may be the one that asks.
  const agentId = [task.activeTurn, ...(task.activeTurns ?? []).map((x) => x.turn)].find((x) => x?.id === a.turnId)?.agentId ?? task.agentId
  const agent = useStore((s) => s.state?.agents.find((x) => x.id === agentId))
  const name = parseChannelMeta(task.channel)?.task || task.title || agent?.name || t('subag.label')
  const from = t('ask.fromTask', { task: name })
  if (!agent) return null
  return (
    <section className="task-ask" data-testid="task-ask" data-conv-id={task.id} aria-label={from}>
      <p className="task-ask-from"><span title={name}>{from}</span><a className="link-btn" data-testid="task-ask-open" href={`#/c/${encodeURIComponent(task.id)}`}>{t('ask.openTask')}</a></p>
      {a.kind === 'question' && a.questions?.length ? <TaskQuestion a={a} agentId={agentId} />
        : <Approval attention={a} agent={agent} cwd={task.cwd} convId={task.id} inTask />}
    </section>
  )
}

/** The composer below belongs to this chat, so the free answer has a field of its own.
 *  ponytail: no files here; an answer with a file is given in the task's chat. */
function TaskQuestion({ a, agentId }: { a: AttentionView; agentId: string }) {
  const t = useT()
  const field = useRef<HTMLTextAreaElement>(null)
  const ask = useAsk(a, () => field.current?.focus())
  if (useWaitsOwner(agentId, 'question', a.level)) return <><p className="task-ask-text">{a.questions![0]!.text}</p><p className="tl-ask" data-wait><span className="tl-askdot" aria-hidden="true" />{t('tl.askOwner')}</p></>
  return (
    <div className="task-ask-q">
      <Questions ask={ask} inTask />
      {ask.open && ask.q && <textarea ref={field} className="ap-note" rows={1} value={ask.text} data-testid="task-ask-field" placeholder={t('ask.free')} aria-label={t('ask.free')}
        onChange={(e) => ask.setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!ask.isLast || ask.canSend) ask.next() } }} />}
    </div>
  )
}
