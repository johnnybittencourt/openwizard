import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fileHref, inline, parse } from './markdown.js'
import { parseChatTarget } from './openTarget.js'

describe('markdown angle-bracketed links (<...>)', () => {
  it('parses Windows paths with spaces wrapped in <...> as file links', () => {
    const target = 'C:/Users/alice/workspace/brain/abc-123/Project log.md'
    const nodes = inline(`[Diário do projeto](<${target}>)`)
    assert.deepEqual(nodes, [
      { t: 'link', href: null, file: target, c: [{ t: 'text', v: 'Diário do projeto' }] },
    ])
    assert.deepEqual(parseChatTarget(target, 'C:/Users/alice/other'), {
      kind: 'file',
      path: target,
      outside: true,
      fileKind: 'markdown',
      raw: target,
    })
  })

  it('parses backslash Windows paths, line numbers, and parentheses inside <...>', () => {
    const winTarget = 'C:\\Users\\alice\\My Docs (2)\\Project log.md:42'
    const nodes = inline(`Veja [nota](<${winTarget}>) agora.`)
    assert.equal(nodes.length, 3)
    assert.deepEqual(nodes[1], {
      t: 'link',
      href: null,
      file: winTarget,
      c: [{ t: 'text', v: 'nota' }],
    })
    assert.deepEqual(parseChatTarget(winTarget, 'C:\\Users\\alice\\My Docs (2)'), {
      kind: 'file',
      path: 'Project log.md',
      outside: false,
      line: 42,
      fileKind: 'markdown',
      raw: winTarget,
    })
  })

  it('parses relative paths with spaces and #L fragments inside <...>', () => {
    const relTarget = 'docs/My Notes/Project log.md#L12'
    const blocks = parse(`- [Diário](<${relTarget}> "Diário")`)
    assert.equal(blocks.length, 1)
    const list = blocks[0]
    assert.equal(list?.t, 'list')
    if (list?.t === 'list') {
      assert.deepEqual(list.items[0]?.c, [
        { t: 'link', href: null, file: relTarget, c: [{ t: 'text', v: 'Diário' }] },
      ])
    }
  })

  it('keeps unsafe schemes blocked even when wrapped in <...>', () => {
    const nodes = inline('[perigo](<javascript:alert(1)>)')
    assert.deepEqual(nodes, [
      { t: 'link', href: null, c: [{ t: 'text', v: 'perigo' }] },
    ])
    assert.equal(fileHref('javascript:alert(1)'), null)
  })

  it('still parses standard links with balanced parentheses and web URLs in <...>', () => {
    const wiki = inline('[Wiki](https://example.com/a_(b))')
    assert.deepEqual(wiki, [
      { t: 'link', href: 'https://example.com/a_(b)', c: [{ t: 'text', v: 'Wiki' }] },
    ])
    const spacedUrl = inline('[Docs](<https://example.com/my docs>)')
    assert.deepEqual(spacedUrl, [
      { t: 'link', href: 'https://example.com/my%20docs', c: [{ t: 'text', v: 'Docs' }] },
    ])
  })
})
