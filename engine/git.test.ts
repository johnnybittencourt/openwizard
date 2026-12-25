// Git of the chat: status, commit, push and PR through the real routes, in temp repos with an isolated Git config, a
// local bare origin and a fake gh. Never the network, never the person's repos or config.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { nextAction } from '../shared/chat/gitaction.js'
import { createActions } from './actions.js'
import { HttpError, readJson, type Route, type RouteCtx, type RouteOut } from './api.js'
import { classifyPush, fetchKey, gitRoutes, githubRepo, linesOf, okPath, gitOut, parseGitVersion, parseStatus, prCreateArgs, prForm, rootKey } from './git.js'
import { fileIndex } from './fileIndex.js'
import { mrUrl } from './glab.js'
import { assertGitStateEqual, bareOrigin, commit, cpHarness, git, gitRaw, ID, rmTemp, snapshotGitState, tempRepo, trap, write } from './gitkit.js'
import type { Bin, GitView } from './model.js'
import { glabBin, tempDir } from './testkit.js'
import { worktreeRoutes } from './worktree.js'

const FAKE_GH = fileURLToPath(new URL('../../engine/testbin/fake-gh.mjs', import.meta.url))
const IDENTITY = { 'user.name': 'Test', 'user.email': 'test@example.invalid', 'commit.gpgsign': 'false' }

/** A fake gh: argv log + state in its own folder. */
function fakeGh(dir: string, state?: object): { bin: Bin; calls(): { argv: string[]; prompt: string | null }[] } {
  fs.mkdirSync(dir, { recursive: true })
  if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
  const log = path.join(dir, 'argv.jsonl')
  return { bin: { command: process.execPath, args: [FAKE_GH], env: { OPENWIZARD_FAKE_GH_DIR: dir } },
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) }
}

/** The real store and Git runner (gitkit harness) behind the routes; time moves 10 s per read so caches never hide a change. */
async function routeKit(o: { gh?: Bin | null } = {}) {
  const h = await cpHarness()
  let t = Date.now()
  const ctx = { db: h.db, engine: null as never, now: () => (t += 10_000), git: h.git, cp: h.cp, rewinder: h.rewinder,
    actions: createActions({ db: h.db, facts: { action: () => {} } }), bins: { gh: o.gh ?? null },
    dirs: { data: h.dirs.data, chats: h.dirs.chats, worktrees: h.dirs.worktrees } } satisfies RouteCtx
  const routes: Route[] = [...gitRoutes, ...worktreeRoutes]
  async function call(method: 'GET' | 'POST', p: string, body?: unknown): Promise<RouteOut & { body: any }> {
    const url = new URL(`http://127.0.0.1${p}`)
    for (const r of routes) {
      const m = r.method === method ? r.path.exec(url.pathname) : null
      if (!m) continue
      const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
        { headers: { 'content-type': 'application/json' } }) as never
      try {
        return (await r.run(ctx, req, url, m, method === 'POST' ? await readJson(req) : undefined)) as RouteOut & { body: any }
      } catch (e) {
        if (e instanceof HttpError) return { status: e.status, body: { error: e.code } }
        throw e
      }
    }
    throw new Error(`no route ${method} ${p}`)
  }
  return { h, ctx, call, close: () => h.close() }
}

async function withRepo(o: { files?: Record<string, string>; config?: Record<string, string>; gh?: Bin | null } | undefined,
  fn: (k: Awaited<ReturnType<typeof routeKit>> & { repo: string; conv: string; view(): Promise<GitView> }) => Promise<void>) {
  const repo = tempRepo({ files: o?.files ?? { 'a.txt': 'a\n', 'b.txt': 'b\n' }, commit: true, config: o?.config ?? IDENTITY })
  const k = await routeKit({ gh: o?.gh })
  try {
    const conv = k.h.conv(repo)
    const view = async () => {
      const r = await k.call('GET', `/api/conversations/${conv}/git`)
      assert.equal(r.status, 200)
      return r.body as GitView
    }
    await fn({ ...k, repo, conv, view })
  } finally {
    await k.close()
    rmTemp(repo)
  }
}

test('git version: parsed from the CLI and served for Settings → Controle de versão', async () => {
  assert.equal(parseGitVersion('git version 2.56.1.windows.2\n'), '2.56.1.windows.2')
  assert.equal(parseGitVersion('git version 2.45.0'), '2.45.0')
  assert.equal(parseGitVersion('not git'), null)
  const k = await routeKit()
  try {
    const r = await k.call('GET', '/api/git/version')
    assert.equal(r.status, 200)
    assert.match(String(r.body.version), /^\d+\.\d+/)
  } finally {
    await k.close()
  }
})

test('status: branch, counts and the next step of a repo with changes; GET writes nothing', async () => {
  await withRepo(undefined, async ({ repo, view }) => {
    write(repo, 'a.txt', 'a\nmore\n')
    write(repo, 'new.txt', 'n\n')
    const before = snapshotGitState(repo)
    const v = await view()
    assert.equal(v.repo, true)
    assert.equal(v.branch, 'main')
    assert.equal(v.files, 2, 'one changed + one untracked')
    assert.deepEqual([v.added, v.removed], [2, 0], 'the untracked file counts too, as in Mudanças')
    assert.deepEqual([v.remote, v.github, v.upstream, v.op, v.busy, v.agentBusy], [false, false, null, null, false, false])
    assert.deepEqual(nextAction(v), { action: 'commit' })
    assertGitStateEqual(before, snapshotGitState(repo))
  })
})

test('commit: only the chosen paths (new, changed, deleted, odd names); what the person staged stays staged', async () => {
  await withRepo({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n', 'gone.txt': 'g\n' } }, async ({ repo, conv, call, view }) => {
    write(repo, 'a.txt', 'a2\n')
    write(repo, 'b.txt', 'b2\n')
    write(repo, '[ab] c.txt', 'literal\n')
    write(repo, 'a c.txt', 'a glob [ab] would take me too\n')
    write(repo, 'newdir/x.txt', 'x\n') // Git lists it as "newdir/"
    fs.rmSync(path.join(repo, 'gone.txt'))
    git(repo, 'add', 'b.txt') // the person's own staging
    const r = await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt', '[ab] c.txt', 'gone.txt', 'newdir/'], message: 'Atualiza a.txt' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.sha, git(repo, 'rev-parse', 'HEAD'))
    assert.equal(git(repo, 'log', '-1', '--format=%s'), 'Atualiza a.txt')
    assert.deepEqual(git(repo, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort(), ['A\t[ab] c.txt', 'A\tnewdir/x.txt', 'D\tgone.txt', 'M\ta.txt'])
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'b.txt', 'b.txt still staged, not committed')
    assert.equal(git(repo, 'status', '--porcelain', '--', 'a c.txt'), '?? "a c.txt"', 'names are literal, never patterns')
    assert.equal((await view()).files, 2)
  })
})

