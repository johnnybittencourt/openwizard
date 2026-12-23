// Pure release rules shared by the CI workflow's helper scripts and the desktop updater:
// which tags publish, which build files go to the download bucket, and which Mac zip an installed app takes.

/** Feeds every installed app reads from the generic download host: Windows and macOS. */
export const FEED_NAMES = ['latest.yml', 'latest-mac.yml'] as const

/** Only final versions reach people: v1.1.0 publishes, v1.1.0-alpha.4 / -beta.1 stay internal. */
export function isFinalReleaseTag(tag: string): boolean {
  return /^v\d+\.\d+\.\d+$/.test(tag.trim())
}

const parseSemver = (raw: string): { core: [number, number, number]; pre: string | null } | null => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw.trim())
  if (!m) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null }
}

/** Whether `candidate` is strictly newer than `current` under SemVer (e.g. 1.1.0 > 1.0.19, 1.1.0 > 1.1.0-alpha.98). */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseSemver(candidate)
  const b = parseSemver(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a.core[i]! !== b.core[i]!) return a.core[i]! > b.core[i]!
  }
  if (a.pre === b.pre) return false
  if (a.pre === null) return true // final release beats prerelease of same core
  if (b.pre === null) return false
  const pa = a.pre.split('.')
  const pb = b.pre.split('.')
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i]
    const y = pb[i]
    if (x === undefined) return false
    if (y === undefined) return true
    if (x === y) continue
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) return nx > ny
    if (nx !== null) return false
    if (ny !== null) return true
    return x > y
  }
  return false
}

const UPLOADED = /\.(exe|dmg|zip|blockmap)$/

export interface FeedSummary {
  readonly version: string
  /** Files the feed points at (relative to the feed's folder). */
  readonly files: readonly string[]
}

/** Reads the version and every referenced file (files[].url and the legacy path line) of a latest*.yml. */
export function readFeed(text: string): FeedSummary | undefined {
  const version = /^version:\s*['"]?([^'"\s]+)/m.exec(text)?.[1]
  if (!version) return undefined
  const files = new Set<string>()
  for (const m of text.matchAll(/^\s*(?:-\s*)?(?:url|path):\s*(.+?)\s*$/gm)) {
    const name = m[1]?.replace(/^['"]|['"]$/g, '')
    if (name) files.add(name)
  }
  return { version, files: [...files] }
}

export interface ReleasePlan {
  readonly version: string
  /** Uploaded in this order: installers and blockmaps first, feeds last, so no feed ever names a missing file. */
  readonly uploads: readonly string[]
}

/**
 * Picks what goes to the bucket from the names of the files the build produced. Throws (in Portuguese, it is shown to
 * whoever publishes) when a feed is missing, unreadable, names a file that is not there, or the feeds disagree on the
 * version.
 */
export function planRelease(names: readonly string[], feedText: (name: string) => string): ReleasePlan {
  const have = new Set(names)
  const dup = names.find((n, i) => names.indexOf(n) !== i)
  if (dup) throw new Error(`arquivo repetido entre plataformas: ${dup}`)
  let version: string | undefined
  for (const feed of FEED_NAMES) {
    if (!have.has(feed)) throw new Error(`falta ${feed}`)
    const summary = readFeed(feedText(feed))
    if (!summary) throw new Error(`${feed} sem linha version`)
    if (version !== undefined && summary.version !== version) throw new Error(`${feed} é da versão ${summary.version}, as outras são ${version}`)
    version = summary.version
    for (const f of summary.files) if (!have.has(f)) throw new Error(`${feed} aponta para ${f}, que não está entre os arquivos`)
  }
  if (version === undefined) throw new Error('nenhum feed')
  const binaries = names.filter((n) => UPLOADED.test(n)).sort()
  return { version, uploads: [...binaries, ...FEED_NAMES] }
}

/**
 * The zip a Mac app of this architecture installs from (the feed lists one per architecture: name-version-arm64.zip and
 * name-version-x64.zip).
 */
export function macZipFor<T extends { readonly url: URL }>(files: readonly T[], arch: string): T | undefined {
  const zips = files.filter((f) => f.url.pathname.toLowerCase().endsWith('.zip'))
  return zips.find((f) => f.url.pathname.toLowerCase().endsWith(`-${arch.toLowerCase()}.zip`)) ?? (zips.length === 1 ? zips[0] : undefined)
}

/** The .app folder an executable runs from, when it can be replaced in place (not a mounted disk image, not translocated). */
export function macBundleOf(executable: string): string | undefined {
  const bundle = /^(\/.+?\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable)?.[1]
  if (!bundle || bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return undefined
  return bundle
}
