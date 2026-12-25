// Engine <-> UI <-> desktop main CDP bridge for agent browser tools,
// plus site-level approval gating and sensitive-action detection.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  actsOnOpenPage,
  addAllowedBrowserSite,
  BROWSER_ACTION_TIMEOUT_MS,
  clampScrollAmount,
  clampWaitTimeout,
  detectSensitiveBrowserAction,
  isAllowedBrowserUrl,
  normalizeBrowserSite,
  normalizeScrollDirection,
  PAGE_CHANGED,
  parseAllowedBrowserSites,
  requiresBrowserApproval,
  serializeAllowedBrowserSites,
  type BrowserActionRequest,
  type BrowserActionResult,
  type BrowserAgentMeta,
  type BrowserElement,
  type BrowserOp,
  type BrowserSensitiveReason,
} from '../shared/browserControl.js'
import type { Route, RouteCtx } from './api.js'
import { relTo } from './checkpoint.js'
import { systemClock } from './clock.js'
import { onCommit, tx } from './db.js'
import { DEFAULT_SETTINGS, MS, KV, type Attention, type Level, type Settings } from './model.js'
import { redact } from './redact.js'
import { attentionView, callerTurn, conv, emit, getAgent, getConv, insert, isObj, kvGet, one, settingsView, within } from './rows.js'

export type BrowserBridge = {
  invoke(req: BrowserActionRequest, timeoutMs?: number): Promise<BrowserActionResult>
  resolve(id: string, result: BrowserActionResult): boolean
  onAction(fn: (req: BrowserActionRequest) => number): () => void
  close(): void
}

type PendingCall = {
  resolve: (result: BrowserActionResult) => void
  timer: ReturnType<typeof setTimeout>
  waiting: number
}

export function createBrowserBridge(): BrowserBridge {
  const listeners = new Set<(req: BrowserActionRequest) => number>()
  const pending = new Map<string, PendingCall>()
  let closed = false

  return {
    invoke(req, timeoutMs = BROWSER_ACTION_TIMEOUT_MS) {
      if (closed) return Promise.resolve({ ok: false, error: 'closing' })
      let waiting = 0
      for (const fn of listeners) {
        waiting += fn(req)
      }
      if (waiting <= 0) return Promise.resolve({ ok: false, error: 'unsupported' })
      return new Promise<BrowserActionResult>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(req.id)
          resolve({ ok: false, error: 'timeout' })
        }, timeoutMs)
        timer.unref?.()
        pending.set(req.id, { resolve, timer, waiting })
      })
    },
    resolve(id, result) {
      const item = pending.get(id)
      if (!item) return false
      if (!result.ok && result.error === 'unsupported' && item.waiting > 1) {
        item.waiting--
        return true
      }
      clearTimeout(item.timer)
      pending.delete(id)
      item.resolve(result)
      return true
    },
    onAction(fn) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    close() {
      closed = true
      for (const [id, item] of pending) {
        clearTimeout(item.timer)
        item.resolve({ ok: false, error: 'closing' })
        pending.delete(id)
      }
    },
  }
}

type CachedTabState = {
  url: string
  elements: Map<string, BrowserElement>
}

// Per-conversation (and per-tab) last known URL and element metadata from browser_read / browser_navigate.
const tabCache = new Map<string, CachedTabState>()
const tabCacheKey = (conversationId: string, tabId?: string) => `${conversationId}\0${tabId ?? ''}`

function rememberTabUrl(conversationId: string, tabId: string | undefined, url: string) {
  if (!url) return
  for (const k of [tabCacheKey(conversationId, tabId), tabCacheKey(conversationId)]) {
    const prev = tabCache.get(k)
    tabCache.set(k, { url, elements: prev?.url === url ? prev.elements : new Map() })
  }
}

function rememberTabRead(conversationId: string, tabId: string | undefined, url: string, elements: readonly BrowserElement[]) {
  const map = new Map<string, BrowserElement>()
  for (const el of elements) {
    if (el && typeof el.ref === 'string') map.set(el.ref, el)
  }
  const entry: CachedTabState = { url, elements: map }
  tabCache.set(tabCacheKey(conversationId, tabId), entry)
  tabCache.set(tabCacheKey(conversationId), entry)
}

function getCachedTab(conversationId: string, tabId?: string): CachedTabState | undefined {
  return tabCache.get(tabCacheKey(conversationId, tabId))
}

