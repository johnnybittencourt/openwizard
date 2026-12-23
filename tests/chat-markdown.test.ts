import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MD_MAX, parse, plainText, tableToCsv, tableToMd, type Block, type Inl, type Table } from '../shared/chat/markdown.js'

const p = (md: string) => (parse(md)[0] as { c: Inl[] }).c
const first = <T extends Block['t']>(md: string, t: T) => parse(md).find((b) => b.t === t) as Extract<Block, { t: T }>

test('headings: ATX, 4-6 fold into 3, #tag is text', () => {
  assert.deepEqual(parse('# Um\n## Dois\n###### Seis ##'), [
    { t: 'h', level: 1, c: [{ t: 'text', v: 'Um' }] }, { t: 'h', level: 2, c: [{ t: 'text', v: 'Dois' }] },
    { t: 'h', level: 3, c: [{ t: 'text', v: 'Seis' }] }])
  assert.equal(parse('#tag')[0]!.t, 'p')
})

test('paragraphs, single newline = br, hr, quote', () => {
  assert.deepEqual(parse('a\nb\n\nc'), [{ t: 'p', c: [{ t: 'text', v: 'a' }, { t: 'br' }, { t: 'text', v: 'b' }] },
    { t: 'p', c: [{ t: 'text', v: 'c' }] }])
  assert.deepEqual(parse('x\n\n---\n***'), [{ t: 'p', c: [{ t: 'text', v: 'x' }] }, { t: 'hr' }, { t: 'hr' }])
  assert.deepEqual(parse('> dito\n> **b**'), [{ t: 'quote', c: [{ t: 'p', c: [{ t: 'text', v: 'dito' }, { t: 'br' },
    { t: 'strong', c: [{ t: 'text', v: 'b' }] }] }] }])
})

test('lists: ordered start, tasks, three levels of nesting', () => {
  const l = first('3. a\n4. b', 'list')
  assert.equal(l.ordered, true)
  assert.equal(l.start, 3)
  assert.equal(l.items.length, 2)
  const t = first('- [ ] não\n- [x] sim\n- nada', 'list')
  assert.deepEqual(t.items.map((i) => i.task), [false, true, null])
  assert.deepEqual(t.items[0]!.c, [{ t: 'text', v: 'não' }])
  const n = first('- a\n  - b\n    - c\n      - d', 'list')
  const b = n.items[0]!.sub as Extract<Block, { t: 'list' }>
  const c = b.items[0]!.sub as Extract<Block, { t: 'list' }>
  assert.equal(c.t, 'list')
  assert.equal(c.items[0]!.sub, undefined, 'a 4th level stays text')
  assert.equal(plainText([c]), 'c\n- d')
  assert.equal(parse('- a\n\n- b').length, 1, 'blank line between items keeps one list')
  assert.equal(parse('- a\n1. b').length, 2, 'marker type change starts a new list')
})

test('fences: ``` and ~~~ with lang; unclosed runs to the end with open: true', () => {
  assert.deepEqual(parse('```TS\nconst x = 1\n\n```\ndepois'), [{ t: 'code', lang: 'ts', text: 'const x = 1\n', open: false },
    { t: 'p', c: [{ t: 'text', v: 'depois' }] }])
  assert.deepEqual(parse('~~~\n**não** markup\n~~~'), [{ t: 'code', lang: '', text: '**não** markup', open: false }])
  assert.deepEqual(parse('texto\n```py\nprint(1)\n'), [{ t: 'p', c: [{ t: 'text', v: 'texto' }] },
    { t: 'code', lang: 'py', text: 'print(1)', open: true }])
})

test('mermaid keeps its lang so the renderer labels it "Diagrama"', () => {
  assert.equal(first('```mermaid\ngraph TD\n```', 'code').lang, 'mermaid')
})

test('tables: separator required, alignment, ragged rows, src kept', () => {
  const src = '| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 |\n| 1 | 2 | 3 | 4 |'
  const t = first(src, 'table')
  assert.deepEqual(t.align, ['l', 'c', 'r'])
  assert.deepEqual(t.rows.map((r) => r.length), [3, 3])
  assert.deepEqual(t.rows[0]![2], [])
  assert.equal(tableToMd(t), src)
  assert.equal(parse('| a | b |\n| 1 | 2 |')[0]!.t, 'p', 'no separator → not a table')
  assert.equal(parse('| a | b |\n|---|\n')[0]!.t, 'p', 'separator width must match')
})

