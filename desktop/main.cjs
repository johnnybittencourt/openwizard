// Desktop shell: opens the window at once, starts the engine as a child and loads its page when it is listening.
// A closed stdout/stderr (parent gone) must not pop an EPIPE error dialog.
for (const s of [process.stdout, process.stderr]) s?.on?.('error', () => {})
const { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeTheme, powerMonitor, powerSaveBlocker, screen, session, shell, systemPreferences, webContents } = require('electron')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const brand = require('../shared/brand.json')
const pkg = require('../package.json')
const dataDir = require('../dist/engine/paths.js').default
const { forLog } = require('../dist/engine/redact.js')
const { format, resolveLang } = require('../dist/shared/i18n/index.js')
const { resolvePackagingIdentity, resolvePackagingVariant } = require('../dist/shared/packaging.js')
const { channelsFor, closeSession, envsFor, guardIpc, guestPartition, levelOf, may, PARTITION_OK, refusedAction } = require('./access.cjs')
const { attachBrowserGuest, interruptBrowserGuest, mayOpenTab, runBrowserCdp } = require('./browserCdp.cjs')
const { askBeforeClose, restartDelay, startOnSavedPort, stopEngine } = require('./engine.cjs')
const { shellEnv } = require('./shell-env.cjs')
const { lookAt } = require('./look.cjs')
const { createAwake, isAwakeMode, wantsAwake } = require('../dist/shared/awake.js')
const { chordToAccelerator, DEFAULT_SNAPSHOT_SHORTCUT, formatSnapShotFilename } = require('../dist/shared/snapshots.js')
const { windowsAwakeHolder } = require('./awakeWin.cjs')

const identity = resolvePackagingIdentity(brand, resolvePackagingVariant(process.env, pkg.openwizardVariant))

app.setName(identity.productName)
app.setPath('userData', path.join(dataDir(), 'electron'))
if (process.platform === 'win32') app.setAppUserModelId(identity.appId)
if (!app.requestSingleInstanceLock()) {
  app.quit()
  return
}
const userData = app.getPath('userData')
fs.mkdirSync(userData, { recursive: true })

// The last theme the page chose, so the window opens in it before the page loads.
const THEMES = ['system', 'light', 'dark']
const themeFile = path.join(userData, 'theme')
try {
  const saved = fs.readFileSync(themeFile, 'utf8')
  if (THEMES.includes(saved)) nativeTheme.themeSource = saved
} catch {
  // first run
}
const background = () => (nativeTheme.shouldUseDarkColors ? '#0d0d0d' : '#e8e8eb')
const TITLEBAR_HEIGHT = 40
const TITLEBAR_COLOR = '#01000000' // #00000000 does not work correctly on Linux
const TITLEBAR_LIGHT_SYMBOL = '#1f2937'
const TITLEBAR_DARK_SYMBOL = '#f8fafc'

function titleBarOptions() {
  if (process.platform === 'darwin') {
    return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 13 } }
  }
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: TITLEBAR_COLOR,
      height: TITLEBAR_HEIGHT,
      symbolColor: nativeTheme.shouldUseDarkColors ? TITLEBAR_DARK_SYMBOL : TITLEBAR_LIGHT_SYMBOL,
    },
  }
}

function syncAppearance() {
  if (!win || win.isDestroyed()) return
  win.setBackgroundColor(background())
  const { titleBarOverlay } = titleBarOptions()
  if (titleBarOverlay && typeof win.setTitleBarOverlay === 'function') {
    win.setTitleBarOverlay(titleBarOverlay)
  }
}
// ponytail: the page keeps its language choice in its own storage; the shell follows the system, like the page's default.
const lang = () => resolveLang(app.getPreferredSystemLanguages())

// Remote OpenWizard servers (environments): stored in <userData>/environments.json; "local" is always the local engine.
const MAX_ENV_NAME = 80
const envsFile = path.join(userData, 'environments.json')
let envs = []
try {
  const saved = JSON.parse(fs.readFileSync(envsFile, 'utf8'))
  if (Array.isArray(saved)) {
    for (const x of saved) {
      if (!x || typeof x !== 'object') continue
      if (typeof x.id !== 'string' || !x.id || x.id === 'local') continue
      if (typeof x.name !== 'string' || !x.name.trim()) continue
      if (typeof x.origin !== 'string' || typeof x.addedAt !== 'number') continue
      try {
        const u = new URL(x.origin)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
        const shared = x.shared && typeof x.shared === 'object' && typeof x.shared.joinedId === 'string'
          ? { joinedId: x.shared.joinedId, owner: typeof x.shared.owner === 'string' ? x.shared.owner.slice(0, MAX_ENV_NAME) : '' } : null
        envs.push({ id: x.id, name: x.name.trim().slice(0, MAX_ENV_NAME), origin: u.origin, addedAt: x.addedAt, ...(shared && { shared }) })
      } catch {
        // skip invalid origin
      }
    }
  }
} catch {
  // first run
}
function saveEnvs() {
  const body = JSON.stringify(envs, null, 2)
  const tmp = `${envsFile}.tmp`
  try {
    fs.writeFileSync(tmp, body, 'utf8')
    fs.renameSync(tmp, envsFile)
  } catch {
    try {
      fs.writeFileSync(envsFile, body, 'utf8')
    } catch {}
  }
}
function parsePairingLink(rawLink) {
  if (typeof rawLink !== 'string') return { ok: false, error: 'invalid_link' }
  const trimmed = rawLink.trim()
  if (!trimmed) return { ok: false, error: 'invalid_link' }
  let u
  try {
    u = new URL(trimmed)
  } catch {
    return { ok: false, error: 'invalid_link' }
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) {
    return { ok: false, error: 'invalid_link' }
  }
  if (u.pathname !== '/pair' && u.pathname !== '/pair/') {
    return { ok: false, error: 'invalid_pair_path' }
  }
  return { ok: true, url: u }
}

