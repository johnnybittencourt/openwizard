// The page's only bridge to the desktop shell (sandboxed preload). main.cjs validates every value.
// It carries only what this page may use (desktop/access.cjs): a page of another computer finds the rest missing, as in a
// plain web browser, and main.cjs refuses it anyway.
const { contextBridge, ipcRenderer } = require('electron')

const allowed = new Set(ipcRenderer.sendSync('desktop:access') ?? [])
const only = (channel, value) => (allowed.has(channel) ? value : undefined)

contextBridge.exposeInMainWorld('desktop', {
  setTheme: (source) => ipcRenderer.send('desktop:theme', String(source)),
  platform: process.platform,
  browserScheme: only('desktop:browser-scheme', (id, scheme) => ipcRenderer.send('desktop:browser-scheme', Number(id), String(scheme))),
  browserFavicon: only('desktop:browser-favicon', (id, url) => ipcRenderer.invoke('desktop:browser-favicon', Number(id), String(url))),
  browserWarm: only('desktop:browser-warm', () => ipcRenderer.send('desktop:browser-warm')),
  browserCapture: only('desktop:browser-capture', (id) => ipcRenderer.invoke('desktop:browser-capture', Number(id))),
  browserCdp: only('desktop:browser-cdp', (id, req) => ipcRenderer.invoke('desktop:browser-cdp', Number(id), req)),
  browserInterrupt: only('desktop:browser-interrupt', (id) => ipcRenderer.send('desktop:browser-interrupt', Number(id))),
  // Floating preview: on/off for a guest; onPip tells when it closed by itself. Returns an unsubscribe.
  browserPip: only('desktop:browser-pip', (id, on) => ipcRenderer.invoke('desktop:browser-pip', Number(id), !!on)),
  onPip: only('desktop:browser-pip', (cb) => {
    const listener = (_e, id, on) => cb(id, on)
    ipcRenderer.on('desktop:browser-pip', listener)
    return () => ipcRenderer.removeListener('desktop:browser-pip', listener)
  }),
  // A panel page asked for a tab (a new-window link, Ctrl+T, Ctrl+W pressed inside it). Returns an unsubscribe.
  onBrowserTab: only('desktop:browser-cdp', (cb) => {
    const listener = (_e, id, what, url) => cb(id, what, url)
    ipcRenderer.on('desktop:browser-tab', listener)
    return () => ipcRenderer.removeListener('desktop:browser-tab', listener)
  }),
  // Recording: arm the guest, then the page's getDisplayMedia gets exactly it; save writes the video and returns its path.
  browserRecordArm: only('desktop:browser-record-arm', (id) => ipcRenderer.invoke('desktop:browser-record-arm', Number(id))),
  browserRecordSave: only('desktop:browser-record-save', (bytes, mime) => ipcRenderer.invoke('desktop:browser-record-save', bytes, String(mime))),
  showFile: only('desktop:show-file', (file) => ipcRenderer.send('desktop:show-file', String(file))),
  toFront: only('desktop:to-front', () => ipcRenderer.send('desktop:to-front')), // a clicked system notice
  pickFolder: only('desktop:pick-folder', () => ipcRenderer.invoke('desktop:pick-folder')), // the system's folder window; null when closed
  browserClear: only('desktop:browser-clear', (partition, what) => ipcRenderer.invoke('desktop:browser-clear', String(partition), String(what))),
  token: only('desktop:token', () => ipcRenderer.invoke('desktop:token')), // the engine's API token, for the app's own page only
  // { state: 'available' | 'downloaded', version } or { state: 'error' } from the updater; returns an unsubscribe.
  onUpdate: only('desktop:update-replay', (cb) => {
    const listener = (_e, state) => cb(state)
    ipcRenderer.on('desktop:update', listener)
    ipcRenderer.send('desktop:update-replay')
    return () => ipcRenderer.removeListener('desktop:update', listener)
  }),
  installUpdate: only('desktop:install-update', () => ipcRenderer.send('desktop:install-update')),
  checkUpdate: only('desktop:check-update', () => ipcRenderer.invoke('desktop:check-update')),
  whatsNew: only('desktop:whats-new', () => ipcRenderer.invoke('desktop:whats-new')),
  dismissWhatsNew: only('desktop:whats-new-dismiss', () => ipcRenderer.send('desktop:whats-new-dismiss')),
  awake: only('desktop:awake-set', {
    get: () => ipcRenderer.invoke('desktop:awake-get'),
    set: (mode) => ipcRenderer.send('desktop:awake-set', String(mode)),
    on: (cb) => {
      const listener = (_e, state) => cb(state)
      ipcRenderer.on('desktop:awake', listener)
      return () => ipcRenderer.removeListener('desktop:awake', listener)
    },
  }),
  snapshot: only('desktop:snapshot-capture', {
    state: () => ipcRenderer.invoke('desktop:snapshot-state'),
    configure: (patch) => ipcRenderer.invoke('desktop:snapshot-config', {
      ...(typeof patch?.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch?.shortcut === 'string' ? { shortcut: patch.shortcut } : {}),
      ...(typeof patch?.includeAccessibility === 'boolean' ? { includeAccessibility: patch.includeAccessibility } : {}),
    }),
    capture: () => ipcRenderer.invoke('desktop:snapshot-capture'),
    onCaptured: (cb) => {
      const listener = (_e, capture) => cb(capture)
      ipcRenderer.on('desktop:snapshot-captured', listener)
      return () => ipcRenderer.removeListener('desktop:snapshot-captured', listener)
    },
    onState: (cb) => {
      const listener = (_e, state) => cb(state)
      ipcRenderer.on('desktop:snapshot-state', listener)
      return () => ipcRenderer.removeListener('desktop:snapshot-state', listener)
    },
  }),
  envs: {
    list: () => ipcRenderer.invoke('desktop:envs-list'),
    add: only('desktop:envs-add', (link, name) => ipcRenderer.invoke('desktop:envs-add', String(link ?? ''), name === undefined ? undefined : String(name))),
    switch: (id) => ipcRenderer.invoke('desktop:envs-switch', String(id)),
    remove: only('desktop:envs-remove', (id) => ipcRenderer.invoke('desktop:envs-remove', String(id))),
    rename: only('desktop:envs-rename', (id, name) => ipcRenderer.invoke('desktop:envs-rename', String(id), String(name ?? ''))),
    // "Adicionar servidor": pairs from the shell (the window stays), then one status look per server.
    pair: only('desktop:envs-pair', (link, name) => ipcRenderer.invoke('desktop:envs-pair', String(link ?? ''), name === undefined ? undefined : String(name))),
    status: only('desktop:envs-status', (id) => ipcRenderer.invoke('desktop:envs-status', String(id))),
    // A share joined from this app: the host as an environment with the guest session (from the local engine), opened now.
    openShared: only('desktop:envs-open-shared', (j) => ipcRenderer.invoke('desktop:envs-open-shared', {
      id: String(j?.id ?? ''), base: String(j?.base ?? ''), session: String(j?.session ?? ''), title: String(j?.title ?? ''), owner: String(j?.owner ?? ''),
    })),
  },
  // Invite links (openwizard://join?…) clicked anywhere: the one waiting since start, then each new one. Returns an unsubscribe.
  onJoinLink: only('desktop:join-replay', (cb) => {
    const listener = (_e, link) => cb(String(link))
    ipcRenderer.on('desktop:join-link', listener)
    ipcRenderer.send('desktop:join-replay')
    return () => ipcRenderer.removeListener('desktop:join-link', listener)
  }),
})
