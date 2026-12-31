// Restore points: what a capture keeps and skips, its limits, the hidden ref, and that the person's Git state is
// byte-for-byte the same after every capture and diff. All Git in temp repos with an isolated config.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test as nodeTest, type TestContext } from 'node:test'
import { BRAND } from '../shared/brand.js'
import type { RouteCtx } from './api.js'
import { capture, createCheckpoints, LIMITS, REF_PREFIX } from './checkpoint.js'
import { diffRoutes } from './diff.js'
import { createGit, GitError, type Git, type GitRunOpts } from './gitexec.js'
import { findCli } from './procs.js'
import { folderKey } from './rows.js'
import { assertGitStateEqual, cpHarness, type CpHarness, git, gitRaw, ID, rmTemp, snapshotGitState, tempRepo, testEnv, write } from './gitkit.js'

// Each test spawns dozens of git processes: a loaded Windows machine (antivirus on every spawn) needs more than the
// suite's default 60 s.
const test = (name: string, fn: (t: TestContext) => void | Promise<void>) => nodeTest(name, { timeout: 300_000 }, fn)

// Generous budgets: a loaded machine (antivirus scanning every git spawn) must not turn captures into skips.
const saved = { ...LIMITS, beforeMs: 60_000, otherMs: 60_000 }
Object.assign(LIMITS, saved)
const open: (() => Promise<void> | void)[] = []
afterEach(async () => {
  Object.assign(LIMITS, saved)
  for (const f of open.splice(0)) await f()
})
async function setup(o: Parameters<typeof tempRepo>[0] = { files: { 'README.md': 'ok\n' }, commit: true }) {
  const dir = tempRepo(o)
  const h = await cpHarness()
  open.push(() => h.close(), () => rmTemp(dir))
  return { dir, h, conv: h.conv(dir) }
}
const refs = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)', REF_PREFIX).split('\n').filter(Boolean)
const treeFiles = (dir: string, commitId: string) => git(dir, 'ls-tree', '-r', '--name-only', '-z', commitId).split('\0').filter(Boolean).sort()
/** Runs fn and proves the person's Git state did not move (index bytes, HEAD, stash, branches, config, refs, files). */
async function same<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const a = snapshotGitState(dir)
  const out = await fn()
  assertGitStateEqual(a, snapshotGitState(dir))
  return out
}
const files = (h: CpHarness, turnId: string) => h.q('SELECT path, status, old_path, added, removed FROM turn_files WHERE turn_id = ? ORDER BY path', turnId).map((r) => ({ ...r }))

test('a turn: before and after on one hidden ref, turn files with +/-, the person\'s state untouched', async () => {
  const { dir, h, conv } = await setup({ files: { 'README.md': 'ok\n', 'old.txt': 'x\n', 'keep.txt': 'k\n' }, commit: true })
  write(dir, 'staged.txt', 'staged\n')
  git(dir, 'add', 'staged.txt') // the person's index differs from HEAD: it must stay so
  const s = h.start(conv)
  await same(dir, () => h.cp.beforeTurn(s.turnId))
  write(dir, 'a.txt', 'one\ntwo\n')
  write(dir, 'README.md', 'ok\nmais\n')
  fs.rmSync(path.join(dir, 'old.txt'))
  h.tool(s.turnId, { target: 'a.txt' })
  h.end(s.turnId)
  await same(dir, () => h.cp.afterTurn(s.turnId))
  const row = h.cpOf(s.turnId)!
  assert.equal(row.state, 'ok')
  assert.deepEqual([row.files, row.added, row.removed], [3, 3, 1])
  assert.deepEqual(files(h, s.turnId), [
    { path: 'README.md', status: 'M', old_path: null, added: 1, removed: 0 },
    { path: 'a.txt', status: 'A', old_path: null, added: 2, removed: 0 },
    { path: 'old.txt', status: 'D', old_path: null, added: 0, removed: 1 },
  ])
  assert.deepEqual(treeFiles(dir, row.before!), ['README.md', 'keep.txt', 'old.txt', 'staged.txt'])
  assert.deepEqual(refs(dir), [`${REF_PREFIX}${conv} ${row.after}`])
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'staged.txt')
  assert.equal(git(dir, 'log', '-1', '--format=%an <%ae>', row.after!), 'OpenWizard <checkpoint@openwizard.invalid>')
})

test('a turn that did not act outward: after = before, no capture', async () => {
  const { h, conv } = await setup()
  const s = await h.turn(conv, () => {}, { acted: false })
  const row = h.cpOf(s.turnId)!
  assert.equal(row.state, 'ok')
  assert.equal(row.after, row.before)
  assert.equal(row.files, 0)
})

test('a same-size edit in the second of the last index write is captured (the copied index keeps its time)', async (tc) => {
  // Git trusts a file's stat only when the file is older than the index; a temp index stamped "now" hid such an edit on
  // Linux CI (Git without sub-second times). minimal + no ctime: every Git compares whole seconds and the size only.
  // A copy is stamped now on Linux (Windows keeps the time): the same here, so the test proves it on every system.
  const copy = fs.copyFileSync
  tc.mock.method(fs, 'copyFileSync', (a: fs.PathLike, b: fs.PathLike) => (copy(a, b), fs.utimesSync(b, new Date(), new Date())))
  const { dir, h, conv } = await setup({ files: { 'README.md': 'ok\nlinha\n' }, commit: true,
    config: { 'core.checkStat': 'minimal', 'core.trustctime': 'false' } })
  const t = new Date(Math.floor(Date.now() / 1000) * 1000 - 100_000)
  const file = path.join(dir, 'README.md'), index = path.join(dir, '.git', 'index')
  fs.utimesSync(file, t, t)
  git(dir, 'update-index', '-q', '--refresh')
  fs.utimesSync(index, t, t) // the index was written in the same second as the file
  const s = h.start(conv)
  await h.cp.beforeTurn(s.turnId)
  write(dir, 'README.md', 'ok\nmudou\n')
  fs.utimesSync(file, t, t) // the agent's edit, still in that second
  h.tool(s.turnId, { target: 'README.md' })
  h.end(s.turnId)
  await h.cp.afterTurn(s.turnId)
  assert.deepEqual(files(h, s.turnId), [{ path: 'README.md', status: 'M', old_path: null, added: 1, removed: 1 }])
})

