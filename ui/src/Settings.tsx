import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import type { EnterMode } from '../../shared/chat/keys.js'
import type { Key } from '../../shared/i18n/index.js'
import { KEY_COMMANDS, matchChord } from '../../shared/keybindings.js'
import { SHOWN_DEFS } from '../../shared/settings.js'
import { MOVED_TABS, OLD_WORDS, SETTINGS_PAGES } from '../../shared/settingsDefs.js'
import { replaceHash, scrollTo } from './App.js'
import { useT } from './i18n.js'
import { ArchiveIcon, BotIcon, ChatIcon, ChevronDownIcon, FolderIcon, PaletteIcon, PlugIcon, RotateCcwIcon, RoutinesIcon, SearchIcon, SettingsIcon, UsersIcon, XIcon } from './icons.js'
import { command, useEngineState } from './engine.js'
import { formatReadSpeed, parseReadSpeed, READ_SPEEDS, setBots, setEnterMode, setLang, setMotion, setPlanFirst, usePrefs, type MotionPref } from './prefs.js'
import { changeReadSpeed } from './voice.js'
import { useSideOverlay } from './side.js'
import { errorKey } from './status.js'
import { ProviderCards } from './Accounts.js'
import { About, Archived, DefaultModel, Diagnostics, DiffColors, DiffLayout, FallbackModel, Keybindings, Licenses, Projects, Sections, SnoozeChips, VersionControl } from './SettingsPages.js'
import { Backups } from './Backups.js'
import { Connectors } from './Connectors.js'
import { Devices } from './Devices.js'
import { Servers } from './Servers.js'
import { Sharing } from './Sharing.js'
import { BrowserAllowedSites, BrowserProfiles } from './BrowserProfiles.js'
import { ImportSettings } from './ImportSettings.js'
import { Memory } from './Memory.js'
import { ThemeStudio } from './SettingsAppearance.js'
import { SnapShotSettingsPage } from './SnapShotSettings.js'
import { SelectMenu } from './SelectMenu.js'
import { ConfirmDialog } from './ConvActionMenu.js'
import { useAppUpdate } from './UpdatePill.js'
import { BRAND } from '../../shared/brand.js'
import { restoreDeviceDefaults, useHasChangedDeviceSettings } from './settingsStore.js'

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

// The menu: 8 pages (shared/settingsDefs.ts), each named by its first tab. A page with one tab shows no tab bar.
const PAGE_ICON: Readonly<Record<string, ReactNode>> = { geral: <SettingsIcon size={18} />, aparencia: <PaletteIcon size={18} />, provedores: <BotIcon size={18} />,
  conversas: <ChatIcon size={18} />, projetos: <FolderIcon size={18} />, conectores: <PlugIcon size={18} />, compartilhar: <UsersIcon size={18} />, manutencao: <ArchiveIcon size={18} /> }
const menuKey = (tabs: readonly string[]) => `sp.menu.${tabs[0]}` as Key
const tabKey = (tab: string) => `sp.page.${tab}` as Key
const href = (tab: string) => `#/configuracoes/${tab}`
/** Licenças opens from Sobre and keeps its tab marked. */
const tabOf = (slug: string) => (slug === 'licencas' ? 'sobre' : slug)
const pageOf = (slug: string) => SETTINGS_PAGES.find((tabs) => tabs.includes(tabOf(slug)))

/** Whether this window has the tab: some are only for the owner or the desktop app. */
export const isTabVisible = (tab: string, isOwner: boolean) => tab === 'compartilhar' ? isOwner
  : tab === 'snapshots' ? !!window.desktop?.snapshot : tab === 'servidores' ? !!window.desktop?.envs?.pair : true

/** Where an address is, as people read it: "Página > Aba". Old addresses give their new place. */
export function settingsPath(t: ReturnType<typeof useT>, address: string): string {
  const slug = MOVED_TABS[address] ?? address
  const tabs = pageOf(slug)
  if (!tabs) return ''
  return tabs.length > 1 ? `${t(menuKey(tabs))} > ${t(tabKey(tabOf(slug)))}` : t(menuKey(tabs))
}

type SearchSpec = { id: string; pageSlug: string; title: Key; target: string; terms?: readonly Key[]; extra?: readonly string[] }

