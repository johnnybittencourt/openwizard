// "Editar a partir daqui" with files: exact bytes back (line endings, filters), every blocker refuses before touching a
// file, crashes and busy files roll back, undo brings the files back while they are still ours. Temp repos only.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test as nodeTest, type TestContext } from 'node:test'
import { createCheckpoints, LIMITS } from './checkpoint.js'
import { GitError, type Git, type GitRunOpts } from './gitexec.js'
import { commit, cpHarness, type CpHarness, git, rmTemp, snapshotGitState, tempRepo, treeBytes, write } from './gitkit.js'
import { armFailpoint } from './model.js'
import { fsIo, type Io } from './rewind.js'
import { pump } from './scheduler.js'
import { accepted, fakeFs, lastTurn, row, rows, run } from './testkit.js'

// Each test spawns dozens of git processes: a loaded Windows machine (antivirus on every spawn) needs more than the
// suite's default 60 s.
const test = (name: string, fn: (t: TestContext) => void | Promise<void>) => nodeTest(name, { timeout: 300_000 }, fn)

// Generous budgets: a loaded machine (antivirus scanning every git spawn) must not turn captures into skips.
const saved = { ...LIMITS, beforeMs: 60_000, otherMs: 60_000 }
Object.assign(LIMITS, saved)
const open: (() => Promise<void> | void)[] = []
afterEach(async () => {
  Object.assign(LIMITS, saved)
  void armFailpoint(undefined)
  for (const f of open.splice(0).reverse()) await f()
})
async function setup(o: Parameters<typeof tempRepo>[0] = { files: { 'README.md': 'ok\n', 'keep.txt': 'keep\n' }, commit: true }, io?: Io) {
  const dir = tempRepo(o)
  const h = await cpHarness({ io })
  open.push(() => rmTemp(dir), () => h.close())
  return { dir, h, conv: h.conv(dir) }
}
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
/** Hash and mtime of every file: a refusal must leave both as they were. */
function stamps(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue
      const f = path.join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory() && !e.isSymbolicLink()) walk(f, r)
      else out[r] = `${e.isSymbolicLink() ? 'link' : sha(fs.readFileSync(f))}:${fs.lstatSync(f).mtimeMs}`
    }
  }
  walk(dir, '')
  return out
}
const objects = (dir: string, gitDir?: string) => git(dir, ...(gitDir ? ['--git-dir', gitDir] : []), 'count-objects', '-v')
const hidden = (h: CpHarness, conv: string) => h.q<{ n: number }>(`SELECT n FROM messages WHERE conversation_id = ? AND deleted_batch IS NOT NULL AND kind <> 'notice'`, conv).length
const err = (h: CpHarness, batchId: string) => JSON.parse(h.rewindOf(batchId).error ?? 'null')
/** The person's Git state minus the working tree (a rewind changes files on purpose; those are checked byte by byte). */
const gitOnly = (dir: string) => Object.fromEntries(Object.entries(snapshotGitState(dir)).filter(([k]) => !k.startsWith('tree:')))
async function preview(h: CpHarness, conv: string, messageId: string) {
  const { rewindRoutes } = await import('./rewind.js')
  const url = new URL(`http://x/api/conversations/${conv}/rewind?messageId=${messageId}`)
  const r = await rewindRoutes[0]!.run({ db: h.db, git: h.git } as never, {} as never, url, rewindRoutes[0]!.path.exec(url.pathname)!)
  return r.body as { turnId: string; files: string[]; notTracked: { path: string; why: string }[]; canFiles: boolean; why?: string; blockers: { path: string; why: string }[] }
}
/** Rewind must refuse with `code` and leave every file (hash and mtime), the messages and the object store as they were. */
async function refuses(h: CpHarness, dir: string, conv: string, messageId: string, code: string) {
  const files = stamps(dir), objs = objects(dir), state = snapshotGitState(dir)
  const p = await preview(h, conv, messageId)
  assert.equal(p.canFiles, false)
  assert.ok(p.blockers.some((b) => b.why === code), `preview blockers ${JSON.stringify(p.blockers)} lack ${code}`)
  assert.equal(objects(dir), objs, 'the preview wrote objects')
  assert.deepEqual(snapshotGitState(dir), state)
  const r = await h.rewind(conv, messageId)
  if (r.refused) assert.equal(r.refused, code)
  else {
    assert.equal(h.rewindOf(r.batchId).state, 'refused')
    assert.equal(err(h, r.batchId).code, code)
  }
  assert.deepEqual(stamps(dir), files, 'a refusal touched a file')
  assert.equal(hidden(h, conv), 0, 'a refusal hid messages')
  return r
}

