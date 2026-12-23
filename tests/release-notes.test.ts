import assert from 'node:assert/strict'
import { test } from 'node:test'
import { notesText, parseReleaseNotes, releaseUrl } from '../shared/releaseNotes.js'

test('markdown bullets become plain lines, links and emphasis stripped, capped at 8 with the rest counted', () => {
  const md = ['## Novidades', '', '- **Busca** em [todas](https://x.test) as conversas', '* Conserta o `scroll`', ...Array.from({ length: 9 }, (_, i) => `- item ${i}`)].join('\n')
  const r = parseReleaseNotes(md)
  assert.equal(r.items[0], 'Busca em todas as conversas')
  assert.equal(r.items[1], 'Conserta o scroll')
  assert.equal(r.items.length, 8)
  assert.equal(r.omitted, 3)
})

test('HTML list items and entities, and text with no list', () => {
  assert.deepEqual(parseReleaseNotes('<h2>v2</h2><ul><li>Rápido &amp; leve</li><li><b>Novo</b> painel</li></ul>').items, ['Rápido & leve', 'Novo painel'])
  assert.deepEqual(parseReleaseNotes('# v2\nUma frase só.').items, ['Uma frase só.'])
  assert.deepEqual(parseReleaseNotes(''), { items: [], omitted: 0 })
  assert.deepEqual(parseReleaseNotes(null), { items: [], omitted: 0 })
})

test('the release page and the updater note shapes', () => {
  assert.equal(releaseUrl({ owner: 'o', repo: 'r' }, 'v1.2.3'), 'https://github.com/o/r/releases/tag/v1.2.3')
  assert.equal(releaseUrl({ owner: 'o', repo: 'r' }, '1.2.3'), 'https://github.com/o/r/releases/tag/v1.2.3')
  assert.equal(notesText('abc'), 'abc')
  assert.equal(notesText([{ version: '1', note: 'a' }, { version: '2', note: null }, { version: '3', note: 'b' }]), 'a\nb')
  assert.equal(notesText({}), '')
  assert.equal(notesText('x'.repeat(50), 10).length, 10)
})
