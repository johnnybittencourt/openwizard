// Shared types and pure helpers for agent browser control (reading and driving the user's open panel browser tab).
// Pure: no DOM, no Node APIs, safe to import from engine/, ui/, and desktop/ (via dist/shared/browserControl.js).
import type { Level } from './views.js'

/** Hard UTF-8 byte cap for visible text returned by browser_read (~8 KB). */
export const BROWSER_TEXT_MAX_BYTES = 8 * 1024
/** Max interactive elements returned by browser_read. */
export const BROWSER_ELEMENTS_MAX = 120
/** Max console error lines returned by browser_read. */
export const BROWSER_ERRORS_MAX = 30
/** Max wait timeout for browser_wait (15 s). */
export const BROWSER_WAIT_MAX_MS = 15_000
/** Default wait timeout for browser_wait (5 s). */
export const BROWSER_WAIT_DEFAULT_MS = 5_000
/** Default scroll step in pixels. */
export const BROWSER_SCROLL_DEFAULT_PX = 500
/** Max scroll step in pixels. */
export const BROWSER_SCROLL_MAX_PX = 5_000
/** Default timeout waiting for the UI + desktop CDP bridge to answer. */
export const BROWSER_ACTION_TIMEOUT_MS = 25_000

export type BrowserOp =
  | 'read'
  | 'navigate'
  | 'click'
  | 'type'
  | 'fill'
  | 'select'
  | 'key'
  | 'screenshot'
  | 'upload'
  | 'back'
  | 'forward'
  | 'reload'
  | 'new_tab'
  | 'close_tab'
  | 'scroll'
  | 'wait'
  | 'tabs'
export type BrowserScrollDirection = 'up' | 'down' | 'left' | 'right'
export const BROWSER_SCROLL_DIRECTIONS: readonly BrowserScrollDirection[] = ['up', 'down', 'left', 'right']

export type BrowserAgentMeta = {
  id?: string
  name?: string
  color?: number
}

export type BrowserSensitiveReason = 'payment' | 'password' | 'delete' | 'send'

export type BrowserElement = {
  ref: string
  tag: string
  role?: string
  type?: string
  label?: string
  text?: string
  value?: string
  placeholder?: string
  href?: string
  disabled?: boolean
  checked?: boolean
  expanded?: boolean
  selected?: boolean
  editable?: boolean
  focused?: boolean
  /** Of a field, what the page calls it: autocomplete, name and id. */
  hint?: string
}

export type RawInteractiveElement = {
  ref?: string
  tag?: string
  role?: string
  type?: string
  label?: string
  text?: string
  value?: string
  placeholder?: string
  href?: string
  disabled?: boolean
  checked?: boolean
  expanded?: boolean
  selected?: boolean
  editable?: boolean
  focused?: boolean
}

/** What the approval of an action was about; the desktop does nothing when the page really open no longer matches it. */
export type BrowserPageCheck = {
  /** The site (origin) approved. */
  expectSite?: string
  /** The person was asked for this very action; typing in a password or payment field needs it. */
  sensitive?: BrowserSensitiveReason
  /** Other reasons the person said yes to for the same action. */
  approved?: BrowserSensitiveReason[]
}

export type BrowserActionRequest = BrowserPageCheck & (
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'read'; screenshot?: boolean }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'navigate'; url: string; mounted?: boolean /* the app just opened the tab at this address */ }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'click'; ref?: string; target?: string }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'type'; ref?: string; target?: string; text: string; submit?: boolean }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'fill'; fields: { ref?: string; target?: string; value: string }[]; submit?: boolean }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'select'; ref?: string; target?: string; value?: string; label?: string }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'key'; key: string }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'screenshot' }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'upload'; ref: string; path: string }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'back' }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'forward' }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'reload' }
  | { id: string; conversationId: string; tabId?: undefined; agent?: BrowserAgentMeta; op: 'new_tab'; url?: string }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'close_tab' }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'scroll'; direction: BrowserScrollDirection; amount: number }
  | { id: string; conversationId: string; tabId?: string; agent?: BrowserAgentMeta; op: 'wait'; text?: string; selector?: string; timeout: number }
  | { id: string; conversationId: string; tabId?: undefined; agent?: BrowserAgentMeta; op: 'tabs' }
)

