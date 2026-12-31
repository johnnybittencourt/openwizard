// Who may call the desktop bridge (desktop/access.cjs): the whole list is written here, so a new channel fails until someone
// says who may use it, and nothing in main.cjs or preload.cjs may go around it.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const desktop = path.join(import.meta.dirname, '..', '..', 'desktop')
const access = createRequire(import.meta.url)(path.join(desktop, 'access.cjs'))
const read = (f: string) => fs.readFileSync(path.join(desktop, f), 'utf8')
const channels = (src: string, re: RegExp) => new Set([...src.matchAll(re)].map((m) => m[1]!))

const SHARED = ['access', 'envs-list', 'envs-switch', 'theme']
const PAIRED = [...SHARED, 'browser-capture', 'browser-cdp', 'browser-favicon', 'browser-interrupt', 'browser-pip', 'browser-scheme']
const LOCAL = [...PAIRED, 'awake-get', 'awake-set', 'browser-clear', 'browser-record-arm', 'browser-record-save', 'browser-warm', 'check-update',
  'envs-add', 'envs-open-shared', 'envs-pair', 'envs-remove', 'envs-rename', 'envs-status', 'install-update', 'join-replay', 'pick-folder', 'show-file', 'to-front',
  'snapshot-capture', 'snapshot-config', 'snapshot-state', 'token', 'update-replay', 'whats-new', 'whats-new-dismiss']
const named = (list: string[]) => list.map((c) => `desktop:${c}`).sort()

