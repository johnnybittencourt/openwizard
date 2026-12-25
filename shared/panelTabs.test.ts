import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as P from './panelTabs.js'

const ids = (s: P.PanelState) => s.tabs.map((x) => x.id)

test('initial starts empty with chooser active', () => {
  const s = P.initial()
  assert.deepEqual(ids(s), [])
  assert.equal(s.active, null)
})

test('open shows the open tab; fresh makes another browser, never another singleton', () => {
  let s = P.open(P.initial(), 'files')
  assert.equal(s.active, 'files')
  s = P.open(s, 'files', { fresh: true })
  assert.equal(ids(s).filter((x) => x === 'files').length, 1)
  s = P.open(P.open(s, 'browser', { fresh: true }), 'browser', { fresh: true })
  assert.equal(s.tabs.filter((x) => x.kind === 'browser').length, 2)
  assert.equal(new Set(ids(s)).size, ids(s).length)
})

test('a pull request gets a tab per link, shown again when open, and comes back when closed', () => {
  let s = P.openPull(P.initial(), 'https://github.com/a/b/pull/1')
  s = P.openPull(P.openPull(s, 'https://github.com/a/b/pull/2'), 'https://github.com/a/b/pull/1')
  assert.deepEqual(s.tabs.filter((x) => x.kind === 'pr').map((x) => x.url), ['https://github.com/a/b/pull/1', 'https://github.com/a/b/pull/2'])
  assert.equal(s.tabs.find((x) => x.id === s.active)?.url, 'https://github.com/a/b/pull/1')
  assert.equal(P.open(s, 'files').tabs.filter((x) => x.kind === 'pr').length, 2)
  const closed = P.close(s, s.active!)
  assert.equal(closed.tabs.filter((x) => x.kind === 'pr').length, 1)
  assert.equal(P.reopen(closed).tabs.filter((x) => x.kind === 'pr').length, 2)
})

test('a file from the chat gets a tab per path beside the Arquivos tree; agents cannot open one without a path', () => {
  let s = P.openFile(P.open(P.initial(), 'files'), 'docs/a.md')
  s = P.openFile(P.openFile(s, 'src/b.ts'), 'docs/a.md')
  assert.deepEqual(s.tabs.map((x) => [x.kind, x.url]), [['files', undefined], ['file', 'docs/a.md'], ['file', 'src/b.ts']])
  assert.equal(s.tabs.find((x) => x.id === s.active)?.url, 'docs/a.md')
  assert.equal(P.sanitize(JSON.parse(JSON.stringify(s))).tabs.find((x) => x.kind === 'file')?.url, 'docs/a.md', 'kept across a restart')
  const closed = P.close(s, s.active!)
  assert.deepEqual(P.reopen(closed).tabs.filter((x) => x.kind === 'file').map((x) => x.url), ['src/b.ts', 'docs/a.md'])
  assert.equal(P.agentOpen(s, 'file', s.rev).applied, false)
})

test('a file named from the repository root has its own tab, kept across a restart; a path without that mark stays as it was', () => {
  const s = P.openFile(P.openFile(P.openFile(P.initial(), 'a.md'), 'a.md', { root: true }), 'a.md', { root: true })
  assert.deepEqual(s.tabs.map((x) => [x.url, x.root]), [['a.md', undefined], ['a.md', true]])
  assert.deepEqual(P.sanitize(JSON.parse(JSON.stringify(s))).tabs.map((x) => x.root), [undefined, true])
})

test('projectPath: what the agent wrote, as a path inside the conversation folder', () => {
  assert.equal(P.projectPath('docs/a.md', 'C:\\proj'), 'docs/a.md')
  assert.equal(P.projectPath('./docs\\a.md', 'C:\\proj'), 'docs/a.md')
  assert.equal(P.projectPath('C:\\Proj\\docs\\a.md', 'c:\\proj\\'), 'docs/a.md', 'a Windows drive path, any case')
  assert.equal(P.projectPath('c:/proj/a.md', 'C:\\proj'), 'a.md')
  assert.equal(P.projectPath('/home/u/app/src/x.ts', '/home/u/app'), 'src/x.ts')
  assert.equal(P.projectPath('/home/u/App/x.ts', '/home/u/app'), null, 'case counts outside Windows')
  for (const out of ['C:\\outro\\a.md', 'C:\\project\\a.md', '/etc/passwd', '../a.md', 'docs/../../a.md', 'D:a.md', '', 'C:\\proj'])
    assert.equal(P.projectPath(out, 'C:\\proj'), null, out)
})

