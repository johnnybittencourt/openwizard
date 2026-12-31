import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { parseNote, renameLinks } from './markdown.js'
import { indexFile, KnowledgeError, migrate, MIGRATIONS, onVaultChange, Vault } from './vault.js'

const dirs: string[] = []
const vaults: Vault[] = []
after(() => {
  for (const v of vaults) v.close()
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

function tmp(): string {
  const d = fs.mkdtempSync(path.join(tmpdir(), 'oc-kb-'))
  dirs.push(d)
  return d
}

function open(root = tmp()): { v: Vault; dir: string; root: string } {
  const dir = path.join(root, 'vault')
  const v = new Vault(dir, path.join(root, 'data', 'knowledge.sqlite'))
  vaults.push(v)
  return { v, dir, root }
}

const put = (dir: string, rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
  fs.writeFileSync(path.join(dir, rel), text)
}

function code(fn: () => unknown): number {
  try {
    fn()
  } catch (err) {
    if (err instanceof KnowledgeError) return err.status
    throw err
  }
  return 0
}

test('markdown: frontmatter, wikilinks with anchors/aliases/embeds, tags and title; code is ignored', () => {
  const text = [
    '---',
    'title: "Decisão sobre auth"',
    'tags: [arquitetura, "#Seguranca"]',
    'aliases:',
    '  - auth',
    '  - login',
    'nested:',
    '  child: x',
    '---',
    '# Heading ignored for title',
    'See [[Other Note]], [[folder/Deep.md#Section|the deep one]] and ![[Embedded]] and ![[pic.png]].',
    'Tags: #projeto/x #2026 and url http://x.test/a#frag &#123;',
    '```',
    '[[NotALink]] #notatag',
    '```',
    'inline `[[Nope]]` done',
  ].join('\n')
  const p = parseNote(text, 'a/Note.md')
  assert.equal(p.title, 'Decisão sobre auth')
  assert.deepEqual(p.frontmatter.aliases, ['auth', 'login'])
  assert.deepEqual(p.links, [{ target: 'other note' }, { target: 'folder/deep', anchor: 'Section', alias: 'the deep one' }, { target: 'embedded' }])
  assert.deepEqual(p.tags, ['arquitetura', 'projeto/x', 'seguranca'])
  assert.equal(parseNote('no heading here', 'x/My File.md').title, 'My File')
  assert.equal(parseNote('# Real title\nbody', 'x/f.md').title, 'Real title')
  assert.equal(
    renameLinks('[[Old]] [[old#h|alias]] `[[Old]]` [[other]]', (t) => (t === 'old' ? 'New' : undefined)),
    '[[New]] [[New#h|alias]] `[[Old]]` [[other]]',
  )
})

test('migrations: versioned, idempotent, transactional, and a newer index is refused', () => {
  const file = path.join(tmp(), 'k.sqlite')
  let db = new DatabaseSync(file)
  assert.equal(migrate(db), MIGRATIONS.length)
  assert.equal(migrate(db), MIGRATIONS.length, 'running again changes nothing')
  // A later version (v2) applies on top of v1; a failing one rolls back and keeps the version.
  assert.equal(migrate(db, [...MIGRATIONS, 'ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0']), MIGRATIONS.length + 1)
  assert.throws(() => migrate(db, [...MIGRATIONS, 'SELECT 1', 'CREATE TABLE x (a); SELECT nope FROM nowhere']))
  assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, MIGRATIONS.length + 1)
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'x'").get(), undefined, 'the failed step left nothing behind')
  db.close()
  db = new DatabaseSync(file)
  assert.throws(() => migrate(db), /newer than this app/)
  db.close()
})

test('criterion 11: a scan leaves no WAL behind (it used to stay as big as the first index)', () => {
  const { v, dir, root } = open()
  for (let i = 0; i < 300; i++) put(dir, `n${i}.md`, `# N${i}\n\n${'texto de nota com acentuação '.repeat(200)}`)
  assert.equal(v.sync().added, 300)
  const wal = path.join(root, 'data', 'knowledge.sqlite-wal')
  assert.equal(fs.existsSync(wal) ? fs.statSync(wal).size : 0, 0)
  assert.equal(v.search('acentuacao').total, 300)
  v.create('nova.md', '# Nova')
  v.sync()
  assert.ok(fs.statSync(wal).size > 0, 'a scan that finds nothing new leaves the disk alone')
})

test('existing files come in as unknown, outside edits as external, app writes as user; never as an agent', () => {
  const root = tmp()
  put(path.join(root, 'vault'), 'Old.md', '# Old\nwritten before the app')
  put(path.join(root, 'vault'), '.obsidian/workspace.md', 'hidden: not indexed')
  const { v, dir } = open(root)
  assert.deepEqual(v.sync(), { added: 1, changed: 0, removed: 0, renamed: 0 })
  assert.equal(v.revisions('Old.md')[0]!.author.kind, 'unknown')
  assert.equal(v.list().total, 1)

  v.create('notes/New.md', '# New\nlinks to [[Old]]')
  put(dir, 'Old.md', '# Old\nedited in Obsidian')
  assert.deepEqual(v.sync(), { added: 0, changed: 1, removed: 0, renamed: 0 })
  assert.equal(v.sync().changed, 0, 'a second scan finds nothing new')
  const kinds = v.revisions('Old.md').map((r) => `${r.rev}:${r.author.kind}:${r.action}`)
  assert.deepEqual(kinds, ['2:external:edit', '1:unknown:import'])
  assert.equal(v.revisions('notes/New.md')[0]!.author.kind, 'user')
  assert.ok(!JSON.stringify(v.db.prepare('SELECT * FROM revisions').all()).includes('"agent"'))
})

test('edit with a stale hash is a conflict and writes nothing; read gives backlinks and resolved links', () => {
  const { v, dir } = open()
  const a = v.create('A.md', '# A\nsee [[B]] and [[Missing]] #topic')
  v.create('B.md', '# B\nback to [[a|the A note]]')
  const b = v.read('B.md')
  assert.deepEqual(b.backlinks, [{ path: 'A.md', title: 'A' }])
  assert.deepEqual(v.read('A.md').links.map((l) => l.path), ['B.md', null])
  assert.deepEqual(v.read('A.md').tags, ['topic'])

  put(dir, 'A.md', '# A\nchanged by another program')
  assert.equal(code(() => v.edit('A.md', '# A\nmine', a.hash)), 409)
  assert.equal(fs.readFileSync(path.join(dir, 'A.md'), 'utf8'), '# A\nchanged by another program', 'the other program’s text is kept')
  const cur = v.read('A.md')
  const saved = v.edit('A.md', '# A\nmine, on top of theirs', cur.hash)
  assert.notEqual(saved.hash, cur.hash)
  assert.deepEqual(v.revisions('A.md').map((r) => `${r.author.kind}:${r.action}`), ['user:edit', 'external:edit', 'user:create'])
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp files left')
})

test('rename moves the note, keeps its history and rewrites links (plain and path-style) in other notes', () => {
  const { v, dir } = open()
  v.create('topics/Auth.md', '# Auth')
  v.create('Index.md', 'plain [[Auth]], aliased [[auth#Flow|login flow]], path [[topics/Auth]], code `[[Auth]]`')
  const r = v.rename('topics/Auth.md', 'decisions/Authentication.md')
  assert.deepEqual(r.updated, ['Index.md'])
  assert.equal(fs.readFileSync(path.join(dir, 'Index.md'), 'utf8'), 'plain [[Authentication]], aliased [[Authentication#Flow|login flow]], path [[decisions/Authentication]], code `[[Auth]]`')
  assert.ok(!fs.existsSync(path.join(dir, 'topics', 'Auth.md')))
  assert.deepEqual(v.backlinks('decisions/Authentication.md'), [{ path: 'Index.md', title: 'Index' }])
  assert.deepEqual(v.revisions('decisions/Authentication.md').map((x) => x.action), ['rename', 'create'])
  assert.equal(code(() => v.rename('Index.md', 'decisions/Authentication.md')), 409)

  // A rename done in Obsidian (file moved, same content) keeps the history too.
  fs.renameSync(path.join(dir, 'Index.md'), path.join(dir, 'Home.md'))
  assert.deepEqual(v.sync(), { added: 0, changed: 0, removed: 0, renamed: 1 })
  assert.deepEqual(v.revisions('Home.md').map((x) => `${x.author.kind}:${x.action}`), ['external:rename', 'user:edit', 'user:create'])
})

test('delete needs confirmation; rollback restores any revision, deleted notes included', () => {
  const { v, dir } = open()
  v.create('N.md', 'version 1')
  const h2 = v.edit('N.md', 'version 2', v.read('N.md').hash).hash
  assert.equal(code(() => v.remove('N.md', 'yes')), 400)
  v.remove('N.md', 'N.md')
  assert.ok(!fs.existsSync(path.join(dir, 'N.md')))
  assert.equal(v.search('version').total, 0)
  assert.equal(v.revisions('N.md')[0]!.action, 'delete')
  v.rollback('N.md', 1)
  assert.equal(fs.readFileSync(path.join(dir, 'N.md'), 'utf8'), 'version 1')
  assert.equal(v.revisionContent('N.md', 2), 'version 2')
  assert.equal(code(() => v.rollback('N.md', 2, h2)), 409, 'stale hash')
  v.rollback('N.md', 2, v.read('N.md').hash)
  assert.equal(v.read('N.md').content, 'version 2')
  assert.deepEqual(v.revisions('N.md').map((r) => r.action), ['rollback', 'rollback', 'delete', 'edit', 'create'])
})

test('search: FTS5 over title and body, accents folded, paginated, operators stripped, snippet marks hits', () => {
  const { v } = open()
  for (let i = 0; i < 25; i++) v.create(`n${String(i).padStart(2, '0')}.md`, `# Nota ${i}\nautenticação com token rotativo número ${i}`)
  v.create('other.md', '# Outra\nnada a ver')
  const r = v.search('autenticacao', { limit: 10 })
  assert.equal(r.total, 25)
  assert.equal(r.results.length, 10)
  assert.match(r.results[0]!.snippet, /«autenticação»/)
  assert.equal(v.search('autent rotat', { limit: 10, offset: 20 }).results.length, 5)
  assert.equal(v.search('Outra').results[0]!.path, 'other.md', 'title hit')
  assert.equal(v.search('" OR NEAR( *').total, 0, 'FTS syntax in the query is not an error')
})

test('secrets block a save (warn-level only with force); bad paths and links out of the vault are refused', () => {
  const { v, dir, root } = open()
  assert.equal(code(() => v.create('s.md', 'chave sk-FAKE0123456789abcdefghij')), 422)
  assert.ok(!fs.existsSync(path.join(dir, 's.md')))
  const random = 'id Zq8Xv2Lm9Pw4Rt7Yb3Nc6Hd1Jk5Gf0Sa'
  assert.equal(code(() => v.create('w.md', random)), 422)
  v.create('w.md', random, { kind: 'user' }, true)
  v.create('img.md', 'images: ["attachments/lp9x2k7q-9f3a1c7e-Zq8Xv2Lm9Pw4Rt7Yb3Nc6Hd1Jk5Gf0Sa.png"]') // our image names are never a secret
  for (const bad of ['../x.md', 'a/../../x.md', '.obsidian/x.md', 'C:/x.md', 'x.txt', 'a//b.md', 'con:x.md']) assert.equal(code(() => v.create(bad, 'x')), 400, bad)
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'secret.md'), 'outside the vault')
  fs.symlinkSync(outside, path.join(dir, 'linked'), 'junction')
  v.sync()
  assert.ok(!v.list().notes.some((n) => n.path.startsWith('linked/')), 'links are not followed')
  assert.equal(code(() => v.create('linked/new.md', 'x')), 400)
  assert.ok(!fs.existsSync(path.join(outside, 'new.md')))
})