let win = null
let engine = null
let origin = null
let token = null // the running local engine's API token; only the local app's own page gets it (ADR-039)
let currentEnvId = 'local'
let currentEnvUrl = null
let starting = false
let quitting = false
let shuttingDown = false // the computer, not the app
let exits = [] // when the engine died by itself, until a person clicks Retry
const sameOrigin = (url, want) => {
  if (!want || typeof url !== 'string') return false
  try {
    return new URL(url).origin === want
  } catch {
    return false
  }
}
const activeOrigin = () => (currentEnvId === 'local' ? origin : envs.find((x) => x.id === currentEnvId)?.origin ?? origin)
const fromApp = (url) => sameOrigin(url, activeOrigin())
// Every bridge channel goes through here: desktop/access.cjs says which page may call which. Only the window's own top page
// counts, and only at the address of the environment the window is on.
const currentEnv = () => (currentEnvId === 'local' ? null : envs.find((x) => x.id === currentEnvId) ?? { id: currentEnvId, origin: null })
const pageLevel = (url) => levelOf(url, currentEnv(), origin)
const callerLevel = (e) => (win && !win.isDestroyed() && e.sender === win.webContents && e.senderFrame?.parent === null ? pageLevel(e.senderFrame.url) : null)
const ipc = guardIpc(ipcMain, callerLevel)
ipc.on('desktop:access', (e) => { e.returnValue = channelsFor(callerLevel(e)) })
const onLocalPage = () => !!win && !win.isDestroyed() && pageLevel(win.webContents.getURL()) === 'local'
/** News only this computer's own page hears. */
const tellLocal = (channel, payload) => onLocalPage() && win.webContents.send(channel, payload)
const external = (url) => /^(https?:\/\/|mailto:)/i.test(url) && void shell.openExternal(url)

// Keep-awake ("Não dormir"): 'work' (only while the engine has active work), 'always', or 'off'.
// Windows holds ES_SYSTEM_REQUIRED through a helper (awakeWin.cjs); macOS and Linux use the power save blocker.
const awakeFile = path.join(userData, 'awake.json')
let awakeMode = 'work'
try {
  const saved = JSON.parse(fs.readFileSync(awakeFile, 'utf8'))
  if (isAwakeMode(saved?.mode)) awakeMode = saved.mode
} catch {
  // first run
}
let busy = false
let lastAwake = null
const blockerHolder = (report) => {
  const id = powerSaveBlocker.start('prevent-app-suspension')
  report(powerSaveBlocker.isStarted(id))
  return () => {
    if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id)
  }
}
const awake = createAwake(process.platform === 'win32' ? windowsAwakeHolder : blockerHolder, () => applyAwake())
const awakeState = () => ({ mode: awakeMode, active: awake.active })
function applyAwake() {
  awake.want(app.isReady() && wantsAwake(awakeMode, busy, quitting))
  const next = awakeState()
  if (lastAwake && lastAwake.mode === next.mode && lastAwake.active === next.active) return
  lastAwake = next
  tellLocal('desktop:awake', next)
}

// The key the engine seals its own secrets with (connector tokens, pasted API keys, links into others' shares; see
// engine/secretFile.ts), kept in <userData>/secret-key encrypted by the system keychain. None where the keychain is only a
// plain-text fallback (some Linux sessions): the engine then keeps them owner-only, unsealed. A key the keychain cannot
// open now is never replaced: the engine runs without one and refuses to overwrite what it sealed, so nothing is lost.
function secretKey() {
  const { safeStorage } = require('electron')
  try {
    if (!safeStorage.isEncryptionAvailable()) return undefined
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') return undefined
    const file = path.join(userData, 'secret-key')
    if (fs.existsSync(file)) return safeStorage.decryptString(fs.readFileSync(file))
    const key = crypto.randomBytes(32).toString('base64url')
    fs.writeFileSync(file, safeStorage.encryptString(key), { mode: 0o600 })
    return key
  } catch (err) {
    console.error('secret-key:', forLog(err?.message ?? err))
    return undefined
  }
}

/** Settings, shortcuts and drafts live in the page's storage, which belongs to its address: copied when the port changes.
 *  Nothing is asked of either port: a hidden window gets a blank page at each address, from here. */
async function moveStorage(from, to) {
  const { protocol } = session.defaultSession
  const w = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } })
  protocol.handle('http', () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }))
  try {
    await w.loadURL(`${from}/`)
    const all = await w.webContents.executeJavaScript('JSON.stringify(Object.entries(localStorage))')
    if (all === '[]') return
    await w.loadURL(`${to}/`)
    await w.webContents.executeJavaScript(`localStorage.clear(); for (const [k, v] of JSON.parse(${JSON.stringify(all)})) localStorage.setItem(k, v)`)
  } finally {
    protocol.unhandle('http')
    w.destroy()
  }
}

/** The app's page again, at the environment the window is on. */
function backToPage() {
  if (currentEnvId === 'local') {
    if (origin && engine) void win.loadURL(`${origin}/`).catch(() => {})
    else void open()
  } else if (currentEnvUrl) void loadEnvUrl(currentEnvUrl, envs.find((x) => x.id === currentEnvId))
}

