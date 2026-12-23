import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AgentView, MessageView, ProviderId, TurnSummaryView, TurnView } from '../views.js'
import { rows } from './rows.js'
import { resolveTurnAuthor } from './turnAuthor.js'

const PROVIDER_NAMES: Partial<Record<ProviderId, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
}

const makeAgent = (id: string, name: string, provider: ProviderId, model: string | null = null, persona: string | null = null): AgentView => ({
  id,
  name,
  instructions: '',
  provider,
  model,
  effort: null,
  level: 'ask',
  fallbacks: [],
  endpoint: null,
  apiKeyEnv: null,
  archived: false,
  color: 1,
  persona,
})

const makeMsg = (n: number, id: string, author: 'person' | 'agent', agentId: string | null, turnId: string | null, text: string, createdAt: number): MessageView => ({
  n,
  id,
  author,
  agentId,
  kind: 'text',
  text,
  meta: {},
  status: 'done',
  rev: 0,
  turnId,
  createdAt,
  attachments: [],
})

const makeSum = (id: string, provider: ProviderId, model: string | null, agentId: string, anchorN: number, startedAt: number, extra: Partial<TurnSummaryView> = {}): TurnSummaryView => ({
  id,
  provider,
  model,
  agentId,
  anchorN,
  state: 'completed',
  endReason: null,
  failure: null,
  startedAt,
  endedAt: startedAt + 1000,
  counts: {},
  failed: 0,
  denied: 0,
  steps: 0,
  lastTextAt: null,
  changedFiles: [],
  ...extra,
})

