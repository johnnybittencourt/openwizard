import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countHits, norm, normMap } from '../shared/chat/find.js'

test('norm: accents, case and whitespace runs', () => {
  assert.equal(norm('Ação', 'pt-BR'), 'acao')
  assert.equal(norm('ÇAÇÃO çá', 'pt-BR'), 'cacao ca')
  assert.equal(norm('suco\n de \t laranja', 'pt-BR'), 'suco de laranja')
  assert.equal(norm('İstanbul', 'tr'), 'istanbul')
  assert.equal(norm('İstanbul', 'en'), 'istanbul', 'the dot of İ goes with the marks in English too')
  assert.equal(norm('IRMÃ', 'tr'), 'ırma', 'Turkish dotless i is the locale lowercase of I')
})

test('normMap: every normalized unit points back to its source unit', () => {
  const src = 'Olá İzmir  e Ação 😀 fim'
  const { s, map } = normMap(src, 'en')
  assert.equal(s, norm(src, 'en'))
  assert.equal(map.length, s.length)
  for (let i = 1; i < map.length; i++) assert.ok(map[i]! >= map[i - 1]!, 'monotonic')
  const at = s.indexOf('izmir')
  assert.equal(src.slice(map[at]!, map[at + 4]! + 1), 'İzmir', 'İ in en maps back to source indices')
  const a = s.indexOf('acao')
  assert.equal(src.slice(map[a]!, map[a + 3]! + 1), 'Ação')
  const f = s.indexOf('fim')
  assert.equal(src.slice(map[f]!), 'fim', 'after a surrogate pair the offsets still line up')
  assert.equal(map[s.indexOf('e a')]!, src.indexOf('e Ação'), 'collapsed spaces map to the first of the run')
})

test('countHits: occurrences, accent- and case-blind, never overlapping', () => {
  assert.equal(countHits('Laranja, LARANJA e laránja; laranjada', 'laranja', 'pt-BR'), 4)
  assert.equal(countHits('suco\n de  laranja', 'suco de laranja', 'pt-BR'), 1)
  assert.equal(countHits('aaaa', 'aa', 'pt-BR'), 2)
  assert.equal(countHits('qualquer', '   ', 'pt-BR'), 0)
  assert.equal(countHits('Ação e acao', 'AÇÃO', 'pt-BR'), 2)
})
