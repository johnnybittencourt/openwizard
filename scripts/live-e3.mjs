// E3 live run on the owner's real Claude login: the built app (engine + UI in Electron), model haiku, tiny prompts, a
// temp OPENWIZARD_HOME and a temp Git project (README.md "ok", identity only in that repo, main pushed to a local bare
// origin; Git config isolated). Steps in priority order; a screenshot and the cost of each step in live.json. Spends real
// tokens: the stage cap is US$0.10 including the E3 recordings already made, so the guard stops the tail at
// min(US$0.06, cap - recordings - margin), read from /api/usage after every step. A plan turn costs ~US$0.07 (recording
// claude-plan): with less budget left, step 2 skips plan mode and asks for the file directly (noted in live.json).
// Usage: npm run build && OPENWIZARD_LIVE=1 node scripts/live-e3.mjs [--opencode] [--spent=<usd>]
//   --opencode     step 12 on OpenCode's free model (US$0): one question turn, one plan turn
//   --spent=<usd>  what this stage already spent outside the app (default: the E3 recordings' own total_cost_usd)
//   OPENWIZARD_LIVE_ONLY=1-guiar-ferramenta,7-guiar-reinicio runs only those steps (steps 3-6 need step 2).
// Output: OPENWIZARD_UI_OUT/live-e3 (default <tmpdir>/openwizard-ui-e3/live-e3): live-e3-<step>.png and live.json.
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
const OUT = path.join(path.resolve(process.env[`${brand.envPrefix}_UI_OUT`] || path.join(os.tmpdir(), 'openwizard-ui-e3')), 'live-e3')
const CAP = 0.1 // the whole E3 stage: recordings + this run
const GUARD = 0.06 // this run alone
const MARGIN = 0.004 // one more step may land after the last check
const PLAN_COST = 0.08
const RECORDINGS = ['claude-steer-late', 'claude-steer-then-stop', 'claude-steer-during-approval', 'claude-ask-question', 'claude-question-full',
  'claude-plan', 'claude-edit-file', 'claude-todos']
const args = process.argv.slice(2)

if (process.env[`${brand.envPrefix}_LIVE`] !== '1') {
  console.error(`Gasta tokens de verdade no seu login do Claude. Rode com ${brand.envPrefix}_LIVE=1.`)
  process.exit(2)
}

/** The stage's spend outside this run: the last total_cost_usd of each E3 recording (the session total). */
function recordedSpend() {
  const flag = args.find((a) => a.startsWith('--spent='))
  if (flag) return Number(flag.slice(8)) || 0
  let sum = 0
  for (const r of RECORDINGS) {
    const f = path.join(root, 'engine', 'providers', 'recordings', `${r}.jsonl`)
    if (!fs.existsSync(f)) continue
    let last = 0
    for (const l of fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
      const e = JSON.parse(l)
      try {
        const m = e.line && JSON.parse(e.line)
        if (m?.type === 'result' && typeof m.total_cost_usd === 'number') last = m.total_cost_usd
      } catch {}
    }
    sum += last
  }
  return sum
}

if (!process.versions.electron) {
  const env = { ...process.env, OO_LIVE_RECORDED: String(recordedSpend()) }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(require('electron'), [fileURLToPath(import.meta.url), ...args], { env, stdio: 'inherit' })
  child.on('exit', (code) => process.exit(code ?? 1))
} else void live()

