import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { holdQuestion, isDestructiveOption, optionLetter, orderOptions, recommendedOf } from './question.js'

describe('recommendedOf', () => {
  it('detects and strips (Recommended) and (Recomendado) case-insensitively', () => {
    assert.deepEqual(recommendedOf('PostgreSQL (Recommended)'), { label: 'PostgreSQL', recommended: true })
    assert.deepEqual(recommendedOf('PostgreSQL (Recomendado)'), { label: 'PostgreSQL', recommended: true })
    assert.deepEqual(recommendedOf('PostgreSQL (RECOMMENDED)'), { label: 'PostgreSQL', recommended: true })
    assert.deepEqual(recommendedOf('PostgreSQL (recomendado)'), { label: 'PostgreSQL', recommended: true })
  })

  it('handles optional surrounding spaces inside and around the suffix', () => {
    assert.deepEqual(recommendedOf('  SQLite   ( Recommended )  '), { label: 'SQLite', recommended: true })
    assert.deepEqual(recommendedOf('SQLite(Recomendado)'), { label: 'SQLite', recommended: true })
    assert.deepEqual(recommendedOf('SQLite ( recomendado )'), { label: 'SQLite', recommended: true })
  })

  it('leaves labels without a trailing suffix unchanged', () => {
    assert.deepEqual(recommendedOf('Verde'), { label: 'Verde', recommended: false })
    assert.deepEqual(recommendedOf('(Recommended) Verde'), { label: '(Recommended) Verde', recommended: false })
    assert.deepEqual(recommendedOf('Use (Recomendado) depois'), { label: 'Use (Recomendado) depois', recommended: false })
    assert.deepEqual(recommendedOf(''), { label: '', recommended: false })
  })
})

describe('orderOptions', () => {
  it('moves recommended options first while preserving original rawLabel and relative order', () => {
    const opts = [
      { label: 'Azul', description: 'Frio' },
      { label: 'Verde (Recommended)', description: 'Natural' },
      { label: 'Vermelho' },
    ]
    const ordered = orderOptions(opts)
    assert.deepEqual(ordered.map((o) => ({ label: o.label, rawLabel: o.rawLabel, recommended: o.recommended })), [
      { label: 'Verde', rawLabel: 'Verde (Recommended)', recommended: true },
      { label: 'Azul', rawLabel: 'Azul', recommended: false },
      { label: 'Vermelho', rawLabel: 'Vermelho', recommended: false },
    ])
    assert.equal(ordered[0]?.option.description, 'Natural')
  })

  it('keeps original order when no option is recommended', () => {
    const opts = [{ label: 'Um' }, { label: 'Dois' }]
    assert.deepEqual(orderOptions(opts).map((o) => o.label), ['Um', 'Dois'])
  })

  it('marks destructive options while keeping ordering rules', () => {
    const ordered = orderOptions([
      { label: 'Manter arquivos (Recomendado)' },
      { label: 'Apagar banco de dados' },
      { label: 'Sobrescrever tudo' },
    ])
    assert.deepEqual(ordered.map((o) => ({ label: o.label, recommended: o.recommended, destructive: o.destructive })), [
      { label: 'Manter arquivos', recommended: true, destructive: false },
      { label: 'Apagar banco de dados', recommended: false, destructive: true },
      { label: 'Sobrescrever tudo', recommended: false, destructive: true },
    ])
  })
})

describe('isDestructiveOption', () => {
  it('detects all destructive keywords case-insensitively at start or inside label', () => {
    const positive = [
      'Apagar arquivo',
      'Quero apagar tudo',
      'Excluir conta',
      'DELETAR registros',
      'Remover diretório',
      'Delete branch',
      'DROP TABLE users',
      'Destruir ambiente',
      'Sobrescrever configuração',
      'Overwrite existing file',
      'Force push',
      'git push --force',
    ]
    for (const label of positive) assert.equal(isDestructiveOption(label), true, `expected destructive: ${label}`)
  })

  it('does not flag safe options or unrelated substrings', () => {
    const negative = [
      'Manter atual',
      'Criar cópia',
      'Dropdown menu',
      'Workforce plan',
      'Backdrop blur',
      'Enforce lint rules',
      '',
    ]
    for (const label of negative) assert.equal(isDestructiveOption(label), false, `expected safe: ${label}`)
  })
})

describe('optionLetter', () => {
  it('maps 0-based indices to uppercase letters A-Z', () => {
    assert.equal(optionLetter(0), 'A')
    assert.equal(optionLetter(1), 'B')
    assert.equal(optionLetter(2), 'C')
    assert.equal(optionLetter(25), 'Z')
    assert.equal(optionLetter(-1), '')
    assert.equal(optionLetter(26), '')
  })
})

it('holdQuestion: only a new question waits, and only while the person is typing a message', () => {
  const o = { seen: false, focused: true, hasText: true, sinceTyped: 300 }
  assert.equal(holdQuestion(o), true)
  for (const x of [{ seen: true }, { focused: false }, { hasText: false }, { sinceTyped: 1500 }]) assert.equal(holdQuestion({ ...o, ...x }), false, JSON.stringify(x))
})
