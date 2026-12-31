// Signed updates: what desktop/main.cjs and the release scripts do with desktop/update-signature.cjs. Throwaway keys only.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { format } from '../shared/i18n/index.js'

const root = path.join(import.meta.dirname, '..', '..')
const { checkRelease, guardUpdater, sha512Of } = createRequire(import.meta.url)(path.join(root, 'desktop', 'update-signature.cjs'))
const { createKey, signRelease, verifyRelease } = await import(pathToFileURL(path.join(root, 'scripts', 'update-signing.mjs')).href)
const { load } = createRequire(import.meta.url)('js-yaml')

const reasonOf = (fn: () => unknown): string => {
  try {
    fn()
  } catch (e) {
    return (e as { reason: string }).reason
  }
  return 'accepted'
}

/** A folder with one release (one feed per platform, as the build leaves it) and a key made for this test. */
async function release(t: { after(fn: () => void): void }, version = '1.2.0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-sign-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const keysFile = path.join(dir, 'keys.json')
  fs.writeFileSync(keysFile, '[]')
  const key = createKey(path.join(dir, 'owner', 'owner.pem'), keysFile)
  const out = path.join(dir, 'release')
  const build = async (v: string): Promise<void> => {
    for (const [feed, file] of [['latest.yml', `App-${v}-x64.exe`], ['latest-mac.yml', `App-${v}-arm64.zip`]] as const) {
      const folder = path.join(out, feed)
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, file), `${file} bytes`)
      const sha = await sha512Of(path.join(folder, file))
      fs.writeFileSync(path.join(folder, feed), `version: ${v}\nfiles:\n  - url: ${file}\n    sha512: ${sha}\n    size: 9\npath: ${file}\nsha512: ${sha}\nreleaseDate: '2026-12-22T00:00:00.000Z'\n`)
    }
  }
  await build(version)
  const feedFile = (name: string): string => path.join(out, name, name)
  const feed = (name = 'latest.yml') => load(fs.readFileSync(feedFile(name), 'utf8'))
  return { dir, out, key, keysFile, keys: [key.publicKey] as string[], feed, feedFile, build }
}

test('signed update: each platform accepts its good release and refuses every altered one', async (t) => {
  const r = await release(t)
  assert.equal((await signRelease(r.out, r.key.file, r.keys)).length, 2)
  const other = createKey(path.join(r.dir, 'other', 'other.pem'), path.join(r.dir, 'keys.json'))
  for (const [name, platform] of [['latest.yml', 'win32'], ['latest-mac.yml', 'darwin']] as const) {
    const good = r.feed(name)
    const against = (feed: unknown, current = '1.1.0', keys = r.keys, on: string = platform) => reasonOf(() => checkRelease(feed, current, keys, on))
    // A true feed served to another system: the library then takes its first file, and on Linux moves it over the running app.
    for (const on of ['win32', 'darwin', 'linux']) assert.equal(against(good, '1.1.0', r.keys, on), on === platform ? 'accepted' : 'bad_signature', `${name} on ${on}`)
    // What the feed says besides the files is shown to people (notes) or changes how the installer runs.
    assert.equal(against({ ...good, releaseNotes: 'Baixe a nova versão em outro site' }), 'bad_signature', 'notes')
    assert.equal(against({ ...good, files: [{ ...good.files[0], isAdminRightsRequired: true }] }), 'bad_signature', 'asks for administrator')
    const file = good.files[0]
    assert.equal(against(good), 'accepted', name)
    assert.equal(against(good, '1.1.0', [other.publicKey, ...r.keys]), 'accepted', 'any key the app carries will do')
    assert.equal(against({ ...good, version: '1.3.0' }), 'bad_signature', 'version')
    assert.equal(against({ ...good, files: [{ ...file, sha512: 'AAAA' }] }), 'bad_signature', 'sha512')
    assert.equal(against({ ...good, files: [{ ...file, url: 'Other.exe' }] }), 'bad_signature', 'file name')
    assert.equal(against({ ...good, files: [file, { url: 'More.exe', sha512: 'AAAA' }] }), 'bad_signature', 'a file more')
    assert.equal(against({ ...good, packages: { x64: { path: 'more.7z', sha512: 'AAAA' } } }), 'bad_signature', 'a second download')
    assert.equal(against(good, '1.1.0', [other.publicKey]), 'bad_signature', 'wrong key')
    assert.equal(against({ ...good, signature: 'not a signature' }), 'bad_signature')
    assert.equal(against({ ...good, signature: undefined }), 'unsigned')
    assert.equal(against(good, '1.1.0', []), 'no_key')
    // An old release, still with its true signature.
    assert.equal(against(good, '1.2.0'), 'old_version')
    assert.equal(against(good, '1.2.1'), 'old_version')
  }
})

