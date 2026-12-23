import assert from 'node:assert/strict'
import { test } from 'node:test'
import { speakable } from '../shared/chat/speakable.js'

const say = (md: string) => speakable(md, 'pt-BR').join(' ')

test('code, table and image are named; markup stripped', () => {
  assert.equal(say('Rode isto:\n\n```sh\nnpm test\n```'), 'Rode isto: (trecho de código).')
  assert.equal(say('| a |\n|---|\n| 1 |'), '(tabela).')
  assert.equal(say('Olha ![gato](g.png) aqui'), 'Olha (imagem) aqui.')
  assert.equal(say('Um **forte** e _leve_ e `x`'), 'Um forte e leve e x.')
})

test('links read their text; bare URLs become "(link)"; English placeholders', () => {
  assert.equal(say('Veja [a doc](https://a.com) e https://b.com/x'), 'Veja a doc e (link).')
  assert.equal(speakable('See https://b.com and\n```\nx\n```', 'en').join(' '), 'See (link) and. (code).')
})

test('a path with 2+ separators reads as its file name', () => {
  assert.equal(say('Mudei src/chat/markdown.ts e C:\\dados\\a\\b.txt'), 'Mudei markdown.ts e b.txt.')
  assert.equal(say('e/ou em 30/10/2026'), 'e/ou em 30/10/2026.')
})

test('headings and items end in a period; whitespace collapses', () => {
  assert.equal(say('# Plano\n- um\n- dois!\n\nfim   aqui'), 'Plano. um. dois! fim aqui.')
  assert.equal(say('Pronto\n\nAgora rode os testes\n\n```js\nx\n```\n\nFeito'), 'Pronto. Agora rode os testes. (trecho de código). Feito.',
    'paragraphs without a final mark still pause')
})

test('chunks are <= 200 and a 450-char sentence breaks at a comma', () => {
  const part = 'palavra '.repeat(20).trim() // 159 chars
  const md = `${part}, ${part}, ${part}, fim.`
  assert.ok(md.length > 440)
  const c = speakable(md, 'pt-BR')
  assert.ok(c.length >= 3)
  for (const x of c) assert.ok(x.length <= 200 && x.length > 0, x)
  assert.ok(c[0]!.endsWith(','))
  assert.equal(c.join(' '), md)
  assert.deepEqual(speakable('', 'pt-BR'), [])
})

test('short sentences pack together up to 200', () => {
  const c = speakable('Um. Dois? Três!', 'pt-BR')
  assert.deepEqual(c, ['Um. Dois? Três!'])
})
