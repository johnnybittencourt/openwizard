// What a routine notification says, when it is sent and where it may go. Pure, no I/O.
import { format, type Lang } from './i18n/index.js'

export type NotifyTarget = 'slack' | 'teams' | 'webhook'
export type NotifyWhen = 'failures' | 'always'
export type RoutineOutcome = 'succeeded' | 'failed' | 'cancelled' | 'needs_approval'

export const NOTIFY_TARGETS: readonly NotifyTarget[] = ['slack', 'teams', 'webhook']
export const NOTIFY_WHEN: readonly NotifyWhen[] = ['failures', 'always']

export const isNotifyTarget = (v: unknown): v is NotifyTarget => v === 'slack' || v === 'teams' || v === 'webhook'
export const isNotifyWhen = (v: unknown): v is NotifyWhen => v === 'failures' || v === 'always'

export interface RoutineNotice {
  readonly routineId: string
  readonly routine: string
  readonly outcome: RoutineOutcome | 'test'
  /** ISO time. */
  readonly finishedAt: string
  /** Null when the routine failed before a conversation was recorded for the run. */
  readonly threadId: string | null
  readonly runId: string | null
  /** The run's final answer; only sent when the user chose "always". */
  readonly text?: string
}

const SLACK_HOSTS: ReadonlySet<string> = new Set(['hooks.slack.com', 'hooks.slack-gov.com'])
/** Chat messages stay readable; chat webhook blocks cut near this length anyway. */
const MAX_CHAT_TEXT = 3_000
const MAX_WEBHOOK_TEXT = 20_000

// --- host classification -------------------------------------------------------------------------

type Ipv4 = readonly [number, number, number, number]

export const normalizeHostname = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/u, '')

const parseIpv4Address = (host: string): Ipv4 | null => {
  const raw = normalizeHostname(host).split('.')
  if (raw.length !== 4 || raw.some((p) => !/^\d{1,3}$/.test(p))) return null
  const [a, b, c, d] = raw.map(Number)
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null
  return a <= 255 && b <= 255 && c <= 255 && d <= 255 ? [a, b, c, d] : null
}

const parseIpv4MappedIpv6Address = (host: string): Ipv4 | null => {
  const normalized = normalizeHostname(host)
  if (!normalized.startsWith('::ffff:')) return null
  const suffix = normalized.slice('::ffff:'.length)
  const dotted = parseIpv4Address(suffix)
  if (dotted) return dotted
  const hextets = suffix.split(':')
  if (hextets.length !== 2 || hextets.some((part) => !/^[\da-f]{1,4}$/u.test(part))) return null
  const high = Number.parseInt(hextets[0]!, 16)
  const low = Number.parseInt(hextets[1]!, 16)
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff]
}

const parseIpv6Address = (host: string): readonly number[] | null => {
  const normalized = normalizeHostname(host)
  if (!normalized.includes(':')) return null
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves[1] ? halves[1].split(':') : []
  if ([...head, ...tail].some((part) => !/^[\da-f]{1,4}$/u.test(part))) return null
  const missing = 8 - head.length - tail.length
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null
  return [...head, ...Array.from({ length: missing }, () => '0'), ...tail].map((part) => Number.parseInt(part, 16))
}

const ipv6PrefixMatches = (address: readonly number[], prefix: readonly number[], prefixLength: number): boolean => {
  const fullHextets = Math.floor(prefixLength / 16)
  if (address.slice(0, fullHextets).some((part, index) => part !== prefix[index])) return false
  const remainingBits = prefixLength % 16
  if (remainingBits === 0) return true
  const mask = (0xffff << (16 - remainingBits)) & 0xffff
  return ((address[fullHextets] ?? 0) & mask) === ((prefix[fullHextets] ?? 0) & mask)
}

const isPrivateIpv4Address = ([a, b]: Ipv4): boolean =>
  a === 0 ||
  a === 10 ||
  a === 127 ||
  (a === 100 && b >= 64 && b <= 127) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  (a === 169 && b === 254) ||
  (a === 198 && b >= 18 && b <= 19)

