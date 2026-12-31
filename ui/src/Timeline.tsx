// The conversation's message list: rows from shared/chat/rows.ts, follow-bottom, older pages, send states, message actions
// (Editar a partir daqui, Bifurcar daqui), plan cards, the worktree card and the rewind/fork lines.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { lineLabel } from '../../shared/chat/diff.js'
import { drafts, fromSent, refill } from '../../shared/chat/drafts.js'
import { follow } from '../../shared/chat/follow.js'
import { parseMentions } from '../../shared/chat/mentions.js'
import { parse, plainText } from '../../shared/chat/markdown.js'
import { applyToolVisibility, unfoldsFor, type ToolVisibility } from '../../shared/chat/visibility.js'
import { useSetting } from './settingsStore.js'
import { guestMessage } from '../../shared/guestMessage.js'
import { askKind, brainWriteAllowed } from '../../shared/share.js'
import { clockStyle, dur, friendlyStep, fromChatMessage, hhmm, noticeVars, rows, type Row, type TurnRow } from '../../shared/chat/rows.js'
import { resolveTurnAuthor } from '../../shared/chat/turnAuthor.js'
import { canRetry, keep as keepEqual, RETRY_MS, type Conv, type Pending } from '../../shared/chat/reduce.js'
import type { Key } from '../../shared/i18n/index.js'
import { ptBR } from '../../shared/i18n/pt-BR.js'
import { countsAsUnread, isImageFile, type AgentView, type AttachmentView, type ConversationEntry, type MessageView, type QueueItemView, type ToolKind, type ToolVerb } from '../../shared/views.js'
import { channelNode, channelPeerNodeId, isTeamLeader, memberOf, resolveTeam } from '../../shared/team.js'
import { Pop, scrollTo } from './App.js'
import { BotAvatar, parseChannel, parsePersona, type BotExpr, type BotPersona } from './BotAvatar.js'
import { botTemplate } from './botTemplates.js'
import { stripSkillsBlock } from '../../shared/botExport.js'
import { loadAttachmentImage, useAttachmentPreviewState } from './Composer.js'
import { EmptyState } from './EmptyState.js'
import { FileChip } from './FileChip.js'
import { ImageDialog } from './ImageDialog.js'
import { useT } from './i18n.js'
import { formatTokens } from '../../shared/executionTree.js'
import { once } from '../../shared/once.js'
import { api, command } from './engine.js'
import { AlertIcon, ArrowDownIcon, BotIcon, BrainIcon, ChatIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CommentIcon, CopyIcon, EyeIcon, GitForkIcon, PencilIcon, RotateCcwIcon, SpeakerIcon, SpeakerOffIcon, SteerIcon, TerminalIcon, TrashIcon, XIcon, ProviderMark } from './icons.js'
import { Markdown, MdFiles, MdTargetCtx } from './Markdown.js'
import { openChatTarget, openChatTargetMenu } from './openChatTarget.js'
import { usePrefs } from './prefs.js'
import { errorKey, name, useTime } from './status.js'
import { PlanCard } from './PlanCard.js'
import { forkFrom, RewindDialog } from './RewindDialog.js'
import { effectiveSettled, turnsAtWork } from '../../shared/threadState.js'
import { ago } from './Sidebar.js'
import { appNow, compact, copyText, deleteMessage, dismiss, downloadAttachment, edit, failed, loadOlder, markRead, openChanges, openTurn,
  PROVIDER_NAMES, resend, retry, send, settleConversation, stop, toast, undoRewind, useConv, useConvMeta, useEngineState, useStore } from './store.js'
import { openNotesTab } from './panelStore.js'
import { ChangeFolderLink, EndLine, FoldRow, LoopNotice, reveal, toggleFold, ToolItems, TurnSummaryCard, TurnTimeSplit, useFolds, useNow, useSlowRetry, WorkingPill } from './ToolRows.js'
import { readAloud, stopReading, useReading } from './voice.js'
import { WorktreeCard } from './WorktreeCard.js'

/** Why going back or forking must wait (null: it can go): the agent at work, a queue, a rewind under way. */
type Wait = { rewind: Key | null; fork: Key | null }
type ChannelAgentInfo = { name: string; shape: number; color: number; expr: BotExpr; isLeader: boolean }
type Ctx = { convId: string; ownFolderOf: string | null /* the project whose folder the chat works in */; agent: AgentView | null; agentsById: ReadonlyMap<string, AgentView>; cwd: string; provider: string; queue: QueueItemView[]; turnIds: string[]
  wait: Wait; onRewind(m: MessageView): void; onImage(img: { src: string; file: AttachmentView }): void; isLeader: boolean; isAgentLeader(a: AgentView | null): boolean; channelAgents: readonly ChannelAgentInfo[]
  multiAuthor: boolean; viewerDeviceId: string | null; people: People | null; renderAuthor?: (m: MessageView) => ReactNode; timeFormat: unknown /* the rows write times */ }
const OPEN_QUEUE = new Set(['queued', 'starting', 'running'])
function waitOf(c: Conv | undefined): Wait {
  const working = !!c?.turn
  const queued = !!c?.queue.some((q) => OPEN_QUEUE.has(q.state))
  const rewinding = !!c?.rewind && ['checking', 'restoring', 'undoing'].includes(c.rewind.state)
  return { fork: working ? 'git.why.busy_agent' : null,
    rewind: working ? 'git.why.busy_agent' : queued ? 'rew.why.queue_not_empty' : rewinding ? 'rew.why.rewinding' : null }
}
const resendQ = async (q: QueueItemView) => {
  const r = await resend(q.deliveryId)
  if (!r?.ok) failed(r)
  return !!r?.ok
}

/** One instance per conversation (scroll, pill and older-page state start fresh). */
export const Timeline = ({ convId }: { convId: string }) => <List key={convId} convId={convId} />