function summarizeAction(op: BrowserOp, input: Record<string, unknown>): string {
  if (op === 'navigate') return `browser_navigate ${String(input.url ?? '').slice(0, 200)}`
  if (op === 'click') return `browser_click ${String(input.ref ?? input.target ?? '')}`
  if (op === 'type') return `browser_type ${String(input.ref ?? input.target ?? '')}`
  if (op === 'fill') return `browser_fill (${Array.isArray(input.fields) ? input.fields.length : 0} fields)`
  if (op === 'select') return `browser_select ${String(input.ref ?? input.target ?? '')}`
  if (op === 'key') return `browser_key ${String(input.key ?? '')}`
  if (op === 'upload') return `browser_upload ${String(input.ref ?? '')}`
  return `browser_${op}`
}

function persistAllowedSite(c: RouteCtx, site: string): void {
  const norm = normalizeBrowserSite(site)
  if (!norm) return
  const now = c.now()
  tx(c.db, () => {
    const saved = kvGet<Partial<Settings>>(c.db, KV.settings) ?? {}
    const prefs = isObj(saved.prefs) ? { ...saved.prefs } : {}
    const current = parseAllowedBrowserSites(prefs.browserAllowedSites)
    const next = addAllowedBrowserSite(current, norm)
    prefs.browserAllowedSites = serializeAllowedBrowserSites(next)
    const merged: Settings = { ...DEFAULT_SETTINGS, ...saved, prefs }
    c.db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(KV.settings, JSON.stringify(merged))
    emit({ db: c.db, clock: c.engine.clock ?? systemClock, now }, 'engine', 'settings.changed', {
      settings: settingsView(merged, c.dirs.worktrees),
    })
  })
}

/** Asks the person when the level and the allowed sites say so. Opening an address asks as `navigate`, whichever tool opens it. */
export async function requestBrowserApproval(
  c: RouteCtx,
  conversationId: string,
  op: BrowserOp,
  input: Record<string, unknown>,
  meta: { site?: string; sensitive?: BrowserSensitiveReason | null },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const conversation = getConv(c.db, conversationId)
  if (!conversation) return { ok: false, error: 'not_found' }
  const active = callerTurn(c.db, c.caller, conversationId)
  const level: Level = active?.level ?? getAgent(c.db, conversation.agent_id)?.level ?? 'ask'
  const savedSettings = kvGet<Partial<Settings>>(c.db, KV.settings)
  const allowedSites = parseAllowedBrowserSites(savedSettings?.prefs?.browserAllowedSites)
  if (!requiresBrowserApproval(op, level, { site: meta.site, allowedSites, sensitive: meta.sensitive })) {
    return { ok: true }
  }

  const turnId = active?.id ?? one<{ id: string }>(
    c.db,
    'SELECT id FROM turns WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1',
    conversationId,
  )?.id
  if (!turnId) return { ok: false, error: 'approval_unavailable' }

  const ttlMs = typeof savedSettings?.attentionTtlMs === 'number' && savedSettings.attentionTtlMs > 0
    ? savedSettings.attentionTtlMs
    : DEFAULT_SETTINGS.attentionTtlMs
  const now = c.now()
  const expiresAt = now + Math.min(ttlMs, MS.toolAsk)
  const id = randomUUID()
  const detailInput: Record<string, unknown> = op === 'type'
    ? {
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.target !== undefined ? { target: input.target } : {}),
        text: '••••', // never stored: a token or a code looks like any other text
        ...(input.submit === true ? { submit: true } : {}),
      }
    : input

  tx(c.db, () => {
    insert(c.db, 'attention', {
      id,
      turn_id: turnId,
      conversation_id: conversationId,
      kind: 'approval',
      provider_request_id: `browser:${id}`,
      summary: redact(summarizeAction(op, detailInput)),
      options: '[]',
      detail: JSON.stringify(redact({
        tool: `browser_${op}`,
        input: detailInput,
        ...(meta.site ? { site: meta.site } : {}),
        ...(meta.sensitive ? { sensitive: meta.sensitive } : {}),
      })),
      level,
      state: 'pending',
      expires_at: expiresAt,
      created_at: now,
      tool_id: null,
    })
    const row = one<Attention>(c.db, 'SELECT * FROM attention WHERE id = ?', id)!
    emit({ db: c.db, clock: c.engine.clock ?? systemClock, now }, conv(conversationId), 'attention.changed', {
      attention: attentionView(row),
    })
  })

  return new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
    let settled = false
    const finish = (res: { ok: true } | { ok: false; error: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      off()
      resolve(res)
    }
    const check = () => {
      let row: Pick<Attention, 'state' | 'decision' | 'note'> | undefined
      try {
        row = one<Pick<Attention, 'state' | 'decision' | 'note'>>(c.db, 'SELECT state, decision, note FROM attention WHERE id = ?', id)
      } catch {
        return finish({ ok: false, error: 'cancelled' })
      }
      if (!row) return finish({ ok: false, error: 'cancelled' })
      if (row.state === 'answered') {
        if (row.decision === 'allow') {
          finish({ ok: true }) // before saving: the save is a commit, which would run this check again
          if (row.note === 'allow_site' && meta.site) {
            try {
              persistAllowedSite(c, meta.site)
            } catch {
              // ignore persistence errors; still allow this action
            }
          }
        } else {
          finish({ ok: false, error: 'denied' })
        }
      } else if (row.state === 'expired' || row.state === 'cancelled') {
        finish({ ok: false, error: row.state })
      }
    }
    const off = onCommit(c.db, check)
    const timer = setTimeout(() => {
      try {
        const curNow = c.now()
        tx(c.db, () => {
          const r = one<Attention>(c.db, 'SELECT * FROM attention WHERE id = ? AND state = ?', id, 'pending')
          if (!r) return
          c.db.prepare(`UPDATE attention SET state = 'expired', closed_at = ? WHERE id = ? AND state = 'pending'`).run(curNow, id)
          const updated = one<Attention>(c.db, 'SELECT * FROM attention WHERE id = ?', id)!
          emit({ db: c.db, clock: c.engine.clock ?? systemClock, now: curNow }, conv(conversationId), 'attention.changed', {
            attention: attentionView(updated),
          })
        })
      } catch {
        // db may already be closed
      }
      finish({ ok: false, error: 'expired' })
    }, Math.max(100, ttlMs))
    timer.unref?.()
    check()
  })
}