test('close moves to the next neighbour; closed tabs come back newest first, terminals never', () => {
  let s = P.open(P.open(P.open(P.open(P.initial(), 'task'), 'files'), 'notes'), 'terminal')
  const termId = s.active!
  s = P.close(P.close(P.activate(s, 'files'), 'files'), termId)
  assert.equal(s.active, 'notes')
  assert.deepEqual(s.closed.map((x) => x.id), ['files'])
  s = P.reopen(s)
  assert.equal(s.active, 'files')
  assert.equal(ids(s).at(-1), 'files')
  assert.equal(P.reopen(s), s)
})

test('reopen keeps a browser tab with its page', () => {
  let s = P.open(P.initial(), 'browser', { fresh: true, url: 'http://localhost:1' })
  const id = s.active!
  s = P.reopen(P.close(s, id))
  assert.equal(s.tabs.find((x) => x.id === id)?.url, 'http://localhost:1')
})

test('closeOthers, closeRight, closeAll', () => {
  let s = P.initial()
  for (const k of ['task', 'files', 'notes', 'changes', 'browser'] as const) s = P.open(s, k)
  s = P.deselect(s)
  assert.deepEqual(ids(P.closeOthers(s, 'notes')), ['notes'])
  assert.equal(P.closeOthers(s, 'notes').active, null)
  assert.deepEqual(ids(P.closeRight(s, 'files')), ['task', 'files'])
  const all = P.closeAll(P.activate(s, 'task'))
  assert.deepEqual([ids(all), all.active, all.closed.length], [[], null, 5])
  assert.equal(P.closeOthers(P.activate(s, 'task'), 'notes').active, 'notes')
})

test('move reorders', () => {
  let s = P.initial()
  for (const k of ['task', 'files', 'browser'] as const) s = P.open(s, k)
  const bId = s.tabs.find((x) => x.kind === 'browser')!.id
  assert.deepEqual(ids(P.move(s, bId, 'task')).slice(0, 2), [bId, 'task'])
  assert.deepEqual(ids(P.move(s, 'task', bId)).slice(-2), [bId, 'task'])
})

test('proactive Mudanças: once per turn, refused after the person acted, not over itself', () => {
  const s0 = P.initial()
  const a = P.openProactive(s0, 'changes', 0, { turn: 't1' })
  assert.equal(a.opened, true)
  assert.equal(a.state.active, 'changes')
  assert.equal(a.state.rev, 0)
  assert.equal(P.openProactive(a.state, 'changes', 0, { turn: 't1' }).opened, false)
  assert.equal(P.openProactive(a.state, 'changes', 0, { turn: 't2' }).opened, false) // already showing
  const b = P.openProactive(P.open(s0, 'notes'), 'changes', 0, { turn: 't3' })
  assert.equal(b.opened, false)
  assert.equal(b.state.active, 'notes')
  assert.deepEqual(b.state.offered, ['t3'])
  const none = P.closeAll(a.state)
  const c = P.openProactive(none, 'changes', none.rev, { turn: 't4' })
  assert.deepEqual([c.opened, ids(c.state)], [true, ['changes']])
})

test('proactive browser fills an empty one, leaves a used one, honours the person', () => {
  const s0 = P.initial()
  const a = P.openProactive(s0, 'browser', 0, { url: 'http://localhost:3000' })
  assert.deepEqual([a.opened, a.state.active, a.state.tabs.find((x) => x.kind === 'browser')?.url], [true, 'browser:1', 'http://localhost:3000'])
  assert.equal(P.openProactive(a.state, 'browser', 0, { url: 'http://localhost:4000' }).opened, false)
  assert.equal(P.openProactive(P.open(s0, 'task'), 'browser', 0, { url: 'http://x.test' }).opened, false)
  const withEmpty = P.open(s0, 'browser')
  const filled = P.openProactive(withEmpty, 'browser', withEmpty.rev, { url: 'http://x.test' })
  assert.deepEqual([filled.opened, filled.state.tabs.length, filled.state.tabs[0]?.url], [true, 1, 'http://x.test'])
})

