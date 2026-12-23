// Conversation tabs in the header (per viewer, remembered) and the second pane of a split.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { closing, popClosed, pushClosed, type CloseMode } from '../../shared/chat/tabs.js'
import type { StateView } from '../../shared/views.js'
import { Pop } from './App.js'
import { BotAvatar, parsePersona } from './BotAvatar.js'
import { useT } from './i18n.js'
import { ChevronDownIcon, ChevronRightIcon, ProviderMark, FileIcon, SearchIcon, XIcon } from './icons.js'
import { chats } from './Sidebar.js'

const KEY = 'openwizard.tabs'
const read = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** Open tabs, oldest first. Storage may be missing (private window): the tabs then last for this page only. */
export function useTabs() {
  const [tabs, set] = useState(read)
  const save = (next: string[]) => {
    set(next)
    try { localStorage.setItem(KEY, JSON.stringify(next)) } catch { /* this page only */ }
  }
  return [tabs, save] as const
}

/** Tabs of the person's chats that still exist (archived ones and routine conversations never show as tabs). */
export const liveTabs = (tabs: string[], s: StateView | null): string[] => {
  if (!s) return tabs
  const ok = new Set(chats(s).map((c) => c.id))
  return tabs.filter((id) => ok.has(id))
}

// Conversation tabs closed this session, newest last (Ctrl/Cmd+Shift+T brings the last one back).
let closedStack: string[] = []
export const rememberClosed = (ids: string[]): void => void (closedStack = pushClosed(closedStack, ids))
export const forgetClosed = (ids: string[]): void => void (closedStack = closedStack.filter((x) => !ids.includes(x)))
export function takeClosed(ok: (id: string) => boolean): string | null {
  const r = popClosed(closedStack, ok)
  closedStack = r.stack
  return r.id
}

export type FileTab = { key: string; path: string }
type Props = { tabs: string[]; active: string | null; s: StateView | null; onClose(id: string): void; onCloseMany(ids: string[], goTo: string | null): void
  files?: FileTab[]; fileOn?: string | null; onFile?(key: string): void; onCloseFile?(key: string): void; onConv?(): void; split?: boolean }

const info = (s: StateView | null, id: string, fallback: string) => {
  const c = s?.conversations.find((x) => x.id === id)
  const agent = s?.agents.find((a) => a.id === c?.agentId)
  return { c, agent, title: c?.title || fallback, waiting: (c?.pendingAttention ?? 0) > 0 }
}

const MENU = [
  { key: 'others', label: 'tabs.closeOthers', mode: 'others' },
  { key: 'right', label: 'tabs.closeRight', mode: 'right' },
  { key: 'all', label: 'tabs.closeAll', mode: 'all' },
] as const

const TAB_MIN = 128
const TAB_MAX = 200
const TAB_GAP = 4
const CTRL_SLOT = 30 // 28 px button + 2 px bar gap