test('graph: nodes and resolved edges, filterable by folder/tag, with optional missing targets', () => {
  const { v } = open()
  v.create('a/One.md', '[[Two]] [[Ghost]] #x')
  v.create('a/Two.md', '[[One]]')
  v.create('b/Three.md', '[[One]] #x')
  const g = v.graph()
  assert.equal(g.nodes.length, 3)
  assert.equal(g.edges.length, 3)
  const withMissing = v.graph({ missing: true })
  assert.ok(withMissing.nodes.some((n) => n.missing && n.title === 'ghost'))
  assert.equal(v.graph({ folder: 'a' }).edges.length, 2)
  assert.deepEqual(v.graph({ tag: 'x' }).nodes.map((n) => n.path).sort(), ['a/One.md', 'b/Three.md'])
})

test('watcher picks up an outside edit by itself', async () => {
  const { v, dir } = open()
  v.watch()
  put(dir, 'Live.md', '# Live\nfrom outside')
  const until = Date.now() + 5000
  while (v.list().total === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 100))
  assert.equal(v.list().notes[0]?.path, 'Live.md')
  assert.equal(v.revisions('Live.md')[0]!.author.kind, 'unknown', 'first file of a fresh index')
})

// Scale: KB_SCALE=5000 node --test dist/server/knowledge.test.js (numbers in TESTING §3.12). The suite runs 500.
test('scale: synthetic vault indexes, searches and reindexes within bounds', () => {
  const n = Number(process.env.KB_SCALE ?? 500)
  const root = tmp()
  const dir = path.join(root, 'vault')
  const words = ['projeto', 'decisão', 'arquitetura', 'segurança', 'cliente', 'deploy', 'banco', 'fila', 'cache', 'teste']
  for (let i = 0; i < n; i++) {
    const body = Array.from({ length: 300 }, (_, j) => words[(i * 7 + j * 13) % words.length]).join(' ')
    put(dir, `f${i % 20}/nota-${i}.md`, `---\ntags: [t${i % 10}]\n---\n# Nota ${i}\n${body}\n[[nota-${(i + 1) % n}]] [[nota-${(i * 3) % n}]]\n`)
  }
  const { v } = open(root)
  let t = performance.now()
  const s = v.sync()
  const indexMs = performance.now() - t
  assert.equal(s.added, n)
  t = performance.now()
  const r = v.search('arquitetura seguranca', { limit: 20 })
  const searchMs = performance.now() - t
  t = performance.now()
  assert.deepEqual(v.sync(), { added: 0, changed: 0, removed: 0, renamed: 0 })
  const rescanMs = performance.now() - t
  t = performance.now()
  const g = v.graph()
  const graphMs = performance.now() - t
  t = performance.now()
  v.edit('f0/nota-0.md', '# Nota 0\nreescrita [[nota-1]]', v.read('f0/nota-0.md').hash)
  const editMs = performance.now() - t
  const vaultBytes = [...fs.readdirSync(dir, { recursive: true }) as string[]].reduce((sum, f) => sum + (f.endsWith('.md') ? fs.statSync(path.join(dir, f)).size : 0), 0)
  v.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const st = v.stats()
  console.log(`[scale] notes=${n} index=${indexMs.toFixed(0)}ms search=${searchMs.toFixed(1)}ms (total ${r.total}) rescan=${rescanMs.toFixed(0)}ms graph=${graphMs.toFixed(0)}ms edit=${editMs.toFixed(1)}ms (${g.edges.length} edges) vault=${(vaultBytes / 1048576).toFixed(1)}MB db=${(st.dbBytes / 1048576).toFixed(1)}MB`)
  assert.equal(r.total, n)
  assert.equal(g.nodes.length, n)
  assert.ok(g.edges.length > n, `${g.edges.length} edges`)
  assert.ok(searchMs < 500, `search took ${searchMs}ms`)
})

