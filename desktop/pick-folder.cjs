// The system's folder window. Without a starting place Electron always opens it in Downloads, so the last one used is kept in `file`.
const fs = require('node:fs')
const path = require('node:path')

const folderPicker = (show, file) => async () => {
  let last
  try {
    last = fs.readFileSync(file, 'utf8')
  } catch {
    // first time
  }
  const picked = (await show({ properties: ['openDirectory', 'createDirectory'], ...(last && fs.existsSync(last) && { defaultPath: last }) })).filePaths[0]
  if (!picked) return null
  try {
    fs.writeFileSync(file, path.dirname(picked))
  } catch {
    // it opens in Downloads next time
  }
  return picked
}

module.exports = { folderPicker }
