// Which release channel this app is, and how the sidebar header says so (setting environmentIdentificationMode):
// the channel's artwork, a fixed artwork, a small pill, or nothing. Pure.
export type StageMode = 'artwork' | 'nightly-artwork' | 'dev-artwork' | 'pill' | 'none'
export type StageVariant = 'nightly' | 'dev'

const NIGHTLY_VERSION = /^[^-+]+-(?:nightly|preview)\.\d{8}\.\d+$/

/** The channel: Nightly for a nightly build, Dev on the dev server, Beta for any other pre-release, else Latest. */
export function stageLabel(version: string | null | undefined, dev: boolean): string {
  if (version && NIGHTLY_VERSION.test(version)) return 'Nightly'
  if (dev) return 'Dev'
  return version?.includes('-') ? 'Beta' : 'Latest'
}

/** The artwork for a mode. "artwork" follows the channel (Beta draws the Dev one); Latest has none. */
export function stageVariant(label: string, mode: StageMode = 'artwork'): StageVariant | null {
  if (mode === 'nightly-artwork') return 'nightly'
  if (mode === 'dev-artwork') return 'dev'
  if (mode !== 'artwork') return null
  const l = label.trim().toLowerCase()
  return l === 'nightly' ? 'nightly' : l === 'dev' || l === 'beta' ? 'dev' : null
}

/** The pill's word: only Dev and Nightly builds have one. */
export function stagePill(label: string): 'Dev' | 'Nightly' | null {
  const l = label.trim().toLowerCase()
  return l === 'dev' ? 'Dev' : l === 'nightly' ? 'Nightly' : null
}
