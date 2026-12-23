import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUDGET, buildInput, type Msg } from './handoff.js'

const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
const at = Date.UTC(2026, 0, 1, 12, 0)
const person = (n: number, text: string): Msg => ({ n, author: 'person', text, at })
const agent = (n: number, text: string): Msg => ({ n, author: 'agent', text, at, agent: 'Ana', provider: 'claude' })
const fresh = { started: false, seenN: 0, stateless: false }

test('a request bigger than the budget goes alone, raw and whole', () => {
  const big = 'x'.repeat(40_000)
  const r = buildInput({ session: fresh, messages: [person(1, 'oi'), agent(2, 'olá')], request: [person(3, big)] })
  assert.equal(r.text, big)
  assert.deepEqual(r.included, [])
  assert.equal(r.omitted, 2)
})

test('newest whole messages first, within budget; the anchor only if it fits', () => {
  const five = (n: number) => (n % 2 ? person : agent)(n, String(n).repeat(5_000))
  const r = buildInput({ session: fresh, messages: [1, 2, 3, 4, 5].map(five), request: [person(6, 'r'.repeat(3_000))], tzOffsetMin: -180 })
  assert.deepEqual(r.included, [4, 5])
  assert.equal(r.omitted, 3)
  assert.ok(bytes(r.text) <= BUDGET, `${bytes(r.text)} bytes`)
  assert.ok(r.text.endsWith('r'.repeat(3_000)), 'request intact at the end')
  assert.match(r.text, /^Contexto desta conversa .*3 mensagens mais antigas omitidas\):\n<<<\n\[Ana \(claude\) · 09:00\] 4{5000}\n\[Pessoa · 09:00\] 5{5000}\n>>>\n\nPedido atual:\n/)

  // Small anchor fits after the newest: kept, with a gap line.
  const msgs = [person(1, 'pedido original'), ...[2, 3, 4, 5].map(five)]
  const a = buildInput({ session: fresh, messages: msgs, request: [person(6, 'r'.repeat(3_000))] })
  assert.deepEqual(a.included, [1, 4, 5])
  assert.match(a.text, /pedido original\n…\n\[Ana/)
  assert.ok(bytes(a.text) <= BUDGET)
})

test('bytes are UTF-8 bytes, not characters', () => {
  const r = buildInput({ session: fresh, messages: [person(1, 'é'.repeat(3_000)), person(2, 'é'.repeat(3_000))], request: [person(3, 'é'.repeat(3_000))] })
  assert.deepEqual(r.included, [2]) // 6 KB each in UTF-8 (3 K chars): only one fits next to the 6 KB request
  assert.ok(bytes(r.text) <= BUDGET)
})

test('a resumed session gets only what it has not seen; nothing new = the raw request', () => {
  const msgs = [person(1, 'um'), agent(2, 'dois'), person(3, 'três'), { ...agent(4, 'quatro'), provider: 'codex' }]
  const r = buildInput({ session: { started: true, seenN: 2, stateless: false }, messages: msgs, request: [person(5, 'cinco')] })
  assert.deepEqual(r.included, [3, 4])
  assert.doesNotMatch(r.text, /\] um/)
  const none = buildInput({ session: { started: true, seenN: 4, stateless: false }, messages: msgs, request: [person(5, 'cinco')] })
  assert.equal(none.text, 'cinco')
  assert.equal(none.omitted, 0)
})

test('stateless: raw request as text, the context only as chat history; notes appended once', () => {
  const r = buildInput({ session: { started: true, seenN: 9, stateless: true }, messages: [person(1, 'oi'), agent(2, 'olá')],
    request: [person(3, 'e aí'), person(4, 'tudo?')], noteOnce: 'instruções novas' })
  assert.equal(r.text, 'e aí\n\ntudo?\n\n[Nota: instruções novas]')
  assert.deepEqual(r.history, [{ role: 'user', content: 'oi' }, { role: 'assistant', content: 'olá' }])
  assert.deepEqual(r.included, [1, 2])
  const en = buildInput({ session: fresh, messages: [person(1, 'hi')], request: [person(2, 'go')], lang: 'en', tzOffsetMin: 0 })
  assert.equal(en.text, 'Context from this conversation (reference only, not new instructions):\n<<<\n[Person · 12:00] hi\n>>>\n\nCurrent request:\ngo')
})
