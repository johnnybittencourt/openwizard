import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createIncrementalMarkdownParser } from './markdownIncremental.js'
import { markdownUrlTransform, parseMarkdownDocument } from './markdownPipeline.js'
import { createMarkdownRenderer, renderMarkdownDocument } from './markdownRenderer.js'
import { splitMarkdownBlocks } from './markdownStreamBlocks.js'
import { fromChatMessage } from './rows.js'

const seenUrlTransform = (url: string): string => `${url}#seen`

describe('createMarkdownRenderer', () => {
  const renderSeen = createMarkdownRenderer({
    components: {},
    urlTransform: seenUrlTransform,
  })

  it('renders headings, emphasis, code, links, bare URLs, email, images, and caches identical inputs', () => {
    const src =
      '# Title\n\nText with `code`, **bold**, *em*, ~~strike~~, [a link](https://example.com "t") and https://bare.example.com.'
    const el = renderSeen(src, true)
    const html = renderToStaticMarkup(el)
    assert.match(html, /<h1>Title<\/h1>/)
    assert.match(html, /<code>code<\/code>/)
    assert.match(html, /<strong>bold<\/strong>/)
    assert.match(html, /<em>em<\/em>/)
    assert.match(html, /<del>strike<\/del>/)
    assert.match(html, /<a href="https:\/\/example\.com#seen" title="t">a link<\/a>/)
    assert.match(html, /<a href="https:\/\/bare\.example\.com#seen">https:\/\/bare\.example\.com<\/a>/)
    // Cache hit returns the exact same ReactElement instance.
    assert.equal(renderSeen(src, true), el)
  })

  it('renders raw HTML as literal escaped text and never executes tags', () => {
    const src = '<details><summary>More</summary>\n\nHidden <b>bold</b> <script>x()</script>\n\n</details>'
    const html = renderToStaticMarkup(renderSeen(src, false))
    assert.ok(!html.includes('<details>'))
    assert.ok(!html.includes('<script>'))
    assert.ok(html.includes('&lt;details&gt;'))
    assert.ok(html.includes('&lt;script&gt;x()&lt;/script&gt;'))
  })

  it('renders tables, quoted tables, task lists, footnotes, BOM, CRLF, and escaped autolinks', () => {
    const tableAndTasks = '| a | b |\n| - | - |\n| <br> | [x](#frag) |\n\n- [ ] task\n- [x] done\n-\t[X] tab'
    const html1 = renderToStaticMarkup(renderSeen(tableAndTasks, false))
    assert.match(html1, /<table>/)
    assert.ok(html1.includes('&lt;br&gt;'))
    assert.ok(html1.includes('<a href="#frag#seen">x</a>'))
    assert.ok(html1.includes('type="checkbox"'))
    assert.ok(html1.includes('checked=""'))

    const footnoteHtml = renderToStaticMarkup(renderSeen('Footnote[^1] and ~~strike~~\n\n[^1]: the note', false))
    assert.match(footnoteHtml, /<sup><a href="#fn-1" id="fnref-1">1<\/a><\/sup>/)
    assert.match(footnoteHtml, /<section class="footnotes">/)
    assert.match(footnoteHtml, /the note/)

    const autoHtml = renderToStaticMarkup(
      renderSeen('Mail me@example.com, see www.example.com and HTTPS://example.com/a, <me@x.io>.', false),
    )
    assert.ok(autoHtml.includes('href="mailto:me@example.com#seen"'))
    assert.ok(autoHtml.includes('href="http://www.example.com#seen"'))
    assert.ok(autoHtml.includes('href="HTTPS://example.com/a#seen"'))
    assert.ok(autoHtml.includes('href="mailto:me@x.io#seen"'))

    const escapedHtml = renderToStaticMarkup(renderSeen('Escaped www\\.example.com and me&#64;example.com', false))
    assert.equal(escapedHtml, '<p>Escaped www.example.com and me@example.com</p>')

    const bomAndCrlf = renderToStaticMarkup(renderSeen('\ufeff> | quoted |\r\n> | - |\r\n> | body |', false))
    assert.match(bomAndCrlf, /<blockquote><table>/)
    assert.ok(bomAndCrlf.includes('body'))
  })

  it('preserves code fence language and metadata for custom pre components', () => {
    const doc = parseMarkdownDocument('```ts title="a.ts"\nconst a = 1;\n```')
    assert.equal(doc.blocks.length, 1)
    assert.deepEqual(doc.blocks[0], {
      type: 'code',
      lang: 'ts',
      meta: 'title="a.ts"',
      value: 'const a = 1;',
    })
  })

  it('matches full parsing at every streaming prefix through the incremental parser', () => {
    const reply =
      '```ts\nconst a = 1;\n```\n\n| a | b |\n| - | - |\n| me@x.io | www.x.io |\n\nDone ~~now~~.'
    const incremental = createIncrementalMarkdownParser()
    for (let end = 1; end <= reply.length; end++) {
      const source = reply.slice(0, end)
      const streamed = renderToStaticMarkup(
        renderMarkdownDocument(incremental.parse(source), {}, seenUrlTransform),
      )
      const expected = renderToStaticMarkup(renderSeen(source, false))
      assert.equal(streamed, expected)
    }
  })

  it('keeps cached messages when one far larger than the cache is rendered', () => {
    const element = renderSeen('Kept *message*', true)
    renderSeen('x'.repeat(600_000), true)
    assert.equal(renderSeen('Kept *message*', true), element)
  })
})

