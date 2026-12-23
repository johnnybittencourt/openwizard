// The status line of a login in Settings > Providers (production's getProviderSummary, on our login states).
export type ProviderSummaryInput = { enabled: boolean; found: boolean; status: 'ok' | 'missing' | 'needs_login' | 'unverified'
  login: 'ok' | 'no' | 'unknown'; isDefault: boolean; email: string | null; plan: string | null }
export type ProviderSummary = { tone: 'ok' | 'neutral' | 'warning' | 'off'
  key: 'disabled' | 'notFound' | 'unauthenticated' | 'authenticated' | 'authenticatedAs' | 'authenticatedEmail' | 'authenticatedEmailPlan' | 'unchecked' }

export function providerSummary(e: ProviderSummaryInput): ProviderSummary {
  if (!e.enabled) return { tone: 'off', key: 'disabled' }
  if (!e.found) return { tone: 'warning', key: 'notFound' }
  if (e.login === 'no' || (e.isDefault && e.status === 'needs_login')) return { tone: 'warning', key: 'unauthenticated' }
  if (e.login === 'ok') return { tone: 'ok', key: e.email && e.plan ? 'authenticatedEmailPlan' : e.email ? 'authenticatedEmail' : e.plan ? 'authenticatedAs' : 'authenticated' }
  // The CLI has no sign-in check: say so neutrally instead of claiming it is signed in or needs a sign-in.
  return { tone: 'neutral', key: 'unchecked' }
}