test('the commit dialog list: every uncommitted path, with this conversation\'s files marked', async () => {
  await withRepo({ files: { 'a.txt': 'a\n', 'old.txt': 'o\n', 'gone.txt': 'g\n' } }, async ({ h, repo, conv, call }) => {
    write(repo, 'a.txt', 'a\nb\n')
    git(repo, 'mv', 'old.txt', 'new.txt')
    fs.rmSync(path.join(repo, 'gone.txt'))
    write(repo, 'mine.txt', 'm\n')
    const { turnId } = h.start(conv)
    h.end(turnId)
    for (const p of ['mine.txt', 'a.txt']) h.db.prepare(`INSERT INTO turn_files (turn_id, path, status) VALUES (?, ?, 'M')`).run(turnId, p)
    const r = await call('GET', `/api/conversations/${conv}/git?files=1`)
    assert.equal(r.status, 200)
    const by = Object.fromEntries((r.body.changes as { path: string }[]).map((x) => [x.path, x]))
    assert.deepEqual(by['a.txt'], { path: 'a.txt', status: 'M', added: 1, removed: 0, mine: true })
    assert.deepEqual(by['new.txt'], { path: 'new.txt', oldPath: 'old.txt', status: 'R', added: 0, removed: 0, mine: false })
    assert.deepEqual(by['gone.txt'], { path: 'gone.txt', status: 'D', added: 0, removed: 1, mine: false })
    assert.deepEqual(by['mine.txt'], { path: 'mine.txt', status: 'A', added: 1, removed: 0, mine: true })
    assert.equal(r.body.files, 4)
    assert.equal((await call('GET', `/api/conversations/${conv}/git`)).body.changes, undefined, 'only on ?files=1')
  })
})

test('the commit dialog list: a new folder shows its files, this conversation\'s ones marked; committing one leaves the others', async () => {
  await withRepo(undefined, async ({ h, repo, conv, call, view }) => {
    write(repo, 'newdir/x.txt', 'x\n')
    write(repo, 'newdir/person.txt', 'p\n')
    const { turnId } = h.start(conv)
    h.end(turnId)
    h.db.prepare(`INSERT INTO turn_files (turn_id, path, status) VALUES (?, 'newdir/x.txt', 'A')`).run(turnId)
    const files = async () => ((await call('GET', `/api/conversations/${conv}/git?files=1`)).body.changes as { path: string; mine: boolean; added: number }[]).map((x) => [x.path, x.mine, x.added])
    assert.deepEqual(await files(), [['newdir/person.txt', false, 1], ['newdir/x.txt', true, 1]])
    assert.equal((await view()).files, 1, 'the chip still counts the folder once')
    const r = await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['newdir/x.txt'], message: 'x' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(git(repo, 'show', '--name-status', '--format=', 'HEAD'), 'A\tnewdir/x.txt')
    assert.equal(git(repo, 'status', '--porcelain'), '?? newdir/person.txt')
    git(repo, 'config', 'status.showUntrackedFiles', 'no')
    assert.deepEqual(await files(), [], 'someone who hides untracked files keeps them hidden')
    git(repo, 'config', '--unset', 'status.showUntrackedFiles')
    for (let i = 0; i < 2_001; i++) write(repo, `many/${i}`, '')
    assert.deepEqual((await files()).map((x) => x[0]), ['many/', 'newdir/person.txt'], 'too many to list: the folder as one row')
  })
})

test('a filter named by the repository itself: looking never runs it, a commit still stores what it makes', async () => {
  await withRepo(undefined, async ({ h, repo, conv, call, view }) => {
    const marker = path.join(h.dirs.data, 'ran'), js = path.join(h.dirs.data, 'filter.js')
    fs.writeFileSync(js, `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x');process.stdin.on('data',c=>process.stdout.write('SEALED:'+c))`)
    const cmd = [process.execPath, js].map((p) => `"${p.replace(/\\/g, '/')}"`).join(' ')
    git(repo, 'config', 'filter.own.clean', cmd)
    git(repo, 'config', 'filter.own.required', 'true')
    git(repo, 'config', 'diff.own.textconv', cmd)
    write(repo, '.gitattributes', '*.txt filter=own diff=own\n')
    write(repo, 'a.txt', 'secret\n')
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(path.join(repo, 'b.txt'), later, later) // a copied folder: every file is read again
    const seen = await view()
    write(repo, 'new/x.txt', 'x\n')
    await call('GET', `/api/conversations/${conv}/git?files=1`)
    fs.rmSync(path.join(repo, 'new'), { recursive: true })
    assert.equal(fs.existsSync(marker), false, 'the view ran it')
    assert.equal(seen.files, 2)
    await call('POST', `/api/conversations/${conv}/git/write`, { kind: 'commit' })
    assert.equal((await call('POST', `/api/conversations/${conv}/git/pr-draft`, {})).status, 200)
    assert.equal(fs.existsSync(marker), false, 'the text of a commit or pull request ran it')
    assert.ok((await fileIndex(repo, { git: h.git, fresh: true })).files.includes('a.txt'))
    assert.equal(fs.existsSync(marker), false, 'the file search ran it')
    const turn = h.start(conv)
    await h.cp.beforeTurn(turn.turnId)
    h.end(turn.turnId)
    await h.cp.afterTurn(turn.turnId)
    assert.equal(h.cpOf(turn.turnId)!.state, 'ok')
    assert.equal(fs.existsSync(marker), false, 'the restore point ran it')
    const r = await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt'], message: 'Seal' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(git(repo, 'show', 'HEAD:a.txt').trim(), 'SEALED:secret')
  })
})

test("a filter named by a repository inside the repository: neither runs it, and a restore point still records where that one is", async () => {
  await withRepo(undefined, async ({ h, repo, conv, view }) => {
    const marker = path.join(h.dirs.data, 'ran'), js = path.join(h.dirs.data, 'filter.js'), sub = path.join(repo, 'sub')
    fs.writeFileSync(js, `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x');process.stdin.pipe(process.stdout)`)
    write(sub, 'a.txt', 'one\n')
    write(sub, '.gitattributes', '*.txt filter=own\n')
    git(sub, 'init', '-q')
    for (const [k, v] of Object.entries(IDENTITY)) git(sub, 'config', k, v)
    git(sub, 'add', '.')
    git(sub, 'commit', '-q', '-m', 'one')
    git(sub, 'config', 'filter.own.clean', [process.execPath, js].map((p) => `"${p.replace(/\\/g, '/')}"`).join(' '))
    git(repo, 'add', 'sub')
    git(repo, 'commit', '-q', '-m', 'sub')
    const point = async () => {
      const turn = h.start(conv)
      await h.cp.beforeTurn(turn.turnId)
      h.end(turn.turnId)
      await h.cp.afterTurn(turn.turnId)
      return git(repo, 'ls-tree', h.cpOf(turn.turnId)!.after!, 'sub').split(/\s/)[2]
    }
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(path.join(sub, 'a.txt'), later, later)
    write(repo, 'b.txt', 'changed\n')
    assert.equal((await view()).files, 1)
    assert.equal(fs.existsSync(marker), false, 'the view ran it')
    const first = git(sub, 'rev-parse', 'HEAD').trim()
    assert.equal(await point(), first)
    assert.equal(fs.existsSync(marker), false, 'the restore point ran it')
    git(sub, 'commit', '-q', '--allow-empty', '-m', 'two')
    fs.rmSync(marker, { force: true })
    assert.notEqual(git(sub, 'rev-parse', 'HEAD').trim(), first)
    assert.equal(await point(), git(sub, 'rev-parse', 'HEAD').trim())
    assert.equal(fs.existsSync(marker), false, 'the restore point ran it')
  })
})

