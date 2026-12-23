import { test } from 'node:test'
import assert from 'node:assert/strict'
import { providerSummary, type ProviderSummaryInput } from './providerStatus.js'

const base: ProviderSummaryInput = { enabled: true, found: true, status: 'ok', login: 'ok', isDefault: true, email: null, plan: 'ChatGPT' }

test('unchecked sign-in is neutral, never "needs sign-in" nor "authenticated"', () => {
  for (const status of ['ok', 'unverified'] as const) assert.deepEqual(providerSummary({ ...base, status, login: 'unknown' }), { tone: 'neutral', key: 'unchecked' })
})

test('real warnings, missing CLIs and disabled states are not masked', () => {
  const cases: [string, Partial<ProviderSummaryInput>, string, string][] = [
    ['confirmed sign-out', { login: 'no' }, 'unauthenticated', 'warning'],
    ['engine says needs login, sign-in unchecked', { login: 'unknown', status: 'needs_login' }, 'unauthenticated', 'warning'],
    ['missing CLI', { found: false, status: 'missing' }, 'notFound', 'warning'],
    ['disabled wins over everything', { enabled: false, found: false, login: 'no' }, 'disabled', 'off'],
    ['extra account is not judged by the default login status', { isDefault: false, status: 'needs_login' }, 'authenticatedAs', 'ok'],
  ]
  for (const [name, change, key, tone] of cases) assert.deepEqual(providerSummary({ ...base, ...change }), { key, tone }, name)
})

test('authenticated headline uses email and plan when known', () => {
  assert.equal(providerSummary({ ...base, email: 'a@b.c' }).key, 'authenticatedEmailPlan')
  assert.equal(providerSummary({ ...base, email: 'a@b.c', plan: null }).key, 'authenticatedEmail')
  assert.equal(providerSummary({ ...base, plan: null }).key, 'authenticated')
})
