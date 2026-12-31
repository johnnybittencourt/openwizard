// The message box: a draft per conversation (or per new draft), attachments, IME-safe send, the reading bar.
// While the agent works: Guiar agora / Enfileirar / Parar, the send menu (Reiniciar turno), the queue tray and the activity band
// above; questions answered here.
import { BotAvatar, parseChannel, parsePersona, type BotExpr } from './BotAvatar.js'
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react'
import { lineLabel, withComments } from '../../shared/chat/diff.js'
import { drafts, lastTyped, pasteAsFile, refill, splitBig, type Draft, type DraftComment } from '../../shared/chat/drafts.js'
import { norm } from '../../shared/chat/find.js'
import { queuedEditBlocked, queuedEditExit } from '../../shared/chat/queueEdit.js'
import { defaultSendIntent, optionKey, parseSendShortcut, sendIntent, type SendIntent } from '../../shared/chat/keys.js'
import { holdQuestion, TYPING_MS } from '../../shared/chat/question.js'
import { askKind } from '../../shared/share.js'
import { matchChord, resolveChords } from '../../shared/keybindings.js'
import { getClientSetting, useExtra, useSetting } from './settingsStore.js'
import { applyMention, botsForPicker, mentionAt, pruneMentions } from '../../shared/chat/mentions.js'
import { aiSwitchBlockReason, aiSwitchSelection, conversationRail, limitSwitchSelection, limitSwitches } from '../../shared/chat/modelSelection.js'
import { pastedSecret } from '../../shared/secrets.js'
import { applySlash, parseSideCommand, searchSlash, slashAt, type SlashCommand, type SlashItem } from '../../shared/chat/slash.js'
import { useSkills } from './skills.js'
import type { Key } from '../../shared/i18n/index.js'
import { resolveTarget } from '../../shared/target.js'
import { offerSummary } from '../../shared/threadDetails.js'
import { channelNode, resolveAgentInTeam, resolveTeam } from '../../shared/team.js'
import { isImageFile, MAX, type AgentView, type AttachmentView, type ProviderId, type ProviderStatus, type RestView } from '../../shared/views.js'
import { ActivityBand } from './ActivityBand.js'
import { TaskAsks } from './TaskAsks.js'
import { Pop } from './App.js'
import { Avatar } from './Avatar.js'
import { ComposerBannerStack, type ComposerBannerItem } from './ComposerBanner.js'
import { ModelPicker, type PickerAi } from './ModelPicker.js'
import { ContextStrip, WhereChip, type ProjectGit } from './ContextStrip.js'
import { StageArt, useStage } from './StageArt.js'
import { botTemplate } from './botTemplates.js'
import { api, command, enc, getJson, postJson } from './engine.js'
import { fileKind, size } from './FileChip.js'
import { ImageDialog } from './ImageDialog.js'
import { useT } from './i18n.js'
import { AlertIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, CommentIcon, FileIcon, ListChecksIcon as PlanIcon, PaperclipIcon, PencilIcon, PlugIcon, RoutinesIcon, SteerIcon, StopIcon, UsersIcon, XIcon } from './icons.js'
import { resolveHeld } from './Sharing.js'
import { formatReadSpeed, READ_SPEEDS, usePrefs } from './prefs.js'
import { pendingQuestion, Questions, useAsk, useWaitsOwner } from './Questions.js'
import { FolderTrustCard } from './FolderTrust.js'
import { ConnectAi } from './ConnectAi.js'
import { NoAiPrompt } from './NoAiPrompt.js'
import { QueueTray, useQueueRows, type QueueRow } from './QueueTray.js'
import { errorKey, left, name as providerName, PROVIDER_NAMES, showPath, useTime } from './status.js'
import { clearConversation, compact, editQueued as editRow, failed, onSwitch, openChanges, reconnect, removeComment, send, SIDE_OPEN, sideChat, stop, toast, carriedAgentId, upload, appNow, useConvMeta, useEngineState, useStore, warm } from './store.js'
import { changeReadSpeed, isMac, stopReading, togglePauseReading, useReading } from './voice.js'
import { dataUrlToFile, registerSnapShotReceiver } from './snapshots.js'

type Up = { id: string; name: string; size: number; mime: string; progress: number; preview?: string; error?: string; ac: AbortController }
type Notice = { text: string; action?: { label: string; run(): void } }
type ConnectorSummary = { id: string; name: string; enabled: boolean; needsSignIn?: boolean; signedIn?: boolean; projects: string[] | null; agents: string[] | null }

let connCache: ConnectorSummary[] = []
let connFetched = false
const connSubs = new Set<() => void>()
const emitConns = () => connSubs.forEach((fn) => fn())
const subConns = (fn: () => void) => (connSubs.add(fn), () => void connSubs.delete(fn))

function refreshConnectors(): void {
  void getJson<{ connectors: ConnectorSummary[] }>('/api/connectors')
    .then((r) => {
      if (!r.body) return
      connCache = r.body.connectors
      emitConns()
    })
    .catch(() => {})
}

function useConnectors(ready: boolean): readonly ConnectorSummary[] {
  const list = useSyncExternalStore(subConns, () => connCache)
  useEffect(() => {
    if (!ready) return
    if (!connFetched) {
      connFetched = true
      refreshConnectors()
    }
    const onRefresh = () => refreshConnectors()
    addEventListener('focus', onRefresh)
    addEventListener('hashchange', onRefresh)
    return () => {
      removeEventListener('focus', onRefresh)
      removeEventListener('hashchange', onRefresh)
    }
  }, [ready])
  return list
}

const askedKeys = new Set<string>() // keys the box already asked about: once each, in memory only

const leftShort = (ms: number): string => left(ms).replace(/ 0m$/, '')

const ctxKey = (convId: string) => `openwizard.longContextClosed:${convId}`
/** The context size at which the person closed the long-context banner of this chat. */
function closedCtx(convId: string | null): number | null {
  try { return Number(localStorage.getItem(ctxKey(convId ?? ''))) || null } catch { return null }
}

