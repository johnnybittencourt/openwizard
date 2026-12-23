// Claude scenarios: the production argv (claudeArgs from dist) with --model haiku, user hooks on, strict empty MCP.
// All scenarios share one empty temp folder: Claude keeps sessions per folder (resume, in-use and compact need it).
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { cleanEnv, finish, freshDir, isFile, json, need, outDir, R, record, root } from './common.mjs'

const dist = (f) => import(pathToFileURL(path.join(root, 'dist', 'engine', f)).href)
const { claudeArgs, CLAUDE_PROMPT_FLAGS } = await dist('providers/claude.js')
const { findCli } = await dist('procs.js')

const MODEL = 'haiku'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const user = (text, uuid = randomUUID()) => ({ type: 'user', uuid, message: { role: 'user', content: text } })
const prevSession = (scenario) => {
  const f = path.join(outDir, `claude-${scenario}.jsonl`)
  if (!isFile(f)) throw new Error(`grave "claude ${scenario}" antes`)
  const a = R.parseRecording(fs.readFileSync(f, 'utf8')).header.args
  return a[a.indexOf('--session-id') + 1]
}
const args = (o = {}) => claudeArgs({ model: MODEL, level: 'ask', systemPrompt: '', nativeId: randomUUID(), started: false, ...o })
let spent = 0
const isResult = (e) => e.type === 'result'
// Slash-command output echoes the owner's own hooks (paths, tool names): keep the tag, drop the text.
const LOCAL_OUT = /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g
const dropLocalOut = (e) => (e.line?.includes('<local-command-stdout>') ? { ...e, line: e.line.replace(LOCAL_OUT, '<local-command-stdout><dropped></local-command-stdout>') } : e)
// Tool input streams in fragments that can split a path (the sanitizer sees "C", ":\Users\na", "me..."): each block's
// whole input goes into its first fragment, the others stay empty, so the path is sanitized whole.
function joinToolInput(events) {
  const parsed = events.map((e) => (e.dir === 'out' && e.line?.includes('"input_json_delta"') ? JSON.parse(e.line) : null))
  const first = new Map()
  parsed.forEach((m) => {
    if (!m || m.event?.delta?.type !== 'input_json_delta') return
    const k = `${m.api_message_id}:${m.event.index}`
    if (!first.has(k)) first.set(k, m)
    else first.get(k).event.delta.partial_json += m.event.delta.partial_json, (m.event.delta.partial_json = '')
  })
  return events.map((e, i) => (parsed[i] ? { ...e, line: JSON.stringify(parsed[i]) } : e))
}

/** One process: send each prompt after the previous result (or run `drive`), then close stdin. */
async function run({ a, prompts = [], drive, env, notes, wait = 0, cwd = freshDir('claude', true) }) {
  const bin = need(findCli('claude'), 'claude')
  const s = record(bin, a, cwd, env ?? cleanEnv)
  let model = 'unknown'
  s.waitFor((e) => e.type === 'system' && e.subtype === 'init').then((e) => (model = e.model), () => {})
  // One line per result, read by scripts/live-e2.mjs for its cost guard.
  const cost = (r) => (console.error(`total_cost_usd: ${r?.total_cost_usd ?? 0}`), (spent += r?.total_cost_usd ?? 0))
  if (wait) await sleep(wait)
  for (const p of prompts) {
    const done = s.waitFor(isResult)
    s.send(user(p))
    cost(await done.catch((e) => console.error(String(e))))
  }
  if (drive) await drive(s, cost)
  const exit = await finish(s)
  s.events.splice(0, Infinity, ...joinToolInput(s.events.map(dropLocalOut)))
  console.error(`gasto acumulado nesta execução: US$ ${spent.toFixed(5)}`)
  return { bin: { command: bin.command, args: bin.args }, args: a, cwd, s, exit, model, notes: notes(s), transport: 'stdio' }
}

/** Approval: production ask level, Bash only. The owner's own settings pre-allow echo, so the command
 *  creates a folder (asked for in the ask level). --permission-prompts host alone denied it without asking us. */