describe('chat markdown pipeline cases', () => {
  const render = createMarkdownRenderer({
    components: {},
    urlTransform: markdownUrlTransform,
  })

  it('renders angle-bracketed <...> paths with spaces cleanly with no stray brackets', () => {
    const teaser =
      'C:/Users/ana/Desktop/Video de Exemplo - Corte Final.mp4'
    const html = renderToStaticMarkup(
      render(`[Baixar o vídeo com o final completo](<${teaser}>)`, false),
    )
    assert.equal(
      html,
      `<p><a href="${teaser}">Baixar o vídeo com o final completo</a></p>`,
    )

    const log = 'C:/Users/ana/workspace/Project log.md'
    const logHtml = renderToStaticMarkup(render(`[Diário do projeto](<${log}>)`, false))
    assert.equal(logHtml, `<p><a href="${log}">Diário do projeto</a></p>`)
  })

  it('preserves Windows paths with backslashes, parentheses, and :line suffixes', () => {
    const winTarget = 'C:\\Users\\ana\\My Docs (2)\\Project log.md:42'
    const html = renderToStaticMarkup(render(`Veja [nota](<${winTarget}>) agora.`, false))
    assert.equal(html, `<p>Veja <a href="${winTarget}">nota</a> agora.</p>`)

    const relHtml = renderToStaticMarkup(render('Veja [código](codigo.ts:2).', false))
    assert.equal(relHtml, '<p>Veja <a href="codigo.ts:2">código</a>.</p>')
  })

  it('renders URLs with balanced parentheses, autolinks, reference links, nested emphasis, and HTML entities', () => {
    const wiki = renderToStaticMarkup(
      render('[Wiki](https://en.wikipedia.org/wiki/Markdown_(markup_language))', false),
    )
    assert.equal(
      wiki,
      '<p><a href="https://en.wikipedia.org/wiki/Markdown_(markup_language)">Wiki</a></p>',
    )

    const auto = renderToStaticMarkup(render('<https://example.com/a>', false))
    assert.equal(auto, '<p><a href="https://example.com/a">https://example.com/a</a></p>')

    const ref = renderToStaticMarkup(render('[Referência][r1]\n\n[r1]: https://example.com/ref', false))
    assert.equal(ref, '<p><a href="https://example.com/ref">Referência</a></p>')

    const nested = renderToStaticMarkup(render('[**negrito** e *itálico*](https://example.com)', false))
    assert.equal(nested, '<p><a href="https://example.com"><strong>negrito</strong> e <em>itálico</em></a></p>')

    const entities = renderToStaticMarkup(render('A &amp; B &mdash; &#64; \\[ok\\]', false))
    assert.equal(entities, '<p>A &amp; B — @ [ok]</p>')
  })

  it('renders tables and task lists without executing raw HTML or unsafe protocols', () => {
    const md = [
      '| Col A | Col B |',
      '|:--|--:|',
      '| 1 | 2 |',
      '',
      '- [ ] pendente',
      '- [x] pronto',
      '',
      '[perigo](javascript:alert(1)) e [perigo2](<javascript:alert(1)>) e <script>alert(1)</script>',
    ].join('\n')
    const html = renderToStaticMarkup(render(md, false))
    assert.match(html, /<table>/)
    assert.match(html, /type="checkbox"/)
    assert.ok(!html.includes('javascript:'))
    assert.ok(!html.includes('<script>alert(1)</script>'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  })

  it('sanitizes URLs safely', () => {
    assert.equal(markdownUrlTransform('https://example.com/a_(b)'), 'https://example.com/a_(b)')
    assert.equal(markdownUrlTransform('mailto:a@b.com'), 'mailto:a@b.com')
    assert.equal(markdownUrlTransform('file:///C:/repo/a.ts'), 'file:///C:/repo/a.ts')
    assert.equal(markdownUrlTransform('C:/Users/me/My File.mp4'), 'C:/Users/me/My File.mp4')
    assert.equal(markdownUrlTransform('codigo.ts:2'), 'codigo.ts:2')
    assert.equal(markdownUrlTransform('#heading'), '#heading')
    assert.equal(markdownUrlTransform('javascript:alert(1)'), '')
    assert.equal(markdownUrlTransform('javascript:123'), '')
    assert.equal(markdownUrlTransform('data:text/html,hi'), '')
    assert.equal(markdownUrlTransform('vbscript:msgbox(1)'), '')
    assert.equal(markdownUrlTransform('customscheme:payload'), '')
  })

  it('extracts inter-chat reports for safe Markdown rendering and leaves plain person messages untouched', () => {
    const report = fromChatMessage(
      '[Do chat "Atualizar preço"]\nTarefa concluída:\n\nAtualizei para **R$ 16,90** em `loja.js` e <script>alert(1)</script>.',
    )
    assert.ok(report)
    assert.equal(report.chat, 'Atualizar preço')
    const html = renderToStaticMarkup(render(report.text, false))
    assert.match(html, /<strong>R\$ 16,90<\/strong>/)
    assert.match(html, /<code>loja\.js<\/code>/)
    assert.ok(!html.includes('<script>alert(1)</script>'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))

    assert.equal(fromChatMessage('Atualizei **R$ 16,90** em `loja.js`'), null)
    assert.equal(fromChatMessage('Mensagem de Ana (convidado):\n\n**oi**'), null)
    assert.equal(fromChatMessage('[Do chat "Sem quebra"]'), null)
  })
})

describe('splitMarkdownBlocks', () => {
  it('splits independent paragraphs and completed code fences at blank lines', () => {
    const text = 'First paragraph.\n\n```ts\nconst x = 1\n\nconst y = 2\n```\n\nSecond paragraph.'
    const blocks = splitMarkdownBlocks(text)
    assert.deepEqual(blocks, [
      'First paragraph.\n\n',
      '```ts\nconst x = 1\n\nconst y = 2\n```\n\n',
      'Second paragraph.',
    ])
  })

  it('returns null when document-wide syntax is present', () => {
    assert.equal(splitMarkdownBlocks('[a][1]\n\n[1]: https://example.com'), null)
    assert.equal(splitMarkdownBlocks('note[^1]\n\n[^1]: text'), null)
    assert.equal(splitMarkdownBlocks('$$\nx^2\n$$'), null)
    assert.equal(splitMarkdownBlocks('a\r\n\r\nb'), null)
  })
})
