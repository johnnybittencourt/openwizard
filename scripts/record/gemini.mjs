// Gemini scenarios: gemini --acp through our generic ACP client, with the production argv and initialize params.
// Until a logged-in turn is recorded the provider shows as "não verificado". The logged-in scenarios (turn, load,
// cancel, permission) are written here and in engine/providers/acp.test.ts (skipped) until the owner logs in once.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { cleanEnv, finish, freshDir, need, record, root, which } from './common.mjs'

const A = await import(pathToFileURL(path.join(root, 'dist', 'engine', 'providers', 'acp.js')).href)
// ponytail: the cheapest flash model at the time of writing; check the models session/new announces before recording.
const MODEL = 'gemini-2.5-flash-lite'
/** In --acp mode the CLI does not read its own ~/.gemini/.env: the key must be in the environment. The engine drops
 *  GEMINI_API_KEY on purpose (cleanEnv), so the recorder hands it over itself; it never reaches the recording. */
function geminiEnv() {
  const file = path.join(os.homedir(), '.gemini', '.env')
  const key = process.env.GEMINI_API_KEY ?? (fs.existsSync(file) ? /^GEMINI_API_KEY=(.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1]?.trim() : undefined)
  return key ? { ...cleanEnv, GEMINI_API_KEY: key } : cleanEnv
}
const lastSession = path.join(os.tmpdir(), 'openwizard-record', 'gemini-session.txt') // turn's session, loaded by load

/** JSON-RPC over the recorded process; answers come back whole ({result} or {error}). Permission requests are
 *  refused (reject option), any other server request gets -32601, like the adapter. */
export function peer(s) {
  let id = 0
  const serve = () => s.waitFor((e) => e.id !== undefined && e.method, 120_000).then((e) => {
    const no = e.params?.options?.find((o) => o.kind === 'reject_once') ?? e.params?.options?.find((o) => o.kind?.startsWith('reject'))
    s.send(e.method === 'session/request_permission'
      ? { jsonrpc: '2.0', id: e.id, result: { outcome: no ? { outcome: 'selected', optionId: no.optionId } : { outcome: 'cancelled' } } }
      : { jsonrpc: '2.0', id: e.id, error: { code: -32601, message: 'method not found' } })
    serve()
  }, () => {})
  serve()
  return async (method, params) => {
    const n = ++id
    const res = s.waitFor((e) => e.id === n && !e.method, 120_000)
    s.send({ jsonrpc: '2.0', id: n, method, params })
    return res
  }
}

/** One gemini --acp process: new session (or load), then each prompt; during() runs right after a prompt is sent. */
async function session(scenarioNotes, { model, level = 'ask', load, prompts = [], during } = {}) {
  const bin = need(which('gemini'), 'gemini')
  const cwd = freshDir('gemini', !!load)
  const args = A.geminiArgs({ level, model })
  const s = record(bin, args, cwd, geminiEnv())
  const rpc = peer(s)
  const notes = [scenarioNotes]
  await rpc('initialize', A.ACP_INIT)
  let sessionId = load
  if (load) {
    const r = await rpc('session/load', { sessionId: load, cwd, mcpServers: [] })
    if (model && r.result?.models) await rpc('session/set_model', { sessionId, modelId: model })
  } else {
    const r = await rpc('session/new', { cwd, mcpServers: [] })
    sessionId = r.result?.sessionId
    if (!sessionId) notes.push('session/new recusado: nada foi enviado.')
  }
  for (const text of sessionId ? prompts : []) {
    const answer = rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    await during?.({ s, rpc, sessionId })
    await answer
  }
  const exit = await finish(s, 10_000)
  return { bin, args, cwd, s, exit, model: model ?? 'default', transport: 'stdio', notes: notes.join(' '), sessionId }
}

async function noLogin() {
  return session('gemini --acp sem login: initialize, session/new e, só se houver sessão, session/prompt "ok". Mostra a forma da recusa de autenticação.',
    { prompts: ['ok'] })
}
async function turn() {
  const r = await session('Logado: session/new e session/prompt "Responda só: ok" (chunks, stopReason, uso se houver).', { model: MODEL, prompts: ['Responda só: ok'] })
  if (r.sessionId) fs.writeFileSync(lastSession, r.sessionId)
  return r
}
async function load() {
  if (!fs.existsSync(lastSession)) throw new Error('Grave antes: npm run record -- gemini acp-turn')
  return session('Processo novo: session/load da sessão do cenário acp-turn, session/set_model se anunciado, e a pergunta da primeira mensagem.',
    { model: MODEL, load: fs.readFileSync(lastSession, 'utf8').trim(), prompts: ['Qual foi a minha primeira mensagem?'] })
}
async function cancel() {
  return session('session/cancel depois do primeiro chunk; o fim é stopReason cancelled.', { model: MODEL, prompts: ['Sem usar ferramentas, escreva aqui um poema longo sobre o mar.'],
    during: async ({ s, sessionId }) => {
      await s.waitFor((e) => e.method === 'session/update' && e.params?.update?.sessionUpdate === 'agent_message_chunk')
      s.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
    } })
}
async function permission() {
  return session('Nível ask (approval-mode default): o pedido de permissão do comando é recusado.', { model: MODEL, prompts: ['Rode o comando: echo oi'] })
}

export const scenarios = { 'acp-no-login': noLogin, 'acp-turn': turn, 'acp-load': load, 'acp-cancel': cancel, 'acp-permission': permission }
