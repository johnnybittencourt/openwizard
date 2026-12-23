import assert from 'node:assert/strict'
import { test } from 'node:test'
import { wikiLinksToMarkdown } from './wikiLinks.js'

test('[[links]] in a note become links to the notes they resolve to', () => {
  const links = [{ target: 'summer pricing', path: 'Decisions/Summer pricing.md' }, { target: 'gone', path: null }]
  const md = (s: string) => wikiLinksToMarkdown(s, links)
  assert.equal(md('See [[Summer pricing]].'), 'See [Summer pricing](<Decisions/Summer pricing.md>).')
  assert.equal(md('[[Summer pricing.md#Why|the price]]'), '[the price](<Decisions/Summer pricing.md>)')
  assert.equal(md('[[Gone]] stays'), '[[Gone]] stays')
  assert.equal(md('`[[Summer pricing]]`'), '`[[Summer pricing]]`')
  assert.equal(md('```\n[[Summer pricing]]\n```\n[[Summer pricing]]'), '```\n[[Summer pricing]]\n```\n[Summer pricing](<Decisions/Summer pricing.md>)')
})
