// ONE shared open function for every clickable item in a conversation (markdown links, inline code paths,
// file chips, tool-call cards, diff/changed-file rows, plan cards, PR links, plain URLs, subagent links).
// Normal clicks open inside the side panel (web links follow the "Abrir links em" setting on desktop); copy lives in the context menu.
import { parseChatTarget, type ChatTarget } from '../../shared/chat/openTarget.js'
import { resolveFileLinkCandidates } from '../../shared/chat/resolveFileLink.js'
import { enc, getJson } from './engine.js'
import { getClientSetting } from './settingsStore.js'
import { openBrowserTab, openFileTab, openFolderTab, openPullTab } from './panelStore.js'

export type OpenChatTargetInput = {
  convId?: string
  cwd?: string
  target: string
  turnId?: string
  replyText?: string
  /** the context menu's "open in panel": ignores Settings > Navegador > Abrir links em */
  inPanel?: boolean
  touchedFiles?: readonly string[]
}

let lookupSeq = 0

export type ChatTargetMenuState = {
  x: number
  y: number
  convId?: string
  cwd?: string
  target: string
  parsed: ChatTarget
}

function activeConvId(explicit?: string): string | null {
  if (explicit) return explicit
  const m = /^#\/c\/([^/?]+)/.exec(location.hash)
  return m?.[1] ? decodeURIComponent(m[1]) : null
}

/** Routes any conversation target into the side panel. Never opens an external browser or copies to clipboard. */
export function openChatTarget(input: OpenChatTargetInput): boolean {
  const parsed = parseChatTarget(input.target, input.cwd ?? '')
  if (!parsed) return false
  const convId = activeConvId(input.convId)
  if (!convId) return false

  const seq = ++lookupSeq
  if (parsed.kind === 'pr') return openPullTab(convId, parsed.url, { force: true })
  if (parsed.kind === 'url') {
    if (window.desktop && !input.inPanel && getClientSetting('browserLinkTarget') === 'system') return void window.open(parsed.url, '_blank', 'noopener,noreferrer'), true
    return openBrowserTab(convId, parsed.url)
  }
  if (parsed.kind === 'folder') {
    if (!parsed.outside) {
      openFolderTab(convId, parsed.path)
      return true
    }
    openFileTab(convId, parsed.path, { outside: true })
    return true
  }
  const openOpts = {
    ...(parsed.line ? { line: parsed.line } : {}),
    ...(parsed.outside ? { outside: true } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
  }
  if (parsed.outside) {
    openFileTab(convId, parsed.path, openOpts)
    return true
  }
  const candidates = resolveFileLinkCandidates({
    rawPath: input.target,
    cwd: input.cwd ?? '',
    replyText: input.replyText,
    touchedFiles: input.touchedFiles,
  }).filter((c) => c !== parsed.path)
  const qs = [
    `path=${enc(parsed.path)}`,
    ...candidates.map((c) => `candidate=${enc(c)}`),
    ...(input.turnId ? [`turn=${enc(input.turnId)}`] : []),
  ].join('&')
  void getJson<{ ok?: boolean; path?: string; kind?: 'file' | 'dir'; base?: 'root' }>(`/api/conversations/${enc(convId)}/file/resolve?${qs}`)
    .then((r) => {
      if (seq !== lookupSeq) return
      if (r.status === 200 && r.body?.ok && r.body.path) {
        if (r.body.kind === 'dir') {
          openFolderTab(convId, r.body.path)
          return
        }
        openFileTab(convId, r.body.path, r.body.base === 'root' ? { ...openOpts, root: true } : openOpts)
        return
      }
      openFileTab(convId, parsed.path, openOpts)
    })
    .catch(() => {
      if (seq !== lookupSeq) return
      openFileTab(convId, parsed.path, openOpts)
    })
  return true
}

// Single lightweight pub/sub for the shared right-click context menu (zero idle work when closed).
let menuState: ChatTargetMenuState | null = null
const menuSubs = new Set<() => void>()

export const subscribeChatTargetMenu = (fn: () => void): (() => void) => {
  menuSubs.add(fn)
  return () => {
    menuSubs.delete(fn)
  }
}

export const getChatTargetMenu = (): ChatTargetMenuState | null => menuState

export function closeChatTargetMenu(): void {
  if (!menuState) return
  menuState = null
  menuSubs.forEach((fn) => fn())
}

export function openChatTargetMenu(
  e: { preventDefault(): void; stopPropagation(): void; clientX: number; clientY: number },
  input: OpenChatTargetInput,
): void {
  const parsed = parseChatTarget(input.target, input.cwd ?? '')
  if (!parsed) return
  e.preventDefault()
  e.stopPropagation()
  menuState = { x: e.clientX, y: e.clientY, convId: input.convId, cwd: input.cwd, target: input.target, parsed }
  menuSubs.forEach((fn) => fn())
}
