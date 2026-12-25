// The side panel of a conversation: "Tarefa", "Arquivos", "Notas", "Mudanças", "Navegador", "Terminal" and pull requests.
// "+" lists what it can show. Browser tabs stay alive in the background (LRU cap of 4) when switching tabs or closing the panel.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import * as P from '../../shared/panelTabs.js'
import { drafts } from '../../shared/chat/drafts.js'
import type { Key } from '../../shared/i18n/index.js'
import { MAX, type AttachmentView, type ConversationEntry, type DiffView } from '../../shared/views.js'
import { editable, Pop } from './App.js'
import { Changes, type ChangesFocus } from './Changes.js'
import { hhmm } from '../../shared/chat/rows.js'
import { getJson } from './engine.js'
import { ext, fileKind, size } from './FileChip.js'
import { Browser } from './Browser.js'
import { hasPendingFolderFocus, hasPendingProjectSearch, PROJECT_FOLDER_EVENT, PROJECT_SEARCH_EVENT, ProjectTree } from './Explorer.js'
import { FilePreview } from './FilePreview.js'
import { EmptyState } from './EmptyState.js'
import { useT } from './i18n.js'
import { AlertIcon, BackIcon, BrainIcon, KanbanIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon, ExitFullscreenIcon, FileDiffIcon, FileIcon, FullscreenIcon, GlobeIcon, ListChecksIcon, NoteIcon, PlusIcon, PullRequestIcon, SearchIcon, TerminalIcon, XIcon } from './icons.js'
import { Notepad } from './Notepad.js'
import { Board } from './Board.js'
import { BrainGraph } from './Brain.js'
import { openFolderTab, panelDo, touchLiveBrowserTab, useLiveBrowsers, usePanelState } from './panelStore.js'
import { PullDetail } from './PullDetail.js'
import { parsePullUrl } from '../../shared/pulls.js'
import { Resizer } from './side.js'
import { usePrefs } from './prefs.js'
import { errorKey } from './status.js'
import { addComment, copyText, downloadAttachment, listFiles, toast, useEngineState, useConvMeta, useStore } from './store.js'
import { TaskSheet } from './TaskSheet.js'
import { Terminal } from './Terminal.js'
import { getClientSetting } from './settingsStore.js'
import { reportBrowserTitle } from './workspaceSync.js'

const FILTERS = { all: () => true, images: (k: string) => k === 'media', docs: (k: string) => ['doc', 'sheet', 'pdf'].includes(k), code: (k: string) => ['code', 'data'].includes(k) }
type Filter = keyof typeof FILTERS

export type PanelTab = P.PanelKind
const SURFACES: readonly PanelTab[] = ['task', 'files', 'notes', 'changes', 'browser', 'terminal', 'graph', 'kanban']
const TABS: Record<PanelTab, { label: Key; desc: Key; testid: string; icon: ReactNode }> = {
  task: { label: 'panel.task', desc: 'panel.desc.task', testid: 'panel-tab-task', icon: <ListChecksIcon size={15} /> },
  files: { label: 'panel.files', desc: 'panel.desc.files', testid: 'panel-tab-files', icon: <CopyIcon size={15} /> },
  notes: { label: 'panel.notes', desc: 'panel.desc.notes', testid: 'panel-tab-notes', icon: <NoteIcon size={15} /> },
  changes: { label: 'panel.changes', desc: 'panel.desc.changes', testid: 'panel-tab-changes', icon: <FileDiffIcon size={15} /> },
  browser: { label: 'panel.browser', desc: 'panel.desc.browser', testid: 'panel-tab-browser', icon: <GlobeIcon size={15} /> },
  terminal: { label: 'panel.terminal', desc: 'panel.desc.terminal', testid: 'panel-tab-terminal', icon: <TerminalIcon size={15} /> },
  pr: { label: 'panel.pr', desc: 'panel.desc.pr', testid: 'panel-tab-pr', icon: <PullRequestIcon size={15} /> },
  graph: { label: 'panel.graph', desc: 'panel.desc.graph', testid: 'panel-tab-graph', icon: <BrainIcon size={15} /> },
  kanban: { label: 'panel.kanban', desc: 'panel.desc.kanban', testid: 'panel-tab-kanban', icon: <KanbanIcon size={15} /> },
  file: { label: 'panel.files', desc: 'panel.desc.files', testid: 'panel-tab-file', icon: <FileIcon size={15} /> },
}
const host = (u: string) => { try { return new URL(u).host } catch { return u } }
const PTAB_MIN = 96
const PTAB_MAX = 168
const PTAB_GAP = 4
const CTRL_SLOT = 30 // 28 px button + 2 px bar gap
let warmed = false