async function open() {
  if (starting || engine || quitting) return
  starting = true
  try {
    // Same port every launch: the page's origin, and with it the saved theme, language and motion, stays the same.
    // Packaged, dist/ is unpacked next to app.asar (see electron-builder.config.cjs): the engine and the CLIs it runs need real files.
    const script = path.join(__dirname, '..', 'dist', 'engine', 'main.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`)
    const key = secretKey()
    const started = await startOnSavedPort(script, path.join(userData, 'port'), {
      lang: lang(),
      onMove: moveStorage,
      onOutput: (d) => process.stdout.write(d),
      onCopy: () => currentEnvId === 'local' && showPage(format(lang(), 'start.copying'), format(lang(), 'start.copyingText')),
      env: { ...(await shellEnv()), ...(key && { [`${brand.envPrefix}_SECRET_KEY`]: key }) },
    })
    engine = started.child
    origin = new URL(started.url).origin
    token = started.token
    busy = false
    applyAwake()
    engine.on('message', (m) => {
      if (!m || typeof m !== 'object') return
      if (m.t === 'look') void lookAt(m).then((r) => engine?.send({ t: 'look', id: m.id, ...r }))
      else if (m.type === 'busy' && typeof m.on === 'boolean') {
        busy = m.on
        applyAwake()
      }
    })
    engine.on('exit', (code, signal) => {
      engine = null
      busy = false
      applyAwake()
      if (quitting) return
      const delay = restartDelay(exits, Date.now())
      exits.push(Date.now())
      if (delay !== null) setTimeout(() => void open(), delay) // the next start continues the turns this one cut
      else if (currentEnvId === 'local') fail(format(lang(), 'error.engineExited', { code: code ?? signal }))
    })
    if (currentEnvId === 'local') await win.loadURL(`${origin}/`)
  } catch (err) {
    if (currentEnvId === 'local') fail(err.message, err.detail)
  } finally {
    starting = false
  }
}

/** Why an environment did not open, as people read it: a shared one names whose machine is away. */
const awayReason = (env) => (env?.shared?.owner ? format(lang(), 'env.hostAway', { owner: env.shared.owner })
  : env ? format(lang(), 'env.unreachable', { name: env.name }) : null)

async function loadEnvUrl(targetUrl, env) {
  if (!win || win.isDestroyed()) return
  currentEnvUrl = targetUrl
  try {
    await win.loadURL(targetUrl)
  } catch (err) {
    if (err && err.code === 'ERR_ABORTED') return
    if (!win || win.isDestroyed()) return
    const reason = awayReason(env) ?? (err?.message ?? String(err))
    fail(reason, err?.message, currentEnvId !== 'local')
  }
}

// The error page's buttons: links to made-up URLs, caught by will-navigate (a data: page has no bridge).
const RETRY = `${brand.id}-desktop:tentar`
const BACK_LOCAL = `${brand.id}-desktop:local`
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
function fail(reason, detail, canBackLocal = false) {
  const l = lang()
  const backLink = canBackLocal ? `<a class="sec" href="${BACK_LOCAL}">${esc(format(l, 'env.backToLocal'))}</a>` : ''
  showPage(format(l, 'error.appNotOpened', { app: identity.productName }), reason,
    `<div class="acts"><a href="${RETRY}">${esc(format(l, 'common.retry'))}</a>${backLink}</div>${detail ? `<pre>${esc(detail)}</pre>` : ''}`)
}
/** A page of the shell's own, while the app cannot show one: a title, a line of text and optional markup under them. */
function showPage(title, text, more = '') {
  if (!win || win.isDestroyed()) return
  const page = `<!doctype html><html lang="${lang()}"><meta charset="utf-8"><title>${esc(identity.productName)}</title><style>
:root{color-scheme:light dark;font:14px/1.5 system-ui,sans-serif}
body{margin:0;min-height:100vh;display:grid;place-content:center;justify-items:center;gap:4px;padding:24px;box-sizing:border-box;text-align:center;background:#e8e8eb;color:#3a3a3c;-webkit-app-region:drag}
h1{font-size:18px;font-weight:500;margin:0;color:#141414}
.acts{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:12px}
a{padding:6px 14px;border-radius:999px;background:#141414;color:#fff;text-decoration:none;-webkit-app-region:no-drag}
a.sec{background:transparent;color:inherit;border:1px solid currentColor}
pre{max-width:min(720px,90vw);overflow:auto;text-align:left;font-size:12px;color:#6b6b70;white-space:pre-wrap}
@media (prefers-color-scheme:dark){body{background:#0d0d0d;color:#979797}h1{color:#fff}a{background:#fff;color:#141414}a.sec{background:transparent;color:#dcdcdc}pre{color:#6a6a6a}}
</style><h1>${esc(title)}</h1><p>${esc(text)}</p>${more}`
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch(() => {}) // the app's page may replace it mid-load
}

app.on('session-created', closeSession) // before any session exists
const WEB_PAGE = /^https?:\/\//i

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 400,
    minHeight: 500,
    backgroundColor: background(),
    title: identity.productName,
    autoHideMenuBar: true,
    ...titleBarOptions(),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.cjs'), webviewTag: true },
  })
  win.on('query-session-end', () => { shuttingDown = true }) // Windows; the others: powerMonitor
  let asking = false
  win.on('close', (e) => { // also Cmd+Q and every update button: a quit closes the window first
    if (!askBeforeClose({ busy, quitting, shuttingDown, automatic: process.env.OW_ONLY_FAKE_CLIS === '1' })) return
    e.preventDefault()
    if (asking) return
    asking = true
    void dialog.showMessageBox(win, { type: 'question', message: format(lang(), 'close.busy'), detail: format(lang(), 'close.busyText'),
      buttons: [format(lang(), 'common.cancel'), format(lang(), 'close.anyway')], defaultId: 0, cancelId: 0 }).then(({ response }) => {
      asking = false
      if (response !== 1) return void (installing = false)
      quitting = true
      app.quit()
    })
  })
  const wc = win.webContents
  // The panel's browser (<webview>): web pages only, no preload, no Node, sandboxed, in their own session; only the app's
  // page may embed one. Pop-ups and new-window links become a new panel tab; Ctrl+T / Ctrl+W pressed in a page go to its tab.
  wc.on('will-attach-webview', (e, prefs, params) => {
    if (!may('desktop:browser-cdp', pageLevel(wc.getURL())) || !WEB_PAGE.test(params.src || 'about:blank') && params.src !== 'about:blank') return e.preventDefault()
    // Only these settings: the tag's own `webpreferences` attribute could otherwise turn the web's protections off.
    for (const k of Object.keys(prefs)) delete prefs[k]
    // The profile picks the session: the default one, or its own `persist:browser-<id>`. Pop-ups reach the handler below, which decides.
    Object.assign(prefs, { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, disablePopups: false, partition: guestPartition(params.partition, currentEnv()) })
  })
  wc.on('did-attach-webview', (_e, view) => {
    attachBrowserGuest(view)
    const toTab = (what, url = '') => !wc.isDestroyed() && wc.send('desktop:browser-tab', view.id, what, url)
    view.setWindowOpenHandler(({ url, disposition }) => (WEB_PAGE.test(url) && mayOpenTab(view) && toTab(disposition === 'background-tab' ? 'open-bg' : 'open', url), { action: 'deny' }))
    view.on('before-input-event', (ev, input) => {
      if (input.type !== 'keyDown' || !(input.control || input.meta) || input.shift || input.alt) return
      const k = String(input.key).toLowerCase()
      if (k !== 't' && k !== 'w') return
      ev.preventDefault()
      toTab(k === 't' ? 'new' : 'close')
    })
    view.on('will-navigate', (ev, url) => !WEB_PAGE.test(url) && ev.preventDefault())
    // will-navigate does not see an address the embedding page loads by script.
    const notWeb = (url) => !WEB_PAGE.test(url) && url !== 'about:blank'
    view.on('did-navigate', (_ev, url) => notWeb(url) && void view.loadURL('about:blank').catch(() => {}))
  })
  wc.on('will-navigate', (e, url) => {
    if (fromApp(url)) return
    e.preventDefault()
    if (url === RETRY) {
      exits = []
      backToPage()
    }
    else if (url === BACK_LOCAL) {
      currentEnvId = 'local'
      currentEnvUrl = null
      backToPage()
    } else external(url)
  })
  wc.setWindowOpenHandler(({ url }) => (external(url), { action: 'deny' }))
  // Behind the relay the tunnel answers for an owner who is away or ended the share: a bare code on a white page, with no way back.
  wc.on('did-navigate', (_e, _url, code) => {
    if (currentEnvId === 'local' || (code < 500 && code !== 401)) return
    fail(code === 401 ? format(lang(), 'share.ended') : awayReason(currentEnv()), '', true)
  })
  // The page's process died (out of memory, a crash): back by itself once; again within a minute, the error page.
  let gone = 0
  wc.on('render-process-gone', (_e, d) => {
    if (quitting || d.reason === 'clean-exit') return
    console.error('page gone:', d.reason)
    const again = Date.now() - gone < 60_000
    gone = Date.now()
    if (again) fail(format(lang(), 'error.pageCrashed'), d.reason, currentEnvId !== 'local')
    else wc.reload()
  })
}