function ComposerBanners({
  ready,
  offline,
  hideGlobalBanners,
  convId,
  convAgent,
  providerId,
  draftFallback,
  projectId,
  agentId,
  rests,
  notice,
  onDismissNotice,
  secret,
  convAccountId,
}: {
  ready: boolean
  offline: boolean
  hideGlobalBanners: boolean
  convId: string | null
  convAgent: AgentView | undefined
  providerId: ProviderId | undefined
  convAccountId?: string | null
  draftFallback?: { key: string; label: string } | null
  projectId: string | null
  agentId: string | undefined
  rests: readonly RestView[]
  notice: Notice | null
  onDismissNotice(): void
  secret: { send(): void; dismiss(): void } | null // the text in the box looks like a key
}) {
  const t = useT()
  const time = useTime()
  const s = useEngineState()
  const [back, setBack] = useState<string | null>(null)
  const [ctxDismissed, setCtxDismissed] = useState(false)
  const [switchErr, setSwitchErr] = useState<string | null>(null)
  const connectors = useConnectors(ready)
  const now = Date.now()
  const conv = useConvMeta(convId ?? '')
  const [closedAt, setClosedAt] = useState(() => closedCtx(convId))

  const sess = conv?.session
  const closeCtx = (at: number | null) => {
    try { at ? localStorage.setItem(ctxKey(convId ?? ''), String(at)) : localStorage.removeItem(ctxKey(convId ?? '')) } catch { /* closed for this visit only */ }
    setClosedAt(at)
  }
  // The context shrank below the banner's limit: when it grows back, the banner shows again.
  const reopen = !!closedAt && !!sess?.contextTokens && !offerSummary(sess.contextTokens, sess.contextWindow)
  useEffect(() => { if (reopen) closeCtx(null) }, [reopen])

  const items: ComposerBannerItem[] = []

  // 1. Offline notice (environment group)
  if (!hideGlobalBanners && offline) {
    items.push({
      id: 'offline',
      group: 'environment',
      variant: 'error',
      testid: 'offline-band',
      role: 'alert',
      icon: <AlertIcon size={13} />,
      title: t(s?.caller?.guest ? 'share.ownerAway' : 'error.offline'),
      actions: (
        <button type="button" className="cb-act" onClick={reconnect}>
          {t('common.retry')}
        </button>
      ),
    })
  }

  // 2. Provider disabled / login / missing notice (environment group)
  const providerStatus = !hideGlobalBanners && providerId && (!convId || !convAgent?.peer)
    ? s?.providers.find((x) => x.id === providerId)
    : undefined
  const convAccount = !hideGlobalBanners && convId && convAgent && !convAgent.peer && convAccountId
    ? s?.accounts?.find((x) => x.id === convAccountId)
    : undefined
  const loadBalancing = useSetting('loadBalancingEnabled') === true
  const hasEnabledExtraAccount = !!providerStatus && loadBalancing
    && (s?.accounts ?? []).some((a) => a.provider === providerStatus.id && a.enabled !== false && (a.login === 'ok' || a.login === 'unknown'))
  const disabledLogin = convId
    ? (convAccount
        ? (convAccount.enabled === false ? { key: convAccount.id, label: convAccount.label } : null)
        : (providerStatus && providerStatus.enabled === false && !hasEnabledExtraAccount
            ? { key: `default:${providerStatus.id}`, label: providerStatus.label ?? providerName(providerStatus.id) }
            : null))
    : (hideGlobalBanners ? null : draftFallback ?? null)
  if (disabledLogin) {
    items.push({
      id: `provider-disabled:${disabledLogin.key}`,
      group: 'environment',
      variant: 'warning',
      testid: 'provider-band',
      role: 'status',
      icon: <AlertIcon size={13} />,
      title: t('band.disabled', { provider: disabledLogin.label }),
      actions: (
        <button
          type="button"
          className="cb-act"
          data-testid="provider-enable-btn"
          onClick={() => void command('login.update', { login: disabledLogin.key, enabled: true })}
        >
          {t('band.turnOn')}
        </button>
      ),
    })
  } else if (providerStatus && !providerStatus.checking && (providerStatus.status === 'needs_login' || providerStatus.status === 'missing')) {
    items.push({
      id: `provider:${providerStatus.id}`,
      group: 'environment',
      variant: 'warning',
      testid: 'provider-band',
      role: 'status',
      icon: <AlertIcon size={13} />,
      title: t(providerStatus.status === 'missing' ? 'band.missing' : 'band.needsLogin', { provider: providerName(providerStatus.id) }),
      actions: (
        <a className="cb-act" href="#/configuracoes/provedores">
          {t('band.seeProviders')}
        </a>
      ),
    })
  }

  // 2b. A guest's AI answers from their machine: say so when it is off (it comes back by itself when their app reconnects).
  const peer = convAgent?.peer
  const peerState = peer ? s?.sharing?.people.find((p) => p.personId === peer.personId)?.peer ?? 'offline' : null
  if (!hideGlobalBanners && peer && peerState !== 'online') {
    items.push({
      id: 'peer-offline',
      group: 'environment',
      variant: 'warning',
      testid: 'peer-offline-band',
      role: 'status',
      icon: <AlertIcon size={13} />,
      title: t('share.peerOffline', { name: peer.name }),
    })
  }

  // 2c. Messages a guest left here for the owner to send (no "run" scope): Enviar or Descartar, one line each.
  for (const r of convId ? (s?.sharing?.pending ?? []).filter((x) => x.conversationId === convId) : []) {
    items.push({
      id: `held:${r.id}`,
      group: 'attention',
      variant: 'default',
      testid: 'share-held',
      role: 'status',
      icon: <UsersIcon size={13} />,
      title: t('share.heldFrom', { name: r.personName, text: r.text.length > 140 ? `${r.text.slice(0, 140)}…` : r.text }),
      titleText: r.text,
      actions: (
        <>
          <button type="button" className="cb-act" data-testid="share-held-send" onClick={() => void resolveHeld(r.id, 'send')}>
            {t('common.send')}
          </button>
          <button type="button" className="cb-act" data-testid="share-held-dismiss" onClick={() => void resolveHeld(r.id, 'dismiss')}>
            {t('share.dismiss')}
          </button>
        </>
      ),
    })
  }

  // 3. Enabled MCP connectors context strip (environment group)
  const activeConns = connectors.filter(
    (c) =>
      c.enabled &&
      !c.needsSignIn &&
      c.signedIn !== false &&
      (c.projects === null || (projectId !== null && c.projects.includes(projectId))) &&
      (c.agents === null || (agentId !== undefined && c.agents.includes(agentId))),
  )
  if (!ctxDismissed && activeConns.length > 0) {
    const names = activeConns.map((c) => c.name)
    const andWord = t('cmp.ctx.and')
    const shown =
      names.length === 1
        ? names[0]!
        : names.length === 2
          ? `${names[0]!} ${andWord} ${names[1]!}`
          : names.length === 3
            ? `${names[0]!}, ${names[1]!} ${andWord} ${names[2]!}`
            : `${names[0]!}, ${names[1]!} ${andWord} ${t('cmp.ctx.more', { n: names.length - 2 })}`
    const summary = t('cmp.ctx.connectors', { names: shown })
    items.push({
      id: 'connectors',
      group: 'environment',
      variant: 'default',
      testid: 'composer-context-strip',
      icon: <PlugIcon size={13} />,
      title: summary,
      titleText: names.join(', '),
      actions: (
        <a className="cb-act" href="#/configuracoes/conectores">
          {t('cmp.ctx.manage')}
        </a>
      ),
      dismissLabel: t('cmp.closeNotice'),
      onDismiss: () => setCtxDismissed(true),
    })
  }

  // 4. Rest limits (+ one-click account/provider switch buttons)
  const activeRests = rests.filter((r) => r.until > now)
  const convAccId = convAccount?.id ?? null
  const rest = providerId
    ? activeRests.find((r) => r.provider === providerId && (r.accountId ?? null) === convAccId) ?? null
    : null
  if (rest) {
    const reasonText = t('reason.until', { reason: t(`reason.${rest.reason}` as Key), time: time(rest.until) })
    const backIn = t('cmp.ctx.backIn', { left: leftShort(rest.until - now) })
    const label = `${providerName(rest.provider)}${rest.model ? ` ${rest.model}` : ''} ${reasonText} · ${backIn}`

    let switchRow: ReactNode = null
    if (convAgent && activeRests.some((r) => r.provider === providerId && (r.accountId ?? null) === convAccId && (r.reason === 'limit' || r.reason === 'billing'))) {
      const switches = limitSwitches({ provider: providerId!, accountId: convAccId, providers: s?.providers ?? [], accounts: s?.accounts ?? [], now })
      if (switches.length > 0) {
        const conv = s?.conversations.find((c) => c.id === convId)
        // Like production: a limit switch changes this conversation's selection, never the agent.
        const goSwitch = async (sw: (typeof switches)[number]) => {
          const r = await command('conversation.model', { conversationId: convId, ...limitSwitchSelection(sw, { provider: conv?.provider ?? null, model: conv?.model ?? null }) })
          if (!r?.ok) return setSwitchErr(r?.code ?? 'offline')
          setSwitchErr(null)
        }
        switchRow = (
          <div className="cb-switches" data-testid="limit-switch">
            {switches.map((sw) => (
              <button
                key={sw.kind === 'account' ? `a:${sw.accountId ?? '-'}` : `p:${sw.provider}`}
                className="btn cb-switch-btn"
                type="button"
                onClick={() => void goSwitch(sw)}
              >
                {sw.kind === 'account'
                  ? t('limit.useAccount', { label: sw.label ?? t('acc.default') })
                  : t('limit.useProvider', { provider: providerName(sw.provider) })}
              </button>
            ))}
            {switchErr && <span className="pop-error" role="alert">{t(errorKey(switchErr))}</span>}
          </div>
        )
      }
    }

    items.push({
      id: `rest:${rest.provider}/${rest.model}`,
      group: 'attention',
      variant: 'warning',
      testid: 'rest-line',
      role: 'status',
      icon: <AlertIcon size={13} />,
      title: label,
      titleText: label,
      actions: (
        <button
          type="button"
          className="cb-act"
          data-testid="back-now"
          onClick={async () => {
            const r = await command('rest.clear', { provider: rest.provider, ...(rest.model ? { model: rest.model } : {}) })
            if (r?.ok) setBack(rest.model || providerName(rest.provider))
          }}
        >
          {t('notice.backNow')}
        </button>
      ),
      children: switchRow,
    })
  } else if (back) {
    items.push({
      id: 'back',
      group: 'attention',
      variant: 'success',
      testid: 'back-line',
      role: 'status',
      icon: <CheckIcon size={13} />,
      title: t('notice.back', { model: back }),
      dismissLabel: t('cmp.closeNotice'),
      onDismiss: () => setBack(null),
    })
  }

  // 5. A long context, while nothing runs: one click saves what matters and shrinks it.
  if (convId && !s?.caller?.guest && sess?.state === 'open' && !offline && !conv?.turn && !conv?.queue.some((q) => ['queued', 'starting', 'running'].includes(q.state))
    && offerSummary(sess.contextTokens, sess.contextWindow, closedAt)) {
    items.push({
      id: 'long-context',
      group: 'attention',
      variant: 'default',
      testid: 'long-context',
      icon: <FileIcon size={13} />,
      title: t('cmp.long.title', { tokens: `${Math.round(sess.contextTokens! / 1000)}k` }),
      titleText: `${t('cmp.long.title', { tokens: `${Math.round(sess.contextTokens! / 1000)}k` })}. ${t('cmp.long.hint')}`,
      description: t('cmp.long.desc'),
      actions: (
        <button type="button" className="cb-act" data-testid="long-context-save" title={t('cmp.long.hint')} onClick={() => (closeCtx(null), void compact(convId, true))}>
          {t('hdr.compact')}
        </button>
      ),
      dismissLabel: t('cmp.closeNotice'),
      onDismiss: () => closeCtx(sess.contextTokens),
    })
  }

  // 6. A key or password in the box: a question, never a lock. Enter sends as always.
  if (secret) {
    items.push({
      id: 'secret',
      group: 'attention',
      variant: 'default',
      testid: 'secret-notice',
      role: 'status',
      icon: <AlertIcon size={13} />,
      title: t('cmp.key.title'),
      titleText: `${t('cmp.key.title')} ${t('cmp.key.desc')}`,
      description: t('cmp.key.desc'),
      actions: (
        <button type="button" className="cb-act" data-testid="secret-send" onClick={secret.send}>
          {t('cmp.key.send')}
        </button>
      ),
      dismissLabel: t('cmp.closeNotice'),
      onDismiss: secret.dismiss,
    })
  }

  // 7. Local composer notice (attachments, send errors)
  if (notice) {
    items.push({
      id: 'notice',
      group: 'attention',
      variant: 'warning',
      testid: 'notice',
      role: 'status',
      icon: <AlertIcon size={13} />,
      title: notice.text,
      actions: notice.action ? (
        <button type="button" className="cb-act" onClick={notice.action.run}>
          {notice.action.label}
        </button>
      ) : undefined,
      dismissLabel: t('cmp.closeNotice'),
      onDismiss: onDismissNotice,
    })
  }

  return <ComposerBannerStack items={items} />
}
type MentionState = { start: number; caret: number; query: string; trigger: '@' | '/' | '$' }
type MentionBot = { id: string; name: string; role: string; shape: number; color: number; expr: BotExpr; isLeader: boolean }
type MentionItem =
  | { kind: 'bot'; key: string; insert: string; bot: MentionBot }
  | { kind: 'file'; key: string; insert: string; path: string }
  | { kind: 'slash'; key: string; insert: string; item: SlashItem }
/** The token ending at the caret: an @-mention, a /command or a $skill. */
function triggerAt(text: string, caret: number): { start: number; query: string; trigger: MentionState['trigger'] } | null {
  const m = mentionAt(text, caret)
  if (m) return { ...m, trigger: '@' }
  const sl = slashAt(text, caret)
  return sl && { start: sl.start, query: sl.query, trigger: sl.kind === 'command' ? '/' : '$' }
}
const EMPTY: Draft = { text: '', attachments: [] }
// Files on their way, by chat id or new draft's id: a draft that changes project keeps its uploads.
const NO_UPS: Up[] = []
const upsOf = new Map<string, Up[]>()
const upsSubs = new Set<() => void>()
const subUps = (fn: () => void) => (upsSubs.add(fn), () => void upsSubs.delete(fn))
function setUps(id: string, fn: (l: Up[]) => Up[]) {
  const next = fn(upsOf.get(id) ?? NO_UPS)
  if (next.length) upsOf.set(id, next)
  else upsOf.delete(id)
  upsSubs.forEach((f) => f())
}
const ACTIVE = ['starting', 'running', 'stopping']
const STEER_TITLE = { soon: 'steer.titleSoon', attach: 'steer.titleAttach', restart: 'steer.titleRestart', native: 'steer.titleNative' } as const
const MAX_PREVIEW_BYTES = 30 * 1024 * 1024

