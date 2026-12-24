import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classify, decideAfterEnd, parseResetText, restFor } from './failure.js'
import { MS, type Failure, type Rest } from './model.js'

const now = Date.UTC(2026, 9, 29, 15, 0) // 12:00 in UTC-3
const BR = -180
const MIN = 60_000
const H = 60 * MIN

test('structured code wins: codex usage limit reads its reset from the text', () => {
  const msg = 'You’ve hit your usage limit. <plan>, or try again at Nov 26th, 2026 2:25 PM.'
  const f = classify({ code: 'usageLimitExceeded', message: msg }, now, BR)
  assert.equal(f.class, 'limit')
  assert.equal(f.source, 'protocol')
  assert.equal(f.resetsAt, Date.UTC(2026, 10, 26, 17, 25))
  assert.equal(classify({ code: 'free_tier_limit', message: 'Free usage exceeded, subscribe to Go' }, now).class, 'limit')
  assert.equal(classify({ code: -32601, message: 'Method not found' }).class, 'protocol')
  assert.equal(classify({ code: 'no_start', message: 'connect ECONNREFUSED 127.0.0.1:11434' }).class, 'no_start')
})

test('then status, then text', () => {
  const c = (status: number | undefined, message: string) => classify({ status, message }, now, BR)
  assert.equal(c(401, 'nope').class, 'auth')
  assert.equal(c(402, '').class, 'billing')
  assert.equal(c(429, 'You exceeded your current quota: insufficient_quota').class, 'billing')
  assert.equal(c(429, 'slow down').class, 'rate')
  assert.equal(c(429, 'Individual quota reached.').class, 'limit')
  assert.equal(c(undefined, 'You have exhausted your capacity on this model.').class, 'limit')
  assert.equal(c(429, 'RESOURCE_EXHAUSTED').class, 'rate') // also sent for short per-minute limits
  assert.equal(c(529, 'Overloaded').class, 'rate')
  assert.equal(c(404, 'model "nao-existe" not found').class, 'model_missing')
  assert.equal(c(503, '').class, 'provider')
  assert.equal(c(503, '').source, 'status')
  assert.equal(c(undefined, 'Invalid API key · Please run /login').class, 'auth')
  assert.equal(c(undefined, 'Prompt is too long').class, 'context_overflow')
  assert.equal(c(undefined, 'No conversation found with session ID: 1234').class, 'session_lost')
  assert.equal(c(undefined, 'Credit balance is too low').class, 'billing')
  assert.equal(c(undefined, 'read ECONNRESET').class, 'network')
  assert.equal(c(undefined, 'spawn claude ENOENT').class, 'no_start')
  assert.equal(c(undefined, 'Rate limit reached for requests').class, 'rate')
  assert.equal(c(undefined, 'who knows').class, 'other')
  // A safety block (codex 0.166: codexErrorInfo 'other', a 400 inside the text) is a refusal, never a provider error that rests the model.
  assert.equal(c(undefined, '{"type":"error","error":{"message":"regurg plugin blocked the output stream.","type":"invalid_request_error","code":"safety_violation"},"status":400}').class, 'refused')
  // Too many images or files: said plainly (we set no count limit), never "something went wrong".
  assert.equal(c(400, 'messages.0.content: Too many images and documents: 101 > 100').class, 'too_many_files')
  assert.equal(c(413, 'Too many images in request. Max is 500').class, 'too_many_files')
  assert.equal(c(400, 'A maximum of 100 PDF pages may be provided.').class, 'too_many_files')
  assert.equal(c(413, 'Request too large').class, 'context_overflow')
  assert.equal(c(undefined, 'An image in the conversation exceeds the dimension limit for many-image requests (2000px)').class, 'too_many_files')
  const lim = c(undefined, 'Claude AI usage limit reached|1793318400')
  assert.deepEqual([lim.class, lim.resetsAt, lim.source], ['limit', 1793318400_000, 'text'])
  // Current Claude limit wording (session, weekly, model-specific) and clear 403 reasons; "hit your rate limit" stays rate.
  const sessLim = c(429, "You've hit your session limit · resets 3pm (America/New_York)")
  assert.equal(sessLim.class, 'limit')
  assert.ok(sessLim.resetsAt)
  const weekLim = c(429, "You've hit your weekly limit · resets Oct 17, 9:30am")
  assert.equal(weekLim.class, 'limit')
  assert.ok(weekLim.resetsAt)
  assert.equal(c(undefined, "You've hit your Fable limit").class, 'limit')
  assert.equal(c(429, "You've hit your rate limit").class, 'rate')
  assert.equal(c(403, 'model gpt-x is not available for your organization').class, 'model_missing')
  assert.equal(c(403, 'usage limit reached').class, 'limit')
  assert.equal(c(403, 'Forbidden').class, 'auth')
  assert.equal(c(403, 'OAuth token has been revoked').class, 'auth')
  assert.equal(c(401, 'usage limit reached').class, 'auth')
})

