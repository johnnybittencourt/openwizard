// Conversation action menu (sidebar hover "...", right-click context menu, and header "..."),
// plus its confirm-delete, make-project, and rename dialogs.
import { createPortal } from 'react-dom'
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import type { ConversationEntry, RoutineView } from '../../shared/views.js'
import { snoozeChoices } from '../../shared/snooze.js'
import { effectiveSettled, effectiveSnoozed } from '../../shared/threadState.js'
import { CheckIcon, ChevronRightIcon } from './icons.js'
import { Head, Modal } from './CommitDialog.js'
import { useT } from './i18n.js'
import { usePrefs } from './prefs.js'
import { useSetting } from './settingsStore.js'
import { formatClock } from './timeFormat.js'
import { errorKey } from './status.js'
import { makeProject, moveConversationProject, renameConversation, useEngineState } from './store.js'
import { snoozeConversation } from './store.js'

export type ConvMenuAction =
  | 'find'
  | 'open-beside'
  | 'new-thread-on-branch'
  | 'pin'
  | 'settle'
  | 'unsettle'
  | 'snooze'
  | 'snooze-custom'
  | 'unsnooze'
  | 'rename'
  | 'regenerate-title'
  | 'unread'
  | 'notepad'
  | 'create-skill'
  | 'filter-by-project'
  | 'make-project'
  | 'auto-settle:enabled'
  | 'auto-settle:disabled'
  | 'copy-path'
  | 'copy-branch'
  | 'copy-thread'
  | 'copy-id'
  | 'project-settings'
  | 'archive'
  | 'clear'
  | 'delete'

export type BulkConvMenuAction =
  | 'bulk-pin'
  | 'bulk-unpin'
  | 'bulk-settle'
  | 'bulk-regenerate-title'
  | 'bulk-archive'

export type ConvMenuItem = {
  id: ConvMenuAction
  labelKey: Key
  testid: string
  danger?: boolean
  disabled?: boolean
  hintKey?: Key
}

export type ConvMenuGroup = readonly ConvMenuItem[]

const ACTIVE_TURNS = new Set(['starting', 'running', 'stopping'])

export function isConvBusy(entry: ConversationEntry): boolean {
  return !!entry.activeTurn && ACTIVE_TURNS.has(entry.activeTurn.state)
}

