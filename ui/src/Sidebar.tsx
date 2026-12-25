// The sidebar: brand with back/forward, search row with actions, PROJETOS tree with monograms & pointer drag, provider status strip and icon footer.
import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { drafts } from '../../shared/chat/drafts.js'
import { friendlyStep } from '../../shared/chat/rows.js'
import type { Key } from '../../shared/i18n/index.js'
import { matchChord } from '../../shared/keybindings.js'
import type { AgentView, ConversationEntry, ConversationPrView, StateView } from '../../shared/views.js'
import { inEditorOrTerminal, Pop } from './App.js'
import { BotAvatar, parseChannel, parsePersona, type BotExpr, type BotPersona } from './BotAvatar.js'
import { botTemplate } from './botTemplates.js'
import { BulkConvContextMenu, ConfirmDialog, ConvActionMenuItems, ConvContextMenu, DeleteConvDialog, MakeProjectDialog, SnoozeDialog, type BulkConvMenuAction, type ConvMenuAction } from './ConvActionMenu.js'
import { EnvSwitcher } from './EnvSwitcher.js'
import { JoinDialogHost, SharedWithMe, SidePlus } from './JoinShared.js'
import { ProjectMonogram, parseProjectMeta } from './ProjectMonogram.js'
import { ProviderStatusStrip } from './ProviderStatusStrip.js'
import { StageBackdrop, useStage } from './StageArt.js'
import { UpdatePill } from './UpdatePill.js'
import { GoTo } from './Palette.js'
import { useT } from './i18n.js'
import { openPullTab } from './panelStore.js'
import { ArchiveIcon, BackIcon, BotIcon, PencilIcon, BrainIcon, ChartIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, ForwardIcon, GitBranchIcon, HomeIcon, LaptopIcon, ListFilterIcon, MoreIcon, NoProjectIcon, PinIcon, PlusIcon, ProviderMark, PullRequestIcon, RoutinesIcon, SearchIcon, SettingsIcon, SquarePenIcon, SteerIcon, UsersIcon, WizardMark } from './icons.js'
import type { PanelTab } from './Panel.js'
import { usePrefs } from './prefs.js'
import { Resizer } from './side.js'
import { moveFocus } from './SelectMenu.js'
import { once } from '../../shared/once.js'
import { command } from './engine.js'
import { PROVIDER_NAMES, startNewThread, toast, archiveConversation, copyText, copyThreadMarkdown, deleteConversation, markUnread, moveConversationProject, deleteBot, moveChatToBot, newThreadOnBranch, pinConversation, regenerateTitle, setAutoSettle, shown, settleConversation, snoozeConversation, unsnoozeConversation, renameConversation, refreshPrs, setScope, startBotsAction, useEngineState } from './store.js'
import { hasClientSetting, setExtra, setSetting, useExtra, useSetting } from './settingsStore.js'
import { formatClock } from './timeFormat.js'
import { useNow } from './ToolRows.js'
import { effectiveSettled, effectiveSnoozed, listed } from '../../shared/threadState.js'
import { compareConvOrder, convStatusPill, filterConvsByTitle, fallbackAfterLeave, leavesAfterPark, nextAfterPark, orderProjects, planPinOrder, planProjectMove, reorderIds, type DropTarget } from '../../shared/sidebar.js'
import { getTeamLeaderMember, isTeamLeader, resolveTeam, setTeamLeader, unsetTeamLeader } from '../../shared/team.js'
import type { TeamConfig } from '../../shared/views.js'


/** Conversations of a scope, pinned first then newest activity (channel members and worker sub-chats stay nested under their parent). */
export const scopeList = (s: StateView | null, scope: string | null): ConversationEntry[] =>
  chats(s).filter((c) => {
    if (c.projectId !== scope) return false
    const ch = parseChannel(c.channel)
    return !ch?.of && !ch?.worker_of && !ch?.side // side chats open from their parent's details and as a split
  }).sort(compareConvOrder)
/** The person's chats: open ones, without routine flows (under Rotinas). */
export const chats = (s: StateView | null): ConversationEntry[] => {
  const flows = new Set((s?.routines ?? []).map((r) => r.conversationId))
  return (s?.conversations ?? []).filter((c) => !c.archived && !flows.has(c.id))
}

const PILL_LABEL = { approval: 'side.waiting', working: 'side.working', failed: 'side.failed', done: 'side.done' } as const

const modKey = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'

// Collapsed project groups, per viewer. Storage can be missing (private window): then everything just starts open.
const FOLD_KEY = 'openwizard.side.folded'
function readFolded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(FOLD_KEY) ?? '[]') as string[])
  } catch {
    return new Set()
  }
}
function useFolded() {
  const [folded, setFolded] = useState(readFolded)
  const save = (next: Set<string>) => {
    try { localStorage.setItem(FOLD_KEY, JSON.stringify([...next])) } catch { /* not saved: fine */ }
  }
  const toggle = (key: string) => setFolded((prev) => {
    const next = new Set(prev)
    if (!next.delete(key)) next.add(key)
    save(next)
    return next
  })
  const setAll = (keys: readonly string[]) => setFolded(() => {
    const next = new Set(keys)
    save(next)
    return next
  })
  return [folded, toggle, setAll] as const
}

const parseProjectOrder = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.length > 0) : []

type Side = { open: boolean; close(): void; show(): void; closeButton: ReactNode }

export type ConvActions = {
  openPanel(tab: PanelTab): void
  openQuickOpen(): void
  openFind(q?: string, n?: number): void /* filled in, at that message */
  openCreateSkill(): void
  toggleSplit(): void
  splitWith(id: string): void /* a chosen chat beside this one */
  split: boolean
  closeTab(): void
}

type ChannelRowData = {
  kind: 'channel'
  conv: ConversationEntry
  sortAt: number
}
type BotGroupData = {
  kind: 'bot'
  agent: AgentView
  persona: BotPersona
  convs: ConversationEntry[]
  sortAt: number
}
type PlainRowData = {
  kind: 'conv'
  conv: ConversationEntry
  workers: ConversationEntry[]
  sortAt: number
}
type ProjectItem = BotGroupData | PlainRowData

const ACTIVE_TURN_STATES = new Set(['starting', 'running', 'stopping'])
const PROJECT_ROW_LIMIT = 8