describe('resolveTurnAuthor', () => {
  it('keeps the old provider and author on earlier replies after an AI switch (agent change)', () => {
    const claude = makeAgent('a-claude', 'Claude', 'claude', 'sonnet')
    const codex = makeAgent('a-codex', 'Codex', 'codex', 'gpt-5.4')
    const agentsById = new Map([claude, codex].map((a) => [a.id, a]))

    const list = rows({
      messages: [
        makeMsg(1, 'm1', 'person', null, null, 'hello', 1000),
        makeMsg(2, 'm2', 'agent', 'a-claude', 't1', 'hi from claude', 2000),
        makeMsg(3, 'm3', 'person', null, null, 'next', 3000),
        makeMsg(4, 'm4', 'agent', 'a-codex', 't2', 'hi from codex', 4000),
      ],
      turns: {
        t1: makeSum('t1', 'claude', 'sonnet', 'a-claude', 1, 1500),
        t2: makeSum('t2', 'codex', 'gpt-5.4', 'a-codex', 3, 3500),
      },
      tools: {},
      attention: {},
      turn: null,
      unreadFrom: null,
      pending: [],
    }, { lang: 'pt-BR', openFolds: new Set(), now: 5000 })

    const turnRows = list.filter((r) => r.k === 'turn')
    assert.equal(turnRows.length, 2)

    // Conversation's current agent is now codex, but t1 must still resolve to claude.
    const first = resolveTurnAuthor(turnRows[0]!, null, agentsById, codex, PROVIDER_NAMES)
    assert.equal(first.provider, 'claude')
    assert.equal(first.providerName, 'Claude')
    assert.equal(first.displayName, 'Claude')
    assert.equal(first.model, 'sonnet')

    const second = resolveTurnAuthor(turnRows[1]!, null, agentsById, codex, PROVIDER_NAMES)
    assert.equal(second.provider, 'codex')
    assert.equal(second.providerName, 'Codex')
    assert.equal(second.displayName, 'Codex')
    assert.equal(second.model, 'gpt-5.4')
  })

  it('keeps the old provider on earlier replies when conversation provider switches on the same agent', () => {
    const claude = makeAgent('a-claude', 'Claude', 'claude', 'sonnet')
    const agentsById = new Map([[claude.id, claude]])

    const list = rows({
      messages: [
        makeMsg(1, 'm1', 'person', null, null, 'first', 1000),
        makeMsg(2, 'm2', 'agent', 'a-claude', 't1', 'reply 1', 2000),
        makeMsg(3, 'm3', 'agent', 'a-claude', 't2', 'reply 2', 3000),
      ],
      turns: {
        t1: makeSum('t1', 'claude', 'sonnet', 'a-claude', 1, 1500),
        t2: makeSum('t2', 'codex', 'gpt-5.4', 'a-claude', 2, 2500),
      },
      tools: {},
      attention: {},
      turn: null,
      unreadFrom: null,
      pending: [],
    }, { lang: 'pt-BR', openFolds: new Set(), now: 4000 })

    const turnRows = list.filter((r) => r.k === 'turn')
    assert.equal(turnRows.length, 2)
    // Consecutive turns with different providers must not collapse under cont=true.
    assert.equal(turnRows[1]!.cont, false)

    const first = resolveTurnAuthor(turnRows[0]!, null, agentsById, claude, PROVIDER_NAMES)
    assert.equal(first.provider, 'claude')
    assert.equal(first.displayName, 'Claude')

    const second = resolveTurnAuthor(turnRows[1]!, null, agentsById, claude, PROVIDER_NAMES)
    assert.equal(second.provider, 'codex')
    assert.equal(second.displayName, 'Codex')
    assert.equal(second.model, 'gpt-5.4')
  })

  it('shows the channel member who replied instead of the channel leader', () => {
    const leader = makeAgent('a-leader', 'Lider', 'claude', 'sonnet', JSON.stringify({ template: 'leader', avatar: { shape: 1, color: 1 }, expr: 'feliz' }))
    const member = makeAgent('a-member', 'Revisor', 'codex', 'gpt-5.4', JSON.stringify({ template: 'reviewer', avatar: { shape: 2, color: 3 }, expr: 'focado' }))
    const agentsById = new Map([leader, member].map((a) => [a.id, a]))

    const list = rows({
      messages: [
        makeMsg(1, 'm1', 'person', null, null, 'review this', 1000),
        makeMsg(2, 'm2', 'agent', 'a-member', 't1', 'looks good', 2000),
      ],
      turns: {
        t1: makeSum('t1', 'codex', 'gpt-5.4', 'a-member', 1, 1500),
      },
      tools: {},
      attention: {},
      turn: null,
      unreadFrom: null,
      pending: [],
    }, { lang: 'pt-BR', openFolds: new Set(), now: 3000 })

    const turnRows = list.filter((r) => r.k === 'turn')
    assert.equal(turnRows.length, 1)

    // Conversation's current agent is the leader, but the reply belongs to the member bot.
    const author = resolveTurnAuthor(turnRows[0]!, null, agentsById, leader, PROVIDER_NAMES)
    assert.equal(author.agent?.id, 'a-member')
    assert.equal(author.displayName, 'Revisor')
    assert.equal(author.provider, 'codex')
    assert.equal(author.providerName, 'Codex')
    assert.equal(author.isBot, true)
  })

  it('resolves failed turn and active turn provider from the turn itself', () => {
    const claude = makeAgent('a-claude', 'Claude', 'claude', 'sonnet')
    const codex = makeAgent('a-codex', 'Codex', 'codex', 'gpt-5.4')
    const agentsById = new Map([claude, codex].map((a) => [a.id, a]))

    const failedSum = makeSum('t-fail', 'claude', 'sonnet', 'a-claude', 1, 1500, {
      state: 'failed',
      failure: { class: 'limit', message: 'usage limit', source: 'text' },
    })
    const failed = resolveTurnAuthor({ id: 't-fail', sum: failedSum, m: null }, null, agentsById, codex, PROVIDER_NAMES)
    assert.equal(failed.provider, 'claude')
    assert.equal(failed.providerName, 'Claude')
    assert.equal(failed.model, 'sonnet')

    const live: TurnView = { id: 't-live', state: 'running', provider: 'gemini', model: 'gemini-2.5-pro', agentId: 'a-claude', kind: 'normal', level: 'ask', slow: false }
    const active = resolveTurnAuthor({ id: 't-live', sum: null, m: null }, live, agentsById, codex, PROVIDER_NAMES)
    assert.equal(active.provider, 'gemini')
    assert.equal(active.providerName, 'Gemini')
    assert.equal(active.model, 'gemini-2.5-pro')
  })
})