function approval(allow) {
  return run({
    a: args().concat(['--tools', 'Bash']),
    notes: () => `Nível ask com ${CLAUDE_PROMPT_FLAGS.join(' ')}. Pedido can_use_tool para Bash ${allow ? 'permitido (allow + updatedInput)' : 'negado (deny)'}.`,
    async drive(s, cost) {
      const req = s.waitFor((e) => e.type === 'control_request' && e.request?.subtype === 'can_use_tool')
      const done = s.waitFor(isResult)
      s.send(user('Use a ferramenta Bash agora para executar: mkdir teste-oi'))
      const r = await req
      s.send({ type: 'control_response', response: { subtype: 'success', request_id: r.request_id,
        response: allow ? { behavior: 'allow', updatedInput: r.request.input } : { behavior: 'deny', message: 'The user denied this action.' } } })
      cost(await done)
    },
  })
}

/** E2: an empty folder holding only README.md ("ok") and the production --add-dir for attachments. */
function e2(o) {
  const cwd = freshDir('claude-e2')
  fs.writeFileSync(path.join(cwd, 'README.md'), 'ok\n')
  return run({ ...o, cwd, a: args({ attachDir: freshDir('claude-e2-anexos') }).concat(o.extra) })
}
const allow = (s, r) => s.send({ type: 'control_response', response: { subtype: 'success', request_id: r.request_id, response: { behavior: 'allow', updatedInput: r.request.input } } })

async function interrupt(thenSend) {
  return run({
    a: args(),
    notes: (s) => thenSend
      ? `Interrompido após o primeiro delta; depois do result, ${s.alive() ? 'o processo seguia vivo e recebeu "Responda só: ok"' : 'o processo já tinha saído'}.`
      : 'Turno longo interrompido por control_request interrupt depois do primeiro delta de texto.',
    async drive(s, cost) {
      const delta = s.waitFor((e) => e.type === 'stream_event' && e.event?.delta?.type === 'text_delta')
      const done = s.waitFor(isResult)
      s.send(user('Conte de 1 a 300 por extenso, um número por linha.'))
      await delta
      s.send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })
      cost(await done)
      if (!thenSend) return
      await Promise.race([s.exit, sleep(3000)])
      if (!s.alive()) return
      const next = s.waitFor(isResult)
      s.send(user('Responda só: ok'))
      cost(await next.catch((e) => console.error(String(e))))
    },
  })
}

