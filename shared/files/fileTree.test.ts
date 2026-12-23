import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mentionFromTreePath, OPEN_DIRS_KEY, readOpenDirs, writeOpenDirs } from './fileTree.js'

const mem = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }
}

describe('mentionFromTreePath', () => {
  it('builds the reply-style link a dragged row carries', () => {
    assert.equal(mentionFromTreePath('docs/index.md'), '[index.md](docs/index.md)')
    assert.equal(mentionFromTreePath('src/'), '[src](src)')
    assert.equal(mentionFromTreePath('a b/[x] (1).md'), '[\\[x\\] (1).md](a%20b/%5Bx%5D%20%281%29.md)')
    assert.equal(mentionFromTreePath(''), null)
  })
})

describe('open folders per root', () => {
  it('keeps folders per root, most recent first, and forgets a root with none', () => {
    const s = mem()
    writeOpenDirs(s, 'a', ['src', 'src/x'])
    writeOpenDirs(s, 'b', ['docs'])
    assert.deepEqual(readOpenDirs(s, 'a'), ['src', 'src/x'])
    assert.equal((JSON.parse(s.m.get(OPEN_DIRS_KEY)!) as { root: string }[])[0]!.root, 'b')
    writeOpenDirs(s, 'a', [])
    assert.deepEqual(readOpenDirs(s, 'a'), [])
    assert.deepEqual(readOpenDirs(s, 'b'), ['docs'])
  })
  it('caps stored roots and survives garbage', () => {
    const s = mem()
    for (let i = 0; i < 25; i++) writeOpenDirs(s, `r${i}`, ['x'])
    assert.equal((JSON.parse(s.m.get(OPEN_DIRS_KEY)!) as unknown[]).length, 20)
    assert.deepEqual(readOpenDirs(s, 'r0'), [])
    s.setItem(OPEN_DIRS_KEY, '{not json')
    assert.deepEqual(readOpenDirs(s, 'r24'), [])
  })
})
