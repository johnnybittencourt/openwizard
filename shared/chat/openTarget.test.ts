import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { filePreviewKind, isInlineCodePath, parseChatTarget, resolveAgainstCwd, splitPathAndLine } from './openTarget.js'

describe('splitPathAndLine', () => {
  it('parses :line, :line:col, :line-end, and #L fragments', () => {
    assert.deepEqual(splitPathAndLine('src/App.tsx:42'), { path: 'src/App.tsx', line: 42 })
    assert.deepEqual(splitPathAndLine('src/App.tsx:42:10'), { path: 'src/App.tsx', line: 42 })
    assert.deepEqual(splitPathAndLine('src/App.tsx:42-50'), { path: 'src/App.tsx', line: 42 })
    assert.deepEqual(splitPathAndLine('src/App.tsx#L18'), { path: 'src/App.tsx', line: 18 })
    assert.deepEqual(splitPathAndLine('src/App.tsx#L18-L25'), { path: 'src/App.tsx', line: 18 })
    assert.deepEqual(splitPathAndLine('src/App.tsx#L18C4'), { path: 'src/App.tsx', line: 18 })
  })

  it('preserves Windows drive letters', () => {
    assert.deepEqual(splitPathAndLine('C:\\Users\\dev\\proj\\a.ts:12'), { path: 'C:\\Users\\dev\\proj\\a.ts', line: 12 })
    assert.deepEqual(splitPathAndLine('C:\\Users\\dev\\proj\\a.ts'), { path: 'C:\\Users\\dev\\proj\\a.ts' })
  })
})

describe('filePreviewKind', () => {
  it('classifies markdown, images, pdf, video, and text', () => {
    assert.equal(filePreviewKind('README.md'), 'markdown')
    assert.equal(filePreviewKind('docs/guide.MDX'), 'markdown')
    assert.equal(filePreviewKind('notes.markdown'), 'markdown')
    assert.equal(filePreviewKind('assets/logo.png'), 'image')
    assert.equal(filePreviewKind('photo.JPG'), 'image')
    assert.equal(filePreviewKind('diagram.svg'), 'image')
    assert.equal(filePreviewKind('report.pdf'), 'pdf')
    assert.equal(filePreviewKind('teaser.mp4'), 'video')
    assert.equal(filePreviewKind('clip.WEBM'), 'video')
    assert.equal(filePreviewKind('demo.mov'), 'video')
    assert.equal(filePreviewKind('src/index.ts'), 'text')
  })
})

describe('resolveAgainstCwd', () => {
  it('resolves relative and absolute POSIX paths inside and outside cwd', () => {
    assert.deepEqual(resolveAgainstCwd('src/a.ts', '/repo'), { path: 'src/a.ts', outside: false })
    assert.deepEqual(resolveAgainstCwd('./src/a.ts', '/repo'), { path: 'src/a.ts', outside: false })
    assert.deepEqual(resolveAgainstCwd('/repo/src/a.ts', '/repo'), { path: 'src/a.ts', outside: false })
    assert.deepEqual(resolveAgainstCwd('/other/secret.md', '/repo'), { path: '/other/secret.md', outside: true })
    assert.deepEqual(resolveAgainstCwd('../sibling/file.ts', '/home/me/repo'), { path: '/home/me/sibling/file.ts', outside: true })
  })

  it('resolves Windows paths case-insensitively inside and outside cwd', () => {
    assert.deepEqual(resolveAgainstCwd('C:\\Work\\Proj\\src\\a.ts', 'c:\\work\\proj'), { path: 'src/a.ts', outside: false })
    assert.deepEqual(resolveAgainstCwd('D:\\Other\\doc.pdf', 'C:\\Work\\Proj'), { path: 'D:/Other/doc.pdf', outside: true })
  })
})

