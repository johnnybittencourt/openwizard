// Provider CLI updates: classifying how a CLI was installed, planning its safe in-app update command, and building the
// sidebar's provider update pill view. Pure: no Node APIs, shared by engine and UI.
import type { Key } from './i18n/index.js'
import type { InstallKind, ProviderId, ProviderStatus } from './views.js'

/** The npm package each CLI is installed from (the ones that ship that way). */
export const NPM_PACKAGE: Partial<Record<ProviderId, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  gemini: '@google/gemini-cli',
  opencode: 'opencode-ai',
}

/** Real, verified self-update commands for CLIs that update themselves when installed outside npm/package managers. */
export const SELF_UPDATE_ARGV: Partial<Record<ProviderId, readonly [string, ...string[]]>> = {
  claude: ['claude', 'update'],
  opencode: ['opencode', 'upgrade'],
}

/** Official install/update documentation pages for CLIs when no safe in-app update command applies. */
export const PROVIDER_UPDATE_URL: Partial<Record<ProviderId, string>> = {
  claude: 'https://docs.anthropic.com/en/docs/claude-code/setup',
  codex: 'https://github.com/openai/codex',
  gemini: 'https://github.com/google-gemini/gemini-cli',
  opencode: 'https://opencode.ai/docs',
}

export type UpdatePlan =
  | { kind: 'npm'; command: string; argv: readonly [string, ...string[]] }
  | { kind: 'self'; command: string; argv: readonly [string, ...string[]] }

const NPM_PATH = /(?:^|\/)(?:node_modules|\.npm-global|npm-global|\.npm|npm\/bin|appdata\/roaming\/npm|\.nvm\/versions\/node|nvm\/v\d[^/]*|\.volta\/bin|\.fnm|fnm_multishells|\.nodenv\/(?:shims|versions)|\.pnpm|pnpm\/global|\.asdf\/installs\/nodejs|\.local\/share\/mise\/installs\/node)\//
const MANAGER_PATH = /(?:^|\/)(?:opt\/homebrew|usr\/local\/cellar|usr\/local\/opt|home\/linuxbrew|linuxbrew|microsoft\/winget|scoop\/(?:shims|apps)|programdata\/chocolatey|chocolatey\/bin|appdata\/local\/microsoft\/windowsapps|nix\/store|\.nix-profile|snap\/bin|opt\/local\/bin)\//
const SELF_PATH = /(?:^|\/)(?:\.claude|\.local\/share\/claude|appdata\/local\/claude|appdata\/local\/programs\/claude|\.opencode\/bin|\.local\/bin|\.grok\/bin|appdata\/local\/kiro-cli|appdata\/local\/programs\/agy|appdata\/local\/agy\/bin|\.cursor)\//

/** Classifies how an installed CLI was installed from its resolved binary path (and platform).
 *  `opts.hasNodeModules` lets the engine pass a sibling `node_modules/<pkg>` check for custom npm prefixes / `.cmd` shims. */
export function detectInstall(
  binPath: string | null | undefined,
  platform: string = 'linux',
  opts?: { hasNodeModules?: boolean },
): InstallKind {
  if (!binPath || !binPath.trim()) return 'unknown'
  const norm = binPath.trim().replace(/\\/g, '/')
  const low = norm.toLowerCase()
  const win = platform === 'win32'

  if (opts?.hasNodeModules) return 'npm'
  if (NPM_PATH.test(low)) return 'npm'
  if (win && /\.cmd$/i.test(norm) && /\/program files(?: \(x86\))?\/nodejs\/[^/]+$/.test(low)) return 'npm'

  if (MANAGER_PATH.test(low)) return 'manager'
  if (!win && platform !== 'darwin' && /^\/(?:usr\/)?bin\/[^/]+$/.test(low)) return 'manager'

  if (SELF_PATH.test(low)) return 'self'

  return 'unknown'
}

/** The safe in-app update plan for a provider given how it was installed, or null when the app must not run an update. */
export function updatePlan(provider: ProviderId, install: InstallKind): UpdatePlan | null {
  if (install === 'npm') {
    const pkg = NPM_PACKAGE[provider]
    if (!pkg) return null
    const argv: readonly [string, ...string[]] = ['npm', 'install', '-g', `${pkg}@latest`]
    return { kind: 'npm', command: argv.join(' '), argv }
  }
  if (install === 'self') {
    const argv = SELF_UPDATE_ARGV[provider]
    if (!argv) return null
    return { kind: 'self', command: argv.join(' '), argv }
  }
  return null
}