test('failure messages are redacted and capped', () => {
  const f = classify({ message: `bad key sk-canary-0123456789abcdefABCDEF ${'x'.repeat(5000)}` })
  assert.doesNotMatch(f.message, /canary/)
  assert.ok(f.message.length <= 4096)
})

test('parseResetText in a fixed zone', () => {
  assert.equal(parseResetText('try again in 2 hours 5 minutes', BR, now), now + 2 * H + 5 * MIN)
  assert.equal(parseResetText('5-hour limit reached ∙ resets 3pm', BR, now), Date.UTC(2026, 9, 29, 18, 0))
  assert.equal(parseResetText('resets 9am', BR, now), Date.UTC(2026, 9, 30, 12, 0), 'already past today: tomorrow')
  assert.equal(parseResetText('blocked until 15:30', BR, now), Date.UTC(2026, 9, 29, 18, 30))
  assert.equal(parseResetText('reset at 2026-10-29T20:00:00Z', BR, now), Date.UTC(2026, 9, 29, 20, 0))
  assert.equal(parseResetText('try again at Nov 26th 2:25 PM', 0, now), Date.UTC(2026, 10, 26, 14, 25))
  assert.equal(parseResetText('no time here', BR, now), undefined)
})

const fail = (cls: Failure['class'], resetsAt?: number): Failure => ({ class: cls, message: 'm', source: 'text', ...(resetsAt ? { resetsAt } : {}) })

test('restFor follows the rest table', () => {
  const codex = { provider: 'codex' as const, model: 'gpt' }
  const r = (cls: Failure['class'], prev?: Pick<Rest, 'reason' | 'strikes'>, resetsAt?: number) => restFor(fail(cls, resetsAt), codex, now, prev)
  assert.deepEqual([r('limit', undefined, now + 2 * H)?.until, r('limit', undefined, now + 2 * H)?.model], [now + 2 * H + 30_000, ''])
  assert.equal(r('limit')?.until, now + H + 30_000)
  assert.equal(r('limit', undefined, now + 30 * 86_400_000)?.until, now + MS.restMax)
  assert.equal(r('billing')?.until, now + 6 * H)
  assert.equal(r('auth'), null, 'not-signed-in is not a usage limit and never creates a rest')
  assert.equal(r('no_start')?.until, now + 5 * MIN)
  const ladder = [undefined, 1, 2, 3, 4].map((s) => r('rate', s ? { reason: 'rate', strikes: s } : undefined)!)
  assert.deepEqual(ladder.map((x) => (x.until - now) / MIN), [1, 5, 25, 60, 60])
  assert.equal(ladder[0]!.model, 'gpt')
  assert.deepEqual([r('network', { reason: 'rate', strikes: 1 })?.strikes, (r('network')!.until - now) / MIN], [2, 1])
  assert.equal((r('provider')!.until - now) / MIN, 10)
  // Model-specific limit rests only that model; weekly/session limits rest the whole account.
  assert.equal(restFor({ class: 'limit', message: "You've hit your Fable limit", source: 'text' }, { provider: 'claude', model: 'fable' }, now)?.model, 'fable')
  assert.equal(restFor({ class: 'limit', message: "You've hit your weekly limit", source: 'text' }, { provider: 'claude', model: 'fable' }, now)?.model, '')
  for (const c of ['model_missing', 'context_overflow', 'too_many_files', 'session_lost', 'crashed', 'refused', 'protocol', 'other'] as const) assert.equal(r(c), null, c)
})