const CUSTOM_SEARCH_SPECS: readonly SearchSpec[] = [
  { id: 'lang', pageSlug: 'geral', title: 'lang.title', target: 'lang', terms: ['lang.desc'], extra: ['idioma language portugues english'] },
  { id: 'scheme', pageSlug: 'aparencia', title: 'sp.sec.scheme', target: 'scheme', terms: ['theme.title', 'theme.system', 'theme.light', 'theme.dark'] },
  { id: 'themes', pageSlug: 'aparencia', title: 'sp.th.title', target: 'themes', terms: ['th.title', 'sp.th.create', 'sp.th.add'] },
  { id: 'accent', pageSlug: 'aparencia', title: 'th.accent', target: 'accent', terms: ['th.accentTheme', 'th.accentCustom'] },
  { id: 'motion', pageSlug: 'aparencia', title: 'motion.title', target: 'motion', terms: ['motion.desc', 'motion.system', 'motion.reduce'] },
  { id: 'planFirst', pageSlug: 'conversas', title: 'settings.planFirst.title', target: 'planFirst', terms: ['settings.planFirst.desc'] },
  { id: 'enterMode', pageSlug: 'conversas', title: 'settings.enter.title', target: 'enterMode', terms: ['settings.enter.desc', 'settings.enter.steer', 'settings.enter.queue'] },
  { id: 'readSpeed', pageSlug: 'aparencia', title: 'settings.readSpeed.title', target: 'readSpeed', terms: ['settings.readSpeed.desc'] },
  { id: 'bots', pageSlug: 'geral', title: 'bots.optTitle', target: 'bots', terms: ['bots.optDesc'] },
  ...KEY_COMMANDS.map((c): SearchSpec => ({ id: `key-${c}`, pageSlug: 'atalhos', title: `sp.key.${c}` as Key, target: `key-${c}`, terms: ['sp.keys.title'] })),
  { id: 'providers', pageSlug: 'provedores', title: 'providers.title', target: 'providers', terms: ['providers.desc', 'providers.add', 'providers.addAnother', 'api.title', 'mdl.title'] },
  { id: 'browserProfiles', pageSlug: 'navegador', title: 'sp.prof.builtin', target: 'browser-profiles', terms: ['sp.prof.desc', 'sp.prof.add'] },
  // The routines page is out of Settings: this one result leads there.
  { id: 'routines', pageSlug: 'rotinas', title: 'rail.routines', target: 'routines', terms: ['rt.title', 'rt.desc', 'rt.new'], extra: ['tarefas agendadas scheduled tasks'] },
  { id: 'projects', pageSlug: 'projetos', title: 'sp.page.projetos', target: 'set-projects', terms: ['sp.projects.desc', 'sp.projects.icon', 'sp.projects.actions', 'sp.projects.team'] },
  { id: 'personalTeam', pageSlug: 'projetos', title: 'sp.team.personalGroup', target: 'personal-team', terms: ['sp.team.personalTitle', 'sp.team.personalDesc'] },
  { id: 'vcsGit', pageSlug: 'codigo', title: 'sp.page.codigo', target: 'vcs-git', extra: ['git'] },
  { id: 'vcsHosts', pageSlug: 'codigo', title: 'sp.vcs.hosts', target: 'vcs-github', extra: ['github gitlab'] },
  { id: 'wtFolder', pageSlug: 'worktrees', title: 'settings.wtFolder.title', target: 'wtFolder', terms: ['settings.wtFolder.desc'] },
  { id: 'wtPrefix', pageSlug: 'worktrees', title: 'settings.wtPrefix.title', target: 'wtPrefix', terms: ['settings.wtPrefix.desc'] },
  { id: 'servers', pageSlug: 'servidores', title: 'sp.page.servidores', target: 'set-servers', terms: ['env.servers', 'env.add', 'sp.env.add'] },
  { id: 'sharing', pageSlug: 'compartilhar', title: 'sp.page.compartilhar', target: 'set-sharing', terms: ['share.desc', 'share.new', 'share.invite', 'share.peerLinks', 'share.audit'] },
  { id: 'devices', pageSlug: 'compartilhar', title: 'team.title', target: 'set-devices', terms: ['team.desc', 'team.pairOwn', 'devices.list'] },
  { id: 'connectors', pageSlug: 'conectores', title: 'conn.title', target: 'set-connectors', terms: ['conn.desc', 'conn.new', 'conn.kindLocal', 'conn.kindRemote'], extra: ['mcp'] },
  { id: 'backupAuto', pageSlug: 'manutencao', title: 'backup.auto.title', target: 'backupAuto', terms: ['backup.auto.desc', 'backup.title'] },
  { id: 'backupFolder', pageSlug: 'manutencao', title: 'backup.folder.title', target: 'backupFolder', terms: ['backup.folder.desc'] },
  { id: 'backupKeep', pageSlug: 'manutencao', title: 'backup.keep.title', target: 'backupKeep', terms: ['backup.keep.desc'] },
  { id: 'continueCut', pageSlug: 'conversas', title: 'continueCut.title', target: 'continueCut', terms: ['continueCut.desc'] },
  { id: 'aboutVersion', pageSlug: 'sobre', title: 'sp.about.version', target: 'aboutVersion', terms: ['sp.about.versionDesc'] },
  { id: 'aboutUpdate', pageSlug: 'sobre', title: 'sp.about.update', target: 'aboutUpdate', terms: ['sp.about.updateNone'] },
  { id: 'aboutCli', pageSlug: 'sobre', title: 'sp.about.cli', target: 'aboutCli', terms: ['sp.about.cliDesc'] },
  { id: 'aboutMobile', pageSlug: 'sobre', title: 'sp.about.mobile', target: 'aboutMobile', terms: ['sp.about.mobileDesc'] },
  { id: 'aboutWelcome', pageSlug: 'sobre', title: 'sp.about.welcome', target: 'aboutWelcome', terms: ['sp.about.welcomeDesc'] },
  { id: 'aboutUsage', pageSlug: 'sobre', title: 'sp.about.usage', target: 'aboutUsage', terms: ['sp.about.usageDesc'] },
  { id: 'aboutLicenses', pageSlug: 'sobre', title: 'sp.about.licenses', target: 'aboutLicenses', terms: ['sp.about.licensesDesc', 'sp.lic.desc'] },
  { id: 'archived', pageSlug: 'arquivadas', title: 'archived.title', target: 'set-archived', terms: ['archived.desc'] },
  { id: 'page-memoria', pageSlug: 'memoria', title: 'memory.title', target: 'set-memory', terms: ['memory.desc', 'memory.addPh', 'memory.tidy'] },
  { id: 'page-importar', pageSlug: 'importar', title: 'import.title', target: 'set-import', terms: ['import.desc', 'import.sourceTitle', 'import.start'] },
  { id: 'page-diagnostico', pageSlug: 'diagnostico', title: 'sp.page.diagnostico', target: 'set-diagnostics', terms: ['sp.maint.diagDesc', 'sp.diag.run', 'sp.diag.failed'] },
]

