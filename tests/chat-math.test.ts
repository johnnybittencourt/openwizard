import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { extractMath } from '../shared/chat/math.js'

test('math: $x$, $$x$$ and a $$ block become placeholders; code, prices and plain text stay', () => {
  const r = extractMath('Seja $a_b + c_d$ e $$\\frac{1}{2}$$.\n`$not$` custa $5 e $6.\n```\n$code$\n```\n$$\nx^2\n$$')
  assert.deepEqual(r.spans, [{ tex: 'a_b + c_d', display: false }, { tex: '\\frac{1}{2}', display: true }, { tex: 'x^2', display: true }])
  assert.equal(r.text, 'Seja 0 e 1.\n`$not$` custa $5 e $6.\n```\n$code$\n```\n2')
  assert.deepEqual(extractMath('sem fórmulas'), { text: 'sem fórmulas', spans: [] })
})

test('a formula is only ever drawn: links, images, attributes and tags in it stay text, and one that never ends is stopped', () => {
  const katex = createRequire(import.meta.url)('katex') as { renderToString(tex: string, o: object): string }
  const draw = (tex: string) => katex.renderToString(tex, { displayMode: true, throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' }) // Math.tsx, without the console
  assert.match(draw('\\frac{1}{2}'), /<mfrac>/)
  for (const tex of ['\\href{javascript:alert(1)}{x}', '\\url{javascript:alert(1)}', '\\includegraphics{http://a.b/c.png}', '\\htmlData{x=1}{y}', '<img src=x onerror=alert(1)>', '\\text{<script>x</script>}', '\\def\\a{\\a\\a}\\a'])
    assert.doesNotMatch(draw(tex), /<(?:a|img|script|iframe)\b|<[^>]*\s(?:on\w+|href|src|data-\w+)=/i, tex)
})