/** The default menu closes the window (and so the app) on Ctrl/Cmd+W and reloads it on Ctrl/Cmd+R: only what people need stays. */
const appMenu = () => Menu.buildFromTemplate([
  ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
  { role: 'editMenu' },
  { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomIn', accelerator: 'CommandOrControl+=', visible: false }, { role: 'zoomOut' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }] },
  ...(process.platform === 'darwin' ? [{ label: 'Window', role: 'window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'front' }] }] : []),
])

// "Aparência" of the panel browser: pages see prefers-color-scheme as light or dark (system = untouched). Only a <webview>
// of this window, by the id it reports. Skip attaching the debugger when 'system' and nothing was emulated before.
const emulatedViews = new WeakSet()
ipc.on('desktop:browser-scheme', (e, id, scheme) => {
  if (!Number.isInteger(id) || !['system', 'light', 'dark'].includes(scheme)) return
  const view = webContents.fromId(id)
  if (!view || view.hostWebContents !== e.sender) return
  if (scheme === 'system' && !emulatedViews.has(view)) return
  try {
    if (!view.debugger.isAttached()) view.debugger.attach('1.3')
    void view.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme === 'system' ? '' : scheme }] }).catch(() => {})
    if (scheme === 'system') emulatedViews.delete(view)
    else emulatedViews.add(view)
  } catch {}
})

// Fetches a page's favicon in the main process (via the webview's session) and returns it as a data: URL so the renderer keeps its strict CSP.
const FAVICON_MAX = 64 * 1024
ipc.handle('desktop:browser-favicon', async (e, id, rawUrl) => {
  if (!Number.isInteger(id) || typeof rawUrl !== 'string') return ''
  if (/^data:image\/(png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,/i.test(rawUrl)) {
    return rawUrl.length <= FAVICON_MAX * 2 ? rawUrl : ''
  }
  if (!/^https?:\/\//i.test(rawUrl)) return ''
  const view = webContents.fromId(id)
  if (!view || view.hostWebContents !== e.sender) return ''
  try {
    const res = await view.session.fetch(rawUrl, { signal: AbortSignal.timeout(4000) })
    if (!res.ok) return ''
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (!ct.startsWith('image/') && ct !== 'application/octet-stream') return ''
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > FAVICON_MAX) return ''
    const mime = ct.startsWith('image/') ? ct : 'image/x-icon'
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return ''
  }
})

// Warms the default browser partition once when the panel first opens.
let browserWarmed = false
ipc.on('desktop:browser-warm', () => {
  if (browserWarmed) return
  browserWarmed = true
  try {
    session.fromPartition('persist:browser')
  } catch {}
})

// "Capturar" of the panel browser: the visible page as a PNG (data URL), for a <webview> of this window only.
ipc.handle('desktop:browser-capture', async (e, id) => {
  if (!Number.isInteger(id)) return null
  const view = webContents.fromId(id)
  if (!view || view.hostWebContents !== e.sender) return null
  try {
    return (await view.capturePage()).toDataURL()
  } catch {
    return null
  }
})

// --- floating preview ("Janela flutuante") -----------------------------------------------------------------
// An always-on-top window showing the panel page live: frames come from the guest's own paints (none while the page is
// still, so no idle work), as JPEG, to a page with no bridge but onFrame. One window per guest; closing either ends it.
const PIP_W = 480
const PIP_H = 300
const pips = new Map() // guest id -> { win, guest, onPaint }
const pipPage = () => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>html,body{width:100%;height:100%;margin:0;overflow:hidden;background:#111}body{display:grid;place-items:center}
img{width:100%;height:100%;object-fit:contain;user-select:none;-webkit-user-drag:none}</style></head>
<body><img id="f" alt=""><script>const f=document.getElementById('f');window.pip.onFrame((d)=>{f.src='data:image/jpeg;base64,'+d})</script></body></html>`)}`
function closePip(id) {
  const p = pips.get(id)
  if (!p) return
  pips.delete(id)
  try {
    if (!p.guest.isDestroyed()) p.guest.endFrameSubscription()
  } catch {}
  if (!p.win.isDestroyed()) p.win.close()
  if (win && !win.isDestroyed()) win.webContents.send('desktop:browser-pip', id, false)
}
ipc.handle('desktop:browser-pip', async (e, id, on) => {
  if (!Number.isInteger(id)) return false
  const guest = webContents.fromId(id)
  if (!guest || guest.hostWebContents !== e.sender) return false
  if (!on) return (closePip(id), true)
  const had = pips.get(id)
  if (had && !had.win.isDestroyed()) return (had.win.showInactive(), true)
  const title = guest.getTitle().trim()
  const pw = new BrowserWindow({ width: PIP_W, height: PIP_H, minWidth: 200, minHeight: 120, title: title || identity.productName, show: false,
    alwaysOnTop: true, autoHideMenuBar: true, fullscreenable: false, maximizable: false, minimizable: false, skipTaskbar: true, backgroundColor: '#111111',
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    webPreferences: { preload: path.join(__dirname, 'pipPreload.cjs'), backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } })
  pw.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'normal')
  pw.webContents.on('will-navigate', (ev) => ev.preventDefault())
  pw.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const p = { win: pw, guest }
  pips.set(id, p)
  pw.once('closed', () => closePip(id))
  guest.once('destroyed', () => closePip(id))
  try {
    await pw.loadURL(pipPage())
    if (pips.get(id) !== p) return false
    // Keep the window's shape the page's aspect ratio.
    guest.beginFrameSubscription(false, (img) => {
      if (pw.isDestroyed()) return
      const size = img.getSize()
      if (size.width && size.height) pw.setAspectRatio(size.width / size.height)
      pw.webContents.send('pip:frame', img.toJPEG(80).toString('base64'))
    })
    // The first frame now: a still page paints nothing until it changes.
    const first = await guest.capturePage()
    if (!pw.isDestroyed()) pw.webContents.send('pip:frame', first.toJPEG(80).toString('base64'))
    pw.showInactive()
    return true
  } catch {
    closePip(id)
    return false
  }
})

// --- screen recording ("Gravar") ------------------------------------------------------------------------------
// The page asks for display media right after arming; the handler hands it exactly the armed guest, once, and only to
// this window's own frame. Pages never capture on their own. The video is saved by the main process (Videos folder).
let armed = null // { guest, frameId, at }
const ARM_MS = 5_000
const mediaSessions = new WeakSet()
ipc.handle('desktop:browser-record-arm', (e, id) => {
  if (!Number.isInteger(id)) return false
  const guest = webContents.fromId(id)
  if (!guest || guest.hostWebContents !== e.sender) return false
  const s = e.sender.session
  if (!mediaSessions.has(s)) {
    mediaSessions.add(s)
    s.setDisplayMediaRequestHandler((req, cb) => {
      const a = armed
      armed = null
      if (!a || a.guest.isDestroyed() || Date.now() - a.at > ARM_MS || req.frame?.frameTreeNodeId !== a.frameId) return cb({})
      cb({ video: a.guest.mainFrame })
    })
  }
  armed = { guest, frameId: e.sender.mainFrame.frameTreeNodeId, at: Date.now() }
  return true
})
const RECORD_MAX = 1024 * 1024 * 1024
ipc.handle('desktop:browser-record-save', async (e, bytes, mime) => {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > RECORD_MAX || typeof mime !== 'string') return null
  const ext = (mime.split(';', 1)[0].trim().toLowerCase().split('/')[1] ?? '').replace(/^x-/, '').replace(/[^a-z0-9]/g, '') || 'video'
  const dir = path.join(app.getPath('videos'), identity.productName)
  const file = path.join(dir, `${brand.id}-recording-${Date.now().toString(36)}.${ext}`)
  try {
    await fs.promises.mkdir(dir, { recursive: true })
    await fs.promises.writeFile(file, bytes)
    return file
  } catch {
    return null
  }
})
ipc.on('desktop:show-file', (e, file) => {
  if (typeof file !== 'string') return
  const dir = path.join(app.getPath('videos'), identity.productName)
  if (path.dirname(path.resolve(file)) === dir) shell.showItemInFolder(file)
})

