import { adjacentConv } from '../../shared/sidebar.js'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { computeContextMap, type ContextBreakdown, type ContextCategoryKey } from '../../shared/chat/contextMap.js'
import { drafts, newDraftKey } from '../../shared/chat/drafts.js'
import { once } from '../../shared/once.js'
import type { Key } from '../../shared/i18n/index.js'
import type { AgentView, ConversationEntry, SessionView, StateView } from '../../shared/views.js'
import type { ChangesFocus } from './Changes.js'
import { Composer } from './Composer.js'
import { ConfirmDialog } from './ConvActionMenu.js'
import { EmptyState } from './EmptyState.js'
import { Find } from './Find.js'
import { OpenInList, ServerList } from './LocalTools.js'
import { AUTO_COMPACT_PCT } from '../../shared/threadDetails.js'
import { ThreadPanelCard } from './ThreadDetails.js'
import { useT } from './i18n.js'
import { channelNode, memberId, memberOf, resolveTeam } from '../../shared/team.js'
import { ChatIcon, FolderIcon, MoreIcon, PanelBottomIcon, PanelLeftIcon, PanelRightIcon, ProviderMark, TeamIcon, ThreadPanelIcon, XIcon } from './icons.js'
import { HomeCards } from './HomeCards.js'
import { liveTabs, rememberClosed, takeClosed, useTabs } from './Tabs.js'
import { Pulls } from './Pulls.js'
import { Routines } from './Routines.js'
import { TeamPage } from './Team.js'
import { Brain } from './Brain.js'
import { notices, snapshotOf } from '../../shared/notify.js'
import { Onboarding } from './Onboarding.js'
import { OpenFolderButton, OpenFolderHost } from './OpenFolder.js'
import { beep, getClientSetting, useExtra } from './settingsStore.js'
import { chordFromEvent, formatChord, matchChord, resolveChords } from '../../shared/keybindings.js'
import { setTheme, usePrefs } from './prefs.js'
import { QuickOpen, requestProjectSearch } from './Explorer.js'
import { isSteeringRow, useQueueRows } from './QueueTray.js'
import { FilePreview } from './FilePreview.js'

const NO_FILE_CARDS = new Map()
import { Usage } from './Usage.js'
import { Bots } from './Bots.js'
import { FlowEditor } from './FlowEditor.js'
import { Panel, type PanelTab } from './Panel.js'
import { PANEL_OPEN, panelDo, receiveAgentPanelAction, setFocusedWorkspaceConv, usePanelState, type AgentPanelHooks } from './panelStore.js'
import * as P from '../../shared/panelTabs.js'
import { parsePullUrl } from '../../shared/pulls.js'
import { useWorkspaceSync } from './workspaceSync.js'
import { handleBrowserAction } from './browserControl.js'
import { noteGuest, PairPage, UnpairedPage } from './Pair.js'
import { GuestBand, JoinPage, PeerPage } from './Sharing.js'
import { Settings, settingsPath } from './Settings.js'
import { initSnapShots } from './snapshots.js'
import { SkillDialog } from './SkillDialog.js'
import { useSideOverlay } from './side.js'
import { chats, scopeList, Sidebar, type ConvActions } from './Sidebar.js'
import { RunningNowPill } from './RunningNow.js'
import { command, postJson, useNeedsToken } from './engine.js'
import { Bands, errorKey, OfflineBand, ProviderBand, UpdateBand, UsageBar } from './status.js'
import { effectiveSettled } from '../../shared/threadState.js'
import { archiveConversation, clearConversation, compact, copyText, copyThreadMarkdown, focusPane, makeProject, newThreadOnBranch, startNewThread, onBrowserAction, onWorkspacePanelAction, openChanges, pinConversation, regenerateTitle, renameConversation, setAutoSettle, setScope, settleConversation, show, SIDE_OPEN, steerQueued, toast, useEngineState, useChangesRequest, useConv, useConvMeta, useStore, useFocusedPane, useScope } from './store.js'
import { deriveProjectIdentity } from './ProjectMonogram.js'
import { Timeline } from './Timeline.js'
import { ChatTargetMenu } from './ChatTargetMenu.js'
import { Toasts } from './Toasts.js'
import { StarPrompt } from './StarPrompt.js'
import { WhatsNewDialog } from './WhatsNewDialog.js'

const hashListeners = new Set<() => void>()
let prevHash = location.hash
let settingsFromApp = false
let settingsPushes = 0

function onNativeHashChange() {
  const next = location.hash
  const wasIn = prevHash.startsWith('#/configuracoes')
  const nowIn = next.startsWith('#/configuracoes')
  if (!wasIn && nowIn) {
    settingsFromApp = true
    settingsPushes = 1
  } else if (wasIn && nowIn) {
    if (settingsFromApp) settingsPushes += 1
  } else {
    settingsFromApp = false
    settingsPushes = 0
  }
  prevHash = next
  for (const fn of hashListeners) fn()
}
addEventListener('hashchange', onNativeHashChange)

function subscribeHash(fn: () => void) {
  hashListeners.add(fn)
  return () => {
    hashListeners.delete(fn)
  }
}

/** Replaces the URL hash without adding a history entry (switching tabs inside Settings). */
export function replaceHash(next: string): void {
  if (location.hash === next) return
  prevHash = next
  history.replaceState(history.state, '', next)
  for (const fn of hashListeners) fn()
}

/** Closes the Settings modal back to the page that opened it: history.back() when it came from inside the app, else #/. */
export function closeSettings(fallbackHash: string): void {
  if (settingsFromApp && settingsPushes === 1) {
    history.back()
    return
  }
  location.hash = settingsFromApp && !fallbackHash.startsWith('#/configuracoes') ? fallbackHash || '#/' : '#/'
}

/** A media query, live. */
function useMedia(q: string): boolean {
  const sub = useCallback((fn: () => void) => {
    const m = matchMedia(q)
    m.addEventListener('change', fn)
    return () => m.removeEventListener('change', fn)
  }, [q])
  return useSyncExternalStore(sub, () => matchMedia(q).matches)
}

/** Focus is in a text field: window shortcuts leave the key alone. */
export const editable = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.isContentEditable || !!el.closest('input, textarea, select, [contenteditable="true"]'))

/** Focus is inside the code editor (.monaco-editor) or a terminal: window shortcuts leave the key alone. */
export const inEditorOrTerminal = (el: EventTarget | null): boolean =>
  el instanceof Element && !!el.closest('.monaco-editor, [data-terminal], .term, .xterm')

/** Element.scrollIntoView without moving the page: only the scrollers around el (overflow auto/scroll on that axis, with
 *  something to scroll) move, innermost first. 'nearest' scrolls only when el is not wholly in sight. */
export function scrollTo(el: Element | null | undefined, at: 'start' | 'center' | 'nearest' = 'start', axis: 'y' | 'x' = 'y'): void {
  const y = axis === 'y'
  for (let sc = el?.parentElement; el && sc && sc !== document.body; sc = sc.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(sc)[y ? 'overflowY' : 'overflowX']) || (y ? sc.scrollHeight <= sc.clientHeight : sc.scrollWidth <= sc.clientWidth)) continue
    const r = el.getBoundingClientRect(), b = sc.getBoundingClientRect()
    const off = y ? r.top - b.top - sc.clientTop : r.left - b.left - sc.clientLeft // from the scroller's visible edge
    const len = y ? r.height : r.width, room = y ? sc.clientHeight : sc.clientWidth
    const by = at === 'start' ? off : at === 'center' ? off - (room - len) / 2 : off < 0 ? off : Math.max(0, off + len - room)
    if (y) sc.scrollTop += by
    else sc.scrollLeft += by
  }
}

