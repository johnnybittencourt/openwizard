import assert from 'node:assert/strict'
import test from 'node:test'
import { extractMath } from '../shared/chat/math.js'

test('math: $x$, $$x$$ and a $$ block become placeholders; code, prices and plain text stay', () => {
  const r = extractMath('Seja $a_b + c_d$ e $$\\frac{1}{2}$$.\n`$not$` custa $5 e $6.\n```\n$code$\n```\n$$\nx^2\n$$')
  assert.deepEqual(r.spans, [{ tex: 'a_b + c_d', display: false }, { tex: '\\frac{1}{2}', display: true }, { tex: 'x^2', display: true }])
  assert.equal(r.text, 'Seja 0 e 1.\n`$not$` custa $5 e $6.\n```\n$code$\n```\n2')
  assert.deepEqual(extractMath('sem fórmulas'), { text: 'sem fórmulas', spans: [] })
})