test('undo brings files and the conversation back together', async () => {
  const { dir, h, conv } = await setup({ files: { 'README.md': 'ok\n', 'keep.txt': 'keep\n', 'c.txt': 'c\n', 'd.txt': 'd one\nd two\nd three\n' }, commit: true })
  const t1 = await h.turn(conv, () => write(dir, 'a.txt', 'one\n'))
  const t2 = await h.turn(conv, () => {
    write(dir, 'a.txt', 'two\n')
    write(dir, 'new/deep/b.txt', 'b\n')
    fs.rmSync(path.join(dir, 'c.txt'))
    fs.renameSync(path.join(dir, 'd.txt'), path.join(dir, 'e.txt'))
  })
  const afterT2 = treeBytes(dir)
  const gitBefore = gitOnly(dir)
  const p = await preview(h, conv, t2.messageId)
  assert.deepEqual([p.canFiles, p.files], [true, ['a.txt', 'c.txt', 'd.txt', 'e.txt', 'new/deep/b.txt']])
  const r = await h.rewind(conv, t2.messageId)
  const row = h.rewindOf(r.batchId)
  assert.equal(row.state, 'done', row.error ?? '')
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(fs.readFileSync(path.join(dir, 'c.txt'), 'utf8'), 'c\n')
  assert.equal(fs.readFileSync(path.join(dir, 'd.txt'), 'utf8'), 'd one\nd two\nd three\n')
  assert.ok(!fs.existsSync(path.join(dir, 'e.txt')))
  assert.ok(!fs.existsSync(path.join(dir, 'new/deep/b.txt')))
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'keep\n')
  assert.deepEqual(gitOnly(dir), gitBefore, 'index, HEAD, branches, config and refs stay')
  assert.ok(hidden(h, conv) > 0, 'the messages from turn 2 are hidden')
  const paths = JSON.parse(row.paths!) as { path: string; wrote: string | null }[]
  assert.deepEqual(paths.filter((x) => x.wrote).map((x) => x.path), ['a.txt', 'c.txt', 'd.txt'])
  await h.undo(r.batchId)
  assert.equal(h.rewindOf(r.batchId).state, 'undone')
  const back = treeBytes(dir)
  for (const k of Object.keys(afterT2)) assert.equal(back[k], afterT2[k], k)
  assert.equal(hidden(h, conv), 0)
  // From the first turn: a.txt goes away, untouched files stay.
  const r1 = await h.rewind(conv, t1.messageId)
  assert.equal(h.rewindOf(r1.batchId).state, 'done', h.rewindOf(r1.batchId).error ?? '')
  assert.ok(!fs.existsSync(path.join(dir, 'a.txt')))
  assert.equal(fs.readFileSync(path.join(dir, 'c.txt'), 'utf8'), 'c\n')
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'keep\n')
})

test('a folder without Git: same rewind through the shadow repo, no .git created', async () => {
  const dir = tempRepo({ init: false, files: { 'notes.md': 'a\r\nb\n' } })
  const h = await cpHarness()
  open.push(() => rmTemp(dir), () => h.close())
  const conv = h.conv(dir)
  const t1 = await h.turn(conv, () => write(dir, 'notes.md', 'mudou\n'))
  const r = await h.rewind(conv, t1.messageId)
  assert.equal(h.rewindOf(r.batchId).state, 'done', h.rewindOf(r.batchId).error ?? '')
  assert.deepEqual(fs.readFileSync(path.join(dir, 'notes.md')), Buffer.from('a\r\nb\n'))
  assert.ok(!fs.existsSync(path.join(dir, '.git')))
})

// --- exact bytes -----------------------------------------------------------------------------------------------------

async function roundTrip(o: Parameters<typeof tempRepo>[0], before: (dir: string) => void, change: (dir: string) => void, file: string) {
  const { dir, h, conv } = await setup(o)
  before(dir)
  const want = fs.readFileSync(path.join(dir, file))
  const t = await h.turn(conv, () => change(dir))
  assert.notDeepEqual(fs.readFileSync(path.join(dir, file)), want)
  const r = await h.rewind(conv, t.messageId)
  assert.equal(h.rewindOf(r.batchId).state, 'done', h.rewindOf(r.batchId).error ?? '')
  assert.deepEqual(fs.readFileSync(path.join(dir, file)), want, 'bytes differ after the rewind')
  return { dir, h, conv }
}
const twoTurns = async (o: Parameters<typeof tempRepo>[0], first: Buffer, file = 'a.txt') => {
  const { dir, h, conv } = await setup(o)
  await h.turn(conv, () => write(dir, file, first)) // created by the agent: untracked, raw recorded
  const t2 = await h.turn(conv, () => write(dir, file, 'changed\n'))
  const r = await h.rewind(conv, t2.messageId)
  assert.equal(h.rewindOf(r.batchId).state, 'done', h.rewindOf(r.batchId).error ?? '')
  assert.deepEqual(fs.readFileSync(path.join(dir, file)), first)
}