export function App() {
  const hash = useSyncExternalStore(subscribeHash, () => location.hash)
  const isLegacyTasks = hash === '#/tarefas' || hash.startsWith('#/tarefas/')
  // Rotinas left Settings: its old address opens the routines page.
  const effectiveHash = isLegacyTasks ? '#/cerebro/quadro' : hash === '#/configuracoes/rotinas' ? '#/rotinas' : hash
  const needsToken = useNeedsToken()
  const inSettings = effectiveHash.startsWith('#/configuracoes')
  const [bgHash, setBgHash] = useState(() => (effectiveHash.startsWith('#/configuracoes') ? '#/' : effectiveHash))
  useEffect(() => {
    if (effectiveHash !== hash) replaceHash(effectiveHash)
  }, [effectiveHash, hash])
  useEffect(() => {
    if (!inSettings && effectiveHash !== bgHash) setBgHash(effectiveHash)
  }, [inSettings, effectiveHash, bgHash])
  useEffect(() => {
    if (needsToken) return
    const report = () => {
      void postJson('/api/visibility', { visible: document.visibilityState === 'visible' }).catch(() => {})
    }
    report()
    document.addEventListener('visibilitychange', report)
    return () => {
      document.removeEventListener('visibilitychange', report)
    }
  }, [needsToken])
  useEffect(() => {
    const off = initSnapShots()
    return () => {
      off()
    }
  }, [])
  if (location.pathname === '/pair') return <PairPage />
  if (location.pathname === '/join') return <JoinPage />
  if (location.pathname === '/peer') return <PeerPage />
  if (needsToken && !window.desktop?.token) return <UnpairedPage />
  const workspaceHash = inSettings ? bgHash : effectiveHash
  return (
    <div className="frame" data-testid={inSettings ? undefined : 'shell'}>
      <Workspace hash={workspaceHash} modalOpen={inSettings} />
      {inSettings && (
        <Settings
          page={hash.split('/')[2] ?? ''}
          sub={hash.split('/')[3] ? decodeURIComponent(hash.split('/')[3]!) : undefined}
          onClose={() => closeSettings(bgHash)}
        />
      )}
      <UsageBar />
      <Onboarding />
      <OpenFolderHost />
      <WhatsNewDialog />
      <StarPrompt modalOpen={inSettings} />
    </div>
  )
}

/** A button with a native popover under it (Esc and outside clicks close it; focus returns to the button). */
export function Pop(p: { button: ReactNode; label?: string; title?: string; className: string; popClassName?: string; testid?: string; align?: 'left' | 'right'; width?: number
  disabled?: boolean; up?: boolean /* opens above the button (a menu at the bottom of the window) */; stop?: boolean /* inside a link: stop navigation */; onOpenChange?(open: boolean): void; children(close: () => void): ReactNode }) {
  const id = useId()
  const btn = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const wasOpen = useRef(false)
  const [open, setOpen] = useState(false)
  const onOpenChange = p.onOpenChange
  // Tells the owner the popover opened or closed (e.g. to keep a row's hover actions visible).
  useEffect(() => void onOpenChange?.(open), [open, onOpenChange]) // void: a callback's return value must never become the effect's cleanup
  useEffect(() => {
    const el = pop.current!
    const before = (e: Event) => {
      if ((e as ToggleEvent).newState !== 'open') return
      // Close any other open popover before opening this one so footer popovers never stack,
      // but keep ancestor popovers open when a nested popover (e.g. SelectMenu inside a Pop) opens.
      for (const other of document.querySelectorAll<HTMLElement>('.pop:popover-open')) {
        if (other !== el && !other.contains(el) && !other.contains(btn.current)) other.hidePopover()
      }
      const r = btn.current!.getBoundingClientRect()
      const up = p.up || (r.bottom + 180 > innerHeight && r.top > innerHeight - r.bottom)
      if (up) {
        el.style.bottom = `${innerHeight - r.top + 4}px`
        el.style.top = ''
        el.style.maxHeight = `${Math.max(120, Math.floor(r.top - 16))}px`
      } else {
        el.style.top = `${r.bottom + 4}px`
        el.style.bottom = ''
        el.style.maxHeight = `${Math.max(120, Math.floor(innerHeight - r.bottom - 16))}px`
      }
      if (p.align === 'left') {
        const maxLeft = Math.max(8, innerWidth - (p.width ?? 280) - 8)
        el.style.left = `${Math.min(Math.max(8, r.left), maxLeft)}px`
        el.style.right = ''
      } else {
        el.style.right = `${Math.max(8, innerWidth - r.right)}px`
        el.style.left = ''
      }
    }
    const toggled = (e: Event) => setOpen((e as ToggleEvent).newState === 'open')
    el.addEventListener('beforetoggle', before)
    el.addEventListener('toggle', toggled)
    return () => (el.removeEventListener('beforetoggle', before), el.removeEventListener('toggle', toggled))
  }, [p.align, p.up, p.width])
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={p.className}
        popoverTarget={p.stop ? undefined : id}
        data-testid={p.testid}
        aria-label={p.label}
        title={p.title ?? p.label}
        disabled={p.disabled}
        onPointerDown={p.stop ? () => { wasOpen.current = !!pop.current?.matches(':popover-open') } : undefined}
        onClick={p.stop ? (e) => {
          e.preventDefault()
          e.stopPropagation()
          if (wasOpen.current) {
            wasOpen.current = false
            if (pop.current?.matches(':popover-open')) pop.current.hidePopover()
          } else {
            pop.current?.togglePopover()
          }
        } : undefined}
      >
        {p.button}
      </button>
      <div
        ref={pop}
        id={id}
        popover="auto"
        className={p.popClassName ? `pop ${p.popClassName}` : 'pop'}
        style={{ width: p.width }}
        onClick={p.stop ? (e) => { e.preventDefault(); e.stopPropagation() } : undefined}
      >
        {open && p.children(() => pop.current?.hidePopover())}
      </div>
    </>
  )
}

/** "Virar projeto": names the conversation's folder as a project, where it is. */
export function MakeProject({ entry, className }: { entry: ConversationEntry; className: string }) {
  const t = useT()
  return (
    <Pop className={className} testid="make-project" width={280} button={t('proj.make')}>
      {(close) => <ProjectForm entry={entry} done={close} />}
    </Pop>
  )
}
function ProjectForm({ entry, done }: { entry: ConversationEntry; done(): void }) {
  const t = useT()
  const [name, setName] = useState(entry.title)
  const [err, setErr] = useState<string | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    await once('project', async () => {
      const r = await makeProject(entry.id, name.trim())
      if (r?.ok) done()
      else setErr(r?.code ?? 'offline')
    })
  }
  return (
    <form className="pop-form" onSubmit={submit}>
      <label className="field">
        <span className="label">{t('proj.name')}</span>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <p className="muted pop-path">{t('proj.stays', { cwd: '' })}<code title={entry.cwd}>{entry.cwd}</code></p>
      {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}
      <button className="btn primary" type="submit">{t('proj.create')}</button>
    </form>
  )
}

const ACTIVE = ['starting', 'running', 'stopping']
const SIDE_HIDDEN_KEY = 'openwizard.side.hidden'