// --- sidebar provider update pill view -------------------------------------------------------------------

export type PillTone = 'loading' | 'warning' | 'error' | 'success'
export type PillView = { key: string; tone: PillTone; title: Key; vars: Record<string, string | number>; detail: string | null
  dismissible: boolean; autoDismissMs: number | null
  /** The providers the pill's "update" button installs: the ones with a newer release and a safe command that are not running. */
  updatable: ProviderId[]
  /** When no provider has a safe in-app update command, a link to how to update (first behind provider's docs page). */
  helpUrl: string | null }

export const PILL_SUCCESS_MS = 3_000
type Status = NonNullable<ProviderStatus['update']>['status']
const v = (version: string | null | undefined): string => (version ? (version.startsWith('v') ? version : `v${version}`) : '')

export function providerPill(providers: readonly ProviderStatus[], name: (id: ProviderId) => string, o: { visibleAfter: number; dismissed: ReadonlySet<string> }): PillView | null {
  const on = (s: Status) => providers.filter((p) => p.update?.status === s)
  const recent = (s: Status) => on(s).filter((p) => (p.update?.finishedAt ?? 0) > o.visibleAfter)
  const updatable = providers.filter((p) => p.latest && p.updateCommand && p.update?.status !== 'running').map((p) => p.id)
  const sig = (list: readonly ProviderStatus[]) => list.map((p) => `${p.id}:${p.update?.finishedAt ?? ''}:${p.update?.message ?? ''}`).sort().join('|')
  const first = (list: readonly ProviderStatus[]) => name(list[0]!.id)
  const base = { detail: null, dismissible: false, autoDismissMs: null, updatable, helpUrl: null }
  const running = on('running')
  if (running.length) {
    return { ...base, key: `loading:${running.map((p) => p.id).sort().join()}`, tone: 'loading', title: running.length === 1 ? 'upd.prov.updating' : 'upd.prov.updatingN', vars: { name: first(running), n: running.length } }
  }
  const failed = recent('failed')
  const unchanged = recent('unchanged')
  const done = recent('succeeded')
  const terminal: { view: PillView; at: number }[] = []
  const latest = (list: readonly ProviderStatus[]) => Math.max(0, ...list.map((p) => p.update?.finishedAt ?? 0))
  if (failed.length) {
    terminal.push({ at: latest(failed), view: { ...base, key: `failed:${sig(failed)}`, tone: 'error', title: failed.length === 1 ? 'upd.prov.failed' : 'upd.prov.failedN',
      vars: { name: first(failed), n: failed.length, version: v(failed[0]!.latest) }, detail: failed.length === 1 ? (failed[0]!.update?.message ?? null) : null, dismissible: true } })
  }
  if (unchanged.length) {
    terminal.push({ at: latest(unchanged), view: { ...base, key: `unchanged:${sig(unchanged)}`, tone: 'warning', title: unchanged.length === 1 ? 'upd.prov.unchanged' : 'upd.prov.unchangedN',
      vars: { name: first(unchanged), n: unchanged.length }, dismissible: true } })
  }
  if (done.length) {
    terminal.push({ at: latest(done), view: { ...base, key: `done:${sig(done)}`, tone: 'success', title: done.length === 1 ? 'upd.prov.done' : 'upd.prov.doneN',
      vars: { name: first(done), n: done.length, version: v(done[0]!.version) }, autoDismissMs: PILL_SUCCESS_MS } })
  }
  const shown = terminal.sort((a, b) => b.at - a.at).find((t) => !o.dismissed.has(t.view.key))
  if (shown) return shown.view
  const behind = providers.filter((p) => p.latest)
  if (!behind.length) return null
  const helpUrl = updatable.length === 0 ? (behind.find((p) => p.updateUrl)?.updateUrl ?? PROVIDER_UPDATE_URL[behind[0]!.id] ?? null) : null
  // The key names every version, so closing it hides only these versions: a newer one shows again
  const key = `available:${behind.map((p) => `${p.id}@${p.latest}`).sort().join()}`
  if (o.dismissed.has(key)) return null
  return { ...base, key, tone: 'warning', title: behind.length === 1 ? 'upd.prov.available' : 'upd.prov.availableN',
    vars: { name: first(behind), n: behind.length, version: v(behind[0]!.latest) }, helpUrl, dismissible: true }
}
