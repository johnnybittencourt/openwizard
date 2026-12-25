import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withComments } from '../shared/chat/diff.js'
import { addComment, createDrafts, createPendingStore, fromSent, lastTyped, newDraftKey, pasteAsFile, PENDING_TTL, refill, splitBig, type Draft, type DraftComment, type KV } from '../shared/chat/drafts.js'
import { guestMessageText } from '../shared/guestMessage.js'
import { MAX, type AttachmentView, type MessageView } from '../shared/views.js'

function fakeKV(): KV & { m: Map<string, string> } {
  const m = new Map<string, string>()
  return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) }
}
function fakeTimers() {
  let now = 0
  let id = 0
  const due = new Map<number, { at: number; fn: () => void }>()
  return {
    setTimeout: (fn: () => void, ms: number) => (due.set(++id, { at: now + ms, fn }), id),
    clearTimeout: (i: unknown) => void due.delete(i as number),
    tick(ms: number) {
      now += ms
      for (const [i, t] of [...due]) if (t.at <= now) due.delete(i), t.fn()
    },
  }
}
const att: AttachmentView = { id: 'a1', name: 'r.csv', size: 12, mime: 'text/csv', messageId: null, createdAt: 1 }

test('per-key drafts are written 300 ms after the last change', () => {
  const kv = fakeKV()
  const tm = fakeTimers()
  const d = createDrafts(() => kv, tm)
  let calls = 0
  d.subscribe(() => calls++)
  d.set('c1', { text: 'o', attachments: [] })
  d.set('c1', { text: 'oi', attachments: [] })
  d.set(newDraftKey(null), { text: 'novo', attachments: [] })
  assert.equal(calls, 3)
  assert.equal(d.get('c1')?.text, 'oi')
  tm.tick(299)
  assert.equal(kv.m.size, 0)
  tm.tick(1)
  assert.equal(JSON.parse(kv.m.get('openwizard.draft.c1')!).text, 'oi')
  assert.equal(JSON.parse(kv.m.get('openwizard.draft.new:none')!).text, 'novo')
})

test('flush writes at once; an empty draft leaves storage', () => {
  const kv = fakeKV()
  const d = createDrafts(() => kv, fakeTimers())
  d.set('c1', { text: 'oi', attachments: [] })
  d.flush()
  assert.ok(kv.m.has('openwizard.draft.c1'))
  d.set('c1', { text: '  ', attachments: [] })
  d.flush()
  assert.equal(kv.m.has('openwizard.draft.c1'), false)
  assert.equal(d.has('c1'), false)
})

test('storage that throws falls back to memory', () => {
  const bad: KV = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('full') }, removeItem: () => {} }
  const d = createDrafts(() => bad, fakeTimers())
  d.set('c1', { text: 'oi', attachments: [] })
  d.flush()
  assert.equal(d.get('c1')?.text, 'oi')
  assert.equal(createDrafts(() => { throw new Error('no storage') }, fakeTimers()).get('x'), null)
})

test('a send in flight keeps the stored draft until the receipt is accepted', () => {
  const kv = fakeKV()
  const tm = fakeTimers()
  const d = createDrafts(() => kv, tm)
  d.set('c1', { text: 'oi', attachments: [] })
  d.flush()
  d.set('c1', { text: '', attachments: [] }, false) // the field clears, storage keeps "oi"
  tm.tick(1000)
  d.flush()
  assert.equal(JSON.parse(kv.m.get('openwizard.draft.c1')!).text, 'oi')
  d.remove('c1') // accepted
  assert.equal(kv.m.has('openwizard.draft.c1'), false)
})

test('attachments and the client conversation id come back after a reload', () => {
  const kv = fakeKV()
  const d1 = createDrafts(() => kv, fakeTimers())
  d1.set('new:p1', { text: 'veja', attachments: [att], convId: 'conv-x' })
  d1.flush()
  const d2 = createDrafts(() => kv, fakeTimers())
  assert.deepEqual(d2.get('new:p1'), { text: 'veja', attachments: [att], convId: 'conv-x' })
  assert.equal(d2.get('new:p1'), d2.get('new:p1'), 'same object while unchanged (useSyncExternalStore)')
  assert.equal(d2.has('new:p1'), true)
})

test('pending sends: save, load, 12 h expiry flag, empty list removes', () => {
  const kv = fakeKV()
  let now = 1_000
  const ps = createPendingStore(() => kv, () => now)
  ps.save('c1', [{ at: 1_000, messageId: 'm1' } as { at: number }, { at: 1_000 - PENDING_TTL - 1, messageId: 'm0' } as { at: number }])
  const list = ps.load<{ at: number; messageId: string }>('c1')
  assert.deepEqual(list.map((p) => [p.messageId, p.expired]), [['m1', false], ['m0', true]])
  now += PENDING_TTL + 1
  assert.equal(ps.load('c1')[0]?.expired, true)
  ps.save('c1', [])
  assert.equal(kv.m.has('openwizard.pending.c1'), false)
  assert.deepEqual(ps.load('nada'), [])
})