describe('parseChatTarget', () => {
  it('routes GitHub PR and GitLab MR links to pr', () => {
    assert.deepEqual(parseChatTarget('https://github.com/acme/demo/pull/42', '/repo'), {
      kind: 'pr',
      url: 'https://github.com/acme/demo/pull/42',
      raw: 'https://github.com/acme/demo/pull/42',
    })
    assert.deepEqual(parseChatTarget('https://gitlab.com/acme/demo/-/merge_requests/7', '/repo'), {
      kind: 'pr',
      url: 'https://gitlab.com/acme/demo/-/merge_requests/7',
      raw: 'https://gitlab.com/acme/demo/-/merge_requests/7',
    })
  })

  it('routes plain HTTP/HTTPS links to url', () => {
    assert.deepEqual(parseChatTarget('https://example.com/docs', '/repo'), {
      kind: 'url',
      url: 'https://example.com/docs',
      raw: 'https://example.com/docs',
    })
    assert.deepEqual(parseChatTarget('http://localhost:3000/app', '/repo'), {
      kind: 'url',
      url: 'http://localhost:3000/app',
      raw: 'http://localhost:3000/app',
    })
  })

  it('blocks unsafe schemes', () => {
    assert.equal(parseChatTarget('javascript:alert(1)', '/repo'), null)
    assert.equal(parseChatTarget('data:text/html,hi', '/repo'), null)
    assert.equal(parseChatTarget('mailto:test@example.com', '/repo'), null)
  })

  it('routes local files with line numbers, file:// URIs, and outside-project detection', () => {
    assert.deepEqual(parseChatTarget('docs/plan.md', '/repo'), {
      kind: 'file',
      path: 'docs/plan.md',
      outside: false,
      fileKind: 'markdown',
      raw: 'docs/plan.md',
    })
    assert.deepEqual(parseChatTarget('src/app.ts:42', '/repo'), {
      kind: 'file',
      path: 'src/app.ts',
      outside: false,
      line: 42,
      fileKind: 'text',
      raw: 'src/app.ts:42',
    })
    assert.deepEqual(parseChatTarget('file:///C:/repo/img/pic.png', 'C:\\repo'), {
      kind: 'file',
      path: 'img/pic.png',
      outside: false,
      fileKind: 'image',
      raw: 'file:///C:/repo/img/pic.png',
    })
    assert.deepEqual(parseChatTarget('/tmp/outside.pdf', '/repo'), {
      kind: 'file',
      path: '/tmp/outside.pdf',
      outside: true,
      fileKind: 'pdf',
      raw: '/tmp/outside.pdf',
    })
    assert.deepEqual(
      parseChatTarget('C:\\Users\\ana\\My Docs (2)\\Project log.md:42', 'C:\\Users\\ana\\My Docs (2)'),
      {
        kind: 'file',
        path: 'Project log.md',
        outside: false,
        line: 42,
        fileKind: 'markdown',
        raw: 'C:\\Users\\ana\\My Docs (2)\\Project log.md:42',
      },
    )
    assert.deepEqual(
      parseChatTarget(
        'C:/Users/ana/Desktop/Video de Exemplo - Corte Final.mp4',
        'C:/work/proj',
      ),
      {
        kind: 'file',
        path: 'C:/Users/ana/Desktop/Video de Exemplo - Corte Final.mp4',
        outside: true,
        fileKind: 'video',
        raw: 'C:/Users/ana/Desktop/Video de Exemplo - Corte Final.mp4',
      },
    )
  })

  it('routes trailing-slash paths and cwd root to folder', () => {
    assert.deepEqual(parseChatTarget('src/components/', '/repo'), {
      kind: 'folder',
      path: 'src/components',
      outside: false,
      raw: 'src/components/',
    })
    assert.deepEqual(parseChatTarget('/repo', '/repo'), {
      kind: 'folder',
      path: '',
      outside: false,
      raw: '/repo',
    })
  })
})

describe('isInlineCodePath', () => {
  it('accepts file and folder paths', () => {
    assert.equal(isInlineCodePath('src/App.tsx'), true)
    assert.equal(isInlineCodePath('src/App.tsx:42'), true)
    assert.equal(isInlineCodePath('./README.md'), true)
    assert.equal(isInlineCodePath('package.json'), true)
    assert.equal(isInlineCodePath('docs/'), true)
    assert.equal(isInlineCodePath('C:\\Users\\dev\\file.md'), true)
    assert.equal(isInlineCodePath('/etc/hosts'), true)
  })

  it('rejects commands, flags, versions, MIME types, URLs, and JS expressions', () => {
    assert.equal(isInlineCodePath('npm run build'), false)
    assert.equal(isInlineCodePath('--watch'), false)
    assert.equal(isInlineCodePath('v1.2.3'), false)
    assert.equal(isInlineCodePath('127.0.0.1'), false)
    assert.equal(isInlineCodePath('application/json'), false)
    assert.equal(isInlineCodePath('https://example.com'), false)
    assert.equal(isInlineCodePath('console.log'), false)
    assert.equal(isInlineCodePath('window.open'), false)
    assert.equal(isInlineCodePath('@scope/pkg'), false)
  })
})

describe('parseChatTarget percent-encoded links', () => {
  // Bug: "[Plano](docs/Plano%20de%20teste.md)" in a reply opened as "arquivo não existe": the href stayed encoded.
  it('decodes %XX in local file links (spaces, accents)', () => {
    const t = parseChatTarget('docs/Plano%20de%20teste.md', 'C:/proj')
    assert.equal(t?.kind === 'file' && t.path, 'docs/Plano de teste.md')
    const a = parseChatTarget('docs/relat%C3%B3rio.md#L3', '/p')
    assert.ok(a?.kind === 'file' && a.path === 'docs/relatório.md' && a.line === 3)
    const abs = parseChatTarget('C:/proj/my%20docs/a.md', 'C:/proj')
    assert.equal(abs?.kind === 'file' && abs.path, 'my docs/a.md')
  })
  it('keeps a lone % that is not an escape', () => {
    const t = parseChatTarget('docs/100%.md', '/p')
    assert.equal(t?.kind === 'file' && t.path, 'docs/100%.md')
  })
})

describe('parseChatTarget encoded reserved characters', () => {
  it('keeps an encoded # in the file name instead of reading it as a line anchor', () => {
    const t = parseChatTarget('docs/a%23b.md', '/p')
    assert.equal(t?.kind === 'file' && t.path, 'docs/a#b.md')
  })
})
