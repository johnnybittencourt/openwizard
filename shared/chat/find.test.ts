import assert from 'node:assert/strict'
import test from 'node:test'
import { norm, normMap } from './find.js'

test('norm folds every character as normMap does: the counts of the search equal the highlights drawn', () => {
  for (let c = 0; c < 0x110000; c += 64) {
    let s = 'ΟΔΟΣ '
    for (let i = c; i < c + 64; i++) s += `${String.fromCodePoint(i)}${i % 3 ? '' : ' \t'}`
    assert.equal(norm(s, 'pt-BR'), normMap(s, 'pt-BR').s, c.toString(16))
  }
})