/** Pure menu structure in production's order and groups: Nav & State | Rename & Tools | Copy & Project | Archive & Delete. */
export function buildConvMenuGroups(
  entry: ConversationEntry,
  opts: { showClear?: boolean; canOpenBeside?: boolean; isSettled?: boolean; isProjectFiltered?: boolean } = {},
): readonly ConvMenuGroup[] {
  const busy = isConvBusy(entry)
  const navStateGroup: ConvMenuItem[] = [
    { id: 'find', labelKey: 'conv.menu.find', testid: 'conv-menu-find' },
    { id: 'open-beside', labelKey: 'conv.menu.openBeside', testid: 'conv-menu-split', disabled: opts.canOpenBeside === false },
    ...(entry.worktree?.branch
      ? [{ id: 'new-thread-on-branch' as const, labelKey: 'conv.menu.newOnBranch' as const, testid: 'conv-menu-new-thread-on-branch' }]
      : []),
    {
      id: 'pin',
      labelKey: entry.pinnedAt != null ? 'conv.menu.unpin' : 'conv.menu.pin',
      testid: 'conv-menu-pin',
    },
    opts.isSettled
      ? { id: 'unsettle', labelKey: 'conv.menu.unsettle', testid: 'conv-menu-unsettle' }
      : { id: 'settle', labelKey: 'conv.menu.settle', testid: 'conv-menu-settle', disabled: busy },
    ...(effectiveSnoozed(entry, Date.now()) ? [{ id: 'unsnooze' as const, labelKey: 'conv.menu.unsnooze' as const, testid: 'conv-menu-unsnooze' }] : []),
  ]
  const toolsGroup: ConvMenuItem[] = [
    { id: 'rename', labelKey: 'conv.menu.rename', testid: 'conv-menu-rename' },
    {
      id: 'regenerate-title',
      labelKey: entry.titlePending ? 'conv.menu.regeneratingTitle' : 'conv.menu.regenerateTitle',
      testid: 'conv-menu-regenerate-title',
      disabled: entry.titlePending === true,
    },
    { id: 'unread', labelKey: 'conv.menu.markUnread', testid: 'conv-menu-unread' },
    { id: 'notepad', labelKey: 'conv.menu.notepad', testid: 'conv-menu-notepad' },
    { id: 'create-skill', labelKey: 'conv.menu.createSkill', testid: 'conv-create-skill' },
    ...(entry.projectId
      ? [{
          id: 'filter-by-project' as const,
          labelKey: (opts.isProjectFiltered ? 'conv.menu.showAllProjects' : 'conv.menu.filterByProject') as Key,
          testid: 'conv-menu-filter-by-project',
        }]
      : [{ id: 'make-project' as const, labelKey: 'conv.menu.makeProject' as const, testid: 'conv-menu-project', disabled: busy }]),
  ]
  const projectGroup: ConvMenuItem[] = [
    ...(entry.projectId
      ? [{ id: 'project-settings' as const, labelKey: 'conv.menu.projectSettings' as const, testid: 'conv-menu-project-settings' }]
      : []),
  ]
  const dangerGroup: ConvMenuItem[] = [
    { id: 'archive', labelKey: 'conv.menu.archive', testid: 'conv-menu-archive', disabled: busy, ...(busy && { hintKey: 'side.archiveBusy' as const }) },
    ...(opts.showClear
      ? [{ id: 'clear' as const, labelKey: 'hdr.clear' as const, testid: 'conv-menu-clear', danger: true, disabled: busy }]
      : []),
    { id: 'delete', labelKey: 'conv.menu.delete', testid: 'conv-menu-delete', danger: true, disabled: busy },
  ]
  return [navStateGroup, toolsGroup, projectGroup, dangerGroup]
}

