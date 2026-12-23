import assert from 'node:assert/strict'
import { test } from 'node:test'
import { liveWindows, urgent, weekly } from '../shared/usage.js'

const w5 = { mins: 300, usedPercent: 40, resetsAt: 5_000 }
const wk = { mins: 10_080, usedPercent: 70, resetsAt: 90_000 }
const opus = { mins: 10_080, usedPercent: 70, resetsAt: 80_000, label: 'opus' }

test('urgent is the fullest window, the sooner reset on a tie; weekly skips labelled ones', () => {
  assert.equal(urgent([w5, wk]), wk)
  assert.equal(urgent([wk, opus]), opus)
  assert.equal(weekly([opus, wk]), wk)
  assert.equal(urgent([]), undefined)
})

test('expired windows drop out', () => {
  assert.deepEqual(liveWindows([w5, wk], 6_000), [wk])
})