// prod: orchestration-v2/modelSwitch.ts modelSwitchSince (C-032)
describe('model switch divider', () => {
  const base = (turns: Record<string, TurnSummaryView>, msgs: MessageView[]) => rows({ messages: msgs, turns, tools: {}, attention: {},
    turn: null, unreadFrom: null, pending: [] }, { lang: 'pt-BR', openFolds: new Set(), now: 9000 })
  const msgs = [makeMsg(1, 'm1', 'person', null, null, 'a', 1000), makeMsg(2, 'm2', 'agent', 'x', 't1', 'r', 2000),
    makeMsg(3, 'm3', 'person', null, null, 'b', 3000), makeMsg(4, 'm4', 'agent', 'x', 't2', 'r', 4000),
    makeMsg(5, 'm5', 'person', null, null, 'c', 5000), makeMsg(6, 'm6', 'agent', 'x', 't3', 'r', 6000)]
  const kinds = (l: ReturnType<typeof base>) => l.filter((r) => r.k !== 'day').map((r) => r.k)

  it('shows from -> to above the message that started the switched turn', () => {
    const l = base({ t1: makeSum('t1', 'codex', 'gpt-5', 'x', 1, 1500), t2: makeSum('t2', 'claude', 'sonnet', 'x', 3, 3500) }, msgs.slice(0, 4))
    assert.deepEqual(kinds(l), ['person', 'turn', 'switch', 'person', 'turn'])
    const sw = l.find((r) => r.k === 'switch')
    assert.ok(sw?.k === 'switch')
    assert.deepEqual([sw.from, sw.to], [{ provider: 'codex', model: 'gpt-5' }, { provider: 'claude', model: 'sonnet' }])
  })

  it('no divider when the model stays, and consecutive switches chain', () => {
    assert.ok(!kinds(base({ t1: makeSum('t1', 'codex', 'gpt-5', 'x', 1, 1500), t2: makeSum('t2', 'codex', 'gpt-5', 'x', 3, 3500) }, msgs.slice(0, 4))).includes('switch'))
    const l = base({ t1: makeSum('t1', 'codex', 'gpt-5', 'x', 1, 1500), t2: makeSum('t2', 'codex', 'gpt-5-mini', 'x', 3, 3500),
      t3: makeSum('t3', 'claude', 'opus', 'x', 5, 5500) }, msgs)
    const sws = l.flatMap((r) => (r.k === 'switch' ? [`${r.from.model}>${r.to.model}`] : []))
    assert.deepEqual(sws, ['gpt-5>gpt-5-mini', 'gpt-5-mini>opus'])
  })

  it('agents taking turns in a channel are not switches', () => {
    const l = base({ t1: makeSum('t1', 'codex', 'gpt-5', 'a', 1, 1500), t2: makeSum('t2', 'claude', 'sonnet', 'b', 3, 3500),
      t3: makeSum('t3', 'codex', 'gpt-5', 'a', 5, 5500) }, msgs)
    assert.ok(!kinds(l).includes('switch'))
  })
})

describe('model switch divider after a takeover', () => {
  it('no divider when a fallback notice already says who took over', () => {
    const note: MessageView = { ...makeMsg(3, 'n1', 'agent', null, null, '', 2500), author: 'system', kind: 'notice', meta: { code: 'fallback', params: { from: 'codex', to: 'claude' } } }
    const l = rows({ messages: [makeMsg(1, 'm1', 'person', null, null, 'a', 1000), makeMsg(2, 'm2', 'agent', 'x', 't1', 'r', 2000), note,
      makeMsg(4, 'm4', 'agent', 'x', 't2', 'r', 4000)],
      turns: { t1: makeSum('t1', 'codex', 'gpt-5', 'x', 1, 1500), t2: makeSum('t2', 'claude', 'sonnet', 'x', 3, 3500) },
      tools: {}, attention: {}, turn: null, unreadFrom: null, pending: [] }, { lang: 'pt-BR', openFolds: new Set(), now: 9000 })
    assert.ok(l.some((r) => r.k === 'notice'))
    assert.ok(!l.some((r) => r.k === 'switch'))
  })
})