type SearchResult = { id: string; title: string; pageSlug: string; pageLabel: string; icon: ReactNode; target: string; hay: string; titleFold: string }

let activeHit: HTMLElement | null = null
let activeHitTimer: number | null = null
let activeHitCancel: (() => void) | null = null

/** Reveals, unfolds (if inside Avançado), scrolls into view, focuses and briefly highlights a setting row. */
export function revealSettingsTarget(id: string): void {
  activeHitCancel?.()
  let tries = 0
  let cancelled = false
  let raf = 0
  activeHitCancel = () => {
    cancelled = true
    if (raf) cancelAnimationFrame(raf)
  }
  const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&')
  const look = () => {
    if (cancelled) return
    const root = document.querySelector('[data-testid="settings"]')
    const el = root?.querySelector<HTMLElement>(`[data-search-target="${esc}"], [data-testid="${esc}"], [data-testid="row-${esc}"]`) ?? null
    if (!el) {
      if (++tries < 30) raf = requestAnimationFrame(look)
      return
    }
    for (let d = el.closest('details'); d; d = d.parentElement?.closest('details') ?? null) {
      d.open = true
    }
    scrollTo(el, 'center')
    if (!el.hasAttribute('tabindex')) el.tabIndex = -1
    el.focus({ preventScroll: true })
    if (activeHit && activeHit !== el) delete activeHit.dataset.searchHit
    if (activeHitTimer !== null) {
      window.clearTimeout(activeHitTimer)
      activeHitTimer = null
    }
    delete el.dataset.searchHit
    void el.offsetWidth
    el.dataset.searchHit = ''
    activeHit = el
    const clear = () => {
      if (activeHit === el) activeHit = null
      if (activeHitTimer !== null) {
        window.clearTimeout(activeHitTimer)
        activeHitTimer = null
      }
      delete el.dataset.searchHit
    }
    el.addEventListener('blur', clear, { once: true })
    activeHitTimer = window.setTimeout(clear, 1800)
  }
  raf = requestAnimationFrame(look)
}

function scrollResultIntoView(row: HTMLElement | null): void {
  if (row) scrollTo(row, 'nearest')
}

/** Plain-language intro box at the top of pages that benefit from context (Outros computadores, Compartilhar, Rotinas). */
export function SettingsIntro({ what, how, testid }: { what: string; how: string; testid?: string }) {
  return (
    <div className="set-intro" data-testid={testid}>
      <p>{what}</p>
      <p>{how}</p>
    </div>
  )
}