// One row per secret pattern.
const SECRETS = ['.env', '.env.local', 'cert.pem', 'id_rsa', 'id_ed25519.pub', 'srv.key', '.npmrc', '.ssh/config', 'sub/.aws/credentials',
  '.git-credentials', '.netrc', '_netrc', '.pypirc', 'cert.p12', 'cert.pfx', 'app.jks', 'release.keystore', 'credentials.json',
  'gcp-credentials-prod.json', 'my-service-account.json', 'service_account.json', 'secrets.yaml', 'config/secret.json', 'terraform.tfstate',
  'terraform.tfstate.backup', 'kubeconfig', '.kube/config', '.docker/config.json', '.gnupg/pubring.kbx']

test('ignored, secret-looking and big files are never captured; big and secret are listed', async () => {
  LIMITS.bigBytes = 2048
  const { dir, h, conv } = await setup({ files: { '.gitignore': 'build/\n*.log\n' }, commit: true })
  const s = await h.turn(conv, () => {
    write(dir, 'build/out.js', 'x')
    write(dir, 'debug.log', 'x')
    for (const f of SECRETS) write(dir, f, 'secret')
    write(dir, 'big.bin', Buffer.alloc(4096, 1))
    write(dir, 'ok.txt', 'fine\n')
  })
  const row = h.cpOf(s.turnId)!
  assert.deepEqual(treeFiles(dir, row.after!), ['.gitignore', 'ok.txt'])
  const big = JSON.parse(row.big)
  assert.equal(big.length, 1)
  assert.equal(big[0].path, 'big.bin')
  assert.equal(big[0].size, 4096)
  assert.ok(big[0].mtimeMs > 0)
  assert.deepEqual(JSON.parse(row.secret).sort(), [...SECRETS].sort())
})

test('a tracked .env is captured like any tracked file (only untracked secrets stay out)', async () => {
  const { dir, h, conv } = await setup({ files: { '.env': 'A=1\n' }, commit: true })
  const s = await h.turn(conv, () => write(dir, '.env', 'A=2\n'))
  assert.deepEqual(files(h, s.turnId).map((f) => f.path), ['.env'])
})

test('limits skip visibly: too many paths, too big in total, too many big files', async () => {
  const { dir, h, conv } = await setup()
  LIMITS.paths = 3
  for (let i = 0; i < 4; i++) write(dir, `n${i}.txt`, 'x')
  const a = h.start(conv)
  await h.cp.beforeTurn(a.turnId)
  assert.deepEqual([h.cpOf(a.turnId)!.state, h.cpOf(a.turnId)!.skip], ['skipped', 'too_many'])
  h.end(a.turnId)
  Object.assign(LIMITS, saved, { totalBytes: 2 })
  const b = h.start(conv)
  await h.cp.beforeTurn(b.turnId)
  assert.deepEqual([h.cpOf(b.turnId)!.state, h.cpOf(b.turnId)!.skip], ['skipped', 'too_big'])
  h.end(b.turnId)
  Object.assign(LIMITS, saved, { bigBytes: 0, bigList: 2 })
  const c = h.start(conv)
  await h.cp.beforeTurn(c.turnId)
  assert.deepEqual([h.cpOf(c.turnId)!.state, h.cpOf(c.turnId)!.skip], ['skipped', 'too_big'])
  assert.deepEqual(refs(dir), [], 'no restore point, no ref')
})

test('the "before" budget starts after the lock; slow captures are cut and the folder skipped after 2 in a row', async (t) => {
  const { dir, h, conv } = await setup()
  const repo = await h.git.repoOf(dir)
  assert.ok(!('skip' in repo))
  const runs: string[][] = []
  let queued!: () => void
  const inLine = new Promise<void>((r) => (queued = r))
  const spy: Git = { ...h.git, run: (args: string[], o: GitRunOpts) => (runs.push(args), h.git.run(args, o)),
    locked: (key, fn) => { const p = h.git.locked(key, fn); queued(); return p } }
  const cp = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: spy })
  const before = async () => {
    const t = h.start(conv)
    await cp.beforeTurn(t.turnId)
    h.end(t.turnId)
    return h.cpOf(t.turnId)!
  }
  // Another capture holds the folder's lock for ten minutes, far past the whole budget: the wait does not count. The clock jumps
  // instead of the test waiting, so a busy computer has the full minute for the capture itself.
  let release!: () => void
  const held = h.git.locked(`cp:${folderKey(repo.commonDir)}`, () => new Promise<void>((r) => (release = r)))
  const waiting = before()
  await inLine
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 600_000)
  release()
  await held
  const first = await waiting
  assert.ok(first.before, 'captured after waiting for the lock')
  LIMITS.beforeMs = 1 // nothing finishes in 1 ms: killed, skipped/slow
  for (let i = 0; i < 2; i++) {
    const r = await before()
    assert.deepEqual([r.state, r.skip], ['skipped', 'slow'])
  }
  LIMITS.beforeMs = 60_000 // time to spare, but this folder is off for the run
  runs.length = 0
  const off = await before()
  assert.deepEqual([off.state, off.skip], ['skipped', 'slow'])
  assert.deepEqual(runs.filter((r) => r.includes('write-tree')), [], 'no capture attempted')
})

