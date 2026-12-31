// Keep-awake ("Não dormir"): 'work' (only while the engine has active work), 'always', or 'off'. Electron's own blocker holds it.
// Windows holds the screen too: computers with modern standby sleep once the screen turns off, and ignore the
// 'prevent-app-suspension' kind. macOS and Linux stay awake with the screen off. Locking and closing the lid stay the system's.
const fs = require('node:fs')
const { createAwake, isAwakeMode, wantsAwake } = require('../dist/shared/awake.js')

/** `file` keeps the mode; `tell(state)` runs on every change. Nothing is held before start(). */
function keepAwake({ blocker, file, tell, platform = process.platform }) {
  const screen = platform === 'win32'
  const awake = createAwake(blocker, screen ? 'prevent-display-sleep' : 'prevent-app-suspension')
  let mode = 'work'
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (isAwakeMode(saved?.mode)) mode = saved.mode
  } catch {
    // first run
  }
  let busy = false
  let ready = false
  let quitting = false
  let last = ''
  const wanted = () => ready && wantsAwake(mode, busy, quitting)
  const state = () => ({ mode, wanted: wanted(), active: awake.active, screen })
  function apply(renew = false) {
    awake.want(wanted(), renew)
    const next = state()
    if (JSON.stringify(next) === last) return
    last = JSON.stringify(next)
    tell(next)
  }
  return {
    state,
    /** Once the app is ready. */
    start(powerMonitor) {
      ready = true
      for (const e of ['resume', 'unlock-screen']) powerMonitor.on(e, () => apply(true))
      apply()
    },
    /** Choosing the mode it is already in asks the system again. */
    set(next) {
      if (!isAwakeMode(next)) return
      if (next !== mode) fs.writeFile(file, JSON.stringify({ mode: next }), () => {})
      mode = next
      apply()
    },
    busy(on) {
      busy = on
      apply()
    },
    quit() {
      quitting = true
      apply()
    },
  }
}

module.exports = { keepAwake }
