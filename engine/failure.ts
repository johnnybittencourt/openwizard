// Failure policy, pure: what a provider error means, how long its target rests, and what happens to the turn's deliveries.
// Order of evidence: structured code first, then HTTP status, then text.
import { MAX, MS, type Delivery, type DeliveryReason, type Failure, type FailureClass, type Notice, type Rest, type RestReason,
  type Turn } from './model.js'
import { redact } from './redact.js'
import { pickTarget, targetKey, type Target } from './scheduler.js'

const CLASSES: readonly FailureClass[] = ['limit', 'billing', 'rate', 'auth', 'network', 'no_start', 'model_missing',
  'context_overflow', 'too_many_files', 'session_lost', 'stalled', 'crashed', 'provider', 'refused', 'protocol', 'other', 'empty_answer']
// Structured codes the CLIs and APIs send, lowercased. A FailureClass name is also accepted as a code.
const CODES: Record<string, FailureClass> = {
  usagelimitexceeded: 'limit', free_tier_limit: 'limit', usage_limit_reached: 'limit', rate_limit_rejected: 'limit',
  insufficient_quota: 'billing', billing_error: 'billing', payment_required: 'billing',
  rate_limit_error: 'rate', rate_limit_exceeded: 'rate', overloaded_error: 'rate', too_many_requests: 'rate',
  unauthorized: 'auth', authentication_error: 'auth', permission_error: 'auth', invalid_api_key: 'auth', auth_required: 'auth',
  econnreset: 'network', etimedout: 'network', enotfound: 'network', eai_again: 'network', econnaborted: 'network',
  httpconnectionfailed: 'network', responsestreamconnectionfailed: 'network', responsestreamdisconnected: 'network',
  enoent: 'no_start', eacces: 'no_start', econnrefused: 'no_start',
  model_not_found: 'model_missing', modelnotfound: 'model_missing',
  contextwindowexceeded: 'context_overflow', context_length_exceeded: 'context_overflow',
  session_not_found: 'session_lost', thread_not_found: 'session_lost',
  internalservererror: 'provider', api_error: 'provider', responsetoomanyfailedattempts: 'provider',
  refusal: 'refused', duplicate_send: 'protocol',
  // codex codexErrorInfo
  sessionbudgetexceeded: 'limit', ratelimitexceeded: 'rate', serveroverloaded: 'rate', flexunavailable: 'provider',
  cyberpolicy: 'refused', misalignmentpolicyviolation: 'refused', activeturnnotsteerable: 'protocol',
  // claude terminal_reason
  prompt_too_long: 'context_overflow', blocking_limit: 'context_overflow', max_turns: 'other',
  // opencode error names
  providerautherror: 'auth', contextoverflowerror: 'context_overflow', contentfiltererror: 'refused',
}
const TEXT: [RegExp, FailureClass][] = [
  [/credit balance|insufficient[_ ]quota|payment required|out of credits?\b/i, 'billing'],
  [/usage limit|hit your (?:(?!rate )[\w-]+ ){0,3}limit|(?<!rate )limit reached|free (tier|usage) (limit|exceeded)|quota (exceeded|reached)|exhausted your (quota|capacity)/i, 'limit'],
  [/rate[_ ]limit|too many requests|overloaded|\b(429|529)\b/i, 'rate'],
  [/\/login|not logged in|log ?in (again|required)|unauthori[sz]ed|authentication|invalid (api )?key|token (has )?expired|oauth/i, 'auth'],
  [/prompt is too long|context (length|window)|maximum context|too many tokens/i, 'context_overflow'],
  // ponytail: no count limit of our own (owner 03/11); the provider's refusal is named plainly instead
  [/too many (images|files|attachments|documents)|many-image|maximum of \d+ (images|files|attachments|documents|pdf pages)/i, 'too_many_files'],
  [/no conversation found|(session|thread)\b.{0,40}not found|unknown session/i, 'session_lost'],
  [/model\b.{0,60}(not found|does not exist|not available|not supported|unknown)|(unknown|invalid) model/i, 'model_missing'],
  [/ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|fetch failed/i, 'network'],
  [/ENOENT|command not found|is not recognized as an internal/i, 'no_start'],
  [/safety_violation|content[_ ]filter|blocked the output stream/i, 'refused'],
  [/internal server error|service unavailable|bad gateway|\b50[0234]\b/i, 'provider'],
]
const byText = (s: string): FailureClass | null => TEXT.find(([re]) => re.test(s))?.[1] ?? null

function byStatus(s: number, text: string): FailureClass | null {
  const t = byText(text)
  if (s === 401) return 'auth'
  if (s === 403) return t ?? 'auth'
  if (s === 402) return 'billing'
  if (s === 429) return t === 'limit' || t === 'billing' ? t : 'rate'
  if (s === 529) return 'rate'
  if (s === 404) return t === 'model_missing' || t === 'session_lost' ? t : 'other'
  if (s === 408) return 'network'
  if (s === 413) return t === 'too_many_files' ? t : 'context_overflow'
  return s >= 500 ? 'provider' : null
}