test('unicode, spaces and a rename keep their exact paths', async () => {
  const { dir, h, conv } = await setup({ files: { 'velho nome.txt': 'conteúdo igual\nlinha 2\nlinha 3\n' }, commit: true })
  const s = await h.turn(conv, () => {
    write(dir, 'pasta com espaço/ação ü.txt', 'olá\n')
    write(dir, '日本語.md', '# 見出し\n')
    fs.renameSync(path.join(dir, 'velho nome.txt'), path.join(dir, 'novo nome.txt'))
  })
  assert.deepEqual(files(h, s.turnId), [
    { path: 'novo nome.txt', status: 'R', old_path: 'velho nome.txt', added: 0, removed: 0 },
    { path: 'pasta com espaço/ação ü.txt', status: 'A', old_path: null, added: 1, removed: 0 },
    { path: '日本語.md', status: 'A', old_path: null, added: 1, removed: 0 },
  ])
})

test('one ref per conversation; the chain (raw blobs included) survives gc --prune=now', async () => {
  const { dir, h, conv } = await setup({ files: { 'README.md': 'ok\n' }, commit: true, config: { 'core.autocrlf': 'true' } })
  const other = h.conv(dir)
  const t1 = await h.turn(conv, () => write(dir, 'a.txt', 'um\r\ndois\n')) // mixed endings: raw differs from the clean blob
  const t2 = await h.turn(other, () => write(dir, 'b.txt', 'b\n'))
  const t3 = await h.turn(conv, () => write(dir, 'a.txt', 'três\r\n'))
  assert.equal(refs(dir).length, 2)
  const ids = [t1, t2, t3].flatMap((t) => [h.cpOf(t.turnId)!.before!, h.cpOf(t.turnId)!.after!])
  const raws = h.q<{ blob: string }>('SELECT blob FROM cp_raw').map((r) => r.blob)
  assert.ok(raws.length >= 2)
  assert.equal(gitRaw(dir, [...ID, 'gc', '--prune=now', '-q']).code, 0)
  for (const id of [...ids, ...raws]) assert.equal(gitRaw(dir, ['cat-file', '-e', id]).code, 0, `${id} kept by gc`)
})

test('tool captures are coalesced (at most one waits) and give each tool its numbers', async () => {
  const { dir, h, conv } = await setup()
  const s = h.start(conv)
  await h.cp.beforeTurn(s.turnId)
  const cpOf = () => Object.fromEntries(h.q<{ id: string; cp: string | null }>('SELECT id, cp FROM tool_calls WHERE turn_id = ?', s.turnId)
    .map((r) => [r.id, r.cp && JSON.parse(r.cp)]))
  write(dir, 'a.txt', '1\n2\n')
  const t1 = h.tool(s.turnId, { target: 'a.txt' })
  h.cp.afterTool(s.turnId, t1)
  await h.git.drain()
  assert.deepEqual({ ...cpOf()[t1], c: 'x' }, { c: 'x', a: 2, r: 0, f: 1, n: 1 })
  write(dir, 'b.txt', '1\n')
  const [t2, t3, t4] = [h.tool(s.turnId), h.tool(s.turnId), h.tool(s.turnId)]
  for (const t of [t2, t3, t4]) h.cp.afterTool(s.turnId, t!) // t2 runs, t3 and t4 wait as one
  h.end(s.turnId)
  await h.cp.afterTurn(s.turnId) // waits for the tool captures first
  const cps = cpOf()
  assert.deepEqual([cps[t2!].f, cps[t2!].a, cps[t2!].n], [1, 1, 1])
  assert.equal(cps[t3!].n, 2, 't3 and t4 shared one capture')
  assert.deepEqual(cps[t3!], cps[t4!])
  assert.notEqual(cps[t1].c, cps[t2!].c)
  assert.equal(h.cpOf(s.turnId)!.after, cps[t4!].c, 'nothing changed after the last tool: the turn end reuses its commit')
  assert.deepEqual(files(h, s.turnId).map((f) => f.path), ['a.txt', 'b.txt'])
})

test('a file another AI edited and a terminal command wrote again is said in both chats, from the restore point of that step', async () => {
  const { dir, h, conv } = await setup({ files: { 'README.md': 'ok\n', 'web/a.txt': '1\n', 'web/b.txt': '1\n' }, commit: true })
  const web = h.conv(path.join(dir, 'web'))
  const [a, b] = [h.start(conv), h.start(web)]
  for (const s of [a, b]) await h.cp.beforeTurn(s.turnId)
  const put = (file: string, text: string) => {
    write(dir, file, text)
    fs.utimesSync(path.join(dir, file), h.clock.now() / 1000, h.clock.now() / 1000)
  }
  const told = (id: string) => h.q<{ file: string }>(`SELECT json_extract(meta, '$.params.file') file FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.code') = 'same_file'`, id).map((x) => x.file)
  put('web/a.txt', '2\n')
  put('web/b.txt', '2\n')
  for (const target of ['web/a.txt', 'web/b.txt']) h.tool(a.turnId, { target })
  h.clock.advance(5000)
  put('web/a.txt', '3\n')
  h.cp.afterTool(b.turnId, h.tool(b.turnId, { name: 'Bash', verb: 'command', target: 'sed -i s/2/3/ a.txt' }))
  await h.git.drain()
  assert.deepEqual([told(web), told(conv)], [['a.txt'], ['web/a.txt']], "b.txt is in the same restore point, and is the other AI's")
})

