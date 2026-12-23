import assert from 'node:assert/strict'
import test from 'node:test'
import { BRAND } from './brand.js'
import {
  buildElectronBuilderConfig,
  NEXT_APP_ID,
  resolvePackagingIdentity,
  resolvePackagingVariant,
} from './packaging.js'

test('resolvePackagingVariant defaults to production and honors env switches and packaged metadata', () => {
  assert.equal(resolvePackagingVariant({}), 'production')
  assert.equal(resolvePackagingVariant({ OPENWIZARD_VARIANT: 'next' }), 'next')
  assert.equal(resolvePackagingVariant({ OPENWIZARD_VARIANT: 'openwizard-next' }), 'next')
  assert.equal(resolvePackagingVariant({ OPENWIZARD_VARIANT: ' NEXT ' }), 'next')
  assert.equal(resolvePackagingVariant({ OPENWIZARD_NEXT: '1' }), 'next')
  assert.equal(resolvePackagingVariant({ OPENWIZARD_NEXT: 'true' }), 'next')
  assert.equal(resolvePackagingVariant({ OPENWIZARD_NEXT: '0' }), 'production')
  assert.equal(resolvePackagingVariant({}, 'next'), 'next')
  assert.equal(resolvePackagingVariant({ OPENWIZARD_VARIANT: 'production' }, 'next'), 'production')
})

test('production packaging identity matches production installer while keeping separate engine dataDir', () => {
  const id = resolvePackagingIdentity(BRAND, 'production')
  assert.equal(id.variant, 'production')
  assert.equal(id.appId, 'site.openwizard.app')
  assert.equal(id.productName, 'OpenWizard')
  assert.equal(id.packageName, 'openwizard')
  assert.equal(id.shortcutName, 'OpenWizard')
  assert.deepEqual(id.releases, { owner: 'johnnybittencourt', repo: 'openwizard' })
  assert.equal(id.dataDir, 'openwizard-next')
  assert.equal(id.feedUrl, 'https://downloads.openwizard.site/')
  assert.equal(id.updaterCacheDirName, 'openwizard-updater')
  assert.equal(id.artifactName, 'OpenWizard-${version}-${arch}.${ext}')
})

test('next packaging identity stays side-by-side with distinct appId, productName, shortcut and feed', () => {
  const id = resolvePackagingIdentity(BRAND, 'next')
  assert.equal(id.variant, 'next')
  assert.equal(id.appId, NEXT_APP_ID)
  assert.notEqual(id.appId, BRAND.appId)
  assert.equal(id.productName, 'OpenWizard Next')
  assert.equal(id.packageName, 'openwizard-next')
  assert.equal(id.shortcutName, 'OpenWizard (nova versão)')
  assert.deepEqual(id.releases, { owner: 'johnnybittencourt', repo: 'openwizard-next' })
  assert.equal(id.dataDir, 'openwizard-next')
  assert.equal(id.feedUrl, 'https://downloads.openwizard.site/next/')
  assert.notEqual(id.updaterCacheDirName, 'openwizard-updater')
})

test('buildElectronBuilderConfig produces production update config by default and next config with switch', () => {
  const prod = buildElectronBuilderConfig(BRAND, {})
  assert.equal(prod.appId, 'site.openwizard.app')
  assert.equal(prod.productName, 'OpenWizard')
  assert.equal(prod.extraMetadata.name, 'openwizard')
  assert.equal(prod.extraMetadata.openwizardVariant, 'production')
  assert.deepEqual(prod.publish, [
    { provider: 'generic', url: 'https://downloads.openwizard.site/', updaterCacheDirName: 'openwizard-updater' },
  ])
  assert.equal(prod.nsis.differentialPackage, true)
  assert.equal(prod.nsis.artifactName, 'OpenWizard-${version}-${arch}.${ext}')
  assert.equal(prod.nsis.oneClick, true)
  assert.equal(prod.nsis.perMachine, false)
  assert.equal(prod.nsis.shortcutName, 'OpenWizard')
  assert.equal(prod.nsis.deleteAppDataOnUninstall, false)
  assert.equal('linux' in prod, false, 'Windows and macOS only')
  assert.equal('executableName' in prod, false)
  assert.equal(prod.mac.identity, '-')
  assert.equal(prod.mac.hardenedRuntime, false)
  assert.equal(prod.mac.artifactName, 'OpenWizard-${version}-${arch}.${ext}')

  const next = buildElectronBuilderConfig(BRAND, { OPENWIZARD_VARIANT: 'next' })
  assert.equal(next.appId, NEXT_APP_ID)
  assert.equal(next.productName, 'OpenWizard Next')
  assert.equal(next.extraMetadata.name, 'openwizard-next')
  assert.equal(next.extraMetadata.openwizardVariant, 'next')
  assert.deepEqual(next.publish, [
    { provider: 'generic', url: 'https://downloads.openwizard.site/next/', updaterCacheDirName: 'openwizard-next-updater' },
  ])
  assert.equal(next.nsis.shortcutName, 'OpenWizard (nova versão)')
  assert.equal(next.nsis.deleteAppDataOnUninstall, false)
  assert.equal(next.mac.artifactName, 'OpenWizard-Next-${version}-${arch}.${ext}')

})
