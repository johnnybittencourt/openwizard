// Starts a tour in Electron from plain Node. In CI one or two steps that failed run once more, alone, in a fresh app: only a second
// failure fails the tour, and what passed alone is told on the run's page. What a slow machine does not explain is never repeated.
const path = require('node:path')
const fs = require('node:fs')
const { spawn } = require('node:child_process')

const electron = (file, env) => new Promise((done) => {
  const child = spawn(require('electron'), [file], { env, stdio: 'inherit' })
  child.on('exit', (code, signal) => {
    if (code) console.error(`[ui] a janela terminou com o código ${code} (0x${(code >>> 0).toString(16)})`)
    if (signal) console.error(`[ui] a janela foi encerrada: ${signal}`)
    done(code ?? 1)
  })
})

const MOST = 2 // more steps than this failing together have one cause, and it is not luck
/** The steps to repeat; none when a step's own wait or check is not all that failed (an error of the page, a request that left the
 *  computer, the steps after it never ran), nor when the engine left an AI open: that is the app. */
function failedSteps(report) {
  const problems = report?.problems ?? []
  const own = ([step, message]) => report.steps.some((s) => s.title === step && s.error === message) && !String(message).startsWith('as CLIs falsas não terminaram')
  const steps = [...new Set(problems.map(([step]) => step))]
  return steps.length <= MOST && problems.every(own) ? steps : []
}

/** Runs the tour and gives its exit code. `report` is the file it leaves in `out`. */
async function tour(file, out, report, run = electron) {
  // OO_SMOKE_NODE tells the shims which node runs the fake CLI.
  const base = { ...process.env, OO_SMOKE_NODE: process.versions.electron ? process.env.OO_SMOKE_NODE ?? 'node' : process.execPath }
  delete base.ELECTRON_RUN_AS_NODE
  const once = async (dir, more) => {
    const f = path.join(dir, report)
    fs.rmSync(f, { force: true }) // never the one of an earlier run
    const code = await run(file, { ...base, OPENWIZARD_UI_OUT: dir, ...more })
    return { code, report: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null }
  }
  const first = await once(out)
  if (!first.code && !first.report?.steps.length) return console.error('[ui] nenhum passo rodou'), 1
  const again = first.code && process.env.CI ? failedSteps(first.report) : []
  if (!again.length) return first.code
  const name = path.basename(file, '.cjs')
  console.log(`\n[ui] repetindo sozinhos: ${again.join(', ')}`)
  const second = await once(path.join(out, 'sozinho'), { OPENWIZARD_UI_ONLY: again.join(',') })
  const passed = again.filter((t) => second.report?.steps.some((s) => s.title === t && s.ok) && !second.report.problems.some(([s]) => s === t))
  for (const [step, message] of first.report.problems)
    console.log(`::${passed.includes(step) ? 'warning' : 'error'} title=${name} ${step}::${passed.includes(step) ? 'falhou e passou sozinho' : 'falhou duas vezes'}: ${String(message).replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`)
  if (passed.length && process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${name}: falhou e só passou na segunda vez\n\n${passed.map((t) => `- **${t}**: ${String(first.report.problems.find(([s]) => s === t)[1]).replace(/\s+/g, ' ')}`).join('\n')}\n\n`)
  const ok = passed.length === again.length && !second.report.problems.length && second.code === 0
  console.log(`[ui] ${passed.length}/${again.length} passaram sozinhos${ok ? '' : ': a volta falhou'}`)
  return ok ? 0 : second.code || 1
}

module.exports = { failedSteps, tour, launch: (...a) => void tour(...a).then((code) => process.exit(code)) }
