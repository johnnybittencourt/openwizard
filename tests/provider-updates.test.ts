import assert from 'node:assert/strict'
import { test } from 'node:test'
import { providerPill } from '../shared/providerUpdates.js'
import type { ProviderId, ProviderStatus } from '../shared/views.js'

const p = (id: ProviderId, o: Partial<ProviderStatus> = {}) => ({ id, version: '1.0.0', ...o }) as unknown as ProviderStatus
const name = (id: ProviderId) => id.toUpperCase()
const opts = (visibleAfter = 0, dismissed: string[] = []) => ({ visibleAfter, dismissed: new Set(dismissed) })

test('the pill says what is happening to the providers, most pressing first: running, failed, unchanged, done, then a newer version exists', () => {
  assert.equal(providerPill([p('claude'), p('codex')], name, opts()), null, 'nothing to say')
  const behind = p('claude', { latest: '1.2.0', updateCommand: 'npm i' })
  const a = providerPill([behind, p('codex')], name, opts())!
  assert.deepEqual([a.tone, a.title, a.vars.name, a.vars.version, a.updatable, a.dismissible], ['warning', 'upd.prov.available', 'CLAUDE', 'v1.2.0', ['claude'], true])
  assert.equal(providerPill([behind, p('codex')], name, opts(0, [a.key])), null, 'closed for this version')
  assert.equal(providerPill([p('claude', { latest: '1.3.0', updateCommand: 'npm i' })], name, opts(0, [a.key]))!.title, 'upd.prov.available', 'a newer version shows again')
  assert.equal(providerPill([behind, p('codex', { latest: '2.0.0', updateCommand: 'npm i' })], name, opts())!.title, 'upd.prov.availableN')
  const running = p('codex', { latest: '2.0.0', updateCommand: 'npm i', update: { status: 'running', message: null, finishedAt: null } })
  const r = providerPill([behind, running], name, opts())!
  assert.deepEqual([r.tone, r.title, r.vars.name, r.updatable], ['loading', 'upd.prov.updating', 'CODEX', ['claude']], 'a running update is not asked twice')
  const failed = p('claude', { latest: '1.2.0', updateCommand: 'npm i', update: { status: 'failed', message: 'EACCES', finishedAt: 50 } })
  const f = providerPill([failed], name, opts(10))!
  assert.deepEqual([f.tone, f.title, f.detail, f.dismissible], ['error', 'upd.prov.failed', 'EACCES', true])
  assert.equal(providerPill([failed], name, opts(60))!.title, 'upd.prov.available', 'a failure from before the screen opened is not news: the newer version still is')
  assert.equal(providerPill([failed], name, opts(10, [f.key]))!.title, 'upd.prov.available', 'dismissed until the state behind it changes')
  const done = p('codex', { version: '2.0.0', update: { status: 'succeeded', message: null, finishedAt: 90 } })
  const d = providerPill([failed, done], name, opts(10))!
  assert.deepEqual([d.tone, d.title, d.vars.version, d.autoDismissMs], ['success', 'upd.prov.done', 'v2.0.0', 3_000], 'the latest to finish leads')
  const same = p('claude', { latest: '1.2.0', updateCommand: 'npm i', update: { status: 'unchanged', message: null, finishedAt: 20 } })
  assert.equal(providerPill([same], name, opts())!.title, 'upd.prov.unchanged')
})
