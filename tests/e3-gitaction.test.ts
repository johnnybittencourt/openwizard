import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commitMessage, nextAction } from '../shared/chat/gitaction.js'
import type { GitView } from '../shared/views.js'

// A clean feature branch, pushed, GitHub with gh logged in, nothing to do: each row flips what it needs.
const base: GitView = { repo: true, shadow: false, branch: 'feat', detached: false, op: null, defaultBranch: 'main', onDefault: false,
  upstream: 'origin/feat', ahead: 0, behind: 0, aheadDefault: 0, files: 0, added: 0, removed: 0, remote: true, github: true, lfs: false,
  gh: 'ok', pr: null, busy: false, agentBusy: false }
const next = (p: Partial<GitView>) => nextAction({ ...base, ...p })

test('row 1: not a repo, or a shadow store, has no Git action', () => {
  assert.deepEqual(next({ repo: false, files: 3 }), { action: null, reason: 'not_repo' })
  assert.deepEqual(next({ shadow: true, files: 3 }), { action: null, reason: 'not_repo' })
})
test('row 2: a held root lock says git_busy before anything else', () => {
  assert.deepEqual(next({ busy: true, agentBusy: true, files: 2 }), { action: null, reason: 'git_busy' })
})
test('row 3: an agent working in the folder blocks', () => {
  assert.deepEqual(next({ agentBusy: true, op: 'merge', files: 2 }), { action: null, reason: 'busy_agent' })
})
test('row 4: a merge, rebase or cherry-pick in progress', () => {
  for (const op of ['merge', 'rebase', 'cherry-pick'] as const) assert.deepEqual(next({ op, files: 1 }), { action: null, reason: 'in_progress' })
})
test('row 5: detached HEAD', () => {
  assert.deepEqual(next({ detached: true, branch: null, files: 1 }), { action: null, reason: 'detached' })
})
test('row 6: changes → commit, even when behind or without a remote', () => {
  assert.deepEqual(next({ files: 1, behind: 3 }), { action: 'commit' })
  assert.deepEqual(next({ files: 1, remote: false, upstream: null }), { action: 'commit' })
})
test('row 7: no upstream → no_remote, up_to_date, lfs or push', () => {
  assert.deepEqual(next({ upstream: null, remote: false }), { action: null, reason: 'no_remote' })
  assert.deepEqual(next({ upstream: null, aheadDefault: 0 }), { action: null, reason: 'up_to_date' })
  assert.deepEqual(next({ upstream: null, aheadDefault: 2, lfs: true }), { action: null, reason: 'lfs' })
  assert.deepEqual(next({ upstream: null, aheadDefault: 2 }), { action: 'push' })
  assert.deepEqual(next({ upstream: null, aheadDefault: null }), { action: 'push' }, 'unknown counts as ahead')
})
test('row 8: ahead and behind → diverged', () => {
  assert.deepEqual(next({ ahead: 1, behind: 1 }), { action: null, reason: 'diverged' })
})
test('row 9: behind only', () => {
  assert.deepEqual(next({ behind: 2 }), { action: null, reason: 'behind' })
})
test('row 10: ahead → push, unless LFS', () => {
  assert.deepEqual(next({ ahead: 2 }), { action: 'push' })
  assert.deepEqual(next({ ahead: 2, lfs: true }), { action: null, reason: 'lfs' })
  assert.deepEqual(next({ ahead: 1, onDefault: true, branch: 'main' }), { action: 'push' })
})
test('row 11: pushed feature branch without a PR → pr, or why not', () => {
  assert.deepEqual(next({ aheadDefault: 3 }), { action: 'pr' })
  assert.deepEqual(next({ aheadDefault: null }), { action: 'pr' }, 'unknown counts as ahead')
  assert.deepEqual(next({ aheadDefault: 3, github: false }), { action: null, reason: 'not_github' })
  assert.deepEqual(next({ aheadDefault: 3, gh: 'missing' }), { action: null, reason: 'gh_missing' })
  assert.deepEqual(next({ aheadDefault: 3, gh: 'no_login' }), { action: null, reason: 'gh_login' })
})
test('row 12: an open PR → view_pr', () => {
  assert.deepEqual(next({ aheadDefault: 3, pr: { number: 12, url: 'https://github.com/o/r/pull/12', state: 'OPEN' } }), { action: 'view_pr' })
})
test('row 13: otherwise up to date (default branch, merged PR, nothing ahead of default)', () => {
  assert.deepEqual(next({}), { action: null, reason: 'up_to_date' })
  assert.deepEqual(next({ onDefault: true, branch: 'main', aheadDefault: 3 }), { action: null, reason: 'up_to_date' })
  assert.deepEqual(next({ aheadDefault: 3, pr: { number: 9, url: 'u', state: 'MERGED' } }), { action: null, reason: 'up_to_date' })
})

test('commit text names the files, then counts the rest (pt-BR and en); Cria/Apaga when all are new/deleted', () => {
  const m = (paths: string[], st = 'M') => paths.map((path) => ({ path, status: st }))
  assert.equal(commitMessage(m(['a.txt', 'src/b.ts', 'c.js', 'd.md']), 'pt-BR'), 'Atualiza a.txt, b.ts e mais 2')
  assert.equal(commitMessage(m(['a.txt', 'src/b.ts', 'c.js', 'd.md']), 'en'), 'Update a.txt, b.ts and 2 more')
  assert.equal(commitMessage(m(['a.txt', 'b.ts', 'c.js']), 'pt-BR'), 'Atualiza a.txt, b.ts e c.js')
  assert.equal(commitMessage(m(['docs/a b.txt', 'b.ts']), 'en'), 'Update a b.txt and b.ts')
  assert.equal(commitMessage(m(['x/y/z.ts']), 'pt-BR'), 'Atualiza z.ts')
  assert.equal(commitMessage([], 'pt-BR'), '')
  assert.equal(commitMessage(m(['a.txt'], 'A'), 'pt-BR'), 'Cria a.txt')
  assert.equal(commitMessage(m(['a.txt', 'b.txt'], 'A'), 'en'), 'Add a.txt and b.txt')
  assert.equal(commitMessage(m(['old.txt'], 'D'), 'pt-BR'), 'Apaga old.txt')
  assert.equal(commitMessage([{ path: 'a.txt', status: 'A' }, { path: 'b.txt', status: 'M' }], 'pt-BR'), 'Atualiza a.txt e b.txt', 'mixed: Atualiza')
})
