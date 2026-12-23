// Windows keep-awake: a small hidden helper process holds SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
// and re-asserts it every 50 seconds, so idle sleep never comes while the screen may still turn off. It prints "held"
// each time the call succeeded. Killing it (or the app going away) drops the request: Windows ties it to the process.
// Chromium's 'prevent-app-suspension' blocker is an execution request, which modern standby PCs ignore for idle sleep.
const { spawn } = require('node:child_process')
const path = require('node:path')

const ES_CONTINUOUS_SYSTEM_REQUIRED = 0x80000001
const TICK_SECONDS = 50
const RETRY_MS = 60_000
const MAX_FAILED_STARTS = 3

const script = (parentPid) => `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace OpenWizardAwake -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
$parent = Get-Process -Id ${parentPid}
while (-not $parent.HasExited) {
  $prev = [OpenWizardAwake.Power]::SetThreadExecutionState([uint32]${ES_CONTINUOUS_SYSTEM_REQUIRED})
  if ($prev -ne 0) { [Console]::Out.WriteLine('held') } else { [Console]::Out.WriteLine('fail') }
  [Console]::Out.Flush()
  Start-Sleep -Seconds ${TICK_SECONDS}
}
`

const powershell = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

/** An AwakeHolder (shared/awake.ts) for Windows. A helper that dies unexpectedly is started again after a minute. */
function windowsAwakeHolder(report) {
  let child = null
  let timer = null
  let released = false
  let failedStarts = 0
  const run = () => {
    timer = null
    let confirmed = false
    const encoded = Buffer.from(script(process.pid), 'utf16le').toString('base64')
    const c = spawn(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    child = c
    let buf = ''
    c.stdout.setEncoding('utf8')
    c.stdout.on('data', (d) => {
      buf += d
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (line === 'held') {
          confirmed = true
          failedStarts = 0
          report(true)
        } else if (line === 'fail') report(false)
      }
    })
    const gone = () => {
      if (child !== c) return
      child = null
      report(false)
      if (released) return
      // ponytail: gives up after 3 starts that never held (no PowerShell, policy block); toggling the mode tries again.
      if (!confirmed && ++failedStarts >= MAX_FAILED_STARTS) return
      timer = setTimeout(run, RETRY_MS)
    }
    c.on('error', gone)
    c.on('exit', gone)
  }
  run()
  return () => {
    released = true
    if (timer) clearTimeout(timer)
    timer = null
    const c = child
    child = null
    if (c && c.exitCode === null && c.signalCode === null) c.kill()
  }
}

module.exports = { windowsAwakeHolder }
