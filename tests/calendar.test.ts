import assert from 'node:assert/strict'
import test from 'node:test'
import { calendar, grid, weekStart } from '../shared/calendar.js'
import type { RoutineView } from '../shared/views.js'

const r = (o: Partial<RoutineView>) => ({ id: 'r1', name: 'Resumo', conversationId: 'c', prompt: '', schedule: '0 9 * * 1-5', quiet: false, enabled: true,
  nextAt: null, lastAt: null, skipped: 0, runs: [], ...o }) as RoutineView

test('calendar: Monday-first grids; past runs from history, planned from the cron only while on; repeats fold into one line', () => {
  const wed = new Date(2026, 10, 25, 12, 0).getTime() // Wednesday noon
  assert.equal(new Date(weekStart(wed)).getDate(), 23)
  const week = grid(wed, 'week', 0).days
  const ran = new Date(2026, 10, 24, 9, 0).getTime()
  const days = calendar([r({ runs: [{ id: 'x', state: 'done', startedAt: ran, endedAt: ran + 1000, step: 1, steps: [] }] })], week, wed)
  assert.deepEqual(days.map((d) => d.items.map((i) => i.state)), [[], ['done'], [], ['planned'], ['planned'], [], []], 'Tue ran; Thu and Fri planned (Wed 9h passed)')
  assert.deepEqual(days.map((d) => d.isToday), [false, false, true, false, false, false, false])
  assert.deepEqual(calendar([r({ enabled: false })], week, wed).flatMap((d) => d.items), [], 'paused: nothing planned')
  const every30 = calendar([r({ schedule: '*/30 9-12 * * *' })], week, wed)[3]!.items
  assert.deepEqual(every30.map((i) => [new Date(i.at).getHours(), new Date(i.end).getHours(), i.count]), [[9, 12, 8]], '09:00–12:30 ×8')
  const month = grid(wed, 'month', 0).days
  assert.equal(month.length % 7, 0)
  assert.equal(new Date(month[0]!.start).getDay(), 1)
  assert.ok(month.filter((d) => d.inPeriod).length === 30, 'November has 30 days')
})