const cmt = (from: number, to = from, path = 'src/app.ts'): DraftComment => ({ id: `${path}:${from}`, path, from, to, text: 'troque', snippet: ['x'] })

test('comments, plan and "onde roda" survive a chat switch and a reload; the sidebar mark counts comments only', () => {
  const kv = fakeKV()
  const d1 = createDrafts(() => kv, fakeTimers())
  d1.set('c1', { text: '', attachments: [], comments: [cmt(12, 20)], plan: true })
  d1.set('new:p1', { text: '', attachments: [], where: 'worktree', convId: 'conv-w' })
  d1.set('c2', { text: '', attachments: [], plan: false }) // an explicit "off" is a choice too
  d1.flush() // the switch hook flushes
  const d2 = createDrafts(() => kv, fakeTimers())
  assert.deepEqual(d2.get('c1'), { text: '', attachments: [], comments: [cmt(12, 20)], plan: true })
  assert.equal(d2.get('new:p1')?.where, 'worktree')
  assert.equal(d2.get('c2')?.plan, false)
  assert.equal(d2.has('c1'), true, 'a comment alone is something to send')
  assert.equal(d2.has('new:p1'), false, 'a place choice alone is not a draft to send')
  d2.set('c2', { text: '', attachments: [] })
  d2.flush()
  assert.equal(kv.m.has('openwizard.draft.c2'), false)
})

test('an open queue edit is kept with the text it replaced', () => {
  const kv = fakeKV()
  const d1 = createDrafts(() => kv, fakeTimers())
  d1.set('c1', { text: 'fila', attachments: [], editing: { deliveryId: 'd1', before: 'meu rascunho' } })
  d1.flush()
  assert.deepEqual(createDrafts(() => kv, fakeTimers()).get('c1')?.editing, { deliveryId: 'd1', before: 'meu rascunho' })
})

test('addComment replaces the same lines, keeps others, stops at 20', () => {
  let d: Draft = { text: 'oi', attachments: [] }
  d = addComment(d, cmt(1))!
  d = addComment(d, { ...cmt(1), text: 'outra' })!
  assert.deepEqual(d.comments?.map((c) => c.text), ['outra'])
  for (let i = 2; i <= 20; i++) d = addComment(d, cmt(i))!
  assert.equal(d.comments?.length, 20)
  assert.equal(addComment(d, cmt(21)), null)
  assert.equal(addComment(d, { ...cmt(5), text: 'nova' })?.comments?.length, 20, 'replacing still fits')
  assert.equal(d.text, 'oi')
})

test('refill: a sent message with a line comment comes back as text plus the chip, not as nested context', () => {
  const sent = 'Comentário em `notas.txt` L2:\n> + linha 2\nuse algarismo romano aqui\n\nAplique o comentário. Responda só: ok.'
  const d = refill({ text: '', attachments: [] }, sent)
  assert.equal(d.text, 'Aplique o comentário. Responda só: ok.')
  assert.equal(d.comments?.length, 1)
  const [c] = d.comments!
  assert.deepEqual({ ...c, id: '' }, { id: '', path: 'notas.txt', from: 2, to: 2, text: 'use algarismo romano aqui', snippet: ['+ linha 2'] })
  assert.equal(withComments(d.text, d.comments!, 'pt-BR'), sent, 'sending again gives the same message')
})

test('fromSent: English, ranges, several comments, no text, cut snippets; plain or odd text stays text', () => {
  const cs: DraftComment[] = [
    { id: 'a', path: 'src/a b.ts', from: 3, to: 9, text: 'two\nlines', snippet: Array.from({ length: 25 }, (_, i) => `+ l${i}`) },
    { id: 'b', path: 'x.md', from: 1, to: 1, text: 'no snippet' },
  ]
  for (const lang of ['pt-BR', 'en'] as const) {
    for (const text of ['Fix it.\n\nThanks', '']) {
      const sent = withComments(text, cs, lang)
      const r = fromSent(sent)
      assert.equal(r.text, text)
      assert.deepEqual(r.comments.map((c) => [c.path, c.from, c.to, c.text, !!c.snippet]), [['src/a b.ts', 3, 9, 'two\nlines', true], ['x.md', 1, 1, 'no snippet', false]])
      assert.equal(withComments(r.text, r.comments, lang), sent)
    }
  }
  assert.deepEqual(fromSent('só texto'), { text: 'só texto', comments: [] })
  const quoted = 'Olha:\nComentário em `a.ts` L1:\nx'
  assert.deepEqual(fromSent(quoted), { text: quoted, comments: [] }, 'a header later in the text is the person\'s text')
})