export function ConvActionMenuItems({
  entry,
  showClear,
  canOpenBeside,
  isProjectFiltered,
  onAction,
  close,
}: {
  entry: ConversationEntry
  showClear?: boolean
  canOpenBeside?: boolean
  isProjectFiltered?: boolean
  onAction(action: ConvMenuAction, entry: ConversationEntry, until?: number): void
  close(): void
}) {
  const t = useT()
  const { lang } = usePrefs()
  useSetting('snoozePresets') // the choices follow the setting live
  const state = useEngineState()
  const prefs = state?.settings.prefs
  const now = Date.now()
  const isSettled = effectiveSettled(entry, prefs, now)
  const autoSettleEnabled = entry.autoSettle !== false
  const groups = buildConvMenuGroups(entry, { showClear, canOpenBeside, isSettled, isProjectFiltered })
  const [sub, setSub] = useState<'snooze' | 'auto-settle' | 'copy' | 'move-project' | null>(null)
  const toggleSub = (name: 'snooze' | 'auto-settle' | 'copy' | 'move-project') => setSub((v) => (v === name ? null : name))
  const moveProjects = (state?.projects ?? []).filter((p) => !p.archived)
  const waiting = entry.pendingAttention > 0 || entry.queued > 0 // production: waiting for the person, or work queued, cannot be snoozed
  return (
    <div className="menu conv-action-menu" role="menu">
      {groups.map((group, gi) => (
        <div key={gi} className="menu-group">
          {gi > 0 && <div className="menu-sep" role="separator" />}
          {gi === 2 && (
            <>
              <button type="button" role="menuitem" className="menu-item menu-has-sub" data-testid="conv-menu-copy" aria-expanded={sub === 'copy'}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleSub('copy') }}>
                <span>{t('conv.menu.copy')}</span>
                <ChevronRightIcon size={12} />
              </button>
              {sub === 'copy' && (
                <div className="menu-sub" role="group" aria-label={t('conv.menu.copy')}>
                  <button type="button" role="menuitem" className="menu-item menu-sub-item" data-testid="conv-menu-copy-path"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); onAction('copy-path', entry) }}>
                    {t('conv.menu.copyPathShort')}
                  </button>
                  {entry.worktree?.branch && (
                    <button type="button" role="menuitem" className="menu-item menu-sub-item" data-testid="conv-menu-copy-branch"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); onAction('copy-branch', entry) }}>
                      {t('conv.menu.copyBranchShort')}
                    </button>
                  )}
                  <button type="button" role="menuitem" className="menu-item menu-sub-item" data-testid="conv-menu-copy-thread"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); onAction('copy-thread', entry) }}>
                    {t('conv.menu.copyThread')}
                  </button>
                  <button type="button" role="menuitem" className="menu-item menu-sub-item" data-testid="conv-menu-copy-id"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); onAction('copy-id', entry) }}>
                    {t('conv.menu.copyIdShort')}
                  </button>
                </div>
              )}
              <button type="button" role="menuitem" className="menu-item menu-has-sub" data-testid="conv-menu-move-project" aria-expanded={sub === 'move-project'}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleSub('move-project') }}>
                <span>{t('conv.menu.moveProject')}</span>
                <ChevronRightIcon size={12} />
              </button>
              {sub === 'move-project' && (
                <div className="menu-sub" role="group" aria-label={t('conv.menu.moveProject')}>
                  {moveProjects.map((p) => {
                    const active = entry.projectId === p.id
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className="menu-item menu-sub-item"
                        data-testid={`conv-menu-move-project-${p.id}`}
                        onClick={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          close()
                          if (!active) void moveConversationProject(entry.id, p.id)
                        }}
                      >
                        <span>{p.name}</span>
                        <span className="menu-check" aria-hidden="true">{active && <CheckIcon size={12} />}</span>
                      </button>
                    )
                  })}
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={entry.projectId === null}
                    className="menu-item menu-sub-item"
                    data-testid="conv-menu-move-project-none"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      close()
                      if (entry.projectId !== null) void moveConversationProject(entry.id, null)
                    }}
                  >
                    <span>{t('side.noProject')}</span>
                    <span className="menu-check" aria-hidden="true">{entry.projectId === null && <CheckIcon size={12} />}</span>
                  </button>
                </div>
              )}
            </>
          )}
          {group.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className={item.danger ? 'menu-item danger' : 'menu-item'}
              data-testid={item.testid}
              disabled={item.disabled}
              title={item.hintKey && t(item.hintKey)}
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                close()
                onAction(item.id, entry)
              }}
            >
              {t(item.labelKey)}
            </button>
          ))}
          {gi === 0 && !effectiveSnoozed(entry, now) && (
            <>
              <button type="button" role="menuitem" className="menu-item menu-has-sub" data-testid="conv-menu-snooze" aria-expanded={sub === 'snooze'} disabled={waiting}
                title={waiting ? t('conv.snooze.cannot') : undefined} onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleSub('snooze') }}>
                <span>{t('conv.menu.snooze')}</span>
                <ChevronRightIcon size={12} />
              </button>
              {sub === 'snooze' && (
                <div className="menu-sub" role="group" aria-label={t('conv.menu.snooze')}>
                  {snoozeChoices(prefs, new Date()).map((c) => (
                    <button key={c.id} type="button" role="menuitem" className="menu-item menu-sub-item" data-testid="conv-snooze-choice"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); onAction('snooze', entry, c.until) }}>
                      <span>{t(c.label, { n: c.n, day: c.day && new Date(c.until).toLocaleDateString(lang, { weekday: 'long' }) })}</span>
                      <span className="menu-when">{formatClock(c.until, lang)}</span>
                    </button>
                  ))}
                  <button type="button" role="menuitem" className="menu-item menu-sub-item" data-testid="conv-snooze-custom"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); onAction('snooze-custom', entry) }}>
                    {t('conv.snooze.custom')}
                  </button>
                </div>
              )}
            </>
          )}
          {gi === 1 && (
            <>
              <button type="button" role="menuitem" className="menu-item menu-has-sub" data-testid="conv-menu-auto-settle" aria-expanded={sub === 'auto-settle'}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleSub('auto-settle') }}>
                <span>{t('conv.menu.autoSettle')}</span>
                <ChevronRightIcon size={12} />
              </button>
              {sub === 'auto-settle' && (
                <div className="menu-sub" role="group" aria-label={t('conv.menu.autoSettle')}>
                  <button type="button" role="menuitemradio" aria-checked={autoSettleEnabled} className="menu-item menu-sub-item" data-testid="conv-menu-auto-settle-enabled"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); onAction('auto-settle:enabled', entry) }}>
                    <span>{t('conv.menu.autoSettleFollow')}</span>
                    <span className="menu-check" aria-hidden="true">{autoSettleEnabled && <CheckIcon size={12} />}</span>
                  </button>
                  <button type="button" role="menuitemradio" aria-checked={!autoSettleEnabled} className="menu-item menu-sub-item" data-testid="conv-menu-auto-settle-disabled"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); close(); onAction('auto-settle:disabled', entry) }}>
                    <span>{t('conv.menu.autoSettleNever')}</span>
                    <span className="menu-check" aria-hidden="true">{!autoSettleEnabled && <CheckIcon size={12} />}</span>
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ))}
    </div>
  )
}

