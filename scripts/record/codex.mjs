// Codex scenarios: codex app-server, JSON-RPC over stdio, with the production handshake and params from dist/
// (codexThreadParams / codexTurnParams). Each runs the same handshake as the adapter, so the fake replays it.
// Text, steer, interrupt, approval, two-turns, question and resume-turn need a model with quota: pass --model=<cheap slug>.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { cleanEnv, finish, freshDir, need, record, root, version, which } from './common.mjs'

const C = await import(pathToFileURL(path.join(root, 'dist', 'engine', 'providers', 'codex.js')).href)
const brand = JSON.parse(fs.readFileSync(path.join(root, 'shared', 'brand.json'), 'utf8'))
const lastThread = path.join(os.tmpdir(), 'openwizard-record', 'codex-thread.txt') // the limit scenario's thread, resumed by the resume scenario
const steerThread = path.join(os.tmpdir(), 'openwizard-record', 'codex-steer-thread.txt') // the steer scenario's thread, resumed by resume-turn

// --model=<slug> picks a cheap model with quota (default: the account's default model).
const pinned = process.argv.find((a) => a.startsWith('--model='))?.slice(8)

/** Spawns app-server and runs the adapter's handshake. rpc() resolves with the whole answer ({result} or {error}).
 *  reply(request) answers each server request; the default declines it, like a refusal. */
async function open(cwd, env, reply = () => ({ decision: 'decline' })) {
  const bin = need(which('codex'), 'codex')
  const args = ['app-server']
  const s = record(bin, args, cwd, env)
  let id = 0
  const rpc = async (method, params) => {
    const n = ++id
    const res = s.waitFor((e) => e.id === n && !e.method)
    s.send({ jsonrpc: '2.0', id: n, method, params })
    return res
  }
  // Server requests (approvals, questions) would block the turn: every one gets reply().
  const answer = () => s.waitFor((e) => e.id !== undefined && e.method, 120_000).then((e) => (s.send({ jsonrpc: '2.0', id: e.id, result: reply(e) }), answer()), () => {})
  answer()
  await rpc('initialize', { clientInfo: { name: brand.id, title: null, version }, capabilities: null })
  s.send({ jsonrpc: '2.0', method: 'initialized' })
  const list = await rpc('model/list', {})
  const models = list.result?.data ?? []
  const model = pinned ?? (models.find((m) => m.isDefault) ?? models[0])?.model
  return { bin, args, s, rpc, model }
}
const turn = (threadId, model, text = 'ok', level = 'ask') => C.codexTurnParams(threadId, { turnId: randomUUID(), deliveryIds: [], text, model, effort: 'low', level })

// Production thread and turn params (level ask), persisted thread. The account has no quota: limit shape.
async function limit() {
  const cwd = freshDir('codex')
  const { bin, args, s, rpc, model } = await open(cwd)
  const th = await rpc('thread/start', C.codexThreadParams({ cwd, model, level: 'ask', systemPrompt: 'Você é o agente Teste. Responda curto.' }))
  const threadId = th.result.thread.id
  fs.writeFileSync(lastThread, threadId)
  const done = s.waitFor((e) => e.method === 'turn/completed')
  await rpc('turn/start', turn(threadId, model))
  await done
  const exit = await finish(s, 5000)
  return { bin, args, cwd, s, exit, model, transport: 'stdio',
    notes: 'app-server: initialize, initialized, model/list, thread/start e turn/start com os parâmetros de produção (nível ask: untrusted + workspace-write, clientUserMessageId, sandboxPolicy por turno), turno "ok". A conta está sem cota: o turno termina failed com erro de limite de uso.' }
}

// A new process resumes the limit scenario's thread, then reads it back (clientId persisted).
async function resume() {
  if (!fs.existsSync(lastThread)) throw new Error('Grave antes: npm run record -- codex limit')
  const threadId = fs.readFileSync(lastThread, 'utf8').trim()
  const cwd = freshDir('codex', true)
  const { bin, args, s, rpc, model } = await open(cwd)
  await rpc('thread/resume', { threadId })
  await rpc('thread/read', { threadId, includeTurns: true })
  const exit = await finish(s, 5000)
  return { bin, args, cwd, s, exit, model, transport: 'stdio', notes: 'Processo novo: initialize, initialized, model/list, thread/resume da thread do cenário limit, thread/read com os turnos. Sem turno.' }
}

// Resuming an unknown thread id (session_lost shape).
async function resumeMissing() {
  const cwd = freshDir('codex')
  const { bin, args, s, rpc, model } = await open(cwd)
  await rpc('thread/resume', { threadId: randomUUID() })
  const exit = await finish(s, 5000)
  return { bin, args, cwd, s, exit, model, transport: 'stdio', notes: 'initialize, initialized, model/list, thread/resume com um id que não existe. Sem turno.' }
}

// No login (CODEX_HOME = empty temp folder): unauthorized shape.
async function noLogin() {
  const cwd = freshDir('codex')
  const home = path.join(cwd, '.codex-home')
  fs.mkdirSync(home)
  const { bin, args, s, rpc, model } = await open(cwd, { ...cleanEnv, CODEX_HOME: home })
  const th = await rpc('thread/start', C.codexThreadParams({ cwd, model, level: 'ask', systemPrompt: '' }))
  const threadId = th.result?.thread?.id
  if (threadId) {
    const done = s.waitFor((e) => e.method === 'turn/completed', 60_000).catch(() => {})
    const r = await rpc('turn/start', turn(threadId, model))
    if (r.result) await done
  }
  const exit = await finish(s, 5000)
  return { bin, args, cwd, s, exit, model: model ?? 'none', transport: 'stdio',
    notes: 'CODEX_HOME numa pasta vazia (sem login): initialize, initialized, model/list, thread/start e turn/start "ok". Mostra a forma de não autorizado.' }
}