function Workspace({ hash, modalOpen }: { hash: string; modalOpen: boolean }) {
  const t = useT()
  const s = useEngineState()
  const scope = useScope()
  const [panel, setPanel] = useState(false)
  const [threadPanel, setThreadPanel] = useState(false)
  const [sideHidden, setSideHidden] = useState(() => {
    try { return localStorage.getItem(SIDE_HIDDEN_KEY) === '1' } catch { return false }
  })
  const [sideAnim, setSideAnim] = useState(false)
  const sideAnimTimer = useRef<number | null>(null)
  const animateSide = useCallback(() => {
    setSideAnim(true)
    if (sideAnimTimer.current !== null) window.clearTimeout(sideAnimTimer.current)
    sideAnimTimer.current = window.setTimeout(() => {
      sideAnimTimer.current = null
      setSideAnim(false)
    }, 220)
  }, [])
  useEffect(() => () => {
    if (sideAnimTimer.current !== null) window.clearTimeout(sideAnimTimer.current)
  }, [])
  const toggleSideHidden = useCallback(() => {
    animateSide()
    setSideHidden((prev) => {
      const next = !prev
      try { localStorage.setItem(SIDE_HIDDEN_KEY, next ? '1' : '0') } catch {}
      return next
    })
  }, [animateSide])
  const [focus, setFocus] = useState<ChangesFocus | null>(null)
  const [find, setFind] = useState<{ q?: string; n?: number; seq: number } | null>(null)
  const [skillOpen, setSkillOpen] = useState(false)
  useEffect(() => { const on = () => setPanel(true); addEventListener(PANEL_OPEN, on); return () => removeEventListener(PANEL_OPEN, on) }, [])
  const routed = /^#\/c\/(.+)$/.exec(hash)?.[1]
  const routinesPage = hash.startsWith('#/rotinas')
  const teamPage = hash.startsWith('#/equipe')
  const teamProjectId = /^#\/equipe\/(.+)$/.exec(hash)?.[1]
  const brainPage = hash.startsWith('#/cerebro')
  const brainBoard = hash === '#/cerebro/quadro'
  const brainNote = /^#\/cerebro\/nota\/([^/]+)\/(.+)$/.exec(hash)
  const usagePage = hash.startsWith('#/uso')
  const botsPage = hash.startsWith('#/bots')
  const prsPage = hash.startsWith('#/prs')
  const flowId = /^#\/rotinas\/(.+)$/.exec(hash)?.[1]
  // #/c/<id> a conversation; #/novo the draft; #/ the newest conversation of the scope, else the draft (undefined: state not here yet).
  const convId = routed ? decodeURIComponent(routed) : hash === '#/novo' || routinesPage || teamPage || brainPage || usagePage || botsPage || prsPage ? null : s ? (scopeList(s, scope)[0]?.id ?? null) : undefined
  // The panel's tabs belong to the conversation (panelStore); the one shown decides the panel's width.
  const tab = P.activeKind(usePanelState(convId ?? ''))
  const setTab = (k: PanelTab) => void (convId && panelDo(convId, (x) => P.open(x, k)))
  // With the panel open the sidebar floats over the chat while the conversation would get narrower than 560 px (Mudanças is wider).
  const diff = panel && (tab === 'changes' || tab === 'pr')
  const narrowPanel = useMedia(diff ? '(min-width: 600px) and (max-width: 1499px)' : '(min-width: 600px) and (max-width: 1180px)')
  const narrowSide = useMedia('(max-width: 480px)')
  const float = !sideHidden && narrowPanel
  const side = useSideOverlay('sidebar', () => {
    if (float) setPanel(false)
    if (sideHidden) {
      animateSide()
      setSideHidden(false)
      try { localStorage.setItem(SIDE_HIDDEN_KEY, '0') } catch {}
    }
  })
  useEffect(() => (convId ? show(convId) : undefined), [convId])
  const afterOpen = useRef<{ id: string; act: (a: ConvActions) => void } | null>(null) // what a sidebar row asked of a chat not open yet
  useEffect(() => {
    setFind(null)
    setFocus(null)
    setSkillOpen(false)
    const next = afterOpen.current
    afterOpen.current = null
    if (next && next.id === convId && convActions) next.act(convActions)
  }, [convId])
  // Tabs: the routed conversation joins them; closing the open one moves to its neighbour (or the draft).
  const [allTabs, setTabs] = useTabs()
  const tabs = liveTabs(allTabs, s)
  useEffect(() => void (convId && !allTabs.includes(convId) && setTabs([...allTabs, convId])), [convId])
  const [split, setSplit] = useState<string | null>(null)
  const roomForTwo = useMedia('(min-width: 700px)') // narrower, the message boxes no longer fit side by side
  const second = roomForTwo && split && split !== convId && tabs.includes(split) ? split : null
  const focusedPane = useFocusedPane()
  const activePane = second && focusedPane === second ? second : convId
  useEffect(() => (second ? show(second) : undefined), [second])
  const closeTab = (id: string) => {
    const i = tabs.indexOf(id)
    const rest = tabs.filter((x) => x !== id)
    rememberClosed([id])
    setTabs(rest)
    if (split === id) setSplit(null)
    if (id === convId) location.hash = rest.length ? `#/c/${encodeURIComponent(rest[Math.min(i, rest.length - 1)]!)}` : '#/novo'
  }
  // A chat beside this one joins the tabs first (the second pane shows only a tab).
  const openBeside = (id: string) => {
    if (!allTabs.includes(id)) setTabs([...allTabs, id])
    setSplit(id)
  }
  // "/side" and "/btw": the side chat opens beside this conversation.
  useEffect(() => {
    const on = (e: Event) => openBeside((e as CustomEvent<string>).detail)
    addEventListener(SIDE_OPEN, on)
    return () => removeEventListener(SIDE_OPEN, on)
  }, [allTabs])
  // Split: the other most recent tab (or another conversation in scope) beside this one; again closes it.
  const other = tabs.filter((x) => x !== convId).at(-1) ?? scopeList(s, scope).find((c) => c.id !== convId)?.id ?? null
  const toggleSplit = () => setSplit(second ? null : other)
  const toggleTerminal = () => {
    if (panel && tab === 'terminal') setPanel(false)
    else {
      setPanel(true)
      setTab('terminal')
      side.close()
    }
  }
  const showChanges = (f: ChangesFocus | null) => (setPanel(true), setTab('changes'), setFocus(f), side.close())
  // "Ver mudanças", turn headers, comment chips (store.openChanges) and Ctrl/Cmd+D outside text fields open Mudanças.
  const chords = useExtra('keys', resolveChords) // Configurações → Atalhos
  const [unpinConfirm, setUnpinConfirm] = useState<ConversationEntry | null>(null)
  const activeQueued = useQueueRows(activePane ?? '')
  const req = useChangesRequest()
  const seen = useRef(req?.n)
  useEffect(() => {
    if (!req || req.n === seen.current) return
    seen.current = req.n
    if (req.convId === convId) showChanges(req.focus)
  }, [req?.n])
  useEffect(() => {
    if (modalOpen) return
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || inEditorOrTerminal(e.target) || !matchChord(e, chords.toggleSidebar)) return
      e.preventDefault()
      if (float || narrowSide) {
        if (side.open) side.close()
        else side.show()
      } else {
        toggleSideHidden()
      }
    }
    addEventListener('keydown', on)
    return () => {
      removeEventListener('keydown', on)
    }
  }, [modalOpen, chords.toggleSidebar, float, narrowSide, side, toggleSideHidden])
  // Production's window shortcuts (Configurações → Atalhos). Nothing fires inside the code editor (.monaco-editor) or a terminal.
  useEffect(() => {
    if (modalOpen) return
    const sidebarConvIds = (): string[] => {
      const seenIds = new Set<string>()
      const ids: string[] = []
      for (const a of document.querySelectorAll<HTMLAnchorElement>('[data-testid="sidebar"] nav.tree a.conv-row[href^="#/c/"]')) {
        const href = a.getAttribute('href')
        if (!href) continue
        const id = decodeURIComponent(href.slice(4))
        if (seenIds.has(id)) continue
        seenIds.add(id)
        ids.push(id)
      }
      if (ids.length > 0) return ids
      const projects: (string | null)[] = [...(s?.projects ?? []).filter((p) => !p.archived).map((p) => p.id), null]
      for (const pid of projects) {
        for (const c of scopeList(s, pid)) {
          if (seenIds.has(c.id)) continue
          seenIds.add(c.id)
          ids.push(c.id)
        }
      }
      return ids
    }
    const stepConv = (dir: -1 | 1) => {
      const ids = sidebarConvIds()
      if (!ids.length) return
      const next = adjacentConv(ids, convId && ids.includes(convId) ? convId : null, dir)
      if (next && next !== convId) location.hash = `#/c/${encodeURIComponent(next)}`
    }
    const composerRoot = (): ParentNode =>
      (second ? document.querySelector('.chat[data-active]') : null)
      ?? document.querySelector('.chat, .draft')
      ?? document
    const openComposerMenu = (kind: 'model' | 'access' | 'effort'): boolean => {
      const root = composerRoot()
      if (kind === 'access') {
        const btn = root.querySelector<HTMLButtonElement>('[data-testid="access-chip"]')
        if (!btn) return false
        const popId = btn.getAttribute('popovertarget')
        const pop = popId ? document.getElementById(popId) : null
        const wasOpen = !!pop?.matches(':popover-open')
        btn.click()
        if (!wasOpen) {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const target = (pop ?? document).querySelector<HTMLButtonElement>('[data-testid="access-form"] [aria-checked="true"]')
                ?? (pop ?? document).querySelector<HTMLButtonElement>('[data-testid="access-form"] button')
              target?.focus({ preventScroll: true })
            })
          })
        }
        return true
      }
      const btn = root.querySelector<HTMLButtonElement>('[data-testid="model-chip"]')
      if (!btn) return false
      if (kind === 'model') {
        btn.click()
        return true
      }
      const popId = btn.getAttribute('popovertarget')
      const pop = popId ? document.getElementById(popId) : null
      const isOpen = !!pop?.matches(':popover-open')
      if (isOpen && pop?.querySelector('[data-testid="model-effort"]')?.contains(document.activeElement)) {
        btn.click()
        return true
      }
      if (!isOpen) btn.click()
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const effortEl = (pop ?? document).querySelector('[data-testid="model-effort"]')
          const target = effortEl?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')
            ?? effortEl?.querySelector<HTMLButtonElement>('button')
          target?.focus({ preventScroll: true })
        })
      })
      return true
    }
    const activeConv = activePane ? s?.conversations.find((c) => c.id === activePane) : undefined
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || inEditorOrTerminal(e.target)) return
      if (matchChord(e, chords.toggleThreadPanel)) {
        e.preventDefault()
        if (convId) setThreadPanel((v) => !v)
        return
      }
      if (matchChord(e, chords.toggleTerminal)) {
        e.preventDefault()
        if (convId) toggleTerminal()
        return
      }
      if (matchChord(e, chords.toggleRightPanel)) {
        e.preventDefault()
        if (convId) {
          if (panel) setPanel(false)
          else { setPanel(true); side.close() }
        }
        return
      }
      if (matchChord(e, chords.splitChat)) {
        e.preventDefault()
        if (convId && (second || other)) toggleSplit()
        return
      }
      if (matchChord(e, chords.newChat)) {
        e.preventDefault()
        startNewThread(convId ? s?.conversations.find((c) => c.id === convId) : undefined)
        return
      }
      if (matchChord(e, chords.usage)) {
        e.preventDefault()
        location.hash = '#/uso'
        return
      }
      if (matchChord(e, chords.back)) {
        e.preventDefault()
        history.back()
        return
      }
      if (matchChord(e, chords.forward)) {
        e.preventDefault()
        history.forward()
        return
      }
      if (matchChord(e, chords.prevConv)) {
        e.preventDefault()
        stepConv(-1)
        return
      }
      if (matchChord(e, chords.nextConv)) {
        e.preventDefault()
        stepConv(1)
        return
      }
      if (matchChord(e, chords.pickTheme)) {
        e.preventDefault()
        location.hash = '#/configuracoes/aparencia'
        return
      }
      if (matchChord(e, chords.cycleAppearance)) {
        e.preventDefault()
        const cur = document.documentElement.dataset.themeSource
        const next = cur === 'system' ? 'light' : cur === 'light' ? 'dark' : 'system'
        setTheme(next)
        return
      }
      if (matchChord(e, chords.modelPicker)) {
        if (openComposerMenu('model')) e.preventDefault()
        return
      }
      if (matchChord(e, chords.accessMode)) {
        if (openComposerMenu('access')) e.preventDefault()
        return
      }
      if (matchChord(e, chords.effort)) {
        if (openComposerMenu('effort')) e.preventDefault()
        return
      }
      if (activeConv && matchChord(e, chords.copyConvRef)) {
        e.preventDefault()
        copyText(activeConv.id)
        return
      }
      if (activeConv && matchChord(e, chords.pinConv)) {
        e.preventDefault()
        if (activeConv.pinnedAt != null && getClientSetting('confirmThreadUnpin') === true) setUnpinConfirm(activeConv)
        else void pinConversation(activeConv.id, activeConv.pinnedAt == null)
        return
      }
      if (activeConv && matchChord(e, chords.settle)) {
        e.preventDefault()
        const settled = effectiveSettled(activeConv, s?.settings.prefs, Date.now())
        void settleConversation(activeConv.id, !settled)
        return
      }
      if (convId && matchChord(e, chords.projectSearch)) {
        e.preventDefault()
        requestProjectSearch()
        setPanel(true)
        setTab('files')
        side.close()
        return
      }
      if (activePane && matchChord(e, chords.steerQueued)) {
        const editingId = drafts.get(activePane)?.editing?.deliveryId
        const row = activeQueued.find((r) => !isSteeringRow(r.q) && r.q.deliveryId !== editingId)
        if (!row) return
        e.preventDefault()
        void steerQueued(row.q.deliveryId)
      }
    }
    addEventListener('keydown', on)
    return () => {
      removeEventListener('keydown', on)
    }
  }, [modalOpen, chords, convId, activePane, second, s, side, activeQueued])
  useEffect(() => {
    if (modalOpen || !convId) return
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !matchChord(e, chords.changes) || editable(e.target) || inEditorOrTerminal(e.target)) return
      e.preventDefault()
      showChanges(null)
    }
    addEventListener('keydown', on)
    return () => {
      removeEventListener('keydown', on)
    }
  }, [modalOpen, convId, chords.changes])
  // Ctrl/Cmd+W closes the file on screen, else the open chat's tab (the window stays; a terminal keeps its own Ctrl+W).
  useEffect(() => {
    if (modalOpen || !convId) return
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || chordFromEvent(e) !== 'mod+w' || (e.target instanceof Element && e.target.closest('[data-terminal], .term, .xterm'))) return
      e.preventDefault()
      if (activeFile) closeFile(activeFile.key)
      else closeTab(activePane ?? convId)
    }
    addEventListener('keydown', on)
    return () => {
      removeEventListener('keydown', on)
    }
  })
  // Ctrl/Cmd+Shift+T brings back the last panel tab closed in this conversation.
  useEffect(() => {
    if (modalOpen || !convId) return
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || inEditorOrTerminal(e.target) || !matchChord(e, chords.reopenTab)) return // Ctrl/Cmd+Shift+T types nothing, so it works from the composer too
      e.preventDefault()
      if (panelDo(convId, P.reopen)) return setPanel(true)
      const live = new Set(chats(s).map((c) => c.id))
      const id = takeClosed((x) => live.has(x) && !tabs.includes(x))
      if (id) location.hash = `#/c/${encodeURIComponent(id)}`
    }
    addEventListener('keydown', on)
    return () => {
      removeEventListener('keydown', on)
    }
  }, [modalOpen, convId, chords.reopenTab, tabs, s])
  const convIdRef = useRef(convId)
  convIdRef.current = convId
  useEffect(() => {
    if (modalOpen || !convId) return
    // Ctrl/Cmd+F from anywhere in the window (outside editor/terminal); pressed again it refocuses the open bar.
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || inEditorOrTerminal(e.target) || !matchChord(e, chords.find)) return
      e.preventDefault()
      setFind((cur) => cur ?? { seq: 0 })
      document.querySelector<HTMLInputElement>('[data-testid=find] input')?.focus()
    }
    addEventListener('keydown', on)
    return () => {
      removeEventListener('keydown', on)
    }
  }, [modalOpen, convId, chords.find])
  // Ctrl/Cmd+P: quick open a project file; it opens in the panel's Arquivos tab.
  const [quick, setQuick] = useState(false)
  // Files open as tabs in the main area (the tree stays in the panel). Each belongs to its conversation's project.
  const [fileTabs, setFileTabs] = useState<{ key: string; conv: string; path: string; line?: number | undefined; seq: number; root?: boolean }[]>([])
  const [fileOn, setFileOn] = useState<string | null>(null)
  const openPath = (path: string, line?: number) => {
    if (!convId) return
    const key = `${convId}\0${path}\0root`
    setFileTabs((l) => (l.some((f) => f.key === key) ? l.map((f) => (f.key === key ? { ...f, line, seq: f.seq + 1 } : f)) : [...l, { key, conv: convId, path, line, seq: 0, root: true }]))
    setFileOn(key)
  }
  const closeFile = (key: string) => (setFileTabs((l) => l.filter((f) => f.key !== key)), fileOn === key && setFileOn(null))
  const myFiles = fileTabs.filter((f) => f.conv === convId)
  const activeFile = myFiles.find((f) => f.key === fileOn) ?? null
  const [wrap, setWrap] = useState(() => getClientSetting('wordWrap') === true)
  useEffect(() => {
    if (modalOpen || !convId) return
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || inEditorOrTerminal(e.target) || !matchChord(e, chords.quickOpen)) return
      e.preventDefault()
      setQuick(true)
    }
    addEventListener('keydown', on)
    return () => {
      removeEventListener('keydown', on)
    }
  }, [modalOpen, convId, chords.quickOpen])
  const entry = s?.conversations.find((c) => c.id === convId)
  const agent = s?.agents.find((a) => a.id === entry?.agentId)
  // System notices: a turn that ended or an agent waiting, for conversations not on screen (shared/notify.ts).
  const prefsNow = usePrefs()
  // The engine writes in the app's language (names of copies, summaries, instructions): told once by the owner's own page,
  // and again when the language changes there. Paired devices and guests keep theirs to themselves.
  const ownPage = !!s && !s.caller?.guest && !s.caller?.deviceId
  useEffect(() => {
    if (ownPage && s.settings.lang !== prefsNow.lang) void command('settings.update', { lang: prefsNow.lang })
  }, [ownPage, prefsNow.lang])
  const seenConvs = useRef<ReturnType<typeof snapshotOf> | null>(null)
  useEffect(() => {
    if (!s) return
    const prev = seenConvs.current
    seenConvs.current = snapshotOf(s.conversations)
    const mode = getClientSetting('notificationMode')
    const popup = prefsNow.notify && typeof Notification !== 'undefined' && Notification.permission === 'granted'
    const sound = mode === 'sound' || mode === 'notifications-and-sound'
    // "Notificações dentro do app": while this window is in front, a toast instead of the system notice.
    const inApp = getClientSetting('inAppNotificationsEnabled') === true && document.visibilityState === 'visible' && document.hasFocus()
    if (!prev || (!popup && !sound && !inApp)) return
    const routines = new Set((s.routines ?? []).map((r) => r.conversationId))
    const news = notices(prev, s.conversations, { focusedConv: document.hasFocus() ? (convId ?? null) : null, routines })
    if (sound && news.length) beep() // one, however many chats
    for (const n of news) {
      if (inApp) {
        toast({ text: `${t(`notify.${n.kind}`)}: ${n.title || t('chat.newTitle')}`, open: n.convId })
        continue
      }
      if (!popup) continue
      const note = new Notification(t(`notify.${n.kind}`), { body: n.title || t('chat.newTitle'), tag: n.convId, silent: sound })
      note.onclick = () => (window.focus(), window.desktop?.toFront?.(), (location.hash = `#/c/${encodeURIComponent(n.convId)}`))
    }
  }, [s?.conversations])
  // The sidebar shows the open conversation's scope (a link, Ctrl+K, a notice, "Virar projeto"); picking another scope afterwards sticks.
  const owner = entry ? entry.projectId : undefined
  useEffect(() => void (owner !== undefined && owner !== scope && setScope(owner)), [convId, owner])

  const guest = s?.caller?.guest
  const shared = guest?.kind === 'project' ? guest.targetId : null
  useEffect(() => {
    if (s) noteGuest(!!guest)
    if (shared && scope !== shared) setScope(shared) // a guest has this one project: their new chats are in it
  }, [!s, !guest, shared, scope])

  const openPanelTab = (next: PanelTab) => {
    if (next === 'changes') return showChanges(null)
    setPanel(true)
    setTab(next)
    side.close()
  }
  const convActions: ConvActions | null = convId ? {
    openPanel: openPanelTab,
    openQuickOpen: () => (setQuick(true), side.close()),
    openFind: (q, n) => {
      setFileOn(null) // the bar is part of the chat, which a file tab covers
      setFind((cur) => (q ? { q, n, seq: (cur?.seq ?? 0) + 1 } : cur ?? { seq: 0 }))
      side.close()
      requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[data-testid=find] input')?.focus())
    },
    openCreateSkill: () => (setSkillOpen(true), side.close()),
    toggleSplit: () => (toggleSplit(), side.close()),
    splitWith: (id) => (openBeside(id), side.close()),
    split: !!second,
    closeTab: () => (closeTab(convId), side.close()),
  } : null

  const isConversation = !flowId && !routinesPage && !teamPage && !brainPage && !usagePage && !botsPage && !prsPage
  const hasComposer = isConversation && (convId === null || (!!convId && !activeFile))

  const workspaceRoute = flowId
    ? `routine:${decodeURIComponent(flowId)}`
    : routinesPage ? 'routines'
    : teamPage ? 'team'
    : brainBoard ? 'brain/board'
    : brainPage ? 'brain'
    : usagePage ? 'usage'
    : botsPage ? 'bots'
    : prsPage ? 'prs'
    : convId ? `conversation:${convId}`
    : 'draft'
  const focusedWorkspaceCandidate = isConversation ? (activePane ?? convId ?? null) : null
  const focusedWorkspaceId = focusedWorkspaceCandidate && s?.conversations.some((c) => c.id === focusedWorkspaceCandidate)
    ? focusedWorkspaceCandidate
    : null
  const workspaceHooksRef = useRef<AgentPanelHooks>({
    openPanel: () => { setPanel(true) },
    openFile: () => {},
    openChanges: () => {},
    resolvePullUrl: () => null,
  })
  workspaceHooksRef.current = {
    openPanel: () => { setPanel(true) },
    openFile: (targetConvId, path) => {
      const key = `${targetConvId}\0${path}`
      setFileTabs((l) => (l.some((f) => f.key === key) ? l : [...l, { key, conv: targetConvId, path, seq: 0 }]))
      setFileOn(key)
    },
    openChanges: (targetConvId, path) => {
      if (targetConvId === convIdRef.current) {
        setPanel(true)
        setFocus(path ? { path } : null)
      }
    },
    resolvePullUrl: (targetConvId, target) => {
      if (parsePullUrl(target)) return target
      const convEntry = s?.conversations.find((c) => c.id === targetConvId)
      if (!convEntry) return null
      const trimmed = target.trim()
      const numMatch = /^#?(\d+)$/.exec(trimmed)
      if (numMatch) {
        const num = Number(numMatch[1])
        return convEntry.prs.find((p) => p.number === num)?.url ?? null
      }
      return convEntry.prs.find((p) => `${p.repo}#${p.number}`.toLowerCase() === trimmed.toLowerCase())?.url ?? null
    },
  }
  useEffect(() => {
    const offPanel = onWorkspacePanelAction(receiveAgentPanelAction)
    const offBrowser = onBrowserAction((req) => { void handleBrowserAction(req) })
    return () => {
      offPanel()
      offBrowser()
    }
  }, [])
  useEffect(() => {
    setFocusedWorkspaceConv(focusedWorkspaceId, {
      openPanel: () => workspaceHooksRef.current.openPanel(),
      openFile: (id, p) => workspaceHooksRef.current.openFile(id, p),
      openChanges: (id, p) => workspaceHooksRef.current.openChanges(id, p),
      resolvePullUrl: (id, target) => workspaceHooksRef.current.resolvePullUrl(id, target),
    })
    return () => {
      setFocusedWorkspaceConv(null, null)
    }
  }, [focusedWorkspaceId])
  useWorkspaceSync({
    convId: focusedWorkspaceId,
    route: workspaceRoute,
    panelOpen: panel && !!entry,
    activeFilePath: activeFile?.path ?? null,
  })

  const gone = useGone(convId ?? '')
  const activeProject = s?.projects.find((p) => p.id === (entry ? entry.projectId : scope)) ?? null
  // One place at a time: in the open chat's foot, else floating over whatever page (or Settings) is in front.
  const toastsInChat = !!convId && !activeFile && !modalOpen
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
  const tipKey = (label: string, chord: string) => `${label} (${formatChord(chord, isMac)})`
  return (
    <>
    <div className="main" inert={modalOpen || undefined} aria-hidden={modalOpen || undefined} data-panel={panel && entry ? (diff ? 'diff' : 'on') : undefined} data-side={(panel && !!entry && float) ? 'float' : sideHidden ? 'hidden' : undefined} data-side-anim={sideAnim ? '' : undefined}>
      <Sidebar side={side} current={convId ?? null} page={routinesPage ? 'routines' : teamPage ? 'team' : brainPage ? 'brain' : usagePage ? 'usage' : botsPage ? 'bots' : prsPage ? 'prs' : null} convActions={convActions} modalOpen={modalOpen} canOpenBeside={roomForTwo && !!(second || other)}
        onOpenThen={(id, act) => ((afterOpen.current = { id, act }), (location.hash = `#/c/${encodeURIComponent(id)}`))} />
      {side.scrim}
      <main className="col conversation" data-testid="conversation">
        <header className="top">
          {side.openButton}
          <button
            className="icon-btn side-collapse-btn"
            data-testid="sidebar-collapse"
            type="button"
            aria-label={t(sideHidden ? 'side.open' : 'side.close')}
            title={t(sideHidden ? 'side.open' : 'side.close')}
            onClick={toggleSideHidden}
          >
            <PanelLeftIcon size={16} />
          </button>
          {isConversation ? (
            <HeaderBreadcrumb
              entry={entry}
              projectName={activeProject?.name ?? null}
              projectId={activeProject?.id ?? null}
              activeFile={activeFile}
              onCloseFile={closeFile}
            />
          ) : (
            <h1 className="title">
              {routinesPage ? t('rt.title') : teamPage ? t('teamPage.title') : brainPage ? t('rail.brain') : usagePage ? t('use.title') : botsPage ? t('bots.title') : prsPage ? t('pull.title') : ''}
            </h1>
          )}
          <RunningNowPill current={convId ?? null} />
          {convId && (
            <ConvHeader
              convId={convId}
              entry={entry}
              panel={panel}
              threadPanel={threadPanel}
              terminalOpen={panel && tab === 'terminal'}
              threadPanelTip={tipKey(t('td.title'), chords.toggleThreadPanel)}
              terminalTip={tipKey(t('term.tab'), chords.toggleTerminal)}
              rightPanelTip={tipKey(t(panel ? 'panel.close' : 'panel.open'), chords.toggleRightPanel)}
              onThreadPanel={() => setThreadPanel((v) => !v)}
              onPanel={() => (panel ? setPanel(false) : (setPanel(true), side.close()))}
              onTerminal={toggleTerminal}
              skillOpen={skillOpen}
              onOpenSkill={() => setSkillOpen(true)}
              onCloseSkill={() => setSkillOpen(false)}
            />
          )}
        </header>
        <Bands showRecovered={isConversation} />
        <GuestBand />
        <UpdateBand />
        {!hasComposer && <OfflineBand />}
        {convId && !!activeFile && <ProviderBand provider={agent?.provider || null} />}
        {flowId ? <FlowEditor routineId={decodeURIComponent(flowId)} /> : routinesPage ? <Routines /> : teamPage ? <TeamPage initialProjectId={teamProjectId ? decodeURIComponent(teamProjectId) : undefined} /> : brainPage ? <Brain scope={scope} initialTab={brainBoard ? 'board' : undefined}
          initialNote={brainNote ? { scope: decodeURIComponent(brainNote[1]!), path: decodeURIComponent(brainNote[2]!) } : undefined} /> : usagePage ? <Usage /> : botsPage ? <Bots /> : prsPage ? <Pulls hash={hash} /> : <div className="body conv-body">
          {threadPanel && convId && entry && (
            <ThreadPanelCard
              convId={convId}
              entry={entry}
              busy={!!entry.activeTurn && ACTIVE.includes(entry.activeTurn.state)}
              onClose={() => setThreadPanel(false)}
              onOpenChanges={() => openChanges(convId, { scope: { kind: 'uncommitted' } })}
              onOpenTerminal={() => (setPanel(true), setTab('terminal'), side.close())}
            />
          )}
          {convId === null && <NewDraft scope={scope} />}
          {convId && activeFile && (
            <div className="file-main" data-testid="file-main">
              <FilePreview key={activeFile.key} convId={convId} path={activeFile.path} {...(activeFile.line ? { line: activeFile.line } : {})} lineSeq={activeFile.seq} root={activeFile.root} wrap={wrap} onWrap={() => setWrap(!wrap)} onBack={() => closeFile(activeFile.key)}
                canComment={false} cards={NO_FILE_CARDS} onComment={() => {}} editable />
            </div>
          )}
          {convId && !activeFile && (
            <div className={second ? 'chat pane-1' : 'chat'} data-active={second && activePane === convId ? '' : undefined}
              onFocusCapture={second ? () => focusPane(convId) : undefined} onPointerDown={second ? () => focusPane(convId) : undefined}>
              {second && (
                <PaneHeader convId={convId} s={s} active={activePane === convId}
                  onClose={() => ((location.hash = `#/c/${encodeURIComponent(second)}`), setSplit(null))} />
              )}
              {find && <Find key={`${convId}:${find.seq}`} convId={convId} initial={find.q} n={find.n} onClose={() => setFind(null)} />}
              <ConvBody convId={convId} />
              <div className="chat-foot">
                {toastsInChat && <Toasts />}
                {entry?.archived ? <ArchivedFoot convId={convId} /> : !gone && <Composer key={convId} convId={convId} onTerminal={() => (setPanel(true), setTab('terminal'), side.close())} />}
              </div>
            </div>
          )}
          {convId && second && <SecondPane convId={second} s={s} active={activePane === second} onClose={() => setSplit(null)} />}
        </div>}
      </main>
      <Panel open={panel && !!entry} entry={entry} focus={focus} onClose={() => setPanel(false)} onOpenFile={openPath} activePath={activeFile?.path ?? null} />
      {quick && convId && <QuickOpen convId={convId} onClose={() => setQuick(false)}
        onPick={(path) => (setQuick(false), setPanel(true), setTab('files'), openPath(path), side.close())} />}
      {unpinConfirm && (
        <ConfirmDialog
          testid="confirm-unpin"
          title={t('conv.confirm.unpin')}
          body={t('conv.confirm.unpinBody', { title: unpinConfirm.title || t('chat.newTitle') })}
          confirm={t('conv.confirm.unpinDo')}
          onClose={() => setUnpinConfirm(null)}
          onConfirm={() => pinConversation(unpinConfirm.id, false)}
        />
      )}
      <ChatTargetMenu />
    </div>
    {!toastsInChat && <div className="shell-toasts"><Toasts /></div>}
    </>
  )
}

