const { BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { normalizeBrowserSite } = require('../dist/shared/browserControl.js')

// The agent's look at a page (engine/browse.ts asks over IPC): a hidden window on Electron's own Chromium, no extra
// browser. Its own sandboxed session, no preload; text, console errors and a screenshot file come back. `site` is what was
// approved: a page that leaves it is stopped before the other site gets a request, and { redirect } says where it was going.
async function lookAt({ url, site, outDir, settleMs = 800 }) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || typeof outDir !== 'string') return { error: 'only http(s) pages' }
  if (!site || normalizeBrowserSite(url) !== site) return { error: 'this address was not approved' }
  const view = new BrowserWindow({ show: false, width: 1280, height: 800, paintWhenInitiallyHidden: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'persist:look', backgroundThrottling: false } })
  const errors = []
  view.webContents.on('console-message', (e) => e.level === 'error' && errors.push(String(e.message).slice(0, 500)))
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  let redirect = null
  let leave
  const left = new Promise((r) => (leave = r))
  const guard = (e) => {
    if (!e.isMainFrame || normalizeBrowserSite(e.url) === site) return
    e.preventDefault()
    if (/^https?:/i.test(e.url)) redirect ??= e.url
    leave()
  }
  view.webContents.on('will-navigate', guard)
  view.webContents.on('will-redirect', guard)
  view.webContents.session.removeAllListeners('will-download').on('will-download', (e) => e.preventDefault()) // nobody sees this window
  try {
    await Promise.race([left, view.loadURL(url).catch(() => {}), new Promise((r) => setTimeout(r, 15000))])
    await Promise.race([left, new Promise((r) => setTimeout(r, settleMs))])
    if (redirect) return { redirect }
    if (!view.webContents.getURL()) return { error: 'this address did not open a page' }
    const read = async () => [await view.webContents.executeJavaScript('({ title: document.title, url: location.href, text: document.body ? document.body.innerText : "" })'),
      (await view.webContents.capturePage()).toPNG()]
    const seen = await Promise.race([read(), new Promise((r) => setTimeout(r, 10000))])
    if (!seen) return { error: 'the page did not answer in time' }
    const [page, png] = seen
    // Whatever moved the window past the guards: nothing of another site is handed over.
    if (normalizeBrowserSite(view.webContents.getURL()) !== site) return { error: 'the page left the approved site' }
    fs.mkdirSync(outDir, { recursive: true })
    const screenshot = path.join(outDir, `pagina-${Date.now()}.png`)
    fs.writeFileSync(screenshot, png)
    return { url: page.url, title: page.title, text: String(page.text).slice(0, 20000), screenshot, errors: [...new Set(errors)].slice(0, 30) }
  } catch (err) {
    return { error: String(err?.message ?? err) }
  } finally {
    view.destroy()
  }
}

module.exports = { lookAt }
