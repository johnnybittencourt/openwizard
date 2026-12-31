// UI walkthrough: the built engine and UI in Electron. E0: theme (dark, light, following the system without reload),
// language, reduced motion, the Appearance settings and narrow widths. E1: untested-version and recovery bands, the rest
// line with "Voltar agora" and the providers list, on a seeded data dir and a fake claude on PATH (no real CLI turn).
// A screenshot per step. Fails on any step
// error, console error, uncaught exception, CSP violation, HTTP >= 400 or request leaving the engine's origin.
// Usage: npm run test:ui (or, after `npm run build`: node tests/ui/smoke.cjs). Output: OPENWIZARD_UI_OUT or <tmpdir>/openwizard-ui-e0.
// A closed stdout/stderr (parent gone) must not pop an EPIPE error dialog.
for (const s of [process.stdout, process.stderr]) s?.on?.('error', () => {})
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

process.env.OW_ONLY_FAKE_CLIS = '1' // never run, install or sign in to a real AI on the machine that runs the tour
const root = path.join(__dirname, '..', '..')
const OUT = path.resolve(process.env.OPENWIZARD_UI_OUT || path.join(os.tmpdir(), 'openwizard-ui-e0'))

// Started from plain Node (npm script, or an editor terminal exporting ELECTRON_RUN_AS_NODE): relaunch under Electron.
if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  require('./launch.cjs').launch(__filename, OUT, 'report.json')
  return
}

const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron')
const { startOnSavedPort, stopEngine } = require(path.join(root, 'desktop', 'engine.cjs'))
const brand = require(path.join(root, 'shared', 'brand.json'))
const version = require(path.join(root, 'package.json')).version

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// A claude on PATH that only answers --version, with a version the app has no recording of.
function fakeClaudePath() {
  const dir = path.join(HOME, 'fake-bin')
  fs.mkdirSync(dir, { recursive: true })
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'fake-claude.js'), "const v = process.argv.includes('--version'); console.log(v ? '9.9.9 (Claude Code)' : 'fake'); process.exit(v ? 0 : 1)\n")
    fs.writeFileSync(path.join(dir, 'claude.cmd'), '@"%~dp0\\fake-claude.js" %*\r\n')
  } else {
    fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && echo "9.9.9 (Claude Code)" && exit 0\nexit 1\n', { mode: 0o755 })
  }
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  return { [key]: dir }
}

