// The floating preview window's only bridge: frames of the panel page, nothing it can send back.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('pip', {
  onFrame: (cb) => void ipcRenderer.on('pip:frame', (_e, data) => typeof data === 'string' && cb(data)),
})
