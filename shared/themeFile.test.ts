import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseThemes, themeFile } from './themeFile.js'

const fresh = (i: number) => `custom-new-${i}`

test('theme files: colours #rrggbb only, unknown keys dropped, a theme without colours or name is dropped', () => {
  const got = parseThemes([
    { name: ' Mar ', dark: { '--bg-app': '#0A1B2C', '--accent': 'red', '--evil': '#000000' }, extra: 1 },
    { name: 'Sem cores', dark: { '--bg-app': 'url(x)' } },
    { name: '', light: { '--bg-app': '#ffffff' } },
    'nope',
  ], fresh)
  assert.deepEqual(got, [{ id: 'custom-new-0', name: 'Mar', custom: true, dark: { '--bg-app': '#0a1b2c' } }])
})

test('theme files: a stored custom id is kept, any other id is replaced; download reads back the same theme', () => {
  const [kept] = parseThemes({ id: 'custom-abc', name: 'A', light: { '--text': '#111111' } }, fresh)
  assert.equal(kept!.id, 'custom-abc')
  assert.equal(parseThemes({ id: 'openwizard', name: 'B', light: { '--text': '#111111' } }, fresh)[0]!.id, 'custom-new-0')
  const back = parseThemes(JSON.parse(themeFile(kept!)), fresh)[0]!
  assert.deepEqual({ ...back, id: kept!.id }, kept)
})