export function Sidebar({
  side,
  current,
  page,
  convActions = null,
  onConvAction,
  onOpenThen,
  canOpenBeside = false,
  modalOpen = false,
}: {
  side: Side
  current: string | null
  page?: 'routines' | 'team' | 'brain' | 'usage' | 'bots' | 'prs' | null
  convActions?: ConvActions | null
  onConvAction?(action: ConvMenuAction, entry: ConversationEntry): void
  /** Opens another chat and, once it is the current one, does this there. */
  onOpenThen?(id: string, act: (a: ConvActions) => void): void
  canOpenBeside?: boolean
  modalOpen?: boolean
}) {
  const t = useT()
  const stage = useStage()
  const s = useEngineState()
  useNow(60_000) // "5 min ago", rests and settled chats move on while nothing else changes
  const { bots: botsOn, lang } = usePrefs()
  const [going, setGoing] = useState(false)
  const [query, setQuery] = useState('')
  const [folded, toggle, setAllFolded] = useFolded()
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({})
  const [botToggles, setBotToggles] = useState<Record<string, boolean>>({})
  const [ctxMenu, setCtxMenu] = useState<{ entry: ConversationEntry; x: number; y: number } | null>(null)
  const [botCtx, setBotCtx] = useState<{ agent: AgentView; projectId: string | null; x: number; y: number } | null>(null)
  const [projCtx, setProjCtx] = useState<{ id: string; name: string; x: number; y: number } | null>(null)
  const [leaderConfirm, setLeaderConfirm] = useState<{ agent: AgentView; projectId: string | null; currentName: string } | null>(null)
  const [bulkCtxMenu, setBulkCtxMenu] = useState<{ entries: ConversationEntry[]; x: number; y: number } | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [anchorId, setAnchorId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [projectFilter, setProjectFilter] = useState<string | null>(null)
  const [projectDrag, setProjectDrag] = useState<{ id: string; overId: string | null; pos: 'before' | 'after' } | null>(null)
  const [convDrag, setConvDrag] = useState<{ id: string; title: string; fromProjectId: string | null; overKey: string | null; overBot?: string | null; overPin: { id: string; pos: 'before' | 'after' } | null; x: number; y: number } | null>(null)
  const justDraggedRef = useRef(false)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const treeRef = useRef<HTMLElement>(null)
  const gotoBtn = useRef<HTMLButtonElement>(null)
  const [dialog, setDialog] = useState<{ kind: 'delete' | 'make-project' | 'snooze' | 'unpin' | 'archive'; entry: ConversationEntry } | null>(null)
  const projectSort = useSetting('sidebarProjectSortOrder')
  const projectOrder = useExtra('projectOrder', parseProjectOrder)
  const projectMeta = useExtra('projects', parseProjectMeta)
  const readerTitle = useSetting('screenReaderWindowTitle') === true
  const askUnpin = useSetting('confirmThreadUnpin') === true
  const askArchive = useSetting('confirmThreadArchive') === true
  const askDelete = useSetting('confirmThreadDelete') === true
  useEffect(() => () => { dragCleanupRef.current?.() }, [])
  useEffect(() => {
    if (!botCtx && !projCtx) return
    const close = () => {
      setBotCtx(null)
      setProjCtx(null)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    addEventListener('pointerdown', close)
    addEventListener('keydown', onKey)
    addEventListener('blur', close)
    return () => {
      removeEventListener('pointerdown', close)
      removeEventListener('keydown', onKey)
      removeEventListener('blur', close)
    }
  }, [botCtx, projCtx])
  const teamForProject = (projectId: string | null): TeamConfig => {
    const proj = projectId ? s?.projects.find((p) => p.id === projectId) : null
    return resolveTeam(proj?.team ?? null, s?.personalTeam ?? null).team
  }
  const saveTeam = (projectId: string | null, team: TeamConfig) => {
    if (projectId !== null) void command('project.team', { projectId, team }).then(shown)
    else void command('team.update', { team: team.members.length > 0 ? team : null }).then(shown)
  }
  const requestBotLeader = (agent: AgentView, projectId: string | null) => {
    const cur = teamForProject(projectId)
    if (isTeamLeader(cur, agent.id)) return
    const curLeader = getTeamLeaderMember(cur)
    if (curLeader && curLeader.agentId !== agent.id) {
      const curAgent = s?.agents.find((a) => a.id === curLeader.agentId)
      const currentName = curLeader.name?.trim() || curAgent?.name || curLeader.agentId
      setLeaderConfirm({ agent, projectId, currentName })
      return
    }
    saveTeam(projectId, setTeamLeader(cur, { agentId: agent.id, name: agent.name }))
  }
  const unsetBotLeader = (agent: AgentView, projectId: string | null) => {
    const cur = teamForProject(projectId)
    if (!isTeamLeader(cur, agent.id)) return
    saveTeam(projectId, unsetTeamLeader(cur, { agentId: agent.id }))
  }
  // The open chat left the list: open the next visible chat of its project, like production, or home.
  const leave = (entry: ConversationEntry, leaving: ReadonlySet<string> = new Set()) => {
    if (entry.id !== current) return
    const next = fallbackAfterLeave(chats(s), entry.id, leaving, s?.settings.prefs, Date.now())
    location.hash = next ? `#/c/${encodeURIComponent(next)}` : '#/'
  }
  // Settle/snooze of the open chat: like production, plan the move before the list changes; the next card anywhere in the
  // sidebar, else a new chat in its project.
  const planPark = (entry: ConversationEntry, coParking: ReadonlySet<string> = new Set()) => {
    const ordered = [...new Set([...document.querySelectorAll<HTMLAnchorElement>('[data-testid="sidebar"] nav.tree a.conv-row[href^="#/c/"]')]
      .map((a) => decodeURIComponent(a.getAttribute('href')!.slice(4))))]
    const now = Date.now()
    const parked = new Set([...coParking, ...chats(s).filter((c) => effectiveSnoozed(c, now) || effectiveSettled(c, s?.settings.prefs, now)).map((c) => c.id)])
    const next = nextAfterPark(ordered, entry.id, parked)
    return () => {
      if (next) location.hash = `#/c/${encodeURIComponent(next)}`
      else { newIn(entry.projectId); location.hash = '#/novo' }
    }
  }
  const handleRowAction = (action: ConvMenuAction, entry: ConversationEntry, until?: number) => {
    const here = entry.id === current
    const inChat = (act: (a: ConvActions) => void) => (here && convActions ? act(convActions) : onOpenThen?.(entry.id, act))
    switch (action) {
      case 'rename': return setRenamingId(entry.id)
      case 'copy-path': return copyText(entry.cwd)
      case 'copy-branch': return entry.worktree ? copyText(entry.worktree.branch) : undefined
      case 'copy-thread': return void copyThreadMarkdown(entry.id, t('side.you').replace(/:$/, ''))
      case 'copy-id': return copyText(entry.id)
      case 'new-thread-on-branch': return void newThreadOnBranch(entry)
      case 'pin': return entry.pinnedAt != null && askUnpin ? setDialog({ kind: 'unpin', entry }) : void pinConversation(entry.id, entry.pinnedAt == null)
      case 'settle': { const go = planPark(entry); return void settleConversation(entry.id, true).then((r) => r?.ok && leavesAfterPark('settle', entry.id, current, { ...entry, settledAt: Date.now() }, Date.now()) && go()) }
      case 'unsettle': return void settleConversation(entry.id, false)
      case 'auto-settle:enabled': return void setAutoSettle(entry.id, true)
      case 'auto-settle:disabled': return void setAutoSettle(entry.id, false)
      case 'regenerate-title': return void regenerateTitle(entry.id)
      case 'filter-by-project': return setProjectFilter((cur) => (cur === entry.projectId ? null : entry.projectId))
      case 'project-settings': return entry.projectId ? void (location.hash = `#/configuracoes/projetos/${encodeURIComponent(entry.projectId)}`) : undefined
      case 'unread': return void markUnread(entry.id)
      case 'snooze': return until === undefined ? undefined : (() => { const go = planPark(entry); void snoozeConversation(entry.id, until).then((r) => r?.ok && leavesAfterPark('snooze', entry.id, current, { ...entry, snoozedUntil: until }, Date.now()) && go()) })()
      case 'snooze-custom': return setDialog({ kind: 'snooze', entry })
      case 'unsnooze': return void unsnoozeConversation(entry.id)
      case 'archive': return askArchive ? setDialog({ kind: 'archive', entry }) : void archiveConversation(entry.id, true).then((r) => r?.ok && leave(entry))
      case 'delete': return askDelete ? setDialog({ kind: 'delete', entry }) : void deleteConversation(entry.id).then((r) => r?.ok && leave(entry))
      case 'make-project': return setDialog({ kind: 'make-project', entry })
      // These act on the open chat: another row's chat opens first.
      case 'open-beside': return here ? convActions?.toggleSplit() : convActions ? convActions.splitWith(entry.id) : void (location.hash = `#/c/${encodeURIComponent(entry.id)}`)
      case 'find': return inChat((a) => a.openFind())
      case 'notepad': return inChat((a) => a.openPanel('notes'))
      case 'create-skill': return inChat((a) => a.openCreateSkill())
      case 'clear': return onConvAction?.(action, entry)
    }
  }
  const handleBulkAction = (action: BulkConvMenuAction, entries: readonly ConversationEntry[]) => {
    setSelectedIds(new Set())
    setAnchorId(null)
    const leaving = new Set(entries.map((e) => e.id))
    const openEntry = entries.find((e) => e.id === current)
    const go = action === 'bulk-settle' && openEntry ? planPark(openEntry, leaving) : null
    for (const entry of entries) {
      if (action === 'bulk-pin') void pinConversation(entry.id, true)
      else if (action === 'bulk-unpin') void pinConversation(entry.id, false)
      else if (action === 'bulk-settle') void settleConversation(entry.id, true, false).then((r) => r?.ok && entry === openEntry && go?.())
      else if (action === 'bulk-regenerate-title') void regenerateTitle(entry.id)
      else if (action === 'bulk-archive') void archiveConversation(entry.id, true).then((r) => r?.ok && leave(entry, leaving))
    }
  }
  const handleRowSelectClick = (e: MouseEvent, entry: ConversationEntry): boolean => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault()
      setSelectedIds((prev) => {
        const next = new Set(prev)
        if (!next.delete(entry.id)) next.add(entry.id)
        return next
      })
      setAnchorId(entry.id)
      return true
    }
    if (e.shiftKey) {
      e.preventDefault()
      const ids = [...document.querySelectorAll<HTMLAnchorElement>('[data-testid="sidebar"] a.conv-row[href^="#/c/"]')]
        .map((a) => decodeURIComponent((a.getAttribute('href') ?? '').slice(4)))
      const fromId = anchorId ?? current ?? entry.id
      const a = ids.indexOf(fromId)
      const b = ids.indexOf(entry.id)
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a]
        setSelectedIds(new Set(ids.slice(lo, hi + 1)))
      } else {
        setSelectedIds(new Set([entry.id]))
      }
      return true
    }
    if (selectedIds.size > 0) {
      setSelectedIds(new Set())
      setAnchorId(null)
    }
    return false
  }
  const openCtx = (e: MouseEvent, entry: ConversationEntry) => {
    e.preventDefault()
    e.stopPropagation()
    if (selectedIds.size > 1 && selectedIds.has(entry.id)) {
      const entries = [...selectedIds].map((id) => convsById.get(id)).filter((c): c is ConversationEntry => !!c)
      if (entries.length > 1) {
        setCtxMenu(null)
        setBulkCtxMenu({ entries, x: e.clientX, y: e.clientY })
        return
      }
    }
    setBulkCtxMenu(null)
    setCtxMenu({ entry, x: e.clientX, y: e.clientY })
  }
  const rowCanSplit = (entry: ConversationEntry) => !current || entry.id !== current || canOpenBeside
  useEffect(() => {
    if (modalOpen) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || inEditorOrTerminal(e.target)) return
      if (!matchChord(e, 'mod+k')) return
      e.preventDefault()
      setGoing(true)
    }
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('keydown', onKey)
    }
  }, [modalOpen])
  const projectList: { id: string | null; name: string }[] = [
    ...(s?.projects ?? []).filter((p) => !p.archived).map((p) => ({ id: p.id, name: p.name })),
    { id: null, name: t('side.noProject') },
  ]
  const agentsById = new Map<string, AgentView>((s?.agents ?? []).map((a) => [a.id, a]))
  const convsById = new Map<string, ConversationEntry>((s?.conversations ?? []).map((c) => [c.id, c]))
  const allChats = filterConvsByTitle(chats(s), query)
  const noProject = projectList.at(-1)!
  const realProjects = (s?.projects ?? []).filter((p) => !p.archived).map((p) => ({ id: p.id, name: p.name }))
  // "Ordem dos projetos": by latest activity, or manual drag order (new projects append in creation order).
  const orderedRealProjects = orderProjects(realProjects, allChats, projectSort === 'updated_at' && hasClientSetting('sidebarProjectSortOrder') ? 'updated_at' : 'manual', projectOrder)
  const groups = [...orderedRealProjects, noProject]
  const activeFilter = projectFilter !== null && (projectFilter === '-' || orderedRealProjects.some((p) => p.id === projectFilter)) ? projectFilter : null
  const visibleGroups = activeFilter === null ? groups : groups.filter((g) => (g.id ?? '-') === activeFilter)

  const consumeDragged = (): boolean => {
    if (!justDraggedRef.current) return false
    justDraggedRef.current = false
    return true
  }

  const startProjectDrag = (e: ReactPointerEvent, projectId: string) => {
    if (e.button !== 0) return
    if ((e.target as Element).closest('a, input')) return
    const startX = e.clientX
    const startY = e.clientY
    let active = false
    let latestOver: string | null = null
    let latestPos: 'before' | 'after' = 'before'
    const currentIds = orderedRealProjects.map((p) => p.id!).filter(Boolean)

    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return
        active = true
        justDraggedRef.current = true
      }
      const root = treeRef.current
      if (!root) return
      let overId: string | null = null
      let pos: 'before' | 'after' = 'before'
      for (const el of root.querySelectorAll<HTMLElement>('[data-project-group-id]')) {
        const pid = el.dataset.projectGroupId
        if (!pid || pid === '-') continue
        const r = el.getBoundingClientRect()
        if (ev.clientY >= r.top && ev.clientY <= r.bottom) {
          overId = pid
          pos = ev.clientY < r.top + r.height / 2 ? 'before' : 'after'
          break
        }
      }
      latestOver = overId
      latestPos = pos
      setProjectDrag({ id: projectId, overId, pos })
    }

    const cleanup = () => {
      removeEventListener('pointermove', onMove)
      removeEventListener('pointerup', onUp)
      removeEventListener('pointercancel', onCancel)
      dragCleanupRef.current = null
    }

    const onUp = () => {
      cleanup()
      setProjectDrag(null)
      if (!active) return
      if (latestOver && latestOver !== projectId) {
        const next = reorderIds(currentIds, projectId, latestOver, latestPos)
        const before = projectOrder
        const sortBefore = projectSort
        setExtra('projectOrder', next, parseProjectOrder)
        if (projectSort === 'updated_at') void setSetting('sidebarProjectSortOrder', 'manual')
        toast({ key: 'toast.reordered', undo: () => {
          setExtra('projectOrder', [...before], parseProjectOrder)
          if (sortBefore === 'updated_at') void setSetting('sidebarProjectSortOrder', 'updated_at')
        } })
      }
      requestAnimationFrame(() => { justDraggedRef.current = false })
    }

    const onCancel = () => {
      cleanup()
      setProjectDrag(null)
      requestAnimationFrame(() => { justDraggedRef.current = false })
    }

    dragCleanupRef.current?.()
    dragCleanupRef.current = cleanup
    addEventListener('pointermove', onMove)
    addEventListener('pointerup', onUp)
    addEventListener('pointercancel', onCancel)
  }

  const dropConv = (entry: ConversationEntry, target: DropTarget) => {
    if (target.kind === 'bot') return void moveChatToBot(entry.id, target.agentId, agentsById.get(target.agentId)?.name ?? '')
    if (target.kind === 'pin') {
      const shown = [...(treeRef.current?.querySelectorAll<HTMLElement>(`[data-project-group-id="${CSS.escape(entry.projectId ?? '-')}"] a.conv-row[data-pinned="true"]`) ?? [])]
        .map((el) => convsById.get(el.dataset.convId ?? '')).filter((c): c is ConversationEntry => c?.pinnedAt != null)
      const ids = reorderIds(shown.map((c) => c.id), entry.id, target.id, target.pos)
      const order = ids.map((id) => ({ id, pinnedAt: convsById.get(id)!.pinnedAt! }))
      const reserved = new Set(allChats.filter((c) => c.projectId === entry.projectId && c.pinnedAt != null && !ids.includes(c.id)).map((c) => c.pinnedAt!))
      const plan = planPinOrder(order, entry.id, reserved)
      if (plan.length === 0) return
      const old = plan.map((p) => ({ id: p.id, at: convsById.get(p.id)!.pinnedAt! }))
      for (const p of plan) void pinConversation(p.id, true, p.at)
      toast({ key: 'toast.reordered', undo: () => { for (const p of old) void pinConversation(p.id, true, p.at) } })
      return
    }
    const to = target.projectId
    const moves = planProjectMove(entry.id, selectedIds, allChats, to)
    if (moves.length === 0) return
    setSelectedIds(new Set())
    setAnchorId(null)
    for (const m of moves) void moveConversationProject(m.id, to)
    const name = to === null ? t('side.noProject') : (realProjects.find((p) => p.id === to)?.name ?? '')
    toast({
      key: moves.length > 1 ? 'toast.movedMany' : 'toast.moved',
      vars: { name, n: moves.length },
      undo: () => { for (const m of moves) void moveConversationProject(m.id, m.from) },
    })
  }

  const startConvDrag = (e: ReactPointerEvent, entry: ConversationEntry) => {
    if (e.button !== 0 || renamingId === entry.id) return
    if ((e.target as Element).closest('button, input')) return
    const startX = e.clientX
    const startY = e.clientY
    let active = false
    let latest: DropTarget | null = null
    const many = selectedIds.has(entry.id) && selectedIds.size > 1

    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return
        active = true
        justDraggedRef.current = true
      }
      const root = treeRef.current
      let overKey: string | null = null
      if (root) {
        for (const el of root.querySelectorAll<HTMLElement>('[data-project-group-id]')) {
          const key = el.dataset.projectGroupId
          if (!key) continue
          const r = el.getBoundingClientRect()
          if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
            overKey = key
            break
          }
        }
      }
      // A pinned chat over another pinned row of its own project reorders the pins instead of moving the chat.
      let overPin: { id: string; pos: 'before' | 'after' } | null = null
      if (root && entry.pinnedAt != null && !many && overKey === (entry.projectId ?? '-')) {
        for (const el of root.querySelectorAll<HTMLElement>(`[data-project-group-id="${CSS.escape(overKey)}"] a.conv-row[data-pinned="true"]`)) {
          const r = el.getBoundingClientRect()
          if (ev.clientY < r.top || ev.clientY > r.bottom) continue
          const id = el.dataset.convId
          if (id && id !== entry.id) overPin = { id, pos: ev.clientY < r.top + r.height / 2 ? 'before' : 'after' }
          break
        }
      }
      // A single chat over another bot's group hands the chat to that bot.
      const overBotId = many ? undefined : document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-drop-bot]')?.dataset.dropBot
      const overBot = overBotId && overBotId !== entry.agentId ? overBotId : null
      latest = overBot ? { kind: 'bot', agentId: overBot } : overPin ? { kind: 'pin', ...overPin } : overKey !== null ? { kind: 'project', projectId: overKey === '-' ? null : overKey } : null
      setConvDrag({
        id: entry.id,
        title: many ? t('side.dragMany', { n: selectedIds.size }) : entry.title || t('chat.newTitle'),
        fromProjectId: entry.projectId,
        overKey: overPin || overBot ? null : overKey,
        overBot,
        overPin,
        x: ev.clientX,
        y: ev.clientY,
      })
    }

    const cleanup = () => {
      removeEventListener('pointermove', onMove)
      removeEventListener('pointerup', onUp)
      removeEventListener('pointercancel', onCancel)
      dragCleanupRef.current = null
    }

    const onUp = () => {
      cleanup()
      setConvDrag(null)
      if (!active) return
      if (latest) dropConv(entry, latest)
      requestAnimationFrame(() => { justDraggedRef.current = false })
    }

    const onCancel = () => {
      cleanup()
      setConvDrag(null)
      requestAnimationFrame(() => { justDraggedRef.current = false })
    }

    dragCleanupRef.current?.()
    dragCleanupRef.current = cleanup
    addEventListener('pointermove', onMove)
    addEventListener('pointerup', onUp)
    addEventListener('pointercancel', onCancel)
  }
  // Snoozed and settled chats leave the project's main list for a folded row at its end (a project with chats never looks
  // empty); chats without a project get their own folded sections below the tree. Those of a project taken off the list leave with it.
  const now = Date.now()
  const prefs = s?.settings.prefs
  const away = (c: ConversationEntry) => !parseChannel(c.channel)
  const snoozedChats = allChats.filter((c) => away(c) && effectiveSnoozed(c, now)).sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0))
  const settledChats = allChats.filter((c) => away(c) && effectiveSettled(c, prefs, now)).sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
  const awayIds = new Set([...snoozedChats, ...settledChats].map((c) => c.id))
  const loose = (c: ConversationEntry) => c.projectId === null || !s?.projects.some((p) => p.id === c.projectId)
  const awayKinds = [['snoozed', snoozedChats], ['settled', settledChats]] as const
  const nextWake = snoozedChats.length ? Math.min(...snoozedChats.map((c) => c.snoozedUntil ?? Infinity)) : Infinity
  const currentEntry = current ? allChats.find((c) => c.id === current) : undefined
  const titleState = currentEntry ? (currentEntry.pendingAttention > 0 ? t('side.waiting') : currentEntry.activeTurn ? t('side.working') : '') : ''
  const windowTitle = readerTitle && currentEntry ? `${titleState ? `${titleState}: ` : ''}${currentEntry.title || t('chat.newTitle')}` : null
  useEffect(() => {
    if (windowTitle === null) return
    const before = document.title
    document.title = windowTitle
    return () => void (document.title = before)
  }, [windowTitle])
  const [, wake] = useState(0)
  useEffect(() => {
    if (!Number.isFinite(nextWake)) return
    const id = setTimeout(() => wake((n) => n + 1), Math.min(Math.max(nextWake - Date.now(), 0) + 500, 2 ** 31 - 1))
    return () => clearTimeout(id)
  }, [nextWake])
  const [awayOpen, setAwayOpen] = useState<Record<string, boolean>>({})
  const awayRow = (kind: 'snoozed' | 'settled', c: ConversationEntry) => (
    <Row
      key={c.id}
      c={c}
      active={c.id === current}
      badge={kind === 'snoozed' && c.snoozedUntil ? t('side.wakes', { when: formatClock(c.snoozedUntil, lang) }) : undefined}
      onPick={side.close}
      selected={selectedIds.has(c.id)}
      onSelectClick={handleRowSelectClick}
      isProjectFiltered={activeFilter !== null && activeFilter === c.projectId}
      renaming={renamingId === c.id}
      onRenameDone={() => setRenamingId(null)}
      onAction={handleRowAction}
      onContext={openCtx}
      canOpenBeside={rowCanSplit(c)}
    />
  )
  const newIn = (id: string | null) => (setScope(id), side.close())
  const toggleBot = (botKey: string, next: boolean) => setBotToggles((prev) => ({ ...prev, [botKey]: next }))

  /** A named place of the bottom row; the gear alone may lose its word (narrow sidebar), so it keeps a title. */
  const foot = (testid: string, href: string, label: Key, icon: ReactNode, on: boolean) => (
    <a className="foot-item" data-testid={testid} href={href} title={t(label)} aria-label={t(label)} aria-current={on ? 'page' : undefined} onClick={side.close}>
      {icon}<span>{t(label)}</span>
    </a>
  )
  return (
    <aside className="col sidebar" data-testid="sidebar" data-open={side.open || undefined}>
      <header className="top" data-stage={stage.variant ?? undefined}>
        {stage.variant && <StageBackdrop variant={stage.variant} />}
        <a className="side-brand-link" href="#/" aria-label="OpenWizard" onClick={side.close}>
          <WizardMark className="side-logo" size={18} />
          <span className="side-brand">OpenWizard</span>
        </a>
        <div className="side-history">
          <button type="button" className="icon-btn side-hist-btn" data-testid="nav-back" aria-label={t('side.back')} title={t('side.back')} onClick={() => history.back()}>
            <BackIcon size={14} />
          </button>
          <button type="button" className="icon-btn side-hist-btn" data-testid="nav-forward" aria-label={t('side.forward')} title={t('side.forward')} onClick={() => history.forward()}>
            <ForwardIcon size={14} />
          </button>
        </div>
        {stage.pill && <span className="stage-pill" data-testid="stage-pill" data-environment-identification="pill">{stage.pill}</span>}
        <div className="side-top-end">
          {window.desktop?.envs && <EnvSwitcher compact />}
          {side.closeButton}
        </div>
      </header>
      <div className="body side-body">
        <div className="side-search-row">
          <div className="side-search-btn">
            <button ref={gotoBtn} type="button" className="side-search-goto" data-testid="ctrlk" aria-label={`${t('side.search')} (${modKey}+K)`}
              title={`${t('side.search')} (${modKey}+K)`} onClick={() => setGoing(true)}>
              <SearchIcon size={15} />
            </button>
            <input className="side-search-label" data-testid="side-search" type="search" value={query} placeholder={t('side.searchChats')}
              aria-label={t('side.searchChats')} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery('')} />
          </div>
          <div className="side-search-actions">
            <Pop
              className={activeFilter !== null ? 'icon-btn side-act-btn is-filtered' : 'icon-btn side-act-btn'}
              testid="side-filter"
              align="right"
              width={224}
              label={t('side.filterProjects')}
              title={t('side.filterProjects')}
              button={<ListFilterIcon size={15} />}
            >
              {(close) => (
                <div className="menu" role="menu" aria-label={t('side.filterProjects')}>
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitemradio"
                    aria-checked={activeFilter === null}
                    data-testid="side-filter-all"
                    onClick={() => (setProjectFilter(null), close())}
                  >
                    <span className="menu-check" aria-hidden="true">{activeFilter === null && <CheckIcon size={13} />}</span>
                    <span>{t('side.allProjects')}</span>
                  </button>
                  {groups.map((g) => {
                    const k = g.id ?? '-'
                    const selected = activeFilter === k
                    return (
                      <button
                        key={k}
                        type="button"
                        className="menu-item"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => (setProjectFilter(k), close())}
                      >
                        <span className="menu-check" aria-hidden="true">{selected && <CheckIcon size={13} />}</span>
                        {g.id !== null ? <ProjectMonogram name={g.name} customIcon={projectMeta[g.id]?.icon} size={14} /> : <NoProjectIcon size={14} />}
                        <span className="side-filter-name">{g.name}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </Pop>
            <a className="icon-btn side-act-btn new-chat" data-testid="new-chat" href="#/novo" aria-label={t('side.newChat')} title={t('side.newChat')} onClick={(e) => (e.preventDefault(), startNewThread(currentEntry), side.close())}>
              <SquarePenIcon size={15} />
            </a>
          </div>
        </div>
        {going && (
          <GoTo
            s={s}
            current={current}
            convActions={convActions}
            onOpenThen={onOpenThen}
            onClose={(refocus) => {
              setGoing(false)
              if (refocus) requestAnimationFrame(() => gotoBtn.current?.focus())
            }}
            onPick={side.close}
          />
        )}
        <div className="side-projects-head">
          <span className="side-projects-label">{t('side.projects')}</span>
          {activeFilter !== null && (
            <button type="button" className="side-filter-clear" data-testid="sidebar-filter-clear" onClick={() => setProjectFilter(null)}>
              {t('conv.menu.showAllProjects')}
            </button>
          )}
          <div className="side-projects-actions">
            {!s?.caller?.guest && <SidePlus onPick={side.close} />}
            <Pop
              className="icon-btn side-projects-more"
              testid="side-projects-menu"
              align="right"
              width={220}
              label={t('side.projectOptions')}
              title={t('side.projectOptions')}
              button={<MoreIcon size={14} />}
            >
              {(close) => {
                const byActivity = projectSort === 'updated_at' && hasClientSetting('sidebarProjectSortOrder')
                return (
                  <div className="menu" role="menu" aria-label={t('side.projectOptions')}>
                    <button
                      type="button"
                      className="menu-item"
                      role="menuitemradio"
                      aria-checked={!byActivity}
                      onClick={() => (void setSetting('sidebarProjectSortOrder', 'manual'), close())}
                    >
                      <span className="menu-check" aria-hidden="true">{!byActivity && <CheckIcon size={13} />}</span>
                      <span>{t('side.sortManual')}</span>
                    </button>
                    <button
                      type="button"
                      className="menu-item"
                      role="menuitemradio"
                      aria-checked={byActivity}
                      onClick={() => (void setSetting('sidebarProjectSortOrder', 'updated_at'), close())}
                    >
                      <span className="menu-check" aria-hidden="true">{byActivity && <CheckIcon size={13} />}</span>
                      <span>{t('side.sortActivity')}</span>
                    </button>
                    <div className="env-sep" role="separator" />
                    <button type="button" className="menu-item" role="menuitem" onClick={() => (setAllFolded([]), close())}>
                      <span>{t('side.expandAll')}</span>
                    </button>
                    <button type="button" className="menu-item" role="menuitem" onClick={() => (setAllFolded(groups.map((g) => g.id ?? '-')), close())}>
                      <span>{t('side.collapseAll')}</span>
                    </button>
                    <div className="env-sep" role="separator" />
                    <a className="menu-item" role="menuitem" href="#/configuracoes/projetos" onClick={() => (close(), side.close())}>
                      <span>{t('side.manageProjects')}</span>
                    </a>
                  </div>
                )
              }}
            </Pop>
          </div>
        </div>
        <nav ref={treeRef} className="tree" aria-label={t('rail.chats')}>
          {visibleGroups.map((g) => {
            const projectChats = allChats.filter((c) => c.projectId === g.id && !awayIds.has(c.id))
            const projectChatIds = new Set(projectChats.map((c) => c.id))
            const channels: ChannelRowData[] = []
            const botMap = new Map<string, BotGroupData>()
            const plainWorkers = new Map<string, ConversationEntry[]>()
            const items: ProjectItem[] = []
            const visibleConvs: ConversationEntry[] = []
            for (const c of projectChats) {
              const ch = parseChannel(c.channel)
              const isChannelLeader = Array.isArray(ch?.members)
              const memberOf = typeof ch?.of === 'string' ? ch.of : null
              const workerOf = typeof ch?.worker_of === 'string' && ch.worker_of ? ch.worker_of : null
              const parentConv = workerOf !== null ? convsById.get(workerOf) : undefined
              if (workerOf !== null && parentConv?.archived) continue
              if (isChannelLeader) {
                visibleConvs.push(c)
                channels.push({ kind: 'channel', conv: c, sortAt: c.lastMessageAt ?? 0 })
                continue
              }
              if (memberOf !== null) continue
              const agent = agentsById.get(c.agentId)
              if (workerOf !== null) {
                // Like production: a worker is never a row of its own. It nests under its parent row when that row is listed
                // here (a plain row, or the same bot's group); otherwise (parent settled, snoozed, a channel's, elsewhere or
                // gone) it stays hidden and is reached from the parent's agent tree.
                const parentCh = parentConv ? parseChannel(parentConv.channel) : null
                const parentIsBot = !!(parentConv && parsePersona(agentsById.get(parentConv.agentId)?.persona))
                if (!parentConv || !projectChatIds.has(workerOf) || Array.isArray(parentCh?.members) || typeof parentCh?.of === 'string') continue
                if (parentIsBot) {
                  if (parentConv.agentId !== c.agentId || !parsePersona(agent?.persona)) continue
                  // falls through: the bot group below nests it under its parent chat
                } else {
                  visibleConvs.push(c)
                  const list = plainWorkers.get(workerOf)
                  if (list) list.push(c)
                  else plainWorkers.set(workerOf, [c])
                  continue
                }
              }
              const persona = parsePersona(agent?.persona)
              if (agent && persona && !agent.archived) {
                // Only the bot's own direct chats group here; its channel work stays under the channel (members are skipped above)
                visibleConvs.push(c)
                const at = c.lastMessageAt ?? 0
                const existing = botMap.get(agent.id)
                if (existing) {
                  existing.convs.push(c)
                  if (at > existing.sortAt) existing.sortAt = at
                } else {
                  const entry: BotGroupData = { kind: 'bot', agent, persona, convs: [c], sortAt: at }
                  botMap.set(agent.id, entry)
                  items.push(entry)
                }
              } else {
                visibleConvs.push(c)
                items.push({ kind: 'conv', conv: c, workers: [], sortAt: c.lastMessageAt ?? 0 })
              }
            }
            for (const item of items) {
              if (item.kind !== 'conv') continue
              const ws = plainWorkers.get(item.conv.id)
              if (!ws?.length) continue
              ws.sort(compareConvOrder)
              item.workers = ws
              for (const w of ws) {
                const at = w.lastMessageAt ?? 0
                if (at > item.sortAt) item.sortAt = at
              }
            }
            const itemPin = (it: ProjectItem): number | null => {
              if (it.kind === 'conv') return it.conv.pinnedAt ?? null
              let best: number | null = null
              for (const c of it.convs) {
                if (c.pinnedAt != null && (best === null || c.pinnedAt > best)) best = c.pinnedAt
              }
              return best
            }
            channels.sort((a, b) => compareConvOrder(a.conv, b.conv))
            items.sort((a, b) => {
              const ap = itemPin(a)
              const bp = itemPin(b)
              if (ap !== null && bp === null) return -1
              if (ap === null && bp !== null) return 1
              if (ap !== null && bp !== null && ap !== bp) return bp - ap
              return b.sortAt - a.sortAt
            })
            const hasEntries = channels.length > 0 || items.length > 0
            const key = g.id ?? '-'
            const awayHere: (readonly ['snoozed' | 'settled', ConversationEntry[]])[] = g.id === null ? [] : awayKinds.map(([kind, list]) => [kind, list.filter((c) => c.projectId === g.id)] as const).filter(([, list]) => list.length > 0)
            if ((query.trim() ? !awayHere.length : g.id === null && groups.length > 1) && !hasEntries) return null
            const open = !!query.trim() || !folded.has(key) || visibleConvs.some((c) => c.id === current) || awayHere.some(([, list]) => list.some((c) => c.id === current))
            const chatCount = listed(visibleConvs).length
            const attn = visibleConvs.reduce((n, c) => n + c.pendingAttention, 0)
            const hasFailed = visibleConvs.some((c) => c.lastTurn === 'failed')
            const hasWorking = visibleConvs.some((c) => !!c.activeTurn && ACTIVE_TURN_STATES.has(c.activeTurn.state))
            const hasUnread = visibleConvs.some((c) => c.unread > 0)
            const folderDot = attn > 0 ? 'attention' : hasFailed ? 'failed' : hasWorking ? 'working' : hasUnread ? 'unread' : null
            const isDropTarget = !!convDrag && convDrag.overKey === key && (g.id ?? null) !== convDrag.fromProjectId
            return (
              <div
                key={key}
                className="group"
                data-testid="project-group"
                data-project-group-id={key}
                data-dragging={g.id !== null && projectDrag?.id === g.id ? 'true' : undefined}
                data-drop-pos={g.id !== null && projectDrag?.overId === g.id ? projectDrag.pos : undefined}
                data-drop-target={isDropTarget ? 'true' : undefined}
              >
                <div
                  className="group-head"
                  onContextMenu={g.id !== null ? (e) => {
                    e.preventDefault()
                    setBotCtx(null)
                    setCtxMenu(null)
                    setBulkCtxMenu(null)
                    setProjCtx({ id: g.id!, name: g.name, x: e.clientX, y: e.clientY })
                  } : undefined}
                >
                  <button
                    type="button"
                    className="group-btn"
                    aria-expanded={open}
                    onPointerDown={g.id !== null ? (e) => startProjectDrag(e, g.id!) : undefined}
                    onClick={() => {
                      if (consumeDragged()) return
                      toggle(key)
                    }}
                  >
                    {g.id !== null
                      ? <ProjectMonogram name={g.name} customIcon={projectMeta[g.id]?.icon} size={16} />
                      : <NoProjectIcon size={16} />}
                    <span className="group-name">{g.name}</span>
                    {!open && folderDot && (
                      <span
                        className="folder-dot"
                        data-state={folderDot}
                        role={attn > 0 ? 'img' : undefined}
                        aria-hidden={attn > 0 ? undefined : true}
                        aria-label={attn > 0 ? `${t('side.waiting')}: ${attn}` : undefined}
                      />
                    )}
                    {!open && chatCount > 0 && (
                      <span className="group-count" aria-label={t('side.folderCount', { n: chatCount })}>
                        {chatCount}
                      </span>
                    )}
                    <ChevronDownIcon size={12} />
                  </button>
                  <a className="icon-btn group-new" href="#/novo" aria-label={t('side.newIn', { project: g.name })} title={t('side.newIn', { project: g.name })} onClick={() => newIn(g.id)}>
                    <SquarePenIcon size={13} />
                  </a>
                </div>
                {open && (hasEntries ? (() => {
                  const pinnedItems = items.filter((it) => itemPin(it) !== null)
                  const unpinnedItems = items.filter((it) => itemPin(it) === null)
                  const maxVisible = Math.max(PROJECT_ROW_LIMIT, pinnedItems.length)
                  const hasOverflow = items.length > maxVisible
                  const isExpanded = !!expandedProjects[key]
                  const limit = Math.max(0, maxVisible - pinnedItems.length)
                  const slicedUnpinned = isExpanded ? unpinnedItems : unpinnedItems.slice(0, limit)
                  const activeHidden = !isExpanded && current
                    ? unpinnedItems.slice(limit).find((it) => (it.kind === 'bot' ? it.convs.some((c) => c.id === current) : it.conv.id === current || it.workers.some((w) => w.id === current)))
                    : undefined
                  const visibleUnpinned = activeHidden ? [...slicedUnpinned, activeHidden] : slicedUnpinned
                  const renderItem = (item: ProjectItem) =>
                    item.kind === 'bot' ? (
                      <BotGroup
                        key={`bot:${item.agent.id}`}
                        agent={item.agent}
                        persona={item.persona}
                        convs={item.convs}
                        isLeader={isTeamLeader(teamForProject(item.convs[0]?.projectId ?? null), item.agent.id)}
                        dropTarget={convDrag?.overBot === item.agent.id}
                        onBotContext={(e) => {
                          e.preventDefault()
                          setBotCtx({ agent: item.agent, projectId: item.convs[0]?.projectId ?? null, x: e.clientX, y: e.clientY })
                        }}
                        current={current}
                        selectedIds={selectedIds}
                        onSelectClick={handleRowSelectClick}
                        activeFilter={activeFilter}
                        toggled={botToggles[`${key}:${item.agent.id}`]}
                        onToggle={(next) => toggleBot(`${key}:${item.agent.id}`, next)}
                        onPick={side.close}
                        renamingId={renamingId}
                        onRenameDone={() => setRenamingId(null)}
                        onAction={handleRowAction}
                        onContext={openCtx}
                        rowCanSplit={rowCanSplit}
                      />
                    ) : item.workers.length > 0 ? (
                      <div key={item.conv.id} className="conv-branch">
                        <Row
                          c={item.conv}
                          active={item.conv.id === current}
                          selected={selectedIds.has(item.conv.id)}
                          onSelectClick={handleRowSelectClick}
                          isProjectFiltered={activeFilter !== null && activeFilter === item.conv.projectId}
                          onPick={side.close}
                          renaming={renamingId === item.conv.id}
                          onRenameDone={() => setRenamingId(null)}
                          onAction={handleRowAction}
                          onContext={openCtx}
                          canOpenBeside={rowCanSplit(item.conv)}
                          onDragStart={startConvDrag}
                          consumeDragged={consumeDragged}
                          dragging={convDrag?.id === item.conv.id}
                          dropPos={convDrag?.overPin?.id === item.conv.id ? convDrag.overPin.pos : undefined}
                        />
                        <div className="worker-children">
                          {item.workers.map((w) => (
                            <WorkerRow
                              key={w.id}
                              c={w}
                              active={w.id === current}
                              selected={selectedIds.has(w.id)}
                              onSelectClick={handleRowSelectClick}
                              isProjectFiltered={activeFilter !== null && activeFilter === w.projectId}
                              onPick={side.close}
                              renaming={renamingId === w.id}
                              onRenameDone={() => setRenamingId(null)}
                              onAction={handleRowAction}
                              onContext={openCtx}
                              canOpenBeside={rowCanSplit(w)}
                            />
                          ))}
                        </div>
                      </div>
                    ) : (
                      <Row
                        key={item.conv.id}
                        c={item.conv}
                        active={item.conv.id === current}
                        selected={selectedIds.has(item.conv.id)}
                        onSelectClick={handleRowSelectClick}
                        isProjectFiltered={activeFilter !== null && activeFilter === item.conv.projectId}
                        onPick={side.close}
                        renaming={renamingId === item.conv.id}
                        onRenameDone={() => setRenamingId(null)}
                        onAction={handleRowAction}
                        onContext={openCtx}
                        canOpenBeside={rowCanSplit(item.conv)}
                        onDragStart={startConvDrag}
                        consumeDragged={consumeDragged}
                        dragging={convDrag?.id === item.conv.id}
                        dropPos={convDrag?.overPin?.id === item.conv.id ? convDrag.overPin.pos : undefined}
                      />
                    )
                  return (
                    <>
                      {(channels.length > 0 || pinnedItems.length > 0) && (
                        <div className="group-rows">
                          {channels.map((chItem) => (
                            <ChannelRow
                              key={chItem.conv.id}
                              c={chItem.conv}
                              active={chItem.conv.id === current}
                              isProjectFiltered={activeFilter !== null && activeFilter === chItem.conv.projectId}
                              agentsById={agentsById}
                              convsById={convsById}
                              onPick={side.close}
                              renaming={renamingId === chItem.conv.id}
                              onRenameDone={() => setRenamingId(null)}
                              onAction={handleRowAction}
                              onContext={openCtx}
                              canOpenBeside={rowCanSplit(chItem.conv)}
                            />
                          ))}
                          {pinnedItems.map(renderItem)}
                        </div>
                      )}
                      {/* One list, newest first, as in production (no Hoje/Ontem headings). */}
                      {visibleUnpinned.length > 0 && <div className="group-rows">{visibleUnpinned.map(renderItem)}</div>}
                      {hasOverflow && (
                        <button
                          type="button"
                          className="group-more"
                          data-testid="project-show-all"
                          aria-expanded={isExpanded}
                          onClick={() => setExpandedProjects((prev) => ({ ...prev, [key]: !isExpanded }))}
                        >
                          {isExpanded ? t('common.showLess') : t('side.showAll', { n: items.length })}
                        </button>
                      )}
                    </>
                  )
                })() : awayHere.length === 0 && <a className="group-empty" href="#/novo" onClick={() => newIn(g.id)}>{t('side.empty')}</a>)}
                {open && awayHere.map(([kind, list]) => {
                  const k = `${key}:${kind}`
                  const shown = !!query.trim() || awayOpen[k] || list.some((c) => c.id === current)
                  return (
                    <div key={kind} className="group-away" data-testid={`project-${kind}`}>
                      {/* Settled chats fold into production's "N em espera" pill; snoozed keep their labelled row. */}
                      {kind === 'settled' ? (
                        <button type="button" className="standby-pill" data-testid={`project-${kind}-toggle`} aria-expanded={shown}
                          onClick={() => setAwayOpen((o) => ({ ...o, [k]: !shown }))}>
                          <span>{t('side.standby', { n: list.length })}</span>
                          {shown ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                        </button>
                      ) : (
                        <button type="button" className="group-more" data-testid={`project-${kind}-toggle`} aria-expanded={shown}
                          onClick={() => setAwayOpen((o) => ({ ...o, [k]: !shown }))}>
                          <ChevronRightIcon size={12} />
                          <span>{t(`side.${kind}`)}</span>
                          <span className="group-count">{list.length}</span>
                        </button>
                      )}
                      {shown && <div className="group-rows">{list.map((c) => awayRow(kind, c))}</div>}
                    </div>
                  )
                })}
              </div>
            )
          })}
          {!!query.trim() && allChats.length === 0 && <p className="group-empty" data-testid="side-no-match" role="status">{t('side.goToNone')}</p>}
          {awayKinds.map(([kind, all]) => {
            const list = all.filter(loose)
            if (list.length === 0) return null
            const shown = !!query.trim() || awayOpen[kind] || list.some((c) => c.id === current)
            return (
              <div key={kind} className="group" data-testid={`side-${kind}`}>
                <div className="group-head">
                  <button type="button" className="group-btn" aria-expanded={shown} onClick={() => setAwayOpen((o) => ({ ...o, [kind]: !shown }))}>
                    <span className="group-name">{t(`side.${kind}`)}</span>
                    <span className="group-count">{list.length}</span>
                    <ChevronDownIcon size={12} />
                  </button>
                </div>
                {shown && list.map((c) => awayRow(kind, c))}
              </div>
            )
          })}
        </nav>
        <SharedWithMe onPick={side.close} />
      </div>
      {!s?.caller?.guest && <JoinDialogHost />}
      <ProviderStatusStrip onNavigate={side.close} />
      <UpdatePill />
      <nav className="side-foot" aria-label={t('rail.chats')} data-testid="side-foot">
        {botsOn && foot('nav-bots', '#/bots', 'bots.title', <BotIcon size={17} />, page === 'bots')}
        {foot('nav-routines', '#/rotinas', 'rail.routines', <RoutinesIcon size={17} />, page === 'routines')}
        {foot('nav-brain', '#/cerebro', 'rail.brainShort', <BrainIcon size={17} />, page === 'brain')}
        <Pop className={page === 'usage' || page === 'prs' || page === 'team' ? 'foot-item on' : 'foot-item'} popClassName="more-pop" testid="nav-more" align="left" up width={268}
          button={<><MoreIcon size={17} /><span>{t('rail.more')}</span></>}>
          {(close) => <MoreMenu page={page} onPick={() => (close(), side.close())} />}
        </Pop>
        {foot('side-settings', '#/configuracoes/geral', 'rail.settings', <SettingsIcon size={17} />, false)}
      </nav>
      {convDrag && (
        <div
          className="drag-ghost"
          style={{ left: convDrag.x + 12, top: convDrag.y + 12 }}
          aria-hidden="true"
        >
          {convDrag.title}
        </div>
      )}
      <Resizer cssVar="--side-w" grows="right" min={200} max={420} label={t('side.resize')} />
      {dialog?.kind === 'delete' && (
        <DeleteConvDialog entry={dialog.entry} routines={s?.routines ?? []} onClose={() => setDialog(null)}
          onConfirm={async () => { const r = await deleteConversation(dialog.entry.id); if (r?.ok) leave(dialog.entry) }} />
      )}
      {dialog?.kind === 'make-project' && <MakeProjectDialog entry={dialog.entry} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'snooze' && <SnoozeDialog entry={dialog.entry} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'unpin' && (
        <ConfirmDialog testid="confirm-unpin" title={t('conv.confirm.unpin')} body={t('conv.confirm.unpinBody', { title: dialog.entry.title || t('chat.newTitle') })}
          confirm={t('conv.confirm.unpinDo')} onClose={() => setDialog(null)} onConfirm={() => pinConversation(dialog.entry.id, false)} />
      )}
      {dialog?.kind === 'archive' && (
        <ConfirmDialog testid="confirm-archive" title={t('conv.confirm.archive')} body={t('conv.confirm.archiveBody', { title: dialog.entry.title || t('chat.newTitle') })}
          confirm={t('conv.confirm.archiveDo')} onClose={() => setDialog(null)}
          onConfirm={async () => { const r = await archiveConversation(dialog.entry.id, true); if (r?.ok) leave(dialog.entry) }} />
      )}
      {ctxMenu && (
        <ConvContextMenu
          entry={ctxMenu.entry}
          x={ctxMenu.x}
          y={ctxMenu.y}
          canOpenBeside={rowCanSplit(ctxMenu.entry)}
          isProjectFiltered={activeFilter !== null && activeFilter === ctxMenu.entry.projectId}
          onAction={handleRowAction}
          onClose={() => setCtxMenu(null)}
        />
      )}
      {bulkCtxMenu && (
        <BulkConvContextMenu
          entries={bulkCtxMenu.entries}
          x={bulkCtxMenu.x}
          y={bulkCtxMenu.y}
          onAction={handleBulkAction}
          onClose={() => setBulkCtxMenu(null)}
        />
      )}
      {projCtx && (() => {
        const left = Math.max(8, Math.min(projCtx.x, innerWidth - 240))
        const top = Math.max(8, Math.min(projCtx.y, innerHeight - 100))
        return (
          <div
            className="panel-ctx menu"
            role="menu"
            data-testid="project-ctx-menu"
            style={{ left, top }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              data-testid="project-ctx-new-chat"
              onClick={() => {
                const { id } = projCtx
                setProjCtx(null)
                newIn(id)
                location.hash = '#/novo'
              }}
            >
              <SquarePenIcon size={14} />
              <span className="menu-label">{t('side.newChat')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              data-testid="project-ctx-create-bot"
              onClick={() => {
                const { id, name } = projCtx
                setProjCtx(null)
                setScope(id)
                startBotsAction('new-bot', { projectId: id, suggestedName: `${name} Bot` })
              }}
            >
              <BotIcon size={14} />
              <span className="menu-label">{t('side.createProjectBot')}</span>
            </button>
          </div>
        )
      })()}
      {botCtx && (() => {
        const isLeader = isTeamLeader(teamForProject(botCtx.projectId), botCtx.agent.id)
        const left = Math.max(8, Math.min(botCtx.x, innerWidth - 220))
        const top = Math.max(8, Math.min(botCtx.y, innerHeight - 80))
        return (
          <div
            className="panel-ctx menu"
            role="menu"
            data-testid="bot-ctx-menu"
            style={{ left, top }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {isLeader ? (
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                data-testid="bot-ctx-unset-leader"
                onClick={() => {
                  const { agent, projectId } = botCtx
                  setBotCtx(null)
                  unsetBotLeader(agent, projectId)
                }}
              >
                <span className="menu-label">{t('teamPage.unsetLeader')}</span>
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                data-testid="bot-ctx-make-leader"
                onClick={() => {
                  const { agent, projectId } = botCtx
                  setBotCtx(null)
                  requestBotLeader(agent, projectId)
                }}
              >
                <span className="menu-label">{t('teamPage.makeLeader')}</span>
              </button>
            )}
            {botCtx.projectId !== null && (
              <>
                <div className="menu-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  data-testid="bot-ctx-remove-from-project"
                  onClick={() => {
                    const { agent, projectId } = botCtx
                    setBotCtx(null)
                    if (projectId !== null && confirm(t('bots.deleteAsk', { name: agent.name }))) void deleteBot(s?.projects ?? [], agent.id)
                  }}
                >
                  <span className="menu-label">{t('side.bot.removeFromProject')}</span>
                </button>
              </>
            )}
          </div>
        )
      })()}
      {leaderConfirm && (
        <ConfirmDialog
          testid="confirm-leader"
          title={t('teamPage.confirmLeaderTitle')}
          body={t('teamPage.confirmLeaderBody', { next: leaderConfirm.agent.name, current: leaderConfirm.currentName })}
          confirm={t('teamPage.confirmLeaderDo')}
          onClose={() => setLeaderConfirm(null)}
          onConfirm={() => {
            const cur = teamForProject(leaderConfirm.projectId)
            saveTeam(leaderConfirm.projectId, setTeamLeader(cur, { agentId: leaderConfirm.agent.id, name: leaderConfirm.agent.name }))
          }}
        />
      )}
    </aside>
  )
}

export type Status = 'waiting' | 'working' | 'failed' | 'resting'

/** A ring with the state inside: done ✓, working •, waiting !, failed ×, resting empty. Static: no spinner repainting the GPU. */
export function StatusMark({ status, label }: { status: Status | 'done' | null; label?: string }) {
  if (!status) return <span className="status-mark" aria-hidden="true" />
  const inner = { done: <path d="m8.5 12.2 2.4 2.3 4.6-4.8" />, working: <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />,
    waiting: <path d="M12 8v4.5M12 15.6v.2" />, failed: <path d="m9.5 9.5 5 5m0-5-5 5" />, resting: null }[status]
  return (
    <svg className="status-mark" data-status={status} width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {status === 'working' ? <circle className="status-arc" cx="12" cy="12" r="8.5" strokeDasharray="14 40" /> : <circle cx="12" cy="12" r="8.5" />}
      {inner}
    </svg>
  )
}

/** Short relative time: "agora", "5m", "3h", "6d", then a date. Refreshes whenever the state does (no timer). */
export function ago(at: number, now: number, lang: string): string {
  const m = Math.floor((now - at) / 60_000)
  if (m < 1) return lang.startsWith('pt') ? 'agora' : 'now'
  if (m < 60) return `${m}m`
  if (m < 60 * 24) return `${Math.floor(m / 60)}h`
  if (m < 60 * 24 * 7) return `${Math.floor(m / 1440)}d`
  return new Date(at).toLocaleDateString(lang, { day: 'numeric', month: 'short' })
}

type PrState = 'open' | 'merged' | 'closed'
const PR_STATE_KEYS = { open: 'pr.state.OPEN', merged: 'pr.state.MERGED', closed: 'pr.state.CLOSED' } as const
function prStateOf(state: string | null): PrState | null {
  const s = state?.toLowerCase()
  return s === 'open' || s === 'merged' || s === 'closed' ? s : null
}
const openExternal = (url: string): void => void (/^https:\/\//.test(url) && window.open(url, '_blank', 'noopener,noreferrer'))

function RowPrs({ convId, prs }: { convId: string; prs: ConversationPrView[] }) {
  const t = useT()
  return (
    <Pop
      className="row-prs"
      testid="row-prs"
      align="left"
      width={280}
      stop
      label={t('side.prs', { n: prs.length })}
      button={<><PullRequestIcon size={12} /><span>{prs.length}</span></>}
    >
      {(close) => <RowPrsList convId={convId} prs={prs} close={close} />}
    </Pop>
  )
}

function RowPrsList({ convId, prs, close }: { convId: string; prs: ConversationPrView[]; close(): void }) {
  const t = useT()
  const called = useRef(false)
  useEffect(() => {
    if (called.current) return
    called.current = true
    void refreshPrs(convId)
  }, [convId])
  return (
    <div className="pr-pop" data-testid="row-prs-pop">
      {prs.map((pr) => {
        const st = prStateOf(pr.state)
        const stateLabel = st ? t(PR_STATE_KEYS[st]) : undefined
        const text = pr.title || pr.repo
        const tip = pr.title ? `#${pr.number} ${pr.title} (${pr.repo})` : `#${pr.number} ${pr.repo}`
        return (
          <button
            key={pr.url}
            type="button"
            className="pr-item"
            title={tip}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              if (!openPullTab(convId, pr.url)) openExternal(pr.url)
              close()
            }}
          >
            {st && <span className="pr-dot" data-state={st} aria-label={stateLabel} title={stateLabel} />}
            <span className="pr-num">#{pr.number}</span>{' '}
            <span className="pr-title">{text}</span>
          </button>
        )
      })}
    </div>
  )
}

function RowMoreButton({
  entry,
  canOpenBeside,
  isProjectFiltered,
  onAction,
  onOpenChange,
}: {
  entry: ConversationEntry
  canOpenBeside?: boolean
  isProjectFiltered?: boolean
  onAction(action: ConvMenuAction, entry: ConversationEntry, until?: number): void
  onOpenChange(open: boolean): void
}) {
  const t = useT()
  return (
    <Pop
      className="icon-btn row-more"
      testid="conv-menu"
      align="left"
      width={228}
      stop
      label={t('conv.menu.more')}
      button={<MoreIcon size={14} />}
      onOpenChange={onOpenChange}
    >
      {(close) => (
        <ConvActionMenuItems entry={entry} canOpenBeside={canOpenBeside} isProjectFiltered={isProjectFiltered} onAction={onAction} close={close} />
      )}
    </Pop>
  )
}

function InlineRename({
  entry,
  initial,
  onDone,
}: {
  entry: ConversationEntry
  initial: string
  onDone(): void
}) {
  const t = useT()
  const [val, setVal] = useState(initial)
  const inputRef = useRef<HTMLInputElement>(null)
  const settled = useRef(false)
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])
  const cancel = () => {
    if (settled.current) return
    settled.current = true
    onDone()
  }
  const commit = () => {
    if (settled.current) return
    settled.current = true
    const next = val.trim()
    if (next && next !== entry.title) void renameConversation(entry.id, next)
    onDone()
  }
  return (
    <input
      ref={inputRef}
      className="row-rename-input"
      data-testid="conv-rename-input"
      aria-label={t('conv.menu.renameLabel')}
      value={val}
      maxLength={200}
      onChange={(e) => setVal(e.target.value)}
      onClick={(e) => { e.preventDefault(); e.stopPropagation() }}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          e.stopPropagation()
          commit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          cancel()
        }
      }}
    />
  )
}

function ChannelRow({
  c,
  active,
  isProjectFiltered,
  agentsById,
  convsById,
  onPick,
  renaming,
  onRenameDone,
  onAction,
  onContext,
  canOpenBeside,
}: {
  c: ConversationEntry
  active: boolean
  isProjectFiltered?: boolean
  agentsById: ReadonlyMap<string, AgentView>
  convsById: ReadonlyMap<string, ConversationEntry>
  onPick(): void
  renaming: boolean
  onRenameDone(): void
  onAction(action: ConvMenuAction, entry: ConversationEntry, until?: number): void
  onContext(e: MouseEvent, entry: ConversationEntry): void
  canOpenBeside: boolean
}) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(c.id))
  const ch = parseChannel(c.channel)
  const leaderAgent = agentsById.get(c.agentId)
  const leaderPersona = parsePersona(leaderAgent?.persona)
  const members: { key: string; conv: ConversationEntry; agent: AgentView; persona: BotPersona | null }[] = []
  for (const mid of ch?.members ?? []) {
    const mc = convsById.get(mid)
    const ma = mc ? agentsById.get(mc.agentId) : undefined
    if (mc && ma) members.push({ key: mid, conv: mc, agent: ma, persona: parsePersona(ma.persona) })
  }
  const shownMembers = members.slice(0, 2)
  const extraCount = members.length - shownMembers.length
  const now = Date.now()
  const teamConvs = [c, ...members.map((m) => m.conv)]
  const teamAttn = teamConvs.reduce((sum, x) => sum + x.pendingAttention, 0)
  const teamWorking = teamConvs.some((x) => !!x.activeTurn && ACTIVE_TURN_STATES.has(x.activeTurn.state))
  const teamFailed = teamConvs.some((x) => x.lastTurn === 'failed')
  const resting = !!s?.providers.find((p) => p.id === leaderAgent?.provider)?.rests.some((r) => r.until > now)
  const status: Status | null = teamAttn > 0 ? 'waiting' : teamWorking ? 'working' : teamFailed ? 'failed' : resting ? 'resting' : null
  const leaderWorking = !!c.activeTurn && ACTIVE_TURN_STATES.has(c.activeTurn.state)
  const when = c.lastMessageAt ? ago(c.lastMessageAt, now, lang) : ''
  const text = draft?.text.trim()
  const tip = [c.worktree && `${c.worktree.branch} · ${c.worktree.path}`, text ? `${t('side.draft')} ${text}` : c.preview].filter(Boolean).join('\n')
  const leaderExpr: BotExpr =
    c.pendingAttention > 0 ? 'curioso'
    : leaderWorking ? 'focado'
    : c.lastTurn === 'failed' ? 'preocupado'
    : resting ? 'sonolento'
    : (leaderPersona?.expr ?? 'feliz')
  const name = ch?.name || c.title.replace(/^#\s*/, '')
  const showMore = !renaming && (hovered || menuOpen)
  return (
    <a
      className="conv-row channel-row"
      data-testid="channel-row"
      data-status={status ?? undefined}
      data-pinned={c.pinnedAt != null ? 'true' : undefined}
      href={`#/c/${encodeURIComponent(c.id)}`}
      aria-current={active ? 'page' : undefined}
      data-unread={c.unread > 0 || undefined}
      onClick={(e) => { if (renaming) { e.preventDefault(); return } onPick() }}
      onContextMenu={(e) => onContext(e, c)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={tip || undefined}
    >
      <span className="ch-hash" aria-hidden="true">#</span>
      {c.pinnedAt != null && <span className="row-pin" aria-label={t('conv.pinned')} title={t('conv.pinned')}><PinIcon size={11} /></span>}
      {renaming ? <InlineRename entry={c} initial={c.title || name} onDone={onRenameDone} /> : <span className="row-name">{name}</span>}
      {!renaming && (leaderAgent || shownMembers.length > 0) && (
        <span className="ch-stack" aria-hidden="true">
          {leaderAgent && (
            <span className="ch-stack-av" data-working={leaderWorking || undefined} style={{ zIndex: shownMembers.length + 1 }}>
              <BotAvatar
                shape={leaderPersona?.avatar.shape ?? 1}
                color={leaderPersona?.avatar.color ?? leaderAgent.color}
                size={16}
                expr={leaderExpr}
                hat
              />
            </span>
          )}
          {shownMembers.map((m, idx) => {
            const mWorking = !!m.conv.activeTurn && ACTIVE_TURN_STATES.has(m.conv.activeTurn.state)
            const mExpr: BotExpr = m.conv.pendingAttention > 0 ? 'curioso' : mWorking ? 'focado' : (m.persona?.expr ?? 'feliz')
            return (
              <span key={m.key} className="ch-stack-av" data-working={mWorking || undefined} style={{ zIndex: shownMembers.length - idx }}>
                <BotAvatar
                  shape={m.persona?.avatar.shape ?? 1}
                  color={m.persona?.avatar.color ?? m.agent.color}
                  size={16}
                  expr={mExpr}
                />
              </span>
            )
          })}
          {extraCount > 0 && <span className="ch-stack-more">+{extraCount}</span>}
        </span>
      )}
      <span className="row-meta">
        {status && <StatusMark status={status} label={t(`side.${status}`)} />}
        {teamAttn > 0 ? (
          <span className="unread attn" title={t('side.waiting')} aria-label={`${t('side.waiting')}: ${teamAttn}`}>{teamAttn}</span>
        ) : c.unread > 0 ? (
          <span className="unread" aria-label={t('side.unread', { n: c.unread })}>{c.unread}</span>
        ) : null}
        {c.prs.length > 0 && <RowPrs convId={c.id} prs={c.prs} />}
        {showMore ? (
          <RowMoreButton entry={c} canOpenBeside={canOpenBeside} isProjectFiltered={isProjectFiltered} onAction={onAction} onOpenChange={setMenuOpen} />
        ) : (
          when && <span className="row-time">{when}</span>
        )}
      </span>
    </a>
  )
}

function Row({
  c,
  active,
  selected,
  onSelectClick,
  isProjectFiltered,
  onPick,
  renaming,
  onRenameDone,
  onAction,
  onContext,
  canOpenBeside,
  badge,
  onDragStart,
  consumeDragged,
  dragging,
  dropPos,
}: {
  c: ConversationEntry
  active: boolean
  selected?: boolean
  onSelectClick?(e: MouseEvent, entry: ConversationEntry): boolean
  isProjectFiltered?: boolean
  onPick(): void
  renaming: boolean
  onRenameDone(): void
  onAction(action: ConvMenuAction, entry: ConversationEntry, until?: number): void
  onContext(e: MouseEvent, entry: ConversationEntry): void
  canOpenBeside: boolean
  badge?: string
  onDragStart?(e: ReactPointerEvent, entry: ConversationEntry): void
  consumeDragged?(): boolean
  dragging?: boolean
  dropPos?: 'before' | 'after'
}) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(c.id))
  const agent = s?.agents.find((a) => a.id === c.agentId)
  const persona = parsePersona(agent?.persona)
  const now = Date.now()
  const resting = s?.providers.find((p) => p.id === agent?.provider)?.rests.some((r) => r.until > now)
  const status: Status | null = c.pendingAttention > 0 ? 'waiting' : c.activeTurn ? 'working' : c.lastTurn === 'failed' ? 'failed' : resting ? 'resting' : null
  const pill = convStatusPill(c)
  const when = c.lastMessageAt ? ago(c.lastMessageAt, now, lang) : ''
  const text = draft?.text.trim()
  const project = s?.projects.find((p) => p.id === c.projectId)
  const model = c.model || agent?.model
  const prior = c.prior ?? []
  // More than one login for this provider: say which one runs this chat (the default login has no label).
  const account = agent?.accountId ? s?.accounts?.find((a) => a.id === agent.accountId) : undefined
  const tip = [project?.name, c.worktree && `${c.worktree.branch} · ${c.worktree.path}`,
    agent && `${[model, agent.provider ? PROVIDER_NAMES[agent.provider] : ''].filter(Boolean).join(' · ')}${account ? ` · ${account.label}` : ''}`,
    prior.length > 0 && t('side.handoff', { names: prior.map((p) => PROVIDER_NAMES[p]).join(', ') }), text ? `${t('side.draft')} ${text}` : c.preview].filter(Boolean).join('\n')
  const expr = status === 'working' ? 'focado' : status === 'waiting' ? 'curioso' : status === 'failed' ? 'preocupado' : status === 'resting' ? 'sonolento' : (persona?.expr ?? 'feliz')
  const label = c.title || t('chat.newTitle')
  const showMore = !renaming && (hovered || menuOpen)
  return (
    <a
      className="conv-row"
      data-testid="conv-row"
      data-status={status ?? undefined}
      data-draft={text ? 'true' : undefined}
      data-pinned={c.pinnedAt != null ? 'true' : undefined}
      data-conv-id={c.id}
      data-drop-pos={dropPos}
      data-dragging={dragging ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      href={`#/c/${encodeURIComponent(c.id)}`}
      aria-current={active ? 'page' : undefined}
      data-unread={c.unread > 0 || undefined}
      draggable={false} // the browser's own link drag would cancel the pointer drag
      onPointerDown={onDragStart ? (e) => onDragStart(e, c) : undefined}
      onClick={(e) => {
        if (renaming || consumeDragged?.()) {
          e.preventDefault()
          return
        }
        if (onSelectClick?.(e, c)) return
        onPick()
      }}
      onContextMenu={(e) => onContext(e, c)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={tip || undefined}
    >
      <span className="row-env" aria-hidden="true">
        <LaptopIcon size={12} />
      </span>
      {persona ? (
        <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={18} expr={expr} />
      ) : agent && (
        <span className="provider-stack" data-testid="provider-stack">
          {prior.map((p) => <ProviderMark key={p} provider={p} size={11} />)}
          <ProviderMark provider={agent.provider} size={14} />
          {account && <span className="provider-badge" title={account.label}>{account.label.slice(0, 1).toUpperCase()}</span>}
        </span>
      )}
      {c.worktree && <GitBranchIcon size={12} />}
      {c.pinnedAt != null && <span className="row-pin" aria-label={t('conv.pinned')} title={t('conv.pinned')}><PinIcon size={11} /></span>}
      {renaming ? <InlineRename entry={c} initial={c.title} onDone={onRenameDone} /> : <span className="row-name">{label}</span>}
      <span className="row-meta">
        {c.pendingAttention > 0 ? <span className="unread attn" title={t('side.waiting')} aria-label={`${t('side.waiting')}: ${c.pendingAttention}`}>{c.pendingAttention}</span>
          : c.unread > 0 ? <span className="unread" aria-label={t('side.unread', { n: c.unread })}>{c.unread}</span>
          : text && !showMore && <span className="row-draft-chip" data-testid="row-draft-chip" title={`${t('side.draft')} ${text}`} aria-label={t('side.draftChip')}><PencilIcon size={11} /></span>}
        {c.prs.length > 0 && <RowPrs convId={c.id} prs={c.prs} />}
        {showMore ? (
          <RowMoreButton entry={c} canOpenBeside={canOpenBeside} isProjectFiltered={isProjectFiltered} onAction={onAction} onOpenChange={setMenuOpen} />
        ) : (
          pill ? <span className="row-pill" data-testid="row-pill" data-pill={pill} role="img" aria-label={t(PILL_LABEL[pill])} title={t(PILL_LABEL[pill])} />
            : (badge ?? when) && <span className="row-time">{badge ?? when}</span>
        )}
        {!pill && <span
          className="row-status-dot"
          data-status={status ?? (c.lastMessageAt ? 'idle' : 'empty')}
          role={status ? 'img' : undefined}
          aria-label={status ? t(`side.${status}`) : undefined}
          aria-hidden={status ? undefined : true}
        />}
      </span>
    </a>
  )
}

type BotChild = {
  conv: ConversationEntry
  isHome: boolean
  label: string
  timeAt: number | null
  workers: ConversationEntry[]
}

function BotGroup({
  agent,
  persona,
  convs,
  isLeader,
  dropTarget,
  onBotContext,
  current,
  selectedIds,
  onSelectClick,
  activeFilter,
  toggled,
  onToggle,
  onPick,
  renamingId,
  onRenameDone,
  onAction,
  onContext,
  rowCanSplit,
}: {
  agent: AgentView
  persona: BotPersona
  convs: ConversationEntry[]
  isLeader: boolean
  dropTarget: boolean
  onBotContext(e: MouseEvent): void
  current: string | null
  selectedIds: ReadonlySet<string>
  onSelectClick(e: MouseEvent, entry: ConversationEntry): boolean
  activeFilter: string | null
  toggled: boolean | undefined
  onToggle(next: boolean): void
  onPick(): void
  renamingId: string | null
  onRenameDone(): void
  onAction(action: ConvMenuAction, entry: ConversationEntry, until?: number): void
  onContext(e: MouseEvent, entry: ConversationEntry): void
  rowCanSplit(entry: ConversationEntry): boolean
}) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()

  const own: ConversationEntry[] = []
  const workersByParent = new Map<string, ConversationEntry[]>()
  const convIds = new Set(convs.map((c) => c.id))
  for (const c of convs) {
    const ch = parseChannel(c.channel)
    if (typeof ch?.worker_of === 'string' && ch.worker_of && convIds.has(ch.worker_of)) {
      const list = workersByParent.get(ch.worker_of)
      if (list) list.push(c)
      else workersByParent.set(ch.worker_of, [c])
    } else {
      own.push(c)
    }
  }
  const workersOf = (id: string): ConversationEntry[] =>
    [...(workersByParent.get(id) ?? [])].sort(compareConvOrder)

  let homeConv: ConversationEntry | undefined
  for (let i = own.length - 1; i >= 0; i--) {
    if (own[i]?.title === agent.name) {
      homeConv = own[i]
      break
    }
  }
  homeConv ??= own[own.length - 1]
  const homeConvId = homeConv?.id ?? null

  const ownSorted = [...own].sort((a, b) => {
    const ap = a.pinnedAt ?? null
    const bp = b.pinnedAt ?? null
    if (ap !== null && bp === null) return -1
    if (ap === null && bp !== null) return 1
    if (ap !== null && bp !== null && ap !== bp) return bp - ap
    if (a.id === homeConvId) return -1
    if (b.id === homeConvId) return 1
    return (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0)
  })

  const children: BotChild[] = ownSorted.map((c): BotChild => {
    const isHome = c.id === homeConvId
    return {
      conv: c,
      isHome,
      label: c.title || (isHome ? agent.name : t('chat.newTitle')),
      timeAt: c.lastMessageAt,
      workers: workersOf(c.id),
    }
  })

  const now = Date.now()
  const resting = !!s?.providers.find((p) => p.id === agent.provider)?.rests.some((r) => r.until > now)
  const waitingCount = convs.filter((c) => c.pendingAttention > 0).length
  const workingCount = convs.filter((c) => c.pendingAttention === 0 && !!c.activeTurn).length
  const hasFailed = convs.some((c) => c.lastTurn === 'failed')
  const botExpr: BotExpr =
    waitingCount > 0 ? 'curioso'
    : workingCount > 0 ? 'focado'
    : hasFailed ? 'preocupado'
    : (persona.expr || 'feliz')

  const byNewest = [...convs].sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
  const newestConv = byNewest[0]
  const newestAt = newestConv?.lastMessageAt ?? null
  const role = persona.role || botTemplate(t, persona.template)?.role || t('bots.defaultRole')
  const activeRaw = convs.find((c) => !!c.activeTurn && c.lastStep)?.lastStep
  const activeStep = activeRaw ? friendlyStep(activeRaw, lang) : undefined
  const summary =
    waitingCount > 0 ? t('side.bot.waiting', { n: waitingCount })
    : workingCount > 0 ? (activeStep || t('side.bot.working', { n: workingCount }))
    : (newestConv?.preview || role)
  const when = newestAt ? ago(newestAt, now, lang) : ''

  const autoOpen = children.some((item) =>
    item.conv.id === current || item.conv.unread > 0 || item.conv.pendingAttention > 0 || !!item.conv.activeTurn
    || item.workers.some((w) => w.id === current || w.unread > 0 || w.pendingAttention > 0 || !!w.activeTurn),
  )
  const open = toggled ?? autoOpen

  return (
    <div className="bot-group" data-testid="bot-group" data-drop-bot={agent.id} data-drop-target={dropTarget || undefined}>
      <button
        type="button"
        className="bot-head"
        data-testid="bot-group-head"
        data-agent-id={agent.id}
        data-leader={isLeader || undefined}
        data-status={waitingCount > 0 ? 'waiting' : workingCount > 0 ? 'working' : undefined}
        aria-expanded={open}
        onClick={() => onToggle(!open)}
        onContextMenu={onBotContext}
      >
        <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={28} expr={botExpr} hat={isLeader} />
        <span className="bot-head-main">
          <span className="bot-head-name">{agent.name}</span>
          <span className="bot-head-sub">{summary}</span>
        </span>
        <span className="bot-head-right">
          {waitingCount > 0 ? (
            <span className="bot-head-wait" title={t('side.waiting')} aria-label={t('side.bot.waiting', { n: waitingCount })}>
              <StatusMark status="waiting" />
              <span>{waitingCount}</span>
            </span>
          ) : workingCount > 0 ? (
            <span className="bot-head-work" aria-label={t('side.bot.working', { n: workingCount })}>
              <StatusMark status="working" />
              <span>{workingCount}</span>
            </span>
          ) : when ? (
            <span className="row-time">{when}</span>
          ) : null}
          <span className="bot-head-chev" aria-hidden="true">
            <ChevronRightIcon size={12} />
          </span>
        </span>
      </button>
      <button type="button" className="icon-btn bot-new" data-testid="bot-new-chat" aria-label={t('side.bot.newChat', { name: agent.name })}
        title={t('side.bot.newChat', { name: agent.name })} onClick={() => void once('bot-chat', () => newBotChat(agent.id, convs[0]?.projectId ?? null)).then(onPick)}>
        <PlusIcon size={14} />
      </button>
      {open && (
        <div className="bot-children">
          {children.map((item) =>
            item.workers.length > 0 ? (
              <div key={item.conv.id} className="bot-branch">
                <BotChildRow
                  item={item}
                  resting={resting}
                  active={item.conv.id === current}
                  selected={selectedIds.has(item.conv.id)}
                  onSelectClick={onSelectClick}
                  isProjectFiltered={activeFilter !== null && activeFilter === item.conv.projectId}
                  onPick={onPick}
                  renaming={renamingId === item.conv.id}
                  onRenameDone={onRenameDone}
                  onAction={onAction}
                  onContext={onContext}
                  canOpenBeside={rowCanSplit(item.conv)}
                />
                <div className="worker-children">
                  {item.workers.map((w) => (
                    <WorkerRow
                      key={w.id}
                      c={w}
                      active={w.id === current}
                      selected={selectedIds.has(w.id)}
                      onSelectClick={onSelectClick}
                      isProjectFiltered={activeFilter !== null && activeFilter === w.projectId}
                      onPick={onPick}
                      renaming={renamingId === w.id}
                      onRenameDone={onRenameDone}
                      onAction={onAction}
                      onContext={onContext}
                      canOpenBeside={rowCanSplit(w)}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <BotChildRow
                key={item.conv.id}
                item={item}
                resting={resting}
                active={item.conv.id === current}
                selected={selectedIds.has(item.conv.id)}
                onSelectClick={onSelectClick}
                isProjectFiltered={activeFilter !== null && activeFilter === item.conv.projectId}
                onPick={onPick}
                renaming={renamingId === item.conv.id}
                onRenameDone={onRenameDone}
                onAction={onAction}
                onContext={onContext}
                canOpenBeside={rowCanSplit(item.conv)}
              />
            ),
          )}
        </div>
      )}
    </div>
  )
}

function WorkerRow({
  c,
  active,
  selected,
  onSelectClick,
  isProjectFiltered,
  onPick,
  renaming,
  onRenameDone,
  onAction,
  onContext,
  canOpenBeside,
}: {
  c: ConversationEntry
  active: boolean
  selected?: boolean
  onSelectClick?(e: MouseEvent, entry: ConversationEntry): boolean
  isProjectFiltered?: boolean
  onPick(): void
  renaming: boolean
  onRenameDone(): void
  onAction(action: ConvMenuAction, entry: ConversationEntry, until?: number): void
  onContext(e: MouseEvent, entry: ConversationEntry): void
  canOpenBeside: boolean
}) {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(c.id))
  const agent = s?.agents.find((a) => a.id === c.agentId)
  const ch = parseChannel(c.channel)
  const now = Date.now()
  const resting = !!s?.providers.find((p) => p.id === agent?.provider)?.rests.some((r) => r.until > now)
  const status: Status | null = c.pendingAttention > 0 ? 'waiting' : c.activeTurn ? 'working' : c.lastTurn === 'failed' ? 'failed' : resting ? 'resting' : null
  const when = c.lastMessageAt ? ago(c.lastMessageAt, now, lang) : ''
  const text = draft?.text.trim()
  const tip = [c.lastStep && friendlyStep(c.lastStep, lang), c.worktree && `${c.worktree.branch} · ${c.worktree.path}`, text ? `${t('side.draft')} ${text}` : c.preview].filter(Boolean).join('\n')
  const label = ch?.task || c.title || t('chat.newTitle')
  const showMore = !renaming && (hovered || menuOpen)
  return (
    <a
      className="conv-row worker-row"
      data-testid="conv-row"
      data-worker="true"
      data-status={status ?? undefined}
      data-draft={text ? 'true' : undefined}
      data-pinned={c.pinnedAt != null ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      href={`#/c/${encodeURIComponent(c.id)}`}
      aria-current={active ? 'page' : undefined}
      data-unread={c.unread > 0 || undefined}
      onClick={(e) => { if (renaming) { e.preventDefault(); return } if (onSelectClick?.(e, c)) return; onPick() }}
      onContextMenu={(e) => onContext(e, c)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={tip || undefined}
    >
      <StatusMark status={status ?? (c.lastMessageAt ? 'done' : null)} label={status ? t(`side.${status}`) : undefined} />
      <span className="worker-cue" aria-hidden="true"><SteerIcon size={11} /></span>
      {c.worktree && <GitBranchIcon size={12} />}
      {c.pinnedAt != null && <span className="row-pin" aria-label={t('conv.pinned')} title={t('conv.pinned')}><PinIcon size={11} /></span>}
      {renaming ? <InlineRename entry={c} initial={c.title} onDone={onRenameDone} /> : <span className="row-name">{label}</span>}
      <span className="row-meta">
        {c.pendingAttention > 0 ? (
          <span className="unread attn" title={t('side.waiting')} aria-label={`${t('side.waiting')}: ${c.pendingAttention}`}>{c.pendingAttention}</span>
        ) : c.unread > 0 ? (
          <span className="unread" aria-label={t('side.unread', { n: c.unread })}>{c.unread}</span>
        ) : text && !showMore ? (
          <span className="row-draft-chip" data-testid="row-draft-chip" title={`${t('side.draft')} ${text}`} aria-label={t('side.draftChip')}><PencilIcon size={11} /></span>
        ) : null}
        {c.prs.length > 0 && <RowPrs convId={c.id} prs={c.prs} />}
        {showMore ? (
          <RowMoreButton entry={c} canOpenBeside={canOpenBeside} isProjectFiltered={isProjectFiltered} onAction={onAction} onOpenChange={setMenuOpen} />
        ) : (
          when && <span className="row-time">{when}</span>
        )}
      </span>
    </a>
  )
}

function BotChildRow({
  item,
  resting,
  active,
  selected,
  onSelectClick,
  isProjectFiltered,
  onPick,
  renaming,
  onRenameDone,
  onAction,
  onContext,
  canOpenBeside,
}: {
  item: BotChild
  resting: boolean
  active: boolean
  selected?: boolean
  onSelectClick?(e: MouseEvent, entry: ConversationEntry): boolean
  isProjectFiltered?: boolean
  onPick(): void
  renaming: boolean
  onRenameDone(): void
  onAction(action: ConvMenuAction, entry: ConversationEntry, until?: number): void
  onContext(e: MouseEvent, entry: ConversationEntry): void
  canOpenBeside: boolean
}) {
  const t = useT()
  const { lang } = usePrefs()
  const c = item.conv
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(c.id))
  const now = Date.now()
  const status: Status | null = c.pendingAttention > 0 ? 'waiting' : c.activeTurn ? 'working' : c.lastTurn === 'failed' ? 'failed' : resting ? 'resting' : null
  const when = item.timeAt ? ago(item.timeAt, now, lang) : ''
  const text = draft?.text.trim()
  const tip = [
    item.isHome && t('side.bot.home'),
    c.worktree && `${c.worktree.branch} · ${c.worktree.path}`,
    text ? `${t('side.draft')} ${text}` : c.preview,
  ].filter(Boolean).join('\n')
  const showMore = !renaming && (hovered || menuOpen)
  return (
    <a
      className="conv-row bot-child"
      data-testid="conv-row"
      data-status={status ?? undefined}
      data-draft={text ? 'true' : undefined}
      data-pinned={c.pinnedAt != null ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      href={`#/c/${encodeURIComponent(c.id)}`}
      aria-current={active ? 'page' : undefined}
      data-unread={c.unread > 0 || undefined}
      onClick={(e) => { if (renaming) { e.preventDefault(); return } if (onSelectClick?.(e, c)) return; onPick() }}
      onContextMenu={(e) => onContext(e, c)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={tip || undefined}
    >
      <StatusMark status={status ?? (c.lastMessageAt ? 'done' : null)} label={status ? t(`side.${status}`) : undefined} />
      {item.isHome && (
        <span className="bot-home" role="img" aria-label={t('side.bot.home')} title={t('side.bot.home')}>
          <HomeIcon size={12} />
        </span>
      )}
      {c.worktree && <GitBranchIcon size={12} />}
      {c.pinnedAt != null && <span className="row-pin" aria-label={t('conv.pinned')} title={t('conv.pinned')}><PinIcon size={11} /></span>}
      {renaming ? <InlineRename entry={c} initial={c.title} onDone={onRenameDone} /> : <span className="row-name">{item.label}</span>}
      <span className="row-meta">
        {c.pendingAttention > 0 ? (
          <span className="unread attn" title={t('side.waiting')} aria-label={`${t('side.waiting')}: ${c.pendingAttention}`}>{c.pendingAttention}</span>
        ) : c.unread > 0 ? (
          <span className="unread" aria-label={t('side.unread', { n: c.unread })}>{c.unread}</span>
        ) : text && !showMore ? (
          <span className="row-draft-chip" data-testid="row-draft-chip" title={`${t('side.draft')} ${text}`} aria-label={t('side.draftChip')}><PencilIcon size={11} /></span>
        ) : null}
        {c.prs.length > 0 && <RowPrs convId={c.id} prs={c.prs} />}
        {showMore ? (
          <RowMoreButton entry={c} canOpenBeside={canOpenBeside} isProjectFiltered={isProjectFiltered} onAction={onAction} onOpenChange={setMenuOpen} />
        ) : (
          when && <span className="row-time">{when}</span>
        )}
      </span>
    </a>
  )
}

/** "Mais": the less frequent places, each with a line saying what it holds. */
function MoreMenu({ page, onPick }: { page: string | null | undefined; onPick(): void }) {
  const t = useT()
  const first = useRef<HTMLAnchorElement>(null)
  useEffect(() => first.current?.focus(), [])
  const items: [string, string, Key, Key, ReactNode, boolean][] = [
    ['nav-usage', '#/uso', 'use.title', 'rail.usageDesc', <ChartIcon size={18} />, page === 'usage'],
    ['nav-prs', '#/prs', 'pull.title', 'rail.prsDesc', <PullRequestIcon size={18} />, page === 'prs'],
    ['nav-team', '#/equipe', 'teamPage.title', 'rail.teamDesc', <UsersIcon size={18} />, page === 'team'],
    ['nav-archived', '#/configuracoes/arquivadas', 'archived.title', 'rail.archivedDesc', <ArchiveIcon size={18} />, false],
  ]
  return (
    <div className="menu" role="menu" aria-label={t('rail.more')} onKeyDown={(e) => moveFocus(e, '[role="menuitem"]')}>
      {items.map(([testid, href, label, desc, icon, on], i) => (
        <a key={testid} ref={i ? undefined : first} className="more-item" role="menuitem" data-testid={testid} href={href} aria-current={on ? 'page' : undefined} onClick={onPick}>
          {icon}<span><b>{t(label)}</b><small>{t(desc)}</small></span>
        </a>
      ))}
    </div>
  )
}

/** Another direct chat with a bot, in the same project as its other chats. */
async function newBotChat(agentId: string, projectId: string | null): Promise<void> {
  const conversationId = crypto.randomUUID()
  const r = await command('conversation.create', { conversationId, agentId, ...(projectId ? { projectId } : {}) })
  if (r?.ok) location.hash = `#/c/${encodeURIComponent(conversationId)}`
}