test('a `git init` in the middle of a chat keeps its earlier turns restorable', async () => {
  const { dir, h, conv } = await setup({ init: false })
  const first = await h.turn(conv, () => (write(dir, 'a.txt', 'one\n'), void git(dir, 'init', '-q')))
  await h.turn(conv, () => write(dir, 'a.txt', 'two\n'))
  assert.deepEqual(h.q('SELECT DISTINCT shadow, state FROM checkpoints').map((r) => ({ ...r })), [{ shadow: 1, state: 'ok' }], 'one store per chat')
  const r = await h.rewind(conv, first.messageId)
  assert.equal(h.rewindOf(r.batchId).state, 'done', h.rewindOf(r.batchId).error ?? '')
  assert.equal(fs.existsSync(path.join(dir, 'a.txt')), false)
})
test('exact bytes: a CRLF file', () => twoTurns({ files: { 'README.md': 'ok\n' }, commit: true }, Buffer.from('x\r\ny\r\n')))
test('exact bytes: an LF file under autocrlf=true (the raw record, never CRLF)', () =>
  twoTurns({ files: { 'README.md': 'ok\n' }, commit: true, config: { 'core.autocrlf': 'true' } }, Buffer.from('x\ny\n')))
test('exact bytes: mixed endings under autocrlf=true', () =>
  twoTurns({ files: { 'README.md': 'ok\n' }, commit: true, config: { 'core.autocrlf': 'true' } }, Buffer.from('a\r\nb\nc\r\n')))
test('exact bytes: LF committed and clean under autocrlf=true (the index size rule)', async () => void await roundTrip({ files: { 'README.md': 'ok\nlinha\n' }, commit: true }, (dir) => git(dir, 'config', 'core.autocrlf', 'true'),
    (dir) => write(dir, 'README.md', 'ok\nmudou\n'), 'README.md'))
test('exact bytes: a clean/smudge filter pair (LFS-like), committed and agent-made', async () => {
  const filter = path.join(path.dirname(tempRepo({ init: false })), 'filter.js')
  open.push(() => rmTemp(path.dirname(filter)))
  fs.writeFileSync(filter, `let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(process.argv[2]==='clean'?'CLEAN:'+d:d.replace(/^CLEAN:/,'')))`)
  const cmd = (how: string) => `"${process.execPath.replace(/\\/g, '/')}" "${filter.replace(/\\/g, '/')}" ${how}`
  const config = { 'filter.fake.clean': cmd('clean'), 'filter.fake.smudge': cmd('smudge'), 'filter.fake.required': 'true' }
  const { dir, h, conv } = await roundTrip({ config }, (dir) => {
    write(dir, '.gitattributes', '*.dat filter=fake\n')
    write(dir, 'a.dat', 'hello')
    commit(dir)
    assert.equal(git(dir, 'cat-file', 'blob', 'HEAD:a.dat'), 'CLEAN:hello', 'the filter runs')
  }, (dir) => write(dir, 'a.dat', 'world!'), 'a.dat')
  await h.turn(conv, () => write(dir, 'b.dat', 'agent bytes'))
  const t2 = await h.turn(conv, () => write(dir, 'b.dat', 'other'))
  const r = await h.rewind(conv, t2.messageId)
  assert.equal(h.rewindOf(r.batchId).state, 'done', h.rewindOf(r.batchId).error ?? '')
  assert.equal(fs.readFileSync(path.join(dir, 'b.dat'), 'utf8'), 'agent bytes')
})

// --- refuses before touching files -------------------------------------------------------------------------------------

test('refuses: a rewound turn without a restore point (skipped, or late after a crash)', async () => {
  const { dir, h, conv } = await setup()
  const t1 = await h.turn(conv, () => write(dir, 'a.txt', '1\n'))
  LIMITS.paths = 0
  await h.turn(conv, () => write(dir, 'b.txt', '2\n'))
  Object.assign(LIMITS, saved)
  await refuses(h, dir, conv, t1.messageId, 'no_checkpoint')
  const t3 = await h.turn(conv, () => write(dir, 'c.txt', '3\n'))
  h.db.prepare(`UPDATE checkpoints SET state = 'skipped', skip = 'late' WHERE turn_id = ?`).run(t3.turnId)
  const p = await preview(h, conv, t3.messageId)
  assert.deepEqual([p.canFiles, p.why], [false, 'no_checkpoint'])
})

test('refuses: a big file the rewound turns touched', async () => {
  LIMITS.bigBytes = 1024
  const { dir, h, conv } = await setup()
  const t = await h.turn(conv, () => {
    write(dir, 'a.txt', 'a\n')
    write(dir, 'big.bin', Buffer.alloc(4096, 7))
  }, { targets: ['a.txt', 'big.bin'] })
  const p = await preview(h, conv, t.messageId)
  assert.deepEqual(p.notTracked, [{ path: 'big.bin', why: 'big' }])
  await refuses(h, dir, conv, t.messageId, 'big')
})

