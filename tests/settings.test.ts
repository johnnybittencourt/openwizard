import assert from 'node:assert/strict'
import { test } from 'node:test'
import { en } from '../shared/i18n/en.js'
import { ptBR } from '../shared/i18n/pt-BR.js'
import { MOVED_TABS, OLD_WORDS, SECTIONS, SETTINGS_PAGES } from '../shared/settingsDefs.js'
import { binaryPathOf, DEFS, parseSnoozePresets, withBinaryPath, pick, SHOWN_DEFS, validEnvPrefs, validSetting } from '../shared/settings.js'

test('every setting has a valid default, unique key, a title, a description and a label per option', () => {
  assert.equal(new Set(DEFS.map((d) => d.key)).size, DEFS.length)
  for (const d of DEFS) {
    assert.ok(validSetting(d.key, d.def), `${d.key} default`)
    assert.ok(`sp.${d.key}.t` in en && `sp.${d.key}.d` in en, d.key)
    for (const o of d.opts ?? []) assert.ok(`sp.${d.key}.o.${o || '_'}` in en, `${d.key} ${o}`)
    if (d.show) assert.ok(DEFS.some((x) => x.key === d.show![0] && x.page === d.page), `${d.key} show`)
  }
})

test('every listed setting is one the app follows, on one of the Settings tabs, and a shown row never waits on a hidden switch', () => {
  assert.ok(SHOWN_DEFS.length > 0 && SHOWN_DEFS.every((d) => d.wired))
  assert.equal(SHOWN_DEFS.length, DEFS.length, 'a setting nothing reads is listed')
  const tabs = SETTINGS_PAGES.flat()
  assert.equal(new Set(tabs).size, tabs.length, 'a tab on two pages')
  for (const d of DEFS) assert.ok(tabs.includes(d.page), `${d.key} on page ${d.page}`)
  // Every setting shows in a section its tab draws, once. providerBinaryPaths is edited on each AI's card.
  for (const d of DEFS) {
    assert.ok(`sp.sec.${d.section}` in en, `section ${d.section} without a title`)
    if (d.key === 'providerBinaryPaths') continue
    const drawn = [...(SECTIONS[d.page]?.main ?? []), ...(SECTIONS[d.page]?.more ?? [])]
    assert.equal(drawn.filter((x) => x === d.section).length, 1, `${d.key} in section ${d.page}/${d.section}`)
  }
  for (const [page, s] of Object.entries(SECTIONS)) for (const id of [...s.main, ...(s.more ?? [])]) {
    assert.ok(DEFS.some((d) => d.page === page && d.section === id), `empty section ${page}/${id}`)
    if (s.more) assert.ok(`sp.adv.${page}` in en, `Avançado of ${page} says nothing`)
  }
  for (const d of SHOWN_DEFS) if (d.show) assert.ok(SHOWN_DEFS.some((x) => x.key === d.show![0]), `${d.key} hangs on hidden ${d.show[0]}`)
})

test('the 8 pages and their tabs have names; old addresses land on a tab and old names are kept for search', () => {
  assert.equal(SETTINGS_PAGES.length, 8)
  for (const lang of [en, ptBR]) for (const tabs of SETTINGS_PAGES) {
    assert.ok(`sp.menu.${tabs[0]}` in lang && `sp.hint.${tabs[0]}` in lang, tabs[0])
    for (const tab of tabs) assert.ok(`sp.page.${tab}` in lang, tab)
  }
  const tabs = SETTINGS_PAGES.flat()
  for (const [from, to] of Object.entries(MOVED_TABS)) assert.ok(tabs.includes(to) && !tabs.includes(from), `${from} -> ${to}`)
  for (const old of ['diffs', 'experimental', 'labs', 'gestao', 'avancado', 'aparelhos', 'backup']) assert.ok(old in MOVED_TABS, old)
  for (const tab of Object.keys(OLD_WORDS)) assert.ok(tabs.includes(tab), tab)
  const words = Object.values(OLD_WORDS).join(' ')
  for (const w of ['Provedores', 'Threads', 'Diffs', 'Worktrees', 'Labs', 'Experimental', 'Ambientes', 'Manutenção', 'SnapShots', 'Controle de versão',
    'Providers', 'Environments', 'Maintenance', 'Source control']) assert.ok(words.includes(w), w)
})

test('validSetting checks type, option and range; pick falls back to the default', () => {
  assert.ok(validSetting('chatWidth', 'wide') && !validSetting('chatWidth', 'huge') && !validSetting('chatWidth', 3))
  assert.ok(validSetting('fontSizeInterface', 12) && !validSetting('fontSizeInterface', 11) && !validSetting('fontSizeInterface', 14.5))
  assert.ok(!validSetting('unknown', true))
  assert.equal(pick({ chatWidth: 'huge' }, 'chatWidth'), 'comfortable')
  assert.equal(pick({ chatWidth: 'full' }, 'chatWidth'), 'full')
  assert.ok(validEnvPrefs({ worktreeOnMerge: true }) && !validEnvPrefs({ guestSharingEnabled: true }) && !validEnvPrefs({ chatWidth: 'wide' }) && !validEnvPrefs([]) && !validEnvPrefs(null))
})

test('snooze options: minutes, hours, days and weekday times; a bad part rejects all', () => {
  assert.deepEqual(parseSnoozePresets('60m, 2h, 1d, tomorrow 09:00'), [{ kind: 'after', minutes: 60 }, { kind: 'after', minutes: 120 }, { kind: 'after', minutes: 1440 },
    { kind: 'at', day: 'tomorrow', time: '09:00' }])
  assert.deepEqual(parseSnoozePresets(''), [])
  for (const bad of ['0m', '31d', 'someday 09:00', 'monday 25:00', '1,2,3,4,5,6,7,8,9'.replaceAll(',', 'm,') + 'm', 'soon']) assert.equal(parseSnoozePresets(bad), null, bad)
})

test('providerBinaryPaths: one custom binary per provider, trimmed; empty removes it; bad JSON reads as none', () => {
  const one = withBinaryPath({}, 'claude', '  C:/tools/claude.exe ')
  assert.equal(binaryPathOf({ providerBinaryPaths: one }, 'claude'), 'C:/tools/claude.exe')
  assert.equal(binaryPathOf({ providerBinaryPaths: one }, 'codex'), '')
  const two = withBinaryPath({ providerBinaryPaths: one }, 'codex', 'codex-beta')
  assert.equal(binaryPathOf({ providerBinaryPaths: two }, 'codex'), 'codex-beta')
  assert.equal(withBinaryPath({ providerBinaryPaths: withBinaryPath({ providerBinaryPaths: two }, 'codex', '') }, 'claude', ''), '')
  assert.equal(binaryPathOf({ providerBinaryPaths: '{oops' }, 'claude'), '')
})