test('the Mac feed lists the Apple Silicon zip first: apps up to 1.0.21 take the first zip, and all of them are Apple Silicon', async (t) => {
  const r = await release(t)
  const at = r.feedFile('latest-mac.yml')
  const intel = 'App-1.2.0-x64.zip'
  fs.writeFileSync(path.join(path.dirname(at), intel), 'intel bytes')
  const sha = await sha512Of(path.join(path.dirname(at), intel))
  const arm = r.feed('latest-mac.yml').files[0]
  // As electron-builder writes it: Intel first, at the top level too.
  fs.writeFileSync(at, `version: 1.2.0\nfiles:\n  - url: ${intel}\n    sha512: ${sha}\n    size: 11\n  - url: ${arm.url}\n    sha512: ${arm.sha512}\n    size: 9\npath: ${intel}\nsha512: ${sha}\nreleaseDate: '2026-12-22T00:00:00.000Z'\n`)
  await signRelease(r.out, r.key.file, r.keys)
  const feed = r.feed('latest-mac.yml')
  assert.deepEqual(feed.files.map((f: { url: string }) => f.url), [arm.url, intel])
  assert.deepEqual([feed.path, feed.sha512, feed.releaseDate], [arm.url, arm.sha512, '2026-12-22T00:00:00.000Z'])
  assert.equal(reasonOf(() => checkRelease(feed, '1.1.0', r.keys, 'darwin')), 'accepted')
})

test('the Mac feed carries the oldest system the app runs on, signed with the rest: an older Mac is not offered a version it cannot open', async (t) => {
  const r = await release(t)
  await signRelease(r.out, r.key.file, r.keys)
  await signRelease(r.out, r.key.file, r.keys)
  const feed = r.feed('latest-mac.yml')
  assert.equal(feed.minimumSystemVersion, '22.0.0') // macOS 13
  assert.equal(r.feed('latest.yml').minimumSystemVersion, undefined)
  const { AppUpdater } = createRequire(import.meta.url)('electron-updater/out/AppUpdater.js')
  const offered = (system: string): boolean => {
    t.mock.method(os, 'release', () => system)
    return AppUpdater.prototype.checkIfUpdateSupported.call({ _logger: { info() {}, warn() {} } }, feed)
  }
  assert.deepEqual(['21.6.0', '22.0.0', '25.1.0'].map(offered), [false, true, true])
})

test('signed update: an old release dressed up as a new one is refused', async (t) => {
  const r = await release(t, '1.1.0')
  await signRelease(r.out, r.key.file, r.keys)
  const old = r.feed()
  assert.equal(reasonOf(() => checkRelease({ ...old, version: '9.0.0' }, '1.1.5', r.keys, 'win32')), 'bad_signature')
  assert.equal(reasonOf(() => checkRelease(old, '1.1.5', r.keys, 'win32')), 'old_version')
})

test('signed update: the shell checks the feed before the download and the file before the install', async (t) => {
  const r = await release(t)
  await signRelease(r.out, r.key.file, r.keys)
  const info = r.feed()
  const file = path.join(r.out, 'latest.yml', info.files[0].url)
  const refusals: string[] = []
  const updater = { autoDownload: true, installerPath: file as string | null }
  const guard = guardUpdater(updater, { keys: r.keys, current: '1.1.0', platform: 'win32', refused: (reason: string, v: string) => refusals.push(`${reason} ${v}`) })
  assert.equal(updater.autoDownload, false, 'nothing downloads before the check')

  assert.equal(await guard.downloaded({ version: '1.2.0', downloadedFile: file }), false, 'a file nobody vouched for')
  assert.equal(guard.available({ ...info, signature: undefined }), false)
  assert.equal(guard.available(info), true)
  assert.equal(await guard.downloaded({ version: '1.2.0', downloadedFile: file }), true)
  assert.equal(await guard.install('1.2.0'), true)
  fs.appendFileSync(file, 'x') // swapped on disk after the download
  assert.equal(await guard.install('1.2.0'), false)
  updater.installerPath = null
  assert.equal(await guard.install('1.2.0'), false)
  assert.deepEqual(refusals, ['bad_file 1.2.0', 'unsigned 1.2.0', 'bad_file 1.2.0', 'bad_file 1.2.0'])

  const noKey = guardUpdater({}, { keys: [], current: '1.1.0', refused: (reason: string) => refusals.push(reason) })
  assert.equal(noKey.available(info), false)
  assert.equal(refusals.at(-1), 'no_key')
})