test('proposal → approval: written as an agent revision whose evidence is the proposal (agent, task, conversation, message)', () => {
  const { v, dir } = open()
  const p = v.propose({ path: 'decisoes/Cache.md', content: '# Cache\nUsar Redis só em produção.\n', agentId: 'dev', taskId: 't1', conversationId: 'group', messageId: 'm1' })
  assert.equal(p.status, 'pending')
  assert.equal(p.baseHash, null)
  assert.ok(!fs.existsSync(path.join(dir, 'decisoes', 'Cache.md')), 'nothing reaches the vault before approval')
  assert.equal(v.stats().pending, 1)
  assert.equal(code(() => v.propose({ path: 'decisoes/Cache.md', content: '# Cache\nUsar Redis só em produção.\n', agentId: 'dev' })), 409, 'the same pending proposal twice')

  const { note, proposal } = v.approve(p.id)
  assert.equal(proposal.status, 'approved')
  assert.equal(fs.readFileSync(path.join(dir, 'decisoes', 'Cache.md'), 'utf8'), '# Cache\nUsar Redis só em produção.\n')
  const [rev] = v.revisions(note.path)
  assert.deepEqual(rev!.author, { kind: 'agent', agentId: 'dev', taskId: 't1', proposalId: p.id })
  assert.equal(v.proposal(rev!.author.proposalId!).messageId, 'm1')
  assert.equal(v.proposal(p.id).conversationId, 'group')
  assert.equal(code(() => v.approve(p.id)), 409, 'decided once')
  assert.equal(code(() => v.propose({ path: 'decisoes/Cache.md', content: '# Cache\nUsar Redis só em produção.\n', agentId: 'dev' })), 409, 'no-op proposal')

  // A proposal for an existing note is an edit against the hash it saw: a later change makes approval a conflict.
  const edit = v.propose({ path: 'decisoes/Cache.md', content: '# Cache\nRedis também em staging.\n', agentId: 'dev' })
  assert.equal(edit.baseHash, note.hash)
  v.edit('decisoes/Cache.md', '# Cache\nmudado pelo usuário\n', note.hash)
  assert.equal(code(() => v.approve(edit.id)), 409)
  assert.equal(v.proposal(edit.id).status, 'pending', 'still pending: the user can reject it')
})