test('refuses: a file Git ignored before the rewound turns (un-ignored by an edit or add -f) is never deleted', async () => {
  for (const unignore of [(dir: string) => write(dir, '.gitignore', '\n'), (dir: string) => git(dir, 'add', '-f', 'local.db')]) {
    const { dir, h, conv } = await setup({ files: { 'README.md': 'ok\n', '.gitignore': 'local.db\n' }, commit: true })
    write(dir, 'local.db', 'the person\'s data, never captured\n')
    const t = await h.turn(conv, () => unignore(dir), { targets: ['.gitignore'] })
    assert.ok(h.q<{ path: string }>('SELECT path FROM turn_files WHERE turn_id = ?', t.turnId).some((f) => f.path === 'local.db'))
    await refuses(h, dir, conv, t.messageId, 'ignored')
    assert.deepEqual((await preview(h, conv, t.messageId)).blockers, [{ path: 'local.db', why: 'ignored' }])
  }
})

test('refuses: a nested repository (gitlink) and a symlink', async (tc) => {
  const { dir, h, conv } = await setup()
  const t = await h.turn(conv, () => {
    const sub = path.join(dir, 'sub')
    fs.mkdirSync(sub)
    git(sub, 'init', '-q')
    write(sub, 'x.txt', 'x')
    commit(sub)
  })
  await refuses(h, dir, conv, t.messageId, 'gitlink')
  const { dir: d2, h: h2, conv: c2 } = await setup()
  let made = true
  const t2 = await h2.turn(c2, () => {
    try {
      fs.symlinkSync('README.md', path.join(d2, 'ln'))
    } catch {
      made = false
    }
  })
  if (!made) return tc.skip('this system does not let us create symlinks')
  await refuses(h2, d2, c2, t2.messageId, 'symlink')
})

test('refuses: a case-only rename', async () => {
  const { dir, h, conv } = await setup({ files: { 'Readme.md': 'r\n' }, commit: true, config: { 'core.ignorecase': 'false' } })
  const t = await h.turn(conv, () => {
    fs.renameSync(path.join(dir, 'Readme.md'), path.join(dir, 'tmp-name'))
    fs.renameSync(path.join(dir, 'tmp-name'), path.join(dir, 'README.md'))
  })
  await refuses(h, dir, conv, t.messageId, 'case_rename')
})

test('refuses: a folder (of only ignored files) where a file goes back', async () => {
  const { dir, h, conv } = await setup({ files: { '.gitignore': '*.log\n', 'x.txt': 'x\n' }, commit: true })
  const t = await h.turn(conv, () => {
    fs.rmSync(path.join(dir, 'x.txt'))
    write(dir, 'x.txt/only.log', 'ignored')
  })
  await refuses(h, dir, conv, t.messageId, 'dir_in_way')
})

test('refuses: a parent folder that now points outside (symlink, junction on Windows)', async (tc) => {
  const { dir, h, conv } = await setup()
  const t = await h.turn(conv, () => write(dir, 'd/a.txt', 'x\n'))
  const outside = path.join(path.dirname(dir), 'outside')
  write(outside, 'a.txt', 'x\n')
  fs.rmSync(path.join(dir, 'd'), { recursive: true })
  try {
    fs.symlinkSync(outside, path.join(dir, 'd'), 'junction')
  } catch {
    return tc.skip('cannot link folders here')
  }
  const outsideBefore = stamps(outside)
  await refuses(h, dir, conv, t.messageId, 'outside')
  assert.deepEqual(stamps(outside), outsideBefore)
})

test('refuses: the project changed folder since; neither folder is touched', async () => {
  for (const files of [{ commit: true }, { init: false }]) {
    const { dir, h, conv } = await setup({ files: { 'README.md': 'ok\n' }, ...files })
    h.ok(h.cmd('project.create', { projectId: 'proj-12345678', name: 'Site', conversationId: conv }))
    const { messageId } = await h.turn(conv, () => write(dir, 'README.md', 'agent\n'), { targets: ['README.md'] })
    // Inside the old one: the hardest place to tell apart.
    const moved = path.join(dir, 'novo')
    fs.cpSync(dir, path.join(path.dirname(dir), 'copia'), { recursive: true })
    fs.renameSync(path.join(path.dirname(dir), 'copia'), moved)
    h.ok(h.cmd('project.update', { projectId: 'proj-12345678', folder: moved }))
    const before = stamps(dir)
    assert.equal((await preview(h, conv, messageId)).why, 'folder_changed')
    const r = await h.rewind(conv, messageId)
    assert.deepEqual([h.rewindOf(r.batchId).state, err(h, r.batchId).code], ['refused', 'folder_changed'])
    assert.deepEqual(stamps(dir), before)
  }
})