test('signed update: one ready to install is not replaced by a newer one on its way, until it is installed or found bad', async (t) => {
  const r = await release(t)
  await signRelease(r.out, r.key.file, r.keys)
  const info = r.feed()
  const file = path.join(r.out, 'latest.yml', info.files[0].url)
  const newer = await release(t, '1.3.0')
  await signRelease(newer.out, newer.key.file, newer.keys)
  const updater = { installerPath: file }
  const guard = guardUpdater(updater, { keys: [...r.keys, ...newer.keys], current: '1.1.0', platform: 'win32', refused: () => {} })
  assert.equal(guard.available(info), true)
  assert.equal(guard.available(newer.feed()), true, 'still downloading: the newer one may take over')
  assert.equal(await guard.downloaded({ version: '1.2.0', downloadedFile: file }), true)
  assert.equal(guard.available(newer.feed()), false, 'its download would delete the file "Restart" installs')
  assert.equal(await guard.install('1.2.0'), true)
  fs.appendFileSync(file, 'x')
  assert.equal(await guard.install('1.2.0'), false)
  assert.equal(guard.available(newer.feed()), true, 'nothing good is waiting any more')
})

test('signed update: the shell has no other way to download or install, and every refusal has a text in both languages', () => {
  const main = fs.readFileSync(path.join(root, 'desktop', 'main.cjs'), 'utf8')
  assert.equal(main.match(/downloadUpdate\(/g)?.length, 1)
  assert.match(main, /if \(!updateGuard\.available\(i\)\) return\n[^\n]*\n\s*updater\.downloadUpdate\(/)
  assert.match(main, /if \(!\(await updateGuard\.install\(lastUpdate\.version\)\)\) return\n\s*installing = true/)
  assert.equal(main.match(/installing = true/g)?.length, 1)
  // Stopping the engine takes seconds: the file is looked at again on the way out, right before the installer runs.
  assert.equal(main.match(/quitAndInstall\(/g)?.length, 1)
  assert.match(main, /if \(await updateGuard\.install\([^)]*\)\) updater\.quitAndInstall\(/)
  for (const reason of ['no_key', 'unsigned', 'bad_signature', 'old_version', 'bad_file'] as const) {
    const [pt, en] = (['pt-BR', 'en'] as const).map((lang) => format(lang, `upd.refused.${reason}`, { version: '1.2.0' }))
    assert.match(pt!, /1\.2\.0 não foi instalada/)
    assert.match(en!, /1\.2\.0 was not installed/)
  }
})

test('signing on the owner\'s machine: the key stays out of the project, is never replaced, and only true files are signed', async (t) => {
  const r = await release(t)
  assert.throws(() => createKey(path.join(root, 'owner.pem'), r.keysFile), /dentro do projeto/)
  assert.throws(() => createKey(path.join(root, 'nova', 'pasta', 'owner.pem'), r.keysFile), /dentro do projeto/)
  const fromTemp = path.relative(os.tmpdir(), path.join(root, 'k.pem'))
  // On another Windows drive there is no relative way in.
  if (!path.isAbsolute(fromTemp)) assert.throws(() => createKey(path.join(r.dir, 'x', '..', '..', fromTemp), r.keysFile), /dentro do projeto/)
  assert.equal(fs.existsSync(path.join(root, 'nova')), false)
  assert.throws(() => createKey(r.key.file, r.keysFile), /já existe/)
  if (process.platform === 'win32') {
    const unplugged = [...'QRSXYZ'].find((d) => !fs.existsSync(`${d}:/`))
    if (unplugged) assert.throws(() => createKey(`${unplugged}:/openwizard/k.pem`, r.keysFile), /não está ligado/, 'the USB stick is not plugged in')
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(r.keysFile, 'utf8')), r.keys, 'a refusal adds no public key')

  await assert.rejects(verifyRelease(r.out, r.keys), /sem assinatura/)
  await assert.rejects(signRelease(r.out, r.key.file, []), /não está em desktop\/update-keys\.json/)
  await signRelease(r.out, r.key.file, r.keys)
  await signRelease(r.out, r.key.file, r.keys) // signing again leaves one signature
  assert.equal(fs.readFileSync(r.feedFile('latest.yml'), 'utf8').match(/^signature:/gm)?.length, 1)
  await verifyRelease(r.out, r.keys)
  await assert.rejects(verifyRelease(r.out, []), /vazio/)

  fs.appendFileSync(path.join(r.out, 'latest.yml', r.feed().files[0].url), 'x')
  await assert.rejects(verifyRelease(r.out, r.keys), /não é o arquivo/)
  await assert.rejects(signRelease(r.out, r.key.file, r.keys), /não é o arquivo/)
})
