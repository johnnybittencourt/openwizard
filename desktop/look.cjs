const { BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

// The agent's look at a page (engine/browse.ts asks over IPC): a hidden window on Electron's own Chromium, no extra
// browser. Its own sandboxed session, no preload; text, console errors and a screenshot file come back.
async function lookAt({ url, outDir, settleMs = 800 }) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || typeof outDir !== 'string') return { error: 'only http(s) pages' }
  const view = new BrowserWindow({ show: false, width: 1280, height: 800, paintWhenInitiallyHidden: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'persist:look', backgroundThrottling: false } })
  const errors = []
  view.webContents.on('console-message', (e) => e.level === 'error' && errors.push(String(e.message).slice(0, 500)))
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  try {
    await Promise.race([view.loadURL(url).catch(() => {}), new Promise((r) => setTimeout(r, 15000))])
    await new Promise((r) => setTimeout(r, settleMs))
    const page = await view.webContents.executeJavaScript('({ title: document.title, url: location.href, text: document.body ? document.body.innerText : "" })')
    const png = (await view.webContents.capturePage()).toPNG()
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
