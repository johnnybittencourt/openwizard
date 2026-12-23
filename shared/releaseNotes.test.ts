import assert from 'node:assert/strict'
import test from 'node:test'
import { embeddedReleaseNotes, parseReleaseNotes, releaseUrl } from './releaseNotes.js'

test('embeddedReleaseNotes provides localized v1.1.0 notes and skips alpha builds', () => {
  const en = embeddedReleaseNotes('1.1.0', 'en')
  const pt = embeddedReleaseNotes('v1.1.0', 'pt-BR')
  assert.ok(en)
  assert.ok(pt)
  assert.equal(en.version, '1.1.0')
  assert.equal(pt.version, '1.1.0')
  assert.notEqual(en.notes, pt.notes)

  const parsedEn = parseReleaseNotes(en.notes)
  const parsedPt = parseReleaseNotes(pt.notes)
  assert.ok(parsedEn.items.length >= 4)
  assert.equal(parsedEn.omitted, 0)
  assert.ok(parsedPt.items.length >= 4)
  assert.equal(parsedPt.omitted, 0)

  assert.equal(embeddedReleaseNotes('1.1.0-alpha.98', 'en'), null)
  assert.equal(embeddedReleaseNotes('1.0.19', 'pt-BR'), null)
})

test('releaseUrl points to the GitHub tag for v1.1.0', () => {
  assert.equal(
    releaseUrl({ owner: 'johnnybittencourt', repo: 'openwizard' }, '1.1.0'),
    'https://github.com/johnnybittencourt/openwizard/releases/tag/v1.1.0',
  )
})
