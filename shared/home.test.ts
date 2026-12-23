import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activityWeeks, monthDelta } from './home.js'

const local = (y: number, m: number, d: number, h = 12): number => new Date(y, m, d, h, 0, 0, 0).getTime()

test('activityWeeks places counts on the right local days and marks future cells null', () => {
  // 2026-04-15 is a Wednesday (dow = 3): week runs Sun 2026-04-12 .. Sat 2026-04-18.
  const now = local(2026, 3, 15, 14)
  const times = [
    local(2026, 3, 15, 9),
    local(2026, 3, 15, 18),
    local(2026, 3, 12, 10),
    local(2026, 3, 6, 15),
  ]
  const grid = activityWeeks(times, 2, now)
  assert.equal(grid.length, 2)
  const prev = grid[0]
  const cur = grid[1]
  assert.ok(prev && cur)
  assert.equal(prev.length, 7)
  assert.equal(cur.length, 7)
  assert.deepEqual(prev[0], { day: '2026-04-05', count: 0 })
  assert.deepEqual(prev[1], { day: '2026-04-06', count: 1 })
  assert.deepEqual(prev[6], { day: '2026-04-11', count: 0 })
  assert.deepEqual(cur[0], { day: '2026-04-12', count: 1 })
  assert.deepEqual(cur[3], { day: '2026-04-15', count: 2 })
  assert.equal(cur[4], null)
  assert.equal(cur[5], null)
  assert.equal(cur[6], null)
})

test('activityWeeks handles week boundaries (Sunday and Saturday)', () => {
  // Saturday: no future cells in the last column.
  const sat = activityWeeks([], 1, local(2026, 3, 18))
  const satCol = sat[0]
  assert.ok(satCol)
  assert.equal(satCol[0]?.day, '2026-04-12')
  assert.equal(satCol[6]?.day, '2026-04-18')
  assert.ok(satCol.every((c) => c !== null))

  // Sunday: 6 future cells in the last column.
  const sun = activityWeeks([], 1, local(2026, 3, 12))
  const sunCol = sun[0]
  assert.ok(sunCol)
  assert.equal(sunCol[0]?.day, '2026-04-12')
  assert.deepEqual(sunCol.slice(1), [null, null, null, null, null, null])
})

test('monthDelta computes percentage vs previous month including year rollover', () => {
  const april = local(2026, 3, 15)
  const times = [
    local(2026, 3, 2),
    local(2026, 3, 10),
    local(2026, 3, 14),
    local(2026, 2, 5),
    local(2026, 2, 20),
    local(2026, 1, 10), // two months ago: ignored
  ]
  assert.deepEqual(monthDelta(times, april), { current: 3, percent: 50 })

  const jan = local(2026, 0, 10)
  const rollover = [
    local(2026, 0, 3),
    local(2025, 11, 1),
    local(2025, 11, 8),
    local(2025, 11, 15),
    local(2025, 11, 22),
  ]
  assert.deepEqual(monthDelta(rollover, jan), { current: 1, percent: -75 })
})

test('monthDelta returns null percent when previous month had zero items', () => {
  const now = local(2026, 3, 15)
  assert.deepEqual(monthDelta([local(2026, 3, 1), local(2026, 3, 12)], now), { current: 2, percent: null })
  assert.deepEqual(monthDelta([], now), { current: 0, percent: null })
})
