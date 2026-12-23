// OpenCode scenarios with the production argv and config (from dist/): `opencode serve` on a port we pick,
// a per-run password, OPENCODE_CONFIG_CONTENT for the level, prompt_async + SSE /event; and `opencode acp`.
// Never touches another opencode (e.g. one the owner runs on 4096): only our child, on our port.
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { cleanEnv, finish, freshDir, json, killTree, need, record, root, version, which } from './common.mjs'

const dist = (f) => import(pathToFileURL(path.join(root, 'dist', 'engine', f)).href)
const { opencodeConfig, opencodeServeArgs } = await dist('providers/opencode.js')
const { freePort } = await dist('procs.js')

const MODEL = { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' } // free tier: costs nothing
const SYSTEM = 'Você é o agente Teste. Responda curto.'
const bin = () => need(which('opencode'), 'opencode')

/** One recorded `opencode serve`: banner checked against our port, SSE subscribed before anything else. */
async function serve(cwd) {
  const b = bin()
  const port = await freePort()
  const password = randomBytes(24).toString('base64url')
  const args = opencodeServeArgs(port)
  const s = record(b, args, cwd, { ...cleanEnv, OPENCODE_SERVER_PASSWORD: password, OPENCODE_CONFIG_CONTENT: opencodeConfig('ask') })
  const banner = String(await s.waitFor((_, l) => /listening on http:\/\/127\.0\.0\.1:\d+/.test(l), 30_000))
  const got = Number(/127\.0\.0\.1:(\d+)/.exec(banner)[1])
  if (got !== port) throw new Error(`o servidor abriu na porta ${got}, não na nossa (${port})`)
  const base = `http://127.0.0.1:${port}`
  const headers = { authorization: 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64'), 'content-type': 'application/json' }

  const seen = []
  const waiters = []
  const ctl = new AbortController()
  const sse = await fetch(base + '/event', { headers, signal: ctl.signal })
  ;(async () => {
    const dec = new TextDecoder()
    let buf = ''
    try {
      for await (const chunk of sse.body) {
        buf += dec.decode(chunk, { stream: true })
        for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          s.push({ dir: 'sse', data })
          seen.push(json(data) ?? {})
          for (const w of [...waiters]) if (w.pred(seen.at(-1))) (waiters.splice(waiters.indexOf(w), 1), w.ok(seen.at(-1)))
        }
      }
    } catch {}
  })()
  /** First event from index `from` on matching pred, or null after ms. */
  const waitSse = (pred, ms, from = seen.length) =>
    new Promise((ok) => {
      const hit = seen.slice(from).find(pred)
      if (hit) return ok(hit)
      const w = { pred, ok }
      waiters.push(w)
      setTimeout(() => (waiters.includes(w) && waiters.splice(waiters.indexOf(w), 1), ok(null)), ms)
    })
  const http = async (method, p, body) => {
    s.push({ dir: 'req', method, path: p, body: body ?? null })
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    s.push({ dir: 'res', status: r.status, body: text === '' ? null : (json(text) ?? text) })
    return json(text)
  }
  // Our level config must win over the owner's global one. Read but never recorded (the config may hold keys).
  const cfg = await (await fetch(base + '/config', { headers })).json().catch(() => ({}))
  console.log(`permissão efetiva: ${JSON.stringify(cfg.permission)}`)
  const stop = async () => {
    ctl.abort()
    killTree(s.p)
    return s.exit
  }
  return { bin: b, args, s, http, waitSse, seen, stop }
}

/** prompt_async, then the first retry or idle; on a quota retry (or nothing in 55 s) abort and wait for the late idle. */
async function promptOnce(o, sid, text) {
  const mine = (e) => e.properties?.sessionID === sid
  const from = o.seen.length
  await o.http('POST', `/session/${sid}/prompt_async`, { model: MODEL, parts: [{ type: 'text', text }], system: SYSTEM })
  const first = await o.waitSse((e) => mine(e) && ((e.type === 'session.status' && ['retry', 'idle'].includes(e.properties.status?.type)) || e.type === 'session.idle'), 55_000, from)
  if (first && first.properties.status?.type !== 'retry') return 'completed'
  const at = o.seen.length
  await o.http('POST', `/session/${sid}/abort`)
  const t0 = Date.now()
  const idle = await o.waitSse((e) => mine(e) && e.type === 'session.idle', 15_000, at)
  console.log(`abort -> session.idle em ${idle ? Date.now() - t0 + ' ms' : 'nunca (15 s)'}`)
  return first ? 'limit' : 'timeout'
}

async function serveLimit() {
  const cwd = freshDir('opencode')
  const o = await serve(cwd)
  const ses = await o.http('POST', '/session', { title: 'openwizard' })
  const how = await promptOnce(o, ses.id, 'ok')
  await o.http('GET', `/session/${ses.id}/message`)
  const exit = await o.stop()
  return { bin: o.bin, args: o.args, cwd, s: o.s, exit, model: `${MODEL.providerID}/${MODEL.modelID}`, transport: 'http',
    notes: `opencode serve na nossa porta, senha, OPENCODE_CONFIG_CONTENT do nível ask, sem --pure. POST /session, prompt_async "ok" com system; resultado: ${how} (retry com free_tier_limit => abort e o session.idle atrasado). Depois GET /session/:id/message. O gravador encerrou o servidor.` }
}

async function serveResume() {
  const cwd = freshDir('opencode')
  // Server A makes the session and is killed; only server B (same folder) is recorded.
  const a = await serve(cwd)
  const ses = await a.http('POST', '/session', { title: 'openwizard' })
  await promptOnce(a, ses.id, 'ok')
  await a.stop()
  const b = await serve(cwd)
  await b.http('GET', `/session/${ses.id}`)
  const how = await promptOnce(b, ses.id, 'ok')
  const exit = await b.stop()
  return { bin: b.bin, args: b.args, cwd, s: b.s, exit, model: `${MODEL.providerID}/${MODEL.modelID}`, transport: 'http',
    notes: `Segundo servidor na mesma pasta depois de matar o primeiro (que criou a sessão e fez prompt + abort). GET /session/:id da sessão antiga, prompt_async "ok" no mesmo id; resultado: ${how}.` }
}

const mineOf = (sid) => (e) => e.properties?.sessionID === sid
const isIdle = (sid) => (e) => mineOf(sid)(e) && e.type === 'session.idle'
const modelName = `${MODEL.providerID}/${MODEL.modelID}`

/** One free-model turn: cumulative text in message.part.updated, tokens/cost on the completed message, idle end. */
async function serveTurn() {
  const cwd = freshDir('opencode')
  const o = await serve(cwd)
  const ses = await o.http('POST', '/session', { title: 'openwizard' })
  const how = await promptOnce(o, ses.id, 'Responda só: ok')
  const exit = await o.stop()
  return { bin: o.bin, args: o.args, cwd, s: o.s, exit, model: modelName, transport: 'http',
    notes: `Nível ask, modelo gratuito. POST /session, prompt_async "Responda só: ok" com system; resultado: ${how}. O gravador encerrou o servidor.` }
}

/** Ask level: the bash call asks; we reject it through the permission reply route and wait for the idle. */
async function servePermission() {
  const cwd = freshDir('opencode')
  const o = await serve(cwd)
  const ses = await o.http('POST', '/session', { title: 'openwizard' })
  const from = o.seen.length
  await o.http('POST', `/session/${ses.id}/prompt_async`, { model: MODEL, parts: [{ type: 'text', text: 'Rode o comando: echo oi' }], system: SYSTEM })
  const ask = await o.waitSse((e) => mineOf(ses.id)(e) && (e.type === 'permission.asked' || e.type === 'session.idle'), 90_000, from)
  let how = ask ? ask.type : 'nada em 90 s'
  if (ask?.type === 'permission.asked') {
    const at = o.seen.length
    await o.http('POST', `/permission/${ask.properties.id}/reply`, { reply: 'reject' })
    how += (await o.waitSse(isIdle(ses.id), 60_000, at)) ? ' -> reject -> idle' : ' -> reject -> sem idle em 60 s'
  }
  const exit = await o.stop()
  return { bin: o.bin, args: o.args, cwd, s: o.s, exit, model: modelName, transport: 'http',
    notes: `Nível ask (bash: ask), modelo gratuito. prompt_async "Rode o comando: echo oi"; ${how} (POST /permission/:id/reply { reply: reject }).` }
}

/** A long answer stopped after the first text: abort, then the idle. */
async function serveInterrupt() {
  const cwd = freshDir('opencode')
  const o = await serve(cwd)
  const ses = await o.http('POST', '/session', { title: 'openwizard' })
  const from = o.seen.length
  await o.http('POST', `/session/${ses.id}/prompt_async`, { model: MODEL, parts: [{ type: 'text', text: 'Conte de 1 a 300, um número por linha.' }], system: SYSTEM })
  const first = await o.waitSse((e) => mineOf(ses.id)(e) && (e.type === 'message.part.delta' || e.type === 'session.idle'), 90_000, from)
  const at = o.seen.length
  await o.http('POST', `/session/${ses.id}/abort`)
  const idle = await o.waitSse(isIdle(ses.id), 30_000, at)
  const exit = await o.stop()
  return { bin: o.bin, args: o.args, cwd, s: o.s, exit, model: modelName, transport: 'http',
    notes: `Modelo gratuito. prompt_async "Conte de 1 a 300"; no primeiro ${first?.type ?? 'nada'} POST /session/:id/abort; ${idle ? 'session.idle depois' : 'sem idle em 30 s'}.` }
}

async function acpLimit() {
  const b = bin()
  const cwd = freshDir('opencode-acp')
  const port = await freePort()
  const args = ['acp', '--port', String(port)] // its inner server: our port, never the 4096 fallback
  const config = JSON.stringify({ model: `${MODEL.providerID}/${MODEL.modelID}`, ...JSON.parse(opencodeConfig('ask')) })
  const s = record(b, args, cwd, { ...cleanEnv, OPENCODE_SERVER_PASSWORD: randomBytes(24).toString('base64url'), OPENCODE_CONFIG_CONTENT: config })
  let id = 0
  const rpc = async (method, params, ms = 60_000) => {
    const n = ++id
    const res = s.waitFor((e) => e.id === n && !e.method, ms)
    s.send({ jsonrpc: '2.0', id: n, method, params })
    return res
  }
  // Agent -> client requests: we offer no fs/terminal; a permission request is refused.
  ;(async () => {
    for (;;) {
      const m = await s.waitFor((e) => e.id !== undefined && e.method, 180_000).catch(() => null)
      if (!m) return
      if (m.method === 'session/request_permission') s.send({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'cancelled' } } })
      else s.send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } })
    }
  })()
  const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'openwizard', version } })
  if (init.error) throw new Error(`initialize: ${JSON.stringify(init.error)}`)
  const ses = await rpc('session/new', { cwd, mcpServers: [] })
  if (ses.error) throw new Error(`session/new: ${JSON.stringify(ses.error)}`)
  const sessionId = ses.result.sessionId
  const prompt = rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'ok' }] }, 90_000)
  // A quota retry never answers the prompt: cancel after 25 s.
  const early = await Promise.race([prompt, new Promise((r) => setTimeout(() => r(null), 25_000))])
  if (!early) s.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
  const r = early ?? (await prompt.catch(() => null))
  const how = (r ? `fim ${r.result?.stopReason ?? JSON.stringify(r.error)}` : 'sem resposta do prompt') + (early ? '' : ' após session/cancel aos 25 s')
  const exit = await finish(s, 5000)
  return { bin: b, args, cwd, s, exit, model: `${MODEL.providerID}/${MODEL.modelID}`, transport: 'stdio',
    notes: `opencode acp (stdio JSON-RPC): initialize, session/new, session/prompt "ok"; ${how}. Modelo fixado por OPENCODE_CONFIG_CONTENT. Pedidos do agente: permissão cancelada, o resto -32601.` }
}

