import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cutBytes, diffState, fileTree, fold, lineLabel, pairSplit, parsePatch, pick, sentIn, unquote, withComments, type Row } from '../shared/chat/diff.js'
import type { DraftComment } from '../shared/chat/drafts.js'
import type { DiffView } from '../shared/views.js'
import * as texts from '../shared/i18n/e3/changes.js'

const MOD = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -10,4 +10,5 @@ function main() {',
  ' keep a',
  '-old b',
  '+new b',
  '+new c',
  ' keep d',
  '@@ -40,2 +41,2 @@',
  '-last',
  '\\ No newline at end of file',
  '+last',
  ' tail',
  '',
].join('\n')

test('parsePatch: hunks, numbers on both sides, section, no-newline marker', () => {
  const p = parsePatch(MOD)
  assert.equal(p.binary, false)
  assert.equal(p.path, 'src/app.ts')
  assert.equal(p.oldPath, 'src/app.ts')
  assert.equal(p.rename, false)
  assert.equal(p.hunks.length, 2)
  const h = p.hunks[0]!
  assert.deepEqual([h.a, h.b, h.section], [10, 10, 'function main() {'])
  assert.deepEqual(h.lines.map((l) => [l.k, l.a, l.b, l.text]), [
    [' ', 10, 10, 'keep a'], ['-', 11, null, 'old b'], ['+', null, 11, 'new b'], ['+', null, 12, 'new c'], [' ', 12, 13, 'keep d']])
  const h2 = p.hunks[1]!
  assert.equal(h2.lines[0]!.noEol, true, 'the marker belongs to the line before it')
  assert.equal(h2.lines[1]!.noEol, undefined)
  assert.equal(h2.lines.length, 3, 'the marker is not a line')
})

test('parsePatch: CRLF lines are shown without \\r, and a removed line that looks like a header stays a line', () => {
  const p = parsePatch('--- a/w.txt\r\n+++ b/w.txt\r\n@@ -1,2 +1,2 @@\r\n--- not a header\r\n+one\r\n two\r\n')
  assert.deepEqual(p.hunks[0]!.lines.map((l) => l.k + l.text), ['--- not a header', '+one', ' two'])
  assert.ok(p.hunks[0]!.lines.every((l) => !l.text.includes('\r')))
})

test('parsePatch: new and deleted files, single-line counts', () => {
  const add = parsePatch('diff --git a/n.md b/n.md\nnew file mode 100644\n--- /dev/null\n+++ b/n.md\n@@ -0,0 +1 @@\n+# oi\n')
  assert.equal(add.oldPath, null)
  assert.equal(add.path, 'n.md')
  assert.deepEqual(add.hunks[0]!.lines, [{ k: '+', a: null, b: 1, text: '# oi' }])
  const del = parsePatch('--- a/x\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n')
  assert.equal(del.path, null)
  assert.deepEqual(del.hunks[0]!.lines.map((l) => l.a), [1, 2])
})

test('parsePatch: binary and rename (quoted, non-ASCII)', () => {
  const bin = parsePatch('diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n')
  assert.equal(bin.binary, true)
  assert.equal(bin.hunks.length, 0)
  assert.equal(parsePatch('diff --git a/i b/i\nGIT binary patch\nliteral 3\n').binary, true)
  const ren = parsePatch('diff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to "pasta/a\\303\\247\\303\\243o.ts"\n'
    + '--- a/old.ts\n+++ "b/pasta/a\\303\\247\\303\\243o.ts"\n@@ -1 +1 @@\n-x\n+y\n')
  assert.equal(ren.rename, true)
  assert.equal(ren.oldPath, 'old.ts')
  assert.equal(ren.path, 'pasta/ação.ts')
  assert.equal(ren.hunks[0]!.lines.length, 2)
  assert.equal(unquote('"a\\tb\\\\c\\"d"'), 'a\tb\\c"d')
  assert.equal(unquote('plain name.ts'), 'plain name.ts')
})

