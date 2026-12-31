// The repeat of a tour's failed steps in CI, with a pretend Electron: each run only leaves its report.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

// dist/tests/ui -> repo root
const { tour } = createRequire(import.meta.url)(path.join(import.meta.dirname, '..', '..', '..', 'tests', 'ui', 'launch.cjs')) as {
  tour(file: string, out: string, report: string, run: (file: string, env: NodeJS.ProcessEnv) => Promise<number>): Promise<number> }
type Run = { ok?: string[]; bad?: [step: string, message: string][]; page?: [step: string, message: string][] /* not the step's own failure */; none?: true }

test('a tour in CI repeats only the failed steps, once and alone; failing twice, or a run cut in the middle, still fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tour-'))
  const ci = process.env.CI, summary = process.env.GITHUB_STEP_SUMMARY
  const page = process.env.GITHUB_STEP_SUMMARY = path.join(dir, 'summary.md')
  const log = t.mock.method(console, 'log', () => {}) // its ::error lines would become notes on the real run
  t.after(() => {
    if (ci === undefined) delete process.env.CI
    else process.env.CI = ci
    if (summary === undefined) delete process.env.GITHUB_STEP_SUMMARY
    else process.env.GITHUB_STEP_SUMMARY = summary
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const go = async (inCi: boolean, ...runs: Run[]) => {
    if (inCi) process.env.CI = 'true'
    else delete process.env.CI
    const asked: (string | undefined)[] = []
    const code = await tour('smoke-x.cjs', dir, 'report.json', async (_file, env) => {
      const r = runs[asked.length]!
      asked.push(env.OPENWIZARD_UI_ONLY)
      if (r.none) return 1
      const bad = r.bad ?? [], problems = [...bad, ...(r.page ?? [])]
      const steps = [...(r.ok ?? []), ...bad.map(([s]) => s).filter((s) => s !== 'fim')].map((title) => { const error = bad.find(([s]) => s === title)?.[1] ?? null; return { title, ok: !error, error } })
      fs.mkdirSync(env.OPENWIZARD_UI_OUT!, { recursive: true })
      fs.writeFileSync(path.join(env.OPENWIZARD_UI_OUT!, 'report.json'), JSON.stringify({ steps, problems }))
      return problems.length ? 1 : 0
    })
    return [code, ...asked.slice(1)]
  }
  const two: Run = { ok: ['a'], bad: [['b', 'x'], ['c', 'y']] }
  assert.deepEqual(await go(true, { ok: ['a'] }), [0], 'all passed: one run')
  assert.deepEqual(await go(true, two, { ok: ['b', 'c'] }), [0, 'b,c'])
  assert.ok(log.mock.calls.some((c) => String(c.arguments[0]).startsWith('::warning title=smoke-x b::')), 'what passed alone is still told')
  assert.match(fs.readFileSync(page, 'utf8'), /smoke-x: falhou e só passou na segunda vez\n\n- \*\*b\*\*: x\n- \*\*c\*\*: y/, 'on the page of the run')
  assert.deepEqual(await go(true, two, { ok: ['b'], bad: [['c', 'y']] }), [1, 'b,c'], 'c failed twice')
  assert.deepEqual(await go(true, two, { ok: ['b'] }), [1, 'b,c'], 'c did not run the second time')
  assert.deepEqual(await go(true, two, { none: true }), [1, 'b,c'], 'the first report is not taken for the second')
  assert.deepEqual(await go(true, { none: true }), [1], 'no report: it broke')
  assert.deepEqual(await go(true, { ok: ['b'], page: [['b', 'harness: x']] }), [1], 'the steps after it never ran')
  assert.deepEqual(await go(true, { ok: ['a'], bad: [['b', 'x'], ['fim', 'token']] }), [1], 'not a step')
  assert.deepEqual(await go(true, { bad: [['a', 'x'], ['b', 'x'], ['c', 'x']] }), [1], 'many at once have one cause')
  assert.deepEqual(await go(true, { ok: ['a'], page: [['a', 'console.error: x']] }), [1], 'an error of the page is not a slow machine')
  assert.deepEqual(await go(true, { bad: [['b', 'as CLIs falsas não terminaram: []']] }), [1], 'the engine left an AI open')
  assert.deepEqual(await go(true, {}), [1], 'a tour with no steps proves nothing')
  assert.deepEqual(await go(false, two), [1], 'only in CI')
})
