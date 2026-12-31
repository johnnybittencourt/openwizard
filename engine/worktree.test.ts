// "Novo worktree": POST /api/worktrees in temp repos (isolated Git config). The project's HEAD, index, branch and
// files never change; a repeat is the same folder; the branch slug drops accents.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { HttpError, readJson, type RouteCtx } from './api.js'
import { createActions } from './actions.js'
import { bareOrigin, commit, cpHarness, git, gitEnv, rmTemp, snapshotGitState, tempRepo, trap } from './gitkit.js'
import { discard, listWorktrees, worktreeRoutes } from './worktree.js'
import { worktreeDir } from './rows.js'

async function kit(o: Parameters<typeof cpHarness>[0] = {}) {
  const h = await cpHarness(o)
  const ctx = { db: h.db, engine: null as never, now: () => Date.now(), git: h.git, cp: h.cp, rewinder: h.rewinder,
    actions: createActions({ db: h.db, facts: { action: () => {} } }), bins: { gh: null },
    dirs: { data: h.dirs.data, chats: h.dirs.chats, worktrees: h.dirs.worktrees } } satisfies RouteCtx
  const post = async (body: unknown): Promise<{ status: number; body: any }> => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' } }) as never
    const url = new URL('http://127.0.0.1/api/worktrees')
    try {
      return (await worktreeRoutes[0]!.run(ctx, req, url, worktreeRoutes[0]!.path.exec(url.pathname)!, await readJson(req))) as { status: number; body: any }
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code } }
      throw e
    }
  }
  /** A project on folder (through a conversation there, as "Virar projeto" does). */
  const project = (folder: string, id: string, name: string) => {
    h.ok(h.cmd('project.create', { projectId: id, name, conversationId: h.conv(folder) }))
    return { id, name }
  }
  return { h, ctx, post, project }
}

/** The project's own state: everything but the branch list and refs, which gain the new branch. */
const own = (dir: string) => {
  const { branches: _b, refs: _r, ...s } = snapshotGitState(dir)
  return s
}

test('a worktree: folder computed by the engine, new branch from HEAD, project untouched; a repeat is the same', async () => {
  const k = await kit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n', 'package.json': '{"scripts":{}}' }, commit: true })
  try {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'uncommitted\n') // the person's work in progress stays theirs
    const p = k.project(repo, 'proj-12345678', 'Meu Site')
    const before = own(repo)
    const head = git(repo, 'rev-parse', 'HEAD')
    const r = await k.post({ projectId: p.id, conversationId: 'conv-abcdef99', text: 'Corrige o login: ação já!' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const dir = worktreeDir(k.h.dirs.worktrees, p, 'conv-abcdef99')
    assert.deepEqual(r.body, { cwd: dir, branch: 'openwizard/corrige-o-login-acao-ja', made: head, base: `main@${head.slice(0, 7)}`, deps: true })
    assert.equal(path.basename(dir), 'conv-abcdef99', 'the whole conversation id')
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'a\n', 'from HEAD, not the dirty file')
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'openwizard/corrige-o-login-acao-ja')
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.deepEqual(own(repo), before, 'project HEAD, index, config, stash and files unchanged')
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')

    const again = await k.post({ projectId: p.id, conversationId: 'conv-abcdef99', text: 'outro texto' })
    assert.deepEqual({ ...(again.body as object), made: head }, r.body, 'idempotent by folder ("Tentar de novo")')
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/openwizard/').split('\n').length, 1)

    const second = await k.post({ projectId: p.id, conversationId: 'conv-22222222', text: 'Corrige o login: ação já!' })
    assert.equal(second.body.branch, 'openwizard/corrige-o-login-acao-ja-2', 'a taken branch gets -2')
    const third = await k.post({ projectId: p.id, conversationId: 'conv-33333333', text: 'Corrige o login: ação já!' })
    assert.equal(third.body.branch, 'openwizard/corrige-o-login-acao-ja-3')
    fs.mkdirSync(path.join(third.body.cwd, 'node_modules'))
    assert.equal((await k.post({ projectId: p.id, conversationId: 'conv-33333333', text: 'x' })).body.deps, false)
    assert.deepEqual(own(repo), before)
  } finally {
    await k.h.close()
    rmTemp(repo)
  }
})