test('refuses: a file someone changed between the rewound turns, or after them', async () => {
  const { dir, h, conv } = await setup()
  const t1 = await h.turn(conv, () => write(dir, 'a.txt', 'agent\n'))
  write(dir, 'a.txt', 'person\n') // between turn 1 and turn 2
  await h.turn(conv, () => write(dir, 'b.txt', 'b\n'))
  await refuses(h, dir, conv, t1.messageId, 'changed_between')
  const { dir: d2, h: h2, conv: c2 } = await setup()
  const u = await h2.turn(c2, () => write(d2, 'a.txt', 'agent\n'))
  write(d2, 'a.txt', 'person after\n')
  await refuses(h2, d2, c2, u.messageId, 'changed_after')
})

test('refuses: another conversation (nested folder, same repo) changed the same file later', async () => {
  const { dir, h, conv } = await setup({ files: { 'sub/x.txt': 'x\n' }, commit: true })
  const t = await h.turn(conv, () => write(dir, 'sub/x.txt', 'from A\n'))
  const other = h.conv(path.join(dir, 'sub'))
  await h.turn(other, () => write(dir, 'sub/x.txt', 'from B\n'))
  await h.turn(other, () => write(dir, 'sub/x.txt', 'from B again\n'))
  const p = await preview(h, conv, t.messageId)
  assert.ok(p.blockers.some((b) => b.why === 'other_conversation' && b.path === 'sub/x.txt'), JSON.stringify(p.blockers))
  assert.deepEqual(p.blockers.filter((b) => b.why === 'other_conversation'), [{ path: 'sub/x.txt', why: 'other_conversation' }])
  await refuses(h, dir, conv, t.messageId, 'changed_after') // the first blocker wins; both are listed
})

test('refuses: an agent working in an overlapping folder; queue not empty; not the first message', async () => {
  const { dir, h, conv } = await setup()
  const t = await h.turn(conv, () => write(dir, 'a.txt', 'a\n'), { text: 'primeira' })
  const other = h.conv(path.join(dir, 'sub-folder'))
  const busy = h.start(other)
  const p = await preview(h, conv, t.messageId)
  assert.ok(p.blockers.some((b) => b.why === 'busy_folder'))
  assert.equal((await h.rewind(conv, t.messageId)).refused, 'busy_folder')
  h.end(busy.turnId)
  h.db.prepare(`INSERT INTO deliveries (id, message_id, conversation_id, agent_id, lane, sender_kind, root_id, state, created_at, updated_at)
    SELECT 'q1', NULL, c.id, c.agent_id, c.id || ':' || c.agent_id, 'person', 'q1', 'queued', 0, 0 FROM conversations c WHERE c.id = ?`).run(conv)
  assert.equal((await h.rewind(conv, t.messageId)).refused, 'queue_not_empty')
  h.db.prepare(`UPDATE deliveries SET state = 'cancelled' WHERE id = 'q1'`).run()
  const reply = 'reply-1'
  h.db.prepare(`INSERT INTO messages (id, conversation_id, author, agent_id, turn_id, kind, text, created_at)
    SELECT ?, id, 'agent', agent_id, ?, 'text', 'ok', 0 FROM conversations WHERE id = ?`).run(reply, t.turnId, conv)
  assert.equal((await h.rewind(conv, reply)).refused, 'not_first')
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a\n')
})

// --- crashes, busy files, undo ------------------------------------------------------------------------------------------

async function rewound(io?: Io) {
  const s = await setup({ files: { 'README.md': 'ok\n', 'c.txt': 'c\n' }, commit: true }, io)
  const { dir, h, conv } = s
  await h.turn(conv, () => write(dir, 'a.txt', 'one\n'))
  const t2 = await h.turn(conv, () => {
    write(dir, 'a.txt', 'two\n')
    write(dir, 'b.txt', 'b\n')
    fs.rmSync(path.join(dir, 'c.txt'))
  })
  return { ...s, t2, afterT2: treeBytes(dir) }
}
const atTurn1 = (dir: string) => {
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(fs.readFileSync(path.join(dir, 'c.txt'), 'utf8'), 'c\n')
  assert.ok(!fs.existsSync(path.join(dir, 'b.txt')))
}

for (const fp of ['cp.after_backup', 'rewind.mid_restore', 'rewind.before_done'] as const)
  test(`a crash at ${fp}, then the next boot: nothing lost`, async () => {
    const { dir, h, conv, t2, afterT2 } = await rewound()
    void armFailpoint(fp)
    const r = await h.rewind(conv, t2.messageId)
    await h.reopen()
    const row = h.rewindOf(r.batchId)
    if (fp === 'cp.after_backup') {
      assert.deepEqual([row.state, err(h, r.batchId)?.code], ['refused', 'interrupted'])
      assert.deepEqual(treeBytes(dir), afterT2, 'files untouched')
    } else {
      assert.equal(row.state, 'done', row.error ?? '')
      atTurn1(dir)
      assert.ok(hidden(h, conv) > 0)
    }
  })