test('a shutdown cuts captures quietly: nothing logged, nothing written (the next boot settles them)', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const said = () => logged.mock.calls.map((c) => c.arguments.join(' ')).join('\n')
  // Clean close: Git is killed while a "before" and an "after" are on their way.
  const { dir, h, conv } = await setup()
  await h.git.repoOf(dir) // cached: both captures get past it before Git closes
  const a = h.start(conv)
  await h.cp.beforeTurn(a.turnId)
  h.tool(a.turnId)
  h.end(a.turnId)
  const b = h.start(conv)
  const runs = [h.cp.afterTurn(a.turnId), h.cp.beforeTurn(b.turnId)]
  h.git.killAll()
  await Promise.all(runs)
  assert.equal(said(), '')
  assert.equal(h.cpOf(a.turnId)!.state, 'pending')
  assert.notEqual(h.cpOf(b.turnId)?.state, 'skipped')
  // Abandon: the DB closes under a capture.
  const h2 = await cpHarness()
  const dir2 = tempRepo({ files: { 'README.md': 'ok\n' }, commit: true })
  open.push(() => (h2.git.killAll(), rmTemp(h2.root)), () => rmTemp(dir2))
  const c = h2.start(h2.conv(dir2))
  const run = h2.cp.beforeTurn(c.turnId)
  h2.db.close()
  await run
  assert.equal(said(), '')
})

test('concurrent captures in one repo are serialized (one temp index at a time)', async () => {
  const { dir, h } = await setup()
  const convs = [h.conv(dir), h.conv(dir), h.conv(dir)]
  const live = new Map<string, number>()
  let max = 0
  const spy: Git = { ...h.git, run: async (args: string[], o: GitRunOpts) => {
    const idx = o.env?.GIT_INDEX_FILE
    if (idx) live.set(idx, (live.get(idx) ?? 0) + 1), (max = Math.max(max, live.size))
    try {
      return await h.git.run(args, o)
    } finally {
      if (idx) live.get(idx) === 1 ? live.delete(idx) : live.set(idx, live.get(idx)! - 1)
    }
  } }
  const cp = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: spy })
  write(dir, 'x.txt', 'x')
  const turns = convs.map((c) => h.start(c).turnId)
  await Promise.all(turns.map((t) => cp.beforeTurn(t)))
  for (const t of turns) assert.ok(h.cpOf(t)!.before)
  assert.equal(max, 1)
  assert.equal(refs(dir).length, 3)
})

test('the write may go once the folder is read: later edits stay out of the point, and nothing new costs few processes', async () => {
  const { dir, h, conv } = await setup()
  let ran: string[] = []
  const spy: Git = { ...h.git, run: (args: string[], o: GitRunOpts) => (ran.push(args[args[0] === '-c' ? 2 : 0]!), h.git.run(args, o)) }
  const cp = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: spy })
  write(dir, 'nota.txt', 'antes\r\n')
  const a = h.start(conv)
  let atRead: string[] | undefined
  await cp.beforeTurn(a.turnId, () => { atRead = [...ran]; write(dir, 'nota.txt', 'depois\n') })
  assert.ok(atRead && !atRead.includes('write-tree'), `released right after the reads, not at the end: ${atRead}`)
  const before = h.cpOf(a.turnId)!.before!
  assert.equal(gitRaw(dir, ['show', `${before}:nota.txt`]).out.toString(), 'antes\r\n')
  const raw = h.q<{ blob: string }>('SELECT blob FROM cp_raw WHERE commit_id = ? AND path = ?', before, 'nota.txt')[0]!
  assert.equal(gitRaw(dir, ['cat-file', 'blob', raw.blob]).out.toString(), 'antes\r\n', 'the exact bytes were read before the write too')

  write(dir, 'nota.txt', 'antes\r\n')
  h.end(a.turnId)
  await cp.afterTurn(a.turnId)
  ran = []
  const b = h.start(conv)
  await cp.beforeTurn(b.turnId)
  assert.equal(h.cpOf(b.turnId)!.before, before)
  assert.deepEqual(ran.sort(), ['add', 'hash-object', 'ls-files', 'write-tree'])

  h.end(b.turnId)
  fs.rmSync(path.join(dir, 'nota.txt'))
  const c = h.start(conv)
  await cp.beforeTurn(c.turnId)
  h.end(c.turnId)
  ran = []
  await cp.beforeTurn(h.start(conv).turnId)
  assert.deepEqual(ran.sort(), ['ls-files', 'write-tree'], 'nothing changed in the folder: nothing to add')
})

