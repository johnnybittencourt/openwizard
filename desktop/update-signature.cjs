// Who published an update. The feed's sha512 only proves the download matches the feed; whoever can write to the download
// host writes both. So each latest*.yml carries an Ed25519 signature over its system and everything it says, made with
// a key only the owner holds (scripts/update-signing.mjs), and nothing is downloaded or installed without it.
// Used by the shell (desktop/main.cjs) and by the release scripts, so both sides sign and check the same bytes.
const crypto = require('node:crypto')
const fs = require('node:fs')
const { pipeline } = require('node:stream/promises')
const { isNewerVersion } = require('../dist/shared/release.js')

/** `reason` is one of no_key, unsigned, bad_signature, old_version, bad_file: the page has a text for each (upd.refused.*). */
class UpdateRefused extends Error {
  constructor(reason) {
    super(`update refused: ${reason}`)
    this.reason = reason
  }
}

/** The system a feed is for, by its file name (the names electron-updater asks for). */
const platformOf = (name) => (name.includes('-mac') ? 'darwin' : name.includes('-linux') ? 'linux' : 'win32')

/**
 * The signed bytes of a parsed feed: all of it (the notes are shown to people, some fields change how the installer runs)
 * and its system, or a true Windows feed served to a Linux app would put the .exe where the app was.
 */
function signedBytes({ signature: _, ...feed }, platform) {
  return Buffer.from(JSON.stringify(['openwizard-update', 1, platform, feed]))
}

const publicKey = (base64) => crypto.createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' })

/** Throws UpdateRefused unless one of `keys` signed this feed for `platform` and it is newer than `current`; returns its files' sha512. */
function checkRelease(feed, current, keys, platform) {
  if (!Array.isArray(keys) || !keys.length) throw new UpdateRefused('no_key')
  if (typeof feed?.signature !== 'string' || !feed.signature) throw new UpdateRefused('unsigned')
  // `packages` makes the library fetch a second file the signature does not cover; our builds never have it.
  if (!Array.isArray(feed.files) || !feed.files.length || feed.packages) throw new UpdateRefused('bad_signature')
  const bytes = signedBytes(feed, platform)
  const signature = Buffer.from(feed.signature, 'base64')
  if (!keys.some((k) => crypto.verify(null, bytes, publicKey(k), signature))) throw new UpdateRefused('bad_signature')
  if (!isNewerVersion(String(feed.version), current)) throw new UpdateRefused('old_version')
  return feed.files.map((f) => String(f.sha512))
}

async function sha512Of(file) {
  const hash = crypto.createHash('sha512')
  await pipeline(fs.createReadStream(file), hash)
  return hash.digest('base64')
}

/**
 * Puts the checks around an electron-updater: signature before the download, the file on disk after it, and the file again
 * right before the install. `refused(reason, version)` hears every refusal; each step answers whether to go on.
 */
function guardUpdater(updater, { keys, current, platform = process.platform, refused }) {
  updater.autoDownload = false // the library would start it before anyone looked at the signature
  const trusted = new Set()
  // A good update waits for the restart. The library keeps one file: starting on a newer one deletes it, and that download may fail.
  // The newer one is found again after the restart.
  let ready = false
  const fileOk = async (file, version) => {
    const ok = !!file && trusted.has(await sha512Of(file).catch(() => ''))
    ready = ok
    if (!ok) refused('bad_file', version)
    return ok
  }
  return {
    available(info) {
      if (ready) return false
      try {
        for (const sha of checkRelease(info, current, keys, platform)) trusted.add(sha)
        return true
      } catch (err) {
        refused(err instanceof UpdateRefused ? err.reason : 'bad_signature', String(info?.version ?? ''))
        return false
      }
    },
    downloaded: (event) => fileOk(event.downloadedFile, event.version),
    install: (version) => fileOk(updater.installerPath, version),
  }
}

module.exports = { UpdateRefused, platformOf, signedBytes, checkRelease, sha512Of, guardUpdater }