// --- E3: steer lines, questions, plan, a real edit, todos ---
const outs = (s) => s.events.flatMap((e) => (e.dir === 'out' ? [json(e.line) ?? {}] : []))
const states = (s, uuid) => outs(s).filter((m) => m.type === 'command_lifecycle' && m.command_uuid === uuid).map((m) => m.state)
const results = (s) => outs(s).filter(isResult)
/** total_cost_usd is the process's running total: the last (largest) one is what the whole scenario spent. */
const spentIn = (s) => Math.max(0, ...results(s).map((r) => r.total_cost_usd ?? 0))
async function poll(s, pred, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (pred() || !s.alive()) return
}
const FINAL = ['completed', 'refused', 'discarded']
/** Waits until the line `uuid` is final (and, when it ran, a result followed it), then a little for trailing lines. */
async function settle(s, uuid, ms = 45_000) {
  await poll(s, () => {
    const o = outs(s)
    const i = o.findIndex((m) => m.type === 'command_lifecycle' && m.command_uuid === uuid && FINAL.includes(m.state))
    return i >= 0 && (o[i].state !== 'completed' || o.slice(i).some(isResult))
  }, ms)
  await sleep(1500)
}
const lifeNote = (s, uuid) => `ciclo da linha: ${states(s, uuid).join(' > ') || 'nenhum'}; ${results(s).length} result(s)`
const steerArgs = () => args().concat(['--tools', 'Bash', '--allowedTools', 'Bash(sleep:*),Bash(echo:*)'])
const toolStart = (e) => e.type === 'stream_event' && e.event?.content_block?.type === 'tool_use'
const canUse = (e) => e.type === 'control_request' && e.request?.subtype === 'can_use_tool'
/** Answers every permission request as `how(request)` decides (default: allow), for the whole process. */
function answerAll(s, how = () => true, log = []) {
  const next = () => s.waitFor(canUse, 180_000).then((r) => {
    const d = how(r)
    log.push(`${r.request.tool_name}:${d === true || d?.behavior === 'allow' ? 'allow' : 'deny'}`)
    s.send({ type: 'control_response', response: { subtype: 'success', request_id: r.request_id,
      response: d === true ? { behavior: 'allow', updatedInput: r.request.input } : typeof d === 'object' ? d : { behavior: 'deny', message: d } } })
    next()
  }, () => {})
  next()
  return log
}
function background(send) {
  const B = randomUUID()
  return run({
    a: args({ level: 'full' }).concat(['--tools', 'Bash,Read']), cwd: freshDir('claude-e3'),
    notes: (s) => `Nível full. "sleep 6 && echo pronto" em segundo plano; o turno acaba antes e a CLI começa outro sozinha quando o comando termina${send ? `; "Diga só: B" enviada quando esse começou: ${lifeNote(s, B)}` : `: ${results(s).length} result(s)`}.`,
    async drive(s, cost) {
      const first = s.waitFor(isResult)
      const said = s.waitFor((e) => e.type === 'system' && e.subtype === 'task_notification')
      s.send(user('Rode `sleep 6 && echo pronto` com a ferramenta Bash em segundo plano (run_in_background) e, sem esperar, diga só: começou. Quando ele terminar, diga só: terminou.'))
      await first
      await said
      const own = s.waitFor((e) => e.type === 'system' && e.subtype === 'init')
      const next = s.waitFor(isResult)
      if (send) {
        await own
        s.send(user('Diga só: B', B))
        await settle(s, B)
      } else await next
      await sleep(1500)
      cost({ total_cost_usd: spentIn(s) })
    },
  })
}
/** AskUserQuestion answered like the app: the option that matches `want`, keyed by the question text. */
function askQuestion(level) {
  const log = []
  let answers = null
  return run({
    a: args({ level }).concat(['--tools', 'AskUserQuestion']),
    cwd: freshDir('claude-e3'),
    notes: (s) => `Nível ${level}, só AskUserQuestion. Pedidos: ${log.join(', ') || 'nenhum'}; resposta ${answers ? JSON.stringify(answers) : 'nenhuma'}; resposta final: ${JSON.stringify(String(results(s).at(-1)?.result ?? '').slice(0, 80))}.`,
    async drive(s, cost) {
      answerAll(s, (r) => {
        if (r.request.tool_name !== 'AskUserQuestion') return true
        const qs = r.request.input?.questions ?? []
        answers = Object.fromEntries(qs.map((q) => [q.question, (q.options?.find((o) => /verde/i.test(o.label)) ?? q.options?.[1] ?? q.options?.[0])?.label ?? 'Verde']))
        return { behavior: 'allow', updatedInput: { ...r.request.input, answers } }
      }, log)
      const done = s.waitFor(isResult)
      s.send(user('Use a ferramenta AskUserQuestion para me perguntar qual cor eu prefiro, com as opções Azul e Verde. Depois diga só a cor escolhida.'))
      await done.catch((e) => console.error(String(e)))
      cost({ total_cost_usd: spentIn(s) })
    },
  })
}
const gitEnv = (dir) => {
  fs.writeFileSync(path.join(dir, '..', 'empty-gitconfig'), '')
  return { ...cleanEnv, GIT_CONFIG_GLOBAL: path.join(dir, '..', 'empty-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
}
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=Teste', '-c', 'user.email=teste@exemplo.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, env: gitEnv(cwd), encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`)
}

const e3 = {
  // A line written while the model streams text (no tool): folded into the turn, a turn of its own, or dropped?
  'steer-late': () => { const B = randomUUID(); return run({
    a: args().concat(['--tools', '']), cwd: freshDir('claude-e3'),
    notes: (s) => `Sem ferramentas. "Pare e diga só: B" 800 ms depois do primeiro texto; ${lifeNote(s, B)}.`,
    async drive(s, cost) {
      const delta = s.waitFor((e) => e.type === 'stream_event' && e.event?.delta?.type === 'text_delta')
      s.send(user('Conte de 1 a 30 por extenso.'))
      await delta
      await sleep(800)
      s.send(user('Pare e diga só: B', B))
      await settle(s, B)
      cost({ total_cost_usd: spentIn(s) })
    },
  }) },
  // A line queued during a tool, then an interrupt before it started. The CLI runs a still-queued line after the
  // interrupt (a first take showed it re-running the tool), so, like the adapter, it is interrupted the moment it starts.
  'steer-then-stop': () => { const B = randomUUID(); const OK = randomUUID(); let again = false; return run({
    a: steerArgs(), cwd: freshDir('claude-e3'),
    notes: (s) => `Linha "Diga também: B" na fila durante o Bash (sleep 3 && echo a), interrupt antes do started; ${again ? 'a linha começou depois do result e levou outro interrupt na hora' : 'a linha não começou'}; steer: ${lifeNote(s, B)}. Depois "Responda só: ok": ${states(s, OK).join(' > ') || 'não enviada'}.`,
    async drive(s, cost) {
      answerAll(s)
      const tool = s.waitFor(toolStart)
      const first = s.waitFor(isResult)
      s.send(user('Rode `sleep 3 && echo a` e depois diga fim.'))
      await tool
      const queued = s.waitFor((e) => e.type === 'command_lifecycle' && e.command_uuid === B && e.state === 'queued', 5000)
      s.send(user('Diga também: B', B))
      await queued.catch(() => {})
      const started = s.waitFor((e) => e.type === 'command_lifecycle' && e.command_uuid === B && e.state === 'started', 10_000)
      s.send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })
      await first.catch((e) => console.error(String(e)))
      if (await started.then(() => true, () => false)) {
        again = true
        s.send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })
        await settle(s, B, 20_000)
      }
      if (s.alive()) {
        s.send(user('Responda só: ok', OK))
        await settle(s, OK)
      }
      cost({ total_cost_usd: spentIn(s) })
    },
  }) },
  // A line written while a permission request waits for us.
  'steer-during-approval': () => { const B = randomUUID(); return run({
    a: args().concat(['--tools', 'Bash', '--settings', '{"permissions":{"ask":["Bash(echo:*)"]}}']), cwd: freshDir('claude-e3'),
    notes: (s) => `Nível ask; "Diga também: B" enviada com o pedido can_use_tool do echo pendente, permitido 1,5 s depois; ${lifeNote(s, B)}.`,
    async drive(s, cost) {
      const req = s.waitFor(canUse)
      s.send(user('Use a ferramenta Bash agora para executar: echo oi'))
      const r = await req
      s.send(user('Diga também: B', B))
      await sleep(1500)
      allow(s, r)
      answerAll(s)
      await settle(s, B)
      cost({ total_cost_usd: spentIn(s) })
    },
  }) },
  // A command left in the background ends after the turn: the CLI starts a run by itself. `send`: the person writes while it runs.
  background: () => background(false),
  'background-send': () => background(true),
  'ask-question': () => askQuestion('ask'),
  'question-full': () => askQuestion('full'),
  // Plan mode: ExitPlanMode answered like the adapter does (deny with the fixed note).
  plan: () => { const log = []; let cwd; return run({
    a: args({ plan: true }), cwd: (cwd = freshDir('claude-e3-plan')),
    notes: (s) => `--permission-mode plan com ${CLAUDE_PROMPT_FLAGS.join(' ')}. Pedidos: ${log.join(', ') || 'nenhum'} (ExitPlanMode negado com a nota fixa). a.txt ${fs.existsSync(path.join(cwd, 'a.txt')) ? 'criado' : 'não criado'}; ${results(s).length} result(s).`,
    async drive(s, cost) {
      answerAll(s, (r) => (r.request.tool_name === 'ExitPlanMode' ? 'The plan is shown to the person in the app. Stop here and wait.' : 'The user denied this action.'), log)
      const done = s.waitFor(isResult)
      s.send(user('Planeje criar a.txt com o texto oi. Não crie ainda.'))
      await done.catch((e) => console.error(String(e)))
      await sleep(1500)
      cost({ total_cost_usd: spentIn(s) })
    },
  }) },
  // A real Write in a temp git repo (identity only in -c of the setup commit).
  'edit-file': () => { const log = []; const cwd = freshDir('claude-e3-repo')
    git(cwd, 'init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(cwd, 'README.md'), 'ok\n')
    git(cwd, 'add', 'README.md')
    git(cwd, 'commit', '-q', '-m', 'inicio')
    return run({
      a: args({ level: 'edits' }).concat(['--tools', 'Write,Edit,Read']), cwd,
      notes: () => `Nível edits, repo git temporário com README.md. "Crie a.txt com o texto oi."; pedidos: ${log.join(', ') || 'nenhum'}; a.txt = ${JSON.stringify(fs.existsSync(path.join(cwd, 'a.txt')) ? fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8') : null)}.`,
      async drive(s, cost) {
        answerAll(s, () => true, log)
        const done = s.waitFor(isResult)
        s.send(user('Crie a.txt com o texto oi.'))
        await done.catch((e) => console.error(String(e)))
        cost({ total_cost_usd: spentIn(s) })
      },
    }) },
  // Which task tool the CLI offers now, and its input shape.
  todos: () => { const log = []; return run({
    a: args(), cwd: freshDir('claude-e3'),
    notes: (s) => `Ferramentas padrão. Pedidos: ${log.join(', ') || 'nenhum'}; ferramentas usadas: ${[...new Set(outs(s).filter(toolStart).map((m) => m.event.content_block.name))].join(', ') || 'nenhuma'}.`,
    async drive(s, cost) {
      answerAll(s, () => true, log)
      const done = s.waitFor(isResult)
      s.send(user('Faça uma lista de 3 tarefas curtas (a, b, c) com a sua ferramenta de tarefas e marque a primeira como feita. Não faça mais nada.'))
      await done.catch((e) => console.error(String(e)))
      cost({ total_cost_usd: spentIn(s) })
    },
  }) },
}

