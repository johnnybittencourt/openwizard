// Upkeep: the worktree rules decide (pure), the sweep removes what they say in real temp repos, and the fetch interval follows the profile.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createActions } from './actions.js'
import { readJson, type RouteCtx } from './api.js'
import { bareOrigin, commit, cpHarness, git, rmTemp, tempRepo, write } from './gitkit.js'
import { DEFAULT_SETTINGS } from './model.js'
import { cleanupReason, fetchEveryMs, fetchProjects, type FetchWaits, keepsWork, sweepWorktrees, wtRules, type WtFacts } from './upkeep.js'
import { worktreeRoutes } from './worktree.js'

const DAY = 86_400_000
const facts = (o: Partial<WtFacts> = {}): WtFacts => ({ deleted: false, merged: false, lastAt: 0, settledAt: null, ignored: false, untracked: false, tracked: false, committed: false, ...o })

test('worktree rules: work the rules keep never goes; each rule needs its own condition; an hour of quiet comes first', () => {
  const rules = (prefs: Record<string, boolean | number | string>) => wtRules(prefs)
  const now = 10 * DAY
  assert.equal(cleanupReason(rules({}), facts({ lastAt: 0 }), now), null, 'every rule off by default')
  assert.equal(cleanupReason(rules({ worktreeAfterDays: 3 }), facts({ lastAt: now - 4 * DAY }), now), 'inactive')
  assert.equal(cleanupReason(rules({ worktreeAfterDays: 3 }), facts({ lastAt: now - 2 * DAY }), now), null)
  assert.equal(cleanupReason(rules({ worktreeOnMerge: true }), facts({ merged: true, lastAt: now - 2 * 3_600_000 }), now), 'merged')
  assert.equal(cleanupReason(rules({ worktreeOnMerge: true }), facts({ merged: true, lastAt: now - 60_000 }), now), null, 'active a minute ago')
  assert.equal(cleanupReason(rules({ worktreeOnDelete: true }), facts({ deleted: true, lastAt: now }), now), 'deleted', 'a deleted thread does not wait')
  assert.equal(cleanupReason(rules({ worktreeSettledAfterDays: 2 }), facts({ settledAt: now - 3 * DAY, lastAt: 0 }), now), 'settled')
  assert.equal(cleanupReason(rules({ worktreeSettledAfterDays: 2 }), facts({ settledAt: null, lastAt: 0 }), now), null, 'not settled')
  assert.equal(cleanupReason(rules({ worktreeUnchanged: true }), facts({}), now), 'unchanged')
  assert.equal(cleanupReason(rules({ worktreeUnchanged: true }), facts({ committed: true }), now), null)
  // "Manter quando"
  assert.deepEqual(['any-local-files', 'uncommitted-changes', 'tracked-changes'].map((k) => keepsWork(k as never, { ignored: true, untracked: false, tracked: false })), [true, false, false])
  assert.deepEqual(['any-local-files', 'uncommitted-changes', 'tracked-changes'].map((k) => keepsWork(k as never, { ignored: false, untracked: true, tracked: false })), [true, true, false])
  assert.equal(cleanupReason(rules({ worktreeAfterDays: 1, worktreeKeepWhen: 'tracked-changes' }), facts({ tracked: true }), now), null)
  assert.equal(cleanupReason(rules({ worktreeAfterDays: 1, worktreeKeepWhen: 'tracked-changes' }), facts({ untracked: true }), now), 'inactive')
})

test('background fetch: the interval follows the activity profile', () => {
  assert.equal(fetchEveryMs({}), 30_000)
  assert.equal(fetchEveryMs({ backgroundActivityProfile: 'performance' }), 15_000)
  assert.equal(fetchEveryMs({ automaticGitFetchInterval: 60, backgroundActivityProfile: 'battery-saver' }), 240_000)
})

async function withWorktree(fn: (k: { h: Awaited<ReturnType<typeof cpHarness>>; repo: string; dir: string; sweep(prefs: Record<string, boolean | number | string>): Promise<string[]> }) => Promise<void>) {
  const h = await cpHarness()
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  try {
    h.ok(h.cmd('project.create', { projectId: 'proj-12345678', name: 'Meu Site', conversationId: h.conv(repo) }))
    const ctx = { db: h.db, engine: null as never, now: () => Date.now(), git: h.git, cp: h.cp, rewinder: h.rewinder, actions: createActions({ db: h.db, facts: { action: () => {} } }),
      bins: { gh: null }, dirs: { data: h.dirs.data, chats: h.dirs.chats, worktrees: h.dirs.worktrees } } satisfies RouteCtx
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ projectId: 'proj-12345678', conversationId: 'conv-wt000001', text: 'trabalho' }))]), { headers: { 'content-type': 'application/json' } }) as never
    const url = new URL('http://127.0.0.1/api/worktrees')
    const made = (await worktreeRoutes[0]!.run(ctx, req, url, worktreeRoutes[0]!.path.exec(url.pathname)!, await readJson(req))) as { status: number; body: { cwd: string; branch: string; base: string } }
    assert.equal(made.status, 200, JSON.stringify(made.body))
    h.ok(h.cmd('agent.create', { agentId: 'wt-agent', name: 'wt', provider: 'claude' }))
    h.ok(h.cmd('conversation.create', { conversationId: 'conv-wt000001', agentId: 'wt-agent', projectId: 'proj-12345678', cwd: made.body.cwd, worktree: { branch: made.body.branch, base: made.body.base } }))
    const sweep = (prefs: Record<string, boolean | number | string>) => sweepWorktrees({ db: h.db, git: h.git, clock: h.clock, settings: () => ({ ...DEFAULT_SETTINGS, prefs }), dirs: h.dirs })
    await fn({ h, repo, dir: made.body.cwd, sweep })
  } finally {
    await h.close()
    rmTemp(repo)
  }
}