test('decideAfterEnd: fallback off by default keeps the pick and holds on limit', () => {
  const codex = { provider: 'codex' as const, model: 'gpt' }
  const claude = { provider: 'claude' as const, model: 'sonnet' }
  const held = decideAfterEnd({
    turn: { ...codex, acted: 0 },
    failure: fail('limit', now + H),
    now,
    rests: [],
    deliveries: [{ attempt: 0, tried: '[]' }],
    candidates: [codex, claude],
  })
  assert.deepEqual(
    [held.deliveryState, held.front, held.tried, held.holdReason, held.holdUntil, held.notice?.code],
    ['queued', 1, ['codex/gpt'], 'rest', now + H + 30_000, 'limit'],
  )
  assert.deepEqual([held.rest?.provider, held.rest?.model], ['codex', ''])

  // Without a rest (e.g. model_missing), fallback off fails instead of switching.
  const noRest = decideAfterEnd({
    turn: { ...codex, acted: 0 },
    failure: fail('model_missing'),
    now,
    rests: [],
    deliveries: [{ attempt: 0, tried: '[]' }],
    candidates: [codex, claude],
  })
  assert.deepEqual([noRest.deliveryState, noRest.reason, noRest.notice?.code], ['failed', 'exhausted', 'exhausted'])
})

test('decideAfterEnd: switch, wait, repeat once, never after acting (autoFallback on)', () => {
  const codex = { provider: 'codex' as const, model: 'gpt' }
  const claude = { provider: 'claude' as const, model: 'sonnet' }
  const dec = (cls: Failure['class'], o: { acted?: 0 | 1; attempt?: 0 | 1; cands?: (typeof codex | typeof claude)[]; rests?: Rest[]; autoFallback?: boolean } = {}) =>
    decideAfterEnd({ turn: { ...codex, acted: o.acted ?? 0 }, failure: fail(cls, now + H), now, rests: o.rests ?? [],
      deliveries: [{ attempt: o.attempt ?? 0, tried: '[]' }], candidates: o.cands ?? [codex, claude], autoFallback: o.autoFallback ?? true })

  const sw = dec('limit')
  assert.deepEqual([sw.deliveryState, sw.front, sw.tried, sw.notice?.code, sw.notice?.params?.to], ['queued', 1, ['codex/gpt'], 'fallback', 'claude'])
  assert.deepEqual([sw.rest?.provider, sw.rest?.model, sw.rest?.until], ['codex', '', now + H + 30_000])

  const wait = dec('limit', { cands: [codex] })
  assert.deepEqual([wait.deliveryState, wait.holdReason, wait.holdUntil, wait.notice?.code], ['queued', 'rest', now + H + 30_000, 'limit'])

  const acted = dec('limit', { acted: 1 })
  assert.deepEqual([acted.deliveryState, acted.tried, !!acted.rest], ['failed', undefined, true])

  assert.deepEqual(dec('context_overflow'), { deliveryState: 'queued', front: 1, attempt: 1, retireSession: true })
  assert.equal(dec('session_lost', { attempt: 1 }).reason, 'retry_spent')

  const gone = dec('model_missing', { cands: [codex] })
  assert.deepEqual([gone.deliveryState, gone.reason, gone.notice?.code], ['failed', 'exhausted', 'exhausted'])
  assert.equal(dec('model_missing').notice?.code, 'fallback')
  assert.deepEqual([dec('too_many_files').deliveryState, dec('too_many_files').notice], ['failed', undefined], 'another provider gets the same files: no fallback')
  // The fallback rests too: wait for the earliest rest instead of failing.
  const both = dec('limit', { rests: [{ provider: 'claude', account_id: '', model: '', reason: 'limit', until: now + 2 * H, strikes: 1, detail: '', at: now }] })
  assert.deepEqual([both.holdReason, both.holdUntil], ['rest', now + H + 30_000])
  assert.deepEqual([dec('refused').deliveryState, dec('refused').rest], ['failed', undefined])

  // Auth error on a member account never creates a rest and fails immediately when there is no fallback.
  const authNoFallback = decideAfterEnd({
    turn: { ...codex, acted: 0 },
    accountId: 'acc-empty',
    failure: fail('auth'),
    now,
    rests: [],
    deliveries: [{ attempt: 0, tried: '[]' }],
    candidates: [{ ...codex, accountId: 'acc-empty' }],
  })
  assert.deepEqual([authNoFallback.deliveryState, authNoFallback.holdReason, authNoFallback.rest], ['failed', undefined, undefined])

  // Usage-limit rest is keyed by accountId so one account's rest does not match another.
  const limAcc = decideAfterEnd({
    turn: { ...codex, acted: 0 },
    accountId: 'acc-2',
    failure: fail('limit', now + H),
    now,
    rests: [],
    deliveries: [{ attempt: 0, tried: '[]' }],
    candidates: [{ ...codex, accountId: 'acc-2' }],
  })
  assert.equal(limAcc.rest?.account_id, 'acc-2')
})