/** A Failure the caller already classified: redacted, capped. */
/** Failure classes that do not prove the provider refused a write (it may have arrived): such a send is never repeated. */
export const MAYBE_WRITTEN: ReadonlySet<string> = new Set(['network', 'crashed', 'other'])
export const failure = (cls: FailureClass, message: string, extra: Partial<Failure> = {}): Failure =>
  ({ class: cls, message: redact(message).slice(0, MAX.failureMessage), source: 'protocol', ...extra })

export type RawFailure = { code?: string | number; status?: number; message?: string; resetsAt?: number }

/** Builds the Failure the engine stores: classified, redacted, capped. A limit without resetsAt reads the reset from the text. */
export function classify(r: RawFailure, now = Date.now(), tzOffsetMin = -new Date(now).getTimezoneOffset()): Failure {
  const message = redact(r.message ?? '').slice(0, MAX.failureMessage)
  const code = r.code === undefined ? undefined : redact(String(r.code)).slice(0, 128)
  const c = typeof r.code === 'number' ? (r.code <= -32600 && r.code >= -32700 ? 'protocol' : null)
    : r.code ? (CODES[r.code.toLowerCase()] ?? (CLASSES.includes(r.code as FailureClass) ? (r.code as FailureClass) : null)) : null
  const s = c ? null : r.status ? byStatus(r.status, message) : null
  const cls = c ?? s ?? byText(message) ?? 'other'
  const resetsAt = r.resetsAt ?? (cls === 'limit' ? parseResetText(message, tzOffsetMin, now) : undefined)
  return { class: cls, message, ...(code ? { code } : {}), ...(resetsAt ? { resetsAt } : {}), source: c ? 'protocol' : s ? 'status' : 'text' }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const UNIT: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }

/** Reset time in a provider's limit text, as epoch ms. Local wall times are read in tzOffsetMin (local = UTC + offset).
 *  Knows: "|<epoch>", ISO stamps, "in 2 hours 5 minutes", "Nov 26th, 2026 2:25 PM", "resets 3pm" / "at 15:00". */
