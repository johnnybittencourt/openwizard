import assert from 'node:assert/strict'
import { test } from 'node:test'
import { follow } from './follow.js'

test('follow: a small move up while the AI writes releases the end; only the end takes it back', () => {
  const at = (was: boolean, lastTop: number, top: number, dist: number, live = true) => follow({ was, lastTop, top, dist, live })
  for (const [name, got, want] of [
    ['up 20 px', at(true, 1000, 980, 20), false],
    ['new text below, nobody scrolled', at(false, 980, 980, 60), false],
    ['down a little, not at the end', at(false, 980, 1000, 40), false],
    ['back at the end', at(false, 1000, 1040, 0), true],
    ['the page got shorter and the browser moved it', at(true, 1000, 700, 0), true],
    ['text arrived before the scroll was told', at(true, 1000, 1000, 120), true],
    ['nothing being written: near the end is enough', at(true, 1000, 940, 60, false), true],
    ['nothing being written, far up', at(true, 1000, 900, 100, false), false],
  ] as const) assert.equal(got, want, name)
})