test('proposal rejection writes nothing; secret-looking text is refused even at warn level; bad paths too', () => {
  const { v, dir } = open()
  const p = v.propose({ path: 'Ideia.md', content: 'talvez', agentId: 'dev' })
  const r = v.reject(p.id, ' fora de escopo ')
  assert.equal(r.status, 'rejected')
  assert.equal(r.reason, 'fora de escopo')
  assert.ok(!fs.existsSync(path.join(dir, 'Ideia.md')))
  assert.equal(v.stats().revisions, 0)
  assert.equal(code(() => v.approve(p.id)), 409)
  assert.equal(code(() => v.propose({ path: 'S.md', content: 'token sk-FAKE0123456789abcdefghij', agentId: 'dev' })), 422)
  assert.equal(code(() => v.propose({ path: 'W.md', content: 'id Zq8Xv2Lm9Pw4Rt7Yb3Nc6Hd1Jk5Gf0Sa', agentId: 'dev' })), 422)
  assert.equal(code(() => v.propose({ path: '../fora.md', content: 'x', agentId: 'dev' })), 400)
  assert.deepEqual(v.proposals().map((x) => x.status), ['rejected'])
})

test('context: a few short snippets for any word of the message, never whole notes', () => {
  const { v } = open()
  v.create('Auth.md', `# Autenticação\nUsamos OAuth com PKCE no portal. ${'texto longo '.repeat(200)}`)
  v.create('Deploy.md', '# Deploy\nPublicar às sextas é proibido.')
  v.create('Outra.md', '# Outra\nnada a ver')
  const hits = v.context('como fazemos a autenticacao do portal? e o deploy?')
  assert.deepEqual(hits.map((h) => h.path).sort(), ['Auth.md', 'Deploy.md'])
  assert.ok(hits.every((h) => h.snippet.length < 200), 'snippets, not notes')
  assert.equal(v.context('oi').length, 0, 'short words are not searched')
  assert.equal(v.context('autenticação deploy portal', 1).length, 1)
})

