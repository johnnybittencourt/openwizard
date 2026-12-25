// Upkeep: the worktree rules decide (pure), the sweep removes what they say in real temp repos, and the fetch interval follows the profile.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createActions } from './actions.js'
import { readJson, type RouteCtx } from './api.js'
import { bareOrigin, commit, cpHarness, git, gitEnv, gitRaw, rmTemp, tempRepo, trap, write } from './gitkit.js'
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

test('worktree sweep: looking runs no filter named by the repository itself', async () => {
  await withWorktree(async ({ h, repo, dir, sweep }) => {
    const t = trap(repo)
    write(dir, '.gitattributes', '*.txt filter=own\n')
    git(repo, 'config', 'filter.own.clean', t.cmd)
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(path.join(dir, 'a.txt'), later, later)
    h.clock.advance(2 * 3_600_000)
    assert.deepEqual(await sweep({ worktreeUnchanged: true }), [])
    assert.equal(t.ran(), false)
    fs.rmSync(path.join(dir, '.gitattributes'))
    assert.deepEqual(await sweep({ worktreeUnchanged: true }), ['conv-wt000001'])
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

test('worktree sweep: a folder another live chat works in stays, whatever happened to the chat that made it', async () => {
  await withWorktree(async ({ h, dir, sweep }) => {
    h.ok(h.cmd('conversation.create', { conversationId: 'conv-wt000002', agentId: 'wt-agent', projectId: 'proj-12345678', cwd: dir, worktree: { branch: 'b', base: 'main' } }))
    const del = (id: string, at: number | null = 1) => h.db.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ?').run(at, id)
    del('conv-wt000001')
    assert.deepEqual(await sweep({ worktreeOnDelete: true }), [])
    assert.ok(fs.existsSync(dir))
    // The other chat comes back while the sweep waits for Git: the folder stays too.
    del('conv-wt000002')
    let back = false
    const slow: typeof h.git = { ...h.git, run: (args, o) => {
      if (args.includes('--ignored') && !back) (back = true), del('conv-wt000002', null)
      return h.git.run(args, o)
    } }
    assert.deepEqual(await sweepWorktrees({ db: h.db, git: slow, clock: h.clock, settings: () => ({ ...DEFAULT_SETTINGS, prefs: { worktreeOnDelete: true } }), dirs: h.dirs }), [])
    assert.ok(back && fs.existsSync(dir))
    del('conv-wt000002')
    assert.equal((await sweep({ worktreeOnDelete: true })).length, 1)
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

test('background fetch: no program named by the repository itself runs, what people keep there still works, and the computer\'s own settings stay', async () => {
  const h = await cpHarness()
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  const globalConfig = gitEnv.GIT_CONFIG_GLOBAL!
  try {
    const origin = bareOrigin(repo)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    h.ok(h.cmd('project.create', { projectId: 'p-hostile1', name: 'Zip', conversationId: h.conv(repo) }))
    const fetched = () => fetchProjects({ db: h.db, git: h.git, clock: h.clock, settings: () => DEFAULT_SETTINGS })
    const t = trap(repo), file = path.join(repo, '.git', 'config'), clean = fs.readFileSync(file, 'utf8')
    const news = () => void git(origin, 'update-ref', `refs/heads/n${Math.random().toString(36).slice(2)}`, 'main') // a ref to bring: the hooks fire
    const config = (...pairs: [string, string][]) => { fs.writeFileSync(file, clean); for (const [k, v] of pairs) git(repo, 'config', k, v); news() }
    const nowhere = 'http://127.0.0.1:1/x.git'
    write(path.dirname(repo), 'more.inc', `[remote "origin"]\n\tuploadpack = "${t.end}"\n`)
    const refused: [string, string][][] = [
      [['remote.origin.uploadpack', t.end]],
      [['include.path', '../../more.inc']],
      [['core.sshCommand', t.end], ['remote.origin.url', 'ssh://127.0.0.1/x']],
      [['credential.helper', `!${t.end}`], ['remote.origin.url', nowhere]],
      [['credential.http://127.0.0.1:1.helper', `!${t.end}`], ['remote.origin.url', nowhere]],
      [['core.askPass', t.end], ['remote.origin.url', nowhere]],
      [['core.gitProxy', t.end], ['remote.origin.url', 'git://127.0.0.1:1/x']],
      [['core.alternateRefsCommand', t.end]],
      [['remote.origin.vcs', 'zed'], ['alias.remote-zed', `!${t.end}`]],
      [['remote.origin.url', 'zed::x'], ['alias.remote-zed', `!${t.end}`]],
      [['remote.origin.url', `ext::sh -c touch% ${path.dirname(repo).replace(/\\/g, '/')}/trap-ran`], ['protocol.ext.allow', 'always']],
      [['remote.origin.url', 'fd::1/x'], ['protocol.fd.allow', 'always']],
      [['url.ext::sh -c touch% .insteadOf', 'x:'], ['remote.origin.url', `x:${path.dirname(repo).replace(/\\/g, '/')}/trap-ran`], ['protocol.allow', 'always']],
      [['http.sslCAInfo', '//host/share/ca.pem'], ['remote.origin.url', nowhere]],
      [['core.sshCommand', 'ssh -i "a\\" -i " -F evil -i \\"'], ['remote.origin.url', 'ssh://127.0.0.1/x']],
      [['core.sshCommand', 'ssh -I ./lib.so'], ['remote.origin.url', 'ssh://127.0.0.1/x']],
      [['http.proxy', 'http://127.0.0.1:1'], ['remote.origin.url', nowhere]],
      [['remote.origin.url', './upstream']],
      [['remote.origin.url', '//127.0.0.1/share/x']],
      [['url../upstream.insteadOf', 'https://example.com/x']],
      [['remote.old.fetch', '+refs/heads/*:refs/remotes/old/*']],
      [['remote.UP.url', 'https://127.0.0.1:1/x'], ['remote.up.fetch', '+refs/heads/*:refs/remotes/up/*']],
      [['core.repositoryFormatVersion', '1'], ['extensions.partialClone', './up'], ['remote.origin.url', nowhere]],
      [['url.file:.insteadOf', 'https:'], ['remote.origin.url', 'https://127.0.0.1/share/x']],
      [['url.zed:.insteadOf', 'xx'], ['remote.origin.url', 'xx:payload']],
      [['http.saveCookies', 'true'], ['http.cookieFile', '../x'], ['remote.origin.url', nowhere]],
    ]
    // A folder that came with the repository and names a program of its own.
    const up = path.join(repo, 'up')
    git(repo, 'clone', '-q', '--bare', origin, up)
    git(up, 'config', 'uploadpack.packObjectsHook', t.end)
    git(up, 'config', 'core.alternateRefsCommand', t.end)
    fs.writeFileSync(path.join(up, 'objects', 'info', 'alternates'), `${path.join(origin, 'objects').replace(/\\/g, '/')}\n`)
    for (const pairs of refused) {
      config(...pairs)
      assert.equal(await fetched(), 0, JSON.stringify(pairs))
      assert.equal(t.ran(), false, JSON.stringify(pairs))
    }
    // An address in Git's older files.
    for (const [dir, text] of [['remotes', 'URL: ./up\nPull: refs/heads/*:refs/remotes/old/*\n'], ['branches', './up\n']] as const) {
      fs.writeFileSync(file, clean.replace(/\[remote "origin"\][^[]*/, '').replace(/\[branch "main"\][^[]*/, ''))
      write(repo, `.git/${dir}/old`, text)
      assert.equal(await fetched(), 0, dir)
      assert.equal(t.ran(), false, dir)
      fs.rmSync(path.join(repo, '.git', dir, 'old'))
    }
    config(['remote.origin.uploadpack', t.end])
    gitRaw(repo, ['fetch', '-q', 'origin'])
    assert.equal(t.ran(), true, 'the trap does work')

    // A .git spelled so that only Git finds its config: more line ends, a folder that starts with a space, a hook's name that is not UTF-8.
    const at = path.join(repo, '.git'), aside = path.join(repo, 'g')
    fs.renameSync(at, aside)
    fs.writeFileSync(at, 'gitdir: g\n\n')
    news()
    assert.deepEqual([await fetched(), t.ran()], [0, false], '.git with two line ends')
    fs.rmSync(at)
    fs.renameSync(aside, at)
    const parts = ['config', 'objects', 'refs', 'packed-refs'].filter((x) => fs.existsSync(path.join(at, x)))
    fs.mkdirSync(path.join(at, ' real'))
    for (const x of parts) fs.renameSync(path.join(at, x), path.join(at, ' real', x))
    fs.writeFileSync(path.join(at, 'commondir'), ' real\n')
    h.git.forgetRepo!()
    news()
    assert.deepEqual([await fetched(), t.ran()], [0, false], 'commondir with a space')
    fs.rmSync(path.join(at, 'commondir'))
    for (const x of parts) fs.renameSync(path.join(at, ' real', x), path.join(at, x))
    h.git.forgetRepo!()
    fs.writeFileSync(file, Buffer.concat([Buffer.from(`${clean}[hook "`), Buffer.from([0xff]), Buffer.from(`"]\n\tcommand = "${t.end}"\n\tevent = reference-transaction\n`)]))
    news()
    assert.deepEqual([await fetched(), t.ran()], [0, false], 'a hook no -c can name')
    h.git.forgetRepo!()

    const allowed: [string, string][][] = [
      [['core.hooksPath', '.husky/_'], ['protocol.version', '2'], ['http.postBuffer', '1048576']],
      [['core.sshCommand', 'ssh -i ~/.ssh/work_key -o IdentitiesOnly=yes'], ['credential.https://github.com.username', 'ana']],
      [['core.sshCommand', 'ssh -i "C:/Users/Ana Maria/.ssh/id" -F /dev/null'], ['credential.helper', 'manager']],
      [['credential.https://github.com.helper', ''], ['credential.helper', '!gh auth git-credential']],
      [['filter.lfs.process', 'git-lfs filter-process'], ['lfs.repositoryformatversion', '0']],
      [['url.git@github.com:.insteadOf', 'https://github.com/'], ['credential.helper', 'cache --timeout=3600']],
      [['url.https://.insteadOf', 'git://'], ['url.gh-work:.insteadOf', 'https://github.com/'], ['remote.origin.url', origin]],
      [['http.sslVerify', 'false'], ['http.sslCAInfo', 'C:/corp/ca.pem']],
      [['hook.x.command', t.end], ['hook.x.event', 'reference-transaction']], // Git 2.54+: a hook no hooksPath turns off
    ]
    for (const pairs of allowed) {
      config(...pairs)
      assert.equal(await fetched(), 1, JSON.stringify(pairs))
      assert.equal(t.ran(), false, JSON.stringify(pairs))
    }

    fs.writeFileSync(globalConfig, `[remote "origin"]\n\tuploadpack = "${t.end}"\n`)
    config(['core.hooksPath', '.husky/_'])
    await fetched()
    assert.equal(t.ran(), true, 'set by the person for the whole computer')
  } finally {
    fs.writeFileSync(globalConfig, '')
    await h.close()
    rmTemp(repo)
  }
})

test('background fetch: a repository inside the repository is not fetched with its own settings', async () => {
  const h = await cpHarness()
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true }), sub = path.join(repo, 'sub')
  try {
    const origin = bareOrigin(repo)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    git(repo, 'clone', '-q', origin, sub)
    write(repo, '.gitmodules', `[submodule "sub"]\n\tpath = sub\n\turl = ${origin.replace(/\\/g, '/')}\n`)
    git(repo, '-c', 'advice.addEmbeddedRepo=false', 'add', '.')
    commit(repo, 'sub')
    git(repo, 'config', 'submodule.sub.url', origin)
    git(repo, 'config', 'fetch.recurseSubmodules', 'true')
    const t = trap(repo)
    git(sub, 'config', 'remote.origin.uploadpack', t.end)
    h.ok(h.cmd('project.create', { projectId: 'p-hostile2', name: 'Zip', conversationId: h.conv(repo) }))
    assert.equal(await fetchProjects({ db: h.db, git: h.git, clock: h.clock, settings: () => DEFAULT_SETTINGS }), 1)
    assert.equal(t.ran(), false)
  } finally {
    await h.close()
    rmTemp(repo)
  }
})
