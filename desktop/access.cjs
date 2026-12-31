// Who may use the desktop bridge. The window shows three kinds of page: this computer's own app ('local'), a server the
// person paired ('paired') and someone else's machine opened from a share ('shared'). The last two serve their own code, so
// each channel names here who may call it. A channel that is not here belongs to nobody: main.cjs refuses to register it.
const LOCAL = ['local']
const PAIRED = ['local', 'paired']
const ANY = ['local', 'paired', 'shared']

const ACCESS = {
  'desktop:access': ANY,
  'desktop:theme': ANY,
  'desktop:envs-list': ANY, // a remote page sees less: envsFor below
  'desktop:envs-switch': ANY, // a shared page may only go back to 'local'
  // The panel's browser: a paired server drives web pages in sessions of its own (guestPartition).
  'desktop:browser-scheme': PAIRED,
  'desktop:browser-favicon': PAIRED,
  'desktop:browser-capture': PAIRED,
  'desktop:browser-pip': PAIRED,
  'desktop:browser-cdp': PAIRED, // but no files of this computer: refusedAction below
  'desktop:browser-interrupt': PAIRED,
  'desktop:browser-warm': LOCAL,
  'desktop:browser-clear': LOCAL,
  'desktop:browser-record-arm': LOCAL,
  'desktop:browser-record-save': LOCAL,
  'desktop:show-file': LOCAL,
  'desktop:to-front': LOCAL,
  'desktop:pick-folder': LOCAL,
  'desktop:token': LOCAL,
  'desktop:awake-get': LOCAL,
  'desktop:awake-set': LOCAL,
  'desktop:snapshot-state': LOCAL,
  'desktop:snapshot-config': LOCAL,
  'desktop:snapshot-capture': LOCAL,
  'desktop:envs-add': LOCAL,
  'desktop:envs-remove': LOCAL,
  'desktop:envs-rename': LOCAL,
  'desktop:envs-pair': LOCAL,
  'desktop:envs-status': LOCAL,
  'desktop:envs-open-shared': LOCAL,
  'desktop:join-replay': LOCAL,
  'desktop:check-update': LOCAL,
  'desktop:update-replay': LOCAL,
  'desktop:whats-new': LOCAL,
  'desktop:whats-new-dismiss': LOCAL,
  'desktop:install-update': LOCAL,
}

const may = (channel, level) => Object.hasOwn(ACCESS, channel) && ACCESS[channel].includes(level)
const channelsFor = (level) => Object.keys(ACCESS).filter((c) => may(c, level))

/** What the page at `url` is, given the environment the window is on (null: this computer). Any other address is nobody. */
function levelOf(url, env, localOrigin) {
  const want = env ? env.origin : localOrigin
  if (!want || !URL.canParse(url) || new URL(url).origin !== want) return null
  return !env ? 'local' : env.shared ? 'shared' : 'paired'
}

/** ipcMain's on/handle with the check in front: `who(event)` gives the caller's level; a refused call gets null. */
function guardIpc(ipcMain, who) {
  const guard = (how) => (channel, fn) => {
    if (!Object.hasOwn(ACCESS, channel)) throw new Error(`${channel} is not in desktop/access.cjs`)
    ipcMain[how](channel, (e, ...args) => {
      if (may(channel, who(e))) return fn(e, ...args)
      if (how === 'on') e.returnValue = null // a synchronous caller must not wait forever
      return null
    })
  }
  return { on: guard('on'), handle: guard('handle') }
}

/** The environments a page may list. A remote one gets the names to switch, not the addresses (empty, never missing: a page of
 *  an older version reads them all); a shared one only itself. */
const envsFor = (level, envs, current) => (level === 'shared' ? envs.filter((x) => x.id === current) : envs)
  .map((x) => (level === 'local' || x.id === current ? x : { ...x, origin: '' }))

// The session names a panel browser may use: the default, a profile's own, or the private one (memory only).
const PARTITION_OK = /^(persist:browser(-[a-z0-9_-]{1,40})?|browser-incognito)$/
/** The session a panel page runs in. A paired server gets its own set, never the ones the local browser is signed in with. */
function guestPartition(raw, env) {
  const name = PARTITION_OK.test(raw || '') ? raw : 'persist:browser'
  return env ? name.replace('browser', `env-${env.id}`) : name
}

/** Why a page action is refused for this caller, or null. Files of this computer are for its own app only. */
const refusedAction = (level, req) => (level !== 'local' && req?.op === 'upload' ? 'upload_unavailable: files of this computer cannot be sent from a remote server' : null)

// Web pages get no permission (camera, microphone, location, reading the clipboard, starting another program...) beyond copy
// buttons and full screen, and no file of this computer.
const PAGE_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen'])
// The app's own page: copy buttons, system notices, and the video of a panel page while a recording is armed (main.cjs hands
// it that page). The permission alone would reach the whole screen, so it lasts seconds and never goes to a server's page (recording).
const APP_PERMISSIONS = new Set(['clipboard-sanitized-write', 'notifications'])
const ARM_MS = 5_000
const recording = (armed, local, now = Date.now()) => !!armed && local && now - armed.at <= ARM_MS
const appMay = (perm, armed) => APP_PERMISSIONS.has(perm) || (perm === 'display-capture' && armed)

/** Every session there is or will be starts closed (main.cjs, 'session-created'); without handlers Electron grants all. */
function closeSession(s) {
  s.setPermissionRequestHandler((_wc, perm, cb) => cb(PAGE_PERMISSIONS.has(perm)))
  s.setPermissionCheckHandler((_wc, perm) => PAGE_PERMISSIONS.has(perm))
  s.protocol.handle('file', () => new Response('', { status: 403 }))
}

module.exports = { ACCESS, appMay, recording, ARM_MS, channelsFor, closeSession, envsFor, guardIpc, guestPartition, levelOf, may, PARTITION_OK, refusedAction }