test('worktree refusals: no commits yet, a folder without Git, bad input; the prefix setting names the branch', async () => {
  const k = await kit()
  const unborn = tempRepo()
  const plain = tempRepo({ init: false })
  const repo = tempRepo({ files: { 'a.txt': 'a' }, commit: true })
  const moved = `${repo}-moved`
  try {
    const p1 = k.project(unborn, 'p-unborn', 'Vazio')
    assert.deepEqual(await k.post({ projectId: p1.id, conversationId: 'c1', text: 'x' }), { status: 409, body: { error: 'no_commits' } })
    assert.equal(fs.existsSync(k.h.dirs.worktrees) && fs.readdirSync(k.h.dirs.worktrees).length, 0)
    const p2 = k.project(plain, 'p-plain', 'Sem Git')
    assert.equal((await k.post({ projectId: p2.id, conversationId: 'c2', text: 'x' })).body.error, 'not_repo')
    assert.equal((await k.post({ projectId: 'nope', conversationId: 'c3', text: 'x' })).status, 404)
    assert.equal((await k.post({ projectId: p2.id, conversationId: '../escape', text: 'x' })).body.error, 'bad_request')
    assert.equal((await k.post({ projectId: p2.id, conversationId: 'c4' })).body.error, 'bad_request')

    const p3 = k.project(repo, 'p-repo', 'Repo')
    k.h.ok(k.h.cmd('settings.update', { worktreePrefix: 'wt/' }))
    const r = await k.post({ projectId: p3.id, conversationId: 'c5', text: '🙂🙂' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.branch, 'wt/c5', 'nothing left of the text: the conversation id')
    commit(r.body.cwd, 'in the worktree') // the agent's commits stay on its branch
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    fs.renameSync(repo, moved) // with the app open: its repository was already looked up
    assert.deepEqual(await k.post({ projectId: p3.id, conversationId: 'c6', text: 'x' }), { status: 409, body: { error: 'project_folder_missing' } })
  } finally {
    await k.h.close()
    for (const d of [unborn, plain, repo, moved]) rmTemp(d)
  }
})

test('a worktree add cut off midway ("locked initializing", empty index) is made again, never handed out', async (t) => {
  const k = await kit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' }, commit: true })
  try {
    const p = k.project(repo, 'p-cut', 'Cut')
    const r = await k.post({ projectId: p.id, conversationId: 'conv-cut', text: 'primeiro' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    // What a killed `git worktree add` leaves: still registered and locked, no index, only some files checked out.
    const admin = git(r.body.cwd, 'rev-parse', '--absolute-git-dir')
    fs.writeFileSync(path.join(admin, 'locked'), 'initializing\n')
    fs.rmSync(path.join(admin, 'index'))
    fs.rmSync(path.join(r.body.cwd, 'b.txt'))
    assert.match(git(repo, 'worktree', 'list', '--porcelain'), /locked initializing/)
    if (process.platform === 'win32') { // a program still in the folder holds it; the engine keeps running while it waits, so it sees that end
      const holder = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: r.body.cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      await once(holder.stdout, 'data')
      const { rm } = fs.promises
      t.mock.method(fs.promises, 'rm', (...a: Parameters<typeof rm>) => (setTimeout(() => holder.kill(), 150), rm(...a)))
    }

    const again = await k.post({ projectId: p.id, conversationId: 'conv-cut', text: 'primeiro' })
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.deepEqual([again.body.cwd, again.body.branch], [r.body.cwd, r.body.branch], 'same folder, same branch (no -2)')
    assert.equal(git(again.body.cwd, 'status', '--porcelain'), '', 'a whole checkout: nothing shows as deleted')
    assert.equal(fs.readFileSync(path.join(again.body.cwd, 'b.txt'), 'utf8').replace(/\r\n/g, '\n'), 'b\n')
    assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /locked/)
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/openwizard/').split('\n').length, 1)
  } finally {
    await k.h.close()
    rmTemp(repo)
  }
})

test('the other cut-off states: HEAD 0000000 with a .git that points nowhere, a folder Git no longer lists', async () => {
  const k = await kit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' }, commit: true })
  const whole = async (r: { status: number; body: any }, first: { body: any }, what: string) => {
    assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`)
    assert.deepEqual([r.body.cwd, r.body.branch, r.body.base], [first.body.cwd, first.body.branch, first.body.base], `${what}: same folder, branch, base`)
    assert.equal(git(r.body.cwd, 'status', '--porcelain'), '', `${what}: a whole checkout`)
    assert.equal(git(r.body.cwd, 'ls-files').split('\n').length, 2)
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/openwizard/').split('\n').length, 1, `${what}: no -2 branch`)
  }
  try {
    const p = k.project(repo, 'p-cut2', 'Cut')
    const first = await k.post({ projectId: p.id, conversationId: 'conv-zero', text: 'primeiro' })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    // (a) Still registered and unlocked, but its admin folder half gone: Git lists HEAD 0000000, the .git file is dangling.
    fs.rmSync(path.join(git(first.body.cwd, 'rev-parse', '--absolute-git-dir'), 'commondir'))
    fs.rmSync(path.join(first.body.cwd, 'b.txt'))
    assert.match(git(repo, 'worktree', 'list', '--porcelain'), /HEAD 0{40}\nbranch refs\/heads\/openwizard\/primeiro/)
    await whole(await k.post({ projectId: p.id, conversationId: 'conv-zero', text: 'primeiro' }), first, 'zero HEAD')
    // (b) The folder stays on disk but Git no longer lists it (its admin folder is gone); the branch is left at HEAD.
    fs.rmSync(git(first.body.cwd, 'rev-parse', '--absolute-git-dir'), { recursive: true })
    fs.rmSync(path.join(first.body.cwd, 'b.txt'))
    assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /conv-zero/)
    await whole(await k.post({ projectId: p.id, conversationId: 'conv-zero', text: 'primeiro' }), first, 'unlisted folder')
    // (c) Registered, unlocked, HEAD fine, but no index: the checkout never finished (every file would show as deleted).
    fs.rmSync(path.join(git(first.body.cwd, 'rev-parse', '--absolute-git-dir'), 'index'))
    fs.rmSync(path.join(first.body.cwd, 'b.txt'))
    assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /locked/)
    await whole(await k.post({ projectId: p.id, conversationId: 'conv-zero', text: 'primeiro' }), first, 'no index')

    // Once the conversation exists its folder is never deleted, broken or not: Git's refusal comes back instead.
    const id = k.h.conv(repo)
    const mine = await k.post({ projectId: p.id, conversationId: id, text: 'segundo' })
    assert.equal(mine.status, 200, JSON.stringify(mine.body))
    fs.writeFileSync(path.join(mine.body.cwd, 'work.txt'), 'the agent work\n')
    fs.rmSync(path.join(git(mine.body.cwd, 'rev-parse', '--absolute-git-dir'), 'commondir'))
    assert.equal((await k.post({ projectId: p.id, conversationId: id, text: 'segundo' })).status, 409)
    assert.equal(fs.readFileSync(path.join(mine.body.cwd, 'work.txt'), 'utf8'), 'the agent work\n')
  } finally {
    await k.h.close()
    rmTemp(repo)
  }
})

test('a copy taken back goes whole, also when Git holds on to it; its branch goes only with it', async () => {
  const k = await kit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  try {
    const p = k.project(repo, 'proj-discard1', 'Site')
    const { cwd, branch, made } = (await k.post({ projectId: p.id, conversationId: 'conv-00000009', text: 'um' })).body
    git(repo, 'worktree', 'lock', cwd)
    await discard(k.ctx, repo, cwd, branch, made)
    assert.equal(fs.existsSync(cwd), false)
    assert.doesNotMatch(git(repo, 'worktree', 'list'), /um/)
    assert.equal(git(repo, 'branch', '--list', branch), '')
    await discard(k.ctx, repo, repo, 'x')
    assert.ok(fs.existsSync(path.join(repo, 'a.txt')), 'only ever a copy of ours')
  } finally {
    await k.h.close()
    rmTemp(repo)
  }
})

test('a new worktree runs no filter or hook the repository itself names; one the person set for the computer still runs', async () => {
  const k = await kit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n', '.gitattributes': '*.txt filter=own\n' }, commit: true })
  const globalConfig = gitEnv.GIT_CONFIG_GLOBAL!
  try {
    const p = k.project(repo, 'proj-filter01', 'Zip'), t = trap(repo)
    git(repo, 'config', 'filter.own.smudge', t.cmd)
    git(repo, 'config', 'filter.own.required', 'true')
    git(repo, 'config', 'hook.x.command', t.cmd)
    for (const e of ['post-checkout', 'reference-transaction', 'post-index-change']) git(repo, 'config', '--add', 'hook.x.event', e)
    const r = await k.post({ projectId: p.id, conversationId: 'conv-00000001', text: 'um' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(t.ran(), false)
    assert.equal(fs.readFileSync(path.join(r.body.cwd, 'a.txt'), 'utf8').trim(), 'a')
    git(repo, 'config', '--remove-section', 'filter.own')
    // A name that is not UTF-8, and settings that wake up only in the new copy.
    const file = path.join(repo, '.git', 'config'), clean = fs.readFileSync(file), only = path.join(path.dirname(repo), 'only.inc')
    fs.writeFileSync(only, `[filter "own"]\n\tsmudge = "${t.cmd}"\n`)
    const odd = Buffer.concat([Buffer.from('[filter "'), Buffer.from([0xff]), Buffer.from(`"]\n\tsmudge = "${t.cmd}"\n`)])
    for (const more of [odd, ...['onbranch:**', 'gitdir:**/worktrees/**', 'worktree:**'].map((x) => Buffer.from(`[includeIf "${x}"]\n\tpath = ../../only.inc\n`))]) {
      fs.writeFileSync(file, Buffer.concat([clean, more]))
      const no = await k.post({ projectId: p.id, conversationId: 'conv-00000003', text: 'tres' })
      assert.deepEqual([no.status, no.body.error], [409, more === odd ? 'no_commits' : 'repo_programs'], more.toString())
      assert.equal(t.ran(), false, more.toString())
    }
    fs.writeFileSync(file, clean)
    fs.writeFileSync(globalConfig, `[filter "own"]\n\tsmudge = "${t.cmd}"\n`)
    assert.equal((await k.post({ projectId: p.id, conversationId: 'conv-00000002', text: 'dois' })).status, 200)
    assert.equal(t.ran(), true)
  } finally {
    fs.writeFileSync(globalConfig, '')
    await k.h.close()
    rmTemp(repo)
  }
})

test('worktree list parsing', () => {
  const m = listWorktrees('worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/x\nHEAD def\ndetached\nlocked initializing\n\nworktree /b\nbare\nlocked\n')
  assert.equal(m.size, 3)
  assert.deepEqual([...m.values()], [{ branch: 'main', head: 'abc', locked: null }, { branch: null, head: 'def', locked: 'initializing' },
    { branch: null, head: null, locked: '' }])
})

const setPrefs = (k: Awaited<ReturnType<typeof kit>>, prefs: Record<string, boolean | string>) =>
  k.h.db.prepare(`INSERT INTO kv (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({ prefs }))

test('"start from the origin": only when chosen; the fetched remote tip is the start point, unpushed commits stay behind', async () => {
  const k = await kit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  try {
    const origin = bareOrigin(repo)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    const pushed = git(repo, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(repo, 'b.txt'), 'local only\n')
    git(repo, 'add', '.')
    commit(repo, 'unpushed')
    const p = k.project(repo, 'proj-origin01', 'Origem')
    const plain = await k.post({ projectId: p.id, conversationId: 'conv-00000001', text: 'um' })
    assert.equal(git(plain.body.cwd, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'HEAD'), 'default: the project HEAD')
    setPrefs(k, { newWorktreesStartFromOrigin: true })
    const r = await k.post({ projectId: p.id, conversationId: 'conv-00000002', text: 'dois' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(git(r.body.cwd, 'rev-parse', 'HEAD'), pushed)
    assert.equal(r.body.base, `origin/main@${pushed.slice(0, 7)}`)
    assert.equal(fs.existsSync(path.join(r.body.cwd, 'b.txt')), false)
    // The setting fetches by itself: no program the repository names. A choice made for this one chat is the person's.
    const t = trap(repo)
    git(repo, 'config', 'remote.origin.uploadpack', t.end)
    const named = await k.post({ projectId: p.id, conversationId: 'conv-00000004', text: 'quatro' })
    assert.equal(git(named.body.cwd, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'HEAD'))
    assert.equal(t.ran(), false)
    await k.post({ projectId: p.id, conversationId: 'conv-00000005', text: 'cinco', fromOrigin: true })
    assert.equal(t.ran(), true)
    git(repo, 'config', '--unset', 'remote.origin.uploadpack')
    git(repo, 'remote', 'set-url', 'origin', path.join(path.dirname(origin), 'gone.git'))
    const off = await k.post({ projectId: p.id, conversationId: 'conv-00000003', text: 'tres' })
    assert.equal(git(off.body.cwd, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'HEAD'), 'a failed fetch falls back to HEAD')
  } finally {
    await k.h.close()
    rmTemp(repo)
  }
})

test('submodules of a new worktree follow the setting: recursive by default, none leaves them empty', async () => {
  const k = await kit()
  const sub = tempRepo({ files: { 's.txt': 's\n' }, commit: true })
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  // Git refuses local-path submodules unless told otherwise: the test's isolated global config says so, then is emptied again.
  const globalConfig = gitEnv.GIT_CONFIG_GLOBAL!
  fs.writeFileSync(globalConfig, '[protocol "file"]\n\tallow = always\n')
  try {
    git(repo, 'submodule', 'add', '-q', sub, 'lib')
    commit(repo, 'with submodule')
    const p = k.project(repo, 'proj-submod01', 'Sub')
    const on = await k.post({ projectId: p.id, conversationId: 'conv-00000001', text: 'um' })
    assert.equal(fs.existsSync(path.join(on.body.cwd, 'lib', 's.txt')), true)
    const t = trap(repo)
    git(repo, 'config', 'submodule.lib.update', `!${t.end}`)
    const named = await k.post({ projectId: p.id, conversationId: 'conv-00000003', text: 'tres' })
    assert.equal(named.status, 200)
    assert.equal(t.ran(), false, 'a program the repository names to update it')
    git(repo, 'config', '--unset', 'submodule.lib.update')
    git(repo, 'config', 'remote.origin.uploadpack', t.end)
    const netNamed = await k.post({ projectId: p.id, conversationId: 'conv-00000004', text: 'quatro' })
    assert.equal(netNamed.status, 200)
    assert.equal(t.ran(), false, 'a network program the repository names during submodule update')
    assert.equal(fs.existsSync(path.join(netNamed.body.cwd, 'lib', 's.txt')), false)
    git(repo, 'config', '--unset', 'remote.origin.uploadpack')
    // A clean superproject with a hostile submodule config under .git/modules/lib/config must not run it either.
    git(path.join(repo, '.git', 'modules', 'lib'), 'config', 'filter.evil.smudge', t.cmd)
    const subNamed = await k.post({ projectId: p.id, conversationId: 'conv-00000005', text: 'cinco' })
    assert.equal(subNamed.status, 200)
    assert.equal(t.ran(), false, 'a filter named inside .git/modules/lib/config')
    assert.equal(fs.existsSync(path.join(subNamed.body.cwd, 'lib', 's.txt')), false)
    git(path.join(repo, '.git', 'modules', 'lib'), 'config', '--remove-section', 'filter.evil')
    setPrefs(k, { worktreeSubmodules: 'none' })
    const off = await k.post({ projectId: p.id, conversationId: 'conv-00000002', text: 'dois' })
    assert.equal(fs.existsSync(path.join(off.body.cwd, 'lib', 's.txt')), false)
  } finally {
    fs.writeFileSync(globalConfig, '')
    await k.h.close()
    rmTemp(repo)
    rmTemp(sub)
  }
})

test('submodules from a folder: an old Git gets the default of the new ones, and what the person allowed for the whole computer goes on', async () => {
  const sub = tempRepo({ files: { 's.txt': 's\n' }, commit: true })
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  // Before 2.38.1 a folder was allowed unless a setting said otherwise: the first -c is the weakest, as a default is.
  const old = path.join(path.dirname(repo), 'old-git.cjs')
  fs.writeFileSync(old, `const r = require('node:child_process').spawnSync('git', ['-c', 'protocol.file.allow=always', ...process.argv.slice(2)], { stdio: 'inherit' }); process.exit(r.status ?? 1)`)
  const globalConfig = gitEnv.GIT_CONFIG_GLOBAL!
  const allow = '[protocol "file"]\n\tallow = always\n'
  const filled = async (gitBin: { command: string; args: string[] } | undefined, config: string) => {
    fs.writeFileSync(globalConfig, config)
    const k = await kit({ gitBin })
    try {
      const r = await k.post({ projectId: k.project(repo, 'proj-submod02', 'Sub').id, conversationId: `conv-${randomUUID()}`, text: 'um' })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      return fs.existsSync(path.join(r.body.cwd, 'lib', 's.txt'))
    } finally {
      await k.h.close()
    }
  }
  try {
    fs.writeFileSync(globalConfig, allow)
    git(repo, 'submodule', 'add', '-q', sub, 'lib')
    commit(repo, 'with submodule')
    const before = { command: process.execPath, args: [old] }
    assert.deepEqual([await filled(undefined, ''), await filled(before, '')], [false, false])
    assert.deepEqual([await filled(undefined, allow), await filled(before, allow), await filled(undefined, '[protocol]\n\tallow = always\n')], [true, true, true])
  } finally {
    fs.writeFileSync(globalConfig, '')
    rmTemp(repo)
    rmTemp(sub)
  }
})

test('a worktree can start from a picked branch, and a bad or unknown base is refused before anything is made', async () => {
  const k = await kit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  try {
    git(repo, 'branch', 'dev')
    git(repo, 'checkout', '-q', 'dev')
    fs.writeFileSync(path.join(repo, 'dev.txt'), 'on dev\n')
    git(repo, 'add', 'dev.txt')
    commit(repo, 'dev')
    git(repo, 'checkout', '-q', 'main')
    const p = k.project(repo, 'proj-87654321', 'Site')
    const r = await k.post({ projectId: p.id, conversationId: 'conv-from-dev', text: 'a ideia', base: 'dev' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.ok(r.body.base.startsWith('dev@'), r.body.base)
    assert.equal(fs.readFileSync(path.join(r.body.cwd, 'dev.txt'), 'utf8'), 'on dev\n', 'it starts from dev, not from the checked-out main')
    assert.equal(git(repo, 'branch', '--show-current'), 'main', 'the project stays where it was')
    assert.equal((await k.post({ projectId: p.id, conversationId: 'conv-bad', text: 'x', base: '--help' })).status, 400)
    assert.equal((await k.post({ projectId: p.id, conversationId: 'conv-gone', text: 'x', base: 'nope' })).body.error, 'branch_unknown')
    assert.ok(!fs.existsSync(worktreeDir(k.ctx.dirs.worktrees, { id: p.id, name: p.name } as never, 'conv-gone')), 'nothing was made for the refused one')
  } finally {
    await k.h.close()
    rmTemp(repo)
  }
})

test('branch naming: static keeps the short name, semantic and custom let the model name it (with the instructions), a silent model falls back', async () => {
  const k = await kit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true })
  try {
    const p = k.project(repo, 'proj-names001', 'Nomes')
    const asked: string[] = []
    let answer: string | null = 'Fix Login Redirect!'
    const ctx = k.ctx as RouteCtx & { write?: (prompt: string) => Promise<string | null> }
    ctx.write = async (prompt) => (asked.push(prompt), answer)
    setPrefs(k, { branchNamingMode: 'static' })
    assert.equal((await k.post({ projectId: p.id, conversationId: 'conv-n0000001', text: 'Corrige o login' })).body.branch, 'openwizard/corrige-o-login')
    assert.equal(asked.length, 0, 'static never asks')
    setPrefs(k, { branchNamingMode: 'semantic' })
    assert.equal((await k.post({ projectId: p.id, conversationId: 'conv-n0000002', text: 'Corrige o login' })).body.branch, 'openwizard/fix-login-redirect')
    setPrefs(k, { branchNamingMode: 'custom', branchNameInstructions: 'use ticket numbers' })
    assert.equal((await k.post({ projectId: p.id, conversationId: 'conv-n0000003', text: 'Corrige o login' })).body.branch, 'openwizard/fix-login-redirect-2')
    assert.match(asked.at(-1)!, /use ticket numbers/)
    answer = null
    assert.equal((await k.post({ projectId: p.id, conversationId: 'conv-n0000004', text: 'Corrige o login' })).body.branch, 'openwizard/corrige-o-login-2', 'no answer: the static name')
  } finally {
    await k.h.close()
    rmTemp(repo)
  }
})