/** One open browser tab of the panel, as browser_tabs lists it. */
export type BrowserTabInfo = { id: string; url: string; title: string; active: boolean }

/** The browser tabs of a panel, the active one marked (the one every browser_* tool uses when no tabId is given). */
export function listBrowserTabs(tabs: readonly { id: string; kind: string; url?: string; title?: string; page?: string }[], active: string | null): BrowserTabInfo[] {
  const browsers = tabs.filter((x) => x.kind === 'browser')
  const current = browsers.find((x) => x.id === active) ?? browsers.at(-1)
  return browsers.map((x) => ({ id: x.id, url: x.url ?? '', title: x.page || x.title || '', active: x === current }))
}

export function formatBrowserTabs(tabs: readonly BrowserTabInfo[]): string {
  if (!tabs.length) return 'No browser tabs open.'
  return tabs.map((x) => `- ${x.id}${x.active ? ' (active)' : ''}: ${x.title || '(no title)'} — ${x.url || 'empty tab'}`).join('\n')
}

export type BrowserReadData = {
  tabId?: string
  url: string
  title: string
  loading?: boolean
  text: string
  textTruncated?: boolean
  elements: BrowserElement[]
  errors: string[]
  screenshot?: string
}

export type BrowserActionResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string }

const encoder = new TextEncoder()
export const browserUtf8Bytes = (s: string): number => encoder.encode(s).length

/** Only http(s) URLs may be opened or navigated to by an agent (never file:, chrome:, javascript:, data:). */
export function isAllowedBrowserUrl(raw: string): boolean {
  const s = raw.trim()
  if (!/^https?:\/\//i.test(s)) return false
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

/** Normalizes a URL or host to an http(s) origin (e.g. "https://example.com" or "http://localhost:5173"). */
export function normalizeBrowserSite(raw: string): string | null {
  const s = raw.trim()
  // Any other scheme (file:, chrome:) is not a site.
  if (!s || (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s))) return null
  const candidate = /^https?:\/\//i.test(s) ? s : `https://${s}`
  try {
    const u = new URL(candidate)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (!u.hostname) return null
    return u.origin.toLowerCase()
  } catch {
    return null
  }
}

export const BROWSER_ALLOWED_SITES_MAX = 200

/** Parses stored allowed sites (JSON array or comma/newline-separated string) into unique normalized origins. */
export function parseAllowedBrowserSites(raw: unknown): string[] {
  let items: string[] = []
  if (Array.isArray(raw)) {
    items = raw.filter((x): x is string => typeof x === 'string')
  } else if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed)) items = parsed.filter((x): x is string => typeof x === 'string')
      } catch {
        items = trimmed.split(/[\n,]+/)
      }
    } else {
      items = trimmed.split(/[\n,]+/)
    }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const norm = normalizeBrowserSite(item)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
    if (out.length >= BROWSER_ALLOWED_SITES_MAX) break
  }
  return out
}

export function serializeAllowedBrowserSites(sites: readonly string[]): string {
  return JSON.stringify(parseAllowedBrowserSites(sites))
}

export function isBrowserSiteAllowed(urlOrOrigin: string | undefined, allowedSites: readonly string[]): boolean {
  if (!urlOrOrigin || !allowedSites.length) return false
  const norm = normalizeBrowserSite(urlOrOrigin)
  if (!norm) return false
  return allowedSites.some((s) => normalizeBrowserSite(s) === norm)
}

export function addAllowedBrowserSite(allowedSites: readonly string[], urlOrOrigin: string): string[] {
  const norm = normalizeBrowserSite(urlOrOrigin)
  if (!norm) return parseAllowedBrowserSites(allowedSites)
  return parseAllowedBrowserSites([...allowedSites, norm])
}