/** Pixel offset of `pos` inside a textarea, relative to its top-left content edge. */
function caretOffset(ta: HTMLTextAreaElement, pos: number): { left: number; top: number } {
  const cs = getComputedStyle(ta)
  const mirror = document.createElement('div')
  mirror.style.position = 'fixed'
  mirror.style.visibility = 'hidden'
  mirror.style.pointerEvents = 'none'
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.overflowWrap = 'anywhere'
  mirror.style.boxSizing = cs.boxSizing
  mirror.style.width = `${ta.clientWidth}px`
  mirror.style.font = cs.font
  mirror.style.letterSpacing = cs.letterSpacing
  mirror.style.lineHeight = cs.lineHeight
  mirror.style.padding = cs.padding
  mirror.style.border = cs.border
  mirror.textContent = ta.value.slice(0, pos)
  const mark = document.createElement('span')
  mark.textContent = '\u200b'
  mirror.appendChild(mark)
  document.body.appendChild(mirror)
  const left = mark.offsetLeft
  const top = mark.offsetTop - ta.scrollTop
  mirror.remove()
  return { left, top }
}

// Small data-URL thumbnails (CSP allows data:, not blob:). The whole image is read only when it is opened.
// null records a failed load so callers can tell loading apart from failure.
const previewCache = new Map<string, string | null>()
const previewPending = new Set<string>()
const previewSubs = new Set<() => void>()
const emitPreview = () => previewSubs.forEach((fn) => fn())
const subPreview = (fn: () => void) => (previewSubs.add(fn), () => void previewSubs.delete(fn))

function rememberPreview(id: string, url: string | null): void {
  if (previewCache.size >= 256) {
    const oldest = previewCache.keys().next().value
    if (oldest !== undefined) previewCache.delete(oldest)
  }
  previewCache.set(id, url)
  emitPreview()
}

function readDataUrl(blob: Blob): Promise<string | null> {
  if (blob.size > MAX_PREVIEW_BYTES) return Promise.resolve(null)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(blob)
  })
}

// Twice the largest size shown (220x160), so it stays sharp on dense screens.
async function thumbDataUrl(blob: Blob): Promise<string | null> {
  if (blob.size <= 64_000) return readDataUrl(blob)
  try {
    const bmp = await createImageBitmap(blob)
    const k = Math.min(1, Math.max(440 / bmp.width, 320 / bmp.height))
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.round(bmp.width * k))
    c.height = Math.max(1, Math.round(bmp.height * k))
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height)
    bmp.close()
    return c.toDataURL('image/webp', 0.85)
  } catch {
    return readDataUrl(blob) // formats the bitmap decoder refuses, such as SVG
  }
}

export async function loadAttachmentImage(id: string): Promise<string | null> {
  const r = await api(`/api/attachments/${enc(id)}`).catch(() => null)
  return r?.ok ? readDataUrl(await r.blob()) : null
}

export function useAttachmentPreviewState(id: string | undefined, isImg: boolean, given: string | undefined, missing?: boolean): { src: string | null; loading: boolean } {
  const cached = useSyncExternalStore(subPreview, () => (id ? previewCache.get(id) : undefined))
  const want = isImg && !given && !missing && !!id
  useEffect(() => {
    if (!want || !id || cached !== undefined || previewPending.has(id)) return
    previewPending.add(id)
    void api(`/api/attachments/${enc(id)}`)
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => (b ? thumbDataUrl(b) : null))
      .then((url) => rememberPreview(id, url))
      .catch(() => rememberPreview(id, null))
      .finally(() => { previewPending.delete(id) })
  }, [id, want, cached])
  if (given) return { src: given, loading: false }
  if (!want) return { src: null, loading: false }
  if (cached === undefined) return { src: null, loading: true }
  return { src: cached, loading: false }
}

export function useAttachmentPreview(id: string | undefined, isImg: boolean, given: string | undefined, missing?: boolean): string | null {
  return useAttachmentPreviewState(id, isImg, given, missing).src
}

function AttachmentTile(p: {
  file: { id?: string; name: string; size?: number; mime?: string; missing?: true }
  preview?: string
  progress?: number
  error?: string
  onRemove(): void
  onOpen?(src: string): void
}) {
  const t = useT()
  const { lang } = usePrefs()
  const isImg = isImageFile(p.file.name, p.file.mime)
  const uploading = p.progress !== undefined && !p.error
  // While uploading (or failed) the id is the client's own: the server has no such file yet.
  const thumb = useAttachmentPreview(p.progress === undefined ? p.file.id : undefined, isImg, p.preview, p.file.missing)
  const pct = uploading ? Math.round(Math.max(0, Math.min(1, p.progress ?? 0)) * 100) : 0
  const kind = fileKind(p.file.name)
  const removeLabel = uploading ? t('card.cancelUpload') : t('card.remove', { name: p.file.name })
  const tip = p.error ?? (p.file.size !== undefined ? `${p.file.name} (${size(p.file.size, lang)})` : p.file.name)
  return (
    <span
      className={`cmp-att${p.error ? ' cmp-att-error' : ''}${uploading ? ' cmp-att-up' : ''}`}
      data-testid="chip"
      data-img={thumb ? '' : undefined}
      title={tip}
    >
      {thumb && !p.onOpen ? (
        <img className="cmp-att-img" src={thumb} alt={p.file.name} />
      ) : thumb ? (
        <button
          type="button"
          className="cmp-att-open"
          aria-label={t('img.open', { name: p.file.name })}
          onClick={() => p.onOpen?.(thumb)}
        >
          <img className="cmp-att-img" src={thumb} alt={p.file.name} />
        </button>
      ) : (
        <span className="cmp-att-file">
          <span className={`cmp-att-icon kind-${kind}`} aria-hidden="true">
            <FileIcon size={16} />
          </span>
          <span className="cmp-att-name">{p.file.name}</span>
        </span>
      )}
      {p.file.size !== undefined && <span className="card-sr">{` ${size(p.file.size, lang)}`}</span>}
      {p.error && <span className="card-sr" role="alert">{p.error}</span>}
      {uploading && (
        <>
          <svg className="cmp-att-ring chip-bar" viewBox="0 0 56 56" aria-hidden="true">
            <rect
              x="1"
              y="1"
              width="54"
              height="54"
              rx="11"
              ry="11"
              fill="none"
              stroke="var(--accent)"
              strokeWidth="2"
              pathLength={100}
              strokeDasharray="100"
              strokeDashoffset={100 - pct}
              strokeLinecap="round"
            />
          </svg>
          <span className="cmp-att-pct" aria-hidden="true">{pct}%</span>
        </>
      )}
      <button type="button" className="cmp-att-x" aria-label={removeLabel} title={removeLabel} onClick={p.onRemove}>
        <XIcon size={10} />
      </button>
    </span>
  )
}

// Drafts reach storage on hide, close and chat switch, not only after the 300 ms debounce.
addEventListener('pagehide', drafts.flush)
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && drafts.flush())
onSwitch(drafts.flush)

export function Composer(p: ({ convId: string } | { draftKey: string; projectId: string | null }) & { hideGlobalBanners?: boolean; onTerminal?: () => void }) {
  const k = 'convId' in p ? p.convId : p.draftKey
  // A remount per key: switching chats disposes every piece of local state.
  return 'convId' in p
    ? <Box key={k} k={k} convId={p.convId} projectId={null} hideGlobalBanners={!!p.hideGlobalBanners} onTerminal={p.onTerminal} />
    : <Box key={k} k={k} convId={null} projectId={p.projectId} hideGlobalBanners={!!p.hideGlobalBanners} onTerminal={p.onTerminal} />
}

/** The project's Git state for "Onde roda" (Git projects only); null while unknown or not a repo. */
function useProjectGit(projectId: string | null, rev: number): ProjectGit | null {
  const [g, setG] = useState<ProjectGit | null>(null)
  useEffect(() => {
    if (!projectId) return
    let live = true
    void getJson<ProjectGit>(`/api/projects/${encodeURIComponent(projectId)}/git`).then((r) => live && setG(r.body?.repo ? r.body : null))
    return () => void (live = false)
  }, [projectId, rev])
  return g
}