test('migration 1 → 2 keeps an existing index and its history', () => {
  const root = tmp()
  const file = path.join(root, 'data', 'knowledge.sqlite')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  migrate(db, MIGRATIONS.slice(0, 1))
  db.close()
  put(path.join(root, 'vault'), 'Old.md', '# Old')
  const { v } = open(root)
  v.sync()
  assert.equal(v.revisions('Old.md')[0]!.author.kind, 'unknown')
  assert.equal(v.propose({ path: 'Old.md', content: '# Old\nnovo', agentId: 'dev' }).baseHash !== null, true)
})

test('same name in two folders — rename, backlinks and graph follow the note [[name]] resolves to', () => {
  const { v, dir } = open()
  v.create('a/x.md', 'A')
  v.create('b/x.md', 'B')
  v.create('ref.md', 'see [[x]] and [[a/x]]')
  v.create('ref2.md', 'only [[b/x]] and [[x]]')
  assert.deepEqual(v.read('ref.md').links.map((l) => l.path), ['a/x.md', 'a/x.md'])
  assert.deepEqual(v.backlinks('b/x.md').map((b) => b.path), ['ref2.md'], '[[x]] is a/x.md, only [[b/x]] counts for b/x.md')
  assert.deepEqual(v.backlinks('a/x.md').map((b) => b.path), ['ref.md', 'ref2.md'])
  const ids = new Map(v.graph().nodes.map((n) => [n.id, n.path]))
  const edges = v.graph().edges.map((e) => `${ids.get(e.source)}>${ids.get(e.target)}`).sort()
  assert.deepEqual(edges, ['ref.md>a/x.md', 'ref2.md>a/x.md', 'ref2.md>b/x.md'])
  assert.deepEqual(v.rename('b/x.md', 'b/y.md').updated, ['ref2.md'])
  assert.equal(fs.readFileSync(path.join(dir, 'ref.md'), 'utf8'), 'see [[x]] and [[a/x]]', 'untouched: its links never pointed at b/x.md')
  assert.equal(fs.readFileSync(path.join(dir, 'ref2.md'), 'utf8'), 'only [[b/y]] and [[x]]')
  assert.deepEqual(v.rename('a/x.md', 'a/z.md').updated, ['ref.md', 'ref2.md'], 'now [[x]] is a/x.md everywhere')
  assert.equal(fs.readFileSync(path.join(dir, 'ref.md'), 'utf8'), 'see [[z]] and [[a/z]]')
})