/** Floating right-click context menu for multi-selected sidebar rows. */
export function BulkConvContextMenu({
  entries,
  x,
  y,
  onAction,
  onClose,
}: {
  entries: readonly ConversationEntry[]
  x: number
  y: number
  onAction(action: BulkConvMenuAction, entries: readonly ConversationEntry[]): void
  onClose(): void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const allPinned = entries.length > 0 && entries.every((e) => e.pinnedAt != null)
  const anyBusy = entries.some(isConvBusy)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)),
    })
  }, [x, y])

  useEffect(() => {
    const onDown = (e: PointerEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose() }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose() } }
    const onScroll = () => onClose()
    addEventListener('pointerdown', onDown, true)
    addEventListener('keydown', onKey, true)
    addEventListener('blur', onClose)
    addEventListener('scroll', onScroll, true)
    return () => {
      removeEventListener('pointerdown', onDown, true)
      removeEventListener('keydown', onKey, true)
      removeEventListener('blur', onClose)
      removeEventListener('scroll', onScroll, true)
    }
  }, [onClose])

  const run = (action: BulkConvMenuAction) => {
    onClose()
    onAction(action, entries)
  }

  // Portal: the sidebar clips overflow, so a menu opened near its edge was cut off.
  return createPortal(
    <div ref={ref} className="pop conv-ctx-menu" data-testid="conv-bulk-context-menu" style={{ left: pos.left, top: pos.top, width: 236 }}
      onContextMenu={(e) => e.preventDefault()}>
      <div className="menu conv-action-menu" role="menu">
        <div className="menu-group">
          <div className="menu-bulk-head">{t('conv.bulk.selected', { n: entries.length })}</div>
          <button type="button" role="menuitem" className="menu-item" data-testid="conv-menu-bulk-pin"
            onClick={() => run(allPinned ? 'bulk-unpin' : 'bulk-pin')}>
            {t(allPinned ? 'conv.bulk.unpin' : 'conv.bulk.pin')}
          </button>
          <button type="button" role="menuitem" className="menu-item" data-testid="conv-menu-bulk-settle" disabled={anyBusy}
            onClick={() => run('bulk-settle')}>
            {t('conv.bulk.settle')}
          </button>
          <button type="button" role="menuitem" className="menu-item" data-testid="conv-menu-bulk-regenerate-title"
            onClick={() => run('bulk-regenerate-title')}>
            {t('conv.bulk.regenerateTitle')}
          </button>
        </div>
        <div className="menu-group">
          <div className="menu-sep" role="separator" />
          <button type="button" role="menuitem" className="menu-item" data-testid="conv-menu-bulk-archive" disabled={anyBusy} title={anyBusy ? t('side.archiveBusy') : undefined}
            onClick={() => run('bulk-archive')}>
            {t('conv.bulk.archive')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** Floating right-click context menu for sidebar rows; closes on outside click, Esc, or window blur. */
export function ConvContextMenu({
  entry,
  x,
  y,
  canOpenBeside,
  isProjectFiltered,
  onAction,
  onClose,
}: {
  entry: ConversationEntry
  x: number
  y: number
  canOpenBeside?: boolean
  isProjectFiltered?: boolean
  onAction(action: ConvMenuAction, entry: ConversationEntry, until?: number): void
  onClose(): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const place = () => {
      const r = el.getBoundingClientRect()
      const left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8))
      const top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8))
      setPos({ left, top })
    }
    place()
    const grown = new ResizeObserver(place) // a submenu opens inside the menu
    grown.observe(el)
    return () => grown.disconnect()
  }, [x, y])

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    const onScroll = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onClose() }
    addEventListener('pointerdown', onDown, true)
    addEventListener('keydown', onKey, true)
    addEventListener('blur', onClose)
    addEventListener('scroll', onScroll, true)
    return () => {
      removeEventListener('pointerdown', onDown, true)
      removeEventListener('keydown', onKey, true)
      removeEventListener('blur', onClose)
      removeEventListener('scroll', onScroll, true)
    }
  }, [onClose])

  return createPortal(
    <div
      ref={ref}
      className="pop conv-ctx-menu"
      data-testid="conv-context-menu"
      style={{ left: pos.left, top: pos.top, width: 228 }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <ConvActionMenuItems entry={entry} canOpenBeside={canOpenBeside} isProjectFiltered={isProjectFiltered} onAction={onAction} close={onClose} />
    </div>,
    document.body,
  )
}