test('a crash in the middle of an undo: the next boot finishes it', async () => {
  const { dir, h, conv, t2, afterT2 } = await rewound()
  const r = await h.rewind(conv, t2.messageId)
  void armFailpoint('rewind.mid_restore')
  await h.undo(r.batchId)
  assert.equal(h.rewindOf(r.batchId).state, 'undoing')
  await h.reopen()
  assert.equal(h.rewindOf(r.batchId).state, 'undone')
  assert.deepEqual(treeBytes(dir), afterT2)
})

/** fs with EBUSY on chosen calls (works the same on every OS). */
function busyIo(rule: (op: string, p: string) => boolean): Io {
  const wrap = <A extends unknown[], R>(op: string, fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    if (rule(op, String(a[0]))) throw Object.assign(new Error(`EBUSY: ${op}`), { code: 'EBUSY' })
    return fn(...a)
  }
  return { lstat: wrap('lstat', fsIo.lstat), unlink: wrap('unlink', fsIo.unlink), readFile: fsIo.readFile, writeFile: wrap('writeFile', fsIo.writeFile),
    rename: wrap('rename', fsIo.rename), mkdir: fsIo.mkdir, chmod: fsIo.chmod, realpath: fsIo.realpath }
}

test('a file busy for a moment is retried; one busy for good fails the rewind and rolls back', async () => {
  let flaky = 2
  const { dir, h, conv, t2 } = await rewound(busyIo((op, p) => op === 'rename' && p.endsWith('.tmp') && flaky-- > 0))
  const r = await h.rewind(conv, t2.messageId)
  assert.equal(h.rewindOf(r.batchId).state, 'done', 'two EBUSY then fine: retried')
  atTurn1(dir)
  let busy = false
  const s = await rewound(busyIo((op, p) => busy && op === 'unlink' && path.basename(p) === 'b.txt'))
  busy = true
  const r2 = await s.h.rewind(s.conv, s.t2.messageId)
  assert.deepEqual([s.h.rewindOf(r2.batchId).state, err(s.h, r2.batchId)], ['failed', { code: 'locked', paths: ['b.txt'] }])
  assert.deepEqual(treeBytes(s.dir), s.afterT2, 'rolled back to the backup')
  assert.equal(hidden(s.h, s.conv), 0, 'messages never hidden on failure')
})

test('a failed roll back is undone from the backup once the file is free', async () => {
  let busy = false
  const { dir, h, conv, t2, afterT2 } = await rewound(busyIo((op, p) => busy && op === 'rename' && path.basename(p).startsWith('.a.txt.')))
  busy = true
  const r = await h.rewind(conv, t2.messageId)
  assert.deepEqual([h.rewindOf(r.batchId).state, err(h, r.batchId).code], ['failed', 'rollback_failed'])
  busy = false
  await h.undo(r.batchId)
  assert.equal(h.rewindOf(r.batchId).state, 'undone')
  assert.deepEqual(treeBytes(dir), afterT2)
})

test('undo waits while an agent works here or in an overlapping folder, or while another rewind is open', async () => {
  let busy = false
  const { dir, h, conv, t2, afterT2 } = await rewound(busyIo((op, p) => busy && op === 'rename' && path.basename(p).startsWith('.a.txt.')))
  busy = true
  const r = await h.rewind(conv, t2.messageId)
  assert.deepEqual([h.rewindOf(r.batchId).state, err(h, r.batchId).code], ['failed', 'rollback_failed'])
  busy = false
  const files = stamps(dir)
  const own = h.start(conv)
  assert.equal((await h.undo(r.batchId)).refused, 'busy', 'a turn in this conversation')
  h.end(own.turnId)
  const near = h.start(h.conv(path.join(dir, 'pasta')))
  assert.equal((await h.undo(r.batchId)).refused, 'busy_folder', 'a turn in a folder inside this one')
  h.end(near.turnId)
  h.db.prepare(`INSERT INTO rewinds (batch_id, conversation_id, message_id, turn_id, from_n, files, state, root, created_at)
    SELECT 'rw-open', conversation_id, message_id, turn_id, from_n, files, 'checking', root, created_at FROM rewinds WHERE batch_id = ?`).run(r.batchId)
  assert.equal((await h.undo(r.batchId)).refused, 'rewinding', 'one open rewind per conversation')
  assert.deepEqual(stamps(dir), files, 'nothing touched while refused')
  h.db.prepare(`DELETE FROM rewinds WHERE batch_id = 'rw-open'`).run()
  assert.deepEqual(await h.undo(r.batchId), {})
  assert.equal(h.rewindOf(r.batchId).state, 'undone')
  assert.deepEqual(treeBytes(dir), { ...afterT2, 'tree:pasta/': 'dir' }, 'the backup is back (pasta/ is the other conversation)')
})

