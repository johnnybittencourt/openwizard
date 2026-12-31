import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Vault } from '../engine/brain/vault.js'
import { cardFromNote, chatLives, columnView, dropBefore, groupByStatus, movedCardText, newCardPath, orderForDrop, serializeCard, shownLive, type Card, type CardStatus } from '../shared/kanban.js'
import type { ConversationEntry, StateView } from '../shared/views.js'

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

test('kanban: a card shows how its chat is, the tasks it handed out included', () => {
  const T = { id: 't', state: 'running', provider: 'claude', model: null, kind: 'normal', level: 'edits', slow: false } as const
  const chat = (id: string, o: Partial<ConversationEntry> = {}): ConversationEntry => ({ id, agentId: 'a', title: id, cwd: '/x', archived: false, projectId: null, readN: 0,
    lastMessageAt: 1, queued: 0, unread: 0, preview: 'x', previewAuthor: 'agent', pendingAttention: 0, lastTurn: null, prs: [], ...o })
  const task = (id: string, of: string, o: Partial<ConversationEntry> = {}) => chat(id, { channel: JSON.stringify({ worker_of: of }), ...o })
  const rest = (until: number, o: object = {}) => ({ provider: 'claude', accountId: null, model: '', reason: 'limit', until, ...o })
  const live = (chats: ConversationEntry[], rests: object[] = [], id = 'c') =>
    chatLives([id], { conversations: chats, agents: [{ id: 'a', provider: 'claude', accountId: null }], providers: [{ id: 'claude', rests }] } as unknown as StateView, 100)[id]
  const busy = { activeTurn: T, turnStartedAt: 40 }
  assert.deepEqual(live([chat('c')]), { state: 'ready' })
  assert.deepEqual(live([chat('c', { previewAuthor: 'person' })]), {}, 'nothing was delivered')
  assert.deepEqual(live([chat('c', { archived: true, ...busy })]), {})
  assert.equal(live([chat('other')]), undefined)
  assert.deepEqual(live([chat('c', busy)]), { state: 'working', at: 40 })
  assert.deepEqual(live([chat('c', { ...busy, pendingAttention: 1 })]), { state: 'waiting' })
  assert.deepEqual(live([chat('c', { ...busy, activeTurn: { ...T, quietSince: 60 } })]), { state: 'stuck', at: 60 })
  assert.deepEqual(live([chat('c', { lastTurn: 'failed' })]), { state: 'failed' })
  assert.deepEqual(live([chat('c', { lastTurn: 'stopped' })]), { state: 'stopped' }, 'half done is not ready to review')
  assert.deepEqual(live([chat('c', { queued: 1 })]), { state: 'queued' })
  // A limit counts for a chat it stopped, on its own login, while it lasts.
  assert.deepEqual(live([chat('c', { lastTurn: 'failed' })], [rest(900)]), { state: 'resting', at: 900 })
  assert.deepEqual(live([chat('c', { queued: 1 })], [rest(900)]), { state: 'resting', at: 900 })
  assert.deepEqual(live([chat('c')], [rest(900)]), { state: 'ready' })
  assert.deepEqual(live([chat('c', { lastTurn: 'failed' })], [rest(90), rest(900, { accountId: 'b' }), rest(900, { reason: 'network' })]), { state: 'failed' })
  // What it handed out: a task's question is the person's to answer, a task at work means there is nothing to review yet.
  assert.deepEqual(live([chat('c'), task('w', 'c'), task('w2', 'w', { pendingAttention: 1 })]), { state: 'waiting' })
  assert.deepEqual(live([chat('c'), task('w', 'c', busy)]), { state: 'working', at: 40 })
  assert.deepEqual(live([chat('c', busy), task('w', 'c', { ...busy, activeTurn: { ...T, quietSince: 60 } })]), { state: 'working', at: 40 }, 'one of them still answers')
  assert.deepEqual(live([chat('c'), task('w', 'c', { lastTurn: 'failed' })]), { state: 'ready' }, 'the chat already read that')
  assert.deepEqual(live([chat('c', { sameFile: { file: 'a.ts', name: 'Bia', chat: 'Topo' } })]), { state: 'ready', sameFile: { file: 'a.ts', name: 'Bia', chat: 'Topo' } })
})

test('kanban: the column shows who needs the person first, finished ones newest first, and a drop lands where it was let go', () => {
  const card = (p: string, status: CardStatus, order: number): Card => ({ path: p, title: p, status, assignee: '', threadId: p, order, createdAt: 0, updatedAt: 0, images: [], hash: '' })
  const doing = [card('a', 'doing', 1), card('b', 'doing', 2), card('c', 'doing', 3)]
  const view = (cards: Card[], status: CardStatus, lives = {}) => columnView(groupByStatus(cards)[status], status, lives).map((c) => c.path)
  assert.deepEqual(view(doing, 'doing', { b: { state: 'working' }, c: { state: 'waiting' } }), ['c', 'a', 'b'])
  assert.deepEqual(view(doing, 'doing', { b: { state: 'working', sameFile: { file: 'a.ts', name: 'Bia', chat: 'Topo' } }, c: { state: 'stuck' } }), ['c', 'b', 'a'])
  assert.deepEqual(view(doing, 'doing', { b: { state: 'failed' }, c: { state: 'stuck' } }), ['b', 'c', 'a'])
  assert.deepEqual(view(doing, 'doing', { b: { state: 'working' }, c: { state: 'stopped' } }), ['c', 'a', 'b'])
  const done = ['a', 'b', 'c', 'd'].map((p, i) => card(p, 'done', i))
  assert.deepEqual(view(done, 'done', { a: { state: 'failed' } }), ['d', 'c', 'b', 'a'])
  // Dropping before a finished card: above it on screen.
  const drop = (moving: string, before: string | null) => {
    const order = orderForDrop(done, moving, 'done', dropBefore(columnView(done, 'done', {}), 'done', moving, before))
    return view(done.map((c) => (c.path === moving ? { ...c, order } : c)), 'done').join('')
  }
  assert.deepEqual([drop('a', 'c'), drop('a', 'd'), drop('c', 'b'), drop('d', 'a'), drop('a', null)], ['dacb', 'adcb', 'dcba', 'cbda', 'adcb'])
  assert.equal(dropBefore(doing, 'doing', 'c', 'a'), 'a')
  // Only what still says something about finished or not started work.
  assert.deepEqual([shownLive('done', { state: 'ready', sameFile: { file: 'a', name: 'b', chat: 'c' } }), shownLive('done', { state: 'waiting' }), shownLive('backlog', { state: 'ready' }), shownLive('review', { state: 'ready' })],
    [{}, { state: 'waiting' }, {}, { state: 'ready' }])
})