test('reading a repository that lacks an object, has a signed commit or a hook in its config runs no program it names', async () => {
  await withRepo(undefined, async ({ h, repo, conv, call, view }) => {
    const t = trap(repo)
    const gpg = path.join(path.dirname(repo), 'gpg.sh').replace(/\\/g, '/')
    fs.writeFileSync(gpg, `#!/bin/sh\n${t.cmd}\n`, { mode: 0o755 })
    const signed = gitRaw(repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], git(repo, 'cat-file', 'commit', 'HEAD')
      .replace(/^committer .*$/m, '$&\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----') + '\n').out.toString().trim()
    git(repo, 'update-ref', 'HEAD', signed)
    git(repo, 'config', 'log.showSignature', 'true')
    git(repo, 'config', 'gpg.program', gpg)
    git(repo, 'config', 'hook.x.command', t.cmd)
    git(repo, 'config', 'hook.x.event', 'reference-transaction')
    write(repo, 'a.txt', 'more\n')
    const log = await gitOut({ git: h.git }, repo, ['log', '-n', '1', '--format=%s'])
    assert.equal(log.out.trim(), 'init')
    assert.equal(t.ran(), false, 'the signature check')
    const turn = h.start(conv)
    await h.cp.beforeTurn(turn.turnId)
    h.end(turn.turnId)
    await h.cp.afterTurn(turn.turnId)
    assert.equal(h.cpOf(turn.turnId)!.state, 'ok')
    assert.equal(t.ran(), false, 'the hook, on a restore point')

    git(repo, 'remote', 'add', 'origin', repo)
    for (const [k, v] of [['core.repositoryFormatVersion', '1'], ['extensions.partialClone', 'origin'], ['remote.origin.promisor', 'true'], ['remote.origin.uploadpack', t.end]]) git(repo, 'config', k!, v!)
    fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), `${'12'.repeat(20)}\n`)
    await view()
    await call('POST', `/api/conversations/${conv}/git/write`, { kind: 'commit' })
    assert.equal(t.ran(), false, 'the missing object was asked for')
    // Git stops at the NUL and opens g; read any other way it would be the harmless config beside it.
    const at = path.join(repo, '.git'), aside = path.join(repo, 'g')
    fs.copyFileSync(path.join(at, 'HEAD'), path.join(repo, 'HEAD'))
    fs.writeFileSync(path.join(repo, 'config'), '[core]\n\tbare = false\n')
    fs.renameSync(at, aside)
    fs.writeFileSync(at, 'gitdir: g\0x')
    await view()
    assert.equal(t.ran(), false, 'a .git only Git reads right')
  })
})

test('the diff of a repository inside the repository runs no program that one names', async () => {
  await withRepo(undefined, async ({ h, repo }) => {
    const t = trap(repo), sub = path.join(repo, 'sub')
    fs.mkdirSync(sub)
    git(sub, 'init', '-q')
    write(sub, 'f.txt', '1\n')
    commit(sub, 'one')
    commit(repo, 'with it')
    write(sub, 'f.txt', '2\n')
    commit(sub, 'two')
    git(sub, 'config', 'diff.external', t.cmd)
    git(repo, 'config', 'diff.submodule', 'diff')
    const out = await gitOut({ git: h.git }, repo, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', 'sub'])
    assert.match(out.out, /Subproject commit/)
    assert.equal(t.ran(), false)
    gitRaw(repo, ['diff', '--no-ext-diff', 'HEAD', '--', 'sub'])
    assert.equal(t.ran(), true, 'the trap does work')
  })
})

test("a folder's .git that comes to point elsewhere: the filters of the new place do not run either", async () => {
  await withRepo({ files: { 'a.txt': 'a\n', '.gitattributes': '*.txt filter=own\n' } }, async ({ repo, view }) => {
    const t = trap(repo), at = path.join(repo, '.git')
    fs.cpSync(at, path.join(repo, 'g2'), { recursive: true })
    git(repo, `--git-dir=${path.join(repo, 'g2')}`, 'config', 'filter.own.clean', t.cmd)
    fs.renameSync(at, path.join(repo, 'g1'))
    fs.writeFileSync(at, 'gitdir: g1\n')
    await view()
    fs.writeFileSync(at, 'gitdir: g2\n')
    write(repo, 'a.txt', 'b\n')
    await view()
    assert.equal(t.ran(), false)
    gitRaw(repo, ['status'])
    assert.equal(t.ran(), true, 'the trap does work')
  })
})

test('commit refuses bad input and paths outside the root before touching anything', async () => {
  await withRepo(undefined, async ({ repo, conv, call }) => {
    write(repo, 'a.txt', 'x\n')
    const before = snapshotGitState(repo)
    for (const p of ['../a.txt', '/etc/passwd', 'C:/x.txt', 'C:\\x.txt', 'a/../../b', '', 'a\0b'])
      assert.equal((await call('POST', `/api/conversations/${conv}/git/commit`, { paths: [p], message: 'm' })).body.error, 'bad_path', p)
    assert.equal((await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt'], message: '  ' })).body.error, 'bad_request')
    assert.equal((await call('POST', `/api/conversations/${conv}/git/commit`, { paths: [], message: 'm' })).body.error, 'bad_request')
    assert.equal((await call('POST', '/api/conversations/nope/git/commit', { paths: ['a.txt'], message: 'm' })).status, 404)
    assertGitStateEqual(before, snapshotGitState(repo))
    assert.ok(okPath('src/a b/[c].ts') && okPath('src/') && !okPath('..') && !okPath('a//b') && !okPath('/'))
  })
})

test('commit without a Git identity says no_identity (the UI shows the command to type)', async () => {
  await withRepo({ config: { 'user.useConfigOnly': 'true', 'commit.gpgsign': 'false' } }, async ({ repo, conv, call }) => {
    write(repo, 'a.txt', 'x\n')
    const head = git(repo, 'rev-parse', 'HEAD')
    const r = await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt'], message: 'm' })
    assert.deepEqual([r.status, r.body], [409, { error: 'no_identity' }])
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head)
  })
})

test('a failed commit leaves the index as the person had it (partial staging kept, nothing new staged)', async () => {
  // Signing on with a signer that cannot run: the commit fails after the paths were prepared.
  const config = { ...IDENTITY, 'commit.gpgsign': 'true', 'gpg.program': 'openwizard-no-such-gpg', 'core.autocrlf': 'false' }
  await withRepo({ files: { 'a.txt': 'l1\nl2\n' }, config }, async ({ repo, conv, call }) => {
    write(repo, 'a.txt', 'l1 CHANGED\nl2\n')
    git(repo, 'add', 'a.txt') // only line 1 staged by hand
    write(repo, 'a.txt', 'l1 CHANGED\nl2 CHANGED\n')
    write(repo, 'new.txt', 'n\n')
    write(repo, 'nd/x.txt', 'x\n')
    const head = git(repo, 'rev-parse', 'HEAD')
    const r = await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt', 'new.txt', 'nd/'], message: 'm' })
    assert.deepEqual([r.status, r.body], [409, { error: 'signing' }])
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head)
    assert.equal(git(repo, 'show', ':a.txt'), 'l1 CHANGED\nl2', 'the partial staging is still there')
    assert.deepEqual(git(repo, 'status', '--porcelain').split('\n'), ['MM a.txt', '?? nd/', '?? new.txt'])
    // The same commit with signing off: the chosen files, new ones included; the index then matches the commit.
    git(repo, 'config', 'commit.gpgsign', 'false')
    const ok = await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt', 'new.txt', 'nd/'], message: 'm' })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.deepEqual(git(repo, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort(), ['A\tnd/x.txt', 'A\tnew.txt', 'M\ta.txt'])
    assert.equal(git(repo, 'status', '--porcelain'), '')
  })
})

test('a merge in progress: op, in_progress, nothing written', async () => {
  await withRepo(undefined, async ({ repo, conv, call, view }) => {
    git(repo, 'checkout', '-q', '-b', 'side')
    write(repo, 'a.txt', 'side\n')
    commit(repo, 'side')
    git(repo, 'checkout', '-q', 'main')
    write(repo, 'a.txt', 'main\n')
    commit(repo, 'main')
    assert.notEqual(gitRaw(repo, [...ID, 'merge', 'side']).code, 0, 'conflict')
    const before = snapshotGitState(repo)
    const v = await view()
    assert.equal(v.op, 'merge')
    assert.deepEqual(nextAction(v), { action: null, reason: 'in_progress' })
    assert.equal((await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt'], message: 'm' })).body.error, 'in_progress')
    assert.equal((await call('POST', `/api/conversations/${conv}/git/push`, {})).body.error, 'in_progress')
    assertGitStateEqual(before, snapshotGitState(repo))
  })
})

test('push: -u origin HEAD without an upstream, then a plain push', async () => {
  await withRepo(undefined, async ({ repo, conv, call, view }) => {
    const origin = bareOrigin(repo)
    // main without upstream, origin has nothing: aheadDefault unknown -> push, but on the default branch it asks.
    let v = await view()
    assert.deepEqual([v.remote, v.upstream, v.defaultBranch, v.aheadDefault], [true, null, 'main', null], 'no origin/main yet: ahead of it unknown')
    git(repo, 'checkout', '-q', '-b', 'feat')
    write(repo, 'f.txt', 'f\n')
    commit(repo, 'feat')
    v = await view()
    assert.deepEqual(nextAction(v), { action: 'push' })
    let r = await call('POST', `/api/conversations/${conv}/git/push`, {})
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.upstream, 'origin/feat')
    assert.equal(git(origin, 'rev-parse', 'refs/heads/feat'), git(repo, 'rev-parse', 'HEAD'))
    v = await view()
    assert.deepEqual([v.upstream, v.ahead, v.behind], ['origin/feat', 0, 0])
    assert.deepEqual(nextAction(v), { action: null, reason: 'not_github' }, 'a local origin is not GitHub')
    write(repo, 'f.txt', 'f2\n')
    commit(repo, 'feat 2')
    assert.equal((await view()).ahead, 1)
    r = await call('POST', `/api/conversations/${conv}/git/push`, {})
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(git(origin, 'rev-parse', 'refs/heads/feat'), git(repo, 'rev-parse', 'HEAD'))
  })
})

test('push to the default branch asks first, then sets its upstream', async () => {
  await withRepo(undefined, async ({ repo, conv, call, view }) => {
    const origin = bareOrigin(repo)
    write(repo, 'm.txt', 'm\n')
    commit(repo, 'on main')
    let v = await view()
    assert.equal(v.defaultBranch, 'main')
    assert.equal(v.onDefault, true)
    assert.deepEqual(nextAction(v), { action: 'push' })
    const before = snapshotGitState(repo)
    let r = await call('POST', `/api/conversations/${conv}/git/push`, {})
    assert.deepEqual([r.status, r.body], [409, { error: 'confirm_default', branch: 'main' }])
    assertGitStateEqual(before, snapshotGitState(repo))
    assert.equal(gitRaw(origin, ['rev-parse', '-q', '--verify', 'refs/heads/main']).code, 1, 'nothing pushed')
    r = await call('POST', `/api/conversations/${conv}/git/push`, { confirmDefault: true })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), git(repo, 'rev-parse', 'HEAD'))
    v = await view()
    assert.deepEqual([v.upstream, v.aheadDefault], ['origin/main', 0])
    assert.deepEqual(nextAction(v), { action: null, reason: 'up_to_date' })
  })
})

