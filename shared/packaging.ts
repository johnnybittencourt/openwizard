// Pure desktop packaging identity & electron-builder config resolver.
// Default ('production') installs as an in-place update of OpenWizard 1.x while keeping the new engine's own dataDir.
// Build-time switch (OPENWIZARD_VARIANT=next or OPENWIZARD_NEXT=1) produces the side-by-side "openwizard-next" variant.

export type PackagingVariantId = 'production' | 'next'

export interface BrandManifest {
  readonly id: string
  readonly name: string
  readonly appId: string
  readonly dataDir: string
  readonly homepage: string
  readonly releases: {
    readonly owner: string
    readonly repo: string
  }
}

export interface PackagingIdentity {
  readonly variant: PackagingVariantId
  readonly appId: string
  readonly productName: string
  readonly packageName: string
  readonly shortcutName: string
  readonly artifactName: string
  readonly releases: {
    readonly owner: string
    readonly repo: string
  }
  readonly dataDir: string
  /** Generic update feed (latest.yml + installers) baked into app-update.yml and read by the runtime updater. */
  readonly feedUrl: string
  readonly updaterCacheDirName: string
}

// Same download host the production app (1.x) already reads, so 1.x installs update straight into this build.
export const PRODUCTION_FEED_URL = 'https://downloads.openwizard.site/'
export const NEXT_FEED_URL = 'https://downloads.openwizard.site/next/'

export const NEXT_VARIANT_ENV = 'OPENWIZARD_VARIANT'
export const NEXT_FLAG_ENV = 'OPENWIZARD_NEXT'
export const NEXT_APP_ID = 'local.openwizard.desktop'

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])

/** Resolves whether to use the production continuation variant or the side-by-side "openwizard-next" test variant. */
export function resolvePackagingVariant(
  env: Readonly<Record<string, string | undefined>>,
  packagedVariant?: string,
): PackagingVariantId {
  const raw = env[NEXT_VARIANT_ENV]?.trim().toLowerCase()
  if (raw === 'next' || raw === 'openwizard-next') return 'next'
  if (raw === 'production' || raw === 'prod') return 'production'
  const flag = env[NEXT_FLAG_ENV]?.trim().toLowerCase()
  if (flag && TRUTHY.has(flag)) return 'next'
  if (packagedVariant?.trim().toLowerCase() === 'next') return 'next'
  return 'production'
}

/** Derives installer & runtime identity for the chosen variant while always keeping the new engine's own dataDir. */
export function resolvePackagingIdentity(brand: BrandManifest, variant: PackagingVariantId): PackagingIdentity {
  if (variant === 'next') {
    const nextSlug = `${brand.id}-next`
    return {
      variant: 'next',
      appId: NEXT_APP_ID,
      productName: `${brand.name} Next`,
      packageName: nextSlug,
      shortcutName: `${brand.name} (nova versão)`,
      artifactName: `${nextSlug}-Setup-\${version}.\${ext}`,
      releases: { owner: brand.releases.owner, repo: nextSlug },
      dataDir: brand.dataDir,
      feedUrl: NEXT_FEED_URL,
      updaterCacheDirName: `${nextSlug}-updater`,
    }
  }
  return {
    variant: 'production',
    appId: brand.appId,
    productName: brand.name,
    packageName: brand.id,
    shortcutName: brand.name,
    artifactName: 'OpenWizard-${version}-${arch}.${ext}',
    releases: { owner: brand.releases.owner, repo: brand.releases.repo },
    dataDir: brand.dataDir,
    feedUrl: PRODUCTION_FEED_URL,
    updaterCacheDirName: `${brand.id}-updater`,
  }
}

const UPDATER_MODULES = [
  'electron-updater',
  'electron-updater/node_modules/semver',
  'builder-util-runtime',
  'fs-extra',
  'graceful-fs',
  'jsonfile',
  'universalify',
  'js-yaml',
  'argparse',
  'lazy-val',
  'lodash.escaperegexp',
  'lodash.isequal',
  'tiny-typed-emitter',
  'debug',
  'ms',
  'sax',
] as const

const PACKAGED_RESOURCES = UPDATER_MODULES

