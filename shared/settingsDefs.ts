// Every setting of the Settings pages, one row each. Device settings ("client") live in this browser; environment settings
// ("env") live in the engine. Every row here is one something in the app follows: a setting nothing reads is not listed.
// `page` is the Settings tab it shows on, `section` its card (order in SECTIONS). Texts: shared/i18n/e4/settings.ts under sp.<key>.t, .d and .o.<option>.
import { DEFAULT_M365_CLIENT_ID } from './m365.js'
import { DEFAULT_RELAY_URL } from './relay.js'
import { DEFAULT_SNAPSHOT_SHORTCUT } from './snapshots.js'

export type SettingValue = boolean | number | string
export type SettingDef = { key: string; scope: 'client' | 'env'; page: string; section: string; kind: 'bool' | 'choice' | 'int' | 'text' | 'area'
  def: SettingValue; opts?: readonly string[]; min?: number; max?: number; step?: number; unit?: string; wired?: true; desktop?: true
  bare?: true /* the title says it all: the description is only its tooltip and search text */
  show?: readonly [string, SettingValue] /* shown only while that other setting has this value */ }

export const DEFS: readonly SettingDef[] = [
  { key: 'displayName', scope: 'client', page: 'geral', section: 'you', kind: 'text', def: '', wired: true },
  { key: 'timestampFormat', scope: 'client', page: 'geral', section: 'you', kind: 'choice', def: 'locale', opts: ['locale', '12-hour', '24-hour'], wired: true, bare: true },
  { key: 'notificationMode', scope: 'client', page: 'geral', section: 'notif', kind: 'choice', def: 'notifications', opts: ['off', 'notifications', 'sound', 'notifications-and-sound'], wired: true },
  { key: 'inAppNotificationsEnabled', scope: 'client', page: 'geral', section: 'notif', kind: 'bool', def: false, wired: true },
  { key: 'confirmThreadDelete', scope: 'client', page: 'geral', section: 'confirm', kind: 'bool', def: true, wired: true },
  { key: 'confirmThreadArchive', scope: 'client', page: 'geral', section: 'confirm', kind: 'bool', def: false, wired: true, bare: true },
  { key: 'confirmThreadUnpin', scope: 'client', page: 'geral', section: 'confirm', kind: 'bool', def: false, wired: true, bare: true },
  { key: 'sidebarProjectSortOrder', scope: 'client', page: 'geral', section: 'sidebar', kind: 'choice', def: 'updated_at', opts: ['updated_at', 'created_at', 'manual'], wired: true, bare: true },
  { key: 'snapShotEnabled', scope: 'client', page: 'snapshots', section: 'snapshots', kind: 'bool', def: false, wired: true, desktop: true },
  { key: 'snapShotIncludeAccessibility', scope: 'client', page: 'snapshots', section: 'snapshots', kind: 'bool', def: false, wired: true, desktop: true, show: ['snapShotEnabled', true] },
  { key: 'snapShotShortcut', scope: 'client', page: 'snapshots', section: 'snapshots', kind: 'text', def: DEFAULT_SNAPSHOT_SHORTCUT, wired: true, desktop: true, show: ['snapShotEnabled', true] },
  { key: 'snapShotSound', scope: 'client', page: 'snapshots', section: 'snapshots', kind: 'choice', def: 'soft-pop', opts: ['off', 'soft-pop', 'camera-shutter'], wired: true, desktop: true, show: ['snapShotEnabled', true] },
  { key: 'snapShotFlash', scope: 'client', page: 'snapshots', section: 'snapshots', kind: 'bool', def: true, wired: true, desktop: true, show: ['snapShotEnabled', true] },
  { key: 'fontSizeInterface', scope: 'client', page: 'aparencia', section: 'typo', kind: 'int', def: 13, min: 12, max: 20, step: 1, unit: 'px', wired: true },
  { key: 'fontSizePrompt', scope: 'client', page: 'aparencia', section: 'typo', kind: 'int', def: 14, min: 12, max: 20, step: 1, unit: 'px', wired: true },
  { key: 'fontSizeCode', scope: 'client', page: 'aparencia', section: 'typo', kind: 'int', def: 13, min: 10, max: 18, step: 1, unit: 'px', wired: true },
  { key: 'fontSizeTerminal', scope: 'client', page: 'aparencia', section: 'typo', kind: 'int', def: 12, min: 8, max: 20, step: 1, unit: 'px', wired: true, bare: true },
  { key: 'fontFamilySans', scope: 'client', page: 'aparencia', section: 'typo', kind: 'text', def: '', wired: true },
  { key: 'separateFonts', scope: 'client', page: 'aparencia', section: 'typo', kind: 'bool', def: false, wired: true },
  { key: 'fontFamilyCode', scope: 'client', page: 'aparencia', section: 'typo', kind: 'text', def: '', wired: true },
  { key: 'fontFamilyComposer', scope: 'client', page: 'aparencia', section: 'typo', kind: 'text', def: '', wired: true, show: ['separateFonts', true] },
  { key: 'fontFamilyTerminal', scope: 'client', page: 'aparencia', section: 'typo', kind: 'text', def: '', wired: true, show: ['separateFonts', true] },
  { key: 'fontSmoothing', scope: 'client', page: 'aparencia', section: 'typo', kind: 'bool', def: true, wired: true, desktop: true },
  { key: 'wordWrap', scope: 'client', page: 'aparencia', section: 'typo', kind: 'bool', def: true, wired: true },
  { key: 'chatWidth', scope: 'client', page: 'aparencia', section: 'layout', kind: 'choice', def: 'comfortable', opts: ['comfortable', 'wide', 'full'], wired: true },
  { key: 'screenReaderAnnouncements', scope: 'client', page: 'aparencia', section: 'access', kind: 'choice', def: 'status', opts: ['status', 'messages', 'everything'], wired: true },
  { key: 'screenReaderWindowTitle', scope: 'client', page: 'aparencia', section: 'access', kind: 'bool', def: false, wired: true },
  { key: 'appearanceContrast', scope: 'client', page: 'aparencia', section: 'iface', kind: 'int', def: 100, min: 50, max: 200, step: 5, unit: '%', wired: true },
  { key: 'glassOpacity', scope: 'client', page: 'aparencia', section: 'iface', kind: 'int', def: 80, min: 40, max: 100, step: 5, unit: '%', wired: true },
  { key: 'panelAnimationDurationMs', scope: 'client', page: 'aparencia', section: 'iface', kind: 'int', def: 0, min: 0, max: 400, step: 10, unit: 'ms', wired: true },
  { key: 'environmentIdentificationMode', scope: 'client', page: 'aparencia', section: 'iface', kind: 'choice', def: 'none', opts: ['artwork', 'nightly-artwork', 'dev-artwork', 'pill', 'none'], wired: true },
  { key: 'loadBalancingEnabled', scope: 'env', page: 'provedores', section: 'providers', kind: 'bool', def: false, wired: true },
  { key: 'providerHealthRefreshInterval', scope: 'env', page: 'provedores', section: 'providers', kind: 'int', def: 300, min: 30, max: 3600, step: 30, unit: 's', wired: true },
  { key: 'enableProviderUpdateChecks', scope: 'env', page: 'provedores', section: 'providers', kind: 'bool', def: true, wired: true },
  // Per-provider custom CLI binary as JSON {"claude": "C:/tools/claude.exe"}; edited on each provider's card, not as a plain row.
  { key: 'providerBinaryPaths', scope: 'env', page: 'provedores', section: 'binaries', kind: 'text', def: '', wired: true },
  { key: 'defaultModelSelection', scope: 'env', page: 'threads', section: 'defaults', kind: 'text', def: '', wired: true },
  { key: 'fallbackModelSelection', scope: 'env', page: 'threads', section: 'defaults', kind: 'text', def: '', wired: true },
  { key: 'autoFallback', scope: 'env', page: 'threads', section: 'limits', kind: 'bool', def: false, wired: true },
  { key: 'autoResumeLimitedThreads', scope: 'env', page: 'threads', section: 'limits', kind: 'bool', def: false, wired: true },
  { key: 'snoozeLimitedThreads', scope: 'env', page: 'threads', section: 'limits', kind: 'bool', def: false, wired: true },
  { key: 'textGenerationModel', scope: 'env', page: 'threads', section: 'textgen', kind: 'text', def: '', wired: true },
  { key: 'threadTitleInstructions', scope: 'env', page: 'threads', section: 'textgen', kind: 'area', def: '', wired: true },
  { key: 'defaultRuntimeMode', scope: 'env', page: 'conversas', section: 'start', kind: 'choice', def: 'ask', opts: ['ask', 'edits', 'full'], wired: true },
  { key: 'sendShortcut', scope: 'client', page: 'conversas', section: 'write', kind: 'choice', def: 'enter', opts: ['enter', 'mod-enter-multiline', 'mod-enter'], wired: true },
  { key: 'responseStreamingMode', scope: 'env', page: 'conversas', section: 'answers', kind: 'choice', def: 'live', opts: ['live', 'paragraph', 'turn'], wired: true, bare: true },
  { key: 'toolCallVisibility', scope: 'client', page: 'conversas', section: 'answers', kind: 'choice', def: 'showAll', opts: ['showAll', 'hideSuccessful', 'hideAll', 'zen'], wired: true },
  { key: 'sidebarAutoSettleEnabled', scope: 'env', page: 'conversas', section: 'settle', kind: 'bool', def: true, wired: true, bare: true },
  { key: 'sidebarAutoSettleAfterDays', scope: 'env', page: 'conversas', section: 'settle', kind: 'int', def: 7, min: 1, max: 90, step: 1, unit: 'd', wired: true, show: ['sidebarAutoSettleEnabled', true], bare: true },
  { key: 'showSkillsInSlashMenu', scope: 'client', page: 'conversas', section: 'composer', kind: 'bool', def: true, wired: true },
  { key: 'promptSuggestionsEnabled', scope: 'env', page: 'conversas', section: 'composer', kind: 'bool', def: false, wired: true },
  { key: 'effortDisplay', scope: 'client', page: 'conversas', section: 'composer', kind: 'choice', def: 'label', opts: ['label', 'bars'], wired: true },
  { key: 'persistComposerContextStrip', scope: 'client', page: 'conversas', section: 'composer', kind: 'bool', def: false, wired: true },
  { key: 'mathRenderingEnabled', scope: 'client', page: 'conversas', section: 'details', kind: 'bool', def: false, wired: true, bare: true },
  { key: 'threadDetailsUsageEnabled', scope: 'client', page: 'conversas', section: 'details', kind: 'bool', def: false, wired: true },
  { key: 'snoozePresets', scope: 'env', page: 'conversas', section: 'snooze', kind: 'text', def: '60m, 180m, today 18:00, tomorrow 09:00, monday 09:00', wired: true },
  { key: 'sidebarAutoSettleOnMerge', scope: 'env', page: 'conversas', section: 'snooze', kind: 'bool', def: true, wired: true, bare: true },
  { key: 'sidebarAutoSettleKeepPullRequests', scope: 'env', page: 'conversas', section: 'snooze', kind: 'bool', def: false, wired: true, bare: true },
  { key: 'autoNotes', scope: 'env', page: 'memoria', section: 'notes', kind: 'bool', def: true, wired: true },
  { key: 'diffLayout', scope: 'client', page: 'codigo', section: 'diffs', kind: 'choice', def: 'stacked', opts: ['stacked', 'split'], wired: true, bare: true },
  { key: 'diffColorScheme', scope: 'client', page: 'codigo', section: 'diffs', kind: 'choice', def: 'red-green', opts: ['red-green', 'blue-orange'], wired: true },
  { key: 'sourceControlWritingStyleMode', scope: 'env', page: 'codigo', section: 'scmwrite', kind: 'choice', def: 'repo_conventions', opts: ['repo_conventions', 'conventional_commits', 'custom'], wired: true },
  { key: 'sourceControlWritingInstructions', scope: 'env', page: 'codigo', section: 'scmwrite', kind: 'area', def: '', wired: true, show: ['sourceControlWritingStyleMode', 'custom'] },
  { key: 'pullRequestLinksOpenInApp', scope: 'client', page: 'codigo', section: 'scmwrite', kind: 'bool', def: true, wired: true, bare: true },
  { key: 'pullRequestMergeMethod', scope: 'env', page: 'codigo', section: 'scm', kind: 'choice', def: '', opts: ['', 'merge', 'squash', 'rebase'], wired: true },
  { key: 'followChangeRequestTemplates', scope: 'env', page: 'codigo', section: 'scm', kind: 'bool', def: true, wired: true },
  { key: 'sourceControlWriterModel', scope: 'env', page: 'codigo', section: 'scm', kind: 'text', def: '', wired: true },
  { key: 'reviewGuidesEnabled', scope: 'env', page: 'codigo', section: 'review', kind: 'bool', def: false, wired: true },
  { key: 'reviewGuideModel', scope: 'env', page: 'codigo', section: 'review', kind: 'text', def: '', wired: true },
  { key: 'reviewGuideInstructions', scope: 'env', page: 'codigo', section: 'review', kind: 'area', def: '', wired: true },
  { key: 'diffIgnoreWhitespace', scope: 'client', page: 'codigo', section: 'files', kind: 'bool', def: true, wired: true },
  { key: 'diffFilesCollapsed', scope: 'client', page: 'codigo', section: 'files', kind: 'choice', def: 'collapsed', opts: ['collapsed', 'expanded'], wired: true },
  { key: 'automaticGitFetchInterval', scope: 'env', page: 'codigo', section: 'files', kind: 'int', def: 30, min: 10, max: 3600, step: 10, unit: 's', wired: true },
  { key: 'defaultThreadEnvMode', scope: 'env', page: 'worktrees', section: 'wtnew', kind: 'choice', def: 'local', opts: ['local', 'worktree'], wired: true },
  { key: 'worktreeOnMerge', scope: 'env', page: 'worktrees', section: 'wtclean', kind: 'bool', def: false, wired: true, bare: true },
  { key: 'worktreeOnDelete', scope: 'env', page: 'worktrees', section: 'wtclean', kind: 'bool', def: false, wired: true, bare: true },
  { key: 'worktreeAfterDays', scope: 'env', page: 'worktrees', section: 'wtclean', kind: 'int', def: 0, min: 0, max: 3650, step: 1, unit: 'd', wired: true },
  { key: 'newWorktreesStartFromOrigin', scope: 'env', page: 'worktrees', section: 'wtcreate', kind: 'bool', def: true, wired: true },
  { key: 'worktreeSubmodules', scope: 'env', page: 'worktrees', section: 'wtcreate', kind: 'choice', def: 'recursive', opts: ['recursive', 'top-level', 'none'], wired: true },
  { key: 'branchNamingMode', scope: 'env', page: 'worktrees', section: 'wtbranch', kind: 'choice', def: 'static', opts: ['static', 'semantic', 'custom'], wired: true },
  { key: 'branchNameInstructions', scope: 'env', page: 'worktrees', section: 'wtbranch', kind: 'area', def: '', wired: true, show: ['branchNamingMode', 'custom'] },
  { key: 'worktreeKeepWhen', scope: 'env', page: 'worktrees', section: 'wtkeep', kind: 'choice', def: 'uncommitted-changes', opts: ['any-local-files', 'uncommitted-changes', 'tracked-changes'], wired: true },
  { key: 'worktreeSettledAfterDays', scope: 'env', page: 'worktrees', section: 'wtkeep', kind: 'int', def: 0, min: 0, max: 3650, step: 1, unit: 'd', wired: true },
  { key: 'worktreeUnchanged', scope: 'env', page: 'worktrees', section: 'wtkeep', kind: 'bool', def: false, wired: true },
  // Microsoft 365's base tier (docs/operations/m365-app.md): empty hides it and the connector uses Work IQ alone.
  { key: 'm365ClientId', scope: 'env', page: 'conectores', section: 'm365', kind: 'text', def: DEFAULT_M365_CLIENT_ID, wired: true },
  { key: 'enableAgentBrowserAccess', scope: 'env', page: 'navegador', section: 'agentacc', kind: 'bool', def: true, wired: true },
  { key: 'browserAllowedSites', scope: 'env', page: 'navegador', section: 'agentacc', kind: 'text', def: '[]', wired: true },
  { key: 'browserLinkTarget', scope: 'client', page: 'navegador', section: 'browsing', kind: 'choice', def: 'app', opts: ['system', 'app'], wired: true, desktop: true },
  { key: 'browserSearchEngine', scope: 'client', page: 'navegador', section: 'browsing', kind: 'choice', def: 'duckduckgo', opts: ['duckduckgo', 'google', 'bing', 'brave', 'kagi', 'ecosia', 'custom'], wired: true },
  { key: 'browserCustomSearchUrl', scope: 'client', page: 'navegador', section: 'browsing', kind: 'text', def: '', wired: true, show: ['browserSearchEngine', 'custom'] },
  { key: 'browserDefaultProfileId', scope: 'client', page: 'navegador', section: 'browsing', kind: 'text', def: 'default', wired: true },
  { key: 'browserDefaultViewport', scope: 'client', page: 'navegador', section: 'newpages', kind: 'choice', def: 'fill', opts: ['fill', 'iphone-se', 'iphone-14-pro-max', 'pixel-7', 'ipad-mini', 'ipad-pro', 'surface-pro-7', 'nest-hub'], wired: true, desktop: true },
  { key: 'browserDefaultZoomFactor', scope: 'client', page: 'navegador', section: 'newpages', kind: 'choice', def: '1', opts: ['0.5', '0.75', '0.9', '1', '1.1', '1.25', '1.5', '2'], wired: true, desktop: true },
  { key: 'browserDefaultAppearance', scope: 'client', page: 'navegador', section: 'newpages', kind: 'choice', def: 'system', opts: ['system', 'light', 'dark'], wired: true, desktop: true },
  { key: 'shareLan', scope: 'env', page: 'compartilhar', section: 'lan', kind: 'bool', def: false, wired: true },
  // Sharing over the internet (relay/README.md): empty turns the relay off; an address that is not ws(s) counts as off too.
  { key: 'relayUrl', scope: 'env', page: 'compartilhar', section: 'relay', kind: 'text', def: DEFAULT_RELAY_URL, wired: true },
  { key: 'backgroundActivityProfile', scope: 'env', page: 'diagnostico', section: 'background', kind: 'choice', def: 'balanced', opts: ['balanced', 'performance', 'battery-saver'], wired: true, bare: true },
]

