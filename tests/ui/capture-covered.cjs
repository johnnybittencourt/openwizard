// The panel page is still pictured while the app window is minimized or covered or the panel is closed, the picture is of now, and the window goes back to
// drawing nothing. In real Electron: npx electron tests/ui/capture-covered.cjs
const { app, BrowserWindow, nativeImage } = require('electron')
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert')
const { attachBrowserGuest, runBrowserCdp } = require('../../desktop/browserCdp.cjs')
app.setPath('userData', path.join(os.tmpdir(), 'capture-check-' + process.pid))
app.on('window-all-closed', () => {})
setTimeout(() => { console.log('watchdog'); app.exit(2) }, 110_000)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const page = (body) => 'data:text/html,' + encodeURIComponent(`<body style="margin:0;background:#0a0">${body}`)

async function check(how) {
  const win = new BrowserWindow({ x: 100, y: 100, width: 800, height: 600, show: false, alwaysOnTop: true, webPreferences: { sandbox: true, contextIsolation: true, webviewTag: true } })
  const attached = new Promise((r) => win.webContents.once('did-attach-webview', (_e, v) => r(v)))
  win.showInactive()
  const css = ['panel', 'browser'].map((f) => fs.readFileSync(path.join(__dirname, `../../ui/src/${f}.css`), 'utf8')).join('')
  const guest = (style) => `<webview src="${page('')}" style="${style}"></webview>`
  await win.loadURL(page(how === 'closed' ? `<style>${css}</style><div class="panel-bg">${guest('width:440px;height:500px')}</div>`
    : how === 'tab behind' ? `<style>${css}</style><div class="br" data-off>${guest('width:400px;height:500px')}</div>` : guest('position:absolute;inset:40px')))
  const view = await attached
  attachBrowserGuest(view)
  await sleep(1000) // on top until here: a window covered since it opened has never drawn, another case
  win.setAlwaysOnTop(false)
  const parked = how === 'closed' || how === 'tab behind'
  let cover
  if (how === 'minimized') win.minimize()
  else if (!parked) {
    cover = new BrowserWindow({ x: 50, y: 50, width: 950, height: 750, show: false, alwaysOnTop: true, backgroundColor: '#333333' })
    await cover.loadURL(page(''))
    cover.showInactive()
  }
  try {
    const host = (js) => win.webContents.executeJavaScript(js)
    for (let i = 0; !parked && i < 40 && (await host('document.visibilityState')) !== 'hidden'; i++) {
      cover?.setBounds({ x: 50 - (i % 2), y: 50, width: 950, height: 750 }) // a moved window makes Windows' covering be looked at again
      await sleep(250)
    }
    if (!parked && (await host('document.visibilityState')) !== 'hidden') return how === 'covered' ? 'skip: this system did not report the window as covered' : assert.fail('the window never went hidden')
    await sleep(3000) // Chromium lets go of the last picture a moment later
    for (const [color, rgb] of [['#0000ff', '0,0,255'], ['#ff0000', '255,0,0'], ['#ffff00', '255,255,0'], ['#ffffff', '255,255,255'], ['#ff00ff', '255,0,255'], ['#00ffff', '0,255,255']]) {
      await view.mainFrame.executeJavaScript(`void (document.body.style.background = '${color}')`)
      const r = await Promise.race([runBrowserCdp(view, { op: 'screenshot' }), sleep(8000).then(() => ({ error: 'no answer in 8 s' }))])
      assert.ok(r.ok, r.error)
      const img = nativeImage.createFromBuffer(Buffer.from(r.data.imageBase64, 'base64')), { width, height } = img.getSize()
      const [b, g, red] = img.toBitmap().subarray(((height >> 1) * width + (width >> 1)) * 4)
      assert.equal(`${red},${g},${b}`, rgb)
    }
    if (parked) {
      await sleep(200)
      assert.ok(await host(`document.querySelector('webview').getBoundingClientRect().right < 0`), 'the browser stayed in the window')
      return 'ok'
    }
    await host('n = 0, (function f() { n++; requestAnimationFrame(f) })()')
    await sleep(500)
    const before = await host('n')
    await sleep(1000)
    assert.equal(await host('n'), before, 'the window kept drawing')
    assert.equal(win.isMinimized(), how === 'minimized')
    assert.ok(!win.isFocused())
    return 'ok'
  } finally {
    win.destroy()
    cover?.destroy()
  }
}

app.whenReady().then(async () => {
  let bad = 0
  for (const how of ['closed', 'tab behind', 'minimized', 'covered']) console.log(how, await check(how).catch((err) => (bad++, `FAIL ${err.message}`)))
  app.exit(bad ? 1 : 0)
})