test('a failed roll back is not undone over a file changed since; nothing is touched and undo is gone', async () => {
  let busy = false
  const { dir, h, conv, t2 } = await rewound(busyIo((op, p) => busy && op === 'rename' && path.basename(p).startsWith('.a.txt.')))
  busy = true
  const r = await h.rewind(conv, t2.messageId)
  assert.deepEqual([h.rewindOf(r.batchId).state, err(h, r.batchId).code], ['failed', 'rollback_failed'])
  busy = false
  write(dir, 'a.txt', 'the agent kept working\n')
  const files = stamps(dir)
  assert.deepEqual(await h.undo(r.batchId), {})
  assert.deepEqual([h.rewindOf(r.batchId).state, err(h, r.batchId)], ['failed', { code: 'changed_after_rewind', paths: ['a.txt'] }])
  assert.deepEqual(stamps(dir), files)
  assert.equal((await h.undo(r.batchId)).refused, 'too_late', 'the disk moved on: no undo any more')
})

test('undo is refused while a file changed after the rewind; nothing is touched', async () => {
  const { dir, h, conv, t2 } = await rewound()
  const r = await h.rewind(conv, t2.messageId)
  write(dir, 'a.txt', 'edited by the person\n')
  const files = stamps(dir)
  await h.undo(r.batchId)
  assert.deepEqual([h.rewindOf(r.batchId).state, err(h, r.batchId)], ['done', { code: 'changed_after_rewind', paths: ['a.txt'] }])
  assert.deepEqual(stamps(dir), files)
})

test('while files are restored, a conversation in an overlapping folder waits (pump holds its lane)', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let hold = false
  const io: Io = { ...fsIo, async writeFile(p, b) {
    if (hold) await gate
    return fsIo.writeFile(p, b)
  } }
  const { dir, h, conv, t2 } = await rewound(io)
  const other = h.conv(path.join(dir, 'pasta'))
  hold = true
  const batchId = 'rw-1'
  h.ok(h.cmd('conversation.rewind', { conversationId: conv, messageId: t2.messageId, batchId, files: true }))
  h.rewinder.kick()
  while (h.rewindOf(batchId).state === 'checking') await new Promise((r) => setTimeout(r, 20))
  h.ok(h.cmd('message.send', { conversationId: other, messageId: 'm-other', text: 'oi' }))
  pump(h.db, h.clock)
  const d = h.q<{ state: string; hold_reason: string | null }>(`SELECT state, hold_reason FROM deliveries WHERE message_id = 'm-other'`)[0]!
  assert.deepEqual({ ...d }, { state: 'queued', hold_reason: 'lane_busy' })
  release()
  await h.rewinder.idle()
  assert.equal(h.rewindOf(batchId).state, 'done')
  pump(h.db, h.clock)
  assert.equal(h.q<{ state: string }>(`SELECT state FROM deliveries WHERE message_id = 'm-other'`)[0]!.state, 'starting')
})

test('the preview writes nothing, not even objects (shadow repos too)', async () => {
  const dir = tempRepo({ init: false, files: { 'a.txt': 'a\n' } })
  const h = await cpHarness()
  open.push(() => rmTemp(dir), () => h.close())
  const conv = h.conv(dir)
  const t = await h.turn(conv, () => write(dir, 'a.txt', 'b\n'))
  const repo = await h.git.repoOf(dir)
  assert.ok(!('skip' in repo))
  const before = [objects(dir, repo.gitDir), fs.readFileSync(path.join(repo.gitDir, 'index')).toString('base64'), JSON.stringify(stamps(dir))]
  const p = await preview(h, conv, t.messageId)
  assert.deepEqual([p.canFiles, p.files], [true, ['a.txt']])
  assert.deepEqual([objects(dir, repo.gitDir), fs.readFileSync(path.join(repo.gitDir, 'index')).toString('base64'), JSON.stringify(stamps(dir))], before)
})