const cleanOptStr = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined
  const s = v.trim().slice(0, max)
  return s || undefined
}

const SENSITIVE_PRESS = /^sensitive:(password|payment|delete|send):(.*)$/ // desktop/browserCdp.cjs

export const browserRoutes: Route[] = [
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/browser$/,
    async run(c, _req, _url, m, body) {
      const conversationId = m[1]!
      if (!c.browser) return { status: 503, body: { error: 'unavailable' } }
      const conversation = getConv(c.db, conversationId)
      if (!conversation) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body)) return { status: 400, body: { error: 'bad_request' } }

      const savedSettings = kvGet<Partial<Settings>>(c.db, KV.settings)
      if (savedSettings?.prefs?.enableAgentBrowserAccess === false) {
        return { status: 200, body: { ok: false, error: 'browser_access_disabled' } }
      }

      const ag = getAgent(c.db, conversation.agent_id)
      const agent: BrowserAgentMeta | undefined = ag ? { id: ag.id, name: ag.name, color: ag.color } : undefined
      const op = body.op
      const tabId = cleanOptStr(body.tabId, 128)
      const id = randomUUID()
      const cached = getCachedTab(conversationId, tabId)
      let req: BrowserActionRequest
      let approvalInput: Record<string, unknown> = {}
      let timeoutMs = BROWSER_ACTION_TIMEOUT_MS
      let targetUrl = cached?.url
      let sensitive: BrowserSensitiveReason | null = null

      if (op === 'read') {
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'read', ...(body.screenshot === true ? { screenshot: true } : {}) }
      } else if (op === 'screenshot') {
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'screenshot' }
      } else if (op === 'navigate') {
        const url = cleanOptStr(body.url, 2000)
        if (!url || !isAllowedBrowserUrl(url)) return { status: 400, body: { error: 'bad_url' } }
        targetUrl = url
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'navigate', url }
        approvalInput = { url }
      } else if (op === 'click') {
        const ref = cleanOptStr(body.ref, 32)
        const target = cleanOptStr(body.target, 200)
        if (!ref && !target) return { status: 400, body: { error: 'bad_request' } }
        const el: Partial<BrowserElement> | null = (ref ? cached?.elements.get(ref) : undefined) ?? (target ? { text: target } : null)
        sensitive = detectSensitiveBrowserAction({ op: 'click', url: targetUrl, element: el })
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'click', ...(ref ? { ref } : {}), ...(target ? { target } : {}) }
        approvalInput = { ...(ref ? { ref } : {}), ...(el?.label || el?.text || target ? { target: el?.label || el?.text || target } : {}) }
      } else if (op === 'type') {
        const ref = cleanOptStr(body.ref, 32)
        const target = cleanOptStr(body.target, 200)
        const text = typeof body.text === 'string' ? body.text.slice(0, 4000) : null
        if ((!ref && !target) || text === null) return { status: 400, body: { error: 'bad_request' } }
        const submit = body.submit === true
        const el = (ref ? cached?.elements.get(ref) : undefined) ?? (target ? { text: target } : null)
        sensitive = detectSensitiveBrowserAction({ op: 'type', url: targetUrl, element: el, text })
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'type', ...(ref ? { ref } : {}), ...(target ? { target } : {}), text, ...(submit ? { submit: true } : {}) }
        approvalInput = { ...(ref ? { ref } : {}), ...(target ? { target } : {}), ...(submit ? { submit: true } : {}) }
      } else if (op === 'fill') {
        const rawFields = Array.isArray(body.fields) ? body.fields : null
        if (!rawFields || !rawFields.length || rawFields.length > 30) return { status: 400, body: { error: 'bad_request' } }
        const fields: { ref?: string; target?: string; value: string }[] = []
        for (const item of rawFields) {
          if (!isObj(item)) return { status: 400, body: { error: 'bad_request' } }
          const ref = cleanOptStr(item.ref, 32)
          const target = cleanOptStr(item.target, 200)
          const value = typeof item.value === 'string' ? item.value.slice(0, 4000) : null
          if ((!ref && !target) || value === null) return { status: 400, body: { error: 'bad_request' } }
          fields.push({ ...(ref ? { ref } : {}), ...(target ? { target } : {}), value })
        }
        const submit = body.submit === true
        sensitive = detectSensitiveBrowserAction({
          op: 'fill',
          url: targetUrl,
          fields: fields.map((f) => ({
            ...f,
            element: (f.ref ? cached?.elements.get(f.ref) : undefined) ?? (f.target ? { text: f.target } : null),
          })),
        })
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'fill', fields, ...(submit ? { submit: true } : {}) }
        approvalInput = { fields: fields.map((f) => ({ ...(f.ref ? { ref: f.ref } : {}), ...(f.target ? { target: f.target } : {}) })), ...(submit ? { submit: true } : {}) }
      } else if (op === 'select') {
        const ref = cleanOptStr(body.ref, 32)
        const target = cleanOptStr(body.target, 200)
        const value = typeof body.value === 'string' ? body.value.slice(0, 500) : undefined
        const label = typeof body.label === 'string' ? body.label.slice(0, 500) : undefined
        if ((!ref && !target) || (value === undefined && label === undefined)) return { status: 400, body: { error: 'bad_request' } }
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'select', ...(ref ? { ref } : {}), ...(target ? { target } : {}), ...(value !== undefined ? { value } : {}), ...(label !== undefined ? { label } : {}) }
        approvalInput = { ...(ref ? { ref } : {}), ...(target ? { target } : {}), ...(value !== undefined ? { value } : {}), ...(label !== undefined ? { label } : {}) }
      } else if (op === 'key') {
        const key = cleanOptStr(body.key, 64)
        if (!key) return { status: 400, body: { error: 'bad_request' } }
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'key', key }
        approvalInput = { key }
      } else if (op === 'upload') {
        const ref = cleanOptStr(body.ref, 32)
        const rawPath = cleanOptStr(body.path, 500)
        if (!ref || !rawPath) return { status: 400, body: { error: 'bad_request' } }
        // ponytail: lazy import, a static one closes the engine -> explorer -> api cycle
        const { isHiddenPath, resolveProjectRoot } = await import('./explorer.js')
        const rel = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
        if (!rel || path.isAbsolute(rawPath) || rel.split('/').includes('..') || isHiddenPath(rel)) {
          return { status: 400, body: { error: 'bad_path' } }
        }
        const top = await resolveProjectRoot(c, conversationId)
        if (typeof top !== 'string') return top
        let file: string
        try {
          file = fs.realpathSync.native(path.join(top, rel))
        } catch {
          return { status: 404, body: { error: 'missing' } }
        }
        if (!within(file, top)) return { status: 400, body: { error: 'bad_path' } }
        const resolvedRel = relTo(top, file) ?? ''
        if (isHiddenPath(resolvedRel)) return { status: 403, body: { error: 'secret' } }
        if (!fs.statSync(file).isFile()) return { status: 404, body: { error: 'missing' } }
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'upload', ref, path: file }
        approvalInput = { ref, path: resolvedRel }
      } else if (op === 'back' || op === 'forward' || op === 'reload') {
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op }
      } else if (op === 'new_tab') {
        const url = cleanOptStr(body.url, 2000)
        if (url && !isAllowedBrowserUrl(url)) return { status: 400, body: { error: 'bad_url' } }
        req = { id, conversationId, ...(agent ? { agent } : {}), op: 'new_tab', ...(url ? { url } : {}) }
        if (url) {
          targetUrl = url
          approvalInput = { url }
        }
      } else if (op === 'close_tab') {
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'close_tab' }
      } else if (op === 'scroll') {
        const direction = normalizeScrollDirection(body.direction)
        const amount = clampScrollAmount(body.amount)
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'scroll', direction, amount }
      } else if (op === 'wait') {
        const text = cleanOptStr(body.text, 500)
        const selector = cleanOptStr(body.selector, 500)
        const timeout = clampWaitTimeout(body.timeout)
        req = { id, conversationId, ...(tabId ? { tabId } : {}), ...(agent ? { agent } : {}), op: 'wait', ...(text ? { text } : {}), ...(selector ? { selector } : {}), timeout }
        timeoutMs = timeout + 5_000
      } else if (op === 'tabs') {
        req = { id, conversationId, ...(agent ? { agent } : {}), op: 'tabs' }
      } else {
        return { status: 400, body: { error: 'bad_request' } }
      }

      const site = targetUrl ? (normalizeBrowserSite(targetUrl) ?? undefined) : undefined
      if (actsOnOpenPage(req.op)) {
        // A page the agent never read has no site to approve: it reads first.
        if (!site) return { status: 200, body: { ok: false, error: PAGE_CHANGED } }
        req = { ...req, expectSite: site, ...(sensitive ? { sensitive } : {}) }
      }
      const opens = req.op === 'new_tab' && req.url ? 'navigate' : req.op
      const approval = await requestBrowserApproval(c, conversationId, opens, approvalInput, { site, sensitive })
      if (!approval.ok) return { status: 200, body: { ok: false, error: approval.error } }

      let result = await c.browser.invoke(req, timeoutMs)
      // Nothing was sent yet: the page says that what would really be pressed or written in must always ask. Several fields may each have a reason.
      const approved = sensitive ? [sensitive] : []
      for (let asked = false, found; (found = SENSITIVE_PRESS.exec(result.ok ? '' : result.error)); asked = true) {
        const reason = found[1] as BrowserSensitiveReason
        if (approved.includes(reason) || (asked && op !== 'type' && op !== 'fill')) {
          result = { ok: false, error: PAGE_CHANGED } // it is something else by now
          break
        }
        const again = await requestBrowserApproval(c, conversationId, req.op, { ...approvalInput, ...(found[2] ? { target: found[2] } : {}) }, { site, sensitive: reason })
        if (!again.ok) return { status: 200, body: { ok: false, error: again.error } }
        approved.push(reason)
        result = await c.browser.invoke({ ...req, id: randomUUID(), sensitive: reason, approved } as BrowserActionRequest, timeoutMs)
      }
      if (result.ok) {
        const resTabId = typeof result.data.tabId === 'string' ? result.data.tabId : tabId
        const resUrl = typeof result.data.url === 'string' ? result.data.url : undefined
        if (req.op === 'read' && Array.isArray(result.data.elements)) {
          rememberTabRead(conversationId, resTabId, resUrl ?? targetUrl ?? '', result.data.elements as BrowserElement[])
        } else if (resUrl) {
          rememberTabUrl(conversationId, resTabId, resUrl)
        }
      }
      return { status: 200, body: result }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/browser\/result$/,
    maxBody: 4 * 1024 * 1024,
    async run(c, _req, _url, _m, body) {
      if (!c.browser) return { status: 503, body: { error: 'unavailable' } }
      if (!isObj(body) || typeof body.id !== 'string' || !body.id.trim()) {
        return { status: 400, body: { error: 'bad_request' } }
      }
      const result: BrowserActionResult = body.ok === true
        ? { ok: true, data: isObj(body.data) ? body.data : {} }
        : { ok: false, error: typeof body.error === 'string' && body.error.trim() ? body.error.trim() : 'failed' }
      c.browser.resolve(body.id.trim(), result)
      return { status: 200, body: { ok: true } }
    },
  },
]