/** The strip: shows only whole tabs at >= 128 px, always including the active one; arrows and "all tabs" reach the rest. */
export function TabStrip({ tabs, active, s, onClose, onCloseMany, files = [], fileOn = null, onFile, onCloseFile, onConv, split = false }: Props) {
  const t = useT()
  const bar = useRef<HTMLDivElement>(null)
  const nav = useRef<HTMLElement>(null)
  const [barW, setBarW] = useState(0)
  const [edge, setEdge] = useState({ l: false, r: false })
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const total = tabs.length + files.length + (active === null ? 1 : 0)
  const hasAll = tabs.length + files.length > 1

  // Compute how many whole tabs fit and their exact width so no partial tab ever leaks at the edge.
  const allCtrlW = hasAll ? CTRL_SLOT : 0
  const availFull = Math.max(0, barW - allCtrlW)
  const neededMin = total * TAB_MIN + Math.max(0, total - 1) * TAB_GAP
  const overflowing = barW > 0 && total > 1 && neededMin > availFull
  const arrows = barW - allCtrlW - 2 * CTRL_SLOT >= 48 // narrower than that: no arrows, "all tabs" reaches the rest
  const availOver = Math.max(0, barW - allCtrlW - (arrows ? 2 * CTRL_SLOT : 0))
  const fit = overflowing ? Math.max(1, Math.floor((availOver + TAB_GAP) / (TAB_MIN + TAB_GAP))) : total
  const tabW = overflowing
    ? (availOver >= TAB_MIN
        ? Math.min(TAB_MAX, Math.max(TAB_MIN, Math.floor((availOver - (fit - 1) * TAB_GAP) / fit)))
        : Math.max(48, Math.floor(availOver)))
    : 0
  const step = tabW + TAB_GAP
  const navW = overflowing ? fit * tabW + (fit - 1) * TAB_GAP : undefined
  const maxIdx = Math.max(0, total - fit)

  const measure = () => {
    const el = nav.current
    if (!el) return
    const l = el.scrollLeft > 1
    const r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setEdge((e) => (e.l === l && e.r === r ? e : { l, r }))
  }
  useEffect(() => { // a resize or a scroll is the only time the layout or arrows can change
    const barEl = bar.current
    const navEl = nav.current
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
    return () => (ro.disconnect(), navEl.removeEventListener('scroll', measure))
  }, [])
  const sig = `${tabs.join()}|${files.map((f) => f.key).join()}`
  useLayoutEffect(() => { // keep the active tab in view on a whole-tab boundary (only this strip scrolls)
    const el = nav.current
    if (!el) return
    if (overflowing && step > 0) {
      const activeIdx = fileOn
        ? tabs.length + files.findIndex((f) => f.key === fileOn)
        : active === null
          ? tabs.length + files.length
          : tabs.indexOf(active)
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
  }, [active, fileOn, sig, overflowing, fit, step, maxIdx])
  useEffect(() => {
    if (!menu) return
    const off = () => setMenu(null)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && (e.preventDefault(), off())
    addEventListener('pointerdown', off)
    addEventListener('blur', off)
    addEventListener('resize', off)
    addEventListener('keydown', onKey)
    return () => (removeEventListener('pointerdown', off), removeEventListener('blur', off), removeEventListener('resize', off), removeEventListener('keydown', onKey))
  }, [menu])
  const scrollBy = (dir: 1 | -1) => {
    const el = nav.current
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
  const run = (m: CloseMode) => {
    if (!menu) return
    const ids = closing(tabs, menu.id, m)
    setMenu(null)
    if (ids.length) onCloseMany(ids, m === 'all' ? null : menu.id)
  }
  const navStyle: (CSSProperties & { '--tab-w'?: string }) | undefined = overflowing && navW !== undefined
    ? { width: `${navW}px`, '--tab-w': `${tabW}px` }
    : undefined
  return (
    <div className="tabs-bar" ref={bar} data-overflow={overflowing || undefined} data-split={split || undefined}>
      {arrows && edge.l && (
        <button type="button" className="icon-btn tabs-arrow tabs-arrow-l" tabIndex={-1} data-testid="tabs-left" aria-label={t('tabs.scrollLeft')} title={t('tabs.scrollLeft')} onClick={() => scrollBy(-1)}>
          <ChevronRightIcon size={16} />
        </button>
      )}
      <nav className="tabs" ref={nav} style={navStyle} role="tablist" aria-label={t('tabs.label')} data-testid="tabs"
        onWheel={(e) => {
          const el = nav.current
          if (!el || e.deltaX || !e.deltaY) return
          if (overflowing && step > 0) {
            const cur = Math.round(el.scrollLeft / step)
            const next = Math.max(0, Math.min(maxIdx, cur + Math.sign(e.deltaY)))
            el.scrollLeft = next * step
          } else {
            el.scrollLeft += e.deltaY
          }
        }}
        onKeyDown={(e) => { // roving tabindex: the strip is one Tab stop; arrows move between its tabs
          const to = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
          const all = [...e.currentTarget.querySelectorAll<HTMLElement>('[role=tab]')]
          const i = all.indexOf(e.target as HTMLElement)
          if (i < 0 || !(to || e.key === 'Home' || e.key === 'End')) return
          e.preventDefault()
          all[e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : (i + to + all.length) % all.length]?.focus()
        }}>
        {tabs.map((id, n) => {
          const { c, agent, title } = info(s, id, t('chat.newTitle'))
          const persona = parsePersona(agent?.persona)
          return (
            <span key={id} className="tab" role="presentation" aria-current={id === active && !fileOn ? 'page' : undefined}
              onContextMenu={(e) => { e.preventDefault(); setMenu({ id, x: e.clientX, y: e.clientY }) }}>
              <a role="tab" tabIndex={(active ? id === active && !fileOn : n === 0) ? 0 : -1} aria-selected={id === active && !fileOn} href={`#/c/${encodeURIComponent(id)}`} title={title} data-testid="tab" onClick={() => onConv?.()}
                onKeyDown={(e) => e.key === 'Delete' && (e.preventDefault(), onClose(id))}>
                {persona ? <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={14} expr={persona.expr} /> : agent && <ProviderMark provider={agent.provider} size={12} />}
                <span className="tab-title">{title}</span>
                {(c?.activeTurn || (c?.pendingAttention ?? 0) > 0) && <span className="tab-dot" data-attn={(c?.pendingAttention ?? 0) > 0 || undefined} aria-hidden="true" />}
              </a>
              <button type="button" className="tab-close" tabIndex={-1} aria-label={t('tabs.close', { title })} title={t('tabs.close', { title })} onClick={() => onClose(id)}>
                <XIcon size={12} />
              </button>
            </span>
          )
        })}
        {files.map((f) => {
          const name = f.path.slice(f.path.lastIndexOf('/') + 1)
          return (
            <span key={f.key} className="tab tab-file" role="presentation" aria-current={f.key === fileOn ? 'page' : undefined}>
              <button type="button" role="tab" className="tab-link" tabIndex={f.key === fileOn ? 0 : -1} aria-selected={f.key === fileOn} title={f.path} data-testid="file-tab" onClick={() => onFile?.(f.key)}
                onKeyDown={(e) => e.key === 'Delete' && (e.preventDefault(), onCloseFile?.(f.key))}>
                <FileIcon size={12} /><span className="tab-title">{name}</span>
              </button>
              <button type="button" className="tab-close" tabIndex={-1} aria-label={t('tabs.close', { title: name })} title={t('tabs.close', { title: name })} onClick={() => onCloseFile?.(f.key)}>
                <XIcon size={12} />
              </button>
            </span>
          )
        })}
        {active === null && (
          <span className="tab" aria-current="page"><span className="tab-link-static"><span className="tab-title">{t('chat.newTitle')}</span></span></span>
        )}
      </nav>
      {arrows && edge.r && (
        <button type="button" className="icon-btn tabs-arrow" tabIndex={-1} data-testid="tabs-right" aria-label={t('tabs.scrollRight')} title={t('tabs.scrollRight')} onClick={() => scrollBy(1)}>
          <ChevronRightIcon size={16} />
        </button>
      )}
      {hasAll && (
        <Pop className="icon-btn tabs-all" testid="tabs-all" label={t('tabs.all')} width={300} button={<ChevronDownIcon size={16} />}>
          {(close) => <AllTabs tabs={tabs} files={files} active={active} fileOn={fileOn} s={s} close={close} onClose={onClose} onCloseFile={onCloseFile} onFile={onFile} onConv={onConv} />}
        </Pop>
      )}
      {menu && (
        <div className="panel-ctx menu" role="menu" data-testid="tab-menu" style={{ left: Math.min(menu.x, innerWidth - 180), top: Math.min(menu.y, innerHeight - 160) }} onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" role="menuitem" className="menu-item" onClick={() => (onClose(menu.id), setMenu(null))}>
            {t('tabs.close', { title: info(s, menu.id, t('chat.newTitle')).title })}
          </button>
          {MENU.map((m) => (
            <button key={m.key} type="button" role="menuitem" className="menu-item" data-testid={`tab-close-${m.key}`} aria-disabled={closing(tabs, menu.id, m.mode).length === 0 || undefined}
              onClick={() => run(m.mode)}>{t(m.label)}</button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Every open tab (conversations and files), filtered by title; the dot marks the ones waiting for the person. */
function AllTabs({ tabs, files, active, fileOn, s, close, onClose, onCloseFile, onFile, onConv }: { tabs: string[]; files: FileTab[]; active: string | null; fileOn: string | null; s: StateView | null
  close(): void; onClose(id: string): void; onCloseFile: Props['onCloseFile']; onFile: Props['onFile']; onConv: Props['onConv'] }) {
  const t = useT()
  const [q, setQ] = useState('')
  const f = q.trim().toLowerCase()
  const convs = tabs.map((id) => ({ id, ...info(s, id, t('chat.newTitle')) })).filter((x) => x.title.toLowerCase().includes(f))
  const fl = files.map((x) => ({ ...x, name: x.path.slice(x.path.lastIndexOf('/') + 1) })).filter((x) => x.name.toLowerCase().includes(f))
  return (
    <div className="strip-pop tabs-pop" role="group" aria-label={t('tabs.all')}>
      <label className="strip-search">
        <SearchIcon size={14} />
        <input autoFocus value={q} placeholder={t('tabs.search')} aria-label={t('tabs.search')} data-testid="tabs-search" onChange={(e) => setQ(e.target.value)} />
      </label>
      <ul className="strip-list" data-testid="tabs-list">
        {convs.map((x) => (
          <li key={x.id} className="tabs-row">
            <a className="git-row git-act" href={`#/c/${encodeURIComponent(x.id)}`} data-testid="tabs-item" aria-current={x.id === active && !fileOn ? 'true' : undefined} onClick={() => (onConv?.(), close())}>
              <span className="git-row-text tab-title">{x.title}</span>
              {x.waiting && <span className="tab-dot" data-attn role="img" aria-label={t('tabs.waiting')} />}
            </a>
            <button type="button" className="icon-btn" aria-label={t('tabs.close', { title: x.title })} title={t('tabs.close', { title: x.title })} onClick={() => onClose(x.id)}><XIcon size={12} /></button>
          </li>
        ))}
        {fl.map((x) => (
          <li key={x.key} className="tabs-row">
            <button type="button" className="git-row git-act" aria-current={x.key === fileOn ? 'true' : undefined} onClick={() => (onFile?.(x.key), close())}>
              <FileIcon size={12} /><span className="git-row-text tab-title">{x.name}</span>
            </button>
            <button type="button" className="icon-btn" aria-label={t('tabs.close', { title: x.name })} title={t('tabs.close', { title: x.name })} onClick={() => onCloseFile?.(x.key)}><XIcon size={12} /></button>
          </li>
        ))}
      </ul>
      {!convs.length && !fl.length && <p className="git-muted strip-note">{t('tabs.none')}</p>}
    </div>
  )
}