// Agent browser control over CDP on the user's open panel <webview> guest.
ipc.handle('desktop:browser-cdp', async (e, id, req) => {
  if (!Number.isInteger(id)) return { ok: false, error: 'forbidden' }
  const view = webContents.fromId(id)
  if (!view || view.hostWebContents !== e.sender) return { ok: false, error: 'tab_not_ready' }
  const level = callerLevel(e)
  const refused = refusedAction(level, req)
  if (refused) return { ok: false, error: refused }
  return runBrowserCdp(view, req, level === 'local' ? path.join(dataDir(), 'browser-shots') : undefined)
})
ipc.on('desktop:browser-interrupt', (e, id) => {
  if (!Number.isInteger(id)) return
  const view = webContents.fromId(id)
  if (!view || view.hostWebContents !== e.sender) return
  interruptBrowserGuest(view)
})

// "Limpar cookies" / "Limpar cache" of one browser profile's session (also from Settings, without a page open).
ipc.handle('desktop:browser-clear', async (e, partition, what) => {
  if (!PARTITION_OK.test(partition) || !['cookies', 'cache', 'all'].includes(what)) return false
  try {
    const s = session.fromPartition(partition)
    if (what === 'cookies') await s.clearStorageData({ storages: ['cookies'] })
    if (what === 'all') await s.clearStorageData()
    if (what !== 'cookies') await s.clearCache() // 'cache' and 'all'
    return true
  } catch {
    return false
  }
})

ipc.on('desktop:theme', (_e, source) => {
  if (!THEMES.includes(source)) return
  nativeTheme.themeSource = source
  fs.writeFile(themeFile, source, () => {})
  syncAppearance()
})
ipc.handle('desktop:token', () => token)
/** A page's own window.focus() leaves a minimized window minimized. */
function toFront() {
  if (win.isMinimized()) win.restore()
  win.focus()
}
ipc.on('desktop:to-front', toFront)
ipc.handle('desktop:pick-folder', async () => (await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })).filePaths[0] ?? null)
ipc.handle('desktop:awake-get', () => awakeState())
ipc.on('desktop:awake-set', (e, mode) => {
  if (!isAwakeMode(mode)) return
  if (mode === awakeMode) return
  awakeMode = mode
  fs.writeFile(awakeFile, JSON.stringify({ mode: awakeMode }), () => {})
  applyAwake()
})

// --- SnapShots (global shortcut + Electron desktopCapturer) -------------------------------------------------
const snapShotFile = path.join(userData, 'snapshot.json')
let snapShotCfg = { enabled: false, shortcut: DEFAULT_SNAPSHOT_SHORTCUT, includeAccessibility: false }
try {
  const saved = JSON.parse(fs.readFileSync(snapShotFile, 'utf8'))
  if (saved && typeof saved === 'object') {
    if (typeof saved.enabled === 'boolean') snapShotCfg.enabled = saved.enabled
    if (typeof saved.shortcut === 'string' && chordToAccelerator(saved.shortcut)) snapShotCfg.shortcut = saved.shortcut
    if (typeof saved.includeAccessibility === 'boolean') snapShotCfg.includeAccessibility = saved.includeAccessibility
  }
} catch {
  // first run
}
let snapShotRegistered = false
let snapShotAccelerator = null
let snapShotError = null
let snapShotCapturing = false

const snapShotState = () => ({
  enabled: snapShotCfg.enabled,
  shortcut: snapShotCfg.shortcut,
  accelerator: snapShotAccelerator,
  registered: snapShotRegistered,
  error: snapShotError,
  platform: process.platform,
})

function sendSnapShotState() {
  tellLocal('desktop:snapshot-state', snapShotState())
}

function applySnapShotShortcut() {
  if (snapShotAccelerator) {
    try {
      globalShortcut.unregister(snapShotAccelerator)
    } catch {}
  }
  snapShotRegistered = false
  snapShotAccelerator = null
  snapShotError = null
  if (!snapShotCfg.enabled || !app.isReady() || quitting) {
    sendSnapShotState()
    return snapShotState()
  }
  const acc = chordToAccelerator(snapShotCfg.shortcut)
  if (!acc) {
    snapShotError = 'invalid_shortcut'
    sendSnapShotState()
    return snapShotState()
  }
  try {
    const ok = globalShortcut.register(acc, () => {
      void captureScreenSnapShot(true)
    })
    if (ok) {
      snapShotRegistered = true
      snapShotAccelerator = acc
    } else {
      snapShotError = 'shortcut_taken'
    }
  } catch {
    snapShotError = 'shortcut_taken'
  }
  sendSnapShotState()
  return snapShotState()
}