test('parsePatch: a patch cut mid-hunk keeps what arrived', () => {
  const p = parsePatch('--- a/x\n+++ b/x\n@@ -1,50 +1,50 @@\n a\n-b\n+c')
  assert.deepEqual(p.hunks[0]!.lines.map((l) => l.k + l.text), [' a', '-b', '+c'])
})

const full = (equalBefore: number, equalAfter: number) => {
  const lines = [...Array.from({ length: equalBefore }, (_, i) => ` e${i + 1}`), '-x', '+y', ...Array.from({ length: equalAfter }, (_, i) => ` f${i + 1}`)]
  return parsePatch(`--- a/f\n+++ b/f\n@@ -1,${equalBefore + 1 + equalAfter} +1,${equalBefore + 1 + equalAfter} @@\n${lines.join('\n')}\n`)
}
const shape = (rows: Row[]) => rows.map((r) => (r.t === 'fold' ? `fold ${r.n}@${r.b}${r.lines ? '' : '?'}` : r.line.k + r.line.text))

test('fold: more than 8 equal lines fold, keeping 3 next to a change; 8 or fewer never fold', () => {
  assert.deepEqual(shape(fold(full(12, 0).hunks)), ['fold 9@1', ' e10', ' e11', ' e12', '-x', '+y'], 'file start keeps no context above')
  assert.deepEqual(shape(fold(full(8, 0).hunks)).length, 10, '8 equal lines stay')
  assert.deepEqual(shape(fold(full(0, 12).hunks)), ['-x', '+y', ' f1', ' f2', ' f3', 'fold 9@5'], 'file end keeps no context below')
  const rows = fold(full(12, 0).hunks)
  const f = rows[0] as Extract<Row, { t: 'fold' }>
  assert.equal(f.lines!.length, 9, 'an in-patch fold carries its lines (expands without a fetch)')
  assert.equal(fold(full(12, 0).hunks, new Set([1])).length, 14, 'an open fold shows every line')
})

test('fold: gaps between hunks (not in the patch) always fold, with the count and key', () => {
  assert.deepEqual(shape(fold(parsePatch(MOD).hunks)), ['fold 9@1?', ' keep a', '-old b', '+new b', '+new c', ' keep d', 'fold 27@14?', '-last', '+last', ' tail'])
  assert.equal(fold(parsePatch(MOD).hunks, new Set([1, 14])).filter((r) => r.t === 'fold').length, 0)
  // the key survives a full refetch: the run's first hidden line is the gap's first line
  const gapKey = (fold(parsePatch(MOD).hunks)[0] as { b: number }).b
  assert.equal((fold(full(12, 0).hunks)[0] as { b: number }).b, gapKey)
})

test('pairSplit: equal lines on both sides, removals paired with the additions after them', () => {
  const rows = fold(parsePatch(MOD).hunks)
  const s = pairSplit(rows)
  const view = s.map((r) => (r.t === 'fold' ? `fold ${r.fold.n}` : `${r.l ? r.l.k + r.l.text : '·'} | ${r.r ? r.r.k + r.r.text : '·'}`))
  assert.deepEqual(view, ['fold 9', ' keep a |  keep a', '-old b | +new b', '· | +new c', ' keep d |  keep d', 'fold 27', '-last | +last', ' tail |  tail'])
  const pair = s[2] as Extract<(typeof s)[number], { t: 'pair' }>
  assert.equal(rows[pair.li!], rows[2], 'indexes point back into the unified rows')
  assert.equal(rows[pair.ri!], rows[3])
  const onlyDel = pairSplit(fold(parsePatch('--- a/x\n+++ b/x\n@@ -1,2 +0,0 @@\n-a\n-b\n').hunks))
  assert.deepEqual(onlyDel.map((r) => r.t === 'pair' && [r.l?.text, r.r]), [['a', null], ['b', null]])
})