test('push lands where Git would put it: a branch tracking main asks first; push.default never sends other branches', async () => {
  await withRepo(undefined, async ({ repo, conv, call, view }) => {
    const origin = bareOrigin(repo)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    const main0 = git(origin, 'rev-parse', 'main')
    // (a) feature made from origin/main tracks it; with push.default=upstream a plain push would go into main.
    git(repo, 'config', 'push.default', 'upstream')
    git(repo, 'checkout', '-q', '-b', 'feature', '--track', 'origin/main')
    write(repo, 'f.txt', 'feature work\n')
    commit(repo, 'feature work')
    const v = await view()
    assert.deepEqual([v.branch, v.upstream, v.onDefault], ['feature', 'origin/main', true], 'it pushes into main: treated as main')
    let r = await call('POST', `/api/conversations/${conv}/git/push`, {})
    assert.deepEqual([r.status, r.body], [409, { error: 'confirm_default', branch: 'main' }])
    assert.equal(git(origin, 'rev-parse', 'main'), main0, 'nothing pushed without the confirmation')
    r = await call('POST', `/api/conversations/${conv}/git/push`, { confirmDefault: true })
    assert.deepEqual([r.status, r.body], [200, { upstream: 'origin/main' }])
    assert.equal(git(origin, 'rev-parse', 'main'), git(repo, 'rev-parse', 'HEAD'))
    assert.equal(gitRaw(origin, ['rev-parse', '-q', '--verify', 'refs/heads/feature']).code, 1, 'no branch "feature" on the remote')

    // (b) push.default=matching: unpushed work on main must not go along with a new feature branch.
    git(repo, 'config', 'push.default', 'matching')
    git(repo, 'checkout', '-q', 'main')
    git(repo, 'merge', '-q', '--ff-only', 'feature')
    write(repo, 'm.txt', 'local main wip\n')
    commit(repo, 'local main wip, not meant to be pushed')
    const main1 = git(origin, 'rev-parse', 'main')
    git(repo, 'checkout', '-q', '-b', 'side')
    git(repo, 'reset', '-q', '--hard', 'HEAD~1')
    write(repo, 's.txt', 's\n')
    commit(repo, 'side')
    git(repo, 'push', '-q', '-u', 'origin', 'side')
    write(repo, 's.txt', 's2\n')
    commit(repo, 'side 2')
    r = await call('POST', `/api/conversations/${conv}/git/push`, {})
    assert.deepEqual([r.status, r.body], [200, { upstream: 'origin/side' }])
    assert.equal(git(origin, 'rev-parse', 'side'), git(repo, 'rev-parse', 'HEAD'))
    assert.equal(git(origin, 'rev-parse', 'main'), main1, 'main stayed where it was on the remote')
  })
})

test('push: a default branch with another name (no origin/HEAD copy, no main) is asked of the remote', async () => {
  await withRepo(undefined, async ({ repo, conv, call, view }) => {
    const origin = bareOrigin(repo)
    git(repo, 'branch', '-q', '-m', 'develop')
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/develop')
    git(repo, 'push', '-q', 'origin', 'develop:develop') // no upstream, no refs/remotes/origin/HEAD
    write(repo, 'd.txt', 'd\n')
    commit(repo, 'on develop')
    assert.equal((await view()).defaultBranch, null)
    const before = git(origin, 'rev-parse', 'develop')
    const r = await call('POST', `/api/conversations/${conv}/git/push`, {})
    assert.deepEqual([r.status, r.body], [409, { error: 'confirm_default', branch: 'develop' }])
    assert.equal(git(origin, 'rev-parse', 'develop'), before)
  })
})