test('a file created after the first scan of an empty vault is external, not unknown (also after reopening)', () => {
  const { v, dir, root } = open()
  v.sync()
  put(dir, 'later.md', 'x')
  v.sync()
  assert.deepEqual(v.revisions('later.md').map((r) => [r.action, r.author.kind]), [['create', 'external']])
  v.close()
  vaults.splice(vaults.indexOf(v), 1)
  const again = open(root).v
  put(dir, 'later2.md', 'y')
  again.sync()
  assert.equal(again.revisions('later2.md')[0]!.author.kind, 'external')
})

test('a note that grows past 1 MB leaves the index on sync and on read', () => {
  const { v, dir } = open()
  v.create('big.md', 'tiny unicornword')
  v.create('big2.md', 'tiny zebraword')
  put(dir, 'big.md', 'y'.repeat(1024 * 1024 + 10))
  assert.equal(v.sync().removed, 1)
  assert.equal(v.search('unicornword').total, 0)
  assert.equal(v.revisions('big.md')[0]!.action, 'delete')
  put(dir, 'big2.md', 'z'.repeat(1024 * 1024 + 10))
  assert.equal(code(() => v.read('big2.md')), 404, 'refresh applies the same limit')
  assert.equal(v.search('zebraword').total, 0)
})

test('rollback refuses a revision with a secret; context never quotes a note with one', () => {
  const { v, dir } = open()
  v.create('k.md', 'deploy notes')
  put(dir, 'k.md', 'deploy notes key: AKIAIOSFODNN7EXAMPLE')
  v.sync()
  assert.deepEqual(v.context('deploy notes'), [], 'written from outside, still kept out of the prompt')
  v.edit('k.md', 'deploy notes clean', v.read('k.md').hash)
  assert.equal(v.context('deploy notes').length, 1)
  assert.equal(code(() => v.rollback('k.md', 2)), 422)
  assert.equal(code(() => v.rollback('k.md', 2, undefined, { kind: 'user' }, true)), 422, 'block-level: not even with force')
  assert.equal(fs.readFileSync(path.join(dir, 'k.md'), 'utf8'), 'deploy notes clean')
  assert.equal(v.rollback('k.md', 1).path, 'k.md', 'a clean revision still restores')
})

test('an edit proposal is based on the note as the turn started; a user edit during the turn makes approval 409', () => {
  const { v } = open()
  const n = v.create('n.md', 'v1')
  const seen = v.hashes() // turn starts
  v.edit('n.md', 'user edit during the turn', n.hash)
  const p = v.propose({ path: 'n.md', content: 'agent text', agentId: 'dev', seen })
  assert.equal(p.baseHash, n.hash)
  assert.equal(code(() => v.approve(p.id)), 409)
  assert.equal(v.read('n.md').content, 'user edit during the turn')
  const q = v.propose({ path: 'new.md', content: 'agent new', agentId: 'dev', seen })
  v.create('new.md', 'user created it meanwhile')
  assert.equal(code(() => v.approve(q.id)), 409, 'a note that appeared during the turn is not overwritten')
})