test('refill: goes before the draft text and keeps its chips; a clash on the same lines keeps the message as text', () => {
  const sent = 'Comentário em `a.ts` L1:\nnota\n\nfaça'
  const mine: DraftComment = { id: 'm', path: 'b.ts', from: 4, to: 4, text: 'outra' }
  const d = refill({ text: 'depois', attachments: [att], comments: [mine], plan: true }, sent)
  assert.equal(d.text, 'faça\n\ndepois')
  assert.deepEqual(d.comments!.map((c) => c.path), ['a.ts', 'b.ts'])
  assert.deepEqual(d.attachments, [att])
  assert.equal(d.plan, true)
  const clash = refill({ text: '', attachments: [], comments: [{ ...mine, path: 'a.ts', from: 1, to: 1 }] }, sent)
  assert.equal(clash.text, sent)
  assert.equal(clash.comments!.length, 1)
})

test('splitBig: no count limit; a file over 500 MB or an image over 30 MB is left out and never blocks the others', () => {
  const img = (n: number, size = 1) => ({ name: `i${n}.png`, size })
  const many = Array.from({ length: 30 }, (_, i) => img(i))
  assert.deepEqual(splitBig(many), { take: many, big: [] })
  const five = [img(1), img(2, MAX.attachImageBytes + 1), img(3), img(4, MAX.attachImageBytes), { name: 'v.mp4', size: MAX.attachBytes + 1 }, { name: 'z.zip', size: MAX.attachBytes }]
  assert.deepEqual(splitBig(five), { take: [five[0], five[2], five[3], five[5]], big: [five[1], five[4]] })
})

test('pasteAsFile: a big paste becomes a file, unless it is pasted as plain text and still fits', () => {
  const kb = (n: number) => 'x'.repeat(n * 1024)
  assert.deepEqual([pasteAsFile(kb(31), '', false), pasteAsFile(kb(32), '', false), pasteAsFile(kb(32), '', true), pasteAsFile(kb(300), '', true)], [false, true, false, true])
  assert.equal(pasteAsFile(kb(10), kb(250), true), true, 'together they pass the message limit')
  assert.equal(pasteAsFile('é'.repeat(17 * 1024), '', false), true, 'measured in bytes')
})

test('move: a new draft follows the person to another project and never overwrites what waits there', () => {
  const d = createDrafts(() => null)
  d.set('new:none', { text: 'oi', attachments: [att], convId: 'c1', mentions: ['b1'], where: 'worktree', base: 'main' })
  d.move('new:none', 'new:none')
  assert.equal(d.get('new:none')!.text, 'oi')
  d.move('new:none', 'new:p1')
  assert.equal(d.has('new:none'), false)
  const p1 = d.get('new:p1')!
  assert.deepEqual([p1.text, p1.attachments, p1.convId, p1.mentions, p1.where, p1.base], ['oi', [att], 'c1', ['b1'], undefined, undefined])

  d.move('new:none', 'new:p1')
  assert.equal(d.get('new:p1')!.text, 'oi', 'nothing typed: nothing changes')
  d.set('new:none', { text: 'mais', attachments: [{ ...att, id: 'other' }], convId: 'c2' })
  d.move('new:none', 'new:p1')
  assert.deepEqual([d.get('new:p1')!.text, d.get('new:p1')!.convId], ['oi\n\nmais', 'c1'])
  assert.deepEqual([d.get('new:none')!.text, d.get('new:none')!.attachments.length], ['', 1], 'its files belong to the other draft and stay there')
})

test('a file that finishes uploading joins its draft where the draft is now', () => {
  const d = createDrafts(() => null)
  d.set('new:none', { text: '', attachments: [], convId: 'c1' }) // only a file on its way
  d.move('new:none', 'new:p1')
  assert.equal(d.get('new:p1')?.convId, 'c1')
  d.attach('c1', att, true)
  assert.deepEqual([d.get('new:p1')!.attachments, d.has('new:none')], [[att], false])
  d.attach('gone', att, true)
  assert.equal(d.has('gone'), false, 'a draft that no longer exists takes no file')
  d.attach('c9', att, false)
  assert.deepEqual(d.get('c9')!.attachments, [att], 'a chat is its own draft')
})

test('lastTyped: only what this person wrote, never a task result, a summary request or somebody else\'s message', () => {
  const m = (text: string, o: Partial<MessageView> = {}) => ({ author: 'person', kind: 'text', text, meta: {}, ...o }) as MessageView
  const list = [m(guestMessageText('pt-BR', 'Bia (SP)', 'antes', false)), m('minha'), m('[Do chat "Tarefa"]\nPronto: feito.'), m(guestMessageText('en', 'Leo', 'oi', false)),
    m('Resuma a conversa.', { meta: { memo: 's1' } }), m('resposta', { author: 'agent' })]
  assert.equal(lastTyped(list, null), 'minha')
  assert.equal(lastTyped(list, 'Leo'), 'oi')
  assert.equal(lastTyped(list, 'Bia (SP)'), 'antes', 'the name as the header writes it')
  assert.equal(lastTyped(list, 'Ana'), undefined)
  assert.equal(lastTyped([list[2]!], null), undefined)
})
