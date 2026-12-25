// Ctrl+K, the command palette modal. Empty: Ações (every command) and Conversas recentes. Typing searches everything: the commands,
// the items inside their submenus (Sugestões), chats, projects and settings. ">" keeps only the commands. A submenu (Nova conversa em…,
// Abrir ao lado, Mudar tema, Aparência) opens in place; Backspace on an empty field or Esc goes back, Esc again or backdrop click closes.
import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { norm } from '../../shared/chat/find.js'
import type { Key } from '../../shared/i18n/index.js'
import { SHOWN_DEFS } from '../../shared/settings.js'
import { OLD_WORDS, SETTINGS_PAGES } from '../../shared/settingsDefs.js'
import { listed } from '../../shared/threadState.js'
import type { StateView } from '../../shared/views.js'
import { useT } from './i18n.js'
import {
  ArchiveIcon,
  BackIcon,
  BotIcon,
  BrainIcon,
  ChartIcon,
  ChatIcon,
  ChevronRightIcon,
  ColumnsIcon,
  CopyIcon,
  DevicesIcon,
  DownloadIcon,
  FileDiffIcon,
  FileIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  ListChecksIcon,
  MoonIcon,
  NoteIcon,
  PaletteIcon,
  PencilIcon,
  PlugIcon,
  PullRequestIcon,
  RoutinesIcon,
  SearchIcon,
  SettingsIcon,
  SlidersIcon,
  KanbanIcon,
  TerminalIcon,
  UsersIcon,
  XIcon,
} from './icons.js'
import { openJoinDialog } from './JoinShared.js'
import { enc, getJson } from './engine.js'
import { tidyMemory } from './Memory.js'
import { openFolder } from './OpenFolder.js'
import { openPullTab } from './panelStore.js'
import { setColorTheme, setTheme, usePrefs, type AwakeMode } from './prefs.js'
import { isTabVisible, revealSettingsTarget, settingsPath } from './Settings.js'
import { chats, type ConvActions } from './Sidebar.js'
import { copyThreadMarkdown, setScope, startBotsAction, toast, useScope } from './store.js'
import { themeName, themesFor } from './themes.js'

// Pages the palette reaches by name.
const PLACES: readonly { href: string; label: Key; icon: ReactNode; terms?: string[] }[] = [
  { href: '#/rotinas', label: 'rail.routines', icon: <RoutinesIcon size={14} />, terms: ['tarefas agendadas', 'scheduled tasks'] },
  { href: '#/equipe', label: 'teamPage.title', icon: <UsersIcon size={14} /> },
  { href: '#/prs', label: 'pull.title', icon: <PullRequestIcon size={14} /> },
  { href: '#/cerebro', label: 'rail.brain', icon: <BrainIcon size={14} /> },
  { href: '#/uso', label: 'use.title', icon: <ChartIcon size={14} /> },
  { href: '#/bots', label: 'bots.title', icon: <BotIcon size={14} /> },
]
/** Icons of the Settings tabs; the others show the gear. */
const TAB_ICON: Readonly<Record<string, ReactNode>> = {
  aparencia: <PaletteIcon size={14} />,
  conversas: <ChatIcon size={14} />,
  provedores: <SlidersIcon size={14} />,
  conectores: <PlugIcon size={14} />,
  worktrees: <GitBranchIcon size={14} />,
  memoria: <BrainIcon size={14} />,
  manutencao: <ArchiveIcon size={14} />,
  importar: <DownloadIcon size={14} />,
}
const AWAKE_MODES: readonly AwakeMode[] = ['work', 'always', 'off']
const modKey = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
const RECENT = 8
const PALETTE_USED_KEY = 'openwizard.home.paletteUsed'

/** find: what the Find bar gets, the query when the message holds it as written, else its longest word. */
type MessageHit = { chatId: string; chatTitle: string; n: number; snippet: string; find: string }

type Hit = {
  key: string
  group: string
  label: string
  icon?: ReactNode
  terms?: string[]
  sub?: string
  stack?: true
  place?: true
  shortcut?: readonly string[]
  disabled?: boolean
  run?(): void
  submenu?: { title: string; items: Hit[] }
}

/** Scrolls to and highlights a settings row once its page has rendered. */
function revealRow(key: string): void {
  revealSettingsTarget(key)
}

