import assert from 'node:assert/strict'
import test from 'node:test'
import { createAwake, isAwakeMode, wantsAwake, type AwakeHolder } from './awake.js'

test('wantsAwake follows the mode, work and quitting', () => {
  assert.equal(wantsAwake('always', false, false), true)
  assert.equal(wantsAwake('work', true, false), true)
  assert.equal(wantsAwake('work', false, false), false)
  assert.equal(wantsAwake('off', true, false), false)
  assert.equal(wantsAwake('always', true, true), false, 'never held while quitting')
  assert.equal(isAwakeMode('always'), true)
  assert.equal(isAwakeMode('sempre'), false)
})

function fakeHolder() {
  const reports: Array<(held: boolean) => void> = []
  let starts = 0
  let releases = 0
  const holder: AwakeHolder = (report) => {
    starts++
    reports.push(report)
    return () => void releases++
  }
  return { holder, reports, counts: () => ({ starts, releases }) }
}

test('active only once the OS confirmed the hold, and off when released', () => {
  const f = fakeHolder()
  const seen: boolean[] = []
  const a = createAwake(f.holder, (v) => seen.push(v))
  a.want(true)
  assert.equal(a.wanted, true)
  assert.equal(a.active, false, 'asked for is not held')
  f.reports[0]?.(true)
  assert.equal(a.active, true)
  a.want(true)
  assert.equal(f.counts().starts, 1, 'wanting again does not start a second hold')
  f.reports[0]?.(false)
  assert.equal(a.active, false, 'a lost hold shows inactive')
  f.reports[0]?.(true)
  a.want(false)
  assert.equal(a.active, false)
  assert.deepEqual(f.counts(), { starts: 1, releases: 1 })
  assert.deepEqual(seen, [true, false, true, false])
})

test('a late report from a released hold is ignored', () => {
  const f = fakeHolder()
  const a = createAwake(f.holder, () => {})
  a.want(true)
  a.want(false)
  f.reports[0]?.(true)
  assert.equal(a.active, false)
  a.want(true)
  f.reports[0]?.(true)
  assert.equal(a.active, false, 'the first hold still cannot speak for the second')
  f.reports[1]?.(true)
  assert.equal(a.active, true)
})

test('a holder that throws leaves it inactive; a synchronous report counts', () => {
  const broken = createAwake(() => {
    throw new Error('no')
  }, () => {})
  broken.want(true)
  assert.equal(broken.active, false)
  const sync = createAwake((report) => {
    report(true)
    return () => {}
  }, () => {})
  sync.want(true)
  assert.equal(sync.active, true)
})
