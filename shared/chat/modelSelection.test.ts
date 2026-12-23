import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountView, AgentView, ProviderId, ProviderStatus, RestView } from '../views.js'
import { aiSwitchBlockReason, aiSwitchSelection, conversationRail, limitSwitchSelection, limitSwitches, type RailAi } from './modelSelection.js'

const agent = (id: string, name: string, provider: ProviderId, persona: string | null = null): AgentView & { provider: ProviderId } => ({
  id, name, instructions: '', provider, model: null, effort: null, level: 'ask', fallbacks: [], endpoint: null,
  apiKeyEnv: null, archived: false, color: 1, accountId: null, persona,
})
const ai = (a: AgentView & { provider: ProviderId }): RailAi => ({ id: a.id, name: a.name, provider: a.provider, agent: a })
const names: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' }
const rail = (convAgent: AgentView, options: RailAi[], convProvider?: ProviderId | null) =>
  conversationRail({ convAgent, options, convProvider, isBot: (a) => !!a?.persona, providerName: (p) => names[p] ?? p })

const prov = (id: ProviderId, over: Partial<ProviderStatus> = {}): ProviderStatus => ({
  id, found: true, path: null, version: null, testedVersion: null, caps: {} as ProviderStatus['caps'], status: 'ok', rests: [],
  login: 'ok', enabled: true, ...over,
} as ProviderStatus)
const acc = (id: string, provider: ProviderId, label: string, over: Partial<AccountView> = {}): AccountView =>
  ({ id, provider, label, folder: '', login: 'ok', plan: null, ...over })
const limit = (provider: ProviderId, accountId: string | null = null): RestView => ({ provider, accountId, model: '', reason: 'limit', until: 2_000 })

describe('conversationRail', () => {
  const claude = agent('a1', 'Claude', 'claude')
  const codex = agent('a2', 'Codex', 'codex')
  const bot = agent('b1', 'Atlas', 'codex', '{"template":"x"}')

  it('lists one AI per provider and never bots', () => {
    const r = rail(claude, [ai(claude), ai(bot), ai(codex), ai(agent('a3', 'Codex 2', 'codex'))])
    assert.deepEqual(r.ais.map((a) => a.id), ['a1', 'a2'])
    assert.equal(r.activeId, 'a1')
  })

  it('in a bot chat the bot stands for its own provider', () => {
    const r = rail(bot, [ai(claude), ai(codex)])
    assert.deepEqual(r.ais.map((a) => [a.id, a.name]), [['b1', 'Codex'], ['a1', 'Claude']])
  })

  it('marks the conversation selection active, falling back to the own agent when it is not listed', () => {
    assert.equal(rail(claude, [ai(codex)], 'codex').activeId, 'a2')
    assert.equal(rail(claude, [ai(codex)], 'gemini').activeId, 'a1')
    assert.equal(rail(claude, [ai(codex)], 'claude').activeId, 'a1')
  })

  it('picking an AI changes only the conversation provider; the own agent clears it', () => {
    assert.deepEqual(aiSwitchSelection(codex, claude), { model: '', provider: 'codex' })
    assert.deepEqual(aiSwitchSelection(claude, claude), { model: '', provider: null })
  })
})

// Production getStartedThreadModelChangeBlockReason cases.
describe('aiSwitchBlockReason', () => {
  const base = { currentProvider: 'claude' as ProviderId, nextProvider: 'codex' as ProviderId }
  it('allows any change before the conversation started', () => {
    assert.equal(aiSwitchBlockReason({ ...base, started: false, supportsHandoff: false }), null)
  })
  it('allows a model change on the same provider after it started', () => {
    assert.equal(aiSwitchBlockReason({ ...base, nextProvider: 'claude', started: true, supportsHandoff: false }), null)
  })
  it('allows another provider when history hands off', () => {
    assert.equal(aiSwitchBlockReason({ ...base, started: true }), null)
  })
  it('blocks another provider without hand-off', () => {
    assert.equal(aiSwitchBlockReason({ ...base, started: true, supportsHandoff: false }), 'no_handoff')
  })
  it('channels and routines have no single conversation selection', () => {
    assert.equal(aiSwitchBlockReason({ ...base, started: false, channel: true }), 'channel')
    assert.equal(aiSwitchBlockReason({ ...base, started: false, routine: true }), 'routine')
  })
})

// Production pickUsageLimitSwitchTarget cases.
describe('limitSwitches', () => {
  const now = 1_000
  it('offers another ready account of the same provider before other providers', () => {
    const r = limitSwitches({ provider: 'claude', accountId: 'c1', now,
      providers: [prov('claude', { rests: [limit('claude', 'c1')] }), prov('codex')],
      accounts: [acc('c1', 'claude', 'Pessoal'), acc('c2', 'claude', 'Trabalho'), acc('x', 'codex', 'Codex extra')] })
    assert.deepEqual(r, [
      { kind: 'account', provider: 'claude', accountId: null, label: null },
      { kind: 'account', provider: 'claude', accountId: 'c2', label: 'Trabalho' },
      { kind: 'provider', provider: 'codex' },
    ])
  })

  it('falls back to another ready provider when there is no second account', () => {
    const r = limitSwitches({ provider: 'claude', accountId: null, now,
      providers: [prov('claude', { rests: [limit('claude')] }), prov('codex')], accounts: [] })
    assert.deepEqual(r, [{ kind: 'provider', provider: 'codex' }])
  })

  it('skips signed-out, disabled, limited or not-ready choices; empty when none qualify', () => {
    const r = limitSwitches({ provider: 'claude', accountId: null, now,
      providers: [prov('claude', { rests: [limit('claude'), limit('claude', 'c3')] }), prov('codex', { status: 'needs_login' }),
        prov('gemini', { rests: [limit('gemini')] }), prov('openai')],
      accounts: [acc('c2', 'claude', 'B', { login: 'no' }), acc('c3', 'claude', 'C'), acc('c4', 'claude', 'D', { enabled: false })] })
    assert.deepEqual(r, [])
  })

  it('a switch changes only the conversation selection', () => {
    assert.deepEqual(limitSwitchSelection({ kind: 'account', provider: 'claude', accountId: 'c2', label: 'B' }, { provider: null, model: 'opus' }),
      { model: 'opus', provider: null, accountId: 'c2' })
    assert.deepEqual(limitSwitchSelection({ kind: 'provider', provider: 'codex' }, { provider: null, model: 'opus' }),
      { model: '', provider: 'codex', accountId: null })
  })
})