test('sanitize drops untouched legacy 5-tab default while keeping active/used tabs and new user state', () => {
  const untouched = P.sanitize({
    tabs: [
      { id: 'task', kind: 'task' },
      { id: 'files', kind: 'files' },
      { id: 'notes', kind: 'notes' },
      { id: 'changes', kind: 'changes' },
      { id: 'browser', kind: 'browser' },
    ],
    active: null,
    closed: [],
    rev: 0,
    offered: [],
    n: 0,
  })
  assert.deepEqual(ids(untouched), [])
  assert.equal(untouched.active, null)

  const legacyWithUsed = P.sanitize({
    tabs: [
      { id: 'task', kind: 'task' },
      { id: 'files', kind: 'files' },
      { id: 'notes', kind: 'notes' },
      { id: 'changes', kind: 'changes' },
      { id: 'browser', kind: 'browser', url: 'http://localhost:3000' },
    ],
    active: 'files',
    closed: [],
    rev: 2,
    offered: [],
    n: 0,
  })
  assert.deepEqual(ids(legacyWithUsed), ['files', 'browser'])
  assert.equal(legacyWithUsed.active, 'files')

  const userOpened = P.sanitize({
    tabs: [
      { id: 'task', kind: 'task' },
      { id: 'files', kind: 'files' },
      { id: 'browser:1', kind: 'browser' },
    ],
    active: 'task',
    closed: [],
    rev: 3,
    offered: [],
    n: 1,
  })
  assert.deepEqual(ids(userOpened), ['task', 'files', 'browser:1'])
})

test('sanitize drops removed kinds like about quietly and falls back to first remaining tab or chooser', () => {
  const s = P.sanitize({
    tabs: [{ id: 'about', kind: 'about' }, { id: 'files', kind: 'files' }, { id: 'browser:1', kind: 'browser', url: 'http://localhost:3000' }],
    active: 'about',
    closed: [{ id: 'about', kind: 'about' }, { id: 'notes', kind: 'notes' }],
    rev: 3,
    offered: ['t1'],
    n: 1,
  })
  assert.deepEqual(ids(s), ['files', 'browser:1'])
  assert.equal(s.active, 'files')
  assert.deepEqual(s.closed.map((x) => x.id), ['notes'])
  const onlyAbout = P.sanitize({ tabs: [{ id: 'about', kind: 'about' }], active: 'about', closed: [], rev: 1, offered: [], n: 0 })
  assert.deepEqual(ids(onlyAbout), [])
  assert.equal(onlyAbout.active, null)
  assert.deepEqual(ids(P.sanitize(null)), ids(P.initial()))
})

test('live browser LRU cap keeps at most 4 and evicts least recently used', () => {
  let live: string[] = []
  for (const k of ['b1', 'b2', 'b3', 'b4']) live = P.touchLiveBrowser(live, k)
  assert.deepEqual(live, ['b1', 'b2', 'b3', 'b4'])
  // Touching b1 makes it newest; adding b5 evicts b2.
  live = P.touchLiveBrowser(live, 'b1')
  assert.deepEqual(live, ['b2', 'b3', 'b4', 'b1'])
  live = P.touchLiveBrowser(live, 'b5')
  assert.deepEqual(live, ['b3', 'b4', 'b1', 'b5'])
  // Touching newest again is a no-op returning the same array reference.
  assert.equal(P.touchLiveBrowser(live, 'b5'), live)
  // Pruning closed tabs removes them.
  assert.deepEqual(P.pruneLiveBrowsers(live, new Set(['b3', 'b1'])), ['b3', 'b1'])
})

test('newPorts ignores ports in initial or retry baseline, returns truly new ports, and handles empty lists', () => {
  assert.deepEqual(P.newPorts([3000], [], [3000]), [])
  assert.deepEqual(P.newPorts([], [5173], [5173]), [])
  assert.deepEqual(P.newPorts([3000], [5173], [3000, 5173, 8080]), [8080])
  assert.deepEqual(P.newPorts([], [], []), [])
  assert.deepEqual(P.newPorts([], [], [3000, 5173]), [3000, 5173])
  assert.deepEqual(P.newPorts([3000], [5173], []), [])
})