// What a crash leaves behind: an acked running turn, plus a provider rest. Continuing cut turns is off, so nothing spawns.
async function seedE1() {
  const { openDb } = await import(require('node:url').pathToFileURL(path.join(root, 'dist', 'engine', 'db.js')).href)
  const db = openDb(path.join(HOME, 'engine.db'))
  const now = Date.now()
  const run = (sql, ...p) => db.prepare(sql).run(...p)
  run(`INSERT OR REPLACE INTO kv (key, value) VALUES ('settings', ?)`, JSON.stringify({ continueCutTurns: false, idleCloseMs: 600000, attentionTtlMs: 600000, handoffBudget: 16000 }))
  run(`INSERT INTO agents (id, name, provider, model, created_at) VALUES ('e1-a', 'Ana', 'claude', 'sonnet', ?)`, now)
  run(`INSERT INTO conversations (id, agent_id, cwd, created_at) VALUES ('e1-c', 'e1-a', ?, ?)`, HOME, now)
  run(`INSERT INTO messages (id, conversation_id, author, text, created_at) VALUES ('e1-m', 'e1-c', 'person', 'oi', ?)`, now)
  run(`INSERT INTO sessions (id, conversation_id, agent_id, provider, provider_session_id, started, model, system_prompt, instructions_seen, created_at)
    VALUES ('e1-s', 'e1-c', 'e1-a', 'claude', ?, 1, 'sonnet', '', '', ?)`, require('node:crypto').randomUUID(), now)
  run(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, turn_id, created_at, updated_at)
    VALUES ('e1-d', 'e1-m', 'e1-c', 'e1-a', 'e1-c:e1-a', 'person', 'e1-d', 'running', 'e1-t', ?, ?)`, now, now)
  run(`INSERT INTO turns (id, delivery_id, lane, agent_id, conversation_id, session_id, provider, model, kind, level, state, written_at, acked_at, created_at)
    VALUES ('e1-t', 'e1-d', 'e1-c:e1-a', 'e1-a', 'e1-c', 'e1-s', 'claude', 'sonnet', 'normal', 'ask', 'running', ?, ?, ?)`, now, now, now)
  run(`INSERT INTO sends (delivery_id, session_id, turn_id, at) VALUES ('e1-d', 'e1-s', 'e1-t', ?)`, now)
  run(`INSERT OR REPLACE INTO rests (provider, model, reason, until, at) VALUES ('claude', '', 'limit', ?, ?)`, now + 2 * 3_600_000, now)
  db.close()
}
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), `${brand.id}-e0-`))
const W = 1440
const H = 900

// Before any page script: CSP violations become console errors, which the run collects.
const PRELUDE = `try { location.hash.includes('boas-vindas') || localStorage.setItem('openwizard.onboarded', '1'); location.hash.includes('boas-vindas') || localStorage.setItem('openwizard.whatsNew.seen', '${require('../../package.json').version}'); localStorage.getItem('openwizard.starPrompt.v1') || localStorage.setItem('openwizard.starPrompt.v1', '{"neverShow":true}') } catch {} document.addEventListener('securitypolicyviolation', (e) => console.error('CSP ' + e.violatedDirective + ' bloqueou ' + (e.blockedURI || 'inline')))`

const problems = [] // [step, message]: any entry fails the run
const steps = []
let current = 'boot'
let navigations = 0 // full document loads; hash changes do not count
const themeCalls = [] // what the page sent through window.desktop.setTheme

app.disableHardwareAcceleration()
// The UI may follow the system language: pin it so the run is the same on any machine.
app.commandLine.appendSwitch('lang', 'pt-BR')
app.setPath('userData', path.join(HOME, 'electron'))

// Without a listener Electron quits with 0 as soon as the window goes, before finish() sets the real exit code.
app.on('window-all-closed', () => {})
app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true })
  for (const f of fs.readdirSync(OUT)) if (/^e0-.*\.png$|^engine\.log$|^report\.json$/.test(f)) fs.rmSync(path.join(OUT, f), { force: true })
  const log = fs.createWriteStream(path.join(OUT, 'engine.log'))
  let engine = null
  const finish = async (code) => {
    await stopEngine(engine)
    log.end()
    try {
      fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // Chromium may still hold the profile on Windows; it is a temp dir
    }
    // app.exit: app.quit() ends with 0 whatever process.exitCode says.
    app.exit(code)
  }
  // A hung step must still end the run (and the engine), in CI too.
  const watchdog = setTimeout(() => {
    console.error(`[ui] FALHA: passou de 15 min no passo ${current}`)
    void finish(1)
  }, 900_000)
  let BASE
  let TOKEN // the running engine's API token, handed to the page like the desktop shell does (ADR-039)
  const tokens = []
  let output = ''
  // Started like the desktop shell does: on the port saved in the data dir, so the origin survives a restart.
  const portFile = path.join(HOME, 'port')
  const startApp = async (env = {}) => {
    const started = await startOnSavedPort(path.join(root, 'dist', 'engine', 'main.js'), portFile, {
      // The previous app's data on this machine must never show up in a tour: point the importer at an empty folder.
      env: { [`${brand.envPrefix}_HOME`]: HOME, ...env, OPENWIZARD_IMPORT_FROM: path.join(HOME, 'no-previous-app') },
      onOutput: (d) => (log.write(d), (output += d)),
    })
    engine = started.child
    tokens.push((TOKEN = started.token))
    return started.url
  }
  try {
    BASE = await startApp()
  } catch (err) {
    console.error(`[ui] o motor não subiu (rodou "npm run build"?): ${err.message}\n${err.detail ?? ''}`)
    return finish(1)
  }
  console.log(`[ui] motor em ${BASE}, home ${HOME}`)

  ipcMain.on('desktop:access', (e) => { e.returnValue = require('../../desktop/access.cjs').channelsFor('local') })
  ipcMain.on('desktop:theme', (_e, source) => themeCalls.push(source))
  ipcMain.handle('desktop:token', () => TOKEN)
  const { chordToAccelerator, DEFAULT_SNAPSHOT_SHORTCUT, formatSnapShotFilename } = require(path.join(root, 'dist', 'shared', 'snapshots.js'))
  const snapCfg = { enabled: false, shortcut: DEFAULT_SNAPSHOT_SHORTCUT, includeAccessibility: false }
  const snapState = () => {
    const acc = snapCfg.enabled ? chordToAccelerator(snapCfg.shortcut) : null
    return {
      enabled: snapCfg.enabled,
      shortcut: snapCfg.shortcut,
      accelerator: acc,
      registered: snapCfg.enabled && !!acc,
      error: snapCfg.enabled && !acc ? 'invalid_shortcut' : null,
      platform: process.platform,
    }
  }
  ipcMain.handle('desktop:snapshot-state', () => snapState())
  ipcMain.handle('desktop:snapshot-config', (e, patch) => {
    if (patch && typeof patch === 'object') {
      if (typeof patch.enabled === 'boolean') snapCfg.enabled = patch.enabled
      if (typeof patch.shortcut === 'string') snapCfg.shortcut = patch.shortcut
      if (typeof patch.includeAccessibility === 'boolean') snapCfg.includeAccessibility = patch.includeAccessibility
    }
    const next = snapState()
    e.sender.send('desktop:snapshot-state', next)
    return next
  })
  ipcMain.handle('desktop:snapshot-capture', (e) => {
    const now = Date.now()
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const capture = {
      id: require('node:crypto').randomUUID(),
      dataUrl: `data:image/png;base64,${png}`,
      name: formatSnapShotFilename(now, 'Screen'),
      mimeType: 'image/png',
      width: 1,
      height: 1,
      sourceName: 'Screen',
      capturedAt: now,
      ...(snapCfg.includeAccessibility ? { accessibilityText: 'Screen (1×1)' } : {}),
    }
    e.sender.send('desktop:snapshot-captured', capture)
    return { ok: true, capture }
  })
  const auth = () => ({ headers: { authorization: `Bearer ${TOKEN}` } })
  nativeTheme.themeSource = 'dark'
  const win = new BrowserWindow({
    width: W,
    height: H,
    useContentSize: true,
    show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true, preload: path.join(root, 'desktop', 'preload.cjs') },
  })
  const wc = win.webContents
  const ses = wc.session
  wc.on('console-message', (e) => e.level === 'error' && problems.push([current, `console.error: ${String(e.message).slice(0, 400)}`]))
  wc.on('preload-error', (_e, _p, err) => problems.push([current, `preload: ${err.message}`]))
  wc.on('render-process-gone', (_e, d) => problems.push([current, `renderer caiu: ${d.reason}`]))
  wc.on('did-navigate', () => navigations++)
  wc.setWindowOpenHandler(({ url }) => (problems.push([current, `window.open: ${url}`]), { action: 'deny' }))
  // Local-first: nothing leaves the engine's origin (fonts and icons are bundled).
  ses.webRequest.onBeforeRequest((d, cb) => {
    const own = d.url.startsWith(`${BASE}/`) || /^(data|blob|devtools|chrome-extension):/.test(d.url)
    if (!own) problems.push([current, `requisição externa: ${d.url}`])
    cb({ cancel: !own })
  })
  ses.webRequest.onCompleted((d) => d.statusCode >= 400 && !(current === 'sem-token' && d.statusCode === 401) && problems.push([current, `HTTP ${d.statusCode} ${d.method} ${d.url.replace(BASE, '')}`]))
  // ERR_CACHE_MISS: Chromium first asks its cache for a web font, then fetches it (the Geist check proves it arrives).
  // The event stream never completes: Chromium reports it as ERR_FAILED whenever a reload or close() tears it down.
  // A refused stream still shows up, as an HTTP status above.
  // ERR_NETWORK_IO_SUSPENDED: the OS signalled sleep and Chromium cut open requests; the page reconnects with Last-Event-ID.
  // ERR_FAILED once the answer had begun: the page gave the request up while its body arrived (see smoke-e3.cjs).
  const began = new Set()
  ses.webRequest.onResponseStarted((d) => began.add(d.id))
  const torn = (d) => (d.error === 'net::ERR_FAILED' && began.has(d.id))
    || (['net::ERR_FAILED', 'net::ERR_NETWORK_IO_SUSPENDED', 'net::ERR_NETWORK_CHANGED'].includes(d.error) && new URL(d.url).pathname === '/api/events')
  ses.webRequest.onErrorOccurred((d) => !['net::ERR_ABORTED', 'net::ERR_CACHE_MISS'].includes(d.error) && !torn(d) && problems.push([current, `${d.error} ${d.method} ${d.url.replace(BASE, '')}`]))
  // DevTools protocol needs a live page; the prelude then runs first in every later document.
  await win.loadURL('about:blank')
  wc.debugger.attach('1.3')
  await wc.debugger.sendCommand('Page.enable') // without it the prelude never runs
  await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: PRELUDE })
  const media = (features) => wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features })

  const js = (code) => wc.executeJavaScript(code)
  const until = async (code, what, ms = 10_000) => {
    if (process.env.CI) ms *= 3 // shared runners are slow; a passing check still returns at once
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await js(code).catch(() => false)) return
    throw new Error(`tempo esgotado (${ms} ms): ${what}`)
  }
  const ok = (cond, msg) => {
    if (!cond) throw new Error(msg)
  }
  const tid = (id) => `document.querySelector('[data-testid=${id}]')`
  const visible = (id) => js(`(() => { const e = ${tid(id)}; if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' })()`)
  const html = () => js(`(({ lang, dataset: d }) => ({ lang, theme: d.theme, source: d.themeSource, motion: d.motion }))(document.documentElement)`)
  const expectHtml = async (want, what) => {
    let h
    for (const end = Date.now() + 3000; Date.now() < end; await sleep(100)) {
      h = await html()
      if (Object.entries(want).every(([k, v]) => h[k] === v)) return
    }
    throw new Error(`${what}: <html> ${JSON.stringify(h)}, esperado ${JSON.stringify(want)}`)
  }
  const stored = (k) => js(`localStorage.getItem(${JSON.stringify(`${brand.id}.${k}`)})`)
  const store = (k, v) => js(`localStorage.setItem(${JSON.stringify(`${brand.id}.${k}`)}, ${JSON.stringify(v)})`)
  const click = async (id) => ok(await js(`(() => { const e = ${tid(id)}; e?.click(); return !!e })()`), `não achei [data-testid=${id}]`)
  const checked = (id) => js(`${tid(id)}?.checked === true`)
  const reload = async (ready = 'shell') => {
    const loaded = new Promise((r) => wc.once('did-finish-load', r))
    wc.reload()
    await loaded
    await until(`!!${tid(ready)}`, `[data-testid=${ready}] após recarregar`)
  }
  const go = async (hash, ready) => {
    await js(`location.hash = ${JSON.stringify(hash)}`)
    await until(`!!${tid(ready)}`, `[data-testid=${ready}] em ${hash}`)
  }
  // Survives only if the page was not reloaded.
  const mark = () => js(`window.__e0 = ${Date.now()}`)
  const marked = async (what) => {
    ok(await js('!!window.__e0'), `${what}: a página recarregou`)
  }
  // Effective background (first non-transparent ancestor) and its relative luminance.
  const bg = (id) => js(`(() => { for (let e = ${tid(id)}; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (!/rgba\\(.*, 0\\)|transparent/.test(c)) { const [r, g, b] = c.match(/\\d+(\\.\\d+)?/g).map(Number); return { c, l: (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 } } } return { c: 'none', l: 1 } })()`)
  const looks = async (theme) => {
    const { c, l } = await bg('conversation')
    ok(theme === 'dark' ? l < 0.25 : l > 0.75, `fundo da conversa ${c} não parece ${theme === 'dark' ? 'escuro' : 'claro'}`)
  }
  const shot = async (name) => {
    // A shot mid-transition shows a half-open sidebar.
    // A toast's countdown bar runs for as long as the toast shows: not something to wait for.
    await until(`document.getAnimations().every((a) => a.playState !== 'running' || a.animationName === 'toast-deplete')`, 'animações terminarem', 3000).catch(() => {})
    await js('document.fonts.ready.then(() => true)')
    wc.invalidate() // repaint before capturing
    await sleep(250)
    fs.writeFileSync(path.join(OUT, `e0-${name}.png`), (await wc.capturePage(undefined, { stayHidden: true })).toPNG())
  }
  const ONLY = process.env.OPENWIZARD_UI_ONLY?.split(',') // e.g. OPENWIZARD_UI_ONLY=cerebro-grafo runs just those steps
  const step = async (title, fn) => {
    if (ONLY && !ONLY.includes(title)) return
    current = title
    const t0 = Date.now()
    let error = null
    try {
      if (ONLY && !(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`) // the steps before it opened the page
      await fn()
    } catch (err) {
      error = err?.message ?? String(err)
      problems.push([title, error])
      await shot(`${title}-falha`).catch(() => {})
    }
    steps.push({ title, ok: !error, ms: Date.now() - t0, error })
    console.log(`[ui] ${error ? 'FAIL' : 'ok  '} ${title} (${Date.now() - t0} ms)${error ? ` — ${error}` : ''}`)
  }

  try {
    await step('motor', async () => {
      ok((await fetch(`${BASE}/api/state`)).status === 401, '/api/state sem o token não deu 401')
      const health = await (await fetch(`${BASE}/api/health`, auth())).json()
      ok(health.ok === true && health.version === version, `/api/health ${JSON.stringify(health)}, esperado ok e versão ${version}`)
      // SPA fallback: a deep path still gets the page.
      const deep = await fetch(`${BASE}/configuracoes/aparencia`)
      ok(deep.ok && /text\/html/.test(deep.headers.get('content-type') ?? ''), `fallback da SPA: ${deep.status} ${deep.headers.get('content-type')}`)
    })

    await step('shell-padrao', async () => {
      await win.loadURL(`${BASE}/#/`)
      await until(`!!${tid('shell')}`, '[data-testid=shell]')
      for (const id of ['sidebar', 'side-settings', 'conversation']) ok(await visible(id), `[data-testid=${id}] não aparece em ${W}px`)
      await expectHtml({ lang: 'pt-BR', source: 'system', theme: 'dark' }, 'primeira abertura segue o sistema em pt-BR')
      const bridge = await js(`({ setTheme: typeof window.desktop?.setTheme, platform: window.desktop?.platform })`)
      ok(bridge.setTheme === 'function' && bridge.platform === process.platform, `window.desktop ${JSON.stringify(bridge)}`)
      // The bundled Geist, not whatever the system has.
      const font = await js(`document.fonts.ready.then(() => [...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'Geist').map((f) => f.status))`)
      ok(font.includes('loaded'), `fonte Geist empacotada não carregou: ${JSON.stringify(font)}`)
      await shot(`shell-padrao-${W}`)
    })

    await step('primeira-tela', async () => {
      // A new person, nothing to import: straight to the message box, no window over it and nothing to read below it.
      await win.loadURL(`${BASE}/#/boas-vindas`)
      await js("localStorage.removeItem('openwizard.onboarded'); localStorage.removeItem('openwizard.whatsNew.seen')")
      await reload('composer-input')
      await until("localStorage.getItem('openwizard.onboarded') === '1'", 'primeira abertura concluída sem janela')
      await sleep(500)
      for (const id of ['onboarding', 'whats-new-dialog', 'home-checklist', 'home-activity', 'side-add-project']) ok(!(await js(`!!${tid(id)}`)), `[data-testid=${id}] na primeira tela`)
      ok(await visible('open-folder'), 'sem o botão Abrir pasta')
      await shot(`primeira-tela-${W}`)
      nativeTheme.themeSource = 'light'
      await expectHtml({ theme: 'light' }, 'tema claro')
      await shot(`primeira-tela-claro-${W}`)
      const width = async (w) => {
        await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: H, deviceScaleFactor: 1, mobile: false })
        await until(`innerWidth === ${w}`, `janela com ${w}px`)
        await sleep(300)
      }
      await width(900)
      await shot('primeira-tela-claro-900')
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark' }, 'tema escuro')
      await shot('primeira-tela-900')
      await width(W)
      // The language is chosen right here: the page and the engine follow, and it is remembered.
      const engineLang = async () => (await (await fetch(`${BASE}/api/state`, auth())).json()).settings.lang
      const pickLang = async (lang, title) => {
        await js(`(() => { const s = ${tid('first-lang')}; s.value = '${lang}'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
        await until(`document.documentElement.lang === '${lang}' && document.querySelector('.hero').innerText === ${JSON.stringify(title)}`, `primeira tela em ${lang}`)
        for (let i = 0; (await engineLang()) !== lang; i++) ok(i < 50, `o motor não ficou em ${lang}`), await sleep(100)
        ok((await js("localStorage.getItem('openwizard.lang')")) === lang, `idioma ${lang} não ficou salvo`)
      }
      ok(await visible('first-lang') && (await js(`${tid('first-lang')}.value`)) === 'pt-BR', 'idioma do sistema na primeira tela')
      await pickLang('en', 'What are we working on?')
      await shot('primeira-tela-en')
      await pickLang('pt-BR', 'No que vamos trabalhar?')
      await js("localStorage.removeItem('openwizard.lang')")
      await go('#/configuracoes/projetos', 'set-project-list')
      ok(await js(`!!document.querySelector('[data-testid=set-project-list] [data-testid=open-folder]')`), 'página Projetos vazia sem Abrir pasta')
      await shot(`projetos-vazio-${W}`)
      await go('#/', 'composer-input')
    })

    await step('shell-dark', async () => {
      await store('theme', 'dark')
      nativeTheme.themeSource = 'light' // the choice wins over the system
      await reload()
      await expectHtml({ theme: 'dark', source: 'dark' }, 'tema escuro salvo')
      await looks('dark')
      await shot(`shell-dark-${W}`)
    })

    await step('shell-light', async () => {
      await store('theme', 'light')
      nativeTheme.themeSource = 'dark'
      await reload()
      await expectHtml({ theme: 'light', source: 'light' }, 'tema claro salvo')
      await looks('light')
      await shot(`shell-light-${W}`)
    })

    await step('shell-sistema', async () => {
      await store('theme', 'system')
      nativeTheme.themeSource = 'dark'
      await reload()
      await expectHtml({ theme: 'dark', source: 'system' }, 'sistema escuro')
      await shot(`shell-system-dark-${W}`)
      await mark()
      const before = navigations
      nativeTheme.themeSource = 'light'
      await expectHtml({ theme: 'light', source: 'system' }, 'sistema mudou para claro')
      await looks('light')
      await shot(`shell-system-light-${W}`)
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark', source: 'system' }, 'sistema voltou para escuro')
      await marked('seguir o sistema')
      ok(navigations === before, 'seguir o sistema navegou')
    })

    await step('configuracoes', async () => {
      await mark()
      await go('#/configuracoes/aparencia', 'settings')
      await marked('abrir configurações')
      ok(await checked('theme-system'), 'tema "sistema" não está marcado')
      await shot(`settings-aparencia-dark-${W}`)
    })

    await step('tema-pelos-botoes', async () => {
      const before = navigations
      for (const [id, theme] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']]) {
        await click(`theme-${id}`)
        await expectHtml({ theme, source: id }, `botão theme-${id}`)
        ok(await checked(`theme-${id}`), `theme-${id} não ficou marcado`)
        ok(themeCalls.at(-1) === id, `window.desktop.setTheme não recebeu "${id}" (recebeu ${JSON.stringify(themeCalls.slice(-3))})`)
        ok(String(await stored('theme')).includes(id), `${brand.id}.theme não salvou "${id}": ${await stored('theme')}`)
        if (id === 'light') await shot(`settings-aparencia-light-${W}`)
      }
      await marked('trocar tema')
      ok(navigations === before, 'trocar tema navegou')
    })

    await step('idioma', async () => {
      // Language lives in Geral, as in production (Aparência holds the theme).
      await go('#/configuracoes/geral', 'lang')
      // The settings page only: the sidebar's usage chip loads on its own between two captures.
      const text = () => js(`document.querySelector('[data-testid=settings]').innerText`)
      const before = await text()
      const pick = (v) => js(`(() => { const s = ${tid('lang')}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(v)}); s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await pick('en')
      await expectHtml({ lang: 'en' }, 'idioma en')
      await until(`document.querySelector('[data-testid=settings]').innerText !== ${JSON.stringify(before)}`, 'texto visível mudou para en', 3000)
      await marked('trocar idioma')
      await shot(`settings-aparencia-en-${W}`)
      await reload('settings')
      await expectHtml({ lang: 'en' }, 'idioma en depois de recarregar')
      await go('#/bots/galeria', 'bot-tpl-support')
      ok(/Support[^]*Error diagnosis/.test(await js(`${tid('bot-tpl-support')}.innerText`)), 'bots da biblioteca em inglês')
      await shot(`bots-en-${W}`)
      await go('#/configuracoes/conectores', 'connector-new')
      await click('connector-new')
      await until(`!!document.querySelector('dialog[open]')`, 'janela do conector personalizado')
      ok((await js(`document.querySelector('dialog[open]').innerText`)).includes('Connect Custom'), 'título do conector personalizado em inglês')
      await shot(`conector-personalizado-en-${W}`)
      await go('#/configuracoes/geral', 'lang')
      await pick('pt-BR')
      await expectHtml({ lang: 'pt-BR' }, 'idioma pt-BR')
      await until(`document.querySelector('[data-testid=settings]').innerText === ${JSON.stringify(before)}`, 'texto voltou ao pt-BR', 3000)
      await mark()
    })

    // Durations of every element styled by a rule that uses a --dur token in transition or animation, on this screen.
    const durations = () => js(`(() => {
      const rules = []
      const walk = (list) => { for (const r of list) { if (r.cssRules) walk(r.cssRules); if (r.selectorText && /(transition|animation)[^;]*var\\(--dur/.test(r.style.cssText)) rules.push(r) } }
      for (const s of document.styleSheets) { try { walk(s.cssRules) } catch {} }
      const els = new Set(rules.flatMap((r) => { try { return [...document.querySelectorAll(r.selectorText)] } catch { return [] } }))
      return [...els].map((e) => { const c = getComputedStyle(e); return { el: e.tagName.toLowerCase() + (e.className && typeof e.className === 'string' ? '.' + e.className.split(' ')[0] : ''), t: c.transitionDuration, a: c.animationDuration } })
    })()`)
    const zero = (d) => d.split(',').every((x) => parseFloat(x) === 0)
    await step('movimento-reduzido', async () => {
      // The OS itself may ask for reduced motion (GitHub's Windows runner does): pin "no preference" for the full half.
      await media([{ name: 'prefers-reduced-motion', value: 'no-preference' }])
      await go('#/configuracoes/aparencia', 'motion-system') // idioma left the page on Geral
      await click('motion-system')
      await expectHtml({ motion: 'full' }, 'movimento do sistema (sem preferência)')
      const full = [...(await durations())]
      await go('#/', 'shell')
      await until(`!!${tid('send')}`, 'botão Enviar') // the only --dur transition on the shell: read it once it is there
      full.push(...(await durations()))
      ok(full.length > 0, 'nenhum elemento usa os tempos --dur em transition/animation')
      ok(full.some((d) => !zero(d.t) || !zero(d.a)), 'com movimento normal todos os tempos --dur já são 0')
      await go('#/configuracoes/aparencia', 'settings')
      await click('motion-reduce')
      await expectHtml({ motion: 'reduce' }, 'botão motion-reduce')
      ok(String(await stored('motion')).includes('reduce'), `${brand.id}.motion não salvou "reduce"`)
      const reduced = [...(await durations())]
      await shot(`settings-movimento-reduzido-${W}`)
      await go('#/', 'shell')
      await until(`!!${tid('send')}`, 'botão Enviar')
      reduced.push(...(await durations()))
      const moving = reduced.filter((d) => !zero(d.t) || !zero(d.a))
      ok(!moving.length, `ainda animam com movimento reduzido: ${JSON.stringify(moving.slice(0, 5))}`)
      // "Sistema" follows the OS preference.
      await go('#/configuracoes/aparencia', 'settings')
      await click('motion-system')
      await media([{ name: 'prefers-reduced-motion', value: 'reduce' }])
      await expectHtml({ motion: 'reduce' }, 'sistema com movimento reduzido')
      await media([{ name: 'prefers-reduced-motion', value: 'no-preference' }])
      await expectHtml({ motion: 'full' }, 'sistema sem preferência')
      await media([])
      const sys = (await js(`matchMedia('(prefers-reduced-motion: reduce)').matches`)) ? 'reduce' : 'full'
      await expectHtml({ motion: sys }, `sistema sem emulação segue o matchMedia (${sys})`)
      await marked('trocar movimento')
    })

    for (const w of [900, 560, 400]) {
      await step(`largura-${w}`, async () => {
        if (!(await js(`!!${tid('shell')}`))) await go('#/', 'shell')
        // Emulated viewport: an offscreen window ignores resizes, and OS minimum window sizes differ.
        await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: H, deviceScaleFactor: 1, mobile: false })
        await until(`innerWidth === ${w}`, `janela com ${w}px`)
        await sleep(300)
        ok(await visible('conversation'), `conversa some em ${w}px`)
        const sw = await js('document.documentElement.scrollWidth')
        ok(sw <= w + 1, `rolagem horizontal em ${w}px (${sw}px)`)
        await shot(`shell-dark-${w}`)
        // Settings lives in the sidebar foot (inside the overlay at 400).
        if (w !== 400) ok(await visible('side-settings'), `sem caminho para Configurações em ${w}px`)
        if (w !== 400) return
        // Open or closed, the sidebar never takes width from the conversation (a few px of frame gutter are fine).
        const geometry = () => js(`(() => { const c = ${tid('conversation')}.getBoundingClientRect(); return { left: c.left, width: c.width } })()`)
        const closed = await geometry()
        ok(closed.width >= w - 16 && closed.left <= 8, `em 400px a conversa tem ${closed.width}px a partir de ${closed.left}px`)
        const shown = (id) => `(() => { const e = ${tid(id)}; const r = e.getBoundingClientRect(); return r.left >= 0 && r.width > 0 && getComputedStyle(e).visibility !== 'hidden' })()`
        await click('sidebar-toggle')
        await until(shown('sidebar'), 'lateral aberta em 400px')
        const open = await geometry()
        ok(open.width === closed.width && open.left === closed.left, `a lateral aberta empurra a conversa: ${JSON.stringify(closed)} -> ${JSON.stringify(open)}`)
        ok(await visible('side-settings'), 'sem caminho para Configurações na lateral aberta em 400px')
        await shot('shell-dark-400-lateral-aberta')
        await click('sidebar-close')
        await until(`!${shown('sidebar')}`, 'botão fechar a lateral')
        await click('sidebar-toggle')
        await until(shown('sidebar'), 'lateral aberta de novo')
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
        await until(`!${shown('sidebar')}`, 'Esc fechar a lateral')
      })
    }

    await step('configuracoes-400', async () => {
      await go('#/configuracoes/aparencia', 'settings')
      await sleep(300)
      const sw = await js('document.documentElement.scrollWidth')
      ok(sw <= 401, `rolagem horizontal nas configurações em 400px (${sw}px)`)
      // Every control stays inside its card, clear of the border.
      const out = await js(`[...document.querySelectorAll('.card')].flatMap((c) => { const b = c.getBoundingClientRect(); return [...c.querySelectorAll('.seg, .select')].filter((e) => { const r = e.getBoundingClientRect(); return r.left < b.left + 8 || r.right > b.right - 8 }).map((e) => e.className) })`)
      ok(!out.length, `controles encostam na borda do cartão: ${out.join(', ')}`)
      await shot('settings-aparencia-dark-400')
      await click('settings-nav-toggle')
      await until(`getComputedStyle(${tid('settings')}.querySelector('.settings-nav')).visibility === 'visible'`, 'navegação das configurações por cima em 400px')
      await shot('settings-aparencia-dark-400-navegacao')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      await until(`getComputedStyle(${tid('settings')}.querySelector('.settings-nav')).visibility === 'hidden'`, 'Esc fechar a navegação')
    })

    // Restart the engine like a new desktop launch: same port, so the page keeps its origin and its saved choices.
    await step('reabrir', async () => {
      await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
      await store('theme', 'light')
      await store('lang', 'en')
      await store('motion', 'reduce')
      await win.loadURL('about:blank') // also drops the page's event stream before the engine stops
      await stopEngine(engine)
      const again = await startApp()
      ok(again === BASE, `o motor voltou em outra origem: ${again} (antes ${BASE})`)
      await win.loadURL(`${BASE}/#/`)
      await until(`!!${tid('shell')}`, '[data-testid=shell] depois de reabrir')
      await expectHtml({ source: 'light', theme: 'light', lang: 'en', motion: 'reduce' }, 'escolhas depois de reabrir')
      await shot(`shell-reaberto-light-en-${W}`) // also lets the font request finish before the engine stops again
      // Saved port taken by something else: a free one, saved for next time.
      const blocker = require('node:net').createServer()
      await win.loadURL('about:blank')
      await stopEngine(engine)
      await new Promise((r) => blocker.listen(Number(new URL(BASE).port), '127.0.0.1', r))
      try {
        BASE = await startApp()
        ok(fs.readFileSync(portFile, 'utf8') === new URL(BASE).port, 'porta nova não foi salva')
      } finally {
        blocker.close()
      }
    })
    // E1: a turn cut by a crash, a provider resting and a claude whose version the app was not tested with.
    await step('e1-preparar', async () => {
      await win.loadURL('about:blank')
      await stopEngine(engine)
      await seedE1()
      BASE = await startApp(fakeClaudePath())
      await win.loadURL(`${BASE}/#/`)
      await until(`!!${tid('shell')}`, '[data-testid=shell] com o motor do E1')
    })

    await step('e1-faixas', async () => {
      await until(`!!${tid('band-recovered')}`, 'faixa de recuperação', 20_000)
      const text = await js(`${tid('band-recovered')}.innerText`)
      ok(/cortou/.test(text), `texto do aviso: ${text}`)
      await shot(`e1-faixas-${W}`)
    })

    await step('e1-descanso', async () => {
      await until(`!!${tid('rest-line')}`, 'linha de descanso do Claude')
      ok(/Claude no limite até/.test(await js(`${tid('rest-line')}.innerText`)), 'linha de descanso sem "Claude no limite até"')
      await shot(`e1-descanso-${W}`)
      await click('back-now')
      await until(`!!${tid('back-line')} && !${tid('rest-line')}`, '"De volta ao" depois de Voltar agora')
      const st = await (await fetch(`${BASE}/api/state`, auth())).json()
      ok(!st.providers.find((p) => p.id === 'claude').rests.some((r) => r.until > Date.now()), 'o descanso do Claude continua no /api/state')
      await shot(`e1-de-volta-${W}`)
    })

    await step('e1-provedores', async () => {
      await go('#/configuracoes/provedores', 'providers')
      await until(`/9\\.9\\.9/.test(${tid('provider-claude')}?.innerText ?? '')`, 'Claude 9.9.9 na lista de provedores', 20_000)
      // The untested version is the warning mark beside it in the list row (production's compatibility triangle).
      ok(/não testada/.test(await js(`${tid('provider-claude')}.querySelector('[data-testid=provider-untested-claude]')?.getAttribute('aria-label') ?? ''`)),
        'versão do Claude não aparece como não testada')
      for (const id of ['codex', 'opencode', 'gemini']) ok(await js(`!!${tid(`provider-${id}`)}`), `provedor ${id} fora da lista`)
      ok(await js(`!!${tid('provider-detail')}?.querySelector('[data-testid=provider-status]')`), 'o provedor selecionado mostra o Status ao lado')
      await shot(`e1-provedores-${W}`)
      // API connections are added from "Adicionar provedor", as a quick preset.
      await click('providers-add')
      await until(`!!${tid('api-card')}`, 'presets rápidos em Adicionar provedor')
      await click('api-preset-openrouter')
      await until(`!!${tid('api-form')}`, 'formulário de conexão por API')
      const needsKey = () => js(`${tid('api-form')}.querySelector('input[type=password]')?.required ?? false`)
      ok(await needsKey(), 'OpenRouter aceitaria ficar sem chave')
      await shot(`e1-api-${W}`)
      await js(`${tid('api-form')}.querySelector('button[type=button]').click()`) // Voltar
      await until(`!!${tid('providers-add-cancel')}`, 'de volta à escolha do provedor')
      await click('providers-add-cancel')
      await until(`!${tid('acc-new')}`, 'Adicionar provedor fechado')
      // The page has the version by now, so a badge outside the providers page would already be drawn.
      await go('#/', 'shell')
      await until(`!!${tid('usage-bar')}`, 'barra de baixo')
      ok(!(await js('document.body.innerText')).includes('não testada'), 'a versão não testada fica só na página de provedores')
    })

    await step('paleta', async () => {
      await go('#/', 'shell')
      await click('ctrlk')
      await until(`!!document.querySelector('.goto-input')`, 'caixa do Ctrl+K')
      await shot(`paleta-vazia-${W}`)
      await wc.insertText('con')
      await until(`!!document.querySelector('.goto-list li[data-place]')`, 'lugares na paleta')
      await shot(`paleta-${W}`)
      // Settings tabs come by their names, old ones too, and the tab with that name first.
      const box = `document.querySelector('.goto-input')`
      const desktop = await js(`!!window.desktop?.envs?.pair`)
      for (const [q, place] of [...(desktop ? [['Ambientes', 'Outros computadores'], ['Servidores', 'Outros computadores']] : []), ['Tarefas agendadas', 'Rotinas'], ['Navegador', '> Navegador'],
        ['Atalhos', 'Atalhos de teclado'], ['Arquivados', '> Arquivados'], ['Compartilhamento', '> Compartilhar'], ['Sobre', '> Sobre']]) {
        await js(`${box}.select()`)
        await wc.insertText(q)
        await until(`${box}.value === ${JSON.stringify(q)} && [...document.querySelectorAll('.goto-list li[data-place]')].find((e) => !e.innerText.includes('Abrir painel'))?.innerText.includes(${JSON.stringify(place)})`, `paleta: "${q}" acha ${place}`)
      }
      await js(`${box}.select()`)
      await wc.insertText('con')
      await until(`${box}.value === 'con'`, 'de volta a con')
      nativeTheme.themeSource = 'light'
      await expectHtml({ theme: 'light' }, 'paleta no tema claro')
      await shot(`paleta-light-${W}`)
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark' }, 'paleta de volta ao escuro')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    })

    await step('cerebro', async () => {
      await go('#/cerebro', 'brain')
      await shot(`cerebro-vazio-${W}`)
      await click('brain-memory')
      await until("!!document.querySelector('.brain-editor')", 'editor da memória')
      await wc.insertText('# Memória\n\nStack: Node 24 e React 19. Testes com node --test.\nVer [[decisoes/api]].')
      await click('brain-save')
      await until("!!document.querySelector('.brain-read')", 'memória salva')
      await click('brain-new')
      await until(`!!${tid('brain-name')}`, 'campo do nome')
      await wc.insertText('decisoes/api')
      await js(`${tid('brain-name')}.form.requestSubmit()`)
      await until("document.querySelector('.brain-path')?.textContent === 'decisoes/api.md' && !!document.querySelector('.brain-editor')", 'nota nova aberta no editor')
      await js("document.querySelector('.brain-editor').select()")
      await wc.insertText('# API\n\nUsamos **JSON** sobre HTTP. Decidido em novembro.\n\n- Erros: { error: código }\n- Datas em ms\n\n#backend')
      await click('brain-save')
      await until("!!document.querySelector('.brain-back')", 'citada pela memória')
      // Text not saved yet survives Esc, another tab, another note and another page.
      // A real mouse: a scripted click() hid that the button became Salvar under the pointer and sent the form at once.
      const at = await js(`(() => { const r = ${tid('brain-edit')}.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
      for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 })
      await sleep(400)
      await until("!!document.querySelector('.brain-editor')", 'editor de novo')
      await js("document.querySelector('.brain-editor').select()")
      await wc.insertText('# API\n\nAinda não salvo.')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      const kept = "(document.querySelector('.brain-editor')?.value ?? '').includes('Ainda não salvo.')"
      await click('brain-tab-board')
      await until(`!!${tid('board')}`, 'quadro')
      await click('brain-tab-notes')
      await until(kept, 'texto não salvo depois do Esc e do quadro')
      await click('brain-memory')
      await until("document.querySelector('.brain-path')?.textContent === 'memoria.md' && !!document.querySelector('.brain-unsaved')", 'a lista marca a nota não salva')
      await go('#/uso', 'usage')
      await go('#/cerebro', 'brain')
      await until("!!document.querySelector('.brain-unsaved')", 'marca depois de sair da página')
      await js("document.querySelector('.brain-unsaved').closest('button').click()")
      await until(kept, 'texto não salvo depois de outra página')
      await js("[...document.querySelectorAll('.brain-doc-head .btn.ghost')].at(-1).click()")
      await until("!!document.querySelector('.brain-back') && !document.querySelector('.brain-unsaved')", 'Cancelar descarta')
      await shot(`cerebro-${W}`)
    })

    await step('cerebro-grafo', async () => {
      await go('#/cerebro', 'brain')
      // A few linked notes in folders and tags, so the graph has groups and a legend (idempotent: 409s are fine).
      const stored = await js("localStorage.getItem('openwizard.scope')")
      const scope = !stored || stored === 'none' ? 'geral' : stored
      const notes = {
        'memoria.md': '# Memória\n\nVer [[decisoes/api]] e [[ideias/grafo]].',
        'decisoes/api.md': '# API\n\nJSON sobre HTTP. Ver [[decisoes/auth]].\n\n#backend',
        'decisoes/auth.md': '# Auth\n\nToken no header. Ver [[decisoes/api]].\n\n#backend',
        'decisoes/banco.md': '# Banco\n\nSQLite local. Usado por [[decisoes/api]].',
        'ideias/grafo.md': '# Grafo\n\nVisão em grafo das notas. Ligado a [[ideias/temas]] e [[decisoes/banco]].\n\n#ui',
        'ideias/temas.md': '# Temas\n\nClaro e escuro.\n\n#ui',
        'rascunho.md': '# Rascunho\n\nSolta, sem links.',
      }
      for (const [p, text] of Object.entries(notes)) {
        await fetch(`${BASE}/api/brain/note`, { method: 'POST', headers: { ...auth().headers, 'content-type': 'application/json' }, body: JSON.stringify({ scope, path: p, text }) })
      }
      await click('brain-tab-graph')
      await until(`!!document.querySelector('[data-testid=brain-graph] canvas') && !!${tid('graph-legend-toggle')}`, 'canvas e botão da legenda do grafo')
      if (await js(`!${tid('graph-legend')}`)) await click('graph-legend-toggle')
      await until(`!!${tid('graph-legend')}`, 'legenda aberta')
      await sleep(1500) // the layout settles (the loop then stops)
      await shot(`cerebro-grafo-${W}`)
      await click('graph-legend-toggle')
      await until(`!${tid('graph-legend')} && !!${tid('graph-legend-toggle')}`, 'legenda recolhida, só o botão fica')
      await click('brain-tab-notes')
      await until(`!${tid('brain-graph')}`, 'volta para as notas')
    })

    await step('cerebro-historico', async () => {
      if (!(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`)
      const stored = await js("localStorage.getItem('openwizard.scope')")
      const scope = !stored || stored === 'none' ? 'geral' : stored
      const api = async (p, body) => (await fetch(`${BASE}${p}`, body ? { method: 'POST', headers: { ...auth().headers, 'content-type': 'application/json' }, body: JSON.stringify(body) } : auth())).json()
      const path = 'decisoes/deploy.md'
      await api('/api/brain/note', { scope, path, text: '# Deploy\n\nToda sexta às 18h.\n' })
      const cur = await api(`/api/brain/note?scope=${scope}&path=${encodeURIComponent(path)}`)
      await api('/api/brain/note', { scope, path, text: '# Deploy\n\nQualquer dia, com aprovação.\n', hash: cur.hash })
      await go('#/cerebro', 'brain')
      await js("dispatchEvent(new Event('focus'))") // the page was already open: notes written meanwhile show on focus
      await until("[...document.querySelectorAll('.brain-item')].some((e) => e.title === 'decisoes/deploy.md')", 'nota na lista')
      await js("[...document.querySelectorAll('.brain-item')].find((e) => e.title === 'decisoes/deploy.md').click()")
      await until(`!!${tid('brain-more')}`, 'nota aberta')
      await click('brain-more')
      await until(`!!${tid('brain-history')}`, 'item Histórico no menu')
      await click('brain-history')
      await until("document.querySelectorAll('.brain-revs li').length >= 2", 'duas versões')
      await js("document.querySelectorAll('.brain-revs .brain-item')[1].click()")
      await until(`!!${tid('brain-restore')}`, 'versão antiga com Restaurar')
      await shot(`cerebro-historico-${W}`)
      await click('brain-restore')
      await until("/sexta/.test(document.querySelector('.brain-read')?.textContent ?? '') && !document.querySelector('.brain-hist')", 'versão antiga de volta')
    })

    await step('cerebro-quadro', async () => {
      if (!(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`)
      await go('#/cerebro', 'brain')
      const stored = await js("localStorage.getItem('openwizard.scope')")
      const scope = !stored || stored === 'none' ? 'geral' : stored
      await click('brain-tab-board')
      await until(`${tid('board-empty-backlog')}?.innerText.includes('+') && !${tid('board-empty-doing')}`, 'quadro vazio diz como criar o primeiro cartão')
      const card = (body) => fetch(`${BASE}/api/brain/card`, { method: 'POST', headers: { ...auth().headers, 'content-type': 'application/json' }, body: JSON.stringify({ scope, ...body }) })
      for (const c of [{ title: 'Tela de login com Google', status: 'doing', assignee: 'Claude', description: 'OAuth pelo navegador do sistema.' },
        { title: 'Revisar o fluxo de rotinas', status: 'review' }, { title: 'Exportar notas para o Obsidian', status: 'backlog' },
        { title: 'Atalhos de teclado', status: 'backlog', description: 'Ctrl+K já abre a paleta.' }, { title: 'Contas múltiplas', status: 'done', assignee: 'Codex' }]) await card(c)
      await click('brain-tab-board')
      await until(`!!${tid('board')} && document.querySelectorAll('.board-card').length >= 5`, 'cartões no quadro')
      await click('board-add-backlog')
      await wc.insertText('Grafo com cores')
      await js(`${tid('board-title')}.form.requestSubmit()`)
      await until("[...document.querySelectorAll('.board-card-title')].some((e) => e.textContent === 'Grafo com cores')", 'cartão novo')
      await shot(`cerebro-quadro-${W}`)
      await js("document.querySelector('.board-card').click()")
      await until(`!!${tid('board-dialog')}`, 'janela do cartão')
      await shot(`cerebro-cartao-${W}`)
      // An agent writes the card while it is open: a title change keeps the agent's text, a text change asks.
      const cardOf = async (t) => (await (await fetch(`${BASE}/api/brain/board?scope=${scope}`, auth())).json()).cards.find((c) => c.title === t)
      const type = (sel, v) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(v)}); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      const openCard = async (t) => {
        await until(`[...document.querySelectorAll('.board-card')].some((e) => e.querySelector('.board-card-title').textContent === ${JSON.stringify(t)})`, t)
        await js(`[...document.querySelectorAll('.board-card')].find((e) => e.querySelector('.board-card-title').textContent === ${JSON.stringify(t)}).click()`)
        await until(`!!${tid('board-dialog')}`, 'janela do cartão')
      }
      const title = await js("document.querySelector('.board-dialog-title').value")
      await card({ path: (await cardOf(title)).path, description: 'O agente escreveu isto' })
      await type('.board-dialog-title', `${title} 2`)
      await js(`${tid('board-dialog')}.requestSubmit()`)
      await until(`!${tid('board-dialog')}`, 'cartão salvo')
      if ((await cardOf(`${title} 2`))?.description.trim() !== 'O agente escreveu isto') throw new Error('salvar o título apagou o texto do agente')
      await openCard(`${title} 2`)
      await type('.board-dialog textarea', 'meu texto')
      await js('window.__c = window.confirm; window.__n = 0; window.confirm = () => (window.__n++, false); 0')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      await until('window.__n === 1', 'Esc pergunta uma vez')
      if (await js(`!${tid('board-dialog')}`)) throw new Error('Esc jogou o texto fora')
      await js('window.confirm = () => true; 0')
      await js("document.querySelector('.board-dialog-head .icon-btn').click()")
      // A card made by mistake can be deleted.
      await openCard('Grafo com cores')
      await click('board-delete')
      await until("!document.querySelector('.board-dialog') && ![...document.querySelectorAll('.board-card-title')].some((e) => e.textContent === 'Grafo com cores')", 'cartão excluído')
      await js('window.confirm = window.__c; 0')
      // "Trabalhar nisso": a new chat with the card after what was already typed there.
      const box = "(document.querySelector('[data-testid=composer] textarea, .composer textarea')?.value ?? '')"
      await openCard(`${title} 2`)
      await click('board-chat')
      await until(`location.hash === '#/novo' && ${box}.startsWith(${JSON.stringify(title)})`, 'rascunho com o cartão')
      await go('#/cerebro/quadro', 'board')
      await openCard('Contas múltiplas')
      await click('board-chat')
      await until(`location.hash === '#/novo' && ${box}.startsWith(${JSON.stringify(title)}) && ${box}.endsWith('Contas múltiplas')`, 'o rascunho de antes continua')
    })

    // Proposals an agent made wait in their tab (count on it); approving writes the note and opens it. A card shows its images.
    await step('cerebro-propostas', async () => {
      if (!(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`)
      const stored = await js("localStorage.getItem('openwizard.scope')")
      const scope = !stored || stored === 'none' ? 'geral' : stored
      const api = async (p, body) => (await fetch(`${BASE}${p}`, body ? { method: 'POST', headers: { ...auth().headers, 'content-type': 'application/json' }, body: JSON.stringify(body) } : auth())).json()
      const stamp = Date.now().toString(36)
      await api('/api/brain/propose', { scope, path: `decisoes/cache-${stamp}.md`, agentId: 'tour-agent', summary: 'Registrar a decisão sobre cache.',
        text: '# Cache\n\nRedis só em produção; em desenvolvimento, memória local.\n\n- Expira em 5 min\n- Ver [[decisoes/api]]\n\n#backend' })
      await api('/api/brain/propose', { scope, path: `ideias/atalhos-${stamp}.md`, agentId: 'tour-agent', text: '# Atalhos\n\nCtrl+K abre a paleta.' })
      // A 1x1 PNG on a card.
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
      const img = await api('/api/brain/attachment', { scope, name: 'tela.png', base64: png })
      if (!img.path) throw new Error(`imagem não salva: ${JSON.stringify(img)}`)
      await api('/api/brain/card', { scope, title: `Cartão com imagem ${stamp}`, status: 'doing', images: [img.path] })
      await go('#/cerebro', 'brain')
      await js("dispatchEvent(new Event('focus'))")
      await click('brain-tab-proposals')
      await until(`document.querySelectorAll(${JSON.stringify('[data-testid=brain-proposal]')}).length >= 2 && !!${tid('brain-proposals-count')}`, 'propostas com contador')
      await shot(`cerebro-propostas-${W}`)
      nativeTheme.themeSource = 'light'
      await expectHtml({ theme: 'light' }, 'propostas no tema claro')
      await shot(`cerebro-propostas-light-${W}`)
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark' }, 'propostas de volta ao escuro')
      const before = await js(`document.querySelectorAll(${JSON.stringify('[data-testid=brain-proposal]')}).length`)
      await click('brain-proposal-edit')
      await until(`!!${tid('brain-proposal-editor')}`, 'editor da proposta')
      await click('brain-proposal-approve')
      await until("document.querySelector('[data-testid=brain]')?.dataset.tab === 'notes' && !!document.querySelector('.brain-read')", 'nota aprovada aberta')
      await click('brain-tab-proposals')
      await until(`document.querySelectorAll(${JSON.stringify('[data-testid=brain-proposal]')}).length === ${before - 1}`, 'uma proposta a menos')
      await click('brain-tab-board')
      await until(`[...document.querySelectorAll('.board-card-title')].some((e) => e.textContent === ${JSON.stringify(`Cartão com imagem ${stamp}`)})`, 'cartão com imagem')
      await js(`[...document.querySelectorAll('.board-card')].find((e) => e.querySelector('.board-card-title')?.textContent === ${JSON.stringify(`Cartão com imagem ${stamp}`)}).click()`)
      await until(`!!document.querySelector('[data-testid=board-image] img') && !!${tid('board-image-add')}`, 'imagem no cartão')
      await shot(`cerebro-cartao-imagem-${W}`)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    })

    await step('temas', async () => {
      if (!(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`)
      await go('#/configuracoes/aparencia', 'theme-dark-openwizard')
      await js(`${tid('theme-dark-openwizard')}.scrollIntoView({ block: 'center' })`)
      // Focusing a row only draws it; choosing it applies it.
      await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }) // the offscreen window has no focus
      const drawn = () => js(`getComputedStyle(document.querySelector('.tm-app')).getPropertyValue('--bg-app').trim()`)
      const before = await drawn()
      await js(`${tid('theme-light-papel')}.focus()`)
      await until(`getComputedStyle(document.querySelector('.tm-app')).getPropertyValue('--bg-app').trim() === '#f6f2ea'`, 'prévia do tema Papel')
      ok(!(await js(`document.documentElement.style.getPropertyValue('--bg-app')`)), 'a prévia mudou o app')
      await js('document.activeElement.blur()')
      await until(`getComputedStyle(document.querySelector('.tm-app')).getPropertyValue('--bg-app').trim() === ${JSON.stringify(before)}`, 'prévia de volta ao tema em uso')
      await click('theme-dark-meia-noite')
      await until(`getComputedStyle(document.documentElement).getPropertyValue('--bg-app').trim() === '#121722'`, 'tema Meia-noite aplicado')
      await shot(`temas-${W}`)
      // A copy of a built-in theme, from the row's own menu, and its removal.
      await js(`document.querySelector('[data-testid=theme-card-floresta] .tm-more').click()`)
      await until(`document.activeElement?.dataset.testid === 'theme-dup-floresta'`, 'menu do tema com o foco no primeiro item')
      await shot(`temas-menu-${W}`)
      await click('theme-dup-floresta')
      await click('theme-editor-save')
      await until(`!!document.querySelector('[data-testid^=theme-dark-custom-]')`, 'cópia na lista')
      await js(`document.querySelector('[data-testid^=theme-card-custom-] .tm-more').click()`)
      await until(`!!document.querySelector('[data-testid^=theme-remove-custom-]')`, 'menu do tema próprio')
      await shot(`temas-menu-proprio-${W}`)
      await js(`(window.confirm = () => true, document.querySelector('[data-testid^=theme-remove-custom-]').click())`)
      await until(`!document.querySelector('[data-testid^=theme-dark-custom-]')`, 'cópia removida')
      await click('theme-light')
      await click('theme-light-papel')
      await until(`getComputedStyle(document.documentElement).getPropertyValue('--bg-app').trim() === '#f6f2ea'`, 'tema Papel aplicado')
      ok((await drawn()) === '#f6f2ea', 'o desenho ficou no tema removido')
      await shot(`temas-claro-${W}`)
      await store('lang', 'en')
      await reload('theme-list')
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 560, height: H, deviceScaleFactor: 1, mobile: false })
      await until('innerWidth === 560', 'janela com 560px')
      await js(`document.querySelector('[data-search-target=scheme]').scrollIntoView()`)
      await shot('temas-en-560')
      await js(`${tid('theme-list')}.scrollIntoView()`)
      await shot('temas-en-lista-560')
      await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
      await click('theme-light-openwizard')
      await click('theme-dark')
      await js(`document.querySelector('[data-search-target=scheme]').scrollIntoView({ block: 'center' })`)
      await shot(`temas-en-${W}`)
      await click('theme-dark-openwizard')
      await until(`!document.documentElement.style.getPropertyValue('--bg-app')`, 'tema padrão de volta')
      await store('lang', 'pt-BR')
      await click('theme-system')
      await reload('theme-list')
    })

    await step('boas-vindas', async () => {
      // Data of the previous version: the import window shows, brings it, and never comes back.
      const notes = path.join(HOME, 'no-previous-app', 'brain', 'personal', 'notes')
      fs.mkdirSync(notes, { recursive: true })
      fs.writeFileSync(path.join(notes, 'antiga.md'), '# Nota antiga\n')
      await win.loadURL(`${BASE}/#/boas-vindas`)
      await js("localStorage.removeItem('openwizard.onboarded')")
      await reload('onb-import')
      await until(`!!document.querySelector('.onb-import-done') && !${tid('onb-next')}.disabled`, 'importação terminou')
      ok((await js("localStorage.getItem('openwizard.onboarded')")) === null, 'marcada como feita antes de a pessoa fechar')
      await shot(`boas-vindas-importar-${W}`)
      ok(await js(`parseFloat(getComputedStyle(${tid('onboarding')}.querySelector('[data-testid=first-lang]')).paddingRight) >= 26`), 'a seta cobre o nome do idioma')
      await js(`addEventListener('openwizard:onboarding-done', () => (window.__done = true))`)
      await click('onb-next')
      await until(`!${tid('onboarding')}`, 'janela de importação fechada')
      ok((await js("localStorage.getItem('openwizard.onboarded')")) === '1' && (await js('window.__done')), 'sem a marca ou o aviso de conclusão')
      await reload()
      await sleep(500)
      ok(!(await js(`!!${tid('onboarding')}`)), 'a importação voltou')
      const back = await (await fetch(`${BASE}/api/brain/notes?scope=geral`, auth())).json()
      ok(back.notes.some((n) => n.title === 'Nota antiga'), `nota não veio: ${JSON.stringify(back)}`)
      await win.loadURL(`${BASE}/#/`)
    })

    await step('uso', async () => {
      if (!(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`)
      await go('#/uso', 'usage')
      await click('use-metric-cost')
      await until("!!document.querySelector('.use-table tbody tr, [data-testid=empty-state]')", 'conteúdo da página de uso')
      await shot(`uso-${W}`)
    })

    await step('memoria', async () => {
      await go('#/configuracoes/memoria', 'set-memory')
      await until(`!!${tid('memory-add')}`, 'campo de adicionar memória')
      await js(`${tid('memory-add')}.focus()`)
      await wc.insertText('Preferências: respostas diretas em TypeScript')
      await js(`${tid('memory-add')}.form.requestSubmit()`)
      await until(`!!${tid('memory-item')}`, 'item de memória adicionado')
      await js(`document.querySelector('.mem-star')?.click()`)
      await until(`!!document.querySelector('.mem-badge')`, 'selo Essencial na memória')
      await shot(`memoria-dark-${W}`)
      nativeTheme.themeSource = 'light'
      await expectHtml({ theme: 'light' }, 'memória no tema claro')
      await shot(`memoria-light-${W}`)
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark' }, 'memória de volta ao escuro')
      await js(`document.querySelector('.mem-rm')?.click()`)
      await until(`!!document.querySelector('.mem-undo-tray')`, 'faixa Desfazer ao remover memória')
    })

    await step('rotinas', async () => {
      await go('#/rotinas', 'routines')
      await shot(`rotinas-vazio-${W}`)
      await fetch(`${BASE}/api/commands`, {
        method: 'POST',
        headers: { ...auth().headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          id: require('node:crypto').randomUUID(),
          type: 'routine.create',
          payload: {
            routineId: 'e1-rt-1',
            name: 'Resumo matinal',
            prompt: 'Resuma o andamento do dia.',
            schedule: '0 9 * * 1-5',
            agentId: 'e1-a',
          },
        }),
      })
      await until(`!!${tid('routine')} && !!${tid('rt-summary')}`, 'rotina listada com resumo')
      await shot(`rotinas-dark-${W}`)
      nativeTheme.themeSource = 'light'
      await expectHtml({ theme: 'light' }, 'rotinas no tema claro')
      await shot(`rotinas-light-${W}`)
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark' }, 'rotinas de volta ao escuro')
    })

    await step('conectores', async () => {
      await go('#/configuracoes/conectores', 'set-connectors')
      await until(`!!${tid('connector-cat-github')}`, 'catálogo de conectores')
      await shot(`conectores-dark-${W}`)
      nativeTheme.themeSource = 'light'
      await expectHtml({ theme: 'light' }, 'conectores no tema claro')
      await shot(`conectores-light-${W}`)
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark' }, 'conectores de volta ao escuro')
      await click('connector-cat-github')
      await until(`!!${tid('connector-detail')}`, 'detalhe do conector GitHub')
      await shot(`conectores-detalhe-${W}`)
    })

    await step('conector-microsoft365', async () => {
      // Microsoft 365 is a connector every AI can use (Work IQ), not a chat-only provider, and it is written for anyone.
      await go('#/configuracoes/geral', 'nav-geral') // leave the GitHub detail: the page opens on the catalog again
      await until(`!${tid('set-connectors')}`, 'saiu de Conectores')
      await go('#/configuracoes/conectores', 'set-connectors')
      await until(`!!${tid('connector-cat-microsoft365')}`, 'Microsoft 365 no catálogo de conectores')
      await click('connector-cat-microsoft365')
      await until(`!!${tid('connector-detail')} && !!${tid('connector-connect')}`, 'detalhe do Microsoft 365 com Conectar')
      const detail = await js(`${tid('connector-detail')}.innerText`)
      ok(/@microsoft\/workiq mcp/.test(detail), `comando do Work IQ no detalhe: ${detail.slice(0, 200)}`)
      ok(!/locatário|tenant|Entra ID|ID do cliente|equipe de TI|Só conversa/i.test(detail), `texto de empresa ou "só conversa" no conector: ${detail.slice(0, 300)}`)
      await shot(`conector-microsoft365-${W}`)
      await go('#/configuracoes/provedores', 'providers')
      ok(!(await js(`!!${tid('provider-m365copilot')}`)), 'o provedor de chat do Microsoft 365 ainda aparece em Provedores')
    })

    await step('configuracoes-paginas', async () => {
      // Settings opens as a modal over the mounted app; internal tab clicks replace history so closing returns to the page behind it.
      await go('#/', 'shell')
      await click('side-settings')
      await until(`!!${tid('settings')} && ${tid('nav-geral')}?.getAttribute('aria-current') === 'page'`, 'Configurações abre por cima do app')
      ok(await js(`!!${tid('conversation')}`), 'conversa desmontou ao abrir Configurações')
      ok(await js(`!!${tid('settings-backdrop')} && !!${tid('settings-close')} && !!${tid('settings-restore-defaults')}`), 'modal, fechar e restaurar padrões em Geral')
      ok(await js(`/Configurações\\s*\\/\\s*Geral/.test(document.querySelector('.settings-header .crumbs-set')?.innerText ?? '')`), 'migalha Configurações / Geral')
      // Restaurar padrões asks first: Cancel changes nothing, confirming puts this device back.
      await js(`${tid('set-confirmThreadArchive')}.click()`)
      await js(`${tid('set-displayName')}.focus()`)
      await wc.insertText('Nome do tour')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      await until(`!!${tid('reset-displayName')}`, 'nome guardado')
      await until(`${tid('settings-restore-defaults')}.disabled === false`, 'restaurar liberado depois de uma mudança')
      await click('settings-restore-defaults')
      await until(`!!${tid('settings-restore')}`, 'restaurar pede confirmação')
      await shot(`configuracoes-restaurar-${W}`)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      await until(`!${tid('settings-restore')} && !!${tid('settings')} && ${tid('set-confirmThreadArchive')}.getAttribute('aria-checked') === 'true'`, 'Esc cancela sem mudar nada')
      await click('settings-restore-defaults')
      await click('settings-restore-confirm')
      await until(`!${tid('settings-restore')} && ${tid('set-confirmThreadArchive')}.getAttribute('aria-checked') === 'false' && ${tid('set-displayName')}.value === ''`, 'confirmar restaura, e o nome também')
      await click('nav-aparencia')
      await until(`${tid('nav-aparencia')}?.getAttribute('aria-current') === 'page'`, 'trocar de aba dentro do modal')
      ok(await js(`!${tid('settings-restore-defaults')}`), 'Restaurar padrões só deve aparecer em Geral')
      await click('settings-close')
      await until(`!${tid('settings')} && !!${tid('shell')}`, 'botão fechar volta para a tela de trás')
      await click('side-settings')
      await until(`!!${tid('settings')} && ${tid('nav-geral')}?.getAttribute('aria-current') === 'page'`, 'reabrir Configurações em Geral')
      // 8 pages; compartilhar (owner), snapshots and servidores (desktop shell) depend on how the app runs. No "Em breve" anywhere.
      const { SETTINGS_PAGES, SHOWN_DEFS } = { ...require(path.join(root, 'dist', 'shared', 'settingsDefs.js')), ...require(path.join(root, 'dist', 'shared', 'settings.js')) }
      const slugs = await js(`[...document.querySelectorAll('.settings-nav a.nav-item')].map((a) => a.dataset.testid.slice(4))`)
      ok(JSON.stringify(slugs) === JSON.stringify(SETTINGS_PAGES.map((t) => t[0])), `páginas do menu: ${slugs.join(', ')}`)
      ok(!(await js(`!!document.querySelector('.nav-group')`)), 'o menu ainda tem grupos')
      const intros = { compartilhar: 'sharing-intro', servidores: 'servers-intro' }
      // What is not a plain setting but had a control in Settings: its row (data-search-target) or test id, by tab.
      const controls = { geral: ['lang', 'bots'], aparencia: ['scheme', 'themes', 'accent', 'motion', 'readSpeed', 'theme-create', 'theme-add'], provedores: ['providers', 'providers-add'],
        conversas: ['planFirst', 'enterMode', 'continueCut'], memoria: ['set-memory'], arquivadas: ['set-archived'], projetos: ['set-projects', 'personal-team'],
        codigo: ['vcs-git', 'vcs-github', 'vcs-gitlab'], worktrees: ['wtFolder', 'wtPrefix'], conectores: ['set-connectors', 'connector-new'], navegador: ['browser-profiles', 'browser-profile-add', 'browser-allowed-sites'],
        compartilhar: ['set-sharing', 'set-devices'], servidores: ['set-servers'], manutencao: ['backupAuto', 'backupFolder', 'backupKeep', 'backup-now'], importar: ['set-import'],
        diagnostico: ['set-diagnostics', 'diag-failures'], sobre: ['aboutVersion', 'aboutUpdate', 'aboutCli', 'aboutMobile', 'aboutWelcome', 'aboutUsage', 'aboutLicenses'], atalhos: ['set-keybindings'] }
      const seen = new Set(), seenTabs = new Set()
      for (const tabs of SETTINGS_PAGES) {
        await click(`nav-${tabs[0]}`)
        await until(`${tid(`nav-${tabs[0]}`)}?.getAttribute('aria-current') === 'page'`, `página ${tabs[0]}`)
        const shown = await js(`[...document.querySelectorAll('.set-tab')].map((a) => a.dataset.testid.slice(4))`)
        ok(tabs.length === 1 ? !shown.length : JSON.stringify(shown) === JSON.stringify(tabs.filter((x) => shown.includes(x))) && shown.length >= tabs.length - 1, `abas de ${tabs[0]}: ${shown.join(', ')}`)
        for (const tab of tabs.length === 1 ? tabs : shown) {
          await js(`location.hash = '#/configuracoes/${tab}'`)
          seenTabs.add(tab)
          if (tabs.length > 1) await until(`${tid(`tab-${tab}`)}?.getAttribute('aria-current') === 'page'`, `aba ${tab}`)
          for (const id of controls[tab] ?? []) await until(`!!document.querySelector('.settings-content :is([data-search-target="${id}"], [data-testid="${id}"])')`, `"${id}" na aba ${tab}`)
          for (const d of SHOWN_DEFS.filter((d) => d.page === tab && d.key !== 'providerBinaryPaths')) {
            if (await js(`!!${tid(`row-${d.key}`)}`)) seen.add(d.key)
            else ok(d.show, `ajuste ${d.key} sem lugar na aba ${tab}`)
          }
          ok(!(await js(`/Em breve|Coming soon/i.test(document.querySelector('.settings-content').innerText)`)), `ajuste "Em breve" na aba ${tab}`)
          if (intros[tab]) ok(await js(`!!${tid(intros[tab])}`), `nota introdutória ausente em ${tab}`)
          const wide = await js(`(() => { const b = document.querySelector('.settings-content .content-body'); return b.scrollWidth - b.clientWidth })()`)
          ok(wide <= 1, `rolagem horizontal na aba ${tab} (${wide}px)`)
          await sleep(200)
          await shot(`configuracoes-${tab}-${W}`)
          if (await js(`!!document.querySelector('.set-adv')`)) {
            await js(`document.querySelector('.set-adv').open = true`)
            await js(`document.querySelector('.set-adv').scrollIntoView()`)
            await shot(`configuracoes-${tab}-avancado-${W}`)
          }
        }
      }
      console.log(`[ui] ajustes com lugar: ${seen.size} de ${SHOWN_DEFS.length - 1}; só com outro ligado: ${SHOWN_DEFS.filter((d) => !seen.has(d.key) && d.key !== 'providerBinaryPaths').map((d) => d.key).join(', ')}`)
      // Narrow window: on every tab nothing scrolls sideways and no control squeezes a row's text.
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 560, height: H, deviceScaleFactor: 1, mobile: false })
      await until('innerWidth === 560', 'janela com 560px')
      const narrow = []
      for (const tab of seenTabs) {
        await js(`location.hash = '#/configuracoes/${tab}'`)
        await until(`document.querySelector('.settings-content') && location.hash.endsWith('/${tab}')`, `aba ${tab} em 560px`)
        await sleep(400)
        narrow.push(...await js(`(() => { const b = document.querySelector('.settings-content .content-body'), over = b.scrollWidth - b.clientWidth
          return [...(over > 1 ? ['${tab}: rolagem de ' + over + 'px'] : []), ...[...b.querySelectorAll('.row-text')].filter((e) => e.offsetWidth && e.offsetWidth < 100).map((e) => '${tab}: texto com ' + e.offsetWidth + 'px: ' + e.innerText.slice(0, 30))] })()`))
        await shot(`configuracoes-${tab}-560`)
      }
      await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
      ok(!narrow.length, `em 560px: ${narrow.join('; ')}`)
      // Tabs by keyboard: Tab reaches the next one, Enter opens it and the focus stays there.
      const pressKey = (keyCode) => { wc.sendInputEvent({ type: 'keyDown', keyCode }); if (keyCode === 'Return') wc.sendInputEvent({ type: 'char', keyCode }); wc.sendInputEvent({ type: 'keyUp', keyCode }) }
      await click('nav-geral')
      await js(`${tid('tab-geral')}.focus()`)
      pressKey('Tab')
      await until(`document.activeElement === ${tid('tab-atalhos')}`, 'Tab vai para a próxima aba')
      pressKey('Return')
      await until(`${tid('tab-atalhos')}.getAttribute('aria-current') === 'page' && document.activeElement === ${tid('tab-atalhos')}`, 'Enter abre a aba e o foco fica nela')
      // Old addresses open the tab that holds them now; Licenças keeps Sobre marked.
      const moved = [['avancado', 'worktrees'], ['gestao', 'conversas'], ['aparelhos', 'compartilhar'], ['backup', 'manutencao'], ['diffs', 'codigo'], ['experimental', 'diagnostico'],
        ['labs', 'diagnostico'], ['licencas', 'sobre']]
      for (const [from, to] of moved) {
        if (to === 'compartilhar' && !seen.has('relayUrl')) continue
        await js(`location.hash = '#/configuracoes/${from}'`)
        await until(`${tid(`tab-${to}`)}?.getAttribute('aria-current') === 'page'`, `#/configuracoes/${from} abre ${to}`)
      }
      await until(`${tid('set-licenses')}?.textContent.includes('monaco-editor ')`, 'a página de licenças traz a licença de cada pacote')
      // Production-style search: matching settings with page name, arrow keys move selection, Enter opens & highlights.
      const search = (q) => js(`(() => { const s = ${tid('settings-search')}; s.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(s, ${JSON.stringify(q)}); s.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await search('worktree')
      await until(`!!${tid('settings-search-results')} && !${tid('nav-geral')} && !!document.querySelector('[data-testid=settings-search-result][data-search-page=worktrees]')`, 'busca "worktree" lista ajustes de Cópias de trabalho')
      const firstId = await js(`document.querySelector('[data-testid=settings-search-result][aria-selected=true]')?.dataset.searchId`)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Down' })
      await until(`document.querySelector('[data-testid=settings-search-result][aria-selected=true]')?.dataset.searchId !== ${JSON.stringify(firstId)}`, 'seta para baixo move a seleção da busca')
      const pickedPage = await js(`document.querySelector('[data-testid=settings-search-result][aria-selected=true]')?.dataset.searchPage`)
      ok(!!pickedPage, 'resultado selecionado sem página')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      await until(`!${tid('settings-search-results')} && ${tid(`tab-${pickedPage}`)}?.getAttribute('aria-current') === 'page'`, `Enter abre ${pickedPage}`)
      await until(`!!document.querySelector('[data-testid=settings] [data-search-hit]')`, 'Enter destaca o ajuste escolhido')
      // The names used before still find their settings.
      for (const [q, tab] of [['Provedores', 'provedores'], ['Threads', 'threads'], ['Diffs', 'codigo'], ['Labs', 'diagnostico'], ['Experimental', 'diagnostico'], ['Ambientes', 'servidores'],
        ['Manutenção', 'manutencao'], ['SnapShots', 'snapshots'], ['Controle de versão', 'codigo'], ['Tarefas agendadas', 'rotinas']]) {
        await search(q)
        if (['servidores', 'snapshots'].includes(tab) && !seenTabs.has(tab)) continue
        await until(`!!document.querySelector('[data-testid=settings-search-result][data-search-page=${tab}]')`, `busca "${q}" acha ${tab}`)
      }
      await search('mem') // Memória / Memory
      await until(`!!document.querySelector('[data-testid=settings-search-result][data-search-page=memoria]')`, 'busca "mem" acha a página Memória')
      await shot(`configuracoes-busca-${W}`)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      await until(`!${tid('settings-search-results')} && !!${tid('nav-geral')}`, 'Esc limpa a busca antes de fechar')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      await until(`!${tid('settings')} && !!${tid('shell')}`, 'Esc fecha Configurações de volta para o app')
    })

    await step('configuracoes-rotinas-antigo', async () => {
      // Rotinas left Settings: the old address opens the page, Back returns to where the person was, and Settings closes as before.
      if (!(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`)
      await go('#/uso', 'nav-more')
      await js(`location.hash = '#/configuracoes/rotinas'`)
      await until(`location.hash === '#/rotinas' && !!${tid('routines')} && !${tid('settings')}`, 'endereço antigo abre a página Rotinas')
      await shot(`rotinas-${W}`)
      await js('history.back()')
      await until(`location.hash === '#/uso' && !${tid('routines')}`, 'voltar sai de Rotinas para a tela de antes')
      // From inside Settings (its search result), closing the page behind stays right.
      await click('side-settings')
      await until(`!!${tid('settings')}`, 'Configurações aberta')
      await js(`(() => { const s = ${tid('settings-search')}; s.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(s, 'tarefas agendadas'); s.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await until(`!!document.querySelector('[data-search-id=routines]')`, 'busca acha Rotinas')
      await js(`document.querySelector('[data-search-id=routines]').click()`)
      await until(`location.hash === '#/rotinas' && !${tid('settings')}`, 'resultado abre a página Rotinas')
      await click('side-settings')
      await until(`!!${tid('settings')}`, 'Configurações sobre Rotinas')
      await click('settings-close')
      await until(`location.hash === '#/rotinas' && !${tid('settings')}`, 'fechar volta para Rotinas')
      await js('history.back()')
      await until(`location.hash === '#/uso'`, 'voltar de novo chega em Uso')
    })

    await step('linha-de-baixo', async () => {
      if (!(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`)
      await go('#/', 'nav-more')
      const names = await js(`[...document.querySelectorAll('.side-foot .foot-item')].map((e) => e.innerText.trim())`)
      ok(JSON.stringify(names) === JSON.stringify(['Bots', 'Rotinas', 'Cérebro', 'Mais', 'Configurações']), `linha de baixo: ${names.join(', ')}`)
      const pressKey = (keyCode) => { wc.sendInputEvent({ type: 'keyDown', keyCode }); if (keyCode === 'Return') wc.sendInputEvent({ type: 'char', keyCode }); wc.sendInputEvent({ type: 'keyUp', keyCode }) }
      // Mais by keyboard: Enter opens with the first item focused, arrows move, Esc gives the focus back, Enter goes.
      await js(`${tid('nav-more')}.focus()`)
      pressKey('Return')
      await until(`document.activeElement === ${tid('nav-usage')}`, 'Mais abre com o foco no primeiro item')
      await shot(`mais-${W}`)
      pressKey('Down')
      await until(`document.activeElement === ${tid('nav-prs')}`, 'seta para baixo')
      pressKey('Escape')
      await until(`!${tid('nav-usage')} && document.activeElement === ${tid('nav-more')}`, 'Esc fecha e devolve o foco')
      pressKey('Return')
      await until(`document.activeElement === ${tid('nav-usage')}`, 'Mais de novo')
      pressKey('End')
      await until(`document.activeElement === ${tid('nav-archived')}`, 'End vai ao último')
      pressKey('Up')
      pressKey('Return')
      await until(`location.hash === '#/equipe' && ${tid('nav-more')}.classList.contains('on') && !${tid('nav-team')}`, 'Enter abre Equipe e Mais fica marcado')
      await go('#/', 'nav-more')
      // Every width and theme: nothing cut, only the gear may lose its word.
      for (const [w, side] of [[1440, '200px'], [1440, '280px'], [900, ''], [560, '']]) for (const theme of ['dark', 'light']) {
        nativeTheme.themeSource = theme
        await expectHtml({ theme }, `tema ${theme}`)
        await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false })
        await js(`document.documentElement.style.${side ? `setProperty('--side-w', '${side}')` : `removeProperty('--side-w')`}`)
        await sleep(250)
        const cut = await js(`[...document.querySelectorAll('.side-foot .foot-item span')].filter((e) => e.offsetWidth && e.scrollWidth > e.parentElement.clientWidth + 1).map((e) => e.innerText)`)
        ok(!cut.length, `nomes cortados em ${w}/${side}: ${cut.join(', ')}`)
        await shot(`linha-de-baixo-${w}${side && `-${side}`}-${theme}`)
        if (side) continue
        for (const tab of ['geral', 'aparencia']) {
          await go(`#/configuracoes/${tab}`, 'settings')
          const wide = await js(`(() => { const b = document.querySelector('.settings-content .content-body'); return b.scrollWidth - b.clientWidth })()`)
          ok(wide <= 1, `rolagem horizontal em ${tab} com ${w}px`)
          await shot(`configuracoes-${tab}-${w}-${theme}`)
        }
        await go('#/', 'shell')
      }
      nativeTheme.themeSource = 'light'
      await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
      await js(`document.documentElement.style.removeProperty('--side-w')`)
      for (const tab of ['geral', 'aparencia']) {
        await go(`#/configuracoes/${tab}`, 'settings')
        await shot(`configuracoes-${tab}-light-${W}`)
      }
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark' }, 'de volta ao escuro')
      await go('#/', 'shell')
    })

    await step('snapshots', async () => {
      if (!(await js(`!!${tid('shell')}`))) await go('#/', 'shell')
      await go('#/configuracoes/snapshots', 'set-snapshots')
      await until(`!!${tid('set-snapShotEnabled')}`, 'chave de SnapShots')
      await shot(`snapshots-off-${W}`)
      await click('set-snapShotEnabled')
      await until(`!!${tid('set-snapShotShortcut')} && !!${tid('set-snapShotSound')} && !!${tid('set-snapShotFlash')} && !!${tid('snapshot-capture-now')}`, 'opções de SnapShots abertas')
      await until(`!!${tid('snapshot-status')}`, 'status de SnapShots pronto')
      await shot(`snapshots-dark-${W}`)
      nativeTheme.themeSource = 'light'
      await expectHtml({ theme: 'light' }, 'SnapShots no tema claro')
      await shot(`snapshots-light-${W}`)
      nativeTheme.themeSource = 'dark'
      await expectHtml({ theme: 'dark' }, 'SnapShots de volta ao escuro')
      // Trigger capture through desktop IPC and verify the attachment chip lands in the focused composer.
      await click('snapshot-capture-now')
      await click('settings-close')
      await until(`!${tid('settings')} && !!${tid('shell')}`, 'Configurações fechou após captura')
      await until(`!!document.querySelector('[data-testid=chip][data-img]')`, 'chip de imagem anexado no compositor')
      await shot(`snapshots-chip-${W}`)
      await js(`document.querySelector('[data-testid=chip] .cmp-att-x')?.click()`)
      await until(`!document.querySelector('[data-testid=chip]')`, 'chip removido')
      await go('#/configuracoes/snapshots', 'set-snapShotEnabled')
      await click('set-snapShotEnabled')
      await click('settings-close')
      await until(`!${tid('settings')} && !!${tid('shell')}`, 'SnapShots desligado e fechado')
    })

    await step('backup', async () => {
      if (!(await js(`!!${tid('shell')}`))) await win.loadURL(`${BASE}/#/`)
      // Backup is the first tab of Backup e sistema (slug manutencao): the old address still lands there.
      await go('#/configuracoes/backup', 'backup-now')
      ok(await js(`${tid('nav-manutencao')}?.getAttribute('aria-current') === 'page'`), 'o endereço antigo do backup não abre Backup e sistema')
      await click('backup-now')
      await until(`!!document.querySelector('.backup-row')`, 'uma cópia na lista')
      await js(`${tid('backup-now')}.scrollIntoView()`)
      await shot(`backup-${W}`)
    })

    await step('sem-token', async () => {
      const real = TOKEN
      TOKEN = 'token-de-outra-execucao' // a token from an earlier launch: every /api call is 401
      await win.loadURL('about:blank') // a real reload: the page asks for the token again
      try {
        await win.loadURL(`${BASE}/#/`)
        await until(`!!${tid('band-token')}`, 'faixa pedindo o link completo')
        ok(/link completo/.test(await js(`${tid('band-token')}.innerText`)), 'a faixa não diz para abrir o link completo')
        await shot(`sem-token-${W}`)
      } finally {
        TOKEN = real
      }
    })
  } catch (err) {
    problems.push([current, `harness: ${err?.stack ?? err}`])
  }

  if (tokens.some((t) => output.includes(t))) problems.push(['fim', 'o token da API apareceu na saída do motor'])
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ steps, problems }, null, 2))
  console.log(`\n[ui] passos: ${steps.filter((s) => s.ok).length}/${steps.length} ok`)
  for (const [s, m] of problems) console.log(`[ui] FALHA ${s}: ${m}`)
  console.log(`[ui] capturas e report.json em ${OUT}`)
  clearTimeout(watchdog)
  win.destroy()
  await finish(problems.length ? 1 : 0)
})