export function GoTo({
  s,
  current,
  convActions,
  onOpenThen,
  onClose,
  onPick,
}: {
  s: StateView | null
  current: string | null
  convActions: ConvActions | null
  onOpenThen?: (id: string, act: (a: ConvActions) => void) => void
  onClose(refocus: boolean): void
  onPick(): void
}) {
  const t = useT()
  const { lang, resolvedTheme, customThemes } = usePrefs()
  const scope = useScope()
  const id = useId()
  const listRef = useRef<HTMLUListElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const [q, setQ] = useState('')
  const [i, setI] = useState(0)
  const [stack, setStack] = useState<{ title: string; items: Hit[] }[]>([])
  const [msgHits, setMsgHits] = useState<{ q: string; hits: MessageHit[] }>({ q: '', hits: [] })

  useEffect(() => {
    try {
      localStorage.setItem(PALETTE_USED_KEY, '1')
    } catch {
      // ignore storage errors
    }
  }, [])

  // Keep focus inside the modal when it mounts.
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const all = listed(chats(s)) // like production: subagent workers open from their parent, not from search
  const curConv = current ? s?.conversations.find((c) => c.id === current) : undefined
  const gActions = t('cmd.group.actions')
  const newIn = (projectId: string | null) => () => {
    setScope(projectId)
    location.hash = '#/novo'
  }
  const projects = (s?.projects ?? []).filter((p) => !p.archived)
  const projectId = curConv ? curConv.projectId : scope
  const project = projects.find((p) => p.id === projectId)
  const isOwner = !s?.caller || s.caller.role === 'owner'
  // Every Settings tab this window has, those whose own name starts with the text first ("Navegador" before "Apps e navegador > Conectores").
  const named = (tab: string) => norm(t(`sp.page.${tab}` as Key), lang).startsWith(norm(q.trim(), lang))
  const settingsTabs = SETTINGS_PAGES.flat().filter((tab) => isTabVisible(tab, isOwner)).sort((a, b) => Number(named(b)) - Number(named(a)))
  const projectNames = new Map(projects.map((p) => [p.id, p.name]))
  const chatHit = (c: (typeof all)[number], group: string, run: () => void): Hit => ({
    key: `chat:${c.id}:${group}`,
    group,
    label: c.title || t('chat.newTitle'),
    icon: <ChatIcon size={14} />,
    ...(c.projectId && projectNames.has(c.projectId) ? { sub: projectNames.get(c.projectId) } : {}),
    run,
  })
  const openChat = (c: (typeof all)[number]) => () => {
    setScope(c.projectId ?? null)
    location.hash = `#/c/${encodeURIComponent(c.id)}`
  }
  const mode = resolvedTheme
  const themeItems: Hit[] = themesFor(mode, customThemes).map((th) => ({
    key: `theme:${th.id}`,
    group: gActions,
    label: themeName(t, th),
    icon: <PaletteIcon size={14} />,
    terms: ['tema', 'theme', 'aparência'],
    run: () => setColorTheme(mode, th.id),
  }))
  const appearanceItems: Hit[] = (['system', 'light', 'dark'] as const).map((m) => ({
    key: `appearance:${m}`,
    group: gActions,
    label: t(`theme.${m}`),
    icon: <PaletteIcon size={14} />,
    run: () => setTheme(m),
  }))
  const others = all.filter((c) => c.id !== current)
  const sub = (key: string, label: string, items: Hit[], icon: ReactNode, terms: string[] = []): Hit => ({
    key,
    group: gActions,
    label,
    icon,
    terms,
    place: true,
    submenu: { title: label, items },
  })

  const commands: Hit[] = [
    ...(project
      ? [{ key: 'new', group: gActions, label: t('cmd.newIn', { project: project.name }), icon: <PencilIcon size={14} />, terms: ['nova conversa', 'chat', 'new'], place: true as const, run: newIn(project.id) }]
      : [{ key: 'new', group: gActions, label: t('side.newChat'), icon: <PencilIcon size={14} />, terms: ['nova conversa', 'chat', 'new'], place: true as const, run: newIn(null) }]),
    sub(
      'new-in',
      t('cmd.newInPick'),
      [
        ...projects.map((p): Hit => ({ key: `new-in:${p.id}`, group: gActions, label: p.name, icon: <FolderIcon size={14} />, run: newIn(p.id) })),
        { key: 'new-in:none', group: gActions, label: t('side.noProject'), icon: <FolderIcon size={14} />, run: newIn(null) },
      ],
      <FolderIcon size={14} />,
      ['nova conversa', 'projeto'],
    ),
    { key: 'new-none', group: gActions, label: t('cmd.newNoProject'), icon: <PencilIcon size={14} />, terms: ['sem projeto', 'chat'], place: true, run: newIn(null) },
    ...(current && convActions && curConv
      ? [
          { key: 'conv:find', group: gActions, label: t('cmd.findThread'), icon: <SearchIcon size={14} />, terms: ['buscar', 'mensagens'], place: true as const, shortcut: [modKey, 'F'], run: () => convActions.openFind() },
          { key: 'conv:copy', group: gActions, label: t('cmd.copyThread'), icon: <CopyIcon size={14} />, terms: ['copiar', 'markdown'], place: true as const, run: () => void copyThreadMarkdown(curConv.id, t('side.you').replace(/:$/, '')) },
          {
            key: 'conv:prs',
            group: gActions,
            label: t('cmd.linkedPrs'),
            icon: <PullRequestIcon size={14} />,
            terms: ['pull request', 'pr'],
            place: true as const,
            disabled: curConv.prs.length === 0,
            run: () => void (curConv.prs[0] && (openPullTab(curConv.id, curConv.prs[0].url) || (location.hash = '#/prs'))),
          },
          ...(others.length
            ? [sub('conv:beside', t('cmd.openBeside'), others.slice(0, 20).map((c) => chatHit(c, gActions, () => convActions.splitWith(c.id))), <ColumnsIcon size={14} />, ['dividir', 'split'])]
            : []),
          ...(convActions.split
            ? [{ key: 'conv:unsplit', group: gActions, label: t('cmd.closeSplit'), icon: <ColumnsIcon size={14} />, place: true as const, run: () => convActions.toggleSplit() }]
            : [{ key: 'conv:split', group: gActions, label: t('cmd.split'), icon: <ColumnsIcon size={14} />, place: true as const, run: () => convActions.toggleSplit() }]),
          { key: 'conv:panel:notes', group: gActions, label: t('cmd.openNotepad'), icon: <NoteIcon size={14} />, terms: ['notas', 'notepad'], place: true as const, run: () => convActions.openPanel('notes') },
          { key: 'conv:panel:graph', group: gActions, label: t('panel.graph'), icon: <BrainIcon size={14} />, terms: ['grafo', 'graph'], place: true as const, run: () => convActions.openPanel('graph') },
          { key: 'conv:panel:kanban', group: gActions, label: t('panel.kanban'), icon: <KanbanIcon size={14} />, terms: ['kanban', 'quadro', 'board'], place: true as const, run: () => convActions.openPanel('kanban') },
          { key: 'conv:skill', group: gActions, label: t('skill.menu'), icon: <PencilIcon size={14} />, place: true as const, run: () => convActions.openCreateSkill() },
          { key: 'conv:panel:task', group: gActions, label: t('cmd.openPanel', { tab: t('panel.task') }), icon: <ListChecksIcon size={14} />, place: true as const, run: () => convActions.openPanel('task') },
          { key: 'conv:panel:files', group: gActions, label: t('cmd.openPanel', { tab: t('panel.files') }), icon: <FileIcon size={14} />, place: true as const, run: () => convActions.openPanel('files') },
          { key: 'conv:panel:changes', group: gActions, label: t('cmd.openPanel', { tab: t('panel.changes') }), icon: <FileDiffIcon size={14} />, place: true as const, shortcut: [modKey, 'D'], run: () => convActions.openPanel('changes') },
          { key: 'conv:panel:browser', group: gActions, label: t('cmd.openPanel', { tab: t('panel.browser') }), icon: <GlobeIcon size={14} />, place: true as const, run: () => convActions.openPanel('browser') },
          { key: 'conv:panel:terminal', group: gActions, label: t('cmd.openPanel', { tab: t('panel.terminal') }), icon: <TerminalIcon size={14} />, place: true as const, run: () => convActions.openPanel('terminal') },
          { key: 'conv:quickopen', group: gActions, label: t('qo.title'), icon: <FileIcon size={14} />, terms: ['arquivo', 'file'], place: true as const, shortcut: [modKey, 'P'], run: () => convActions.openQuickOpen() },
          { key: 'conv:close', group: gActions, label: t('cmd.closeTab'), icon: <XIcon size={14} />, place: true as const, run: () => convActions.closeTab() },
        ]
      : []),
    ...(isOwner
      ? [{ key: 'open-folder', group: gActions, label: t('proj.openFolder'), icon: <FolderIcon size={14} />, terms: ['projeto', 'project', 'pasta', 'folder'], place: true as const, run: () => void openFolder() },
          { key: 'invite', group: gActions, label: t('cmd.invite'), icon: <DevicesIcon size={14} />, terms: ['convidar', 'pessoa', 'aparelho'], place: true as const, run: () => { location.hash = '#/configuracoes/compartilhar' } },
          { key: 'join-shared', group: gActions, label: t('join.app.title'), icon: <UsersIcon size={14} />, terms: ['convite', 'compartilhado', 'entrar', 'invite', 'shared'],
            place: true as const, run: () => openJoinDialog() }]
      : []),
    sub('theme', t('cmd.changeTheme'), themeItems, <PaletteIcon size={14} />, ['tema', 'theme', 'cores']),
    sub('appearance', t('cmd.appearance'), appearanceItems, <PaletteIcon size={14} />, ['claro', 'escuro', 'sistema', 'dark', 'light']),
    { key: 'app:theme', group: gActions, label: t('cmd.toggleTheme'), icon: <PaletteIcon size={14} />, place: true, run: () => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark') },
    ...PLACES.map((p): Hit => ({ key: `goto:${p.href}`, group: gActions, label: t(p.label), icon: p.icon, terms: p.terms, place: true, run: () => { location.hash = p.href } })),
    ...settingsTabs.map((tab): Hit => ({ key: `goto:${tab}`, group: gActions, label: settingsPath(t, tab), icon: TAB_ICON[tab] ?? <SettingsIcon size={14} />, place: true, terms: [OLD_WORDS[tab] ?? ''], run: () => { location.hash = `#/configuracoes/${tab}` } })),
    ...(curConv?.projectId ? [{ key: 'project-settings', group: gActions, label: t('cmd.projectSettings'), icon: <FolderIcon size={14} />, terms: ['projeto'], place: true as const, run: () => { location.hash = '#/configuracoes/projetos' } }] : []),
    ...(project ? [{ key: 'bots:new-in-project', group: gActions, label: t('cmd.newBotIn', { project: project.name }), icon: <BotIcon size={14} />, terms: ['bot', 'agente', 'projeto', 'criar'], place: true as const, run: () => { setScope(project.id); startBotsAction('new-bot', { projectId: project.id, suggestedName: `${project.name} Bot` }) } }] : []),
    { key: 'bots:new', group: gActions, label: t('cmd.newBot'), icon: <BotIcon size={14} />, place: true, run: () => startBotsAction('new-bot') },
    { key: 'bots:channel', group: gActions, label: t('ch.new'), icon: <BotIcon size={14} />, place: true, run: () => startBotsAction('new-channel') },
    ...(window.desktop?.awake
      ? AWAKE_MODES.map((m): Hit => ({ key: `app:awake:${m}`, group: gActions, label: t('cmd.awakeMode', { mode: t(`awake.mode.${m}`) }), icon: <MoonIcon size={14} />, place: true, run: () => window.desktop?.awake?.set(m) }))
      : []),
    {
      key: 'app:tidy-memory',
      group: gActions,
      label: t('cmd.tidyMemory'),
      icon: <BrainIcon size={14} />,
      place: true,
      run: () => {
        void tidyMemory().then((r) => {
          if (r.merged === undefined) toast({ code: r.error ?? 'error' })
          else toast({ key: r.merged > 0 ? 'memory.tidied' : 'memory.tidyNone', vars: { n: r.merged } })
        })
      },
    },
  ]

  const view = stack.at(-1)
  const actionsOnly = !view && q.startsWith('>')
  const text = actionsOnly ? q.slice(1) : q
  const msgQuery = !view && !actionsOnly && isOwner ? text.trim() : ''
  useEffect(() => {
    if (msgQuery.length < 3) return
    const left = new AbortController() // the engine stops a search nobody waits for
    const timer = setTimeout(() => void getJson<{ hits: MessageHit[] }>(`/api/search/messages?q=${enc(msgQuery)}`, left.signal)
      .then((r) => left.signal.aborted || setMsgHits({ q: msgQuery, hits: r.body?.hits ?? [] })), 250)
    return () => (clearTimeout(timer), left.abort())
  }, [msgQuery])
  const tokens = norm(text.trim(), lang).split(' ').filter(Boolean)
  const matches = (hit: { label: string; terms?: string[] }, group = '') => {
    if (!tokens.length) return true
    const hay = `${norm(hit.label, lang)} ${norm(group, lang)} ${(hit.terms ?? []).map((x) => norm(x, lang)).join(' ')}`
    return tokens.every((tok) => hay.includes(tok))
  }

  let hits: Hit[]
  if (view) hits = view.items.filter((h) => matches(h))
  else {
    const gRecent = t('cmd.group.recent')
    const gSuggest = t('cmd.group.suggestions')
    const gChats = t('cmd.group.chats')
    const gMessages = t('cmd.group.messages')
    const gProjects = t('cmd.group.projects')
    const gSettings = t('cmd.group.settings')
    const matched = commands.filter((c) => matches(c, c.group))
    if (!tokens.length) hits = actionsOnly ? matched : [...matched, ...all.slice(0, RECENT).map((c) => chatHit(c, gRecent, openChat(c)))]
    else if (actionsOnly) hits = matched
    else {
      const nested = commands
        .flatMap((c) => (c.submenu && c.key !== 'conv:beside' ? c.submenu.items.filter((h) => matches(h, c.label)).map((h): Hit => ({ ...h, key: `s:${h.key}`, group: gSuggest, label: `${c.label}: ${h.label}` })) : []))
        .slice(0, 5)
      const chatHits = all.filter((c) => matches({ label: c.title || t('chat.newTitle') })).slice(0, 12).map((c) => chatHit(c, gChats, openChat(c)))
      const projectHits = projects.filter((p) => matches({ label: p.name })).slice(0, 5).map((p): Hit => ({ key: `project:${p.id}`, group: gProjects, label: p.name, icon: <FolderIcon size={14} />, run: newIn(p.id) }))
      const settingHits = SHOWN_DEFS.filter((d) => isTabVisible(d.page, isOwner)).flatMap((d): Hit[] => {
        const label = t(`sp.${d.key}.t` as Key)
        const page = settingsPath(t, d.page)
        return matches({ label, terms: [t(`sp.${d.key}.d` as Key), page, OLD_WORDS[d.page] ?? ''] })
          ? [{
              key: `setting:${d.key}`,
              group: gSettings,
              label,
              icon: <SettingsIcon size={14} />,
              sub: `${t('pal.settings')} · ${page}`,
              run: () => {
                location.hash = `#/configuracoes/${d.page}`
                revealRow(d.key)
              },
            }]
          : []
      }).slice(0, 8)
      const messageHits: Hit[] = (msgHits.q === msgQuery ? msgHits.hits : []).map((h) => ({
        key: `msg:${h.chatId}`,
        group: gMessages,
        label: h.chatTitle || t('chat.newTitle'),
        icon: <ChatIcon size={14} />,
        sub: h.snippet,
        stack: true,
        run: () => {
          const target = s?.conversations.find((c) => c.id === h.chatId)
          if (target) setScope(target.projectId ?? null)
          if (h.chatId === current && convActions) convActions.openFind(h.find, h.n)
          else if (onOpenThen) onOpenThen(h.chatId, (a) => a.openFind(h.find, h.n))
          else location.hash = `#/c/${encodeURIComponent(h.chatId)}`
        },
      }))
      hits = [...matched, ...chatHits, ...projectHits, ...nested, ...settingHits, ...messageHits]
    }
  }
  const activeIdx = hits.length ? Math.min(i, hits.length - 1) : 0
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [activeIdx, q])

  const go = (c: Hit | undefined) => {
    if (!c || c.disabled) return
    if (c.submenu) {
      setStack((st) => [...st, c.submenu!])
      setQ('')
      setI(0)
      inputRef.current?.focus()
      return
    }
    c.run?.()
    onPick()
    onClose(false)
  }
  const back = () => {
    setStack((st) => st.slice(0, -1))
    setQ('')
    setI(0)
    inputRef.current?.focus()
  }

  const groupStarts: number[] = []
  if (!view) {
    for (let idx = 0; idx < hits.length; idx++) {
      if (idx === 0 || hits[idx]!.group !== hits[idx - 1]!.group) groupStarts.push(idx)
    }
  }
  const showQuickNums = !view && !tokens.length && !actionsOnly

  const onKey = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && showQuickNums && e.key >= '1' && e.key <= '5') {
      const idx = Number(e.key) - 1
      if (hits[idx] && !hits[idx]!.disabled) {
        e.preventDefault()
        go(hits[idx])
        return
      }
    }
    if (e.key === 'Tab' && groupStarts.length > 1) {
      e.preventDefault()
      const curGroup = groupStarts.reduce((acc, start, gi) => (start <= activeIdx ? gi : acc), 0)
      const nextGroup = (curGroup + (e.shiftKey ? -1 : 1) + groupStarts.length) % groupStarts.length
      setI(groupStarts[nextGroup] ?? 0)
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setI((n) => (n + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % Math.max(1, hits.length))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      go(hits[activeIdx])
    } else if (e.key === 'Backspace' && !q && stack.length) {
      e.preventDefault()
      back()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (stack.length) back()
      else onClose(true)
    }
  }

  // Focus trap inside the modal dialog.
  const onDialogKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (stack.length) back()
      else onClose(true)
      return
    }
    if (e.key !== 'Tab') return
    const focusables = dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])')
    if (!focusables?.length) return
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  const second = (h: Hit, n: number) => h.group !== hits[n - 1]?.group

  const modal = (
    <div
      className="pal-backdrop"
      data-testid="palette-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose(true)
      }}
    >
      <div
        ref={dialogRef}
        className="pal-dialog goto-box"
        data-testid="palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={view ? view.title : t('pal.dialogLabel')}
        onKeyDown={onDialogKeyDown}
      >
        <div className="pal-head">
          {view ? (
            <button
              type="button"
              className="icon-btn pal-back"
              aria-label={t('pal.back')}
              title={t('pal.back')}
              onClick={back}
            >
              <BackIcon size={15} />
            </button>
          ) : (
            <span className="pal-search-icon" aria-hidden="true">
              <SearchIcon size={16} />
            </span>
          )}
          {view && <span className="pal-crumb">{view.title}</span>}
          <input
            ref={inputRef}
            className="goto-input"
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={id}
            aria-label={view ? view.title : t('side.goToLabel')}
            aria-activedescendant={hits[activeIdx] ? `${id}-${activeIdx}` : undefined}
            placeholder={view ? t('pal.submenuPh') : t('pal.placeholder')}
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setI(0)
            }}
            onKeyDown={onKey}
          />
          {q ? (
            <button
              type="button"
              className="icon-btn pal-clear"
              aria-label={t('common.close')}
              onClick={() => {
                setQ('')
                setI(0)
                inputRef.current?.focus()
              }}
            >
              <XIcon size={14} />
            </button>
          ) : (
            <kbd className="pal-enter-kbd" aria-hidden="true">↵</kbd>
          )}
        </div>

        <ul ref={listRef} className="goto-list" id={id} role="listbox">
          {hits.map((c, n) => {
            const shortcut = c.shortcut ?? (showQuickNums && n < 5 && !c.disabled ? [modKey, String(n + 1)] : undefined)
            return (
              <Fragment key={c.key}>
                {!view && second(c, n) && <li className="goto-group" role="presentation">{c.group}</li>}
                <li
                  id={`${id}-${n}`}
                  role="option"
                  aria-selected={n === activeIdx}
                  aria-disabled={c.disabled || undefined}
                  data-place={c.place}
                  onMouseEnter={() => setI(n)}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    go(c)
                  }}
                >
                  <span className="goto-item-icon" aria-hidden="true">
                    {c.icon ?? <ChevronRightIcon size={13} />}
                  </span>
                  <span className={c.stack ? 'goto-item-main is-stack' : 'goto-item-main'}>
                    <span className="goto-item-label">{c.label}</span>
                    {c.sub && <span className="goto-sub">{c.sub}</span>}
                  </span>
                  {c.submenu && (
                    <span className="goto-sub-arrow" aria-hidden="true">
                      <ChevronRightIcon size={12} />
                    </span>
                  )}
                  {shortcut && (
                    <span className="goto-keys keys" aria-hidden="true">
                      {shortcut.map((sk, idx) => <kbd key={idx}>{sk}</kbd>)}
                    </span>
                  )}
                </li>
              </Fragment>
            )
          })}
          {!hits.length && <li className="goto-none">{t(msgQuery.length >= 3 && msgHits.q !== msgQuery ? 'tl.find.busy' : 'side.goToNone')}</li>}
        </ul>

        <footer className="pal-foot" aria-hidden="true">
          <span className="pal-hint"><kbd>↑</kbd><kbd>↓</kbd> {t('pal.hintMove')}</span>
          <span className="pal-hint"><kbd>↵</kbd> {t('pal.hintOpen')}</span>
          {groupStarts.length > 1 && <span className="pal-hint"><kbd>Tab</kbd> {t('pal.hintTab')}</span>}
          <span className="pal-hint"><kbd>Esc</kbd> {t('pal.hintClose')}</span>
          {!view && <span className="pal-hint pal-hint-right"><kbd>&gt;</kbd> {t('pal.hintCommands')}</span>}
        </footer>
      </div>
    </div>
  )

  return createPortal(modal, document.body)
}