/** Slim header for each pane in split view: status dot, single-line title, close button, and 2 px accent hairline when active. */
function PaneHeader({ convId, s, active, makeMain, onClose }: { convId: string; s: StateView | null; active: boolean; makeMain?: boolean; onClose(): void }) {
  const t = useT()
  const conv = s?.conversations.find((c) => c.id === convId)
  const title = conv?.title || t('chat.newTitle')
  const state = (conv?.pendingAttention ?? 0) > 0 ? 'waiting' : conv?.activeTurn ? 'working' : 'idle'
  return (
    <header className="pane-head" data-active={active || undefined}>
      <span className="pane-dot" data-state={state} aria-hidden="true" />
      {makeMain ? (
        <a className="pane-title" href={`#/c/${encodeURIComponent(convId)}`} title={t('tabs.makeMain')}>{title}</a>
      ) : (
        <span className="pane-title" title={title}>{title}</span>
      )}
      <button type="button" className="icon-btn pane-close" aria-label={t('tabs.unsplit')} title={t('tabs.unsplit')} onClick={onClose}>
        <XIcon size={14} />
      </button>
    </header>
  )
}

/** The split's other conversation: its own timeline and composer. Find, the panel and toasts stay with the main one. */
function SecondPane({ convId, s, active, onClose }: { convId: string; s: StateView | null; active: boolean; onClose(): void }) {
  const t = useT()
  const title = s?.conversations.find((c) => c.id === convId)?.title || t('chat.newTitle')
  return (
    <section className="chat pane-2" data-testid="pane-2" data-active={active || undefined} aria-label={title} onFocusCapture={() => focusPane(convId)} onPointerDown={() => focusPane(convId)}>
      <PaneHeader convId={convId} s={s} active={active} makeMain onClose={onClose} />
      <ConvBody convId={convId} />
      <div className="chat-foot">
        <Composer key={convId} convId={convId} hideGlobalBanners />
      </div>
    </section>
  )
}