// --- need a model with quota: npm run record -- codex <scenario> --model=<cheap slug> ---

/** One turn on a new thread with production params; during() runs once turn/start answered, after() once it completed. */
async function oneTurn(text, notes, { readOnly = false, during, after, reply, save } = {}) {
  const cwd = freshDir('codex')
  const { bin, args, s, rpc, model } = await open(cwd, undefined, reply)
  const params = C.codexThreadParams({ cwd, model, level: 'ask', systemPrompt: '' })
  const threadId = (await rpc('thread/start', readOnly ? { ...params, sandbox: 'read-only' } : params)).result.thread.id
  if (save) fs.writeFileSync(save, threadId)
  const t = { ...turn(threadId, model, text), ...(readOnly ? { sandboxPolicy: { type: 'readOnly', networkAccess: false } } : {}) }
  const done = s.waitFor((e) => e.method === 'turn/completed', 120_000)
  const turnId = (await rpc('turn/start', t)).result?.turn?.id
  await during?.({ s, rpc, threadId, turnId })
  await done
  await after?.({ s, rpc, threadId, model })
  const exit = await finish(s, 5000)
  return { bin, args, cwd, s, exit, model, transport: 'stdio', notes }
}
const firstDelta = (s) => s.waitFor((e) => e.method === 'item/agentMessage/delta')
const userText = (text) => [{ type: 'text', text, text_elements: [] }]

const turnText = () => oneTurn('Responda só: ok', 'Turno com texto (deltas, uso last/total), depois thread/compact/start.', {
  after: async ({ s, rpc, threadId }) => {
    const compacted = s.waitFor((e) => e.method === 'thread/compacted' || e.method === 'turn/completed', 120_000)
    await rpc('thread/compact/start', { threadId })
    await compacted
  },
})
const steer = () => oneTurn('Conte de 1 a 50, um por linha.', 'turn/steer depois do primeiro delta com o texto "Pare e diga só: B".', {
  save: steerThread, // resume-turn picks it up
  during: async ({ s, rpc, threadId, turnId }) => {
    await firstDelta(s)
    await rpc('turn/steer', { threadId, expectedTurnId: turnId, input: userText('Pare e diga só: B'), clientUserMessageId: randomUUID() })
  },
})
const interrupt = () => oneTurn('Conte de 1 a 300, um por linha.', 'turn/interrupt depois do primeiro delta; o fim é turn/completed interrupted.', {
  during: async ({ s, rpc, threadId, turnId }) => {
    await firstDelta(s)
    await rpc('turn/interrupt', { threadId, turnId })
  },
})
const approval = () => oneTurn('Crie o arquivo a.txt com o texto oi.', 'Nível ask com sandbox read-only: o pedido de aprovação é recusado (decline).', { readOnly: true })

// Two completed turns on one process: the second at level full rides on its turn/start (rule 9, no respawn).
const twoTurns = () => oneTurn('Responda só: um', 'Dois turnos no mesmo processo: o segundo ("Responda só: dois") no nível full, só pelo turn/start.', {
  after: async ({ s, rpc, threadId, model }) => {
    const done = s.waitFor((e) => e.method === 'turn/completed', 120_000)
    await rpc('turn/start', turn(threadId, model, 'Responda só: dois', 'full'))
    await done
  },
})
// Asks for request_user_input, which codex 0.166 does not offer in Default mode: the model asks as text and reply() is never called.
const question = () => oneTurn('Antes de responder, use a ferramenta request_user_input para me perguntar qual cor prefiro (Azul ou Verde). Depois responda só a cor.',
  'Pede o request_user_input, que não existe no modo Default: o modelo pergunta em texto e nenhum pedido do servidor é respondido.', {
    reply: (e) => e.method === 'item/tool/requestUserInput'
      ? { answers: Object.fromEntries((e.params.questions ?? []).map((q) => [q.id, { answers: q.options?.length ? [q.options[0].label] : ['Azul'] }])) }
      : { decision: 'decline' },
  })

// After a crash: a new process resumes the steer scenario's thread like the adapter (excludeTurns) and runs a turn.
async function resumeTurn() {
  if (!fs.existsSync(steerThread)) throw new Error('Grave antes: npm run record -- codex steer')
  const threadId = fs.readFileSync(steerThread, 'utf8').trim()
  const cwd = freshDir('codex', true)
  const { bin, args, s, rpc, model } = await open(cwd)
  await rpc('thread/resume', { threadId, excludeTurns: true })
  const done = s.waitFor((e) => e.method === 'turn/completed', 120_000)
  await rpc('turn/start', turn(threadId, model, 'Pare e diga só: B'))
  await done
  const exit = await finish(s, 5000)
  return { bin, args, cwd, s, exit, model, transport: 'stdio',
    notes: 'Processo novo: thread/resume (excludeTurns) da thread do cenário steer, depois turn/start "Pare e diga só: B".' }
}

export const scenarios = { limit, resume, 'resume-missing': resumeMissing, 'no-login': noLogin, turn: turnText, steer, interrupt, approval,
  'two-turns': twoTurns, question, 'resume-turn': resumeTurn }
