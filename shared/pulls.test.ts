// The rules the pull request list, detail and tab share: roll-ups, merge readiness, grouping and sorting, file order, patches, sync cadence.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as P from './pulls.js'

const e = (o: Partial<P.PullEntry> & { number: number }): P.PullEntry => ({ repo: 'a/b', title: `t${o.number}`, url: '', author: { login: 'ana', name: null, avatar: null }, headBranch: 'h', baseBranch: 'main',
  state: 'open', draft: false, mergeability: 'mergeable', additions: 0, deletions: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', viewerReviewRequested: false, labels: [], ...o })
const nums = (es: readonly P.PullEntry[]) => es.map((x) => x.number)
const bob = { login: 'bob', name: null, avatar: null }

test('links and hashes round-trip; only GitHub pull requests parse', () => {
  assert.deepEqual(P.parsePullUrl('https://github.com/acme/site/pull/12/files?x=1'), { repo: 'acme/site', number: 12 })
  assert.equal(P.parsePullUrl('https://github.com/acme/site/issues/12'), null)
  assert.equal(P.parsePullUrl('https://evil.example/acme/site/pull/1'), null)
  assert.equal(P.pullHash({ repo: 'acme/site', number: 3 }), '#/prs/acme/site/3')
  assert.deepEqual(P.parsePullHash('#/prs/acme/site/3'), { repo: 'acme/site', number: 3 })
  assert.equal(P.parsePullHash('#/prs'), null)
})

test('checks roll up: failing beats pending beats passing; the counts say it in one line', () => {
  const c = (status: P.CheckStatus): P.PullCheck => ({ name: status, status, description: null, url: null })
  assert.equal(P.classifyChecks([]), 'none')
  assert.equal(P.classifyChecks([c('success'), c('skipped'), c('neutral')]), 'passing')
  assert.equal(P.classifyChecks([c('success'), c('pending')]), 'pending')
  assert.equal(P.classifyChecks([c('action-required')]), 'pending')
  assert.equal(P.classifyChecks([c('pending'), c('cancelled')]), 'failing')
  assert.deepEqual(P.checkCounts([c('success'), c('failure'), c('pending'), c('action-required')]), { total: 4, failed: 1, pending: 1, action: 1, passed: 1 })
  assert.deepEqual(Object.values(P.groupChecks([c('success'), c('failure'), c('pending'), c('action-required'), c('skipped')])).map((g) => g.length), [2, 1, 2])
})

const detail = (o: Partial<P.PullDetail> = {}) => ({ state: 'open', draft: false, mergeability: 'mergeable', autoMerge: null, actions: ['merge', 'enable-auto-merge', 'ready', 'update-branch'], behindBy: null,
  mergeMethods: { merge: true, squash: false, rebase: false }, ...o }) as Parameters<typeof P.primaryControl>[0] & Pick<P.PullDetail, 'behindBy'>

test('the header leads with one button: resolve, ready, merge, auto-merge, or the final state', () => {
  const p = (o: Partial<P.PullDetail>, checks: P.ChecksSummary = 'passing') => P.primaryControl(detail(o), checks)
  assert.equal(p({}), 'merge')
  assert.equal(p({}, 'pending'), 'enable-auto-merge')
  assert.equal(p({}, 'none'), 'merge', 'no checks reported: nothing to wait for')
  assert.equal(p({ actions: ['merge'] }, 'failing'), 'merge', 'without auto-merge on the repository merging is the only offer')
  assert.equal(p({ autoMerge: 'squash' }), 'auto-merge-armed')
  assert.equal(p({ draft: true }), 'ready')
  assert.equal(p({ draft: true, actions: [] }), null)
  assert.equal(p({ mergeability: 'conflicting' }), 'resolve')
  assert.equal(p({ state: 'merged' }), 'merged')
  assert.equal(p({ state: 'closed' }), 'closed')
  assert.equal(p({ mergeMethods: { merge: false, squash: false, rebase: false } }), null)
  assert.deepEqual(P.allowedMergeMethods({ mergeMethods: { merge: true, squash: true, rebase: false } }), ['merge', 'squash'])
  assert.equal(P.resolveMergeMethod(['merge', 'squash'], null, 'squash'), 'squash')
  assert.equal(P.resolveMergeMethod(['merge'], 'rebase', 'squash'), 'merge')
  assert.deepEqual(P.baseFreshness(detail({ behindBy: 2 })), { behindBy: 2 })
  assert.equal(P.baseFreshness(detail({ behindBy: 2, mergeability: 'conflicting' })), null)
  assert.deepEqual([P.quickActions({ state: 'merged', draft: false }), P.quickActions({ state: 'closed', draft: false }), P.quickActions({ state: 'open', draft: true }), P.quickActions({ state: 'open', draft: false })],
    [[], ['reopen'], ['close', 'ready'], ['close', 'merge']])
})

test('the latest verdict per reviewer wins; a plain comment changes nothing', () => {
  const r = (login: string, state: string, at: string) => ({ id: at, author: { login, name: null, avatar: null }, body: '', createdAt: at, editedAt: null, url: null, state })
  const out = P.latestReviewOutcomes([r('bob', 'CHANGES_REQUESTED', '1'), r('bob', 'APPROVED', '3'), r('ana', 'APPROVED', '2'), r('ana', 'COMMENTED', '4'), r('cy', 'DISMISSED', '1')])
  assert.deepEqual(Object.fromEntries(out), { bob: 'approved', ana: 'approved', cy: 'dismissed' })
})

test('filters: draft, review, checks, labels (all of them), author with @me, text', () => {
  const x = e({ number: 1, draft: true, review: 'approved', checks: 'passing', labels: [{ name: 'Bug', color: null, description: null }, { name: 'ui', color: null, description: null }] })
  const m = (f: P.ListFilters, viewer: string | null = null) => P.matchesFilters(x, f, viewer)
  assert.deepEqual([m({ draft: 'only' }), m({ draft: 'hide' }), m({ review: 'approved' }), m({ review: 'none' }), m({ checks: 'failing' }), m({ labels: ['bug', 'UI'] }), m({ labels: ['bug', 'docs'] })], [true, false, true, false, false, true, false])
  assert.deepEqual([m({ author: '@me' }, 'ANA'), m({ author: 'me' }, 'bob'), m({ author: 'ana' })], [true, false, true])
  assert.deepEqual([P.matchesQuery(x, '#1'), P.matchesQuery(x, 'T1 a/b'), P.matchesQuery(x, 'zzz'), P.matchesQuery(x, '  ')], [true, true, false, true])
})

test('groups: yours, then waiting on your review, then the rest; involvement narrows first', () => {
  const rows = [e({ number: 1 }), e({ number: 2, author: bob, viewerReviewRequested: true }), e({ number: 3, author: bob })]
  assert.deepEqual(P.groupByInvolvement(rows, 'Ana').map((g) => [g.key, nums(g.entries)]), [['authored', [1]], ['reviewRequested', [2]], ['others', [3]]])
  assert.deepEqual(P.groupByInvolvement(rows, null).map((g) => g.key), ['reviewRequested', 'others'], 'without a viewer nothing is yours')
  assert.deepEqual(nums(P.filterByInvolvement(rows, 'ana', 'reviewing')), [2])
  assert.deepEqual(nums(P.filterByInvolvement(rows, 'ana', 'authored')), [1])
})

test('sorts: ready first (approved and green, conflicts last), blocked by role, size, age; a search keeps the host order', () => {
  const rows = [e({ number: 1, mergeability: 'conflicting' }), e({ number: 2, checks: 'passing', review: 'approved' }), e({ number: 3, checks: 'passing' }), e({ number: 4, draft: true }), e({ number: 5, state: 'merged' })]
  const g = (es: P.PullEntry[]): P.Group[] => [{ key: 'others', entries: es }]
  assert.deepEqual(nums(P.sortGroups(g(rows), 'ready', '')[0]!.entries), [2, 3, 4, 5, 1])
  assert.deepEqual(nums(P.sortGroups(g(rows), 'ready', 'foo')[0]!.entries), [1, 2, 3, 4, 5])
  assert.deepEqual(nums(P.rankBlockedOnAuthor([e({ number: 1, checks: 'passing', review: 'approved' }), e({ number: 2, checks: 'failing' }), e({ number: 3, review: 'changes-requested' }), e({ number: 4, mergeability: 'conflicting' })])), [4, 3, 2, 1])
  const sized = [e({ number: 1, additions: 5 }), e({ number: 2, additions: 50 }), e({ number: 3 })]
  assert.deepEqual(nums(P.sortGroups(g(sized), 'largest', '')[0]!.entries), [2, 1, 3], 'unmeasured rows trail')
  assert.deepEqual(nums(P.sortGroups(g(sized), 'smallest', '')[0]!.entries), [1, 2, 3])
  const aged = [e({ number: 1, createdAt: '2026-01-02T00:00:00Z' }), e({ number: 2, createdAt: '2026-01-03T00:00:00Z' })]
  assert.deepEqual([nums(P.sortGroups(g(aged), 'newest', '')[0]!.entries), nums(P.sortGroups(g(aged), 'oldest', '')[0]!.entries)], [[2, 1], [1, 2]])
  const blocked = P.sortGroups([{ key: 'authored', entries: [e({ number: 1 }), e({ number: 2, checks: 'failing' })] }, { key: 'reviewRequested', entries: [e({ number: 3, state: 'closed' }), e({ number: 4 })] }], 'blocked', '')
  assert.deepEqual(blocked.map((x) => nums(x.entries)), [[2, 1], [4, 3]])
})

test('facets count labels and authors case-insensitively', () => {
  const f = P.listFacets([e({ number: 1, labels: [{ name: 'Bug', color: 'f00', description: null }] }), e({ number: 2, labels: [{ name: 'bug', color: null, description: null }], author: { login: 'ANA', name: null, avatar: null } })])
  assert.deepEqual([f.labels.map((l) => [l.name, l.count]), f.authors.map((a) => a.count)], [[['Bug', 2]], [2]])
  assert.equal(P.labelColor('ff0000'), '#ff0000')
  assert.equal(P.labelColor('red;x'), null)
})

test('sync cadence: active ones every 2 minutes, quiet ones every 15, merged final, closed stop a day after their last change', () => {
  const now = 10_000_000_000
  const due = (state: string | null, syncedAgo: number | null, updatedAgo: number | null) => P.syncDue({ state, syncedAt: syncedAgo === null ? null : now - syncedAgo, updatedAt: updatedAgo === null ? null : now - updatedAgo }, now)
  assert.deepEqual([due('open', null, null), due('open', 60_000, 60_000), due('open', 120_000, 60_000), due('open', 120_000, 3_600_000), due('open', 15 * 60_000, 3_600_000)], [true, false, true, false, true])
  assert.deepEqual([due('merged', null, null), due('merged', 1e9, 1e9)], [true, false])
  assert.deepEqual([due('closed', 15 * 60_000, 3_600_000), due('closed', 15 * 60_000, 2 * 86_400_000), due('closed', 60_000, 3_600_000)], [true, false, false])
})

test('files are read source first with what a file imports before it, then tests beside their source, generated files last', () => {
  const f = (path: string, ...lines: string[]) => ({ path, lines })
  const order = P.orderFiles([f('src/app.ts', "import { x } from './util'"), f('src/util.ts'), f('src/app.test.ts'), f('pnpm-lock.yaml'), f('src/util.test.ts'), f('src/__snapshots__/a.snap'), f('docs/zeta.md'), f('tests/other.ts')])
  assert.deepEqual(order, ['docs/zeta.md', 'src/util.ts', 'src/app.ts', 'src/util.test.ts', 'src/app.test.ts', 'tests/other.ts', 'pnpm-lock.yaml', 'src/__snapshots__/a.snap'])
  assert.deepEqual([P.fileTier('a/dist/x.js'), P.fileTier('a.test.ts'), P.fileTier('a.ts'), P.fileTier('b/test/a.ts')], ['generated', 'test', 'source', 'test'])
  assert.deepEqual(P.orderFiles([{ path: 'a.ts', lines: ["import './b'"] }, { path: 'b.ts', lines: ["import './a'"] }]), ['a.ts', 'b.ts'], 'an import cycle still terminates')
})

test('a patch splits per file with the kind of change and the counts; a removed "--- " line is a line', () => {
  const text = [
    'diff --git a/a.ts b/a.ts', 'index 1..2 100644', '--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,2 @@', '-const a = 1', '--- not a header', '+const a = 2',
    'diff --git a/new.ts b/new.ts', 'new file mode 100644', '--- /dev/null', '+++ b/new.ts', '@@ -0,0 +1 @@', '+x',
    'diff --git a/old.ts b/moved.ts', 'similarity index 90%', 'rename from old.ts', 'rename to moved.ts',
    'diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ', ''].join('\n')
  const files = P.splitPatch(text)
  assert.deepEqual(files.map((x) => [x.path, x.oldPath, x.status, x.binary, x.additions, x.deletions]),
    [['a.ts', 'a.ts', 'modified', false, 1, 2], ['new.ts', null, 'added', false, 1, 0], ['moved.ts', 'old.ts', 'renamed', false, 0, 0], ['img.png', 'img.png', 'modified', true, 0, 0]])
  assert.ok(files[0]!.patch.startsWith('diff --git a/a.ts'))
})

test('viewed marks: a press shows at once and holds until the host agrees or the write has finished', () => {
  const states = new Map<string, P.ViewedState>([['a', 'viewed'], ['b', 'dismissed']])
  assert.deepEqual([P.isViewed('a', states, new Map()), P.isViewed('b', states, new Map()), P.isViewed('c', states, new Map([['c', true]])), P.isViewed('a', states, new Map([['a', false]]))], [true, false, true, false])
  const overlay = new Map([['a', true], ['b', true], ['c', false]])
  assert.deepEqual([...P.settleViewed(overlay, states, new Set(['b']))], [['b', true]], 'agreeing presses go; a pending one stays')
})

test('an excerpt is the lines of the patch on the side it names, by that side numbers', () => {
  const patch = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -10,3 +10,4 @@', ' keep', '-gone', '+one', '+two', ' tail', ''].join('\n')
  assert.deepEqual(P.excerptLines(patch, 'new', 11, 12).map((l) => l.text), ['one', 'two'])
  assert.deepEqual(P.excerptLines(patch, 'old', 10, 11).map((l) => l.text), ['keep', 'gone'])
  assert.deepEqual(P.excerptLines(patch, 'new', 50, 60), [])
})