function maxPanelWidth(): number {
  const main = document.querySelector('.main')
  const sideEl = document.querySelector('.sidebar')
  const sideRect = sideEl?.getBoundingClientRect()
  const sideDocked = !!sideEl && getComputedStyle(sideEl).position !== 'absolute' && (sideRect?.width ?? 0) > 0
  const avail = (main?.clientWidth ?? innerWidth) - (sideDocked ? (sideRect?.width ?? 0) : 0) - 320
  return Math.max(240, Math.floor(Math.min(innerWidth * 0.75, avail)))
}

/**
 * Width is remembered per panel kind (--panel-w-<kind>, up to 75% of window width while keeping at least 320 px for the chat);
 * at <=599 px it overlays ("← Conversa", Esc). Kept mounted in a hidden shell when closed so live Browser tabs stay alive.
 */
export function Panel({ open, entry, focus, onClose, onOpenFile, activePath = null }: { open: boolean; entry?: ConversationEntry; focus: ChangesFocus | null; onClose(): void
  onOpenFile(path: string, line?: number): void; activePath?: string | null }) {
  const t = useT()
  const appState = useEngineState()
  const convId = entry?.id ?? ''
  const shown = open && !!entry
  const draft = useSyncExternalStore(drafts.subscribe, () => (convId ? drafts.get(convId) : undefined))
  const ps = usePanelState(convId)
  const liveBrowsers = useLiveBrowsers()
  const tab = P.activeKind(ps)
  const item = ps.tabs.find((x) => x.id === ps.active)
  const act = (f: (s: P.PanelState) => P.PanelState) => { if (convId) panelDo(convId, f) }
  const [full, setFull] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [barW, setBarW] = useState(0)
  const [edge, setEdge] = useState({ l: false, r: false })
  const drag = useRef<string | null>(null)
  const tabsBar = useRef<HTMLDivElement>(null)
  const tabsNav = useRef<HTMLDivElement>(null)
  const pick = (k: PanelTab, fresh = false) => act((s) => P.open(s, k, { fresh }))
  const label = (x: P.PanelTabItem) => x.title || x.page || (x.kind === 'browser' && x.url ? host(x.url) : x.kind === 'pr' && x.url ? `#${parsePullUrl(x.url)?.number ?? ''}`
    : x.kind === 'file' && x.url ? base(x.url) : t(TABS[x.kind].label))
  const tabIcon = (x: P.PanelTabItem): ReactNode =>
    x.kind === 'browser' && x.icon
      ? <img className="ptab-favicon" src={x.icon} alt="" width={14} height={14} />
      : TABS[x.kind].icon
  const diff = tab === 'changes' || tab === 'pr'
  const sizeVar = tab ? `--panel-w-${tab}` : '--panel-w'
  const defaultW = diff || tab === 'file' ? 'var(--panel-diff-w)' : tab === 'browser' ? 'var(--panel-browser-w)' : 'var(--panel-w)'
  const panelStyle = shown ? ({ '--panel-active-w': tab ? `var(${sizeVar}, ${defaultW})` : 'var(--panel-w)' } as CSSProperties) : undefined

  // Whole-tab sizing modeled on the conversation tab strip (Tabs.tsx): no partial tab at either edge.
  const total = ps.tabs.length
  const hasAll = total > 1
  const allCtrlW = hasAll ? CTRL_SLOT : 0
  const availFull = Math.max(0, barW - allCtrlW)
  const neededMin = total * PTAB_MIN + Math.max(0, total - 1) * PTAB_GAP
  const overflowing = barW > 0 && total > 1 && neededMin > availFull
  const arrows = barW - allCtrlW - 2 * CTRL_SLOT >= 48
  const availOver = Math.max(0, barW - allCtrlW - (arrows ? 2 * CTRL_SLOT : 0))
  const fit = overflowing ? Math.max(1, Math.floor((availOver + PTAB_GAP) / (PTAB_MIN + PTAB_GAP))) : total
  const tabW = overflowing
    ? (availOver >= PTAB_MIN
        ? Math.min(PTAB_MAX, Math.max(PTAB_MIN, Math.floor((availOver - (fit - 1) * PTAB_GAP) / fit)))
        : Math.max(48, Math.floor(availOver)))
    : 0
  const step = tabW + PTAB_GAP
  const navW = overflowing ? fit * tabW + (fit - 1) * PTAB_GAP : undefined
  const maxIdx = Math.max(0, total - fit)

  const measure = () => {
    const el = tabsNav.current
    if (!el) return
    const l = el.scrollLeft > 1
    const r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setEdge((e) => (e.l === l && e.r === r ? e : { l, r }))
  }
  useEffect(() => { setFull(false); setRenaming(null); setMenu(null) }, [convId])
  // Warm the default browser partition once when the panel first opens.
  useEffect(() => {
    if (!shown || warmed) return
    warmed = true
    window.desktop?.browserWarm?.()
  }, [shown])
  // Keep the active browser tab in the LRU live list (cap 4).
  useEffect(() => {
    if (shown && convId && item?.kind === 'browser') touchLiveBrowserTab(convId, item.id)
  }, [shown, convId, item?.id, item?.kind])
  useEffect(() => {
    if (!shown) return
    const barEl = tabsBar.current
    const navEl = tabsNav.current
    if (!barEl || !navEl) return
    const updateWidth = () => {
      const w = Math.floor(barEl.clientWidth)
      setBarW((prev) => (prev === w ? prev : w))
    }
    updateWidth()
    const ro = new ResizeObserver(() => {
      updateWidth()
      measure()
    })
    ro.observe(barEl)
    ro.observe(navEl)
    navEl.addEventListener('scroll', measure, { passive: true })
    return () => {
      ro.disconnect()
      navEl.removeEventListener('scroll', measure)
    }
  }, [shown])
  const tabsSig = ps.tabs.map((x) => x.id).join()
  useLayoutEffect(() => {
    if (!shown) return
    const el = tabsNav.current
    if (!el) return
    if (overflowing && step > 0) {
      const activeIdx = ps.active ? ps.tabs.findIndex((x) => x.id === ps.active) : -1
      let first = Math.max(0, Math.min(maxIdx, Math.round(el.scrollLeft / step)))
      if (activeIdx >= 0) {
        if (activeIdx < first) first = activeIdx
        else if (activeIdx >= first + fit) first = Math.min(maxIdx, activeIdx - fit + 1)
      }
      el.scrollLeft = first * step
    } else {
      el.scrollLeft = 0
    }
    measure()
  }, [shown, ps.active, tabsSig, overflowing, fit, step, maxIdx])
  const scrollTabsBy = (dir: 1 | -1) => {
    const el = tabsNav.current
    if (!el) return
    if (overflowing && step > 0) {
      const cur = Math.round(el.scrollLeft / step)
      const jump = Math.max(1, fit - 1)
      const next = Math.max(0, Math.min(maxIdx, cur + dir * jump))
      el.scrollTo({ left: next * step, behavior: 'smooth' })
    } else {
      el.scrollBy({ left: dir * Math.max(120, el.clientWidth * 0.7), behavior: 'smooth' })
    }
  }
  const navStyle: (CSSProperties & { '--ptab-w'?: string }) | undefined = overflowing && navW !== undefined
    ? { width: `${navW}px`, '--ptab-w': `${tabW}px` }
    : undefined
  useEffect(() => {
    if (!shown) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (diff && editable(e.target)) return // the comment box's own Esc
      if (full) return setFull(false)
      if (matchMedia('(max-width: 599px)').matches) onClose()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [shown, onClose, diff, full])
  useEffect(() => {
    if (!menu) return
    const off = () => setMenu(null)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && (e.preventDefault(), off())
    addEventListener('pointerdown', off)
    addEventListener('blur', off)
    addEventListener('resize', off)
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('pointerdown', off)
      removeEventListener('blur', off)
      removeEventListener('resize', off)
      removeEventListener('keydown', onKey)
    }
  }, [menu])
  const menuTab = shown && menu ? ps.tabs.find((x) => x.id === menu.id) : undefined
  const menuItems: { key: string; label: Key; run(): void }[] = menuTab && entry ? [
    ...(P.MULTI.has(menuTab.kind) ? [{ key: 'rename', label: 'panel.rename' as Key, run: () => setRenaming(menuTab.id) }] : []),
    ...(menuTab.kind === 'files' ? [{ key: 'copy', label: 'panel.copyPath' as Key, run: () => copyText(entry.cwd, 'common.pathCopied') }] : []),
    { key: 'close', label: 'panel.close1', run: () => act((s) => P.close(s, menuTab.id)) },
    { key: 'others', label: 'panel.closeOthers', run: () => act((s) => P.closeOthers(s, menuTab.id)) },
    { key: 'right', label: 'panel.closeRight', run: () => act((s) => P.closeRight(s, menuTab.id)) },
    { key: 'all', label: 'panel.closeAll', run: () => act(P.closeAll) },
  ] : []
  if (!shown && !liveBrowsers.length) return null
  return (
    <>
      {shown ? <div className="panel-scrim" onClick={onClose} /> : null}
      <aside className={shown ? 'col panel-col' : 'panel-bg'} aria-label={shown ? t('panel.tabs') : undefined} aria-hidden={shown ? undefined : true} inert={!shown || undefined} data-full={shown && full ? '' : undefined} style={panelStyle}>
        {shown ? <Resizer cssVar={sizeVar} grows="left" min={240} max={maxPanelWidth} label={t('side.resize')} /> : null}
        {shown ? (
          <header className="top">
            {diff && (
              <button className="btn panel-back" type="button" aria-label={t('panel.backLabel')} onClick={onClose}>
                <BackIcon size={14} />
                {t('panel.back')}
              </button>
            )}
            <div className="ptabs-bar" ref={tabsBar} data-overflow={overflowing || undefined}>
              {overflowing && arrows && edge.l && (
                <button type="button" className="icon-btn tabs-arrow tabs-arrow-l" tabIndex={-1} data-testid="panel-tabs-left" aria-label={t('tabs.scrollLeft')} title={t('tabs.scrollLeft')} onClick={() => scrollTabsBy(-1)}>
                  <ChevronRightIcon size={16} />
                </button>
              )}
              <div className="tabs panel-tabs" ref={tabsNav} style={navStyle} role="tablist" aria-label={t('panel.tabs')}
                onWheel={(e) => {
                  const el = tabsNav.current
                  if (!el || e.deltaX || !e.deltaY) return
                  if (overflowing && step > 0) {
                    const cur = Math.round(el.scrollLeft / step)
                    const next = Math.max(0, Math.min(maxIdx, cur + Math.sign(e.deltaY)))
                    el.scrollLeft = next * step
                  } else {
                    el.scrollLeft += e.deltaY
                  }
                }}
                onKeyDown={(e) => { // roving tabindex: one stop in the strip; arrows move and open, Delete closes
                  const id = (e.target as HTMLElement).closest<HTMLElement>('[data-tab-id]')?.dataset.tabId
                  const i = ps.tabs.findIndex((x) => x.id === id)
                  if (i < 0) return
                  if (e.key === 'Delete') return e.preventDefault(), act((s) => P.close(s, id!))
                  const to = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? ps.tabs.length - 1 : -1
                  const next = ps.tabs[(to + ps.tabs.length) % ps.tabs.length]
                  if (to < 0 || !next) return
                  e.preventDefault()
                  act((s) => P.activate(s, next.id))
                  requestAnimationFrame(() => document.querySelector<HTMLElement>(`.panel-tabs [data-tab-id="${CSS.escape(next.id)}"]`)?.focus())
                }}>
                {ps.tabs.map((x) => (
                  <div key={x.id} className="ptab" role="presentation" data-active={ps.active === x.id || undefined} draggable={renaming !== x.id}
                    onDragStart={(e) => { drag.current = x.id; e.dataTransfer.effectAllowed = 'move' }}
                    onDragOver={(e) => drag.current && drag.current !== x.id && e.preventDefault()}
                    onDrop={(e) => { e.preventDefault(); const from = drag.current; drag.current = null; if (from) act((s) => P.move(s, from, x.id)) }}
                    onDragEnd={() => void (drag.current = null)}
                    onContextMenu={(e) => { e.preventDefault(); setMenu({ id: x.id, x: e.clientX, y: e.clientY }) }}>
                    {renaming === x.id ? (
                      <input className="ptab-rename" autoFocus defaultValue={label(x)} aria-label={t('panel.rename')} onFocus={(e) => e.target.select()}
                        onBlur={(e) => (act((s) => P.patch(s, x.id, { title: e.target.value.trim() })), setRenaming(null))}
                        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); else if (e.key === 'Escape') (e.stopPropagation(), setRenaming(null)) }} />
                    ) : (
                      <button type="button" role="tab" className="ptab-main" data-tab-id={x.id} tabIndex={(ps.active ?? ps.tabs[0]?.id) === x.id ? 0 : -1} aria-selected={ps.active === x.id} data-testid={TABS[x.kind].testid} title={label(x)}
                        onClick={() => act((s) => P.activate(s, x.id))} onAuxClick={(e) => e.button === 1 && act((s) => P.close(s, x.id))}
                        onDoubleClick={() => P.MULTI.has(x.kind) && setRenaming(x.id)}>
                        <span className="ptab-icon" aria-hidden="true">{tabIcon(x)}</span>
                        <span className="ptab-label">{label(x)}</span>
                      </button>
                    )}
                    <button type="button" className="ptab-x" tabIndex={-1} aria-label={t('panel.closeTab', { title: label(x) })} title={t('panel.closeTab', { title: label(x) })}
                      onClick={() => act((s) => P.close(s, x.id))}>
                      <XIcon size={12} />
                    </button>
                  </div>
                ))}
              </div>
              {overflowing && arrows && edge.r && (
                <button type="button" className="icon-btn tabs-arrow" tabIndex={-1} data-testid="panel-tabs-right" aria-label={t('tabs.scrollRight')} title={t('tabs.scrollRight')} onClick={() => scrollTabsBy(1)}>
                  <ChevronRightIcon size={16} />
                </button>
              )}
              {hasAll && (
                <Pop className="icon-btn tabs-all" testid="panel-tabs-all" label={t('tabs.all')} width={280} button={<ChevronDownIcon size={16} />}>
                  {(close) => (
                    <AllPanelTabs
                      tabs={ps.tabs}
                      active={ps.active}
                      label={label}
                      icon={tabIcon}
                      close={close}
                      onActivate={(id) => act((s) => P.activate(s, id))}
                      onClose={(id) => act((s) => P.close(s, id))}
                    />
                  )}
                </Pop>
              )}
            </div>
            <div className="panel-actions">
              {total > 0 && <span className="hdr-sep" aria-hidden="true" />}
              <Pop className="icon-btn" testid="panel-add" label={t('panel.add')} width={200} button={<PlusIcon size={16} />}>
                {(close) => (
                  <div className="menu" role="menu" aria-label={t('panel.add')}>
                    {SURFACES.map((k) => (
                      <button key={k} type="button" role="menuitem" className="menu-item" data-testid={`panel-add-${k}`} onClick={() => (pick(k, true), close())}>
                        <span className="menu-icon">{TABS[k].icon}</span>
                        <span className="menu-label">{t(TABS[k].label)}</span>
                        {tab === k && <CheckIcon size={14} />}
                      </button>
                    ))}
                  </div>
                )}
              </Pop>
              {!diff && (
                <button className="icon-btn" type="button" data-testid="panel-maximize" aria-pressed={full} aria-label={t(full ? 'panel.restore' : 'panel.maximize')}
                  title={t(full ? 'panel.restore' : 'panel.maximize')} onClick={() => setFull(!full)}>
                  {full ? <ExitFullscreenIcon size={15} /> : <FullscreenIcon size={15} />}
                </button>
              )}
              <button className="icon-btn panel-x" type="button" aria-label={t('panel.close')} title={t('panel.close')} onClick={onClose}>
                <XIcon size={16} />
              </button>
            </div>
          </header>
        ) : null}
        {shown && menu ? (
          <div className="panel-ctx menu" role="menu" style={{ left: Math.min(menu.x, innerWidth - 180), top: Math.min(menu.y, innerHeight - 200) }} onPointerDown={(e) => e.stopPropagation()}>
            {menuItems.map((m) => (
              <button key={m.key} type="button" role="menuitem" className="menu-item" onClick={() => (setMenu(null), m.run())}>
                <span className="menu-label">{t(m.label)}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="body panel-body" role={shown ? 'tabpanel' : undefined}>
          {shown && entry && tab !== 'browser' ? (
            !item ? <PanelChooser onPick={(k) => pick(k, true)} />
              : tab === 'task' ? <TaskSheet entry={entry} />
              : tab === 'files' ? <Files convId={entry.id} onOpenFile={onOpenFile} activePath={activePath} />
              : tab === 'notes' ? <Notepad convId={entry.id} />
              : tab === 'graph' ? <BrainGraph key={entry.projectId ?? 'geral'} scope={entry.projectId ?? 'geral'} onOpen={(p) => { location.hash = `#/cerebro/nota/${encodeURIComponent(entry.projectId ?? 'geral')}/${encodeURIComponent(p)}` }} />
              : tab === 'kanban' ? <Board key={entry.projectId ?? 'geral'} scope={entry.projectId ?? 'geral'} />
              : tab === 'changes' ? (
                <Changes convId={entry.id} focus={focus} comments={draft?.comments ?? []} onComment={(x) => void (addComment(entry.id, x) || toast({ key: 'cmt.max', vars: { n: MAX.comments } }))}
                  fullscreen={full} onFullscreen={() => setFull(!full)} />
              ) : tab === 'pr' ? <PullPane key={item.id} url={item.url} convId={entry.id} />
              : tab === 'file' ? (item.url ? <FileTab key={item.id} convId={entry.id} path={item.url} line={item.line} lineSeq={item.lineSeq} openSeq={item.openSeq} outside={item.outside} root={item.root} turnId={item.turnId} onClose={() => act((s) => P.close(s, item.id))} onOpenFolder={(dir) => { act((s) => P.close(s, item.id)); openFolderTab(entry.id, dir) }} /> : null)
              : <Terminal key={item.id} convId={entry.id} tabId={item.id} name={item.action} onName={(n) => act((s) => P.patch(s, item.id, { action: n }))} />
          ) : null}
          {liveBrowsers.map((b) => {
            const bEntry = (b.convId === entry?.id ? entry : appState?.conversations.find((c) => c.id === b.convId))
            if (!bEntry) return null
            const isActive = shown && b.convId === convId && ps.active === b.tabId
            return (
              <Browser
                key={b.key}
                entry={bEntry}
                tabId={b.tabId}
                url0={b.url}
                hidden={!isActive}
                onUrl={(u) => panelDo(b.convId, (s) => P.patch(s, b.tabId, { url: u }))}
                onTitle={(title) => (reportBrowserTitle(b.convId, b.tabId, title), panelDo(b.convId, (s) => P.patch(s, b.tabId, { page: title })))}
                onIcon={(icon) => panelDo(b.convId, (s) => P.patch(s, b.tabId, { icon }))}
                onNewTab={(url, background) => panelDo(b.convId, (s) => P.openBrowserAfter(s, b.tabId, { url, background }))}
                onCloseTab={() => panelDo(b.convId, (s) => P.closeBrowser(s, b.tabId))}
              />
            )
          })}
        </div>
      </aside>
    </>
  )
}

/** A file from the chat, editable beside it (the same editor as a file opened from the tree), or read-only when outside the project. */
function FileTab({ convId, path, line, lineSeq, openSeq, outside, root, turnId, onClose, onOpenFolder }: { convId: string; path: string; line?: number; lineSeq?: number; openSeq?: number; outside?: boolean; root?: boolean; turnId?: string; onClose(): void; onOpenFolder(dir: string): void }) {
  const [wrap, setWrap] = useState(() => getClientSetting('wordWrap') === true)
  return (
    <FilePreview convId={convId} path={path} line={line} lineSeq={lineSeq} openSeq={openSeq} outside={outside} root={root} turnId={turnId} wrap={wrap} onWrap={() => setWrap(!wrap)} onBack={onClose} onOpenFolder={onOpenFolder} canComment={false} cards={NO_CARDS}
      onComment={() => {}} editable={!outside} />
  )
}

function PullPane({ url, convId }: { url: string | undefined; convId: string }) {
  const p = url ? parsePullUrl(url) : null
  return p ? <PullDetail repo={p.repo} number={p.number} convId={convId} /> : null
}

function AllPanelTabs({ tabs, active, label, icon, close, onActivate, onClose }: {
  tabs: P.PanelTabItem[]; active: string | null; label(x: P.PanelTabItem): string; icon(x: P.PanelTabItem): ReactNode
  close(): void; onActivate(id: string): void; onClose(id: string): void
}) {
  const t = useT()
  const [q, setQ] = useState('')
  const showSearch = tabs.length > 8
  const f = showSearch ? q.trim().toLowerCase() : ''
  const shown = tabs.filter((x) => label(x).toLowerCase().includes(f))
  return (
    <div className="strip-pop tabs-pop" role="group" aria-label={t('tabs.all')}>
      {showSearch && (
        <label className="strip-search">
          <SearchIcon size={14} />
          <input autoFocus value={q} placeholder={t('tabs.search')} aria-label={t('tabs.search')} data-testid="panel-tabs-search" onChange={(e) => setQ(e.target.value)} />
        </label>
      )}
      <ul className="strip-list" data-testid="panel-tabs-list">
        {shown.map((x) => (
          <li key={x.id} className="tabs-row">
            <button type="button" className="git-row git-act" data-testid="panel-tabs-item" aria-current={x.id === active ? 'true' : undefined} onClick={() => (onActivate(x.id), close())}>
              <span className="ptab-icon" aria-hidden="true">{icon(x)}</span>
              <span className="git-row-text tab-title">{label(x)}</span>
            </button>
            <button type="button" className="icon-btn" aria-label={t('panel.closeTab', { title: label(x) })} title={t('panel.closeTab', { title: label(x) })} onClick={() => onClose(x.id)}>
              <XIcon size={12} />
            </button>
          </li>
        ))}
      </ul>
      {!shown.length && <p className="git-muted strip-note">{t('tabs.none')}</p>}
    </div>
  )
}

function PanelChooser({ onPick }: { onPick(k: PanelTab): void }) {
  const t = useT()
  return (
    <div className="panel-chooser" data-testid="panel-chooser">
      <p className="panel-chooser-head">{t('panel.chooseTitle')}</p>
      <div className="panel-chooser-grid">
        {SURFACES.map((k) => (
          <button key={k} type="button" className="panel-choice" data-testid={`panel-choose-${k}`} onClick={() => onPick(k)}>
            <span className="panel-choice-icon" aria-hidden="true">{TABS[k].icon}</span>
            <span className="panel-choice-body">
              <span className="panel-choice-name">{t(TABS[k].label)}</span>
              <span className="panel-choice-desc">{t(TABS[k].desc)}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

const NO_CARDS = new Map()
const base = (p: string) => p.slice(p.lastIndexOf('/') + 1)

/** Paths the visible turns changed (Toda a conversa, deleted files left out); refetched when a restore point lands. */
function useChanged(convId: string): string[] {
  const turns = useConvMeta(convId)?.turns
  const sig = Object.values(turns ?? {}).map((x) => `${x.id}:${x.cp?.state}:${x.cp?.files}`).join()
  const [paths, setPaths] = useState<string[]>([])
  useEffect(() => {
    let live = true
    void getJson<DiffView>(`/api/conversations/${encodeURIComponent(convId)}/diff?scope=conversation`)
      .then((r) => live && setPaths((r.body?.files ?? []).filter((f) => f.status !== 'D').map((f) => f.path)))
    return () => void (live = false)
  }, [convId, sig])
  return paths
}

function Files({ convId, onOpenFile, activePath }: { convId: string; onOpenFile(path: string, line?: number): void; activePath: string | null }) {
  const t = useT()
  const { lang } = usePrefs()
  const [files, setFiles] = useState<AttachmentView[] | null | 'failed'>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const [tries, setTries] = useState(0)
  const [preview, setPreview] = useState<string | null>(null) // sent files only: project files open in the main area
  const [view, setView] = useState<'project' | 'conv'>('project')
  const [wrap, setWrap] = useState(false)
  useEffect(() => {
    const sync = () => {
      if (!hasPendingProjectSearch() && !hasPendingFolderFocus(convId)) return
      setPreview(null)
      setView('project')
    }
    sync()
    addEventListener(PROJECT_SEARCH_EVENT, sync)
    addEventListener(PROJECT_FOLDER_EVENT, sync)
    return () => {
      removeEventListener(PROJECT_SEARCH_EVENT, sync)
      removeEventListener(PROJECT_FOLDER_EVENT, sync)
    }
  }, [convId])
  const changed = useChanged(convId)
  const sent = useStore((app) => app.convs[convId]?.messages.length) // new messages may carry new files
  useEffect(() => void listFiles(convId).then((l) => setFiles(l ?? 'failed')), [convId, sent, tries])
  const query = q.trim().toLowerCase()
  const paths = changed.filter((p) => p.toLowerCase().includes(query))
  if (preview) return (
    <FilePreview convId={convId} path={preview} wrap={wrap} onWrap={() => setWrap(!wrap)} onBack={() => setPreview(null)} canComment={false} cards={NO_CARDS}
      onComment={() => {}} />
  )
  const views = (
    <div className="seg files-views" role="group">
      <button type="button" className="seg-opt" aria-pressed={view === 'project'} data-testid="files-project" onClick={() => setView('project')}>{t('panel.project')}</button>
      <button type="button" className="seg-opt" aria-pressed={view === 'conv'} data-testid="files-conv" onClick={() => setView('conv')}>{t('panel.thisChat')}</button>
    </div>
  )
  if (view === 'project') return <div className="files">{views}<ProjectTree convId={convId} changed={changed} onOpen={onOpenFile} activePath={activePath} /></div>
  if (files === null) return <div className="files">{views}<p className="muted">{t('common.loading')}</p></div>
  if (files === 'failed' && !changed.length) return (
    <div className="files">
      {views}
      <EmptyState
        compact
        icon={<AlertIcon size={16} />}
        title={t('panel.loadFailed')}
        variant="error"
        onAction={() => (setFiles(null), setTries(tries + 1))}
      />
    </div>
  )
  const list = files === 'failed' ? [] : files
  if (!list.length && !changed.length) return (
    <div className="files">
      {views}
      <EmptyState compact icon={<FileIcon size={16} />} title={t('panel.noFiles')} variant="first-use" />
    </div>
  )
  const named = list.filter((f) => f.name.toLowerCase().includes(query))
  const shown = named.filter((f) => FILTERS[filter](fileKind(f.name)))
  const shownPaths = paths.filter((p) => FILTERS[filter](fileKind(p)))
  const day = (ms: number) => {
    const d = new Date(ms).toDateString()
    return d === new Date().toDateString() ? t('panel.today') : d === new Date(Date.now() - 86_400_000).toDateString() ? t('panel.yesterday')
      : new Date(ms).toLocaleDateString(lang, { day: 'numeric', month: 'short' })
  }
  const groups = new Map<string, AttachmentView[]>()
  for (const f of shown) groups.set(day(f.createdAt), [...(groups.get(day(f.createdAt)) ?? []), f])
  return (
    <div className="files" data-testid="panel-files">
      {views}
      <input className="files-search" type="search" value={q} placeholder={t('panel.search')} aria-label={t('panel.search')}
        data-testid="files-search" onChange={(e) => setQ(e.target.value)} />
      <div className="tabs file-filters" role="group">
        {(Object.keys(FILTERS) as Filter[]).map((k) => (
          <button key={k} type="button" className="tab" aria-pressed={filter === k} onClick={() => setFilter(k)}>
            {t(`panel.${k}`)} <span className="tab-n">{[...named.map((f) => f.name), ...paths].filter((n) => FILTERS[k](fileKind(n))).length}</span>
          </button>
        ))}
      </div>
      {!shown.length && !shownPaths.length && (
        <EmptyState compact icon={<SearchIcon size={16} />} title={t('panel.noMatch')} variant="no-results" />
      )}
      {shownPaths.length > 0 && (
        <section>
          <h3 className="files-day">{t('panel.changed')}</h3>
          {shownPaths.map((p) => (
            <button key={p} type="button" className="file-row" data-testid="changed-file" title={p} onClick={() => onOpenFile(p)}>
              <span className={`file-type kind-${fileKind(p)}`}>{ext(base(p)).slice(0, 4)}</span>
              <span className="file-text">
                <span className="file-name">{base(p)}</span>
                {p.includes('/') && <span className="muted file-name">{p.slice(0, p.lastIndexOf('/'))}</span>}
              </span>
            </button>
          ))}
        </section>
      )}
      {shown.length > 0 && (
        <>
          {shownPaths.length > 0 && <h3 className="files-day">{t('panel.sent')}</h3>}
          <p className="muted files-count">{t('panel.count', { n: shown.length, size: size(shown.reduce((n, f) => n + f.size, 0), lang) })}</p>
        </>
      )}
      {[...groups].map(([label, list]) => (
        <section key={label}>
          <h3 className="files-day">{label}</h3>
          {list.map((f) => (
            <button key={f.id} type="button" className="file-row" data-testid="file-row" data-missing={f.missing || undefined}
              title={f.missing ? t(errorKey('missing')) : f.name} onClick={() => void downloadAttachment(f)}>
              <span className={`file-type kind-${fileKind(f.name)}`}>{ext(f.name).slice(0, 4)}</span>
              <span className="file-text">
                <span className="file-name">{f.name}</span>
                <span className="muted">
                  {f.missing ? t('card.missing') : `${size(f.size, lang)} · ${hhmm(f.createdAt, lang)}`}
                </span>
              </span>
            </button>
          ))}
        </section>
      ))}
    </div>
  )
}