test('desktop bridge: every channel says which page may call it, and none goes around the list', () => {
  assert.deepEqual(access.channelsFor('shared').sort(), named(SHARED))
  assert.deepEqual(access.channelsFor('paired').sort(), named(PAIRED))
  assert.deepEqual(access.channelsFor('local').sort(), named(LOCAL))
  assert.deepEqual(access.channelsFor(null), [])

  const main = read('main.cjs')
  assert.deepEqual([...channels(main, /\bipc\.(?:on|handle)\('([^']+)'/g)].sort(), named(LOCAL), 'main.cjs answers exactly the listed channels')
  assert.equal(main.match(/\bipcMain\b/g)!.length, 2, 'ipcMain is only imported and handed to guardIpc')
  for (const f of fs.readdirSync(desktop).filter((x) => x.endsWith('.cjs') && x !== 'main.cjs' && x !== 'access.cjs'))
    assert.doesNotMatch(read(f), /\bipcMain\b/, `${f} registers nothing by itself`)
  for (const c of channels(read('preload.cjs'), /(?:send|sendSync|invoke)\('([^']+)'/g)) assert.ok(c in access.ACCESS, `preload.cjs calls ${c}`)
})

test('desktop bridge: a refused caller never reaches the handler, and an unlisted channel cannot be registered', () => {
  const at = new Map<string, (e: { returnValue?: unknown }, ...a: unknown[]) => unknown>()
  const put = (c: string, fn: never) => void at.set(c, fn)
  let level: string | null = 'shared'
  const ipc = access.guardIpc({ on: put, handle: put }, () => level)
  let ran = 0
  ipc.handle('desktop:snapshot-capture', () => ++ran)
  assert.equal(at.get('desktop:snapshot-capture')!({}), null)
  level = 'paired'
  assert.equal(at.get('desktop:snapshot-capture')!({}), null)
  level = null
  assert.equal(at.get('desktop:snapshot-capture')!({}), null)
  assert.equal(ran, 0)
  level = 'local'
  assert.equal(at.get('desktop:snapshot-capture')!({}), 1)
  assert.throws(() => ipc.handle('desktop:brand-new', () => {}), /access\.cjs/)
  assert.throws(() => ipc.on('constructor', () => {}), /access\.cjs/)
})

test('desktop bridge: the level comes from the address and the environment the window is on', () => {
  const local = 'http://127.0.0.1:4000'
  const mine = { id: 'v1', origin: 'https://vps.example' }
  const theirs = { id: 'shared-1', origin: 'https://host.example', shared: { joinedId: '1' } }
  assert.equal(access.levelOf(`${local}/#/`, null, local), 'local')
  assert.equal(access.levelOf('https://vps.example/x', mine, local), 'paired')
  assert.equal(access.levelOf('https://host.example/', theirs, local), 'shared')
  // An old page still showing while the window moves on, another site, the shell's own pages: nobody.
  for (const [url, env] of [[`${local}/`, theirs], ['https://host.example/', null], ['https://host.example/', mine], ['data:text/html,x', null], ['', null], [undefined, null]])
    assert.equal(access.levelOf(url, env, local), null, String(url))
  assert.equal(access.levelOf(`${local}/`, null, null), null, 'no engine yet')
})

test('desktop bridge: a paired server browses in sessions of its own and gets no file of this computer', () => {
  assert.equal(access.guestPartition('persist:browser-work', null), 'persist:browser-work')
  assert.equal(access.guestPartition('persist:anything', null), 'persist:browser')
  const env = { id: 'v1' }
  assert.equal(access.guestPartition('persist:browser', env), 'persist:env-v1')
  assert.equal(access.guestPartition('persist:browser-work', env), 'persist:env-v1-work')
  assert.equal(access.guestPartition('browser-incognito', env), 'env-v1-incognito')
  assert.equal(access.guestPartition('persist:env-v2', env), 'persist:env-v1')
  assert.match(access.refusedAction('paired', { op: 'upload', path: 'C:/x' }), /^upload_unavailable/)
  assert.equal(access.refusedAction('paired', { op: 'click' }), null)
  assert.equal(access.refusedAction('local', { op: 'upload' }), null)
})

test('desktop bridge: a remote page never learns the address of another server, and still gets a text there', () => {
  const envs = [{ id: 'v1', name: 'A', origin: 'https://a.example' }, { id: 'v2', name: 'B', origin: 'https://b.example' }]
  assert.deepEqual(access.envsFor('local', envs, 'local'), envs)
  // An older server's own page calls origin.replace(...) on every entry: a missing one would blank the window.
  assert.deepEqual(access.envsFor('paired', envs, 'v1'), [envs[0], { ...envs[1], origin: '' }])
  assert.deepEqual(access.envsFor('shared', envs, 'v1'), [envs[0]])
})

test('panel browser: a page opens one tab per press or key of the person, and none by itself', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { attachBrowserGuest, mayOpenTab } = createRequire(import.meta.url)(path.join(desktop, 'browserCdp.cjs'))
  const view = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  attachBrowserGuest(view)
  assert.equal(mayOpenTab(view), false, 'no press at all')
  for (const [event, type, want] of [['input-event', 'mouseMove', false], ['input-event', 'mouseWheel', false], ['input-event', 'mouseDown', true],
    ['input-event', 'rawKeyDown', true], ['before-input-event', 'keyDown', true]] as const) {
    view.emit(event, {}, { type })
    assert.equal(mayOpenTab(view), want, type)
    assert.equal(mayOpenTab(view), false, `${type}: the same press opens only one`)
  }
  view.emit('input-event', {}, { type: 'mouseDown' })
  t.mock.timers.tick(5_001)
  assert.equal(mayOpenTab(view), false, 'an old press')
})

test('desktop sessions: each one starts closed, with copy and full screen only', () => {
  type Ask = (wc: null, perm: string, cb: (ok: boolean) => void) => void
  let ask!: Ask, check!: (wc: null, perm: string) => boolean, file!: () => Response
  access.closeSession({
    setPermissionRequestHandler: (f: Ask) => (ask = f),
    setPermissionCheckHandler: (f: typeof check) => (check = f),
    protocol: { handle: (scheme: string, f: typeof file) => (assert.equal(scheme, 'file'), (file = f)) },
  })
  for (const [perm, want] of [['clipboard-sanitized-write', true], ['fullscreen', true], ['media', false], ['geolocation', false],
    ['clipboard-read', false], ['notifications', false], ['openExternal', false], ['display-capture', false]] as const) {
    ask(null, perm, (got) => assert.equal(got, want, perm))
    assert.equal(check(null, perm), want, perm)
  }
  assert.equal(file().status, 403)
  // The app's own page: its panel recording asks for the screen, granted only once armed.
  for (const [perm, armed, want] of [['notifications', false, true], ['clipboard-sanitized-write', false, true], ['display-capture', false, false],
    ['display-capture', true, true], ['media', true, false], ['fullscreen', true, false]] as const) assert.equal(access.appMay(perm, armed), want, `${perm} ${armed}`)
  for (const [armed, local, want] of [[null, true, false], [{ at: 1000 }, true, true], [{ at: 1000 }, false, false], [{ at: -5000 }, true, false]] as const)
    assert.equal(access.recording(armed, local, 2000), want)
  assert.match(read('main.cjs'), /^app\.on\('session-created', closeSession\)/m)
})

test('the folder window opens where the last folder was picked, also after a restart; closing it or losing that place changes nothing', async (t) => {
  const { folderPicker } = createRequire(import.meta.url)(path.join(desktop, 'pick-folder.cjs'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-pick-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const projects = path.join(dir, 'projects')
  fs.mkdirSync(projects)
  const file = path.join(dir, 'last-folder')
  const pick = async (answer: string[]) => {
    let from: string | undefined
    const got = await folderPicker(async (o: { defaultPath?: string }) => (from = o.defaultPath, { filePaths: answer }), file)()
    return { got, from }
  }
  const picked = path.join(projects, 'site')
  assert.deepEqual(await pick([picked]), { got: picked, from: undefined })
  assert.deepEqual(await pick([]), { got: null, from: projects })
  assert.deepEqual(await pick([]), { got: null, from: projects })
  fs.rmdirSync(projects)
  assert.deepEqual(await pick([]), { got: null, from: undefined })
})
