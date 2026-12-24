import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyMention, botsForPicker, findMentionsAnywhere, handoffMentions, mentionAt, openingCalls, parseMentions, pruneMentions } from './mentions.js'

describe('mentionAt', () => {
  it('detects @ at start of text and after whitespace', () => {
    assert.deepEqual(mentionAt('@', 1), { start: 0, query: '' })
    assert.deepEqual(mentionAt('@th', 3), { start: 0, query: 'th' })
    assert.deepEqual(mentionAt('oi @th', 6), { start: 3, query: 'th' })
    assert.deepEqual(mentionAt('linha 1\n@src/app.ts', 19), { start: 8, query: 'src/app.ts' })
    assert.deepEqual(mentionAt('a\t@caio', 7), { start: 2, query: 'caio' })
  })

  it('detects a mention mid-sentence at the caret position', () => {
    assert.deepEqual(mentionAt('oi @th tudo bem', 6), { start: 3, query: 'th' })
    assert.deepEqual(mentionAt('oi @ tudo bem', 4), { start: 3, query: '' })
  })

  it('returns null when not preceded by start/whitespace or closed by space', () => {
    assert.equal(mentionAt('', 0), null)
    assert.equal(mentionAt('@theo', 0), null)
    assert.equal(mentionAt('user@example.com', 16), null)
    assert.equal(mentionAt('foo@bar', 7), null)
    assert.equal(mentionAt('@@theo', 6), null)
    assert.equal(mentionAt('@Theo ', 6), null)
    assert.equal(mentionAt('oi @Theo revisa', 15), null)
    assert.equal(mentionAt('@foo\nbar', 8), null)
  })

  it('clamps caret beyond text length', () => {
    assert.deepEqual(mentionAt('@th', 99), { start: 0, query: 'th' })
    assert.equal(mentionAt('@th', -1), null)
  })
})

describe('applyMention', () => {
  it('inserts @Name followed by a space and positions caret after it', () => {
    assert.deepEqual(applyMention('@', 0, 1, 'Theo'), { text: '@Theo ', caret: 6 })
    assert.deepEqual(applyMention('Oi @th', 3, 6, 'Theo'), { text: 'Oi @Theo ', caret: 9 })
    assert.deepEqual(applyMention('@ana', 0, 4, 'Ana Paula'), { text: '@Ana Paula ', caret: 11 })
    assert.deepEqual(applyMention('veja @app', 5, 9, 'ui/src/App.tsx'), { text: 'veja @ui/src/App.tsx ', caret: 21 })
  })

  it('does not duplicate a trailing space already present after the caret', () => {
    assert.deepEqual(applyMention('Oi @th tudo bem', 3, 6, 'Theo'), { text: 'Oi @Theo tudo bem', caret: 9 })
    assert.deepEqual(applyMention('Oi @th, tudo', 3, 6, 'Theo'), { text: 'Oi @Theo , tudo', caret: 9 })
  })

  it('normalizes insert values that already include @ or a trailing space', () => {
    assert.deepEqual(applyMention('@t', 0, 2, '@Theo'), { text: '@Theo ', caret: 6 })
    assert.deepEqual(applyMention('@t', 0, 2, '@Theo '), { text: '@Theo ', caret: 6 })
  })
})

describe('parseMentions', () => {
  const join = (parts: ReturnType<typeof parseMentions>) =>
    parts.map((p) => (p.kind === 'text' ? p.text : p.raw)).join('')

  it('parses channel bots and file paths while keeping exact plain text', () => {
    const src = '@Theo revisa @ui/src/Composer.tsx e @README.md.'
    const parts = parseMentions(src, ['Caio', 'Theo'])
    assert.deepEqual(parts, [
      { kind: 'bot', name: 'Theo', raw: '@Theo' },
      { kind: 'text', text: ' revisa ' },
      { kind: 'path', path: 'ui/src/Composer.tsx', raw: '@ui/src/Composer.tsx' },
      { kind: 'text', text: ' e ' },
      { kind: 'path', path: 'README.md', raw: '@README.md' },
      { kind: 'text', text: '.' },
    ])
    assert.equal(join(parts), src)
  })

  it('matches multi-word bot names longest-first and respects boundaries', () => {
    const src = 'Oi @Ana Paula, fale com @ana e ignore @Theodore e @Theo/index.ts'
    const parts = parseMentions(src, ['Ana', 'Ana Paula', 'Theo'])
    assert.deepEqual(parts, [
      { kind: 'text', text: 'Oi ' },
      { kind: 'bot', name: 'Ana Paula', raw: '@Ana Paula' },
      { kind: 'text', text: ', fale com ' },
      { kind: 'bot', name: 'Ana', raw: '@ana' },
      { kind: 'text', text: ' e ignore @Theodore e ' },
      { kind: 'path', path: 'Theo/index.ts', raw: '@Theo/index.ts' },
    ])
    assert.equal(join(parts), src)
  })

  it('ignores emails, plain @words, and numeric versions', () => {
    const src = 'Email me@example.com, versão @v1.2, @alguem e (@package.json)'
    const parts = parseMentions(src, ['Theo'])
    assert.deepEqual(parts, [
      { kind: 'text', text: 'Email me@example.com, versão @v1.2, @alguem e (' },
      { kind: 'path', path: 'package.json', raw: '@package.json' },
      { kind: 'text', text: ')' },
    ])
    assert.equal(join(parts), src)
  })
})

