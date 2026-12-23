import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applySlash, parseSideCommand, searchSlash, slashAt, type SlashItem } from '../shared/chat/slash.js'

test('slashAt: / starts a command, $ a skill; paths, money and mid-word triggers are not menus', () => {
  assert.deepEqual(slashAt('/mo', 3), { kind: 'command', start: 0, query: 'mo' })
  assert.deepEqual(slashAt('use /sk', 7), { kind: 'command', start: 4, query: 'sk' })
  assert.deepEqual(slashAt('run $rev', 8), { kind: 'skill', start: 4, query: 'rev' })
  assert.equal(slashAt('/usr/bin', 4), null)
  assert.equal(slashAt('/us', 3)?.query, 'us')
  assert.equal(slashAt('cost $5', 7), null)
  assert.equal(slashAt('cost $10k.', 10), null)
  assert.equal(slashAt('a/b', 3), null)
  assert.equal(slashAt('hello', 5), null)
})

test('applySlash writes the token and a space, never two', () => {
  assert.deepEqual(applySlash('/sk x', 0, 3, '$ship '), { text: '$ship x', caret: 6 })
  assert.deepEqual(applySlash('a /m', 2, 4, '$ship '), { text: 'a $ship ', caret: 8 })
})

test('searchSlash ranks by name, then description; "skill" lists every skill; commands lead with no query', () => {
  const skill = (name: string, description = ''): SlashItem => ({ kind: 'skill', id: `s:${name}`, skill: { name, description, scope: 'personal' }, label: `/skill:${name}`, description })
  const cmd = (command: 'model' | 'clear', description: string): SlashItem => ({ kind: 'command', id: command, command, label: `/${command}`, description })
  const items = [cmd('model', 'Switch model'), cmd('clear', 'Fresh start'), skill('review-pr', 'Reviews pull requests'), skill('model-card', 'Writes cards'), skill('deploy')]
  assert.deepEqual(searchSlash(items, '').map((i) => i.id), ['model', 'clear', 's:review-pr', 's:model-card', 's:deploy'])
  assert.deepEqual(searchSlash(items, 'mod').map((i) => i.id), ['model', 's:model-card'])
  assert.deepEqual(searchSlash(items, 'skill:rev').map((i) => i.id), ['s:review-pr'])
  assert.equal(searchSlash(items, 'skill').filter((i) => i.kind === 'skill').length, 3)
  assert.deepEqual(searchSlash(items, 'pull').map((i) => i.id), ['s:review-pr'])
  assert.deepEqual(searchSlash(items, 'zzzz'), [])
})

test('parseSideCommand: /side and /btw with or without a question, never /sidebar', () => {
  assert.deepEqual(parseSideCommand('/side why is it slow?'), { prompt: 'why is it slow?' })
  assert.deepEqual(parseSideCommand('/BTW\nline one\nline two'), { prompt: 'line one\nline two' })
  assert.deepEqual(parseSideCommand('  /side  '), { prompt: '' })
  assert.equal(parseSideCommand('/sidebar x'), null)
  assert.equal(parseSideCommand('please /side x'), null)
})
