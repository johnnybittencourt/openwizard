import assert from 'node:assert/strict'
import test from 'node:test'
import { chooseLogin, usedOf } from './loadBalance.js'

test('load balance: most free plan wins, weights scale it, manual-only and used-up logins are never chosen', () => {
  assert.equal(chooseLogin([{ id: '', weight: 50, usedPercent: 80 }, { id: 'a', weight: 50, usedPercent: 20 }]), 'a')
  assert.equal(chooseLogin([{ id: '', weight: 100, usedPercent: 60 }, { id: 'a', weight: 50, usedPercent: 20 }]), '', '40 x 100 beats 80 x 50')
  assert.equal(chooseLogin([{ id: '', weight: 0, usedPercent: 0 }, { id: 'a', weight: 25, usedPercent: 90 }]), 'a')
  assert.equal(chooseLogin([{ id: '', weight: 0, usedPercent: 0 }]), null)
  assert.equal(chooseLogin([{ id: '', weight: 50, usedPercent: 100 }, { id: 'a', weight: 100, usedPercent: 100 }]), null)
  assert.equal(chooseLogin([{ id: '', weight: 50, usedPercent: null }, { id: 'a', weight: 50, usedPercent: null }]), '', 'a tie keeps the first')
  assert.equal(chooseLogin([]), null)
  const w = (usedPercent: number, resetsAt: number | null = null, label?: string) => ({ mins: 300, usedPercent, resetsAt, ...(label ? { label } : {}) })
  assert.equal(usedOf('claude', [w(10), w(70, 200, 'opus')], 100), 70)
  assert.equal(usedOf('claude', []), null)
  assert.equal(usedOf('claude', [w(10), w(100, 99)], 100), 10, 'a window that already reset does not hold the login back')
  assert.equal(usedOf('antigravity', [w(10), w(100, null, 'Claude + GPT')]), 10, 'the other group is a separate allowance: Gemini still works')
})