test('fileTree: folders first by name, single-child folder chains merged, files keep their object', () => {
  const files = [{ path: 'src/ui/deep/x/App.tsx' }, { path: 'README.md' }, { path: 'src/ui/deep/x/b.css' }, { path: 'src/main.ts' },
    { path: 'docs/a/b/c.md' }, { path: 'a10.ts' }, { path: 'a2.ts' }]
  const tree = fileTree(files)
  assert.deepEqual(tree.map((r) => `${'  '.repeat(r.depth)}${r.name}${r.file ? '' : '/'}`), [
    'docs/a/b/', '  c.md', 'src/', '  ui/deep/x/', '    App.tsx', '    b.css', '  main.ts', 'a2.ts', 'a10.ts', 'README.md'])
  assert.equal(tree.find((r) => r.name === 'App.tsx')!.file, files[0])
  assert.equal(tree.find((r) => r.name === 'ui/deep/x')!.path, 'src/ui/deep/x')
  assert.deepEqual(fileTree([]), [])
})

const c = (o: Partial<DraftComment> = {}): DraftComment => ({ id: '1', path: 'app.ts', from: 12, to: 20, text: 'troque oi por olá',
  snippet: ['+ const a = 1', '- const b = 2'], ...o })

test('withComments: exact text in pt and en, before the message', () => {
  assert.equal(withComments('Pode ajustar?', [c()], 'pt-BR'),
    'Comentário em `app.ts` L12–L20:\n> + const a = 1\n> - const b = 2\ntroque oi por olá\n\nPode ajustar?')
  assert.equal(withComments('Can you fix it?', [c({ text: 'use hello', from: 12, to: 12, snippet: ['x'] })], 'en'),
    'Comment on `app.ts` L12:\n> x\nuse hello\n\nCan you fix it?')
  assert.equal(withComments('só texto', [], 'pt-BR'), 'só texto')
  assert.equal(withComments('', [c({ snippet: undefined, text: '  oi  ' })], 'pt-BR'), 'Comentário em `app.ts` L12–L20:\noi', 'no text: only the block')
  assert.equal(withComments('fim', [c({ id: 'a', path: 'a.ts', snippet: [] }), c({ id: 'b', path: 'src/b.ts', from: 3, to: 3, snippet: ['y'] })], 'pt-BR'),
    'Comentário em `a.ts` L12–L20:\ntroque oi por olá\n\nComentário em `src/b.ts` L3:\n> y\ntroque oi por olá\n\nfim')
  assert.equal(texts.pt['diff.commentFor'], 'Comentário em `{path}` {lines}:')
})

test('withComments: cuts at 20 quoted lines and 4 KiB, comment text at 2000 bytes, at most 20 comments', () => {
  const many = Array.from({ length: 30 }, (_, i) => `l${i + 1}`)
  const out = withComments('', [c({ snippet: many })], 'pt-BR').split('\n')
  assert.equal(out.filter((l) => l.startsWith('> ')).length, 21, '20 lines plus the cut mark')
  assert.equal(out[20], '> l20')
  assert.equal(out[21], '> …')
  const wide = Array.from({ length: 20 }, () => 'é'.repeat(400)) // 802 bytes each
  const block = withComments('', [c({ snippet: wide })], 'pt-BR').split('\n').filter((l) => l.startsWith('> '))
  const quoted = block.slice(0, -1).join('\n') + '\n'
  assert.ok(new TextEncoder().encode(quoted).length <= 4096, 'quoted lines stay within 4 KiB')
  assert.equal(block.at(-1), '> …')
  assert.ok(!quoted.includes('�'), 'never splits a character')
  const longText = withComments('', [c({ snippet: [], text: 'ã'.repeat(1500) })], 'pt-BR').split('\n')[1]!
  assert.equal(new TextEncoder().encode(longText).length, 2000)
  const lots = Array.from({ length: 25 }, (_, i) => c({ id: String(i), path: `f${i}.ts` }))
  assert.equal(withComments('', lots, 'en').match(/^Comment on/gm)!.length, 20)
})

