import assert from 'node:assert/strict'
import test from 'node:test'
import { isFinalReleaseTag, isNewerVersion, macBundleOf, macZipFor, planRelease, readFeed } from './release.js'

test('isFinalReleaseTag publishes final versions only', () => {
  assert.equal(isFinalReleaseTag('v1.1.0'), true)
  assert.equal(isFinalReleaseTag('v1.1.1'), true)
  assert.equal(isFinalReleaseTag('v10.12.3'), true)
  assert.equal(isFinalReleaseTag('v1.1.0-alpha.98'), false)
  assert.equal(isFinalReleaseTag('v1.1.0-beta.1'), false)
  assert.equal(isFinalReleaseTag('1.1.0'), false)
  assert.equal(isFinalReleaseTag('v1.1'), false)
})

const WIN = `version: 1.1.0
files:
  - url: OpenWizard-1.1.0-x64.exe
    sha512: abc
    size: 10
path: OpenWizard-1.1.0-x64.exe
sha512: abc
releaseDate: '2026-12-11T00:00:00.000Z'
`
const MAC = `version: 1.1.0
files:
  - url: OpenWizard-1.1.0-arm64.zip
    sha512: a
    size: 1
  - url: OpenWizard-1.1.0-x64.zip
    sha512: b
    size: 1
  - url: OpenWizard-1.1.0-arm64.dmg
    sha512: c
    size: 1
path: OpenWizard-1.1.0-arm64.zip
`

test('readFeed reads the version and every referenced file once', () => {
  assert.deepEqual(readFeed(WIN), { version: '1.1.0', files: ['OpenWizard-1.1.0-x64.exe'] })
  assert.deepEqual(readFeed(MAC)?.files, ['OpenWizard-1.1.0-arm64.zip', 'OpenWizard-1.1.0-x64.zip', 'OpenWizard-1.1.0-arm64.dmg'])
  assert.equal(readFeed("version: '1.1.0'\nfiles: []\n")?.version, '1.1.0', 'quoted version')
  assert.equal(readFeed('files: []\n'), undefined)
})

const BUILT = [
  'OpenWizard-1.1.0-x64.exe',
  'OpenWizard-1.1.0-x64.exe.blockmap',
  'OpenWizard-1.1.0-arm64.zip',
  'OpenWizard-1.1.0-arm64.zip.blockmap',
  'OpenWizard-1.1.0-x64.zip',
  'OpenWizard-1.1.0-arm64.dmg',
  'OpenWizard-1.1.0-x64.dmg',
  'builder-debug.yml',
  'latest.yml',
  'latest-mac.yml',
]
const feeds: Record<string, string> = { 'latest.yml': WIN, 'latest-mac.yml': MAC }
const text = (name: string): string => feeds[name] ?? ''

test('planRelease uploads every installer, zip and blockmap, then the two feeds last', () => {
  const plan = planRelease(BUILT, text)
  assert.equal(plan.version, '1.1.0')
  assert.deepEqual(plan.uploads.slice(-2), ['latest.yml', 'latest-mac.yml'])
  assert.ok(!plan.uploads.includes('builder-debug.yml'))
  for (const f of BUILT.filter((n) => n !== 'builder-debug.yml')) assert.ok(plan.uploads.includes(f), f)
  assert.equal(plan.uploads.length, BUILT.length - 1)
})

test('planRelease refuses an incomplete or mixed release', () => {
  assert.throws(() => planRelease(BUILT.filter((n) => n !== 'latest-mac.yml'), text), /latest-mac\.yml/)
  assert.throws(() => planRelease(BUILT.filter((n) => n !== 'OpenWizard-1.1.0-x64.zip'), text), /x64\.zip/)
  assert.throws(() => planRelease([...BUILT, 'latest.yml'], text), /repetido/)
  const old = (name: string): string => (name === 'latest-mac.yml' ? MAC.replace(/1\.1\.0/g, '1.0.19') : text(name))
  assert.throws(() => planRelease([...BUILT, ...readFeed(old('latest-mac.yml'))!.files], old), /versão/)
})

test('macZipFor picks the zip of the running architecture', () => {
  const files = ['OpenWizard-1.1.0-arm64.zip', 'OpenWizard-1.1.0-x64.zip', 'OpenWizard-1.1.0-arm64.dmg'].map((n) => ({
    url: new URL(n, 'https://downloads.openwizard.site/'),
  }))
  assert.match(macZipFor(files, 'arm64')?.url.pathname ?? '', /arm64\.zip$/)
  assert.match(macZipFor(files, 'x64')?.url.pathname ?? '', /x64\.zip$/)
  assert.equal(macZipFor(files, 'ia32'), undefined)
  assert.equal(macZipFor([{ url: new URL('https://downloads.openwizard.site/OpenWizard-1.1.0.zip') }], 'x64')?.url.pathname, '/OpenWizard-1.1.0.zip')
})

test('macBundleOf only accepts an app that can be replaced in place', () => {
  assert.equal(macBundleOf('/Applications/OpenWizard.app/Contents/MacOS/OpenWizard'), '/Applications/OpenWizard.app')
  assert.equal(macBundleOf('/Volumes/OpenWizard/OpenWizard.app/Contents/MacOS/OpenWizard'), undefined)
  assert.equal(macBundleOf('/private/var/folders/x/AppTranslocation/1/d/OpenWizard.app/Contents/MacOS/OpenWizard'), undefined)
  assert.equal(macBundleOf('C:\\Program Files\\OpenWizard\\OpenWizard.exe'), undefined)
})

test('updater accepts 1.1.0 over production 1.0.19', () => {
  assert.equal(isNewerVersion('1.1.0', '1.0.19'), true)
  assert.equal(isNewerVersion('v1.1.0', '1.0.19'), true)
  assert.equal(isNewerVersion('1.1.1', '1.1.0'), true)
  assert.equal(isNewerVersion('1.1.0', '1.1.0-alpha.98'), true)
  assert.equal(isNewerVersion('1.0.19', '1.1.0'), false)
  assert.equal(isNewerVersion('1.1.0', '1.1.0'), false)
})
