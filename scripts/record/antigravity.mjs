// Antigravity scenarios: agy acp (1.5+) through our generic ACP client, on the owner's Google sign-in (done once in agy itself).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cleanEnv, finish, freshDir, need, record, which } from './common.mjs'
import { peer } from './gemini.mjs'

const ACP_INIT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }
const env = { ...cleanEnv, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
const lastSession = path.join(os.tmpdir(), 'openwizard-record', 'antigravity-session.txt')

async function session(scenarioNotes, { load, prompts = [], during } = {}) {
  const bin = need(which('agy'), 'agy')
  const cwd = freshDir('antigravity', !!load)
  const args = ['acp']
  const s = record(bin, args, cwd, env)
  const rpc = peer(s)
  const notes = [scenarioNotes]
  await rpc('initialize', ACP_INIT)
  let sessionId = load
  if (load) await rpc('session/load', { sessionId: load, cwd, mcpServers: [] })
  else {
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
  return { bin, args, cwd, s, exit, model: 'default', transport: 'stdio', notes: notes.join(' '), sessionId }
}

async function turn() {
  const r = await session('Logado (Google): session/new e session/prompt "Responda só: ok".', { prompts: ['Responda só: ok'] })
  if (r.sessionId) fs.mkdirSync(path.dirname(lastSession), { recursive: true }), fs.writeFileSync(lastSession, r.sessionId)
  return r
}
async function load() {
  if (!fs.existsSync(lastSession)) throw new Error('Grave antes: npm run record -- antigravity acp-turn')
  return session('Processo novo: session/load da sessão do acp-turn e a pergunta da primeira mensagem.',
    { load: fs.readFileSync(lastSession, 'utf8').trim(), prompts: ['Qual foi a minha primeira mensagem?'] })
}
async function cancel() {
  return session('session/cancel depois do primeiro chunk.', { prompts: ['Sem usar ferramentas, escreva aqui um poema longo sobre o mar.'],
    during: async ({ s, sessionId }) => {
      await s.waitFor((e) => e.method === 'session/update' && e.params?.update?.sessionUpdate === 'agent_message_chunk')
      s.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
    } })
}
async function permission() {
  return session('Sem --dangerously-skip-permissions: o pedido de permissão do comando é recusado.', { prompts: ['Rode o comando: echo oi'] })
}

export const scenarios = { 'acp-turn': turn, 'acp-load': load, 'acp-cancel': cancel, 'acp-permission': permission }