/** The sections of each Settings tab, in order. `more` ones are inside its closed Avançado. */
export const SECTIONS: Readonly<Record<string, { main: readonly string[]; more?: readonly string[] }>> = {
  geral: { main: ['you', 'notif', 'confirm', 'sidebar'] },
  snapshots: { main: ['snapshots'] },
  aparencia: { main: ['typo', 'layout', 'access'], more: ['iface'] },
  provedores: { main: [], more: ['providers'] },
  threads: { main: ['defaults', 'limits'], more: ['textgen'] },
  conversas: { main: ['start', 'write', 'answers', 'settle'], more: ['composer', 'details', 'snooze'] },
  memoria: { main: ['notes'] },
  codigo: { main: ['diffs', 'scmwrite'], more: ['scm', 'review', 'files'] },
  worktrees: { main: ['wtnew', 'wtclean'], more: ['wtcreate', 'wtbranch', 'wtkeep'] },
  conectores: { main: [], more: ['m365'] },
  navegador: { main: ['agentacc', 'browsing'], more: ['newpages'] },
  compartilhar: { main: ['lan'], more: ['relay'] },
  diagnostico: { main: ['background'] },
}

/** The 8 pages of the Settings menu, as their tabs (the addresses #/configuracoes/<tab>). A page is named by its first tab:
 *  sp.menu.<tab> is its name and sp.hint.<tab> its hint; sp.page.<tab> names the tab. */
