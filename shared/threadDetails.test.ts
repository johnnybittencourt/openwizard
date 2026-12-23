import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isDefaultDetails, leftPercent, leftTone, offerSummary, paceOf, parseDetailChoices, resolveDetails, setDetail } from './threadDetails.js'

test('the long-context banner: the smaller of 200k and 60% of the window; closed, it waits for 50k more', () => {
  const cases: [Parameters<typeof offerSummary>, boolean][] = [
    [[199_999, 1_000_000], false], [[200_000, 1_000_000], true], [[200_000, null], true], [[154_000, 258_400], false], [[156_000, 258_400], true],
    [[120_000, 200_000], true], [[null, 200_000], false], [[249_000, null, 200_000], false], [[250_000, null, 200_000], true], [[200_000, null, 250_000], false]]
  for (const [a, want] of cases) assert.equal(offerSummary(...a), want, JSON.stringify(a))
})

test('usage and context follow the setting until chosen', () => {
  assert.deepEqual([resolveDetails({}, false).usage, resolveDetails({}, false).context], [false, false])
  assert.deepEqual([resolveDetails({}, true).usage, resolveDetails({}, true).context], [true, true])
  assert.equal(resolveDetails({ usage: false }, true).usage, false)
  assert.equal(resolveDetails({ usage: false }, true).context, true)
  assert.equal(resolveDetails({}, false).branch, true)
})

test('only choices that differ from the default are stored', () => {
  assert.deepEqual(setDetail({}, 'usage', false, true), { usage: false })
  assert.deepEqual(setDetail({ usage: false }, 'usage', true, true), {})
  assert.deepEqual(setDetail({ branch: false }, 'branch', true, false), {})
  assert.ok(isDefaultDetails(resolveDetails({}, false)))
  assert.ok(!isDefaultDetails(resolveDetails({}, true)))
})

test('stored choices are validated', () => {
  assert.deepEqual(parseDetailChoices({ usage: true, nope: true, branch: 'x' }), { usage: true })
  assert.deepEqual(parseDetailChoices(null), {})
})

test('limits read as room left, with pace', () => {
  assert.equal(leftPercent(30), 70)
  assert.equal(leftPercent(130), 0)
  assert.equal(leftTone(10), 'error')
  assert.equal(leftTone(20), 'warning')
  assert.equal(leftTone(21), null)
  const now = 1_000_000_000
  const w = { mins: 100, usedPercent: 80, resetsAt: now + 50 * 60_000 } // half the window gone
  assert.equal(paceOf(w, now), 'ahead')
  assert.equal(paceOf({ ...w, usedPercent: 50 }, now), 'on')
  assert.equal(paceOf({ ...w, usedPercent: 10 }, now), 'under')
  assert.equal(paceOf({ ...w, resetsAt: null }, now), null)
})