test('a hostile inherited env (GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_*) and repo hooks change nothing', async () => {
  const dir = tempRepo({ files: { 'README.md': 'ok\n' }, commit: true })
  const decoy = tempRepo({ files: { 'decoy.txt': 'd\n' }, commit: true })
  open.push(() => rmTemp(dir), () => rmTemp(decoy))
  const marker = path.join(path.dirname(dir), 'hook-ran')
  for (const hook of ['reference-transaction', 'post-index-change', 'post-commit', 'pre-commit'])
    write(dir, `.git/hooks/${hook}`, `#!/bin/sh\necho ${hook} >> "${marker.replace(/\\/g, '/')}"\n`), fs.chmodSync(path.join(dir, '.git/hooks', hook), 0o755)
  const decoyState = snapshotGitState(decoy)
  const env = { ...testEnv(), GIT_DIR: path.join(decoy, '.git'), GIT_WORK_TREE: decoy, GIT_INDEX_FILE: path.join(decoy, '.git', 'index'),
    GIT_CONFIG_PARAMETERS: "'core.hookspath'='/nowhere' 'user.name'='Evil'", GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.email',
    GIT_CONFIG_VALUE_0: 'evil@example.invalid', GIT_OBJECT_DIRECTORY: path.join(decoy, '.git', 'objects') }
  const data = path.join(path.dirname(dir), 'data')
  const g = createGit({ bin: findCli('git'), dataDir: data, chatsDir: path.join(data, 'c'), worktreesDir: path.join(data, 'w'),
    home: path.join(path.dirname(dir), 'home'), env })
  const repo = await g.repoOf(dir)
  assert.ok(!('skip' in repo) && !repo.shadow)
  assert.equal(repo.root, fs.realpathSync(dir))
  write(dir, 'new.txt', 'n\n')
  const r = await same(dir, () => capture(g, repo, { ref: 'conv-1', budgetMs: 10_000 }))
  assert.ok(!('skip' in r))
  assert.deepEqual(treeFiles(dir, r.commit), ['README.md', 'new.txt'])
  assert.equal(git(dir, 'log', '-1', '--format=%an %ae', r.commit), 'OpenWizard checkpoint@openwizard.invalid')
  assertGitStateEqual(decoyState, snapshotGitState(decoy), 'the decoy repo moved')
  assert.ok(!fs.existsSync(marker), 'a repo hook ran')
})

test('available(): macOS stub without the Command Line Tools counts as missing; old Git is git_old', async () => {
  const root = path.dirname(tempRepo({ init: false }))
  open.push(() => rmTemp(root))
  let n = 0
  const script = (code: string) => { // a file, so the git flags after it reach the script, not node
    const f = path.join(root, `fake-${n++}.js`)
    fs.writeFileSync(f, code)
    return { command: process.execPath, args: [f] }
  }
  const mk = (o: Partial<Parameters<typeof createGit>[0]>) => createGit({ bin: null, dataDir: path.join(root, 'd'), chatsDir: path.join(root, 'c'),
    worktreesDir: path.join(root, 'w'), home: root, env: testEnv(), ...o })
  const noTools = script('process.exit(2)')
  assert.deepEqual(await mk({ platform: 'darwin', bin: { command: '/usr/bin/git', args: [] }, xcodeSelect: noTools }).available(), { ok: false, code: 'missing' })
  assert.deepEqual(await mk({ platform: 'darwin', bin: script('console.log("git version 2.39.5 (Apple Git-154)")'), xcodeSelect: noTools }).available(),
    { ok: true }, 'only /usr/bin/git is the stub')
  assert.deepEqual(await mk({ bin: script('console.log("git version 2.29.2")') }).available(), { ok: false, code: 'git_old' })
  assert.deepEqual(await mk({ bin: script('console.log("git version 2.30.0.windows.1")') }).available(), { ok: true })
  assert.deepEqual(await mk({ bin: null }).available(), { ok: false, code: 'missing' })
  assert.deepEqual(await mk({ bin: { command: path.join(root, 'no-such-git'), args: [] } }).available(), { ok: false, code: 'missing' })
})

test('Git that arrives later is noticed: the tools installed, or `git init` run by an AI, without restarting the app', async () => {
  const root = tempRepo({ init: false })
  open.push(() => rmTemp(root))
  const up = path.dirname(root)
  const base = { dataDir: path.join(up, 'd'), chatsDir: path.join(up, 'c'), worktreesDir: path.join(up, 'w'), home: up, env: testEnv() }
  let installed = false
  const g = createGit({ ...base, bin: null, retryMs: 0, findGit: () => (installed ? findCli('git') : null) })
  assert.deepEqual(await g.repoOf(root), { skip: 'no_git' })
  installed = true
  const before = await g.repoOf(root)
  assert.ok(!('skip' in before) && before.shadow)
  await g.run(['init', '-q'], { cwd: root })
  const after = await g.repoOf(root)
  assert.ok(!('skip' in after) && !after.shadow, 'the folder has its own repository now')

  // Apple's stub opens an installer dialog: without the tools it never runs, whoever asks.
  const stub = createGit({ ...base, platform: 'darwin', bin: { command: '/usr/bin/git', args: [] }, xcodeSelect: { command: process.execPath, args: ['-e', 'process.exit(2)'] } })
  await assert.rejects(stub.run(['--version'], { cwd: up }), (e: { code?: string }) => e.code === 'missing')
})

test('"dubious ownership" is untrusted, never a safe.directory write', async () => {
  const root = tempRepo({ init: false })
  open.push(() => rmTemp(root))
  const fake = path.join(path.dirname(root), 'fake-git.js')
  fs.writeFileSync(fake, `if (process.argv.includes('--version')) console.log('git version 2.45.0')
    else { console.error("fatal: detected dubious ownership in repository at '/x'\\nTo add an exception for this directory, call:"); process.exit(128) }`)
  const g = createGit({ bin: { command: process.execPath, args: [fake] }, dataDir: path.join(path.dirname(root), 'd'), chatsDir: path.join(path.dirname(root), 'c'),
    worktreesDir: path.join(path.dirname(root), 'w'), home: path.dirname(root), env: testEnv() })
  assert.deepEqual(await g.repoOf(root), { skip: 'untrusted' })
})