test('end to end: a recorded Write turn through the engine gets its restore point, and rewinds and undoes', async () => {
  const dir = tempRepo({ files: { 'README.md': 'ok\n' }, commit: true })
  open.push(() => rmTemp(dir))
  const spawn = { recording: 'claude-edit-file', env: { FS: fakeFs([{ at: 22, write: { 'a.txt': 'oi' } }]) } } // with the tool_use line
  await run({ recordings: { claude: [spawn] } }, async (te) => {
    accepted(te.cmd('agent.create', { agentId: 'ana', name: 'Ana', provider: 'claude', model: 'haiku', level: 'edits' }))
    accepted(te.cmd('conversation.create', { conversationId: 'c1', agentId: 'ana', cwd: dir }))
    accepted(te.cmd('message.send', { conversationId: 'c1', messageId: 'm1', text: 'Crie a.txt com o texto oi.' }))
    await te.idle()
    await te.engine.kit!.git.drain()
    const t = lastTurn(te)
    assert.equal(t.state, 'completed', JSON.stringify(t))
    const cp = row(te, 'SELECT * FROM checkpoints WHERE turn_id = ?', t.id)
    assert.equal(cp.state, 'ok', JSON.stringify(cp))
    assert.deepEqual(rows(te, 'SELECT path, status FROM turn_files WHERE turn_id = ?', t.id), [{ path: 'a.txt', status: 'A' }])
    accepted(te.cmd('conversation.rewind', { conversationId: 'c1', messageId: 'm1', batchId: 'b1', files: true }))
    await te.engine.kit!.rewinder.idle()
    assert.equal(row(te, `SELECT state FROM rewinds WHERE batch_id = 'b1'`).state, 'done')
    assert.ok(!fs.existsSync(path.join(dir, 'a.txt')))
    accepted(te.cmd('rewind.undo', { batchId: 'b1' }))
    await te.engine.kit!.rewinder.idle()
    assert.equal(row(te, `SELECT state FROM rewinds WHERE batch_id = 'b1'`).state, 'undone')
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'oi')
  })
})

test('checkpoint arriving after turn end emits checkpoint.changed and unblocks rewind preview; transient lock on preview retries', async () => {
  const { dir, h, conv } = await setup()
  let lockOnAfter = 1
  const flakyGit: Git = {
    ...h.git,
    run: (args: string[], o: GitRunOpts) => {
      if (args.includes('add') && lockOnAfter > 0) {
        lockOnAfter--
        return Promise.reject(new GitError('failed', 128, "fatal: Unable to create '.../.git/index.lock': File exists."))
      }
      return h.git.run(args, o)
    },
  }
  const cp = createCheckpoints({ db: h.db, facts: h.facts, clock: h.clock, git: flakyGit })
  const s = h.start(conv)
  await h.cp.beforeTurn(s.turnId)
  write(dir, 'cedo.txt', 'oi\n')
  h.tool(s.turnId, { target: 'cedo.txt' })
  h.end(s.turnId)

  // Dialog opened immediately after turn end while afterTurn checkpoint is still pending.
  const early = await preview(h, conv, s.messageId)
  assert.equal(early.canFiles, false)
  assert.equal(early.why, 'no_checkpoint')

  const seqBefore = h.q<{ seq: number }>('SELECT coalesce(max(seq), 0) seq FROM events')[0]!.seq
  await cp.afterTurn(s.turnId)
  assert.equal(lockOnAfter, 0)

  // Engine emitted checkpoint.changed when the restore point landed so the UI re-evaluates preview.
  const evs = h.q<{ type: string; data: string }>(
    `SELECT type, data FROM events WHERE stream = ? AND seq > ? AND type = 'checkpoint.changed'`,
    `conv:${conv}`, seqBefore,
  )
  assert.equal(evs.length, 1)
  const payload = JSON.parse(evs[0]!.data) as { turnId: string; cp: { state: string; files: number } }
  assert.equal(payload.turnId, s.turnId)
  assert.equal(payload.cp.state, 'ok')
  assert.equal(payload.cp.files, 1)

  const ready = await preview(h, conv, s.messageId)
  assert.equal(ready.canFiles, true)
  assert.deepEqual(ready.files, ['cedo.txt'])

  // External edit + transient git lock during preview hash-object: retries and still reports changed_after.
  write(dir, 'cedo.txt', 'mexi\n')
  let lockOnHash = 1
  const flakyPreviewGit: Git = {
    ...h.git,
    run: (args: string[], o: GitRunOpts) => {
      if (args.includes('hash-object') && lockOnHash > 0) {
        lockOnHash--
        return Promise.reject(new GitError('failed', 128, "fatal: Unable to create '.../.git/index.lock': File exists."))
      }
      return h.git.run(args, o)
    },
  }
  const { rewindRoutes } = await import('./rewind.js')
  const url = new URL(`http://x/api/conversations/${conv}/rewind?messageId=${s.messageId}`)
  const res = await rewindRoutes[0]!.run({ db: h.db, git: flakyPreviewGit } as never, {} as never, url, rewindRoutes[0]!.path.exec(url.pathname)!)
  const body = res.body as { canFiles: boolean; why?: string; blockers: { path: string; why: string }[] }
  assert.equal(lockOnHash, 0)
  assert.equal(body.canFiles, false)
  assert.equal(body.why, 'changed_after')
  assert.deepEqual(body.blockers, [{ path: 'cedo.txt', why: 'changed_after' }])
})