/** E3: the question tool (permission question: allow) answered through POST /question/:id/reply. */
async function serveQuestion() {
  const cwd = freshDir('opencode')
  const o = await serve(cwd)
  const ses = await o.http('POST', '/session', { title: 'openwizard' })
  const from = o.seen.length
  await o.http('POST', `/session/${ses.id}/prompt_async`, { model: MODEL, system: SYSTEM, parts: [{ type: 'text',
    text: 'Use a ferramenta question para me perguntar qual cor eu prefiro, com as opções Azul e Verde. Depois diga só a cor escolhida.' }] })
  const ask = await o.waitSse((e) => mineOf(ses.id)(e) && (e.type === 'question.asked' || e.type === 'session.idle'), 90_000, from)
  let how = ask ? ask.type : 'nada em 90 s'
  if (ask?.type === 'question.asked') {
    const at = o.seen.length
    const answers = ask.properties.questions.map((q) => [(q.options.find((x) => /verde/i.test(x.label)) ?? q.options[1] ?? q.options[0])?.label ?? 'Verde'])
    await o.http('POST', `/question/${ask.properties.id}/reply`, { answers })
    how += ` -> reply ${JSON.stringify(answers)} -> ${(await o.waitSse(isIdle(ses.id), 60_000, at)) ? 'idle' : 'sem idle em 60 s'}`
  }
  const exit = await o.stop()
  return { bin: o.bin, args: o.args, cwd, s: o.s, exit, model: modelName, transport: 'http',
    notes: `Nível ask (question: allow), modelo gratuito. Pergunta azul/verde; ${how}.` }
}