async function live() {
  const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron')
  const { startOnSavedPort, stopEngine } = require(path.join(root, 'desktop', 'engine.cjs'))
  const { format } = await import(pathToFileURL(path.join(root, 'dist', 'shared', 'i18n', 'index.js')).href)
  const T = (k, v) => format('pt-BR', k, v)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), `${brand.id}-live3-`))
  const REPO = path.join(HOME, 'projeto')
  const ORIGIN = path.join(HOME, 'origin.git')
  const CWD = path.join(HOME, 'vazia')
  fs.mkdirSync(CWD)
  fs.writeFileSync(path.join(CWD, 'README.md'), 'ok\n')
  // Git isolated from the owner's config (never read or written); identity only inside the temp repo.
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(HOME, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
  fs.writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, '')
  const git = (cwd, ...a) => {
    const r = spawnSync('git', a, { cwd, env: gitEnv, encoding: 'utf8', windowsHide: true })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  fs.mkdirSync(REPO)
  git(REPO, 'init', '-q', '-b', 'main')
  git(REPO, 'config', 'user.name', 'Prova ao vivo')
  git(REPO, 'config', 'user.email', 'prova@example.invalid')
  fs.writeFileSync(path.join(REPO, 'README.md'), 'ok\n')
  git(REPO, 'add', '-A')
  git(REPO, 'commit', '-q', '-m', 'início')
  git(HOME, 'init', '-q', '--bare', '-b', 'main', ORIGIN)
  git(REPO, 'remote', 'add', 'origin', ORIGIN)
  git(REPO, 'push', '-q', '-u', 'origin', 'main')
  fs.mkdirSync(OUT, { recursive: true })
  const recorded = Number(process.env.OO_LIVE_RECORDED) || 0
  const limit = Math.min(GUARD, CAP - recorded - MARGIN)
  const report = { steps: [], recorded, limit: +limit.toFixed(4), appUsd: 0, totalUsd: recorded, notes: [], skipped: [] }

  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('lang', 'pt-BR')
  app.setPath('userData', path.join(HOME, 'electron'))
  app.on('window-all-closed', () => {})
  await app.whenReady()
  nativeTheme.themeSource = 'dark'
  let engine = null
  let code = 1
  try {
    if (limit <= 0) throw new Error(`sem orçamento: as gravações já gastaram US$ ${recorded.toFixed(4)} de ${CAP}`)
    const started = await startOnSavedPort(path.join(root, 'dist', 'engine', 'main.js'), path.join(HOME, 'port'), {
      env: { [`${brand.envPrefix}_HOME`]: HOME, GIT_CONFIG_GLOBAL: gitEnv.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: '1' },
      onOutput: (d) => fs.appendFileSync(path.join(OUT, 'engine-live.log'), d) })
    engine = started.child
    const BASE = started.url
    const auth = { authorization: `Bearer ${started.token}` }
    ipcMain.handle('desktop:token', () => started.token)
    ipcMain.on('desktop:theme', () => {})
    const api = async (p, body) => (await fetch(BASE + p, body ? { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers: auth })).json()
    const cmd = async (type, payload) => {
      const r = await api('/api/commands', { id: randomUUID(), type, payload })
      if (r.receipt?.status !== 'accepted') throw new Error(`${type}: ${JSON.stringify(r)}`)
      return r
    }
    const spent = async () => {
      const u = await api('/api/usage?days=1')
      report.appUsd = u.byAgent.reduce((a, x) => a + x.costUsd, 0)
      report.totalUsd = report.appUsd + recorded
      return report.appUsd
    }
    await spent()

    const win = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, show: false, paintWhenInitiallyHidden: true,
      webPreferences: { contextIsolation: true, sandbox: true, offscreen: true, preload: path.join(root, 'desktop', 'preload.cjs') } })
    const wc = win.webContents
    // Page errors and failed API calls go next to the engine log, for a failed step's story.
    wc.on('console-message', (e) => e.level === 'error' && fs.appendFileSync(path.join(OUT, 'engine-live.log'), `[página] ${e.message}\n`))
    wc.session.webRequest.onCompleted((d) => d.statusCode >= 400 && fs.appendFileSync(path.join(OUT, 'engine-live.log'), `[página] HTTP ${d.statusCode} ${d.method} ${new URL(d.url).pathname}\n`))
    await win.loadURL('about:blank')
    wc.debugger.attach('1.3')
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    const js = (c) => wc.executeJavaScript(c)
    const tid = (id) => `document.querySelector('[data-testid=${id}]')`
    const all = (id) => `[...document.querySelectorAll('[data-testid=${id}]')]`
    const until = async (c, what, ms = 90_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (await js(c).catch(() => false)) return
      throw new Error(`tempo esgotado: ${what}`)
    }
    const shot = async (name) => {
      await sleep(400)
      wc.invalidate()
      await sleep(200)
      fs.writeFileSync(path.join(OUT, `live-e3-${name}.png`), (await wc.capturePage(undefined, { stayHidden: true })).toPNG())
    }
    const snap = (id) => api(`/api/conversations/${encodeURIComponent(id)}`)
    const convId = async () => decodeURIComponent(await js('location.hash.slice(4)'))
    /** approve: clicks Aprovar when the CLI asks (level edits still asks when it sees the file outside its folder). */
    const idle = async (id, ms = 120_000, approve = '') => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
        if (approve && await js(`!!${tid('approve')}`)) (await js(`${tid('approve')}.click()`), report.notes.push(`${approve}: pediu aprovação (Aprovar).`))
        const s = await snap(id)
        if (!s?.queue) continue // not created yet (a draft waiting for its worktree)
        // Queue rows are kind 'message' (the sender is not in the row). A message waiting on a busy lane still runs;
        // only one held after Parar (until the person's next message) or failed never does.
        if (!s.turn && !s.queue.some((q) => q.kind === 'message' && q.holdReason !== 'stopped' && q.state !== 'failed')) return s
      }
      throw new Error('o turno não terminou')
    }
    const key = (keyCode, modifiers = []) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      if (keyCode === 'Enter' && !modifiers.length) wc.sendInputEvent({ type: 'char', keyCode: '\r' })
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    }
    const MOD = process.platform === 'darwin' ? 'meta' : 'control'
    /** Types into the composer and presses Enter (or Ctrl/Cmd+Enter). */
    const type = async (s, mods = []) => {
      await js(`${tid('composer-input')}.focus()`)
      await wc.insertText(s)
      await sleep(200)
      key('Enter', mods)
      await until(`!${tid('composer-input')}.value`, 'a caixa esvaziou', 5000)
    }
    const running = async (id, ms = 60_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) if ((await snap(id)).turn?.state === 'running') return
      throw new Error('o turno não começou')
    }
    const lastReply = async (id) => (await snap(id)).messages.filter((m) => m.author === 'agent').at(-1)?.text ?? ''
    const go = async (id) => {
      await js(`location.hash = '#/c/${id}'`)
      await until(`!!${tid('composer-input')} && !!${tid('timeline')}`, 'conversa aberta', 20_000)
    }
    const ONLY = process.env[`${brand.envPrefix}_LIVE_ONLY`]?.split(',')
    let stop = false
    /** free: the step makes no model call (Mudanças, Editar a partir daqui, Git), so it still runs after the guard tripped. */
    const step = async (name, fn, free = false) => {
      if (ONLY && !ONLY.includes(name)) return
      if (stop && !free) return void report.skipped.push(name)
      const t0 = Date.now()
      const before = await spent()
      let error = null
      try {
        await fn()
      } catch (e) {
        error = e.message
      }
      await shot(error ? `${name}-falha` : name).catch(() => {})
      const after = await spent()
      report.steps.push({ name, ok: !error, ms: Date.now() - t0, error, usd: +(after - before).toFixed(5), appUsd: +after.toFixed(5) })
      console.log(`[live] ${error ? 'FAIL' : 'ok  '} ${name} — US$ ${(after - before).toFixed(4)} (app ${after.toFixed(4)} / limite ${limit.toFixed(4)})${error ? ` — ${error}` : ''}`)
      if (after > limit) (stop = true), report.notes.push(`Parou depois de ${name}: US$ ${after.toFixed(4)} > ${limit.toFixed(4)}.`)
    }

    await cmd('agent.create', { agentId: 'claude', name: 'Claude', provider: 'claude', model: 'haiku', level: 'ask' })
    await cmd('agent.create', { agentId: 'claude-ed', name: 'Edita', provider: 'claude', model: 'haiku', level: 'edits' })
    const seed = `live-${randomUUID().slice(0, 8)}`
    await cmd('conversation.create', { conversationId: seed, agentId: 'claude-ed', cwd: REPO, title: 'Projeto ao vivo' })
    await cmd('project.create', { projectId: 'p-live', name: 'projeto', conversationId: seed })
    const conv = `live-${randomUUID().slice(0, 8)}`
    await cmd('conversation.create', { conversationId: conv, agentId: 'claude', cwd: CWD, title: 'Prova ao vivo E3' })
    await win.loadURL(`${BASE}/#/c/${conv}`)
    await until(`!!${tid('composer-input')}`, 'conversa aberta', 20_000)
    for (const end = Date.now() + 30_000; Date.now() < end; await sleep(300))
      if ((await api('/api/state')).providers?.some((p) => p.id === 'claude' && ['ok', 'unverified'].includes(p.status))) break

    let firstReply = null
    await step('1-guiar-ferramenta', async () => {
      await type('Rode `sleep 3 && echo a` e depois diga fim.')
      for (const end = Date.now() + 60_000; Date.now() < end; await sleep(200)) {
        if (await js(`!!${tid('approve')}`)) (await js(`${tid('approve')}.click()`), report.notes.push('1: o Bash pediu aprovação (Permitir).'))
        if ((await snap(conv)).turns?.at(-1) && (await js(`${all('tool-row')}.length > 0`))) break
      }
      await until(`${all('tool-row')}.length > 0`, 'a ferramenta começou', 30_000)
      await js(`${tid('composer-input')}.focus()`)
      await wc.insertText('Diga também: B')
      const title = await js(`${tid('send')}?.title ?? ''`)
      report.notes.push(`1: título do botão ao guiar: "${title}"`)
      key('Enter')
      const s = await idle(conv)
      const m = s.messages.find((x) => x.text === 'Diga também: B')
      report.notes.push(`1: guiou ${m?.steered ?? '?'}; turnos com resposta: ${new Set(s.messages.filter((x) => x.author === 'agent').map((x) => x.turnId)).size}`)
      if (!/\bB\b/.test(await lastReply(conv))) throw new Error(`a resposta não tem B: ${await lastReply(conv)}`)
      firstReply = conv
    })

    let wt = null
    await step('2-worktree-plano-implementar', async () => {
      await go(seed)
      // The project becomes the sidebar scope (header crumb), so its draft has "Onde roda".
      await until(`document.querySelector('button.crumb')?.innerText === 'projeto'`, 'cabeçalho do projeto', 10_000)
      await js(`document.querySelector('button.crumb').click()`)
      await js(`${tid('new-chat')}.click()`)
      await until(`location.hash === '#/novo' && !!${tid('where-chip')}`, 'rascunho do projeto com "Onde roda"', 20_000)
      await js(`(() => { const s = document.querySelector('select[aria-label=${JSON.stringify(T('cmp.agent'))}]'); if (!s) return
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'claude-ed'); s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await js(`${tid('where-chip')}.click()`)
      await until(`!!${tid('where-worktree')}`, 'menu "Onde roda"', 5000)
      await js(`${tid('where-worktree')}.click()`)
      const plan = limit - (await spent()) >= PLAN_COST
      if (plan) await js(`${tid('plan-toggle')}?.getAttribute('aria-pressed') !== 'true' && ${tid('plan-toggle')}?.click()`)
      else report.notes.push(`2: sem orçamento para um turno de plano (~US$ ${PLAN_COST}): pediu o arquivo direto.`)
      await type(plan ? 'Planeje criar a.txt com o texto oi.' : 'Crie a.txt com o texto oi.')
      await until(`location.hash.startsWith('#/c/')`, 'conversa criada', 30_000)
      wt = await convId()
      if (plan) {
        await until(`!!${tid('implement')}`, 'cartão do plano', 120_000)
        await js(`${tid('implement')}.click()`)
        await sleep(1500)
      }
      const s = await idle(wt, 180_000, '2')
      if (!s.conversation.worktree) throw new Error('a conversa não está num worktree')
      if (!/^oi\s*$/.test(fs.readFileSync(path.join(s.conversation.cwd, 'a.txt'), 'utf8'))) throw new Error('a.txt não tem "oi"')
      if (fs.existsSync(path.join(REPO, 'a.txt'))) throw new Error('a.txt caiu na pasta do projeto')
    })
    await step('3-mudancas-ultimo-turno', async () => {
      await go(wt)
      if (!(await js(`!!${tid('panel-tab-changes')}`))) await js(`${tid('panel-toggle')}.click()`)
      await until(`!!${tid('panel-tab-changes')}`, 'painel', 5000)
      await js(`${tid('panel-tab-changes')}.click()`)
      await until(`${all('diff-file')}.some((e) => e.innerText.includes('a.txt'))`, 'a.txt em Mudanças', 30_000)
    }, true)
    await step('4-comentar-linha', async () => {
      await js(`${all('diff-line')}.find((e) => e.innerText.includes('oi'))?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`)
      await js(`${tid('diff-comment-add')}.click()`)
      await until(`!!${tid('diff-comment-box')}`, 'caixa de comentário', 5000)
      await js(`(${tid('diff-comment-box')}.querySelector('textarea') ?? ${tid('diff-comment-box')}).focus()`)
      await wc.insertText('troque oi por olá')
      await js(`${tid('diff-comment-save')}.click()`)
      await until(`${all('comment-chip')}.length === 1`, 'chip do comentário', 5000)
      await type('Aplique o comentário.')
      const s = await idle(wt, 120_000, '4')
      if (!/olá/.test(fs.readFileSync(path.join(s.conversation.cwd, 'a.txt'), 'utf8'))) throw new Error('a.txt não mudou para "olá"')
    })
    await step('5-editar-a-partir-daqui', async () => {
      // From the comment turn (step 4) when it ran; else from step 2's own message (then a.txt goes away).
      const cwd = (await snap(wt)).conversation.cwd
      const read = () => (fs.existsSync(path.join(cwd, 'a.txt')) ? fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8') : null)
      const orig = read()
      const c = await js(`${all('msg-person')}.findIndex((e) => e.innerText.includes('Aplique o comentário.'))`)
      const i = c >= 0 ? c : 0
      await js(`${all('msg-person')}[${i}].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`)
      await js(`(${all('msg-person')}[${i}].querySelector('[data-testid=msg-rewind]') ?? ${tid('msg-rewind')}).click()`)
      await until(`!!${tid('rewind-files')} && !${tid('rewind-files')}.disabled`, 'diálogo com "Voltar conversa e arquivos"', 15_000)
      await shot('5-dialogo')
      await js(`${tid('rewind-files')}.click()`)
      await until(`!${tid('rewind-dialog')}`, 'voltou', 30_000)
      const back = read()
      if (c >= 0 ? !/^oi\s*$/.test(back ?? '') : back !== null) throw new Error(`a.txt não voltou: ${JSON.stringify(back)}`)
      await js(`${tid('toast-undo')}.click()`)
      for (let k = 0; k < 60 && read() !== orig; k++) await sleep(250)
      if (read() !== orig) throw new Error(`Desfazer não trouxe a.txt: ${JSON.stringify(read())}`)
      await js(`(() => { const e = ${tid('composer-input')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    }, true)
    await step('6-commit-push-pr', async () => {
      await go(wt)
      await until(`${tid('git-next')}?.innerText.includes(${JSON.stringify(T('git.commit'))})`, '"Commit"', 30_000)
      await js(`${tid('git-next')}.click()`)
      await until(`!!${tid('commit-submit')}`, 'diálogo de commit', 10_000)
      await js(`${tid('commit-submit')}.click()`)
      await until(`${tid('git-next')}?.innerText.includes(${JSON.stringify(T('git.push'))})`, '"Push"', 30_000)
      await js(`${tid('git-next')}.click()`)
      await until(`(${tid('git-next')}?.title ?? '') === ${JSON.stringify(T('error.not_github'))} || document.body.innerText.includes(${JSON.stringify(T('error.not_github'))})`, '"Abrir PR só funciona com GitHub."', 30_000)
      const branch = (await snap(wt)).conversation.worktree.branch
      if (!git(ORIGIN, 'branch', '--list', branch)) throw new Error('o ramo não chegou ao remoto local')
    }, true)
    await step('7-guiar-reinicio', async () => {
      await go(conv)
      await type('Conte de 1 a 40 por extenso.')
      await until(`${all('msg-agent')}.at(-1)?.innerText.includes('um') || ${all('msg-agent')}.at(-1)?.innerText.includes('Um')`, 'primeiro texto', 60_000)
      await js(`${tid('composer-input')}.focus()`)
      await wc.insertText('Pare e diga só: C')
      key('Enter')
      const s = await idle(conv)
      report.notes.push(`7: guiou ${s.messages.find((x) => x.text === 'Pare e diga só: C')?.steered ?? '?'}`)
      if (!/\bC\b/.test(await lastReply(conv))) throw new Error(`a resposta não tem C: ${await lastReply(conv)}`)
    })
    await step('8-enfileirar', async () => {
      await type('Conte de 1 a 15 por extenso.')
      await running(conv)
      await js(`${tid('composer-input')}.focus()`)
      await wc.insertText('Diga só: fila')
      key('Enter', [MOD])
      await until(`${all('queue-row')}.length === 1`, 'linha na bandeja', 10_000)
      await shot('8-bandeja')
      await idle(conv)
      if (!/fila/i.test(await lastReply(conv))) throw new Error(`a fila não rodou depois: ${await lastReply(conv)}`)
    })
    await step('9-parar-retomar', async () => {
      await type('Conte de 1 a 300, um por linha.')
      await running(conv)
      await js(`${tid('composer-input')}.focus()`)
      await wc.insertText('Diga só: depois')
      key('Enter', [MOD])
      await until(`${all('queue-row')}.length === 1`, 'na fila', 10_000)
      await until(`!!${tid('stop-composer')}`, 'Parar', 10_000)
      await js(`${tid('stop-composer')}.click()`)
      await until(`!!${tid('queue-resume')}`, '"Fila parada" com Retomar fila', 30_000)
      await shot('9-fila-parada')
      await js(`${tid('queue-resume')}.click()`)
      for (let i = 0; i < 40 && (await snap(conv)).queue.length; i++) await sleep(250) // the hold lifts, then the row starts
      await idle(conv)
      if (!/depois/i.test(await lastReply(conv))) throw new Error(`Retomar fila não rodou: ${await lastReply(conv)}`)
    })
    await step('10-pergunta-tecla-2', async () => {
      await type('Use a ferramenta AskUserQuestion para me perguntar se prefiro azul ou verde. Depois diga só a cor escolhida.')
      for (const end = Date.now() + 90_000; Date.now() < end; await sleep(300)) {
        if (await js(`${all('question-option')}.length >= 2`)) break
        if (!(await snap(conv)).turn) return void report.notes.push('10: sem pergunta estruturada (o modelo perguntou em texto).')
      }
      await js(`${tid('composer-input')}.focus()`)
      key('2')
      await sleep(500)
      if (await js(`!!${tid('question-next')}`)) await js(`${tid('question-next')}.click()`)
      await idle(conv)
      report.notes.push(`10: resposta "${(await lastReply(conv)).slice(0, 80)}"`)
    })
    await step('11-bifurcar', async () => {
      await go(firstReply ?? conv)
      await js(`${all('msg-agent')}[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`)
      await js(`(${all('msg-agent')}[0].querySelector('[data-testid=msg-fork]') ?? ${tid('msg-fork')}).click()`)
      await until(`!!${tid('forked')}`, 'conversa bifurcada', 15_000)
      const fork = await convId()
      await type('Diga só: ok')
      await idle(fork)
      if (!/ok/i.test(await lastReply(fork))) throw new Error(`fork: ${await lastReply(fork)}`)
    })
    if (args.includes('--opencode'))
      await step('12-opencode-pergunta-plano', async () => {
        await cmd('agent.create', { agentId: 'opencode', name: 'OpenCode', provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free', level: 'ask' })
        const oc = `live-oc-${randomUUID().slice(0, 8)}`
        await cmd('conversation.create', { conversationId: oc, agentId: 'opencode', cwd: CWD })
        await go(oc)
        await type('Use a ferramenta question para me perguntar: azul ou verde?')
        for (const end = Date.now() + 120_000; Date.now() < end; await sleep(500)) {
          if (await js(`${all('question-option')}.length >= 2`)) {
            await js(`${tid('composer-input')}.focus()`)
            key('2')
            await sleep(500)
            if (await js(`!!${tid('question-next')}`)) await js(`${tid('question-next')}.click()`)
            break
          }
          if (!(await snap(oc)).turn) break
        }
        await idle(oc, 180_000)
        await js(`${tid('plan-toggle')}?.getAttribute('aria-pressed') !== 'true' && ${tid('plan-toggle')}?.click()`)
        await type('Planeje criar a.txt com o texto oi. Não crie ainda.')
        await idle(oc, 180_000)
        if (fs.existsSync(path.join(CWD, 'a.txt'))) throw new Error('o plano criou a.txt')
      })
    code = report.steps.every((s) => s.ok) ? 0 : 1
    win.destroy()
  } catch (e) {
    console.error(`[live] parou: ${e.message}`)
    report.notes.push(`parou: ${e.message}`)
  } finally {
    await stopEngine(engine)
    fs.writeFileSync(path.join(OUT, 'live.json'), JSON.stringify(report, null, 2))
    for (const n of report.notes) console.log(`[live] nota: ${n}`)
    console.log(`[live] capturas e live.json em ${OUT}`)
    console.log(`[live] gasto: app US$ ${report.appUsd.toFixed(4)} + gravações US$ ${recorded.toFixed(4)} = US$ ${report.totalUsd.toFixed(4)} (teto ${CAP})`)
    try {
      fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {}
    app.exit(code)
  }
}