test('lineLabel, cutBytes and pick', () => {
  assert.equal(lineLabel(12, 12), 'L12')
  assert.equal(lineLabel(20, 12), 'L12–L20')
  assert.equal(cutBytes('aé', 2), 'a')
  assert.equal(cutBytes('aé', 3), 'aé')
  assert.equal(cutBytes('😀x', 3), '')
  const h = parsePatch(MOD).hunks[0]!
  assert.deepEqual(pick(h.lines.slice(1, 4), true), { from: 11, to: 12, snippet: ['- old b', '+ new b', '+ new c'] })
  assert.deepEqual(pick([{ k: ' ', a: 7, b: 7, text: 'só' }], false), { from: 7, to: 7, snippet: ['só'] })
})

test('sentIn: a message built by withComments (either language) counts as sent; another file or range does not', () => {
  const one = c({ text: '  troque oi por olá ' })
  assert.ok(sentIn(['oi', withComments('ok?', [one], 'pt-BR')], one))
  assert.ok(sentIn([withComments('ok?', [one], 'en')], one))
  assert.ok(!sentIn([withComments('ok?', [c({ path: 'b.ts' })], 'pt-BR')], one))
  assert.ok(!sentIn([withComments('ok?', [c({ to: 21 })], 'pt-BR')], one))
  assert.ok(!sentIn(['Comentário em `app.ts` L12–L20:\noutra coisa'], one), 'same header, other comment')
  const long = c({ text: 'ã'.repeat(1500) })
  assert.ok(sentIn([withComments('', [long], 'pt-BR')], long), 'a comment cut at 2000 bytes still matches')
})

test('diffState: loading, why not, and "nothing changed" even when only not-tracked files are listed', () => {
  const view = (o: Partial<DiffView> = {}): DiffView => ({ scope: 'turn', files: [], notTracked: [], ...o })
  const base = { loaded: true, kind: 'last' as const, q: 'scope=turn&turn=t1', cp: { state: 'ok' as const }, data: view() }
  // regression: untracked files used to hide the sentence, so an empty turn looked like a failed load
  assert.deepEqual(diffState({ ...base, data: view({ notTracked: [{ path: '.env.local', why: 'secret' }] }) }), { key: 'diff.none', empty: true })
  assert.deepEqual(diffState({ ...base, kind: 'conversation' }), { key: 'diff.noneHere', empty: true })
  const file = { path: 'a.txt', status: 'M' as const, added: 1, removed: 0 } as DiffView['files'][number]
  assert.equal(diffState({ ...base, data: view({ files: [file] }) }), null)
  assert.equal(diffState({ ...base, loaded: false }), 'loading')
  assert.deepEqual(diffState({ ...base, q: null }), { key: 'diff.noTurn' })
  assert.equal(diffState({ ...base, cp: { state: 'pending' } }), 'loading')
  assert.deepEqual(diffState({ ...base, cp: { state: 'skipped', skip: 'no_git' } }), { key: 'diff.noGit' })
  assert.deepEqual(diffState({ ...base, cp: { state: 'skipped', skip: '?' } }), { key: 'diff.failed' })
  assert.equal(diffState({ ...base, data: 'loading' }), 'loading')
  assert.deepEqual(diffState({ ...base, data: 'failed' }), { key: 'diff.failed', retry: true })
  assert.equal(diffState({ ...base, data: view({ unavailable: 'pending' }) }), 'loading')
  assert.deepEqual(diffState({ ...base, data: view({ unavailable: 'home' }) }), { key: 'diff.home' })
  assert.deepEqual(diffState({ ...base, data: view({ unavailable: 'boom' }) }), { key: 'diff.failed', retry: true })
})