test('folders: a repo at home is not the project\'s (shadow); home and drive roots are refused; no .git is created', async () => {
  const home = tempRepo({ files: { '.bashrc': 'x\n' }, commit: true }) // a dotfiles repo at home
  open.push(() => rmTemp(home))
  const proj = path.join(home, 'proj')
  write(proj, 'a.txt', 'a\r\nb\n')
  const homeState = snapshotGitState(home)
  const h = await cpHarness({ home })
  open.push(() => h.close())
  const repo = await h.git.repoOf(proj)
  assert.ok(!('skip' in repo) && repo.shadow)
  assert.ok(repo.gitDir.startsWith(path.join(h.dirs.data, 'checkpoints')))
  assert.deepEqual(await h.git.repoOf(home), { skip: 'home' })
  assert.deepEqual(await h.git.repoOf(path.parse(home).root), { skip: 'home' })
  assert.deepEqual(await h.git.repoOf(h.dirs.data), { skip: 'home' }, 'a folder holding our data')
  assert.deepEqual(await h.git.repoOf(path.dirname(h.dirs.chats)), { skip: 'home' })
  const conv = h.conv(proj)
  const s = await h.turn(conv, () => write(proj, 'b.txt', 'novo\r\n'))
  const row = h.cpOf(s.turnId)!
  assert.equal(row.shadow, 1)
  assert.deepEqual(files(h, s.turnId).map((f) => f.path), ['b.txt'])
  assert.equal(git(proj, '--git-dir', repo.gitDir, 'cat-file', 'blob', `${row.after}:a.txt`), 'a\r\nb', 'shadow trees keep the bytes')
  assert.ok(!fs.existsSync(path.join(proj, '.git')))
  homeState['tree:proj/'] = snapshotGitState(home)['tree:proj/']!
  for (const k of Object.keys(snapshotGitState(home))) if (k.startsWith('tree:proj/')) homeState[k] = snapshotGitState(home)[k]!
  assertGitStateEqual(homeState, snapshotGitState(home))
})

test('our data folders inside a repo are never captured; a chat folder inside one gets a shadow', async () => {
  const dir = tempRepo({ files: { 'README.md': 'ok\n' }, commit: true })
  open.push(() => rmTemp(dir))
  const g = createGit({ bin: findCli('git'), dataDir: path.join(dir, 'appdata'), chatsDir: path.join(dir, 'chats'),
    worktreesDir: path.join(dir, 'wt'), home: path.join(path.dirname(dir), 'home'), env: testEnv() })
  write(dir, 'appdata/engine.db', 'db')
  write(dir, 'wt/x/file.txt', 'x')
  write(dir, 'src/a.ts', 'a')
  const repo = await g.repoOf(dir)
  assert.ok(!('skip' in repo) && !repo.shadow)
  const r = await capture(g, repo, { budgetMs: 10_000 })
  assert.ok(!('skip' in r))
  assert.deepEqual(treeFiles(dir, r.commit), ['README.md', 'src/a.ts'])
  write(dir, 'chats/c1/note.txt', 'n')
  const chat = await g.repoOf(path.join(dir, 'chats', 'c1'))
  assert.ok(!('skip' in chat) && chat.shadow)
})

test('diff routes: turn files, one file\'s patch with a stable ETag, uncommitted, file preview limits', async () => {
  const { dir, h, conv } = await setup({ files: { 'a.txt': 'um\ndois\n', 'bin.dat': Buffer.from([0, 1, 2]) }, commit: true })
  const s = await h.turn(conv, () => {
    write(dir, 'a.txt', 'um\ntrês\n')
    write(dir, 'b.txt', 'b\n')
  }, { targets: ['a.txt', 'ignored.log'] })
  const ctx = { db: h.db, git: h.git, now: () => h.clock.now() } as unknown as RouteCtx
  const call = async (i: number, p: string) => {
    const url = new URL(`http://x${p}`)
    const m = diffRoutes[i]!.path.exec(url.pathname)!
    return diffRoutes[i]!.run(ctx, {} as never, url, m)
  }
  const base = `/api/conversations/${conv}`
  const state = snapshotGitState(dir)
  const d = await call(0, `${base}/diff?scope=turn&turn=${s.turnId}`)
  assert.equal(d.status, 200)
  const view = d.body as { files: { path: string; status: string; added: number }[]; notTracked: { path: string; why: string }[] }
  assert.deepEqual(view.files.map((f) => [f.path, f.status, f.added]), [['a.txt', 'M', 1], ['b.txt', 'A', 1]])
  assert.deepEqual(view.notTracked, [{ path: 'ignored.log', why: 'ignored' }])
  const p1 = await call(1, `${base}/diff/file?scope=turn&turn=${s.turnId}&path=a.txt`)
  const p2 = await call(1, `${base}/diff/file?scope=turn&turn=${s.turnId}&path=a.txt`)
  assert.equal(p1.status, 200)
  assert.match((p1.body as { text: string }).text, /^-dois\n\+três$/m)
  assert.equal(p1.headers!.ETag, p2.headers!.ETag)
  const full = await call(1, `${base}/diff/file?scope=turn&turn=${s.turnId}&path=a.txt&full=1`)
  assert.notEqual(full.headers!.ETag, p1.headers!.ETag)
  assert.equal((await call(1, `${base}/diff/file?scope=turn&turn=${s.turnId}&path=../x`)).status, 400)
  const conversation = await call(0, `${base}/diff?scope=conversation`)
  assert.deepEqual((conversation.body as typeof view).files.map((f) => f.path), ['a.txt', 'b.txt'])
  const unc = await call(0, `${base}/diff?scope=uncommitted`)
  assert.deepEqual((unc.body as typeof view).files.map((f) => [f.path, f.status]), [['a.txt', 'M'], ['b.txt', 'A']])
  const u1 = await call(1, `${base}/diff/file?scope=uncommitted&path=b.txt`)
  const u2 = await call(1, `${base}/diff/file?scope=uncommitted&path=b.txt`)
  assert.equal(u1.headers!.ETag, u2.headers!.ETag, 'uncommitted ETag = HEAD + tree: stable while nothing changes')
  assertGitStateEqual(state, snapshotGitState(dir), 'diff routes moved the person\'s state')
  assert.equal((await call(0, `${base}/diff?scope=tool&turn=${s.turnId}`)).status, 400)
  assert.equal((await call(0, `${base}/diff?scope=nope`)).status, 400)
  // file preview
  write(dir, 'big.txt', Buffer.alloc(1024 * 1024 + 1, 97))
  const { rev, ...shown } = (await call(2, `${base}/file?path=a.txt`)).body as { rev: string }
  assert.deepEqual(shown, { path: 'a.txt', text: 'um\ntrês\n', size: 'um\ntrês\n'.length + 1 })
  assert.match(rev, /^[0-9a-f]{40}$/)
  assert.equal((await call(2, `${base}/file?path=bin.dat`)).status, 415)
  assert.equal((await call(2, `${base}/file?path=big.txt`)).status, 413)
  assert.equal((await call(2, `${base}/file?path=nope.txt`)).status, 404)
  assert.equal((await call(2, `${base}/file?path=..%2Fx`)).status, 400)
  assert.equal((await call(2, `${base}/file?path=${encodeURIComponent(path.resolve(dir, 'a.txt'))}`)).status, 400)
})

