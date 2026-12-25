import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { nextRun, parseCron } from '../shared/cron.js'

const at = (s: string) => new Date(s).getTime() // local time, like the engine
const next = (expr: string, from: string) => {
  const c = parseCron(expr)
  assert.ok(c, expr)
  const n = nextRun(c, at(from))
  return n === null ? null : new Date(n).toString().slice(0, 21)
}

test('cron: steps, ranges, lists, weekdays, the dom/dow either-rule, and refusals', () => {
  assert.equal(next('*/15 * * * *', '2026-11-25T10:07:30'), new Date(at('2026-11-25T10:15')).toString().slice(0, 21))
  assert.equal(next('0 9 * * 1-5', '2026-11-28T08:00'), new Date(at('2026-11-30T09:00')).toString().slice(0, 21)) // Sat -> Mon
  assert.equal(next('30 8,18 * * *', '2026-11-25T08:30'), new Date(at('2026-11-25T18:30')).toString().slice(0, 21)) // strictly after
  assert.equal(next('0 0 1 * 0', '2026-11-25T00:00'), new Date(at('2026-11-29T00:00')).toString().slice(0, 21)) // Sunday before the 1st
  assert.equal(next('0 12 * * 7', '2026-11-25T00:00'), new Date(at('2026-11-29T12:00')).toString().slice(0, 21)) // 7 = Sunday
  assert.equal(next('0 0 29 2 *', '2026-03-01T00:00'), new Date(at('2028-02-29T00:00')).toString().slice(0, 21)) // leap day
  assert.equal(next('0 0 31 2 *', '2026-01-01T00:00'), null)
  for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '*/0 * * * *', '5-1 * * * *', 'a * * * *']) assert.equal(parseCron(bad), null, bad)
})

test('cron: in the hour that repeats when the clocks go back, the next run is never in the past nor twice', () => {
  // Own process so TZ is read before V8 caches the host zone (mutating process.env.TZ after Date calls fails on Windows).
  const mod = new URL('../shared/cron.js', import.meta.url).href
  const code = `import { nextRun, parseCron } from ${JSON.stringify(mod)};
    const from = Date.parse('2026-11-01T06:31:20Z');
    const iso = (e) => new Date(nextRun(parseCron(e), from)).toISOString();
    console.log(JSON.stringify([iso('*/5 * * * *'), iso('45 1 * * *')]));`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, TZ: 'America/New_York' },
    encoding: 'utf8',
  })
  assert.deepEqual(JSON.parse(out), ['2026-11-01T07:00:00.000Z', '2026-11-02T06:45:00.000Z'])
})