export const scenarios = {
  ...e3,
  // E2 tool row: Read in the folder (if the CLI asks, it is allowed and the notes say so).
  'read-tool': () => { let asked = false; return e2({
    extra: ['--tools', 'Read'],
    notes: () => `Nível ask, só Read, pasta com README.md. ${asked ? 'O Read pediu aprovação (permitida).' : 'O Read rodou sem pedir aprovação.'}`,
    async drive(s, cost) {
      s.waitFor((e) => e.type === 'control_request').then((r) => ((asked = true), allow(s, r)), () => {})
      const done = s.waitFor(isResult)
      s.send(user('Leia o README.md e diga a primeira palavra.'))
      cost(await done)
    },
  }) },
  // E2 approval card: echo always asks here (an ask rule: the owner's own settings pre-allow echo), allowed, output "oi".
  'bash-echo': () => e2({
    extra: ['--tools', 'Bash', '--settings', '{"permissions":{"ask":["Bash(echo:*)"]}}'],
    notes: () => 'Nível ask, só Bash, regra ask para echo. Pedido can_use_tool para "echo oi" permitido (allow + updatedInput).',
    async drive(s, cost) {
      const req = s.waitFor((e) => e.type === 'control_request' && e.request?.subtype === 'can_use_tool')
      const done = s.waitFor(isResult)
      s.send(user('Use a ferramenta Bash agora para executar: echo oi'))
      allow(s, await req)
      cost(await done)
    },
  }),
  // nothing written for 5 s (does the CLI print before input?), then one short turn with our uuid.
  turn: () => run({ a: args({ effort: 'low' }), wait: 5000, prompts: ['Responda só: ok'],
    notes: () => 'Sessão nova com --session-id, --effort low. 5 s sem escrever antes do primeiro turno. Hooks do usuário ativos (conteúdo removido).' }),
  // two turns in one process.
  'two-turns': () => run({ a: args(), prompts: ['Responda só: um', 'Responda só: dois'], notes: () => 'Dois turnos no mesmo processo.' }),
  // resume the first scenario's session in a new process.
  resume: () => run({ a: args({ started: true, nativeId: prevSession('turn') }), prompts: ['Qual foi a minha primeira mensagem? Responda curto.'],
    notes: () => 'Novo processo com --resume na sessão do cenário turn.' }),
  interrupt: () => interrupt(false),
  // does the process survive an interrupt with stdin open?
  'interrupt-then-send': () => interrupt(true),
  // the permission protocol.
  'approval-deny': () => approval(false),
  'approval-allow': () => approval(true),
  // a message sent while a tool runs.
  'steer-tool': () => run({
    a: args().concat(['--tools', 'Bash', '--allowedTools', 'Bash(sleep:*),Bash(echo:*)']),
    notes: () => 'Mensagem "Diga também: B" enviada no início do tool_use do Bash (sleep 4 && echo a).',
    async drive(s, cost) {
      const tool = s.waitFor((e) => e.type === 'stream_event' && e.event?.content_block?.type === 'tool_use')
      const asks = s.waitFor((e) => e.type === 'control_request')
      asks.then((r) => s.send({ type: 'control_response', response: { subtype: 'success', request_id: r.request_id, response: { behavior: 'allow', updatedInput: r.request.input } } }), () => {})
      let results = 0
      const both = new Promise((ok) => {
        const next = () => s.waitFor(isResult, 120_000).then((r) => (cost(r), ++results < 2 ? next() : ok()), ok)
        next()
      })
      s.send(user('Rode `sleep 4 && echo a` e depois diga fim.'))
      await tool
      s.send(user('Diga também: B'))
      await Promise.race([both, sleep(60_000)])
    },
  }),
  // a stop while a tool runs, then the next turn.
  'stop-during-tool': () => { let alive = false; return run({
    a: args().concat(['--tools', 'Bash', '--allowedTools', 'Bash(sleep:*),Bash(echo:*)']),
    notes: () => `Interrupt enviado com o Bash (sleep 20 && echo fim) rodando; depois do result, ${alive ? 'o processo seguia vivo e recebeu "Responda só: ok"' : 'o processo já tinha saído'}.`,
    async drive(s, cost) {
      const asks = s.waitFor((e) => e.type === 'control_request')
      asks.then((r) => s.send({ type: 'control_response', response: { subtype: 'success', request_id: r.request_id, response: { behavior: 'allow', updatedInput: r.request.input } } }), () => {})
      const tool = s.waitFor((e) => e.type === 'stream_event' && e.event?.content_block?.type === 'tool_use')
      const running = s.waitFor((e) => e.type === 'system' && e.subtype === 'task_started')
      const done = s.waitFor(isResult)
      s.send(user('Use a ferramenta Bash agora para executar: sleep 20 && echo fim'))
      await Promise.race([tool, done.then(() => Promise.reject(new Error('sem tool_use: nada a interromper')))])
      await Promise.race([running, sleep(5000)])
      s.send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })
      cost(await done)
      await Promise.race([s.exit, sleep(3000)])
      if (!(alive = s.alive())) return
      const next = s.waitFor(isResult)
      s.send(user('Responda só: ok'))
      cost(await next.catch((e) => console.error(String(e))))
    },
  }) },
  // resume an id the CLI never saw.
  'session-lost': () => run({ a: args({ started: true }), prompts: ['ok'], notes: () => '--resume com um uuid que não existe.' }),
  // --session-id of an existing session.
  'session-in-use': () => run({ a: args({ nativeId: prevSession('turn') }), prompts: ['ok'], notes: () => '--session-id de uma sessão que já existe (a do cenário turn).' }),
  // no login (empty config folder; credentials never read).
  'no-login': () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oo-noauth-'))
    return run({ a: args(), prompts: ['ok'], env: { ...cleanEnv, CLAUDE_CONFIG_DIR: dir }, notes: () => 'CLAUDE_CONFIG_DIR vazio: sem login.' })
  },
  // the frozen system prompt flag.
  'system-prompt': () => run({ a: args({ systemPrompt: 'Você é o agente Teste. Responda curto.' }), prompts: ['Responda só: ok'],
    notes: () => 'Com --append-system-prompt.' }),
  // native compaction over stream-json.
  compact: () => run({ a: args({ started: true, nativeId: prevSession('two-turns') }), prompts: ['/compact'],
    notes: () => '/compact como linha de usuário na sessão do cenário two-turns.' }),
  // level full.
  full: () => run({ a: args({ level: 'full' }), prompts: ['Responda só: ok'], notes: () => 'Nível full: --permission-mode bypassPermissions.' }),
}