const STEP = 8 // rows drawn at once when a chat opens
function List({ convId }: { convId: string }) {
  const t = useT()
  const { lang } = usePrefs()
  const state = useEngineState()
  const conv = useConv(convId)
  const folds = useFolds(convId)
  const [dayTick, setDayTick] = useState(0)
  useEffect(() => {
    let day = new Date().toDateString()
    const check = () => {
      if (document.visibilityState !== 'visible') return
      const cur = new Date().toDateString()
      if (cur !== day) {
        day = cur
        setDayTick((n) => n + 1)
      }
    }
    addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [])
  const entry = state?.conversations.find((c) => c.id === convId)
  const agent = state?.agents.find((a) => a.id === entry?.agentId) ?? null
  // A first send whose conversation could not be created has nothing to load: its failed bubble still shows, with its actions.
  const shown = !!conv?.loaded || (!!conv?.error && !!conv.pending.length)
  const toolMode = useSetting('toolCallVisibility') as ToolVisibility
  const timeFormat = useSetting('timestampFormat')
  const drawn = useRef<Row<Pending>[]>([])
  const list = useMemo(() => {
    if (!shown) return []
    // Hiding steps needs them unfolded, so every turn of the chat counts as open.
    const open = unfoldsFor(toolMode) ? new Set([...folds, ...Object.keys(conv.turns)]) : folds
    // A new list on every change (the scroll follows it), with the rows that did not change kept as they were (RowView is memoized).
    const next = applyToolVisibility(rows(conv, { lang, openFolds: open, now: Date.now() }), toolMode)
    return (drawn.current = next.map((r, i) => keepEqual(drawn.current[i], r)))
  }, [conv, lang, folds, dayTick, toolMode, timeFormat])
  const [rewinding, setRewinding] = useState<MessageView | null>(null)
  const [viewing, setViewing] = useState<{ src: string; file: AttachmentView } | null>(null)
  const channel = useMemo(() => parseChannel(entry?.channel), [entry?.channel])
  const projectTeam = useMemo(() => {
    const proj = entry?.projectId ? state?.projects.find((p) => p.id === entry.projectId) : null
    return resolveTeam(proj?.team ?? null, state?.personalTeam ?? null).team
  }, [entry?.projectId, state?.projects, state?.personalTeam])
  const leads = useCallback((agentId: string) => isTeamLeader(projectTeam, agentId, channelPeerNodeId({ agentId, channel: entry?.channel }, projectTeam) ?? ''),
    [projectTeam, entry?.channel])
  const isLeader = Array.isArray(channel?.members) || (!!agent && leads(agent.id))
  // Like production: each subagent this chat started shows as a card at the moment it started; it opens as a normal chat.
  const conversations = state?.conversations
  const workers = useMemo(() => (conversations ?? [])
    .filter((c) => c.id !== convId && !c.archived && parseChannel(c.channel)?.worker_of === convId)
    .sort((a, b) => (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER)), [conversations, convId])
  const parentId = channel?.worker_of && channel.worker_of !== convId && conversations?.some((c) => c.id === channel.worker_of) ? channel.worker_of : null
  const channelAgents = useMemo((): ChannelAgentInfo[] => {
    if (!state || !entry || !channel) return []
    const leaderConv = Array.isArray(channel.members)
      ? entry
      : typeof channel.of === 'string'
        ? state.conversations.find((c) => c.id === channel.of)
        : undefined
    const leaderCh = leaderConv ? parseChannel(leaderConv.channel) : null
    if (!leaderConv || !Array.isArray(leaderCh?.members)) return []
    const agentsById = new Map(state.agents.map((a) => [a.id, a]))
    const convsById = new Map(state.conversations.map((c) => [c.id, c]))
    const out: ChannelAgentInfo[] = []
    const seen = new Set<string>()
    const push = (agentId: string, leader: boolean) => {
      if (seen.has(agentId)) return
      const a = agentsById.get(agentId)
      if (!a) return
      seen.add(agentId)
      const p = parsePersona(a.persona)
      out.push({
        name: a.name,
        shape: p?.avatar.shape ?? 1,
        color: p?.avatar.color ?? a.color,
        expr: p?.expr ?? 'feliz',
        isLeader: leader || isTeamLeader(projectTeam, agentId),
      })
    }
    push(leaderConv.agentId, true)
    for (const mid of leaderCh.members) {
      const mc = convsById.get(mid)
      if (mc) push(mc.agentId, false)
    }
    return out
  }, [state, entry, channel, projectTeam])
  const viewerDeviceId = state?.caller?.deviceId ?? null
  const multiAuthor = useMemo(() => {
    if (!conv) return false
    const authors = new Set<string>()
    for (const m of conv.messages) {
      if (m.author !== 'person' || fromChatMessage(m.text)) continue
      authors.add(m.authorDevice?.id ?? '__owner__')
      if (authors.size > 1) return true
    }
    if (conv.pending.length) {
      authors.add(viewerDeviceId ?? '__owner__')
      if (authors.size > 1) return true
    }
    return false
  }, [conv?.messages, conv?.pending.length, viewerDeviceId])
  const agents = useStore((app) => app.state?.agents)
  const agentsById = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a])), [agents])
  const isAgentLeader = useCallback((a: AgentView | null) =>
    !!a && ((Array.isArray(channel?.members) && a.id === entry?.agentId) || leads(a.id)), [channel, entry?.agentId, leads])
  // A project with guests says who wrote each message; so does a chat a guest wrote in, after they left.
  const guest = state?.caller?.guest
  const myName = String(useSetting('displayName') ?? '').trim()
  const withPeople = !!guest || !!state?.sharing?.people.some((p) => p.targetId === entry?.projectId) || !!conv?.messages.some((m) => m.author === 'person' && guestMessage(m.text))
  const owner = guest ? guest.owner ?? '' : myName
  const people = useMemo(() => (withPeople ? { owner, me: guest?.name ?? null } : null), [withPeople, owner, guest?.name])
  const renderAuthor = useMemo(() => people ? (m: MessageView) => <SharedAuthor m={m} people={people} />
    : multiAuthor ? (m: MessageView) => <PersonAuthor m={m} viewerDeviceId={viewerDeviceId} /> : undefined, [people, multiAuthor, viewerDeviceId])
  const ctx = useRef<Ctx | null>(null)
  const x = ctx.current = keepEqual<Ctx>(ctx.current, { convId, ownFolderOf: (!guest && state?.projects.find((p) => p.id === entry?.projectId && p.folder === entry.cwd)?.id) || null, agent, agentsById, cwd: entry?.cwd ?? '', provider: agent?.provider ? PROVIDER_NAMES[agent.provider] : '', queue: conv?.queue ?? [],
    turnIds: list.flatMap((r) => (r.k === 'turn' ? [r.id] : [])), wait: waitOf(conv), onRewind: setRewinding, onImage: setViewing, isLeader, isAgentLeader, channelAgents,
    multiAuthor, viewerDeviceId, people, renderAuthor, timeFormat })
  const cwd = x.cwd
  const openLink = useMemo(() => (p: string) => { openChatTarget({ convId, cwd, target: p }) }, [convId, cwd])
  const mdTargetCtx = useMemo(() => ({ convId, cwd }), [convId, cwd])

  const sc = useRef<HTMLDivElement>(null)
  const col = useRef<HTMLDivElement>(null)
  const bottom = useRef(true)
  const lastTop = useRef(0)
  const lastBox = useRef(0) // the height it was seen at: a taller one also moves the scroll up, with nobody scrolling
  const sends = useRef(0)
  const heldOpen = useRef<string | null>(null) // the running turn kept open because the person reads higher up
  // The newest rows paint first; the ones above join a few per frame. How many are still out: counted from the top, so a row
  // that arrives meanwhile pushes none away. 0 once all are in.
  const [above, setAbove] = useState<number | null>(null)
  const skip = Math.min(above ?? Infinity, Math.max(0, list.length - STEP))
  const partial = skip > 0
  const top = useRef<{ el: HTMLElement; y: number } | null>(null) // the first drawn message: what joins above it moves the scroll as much
  const rowsAbove = (el: HTMLElement) => { // without the "loading older" line, which comes and goes
    const line = col.current!.querySelector<HTMLElement>(':scope > .tl-older')
    return el.offsetTop - (line ? line.offsetHeight + 2 * parseFloat(getComputedStyle(line).marginTop) : 0)
  }
  const [atBottom, setAtBottom] = useState(true)
  const [awayFrom, setAwayFrom] = useState<number | null>(null)
  const [older, setOlder] = useState<'idle' | 'loading' | 'failed'>('idle')
  const msgs = conv?.messages ?? []
  const maxN = msgs.at(-1)?.n ?? 0

  useEffect(() => { // first open of a fold loads its steps
    for (const r of list) if (r.k === 'turn' && r.loading) void Promise.resolve(openTurn(r.id)).catch(() => {})
  }, [list])

  const scrollBy = (by: number) => {
    const el = sc.current
    if (el && by) (el.scrollTop += by), (lastTop.current = el.scrollTop), (lastBox.current = el.clientHeight)
  }
  // Follows from the call on: text written before the scroll event lands would leave it short of the end, read as not following.
  const end = () => (bottom.current = true, scrollBy(sc.current?.scrollHeight ?? 0))
  const fromEnd = () => { const el = sc.current!; return el.scrollHeight - el.scrollTop - el.clientHeight }
  /** Text can land before the scroll event of a person who went up: they stay where they went. */
  const following = () => {
    const el = sc.current!
    if (el.clientHeight === lastBox.current) bottom.current &&= follow({ was: true, top: el.scrollTop, lastTop: lastTop.current, dist: fromEnd(), live: true })
    return bottom.current
  }
  const near = (b: boolean) => (setAtBottom(b), setAwayFrom(b ? null : (a) => a ?? maxN))
  useLayoutEffect(() => {
    const el = sc.current
    if (!el) return
    const sent = conv?.pending.length ?? 0
    if (sent > sends.current && atBottom) bottom.current = true // the person's own message, sent from near the end, is followed
    sends.current = sent
    if (following()) end()
    else {
      if (top.current?.el.isConnected) scrollBy(rowsAbove(top.current.el) - top.current.y)
      if (fromEnd() > 80) near(false) // what is being written below went out of sight
    }
    const first = col.current?.querySelector<HTMLElement>(':scope > .tl-row')
    top.current = first ? { el: first, y: rowsAbove(first) } : null
    if (list.length && above !== 0) setAbove(el.scrollHeight < el.clientHeight * 1.5 ? Math.max(0, skip - STEP) : skip) // the first paint fills the screen
  }, [list, above])
  useEffect(() => { // not a transition, nor tied to the list: a fast reply would hold the older rows back until it ended
    if (!above) return
    let id: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => { id = setTimeout(() => setAbove(Math.max(0, above - STEP))) }) // after this frame's paint
    return () => (cancelAnimationFrame(raf), clearTimeout(id))
  }, [above])
  useEffect(() => {
    if (!col.current) return
    const ro = new ResizeObserver(() => following() && end())
    ro.observe(col.current)
    return () => ro.disconnect()
  }, [])

  const more = () => {
    if (older === 'loading') return
    setOlder('loading')
    void Promise.resolve(loadOlder(convId)).then((r) => setOlder(r === false ? 'failed' : 'idle'), () => setOlder('failed'))
  }
  const onScroll = () => {
    const el = sc.current!
    const dist = fromEnd()
    const turn = conv?.turn?.id
    bottom.current = follow({ was: bottom.current, top: el.scrollTop, lastTop: lastTop.current, dist, live: !!turn })
    lastTop.current = el.scrollTop
    lastBox.current = el.clientHeight
    // Reading higher up when the turn ends must not fold the text away; back at the end, it folds as always.
    if (turn && !bottom.current && !folds.has(turn)) (heldOpen.current = turn), reveal(convId, [turn])
    else if (turn && bottom.current && heldOpen.current === turn) (heldOpen.current = null), toggleFold(convId, turn)
    near(dist <= 80)
    if (el.scrollTop < 200 && !partial && conv?.hasMore && older === 'idle') more()
  }

  useEffect(() => void (atBottom && maxN && markRead(convId, maxN)), [atBottom, maxN, convId]) // store waits 500 ms + focus

  const fresh = awayFrom == null ? 0 : msgs.filter((m) => countsAsUnread(m) && m.n > awayFrom).length
  const toNew = () => {
    const line = col.current?.querySelector('[data-testid="unread-line"]')
    if (line && fresh) scrollTo(line)
    else end()
  }
  const live = msgs.some((m) => m.status === 'streaming')
  const [ready, setReady] = useState(false) // "Resposta pronta." for a few seconds after a reply ends
  const was = useRef(live)
  useEffect(() => {
    const ended = was.current && !live
    was.current = live
    if (!ended) return
    setReady(true)
    const id = setTimeout(() => setReady(false), 4000)
    return () => clearTimeout(id)
  }, [live])
  // "Anúncios do leitor de tela": 'messages' reads each finished agent reply, 'everything' also each new step. Whatever was
  // already there when the conversation opened is a silent baseline.
  const level = useSetting('screenReaderAnnouncements')
  const heard = useRef<{ conv: string; seen: Set<string> } | null>(null)
  const [spoken, setSpoken] = useState('')
  const toolsOf = conv?.tools
  useEffect(() => {
    if (!conv?.loaded) return
    const first = heard.current?.conv !== convId
    if (first) heard.current = { conv: convId, seen: new Set() }
    const seen = heard.current!.seen
    const out: string[] = []
    const mark = (id: string, on: boolean, say: () => string) => { if (!seen.has(id)) (seen.add(id), !first && on && out.push(say())) }
    for (const m of msgs) if (m.author === 'agent' && m.kind === 'text' && m.status !== 'streaming') mark(m.id, level !== 'status', () => t('tl.said', { agent: agent?.name ?? '', text: plainText(parse(m.text.slice(0, 2000))) }))
    for (const tl of Object.values(toolsOf ?? {}).flat()) mark(`tool:${tl.id}`, level === 'everything', () => t('tl.step', { name: tl.target || tl.name }))
    if (out.length) setSpoken(out.join(' '))
  }, [msgs, toolsOf, level, convId])
  const usable = state?.providers.some((p) => p.status === 'ok' || p.status === 'unverified')
  const persona = parsePersona(agent?.persona)

  const card = (w: ConversationEntry) => <SubagentCard key={`w:${w.id}`} w={w} />
  let body
  if (!shown) body = <div className="tl-skels" role="status" aria-label={t('tl.loading')}>{[40, 70, 55].map((w) => <div key={w} className="tl-skel" style={{ width: `${w}%` }} />)}</div>
  else if (!list.length) body = usable === false && !state?.caller?.guest // whose AIs those are, a guest cannot fix
    ? (
      <div className="tl-empty-wrap">
        <EmptyState
          icon={<AlertIcon size={18} />}
          title={t('tl.noProvider')}
          action={<a className="btn" href="#/configuracoes/provedores">{t('band.seeProviders')}</a>}
        />
      </div>
      )
    : agent && persona ? <BotIntro convId={convId} agent={agent} persona={persona} />
    : (
      <div className="tl-empty-wrap">
        <EmptyState
          icon={<ChatIcon size={18} />}
          title={t('chat.empty')}
          action={
            <button
              type="button"
              className="btn"
              onClick={() => document.querySelector<HTMLElement>('[data-testid="composer-input"]')?.focus()}
            >
              {t('empty.focusComposer')}
            </button>
          }
        />
      </div>
    )
  else body = withWorkers(partial ? list.slice(skip) : list, workers, partial || !!conv?.hasMore, (r) => <RowView key={r.key} r={r} x={x} />, card)
  if (shown && !list.length && workers.length) body = <>{body}{workers.map(card)}</>
  return (
    <div className="tl-wrap">
      {parentId && (
        <nav className="tl-subag-back-bar" aria-label={t('subag.label')}>
          <a className="tl-subag-back" data-testid="subagent-back" href={`#/c/${encodeURIComponent(parentId)}`}>
            <ChevronLeftIcon size={14} />{t('subag.back')}
          </a>
        </nav>
      )}
      <div className="tl" ref={sc} role="log" aria-live="off" aria-label={t('tl.log')} tabIndex={0} data-testid="timeline" data-find-root data-partial={partial || undefined}
        onScroll={onScroll} onKeyDown={(e) => e.key === 'Escape' && (end(), maxN && markRead(convId, maxN))}>
        <div className="tl-col" ref={col}>
          {older === 'loading' && <p className="tl-older" role="status">{t('tl.older')}</p>}
          {older === 'failed' && <p className="tl-older">{t('tl.olderFailed')} <button type="button" className="link-btn" onClick={more}>{t('common.retry')}</button></p>}
          <MdTargetCtx.Provider value={mdTargetCtx}><MdFiles.Provider value={openLink}>{body}</MdFiles.Provider></MdTargetCtx.Provider>
          {entry && effectiveSettled(entry, state?.settings.prefs, Date.now()) && (() => {
            const at = entry.settledAt ?? entry.lastMessageAt
            const rel = at ? ago(at, Date.now(), lang) : ''
            const when = !rel ? '' : (rel === 'agora' || rel === 'now' ? rel : t('conv.settledAgo', { when: rel }))
            return (
              <div className="tl-settled" data-testid="settled-footer" role="status">
                <span className="tl-settled-ic" aria-hidden="true">
                  <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="9.5" />
                    <path d="m8.5 12.2 2.4 2.3 4.6-4.8" />
                  </svg>
                </span>
                <span>{when ? t('conv.settledWhen', { when }) : t('conv.settledLabel')}</span>
                <span aria-hidden="true">·</span>
                <button type="button" className="tl-settled-reopen" data-testid="settled-reopen" onClick={() => void settleConversation(convId, false)}>
                  {t('conv.reopen')}
                </button>
              </div>
            )
          })()}
        </div>
      </div>
      <span className="tl-sr" role="status" aria-live="polite">{live ? t('tl.responding') : ready ? t('tl.replied') : ''}</span>
      {level !== 'status' && <span className="tl-sr" role="status" aria-live="polite" data-testid="sr-announce">{spoken}</span>}
      {rewinding && <RewindDialog convId={convId} m={rewinding} agent={agent?.name ?? ''} onClose={() => setRewinding(null)} />}
      {viewing && <ImageDialog thumb={viewing.src} load={() => loadAttachmentImage(viewing.file.id)} name={viewing.file.name} onDownload={() => void downloadAttachment(viewing.file)} onClose={() => setViewing(null)} />}
      {!atBottom && (fresh ? (
        <div className="tl-newpill" data-testid="new-pill">
          <button type="button" onClick={toNew}><span className="tl-newpill-dot" aria-hidden="true" /><ArrowDownIcon size={14} /> {t('tl.newPill', { n: fresh })}</button>
          <button type="button" className="icon-btn" aria-label={t('tl.dismiss')} title={t('tl.dismiss')} onClick={() => setAwayFrom(maxN)}><XIcon size={14} /></button>
        </div>
      ) : (
        <button type="button" className="tl-tobottom" data-testid="to-bottom" aria-label={t('tl.toBottom')} title={t('tl.toBottom')} onClick={end}><ArrowDownIcon size={16} /></button>
      ))}
    </div>
  )
}