/** Never here, or deleted: the engine still has a deleted chat's page, but the list no longer shows it. */
function useGone(convId: string): boolean {
  const c = useConvMeta(convId)
  const listed = useStore((app) => !app.state || app.state.conversations.some((x) => x.id === convId))
  return !!c && !c.pending.length && (c.error === 'gone' || (c.loaded && !listed))
}

/** An archived chat takes no messages: what happened and the way back, where the message box would be. */
function ArchivedFoot({ convId }: { convId: string }) {
  const t = useT()
  return (
    <div className="tl-settled" data-testid="archived-footer" role="status">
      <span>{t('conv.archivedLabel')}</span>
      <span aria-hidden="true">·</span>
      <button type="button" className="tl-settled-reopen" data-testid="archived-restore" onClick={() => void archiveConversation(convId, false)}>
        {t('conv.menu.unarchive')}
      </button>
    </div>
  )
}

function ConvBody({ convId }: { convId: string }) {
  const t = useT()
  if (useGone(convId)) {
    return (
      <div className="empty">
        <EmptyState
          icon={<ChatIcon size={18} />}
          title={t('nav.gone')}
          action={<a className="btn" href="#/">{t('empty.goHome')}</a>}
        />
      </div>
    )
  }
  return <Timeline convId={convId} />
}

