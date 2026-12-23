import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { initial, openFile } from '../panelTabs.js'
import { extractMentionedFolders, normalizeRelPath, pickBestWorkspaceMatch, resolveFileLinkCandidates } from './resolveFileLink.js'

describe('normalizeRelPath', () => {
  it('normalizes slashes and strips leading ./ and trailing /', () => {
    assert.equal(normalizeRelPath('./docs\\projeto/kanban/x.md'), 'docs/projeto/kanban/x.md')
    assert.equal(normalizeRelPath('docs/projeto/'), 'docs/projeto')
    assert.equal(normalizeRelPath('a/b/../c.md'), 'a/c.md')
  })
})

describe('extractMentionedFolders', () => {
  it('extracts folders mentioned in inline code, markdown links, and prose', () => {
    const reply = 'Os cards em `docs/projeto` foram atualizados: veja `kanban/card-mxs0ca47-651y.md` e também [guia](guides/intro.md).'
    const folders = extractMentionedFolders(reply)
    assert.ok(folders.includes('docs/projeto'))
    assert.ok(folders.includes('guides'))
  })

  it('ignores fenced code blocks and URLs', () => {
    const reply = 'Veja https://example.com/a/b\n```\nfake/folder/in/code\n```\nPasta real: `docs/projeto/`.'
    const folders = extractMentionedFolders(reply)
    assert.deepEqual(folders, ['docs/projeto'])
  })
})

describe('resolveFileLinkCandidates', () => {
  it('resolves a path relative to project root', () => {
    const cands = resolveFileLinkCandidates({
      rawPath: 'docs/projeto/kanban/card-mxs0ca47-651y.md',
      cwd: 'C:\\Users\\dev\\portal-manutencao',
    })
    assert.deepEqual(cands, ['docs/projeto/kanban/card-mxs0ca47-651y.md'])
  })

  it('resolves a path relative to a folder mentioned earlier in the same reply', () => {
    const reply = 'Na pasta `docs/projeto`, criei o card `kanban/card-mxs0ca47-651y.md`.'
    const cands = resolveFileLinkCandidates({
      rawPath: 'kanban/card-mxs0ca47-651y.md',
      cwd: 'C:\\Users\\dev\\portal-manutencao',
      replyText: reply,
    })
    assert.equal(cands[0], 'kanban/card-mxs0ca47-651y.md')
    assert.ok(cands.includes('docs/projeto/kanban/card-mxs0ca47-651y.md'))
  })

  it('prioritizes files touched by the turn', () => {
    const cands = resolveFileLinkCandidates({
      rawPath: 'kanban/card-mxs0ca47-651y.md',
      cwd: '/repo',
      touchedFiles: ['docs/projeto/kanban/card-mxs0ca47-651y.md'],
    })
    assert.deepEqual(cands, [
      'kanban/card-mxs0ca47-651y.md',
      'docs/projeto/kanban/card-mxs0ca47-651y.md',
    ])
  })
})

describe('pickBestWorkspaceMatch', () => {
  it('prefers exact match, then shallowest suffix match, and returns null when missing', () => {
    const files = [
      'a/b/c/kanban/x.md',
      'docs/projeto/kanban/x.md',
      'README.md',
    ]
    assert.equal(pickBestWorkspaceMatch('README.md', files), 'README.md')
    assert.equal(pickBestWorkspaceMatch('kanban/x.md', files), 'docs/projeto/kanban/x.md')
    assert.equal(pickBestWorkspaceMatch('kanban/missing.md', files), null)
  })
})

describe('panelTabs.openFile openSeq', () => {
  it('bumps openSeq when re-opening an already-open file tab so FilePreview re-reads from disk', () => {
    const s1 = openFile(initial(), 'docs/projeto/kanban/card-mxs0ca47-651y.md')
    const tab1 = s1.tabs[0]!
    assert.equal(tab1.openSeq, undefined)

    const s2 = openFile(s1, 'docs/projeto/kanban/card-mxs0ca47-651y.md')
    const tab2 = s2.tabs[0]!
    assert.equal(tab2.id, tab1.id)
    assert.equal(tab2.openSeq, 1)

    const s3 = openFile(s2, 'docs/projeto/kanban/card-mxs0ca47-651y.md')
    assert.equal(s3.tabs[0]!.openSeq, 2)
  })
})
