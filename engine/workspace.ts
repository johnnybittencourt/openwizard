// In-memory workspace snapshots per conversation (pushed by the UI, read on demand by agents)
// and agent panel actions (open / focus / close) dispatched to the UI over the SSE stream.
// No database tables: workspace UI state is ephemeral and lives only while the engine runs.
import { randomUUID } from 'node:crypto'
import { isAllowedBrowserUrl, normalizeBrowserSite } from '../shared/browserControl.js'
import type { PanelKind } from '../shared/panelTabs.js'
import {
  buildWorkspaceSnapshot,
  toPanelKind,
  type PanelAction,
  type WorkspaceSnapshot,
  type WorkspaceSnapshotInput,
} from '../shared/workspace.js'
import type { Route } from './api.js'
import { requestBrowserApproval } from './browserBridge.js'
import { getConv, isObj } from './rows.js'

export type PanelActionInput =
  | { conversationId: string; op: 'open'; kind: PanelKind; target?: string; now: number }
  | { conversationId: string; op: 'focus'; tabId?: string; kind?: PanelKind; now: number }
  | { conversationId: string; op: 'close'; tabId?: string; kind?: PanelKind; now: number }

export type WorkspaceStore = {
  setSnapshot(conversationId: string, raw: Omit<WorkspaceSnapshotInput, 'conversationId'>, now: number): WorkspaceSnapshot
  getSnapshot(conversationId: string): WorkspaceSnapshot | null
  dispatchPanelAction(input: PanelActionInput): PanelAction
  onPanelAction(fn: (action: PanelAction) => void): () => void
}

export function createWorkspaceStore(): WorkspaceStore {
  const snapshots = new Map<string, WorkspaceSnapshot>()
  const listeners = new Set<(action: PanelAction) => void>()

  return {
    setSnapshot(conversationId, raw, now) {
      const snap = buildWorkspaceSnapshot({ ...raw, conversationId, updatedAt: now })
      snapshots.set(conversationId, snap)
      return snap
    },
    getSnapshot(conversationId) {
      return snapshots.get(conversationId) ?? null
    },
    dispatchPanelAction(input) {
      const baseRev = snapshots.get(input.conversationId)?.rev ?? null
      const id = randomUUID()
      const action: PanelAction =
        input.op === 'open'
          ? { id, conversationId: input.conversationId, op: 'open', kind: input.kind, ...(input.target ? { target: input.target } : {}), baseRev, at: input.now }
          : input.op === 'focus'
            ? { id, conversationId: input.conversationId, op: 'focus', ...(input.tabId ? { tabId: input.tabId } : {}), ...(input.kind ? { kind: input.kind } : {}), baseRev, at: input.now }
            : { id, conversationId: input.conversationId, op: 'close', ...(input.tabId ? { tabId: input.tabId } : {}), ...(input.kind ? { kind: input.kind } : {}), baseRev, at: input.now }
      for (const fn of listeners) fn(action)
      return action
    },
    onPanelAction(fn) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  }
}

const cleanTarget = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined
  const s = v.trim().slice(0, 500)
  return s || undefined
}

const cleanTabId = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined
  const s = v.trim().slice(0, 128)
  return s || undefined
}

export const workspaceRoutes: Route[] = [
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/workspace$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      if (!c.workspace) return { status: 503, body: { error: 'unavailable' } }
      if (!getConv(c.db, id)) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body)) return { status: 400, body: { error: 'bad_request' } }
      const snap = c.workspace.setSnapshot(id, body as Omit<WorkspaceSnapshotInput, 'conversationId'>, c.now())
      return { status: 200, body: { ok: true, rev: snap.rev } }
    },
  },
  {
    method: 'GET',
    path: /^\/api\/conversations\/([^/]+)\/workspace$/,
    async run(c, _req, _url, m) {
      const id = m[1]!
      if (!c.workspace) return { status: 503, body: { error: 'unavailable' } }
      if (!getConv(c.db, id)) return { status: 404, body: { error: 'not_found' } }
      return { status: 200, body: { snapshot: c.workspace.getSnapshot(id) } }
    },
  },
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/panel$/,
    async run(c, _req, _url, m, body) {
      const id = m[1]!
      if (!c.workspace) return { status: 503, body: { error: 'unavailable' } }
      if (!getConv(c.db, id)) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body)) return { status: 400, body: { error: 'bad_request' } }
      const op = body.op
      if (op === 'open') {
        const kind = toPanelKind(body.kind)
        if (!kind) return { status: 400, body: { error: 'bad_request' } }
        const target = cleanTarget(body.target)
        if (kind === 'browser' && target && !isAllowedBrowserUrl(target)) {
          return { status: 400, body: { error: 'bad_request' } }
        }
        if (kind === 'browser' && c.caller?.kind === 'token' && c.caller.agent && c.engine.state().settings.prefs?.enableAgentBrowserAccess === false) {
          return { status: 403, body: { error: 'agent_browser_off' } }
        }
        if (kind === 'browser' && target) {
          const approval = await requestBrowserApproval(c, id, 'navigate', { url: target }, { site: normalizeBrowserSite(target) ?? undefined })
          if (!approval.ok) return { status: 403, body: { error: approval.error } }
        }
        const action = c.workspace.dispatchPanelAction({ conversationId: id, op: 'open', kind, target, now: c.now() })
        return { status: 200, body: { ok: true, action } }
      }
      if (op === 'focus') {
        const tabId = cleanTabId(body.tabId ?? body.id)
        const hasKind = body.kind !== undefined
        const kind = hasKind ? toPanelKind(body.kind) : null
        if (hasKind && !kind) return { status: 400, body: { error: 'bad_request' } }
        if (!tabId && !kind) return { status: 400, body: { error: 'bad_request' } }
        const action = c.workspace.dispatchPanelAction({ conversationId: id, op: 'focus', tabId, kind: kind ?? undefined, now: c.now() })
        return { status: 200, body: { ok: true, action } }
      }
      if (op === 'close') {
        const tabId = cleanTabId(body.tabId ?? body.id)
        const hasKind = body.kind !== undefined
        const kind = hasKind ? toPanelKind(body.kind) : null
        if (hasKind && !kind) return { status: 400, body: { error: 'bad_request' } }
        const action = c.workspace.dispatchPanelAction({ conversationId: id, op: 'close', tabId, kind: kind ?? undefined, now: c.now() })
        return { status: 200, body: { ok: true, action } }
      }
      return { status: 400, body: { error: 'bad_request' } }
    },
  },
]