test('LFS is seen in any attributes source, not only the root .gitattributes', async () => {
  await withRepo({ files: { 'a.txt': 'a\n', 'assets/.gitattributes': '*.bin filter=lfs diff=lfs merge=lfs -text\n', 'assets/big.bin': 'x\n' } },
    async ({ repo, conv, call, view }) => {
      bareOrigin(repo)
      git(repo, 'checkout', '-q', '-b', 'feat')
      assert.equal((await view()).lfs, true, 'a folder .gitattributes')
      assert.equal((await call('POST', `/api/conversations/${conv}/git/push`, {})).body.error, 'lfs')
      fs.rmSync(path.join(repo, 'assets', '.gitattributes'))
      commit(repo, 'no lfs rule')
      assert.equal((await view()).lfs, false)
      write(repo, '.git/info/attributes', 'assets/*.bin filter=lfs\n')
      assert.equal((await view()).lfs, true, 'info/attributes')
    })
})

test('push: an LFS repo is refused with its reason', async () => {
  // A file under an LFS rule is what makes it LFS (a rule nothing matches has nothing to upload).
  await withRepo({ files: { '.gitattributes': '*.bin filter=lfs diff=lfs merge=lfs -text\n', 'a.txt': 'a\n', 'big.bin': 'x\n' } }, async ({ repo, conv, call, view }) => {
    bareOrigin(repo)
    git(repo, 'checkout', '-q', '-b', 'feat')
    const v = await view()
    assert.equal(v.lfs, true)
    assert.deepEqual(nextAction(v), { action: null, reason: 'lfs' })
    assert.equal((await call('POST', `/api/conversations/${conv}/git/push`, {})).body.error, 'lfs')
  })
})

test('behind and diverged come from the remote-tracking branch; a rejected push is classified', async () => {
  await withRepo(undefined, async ({ repo, conv, call, view }) => {
    const origin = bareOrigin(repo)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    const other = path.join(path.dirname(repo), 'other')
    git(path.dirname(repo), 'clone', '-q', origin, other)
    write(other, 'o.txt', 'o\n')
    commit(other, 'other')
    git(other, 'push', '-q', 'origin', 'main')
    git(repo, 'fetch', '-q', 'origin') // local bare: no network
    let v = await view()
    assert.deepEqual([v.ahead, v.behind], [0, 1])
    assert.deepEqual(nextAction(v), { action: null, reason: 'behind' })
    write(repo, 'mine.txt', 'm\n')
    commit(repo, 'mine')
    v = await view()
    assert.deepEqual([v.ahead, v.behind], [1, 1])
    assert.deepEqual(nextAction(v), { action: null, reason: 'diverged' })
    const r = await call('POST', `/api/conversations/${conv}/git/push`, { confirmDefault: true })
    assert.equal(r.status, 409)
    assert.equal(r.body.error, 'rejected_non_ff', r.body.text)
  })
})

test('PR through gh: --repo from origin, prompts off, created once then reused; never the network', async () => {
  const dir = tempDir('fake-gh-')
  const gh = fakeGh(dir)
  await withRepo({ gh: gh.bin }, async ({ repo, conv, call, view }) => {
    // A GitHub origin that is never contacted: the remote-tracking refs are written by hand.
    git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/site.git')
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    git(repo, 'checkout', '-q', '-b', 'feat')
    write(repo, 'f.txt', 'f\n')
    commit(repo, 'feat')
    git(repo, 'update-ref', 'refs/remotes/origin/feat', 'HEAD')
    git(repo, 'config', 'branch.feat.remote', 'origin')
    git(repo, 'config', 'branch.feat.merge', 'refs/heads/feat')
    let v = await view()
    assert.deepEqual([v.github, v.gh, v.upstream, v.aheadDefault, v.pr], [true, 'ok', 'origin/feat', 1, null])
    assert.deepEqual(nextAction(v), { action: 'pr' })
    let r = await call('POST', `/api/conversations/${conv}/git/pr`, {})
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(r.body, { url: 'https://github.com/acme/site/pull/12', number: 12, existed: false })
    const create = gh.calls().find((c) => c.argv[1] === 'create')!
    assert.deepEqual(create.argv, ['pr', 'create', '--fill', '--repo', 'acme/site', '--head', 'feat'])
    assert.equal(create.prompt, '1')
    assert.ok(gh.calls().every((c) => c.prompt === '1'))
    r = await call('POST', `/api/conversations/${conv}/git/pr`, {})
    assert.deepEqual(r.body, { url: 'https://github.com/acme/site/pull/12', number: 12, existed: true }, 'gh pr view first')
    assert.equal(gh.calls().filter((c) => c.argv[1] === 'create').length, 1)
    v = await view()
    assert.deepEqual(v.pr, { number: 12, url: 'https://github.com/acme/site/pull/12', state: 'OPEN' })
    assert.deepEqual(nextAction(v), { action: 'view_pr' })
    assert.ok(gh.calls().every((c) => ['auth', 'pr'].includes(c.argv[0]!)), 'only auth status and pr view/create')
    const views = gh.calls().filter((c) => c.argv[1] === 'view')
    assert.ok(views.length > 0 && views.every((c) => c.argv.join(' ') === 'pr view --repo acme/site --json number,url,state -- feat'),
      'the branch comes after --: a name like a flag stays a name')
  })
  rmTemp(dir)
})

test('PR form: fields checked, argv for gh and glab, merge request link read back', () => {
  assert.equal(prForm({}), undefined, 'no fields: the one click')
  assert.equal(prForm(null), undefined)
  assert.deepEqual(prForm({ title: ' Fix login ', body: 'b', base: 'main', draft: true }), { title: 'Fix login', body: 'b', base: 'main', draft: true })
  assert.deepEqual(prForm({ title: 'x', base: '' }), { title: 'x', body: '', base: null, draft: false })
  for (const bad of [{ title: '' }, { title: 'a\nb' }, { title: 'x', base: '--exec=1' }, { title: 'x', base: 'a..b' }, { title: 'x', draft: 'yes' },
    { title: 'x', body: 3 }, { title: 'x'.repeat(257) }, [1]]) assert.equal(prForm(bad), null, JSON.stringify(bad))
  const f = { title: 'T', body: 'B', base: 'dev', draft: true }
  assert.deepEqual(prCreateArgs('github', 'acme/site', 'feat', f),
    ['pr', 'create', '--title', 'T', '--body', 'B', '--base', 'dev', '--draft', '--repo', 'acme/site', '--head', 'feat'])
  assert.deepEqual(prCreateArgs('github', 'acme/site', 'feat', undefined), ['pr', 'create', '--fill', '--repo', 'acme/site', '--head', 'feat'])
  assert.deepEqual(prCreateArgs('gitlab', 'g/sub/p', 'feat', f),
    ['mr', 'create', '--source-branch', 'feat', '--title', 'T', '--description', 'B', '--target-branch', 'dev', '--draft', '--yes', '--repo', 'g/sub/p'])
  assert.deepEqual(prCreateArgs('gitlab', 'g/p', 'feat', undefined), ['mr', 'create', '--source-branch', 'feat', '--fill', '--yes', '--repo', 'g/p'])
  assert.deepEqual(mrUrl('Creating...\nhttps://gitlab.com/acme/sub/web/-/merge_requests/9\n'), { url: 'https://gitlab.com/acme/sub/web/-/merge_requests/9', number: 9 })
  assert.equal(mrUrl('no link'), null)
})