test('a move behind a same-named note keeps [[name]] links on it; a case-only rename keeps path-style links', () => {
  const { v, dir } = open()
  v.create('a/x.md', 'A')
  v.create('a2/x.md', 'A2')
  v.create('l.md', 'see [[x]]')
  assert.deepEqual(v.rename('a/x.md', 'b/x.md').updated, ['l.md'])
  assert.equal(fs.readFileSync(path.join(dir, 'l.md'), 'utf8'), 'see [[b/x]]', '[[x]] would now be a2/x.md')
  assert.deepEqual(v.backlinks('b/x.md').map((b) => b.path), ['l.md'])
  v.create('ideas/a2.md', 'I')
  v.create('c.md', 'see [[ideas/a2]]')
  v.rename('ideas/a2.md', 'ideas/A2.md')
  assert.equal(fs.readFileSync(path.join(dir, 'c.md'), 'utf8'), 'see [[ideas/A2]]')
})

test('a Latin-1 note is never rewritten as UTF-8 (rename skips its links, edit refuses)', () => {
  const { v, dir } = open()
  v.create('ideas/a.md', 'A')
  const latin = Buffer.from('Olá [[ideas/a]] ação', 'latin1')
  fs.writeFileSync(path.join(dir, 'lat.md'), latin)
  v.sync()
  assert.deepEqual(v.rename('ideas/a.md', 'ideas/a2.md').updated, [])
  assert.deepEqual(fs.readFileSync(path.join(dir, 'lat.md')), latin)
  assert.equal(code(() => v.edit('lat.md', 'Olá', v.read('lat.md').hash)), 415)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'lat.md')), latin)
})

const caseless = ((d) => (fs.writeFileSync(path.join(d, 'c'), ''), fs.existsSync(path.join(d, 'C'))))(tmp())

test('a note written into an existing folder of another case is indexed as the disk spells it', () => {
  const { v } = open()
  v.create('ideas/a.md', 'A')
  v.create('b.md', 'B')
  const want = caseless ? 'ideas/' : 'Ideas/'
  assert.equal(v.create('Ideas/x.md', 'X').path, `${want}x.md`)
  assert.equal(v.rename('b.md', 'Ideas/b.md').path, `${want}b.md`)
  assert.deepEqual(v.sync(), { added: 0, changed: 0, removed: 0, renamed: 0 })
  assert.equal(v.read(`${want}x.md`).content, 'X')
})

test('a case-only rename never overwrites a different file on a case-sensitive disk', { skip: caseless && 'case-insensitive disk' }, () => {
  const { v, dir } = open()
  v.create('todo.md', 'indexed')
  put(dir, 'Todo.md', 'not indexed yet')
  assert.equal(code(() => v.rename('todo.md', 'Todo.md')), 409)
  assert.equal(fs.readFileSync(path.join(dir, 'Todo.md'), 'utf8'), 'not indexed yet')
})

test('a note replaced by a link out of the vault is gone, never read through', (t) => {
  const { v, dir, root } = open()
  v.create('x.md', 'mine')
  fs.writeFileSync(path.join(root, 'outside.md'), 'outside secret text')
  fs.rmSync(path.join(dir, 'x.md'))
  try {
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(dir, 'x.md'), 'file')
  } catch {
    return t.skip('no symlinks here (Windows without developer mode)')
  }
  assert.equal(code(() => v.read('x.md')), 404)
  assert.ok(!v.revisions('x.md').some((r) => r.hash && v.revisionContent('x.md', r.rev).includes('outside')))
})

test('vault folders that differ only in case get their own index where the disk tells them apart', () => {
  const data = tmp()
  assert.equal(indexFile(data, '/u/Notes', 'win32'), indexFile(data, '/u/notes', 'win32'))
  const legacy = indexFile(data, '/u/Notes', 'darwin')
  fs.writeFileSync(legacy, 'old index')
  const mine = indexFile(data, '/u/Notes', 'linux')
  assert.notEqual(mine, legacy)
  assert.equal(fs.readFileSync(mine, 'utf8'), 'old index', 'the folded-name index of an older version is taken over')
  assert.notEqual(indexFile(data, '/u/NOTES', 'linux'), mine)
  assert.ok(!fs.existsSync(indexFile(data, '/u/NOTES', 'linux')))
})