export function removeAllowedBrowserSite(allowedSites: readonly string[], urlOrOrigin: string): string[] {
  const norm = normalizeBrowserSite(urlOrOrigin)
  if (!norm) return parseAllowedBrowserSites(allowedSites)
  return parseAllowedBrowserSites(allowedSites).filter((s) => s !== norm)
}

const PASSWORD_RE = /\b(password|passwd|senha|passcode|secret|pin)\b/i
const PAYMENT_RE = /\b(pay|pagar|payment|pagamento|checkout|buy\s+now|comprar|finalizar\s+compra|place\s+order|confirm\s+order|credit\s+card|cart[aã]o|cvv|cvc|pix|boleto|billing|subscribe|assinar)\b/i
const DELETE_RE = /\b(delete\s+account|excluir\s+conta|apagar\s+conta|remover\s+conta|encerrar\s+conta|cancelar\s+conta|permanently\s+delete|permanently\s+remove|delete|excluir|apagar|destroy)\b/i
const SEND_RE = /\b(send\s+email|enviar\s+e-?mail|send\s+message|enviar\s+mensagem|send|enviar|publish|publicar|post|postar|tweet)\b/i
// Card fields by how pages name them (autocomplete cc-*, cardNumber, numero_cartao), read as words. "ID card" is no payment.
const CARD_FIELD_RE = /\bcc ?(?:name|given|additional|family|number|num|exp\w*|month|year|csc|cvv|cvc|type)\d*\b|\b(?:cvv2?|cvc2?|csc)\b|(?<!\bid )\bcard ?(?:number|num|no|holder|cvv|cvc|csc|code|exp\w*)\d*\b|\b(?:credit|debit) ?card|\b(?:numero|num|validade|codigo) ?(?:do )?cartao\d*\b|\bcartao ?(?:numero|num|validade|codigo)\d*\b/
const namesCard = (el: Partial<BrowserElement>) => CARD_FIELD_RE.test([el.label, el.text, el.placeholder, el.hint].join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^a-z0-9]+/gi, ' ').toLowerCase())

function elementTextOf(el?: Partial<BrowserElement> | null): string {
  if (!el) return ''
  return [el.label, el.text, el.placeholder, el.href].filter(Boolean).join(' ')
}

/**
 * Detects sensitive browser actions that must ALWAYS ask the person for approval, even on allowed sites or in full access mode:
 * - Passwords (typing/filling password fields)
 * - Payments (checkout, pay, credit card, pix, boleto, subscribe)
 * - Deleting accounts/data
 * - Sending messages/emails/posts
 */
export function detectSensitiveBrowserAction(ctx: {
  op: BrowserOp
  url?: string
  element?: Partial<BrowserElement> | null
  text?: string
  fields?: readonly { ref?: string; target?: string; value: string; element?: Partial<BrowserElement> | null }[]
}): BrowserSensitiveReason | null {
  const { op, url, element, fields } = ctx
  if (op === 'read' || op === 'scroll' || op === 'wait' || op === 'tabs' || op === 'screenshot' || op === 'back' || op === 'forward' || op === 'reload' || op === 'new_tab' || op === 'close_tab') {
    return null
  }
  if (op === 'type' || op === 'fill') {
    const els: (Partial<BrowserElement> | null | undefined)[] = op === 'fill'
      ? (fields ?? []).map((f) => f.element)
      : [element]
    for (const el of els) {
      if (!el) continue
      if ((el.type ?? '').toLowerCase() === 'password' || PASSWORD_RE.test(elementTextOf(el))) return 'password'
      if (PAYMENT_RE.test(elementTextOf(el)) || namesCard(el)) return 'payment'
    }
    return null
  }
  if (op === 'click') {
    const hay = elementTextOf(element)
    if (PAYMENT_RE.test(hay) || (url && /\/(checkout|payment|billing|pay)\b/i.test(url) && /\b(submit|confirm|confirmar|continue|continuar|finish|finalizar)\b/i.test(hay))) {
      return 'payment'
    }
    if (DELETE_RE.test(hay)) return 'delete'
    if (SEND_RE.test(hay)) return 'send'
    return null
  }
  return null
}