const isSpecialPurposeIpv4Address = (parts: Ipv4): boolean =>
  isPrivateIpv4Address(parts) ||
  parts[0] >= 224 ||
  (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) ||
  (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) ||
  (parts[0] === 192 && parts[1] === 88 && parts[2] === 99) ||
  (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) ||
  (parts[0] === 203 && parts[1] === 0 && parts[2] === 113)

export const isLocalLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHostname(host)
  if (normalized === 'localhost' || normalized === '::1') return true
  return parseIpv4Address(normalized)?.[0] === 127
}

export const isPrivateNetworkHost = (host: string): boolean => {
  const normalized = normalizeHostname(host)
  if (
    normalized === '::' ||
    isLocalLoopbackHost(normalized) ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized === 'home.arpa' ||
    normalized.endsWith('.home.arpa') ||
    (!normalized.includes('.') && !normalized.includes(':'))
  ) {
    return true
  }
  // Private mesh domain suffix.
  if (normalized.endsWith('.ts.net')) return true
  const parts = parseIpv4Address(normalized) ?? parseIpv4MappedIpv6Address(normalized)
  if (parts) return isPrivateIpv4Address(parts)
  const firstIpv6Token = normalized.split(':', 1)[0] ?? ''
  if (!normalized.includes(':') || !/^[\da-f]{1,4}$/u.test(firstIpv6Token)) return false
  const firstIpv6Hextet = Number.parseInt(firstIpv6Token, 16)
  return (
    Number.isInteger(firstIpv6Hextet) &&
    ((firstIpv6Hextet & 0xfe00) === 0xfc00 || (firstIpv6Hextet & 0xffc0) === 0xfe80)
  )
}

const isPublicNumericHost = (host: string): boolean => {
  if (host.endsWith('..')) return false
  const normalized = normalizeHostname(host)
  if (isPrivateNetworkHost(normalized)) return false
  const ipv4 = parseIpv4Address(normalized) ?? parseIpv4MappedIpv6Address(normalized)
  if (ipv4) return !isSpecialPurposeIpv4Address(ipv4)
  if (!normalized.includes(':')) return false
  const ipv6 = parseIpv6Address(normalized)
  if (!ipv6) return false
  if (ipv6PrefixMatches(ipv6, [0x0064, 0xff9b, 0, 0, 0, 0, 0, 0], 96)) {
    const h6 = ipv6[6] ?? 0
    const h7 = ipv6[7] ?? 0
    return !isSpecialPurposeIpv4Address([h6 >>> 8, h6 & 0xff, h7 >>> 8, h7 & 0xff])
  }
  const first = ipv6[0] ?? 0
  if ((first & 0xe000) !== 0x2000) return false
  if (ipv6PrefixMatches(ipv6, [0x2001, 0, 0, 0, 0, 0, 0, 0], 23)) {
    const publicProtocolAssignment =
      (ipv6[1] === 1 &&
        ipv6.slice(2, 7).every((part) => part === 0) &&
        [1, 2, 3].includes(ipv6[7] ?? -1)) ||
      ipv6PrefixMatches(ipv6, [0x2001, 3, 0, 0, 0, 0, 0, 0], 32) ||
      ipv6PrefixMatches(ipv6, [0x2001, 4, 0x0112, 0, 0, 0, 0, 0], 48) ||
      ipv6PrefixMatches(ipv6, [0x2001, 0x20, 0, 0, 0, 0, 0, 0], 28) ||
      ipv6PrefixMatches(ipv6, [0x2001, 0x30, 0, 0, 0, 0, 0, 0], 28)
    return publicProtocolAssignment
  }
  if (ipv6PrefixMatches(ipv6, [0x2001, 0x0db8, 0, 0, 0, 0, 0, 0], 32)) return false
  if (ipv6PrefixMatches(ipv6, [0x2002, 0, 0, 0, 0, 0, 0, 0], 16)) return false
  if (first === 0x3fff && ((ipv6[1] ?? 0) & 0xf000) === 0) return false
  return true
}