test('an existing lowercase vault folder keeps its index when a folder of another case opens', () => {
  const data = tmp()
  const lower = path.join(tmp(), 'notes').toLowerCase()
  fs.mkdirSync(lower, { recursive: true })
  dirs.push(lower)
  const own = indexFile(data, lower, 'linux')
  fs.writeFileSync(own, 'lowercase vault index')
  const other = indexFile(data, path.join(path.dirname(lower), 'Notes'), 'linux')
  assert.equal(fs.readFileSync(own, 'utf8'), 'lowercase vault index')
  assert.ok(!fs.existsSync(other))
})

test('rename never reads a backlink source that became a link out of the vault', (t) => {
  const { v, dir, root } = open()
  v.create('x.md', 'X')
  v.create('l.md', 'see [[x]]')
  fs.writeFileSync(path.join(root, 'outside.md'), 'outside secret [[x]]')
  fs.rmSync(path.join(dir, 'l.md'))
  try {
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(dir, 'l.md'), 'file')
  } catch {
    return t.skip('no symlinks here (Windows without developer mode)')
  }
  assert.deepEqual(v.rename('x.md', 'y.md').updated, [])
  assert.ok(fs.lstatSync(path.join(dir, 'l.md')).isSymbolicLink())
  assert.ok(!v.revisions('l.md').some((r) => r.hash && v.revisionContent('l.md', r.rev).includes('outside')))
})

test('a move ahead of a same-named note keeps that note\'s [[name]] links on it', () => {
  const { v, dir } = open()
  v.create('a/x.md', 'A')
  v.create('c/x.md', 'C')
  v.create('l.md', 'see [[x]]')
  assert.deepEqual(v.rename('c/x.md', '0/x.md').updated, ['l.md'])
  assert.equal(fs.readFileSync(path.join(dir, 'l.md'), 'utf8'), 'see [[a/x]]')
  assert.deepEqual(v.backlinks('a/x.md').map((b) => b.path), ['l.md'])
  assert.deepEqual(v.backlinks('0/x.md'), [])
})

test('live: an outside edit and an app write each announce the vault once, by scope', async () => {
  const { v, dir } = open()
  put(dir, 'kanban/a.md', '# A\n')
  v.sync()
  const seen: string[] = []
  let wake = () => {}
  const off = onVaultChange((scope) => (seen.push(scope), wake()))
  try {
    v.watch()
    const next = () => new Promise<void>((ok) => (wake = ok))
    let got = next()
    put(dir, 'kanban/a.md', '# A moved\n')
    await got
    assert.deepEqual(seen, ['vault'])
    got = next()
    v.create('b.md', '# B\n')
    await got
    assert.deepEqual(seen, ['vault', 'vault'])
  } finally {
    off()
  }
})

test("a member's name stays in the history; an index of the app before this one gains it, and that app still opens it", () => {
  const root = tmp()
  const file = path.join(root, 'data', 'knowledge.sqlite')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // The version number and the statement of the app before the names.
  const before = (note: number, rev: number) => {
    const db = new DatabaseSync(file)
    assert.equal(migrate(db), 4)
    if (note) db.prepare(`INSERT INTO revisions (note_id, rev, path, hash, action, author_kind, agent_id, task_id, commit_sha, proposal_id, created_at, content)
      VALUES (?, ?, 'shared.md', 'h', 'edit', 'user', NULL, NULL, NULL, NULL, 1, NULL)`).run(note, rev)
    db.close()
  }
  before(0, 0)
  const dir = path.join(root, 'vault')
  const v = new Vault(dir, file)
  const made = v.create('shared.md', 'v1')
  v.edit('shared.md', 'v2', made.hash, { kind: 'user', name: 'Maria' })
  const id = (v.db.prepare("SELECT id FROM notes WHERE path = 'shared.md'").get() as { id: number }).id
  v.close()
  before(id, 3)
  const again = new Vault(dir, file)
  try {
    assert.deepEqual(again.revisions('shared.md').map((r) => r.author), [{ kind: 'user' }, { kind: 'user', name: 'Maria' }, { kind: 'user' }])
  } finally {
    again.close()
  }
})
