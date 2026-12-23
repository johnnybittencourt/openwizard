import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zoomAt, ZOOM_MIN, ZOOM_MAX } from './imageZoom.js'

test('zoomAt keeps the point under the cursor fixed', () => {
  const v = { s: 1, x: 10, y: 20 }
  const n = zoomAt(v, 2, 110, 70)
  assert.equal(n.s, 2)
  // image-local point under cursor before: ((110-10)/1, (70-20)/1) = (100, 50)
  assert.equal(n.x + 100 * n.s, 110)
  assert.equal(n.y + 50 * n.s, 70)
})

test('zoomAt clamps scale to 10%..800%', () => {
  assert.equal(zoomAt({ s: 1, x: 0, y: 0 }, 100, 0, 0).s, ZOOM_MAX)
  assert.equal(zoomAt({ s: 1, x: 0, y: 0 }, 0.001, 0, 0).s, ZOOM_MIN)
  assert.equal(ZOOM_MIN, 0.1); assert.equal(ZOOM_MAX, 8)
})
