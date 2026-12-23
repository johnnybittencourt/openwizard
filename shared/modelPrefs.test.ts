import assert from 'node:assert/strict'
import test from 'node:test'
import { customModelProblem, listModels, moveModel, pickerModels } from './modelPrefs.js'

const live = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }]
test('model list: own models are always offered, hidden built-in ones are not, the saved order wins', () => {
  const prefs = { custom: [{ id: 'mine', name: 'Mine' }, { id: 'a', name: 'dup of built-in' }], hidden: ['b'], order: ['mine', 'c'] }
  assert.deepEqual(listModels(live, prefs).map((m) => [m.id, m.custom ?? m.hidden ?? false]), [['mine', true], ['c', false], ['a', false], ['b', true]])
  assert.deepEqual(pickerModels(live, prefs)!.map((m) => m.id), ['mine', 'c', 'a'])
  assert.deepEqual(pickerModels(undefined, { custom: [{ id: 'x', name: 'X' }], hidden: [], order: [] })!.map((m) => m.id), ['x'])
  assert.equal(pickerModels(undefined, { custom: [], hidden: [], order: [] }), undefined, 'no list at all: the picker keeps its "other model" path')
  assert.deepEqual(pickerModels(live, undefined)!.map((m) => m.id), ['a', 'b', 'c'])
})
test('model list: moving and the reasons an own model is refused', () => {
  assert.deepEqual(moveModel(['a', 'b', 'c'], 'c', -1), ['a', 'c', 'b'])
  assert.deepEqual(moveModel(['a', 'b', 'c'], 'a', -1), ['a', 'b', 'c'])
  const prefs = { custom: [{ id: 'mine', name: 'Mine' }], hidden: [], order: [] }
  assert.deepEqual(['  ', 'a', 'mine', 'new'].map((s) => customModelProblem(s, live, prefs)), ['empty', 'builtin', 'saved', null])
})
