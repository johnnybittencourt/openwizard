import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stageLabel, stagePill, stageVariant } from '../shared/stage.js'

test('channel from the version: nightly pattern, dev server, other pre-release, stable', () => {
  assert.equal(stageLabel('1.2.0-nightly.20260101.4', false), 'Nightly')
  assert.equal(stageLabel('1.2.0-preview.20260101.4', true), 'Nightly')
  assert.equal(stageLabel('2.0.0-alpha.3', true), 'Dev')
  assert.equal(stageLabel('2.0.0-alpha.3', false), 'Beta')
  assert.equal(stageLabel('2.0.0', false), 'Latest')
  assert.equal(stageLabel(null, false), 'Latest')
})

test('modes: artwork follows the channel, the fixed ones do not, pill and none draw no artwork', () => {
  assert.equal(stageVariant('Nightly'), 'nightly')
  assert.equal(stageVariant('Dev'), 'dev')
  assert.equal(stageVariant('Beta'), 'dev')
  assert.equal(stageVariant('Latest'), null)
  assert.equal(stageVariant('Latest', 'nightly-artwork'), 'nightly')
  assert.equal(stageVariant('Nightly', 'dev-artwork'), 'dev')
  assert.equal(stageVariant('Dev', 'pill'), null)
  assert.equal(stageVariant('Dev', 'none'), null)
  assert.equal(stagePill('Dev'), 'Dev')
  assert.equal(stagePill('Nightly'), 'Nightly')
  assert.equal(stagePill('Beta'), null)
})
