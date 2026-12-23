// E2 live run on the owner's real Claude login: the built app (engine + UI in Electron), model haiku, level ask, tiny
// prompts, an empty temp folder holding only README.md. One conversation for every step (warm cache), a screenshot per
// step. Spends real tokens: guarded, it aborts above US$0.08 (app usage + any recording made here).
// Usage: npm run build && OPENWIZARD_LIVE=1 node scripts/live-e2.mjs [--record] [--opencode]
//   --record    first re-records claude read-tool and bash-echo (each result's total_cost_usd counts in the guard)
//   --opencode  one extra turn on OpenCode's free model (US$0)
// Output: OPENWIZARD_UI_OUT/live (default <tmpdir>/openwizard-ui-e2/live): one PNG per step and live.json.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const brand = require(path.join(root, 'shared', 'brand.json'))
const OUT = path.join(path.resolve(process.env[`${brand.envPrefix}_UI_OUT`] || path.join(os.tmpdir(), 'openwizard-ui-e2')), 'live')
const LIMIT = 0.08
const args = process.argv.slice(2)

if (process.env[`${brand.envPrefix}_LIVE`] !== '1') {
  console.error(`Gasta tokens de verdade no seu login do Claude. Rode com ${brand.envPrefix}_LIVE=1.`)
  process.exit(2)
}

// Plain Node: record if asked (costs read from the recorder's output), then relaunch under Electron.
if (!process.versions.electron) {
  let recorded = 0
  if (args.includes('--record'))
    for (const s of ['read-tool', 'bash-echo']) {
      const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'record-cli.mjs'), 'claude', s], { cwd: root, encoding: 'utf8' })
      process.stdout.write(r.stdout)
      for (const m of r.stderr.matchAll(/total_cost_usd: ([\d.]+)/g)) recorded += Number(m[1])
      if (r.status !== 0) (console.error(r.stderr), process.exit(1))
    }
  const env = { ...process.env, OO_LIVE_RECORDED: String(recorded) }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(require('electron'), [fileURLToPath(import.meta.url), ...args], { env, stdio: 'inherit' })
  child.on('exit', (code) => process.exit(code ?? 1))
} else void live() // a top-level await would hold Electron's ready event