test('PR form through gh: title, body, base and draft reach gh; the draft route lists the bases; a bad form is refused', async () => {
  const dir = tempDir('fake-gh-')
  const gh = fakeGh(dir)
  await withRepo({ gh: gh.bin }, async ({ repo, conv, call }) => {
    git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/site.git')
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    git(repo, 'update-ref', 'refs/remotes/origin/dev', 'HEAD')
    git(repo, 'checkout', '-q', '-b', 'feat')
    write(repo, 'f.txt', 'f\n')
    commit(repo, 'feat')
    git(repo, 'update-ref', 'refs/remotes/origin/feat', 'HEAD')
    git(repo, 'config', 'branch.feat.remote', 'origin')
    git(repo, 'config', 'branch.feat.merge', 'refs/heads/feat')
    const d = await call('POST', `/api/conversations/${conv}/git/pr-draft`, {})
    assert.equal(d.status, 200, JSON.stringify(d.body))
    assert.deepEqual([d.body.service, d.body.branch, d.body.base, d.body.bases], ['github', 'feat', 'main', ['dev', 'main']])
    assert.equal((await call('POST', `/api/conversations/${conv}/git/pr-draft`, { ai: true })).body.error, 'no_writer', 'no model: said, not invented')
    assert.equal((await call('POST', `/api/conversations/${conv}/git/pr`, { title: 'x', base: '-x' })).status, 400)
    const r = await call('POST', `/api/conversations/${conv}/git/pr`, { title: 'Fix login', body: 'Why', base: 'dev', draft: true })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.url, 'https://github.com/acme/site/pull/12')
    assert.deepEqual(gh.calls().find((c) => c.argv[1] === 'create')!.argv,
      ['pr', 'create', '--title', 'Fix login', '--body', 'Why', '--base', 'dev', '--draft', '--repo', 'acme/site', '--head', 'feat'])
  })
  rmTemp(dir)
})