/** Confirm dialog before soft-deleting a conversation; names what is deleted including bound routines. */
export function DeleteConvDialog({
  entry,
  routines,
  onClose,
  onConfirm,
}: {
  entry: ConversationEntry
  routines: readonly RoutineView[]
  onClose(): void
  onConfirm(): Promise<void> | void
}) {
  const t = useT()
  const titleId = useId()
  const descId = useId()
  const [busy, setBusy] = useState(false)
  const bound = routines.filter((r) => r.conversationId === entry.id)
  const title = entry.title || t('chat.newTitle')
  const confirm = async () => {
    if (busy) return
    setBusy(true)
    await onConfirm()
    setBusy(false)
    onClose()
  }
  return (
    <Modal testid="delete-conv-dialog" labelledBy={titleId} describedBy={descId} busy={busy} onClose={onClose}>
      <Head id={titleId} title={t('conv.delete.title')} onClose={onClose} />
      <div id={descId} className="delete-conv-body">
        <p>{t('conv.delete.body', { title })}</p>
        {bound.length > 0 && (
          <p className="delete-conv-warn">
            {t('conv.delete.routines', { names: bound.map((r) => r.name).join(', ') })}
          </p>
        )}
      </div>
      <div className="git-dialog-foot">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
        <button type="button" className="btn danger" data-testid="delete-conv-confirm" onClick={() => void confirm()} disabled={busy}>
          {t('conv.delete.confirm')}
        </button>
      </div>
    </Modal>
  )
}