export function parseResetText(text: string, tzOffsetMin: number, now = Date.now()): number | undefined {
  const local = (y: number, mo: number, d: number, h: number, mi: number) => Date.UTC(y, mo, d, h, mi) - tzOffsetMin * 60_000
  const hour = (h: string, ap?: string) => (ap ? (Number(h) % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0) : Number(h))
  let m = /\|\s*(\d{10}|\d{13})\b/.exec(text)
  if (m) return m[1]!.length === 10 ? Number(m[1]) * 1000 : Number(m[1])
  m = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?/.exec(text)
  if (m) return m[2] ? Date.parse(m[1]! + m[2]) : Date.parse(m[1]! + 'Z') - tzOffsetMin * 60_000
  m = /\bin\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i.exec(text)
  if (m) {
    let ms = 0
    for (const [, n, u] of m[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) ms += Number(n) * (UNIT[u!.toLowerCase()[0]!] ?? 0)
    if (ms) return now + ms
  }
  m = /\b([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)?/i.exec(text)
  const mo = m ? MONTHS.indexOf(m[1]!.toLowerCase()) : -1
  if (m && mo >= 0) {
    const y = m[3] ? Number(m[3]) : new Date(now + tzOffsetMin * 60_000).getUTCFullYear()
    const at = local(y, mo, Number(m[2]), hour(m[4]!, m[6]), Number(m[5] ?? 0))
    return m[3] || at > now ? at : local(y + 1, mo, Number(m[2]), hour(m[4]!, m[6]), Number(m[5] ?? 0))
  }
  m = /\b(?:resets?|again at|until|at)\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b/i.exec(text) ?? /\b(?:resets?|again at|until|at)\s+(\d{1,2}):(\d{2})\b/i.exec(text)
  if (m) {
    const d = new Date(now + tzOffsetMin * 60_000)
    const at = local(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour(m[1]!, m[3]), Number(m[2] ?? 0))
    return at > now ? at : at + UNIT.d!
  }
  return undefined
}

const MIN = 60_000
const HOUR = 3_600_000
const RATE_LADDER = [1, 5, 25, 60].map((m) => m * MIN)

/** The rest a failure puts on its target (per provider + account). Account-wide rests use model ''. null = no rest. */
export function restFor(f: Failure, t: Target, now: number, prev?: Pick<Rest, 'reason' | 'strikes'> | null): Rest | null {
  const strikes = prev && (prev.reason === 'rate' || prev.reason === 'network') ? prev.strikes + 1 : 1
  const plan: Partial<Record<FailureClass, [boolean, number]>> = { // [whole account, until]
    limit: [!/hit your (?:[\w-]+ )*(?:opus|sonnet|haiku|fable)\b/i.test(f.message), (f.resetsAt ?? now + HOUR) + 30_000],
    billing: [true, now + 6 * HOUR],
    no_start: [true, now + 5 * MIN],
    rate: [false, now + RATE_LADDER[Math.min(strikes, RATE_LADDER.length) - 1]!],
    network: [false, now + MIN],
    stalled: [false, now + 10 * MIN],
    provider: [false, now + 10 * MIN],
  }
  const p = plan[f.class]
  if (!p) return null
  return { provider: t.provider, account_id: t.accountId ?? '', model: p[0] ? '' : (t.model ?? ''), reason: f.class as RestReason,
    until: Math.min(Math.max(p[1], now + 30_000), now + MS.restMax), strikes: f.class === 'rate' || f.class === 'network' ? strikes : 1,
    detail: f.message.slice(0, 300), at: now }
}

const SWITCH = new Set<FailureClass>(['limit', 'billing', 'rate', 'auth', 'network', 'no_start', 'model_missing', 'stalled', 'provider'])

export type AfterEnd = { deliveryState: 'queued' | 'failed'; reason?: DeliveryReason; front?: 1; attempt?: 1; tried?: string[]
  holdReason?: 'rest'; holdUntil?: number; retireSession?: boolean; rest?: Rest; notice?: Notice }

/** What a failed turn's deliveries do next. A turn that acted never moves to another target or repeats. */
export function decideAfterEnd(a: { turn: Pick<Turn, 'provider' | 'model' | 'acted'>; accountId?: string | null; failure: Failure
  deliveries: Pick<Delivery, 'attempt' | 'tried'>[]; candidates: Target[]; rests: Rest[]; now: number; autoFallback?: boolean }): AfterEnd {
  const f = a.failure
  const me: Target = { provider: a.turn.provider, model: a.turn.model, accountId: a.accountId ?? null }
  const acc = me.accountId ?? ''
  const prev = a.rests.find((r) => r.provider === me.provider && (r.account_id ?? '') === acc && r.model === (me.model ?? ''))
  const rest = restFor(f, me, a.now, prev) ?? undefined
  const until = (r?: Rest) => (r ? r.until : 0)
  const restNotice = (n: number): Notice => f.class === 'limit'
    ? { code: 'limit', params: { provider: me.provider, until: n } }
    : { code: 'rest', params: { provider: me.provider, model: me.model ?? '', reason: f.class, until: n } }
  const base = rest ? { rest } : {}

  if (a.turn.acted) return { deliveryState: 'failed', ...base } // the turn's failure is what the person sees
  // A bot that answered nothing gets one more try (the attempt cap is shared with any earlier retry).
  if (f.class === 'empty_answer')
    return a.deliveries.some((d) => d.attempt) ? { deliveryState: 'failed', reason: 'empty_answer' } : { deliveryState: 'queued', front: 1, attempt: 1 }
  if (f.class === 'context_overflow' || f.class === 'session_lost')
    return a.deliveries.some((d) => d.attempt)
      ? { deliveryState: 'failed', reason: 'retry_spent', notice: { code: 'retry_spent' } }
      : { deliveryState: 'queued', front: 1, attempt: 1, retireSession: true }
  if (!SWITCH.has(f.class)) return { deliveryState: 'failed', ...base }

  const tried = [...new Set([...a.deliveries.flatMap((d) => JSON.parse(d.tried) as string[]), targetKey(me)])].slice(-4)

  // By default (autoFallback off, like production), keep the current pick: on a rest/limit hold the message so the person can switch.
  if (!a.autoFallback) {
    if (rest) return { deliveryState: 'queued', front: 1, tried, holdReason: 'rest', holdUntil: rest.until, ...base, notice: restNotice(rest.until) }
    return { deliveryState: 'failed', reason: 'exhausted', ...base, notice: { code: 'exhausted', params: { reason: f.class } } }
  }

  const rests = rest ? [...a.rests.filter((r) => !(r.provider === rest.provider && (r.account_id ?? '') === (rest.account_id ?? '') && r.model === rest.model)), rest] : a.rests
  const pick = pickTarget(a.candidates, tried, rests, a.now)
  if (pick && 'target' in pick && !tried.includes(targetKey(pick.target))) {
    const to = pick.target
    return { deliveryState: 'queued', front: 1, tried, ...base, notice: { code: 'fallback', params: { from: me.provider,
      fromModel: me.model ?? '', to: to.provider, toModel: to.model ?? '', reason: f.class, until: until(rest) } } }
  }
  if (pick && 'wait' in pick) return { deliveryState: 'queued', front: 1, tried, holdReason: 'rest', holdUntil: pick.wait, ...base,
    notice: restNotice(pick.wait) }
  return { deliveryState: 'failed', reason: 'exhausted', ...base, notice: { code: 'exhausted', params: { reason: f.class } } }
}