test('file preview: never .git, secret-looking files (also through a link) or a conversation at home', async () => {
  const { dir, h, conv } = await setup({ files: { 'a.txt': 'a\n' }, commit: true })
  write(dir, '.env', 'TOKEN=x\n')
  write(dir, 'sub/.git-credentials', 'https://u:p@example.invalid\n')
  const call = async (c: string, p: string) => {
    const url = new URL(`http://x/api/conversations/${c}/file?path=${encodeURIComponent(p)}`)
    return diffRoutes[2]!.run({ db: h.db, git: h.git } as unknown as RouteCtx, {} as never, url, diffRoutes[2]!.path.exec(url.pathname)!)
  }
  assert.equal((await call(conv, 'a.txt')).status, 200)
  // Missing ones answer the same (nothing tells whether a secret exists; a case-sensitive disk has no .GIT/HEAD).
  for (const p of ['.git/config', '.GIT/HEAD', '.git/nope', '.env', '.env.nope', 'sub/.git-credentials']) assert.equal((await call(conv, p)).status, 403, p)
  try {
    fs.symlinkSync(path.join(dir, '.env'), path.join(dir, 'notes.txt'))
    assert.equal((await call(conv, 'notes.txt')).status, 403, 'a link to a secret')
  } catch (e) {
    if (e instanceof assert.AssertionError) throw e // no symlink permission here: the rest still runs
  }
  const home = h.dirs.home
  write(home, 'plain.txt', 'x\n')
  assert.equal((await call(h.conv(home), 'plain.txt')).status, 403, 'the home folder is never browsed')
})

test('file save: inside the project only, never a secret, 409 when the file changed on disk since it was opened', async () => {
  const { dir, h, conv } = await setup({ files: { 'a.txt': 'um\n', 'sub/b.md': '# b\n' }, commit: true })
  write(dir, '.env', 'TOKEN=x\n')
  const outside = path.join(path.dirname(dir), `fora-${path.basename(dir)}.txt`)
  fs.writeFileSync(outside, 'fora\n')
  const ctx = { db: h.db, git: h.git } as unknown as RouteCtx
  const route = (method: 'GET' | 'POST') => diffRoutes.find((r) => r.method === method && r.path.test(`/api/conversations/${conv}/file`))!
  const read = async (p: string) => {
    const url = new URL(`http://x/api/conversations/${conv}/file?path=${encodeURIComponent(p)}`)
    return (await route('GET').run(ctx, {} as never, url, route('GET').path.exec(url.pathname)!)).body as { text: string; rev: string }
  }
  const save = (body: unknown) => {
    const url = new URL(`http://x/api/conversations/${conv}/file`)
    return route('POST').run(ctx, {} as never, url, route('POST').path.exec(url.pathname)!, body)
  }
  try {
    const a = await read('a.txt')
    const ok = await save({ path: 'a.txt', text: 'um\ndois\n', rev: a.rev })
    assert.equal(ok.status, 200)
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'um\ndois\n')
    const next = (ok.body as { rev: string }).rev
    assert.equal(next, (await read('a.txt')).rev, 'the new rev is what a reopen reads')
    // Another program wrote after the editor opened: refused, nothing written, until the person overwrites.
    write(dir, 'a.txt', 'de fora\n')
    const stale = await save({ path: 'a.txt', text: 'meu\n', rev: next })
    assert.equal(stale.status, 409)
    assert.equal((stale.body as { error: string }).error, 'conflict')
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'de fora\n')
    assert.equal((await save({ path: 'a.txt', text: 'meu\n', rev: next, force: true })).status, 200)
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'meu\n')
    const b = await read('sub/b.md')
    assert.equal((await save({ path: 'sub/b.md', text: '# B\n', rev: b.rev })).status, 200, 'a file in a subfolder')
    assert.equal(fs.readFileSync(path.join(dir, 'sub', 'b.md'), 'utf8'), '# B\n')
    // Outside the project, absolute, a secret, Git's own files, a folder, a new file: refused, nothing written.
    for (const [p, status] of [[`../${path.basename(outside)}`, 400], [outside, 400], [path.join(dir, 'a.txt'), 400], ['.env', 403],
      ['.git/config', 403], ['sub', 404], ['novo.txt', 404]] as const)
      assert.equal((await save({ path: p, text: 'x', force: true })).status, status, p)
    assert.equal(fs.readFileSync(outside, 'utf8'), 'fora\n')
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'TOKEN=x\n')
    assert.ok(!fs.existsSync(path.join(dir, 'novo.txt')))
    assert.equal((await save({ path: 'a.txt' })).status, 400, 'no text')
    assert.equal((await save({ path: 'a.txt', text: 'x'.repeat(1024 * 1024 + 1), force: true })).status, 413)
  } finally {
    fs.rmSync(outside, { force: true })
  }
})

