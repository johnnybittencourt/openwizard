// macOS updater. The app is signed ad hoc (no developer account), and the system's own updater only accepts a build
// signed by the same identity as the running one, so it refuses every update. This keeps the library's feed
// (latest-mac.yml on the generic host), download and sha512 check, and does the last step itself with mac-update.sh:
// unpack the zip beside the app, wait for it to exit, swap the folders, reopen.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { BaseUpdater } = require('electron-updater')
const { macBundleOf, macZipFor } = require('../dist/shared/release.js')

// Read from the package (the shell cannot run a file inside the app archive) and passed to sh -c.
const SCRIPT = fs.readFileSync(path.join(__dirname, 'mac-update.sh'), 'utf8')

class MacZipUpdater extends BaseUpdater {
  /** False when the app runs from a disk image, a translocated copy or a folder this user cannot write. */
  canInstallHere() {
    const bundle = macBundleOf(process.execPath)
    if (!bundle) return false
    try {
      fs.accessSync(path.dirname(bundle), fs.constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  doDownloadUpdate(options) {
    const { provider, info } = options.updateInfoAndProvider
    // An Intel copy running translated on Apple Silicon moves to the native build.
    const arch = require('electron').app.runningUnderARM64Translation ? 'arm64' : process.arch
    const fileInfo = macZipFor(provider.resolveFiles(info), arch)
    if (!fileInfo) throw new Error(`latest-mac.yml lists no zip for ${arch}`)
    return this.executeDownload({
      fileExtension: 'zip',
      fileInfo,
      downloadUpdateOptions: options,
      task: (file, downloadOptions) => this.httpExecutor.download(fileInfo.url, file, downloadOptions),
    })
  }

  doInstall(options) {
    const zip = this.installerPath
    const bundle = macBundleOf(process.execPath)
    if (!zip || !bundle || !this.canInstallHere()) throw new Error('this copy of the app cannot replace itself (open it from Applications)')
    const log = fs.openSync(path.join(path.dirname(zip), 'install.log'), 'a')
    spawn('/bin/sh', ['-c', SCRIPT, 'mac-update', bundle, zip, String(process.pid), options.isForceRunAfter ? '1' : '0'], {
      detached: true,
      stdio: ['ignore', log, log],
    }).unref()
    return true
  }
}

module.exports = { MacZipUpdater }