async function captureScreenSnapShot(fromGlobalShortcut = false) {
  if (snapShotCapturing) return { ok: false, error: 'busy' }
  if (!onLocalPage()) return { ok: false, error: 'forbidden' } // a remote page never gets the screen, so none is taken
  snapShotCapturing = true
  try {
    if (process.platform === 'darwin' && typeof systemPreferences.getMediaAccessStatus === 'function') {
      const status = systemPreferences.getMediaAccessStatus('screen')
      if (status === 'denied' || status === 'restricted') {
        snapShotError = 'permission_denied'
        sendSnapShotState()
        return { ok: false, error: 'permission_denied' }
      }
    }
    const primary = screen.getPrimaryDisplay()
    const scale = Math.max(1, primary?.scaleFactor ?? 1)
    const maxW = Math.min(1920, Math.max(800, Math.round((primary?.size?.width ?? 1280) * scale)))
    const maxH = Math.min(1080, Math.max(600, Math.round((primary?.size?.height ?? 820) * scale)))
    let img = null
    let sourceName = 'Screen'
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: maxW, height: maxH },
        fetchWindowIcons: false,
      })
      const hit = sources.find((s) => s.thumbnail && !s.thumbnail.isEmpty()) ?? sources[0]
      if (hit && hit.thumbnail && !hit.thumbnail.isEmpty()) {
        img = hit.thumbnail
        sourceName = hit.name || 'Screen'
      }
    } catch {
      // fall through to window capture fallback
    }
    if (!img && win && !win.isDestroyed()) {
      try {
        img = await win.webContents.capturePage()
        sourceName = win.getTitle() || identity.productName
      } catch {}
    }
    if (!img || img.isEmpty()) return { ok: false, error: 'capture_failed' }
    const now = Date.now()
    const size = img.getSize()
    const capture = {
      id: crypto.randomUUID(),
      dataUrl: img.toDataURL(),
      name: formatSnapShotFilename(now, sourceName),
      mimeType: 'image/png',
      width: size.width,
      height: size.height,
      sourceName,
      capturedAt: now,
      ...(snapShotCfg.includeAccessibility
        ? { accessibilityText: `${sourceName} (${size.width}×${size.height})` }
        : {}),
    }
    if (win && !win.isDestroyed()) {
      if (fromGlobalShortcut) {
        win.show()
        toFront()
      }
      tellLocal('desktop:snapshot-captured', capture)
    }
    return { ok: true, capture }
  } finally {
    snapShotCapturing = false
  }
}

ipc.handle('desktop:snapshot-state', () => snapShotState())
ipc.handle('desktop:snapshot-config', (e, patch) => {
  if (patch && typeof patch === 'object') {
    if (typeof patch.enabled === 'boolean') snapShotCfg.enabled = patch.enabled
    if (typeof patch.shortcut === 'string') snapShotCfg.shortcut = patch.shortcut
    if (typeof patch.includeAccessibility === 'boolean') snapShotCfg.includeAccessibility = patch.includeAccessibility
    fs.writeFile(snapShotFile, JSON.stringify(snapShotCfg), () => {})
  }
  return applySnapShotShortcut()
})
ipc.handle('desktop:snapshot-capture', () => captureScreenSnapShot(false))

ipc.handle('desktop:envs-list', (e) => ({ current: currentEnvId, items: envsFor(callerLevel(e), envs, currentEnvId) }))
ipc.handle('desktop:envs-add', (e, rawLink, rawName) => {
  const parsed = parsePairingLink(rawLink)
  if (!parsed.ok) return parsed
  const u = parsed.url
  const cleanName = typeof rawName === 'string' ? rawName.trim().slice(0, MAX_ENV_NAME) : ''
  let entry = envs.find((x) => x.origin === u.origin && !x.shared)
  if (entry) {
    if (cleanName) entry.name = cleanName
  } else {
    entry = {
      id: crypto.randomUUID(),
      name: cleanName || u.host,
      origin: u.origin,
      addedAt: Date.now(),
    }
    envs.push(entry)
  }
  saveEnvs()
  currentEnvId = entry.id
  const target = u.href
  const added = { ...entry }
  setImmediate(() => void loadEnvUrl(target, added))
  return { ok: true, env: { ...entry } }
})
ipc.handle('desktop:envs-switch', (e, id) => {
  if (id === 'local') {
    currentEnvId = 'local'
    currentEnvUrl = null
    setImmediate(() => {
      if (!win || win.isDestroyed()) return
      if (origin && engine) void win.loadURL(`${origin}/`)
      else void open()
    })
    return { ok: true }
  }
  if (callerLevel(e) === 'shared') return { ok: false, error: 'forbidden' }
  const env = envs.find((x) => x.id === id)
  if (!env) return { ok: false, error: 'not_found' }
  currentEnvId = env.id
  const target = `${env.origin}/`
  setImmediate(() => void loadEnvUrl(target, env))
  return { ok: true }
})
ipc.handle('desktop:envs-remove', async (e, id) => {
  const idx = envs.findIndex((x) => x.id === id)
  if (idx < 0) return { ok: false, error: 'not_found' }
  const [removed] = envs.splice(idx, 1)
  saveEnvs()
  try {
    await session.defaultSession.clearStorageData({ origin: removed.origin })
    // Its panel browser's own sessions (guestPartition): the plain one and one per profile.
    const own = fs.readdirSync(path.join(userData, 'Partitions')).filter((n) => n.startsWith(`env-${removed.id}`))
    for (const n of own) await session.fromPartition(`persist:${n}`).clearStorageData()
  } catch {
    // best effort
  }
  if (currentEnvId === removed.id) {
    currentEnvId = 'local'
    currentEnvUrl = null
    setImmediate(() => {
      if (!win || win.isDestroyed()) return
      if (origin && engine) void win.loadURL(`${origin}/`)
      else void open()
    })
  }
  return { ok: true }
})
// "Adicionar servidor" (Configurações > Servidores): the code is redeemed from here, its session kept as the server's cookie
// (HttpOnly, as the browser pairing sets it) and the server saved as an environment. The window stays where it is.
const PAIR_ERRORS = ['invalid_code', 'expired_code', 'used_code', 'rate_limited']
const sessionCookie = async (origin) => (await session.defaultSession.cookies.get({ url: `${origin}/`, name: 'ow_session' }).catch(() => []))[0]?.value
ipc.handle('desktop:envs-pair', async (e, rawLink, rawName) => {
  const parsed = parsePairingLink(rawLink)
  if (!parsed.ok) return parsed
  const u = parsed.url
  const code = u.hash.slice(1).trim()
  if (!code || code.length > 256) return { ok: false, error: 'invalid_link' }
  let res
  let body = null
  try {
    res = await fetch(`${u.origin}/api/pair/redeem`, { method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', 'x-openwizard': '1' },
      body: JSON.stringify({ code, deviceName: `${identity.productName} · ${os.hostname()}`.slice(0, MAX_ENV_NAME) }) })
    body = await res.json().catch(() => null)
  } catch {
    return { ok: false, error: 'unreachable' }
  }
  if (!res.ok) return { ok: false, error: PAIR_ERRORS.includes(body?.error) ? body.error : res.status === 403 ? 'unreachable' : 'failed' }
  const token = res.headers.getSetCookie().map((c) => /^ow_session=([\w-]+)/.exec(c)?.[1]).find(Boolean)
  if (!token) return { ok: false, error: 'failed' }
  try {
    await session.defaultSession.cookies.set({ url: `${u.origin}/`, name: 'ow_session', value: token, httpOnly: true, sameSite: 'strict',
      secure: u.protocol === 'https:', expirationDate: Math.floor(Date.now() / 1000) + 31_536_000 })
  } catch {
    return { ok: false, error: 'failed' }
  }
  const cleanName = typeof rawName === 'string' ? rawName.trim().slice(0, MAX_ENV_NAME) : ''
  let entry = envs.find((x) => x.origin === u.origin && !x.shared)
  if (entry) {
    if (cleanName) entry.name = cleanName
  } else envs.push((entry = { id: crypto.randomUUID(), name: cleanName || u.host, origin: u.origin, addedAt: Date.now() }))
  saveEnvs()
  return { ok: true, env: { ...entry } }
})
// One look when Servidores opens (no polling): answers with the saved session = online, answers without it = unpaired.
ipc.handle('desktop:envs-status', async (e, id) => {
  const env = envs.find((x) => x.id === id)
  if (!env) return null
  const cookie = await sessionCookie(env.origin)
  try {
    const r = await fetch(`${env.origin}/api/health`, { signal: AbortSignal.timeout(5_000), headers: cookie ? { cookie: `ow_session=${cookie}` } : {} })
    return r.ok ? 'online' : r.status === 401 ? 'unpaired' : 'offline'
  } catch {
    return 'offline'
  }
})

