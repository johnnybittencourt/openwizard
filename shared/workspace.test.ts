import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildWorkspaceSnapshot,
  enqueuePanelAction,
  isSecretPath,
  toPanelKind,
  utf8Bytes,
  WORKSPACE_NOTES_MAX_CHARS,
  WORKSPACE_SNAPSHOT_MAX_BYTES,
  WORKSPACE_TERMINAL_MAX_LINES,
  type PanelAction,
} from './workspace.js'

test('toPanelKind maps pull_request and validates panel kinds', () => {
  assert.equal(toPanelKind('pull_request'), 'pr')
  assert.equal(toPanelKind('pr'), 'pr')
  assert.equal(toPanelKind('files'), 'files')
  assert.equal(toPanelKind('notes'), 'notes')
  assert.equal(toPanelKind('unknown'), null)
  assert.equal(toPanelKind(42), null)
})

test('secret paths are listed by path only, never their selection text', () => {
  assert.equal(isSecretPath('.env'), true)
  assert.equal(isSecretPath('config/.env.production'), true)
  assert.equal(isSecretPath('keys/id_ed25519'), true)
  assert.equal(isSecretPath('gcp/service-account.json'), true)
  assert.equal(isSecretPath('src/app.ts'), false)

  const snap = buildWorkspaceSnapshot({
    conversationId: 'c1',
    route: 'conversation:c1',
    panelOpen: true,
    rev: 1,
    draftLength: 12,
    tabs: [{ id: 'files', kind: 'files', title: 'Arquivos', active: true }],
    activeTab: {
      kind: 'files',
      path: '.env.local',
      visibleLines: [1, 20],
      selection: { startLine: 2, startCol: 1, endLine: 2, endCol: 30, text: 'API_KEY=super-secret' },
    },
  })
  assert.equal(snap.activeTab?.kind, 'files')
  assert.equal(snap.activeTab.path, '.env.local')
  assert.equal(snap.activeTab.secret, true)
  assert.deepEqual(snap.activeTab.visibleLines, [1, 20])
  assert.equal(snap.activeTab.selection?.text, undefined)
  assert.equal(JSON.stringify(snap).includes('super-secret'), false)
})

test('notes are capped at 2000 chars and terminal at last 40 lines', () => {
  const longNote = 'a'.repeat(WORKSPACE_NOTES_MAX_CHARS + 500)
  const noteSnap = buildWorkspaceSnapshot({
    conversationId: 'c1',
    panelOpen: true,
    activeTab: { kind: 'notes', text: longNote },
  })
  assert.equal(noteSnap.activeTab?.kind, 'notes')
  assert.equal(noteSnap.activeTab.text.length, WORKSPACE_NOTES_MAX_CHARS)
  assert.equal(noteSnap.activeTab.truncated, true)

  const manyLines = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`)
  const termSnap = buildWorkspaceSnapshot({
    conversationId: 'c1',
    panelOpen: true,
    activeTab: { kind: 'terminal', action: 'test', running: true, lines: manyLines },
  })
  assert.equal(termSnap.activeTab?.kind, 'terminal')
  assert.equal(termSnap.activeTab.running, true)
  assert.equal(termSnap.activeTab.lines.length, WORKSPACE_TERMINAL_MAX_LINES)
  assert.equal(termSnap.activeTab.lines[0], 'line 41')
  assert.equal(termSnap.activeTab.lines.at(-1), 'line 80')
})

test('browser snapshot keeps only id, url, title and active (no page text, cookies or form values)', () => {
  const snap = buildWorkspaceSnapshot({
    conversationId: 'c1',
    panelOpen: true,
    activeTab: {
      kind: 'browser',
      tabs: [
        { id: 'browser:1', url: 'http://localhost:5173', title: 'App', active: true, cookies: 'sid=123', text: 'secret page', formValues: { pw: 'x' } },
      ],
    },
  })
  assert.equal(snap.activeTab?.kind, 'browser')
  assert.deepEqual(snap.activeTab.tabs, [{ id: 'browser:1', url: 'http://localhost:5173', title: 'App', active: true }])
  assert.equal(JSON.stringify(snap).includes('sid=123'), false)
  assert.equal(JSON.stringify(snap).includes('secret page'), false)
})

test('whole snapshot is capped at 6 KB even with huge terminal output and many tabs', () => {
  const hugeLines = Array.from({ length: 40 }, (_, i) => `L${i}: ${'x'.repeat(300)}`)
  const manyTabs = Array.from({ length: 60 }, (_, i) => ({
    id: `browser:${i + 1}`,
    kind: 'browser',
    title: `Tab number ${i + 1} with a long title ${'t'.repeat(80)}`,
    active: i === 0,
  }))
  const snap = buildWorkspaceSnapshot({
    conversationId: 'c1',
    route: 'conversation:c1',
    panelOpen: true,
    rev: 4,
    draftLength: 88,
    tabs: manyTabs,
    activeTab: { kind: 'terminal', action: 'build', running: true, lines: hugeLines },
  })
  assert.ok(utf8Bytes(JSON.stringify(snap)) <= WORKSPACE_SNAPSHOT_MAX_BYTES)
  assert.equal(snap.conversationId, 'c1')
  assert.equal(snap.draftLength, 88)
})

test('enqueuePanelAction keeps at most the last 5 actions for unfocused conversations', () => {
  let q: PanelAction[] = []
  for (let i = 1; i <= 8; i++) {
    q = enqueuePanelAction(q, { id: `a${i}`, conversationId: 'c2', op: 'open', kind: 'notes', baseRev: 0, at: i })
  }
  assert.deepEqual(q.map((x) => x.id), ['a4', 'a5', 'a6', 'a7', 'a8'])
})
