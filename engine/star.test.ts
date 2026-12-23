import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createStarService, type StarRunner } from './star.js'

test('check returns starred on HTTP 204 and caches within TTL', async () => {
  const svc = createStarService()
  let calls = 0
  let t = 1_000_000
  const run: StarRunner = async (args) => {
    calls += 1
    assert.deepEqual(args, ['api', '--include', 'user/starred/johnnybittencourt/openwizard'])
    return { code: 0, out: 'HTTP/2.0 204 No Content\r\n', err: '' }
  }

  assert.equal(await svc.check(run, () => t), 'starred')
  assert.equal(calls, 1)
  t += 60_000
  assert.equal(await svc.check(run, () => t), 'starred')
  assert.equal(calls, 1)
  // After 10 min TTL, probes again
  t += 10 * 60_000
  assert.equal(await svc.check(run, () => t), 'starred')
  assert.equal(calls, 2)
})

test('check returns unstarred only on confirmed HTTP 404', async () => {
  const svc = createStarService()
  const run: StarRunner = async () => ({
    code: 1,
    out: '',
    err: 'gh: Not Found (HTTP 404)',
  })
  assert.equal(await svc.check(run, () => 1_000_000), 'unstarred')
})

test('check returns unknown on auth error, rate limit, or timeout', async () => {
  const svc1 = createStarService()
  assert.equal(
    await svc1.check(async () => ({ code: 1, out: '', err: 'gh: HTTP 401 Unauthorized' }), () => 1_000),
    'unknown',
  )

  const svc2 = createStarService()
  assert.equal(
    await svc2.check(async () => ({ code: -1, out: '', err: 'timeout' }), () => 1_000),
    'unknown',
  )
})

test('concurrent checks share a single in-flight probe', async () => {
  const svc = createStarService()
  let calls = 0
  let resolveProbe!: (v: { code: number; out: string; err: string }) => void
  const run: StarRunner = () => {
    calls += 1
    return new Promise((resolve) => {
      resolveProbe = resolve
    })
  }

  const p1 = svc.check(run, () => 1_000)
  const p2 = svc.check(run, () => 1_000)
  assert.equal(calls, 1)
  resolveProbe({ code: 1, out: '', err: 'HTTP 404' })
  assert.deepEqual(await Promise.all([p1, p2]), ['unstarred', 'unstarred'])
})

test('star calls PUT endpoint, caches starred, and is not clobbered by an earlier in-flight check', async () => {
  const svc = createStarService()
  let t = 5_000_000
  let resolveCheck!: (v: { code: number; out: string; err: string }) => void
  const slowCheck: StarRunner = () =>
    new Promise((resolve) => {
      resolveCheck = resolve
    })
  const starRun: StarRunner = async (args) => {
    assert.deepEqual(args, ['api', '-X', 'PUT', 'user/starred/johnnybittencourt/openwizard'])
    return { code: 0, out: '', err: '' }
  }

  const inFlightCheck = svc.check(slowCheck, () => t)
  assert.equal(await svc.star(starRun, () => t), true)
  resolveCheck({ code: 1, out: '', err: 'HTTP 404' })
  assert.equal(await inFlightCheck, 'starred')

  let extraCalls = 0
  assert.equal(
    await svc.check(async () => {
      extraCalls += 1
      return { code: 1, out: '', err: 'HTTP 404' }
    }, () => t),
    'starred',
  )
  assert.equal(extraCalls, 0)
})

test('star returns false on failure without caching starred', async () => {
  const svc = createStarService()
  assert.equal(
    await svc.star(async () => ({ code: 1, out: '', err: 'HTTP 403 Forbidden' }), () => 1_000),
    false,
  )
  assert.equal(
    await svc.check(async () => ({ code: 1, out: '', err: 'HTTP 404' }), () => 1_000),
    'unstarred',
  )
})
