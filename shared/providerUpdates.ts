// Provider CLI updates: classifying how a CLI was installed and planning its safe in-app update command.
// Pure: no Node APIs, shared by engine and UI.
import type { InstallKind, ProviderId } from './views.js'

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
