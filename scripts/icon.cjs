// Renders ui/public/icon.svg to build/icon.png (1024 px) with Electron itself; electron-builder derives .ico/.icns from it.
// Run: npm run icon (Electron must not inherit ELECTRON_RUN_AS_NODE).
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const svg = fs.readFileSync(path.join(root, 'ui', 'public', 'icon.svg'), 'utf8')
const SIZE = 1024

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false })
    await win.loadURL('about:blank')
    const dataUrl = await win.webContents.executeJavaScript(`new Promise((ok, no) => {
      const img = new Image()
      img.onload = () => { const c = document.createElement('canvas'); c.width = c.height = ${SIZE}; c.getContext('2d').drawImage(img, 0, 0, ${SIZE}, ${SIZE}); ok(c.toDataURL('image/png')) }
      img.onerror = () => no(new Error('svg did not load'))
      img.src = ${JSON.stringify(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)}
    })`)
    fs.mkdirSync(path.join(root, 'build'), { recursive: true })
    fs.writeFileSync(path.join(root, 'build', 'icon.png'), Buffer.from(dataUrl.split(',')[1], 'base64'))
  } catch (err) {
    console.error(err)
    process.exitCode = 1
  }
  app.quit()
})