function NewDraft({ scope }: { scope: string | null }) {
  const t = useT()
  const s = useEngineState()
  const project = s?.projects.find((p) => p.id === scope)
  return (
    <div className="draft">
      <div className="hero-box">
        <h2 className="hero">{t('chat.heroNone')}</h2>
        {s?.caller?.guest ? (
          <p className="hero-sub"><strong className="hero-proj">{project?.name ?? t('side.noProject')}</strong></p>
        ) : (
          <OpenFolderButton name={project?.name} title={project ? `${project.folder}\n${t('proj.openOther')}` : undefined} />
        )}
        {project && !s?.caller?.guest && (
          <p className="hero-sub">
            <button type="button" className="hero-link" data-testid="draft-no-project" onClick={() => (drafts.move(newDraftKey(scope), newDraftKey(null)), setScope(null))}>
              {t('chat.heroNoProject')}
            </button>
          </p>
        )}
      </div>
      <Composer key={newDraftKey(scope)} draftKey={newDraftKey(scope)} projectId={scope} />
      <HomeCards scope={scope} />
    </div>
  )
}

function ContextRing({ pct }: { pct: number }) {
  const r = 6
  const c = 2 * Math.PI * r
  const clamped = Math.max(0, Math.min(100, pct))
  const filled = (clamped / 100) * c
  return (
    <svg className="ctx-ring" width={16} height={16} viewBox="0 0 16 16" aria-hidden="true">
      <circle className="ctx-ring-track" cx="8" cy="8" r={r} fill="none" strokeWidth="2" />
      <circle
        className="ctx-ring-fill"
        cx="8"
        cy="8"
        r={r}
        fill="none"
        strokeWidth="2"
        strokeDasharray={`${filled.toFixed(2)} ${c.toFixed(2)}`}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
      />
    </svg>
  )
}

