import assert from 'node:assert/strict'
import { test } from 'node:test'
import { locate, locateChunk, nodeAt, spokenWord } from '../shared/chat/readMark.js'

const full = 'Olá! Mudei o **arquivo** em src/a/b.ts. Ação concluída.'

test('spoken word at a boundary charIndex', () => {
  assert.equal(spokenWord('Ação concluída.', 0), 'Ação')
  assert.equal(spokenWord('Ação concluída.', 4), 'concluída')
  assert.equal(spokenWord('fim.', 3), '')
})

test('locate is accent/case blind and moves forward from the cursor', () => {
  assert.deepEqual(locate(full, 'acao', 0, 'pt-BR'), [40, 44])
  assert.deepEqual(locate('a b a', 'a', 1, 'pt-BR'), [4, 5])
  assert.equal(locate(full, 'inexistente', 0, 'pt-BR'), null)
})

test('chunk fallback spans first to last word; offsets map to text nodes', () => {
  assert.deepEqual(locateChunk(full, 'Ação concluída.', 0, 'pt-BR'), [40, 54])
  assert.equal(nodeAt([0, 5, 9], 0), 0)
  assert.equal(nodeAt([0, 5, 9], 5), 1)
  assert.equal(nodeAt([0, 5, 9], 20), 2)
})