test('worktree sweep: unchanged goes after the quiet hour, work stays by "Manter quando", the conversation remembers it', async () => {
  await withWorktree(async ({ h, repo, dir, sweep }) => {
    const removedAt = () => (JSON.parse(h.q<{ worktree: string }>('SELECT worktree FROM conversations WHERE id = ?', 'conv-wt000001')[0]!.worktree) as { removedAt?: number }).removedAt
    assert.deepEqual(await sweep({}), [], 'no rule on: nothing happens')
    assert.deepEqual(await sweep({ worktreeUnchanged: true }), [], 'a fresh one waits out the hour')
    h.clock.advance(2 * 3_600_000)
    write(dir, 'notes.txt', 'mine\n')
    assert.deepEqual(await sweep({ worktreeUnchanged: true }), [], 'an untracked file is work (uncommitted-changes)')
    assert.ok(fs.existsSync(dir))
    fs.rmSync(path.join(dir, 'notes.txt'))
    assert.deepEqual(await sweep({ worktreeUnchanged: true }), ['conv-wt000001'])
    assert.equal(fs.existsSync(dir), false)
    assert.equal(typeof removedAt(), 'number')
    assert.deepEqual(await sweep({ worktreeUnchanged: true }), [], 'not twice')
    assert.equal(git(repo, 'worktree', 'list', '--porcelain').includes('conv-wt000001'), false, 'git forgot it too')
  })
})

test('worktree sweep: a commit of its own keeps it from "unchanged"; a deleted thread goes at once under its rule; a pinned one never', async () => {
  await withWorktree(async ({ h, dir, sweep }) => {
    h.clock.advance(2 * 3_600_000)
    write(dir, 'b.txt', 'b\n')
    git(dir, 'add', '.')
    commit(dir, 'work')
    assert.deepEqual(await sweep({ worktreeUnchanged: true }), [], 'committed work is not "unchanged"')
    h.db.prepare('UPDATE conversations SET deleted_at = 1, pinned_at = 1 WHERE id = ?').run('conv-wt000001')
    assert.deepEqual(await sweep({ worktreeOnDelete: true }), [], 'pinned: never')
    h.db.prepare('UPDATE conversations SET pinned_at = NULL WHERE id = ?').run('conv-wt000001')
    assert.deepEqual(await sweep({ worktreeOnDelete: true }), ['conv-wt000001'])
    assert.equal(fs.existsSync(dir), false)
  })
})

test('background fetch: projects with a remote are fetched, those without are skipped', async () => {
  const h = await cpHarness()
  const withRemote = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  const plain = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  try {
    const origin = bareOrigin(withRemote)
    git(withRemote, 'push', '-q', '-u', 'origin', 'main')
    h.ok(h.cmd('project.create', { projectId: 'p-remote01', name: 'Com remoto', conversationId: h.conv(withRemote) }))
    h.ok(h.cmd('project.create', { projectId: 'p-plain001', name: 'Sem remoto', conversationId: h.conv(plain) }))
    // Someone else pushes a commit; the fetch brings it into the remote-tracking branch.
    const other = tempRepo({ files: {}, commit: false })
    git(other, 'init', '-q', '-b', 'main')
    git(other, 'remote', 'add', 'origin', origin)
    git(other, 'fetch', '-q', 'origin')
    git(other, 'checkout', '-q', '-b', 'main', 'origin/main')
    write(other, 'new.txt', 'n\n')
    git(other, 'add', '.')
    commit(other, 'remote work')
    git(other, 'push', '-q', 'origin', 'main')
    assert.notEqual(git(withRemote, 'rev-parse', 'origin/main'), git(other, 'rev-parse', 'HEAD'))
    const waits: FetchWaits = new Map()
    const fetched = () => fetchProjects({ db: h.db, git: h.git, clock: h.clock, settings: () => DEFAULT_SETTINGS }, waits)
    assert.equal(await fetched(), 1)
    assert.equal(git(withRemote, 'rev-parse', 'origin/main'), git(other, 'rev-parse', 'HEAD'))
    // The remote goes away: each failure doubles that repository's wait (the 30 s interval, then 1, 2, 4... up to 15 min).
    const gone = `${origin}-gone`
    fs.renameSync(origin, gone)
    const waitsFor: number[] = []
    for (let i = 0; i < 6; i++) {
      assert.equal(await fetched(), 0)
      const w = [...waits.values()][0]!
      waitsFor.push((w.until - h.clock.now()) / 60_000)
      h.clock.advance(w.ms - 1)
      await fetched()
      assert.equal([...waits.values()][0], w, 'not tried before its time')
      h.clock.advance(1)
    }
    assert.deepEqual(waitsFor, [1, 2, 4, 8, 15, 15])
    fs.renameSync(gone, origin)
    assert.equal(await fetched(), 1)
    assert.equal(waits.size, 0, 'a success clears it')
    rmTemp(other)
  } finally {
    await h.close()
    rmTemp(withRemote)
    rmTemp(plain)
  }
})