/**
 * Whether a name or address is on the public internet (not this computer, not a private network).
 * A numeric address is judged by its range. A name only by its shape (localhost, .local, one
 * label): what it resolves to is checked on every send, so "hooks.internal.acme.com" may pass.
 */
export const isPublicHost = (host: string): boolean => {
  if (host.endsWith('..')) return false
  return host.includes(':') || /^[\d.]+$/.test(host) ? isPublicNumericHost(host) : !isPrivateNetworkHost(host)
}

/** Hostname of a webhook URL for display; '' when invalid. */
export function notifyHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

// --- destination validation & payloads -----------------------------------------------------------

/** Why `url` cannot be a destination, in the person's language; null when it can. Never echoes the URL. */
export function destinationProblem(target: NotifyTarget, url: string, lang: Lang = 'pt-BR'): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return format(lang, 'say.dest.bad')
  }
  if (parsed.protocol !== 'https:') return format(lang, 'say.dest.https')
  if (parsed.username !== '' || parsed.password !== '') return format(lang, 'say.dest.login')
  if (target === 'slack' && !SLACK_HOSTS.has(parsed.hostname))
    return format(lang, 'say.dest.slack')
  // No host allowlist for Teams: workflow hosts vary by region and tenant.
  if (!isPublicHost(parsed.hostname)) return format(lang, 'say.dest.private')
  return null
}

/** A failure and a first approval wait always go out; a success or a stop only with "always". */
export const shouldNotify = (on: NotifyWhen, outcome: RoutineNotice['outcome']): boolean =>
  on === 'always' || outcome === 'failed' || outcome === 'needs_approval' || outcome === 'test'

export function noticeLine(notice: Pick<RoutineNotice, 'routine' | 'outcome' | 'threadId'>, lang: Lang = 'pt-BR'): string {
  const name = notice.routine
  switch (notice.outcome) {
    case 'succeeded':
      return format(lang, 'say.routine.done', { name })
    case 'failed':
      // No conversation on record: the start failed, though the prompt may already have gone out.
      return format(lang, notice.threadId === null ? 'say.routine.notStarted' : 'say.routine.failed', { name })
    case 'cancelled':
      return format(lang, 'say.routine.stopped', { name })
    case 'needs_approval':
      return format(lang, 'say.routine.approval', { name })
    case 'test':
      return format(lang, 'say.routine.test', { name })
  }
}

const cut = (text: string, max: number): string => {
  const characters = Array.from(text)
  return characters.length > max ? `${characters.slice(0, max).join('')}…` : text
}

// Chat webhooks interpret <...> as links and mentions, so text never carries them raw.
const escapeChatMarkup = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** The JSON body each destination expects. */
export function noticeBody(target: NotifyTarget, notice: RoutineNotice, lang: Lang = 'pt-BR'): unknown {
  const line = noticeLine(notice, lang)
  const text = notice.text === undefined || notice.text.trim() === '' ? undefined : notice.text
  switch (target) {
    case 'slack':
      return {
        text: escapeChatMarkup(text === undefined ? line : `${line}\n\n${cut(text, MAX_CHAT_TEXT)}`),
      }
    case 'teams':
      return {
        type: 'message',
        attachments: [
          {
            contentType: 'application/vnd.microsoft.card.adaptive',
            contentUrl: null,
            content: {
              $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
              type: 'AdaptiveCard',
              version: '1.4',
              body: [
                { type: 'TextBlock', text: line, wrap: true, weight: 'Bolder' },
                ...(text === undefined
                  ? []
                  : [{ type: 'TextBlock', text: cut(text, MAX_CHAT_TEXT), wrap: true }]),
              ],
            },
          },
        ],
      }
    case 'webhook':
      return {
        event: 'routine.run',
        routineId: notice.routineId,
        routine: notice.routine,
        outcome: notice.outcome,
        finishedAt: notice.finishedAt,
        threadId: notice.threadId,
        runId: notice.runId,
        ...(text === undefined ? {} : { text: cut(text, MAX_WEBHOOK_TEXT) }),
      }
  }
}