export function Settings({ page: asked, sub, onClose }: { page: string; sub?: string; onClose(): void }) {
  const slug = MOVED_TABS[asked] ?? asked
  const t = useT()
  const engine = useEngineState()
  const hasDeviceChanges = useHasChangedDeviceSettings()
  const [q, setQ] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const nav = useSideOverlay('settings-nav')
  const navRef = useRef(nav)
  navRef.current = nav
  const isOwner = engine?.caller ? engine.caller.role === 'owner' : !!window.desktop
  const isVisible = useCallback((tab: string) => isTabVisible(tab, isOwner), [isOwner])
  const currentSlug = pageOf(slug) && isVisible(slug) ? slug : 'geral'
  const currentTabs = pageOf(currentSlug)!
  const shownTabs = currentTabs.filter(isVisible)
  const version = engine?.engine.version
  const update = useAppUpdate()
  const updateKey: Key | null = !window.desktop?.onUpdate || !update ? null
    : update.state === 'downloaded' ? 'sp.foot.new' : update.state === 'available' || update.state === 'downloading' ? 'sp.foot.get' : update.state === 'idle' ? 'sp.foot.ok' : null
  const [askRestore, setAskRestore] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => void bodyRef.current?.scrollTo(0, 0), [currentSlug]) // a tab opens at its top
  const search = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLElement>(null)
  const backdropPressRef = useRef(false)

  // Blur any focused input inside the modal before unmounting so commit-on-blur fields save first.
  const close = useCallback(() => {
    const focused = document.activeElement
    if (focused instanceof HTMLElement && dialogRef.current?.contains(focused)) focused.blur()
    onClose()
  }, [onClose])

  // Every setting, then the rows and places that are not settings. Each says "Página > Aba" and is also found by its tab's old names.
  const searchItems = useMemo<SearchResult[]>(() => {
    const item = (id: string, tab: string, target: string, title: string, words: readonly string[]): SearchResult[] => {
      const tabs = pageOf(tab)
      if (!isVisible(tab)) return []
      const pageLabel = settingsPath(t, tab)
      return [{ id, title, pageSlug: tab, pageLabel, icon: tabs ? PAGE_ICON[tabs[0]!] : <RoutinesIcon size={18} />, target, titleFold: fold(title),
        hay: fold([title, pageLabel, OLD_WORDS[tab] ?? '', ...words].join(' ')) }]
    }
    return [
      ...SHOWN_DEFS.flatMap((d) => item(d.key, d.page, d.key, t(`sp.${d.key}.t` as Key),
        [t(`sp.${d.key}.d` as Key), t(`sp.sec.${d.section}` as Key), ...(d.opts ?? []).map((o) => t(`sp.${d.key}.o.${o || '_'}` as Key))])),
      ...CUSTOM_SEARCH_SPECS.flatMap((s) => item(s.id, s.pageSlug, s.target, t(s.title), [...(s.terms ?? []).map((k) => t(k)), ...(s.extra ?? [])])),
    ]
  }, [t, isVisible])

  const trimmed = q.trim()
  const isSearching = trimmed.length > 0
  const results = useMemo(() => {
    if (!isSearching) return []
    const tokens = fold(trimmed).split(/\s+/).filter(Boolean)
    if (!tokens.length) return []
    const full = tokens.join(' ')
    const hits = searchItems.filter((it) => tokens.every((tok) => it.hay.includes(tok)))
    const score = (it: SearchResult) => (it.titleFold.startsWith(full) ? 0 : it.titleFold.includes(full) ? 1 : 2)
    return hits.sort((a, b) => score(a) - score(b))
  }, [isSearching, trimmed, searchItems])

  const clampedIdx = results.length ? Math.min(activeIdx, results.length - 1) : 0

  const clearSearch = () => {
    setQ('')
    setActiveIdx(0)
  }

  const openResult = (item: SearchResult) => {
    clearSearch()
    nav.close()
    if (item.pageSlug === 'rotinas') return replaceHash('#/rotinas')
    replaceHash(href(item.pageSlug))
    revealSettingsTarget(item.target)
  }

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape' && isSearching) {
      e.preventDefault()
      e.stopPropagation()
      clearSearch()
      return
    }
    if (!results.length) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((clampedIdx + 1) % results.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((clampedIdx - 1 + results.length) % results.length)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const hit = results[clampedIdx]
      if (hit) openResult(hit)
    }
  }

  // Keyboard shortcuts inside the Settings modal: Esc closes (after sub-layers & active search);
  // Ctrl/Cmd+F and "/" (outside text inputs) focus the search input.
  useEffect(() => {
    const on = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return
      const el = e.target instanceof HTMLElement ? e.target : null
      const inNestedDialog = !!document.querySelector('dialog[open]')
      if (e.key === 'Escape') {
        if (navRef.current.open || inNestedDialog || document.querySelector('.pop:popover-open')) return
        if (isSearching) {
          e.preventDefault()
          setQ('')
          setActiveIdx(0)
          return
        }
        e.preventDefault()
        close()
        return
      }
      if (inNestedDialog) return
      const slash =
        e.key === '/' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable))
      const find = matchChord(e, 'mod+f')
      if (!slash && !find) return
      e.preventDefault()
      if (!navRef.current.open && matchMedia('(max-width: 480px)').matches) navRef.current.show()
      requestAnimationFrame(() => {
        search.current?.focus()
        search.current?.select()
      })
    }
    addEventListener('keydown', on)
    return () => {
      removeEventListener('keydown', on)
    }
  }, [close, isSearching])

  // Internal #/configuracoes/* links replace the history entry so closing Settings returns to the page behind it.
  const interceptInternalLinks = (e: MouseEvent<HTMLElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const target = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href^="#/configuracoes"]') : null
    if (!target) return
    const to = target.getAttribute('href')
    if (!to) return
    e.preventDefault()
    replaceHash(to)
  }

  return (
    <div
      className="settings-backdrop"
      data-testid="settings-backdrop"
      onPointerDown={(e) => {
        backdropPressRef.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (backdropPressRef.current && e.target === e.currentTarget) close()
        backdropPressRef.current = false
      }}
    >
      <section
        ref={dialogRef}
        className="settings-dialog"
        data-testid="settings"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        tabIndex={-1}
        onClick={interceptInternalLinks}
      >
        <div className="settings-drag-strip" aria-hidden="true" />
        <div className="settings-shell">
          <nav className="col settings-nav" data-open={nav.open || undefined} aria-label={t('settings.title')}>
            <div className="settings-nav-head">
              <label className="settings-search">
                <SearchIcon size={14} />
                <input
                  ref={search}
                  type="text"
                  data-testid="settings-search"
                  value={q}
                  placeholder={t('sp.search')}
                  aria-label={t('settings.search')}
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={isSearching && results.length > 0}
                  aria-controls={isSearching && results.length > 0 ? 'settings-search-results' : undefined}
                  aria-activedescendant={
                    isSearching && results[clampedIdx] ? `settings-search-result-${results[clampedIdx]!.id}` : undefined
                  }
                  onChange={(e) => {
                    setQ(e.target.value)
                    setActiveIdx(0)
                  }}
                  onKeyDown={handleSearchKeyDown}
                />
                {isSearching ? (
                  <button
                    type="button"
                    className="icon-btn settings-search-clear"
                    aria-label={t('sp.searchClear')}
                    onClick={() => {
                      clearSearch()
                      search.current?.focus()
                    }}
                  >
                    <XIcon size={12} />
                  </button>
                ) : (
                  <kbd aria-hidden="true">/</kbd>
                )}
              </label>
              {nav.closeButton}
            </div>
            <div className="settings-nav-body">
              {isSearching ? (
                results.length > 0 ? (
                  <ul
                    id="settings-search-results"
                    className="settings-search-list"
                    role="listbox"
                    aria-label={t('sp.searchResults')}
                    data-testid="settings-search-results"
                  >
                    {results.map((item, idx) => (
                      <li key={item.id} role="presentation" ref={idx === clampedIdx ? scrollResultIntoView : undefined}>
                        <button
                          type="button"
                          id={`settings-search-result-${item.id}`}
                          role="option"
                          aria-selected={idx === clampedIdx}
                          tabIndex={-1}
                          className="settings-search-item"
                          data-testid="settings-search-result"
                          data-search-id={item.id}
                          data-search-page={item.pageSlug}
                          onMouseMove={() => setActiveIdx(idx)}
                          onClick={() => openResult(item)}
                        >
                          <span className="settings-search-icon" aria-hidden="true">{item.icon}</span>
                          <span className="settings-search-text">
                            <span className="settings-search-title">{item.title}</span>
                            {item.pageLabel && <span className="settings-search-page">{item.pageLabel}</span>}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted nav-empty" role="status">{t('settings.noResults', { q: trimmed })}</p>
                )
              ) : (
                SETTINGS_PAGES.map((tabs) => {
                  const first = tabs.find(isVisible)
                  return first && (
                    <a key={tabs[0]} className="nav-item" href={href(first)} aria-current={tabs === currentTabs ? 'page' : undefined} onClick={nav.close}
                      data-testid={`nav-${tabs[0]}`}>
                      {PAGE_ICON[tabs[0]!]}
                      <span className="settings-nav-text">
                        <span className="settings-nav-label">{t(menuKey(tabs))}</span>
                        <span className="settings-nav-hint">{t(`sp.hint.${tabs[0]}` as Key)}</span>
                      </span>
                    </a>
                  )
                })
              )}
            </div>
            <a className="settings-nav-foot" href={href('sobre')} onClick={nav.close} data-testid="settings-version" data-state={update?.state}>
              <b>{BRAND.name}{version && ` ${version}`}</b>
              {updateKey && <><span>{t(updateKey)}</span><i aria-hidden="true" /></>}
            </a>
          </nav>
          {nav.scrim}

          <div className="col settings-content">
            <header className="settings-header">
              {nav.openButton}
              <nav className="crumbs-set" aria-label={t('settings.title')}>
                <span className="crumbs-root">{t('settings.title')}</span>
                <span className="crumbs-sep" aria-hidden="true">/</span>
                <span className="crumbs-cur" aria-current="page">{t(menuKey(currentTabs))}</span>
              </nav>
              <div className="settings-head-actions">
                {currentSlug === 'geral' && (
                  <button
                    type="button"
                    className="btn settings-restore"
                    data-testid="settings-restore-defaults"
                    disabled={!hasDeviceChanges}
                    aria-label={t('sp.restoreAll')}
                    title={t('sp.restoreAll')}
                    onClick={() => setAskRestore(true)}
                  >
                    <RotateCcwIcon size={14} />
                    <span className="settings-restore-label">{t('sp.restoreAll')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn settings-close"
                  data-testid="settings-close"
                  aria-label={t('common.close')}
                  title={t('sp.closeEsc')}
                  onClick={close}
                >
                  <XIcon size={16} />
                </button>
              </div>
            </header>
            <div className="body content-body" ref={bodyRef}>
              <div className="set-col">
                {shownTabs.length > 1 && (
                  <nav className="set-tabbar" aria-label={t(menuKey(currentTabs))} data-testid="settings-tabs">
                    {shownTabs.map((tab) => (
                      <a key={tab} className="set-tab" href={href(tab)} aria-current={tab === tabOf(currentSlug) ? 'page' : undefined} data-testid={`tab-${tab}`}>{t(tabKey(tab))}</a>
                    ))}
                  </nav>
                )}
                <PageBody slug={currentSlug} sub={sub} isOwner={isOwner} />
              </div>
            </div>
          </div>
        </div>
      </section>
      {askRestore && (
        <ConfirmDialog testid="settings-restore" title={t('sp.restoreAll')} body={t('sp.restoreAsk')} confirm={t('sp.restoreYes')}
          onClose={() => setAskRestore(false)} onConfirm={restoreDeviceDefaults} />
      )}
    </div>
  )
}

/** One tab's content: an accessible heading (the tab shows it), then its cards. */
function PageBody({ slug, sub, isOwner }: { slug: string; sub?: string; isOwner: boolean }) {
  const t = useT()
  const prefs = usePrefs()
  const engine = useEngineState()
  const page = (body: ReactNode, desc?: Key) => (
    <div className="content" data-testid={`set-${slug}`}>
      <h2 className="sr-only">{t(tabKey(slug))}</h2>
      {desc && <p className="muted page-desc">{t(desc)}</p>}
      {body}
    </div>
  )
  switch (slug) {
    case 'atalhos': return page(<Keybindings />)
    case 'snapshots': return <SnapShotSettingsPage />
    case 'aparencia': return page(
      <>
        <ThemeStudio />
        <Sections page="aparencia"
          fold={{ typo: { name: t('sp.fonts'), what: t('sp.fonts.what'), keys: ['fontFamilySans', 'separateFonts', 'fontFamilyCode', 'fontFamilyComposer', 'fontFamilyTerminal', 'fontSmoothing', 'wordWrap'] } }}
          extra={{ access: (
            <>
              <Row searchId="motion" title={t('motion.title')} desc={t('motion.desc')}>
                <Segmented<MotionPref> name="motion" title={t('motion.title')} value={prefs.motion} onChange={setMotion} options={['system', 'reduce']} label={(o) => t(`motion.${o}`)} />
              </Row>
              <Row searchId="readSpeed" title={t('settings.readSpeed.title')} desc={t('settings.readSpeed.desc')}>
                <SelectMenu<string> testid="set-read-speed" label={t('settings.readSpeed.title')} value={String(prefs.readSpeed)} onChange={(v) => changeReadSpeed(parseReadSpeed(v))} align="right"
                  options={READ_SPEEDS.map((o) => ({ value: String(o), label: formatReadSpeed(o, prefs.lang) }))} />
              </Row>
            </>
          ) }} />
      </>)
    case 'provedores': return <div className="content content-providers"><ProviderCards /><Sections page="provedores" /></div>
    case 'threads': return page(<Sections page="threads" controls={{ defaultModelSelection: <DefaultModel />, fallbackModelSelection: <FallbackModel /> }} />)
    case 'conversas': return page(
      <Sections page="conversas" controls={{ snoozePresets: <SnoozeChips /> }} extra={{
        defaultRuntimeMode: (
          <Row searchId="planFirst" title={t('settings.planFirst.title')} desc={t('settings.planFirst.desc')}>
            <Switch testid="set-plan-first" label={t('settings.planFirst.title')} on={prefs.planFirst} onChange={setPlanFirst} />
          </Row>
        ),
        sendShortcut: (
          <Row searchId="enterMode" title={t('settings.enter.title')} desc={t('settings.enter.desc')}>
            <SelectMenu<EnterMode> testid="set-enter-mode" label={t('settings.enter.title')} value={prefs.enterMode} onChange={setEnterMode} align="right"
              options={(['queue', 'steer'] as const).map((o) => ({ value: o, label: t(`settings.enter.${o}`) }))} />
          </Row>
        ),
        toolCallVisibility: engine && (
          <Row searchId="continueCut" title={t('continueCut.title')} desc={t('continueCut.desc')}>
            <Switch testid="set-continue-cut" label={t('continueCut.title')} on={engine.settings.continueCutTurns} onChange={(v) => void command('settings.update', { continueCutTurns: v })} />
          </Row>
        ),
      }} />)
    case 'memoria': return <div className="content" data-testid="set-memory"><h2 className="sr-only">{t('memory.title')}</h2><p className="muted page-desc">{t('memory.desc')}</p><Sections page="memoria" /><Memory /></div>
    case 'arquivadas': return page(<Archived />)
    case 'projetos': return page(<Projects initialProjectId={sub} />)
    case 'codigo': return page(<><VersionControl /><Sections page="codigo" controls={{ diffLayout: <DiffLayout />, diffColorScheme: <DiffColors /> }} /></>)
    case 'worktrees': return page(
      <Sections page="worktrees" extra={{ wtcreate: (
        <>
          <Row searchId="wtFolder" title={t('settings.wtFolder.title')} desc={t('settings.wtFolder.desc')}><WorktreesFolder dir={engine?.settings.worktreesDir} /></Row>
          <Row searchId="wtPrefix" title={t('settings.wtPrefix.title')} desc={t('settings.wtPrefix.desc')}>{engine && <PrefixField value={engine.settings.worktreePrefix ?? ''} />}</Row>
        </>
      ) }} />, 'sp.wt.intro')
    case 'conectores': return <div className="content content-connectors" data-testid="set-connectors"><Connectors /><Sections page="conectores" /></div>
    case 'navegador': return page(<Sections page="navegador" extra={{ browserDefaultProfileId: <BrowserProfiles /> }} controls={{ browserAllowedSites: <BrowserAllowedSites /> }} />)
    // What is shared with whom, then the people and devices that reach this computer. Owner only: so is every write of the relay
    // address (a share guest's settings.update is refused, any other session is shut out).
    case 'compartilhar': return isOwner && (
      <div className="content" data-testid="set-sharing">
        <h2 className="sr-only">{t(tabKey(slug))}</h2>
        <SettingsIntro what={t('sp.share.intro')} how={t('sp.share.how')} testid="sharing-intro" />
        <Sections page="compartilhar" />
        <Sharing />
        <section data-testid="set-devices">
          <h3 className="group-title">{t('team.title')}</h3>
          <p className="muted page-desc">{t('team.desc')}</p>
          <Devices />
        </section>
      </div>
    )
    case 'servidores': return <div className="content" data-testid="set-servers"><h2 className="sr-only">{t(tabKey(slug))}</h2><Servers /></div>
    case 'manutencao': return page(<Backups />)
    case 'importar': return <div className="content" data-testid="set-import"><h2 className="sr-only">{t('import.title')}</h2><p className="muted page-desc">{t('import.desc')}</p><ImportSettings /></div>
    case 'diagnostico': return page(<><Sections page="diagnostico" /><Diagnostics /></>)
    case 'sobre': return page(<About />)
    case 'licencas': return <div className="content"><h2 className="sr-only">{t('sp.page.licencas')}</h2><p className="muted page-desc">{t('sp.lic.desc')}</p><Licenses /></div>
    default: return page(
      <Sections page="geral" extra={{
        displayName: <LanguageRow />,
        sidebarProjectSortOrder: (
          <Row searchId="bots" title={t('bots.optTitle')} desc={t('bots.optDesc')}>
            <Switch testid="set-bots" label={t('bots.optTitle')} on={prefs.bots} onChange={setBots} />
          </Row>
        ),
      }} />)
  }
}

/** The app language (also written to the engine: text it writes for the AI follows the app). */
function LanguageRow() {
  const t = useT()
  return <Row searchId="lang" title={t('lang.title')} desc={t('lang.desc')}><LanguageSelect /></Row>
}

/** `quiet`: on the first screen, where it is there for whoever needs it and out of the way of everyone else. */
export function LanguageSelect({ quiet }: { quiet?: boolean }) {
  const t = useT()
  const prefs = usePrefs()
  return (
    <span className={quiet ? 'select select-quiet' : 'select'}>
      <select data-testid={quiet ? 'first-lang' : 'lang'} value={prefs.lang} aria-label={t('lang.title')} onChange={(e) => {
        const lang = e.target.value === 'en' ? 'en' : 'pt-BR'
        setLang(lang)
        void command('settings.update', { lang })
      }}>
        <option value="pt-BR">Português (Brasil)</option>
        <option value="en">English</option>
      </select>
      <ChevronDownIcon size={14} />
    </span>
  )
}

export function Row({ title, desc, searchId, children }: { title: string; desc: string; searchId?: string; children: ReactNode }) {
  return (
    <div className="row" data-search-target={searchId}>
      <div className="row-text">
        <div className="row-title">{title}</div>
        <div className="row-desc">{desc}</div>
      </div>
      {children}
    </div>
  )
}

/** Read-only: where worktree folders go (engine setting), with Copiar. */
function WorktreesFolder({ dir }: { dir: string | undefined }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const copy = () => dir && void navigator.clipboard.writeText(dir).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)), () => {})
  return (
    <span className="setting-path" data-testid="set-wt-folder">
      <code className="path" title={dir}>{dir ?? '…'}</code>
      <button className="btn" type="button" disabled={!dir} onClick={copy} aria-live="polite">
        {t(copied ? 'common.copied' : 'common.copy')}
      </button>
    </span>
  )
}

/** "Prefixo do ramo": saved on Enter or leaving the field; a refusal shows under it. */
function PrefixField({ value }: { value: string }) {
  const t = useT()
  const [v, setV] = useState(value)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const save = async (e?: FormEvent) => {
    e?.preventDefault()
    if (v === value) return
    const r = await command('settings.update', { worktreePrefix: v })
    setMsg(r?.ok ? { ok: true, text: t('settings.wtPrefix.saved') } : { ok: false, text: t(errorKey(r?.code ?? 'offline')) })
  }
  return (
    <form className="setting-field" onSubmit={save}>
      <input data-testid="set-wt-prefix" value={v} maxLength={40} spellCheck={false} aria-label={t('settings.wtPrefix.title')} aria-invalid={msg?.ok === false || undefined}
        onChange={(e) => (setV(e.target.value), setMsg(null))} onBlur={() => void save()} />
      {msg && <span className={msg.ok ? 'muted' : 'pop-error'} role={msg.ok ? 'status' : 'alert'}>{msg.text}</span>}
    </form>
  )
}

/** Every on/off setting: blue when on (role tokens in shell.css). */
export function Switch(p: { testid: string; label: string; on: boolean; disabled?: boolean; onChange(v: boolean): void }) {
  return <button type="button" className="switch" role="switch" data-testid={p.testid} aria-checked={p.on} aria-label={p.label} disabled={p.disabled}
    onClick={() => p.onChange(!p.on)} />
}

/** Segmented look with buttons (aria-pressed): for client prefs picked by button text. */
export function Choice<T extends string>(p: { title: string; value: T; options: T[]; onChange(v: T): void; label(o: T): string; testid: string }) {
  return (
    <div className="seg" role="group" aria-label={p.title} data-testid={p.testid}>
      {p.options.map((o) => (
        <button key={o} type="button" className="seg-opt" aria-pressed={p.value === o} onClick={() => p.onChange(o)}>{p.label(o)}</button>
      ))}
    </div>
  )
}

export function Segmented<T extends string>(p: { name: string; title: string; value: T; options: T[]; onChange(v: T): void; label(o: T): string; hint?(o: T): string }) {
  return (
    <div className="seg" role="radiogroup" aria-label={p.title}>
      {p.options.map((o) => (
        <label key={o} className="seg-opt" title={p.hint?.(o)}>
          <input type="radio" name={p.name} value={o} checked={p.value === o} onChange={() => p.onChange(o)} data-testid={`${p.name}-${o}`} />
          <span>{p.label(o)}</span>
        </label>
      ))}
    </div>
  )
}