// A share joined from this app ("Compartilhados comigo"): the host becomes an environment scoped to that share by its guest
// session, which the local engine keeps and hands only to the local page. The cookie is set here (HttpOnly, like the web
// join's), then the window opens the host. Only the local app's page may ask.
const SHARED_ID = /^[\w-]{1,64}$/
const SESSION_OK = /^[\w-]{20,200}$/
ipc.handle('desktop:envs-open-shared', async (e, j) => {
  if (!j || !SHARED_ID.test(j.id) || !SESSION_OK.test(j.session)) return { ok: false, error: 'bad_request' }
  let u
  try {
    u = new URL(j.base)
  } catch {
    return { ok: false, error: 'invalid_link' }
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return { ok: false, error: 'invalid_link' }
  try {
    await session.defaultSession.cookies.set({ url: `${u.origin}/`, name: 'ow_session', value: j.session, httpOnly: true, sameSite: 'strict',
      secure: u.protocol === 'https:', expirationDate: Math.floor(Date.now() / 1000) + 31_536_000 })
  } catch {
    return { ok: false, error: 'cookie' }
  }
  const id = `shared-${j.id}`
  const owner = j.owner.trim().slice(0, MAX_ENV_NAME)
  const name = (j.title.trim() || u.host).slice(0, MAX_ENV_NAME)
  // ponytail: one cookie per origin, so a host joined twice (or also paired) uses the last session opened; fine for one share per host.
  let entry = envs.find((x) => x.id === id)
  if (entry) Object.assign(entry, { name, origin: u.origin, shared: { joinedId: j.id, owner } })
  else envs.push((entry = { id, name, origin: u.origin, addedAt: Date.now(), shared: { joinedId: j.id, owner } }))
  saveEnvs()
  currentEnvId = id
  setImmediate(() => void loadEnvUrl(`${u.origin}/`, entry))
  return { ok: true }
})

// Invite links (openwizard://join?host=…&code=…) open the app on its join step. Windows and Linux hand the link in argv (at
// start, or to the running app as a second instance), macOS in open-url. It waits until the local page takes it.
const JOIN_LINK = new RegExp(`^${brand.id}:(//)?join\\b`, 'i')
const joinLinkIn = (argv) => (Array.isArray(argv) ? argv.find((a) => typeof a === 'string' && a.length <= 2000 && JOIN_LINK.test(a)) ?? null : null)
let pendingJoin = joinLinkIn(process.argv)
function deliverJoin(link) {
  if (!link) return
  pendingJoin = link
  if (!win || win.isDestroyed()) return
  toFront()
  if (onLocalPage()) {
    win.webContents.send('desktop:join-link', link)
    pendingJoin = null
    return
  }
  // Joining belongs to this machine's own app: back to it; the page takes the link when it loads.
  currentEnvId = 'local'
  currentEnvUrl = null
  if (origin && engine) void win.loadURL(`${origin}/`)
  else void open()
}
ipc.on('desktop:join-replay', (e) => {
  if (!pendingJoin) return
  e.sender.send('desktop:join-link', pendingJoin)
  pendingJoin = null
})
app.on('open-url', (e, url) => {
  e.preventDefault()
  deliverJoin(joinLinkIn([url]))
})

ipc.handle('desktop:envs-rename', (e, id, rawName) => {
  const env = envs.find((x) => x.id === id)
  if (!env) return { ok: false, error: 'not_found' }
  const cleanName = typeof rawName === 'string' ? rawName.trim().slice(0, MAX_ENV_NAME) : ''
  if (!cleanName) return { ok: false, error: 'name_required' }
  env.name = cleanName
  saveEnvs()
  return { ok: true, env: { ...env } }
})

// Updates: packaged builds only, checked 10 s after start and every 4 h, downloaded in the background. The page offers
// the restart; nothing restarts on its own. Failures (offline, no release yet) are only logged.
let updater = null
let updateGuard = null
let installing = false
let lastUpdate = null // replayed to a page that subscribes after the event (reload, late load)
const sendUpdate = (state) => {
  lastUpdate = state
  tellLocal('desktop:update', state)
}
const logUpdate = (err) => console.error('update:', forLog(err?.message ?? err))
if (app.isPackaged && !process.env[`${brand.envPrefix}_NO_UPDATE`]) {
  try {
    // macOS installs from the feed's zip with our own updater (desktop/mac-updater.cjs); Windows and Linux use the stock one.
    updater = process.platform === 'darwin' ? new (require('./mac-updater.cjs').MacZipUpdater)() : require('electron-updater').autoUpdater
  } catch (err) {
    logUpdate(err) // a package without the updater still opens; it just never updates itself
  }
}
if (updater) {
  updater.autoInstallOnAppQuit = false
  // Only a release signed by the owner is downloaded or installed (desktop/update-signature.cjs). No key in the build:
  // every update is refused.
  updateGuard = require('./update-signature.cjs').guardUpdater(updater, {
    keys: require('./update-keys.json'),
    current: app.getVersion(),
    refused: (reason, version) => {
      logUpdate(`${version} refused: ${reason}`)
      // A good update already downloaded stays on offer, unless its own file is what failed.
      if (lastUpdate?.state !== 'downloaded' || reason === 'bad_file') sendUpdate({ state: 'refused', reason, version })
    },
  })
  // Same feed as app-update.yml (shared/packaging.ts), set explicitly so the variant read at runtime always wins. One
  // folder for every platform: the library reads latest.yml on Windows and latest-mac.yml on macOS.
  updater.setFeedURL({ provider: 'generic', url: identity.feedUrl, updaterCacheDirName: identity.updaterCacheDirName })
  // The release notes ride along (plain text, cut short): the sidebar's update pill shows them on hover.
  const notesOf = (raw) => (typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((n) => (typeof n?.note === 'string' ? n.note : '')).filter(Boolean).join('\n') : '').slice(0, 16_000)
  const info = (i) => ({ version: i.version, notes: notesOf(i.releaseNotes), ...(i.releaseDate ? { releasedAt: String(i.releaseDate) } : {}) })
  // Passing states (checking, nothing new, download progress) never replace a downloaded update the person can still restart into.
  const passing = (state) => {
    if (lastUpdate?.state !== 'downloaded') tellLocal('desktop:update', state)
  }
  updater.on('checking-for-update', () => passing({ state: 'checking' }))
  updater.on('update-not-available', () => {
    if (lastUpdate?.state === 'refused') lastUpdate = null
    passing({ state: 'idle' })
  })
  updater.on('download-progress', (p) => passing({ state: 'downloading', version: lastUpdate?.version ?? '', notes: lastUpdate?.notes ?? '', percent: Math.round(p.percent) }))
  updater.on('update-available', (i) => {
    if (!updateGuard.available(i)) return
    sendUpdate({ state: 'available', ...info(i) })
    updater.downloadUpdate().catch(() => {}) // already logged by the error event
  })
  updater.on('update-downloaded', async (i) => {
    if (!(await updateGuard.downloaded(i))) return
    const data = info(i)
    if (data.notes) {
      try {
        fs.writeFileSync(path.join(userData, 'whats-new.json'), JSON.stringify(data), 'utf8')
      } catch {}
    }
    sendUpdate({ state: 'downloaded', ...data })
  })
  updater.on('error', (err) => {
    logUpdate(err)
    // Not kept in lastUpdate: a failed later check must not hide an update already downloaded.
    tellLocal('desktop:update', { state: 'error' })
  })
  const check = () => updater.checkForUpdates().catch(() => {}) // already logged by the error event
  setTimeout(check, 10_000)
  setInterval(check, 4 * 60 * 60 * 1000).unref()
}
// "Verificar atualizações" from the update pill: false when this build has no updater or the check failed.
ipc.handle('desktop:check-update', async (e) => {
  if (!updater) return { checked: false }
  try {
    await updater.checkForUpdates()
    return { checked: true }
  } catch (err) {
    logUpdate(err)
    return { checked: false }
  }
})
ipc.on('desktop:update-replay', (e) => lastUpdate && e.sender.send('desktop:update', lastUpdate))
const whatsNewFile = path.join(userData, 'whats-new.json')
ipc.handle('desktop:whats-new', (e) => {
  try {
    const raw = JSON.parse(fs.readFileSync(whatsNewFile, 'utf8'))
    if (raw && typeof raw.version === 'string' && typeof raw.notes === 'string' && raw.notes.trim()) {
      return { version: raw.version, notes: raw.notes, ...(typeof raw.releasedAt === 'string' ? { releasedAt: raw.releasedAt } : {}) }
    }
  } catch {}
  return null
})
ipc.on('desktop:whats-new-dismiss', (e) => {
  try {
    fs.rmSync(whatsNewFile, { force: true })
  } catch {}
})
ipc.on('desktop:install-update', async (e) => {
  if (!updater || lastUpdate?.state !== 'downloaded') return
  // A Mac copy run from the disk image (or a folder it cannot write) cannot swap itself: say so instead of quitting.
  if (updater.canInstallHere?.() === false) return void e.sender.send('desktop:update', { state: 'error' })
  if (!(await updateGuard.install(lastUpdate.version))) return
  installing = true
  app.quit() // will-quit stops the engine cleanly first, then hands over to the installer
})
nativeTheme.on('updated', syncAppearance)

app.on('second-instance', (_e, argv) => {
  if (!win || win.isDestroyed()) return
  toFront()
  deliverJoin(joinLinkIn(argv))
})

// The app's own session is stricter than closeSession: copy buttons and system notices only, and only on the page the window is on.
const ALLOWED = new Set(['clipboard-sanitized-write', 'notifications']) // copy buttons (navigator.clipboard.writeText), system notices
app.whenReady().then(() => {
  powerMonitor.on('shutdown', () => { shuttingDown = true })
  Menu.setApplicationMenu(appMenu())
  applyAwake()
  applySnapShotShortcut()
  // Invite links open this app. Packaged only: a development run never takes the link from the installed app.
  if (app.isPackaged) app.setAsDefaultProtocolClient(brand.id)
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb, details) => {
    cb(ALLOWED.has(perm) && fromApp(details.requestingUrl))
  })
  session.defaultSession.setPermissionCheckHandler((_wc, perm, requestingOrigin) =>
    ALLOWED.has(perm) && fromApp(`${requestingOrigin}/`))
  createWindow()
  void open()
})

// No listener for window-all-closed: closing the window quits on every OS (background mode comes later).
app.on('will-quit', (e) => {
  quitting = true
  busy = false
  applyAwake()
  try {
    globalShortcut.unregisterAll()
  } catch {}
  if (!engine && !installing) return
  e.preventDefault()
  const done = async () => {
    if (!installing) return app.exit(0)
    installing = false // quitAndInstall quits again through here
    // Stopping the engine took a while: the file must still be the signed one when the installer starts.
    if (await updateGuard.install(lastUpdate?.version ?? '')) updater.quitAndInstall(false, true)
    // The installer could not start (already reported through the error event): still quit, never hang half-closed.
    if (!updater.quitAndInstallCalled) app.exit(0)
  }
  void (engine ? stopEngine(engine) : Promise.resolve()).finally(done)
})
