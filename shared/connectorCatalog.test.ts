import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONNECTOR_BRANDS,
  CONNECTOR_CATALOG,
  CONNECTOR_CATEGORIES,
  catalogEntryById,
  connectorStatus,
} from './connectorCatalog.js'
import { format, type Key } from './i18n/index.js'
import { WORKIQ_MCP } from './m365.js'
import { isLocalLoopbackHost } from './routineNotify.js'

test('connector catalog has unique ids, valid brands, categories, creator, about, and three prompts per entry', () => {
  const ids = new Set<string>()
  const categories = new Set<string>(CONNECTOR_CATEGORIES)
  const brands = new Set<string>(CONNECTOR_BRANDS)

  assert.ok(CONNECTOR_CATALOG.length >= 28)

  for (const entry of CONNECTOR_CATALOG) {
    assert.ok(entry.id.length > 0, 'id must be non-empty')
    assert.equal(ids.has(entry.id), false, `duplicate catalog id: ${entry.id}`)
    ids.add(entry.id)

    assert.ok(entry.name.trim().length > 0, `${entry.id}: name required`)
    assert.ok(entry.creator.trim().length > 0, `${entry.id}: creator required`)
    assert.ok(categories.has(entry.category), `${entry.id}: invalid category ${entry.category}`)
    for (const lang of ['pt-BR', 'en'] as const) {
      const text = (part: string) => format(lang, `conn.item.${entry.id}.${part}` as Key)
      assert.ok(text('desc').trim() && text('about').trim(), `${entry.id}: ${lang} description and about required`)
      assert.equal(text('prompts').split('\n').filter((p) => p.trim()).length, 3, `${entry.id}: ${lang} must have exactly 3 prompts`)
      if (entry.connect.kind === 'local') assert.ok(text('help').trim(), `${entry.id}: ${lang} help required`)
      if (entry.note) assert.ok(text('note').trim(), `${entry.id}: ${lang} note required`)
    }

    if (entry.brand !== undefined) {
      assert.ok(brands.has(entry.brand), `${entry.id}: unknown brand ${entry.brand}`)
    }
    if (entry.site !== undefined) {
      assert.equal(new URL(entry.site).protocol, 'https:', `${entry.id}: site must be https`)
    }
    if (entry.privacy !== undefined) {
      assert.equal(new URL(entry.privacy).protocol, 'https:', `${entry.id}: privacy must be https`)
    }
    assert.equal(catalogEntryById(entry.id), entry)
  }

  // Custom entry has no brand (uses plug icon).
  const custom = catalogEntryById('custom')
  assert.ok(custom)
  assert.equal(custom.brand, undefined)
  assert.equal(custom.connect.kind, 'manual')
})

test('connector catalog URLs: every oauth and cli entry uses https, every local entry uses loopback', () => {
  let oauthCount = 0
  let cliCount = 0
  let localCount = 0

  for (const entry of CONNECTOR_CATALOG) {
    const c = entry.connect
    if (c.kind === 'oauth' || c.kind === 'cli') {
      const parsed = new URL(c.url)
      assert.equal(parsed.protocol, 'https:', `${entry.id}: expected https URL, got ${c.url}`)
      assert.equal(isLocalLoopbackHost(parsed.hostname), false, `${entry.id}: hosted URL must not be loopback`)
      if (c.kind === 'oauth') {
        oauthCount++
      } else {
        cliCount++
        assert.equal(c.cli, 'gh')
      }
    } else if (c.kind === 'local') {
      localCount++
      const parsed = new URL(c.url)
      assert.ok(parsed.protocol === 'http:' || parsed.protocol === 'https:', `${entry.id}: invalid protocol`)
      assert.equal(isLocalLoopbackHost(parsed.hostname), true, `${entry.id}: local URL must be loopback, got ${c.url}`)
    }
  }

  assert.equal(oauthCount, 34)
  assert.equal(cliCount, 1)
  assert.equal(localCount, 1)

  const m365 = catalogEntryById('microsoft365')
  assert.ok(m365)
  assert.deepEqual(m365.connect, { kind: 'app', command: 'npx', args: ['-y', '@microsoft/workiq', 'mcp'] })
  assert.deepEqual(m365.connect, { kind: 'app', command: WORKIQ_MCP.command, args: [...WORKIQ_MCP.args] })
  // Ships to everyone: no company, tenant or IT wording.
  for (const lang of ['pt-BR', 'en'] as const) assert.doesNotMatch(`${format(lang, 'conn.item.microsoft365.desc')} ${format(lang, 'conn.item.microsoft365.about')}`, /locat[aá]rio|tenant|\bTI\b|\bIT\b|Entra|ID do cliente|client id/i)

  const github = catalogEntryById('github')
  assert.ok(github)
  assert.deepEqual(github.connect, {
    kind: 'cli',
    url: 'https://api.githubcopilot.com/mcp/',
    cli: 'gh',
  })
})

test('catalog smoke: every entry has a known auth kind and a well-formed command or URL; only Custom is manual', () => {
  for (const entry of CONNECTOR_CATALOG) {
    const c = entry.connect
    switch (c.kind) {
      case 'oauth':
      case 'cli':
      case 'local':
        assert.ok(['http:', 'https:'].includes(new URL(c.url).protocol), `${entry.id}: bad url ${c.url}`)
        break
      case 'app':
        assert.match(c.command, /^[\w.-]+$/, `${entry.id}: bad command`)
        assert.ok(c.args.every((a) => a.trim().length > 0), `${entry.id}: empty arg`)
        break
      case 'manual':
        assert.equal(entry.id, 'custom', `${entry.id}: catalog entries must connect in one step, not manual`)
        break
      default:
        assert.fail(`${entry.id}: unknown connect kind ${(c as { kind: string }).kind}`)
    }
  }
})

test('connectorStatus: never green while the last real check failed', () => {

  assert.equal(connectorStatus({ enabled: true }), 'connected')
  assert.equal(connectorStatus({ enabled: true, lastTest: { ok: true } }), 'connected')
  assert.equal(connectorStatus({ enabled: true, lastTest: { ok: false, error: 'spawn node ENOENT', stage: 'spawn' } }), 'error')
  assert.equal(connectorStatus({ enabled: true, lastTest: { ok: false, error: 'old failure' } }), 'error')
  assert.equal(connectorStatus({ enabled: false }), 'off')
  assert.equal(connectorStatus({ enabled: true, auth: 'oauth', signedIn: false }), 'needs_sign_in')
  assert.equal(connectorStatus({ enabled: true, needsSignIn: true }), 'needs_sign_in')
  // An auth failure is resolved by signing in again; it does not keep the row red afterwards.
  assert.equal(connectorStatus({ enabled: true, auth: 'oauth', signedIn: true, lastTest: { ok: false, error: 'needs_sign_in', stage: 'auth' } }), 'connected')
})