function Box({ k, convId, projectId, hideGlobalBanners, onTerminal }: { k: string; convId: string | null; projectId: string | null; hideGlobalBanners: boolean; onTerminal: (() => void) | undefined }) {
  const t = useT()
  const prefs = usePrefs()
  const { lang } = prefs
  const chords = useExtra('keys', resolveChords)
  const s = useEngineState()
  const offline = useStore((app) => app.offline)
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(k)) ?? EMPTY
  const latest = () => drafts.get(k) ?? EMPTY
  const put = (d: Partial<Draft>, persist = true) => {
    const cur = latest()
    drafts.set(k, { ...cur, ...d, ...(convId ? {} : { convId: cur.convId ?? crypto.randomUUID() }) }, persist)
  }
  const ups = useSyncExternalStore(subUps, () => upsOf.get(convId ?? draft.convId ?? '')) ?? NO_UPS
  const [notice, setNotice] = useState<Notice | null>(null)
  const [drag, setDrag] = useState(false)
  const [viewing, setViewing] = useState<{ src: string; id: string; name: string } | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const files = useRef<HTMLInputElement>(null)
  const saving = useRef(false)
  const shiftHeld = useRef(false) // a paste event does not say whether it was Ctrl+Shift+V
  const stopped = useRef<string | null>(null) // the turn a Parar click already went out for (double clicks)
  const reading = useReading()
  const focus = () => input.current?.focus()
  useEffect(() => () => {
    if (!convId && !drafts.has(k) && latest().agentId) put({ agentId: undefined }) // an untouched new chat follows the chat it is opened from
    drafts.flush()
  }, [])

  // Who answers: the conversation's agent, or in a new draft a usable agent / logged-in provider (zero-config agent id = provider).
  const usable = (s?.providers ?? []).filter((x) => x.enabled !== false && (x.status === 'ok' || x.status === 'unverified'))
  const loadBalancing = useSetting('loadBalancingEnabled') === true
  const accountUsable = (accountId: string | null | undefined): boolean =>
    !accountId || (s?.accounts?.find((x) => x.id === accountId)?.enabled !== false)
  const providerUsable = (pid: ProviderId, accountId?: string | null): boolean =>
    accountId
      ? (s?.providers.some((u) => u.id === pid && (u.status === 'ok' || u.status === 'unverified')) ?? false) && accountUsable(accountId)
      : usable.some((u) => u.id === pid)
        || (loadBalancing && (s?.accounts ?? []).some((a) => a.provider === pid && a.enabled !== false && (a.login === 'ok' || a.login === 'unknown')))
  const draftTeam = !convId
    ? resolveTeam(projectId ? (s?.projects.find((p) => p.id === projectId)?.team ?? null) : null, s?.personalTeam ?? null)
    : null
  const guest = s?.caller?.guest
  // A guest never sees the owner's providers: a new chat is with the project's team or with the AIs they lend.
  const answers = (a: AgentView & { provider: ProviderId }): boolean => guest && !convId
    ? a.peer?.personId === guest.personId || !!draftTeam?.team.members.some((m) => m.agentId === a.id)
    : providerUsable(a.provider, a.accountId)
  const agents = (s?.agents ?? []).filter((a): a is AgentView & { provider: ProviderId } => !a.archived && !!a.provider && answers(a as AgentView & { provider: ProviderId }))
  const options: PickerAi[] = [
    ...agents.map((a): PickerAi => ({ id: a.id, name: a.name, provider: a.provider, agent: a })),
    ...usable.filter((u) => u.id !== 'openai' && !agents.some((a) => a.provider === u.id)).map((u): PickerAi => ({ id: u.id, name: PROVIDER_NAMES[u.id], provider: u.id })),
  ]
  const entry = convId ? s?.conversations.find((c) => c.id === convId) : undefined
  const convAgent = s?.agents.find((a) => a.id === entry?.agentId)
  const channel = useMemo(() => parseChannel(entry?.channel), [entry?.channel])
  const channelName = channel?.name // a leader channel: the message goes to the channel
  const teamLeaderOption = draftTeam?.team.leaderId ? options.find((o) => o.id === draftTeam.team.leaderId) : undefined
  const carried = convId ? undefined : options.find((o) => o.id === carriedAgentId())
  const chosen = options.find((o) => o.id === draft.agentId) ?? teamLeaderOption ?? carried ?? options[0]
  const agentId = convId ? entry?.agentId : chosen?.id
  const convTeam = entry && convAgent
    ? resolveAgentInTeam(convAgent, entry.projectId, s?.projects.find((p) => p.id === entry.projectId)?.team, s?.personalTeam, null, null, channelNode(entry.channel))
    : null
  const resolvedConvTarget = convId && convAgent
    ? resolveTarget({
        agent: { provider: convAgent.provider, model: convAgent.model, accountId: convAgent.accountId },
        conversation: entry ? { provider: entry.provider, model: entry.model, accountId: entry.accountId } : null,
        team: convTeam?.member ? convTeam : null,
      })
    : null
  const providerId: ProviderId | undefined = convId ? (resolvedConvTarget?.provider || undefined) : chosen?.provider
  const caps = s?.providers.find((x) => x.id === providerId)?.caps
  // A guest never sees the owner's providers, and a guest's AI runs on their own machine: neither waits on this list.
  const noProvider = !!s && !s.caller?.guest && (convId ? !!convAgent && !convAgent.peer && !!resolvedConvTarget && !!resolvedConvTarget.provider && !providerUsable(resolvedConvTarget.provider, resolvedConvTarget.accountId) : !options.length)
  const draftFallback = useMemo(() => {
    if (convId || !s || s.caller?.guest || options.length > 0) return null
    const disabledProv = s.providers.find((x) => x.enabled === false && (x.status === 'ok' || x.status === 'unverified'))
    if (disabledProv) return { key: `default:${disabledProv.id}`, label: disabledProv.label ?? PROVIDER_NAMES[disabledProv.id] }
    const disabledAcc = (s.accounts ?? []).find((x) => x.enabled === false && (x.login === 'ok' || x.login === 'unknown'))
    return disabledAcc ? { key: disabledAcc.id, label: disabledAcc.label } : null
  }, [convId, s, options.length])
  const connect = !convId && noProvider && !draftFallback && !offline // the card under the box: no AI is ready yet
  const checking = noProvider && !!s?.providers.some((x) => x.checking)
  const uploading = ups.some((u) => !u.error)
  const lostFile = ups.some((u) => u.error) // never send without it unnoticed

  // The agent at work, its question, the queue edit, the plan chip.
  const c = useConvMeta(convId ?? '')
  const turn = c?.turn && ACTIVE.includes(c.turn.state) ? c.turn : null
  // A chat opened with one AI may run another: only a name the person gave (a bot's) says who works, else the AI in use.
  const ownName = convAgent?.name ?? chosen?.name ?? ''
  const inUse = turn?.provider ?? providerId
  const agentName = inUse && Object.values(PROVIDER_NAMES).includes(ownName) ? PROVIDER_NAMES[inUse] : ownName
  // Stop names who it stops: a bot called into this chat can be the one at work.
  const atWork = (turn?.agentId && turn.agentId !== convAgent?.id && s?.agents.find((a) => a.id === turn.agentId)?.name) || agentName
  const queued = useQueueRows(convId ?? '')
  const question = pendingQuestion(c)
  const mine = useWaitsOwner(c?.turns[question?.turnId ?? '']?.agentId, question ? askKind(question) : 'question', question?.level) ? null : question
  // A question that arrives in the middle of a sentence waits for a pause, a send or for the person to leave the box.
  const typedAt = useRef(0)
  const shownAsk = useRef<string | null>(null)
  const [, recheck] = useState(0)
  const held = !!mine && holdQuestion({ seen: shownAsk.current === mine.id, focused: !!input.current?.form?.contains(document.activeElement),
    hasText: !!draft.text.trim(), sinceTyped: Date.now() - typedAt.current })
  useEffect(() => {
    if (!held) return void (shownAsk.current = mine?.id ?? null)
    const id = setTimeout(() => recheck((n) => n + 1), Math.max(0, typedAt.current + TYPING_MS - Date.now()))
    return () => clearTimeout(id)
  })
  const ask = useAsk(held ? null : mine, focus)
  const asking = ask.active
  const editing = draft.editing ?? null
  const busy = !!turn && !asking && !editing
  const enterMode = prefs.enterMode
  const planOn = !!caps?.plan && (draft.plan ?? (!convId && prefs.planFirst))
  const lastTurn = c ? Object.values(c.turns).sort((a, b) => b.startedAt - a.startedAt)[0] : undefined
  // While answering or editing a queued row, the draft's own files and comments wait out of sight (they come back after).
  const atts = asking ? ask.files : editing ? [] : draft.attachments
  const comments = asking || editing ? [] : (draft.comments ?? [])
  const fieldText = asking ? ask.text : draft.text
  const empty = !fieldText.trim() && !atts.length && !comments.length
  const readText = useDeferredValue(fieldText) // typing never waits for the look at it
  const [closedSecrets, closedSecret] = useState(0)
  const secret = useMemo(() => pastedSecret(readText, askedKeys), [readText, closedSecrets])
  // Sent or erased: not asked again. Still unsent in the box, the question stays, also after a look at another chat.
  const shownSecret = useRef<string | null>(null)
  useEffect(() => {
    if (secret) shownSecret.current = secret
    else if (shownSecret.current && !readText.trim()) (askedKeys.add(shownSecret.current), (shownSecret.current = null))
  }, [secret, readText])
  useEffect(() => () => { if (shownSecret.current && !drafts.get(k)?.text.trim()) askedKeys.add(shownSecret.current) }, [k])

  // @-mentions: every bot but this chat's own (project team first) and conversation files (quickopen, 120 ms debounce).
  const [mention, setMention] = useState<MentionState | null>(null)
  const [dismissedStart, setDismissedStart] = useState<number | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)
  const [mentionTab, setMentionTab] = useState<'all' | 'bots' | 'files'>('all')
  const [fileHits, setFileHits] = useState<{ q: string; files: string[] }>({ q: '', files: [] })
  const [mentionPos, setMentionPos] = useState<{ left: number; bottom: number }>({ left: 0, bottom: 28 })
  const mentionPop = useRef<HTMLDivElement>(null)

  // Only the bots a send can reach (engine: projectBots); any other @name would be answered by the chat's own AI.
  const mentionBots = useMemo((): MentionBot[] => {
    if (!s) return []
    const pid = convId ? (entry?.projectId ?? null) : projectId
    const team = new Set(resolveTeam(pid ? (s.projects.find((p) => p.id === pid)?.team ?? null) : null, s.personalTeam ?? null).team.members.map((m) => m.agentId))
    const inChannel = parseChannel(entry?.channel)?.members
    if (Array.isArray(inChannel)) for (const x of s.conversations) if (inChannel.includes(x.id)) team.add(x.agentId)
    const out: MentionBot[] = []
    for (const a of s.agents) {
      const persona = parsePersona(a.persona)
      if (a.archived || !persona || a.id === agentId || !team.has(a.id)) continue
      out.push({ id: a.id, name: a.name, role: persona.role || botTemplate(t, persona.template)?.role || t('bots.defaultRole'),
        shape: persona.avatar.shape, color: persona.avatar.color, expr: persona.expr, isLeader: false })
    }
    return out
  }, [s, convId, entry?.projectId, entry?.channel, projectId, agentId, t])

  const syncMention = (val: string, start: number | null, end: number | null) => {
    if ((asking && ask.review) || start === null || end === null || start !== end) {
      setMention(null)
      setDismissedStart(null)
      return
    }
    const hit = triggerAt(val, start)
    if (!hit) {
      setMention(null)
      setDismissedStart(null)
      return
    }
    if (dismissedStart === hit.start) {
      setMention(null)
      return
    }
    setMention((prev) => (prev && prev.start === hit.start && prev.caret === start && prev.query === hit.query ? prev : { ...hit, caret: start }))
  }

  useEffect(() => {
    if (!mention) return
    const hit = triggerAt(fieldText, mention.caret)
    if (!hit || hit.start !== mention.start || hit.query !== mention.query || hit.trigger !== mention.trigger) setMention(null)
  }, [fieldText, mention])

  const mentionQuery = mention?.trigger === '@' ? mention.query : null
  useEffect(() => {
    if (mentionQuery === null || !convId || !entry) {
      setFileHits({ q: '', files: [] })
      return
    }
    let live = true
    const id = setTimeout(() => {
      void getJson<{ files: string[] }>(`/api/conversations/${enc(convId)}/quickopen?q=${enc(mentionQuery)}`)
        .then((r) => live && setFileHits({ q: mentionQuery, files: (r.body?.files ?? []).slice(0, 8) }))
    }, 120)
    return () => {
      live = false
      clearTimeout(id)
    }
  }, [mentionQuery, convId, entry?.id])

  const filteredBots = useMemo(
    () => (mention?.trigger === '@' ? botsForPicker(mentionBots, mention.query) : []),
    [mention, mentionBots],
  )

  const filteredFiles = useMemo(() => {
    if (mention?.trigger !== '@' || fileHits.q !== mention.query) return []
    return fileHits.files
  }, [mention, fileHits])

  // "/" lists the commands (and, with showSkillsInSlashMenu, the skills as /skill:<name>); "$" lists the skills.
  const showSkillsInSlash = useSetting('showSkillsInSlashMenu') === true
  const skills = useSkills(convId ? { convId } : agentId ? { agentId, projectId } : null, mention?.trigger === '/' || mention?.trigger === '$')
  const slashItems = useMemo((): SlashItem[] => {
    if (!mention || mention.trigger === '@') return []
    const skillItems = skills.map((skill): SlashItem => ({ kind: 'skill', id: `skill:${skill.name}`, skill, label: mention.trigger === '$' ? `$${skill.name}` : `/skill:${skill.name}`,
      description: skill.description || t(`slash.scope.${skill.scope}`) }))
    if (mention.trigger === '$') return searchSlash(skillItems, mention.query.toLowerCase().replace(/^skill:/, ''))
    const canCompact = c?.session?.state === 'open' && !turn && !s?.caller?.guest
    const cmd = (command: SlashCommand, key: Key): SlashItem => ({ kind: 'command', id: `cmd:${command}`, command, label: `/${command}`, description: t(key) })
    const commands: SlashItem[] = [cmd('model', 'slash.model'), ...(convId ? [cmd('clear', 'slash.clear')] : []), ...(convId && canCompact ? [cmd('compact', 'slash.compact')] : []), cmd('usage-limits', 'slash.usage'),
      ...(convId ? [cmd('side', 'slash.side'), cmd('btw', 'slash.btw')] : [])]
    return searchSlash([...commands, ...(showSkillsInSlash ? skillItems : [])], mention.query)
  }, [mention, skills, showSkillsInSlash, convId, c?.session?.state, turn, s?.caller?.guest, t])

  const hasMentionTabs = mention?.trigger === '@' && filteredBots.length > 0 && filteredFiles.length > 0
  const activeTab = hasMentionTabs ? mentionTab : 'all'
  const shownBots = activeTab === 'files' ? [] : filteredBots
  const shownFiles = activeTab === 'bots' ? [] : filteredFiles

  const mentionItems = useMemo((): MentionItem[] => [
    ...slashItems.map((item): MentionItem => ({ kind: 'slash', key: item.id, insert: '', item })),
    ...shownBots.map((bot): MentionItem => ({ kind: 'bot', key: `bot:${bot.id}`, insert: bot.name, bot })),
    ...shownFiles.map((p): MentionItem => ({ kind: 'file', key: `file:${p}`, insert: p, path: p })),
  ], [slashItems, shownBots, shownFiles])

  const mentionOpen = mention !== null && mentionItems.length > 0
  const activeMentionIdx = mentionItems.length ? Math.min(mentionIdx, mentionItems.length - 1) : 0

  useEffect(() => {
    setMentionTab('all')
  }, [mention?.start, mention?.trigger])

  useEffect(() => {
    setMentionIdx(0)
  }, [mention?.start, mention?.query, mentionTab])

  useEffect(() => {
    if (!mentionOpen) return
    mentionPop.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [activeMentionIdx, mentionOpen])

  useLayoutEffect(() => {
    const ta = input.current
    if (!mentionOpen || !ta || !mention) return
    const pos = caretOffset(ta, mention.start)
    const popW = Math.min(340, Math.max(180, window.innerWidth - 32))
    const left = Math.max(0, Math.min(pos.left, Math.max(0, ta.clientWidth - popW)))
    const caretTop = Math.max(0, Math.min(pos.top, ta.offsetHeight))
    setMentionPos({ left, bottom: ta.offsetHeight - caretTop + 6 })
  }, [mentionOpen, mention?.start, mention?.query, fieldText])

  // A skill writes $<name> into the text; a command runs at once and leaves no text behind.
  const pickSlash = (item: SlashItem, m: MentionState) => {
    const next = applySlash(fieldText, m.start, m.caret, item.kind === 'skill' ? `$${item.skill.name} ` : item.command === 'side' || item.command === 'btw' ? `/${item.command} ` : '')
    if (asking) ask.setText(next.text)
    else put({ text: next.text })
    setMention(null)
    setDismissedStart(null)
    requestAnimationFrame(() => {
      const el = input.current
      if (!el) return
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
    })
    if (item.kind === 'skill' || item.command === 'side' || item.command === 'btw') return // the text stays: a question goes with it
    if (item.command === 'model') (input.current?.closest('.chat-foot') ?? document).querySelector<HTMLButtonElement>('[data-testid=model-chip]')?.click()
    else if (item.command === 'clear' && convId) void clearConversation(convId)
    else if (item.command === 'compact' && convId) void compact(convId, true)
    else if (item.command === 'usage-limits') location.hash = '#/uso'
  }

  const pickMention = (item: MentionItem) => {
    if (!mention) return
    if (item.kind === 'slash') return pickSlash(item.item, mention)
    const next = applyMention(fieldText, mention.start, mention.caret, item.insert)
    if (asking) ask.setText(next.text)
    else put({ text: next.text, ...(item.kind === 'bot' && { mentions: [...new Set([...(draft.mentions ?? []), item.bot.id])] }) })
    setMention(null)
    setDismissedStart(null)
    setFileHits({ q: '', files: [] })
    requestAnimationFrame(() => {
      const el = input.current
      if (!el) return
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
    })
  }

  // "Onde roda": a new draft in a Git project picks it; a conversation shows the place it got, locked.
  const [gitRev, setGitRev] = useState(0)
  const git = useProjectGit(convId ? (entry?.projectId ?? null) : projectId, gitRev)
  const defaultWhere = useSetting('defaultThreadEnvMode') === 'worktree' ? 'worktree' : 'project' // Avançado → onde as conversas novas rodam
  const where = draft.where ?? defaultWhere
  const folder = showPath(s?.projects.find((x) => x.id === projectId)?.folder ?? '')

  const askRef = useRef(ask)
  askRef.current = ask
  // The row being edited left the queue (it started, was stopped or its hold expired): the text stays as a new draft.
  useEffect(() => {
    if (!editing || saving.current || !c?.loaded || c.queue.some((q) => q.deliveryId === editing.deliveryId && q.state === 'queued')) return
    leave()
  }, [editing?.deliveryId, c?.loaded, c?.queue])

  /** The AI this message goes to opens while the person types. Not yet known after a leading "@"; a new worktree has no folder yet. */
  function openAhead(text: string) {
    const d = latest()
    const mentions = pruneMentions(text, d.mentions ?? [], mentionBots)
    const to = convId ?? d.convId
    if (!text.trim() || !to || !agentId || noProvider || turn || editing || (/^\s*@/.test(text) && !mentions.length)
      || (!convId && !!git && where === 'worktree')) return
    warm({ convId: to, agentId, ...(!convId && { newConv: { projectId } }), ...(planOn && { plan: true }), ...(mentions.length && { mentions }) })
  }

  // Sent while the app still looks for the AIs: it goes as soon as they are found, unless the text changed.
  const early = useRef<{ k: string; text: string; intent: SendIntent | 'restart' } | null>(null)
  useEffect(() => {
    const e = early.current
    if (!e || checking || (!noProvider && !agentId)) return
    early.current = null
    setNotice(null)
    if (e.k === k && latest().text === e.text) void submit(e.intent)
  }, [checking, noProvider, agentId, k])
  async function submit(asked: SendIntent | 'restart') {
    const intent = held ? 'queue' : asked // a steer would end the turn, and the question with it
    const d = latest()
    const cs = d.comments ?? []
    const text = withComments(d.text.trim(), cs, lang)
    if (noProvider && !checking && (connect || text || d.attachments.length)) return connect ? document.querySelector<HTMLElement>('[data-testid="connect-ai"]')?.focus() : void (location.hash = '#/configuracoes/provedores')
    if (checking && (text || d.attachments.length)) return early.current = { k, text: d.text, intent }, setNotice({ text: t('cmp.ai.checking') })
    if (lostFile) return setNotice({ text: t('cmp.uploadFailed') })
    if ((!text && !d.attachments.length) || uploading || noProvider || !agentId) return
    if (new TextEncoder().encode(text).length > MAX.textBytes) return setNotice({ text: t('error.too_long') })
    const plan = planOn
    const keep: Draft = { ...EMPTY, ...(d.plan !== undefined && { plan: d.plan }), ...(d.where && { where: d.where }) }
    drafts.flush()
    drafts.set(k, keep, false) // the stored draft stays until the store has the message; a new draft gets a new id
    setUps(convId ?? d.convId ?? '', () => NO_UPS)
    setNotice(null)
    setMention(null)
    setDismissedStart(null)
    focus()
    const target = convId ?? d.convId ?? crypto.randomUUID()
    if (!convId && plan && !drafts.has(target)) drafts.set(target, { ...EMPTY, plan: true }) // the new conversation keeps planning
    const worktree = !convId && !!git && !git.unborn && where === 'worktree'
    const side = convId && !cs.length ? parseSideCommand(d.text) : null
    if (convId && side) { // /side and /btw: the question goes to a copy of this conversation, shown beside it
      if (d.attachments.length) return drafts.set(k, d), setNotice({ text: t('side.textOnly') })
      const id = await sideChat(convId, agentId, side.prompt)
      if (!id) return drafts.set(k, d)
      if (!drafts.has(k)) drafts.set(k, keep)
      dispatchEvent(new CustomEvent(SIDE_OPEN, { detail: id }))
      return
    }
    try {
      const mentions = pruneMentions(d.text, d.mentions ?? [], mentionBots)
      await send({ convId: target, newConv: convId ? undefined : { projectId, ...(worktree && { worktree: true, ...(d.base && { base: d.base }), ...(d.fromOrigin !== undefined && { fromOrigin: d.fromOrigin }) }) }, agentId, text,
        attachments: d.attachments, ...(intent === 'restart' ? { mode: 'steer', restart: true } : intent !== 'send' && { mode: intent }), ...(plan && { plan: true }), ...(mentions.length && { mentions }) })
      if (convId) {
        if (!drafts.has(k)) drafts.set(k, keep) // the plan choice stays (on after a plan turn)
      } else if (!drafts.has(k)) drafts.remove(k)
    } catch {
      if (!drafts.has(k)) drafts.set(k, d)
      setNotice({ text: t('error.fallback') })
    }
  }

  function halt() { // Parar from the composer, once per turn even on a double click
    if (!turn || stopped.current === turn.id || turn.state === 'stopping') return
    stopped.current = turn.id
    void stop(turn.id).then((r) => r === null && (stopped.current = null)) // no answer: let the person try again
    focus()
  }

  // --- queue edit: the row's text in the field, its lane held until Salvar / Cancelar ---
  /** The row already left the queue: the edited text stays as a new draft, after what the field had before Editar. */
  const leave = () => {
    const cur = latest()
    if (!cur.editing) return
    const exit = queuedEditExit({ original: cur.editing.original ?? '', text: cur.text, before: cur.editing.before })
    put({ text: exit.text, editing: undefined })
    if (exit.kind === 'kept') toast({ key: 'queue.started' })
  }
  async function editQueued(row: QueueRow) {
    if (queuedEditBlocked(asking)) return void toast({ key: 'queue.editBlocked' })
    const cur = latest()
    if (cur.editing) void editRow(cur.editing.deliveryId, { editing: false })
    const before = cur.editing ? cur.editing.before : cur.text
    put({ text: row.text, editing: { deliveryId: row.q.deliveryId, before, original: row.text } })
    focus()
    const r = await editRow(row.q.deliveryId, { editing: true })
    if (r?.ok) return
    if (r?.code === 'not_queued') return leave()
    put({ text: before, editing: undefined })
    failed(r)
  }
  async function saveEdit() {
    const e = latest().editing
    if (!e || saving.current) return
    saving.current = true // the row may start before the ack arrives: that is this save landing, not the row leaving
    const r = await editRow(e.deliveryId, { text: latest().text.trim() }).finally(() => { saving.current = false })
    if (latest().editing !== e) return // the edit was cancelled or begun again meanwhile: leave the newer state alone
    if (r?.ok) put({ text: e.before, editing: undefined })
    else if (r?.code === 'not_queued') leave()
    else failed(r)
    focus()
  }
  function cancelEdit() {
    const e = latest().editing
    if (!e) return
    void editRow(e.deliveryId, { editing: false })
    put({ text: e.before, editing: undefined })
    focus()
  }

  function addFiles(list: File[], folders = 0) {
    if (list.length && guest) return setNotice({ text: t('error.guest_no_files') })
    if ((!list.length && !folders) || editing) return // a queued row's edit changes its text only
    if (asking && ask.form) return setNotice({ text: t('ask.noFiles') })
    const toAsk = asking
    const held = [...atts, ...ups.filter((u) => !u.error)]
    if (folders) return setNotice({ text: t('cmp.folder') })
    // Files over their limit are left out (named in the notice). No count or total limit.
    const { take, big } = splitBig(list)
    const named = (img: boolean) => big.filter((f) => isImageFile(f.name, f.type) === img).map((f) => f.name).join(', ')
    if (big.length) setNotice({ text: [named(true) && t('cmp.imageTooBig', { name: named(true) }), named(false) && t('cmp.tooBig', { name: named(false) })].filter(Boolean).join(' ') })
    if (!take.length) return
    if (!convId) put({})
    const target = convId ?? latest().convId!
    for (const f of take) {
      const u: Up = { id: crypto.randomUUID(), name: f.name, size: f.size, mime: f.type, progress: 0, ac: new AbortController() }
      const patch = (x: Partial<Up> | null) => setUps(target, (l) => (x ? l.map((y) => (y.id === u.id ? { ...y, ...x } : y)) : l.filter((y) => y.id !== u.id)))
      let doneId: string | null = null
      let readingLocal = false
      if (isImageFile(f.name, f.type)) {
        readingLocal = true
        void thumbDataUrl(f).then((url) => {
          readingLocal = false
          if (doneId) {
            previewPending.delete(doneId)
            rememberPreview(doneId, url)
          } else if (url) {
            rememberPreview(u.id, url)
            patch({ preview: url })
          }
        })
      }
      setUps(target, (l) => [...l, u])
      upload(target, f, { draft: !convId, signal: u.ac.signal, onProgress: (progress: number) => patch({ progress }) }).then(
        (att) => {
          doneId = att.id
          const prev = previewCache.get(u.id)
          if (prev) {
            rememberPreview(att.id, prev)
            previewCache.delete(u.id)
          } else if (readingLocal) {
            previewPending.add(att.id)
          }
          patch(null)
          if (toAsk) return askRef.current.setFiles((l) => [...l, att]) // a question answer's files
          drafts.attach(target, att, !convId)
        },
        (e: Error) => {
          previewCache.delete(u.id)
          patch(u.ac.signal.aborted ? null : { error: t(e.message === 'disk_full' ? 'cmp.diskFull' : 'cmp.uploadFailed') })
        },
      )
    }
  }
  const dropAtt = (a: AttachmentView) => (asking ? ask.setFiles((l) => l.filter((x) => x.id !== a.id)) : put({ attachments: latest().attachments.filter((x) => x.id !== a.id) }))
  const dropComment = (x: DraftComment) => (removeComment(k, x.id), focus())

  // SnapShots: accept captured screenshots into the focused conversation's composer.
  const snapAcceptRef = useRef<(file: File) => void>(() => {})
  snapAcceptRef.current = (file: File) => {
    addFiles([file])
    focus()
  }
  useEffect(() => {
    const off = registerSnapShotReceiver({
      id: k,
      isFocused: () => {
        const el = input.current
        if (!el) return false
        if (document.activeElement === el) return true
        return !!el.closest('.chat[data-active]')
      },
      accept: (capture) => {
        const file = dataUrlToFile(capture.dataUrl, capture.name, capture.mimeType)
        snapAcceptRef.current(file)
      },
    })
    return () => {
      off()
    }
  }, [k])

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget
    shiftHeld.current = e.shiftKey
    if (mentionOpen && mention) {
      const composing = e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229
      if (e.key === 'ArrowDown' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        setMentionIdx((n) => (n + 1) % mentionItems.length)
        return
      }
      if (e.key === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        setMentionIdx((n) => (n - 1 + mentionItems.length) % mentionItems.length)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !composing && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const chosenItem = mentionItems[activeMentionIdx]
        if (chosenItem) {
          e.preventDefault()
          pickMention(chosenItem)
          return
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setDismissedStart(mention.start)
        setMention(null)
        return
      }
    }
    if (ask.open && ask.q) { // 1-9 pick an option (empty field, no IME; the card open)
      const n = optionKey(e.nativeEvent, !el.value)
      if (n && n <= ask.q.options.length) return e.preventDefault(), ask.pick(n - 1)
    }
    if (e.key === 'Tab' && offered && !el.value && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !(e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)) {
      e.preventDefault()
      put({ text: offered })
      return setSuggestion(null)
    }
    const intent = sendIntent(e.nativeEvent, { busy, enter: enterMode, shortcut: parseSendShortcut(getClientSetting('sendShortcut')), multiline: el.value.includes('\n') })
    if (intent) {
      e.preventDefault()
      return void (asking ? answer() : editing ? saveEdit() : submit(intent))
    }
    if (e.key === 'Enter' && e.altKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end')
      return asking ? ask.setText(el.value) : put({ text: el.value })
    }
    if (matchChord(e.nativeEvent, chords.editQueued) && !asking && !editing) {
      const row = queued.at(-1)
      if (row) {
        e.preventDefault()
        void editQueued(row)
        return
      }
    }
    if (e.key === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !el.value && el.selectionStart === 0 && !asking && !editing) {
      const row = queued.at(-1) // the last queued message first, then the E2 recall
      if (row) return e.preventDefault(), void editQueued(row)
      const last = c?.pending.at(-1)?.text ?? lastTyped((convId && appNow().convs[convId]?.messages) || [], guest?.name ?? null)
      if (last) e.preventDefault(), put(refill(latest(), last)) // its line comments come back as chips
    }
  }
  const onEsc = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return
    if (editing && e.target === input.current) e.preventDefault(), cancelEdit()
  }
  const onPaste = (e: ClipboardEvent) => {
    const list = [...e.clipboardData.files]
    if (list.length) return e.preventDefault(), addFiles(list)
    const text = e.clipboardData.getData('text/plain')
    const el = e.target as HTMLTextAreaElement
    const kept = el.value.slice(0, el.selectionStart) + el.value.slice(el.selectionEnd)
    // An API connection has no tools to open a file with: its text stays in the message.
    if (editing || (convId ? entry?.provider ?? convAgent?.provider : chosen?.provider) === 'openai' || !pasteAsFile(text, kept, shiftHeld.current)) return
    e.preventDefault()
    const used = new Set([...atts, ...ups].map((f) => f.name))
    let name = `${t('cmp.pastedName')}.txt`
    for (let n = 2; used.has(name); n++) name = `${t('cmp.pastedName')}-${n}.txt`
    addFiles([new File([text], name, { type: 'text/plain' })])
  }
  const onDrag = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    if (e.type === 'dragleave') setDrag(e.currentTarget.contains(e.relatedTarget as Node))
    else setDrag(true)
  }
  const onDrop = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    setDrag(false)
    const folders = [...e.dataTransfer.items].filter((i) => i.webkitGetAsEntry?.()?.isDirectory).length
    addFiles([...e.dataTransfer.files], folders)
  }

  /** Enter with the card collapsed answers too: a middle part opens the card on the next one, the last sends. */
  function answer() {
    if (!ask.open && !ask.isLast) ask.collapse(false)
    ask.next()
  }

  const waiting = !!turn && Object.values(c?.attention ?? {}).some((a) => a.turnId === turn.id && a.state === 'pending')
  // Which way "Guiar agora" goes, mirroring the engine's route() with what the snapshot shows.
  const steerRoute = (): keyof typeof STEER_TITLE => {
    if (!turn || turn.state !== 'running' || turn.kind === 'compact') return 'soon'
    if (draft.attachments.length) return 'attach'
    if (planOn !== turn.plan) return 'restart'
    const tool = (c?.tools[turn.id] ?? []).some((x) => x.state === 'running')
    return caps?.steer === 'native' || (caps?.steer === 'tool' && tool && !waiting) ? 'native' : 'restart'
  }
  const steerTitle = () => t(STEER_TITLE[steerRoute()], { agent: agentName })

  const mod = isMac() ? '⌘' : 'Ctrl'
  const steerKey = enterMode === 'steer' ? 'Enter' : `${mod}+Enter`
  const queueKey = enterMode === 'steer' ? `${mod}+Enter` : 'Enter'
  const blocked = empty || uploading || lostFile || noProvider || !agentId
  const refine = planOn && !!lastTurn?.plan
  const sendTitle = noProvider ? t(checking ? 'cmp.ai.checking' : 'cmp.noProvider') : empty ? t('chat.sendEmpty') : uploading ? t('cmp.waitUploads') : lostFile ? t('cmp.uploadFailed') : refine ? t('planc.refine') : t('common.send')
  const [, readingRest = ''] = t('voice.reading', {}).split('{agent}')
  const said = notice?.text ?? ''
  const stage = useStage()
  // Labs → "Sugestões de prompt": when a turn ends and the box is empty, the predicted next message waits as the placeholder; Tab takes it.
  const suggestOn = useSetting('promptSuggestionsEnabled') === true
  const [suggestion, setSuggestion] = useState<{ conv: string; text: string } | null>(null)
  const wasBusy = useRef(busy)
  useEffect(() => {
    const ended = wasBusy.current && !busy
    wasBusy.current = busy
    if (busy) return setSuggestion(null)
    if (!ended || !suggestOn || !convId || latest().text) return
    const conv = convId
    void postJson<{ text: string }>(`/api/conversations/${enc(conv)}/suggest`).then((r) => r.body && setSuggestion({ conv, text: r.body.text }))
  }, [busy])
  const offered = suggestion && suggestion.conv === convId && suggestOn && !asking && !fieldText ? suggestion.text : null
  const placeholder = offered ? offered : asking ? t(ask.open ? 'ask.free' : 'ask.freeShut') : busy ? t('steer.placeholder') : refine ? t('plan.refineHint') : planOn ? t('planc.placeholder')
    : channelName ? t('cmp.placeholderTo', { agent: `#${channelName}` }) : convAgent ? t('cmp.placeholderTo', { agent: convTeam?.member?.name || convAgent.name }) : t('chat.placeholder')
  // The context strip under the field: always for a new draft in a project, and for a started conversation when the person keeps it.
  const keepStrip = useSetting('persistComposerContextStrip') === true
  const showChip = convId ? !!(entry?.worktree || git) : !!git
  const stripOn = convId ? !!entry?.projectId : !!projectId // a started conversation's strip shows itself only with a git folder (or when kept)
  const chipInStrip = stripOn && showChip && (convId ? keepStrip : !!git)
  const stripDraft = !convId && git && projectId
    ? { git, projectId, where, folder, base: draft.base, fromOrigin: draft.fromOrigin, onWhere: (w: 'project' | 'worktree') => put({ where: w === 'project' ? undefined : w, base: undefined }),
      onBase: (b: string | undefined) => put({ base: b }), onFromOrigin: (v: boolean) => put({ fromOrigin: v }), onChanged: () => setGitRev((n) => n + 1) }
    : undefined
  const stopAsk = asking && ask.isLast && !ask.canSend && !!turn
  const sendItems = () => { // the send menu, built while it is open
    const route = steerRoute()
    const steerItem = ['steer', t('steer.now'), steerKey, t(route === 'native' ? 'steer.menuNative' : route === 'soon' ? 'steer.menuSoon' : 'steer.menuRestart', { agent: agentName })] as const
    const queueItem = ['queue', t('queue.enqueue'), queueKey, t('queue.menuDesc', { agent: agentName })] as const
    const restartItem = ['restart', t('steer.restart'), '', t('steer.restartDesc')] as const
    return enterMode === 'queue' ? [queueItem, steerItem, restartItem] as const : [steerItem, queueItem, restartItem] as const
  }


  return (
    <div className="cmp" onKeyDown={onEsc}>
      {reading && reading.convId === convId && (
        <div className="cmp-reading" data-testid="reading-bar" onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), stopReading())}>
          <Avatar name={reading.agentName} color={reading.color} size={16} />
          <span>
            <span className="cmp-reading-name" style={{ color: `var(--agent-${reading.color})` }}>{reading.agentName}</span>
            <span className="cmp-reading-rest">{readingRest}</span>
          </span>
          <div className="cmp-reading-speeds" role="group" aria-label={t('voice.readSpeed')} data-testid="reading-speed">
            {READ_SPEEDS.map((spd) => (
              <button
                key={spd}
                type="button"
                className="cmp-reading-spd"
                aria-pressed={prefs.readSpeed === spd}
                onClick={() => changeReadSpeed(spd)}
              >
                {formatReadSpeed(spd, prefs.lang)}
              </button>
            ))}
          </div>
          <button type="button" className="cmp-reading-stop" data-testid="reading-pause" aria-pressed={!!reading.paused} onClick={togglePauseReading}>
            {t(reading.paused ? 'voice.resume' : 'voice.pause')}
          </button>
          <button type="button" className="cmp-reading-stop" data-testid="reading-stop" onClick={stopReading}>{t('voice.stop')}</button>
        </div>
      )}
      {convId && <TaskAsks convId={convId} />}
      {convId && <ActivityBand convId={convId} />}
      {convId && <NoAiPrompt convId={convId} />}
      {(providerId === 'claude' || providerId === 'opencode' || (providerId === 'gemini' && convId)) && !offline && <FolderTrustCard key={providerId} convId={convId} projectId={convId ? null : projectId} provider={providerId} busy={busy} />}
      {convId && (
        <QueueTray convId={convId} agent={agentName} provider={inUse ? PROVIDER_NAMES[inUse] : ''}
          editingId={editing?.deliveryId ?? null} onEdit={(r) => void editQueued(r)} onDone={focus} />
      )}
      <span className="tl-sr" role="status">{said}</span>
      <div className="cmp-box">
        <ComposerBanners
          key={convId}
          ready={!!s && !offline}
          offline={offline}
          hideGlobalBanners={hideGlobalBanners}
          convId={convId}
          convAgent={convAgent}
          providerId={providerId}
          convAccountId={resolvedConvTarget?.accountId ?? null}
          draftFallback={draftFallback}
          projectId={convId ? (entry?.projectId ?? null) : projectId}
          agentId={agentId}
          rests={s?.providers.flatMap((p) => p.rests) ?? []}
          notice={notice}
          onDismissNotice={() => setNotice(null)}
          secret={secret === null ? null : {
            send: () => input.current?.form?.requestSubmit(),
            dismiss: () => (askedKeys.add(secret), closedSecret((n) => n + 1), focus()),
          }}
        />
        <form className="composer" data-asking={ask.open && ask.q ? '' : undefined} data-busy={busy || undefined} onSubmit={(e) => (e.preventDefault(), void (asking ? answer() : editing ? saveEdit() : submit(defaultSendIntent(busy, enterMode))))}
          onDragEnter={onDrag} onDragOver={onDrag} onDragLeave={onDrag} onDrop={onDrop}>
        {ask.a && <Questions ask={ask} />}
        {busy && turn && (
          <div className="cmp-steer-bar" data-testid="steer-bar" data-stopping={turn.state === 'stopping' || undefined} data-waiting={waiting || undefined}>
            <span className="cmp-steer-dot" aria-hidden="true" />
            <span className="cmp-steer-status">
              {t(turn.state === 'stopping' ? 'steer.barStopping' : waiting ? 'tl.waitingYou' : 'steer.barRunning')}
            </span>
            <button
              type="button"
              className="cmp-steer-stop"
              data-testid="steer-interrupt"
              disabled={turn.state === 'stopping'}
              onClick={halt}
            >
              <StopIcon size={11} />
              <span>{t('steer.barInterrupt')}</span>
            </button>
          </div>
        )}
        {editing && (
          <div className="cmp-editing" data-testid="queue-editing">
            <PencilIcon size={14} />
            <span>{t('queue.editing')}</span>
            <span className="cmp-gap" />
            <button type="button" className="link-btn" onClick={cancelEdit}>{t('common.cancel')}</button>
            <button type="button" className="btn primary cmp-save" onClick={() => void saveEdit()}>{t('common.save')}</button>
          </div>
        )}
        {(atts.length > 0 || ups.length > 0 || comments.length > 0) && (
          <div className="cmp-chips">
            {comments.map((x) => {
              const label = `${x.path.split('/').at(-1)} ${lineLabel(x.from, x.to)}`
              return (
                <span className="cmp-cmt" data-testid="comment-chip" key={x.id}>
                  <button type="button" className="cmp-cmt-open" title={t('cmt.open', { where: `${x.path} ${lineLabel(x.from, x.to)}` })}
                    onClick={() => convId && openChanges(convId, { path: x.path, line: x.from, turnId: x.turnId })}>
                    <CommentIcon size={14} />
                    <span className="cmp-cmt-name">{x.path.split('/').at(-1)}</span> <span className="cmp-cmt-lines">{lineLabel(x.from, x.to)}</span>
                  </button>
                  <button type="button" className="cmp-cmt-x" aria-label={`${t('cmt.remove')}: ${label}`} title={t('cmt.remove')} onClick={() => dropComment(x)}>
                    <XIcon size={12} />
                  </button>
                </span>
              )
            })}
            {atts.map((a) => (
              <AttachmentTile key={a.id} file={a} onRemove={() => dropAtt(a)} onOpen={(src) => setViewing({ src, id: a.id, name: a.name })} />
            ))}
            {ups.map((u) => (
              <AttachmentTile
                key={u.id}
                file={u}
                preview={u.preview}
                progress={u.error ? undefined : u.progress}
                error={u.error}
                onRemove={() => (u.error ? setUps(convId ?? draft.convId ?? '', (l) => l.filter((y) => y !== u)) : u.ac.abort())}
              />
            ))}
          </div>
        )}
        <div className={ask.open && ask.q ? 'cmp-input-wrap cmp-input-ask' : 'cmp-input-wrap'}>
          {mentionOpen && (
            <div
              ref={mentionPop}
              className="mention-pop"
              data-testid="mention-pop"
              role="listbox"
              aria-label={mention?.trigger === '@' ? t('mention.label') : t('slash.label')}
              style={{ left: `${mentionPos.left}px`, bottom: `${mentionPos.bottom}px` }}
            >
              {hasMentionTabs && (
                <div className="mention-tabs" role="group" aria-label={t('mention.label')}>
                  {(['all', 'bots', 'files'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      className="mention-tab"
                      aria-pressed={activeTab === tab}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setMentionTab(tab)}
                    >
                      {t(tab === 'all' ? 'mention.tabAll' : tab === 'bots' ? 'mention.bots' : 'mention.files')}
                    </button>
                  ))}
                </div>
              )}
              {slashItems.map((it, idx) => (
                <button key={it.id} type="button" role="option" className="mention-row slash-row" data-testid={`slash-${it.id}`} aria-selected={idx === activeMentionIdx}
                  onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setMentionIdx(idx)} onClick={() => pickMention(mentionItems[idx]!)}>
                  <span className="mention-name">{it.kind === 'skill' && mention?.trigger === '/' ? <><span className="slash-prefix">/skill:</span>{it.skill.name}</> : it.label}</span>
                  <span className="mention-meta">{it.description}</span>
                  {it.kind === 'skill' && <span className="slash-badge">{t(`slash.scope.${it.skill.scope}`)}</span>}
                </button>
              ))}
              {shownBots.length > 0 && (
                <>
                  <div className="mention-group" role="presentation">
                    <span>{t('mention.bots')}</span>
                    <span className="mention-group-n">{shownBots.length}</span>
                  </div>
                  {shownBots.map((bot, idx) => {
                    const item = mentionItems[idx]
                    if (!item) return null
                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="option"
                        className="mention-row"
                        data-testid={`mention-bot-${bot.id}`}
                        aria-selected={idx === activeMentionIdx}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setMentionIdx(idx)}
                        onClick={() => pickMention(item)}
                      >
                        <BotAvatar shape={bot.shape} color={bot.color} size={20} expr={bot.expr} hat={bot.isLeader} />
                        <span className="mention-name">{bot.name}</span>
                        <span className="mention-meta">{bot.role}</span>
                      </button>
                    )
                  })}
                </>
              )}
              {shownFiles.length > 0 && (
                <>
                  <div className="mention-group" role="presentation">
                    <span>{t('mention.files')}</span>
                    <span className="mention-group-n">{shownFiles.length}</span>
                  </div>
                  {shownFiles.map((p, fIdx) => {
                    const idx = shownBots.length + fIdx
                    const item = mentionItems[idx]
                    if (!item) return null
                    const cut = p.lastIndexOf('/')
                    const fileName = p.slice(cut + 1)
                    const dir = cut > 0 ? p.slice(0, cut) : ''
                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="option"
                        className="mention-row"
                        title={p}
                        aria-selected={idx === activeMentionIdx}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setMentionIdx(idx)}
                        onClick={() => pickMention(item)}
                      >
                        <span className={`mention-file-icon kind-${fileKind(p)}`} aria-hidden="true">
                          <FileIcon size={13} />
                        </span>
                        <span className="mention-name">{fileName}</span>
                        {dir && <span className="mention-meta">{dir}</span>}
                      </button>
                    )
                  })}
                </>
              )}
              <div className="mention-foot" aria-hidden="true">{t('mention.hint')}</div>
            </div>
          )}
          {ask.open && ask.q && <span className="cmp-input-icon" aria-hidden="true"><PencilIcon size={14} /></span>}
          <textarea ref={input} rows={1} autoFocus data-testid="composer-input" data-conv={convId ?? undefined} value={fieldText} placeholder={placeholder} aria-label={placeholder}
            readOnly={asking && ask.review}
            onChange={(e) => {
              const val = e.target.value
              if (asking) ask.setText(val)
              else (typedAt.current = Date.now()), put({ text: val }), openAhead(val)
              syncMention(val, e.target.selectionStart, e.target.selectionEnd)
            }}
            onKeyDown={onKey}
            onKeyUp={(e) => {
              if (['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) return
              syncMention(e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd)
            }}
            onClick={(e) => syncMention(e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd)}
            onBlur={(e: FocusEvent<HTMLTextAreaElement>) => {
              if (held && !e.currentTarget.form?.contains(e.relatedTarget as Node | null)) recheck((n) => n + 1) // not on the way to Enviar
              if (mentionPop.current?.contains(e.relatedTarget as Node | null)) return
              setMention(null)
            }}
            onPaste={onPaste} />
        </div>
        <div className="composer-row">
          {!guest && <button type="button" className="icon-btn" data-testid="attach" aria-label={t('cmp.attach')} title={t('cmp.attach')} aria-disabled={!!editing || undefined}
            onClick={() => !editing && files.current?.click()}>
            <PaperclipIcon size={18} />
          </button>}
          <input ref={files} type="file" multiple hidden onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ''))} />
          {/* AI, model, and access level sit in one toolbar chip; model/provider changes update conversation.model, never agent_id. */}
          {convId && convAgent ? (() => {
            const isRoutine = !!s?.routines?.some((r) => r.conversationId === convId)
            const { ais: convAis, activeId: activePickerId } = conversationRail({
              convAgent, options, convProvider: entry?.provider, providerName: (p) => PROVIDER_NAMES[p],
              isBot: (a) => !!parsePersona(a?.persona),
            })
            const switchConvAi = async (nextId: string): Promise<string | null> => {
              const target = convAis.find((a) => a.id === nextId)
              if (!target) return 'not_found'
              const r = await command('conversation.model', { conversationId: convId, ...aiSwitchSelection(target, convAgent) })
              return r?.ok ? null : (r?.code ?? 'offline')
            }
            // Like production (Claude/Codex switch via handoff): a started chat can change AI; the next turn gets the history.
            const providerLocked = aiSwitchBlockReason({ started: true, currentProvider: convAgent.provider, nextProvider: convAgent.provider, channel: !!channel, routine: isRoutine }) !== null
            return (
              <ModelPicker
                ais={convAis}
                activeId={activePickerId}
                projectId={entry?.projectId ?? null}
                sessionModel={c?.session?.model}
                convId={convId}
                convModel={entry?.model}
                convProvider={entry?.provider}
                convAccountId={entry?.accountId}
                teamNode={channelNode(entry?.channel)}
                locked={providerLocked}
                onPickAi={!providerLocked ? switchConvAi : undefined}
              />
            )
          })() : !convId && chosen ? (
            <ModelPicker
              ais={options}
              activeId={chosen.id}
              projectId={projectId}
              locked={false}
              onPickAi={(id) => put({ agentId: id })}
            />
          ) : null}
          {!chipInStrip && showChip && <WhereChip convId={convId} entry={entry} draft={stripDraft} focus={focus} />}
          {caps?.plan && (
            <button type="button" className="cmp-pillbtn cmp-plan" data-testid="plan-toggle" aria-pressed={planOn} aria-label={t('planc.label')} title={t('planc.title')}
              onClick={() => (put({ plan: !planOn }), focus())}>
              <PlanIcon size={14} /><span className="cmp-pill-label" aria-hidden="true">{t('planc.label')}</span>
            </button>
          )}
          <span className="cmp-gap" />
          {busy && !empty && <span className="cmp-steer-hint" data-testid="steer-hint">{t(enterMode === 'steer' ? 'steer.hint' : 'steer.hintSwap', { mod })}</span>}
          {busy && !empty && (enterMode === 'queue' ? (
            <button type="button" className="cmp-enqueue" data-testid="steer-now" aria-label={t('steer.label', { key: steerKey })} title={blocked ? sendTitle : steerTitle()}
              aria-disabled={blocked} onClick={() => void submit('steer')}>
              <SteerIcon size={14} />
              <span className="cmp-pill-label">{t('steer.now')}</span>
              <span className="keys" aria-hidden="true"><kbd>{mod}</kbd><kbd>⏎</kbd></span>
            </button>
          ) : (
            <button type="button" className="cmp-enqueue" data-testid="enqueue" aria-label={t('queue.enqueueLabel', { key: queueKey })} title={t('queue.enqueueLabel', { key: queueKey })}
              aria-disabled={blocked} onClick={() => void submit('queue')}>
              <RoutinesIcon size={14} />
              <span className="cmp-pill-label">{t('queue.enqueue')}</span>
              <span className="keys" aria-hidden="true"><kbd>{mod}</kbd><kbd>⏎</kbd></span>
            </button>
          ))}
          {(busy && empty) || stopAsk ? ( // Parar also closes a question that has nothing to send
            <button type="button" className="send cmp-stop" data-testid="stop-composer" aria-label={t('steer.stop', { agent: atWork })}
              title={t('steer.stop', { agent: atWork })} aria-disabled={turn?.state === 'stopping'} onClick={halt}>
              <span className="cmp-stop-sq" />
            </button>
          ) : busy ? (
            <>
              <button className="send" type="submit" data-testid="send" data-stage={stage.variant ?? undefined} aria-disabled={blocked}
                aria-label={enterMode === 'queue' ? t('queue.enqueueLabel', { key: queueKey }) : t('steer.label', { key: steerKey })}
                title={blocked ? sendTitle : enterMode === 'queue' ? t('queue.menuDesc', { agent: agentName }) : steerTitle()}>
                {stage.variant && <span className="stage-btn-art"><StageArt variant={stage.variant} compact /></span>}
                {enterMode === 'queue' ? <ArrowUpIcon size={16} /> : <SteerIcon size={16} />}
              </button>
              <Pop className="cmp-more" testid="send-menu" label={t('steer.more')} up width={300} button={<ChevronDownIcon size={12} />}>
                {(close) => (
                  <div className="menu cmp-send" role="menu" aria-label={t('steer.more')}>
                    {sendItems().map(([id, label, key, desc]) => (
                      <button key={id} type="button" className="menu-item cmp-send-item" role="menuitem" data-testid={`send-menu-${id}`} aria-disabled={blocked}
                        onClick={() => !blocked && (close(), void submit(id), focus())}>
                        <span className="cmp-send-label">{label}</span>
                        {key && <kbd>{key}</kbd>}
                        <span className="cmp-send-desc">{desc}</span>
                      </button>
                    ))}
                  </div>
                )}
              </Pop>
            </>
          ) : (
            <button className="send" type="submit" data-testid="send" data-stage={stage.variant ?? undefined} aria-disabled={asking ? !ask.canSend && ask.isLast : editing ? empty : blocked}
              aria-label={asking ? (ask.isLast ? t(ask.n > 1 ? 'ask.sendAll' : 'ask.sendOne') : t('ask.next')) : editing ? t('common.save') : t('common.send')}
              title={asking || editing ? undefined : sendTitle}>
              {stage.variant && <span className="stage-btn-art"><StageArt variant={stage.variant} compact /></span>}
              <ArrowUpIcon size={16} />
            </button>
          )}
        </div>
        {drag && <div className="cmp-drop" data-testid="drop-overlay">{t('cmp.dropHere')}</div>}
      </form>
      </div>
      {stripOn && <ContextStrip convId={convId} entry={entry} busy={busy} draft={stripDraft} chip={chipInStrip} keep={keepStrip} focus={focus} onTerminal={onTerminal} />}
      {connect && s && <ConnectAi s={s} />}
      {guest && !convId && !options.length && <p className="muted" role="status" data-testid="guest-no-ai">{t('share.guestNoAi')}</p>}
      {viewing && <ImageDialog thumb={viewing.src} load={() => loadAttachmentImage(viewing.id)} name={viewing.name} onClose={() => setViewing(null)} />}
    </div>
  )
}