test('tableToCsv: RFC 4180 quoting and CRLF', () => {
  const t = first('| nome | nota |\n|---|---|\n| "Zé", o | 1\\|2 |\n| **b** | `x` |', 'table') as Table
  assert.equal(tableToCsv(t), 'nome,nota\r\n"""Zé"", o",1|2\r\nb,x')
})

test('inline: code, strong, em, del, escapes', () => {
  assert.deepEqual(p('`a*b*` e ``x ` y``'), [{ t: 'code', v: 'a*b*' }, { t: 'text', v: ' e ' }, { t: 'code', v: 'x ` y' }])
  assert.deepEqual(p('**f** __g__ *i* _j_ ~~d~~'), [{ t: 'strong', c: [{ t: 'text', v: 'f' }] }, { t: 'text', v: ' ' },
    { t: 'strong', c: [{ t: 'text', v: 'g' }] }, { t: 'text', v: ' ' }, { t: 'em', c: [{ t: 'text', v: 'i' }] }, { t: 'text', v: ' ' },
    { t: 'em', c: [{ t: 'text', v: 'j' }] }, { t: 'text', v: ' ' }, { t: 'del', c: [{ t: 'text', v: 'd' }] }])
  assert.deepEqual(p('\\*não\\* e \\`n\\`'), [{ t: 'text', v: '*não* e `n`' }])
  assert.deepEqual(p('**a *b* c**'), [{ t: 'strong', c: [{ t: 'text', v: 'a ' }, { t: 'em', c: [{ t: 'text', v: 'b' }] }, { t: 'text', v: ' c' }] }])
})

test('emphasis inside words stays text', () => {
  assert.deepEqual(p('snake_case_name e 2*3*4 e a * b'), [{ t: 'text', v: 'snake_case_name e 2*3*4 e a * b' }])
})

test('links: safe protocols only; bare URLs; images as alt', () => {
  assert.deepEqual(p('[site](https://a.com/x?y=1)'), [{ t: 'link', href: 'https://a.com/x?y=1', c: [{ t: 'text', v: 'site' }] }])
  assert.equal((p('[m](mailto:a@b.com)')[0] as { href: string }).href, 'mailto:a@b.com')
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:msgbox(1)', 'tel:12345', 'file:///etc/passwd', '#topo', 'a.md?x=1'])
    assert.deepEqual(p(`[x](${bad})`), [{ t: 'link', href: null, c: [{ t: 'text', v: 'x' }] }], bad)
  // A path is never an href: it opens beside the chat (the UI maps it into the project or refuses it), preserving line info.
  for (const [link, file] of [['/relativo', '/relativo'], ['docs/a.md', 'docs/a.md'], ['C:\\proj\\a.md#L12', 'C:\\proj\\a.md#L12'], ['src/a.ts:42', 'src/a.ts:42'], ['./b.ts', './b.ts']])
    assert.deepEqual(p(`[x](${link})`), [{ t: 'link', href: null, c: [{ t: 'text', v: 'x' }], file }], link)
  assert.deepEqual(p('veja https://b.com/c. Fim'), [{ t: 'text', v: 'veja ' },
    { t: 'link', href: 'https://b.com/c', c: [{ t: 'text', v: 'https://b.com/c' }] }, { t: 'text', v: '. Fim' }])
  assert.deepEqual(p('![um gato](g.png)'), [{ t: 'img', alt: 'um gato' }])
})

test('raw HTML is text', () => {
  assert.deepEqual(parse('<script>alert(1)</script>'), [{ t: 'p', c: [{ t: 'text', v: '<script>alert(1)</script>' }] }])
})

test('over 200k chars: one plain paragraph, no markup', () => {
  const big = '**x** '.repeat(MD_MAX / 6 + 1)
  assert.deepEqual(parse(big), [{ t: 'p', c: [{ t: 'text', v: big }] }])
})

test('plainText: rendered order, link text not URL, no fence markers', () => {
  const md = '# T\nVeja [o site](https://a.com) e `cód`.\n\n- um\n  - dois\n\n```js\nx()\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n![alt](i.png)'
  const s = plainText(parse(md))
  assert.equal(s, 'T\nVeja o site e cód.\num\ndois\nx()\na\tb\n1\t2\nalt')
  assert.ok(!s.includes('https://') && !s.includes('```'))
})
