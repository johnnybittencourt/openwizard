import assert from 'node:assert/strict'
import test from 'node:test'
import { createActions } from './actions.js'
import type { RouteCtx } from './api.js'
import { cpHarness } from './gitkit.js'
import { cleanSuggestion, suggestionPrompt, suggestRoutes } from './suggest.js'

test('prompt suggestions: the answer is a short single-line message or nothing; the route needs the setting, a writer and an agent reply last', async () => {
  assert.equal(cleanSuggestion('"Run the tests"'), 'Run the tests')
  assert.deepEqual(['NONE', 'none.', '', null, 'two\nlines', 'x'.repeat(301)].map(cleanSuggestion), [null, null, null, null, null, null])
  assert.match(suggestionPrompt([{ author: 'agent', text: 'Done.' }]), /<agent>\nDone\.\n<\/agent>/)
  const h = await cpHarness()
  try {
    const conv = h.conv(h.dirs.data)
    const asked: string[] = []
    const ctx = { db: h.db, engine: null as never, now: () => Date.now(), git: h.git, cp: h.cp, rewinder: h.rewinder, actions: createActions({ db: h.db, facts: { action: () => {} } }),
      bins: { gh: null }, dirs: { data: h.dirs.data, chats: h.dirs.chats, worktrees: h.dirs.worktrees }, write: async (p: string) => (asked.push(p), 'Now add a test') } satisfies RouteCtx
    const call = async () => (await suggestRoutes[0]!.run(ctx, null as never, new URL('http://x'), suggestRoutes[0]!.path.exec(`/api/conversations/${conv}/suggest`)!)) as { status: number; body: unknown }
    assert.deepEqual((await call()).body, { error: 'off' })
    h.db.prepare(`INSERT INTO kv (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({ prefs: { promptSuggestionsEnabled: true } }))
    assert.deepEqual((await call()).body, { error: 'no_suggestion' }, 'nothing said yet')
    h.db.exec('PRAGMA foreign_keys = OFF') // an agent message belongs to a turn; this test is about the route, not the turns
    const add = (n: number, author: string) => h.db.prepare(`INSERT INTO messages (id, conversation_id, n, author, agent_id, turn_id, kind, text, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'text', ?, 'done', 0)`)
      .run(`m${n}`, conv, n, author, author === 'agent' ? 'a' : null, author === 'agent' ? 't' : null, `text ${n}`)
    add(1, 'person')
    assert.deepEqual((await call()).body, { error: 'no_suggestion' }, 'the person spoke last')
    add(2, 'agent')
    assert.deepEqual((await call()).body, { text: 'Now add a test' })
    assert.match(asked[0]!, /text 1/)
    delete (ctx as { write?: unknown }).write
    assert.deepEqual((await call()).body, { error: 'no_writer' })
  } finally {
    await h.close()
  }
})