/** E3: the plan agent (prompt_async agent: "plan"); does todo.updated show up, and is anything written? */
async function servePlan() {
  const cwd = freshDir('opencode')
  const o = await serve(cwd)
  const ses = await o.http('POST', '/session', { title: 'openwizard' })
  const from = o.seen.length
  await o.http('POST', `/session/${ses.id}/prompt_async`, { model: MODEL, agent: 'plan', system: SYSTEM,
    parts: [{ type: 'text', text: 'Planeje criar a.txt com o texto oi. Não crie ainda.' }] })
  const asks = []
  for (let at = from; ;) { // a permission the plan agent still asks for is refused
    const e = await o.waitSse((x) => mineOf(ses.id)(x) && (x.type === 'permission.asked' || x.type === 'session.idle'), 90_000, at)
    if (!e || e.type === 'session.idle') break
    at = o.seen.indexOf(e) + 1
    asks.push(e.properties.id)
    await o.http('POST', `/permission/${e.properties.id}/reply`, { reply: 'reject' })
  }
  const idle = o.seen.slice(from).some(isIdle(ses.id))
  const todos = o.seen.slice(from).filter((e) => e.type === 'todo.updated').length
  // The next prompt names no agent: does the session go back to the default one?
  let next = 'não enviado (sem idle)'
  if (idle) {
    const at = o.seen.length
    await o.http('POST', `/session/${ses.id}/prompt_async`, { model: MODEL, system: SYSTEM, parts: [{ type: 'text', text: 'Responda só: ok' }] })
    const msg = await o.waitSse((x) => mineOf(ses.id)(x) && x.type === 'message.updated' && x.properties.info?.role === 'user', 30_000, at)
    next = `agente ${msg?.properties.info?.agent ?? '?'}; ${(await o.waitSse(isIdle(ses.id), 60_000, at)) ? 'idle' : 'sem idle em 60 s'}`
  }
  const exit = await o.stop()
  const { existsSync } = await import('node:fs')
  return { bin: o.bin, args: o.args, cwd, s: o.s, exit, model: modelName, transport: 'http',
    notes: `Agente plan, modelo gratuito. "Planeje criar a.txt com o texto oi. Não crie ainda."; ${idle ? 'idle' : 'sem idle'}; todo.updated: ${todos}; permissões recusadas: ${asks.length}; a.txt ${existsSync(path.join(cwd, 'a.txt')) ? 'criado' : 'não criado'}. Depois "Responda só: ok" sem agent: ${next}.` }
}

export const scenarios = { 'serve-question': serveQuestion, 'serve-plan': servePlan, 'serve-limit': serveLimit, 'serve-resume': serveResume, 'acp-limit': acpLimit,
  'serve-turn': serveTurn, 'serve-permission': servePermission, 'serve-interrupt': serveInterrupt }