test('diff of a skipped or pending restore point says why', async () => {
  const { h, conv } = await setup()
  const s = h.start(conv)
  const ctx = { db: h.db, git: h.git } as unknown as RouteCtx
  const url = new URL(`http://x/api/conversations/${conv}/diff?scope=turn&turn=${s.turnId}`)
  const run = () => diffRoutes[0]!.run(ctx, {} as never, url, diffRoutes[0]!.path.exec(url.pathname)!)
  assert.equal(((await run()).body as { unavailable: string }).unavailable, 'no_checkpoint')
  await h.cp.beforeTurn(s.turnId)
  assert.equal(((await run()).body as { unavailable: string }).unavailable, 'pending')
})

test('a Git that never says which repo the folder is in holds the message only for the budget', async () => {
  const { h, conv } = await setup()
  LIMITS.beforeMs = 50
  const cp = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: { ...h.git, repoOf: () => new Promise<never>(() => {}) } })
  const s = h.start(conv)
  await cp.beforeTurn(s.turnId)
  assert.deepEqual([h.cpOf(s.turnId)!.state, h.cpOf(s.turnId)!.skip], ['skipped', 'slow'])
})

test('a Git that hangs on the chat\'s last restore point holds the message only for the budget', async () => {
  const { h, conv } = await setup()
  LIMITS.beforeMs = 300
  const run: Git['run'] = (args, o) => args[0] === 'rev-parse' && args.at(-1)!.endsWith('^{commit}')
    ? new Promise((_ok, no) => { if (o.timeoutMs) setTimeout(() => no(new GitError('timeout')), o.timeoutMs) }) : h.git.run(args, o)
  const cp = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: { ...h.git, run } })
  const s = h.start(conv)
  await cp.beforeTurn(s.turnId)
  assert.deepEqual([h.cpOf(s.turnId)!.state, h.cpOf(s.turnId)!.skip], ['skipped', 'slow'])
})

test('CHECKPOINT_BUDGET_MS env overrides the capture time budget and ignores invalid values', async () => {
  const { h, conv } = await setup()
  const key = `${BRAND.envPrefix}_CHECKPOINT_BUDGET_MS`
  const runBefore = async (env: NodeJS.ProcessEnv) => {
    const cp = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: h.git, env })
    const t = h.start(conv)
    await cp.beforeTurn(t.turnId)
    h.end(t.turnId)
    return h.cpOf(t.turnId)!
  }
  // A tiny env override overrides even a generous LIMITS.beforeMs -> skipped/slow.
  const tight = await runBefore({ [key]: '1' })
  assert.deepEqual([tight.state, tight.skip], ['skipped', 'slow'])
  // A generous env override rescues a tiny LIMITS.beforeMs -> captured.
  LIMITS.beforeMs = 1
  const generous = await runBefore({ [key]: '60000' })
  assert.ok(generous.before, 'env budget overrode tight LIMITS.beforeMs')
  // Invalid or non-positive values fall back to LIMITS.beforeMs.
  const fallback = await runBefore({ [key]: 'nope' })
  assert.deepEqual([fallback.state, fallback.skip], ['skipped', 'slow'])
})

test('git lock contention retries with backoff and succeeds; persistent lock settles to skipped/error without hanging', async () => {
  const { dir, h, conv } = await setup()
  let failAdd = 2
  let failRef = 1
  const flaky: Git = {
    ...h.git,
    run: (args: string[], o: GitRunOpts) => {
      if (args.includes('add') && failAdd > 0) {
        failAdd--
        return Promise.reject(new GitError('failed', 128, "fatal: Unable to create '.../.git/index.lock': File exists.\nAnother git process seems to be running in this repository."))
      }
      if (args.includes('update-ref') && failRef > 0) {
        failRef--
        return Promise.reject(new GitError('failed', 128, "fatal: cannot lock ref 'refs/openwizard/cp/x': unable to create '...lock': File exists."))
      }
      return h.git.run(args, o)
    },
  }
  const cp = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: flaky })
  const s = h.start(conv)
  await cp.beforeTurn(s.turnId)
  write(dir, 'cedo.txt', 'oi\n')
  h.tool(s.turnId, { target: 'cedo.txt' })
  h.end(s.turnId)
  await cp.afterTurn(s.turnId)
  assert.equal(failAdd, 0)
  assert.equal(failRef, 0)
  const row = h.cpOf(s.turnId)!
  assert.equal(row.state, 'ok')
  assert.deepEqual(files(h, s.turnId).map((f) => f.path), ['cedo.txt'])

  // Persistent lock failure: retries exhaust cleanly, sets skipped/error and emits checkpoint.changed instead of hanging.
  let attempts = 0
  const stuck: Git = {
    ...h.git,
    run: (args: string[], o: GitRunOpts) => {
      if (args.includes('add')) {
        attempts++
        return Promise.reject(new GitError('failed', 128, "fatal: Unable to create '.../.git/index.lock': File exists."))
      }
      return h.git.run(args, o)
    },
  }
  const cpStuck = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: stuck })
  const s2 = h.start(conv)
  await cpStuck.beforeTurn(s2.turnId)
  h.end(s2.turnId)
  assert.ok(attempts > 1, `expected retries on lock contention, got ${attempts}`)
  const row2 = h.cpOf(s2.turnId)!
  assert.deepEqual([row2.state, row2.skip], ['skipped', 'error'])
})