/** What a press on the page would really set off, as the desktop reads it there (desktop/browserCdp.cjs). */
export type PressTarget = {
  /** What is pressed; for Enter in a field, the field. */
  element?: Partial<BrowserElement> | null
  /** The focus is in a frame of another site: nothing can be read. */
  unseen?: boolean
  /** Text would go into the element. */
  write?: boolean
  /** Enter in a field: `submit` is the button it presses, `others` the other ones of the form, or of the box around a field without one, for a page that sends by script. */
  enter?: { submit?: Partial<BrowserElement> | null; others?: Partial<BrowserElement>[]; multiline?: boolean; search?: boolean }
}

/** Why pressing this must always ask, and the name to show the person; null for a harmless one. */
export function sensitivePress(p: PressTarget | null | undefined, url?: string): { reason: BrowserSensitiveReason; label: string } | null {
  if (!p) return null
  if (p.unseen) return { reason: 'send', label: '' }
  const labelOf = (el?: Partial<BrowserElement> | null) => (el?.label || el?.text || el?.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  const read = (element?: Partial<BrowserElement> | null) => {
    const reason = detectSensitiveBrowserAction({ op: p.write ? 'type' : 'click', url, element })
    return reason && { reason, label: labelOf(element) }
  }
  if (!p.enter) return read(p.element)
  const { submit, others = [], multiline, search } = p.enter
  // Beside a button Enter surely presses, or in a search, one that pays or deletes is not what Enter does.
  const hit = read(submit) ?? others.map(read).find((x) => x && (x.reason === 'send' || (!submit && !multiline && !search)))
  if (hit) return hit
  if (search || labelOf(submit)) return null
  // A chat box has no button to read: Enter there sends.
  return multiline ? { reason: 'send', label: labelOf(p.element) } : read(p.element)
}

/** True when a shell command tries to launch an external/system browser instead of using OpenWizard's in-app browser_* tools. */
export function isSystemBrowserCommand(cmd: string): boolean {
  const s = cmd.trim()
  if (!s) return false
  if (/(^|[;&|]\s*)(start|open|xdg-open|cmd\s+\/c\s+start|explorer(\.exe)?)\s+(['"]?)(https?:\/\/)/i.test(s)) return true
  if (/(^|[;&|]\s*)(google-chrome|chromium|chrome(\.exe)?|msedge(\.exe)?|firefox(\.exe)?|safari)\b/i.test(s)) return true
  return false
}

const PASSIVE_BROWSER_OPS: ReadonlySet<BrowserOp> = new Set([
  'read', 'scroll', 'wait', 'tabs', 'screenshot', 'back', 'forward', 'reload', 'new_tab', 'close_tab',
])

/** An action done to the page that is open: it needs that page to still be the approved one. */
export const actsOnOpenPage = (op: BrowserOp): boolean => op !== 'navigate' && !PASSIVE_BROWSER_OPS.has(op)

/** What an agent is told when the tab is not on the page its action was approved for. */
export const PAGE_CHANGED = 'page_changed: stopped before acting, this tab is not on the page you last read. Call browser_read, then act on what it shows'

/** Why an action must not touch the page at `url`, or null. */
export function pageCheckError(req: BrowserPageCheck, url: string): string | null {
  return req.expectSite && normalizeBrowserSite(url) !== req.expectSite ? PAGE_CHANGED : null
}

/**
 * Approval policy for browser tools:
 * - Reading/inspecting and tab chrome (`read`, `scroll`, `wait`, `tabs`, `screenshot`, `back`, `forward`, `reload`, `new_tab`, `close_tab`) are always allowed.
 *   An address to open is not: a new tab, panel or look with one asks as `navigate`. In the visible browser the approval is for the address
 *   asked: the person sees where a redirect leads, and acting there asks for that site. A hidden look never leaves the approved site.
 * - Sensitive actions (payments, passwords, deleting accounts/data, sending messages/emails/posts) ALWAYS ask every time.
 * - Full access mode skips non-sensitive approval.
 * - Allowed sites skip non-sensitive approval.
 * - Otherwise asks once per site (with "Permitir neste site" / "Permitir só desta vez" / "Recusar").
 */
export function requiresBrowserApproval(
  op: BrowserOp,
  level: Level,
  opts?: { site?: string; allowedSites?: readonly string[]; sensitive?: BrowserSensitiveReason | null },
): boolean {
  if (PASSIVE_BROWSER_OPS.has(op)) return false
  if (opts?.sensitive) return true
  if (level === 'full') return false
  if (opts?.site && opts?.allowedSites && isBrowserSiteAllowed(opts.site, opts.allowedSites)) return false
  return true
}

/** Clamps a browser_wait timeout to [100 ms, 15 s]. */
export function clampWaitTimeout(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : BROWSER_WAIT_DEFAULT_MS
  return Math.max(100, Math.min(BROWSER_WAIT_MAX_MS, n))
}

/** Clamps a browser_scroll pixel amount to [50, 5000]. */
export function clampScrollAmount(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : BROWSER_SCROLL_DEFAULT_PX
  return Math.max(50, Math.min(BROWSER_SCROLL_MAX_PX, n))
}

export function normalizeScrollDirection(raw: unknown): BrowserScrollDirection {
  if (raw === 'up' || raw === 'down' || raw === 'left' || raw === 'right') return raw
  return 'down'
}

/**
 * Normalizes whitespace and trims visible page text to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs.
 */
export function trimVisibleText(raw: string, maxBytes = BROWSER_TEXT_MAX_BYTES): { text: string; truncated: boolean } {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (maxBytes <= 0) return { text: '', truncated: normalized.length > 0 }
  if (browserUtf8Bytes(normalized) <= maxBytes) return { text: normalized, truncated: false }

  let lo = 0
  let hi = normalized.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (browserUtf8Bytes(normalized.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  // Avoid leaving an unpaired high surrogate at the end.
  let end = lo
  if (end > 0) {
    const code = normalized.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return { text: normalized.slice(0, end).trimEnd(), truncated: true }
}

const cleanInline = (s: string | undefined, max: number): string | undefined => {
  if (typeof s !== 'string') return undefined
  const v = s.replace(/\s+/g, ' ').trim()
  return v ? v.slice(0, max) : undefined
}

/** Never exposes password input values; masks non-empty password fields. */
export function maskPasswordValue(type: string | undefined, value: string | undefined): string | undefined {
  if ((type ?? '').trim().toLowerCase() === 'password') {
    return value ? '••••' : undefined
  }
  return cleanInline(value, 160)
}

/** Normalizes, masks password values, strips unsafe hrefs, and caps interactive elements with short refs (e1, e2, ...). */
export function formatInteractiveElements(
  raw: readonly RawInteractiveElement[],
  max = BROWSER_ELEMENTS_MAX,
): BrowserElement[] {
  const out: BrowserElement[] = []
  const limit = Math.max(0, max)
  for (let i = 0; i < raw.length && out.length < limit; i++) {
    const item = raw[i]
    if (!item || typeof item !== 'object') continue
    const tag = cleanInline(item.tag, 32)?.toLowerCase() || 'el'
    const type = cleanInline(item.type, 32)?.toLowerCase()
    const role = cleanInline(item.role, 32)?.toLowerCase()
    const ref = cleanInline(item.ref, 16) || `e${out.length + 1}`
    const label = cleanInline(item.label, 120)
    const text = cleanInline(item.text, 120)
    const placeholder = cleanInline(item.placeholder, 100)
    const value = maskPasswordValue(type, item.value)
    const rawHref = cleanInline(item.href, 240)
    const href = rawHref && /^https?:\/\//i.test(rawHref) ? rawHref : undefined
    const el: BrowserElement = {
      ref,
      tag,
      ...(role && role !== tag ? { role } : {}),
      ...(type ? { type } : {}),
      ...(label ? { label } : {}),
      ...(text && text !== label ? { text } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(href ? { href } : {}),
      ...(item.disabled === true ? { disabled: true } : {}),
      ...(typeof item.checked === 'boolean' ? { checked: item.checked } : {}),
      ...(typeof item.expanded === 'boolean' ? { expanded: item.expanded } : {}),
      ...(typeof item.selected === 'boolean' ? { selected: item.selected } : {}),
      ...(item.editable === true ? { editable: true } : {}),
      ...(item.focused === true ? { focused: true } : {}),
    }
    out.push(el)
  }
  return out
}

const normMatchText = (s: string | undefined): string =>
  (s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()

/** Finds the best matching interactive element by visible text/label/placeholder/value (accent- and case-insensitive). */
export function findElementByText(
  elements: readonly BrowserElement[],
  text: string,
  opts?: { roles?: readonly string[] },
): BrowserElement | null {
  const q = normMatchText(text)
  if (!q) return null
  const roles = opts?.roles ? new Set(opts.roles) : null
  let best: BrowserElement | null = null
  let bestScore = 0
  for (const el of elements) {
    if (roles && !roles.has(el.role || el.tag)) continue
    let score = 0
    for (const raw of [el.label, el.text, el.placeholder, el.value]) {
      const name = normMatchText(raw)
      if (!name) continue
      const s = name === q ? 3 : name.startsWith(q) ? 2 : name.includes(q) ? 1 : 0
      if (s > score) score = s
    }
    if (score === 0) continue
    if (el.disabled) score -= 0.5
    if (score > bestScore) {
      bestScore = score
      best = el
    }
  }
  return best
}

/** Formats a browser_read result into a compact, readable text block for the agent. */
export function formatBrowserReadOutput(data: BrowserReadData): string {
  const lines: string[] = [
    `Page: ${data.title || '(no title)'} — ${data.url || 'about:blank'}`,
  ]
  if (data.loading) lines.push('Status: still loading. Call browser_wait with the text you expect instead of reading again.')
  if (data.tabId) lines.push(`Tab: ${data.tabId}`)
  if (data.screenshot) lines.push(`Screenshot: ${data.screenshot}`)
  lines.push(`Console errors: ${data.errors.length ? `\n- ${data.errors.join('\n- ')}` : 'none'}`)
  if (data.elements.length) {
    lines.push('Interactive elements:')
    for (const el of data.elements) {
      const kind = el.role ? `${el.tag}[role=${el.role}]` : el.type ? `${el.tag}[type=${el.type}]` : el.tag
      const name = el.label || el.text || el.placeholder || ''
      const extras: string[] = []
      if (el.value !== undefined) extras.push(`value=${JSON.stringify(el.value)}`)
      if (el.checked !== undefined) extras.push(el.checked ? 'checked' : 'unchecked')
      if (el.disabled) extras.push('disabled')
      if (el.expanded !== undefined) extras.push(el.expanded ? 'expanded' : 'collapsed')
      if (el.selected) extras.push('selected')
      if (el.editable) extras.push('editable')
      if (el.focused) extras.push('focused')
      if (el.href) extras.push(`href=${el.href}`)
      lines.push(`- [${el.ref}] ${kind}${name ? ` "${name}"` : ''}${extras.length ? ` (${extras.join(', ')})` : ''}`)
    }
  } else {
    lines.push('Interactive elements: none')
  }
  lines.push(`Visible text${data.textTruncated ? ' (truncated)' : ''}:\n${data.text}`)
  return lines.join('\n')
}