test('PR explains gh missing, gh logged out and a non-GitHub origin', async () => {
  const setup = (repo: string, url: string) => {
    git(repo, 'remote', 'add', 'origin', url)
    git(repo, 'checkout', '-q', '-b', 'feat')
    git(repo, 'update-ref', 'refs/remotes/origin/feat', 'HEAD')
    git(repo, 'config', 'branch.feat.remote', 'origin')
    git(repo, 'config', 'branch.feat.merge', 'refs/heads/feat')
  }
  const dir = tempDir('fake-gh-')
  const gh = fakeGh(dir, { auth: 'no_login' })
  await withRepo({ gh: gh.bin }, async ({ ctx, repo, conv, call, view }) => {
    setup(repo, 'https://github.com/acme/site.git')
    assert.deepEqual(nextAction(await view()), { action: null, reason: 'gh_login' })
    assert.equal((await call('POST', `/api/conversations/${conv}/git/pr`, {})).body.error, 'gh_login')
    assert.ok(!gh.calls().some((c) => c.argv[0] === 'pr'), 'logged out: no pr call')
    ctx.bins.gh = null
    assert.deepEqual(nextAction(await view()), { action: null, reason: 'gh_missing' })
    assert.equal((await call('POST', `/api/conversations/${conv}/git/pr`, {})).body.error, 'gh_missing')
    git(repo, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/site.git')
    assert.deepEqual(nextAction(await view()), { action: null, reason: 'not_github' })
    assert.equal((await call('POST', `/api/conversations/${conv}/git/pr`, {})).body.error, 'not_github')
  })
  rmTemp(dir)
})

test('checkout-pr: gh checks the pull request out; a link to another repository, a missing PR and a non-GitHub origin are refused', async () => {
  const dir = tempDir('fake-gh-')
  const gh = fakeGh(dir, { auth: 'ok', prs: {}, noPr: [99] })
  await withRepo({ gh: gh.bin }, async ({ ctx, repo, conv, call }) => {
    git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/site.git')
    const url = `/api/conversations/${conv}/git/checkout-pr`
    assert.equal((await call('POST', url, { number: 0 })).status, 400)
    assert.equal((await call('POST', url, { number: 5, repo: 'other/thing' })).body.error, 'wrong_repo')
    assert.equal((await call('POST', url, { number: 99 })).body.error, 'pr_unknown')
    assert.equal((await call('POST', url, { number: 12, repo: 'ACME/site' })).body.branch, 'pr-12')
    assert.equal(git(repo, 'branch', '--show-current'), 'pr-12')
    assert.deepEqual(gh.calls().filter((x) => x.argv[1] === 'checkout').map((x) => x.argv.slice(2)), [['99', '--repo', 'acme/site'], ['12', '--repo', 'acme/site']])
    git(repo, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/site.git')
    assert.equal((await call('POST', url, { number: 13 })).body.error, 'glab_missing', 'a GitLab origin is for glab: refused while it is not installed')
    const lab = tempDir('fake-glab-')
    fs.writeFileSync(path.join(lab, 'state.json'), JSON.stringify({ hosts: ['gitlab.com'] }))
    ;(ctx.bins as { glab?: Bin }).glab = glabBin(lab)
    assert.equal((await call('POST', url, { number: 13, repo: 'gitlab.com/other/site' })).body.error, 'wrong_repo')
    assert.equal((await call('POST', url, { number: 13, repo: 'gitlab.com/acme/site' })).status, 200)
    const asked = fs.readFileSync(path.join(lab, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; host: string | null }).find((x) => x.argv[0] === 'mr')!
    assert.deepEqual([asked.argv.slice(1), asked.host], [['checkout', '13', '--repo', 'acme/site'], 'gitlab.com'])
    rmTemp(lab)
    git(repo, 'remote', 'set-url', 'origin', 'https://example.com/acme/site.git')
    assert.equal((await call('POST', url, { number: 13 })).body.error, 'not_github')
  })
  rmTemp(dir)
})

test('an agent working in an overlapping folder, or a held root lock, refuses Git actions', async () => {
  await withRepo(undefined, async ({ h, ctx, repo, conv, call, view }) => {
    write(repo, 'a.txt', 'x\n')
    const sub = path.join(repo, 'sub')
    fs.mkdirSync(sub)
    const other = h.conv(sub) // an agent busy in a folder inside the repo
    const { turnId } = h.start(other)
    let v = await view()
    assert.equal(v.agentBusy, true)
    assert.deepEqual(nextAction(v), { action: null, reason: 'busy_agent' })
    assert.equal((await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt'], message: 'm' })).body.error, 'busy_agent')
    h.end(turnId)
    let release!: () => void
    const held = ctx.git.locked(rootKey(repo), () => new Promise<void>((ok) => (release = ok)))
    v = await view()
    assert.deepEqual([v.agentBusy, v.busy], [false, true])
    assert.deepEqual(nextAction(v), { action: null, reason: 'git_busy' })
    assert.equal((await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt'], message: 'm' })).body.error, 'git_busy')
    release()
    await held
    // A background fetch is not a refusal: the chip is not busy, and the commit waits for the fetch to end.
    write(repo, 'b.txt', 'y\n')
    let endFetch!: () => void
    const fetching = ctx.git.locked(fetchKey(repo), () => new Promise<void>((ok) => (endFetch = ok)))
    assert.equal((await view()).busy, false)
    const waiting = call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['b.txt'], message: 'm2' })
    setTimeout(() => endFetch(), 100)
    assert.equal((await waiting).status, 200)
    await fetching
    assert.equal((await call('POST', `/api/conversations/${conv}/git/commit`, { paths: ['a.txt'], message: 'm' })).status, 200)
  })
})

test('a folder without Git, and the draft chip of a project (unborn, then a first commit)', async () => {
  const k = await routeKit()
  const plain = tempRepo({ init: false, files: { 'x.txt': 'x' } })
  const unborn = tempRepo({ config: IDENTITY })
  try {
    const c1 = k.h.conv(plain)
    const v = (await k.call('GET', `/api/conversations/${c1}/git`)).body as GitView
    assert.deepEqual([v.repo, v.shadow], [false, true], 'a shadow store: the chip hides')
    assert.equal(fs.existsSync(path.join(plain, '.git')), false)
    assert.deepEqual(nextAction(v), { action: null, reason: 'not_repo' })
    const c2 = k.h.conv(unborn)
    k.h.ok(k.h.cmd('project.create', { projectId: 'p1', name: 'Site', conversationId: c2 }))
    assert.deepEqual((await k.call('GET', '/api/projects/p1/git')).body, { repo: true, branch: 'main', head7: null, unborn: true })
    // The first commit of a repo, still only the chosen file.
    write(unborn, 'a.txt', 'a\n')
    write(unborn, 'b.txt', 'b\n')
    const u = (await k.call('GET', `/api/conversations/${c2}/git`)).body as GitView
    assert.deepEqual([u.files, u.added, nextAction(u).action], [2, 2, 'commit'], 'two new one-line files')
    const first = await k.call('POST', `/api/conversations/${c2}/git/commit`, { paths: ['a.txt'], message: 'Primeiro' })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(git(unborn, 'ls-tree', '--name-only', 'HEAD'), 'a.txt')
    assert.equal(git(unborn, 'status', '--porcelain'), '?? b.txt')
    const head = commit(unborn, 'second')
    assert.deepEqual((await k.call('GET', '/api/projects/p1/git')).body, { repo: true, branch: 'main', head7: head.slice(0, 7), unborn: false })
    assert.equal((await k.call('GET', '/api/projects/nope/git')).status, 404)
  } finally {
    await k.close()
    rmTemp(plain)
    rmTemp(unborn)
  }
})

test('pure helpers: porcelain v2 status, GitHub URLs, push errors', () => {
  const s = parseStatus(['# branch.oid abc', '# branch.head feat', '# branch.upstream origin/feat', '# branch.ab +2 -1',
    '1 .M N... 100644 100644 100644 a a a.txt', '2 R. N... 100644 100644 100644 a a R100 new.txt', 'old.txt', '? u.txt', '! ign.txt', ''].join('\0'))
  assert.deepEqual(s, { oid: 'abc', branch: 'feat', upstream: 'origin/feat', ahead: 2, behind: 1, files: 3,
    entries: [{ path: 'a.txt', status: 'M' }, { path: 'new.txt', oldPath: 'old.txt', status: 'R' }, { path: 'u.txt', status: 'A', untracked: true }] })
  assert.deepEqual(parseStatus('# branch.oid (initial)\0# branch.head main\0').oid, null)
  assert.equal(githubRepo('https://github.com/acme/site.git'), 'acme/site')
  assert.equal(githubRepo('git@github.com:acme/site.git'), 'acme/site')
  assert.equal(githubRepo('ssh://git@github.com/acme/site'), 'acme/site')
  assert.equal(githubRepo('https://user@github.com/acme/my.site/'), 'acme/my.site')
  assert.equal(githubRepo('https://github.com.evil.com/acme/site'), null)
  assert.equal(githubRepo('https://gitlab.com/acme/site'), null)
  assert.equal(classifyPush(' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs'), 'rejected_non_ff')
  assert.equal(classifyPush(' ! [remote rejected] main -> main (pre-receive hook declined)'), 'rejected_remote')
  assert.equal(classifyPush('fatal: could not read Username for \'https://github.com\': terminal prompts disabled'), 'auth')
  assert.equal(classifyPush('git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.'), 'auth')
  assert.equal(classifyPush('fatal: unable to access \'https://x/\': Could not resolve host: x'), 'unreachable')
  assert.equal(classifyPush("error: Unable to create '/r/.git/refs/heads/main.lock': File exists."), 'lock')
  assert.equal(classifyPush('something else'), 'other')
  assert.equal(classifyPush("fatal: '../origin.git' does not appear to be a git repository\nfatal: Could not read from remote repository."), 'bad_remote',
    'a path that leads nowhere is not the internet')
  assert.equal(classifyPush('remote: Repository not found.\nfatal: repository \'https://github.com/a/b.git/\' not found'), 'bad_remote')
  const dir = tempDir('lines-')
  const f = (name: string, data: string | Buffer) => (fs.writeFileSync(path.join(dir, name), data), linesOf(path.join(dir, name)))
  assert.deepEqual([f('a', 'x\ny\n'), f('b', 'x\ny'), f('c', ''), f('d', Buffer.from([1, 0, 2])), linesOf(dir)], [2, 2, 0, null, null])
  rmTemp(dir)
})

test('GET /api/conversations/:id/prs?refresh=1 enriches title/state via gh and skips silently when gh is missing or fails', async () => {
  const dir = tempDir('fake-gh-prs-')
  const prUrl = 'https://github.com/acme/app/pull/42'
  const missingUrl = 'https://github.com/acme/app/pull/404'
  const gh = fakeGh(dir, { prs: { [prUrl]: { title: 'Fix sidebar', state: 'MERGED' } } })
  try {
    await withRepo({ gh: gh.bin }, async ({ h, ctx, conv, call }) => {
      h.db.prepare('INSERT INTO conv_prs (conversation_id, url, number, repo, title, state, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)')
        .run(conv, prUrl, 42, 'acme/app', 100)
      h.db.prepare('INSERT INTO conv_prs (conversation_id, url, number, repo, title, state, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)')
        .run(conv, missingUrl, 404, 'acme/app', 200)

      assert.equal((await call('GET', '/api/conversations/nope/prs')).status, 404)
      const before = await call('GET', `/api/conversations/${conv}/prs`)
      assert.equal(before.status, 200)
      const brief = (rows: { url: string; number: number; repo: string; title: string | null; state: string | null }[]) => rows.map(({ url, number, repo, title, state }) => ({ url, number, repo, title, state }))
      assert.deepEqual(brief(before.body), [
        { url: missingUrl, number: 404, repo: 'acme/app', title: null, state: null },
        { url: prUrl, number: 42, repo: 'acme/app', title: null, state: null },
      ])
      assert.equal(gh.calls().length, 0, 'no gh call without ?refresh=1')

      const refreshed = await call('GET', `/api/conversations/${conv}/prs?refresh=1`)
      assert.equal(refreshed.status, 200)
      assert.deepEqual(brief(refreshed.body), [
        { url: missingUrl, number: 404, repo: 'acme/app', title: null, state: null },
        { url: prUrl, number: 42, repo: 'acme/app', title: 'Fix sidebar', state: 'merged' },
      ])
      assert.ok(gh.calls().some((c) => c.argv.slice(0, 4).join(' ') === `pr view ${prUrl} --json`))
      assert.equal(refreshed.body[1].syncedAt > 0 && refreshed.body[0].syncedAt === null, true, 'only the one gh answered for is marked as read')

      // When gh is missing, refresh skips silently and returns stored rows.
      ctx.bins.gh = null
      const withoutGh = await call('GET', `/api/conversations/${conv}/prs?refresh=1`)
      assert.equal(withoutGh.status, 200)
      assert.deepEqual(withoutGh.body, refreshed.body)
    })
  } finally {
    rmTemp(dir)
  }
})

test('branches and checkout: list local and remote, create, switch, refuse a dirty switch, a bad name and an unknown branch', async () => {
  await withRepo(undefined, async ({ repo, conv, call }) => {
    git(repo, 'branch', 'feature/a')
    bareOrigin(repo)
    git(repo, 'push', '-q', 'origin', 'main:main', 'main:only-remote')
    git(repo, 'fetch', '-q', 'origin')
    const list = async (q = '') => (await call('GET', `/api/conversations/${conv}/branches${q}`)).body as { current: string; branches: { name: string; remote: boolean; current: boolean }[] }
    const all = await list()
    assert.equal(all.current, 'main')
    assert.deepEqual(all.branches.map((b) => [b.name, b.remote, b.current]), [['main', false, true], ['feature/a', false, false], ['origin/only-remote', true, false]],
      'the current one first, a remote one only when no local branch has its name')
    assert.deepEqual((await list('?q=ONLY')).branches.map((b) => b.name), ['origin/only-remote'])

    const url = `/api/conversations/${conv}/git/checkout`
    assert.equal((await call('POST', url, { branch: 'feature/a' })).body.branch, 'feature/a')
    assert.equal(git(repo, 'branch', '--show-current'), 'feature/a')
    assert.equal((await call('POST', url, { branch: 'feature/a', create: true })).body.error, 'branch_exists')
    assert.equal((await call('POST', url, { branch: 'new-one', create: true })).body.branch, 'new-one')
    assert.equal(git(repo, 'branch', '--show-current'), 'new-one')
    assert.equal((await call('POST', url, { branch: 'only-remote' })).body.error, 'branch_unknown', 'the remote one is asked for by its remote name')
    assert.equal((await call('POST', url, { branch: 'origin/only-remote' })).body.branch, 'only-remote')
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/only-remote', 'it tracks the remote')
    assert.equal((await call('POST', url, { branch: '--orphan' })).status, 400)
    assert.equal((await call('POST', url, { branch: 'bad..name', create: true })).body.error, 'bad_branch_name')
    assert.equal((await call('POST', url, { branch: 'nope' })).body.error, 'branch_unknown')

    // A change the other branch would overwrite stays put, and the switch says why.
    git(repo, 'checkout', '-q', '-b', 'other', 'main')
    write(repo, 'a.txt', 'other\n')
    git(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-am', 'x')
    git(repo, 'checkout', '-q', 'main')
    write(repo, 'a.txt', 'dirty\n')
    assert.equal((await call('POST', url, { branch: 'other' })).body.error, 'branch_dirty')
    assert.equal(git(repo, 'branch', '--show-current'), 'main')
  })
})

test('a project\'s branches and checkout answer for a draft; a folder without Git lists nothing', async () => {
  const k = await routeKit()
  const repo = tempRepo({ files: { 'a.txt': 'a\n' }, commit: true, config: IDENTITY })
  try {
    git(repo, 'branch', 'dev')
    k.h.ok(k.h.cmd('project.create', { projectId: 'proj-1', name: 'P', conversationId: k.h.conv(repo) }))
    const r = await k.call('GET', '/api/projects/proj-1/branches')
    assert.deepEqual(r.body.branches.map((b: { name: string }) => b.name), ['main', 'dev'])
    assert.equal((await k.call('POST', '/api/projects/proj-1/git/checkout', { branch: 'dev' })).body.branch, 'dev')
    assert.equal(git(repo, 'branch', '--show-current'), 'dev')
    assert.equal((await k.call('GET', '/api/projects/none/branches')).status, 404)
  } finally {
    await k.close()
    rmTemp(repo)
  }
})

test('written commit text: the style setting and the changes reach the model, the answer comes back as the message; no writer is refused', async () => {
  await withRepo(undefined, async ({ repo, conv, call, ctx, h }) => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`
    write(repo, 'a.txt', `a\nmore lines\nkey ${token}\n`)
    git(repo, 'config', 'diff.external', 'a-program-the-repository-names')
    assert.deepEqual((await call('POST', `/api/conversations/${conv}/git/write`, { kind: 'commit' })).body, { error: 'no_writer' })
    const prompts: { prompt: string; model: string | undefined }[] = []
    ;(ctx as RouteCtx & { write?: (p: string, o?: { model?: string }) => Promise<string | null> }).write = async (prompt, o) => (prompts.push({ prompt, model: o?.model }), 'fix: a more\n\nExplains why.')
    h.db.prepare(`INSERT INTO kv (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify({ prefs: { sourceControlWritingStyleMode: 'custom', sourceControlWritingInstructions: 'always in portuguese', sourceControlWriterModel: 'claude:haiku' } }))
    const r = await call('POST', `/api/conversations/${conv}/git/write`, { kind: 'commit', paths: ['a.txt'] })
    assert.deepEqual(r.body, { text: 'fix: a more\n\nExplains why.' })
    assert.match(prompts[0]!.prompt, /always in portuguese/)
    assert.match(prompts[0]!.prompt, /more lines/, 'the diff is in the prompt, whatever diff program the repository names')
    assert.ok(!prompts[0]!.prompt.includes(token))
    assert.equal(prompts[0]!.model, 'claude:haiku')
    // New files: their names and first lines; never the content of one that looks like a secret.
    write(repo, 'feat/new.ts', `export const brandNew = 1\nconst t = '${token}'\n`)
    write(repo, '.env', 'KEY=do-not-send\n')
    const ask = async (paths: string[]) => (await call('POST', `/api/conversations/${conv}/git/write`, { kind: 'commit', paths }), prompts.at(-1)!.prompt)
    const fresh = await ask(['feat/new.ts', '.env'])
    assert.match(fresh, /feat\/new\.ts[^]*brandNew = 1/)
    assert.ok(fresh.includes('.env') && !fresh.includes('do-not-send') && !fresh.includes(token))
    const asked = prompts.length
    assert.deepEqual((await call('POST', `/api/conversations/${conv}/git/write`, { kind: 'commit', paths: ['b.txt'] })).body, { error: 'no_writer' }, 'nothing changed: the model is not asked to guess')
    assert.equal(prompts.length, asked)
    git(repo, 'update-ref', '-d', 'HEAD') // a repository without a commit: everything is new
    assert.match(await ask(['a.txt']), /more lines/)
    assert.equal((await call('POST', `/api/conversations/${conv}/git/write`, { kind: 'pr' })).status, 400)
    assert.equal((await call('POST', `/api/conversations/${conv}/git/write`, { kind: 'commit', paths: ['../x\0'] })).status, 400)
  })
})

test('POST /api/conversations/:id/git/init initializes a non-repo folder and is idempotent on existing repos', async () => {
  const k = await routeKit()
  const plain = tempRepo({ init: false, files: { 'hello.txt': 'oi\n' } })
  try {
    const conv = k.h.conv(plain)
    assert.equal((await k.call('GET', `/api/conversations/${conv}/git`)).body.repo, false)
    const first = await k.call('POST', `/api/conversations/${conv}/git/init`, {})
    assert.deepEqual([first.status, first.body], [200, { ok: true, existed: false }])
    assert.equal(fs.existsSync(path.join(plain, '.git')), true)
    assert.equal((await k.call('GET', `/api/conversations/${conv}/git`)).body.repo, true)
    const again = await k.call('POST', `/api/conversations/${conv}/git/init`, {})
    assert.deepEqual([again.status, again.body], [200, { ok: true, existed: true }])
    assert.equal((await k.call('POST', '/api/conversations/missing/git/init', {})).status, 404)
  } finally {
    await k.close()
    rmTemp(plain)
  }
})