function fillComposer(convId: string, text: string) {
  const cur = drafts.get(convId) ?? { text: '', attachments: [] }
  drafts.set(convId, { ...cur, text })
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(convId) : convId
  document.querySelector<HTMLElement>(`[data-testid="composer-input"][data-conv="${escaped}"]`)?.focus()
}


function BotIntro({ convId, agent, persona, hat = false }: { convId: string; agent: AgentView; persona: BotPersona; hat?: boolean }) {
  const t = useT()
  const tpl = botTemplate(t, persona.template)
  const role = persona.role || tpl?.role || t('bots.defaultRole')
  const desc = persona.description || stripSkillsBlock(agent.instructions)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join('\n')
  const suggestions = (tpl?.suggestions ?? []).slice(0, 3)
  return (
    <section className="bot-intro" data-testid="bot-intro" aria-label={agent.name}>
      <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={56} expr={persona.expr} hat={hat} />
      <div className="bot-intro-head">
        <h2 className="bot-intro-name">{agent.name}</h2>
        <span className="bot-intro-role">{role}</span>
      </div>
      {desc && <p className="bot-intro-desc">{desc}</p>}
      {persona.skills.length > 0 && <p className="bot-intro-desc" data-testid="bot-intro-skills">{t('bots.skillsHeader')} {persona.skills.join(', ')}</p>}
      {suggestions.length > 0 && (
        <div className="bot-intro-chips" role="group" aria-label={t('bots.suggestions')}>
          {suggestions.map((prompt) => (
            <button key={prompt} type="button" className="bot-intro-chip" onClick={() => fillComposer(convId, prompt)}>
              {prompt}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}

/** When a row happened; day, unread and switch lines have no time of their own. */
function rowAt(r: Row<Pending>): number | null {
  if (r.k === 'day' || r.k === 'unread' || r.k === 'switch') return null
  if (r.k === 'turn') return r.at
  if (r.k === 'pending') return r.p.at
  return r.m.createdAt
}

/** The rows with each subagent card slotted in before the first row that came after it started (a day or unread line takes
 *  the time of the row it heads). A subagent older than the loaded page waits for that page; one without a time goes last. */
function withWorkers<T>(list: readonly Row<Pending>[], workers: readonly ConversationEntry[], hasMore: boolean,
  row: (r: Row<Pending>) => T, card: (w: ConversationEntry) => T): T[] {
  const ats: number[] = []
  for (let i = list.length - 1, next = Number.MAX_SAFE_INTEGER; i >= 0; i--) ats[i] = next = rowAt(list[i]!) ?? next
  const from = hasMore ? (ats[0] ?? 0) : -Infinity
  const due = workers.filter((w) => (w.createdAt ?? Number.MAX_SAFE_INTEGER) >= from)
  const out: T[] = []
  let w = 0
  list.forEach((r, i) => {
    for (; w < due.length && (due[w]!.createdAt ?? Number.MAX_SAFE_INTEGER) < ats[i]!; w++) out.push(card(due[w]!))
    out.push(row(r))
  })
  for (; w < due.length; w++) out.push(card(due[w]!))
  return out
}

type SubagentStatus = 'working' | 'waiting' | 'failed' | 'done' | 'idle'
const subagentStatus = (w: ConversationEntry): SubagentStatus => w.pendingAttention > 0 ? 'waiting' : w.activeTurn || w.queued > 0 ? 'working'
  : w.lastTurn === 'failed' ? 'failed' : w.lastMessageAt ? 'done' : 'idle'

/** A subagent in its parent's timeline: who answers (a team member) and the task, status, its latest line and how long it ran. Opens it as a normal chat. */
function SubagentCard({ w }: { w: ConversationEntry }) {
  const t = useT()
  const { lang } = usePrefs()
  const st = subagentStatus(w)
  const working = st === 'working' && w.turnStartedAt != null
  const now = useNow(1000, working) // ticks only while it runs
  const ms = working ? now - w.turnStartedAt! : w.lastTurnMs ?? null
  const member = useStore((app) => {
    const node = channelNode(w.channel)
    if (!node || !app.state) return null
    const { team } = resolveTeam(app.state.projects.find((p) => p.id === w.projectId)?.team, app.state.personalTeam)
    const agent = app.state.agents.find((a) => a.id === w.agentId)
    return { name: memberOf(team, w.agentId, node)?.name || agent?.name || '', persona: agent?.persona }
  })
  const persona = parsePersona(member?.persona)
  const name = [member?.name, parseChannel(w.channel)?.task || w.title || t('subag.label')].filter(Boolean).join(' · ')
  const label = t(`subag.${st}`)
  const detail = ((st === 'working' ? (w.lastStep ? friendlyStep(w.lastStep, lang) : w.preview) : w.preview) ?? '').replace(/\s+/g, ' ').trim() || null
  return (
    <a className="tl-subag" data-testid="subagent-card" data-status={st} data-conv-id={w.id} href={`#/c/${encodeURIComponent(w.id)}`}
      aria-label={t('subag.open', { name })} title={name}>
      <span className="tl-subag-av" aria-hidden="true">{persona ? <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={20} /> : <BotIcon size={14} />}<span className="tl-subag-dot" data-status={st} /></span>
      <span className="tl-subag-main">
        <span className="tl-subag-name">{name}</span>
        <span className="tl-subag-line" data-bad={st === 'failed' || undefined}>{detail ?? label}</span>
      </span>
      {detail && st !== 'done' && <span className="tl-subag-st" data-bad={st === 'failed' || undefined}>{label}</span>}
      {ms != null && <span className="tl-subag-time">{dur(ms)}</span>}
      <ChevronRightIcon size={14} />
    </a>
  )
}

const RowView = memo(function RowView({ r, x }: { r: Row<Pending>; x: Ctx }) {
  const t = useT()
  if (r.k === 'day') return <div className="tl-day" data-testid="day-sep">{r.label}</div>
  if (r.k === 'unread') return <div className="tl-unread" data-testid="unread-line"><span>{t('tl.unread')}</span></div>
  if (r.k === 'notice') return <Notice m={r.m} convId={x.convId} />
  if (r.k === 'turn') return <Turn r={r} x={x} />
  if (r.k === 'worktree') return <WorktreeCard m={r.m} convId={x.convId} />
  if (r.k === 'rewound') return <Rewound m={r.m} undo={r.undo} />
  if (r.k === 'forked') return <Forked m={r.m} />
  if (r.k === 'switch') {
    const ai = (a: { provider: string; model: string }) => [PROVIDER_NAMES[a.provider as keyof typeof PROVIDER_NAMES] ?? a.provider, a.model].filter(Boolean).join(' ')
    return <div className="tl-day" data-testid="model-switch">{t('tl.switched', { from: ai(r.from), to: ai(r.to) })}</div>
  }
  if (r.k === 'person') return <Person m={r.m} p={null} cont={r.cont} start={r.start} steered={r.steered} x={x} />
  return <Person m={null} p={r.p} cont={r.cont} x={x} />
})

/** "Você voltou a conversa aqui · 14:02" + Desfazer while it still works (until the next send). */
function Rewound({ m, undo }: { m: MessageView; undo: string | null }) {
  const t = useT()
  const { lang } = usePrefs()
  const [busy, setBusy] = useState(false)
  return (
    <div className="tl-milestone" data-testid="rewound">
      <span className="tl-milestone-pill">
        <RotateCcwIcon size={12} />
        <span>{t('notice.rewound', { time: hhmm(m.createdAt, lang) })}</span>
        {undo && <button type="button" className="link-btn" data-testid="rewound-undo" disabled={busy} aria-disabled={busy || undefined}
          onClick={() => { if (busy) return; setBusy(true); void undoRewind(undo).finally(() => setBusy(false)) }}>{t('common.undo')}</button>}
      </span>
    </div>
  )
}

/** First row of a fork: "Copiada de {título} · {n} mensagens · Abrir original". */
function Forked({ m }: { m: MessageView }) {
  const t = useT()
  const p = (m.meta as { params?: { from?: string; title?: string; n?: number } }).params ?? {}
  return (
    <div className="tl-milestone" data-testid="forked">
      <span className="tl-milestone-pill">
        <GitForkIcon size={12} />
        <span>{t('notice.forked', { title: p.title ?? '', n: p.n ?? 0 })}</span>
        {p.from && <a className="link-btn" href={'#/c/' + encodeURIComponent(p.from)}>{t('fork.open')}</a>}
      </span>
    </div>
  )
}

/** What "Guardar e resumir" did, on one line, with the way to the note (or, when nothing was saved, to go on without it). */
function CompactNotice({ code, p, convId }: { code: string; p: Record<string, string | number>; convId: string }) {
  const t = useT()
  const busy = !!useConvMeta(convId)?.turn
  const guest = !!useEngineState()?.caller?.guest // the notes and the compaction are the owner's
  const k = (n: string | number | undefined) => Number(n) >= 1000 ? `${Math.round(Number(n) / 1000)}k` : String(n)
  const [first, second] = code === 'compacted'
    ? [p.after ? t('notice.compactedSize', { before: k(p.before), after: k(p.after) }) : t('notice.compacted'),
      p.note ? t('notice.compactNote') : p.private ? t(guest ? 'notice.compactPrivateGuest' : 'notice.compactPrivate') : p.unsaved ? t('notice.compactUnsaved') : '']
    : [t(code === 'compact_unsaved' ? 'notice.compact_unsaved' : p.note ? 'notice.compactFailedNote' : 'notice.compact_failed')]
  return (
    <p className="tl-notice" data-testid="compact-notice" data-code={code}>
      {[first, second].filter(Boolean).join(' ')}{' '}
      {!guest && p.note && p.scope && <a className="link-btn" data-testid="compact-open" href={`#/cerebro/nota/${encodeURIComponent(p.scope)}/${encodeURIComponent(p.note)}`}>{t('notice.compactOpen')}</a>}
      {!guest && p.private && <button type="button" className="link-btn" data-testid="compact-open" onClick={() => openNotesTab(convId)}>{t('notice.compactOpen')}</button>}
      {!guest && code === 'compact_unsaved' && <button type="button" className="link-btn" data-testid="compact-plain" disabled={busy} onClick={() => void compact(convId)}>{t('notice.compactPlain')}</button>}
    </p>
  )
}

/** Written where the person writes by an agent or the previous app, or by this one (news of a pull request): said as such, whole, never as the person's words. */
function Imported({ m, p }: { m: MessageView; p: Record<string, string | number> }) {
  const t = useT()
  const who = p.pr ? t('prs.wake.from', { pr: p.pr }) : p.from === 'routine' ? t('tl.fromRoutine') : p.chat ? t('tl.fromChat', { chat: p.chat }) : t(p.from === 'chat' ? 'tl.fromOther' : 'tl.fromApp')
  return (
    <details className="tl-imported" data-testid="msg-imported" open={m.text.length <= 600}>
      <summary className="tl-from">{who}</summary>
      <p>{m.text}</p>
      {m.attachments.length > 0 && <div className="tl-files">{m.attachments.map((a) => <FileChip key={a.id} file={a} missing={a.missing} onClick={() => void downloadAttachment(a)} />)}</div>}
    </details>
  )
}

/** A bot that joined: its name opens it. Once deleted, only the words stay. */
function BotNotice({ code, p }: { code: 'botCreated' | 'botAdded'; p: Record<string, string | number> }) {
  const t = useT()
  const s = useEngineState()
  const bot = s?.agents.find((a) => a.id === p.agentId && !a.archived)
  const home = bot && s!.conversations.filter((c) => !c.archived && c.agentId === bot.id && !c.channel && !s!.routines?.some((r) => r.conversationId === c.id))
    .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))[0]
  const [before, after] = t(`notice.${code}`, { name: '\n' }).split('\n')
  return <p className="tl-notice" data-testid="bot-notice">{before}{bot ? <a className="link-btn" href={home ? `#/c/${encodeURIComponent(home.id)}` : `#/bots/ver/${encodeURIComponent(bot.id)}`}>{bot.name}</a> : p.name}{after}</p>
}

function Notice({ m, convId }: { m: MessageView; convId: string }) {
  const t = useT()
  const time = useTime()
  const { lang } = usePrefs()
  const meta = m.meta as { code?: string; params?: Record<string, string | number> }
  if (meta.code === 'imported' || meta.code === 'prWake') return <Imported m={m} p={meta.params ?? {}} />
  if (meta.code?.startsWith('compact')) return <CompactNotice code={meta.code} p={meta.params ?? {}} convId={convId} />
  if ((meta.code === 'botCreated' || meta.code === 'botAdded') && meta.params?.agentId) return <BotNotice code={meta.code} p={meta.params} />
  const k = meta.code === 'background' && !meta.params?.what ? 'notice.backgroundEnded' : `notice.${meta.code}`
  return <p className="tl-notice">{m.kind === 'continue' ? t('tl.continued') : k in ptBR ? t(k as Key, noticeVars(lang, meta.params ?? {}, name, time)) : m.text}</p>
}

function hashAgentColor(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 8) + 1
}

function authorInitials(label: string): string {
  const parts = label.trim().split(/[\s·\-_/]+/).filter(Boolean)
  if (!parts.length) return '?'
  if (parts.length === 1) return ([...parts[0]!][0] ?? '?').toUpperCase()
  return (([...parts[0]!][0] ?? '') + ([...parts[1]!][0] ?? '')).toUpperCase()
}

function PersonAuthor({ m, viewerDeviceId }: { m: MessageView | null; viewerDeviceId: string | null }) {
  const t = useT()
  const msgDeviceId = m ? (m.authorDevice?.id ?? null) : viewerDeviceId
  const isSelf = msgDeviceId === viewerDeviceId
  const label = isSelf ? t('team.you') : (m?.authorDevice?.name || t('devices.role.owner'))
  const seed = m?.authorDevice?.name || label
  const color = hashAgentColor(seed)
  return (
    <div className="tl-person-author" data-testid="msg-author">
      <span className="tl-person-avatar" style={{ background: `var(--agent-${color})` }} aria-hidden="true">
        {authorInitials(label)}
      </span>
      <span>{label}</span>
    </div>
  )
}

type People = { owner: string; me: string | null /* the guest looking; null: the owner */ }
/** In a shared project: the name of who wrote it and whether they own the project or were invited, the same for everyone. */
function SharedAuthor({ m, people }: { m: MessageView | null; people: People }) {
  const t = useT()
  const g = m && guestMessage(m.text)
  const guest = g ? g.name : m ? null : people.me // a message still going out is the viewer's
  const role = t(g?.approved ? 'share.role.guestSent' : guest !== null ? 'share.role.guest' : 'share.role.owner')
  const name = guest ?? people.owner
  return (
    <div className="tl-person-author" data-testid="msg-author" data-role={guest !== null ? 'guest' : 'owner'}>
      <span className="tl-person-avatar" style={{ background: `var(--agent-${hashAgentColor(name || role)})` }} aria-hidden="true">{authorInitials(name || role)}</span>
      {name && <strong>{name}</strong>}
      <span>{role}</span>
    </div>
  )
}

function MessageAttachment({ file, onOpen }: { file: AttachmentView; onOpen(img: { src: string; file: AttachmentView }): void }) {
  const t = useT()
  const { src: thumb, loading } = useAttachmentPreviewState(file.id, isImageFile(file.name, file.mime), undefined, file.missing)
  if (thumb) {
    return (
      <button
        type="button"
        className="tl-att-img-btn"
        data-testid="chip"
        data-img=""
        aria-label={t('img.open', { name: file.name })}
        title={file.name}
        onClick={() => onOpen({ src: thumb, file })}
      >
        <img className="tl-att-img" src={thumb} alt={file.name} />
      </button>
    )
  }
  if (loading) {
    return <span className="tl-att-img-skel" data-testid="chip" data-img="" aria-busy="true" aria-label={t('common.loading')} />
  }
  return <FileChip file={file} missing={file.missing} onClick={() => void downloadAttachment(file)} />
}

function Person({ m, p, cont, start, steered, x }: { m: MessageView | null; p: Pending | null; cont: boolean; start?: boolean
  steered?: 'native' | 'restart' | null; x: Ctx }) {
  const t = useT()
  const folds = useFolds(x.convId)
  const [all, setAll] = useState(false)
  const raw = m?.text ?? p!.text
  // Another chat's agent wrote this (our MCP send_to_chat/ask_chat): a "do chat X" label, the message without its header.
  const from = m ? fromChatMessage(raw) : null
  const isFrom = !!from
  const sent = from ? from.text : guestMessage(raw)?.text ?? raw
  // Line comments go to the agent as plain text before the message; here they read as comments (file, lines, note).
  const { text, comments } = useMemo(() => (isFrom ? { text: sent, comments: [] as ReturnType<typeof fromSent>['comments'] } : fromSent(sent)), [isFrom, sent])
  const files = m?.attachments ?? p!.attachments
  const long = text.length > 600 || text.split('\n').length > 8
  const shut = long && !all && !(m && folds.has(`r:n:${m.n}`))
  return (
    <>
    <div className="tl-row tl-person" data-cont={cont || undefined} data-testid="msg-person">
      {from ? (
        <p className="tl-from" data-testid="msg-from">{t('tl.fromChat', { chat: from.chat })}</p>
      ) : x.people ? (
        (!cont || !m) && <SharedAuthor m={m} people={x.people} />
      ) : x.multiAuthor ? (
        <PersonAuthor m={m} viewerDeviceId={x.viewerDeviceId} />
      ) : null}
      {files.length > 0 && <div className="tl-files">{files.map((a) => (
        <MessageAttachment key={a.id} file={a} onOpen={x.onImage} />))}</div>}
      {comments.map((c, i) => (
        <div className="tl-cmt" data-testid="msg-comment" key={i}>
          <button type="button" className="tl-cmt-at" title={t('cmt.open', { where: `${c.path} ${lineLabel(c.from, c.to)}` })}
            onClick={() => openChanges(x.convId, { path: c.path, line: c.from })}>
            <CommentIcon size={14} /><span className="tl-cmt-name">{c.path.split('/').at(-1)}</span> <span className="tl-mono">{lineLabel(c.from, c.to)}</span>
          </button>
          <p className="tl-cmt-note" data-find={m ? `n:${m.n}` : undefined}>{c.text}</p>
        </div>
      ))}
      {(text.trim() || !comments.length) && (
        <div className="tl-bubble" data-shut={shut || undefined} data-find={m ? `n:${m.n}` : undefined} aria-busy={p?.state === 'sending' || undefined}>
          {from ? <Markdown text={text} /> : <MentionText text={text} bots={x.channelAgents} convId={x.convId} cwd={x.cwd} />}
        </div>
      )}
      {long && <button type="button" className="tl-more" onClick={() => setAll(!all)}>{t(shut ? 'tl.showAll' : 'common.showLess')}</button>}
      {steered && <p className="tl-sub">{t(steered === 'native' ? 'tl.steerNative' : 'tl.steerRestart', { agent: x.agent?.name ?? '' })}</p>}
      {m ? <Delivered m={m} x={x} /> : <PendingState p={p!} x={x} />}
      {m && <Actions m={m} mine start={start} x={x} />}
    </div>
    {m && <BotPending m={m} x={x} />}
    </>
  )
}

/** @-mention rendering inside a person's bubble: channel bots as a 14 px avatar pill, paths clickable into the side panel. */
function MentionText({ text, bots, convId, cwd }: { text: string; bots: readonly ChannelAgentInfo[]; convId: string; cwd: string }) {
  const parts = useMemo(
    () => parseMentions(text, bots.map((b) => b.name)),
    [text, bots],
  )
  if (parts.length === 1 && parts[0]?.kind === 'text') return text
  const byName = new Map(bots.map((b) => [b.name.toLocaleLowerCase(), b]))
  return (
    <>
      {parts.map((part, i) => {
        if (part.kind === 'text') return part.text
        if (part.kind === 'bot') {
          const b = byName.get(part.name.toLocaleLowerCase())
          if (!b) return part.raw
          return (
            <span key={i} className="tl-mention-bot">
              <span className="tl-mention-av" data-find-skip="" aria-hidden="true">
                <BotAvatar shape={b.shape} color={b.color} size={14} expr={b.expr} hat={b.isLeader} />
              </span>
              {part.raw}
            </span>
          )
        }
        const filePath = part.raw.startsWith('@') ? part.raw.slice(1) : part.raw
        return (
          <button
            key={i}
            type="button"
            className="tl-mention-path"
            title={filePath}
            onClick={() => openChatTarget({ convId, cwd, target: filePath })}
            onContextMenu={(e) => openChatTargetMenu(e, { convId, cwd, target: filePath })}
          >
            {part.raw}
          </button>
        )
      })}
    </>
  )
}

function PendingState({ p: sent, x }: { p: Pending; x: Ctx }) {
  const t = useT()
  const dismissed = useStore((app) => !!app.state?.sharing?.dismissed?.includes(sent.messageId))
  const p = dismissed ? { ...sent, error: 'guest_dismissed' } : sent
  const guest = useStore((app) => !!app.state?.caller?.guest)
  const now = useNow(500, p.state === 'sending' && Date.now() - p.at < 1500)
  const late = now - p.at > RETRY_MS
  const typed = useSyncExternalStore(drafts.subscribe, () => !!drafts.get(x.convId)?.text?.trim())
  if (p.state === 'sending') return <p className="tl-state" data-testid="send-state" aria-live="polite">{p.create?.worktree ? t('where.creating') : now - p.at >= 1500 ? t('tl.sending') : ''}</p>
  // A guest without "run": the message waits for the owner, who sends it under the same id (this bubble then becomes it).
  if (p.state === 'failed' && p.error === 'held_for_owner') {
    return (
      <p className="tl-state" data-testid="send-state" data-held="" aria-live="polite">
        {t('share.held')}
        <button type="button" className="link-btn" onClick={() => void dismiss(x.convId, p.messageId)}>{t('tl.dismiss')}</button>
      </p>
    )
  }
  const can = canRetry(p, now) && p.error !== 'guest_dismissed' // the same message would only be refused again
  return (
    <p className="tl-state" data-testid="send-state" data-bad={p.state === 'failed' || undefined} data-warn={p.state === 'unconfirmed' || undefined} aria-live="polite">
      {p.state === 'failed' ? <><AlertIcon size={14} /> {t('tl.failed', { reason: t(errorKey(p.error ?? '')) })}</> : t('tl.unconfirmed')}
      {!guest && p.error === 'project_folder_missing' && p.create?.projectId && <ChangeFolderLink projectId={p.create.projectId} />}
      {can && <button type="button" className="link-btn" data-testid="retry" title={p.state === 'unconfirmed' ? t('tl.retrySafe') : undefined}
        onClick={() => void retry(x.convId, p.messageId)}>{t('common.retry')}</button>}
      {(p.state === 'failed' || late) && !typed && <button type="button" className="link-btn" onClick={() => back(x.convId, p.messageId)}>{t('common.edit')}</button>}
      {(p.state === 'failed' || late) && <button type="button" className="link-btn" onClick={() => void dismiss(x.convId, p.messageId)}>{t('tl.dismiss')}</button>}
    </p>
  )
}

/** "Editar": the text and files go back to the (empty) composer; the next send is a new message. */
function back(convId: string, messageId: string) {
  const e = edit(convId, messageId)
  if (!e) return
  drafts.set(convId, { ...refill({ text: '', attachments: [] }, e.text), attachments: e.attachments }) // comments come back as chips
  document.querySelector<HTMLElement>(`[data-testid="composer-input"][data-conv="${CSS.escape(convId)}"]`)?.focus() // its own pane's
}

function Delivered({ m, x }: { m: MessageView; x: Ctx }) {
  const t = useT()
  const [sent, setSent] = useState(false)
  const q = x.queue.find((d) => d.messageId === m.id && !isBotCall(d, x))
  if (!q || sent) return null
  const again = (label: Key) => <button type="button" className="link-btn" data-testid="retry" onClick={() => (setSent(true), void resendQ(q).then((ok) => ok || setSent(false)))}>{t(label)}</button>
  let line // a queued message is in the tray, not here
  if (q.state === 'interrupted' && q.reason === 'uncertain') line = <>{t('tl.uncertain')} {again('tl.resend')}</>
  else if (q.state === 'failed' && !(q.turnId && x.turnIds.includes(q.turnId))) line = <>{t('tl.noAnswer')} {again('common.retry')}</>
  else return null
  return <p className="tl-state" data-testid="send-state" aria-live="polite">{line}</p>
}

function Turn({ r, x }: { r: TurnRow; x: Ctx }) {
  const t = useT()
  // Only this turn's part of the conversation: a change anywhere else leaves the row alone.
  const asks = useStore((app) => Object.values(app.convs[x.convId]?.attention ?? {}).filter((a) => a.turnId === r.id && a.state === 'pending'))
  const tools = useStore((app) => app.convs[x.convId]?.tools[r.id]) ?? []
  const turn = useStore((app) => (app.convs[x.convId] && turnsAtWork(app.convs[x.convId]!).find((v) => v.id === r.id)) ?? null)
  const guest = useStore((app) => !!app.state?.caller?.guest)
  const compaction = r.sum?.kind === 'compact'
  const again = () => {
    const anchor = appNow().convs[x.convId]?.messages.find((m) => m.n === r.sum?.anchorN && m.author === 'person')
    if (compaction || (anchor && 'memo' in anchor.meta)) void compact(x.convId, true)
    else if (anchor) agentSend(x, anchor)
  }
  useSlowRetry(r, again)
  const failedQ = x.queue.find((q) => q.turnId === r.id && q.state === 'failed')
  // A question with structured choices waits for an answer in the composer; anything else is an approval card.
  const waiting = asks.some((a) => a.kind !== 'question' || !a.questions?.length || (guest && askKind(a) === 'approval')) ? 'approval' : asks.length ? 'answer' : null
  const done = r.m && !r.active && r.m.status !== 'streaming'
  const copyPath = (p: string) => copyText(p, 'common.pathCopied')
  const isActive = r.active && turn?.id === r.id
  const liveNow = useNow(1000, isActive)
  const author = resolveTurnAuthor(r, turn, x.agentsById, x.agent, PROVIDER_NAMES)
  const rowAgent = author.agent
  const rowCtx = rowAgent === x.agent ? x : { ...x, agent: rowAgent }
  const persona = parsePersona(rowAgent?.persona)
  const botRole = persona ? (persona.role || botTemplate(t, persona.template)?.role || t('bots.defaultRole')) : null
  const rowIsLeader = x.isAgentLeader(rowAgent)
  // A bot called into someone else's chat: a quiet working line with Stop, and no flash of its NO_REPLY sentinel.
  const guestBot = !!persona && !!rowAgent && rowAgent.id !== x.agent?.id
  const botQ = guestBot ? x.queue.find((q) => q.turnId === r.id) : undefined
  const hideText = (row: TurnRow) => guestBot && row.m?.status === 'streaming'
    ? { ...row, items: row.items.filter((i) => i.k !== 'text' || !'NO_REPLY'.startsWith(i.text.trim())) } : row
  const body = (raw: TurnRow) => { const row = hideText(raw); return <>
    {guestBot && row.active && turn?.id === row.id ? (
      <BotWorkLine onStop={() => stop(turn.id)} />
    ) : row.active && turn?.id === row.id ? (
      <WorkingPill turn={turn} startedAt={row.sum?.startedAt ?? row.at} waiting={waiting} provider={author.providerName}
        tools={tools} now={liveNow} />
    ) : (
      <FoldRow row={row} convId={x.convId} />
    )}
    <ToolItems row={row} x={rowCtx} now={isActive ? liveNow : undefined} />
    {row.active && turn?.id === row.id && turn.state === 'running' && <LoopNotice turn={turn} tools={tools} agent={author.displayName} />}
    <EndLine row={row} turn={turn} provider={author.providerName} model={author.model} ownFolderOf={x.ownFolderOf} onCompact={guest ? undefined : () => void compact(x.convId)}
      onRetry={guest && compaction ? undefined : () => (failedQ && !compaction ? void resendQ(failedQ) : again())} />
    <TurnSummaryCard row={row} convId={x.convId} cwd={x.cwd} />
    <TurnTimeSplit row={row} convId={x.convId} />
    {botQ && !row.active && (botQ.state === 'failed' || botQ.state === 'interrupted') && <BotFailLine q={botQ} m={row.m} x={x} />}
  </> }
  return (
    <div className="tl-row tl-agent" data-cont={r.cont || undefined}>
      {!r.cont && (rowAgent || author.provider) && (
        // Plain agents keep the turn's provider mark and name; bots show their character avatar, turn provider mark, and role.
        <div className="tl-author" data-provider={author.provider ?? undefined} data-agent={rowAgent?.id ?? undefined}>
          {persona && rowAgent ? (
            <>
              <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={18} expr={persona.expr} hat={rowIsLeader} />
              <span>{author.displayName}</span>
              {author.provider && (
                <span className="tl-author-prov" title={author.providerName} data-testid="author-provider">
                  <ProviderMark provider={author.provider} size={12} />
                </span>
              )}
              <span className="tl-author-role">{botRole}</span>
            </>
          ) : (
            <>
              {author.provider && <ProviderMark provider={author.provider} size={14} />} {author.displayName}
            </>
          )}
        </div>
      )}
      {r.plan && r.m ? <PlanCard r={r} convId={x.convId} agent={rowAgent}>{body}</PlanCard> : (
        <div className="tl-card" data-testid="msg-agent" data-wide={r.items.some((i) => i.k !== 'text') || undefined}>{body(r)}</div>
      )}
      {done && r.files == null && !!r.sum?.changedFiles.length && (
        <div className="tl-files tl-changed" aria-label={t('tl.changedFiles')}>
          {r.sum.changedFiles.map((f) => {
            const removed = !!r.sum?.deletedFiles?.includes(f)
            return (
              <FileChip key={f} file={{ name: f.split(/[\\/]/).pop() ?? f }} title={f} removed={removed} onClick={() => openAgentFile(x, f, r.id)}
                menu={[{ key: 'open', label: 'preview.open', run: () => openAgentFile(x, f, r.id) }, { key: 'copy', label: 'panel.copyPath', run: () => copyPath(f) }]} />
            )
          })}
        </div>
      )}
      {done && r.sum?.logged && (
        <a className="tl-diary" data-testid="log-noted" href="#/cerebro">
          <BrainIcon size={12} />
          <span>{t('tl.loggedDiary')}</span>
        </a>
      )}
      {r.m && <Actions m={r.m} x={rowCtx} />}
    </div>
  )
}

/** A file the agent named (a chip, a link) opens beside the chat via the unified opener (read-only if outside project). */
function openAgentFile(x: Pick<Ctx, 'convId' | 'cwd'>, target: string, turnId?: string) {
  openChatTarget({ convId: x.convId, cwd: x.cwd, target, ...(turnId ? { turnId } : {}) })
}

/** Sends the person's text again as a new message (new messageId). A guest's keeps their name: the engine adds it back to what a guest sends. */
const agentSend = (x: Ctx, m: MessageView) =>
  void Promise.resolve(send({ convId: x.convId, agentId: x.agent?.id ?? '', text: appNow().state?.caller?.guest ? guestMessage(m.text)?.text ?? m.text : m.text, attachments: m.attachments, again: m.id })).catch(() => {})

function Actions({ m, mine, start, x }: { m: MessageView; mine?: boolean; start?: boolean; x: Ctx }) {
  const t = useT()
  const { lang, resolvedMotion } = usePrefs()
  const guest = useStore((app) => app.state?.caller?.guest ?? null)
  const canBrainWrite = !guest || brainWriteAllowed(guest.scopes)
  const reading = useReading()
  const [copied, setCopied] = useState(false)
  const [gone, setGone] = useState(false)
  const busy = m.status === 'streaming'
  const isReading = reading?.convId === x.convId && reading.messageId === m.id
  const why = busy ? t('tl.waitReply') : undefined
  const copy = () => navigator.clipboard.writeText(guestMessage(m.text)?.text ?? m.text).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)),
    () => toast({ key: 'common.copyFailed' }))
  const del = () => {
    document.activeElement?.closest<HTMLElement>('.tl')?.focus() // the row goes away: keep the keyboard in the timeline
    setGone(true)
    setTimeout(() => void Promise.resolve(deleteMessage(x.convId, m.id)).finally(() => setGone(false)), resolvedMotion === 'reduce' ? 0 : 160)
  }
  const read = () => {
    if (isReading) return stopReading()
    readAloud({ text: m.text, agentName: x.agent?.name ?? '', color: x.agent?.color ?? 1, convId: x.convId, messageId: m.id, findKey: `n:${m.n}` })
  }
  // "Salvar no cérebro": the text selected inside this message, else the whole message, appended under today's heading of
  // one note in the chat's vault (its project, or the general one).
  const rowRef = useRef<HTMLDivElement>(null)
  const toBrain = async () => {
    const sel = getSelection()
    const row = rowRef.current?.closest('.tl-row')
    const picked = sel && !sel.isCollapsed && row && sel.anchorNode && row.contains(sel.anchorNode) ? sel.toString().trim() : ''
    const scope = appNow().state?.conversations.find((c) => c.id === x.convId)?.projectId ?? 'geral'
    try {
      const r = await api('/api/brain/save', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope, title: t('brain.saveTitle'), text: picked || (guestMessage(m.text)?.text ?? m.text) }) })
      const b = (await r.json().catch(() => ({}))) as { path?: string; error?: string }
      if (r.ok && b.path) toast({ key: 'brain.savedTo', vars: { note: b.path } })
      else toast({ key: null, text: b.error ?? t('error.fallback') })
    } catch {
      toast({ key: 'error.fallback' })
    }
  }
  const when = <time className="tl-time" dateTime={new Date(m.createdAt).toISOString()} title={new Date(m.createdAt).toLocaleString(lang, { dateStyle: 'full', timeStyle: 'short', hour12: clockStyle.hour12 })}>{hhmm(m.createdAt, lang)}</time>
  const btn = (id: string, label: string, icon: ReactNode, on: () => void, o: { off?: boolean; why?: string; active?: 'copied' | 'reading' } = {}) => (
    <button type="button" className="tl-act" data-testid={id} data-active={o.active} aria-label={label} title={o.off ? (o.why ?? why) : label} aria-disabled={o.off || undefined}
      onClick={() => !o.off && on()}>{icon}</button>
  )
  const later = (k: Key | null) => ({ off: !!k, ...(k && { why: t(k, { agent: x.agent?.name ?? '' }) }) })
  // ponytail: react and reply wait for their engine storage (later stage); same order for both authors, delete last, time at the end.
  return (
    <div className="tl-actions" ref={rowRef} data-testid="msg-actions" data-mine={mine || undefined} data-gone={gone || undefined}>
      {btn('msg-copy', t(copied ? 'common.copied' : 'common.copy'), copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />, copy, { off: busy, ...(copied && { active: 'copied' }) })}
      {!mine && !busy && m.text.trim() && btn('msg-read', t(isReading ? 'tl.stopReading' : 'tl.readAloud'),
        isReading ? <SpeakerOffIcon size={16} /> : <SpeakerIcon size={16} />, read, { ...(isReading && { active: 'reading' }) })}
      {mine && start && btn('msg-rewind', t('rew.action'), <RotateCcwIcon size={16} />, () => x.onRewind(m), later(x.wait.rewind))}
      {!busy && canBrainWrite && m.text.trim() && btn('msg-brain', t('brain.saveTo'), <BrainIcon size={16} />, () => void once('to-brain', toBrain))}
      {!mine && !busy && btn('msg-fork', t('fork.action'), <GitForkIcon size={16} />, () => void forkFrom(x.convId, m.id), later(x.wait.fork))}
      {btn('msg-delete', t('tl.delete'), <TrashIcon size={16} />, del, { off: busy })}
      {when}
      <span className="tl-sr" aria-live="polite">{copied ? t('common.copied') : ''}</span>
    </div>
  )
}