export interface ElectronBuilderConfig {
  readonly appId: string
  readonly productName: string
  readonly extraMetadata: {
    readonly name: string
    readonly openwizardVariant: PackagingVariantId
  }
  readonly directories: {
    readonly output: string
    readonly buildResources: string
  }
  readonly files: readonly string[]
  readonly asarUnpack: readonly string[]
  readonly extraResources: readonly {
    readonly from: string
    readonly to: string
    readonly filter: readonly string[]
  }[]
  readonly publish: readonly {
    readonly provider: 'generic'
    readonly url: string
    readonly updaterCacheDirName: string
  }[]
  readonly protocols: readonly { readonly name: string; readonly schemes: readonly string[] }[]
  readonly win: {
    readonly target: readonly string[]
  }
  readonly nsis: {
    readonly oneClick: boolean
    readonly perMachine: boolean
    readonly shortcutName: string
    readonly artifactName: string
    readonly deleteAppDataOnUninstall: boolean
    readonly differentialPackage: boolean
  }
  readonly mac: {
    readonly target: readonly { readonly target: string; readonly arch: readonly string[] }[]
    readonly category: string
    readonly identity: string
    readonly hardenedRuntime: boolean
    readonly artifactName: string
  }
}

/** Builds the electron-builder configuration for either the production continuation (default) or side-by-side next variant. */
export function buildElectronBuilderConfig(
  brand: BrandManifest,
  env: Readonly<Record<string, string | undefined>> = {},
): ElectronBuilderConfig {
  const variant = resolvePackagingVariant(env)
  const id = resolvePackagingIdentity(brand, variant)
  return {
    appId: id.appId,
    productName: id.productName,
    extraMetadata: {
      name: id.packageName,
      openwizardVariant: id.variant,
    },
    directories: { output: 'release', buildResources: 'build' },
    files: [
      'package.json',
      'desktop/**',
      '!desktop/launch.cjs',
      'shared/brand.json',
      'dist/**',
      '!dist/tests/**',
      '!dist/**/*.test.js',
      '!dist/**/*.map',
      '!dist/engine/providers/fake-*.js',
    ],
    // The engine runs as a separate process (ELECTRON_RUN_AS_NODE) and hands dist/engine/mcp.js to provider CLIs,
    // which are plain processes that cannot read inside an asar. desktop/main.cjs spawns from app.asar.unpacked.
    asarUnpack: ['dist/**'],
    // The updater and its dependencies go beside
    // app.asar (resources/node_modules, on Node's lookup path from the app), so a build never depends on the package
    // manager's module listing, which on Windows runs through powershell.exe (some machines block it). The UI is bundled;
    // nothing else is needed at runtime.
    extraResources: PACKAGED_RESOURCES.map((m) => ({
      from: `node_modules/${m}`,
      to: `node_modules/${m}`,
      filter: ['**/*', '!**/*.md', '!**/*.map'],
    })),
    // Update feed baked into app-update.yml; electron-updater reads it at runtime.
    // Uploaded by scripts/publish-release.mjs; the next variant has its own folder so the two never cross.
    publish: [{ provider: 'generic', url: id.feedUrl, updaterCacheDirName: id.updaterCacheDirName }],
    // Invite links (openwizard://join?…) open the app: declared for the macOS bundle; Windows registers it at
    // start (desktop/main.cjs).
    protocols: [{ name: id.productName, schemes: [brand.id] }],
    win: { target: ['nsis'] },
    // On Windows NSIS, appId drives the uninstall GUID (so upgrades reuse the existing OpenWizard 1.x InstallLocation),
    // extraMetadata.name drives the fresh one-click install folder (%LOCALAPPDATA%\Programs\<name>), and productName
    // drives the executable (OpenWizard.exe) and macOS app bundle (OpenWizard.app) without deleting any user data.
    nsis: {
      oneClick: true,
      perMachine: false,
      shortcutName: id.shortcutName,
      artifactName: id.artifactName,
      deleteAppDataOnUninstall: false,
      differentialPackage: true,
    },
    // No developer account: identity '-' signs ad hoc on the build machine, so Apple Silicon runs it and the zip the
    // updater installs (desktop/mac-updater.cjs) is a whole, sealed bundle. One name per architecture: the updater
    // picks its zip by the -arm64 / -x64 suffix (shared/release.ts).
    mac: {
      target: [
        { target: 'dmg', arch: ['arm64', 'x64'] },
        { target: 'zip', arch: ['arm64', 'x64'] },
      ],
      category: 'public.app-category.developer-tools',
      identity: '-',
      // Only notarization needs it. With an ad hoc signature its library check can stop the app from opening its own frameworks.
      hardenedRuntime: false,
      artifactName: `${id.productName.replace(/\s+/g, '-')}-\${version}-\${arch}.\${ext}`,
    },
  }
}