export const SETTINGS_PAGES: readonly (readonly string[])[] = [
  ['geral', 'atalhos', 'snapshots'],
  ['aparencia'],
  ['provedores', 'threads'],
  ['conversas', 'memoria', 'arquivadas'],
  ['projetos', 'codigo', 'worktrees'],
  ['conectores', 'navegador'],
  ['compartilhar', 'servidores'],
  ['manutencao', 'importar', 'diagnostico', 'sobre'],
]
/** Old addresses whose tab now lives under another name (links, bookmarks). One hop: each points at its final tab.
 *  #/configuracoes/rotinas is the routines page (App.tsx). */
export const MOVED_TABS: Readonly<Record<string, string>> = { diffs: 'codigo', experimental: 'diagnostico', labs: 'diagnostico', gestao: 'conversas',
  avancado: 'worktrees', aparelhos: 'compartilhar', backup: 'manutencao' }
/** Names a tab had before, in both languages: the search of Settings and the palette still find it by them. */
export const OLD_WORDS: Readonly<Record<string, string>> = {
  atalhos: 'teclas keybindings',
  snapshots: 'SnapShots',
  provedores: 'Provedores Providers',
  threads: 'Threads Gestão de chats Chat management',
  conversas: 'Threads Gestão de chats Chat management conversas',
  codigo: 'Diffs Pull requests Controle de versão Source control',
  worktrees: 'Worktrees Threads',
  servidores: 'Ambientes Environments Servidores Servers',
  compartilhar: 'Equipe e compartilhamento Team & sharing Aparelhos Devices',
  manutencao: 'Manutenção Maintenance',
  diagnostico: 'Labs Experimental Beta Manutenção Maintenance Diagnóstico Diagnostics',
}