const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

const CTX_CATEGORIES: readonly { key: ContextCategoryKey; label: Key; color: string; isFree?: boolean }[] = [
  { key: 'instructions', label: 'hdr.ctx.cat.instructions', color: 'var(--accent)' },
  { key: 'messages', label: 'hdr.ctx.cat.messages', color: 'var(--agent-1)' },
  { key: 'files', label: 'hdr.ctx.cat.files', color: 'var(--success)' },
  { key: 'tools', label: 'hdr.ctx.cat.tools', color: 'var(--warning)' },
  { key: 'free', label: 'hdr.ctx.cat.free', color: 'var(--text-3)', isFree: true },
]

const CTX_CELLS = 80

function ContextDetail({ sess, agent, convId, busy, close }: { sess: SessionView; agent: AgentView | undefined; convId: string; busy: boolean; close(): void }) {
  const t = useT()
  const guest = !!useEngineState()?.caller?.guest
  const conv = useConv(convId)
  const [hoverCat, setHoverCat] = useState<ContextCategoryKey | null>(null)
  const used = Math.max(0, sess.contextTokens ?? 0)
  const total = Math.max(1, sess.contextWindow ?? 1)
  const leftTokens = Math.max(0, total - used)
  const pctTotal = Math.min(100, Math.round((100 * used) / total))
  const tone = pctTotal >= 95 ? 'danger' : pctTotal >= AUTO_COMPACT_PCT ? 'warn' : undefined
  const rawBreakdown = (sess as SessionView & { contextBreakdown?: ContextBreakdown }).contextBreakdown
  const map = computeContextMap({
    used,
    total,
    rawBreakdown,
    instructionsText: agent?.instructions,
    messages: conv?.messages,
    turns: conv ? Object.values(conv.turns) : undefined,
    tools: conv ? Object.values(conv.tools).flat() : undefined,
  })
  const catByKey = new Map(CTX_CATEGORIES.map((c) => [c.key, c]))
  const rows = map.rows.map((r) => {
    const cat = catByKey.get(r.key)!
    return { ...cat, tokens: r.tokens, pct: r.pct }
  })
  const usedSegments = rows.filter((r) => !r.isFree && r.tokens > 0)
  const segSum = usedSegments.reduce((acc, r) => acc + r.tokens, 0)
  const segScale = segSum > total ? total / segSum : 1
  const cells: { key: ContextCategoryKey; color: string | null }[] = []
  for (const seg of usedSegments) {
    const count = Math.max(1, Math.round((CTX_CELLS * seg.tokens * segScale) / total))
    for (let i = 0; i < count && cells.length < CTX_CELLS; i++) cells.push({ key: seg.key, color: seg.color })
  }
  while (cells.length < CTX_CELLS) cells.push({ key: 'free', color: null })
  return (
    <div className="ctx-pop" data-testid="context-pop">
      <div className="ctx-head">
        <span className="ctx-title">{t('hdr.ctx.title')}</span>
        {sess.model && (
          <span className="ctx-model-pill" title={sess.model}>
            <ProviderMark provider={sess.provider} size={12} />
            <span>{sess.model}</span>
          </span>
        )}
      </div>
      <div className="ctx-hero">
        <div className="ctx-hero-nums">
          <strong className="ctx-hero-used">{kTokens(used)}</strong>
          <span className="ctx-hero-of">{t('ctx.ofTokens', { total: kTokens(total) })}</span>
        </div>
        <span className="ctx-pct-badge" data-tone={tone}>{pctTotal}%</span>
      </div>
      <div className="ctx-matrix" aria-hidden="true">
        {cells.map((cell, idx) => (
          <span
            key={idx}
            className="ctx-cell"
            data-dim={hoverCat && hoverCat !== cell.key ? 'true' : undefined}
            style={cell.color ? { background: cell.color } : undefined}
          />
        ))}
      </div>
      <div className="ctx-bar-wrap">
        <div className="ctx-bar" data-testid="ctx-map-bar" aria-hidden="true">
          <div className="ctx-bar-fill">
            {usedSegments.map((seg) => (
              <span
                key={seg.key}
                className="ctx-seg"
                data-seg={seg.key}
                data-dim={hoverCat && hoverCat !== seg.key ? 'true' : undefined}
                style={{ width: `${(100 * seg.tokens * segScale) / total}%`, background: seg.color }}
              />
            ))}
          </div>
          <span className="ctx-tick" style={{ left: `${AUTO_COMPACT_PCT}%` }} />
        </div>
        <div className="ctx-bar-foot">
          {map.estimated && <span className="ctx-est">{t('hdr.ctx.estimated')}</span>}
          <span className="ctx-tick-label">{t('hdr.ctx.compactAt', { pct: AUTO_COMPACT_PCT })}</span>
        </div>
      </div>
      <ul className="ctx-rows" onMouseLeave={() => setHoverCat(null)}>
        {rows.map((r) => (
          <li
            key={r.key}
            className="ctx-row"
            data-testid={`ctx-row-${r.key}`}
            data-zero={r.tokens === 0 || undefined}
            data-active={hoverCat === r.key || undefined}
            onMouseEnter={() => setHoverCat(r.key)}
          >
            <span className="ctx-dot" style={{ background: r.color }} aria-hidden="true" />
            <span className="ctx-label">{t(r.label)}</span>
            <span className="ctx-tokens">{kTokens(r.tokens)}</span>
            <span className="ctx-pct">{r.pct}%</span>
          </li>
        ))}
      </ul>
      <div className="ctx-foot">
        <span className="ctx-foot-left" data-tone={tone}>{t('ctx.left', { left: kTokens(leftTokens) })}</span>
        {!guest && <button className="btn" type="button" data-testid="ctx-compact" disabled={busy} title={t(busy ? 'hdr.compactBusy' : 'hdr.compactHint')}
          onClick={() => (void compact(convId, true), close())}>
          {t('hdr.compact')}
        </button>}
      </div>
    </div>
  )
}

/** On a chat opened for a member of a team: which team it is and who answers. */
function TeamSign({ entry }: { entry: ConversationEntry }) {
  const t = useT()
  const s = useEngineState()
  const { team } = resolveTeam(s?.projects.find((p) => p.id === entry.projectId)?.team, s?.personalTeam)
  const member = channelNode(entry.channel) ? memberOf(team, entry.agentId, channelNode(entry.channel)) : null
  if (!member) return null
  const label = t(memberId(member) === team.leaderId ? 'teams.chatLeader' : 'teams.chatMember',
    { team: team.name || t('teams.unnamed'), name: member.name || s?.agents.find((a) => a.id === entry.agentId)?.name || '' })
  return (
    <a className="hdr-team-sign" data-testid="chat-team" href={`#/equipe${entry.projectId ? `/${encodeURIComponent(entry.projectId)}` : ''}`} title={`${label} · ${t('teams.chatOpen')}`}>
      <TeamIcon icon={team.icon} size={13} />
      <span>{label}</span>
    </a>
  )
}