test('agentOpen, agentFocus and agentClose honour rev so human choices always win', () => {
  const s0 = P.initial()
  const opened = P.agentOpen(s0, 'notes', 0)
  assert.equal(opened.applied, true)
  assert.equal(opened.state.active, 'notes')
  assert.equal(opened.state.rev, 0, 'agent action does not increment rev')

  const openedBrowser = P.agentOpen(opened.state, 'browser', 0, { url: 'http://localhost:5173' })
  assert.equal(openedBrowser.applied, true)
  assert.equal(openedBrowser.state.tabs.find((x) => x.id === openedBrowser.tabId)?.url, 'http://localhost:5173')
  assert.equal(openedBrowser.state.rev, 0)

  const focused = P.agentFocus(openedBrowser.state, { kind: 'notes' }, 0)
  assert.equal(focused.applied, true)
  assert.equal(focused.state.active, 'notes')

  // Person acts -> rev increments; stale agent action with rev 0 is refused.
  const human = P.open(focused.state, 'files')
  assert.equal(human.rev, 1)
  assert.equal(P.agentOpen(human, 'changes', 0).applied, false)
  assert.equal(P.agentFocus(human, { kind: 'notes' }, 0).applied, false)
  assert.equal(P.agentClose(human, { kind: 'files' }, 0).applied, false)

  // With updated rev 1, agentClose closes the targeted tab without bumping rev.
  const closed = P.agentClose(human, { kind: 'notes' }, 1)
  assert.equal(closed.applied, true)
  assert.equal(closed.state.rev, 1)
  assert.equal(closed.state.tabs.some((x) => x.kind === 'notes'), false)
})

test('openBrowserAfter puts the new browser tab right after its opener; background keeps the active tab', () => {
  let s = P.open(P.open(P.initial(), 'browser', { fresh: true, url: 'http://a.test' }), 'notes') // browser:1, notes (n = 2)
  s = P.openBrowserAfter(s, 'browser:1')
  assert.deepEqual(ids(s), ['browser:1', 'browser:3', 'notes'])
  assert.equal(s.active, 'browser:3')
  assert.equal(s.tabs[1]!.url, undefined, '"+" opens an empty tab')
  const rev = s.rev
  s = P.openBrowserAfter(s, 'browser:3', { url: 'http://b.test', background: true })
  assert.deepEqual(ids(s), ['browser:1', 'browser:3', 'browser:4', 'notes'])
  assert.equal(s.active, 'browser:3', 'a middle-clicked link opens behind')
  assert.equal(s.tabs[2]!.url, 'http://b.test')
  assert.equal(s.rev, rev + 1)
  // An opener that is gone: the new tab goes at the end.
  assert.equal(ids(P.openBrowserAfter(s, 'nope')).at(-1), 'browser:5')
})

test('closeBrowser closes a tab, and the last browser tab starts over empty instead of disappearing', () => {
  let s = P.openBrowserAfter(P.open(P.initial(), 'browser', { fresh: true, url: 'http://a.test' }), 'browser:1', { url: 'http://b.test' })
  s = P.closeBrowser(s, 'browser:2')
  assert.deepEqual(ids(s), ['browser:1'])
  assert.equal(s.active, 'browser:1')
  s = P.open(s, 'notes')
  s = P.activate(s, 'browser:1')
  s = P.closeBrowser(s, 'browser:1')
  assert.deepEqual(ids(s), ['browser:4', 'notes'], 'replaced in place by a fresh tab')
  assert.equal(s.active, 'browser:4')
  assert.equal(s.tabs[0]!.url, undefined)
  assert.equal(s.closed[0]!.id, 'browser:1', 'Ctrl+Shift+T can still bring the page back')
  assert.equal(P.closeBrowser(s, 'nope'), s)
})

test('a browser tab keeps the page title apart from the name the person gave it', () => {
  let s = P.open(P.initial(), 'browser', { fresh: true, url: 'http://a.test' })
  s = P.patch(s, 'browser:1', { page: 'Meu app', icon: 'data:image/png;base64,AA' })
  assert.equal(s.tabs[0]!.page, 'Meu app')
  assert.equal(s.tabs[0]!.title, undefined)
  assert.equal(P.patch(s, 'browser:1', { page: 'Meu app' }), s, 'same title: no new state')
  assert.equal(P.sanitize(JSON.parse(JSON.stringify(s))).tabs[0]!.page, 'Meu app')
})

test('legacy tree tab is dropped by sanitize', () => {
  const restored = P.sanitize({
    tabs: [{ id: 'tree', kind: 'tree' }, { id: 'notes', kind: 'notes' }],
    active: 'tree',
    closed: [],
    seq: 1,
  })
  assert.deepEqual(ids(restored), ['notes'])
  assert.equal(restored.active, 'notes')
})