const isBotCall = (q: QueueItemView, x: Pick<Ctx, 'agent'>) => !!q.agentId && !!x.agent && q.agentId !== x.agent.id

/** Quiet "working…" with Stop inside a bot's bubble (no spinner: idle CPU stays near zero). */
function BotWorkLine({ onStop }: { onStop(): unknown }) {
  const t = useT()
  const [asked, setAsked] = useState(false)
  return (
    <p className="tl-bot-work" data-testid="bot-working" aria-live="polite">
      <span>{t('tl.botWorking')}</span>
      <button type="button" className="link-btn" data-testid="bot-stop" disabled={asked}
        onClick={() => (setAsked(true), void Promise.resolve(onStop()).then((r) => r === null && setAsked(false)))}>{t('tl.botStop')}</button>
    </p>
  )
}

/** A bot delivery that did not finish: Continue resends it, Remove takes its partial reply away (with Undo); no reply, no Remove. */
function BotFailLine({ q, m, x }: { q: QueueItemView; m: MessageView | null; x: Ctx }) {
  const t = useT()
  const [gone, setGone] = useState(false)
  if (gone) return null
  return (
    <p className="tl-state tl-bot-work" data-testid="bot-failed" aria-live="polite">
      <span>{t('tl.botFailed')}</span>
      <button type="button" className="link-btn" onClick={() => (setGone(true), void resendQ(q).then((ok) => ok || setGone(false)))}>{t('tl.botContinue')}</button>
      {m && <button type="button" className="link-btn"
        onClick={() => (setGone(true), void deleteMessage(x.convId, m.id).then((r) => r?.ok || setGone(false)))}>{t('tl.botRemove')}</button>}
    </p>
  )
}

/** Bots @called by this message that have no turn yet: one bubble each under the request, avatar and name, working line, Stop. */
function BotPending({ m, x }: { m: MessageView; x: Ctx }) {
  const waiting = x.queue.filter((q) => q.messageId === m.id && isBotCall(q, x) && !(q.turnId && x.turnIds.includes(q.turnId))
    && (q.state === 'queued' || q.state === 'starting'))
  return waiting.map((q) => {
    const a = x.agentsById.get(q.agentId!)
    const persona = parsePersona(a?.persona)
    return (
      <div className="tl-row tl-agent" key={q.deliveryId} data-testid="bot-pending">
        <div className="tl-author" data-agent={a?.id}>
          {persona && <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={18} expr="focado" />}
          <span>{a?.name ?? ''}</span>
        </div>
        <div className="tl-card" data-testid="msg-agent">
          <BotWorkLine onStop={() => q.state === 'queued' ? command('delivery.cancel', { deliveryId: q.deliveryId }) : q.turnId ? stop(q.turnId) : null} />
        </div>
      </div>
    )
  })
}