async function live() {
  const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron')
  const { startOnSavedPort, stopEngine } = require(path.join(root, 'desktop', 'engine.cjs'))
  const { format } = await import(pathToFileURL(path.join(root, 'dist', 'shared', 'i18n', 'index.js')).href)
  const T = (k, v) => format('pt-BR', k, v)
  const P = (k) => T(k).split('{')[0].trim()
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), `${brand.id}-live-`))
  const CWD = fs.mkdtempSync(path.join(os.tmpdir(), `${brand.id}-live-cwd-`))
  fs.writeFileSync(path.join(CWD, 'README.md'), 'ok\n')
  fs.mkdirSync(OUT, { recursive: true })
  const recorded = Number(process.env.OO_LIVE_RECORDED) || 0
  const report = { steps: [], recorded, appUsd: 0, totalUsd: recorded, notes: [] }

  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('lang', 'pt-BR')
  app.setPath('userData', path.join(HOME, 'electron'))
  app.on('window-all-closed', () => {})
  await app.whenReady()
  nativeTheme.themeSource = 'dark'
  let engine = null
  let code = 1
  try {
    const started = await startOnSavedPort(path.join(root, 'dist', 'engine', 'main.js'), path.join(HOME, 'port'), {
      env: { [`${brand.envPrefix}_HOME`]: HOME } })
    engine = started.child
    const BASE = started.url
    const auth = { authorization: `Bearer ${started.token}` }
    ipcMain.handle('desktop:token', () => started.token)
    ipcMain.on('desktop:theme', () => {})
    const api = async (p, body) => (await fetch(BASE + p, body ? { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers: auth })).json()
    const cmd = async (type, payload) => {
      const r = await api('/api/commands', { id: randomUUID(), type, payload })
      if (r.receipt?.status !== 'accepted' && r.receipt?.error?.code !== 'exists') throw new Error(`${type}: ${JSON.stringify(r)}`)
      return r
    }
    const cost = async () => {
      const u = await api('/api/usage?days=1')
      report.appUsd = u.byAgent.reduce((a, x) => a + x.costUsd, 0)
      report.totalUsd = report.appUsd + recorded
      if (report.totalUsd > LIMIT) throw new Error(`limite de gasto: US$ ${report.totalUsd.toFixed(4)} > ${LIMIT}`)
      return report.totalUsd
    }
    await cost()

    const win = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, show: false, paintWhenInitiallyHidden: true,
      webPreferences: { contextIsolation: true, sandbox: true, offscreen: true, preload: path.join(root, 'desktop', 'preload.cjs') } })
    const wc = win.webContents
    await win.loadURL('about:blank')
    wc.debugger.attach('1.3')
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    const js = (c) => wc.executeJavaScript(c)
    const tid = (id) => `document.querySelector('[data-testid=${id}]')`
    const until = async (c, what, ms = 90_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (await js(c).catch(() => false)) return
      throw new Error(`tempo esgotado: ${what}`)
    }
    const shot = async (name) => {
      await sleep(400)
      wc.invalidate()
      await sleep(200)
      fs.writeFileSync(path.join(OUT, `live-${name}.png`), (await wc.capturePage(undefined, { stayHidden: true })).toPNG())
    }
    const snap = (id) => api(`/api/conversations/${encodeURIComponent(id)}`)
    const idle = async (id, ms = 120_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (!(await snap(id)).turn) return
      throw new Error('o turno não terminou')
    }
    /** Types and sends (Enter, or the Send button if Enter did not take), then waits until the turn started. */
    const type = async (s) => {
      const id = decodeURIComponent(await js('location.hash.slice(4)'))
      const before = (await snap(id)).messages.length
      await js(`${tid('composer-input')}.focus()`)
      await wc.insertText(s)
      await sleep(200)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'char', keyCode: '\r' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
      await until(`!${tid('composer-input')}.value`, 'a caixa esvaziou', 3000).catch(() => js(`${tid('send')}.click()`))
      for (const end = Date.now() + 30_000; Date.now() < end; await sleep(300)) {
        const x = await snap(id)
        if (x.turn || x.messages.length > before + 1) return
      }
      throw new Error('o turno não começou')
    }
    /** The approval card, or null when the turn ended without one. */
    const card = async (id) => {
      for (const end = Date.now() + 90_000; Date.now() < end; await sleep(300)) {
        if (await js(`!!${tid('approve')}`)) return true
        if (!(await snap(id)).turn) return null
      }
      throw new Error('nem cartão nem fim do turno')
    }
    const ONLY = process.env[`${brand.envPrefix}_LIVE_ONLY`]?.split(',') // e.g. 4-recusar-echo: re-run one step after a fix
    const step = async (name, fn) => {
      if (ONLY && !ONLY.includes(name)) return
      const t0 = Date.now()
      let error = null
      try {
        await fn()
      } catch (e) {
        error = e.message
      }
      await shot(error ? `${name}-falha` : name).catch(() => {})
      const usd = await cost()
      report.steps.push({ name, ok: !error, ms: Date.now() - t0, error, totalUsd: +usd.toFixed(5) })
      console.log(`[live] ${error ? 'FAIL' : 'ok  '} ${name} — US$ ${usd.toFixed(4)}${error ? ` — ${error}` : ''}`)
    }

    await cmd('agent.create', { agentId: 'claude', name: 'Claude', provider: 'claude', model: 'haiku', level: 'ask' })
    const conv = `live-${randomUUID().slice(0, 8)}`
    await cmd('conversation.create', { conversationId: conv, agentId: 'claude', cwd: CWD, title: 'Prova ao vivo' })
    await win.loadURL(`${BASE}/#/c/${conv}`)
    await until(`!!${tid('composer-input')}`, 'conversa aberta', 20_000)
    // The composer sends only once the login check says Claude is usable (a lone step starts before it ends).
    for (const end = Date.now() + 30_000; Date.now() < end; await sleep(300))
      if ((await api('/api/state')).providers?.some((p) => p.id === 'claude' && ['ok', 'unverified'].includes(p.status))) break

    await step('1-transmitir', async () => {
      await type('Responda só: ok.')
      await until(`[...document.querySelectorAll('[data-testid=msg-agent]')].some((e) => /ok/i.test(e.innerText))`, 'resposta "ok"')
      await idle(conv)
    })
    await step('2-ler-readme', async () => {
      await type('Leia o README.md e diga a primeira palavra.')
      while (await card(conv)) (report.notes.push('O Read pediu aprovação no nível ask (aprovado).'), await js(`${tid('approve')}.click()`), await sleep(1000))
      await idle(conv)
      await until(`!!${tid('fold')} || !!${tid('tool-row')}`, 'linha da ferramenta ou dobra')
    })
    await step('3-aprovar-echo', async () => {
      await type('Rode no terminal: echo oi')
      const asked = await card(conv)
      if (!asked) report.notes.push('echo oi rodou sem cartão: as configurações do Claude já permitem echo.')
      else await js(`${tid('approve')}.click()`)
      await idle(conv)
      await until(`!${tid('fold')} || ${tid('fold')}.getAttribute('aria-expanded') === 'true' || (${tid('fold')}.click(), false)`, 'abrir a dobra')
      if (asked) await until(`document.body.innerText.includes(${JSON.stringify(P('card.approved'))})`, '"Aprovado por você"', 10_000)
    })
    await step('4-recusar-echo', async () => {
      await type('Rode no terminal exatamente: echo tchau > saida.txt')
      if (!(await card(conv))) return void report.notes.push('echo tchau rodou sem cartão: nada a recusar.')
      await until(`[...document.querySelectorAll('[data-testid=tool-row]')].some((e) => e.innerText.includes(${JSON.stringify(T('tool.waiting'))}))`,
        'linha "Esperando aprovação" enquanto o cartão espera', 5000)
      await js(`${tid('deny')}.click()`)
      await until(`!!${tid('deny-note')}`, 'campo do motivo', 5000)
      await js(`${tid('deny-note')}.focus()`)
      await wc.insertText('não precisa')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
      await sleep(1500)
      while (await card(conv)) // the model may ask for something else next (a Glob): refuse that too
        report.notes.push('Depois da recusa o modelo pediu outra ferramenta (recusada).'), await js(`${tid('deny')}.click()`), await sleep(300),
        await js(`${tid('deny')}.click()`), await sleep(1500)
      await idle(conv)
      await until(`!${tid('fold')} || ${tid('fold')}.getAttribute('aria-expanded') === 'true' || (${tid('fold')}.click(), false)`, 'abrir a dobra')
      await until(`document.body.innerText.includes(${JSON.stringify(T('tool.denied'))})`, '"Recusado por você"', 10_000)
      await until(`[...document.querySelectorAll('[data-testid=tool-row]')].some((e) => e.innerText.includes(${JSON.stringify(T('tool.notRun'))}))`,
        'linha "Não executou"', 5000)
      const s = await snap(conv)
      const last = s.messages.filter((m) => m.author === 'agent').at(-1)
      const row = await js(`document.querySelector('[data-testid=conv-row][aria-current=page]')?.innerText ?? ''`)
      if (last && !row.replace(/\s+/g, ' ').includes(last.text.replace(/[`*#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 12)))
        throw new Error(`prévia parada: "${row}" vs "${last.text.slice(0, 40)}"`)
    })
    await step('5-parar', async () => {
      await type('Conte de 1 a 300, um por linha.')
      await until(`!!${tid('stop')}`, 'botão Parar')
      await sleep(2000)
      await js(`${tid('stop')}.click()`)
      await idle(conv)
      const t = (await snap(conv)).turns?.at(-1)
      if (t && t.state !== 'interrupted') throw new Error(`turno ${t.state}, esperado interrupted`)
      await until(`document.body.innerText.includes(${JSON.stringify(T('tl.stoppedHere'))}) || document.body.innerText.includes(${JSON.stringify(P('tl.stoppedAfter'))})`, '"Você parou"', 10_000)
    })
    await step('6-apagar-desfazer', async () => {
      const n = await js(`document.querySelectorAll('[data-testid=msg-person]').length`)
      await js(`[...document.querySelectorAll('[data-testid=msg-person]')].at(-1).querySelector('[data-testid=msg-delete]').click()`)
      await until(`document.querySelectorAll('[data-testid=msg-person]').length === ${n - 1}`, 'mensagem apagada', 5000)
      await shot('6-apagada')
      await js(`${tid('toast-undo')}.click()`)
      await until(`document.querySelectorAll('[data-testid=msg-person]').length === ${n}`, 'Desfazer trouxe de volta', 5000)
    })
    if (args.includes('--opencode'))
      await step('7-opencode-gratis', async () => {
        await cmd('agent.create', { agentId: 'opencode', name: 'OpenCode', provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free', level: 'ask' })
        const oc = `live-oc-${randomUUID().slice(0, 8)}`
        await cmd('conversation.create', { conversationId: oc, agentId: 'opencode', cwd: CWD })
        await js(`location.hash = '#/c/${oc}'`)
        await until(`!!${tid('composer-input')}`, 'conversa do OpenCode')
        await type('Responda só: ok.')
        await idle(oc)
        await until(`!!document.querySelector('[data-testid=msg-agent]')`, 'resposta do OpenCode')
      })
    code = report.steps.every((s) => s.ok) ? 0 : 1
    win.destroy()
  } catch (e) {
    console.error(`[live] parou: ${e.message}`)
  } finally {
    await stopEngine(engine)
    fs.writeFileSync(path.join(OUT, 'live.json'), JSON.stringify(report, null, 2))
    for (const n of report.notes) console.log(`[live] nota: ${n}`)
    console.log(`[live] capturas em ${OUT}`)
    console.log(`[live] gasto total: US$ ${report.totalUsd.toFixed(4)} (app ${report.appUsd.toFixed(4)} + gravações ${recorded.toFixed(4)})`)
    for (const d of [HOME, CWD])
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {} // Chromium may still hold its profile on Windows; it is a temp dir
    app.exit(code)
  }
}