/** The same question for every one-click action the settings ask to confirm (unpin, archive). */
export function ConfirmDialog({ testid, title, body, confirm, onClose, onConfirm }: { testid: string; title: string; body: string; confirm: string
  onClose(): void; onConfirm(): Promise<unknown> | void }) {
  const t = useT()
  const titleId = useId()
  const descId = useId()
  const [busy, setBusy] = useState(false)
  const go = async () => {
    if (busy) return
    setBusy(true)
    await onConfirm()
    setBusy(false)
    onClose()
  }
  return (
    <Modal testid={testid} labelledBy={titleId} describedBy={descId} busy={busy} onClose={onClose}>
      <Head id={titleId} title={title} onClose={onClose} />
      <div id={descId} className="delete-conv-body"><p>{body}</p></div>
      <div className="git-dialog-foot">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
        <button type="button" className="btn primary" data-testid={`${testid}-confirm`} onClick={() => void go()} disabled={busy}>{confirm}</button>
      </div>
    </Modal>
  )
}

/** "Personalizar…" of the snooze menu: a date and time ahead. */
export function SnoozeDialog({ entry, onClose }: { entry: ConversationEntry; onClose(): void }) {
  const t = useT()
  const titleId = useId()
  const [when, setWhen] = useState(() => {
    const d = new Date(Date.now() + 3_600_000)
    d.setMinutes(0, 0, 0)
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
  })
  const until = new Date(when).getTime()
  const valid = Number.isFinite(until) && until > Date.now()
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!valid) return
    await snoozeConversation(entry.id, until)
    onClose()
  }
  return (
    <Modal testid="snooze-dialog" labelledBy={titleId} onClose={onClose}>
      <Head id={titleId} title={t('conv.snooze.custom')} onClose={onClose} />
      <form className="pop-form" onSubmit={submit}>
        <label className="field">
          <span className="label">{t('conv.snooze.until')}</span>
          <input autoFocus type="datetime-local" data-testid="snooze-when" value={when} onChange={(e) => setWhen(e.target.value)} />
        </label>
        <div className="git-dialog-foot">
          <button type="button" className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" data-testid="snooze-confirm" disabled={!valid}>{t('conv.menu.snooze')}</button>
        </div>
      </form>
    </Modal>
  )
}

/** Modal "Virar projeto" triggered from the conversation actions menu. */
export function MakeProjectDialog({ entry, onClose }: { entry: ConversationEntry; onClose(): void }) {
  const t = useT()
  const titleId = useId()
  const [name, setName] = useState(entry.title)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    const r = await makeProject(entry.id, name.trim())
    setBusy(false)
    if (r?.ok) return onClose()
    setErr(r?.code ?? 'offline')
  }
  return (
    <Modal testid="make-project-dialog" labelledBy={titleId} busy={busy} onClose={onClose}>
      <Head id={titleId} title={t('proj.make')} onClose={onClose} />
      <form className="pop-form" onSubmit={submit}>
        <label className="field">
          <span className="label">{t('proj.name')}</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <p className="muted pop-path">{t('proj.stays', { cwd: '' })}<code title={entry.cwd}>{entry.cwd}</code></p>
        {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}
        <div className="git-dialog-foot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" disabled={busy}>{t('proj.create')}</button>
        </div>
      </form>
    </Modal>
  )
}

/** Modal rename used when Rename is triggered from the conversation header menu. */
export function RenameConvDialog({ entry, onClose }: { entry: ConversationEntry; onClose(): void }) {
  const t = useT()
  const titleId = useId()
  const [title, setTitle] = useState(entry.title)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = title.trim()
    if (!trimmed || busy) return
    setBusy(true)
    const r = await renameConversation(entry.id, trimmed)
    setBusy(false)
    if (r?.ok) onClose()
  }
  return (
    <Modal testid="rename-conv-dialog" labelledBy={titleId} busy={busy} onClose={onClose}>
      <Head id={titleId} title={t('conv.menu.renameLabel')} onClose={onClose} />
      <form className="pop-form" onSubmit={submit}>
        <label className="field">
          <span className="label">{t('proj.name')}</span>
          <input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div className="git-dialog-foot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" disabled={busy || !title.trim()}>{t('common.save')}</button>
        </div>
      </form>
    </Modal>
  )
}