/** Production-parity header breadcrumb: "<project monogram + name> / <thread title>" with double-click inline rename. */
function HeaderBreadcrumb({ entry, projectName, projectId, activeFile, onCloseFile }: {
  entry?: ConversationEntry
  projectName: string | null
  projectId: string | null
  activeFile: { key: string; path: string } | null
  onCloseFile(key: string): void
}) {
  const t = useT()
  const title = entry ? (entry.title || t('chat.newTitle')) : t('chat.newTitle')
  const [renaming, setRenaming] = useState(false)
  const [draft, setDraft] = useState(title)
  const committed = useRef(false)
  useEffect(() => {
    setRenaming(false)
    setDraft(title)
  }, [entry?.id, title])
  const startRename = () => {
    if (!entry) return
    committed.current = false
    setDraft(title)
    setRenaming(true)
  }
  const commit = (val: string) => {
    setRenaming(false)
    if (!entry) return
    const next = val.trim()
    if (!next || next === title) return
    void renameConversation(entry.id, next)
  }
  return (
    <nav className="hdr-crumb-nav" aria-label={t('side.pickScope')}>
      <button
        type="button"
        className="hdr-proj-btn crumb"
        title={projectName ? t('side.newIn', { project: projectName }) : t('side.pickScope')}
        onClick={() => { setScope(projectId); location.hash = '#/novo' }}
      >
        {projectName ? (
          <span className="hdr-monogram" aria-hidden="true">{deriveProjectIdentity(projectName).monogram}</span>
        ) : (
          <FolderIcon size={14} />
        )}
        <span className="hdr-proj-name crumb-name">{projectName ?? t('side.noProject')}</span>
      </button>
      <span className="crumb-sep" aria-hidden="true">/</span>
      {renaming ? (
        <input
          autoFocus
          className="hdr-title-input"
          data-testid="conv-title-input"
          aria-label={t('conv.menu.rename')}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={(e) => {
            if (committed.current) return
            committed.current = true
            commit(e.currentTarget.value)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter') {
              committed.current = true
              commit(e.currentTarget.value)
            } else if (e.key === 'Escape') {
              committed.current = true
              setRenaming(false)
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="hdr-title-btn"
          data-testid="conv-header-title"
          title={entry ? `${title} · ${t('td.renameHint')}` : title}
          onDoubleClick={entry ? startRename : undefined}
        >
          {title}
        </button>
      )}
      {entry && <TeamSign entry={entry} />}
      {activeFile && (
        <>
          <span className="crumb-sep" aria-hidden="true">/</span>
          <span className="hdr-file-pill" data-testid="file-tab">
            <span>{activeFile.path.slice(activeFile.path.lastIndexOf('/') + 1)}</span>
            <button type="button" className="tab-close" aria-label={t('common.close')} onClick={() => onCloseFile(activeFile.key)}>
              <XIcon size={12} />
            </button>
          </span>
        </>
      )}
    </nav>
  )
}

function ConvHeader({ convId, entry, panel, threadPanel, terminalOpen, threadPanelTip, terminalTip, rightPanelTip, onThreadPanel, onPanel, onTerminal, skillOpen, onOpenSkill, onCloseSkill }: {
  convId: string
  entry?: ConversationEntry
  panel: boolean
  threadPanel: boolean
  terminalOpen: boolean
  threadPanelTip: string
  terminalTip: string
  rightPanelTip: string
  onThreadPanel(): void
  onPanel(): void
  onTerminal(): void
  skillOpen: boolean
  onOpenSkill(): void
  onCloseSkill(): void
}) {
  const t = useT()
  const c = useConvMeta(convId)
  const agent = useEngineState()?.agents.find((a) => a.id === entry?.agentId)
  const [makingProject, setMakingProject] = useState(false)
  const sess = c?.session
  const pct = sess?.contextTokens && sess.contextWindow ? Math.round((100 * sess.contextTokens) / sess.contextWindow) : null
  const busy = !!c?.turn && ACTIVE.includes(c.turn.state)
  const appState = useEngineState()
  const isSettled = entry ? effectiveSettled(entry, appState?.settings.prefs, Date.now()) : false
  return (
    <div className="hdr-actions">
      {pct !== null && sess && (
        <Pop
          className="pill chip-btn ctx-pill"
          testid="compact-chip"
          label={t('hdr.context', { pct })}
          title={t('hdr.context', { pct })}
          width={340}
          button={
            <span className={pct >= 95 ? 'danger' : pct >= 80 ? 'warn' : undefined}>
              <ContextRing pct={pct} />
              <span className="ctx-pct-label">{pct}%</span>
            </span>
          }
        >
          {(close) => <ContextDetail sess={sess} agent={agent} convId={convId} busy={busy} close={close} />}
        </Pop>
      )}
      <Pop className="icon-btn" testid="conv-menu" label={t('hdr.menu')} width={makingProject ? 280 : 250}
        onOpenChange={(open) => !open && setMakingProject(false)} button={<MoreIcon size={16} />}>
        {(close) => (
          makingProject && entry ? (
            <ProjectForm entry={entry} done={() => (setMakingProject(false), close())} />
          ) : (
            <div className="menu">
              {entry?.worktree?.branch && (
                <button className="menu-item" type="button" data-testid="conv-menu-new-thread-on-branch" onClick={() => (void newThreadOnBranch(entry), close())}>
                  {t('conv.menu.newOnBranch')}
                </button>
              )}
              {sess?.state === 'open' && !appState?.caller?.guest && (
                <button className="menu-item" type="button" data-testid="conv-menu-compact" disabled={busy} title={t(busy ? 'hdr.compactBusy' : 'hdr.compactHint')}
                  onClick={() => (void compact(convId, true), close())}>
                  {t('hdr.compact')}
                </button>
              )}
              {entry && (
                <button className="menu-item" type="button" data-testid={isSettled ? 'conv-menu-unsettle' : 'conv-menu-settle'} disabled={!isSettled && busy}
                  onClick={() => (void settleConversation(entry.id, !isSettled), close())}>
                  {t(isSettled ? 'conv.menu.unsettle' : 'conv.menu.settle')}
                </button>
              )}
              {entry && (
                <button className="menu-item" type="button" data-testid="conv-menu-regenerate-title" disabled={entry.titlePending === true}
                  onClick={() => (void regenerateTitle(entry.id), close())}>
                  {t(entry.titlePending ? 'conv.menu.regeneratingTitle' : 'conv.menu.regenerateTitle')}
                </button>
              )}
              {entry && (
                <>
                  <div className="menu-sep" role="separator" />
                  <div className="menu-heading">{t('conv.menu.autoSettle')}</div>
                  <button className="menu-item" type="button" data-testid="conv-menu-auto-settle-toggle"
                    onClick={() => (void setAutoSettle(entry.id, entry.autoSettle === false), close())}>
                    {t(entry.autoSettle === false ? 'conv.menu.autoSettleFollow' : 'conv.menu.autoSettleNever')}
                  </button>
                </>
              )}
              {entry && !entry.projectId && (
                <button className="menu-item" type="button" data-testid="make-project" onClick={() => setMakingProject(true)}>
                  {t('proj.make')}
                </button>
              )}
              {entry?.projectId && (
                <button className="menu-item" type="button" data-testid="conv-menu-project-settings"
                  onClick={() => ((location.hash = `#/configuracoes/projetos/${encodeURIComponent(entry.projectId!)}`), close())}>
                  {t('conv.menu.projectSettings')}
                </button>
              )}
              {entry && (
                <>
                  <div className="menu-sep" role="separator" />
                  <div className="menu-heading">{t('conv.menu.copy')}</div>
                  <button className="menu-item" type="button" data-testid="conv-menu-copy-path" onClick={() => (copyText(entry.cwd, 'common.pathCopied'), close())}>
                    {t('conv.menu.copyPathShort')}
                  </button>
                  {entry.worktree?.branch && (
                    <button className="menu-item" type="button" data-testid="conv-menu-copy-branch" onClick={() => (copyText(entry.worktree!.branch, 'conv.menu.branchCopied'), close())}>
                      {t('conv.menu.copyBranchShort')}
                    </button>
                  )}
                  <button className="menu-item" type="button" data-testid="conv-menu-copy-thread" onClick={() => (void copyThreadMarkdown(entry.id, t('side.you').replace(/:$/, '')), close())}>
                    {t('conv.menu.copyThread')}
                  </button>
                  <button className="menu-item" type="button" data-testid="conv-menu-copy-id" onClick={() => (copyText(entry.id, 'conv.menu.idCopied'), close())}>
                    {t('conv.menu.copyIdShort')}
                  </button>
                  <div className="menu-sep" role="separator" />
                </>
              )}
              <button className="menu-item" type="button" data-testid="conv-create-skill" onClick={() => (onOpenSkill(), close())}>
                {t('skill.menu')}
              </button>
              <OpenInList convId={convId} row="menu-item" close={close} />
              <ServerList convId={convId} row="menu-item" close={close} />
              <button className="menu-item danger" type="button" data-testid="conv-menu-clear" onClick={() => (void clearConversation(convId), close())}>
                {t('hdr.clear')}
              </button>
            </div>
          )
        )}
      </Pop>
      {skillOpen && <SkillDialog key={convId} convId={convId} onClose={onCloseSkill} />}
      <button
        className="icon-btn"
        type="button"
        data-testid="thread-details"
        aria-pressed={threadPanel}
        aria-label={t('td.title')}
        title={threadPanelTip}
        onClick={onThreadPanel}
      >
        <ThreadPanelIcon size={16} />
      </button>
      <button
        className="icon-btn"
        type="button"
        data-testid="terminal-toggle"
        aria-pressed={terminalOpen}
        aria-label={t('term.tab')}
        title={terminalTip}
        onClick={onTerminal}
      >
        <PanelBottomIcon size={16} />
      </button>
      <button
        className="icon-btn"
        type="button"
        data-testid="panel-toggle"
        aria-pressed={panel}
        aria-label={t(panel ? 'panel.close' : 'panel.open')}
        title={rightPanelTip}
        onClick={onPanel}
      >
        <PanelRightIcon size={16} />
      </button>
    </div>
  )
}

