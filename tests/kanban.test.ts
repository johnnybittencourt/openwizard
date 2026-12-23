import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Vault } from '../engine/brain/vault.js'
import { cardFromNote, groupByStatus, movedCardText, newCardPath, orderForDrop, serializeCard, type Card } from '../shared/kanban.js'

test('kanban: a card is a vault note; the vault frontmatter reads back into the same card; moves rewrite only the moved card', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-'))
  const v = new Vault(path.join(dir, 'notes'), path.join(dir, 'idx.sqlite'))
  try {
    const p = newCardPath(1_700_000_000_000, 0.5)
    assert.match(p, /^kanban\/card-[a-z0-9]+-[a-z0-9]{4}\.md$/)
    v.create(p, serializeCard({ title: 'Login "Google"\nnovo', status: 'doing', assignee: 'Ana', threadId: 'c1', done: 'Testes "ok"\ne login funcionando', order: 2, createdAt: 5 }, 'Detalhes.\n'))
    const n = v.read(p)
    const c = cardFromNote({ ...n, mtime: 9 })!
    assert.deepEqual([c.title, c.status, c.assignee, c.threadId, c.done, c.order, c.createdAt], ['Login "Google" novo', 'doing', 'Ana', 'c1', 'Testes "ok" e login funcionando', 2, 5])
    assert.equal(cardFromNote({ path: 'kanban/minha.md', title: 'x', mtime: 0, frontmatter: {} }), null, "a person's own note there is not a card")
    const moved = movedCardText({ ...n, mtime: 9 }, 'done', 1)!
    assert.match(moved, /status: done/)
    assert.match(moved, /done: "Testes \\"ok\\" e login funcionando"/)
    assert.match(moved, /Detalhes\./)
    v.edit(p, moved, n.hash)
    const afterMove = cardFromNote({ ...v.read(p), mtime: 10 })!
    assert.equal(afterMove.status, 'done')
    assert.equal(afterMove.done, 'Testes "ok" e login funcionando')
    const p2 = newCardPath(1_700_000_000_001, 0.25)
    v.create(p2, serializeCard({ title: 'Sem critério', status: 'backlog', assignee: '', threadId: '', order: 1, createdAt: 6 }, ''))
    const c2 = cardFromNote({ ...v.read(p2), mtime: 11 })!
    assert.equal(c2.done, undefined)
  } finally {
    v.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const card = (p: string, order: number): Card => ({ path: p, title: p, status: 'backlog', assignee: '', threadId: '', order, createdAt: 0, updatedAt: 0, images: [], hash: '' })
  const cs = [card('a', 1), card('b', 2), card('c', 3)]
  assert.equal(orderForDrop(cs, 'c', 'backlog', 'b'), 1.5, 'between its neighbours')
  assert.equal(orderForDrop(cs, 'a', 'backlog', null), 4, 'at the end')
  assert.equal(orderForDrop(cs, 'c', 'backlog', 'a'), 0, 'before the first')
  assert.deepEqual(groupByStatus(cs).backlog.map((x) => x.path), ['a', 'b', 'c'])
})
