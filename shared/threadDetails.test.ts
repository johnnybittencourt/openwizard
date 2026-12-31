import assert from 'node:assert/strict'
import { test } from 'node:test'
import { offerSummary } from './threadDetails.js'

test('the long-context banner: the smaller of 200k and 60% of the window; closed, it waits for 50k more', () => {
  const cases: [Parameters<typeof offerSummary>, boolean][] = [
    [[199_999, 1_000_000], false], [[200_000, 1_000_000], true], [[200_000, null], true], [[154_000, 258_400], false], [[156_000, 258_400], true],
    [[120_000, 200_000], true], [[null, 200_000], false], [[249_000, null, 200_000], false], [[250_000, null, 200_000], true], [[200_000, null, 250_000], false]]
  for (const [a, want] of cases) assert.equal(offerSummary(...a), want, JSON.stringify(a))
})