describe('openingCalls', () => {
  const bots = [
    { id: 'r', name: 'Revisor' },
    { id: 'e', name: 'Escritor' },
    { id: 'c', name: 'Code' },
    { id: 'cr', name: 'Code Reviewer' },
  ]
  const ids = (t: string) => openingCalls(t, bots).map((b) => b.id)

  it('reads the names the text opens with', () => {
    assert.deepEqual(ids('@Revisor @Escritor opinions?'), ['r', 'e'])
    assert.deepEqual(ids('@revisor, and @ESCRITOR hi'), ['r', 'e'])
    assert.deepEqual(ids('  @Revisor e @Escritor,@Code x'), ['r', 'e', 'c'])
    assert.deepEqual(ids('@Revisor & @Revisor oi'), ['r'])
    assert.deepEqual(ids('@Revisor hi @Escritor'), ['r'])
  })

  it('ignores mid-prose mentions, paths and unknown names', () => {
    assert.deepEqual(ids('please ask @Revisor'), [])
    assert.deepEqual(ids('e @Revisor olha isso'), [])
    assert.deepEqual(ids('@Revisor: @Escritor'), ['r'])
    assert.deepEqual(ids('@path/to/file.ts look'), [])
    assert.deepEqual(ids('@Revisorx hi'), [])
  })

  it('longest name wins', () => {
    assert.deepEqual(ids('@Code Reviewer x'), ['cr'])
    assert.deepEqual(ids('@Code x'), ['c'])
  })
})

describe('findMentionsAnywhere', () => {
  const bots = [{ id: 'r', name: 'Revisor' }, { id: 'e', name: 'Escritor' }]
  const ids = (t: string) => findMentionsAnywhere(t, bots).map((b) => b.id)

  it('finds mentions anywhere, deduped in order', () => {
    assert.deepEqual(ids('done, @Escritor please polish; then @Revisor and @escritor'), ['e', 'r'])
  })

  it('ignores code, inline code, quote lines and @paths', () => {
    assert.deepEqual(ids('```\n@Revisor\n```\n`@Escritor`\n> @Revisor said\n@/src/@Revisor'), [])
    assert.deepEqual(ids('> quoted\n@Escritor go'), ['e'])
  })
})

describe('handoffMentions', () => {
  const bots = [
    { id: 'r', name: 'Revisor' },
    { id: 'e', name: 'Escritor' },
  ]
  const ids = (t: string) => handoffMentions(t, bots).map((b) => b.id)

  it('matches bots addressed at the start of a line or after a bullet', () => {
    assert.deepEqual(ids('@Escritor write X'), ['e'])
    assert.deepEqual(ids('**@Escritor** write X'), ['e'])
    assert.deepEqual(ids('Round 1 is done: the line is clear. @Escritor Do round 2 of 3.'), ['e'], 'opening a sentence is an address too')
    assert.deepEqual(ids('**Round 2:** @Escritor, revise it'), ['e'])
    assert.deepEqual(ids('I could ask @Escritor for a draft. It was @Escritor who said so, not the @Revisor.'), [])
    assert.deepEqual(ids('- @Escritor write X'), ['e'])
    assert.deepEqual(ids('* @Escritor write X'), ['e'])
    assert.deepEqual(ids('1. @Escritor write X'), ['e'])
  })

  it('takes a name spoken to after a dash, as real models write it, but not one only talked about', () => {
    assert.deepEqual(ids('Café Pingo — @Escritor, diga em uma linha se gostou.'), ['e'])
    assert.deepEqual(ids('Name: Grão - **@Escritor**: do you like it?\n@Revisor check it'), ['e', 'r'])
    assert.deepEqual(ids('Good idea — @Escritor said so, and I agree. Well-known - @Revisor agrees.'), [])
    assert.deepEqual(ids('`x — @Escritor, y`\n> x — @Escritor, y'), [])
  })

  it('collects multiple lines in order, deduped, and ignores mid-sentence mentions', () => {
    assert.deepEqual(ids('posso pedir ao @Escritor'), [])
    assert.deepEqual(ids('@Escritor draft X\n@Revisor review Y'), ['e', 'r'])
    assert.deepEqual(ids('@Escritor first\n@Escritor again'), ['e'])
  })

  it('ignores mentions in code fences, inline code and quotes', () => {
    assert.deepEqual(ids('```\n@Escritor write X\n```'), [])
    assert.deepEqual(ids('`@Escritor` write X'), [])
    assert.deepEqual(ids('> @Escritor quote'), [])
  })
})

describe('botsForPicker', () => {
  it('offers the exact name, then the nearest word, then inside a word, then the role and the description', () => {
    const bots = [
      { name: 'Zed', role: 'revisor de texto' },
      { name: 'Prerevisorx' },
      { name: 'Code Revisor' },
      { name: 'Revisorado' },
      { name: 'Revisor' },
      { name: 'Other' },
    ]
    assert.deepEqual(botsForPicker(bots, 'revisor').map((b) => b.name),
      ['Revisor', 'Revisorado', 'Code Revisor', 'Prerevisorx', 'Zed'])
    assert.deepEqual(botsForPicker(bots, ' '), bots)
    assert.deepEqual(botsForPicker([{ name: 'Zed', description: 'faz a revisão' }, { name: 'Revisão de código' }, { name: 'Outro' }], 'revisao').map((b) => b.name),
      ['Revisão de código', 'Zed'])
  })
})

describe('pruneMentions', () => {
  const bots = [{ id: 'b1', name: 'Ana' }, { id: 'b2', name: 'Revisor Bot' }, { id: 'b3', name: 'Caio' }]
  it('keeps picked ids whose @Name is still in the text, in picked order', () => {
    assert.deepEqual(pruneMentions('@Caio and @revisor bot look', ['b2', 'b3', 'b1'], bots), ['b2', 'b3'])
  })
  it('drops ids whose @Name was edited away or that are unknown', () => {
    assert.deepEqual(pruneMentions('@An hi', ['b1', 'zz'], bots), [])
    assert.deepEqual(pruneMentions('email ana@Ana.com', ['b1'], bots), [])
  })
})
