// Joining other people's shares from this app: "Entrar em projeto compartilhado" (one paste, or one click on the invite's app
// link) and the sidebar's "Compartilhados comigo", each with its owner. Opening one loads the host as an environment with
// the guest session the local engine keeps (desktop/main.cjs); "Usar minhas IAs neste projeto" lends this machine's AIs.
// The engine side is engine/joined.ts. Nothing here polls: the list rides the state (share.changed refetches it).
import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { format, type Key } from '../../shared/i18n/index.js'
import { GUEST_NAME_MAX, parseInvite } from '../../shared/share.js'
import type { JoinedShareView } from '../../shared/views.js'
import { Pop } from './App.js'
import { enc, postJson } from './engine.js'
import { useT } from './i18n.js'
import { FolderPlusIcon, MoreIcon, XIcon } from './icons.js'
import { openFolder } from './OpenFolder.js'
import { getLang } from './prefs.js'
import { Switch } from './Settings.js'
import { getClientSetting } from './settingsStore.js'
import { toast, useEngineState } from './store.js'
import './sharing.css'

const OPEN_EVENT = 'openwizard:join-open'
/** Opens the join step from anywhere (sidebar "+", command palette); `link` fills the invite. */
export const openJoinDialog = (link = ''): void => void dispatchEvent(new CustomEvent<string>(OPEN_EVENT, { detail: link }))

/** Whose project it is: the owner's name, or "whoever invited you" while they have not set one. */
const ownerOf = (j: Pick<JoinedShareView, 'ownerName'>): string => j.ownerName || format(getLang(), 'join.app.host')
const envIdOf = (id: string) => `shared-${id}`

/** Where an invite leads, for the person to see before joining: every address it may use, or nothing for a code of the app's own relay. */
function inviteHost(link: string): string {
  const to = parseInvite(link)
  if (!to) return ''
  return ('base' in to ? [to.base] : [to.relay, ...(to.others ?? [])]).filter(Boolean).map((at) => new URL(at).host).join(', ')
}

function joinErrorKey(code: string | null): Key {
  if (code === 'bad_link') return 'join.app.err.link'
  if (code === 'host_offline') return 'join.app.err.away'
  if (code === 'relay_unavailable') return 'join.app.err.relay'
  if (code === 'expired_code') return 'join.err.expired'
  if (code === 'used_code') return 'join.err.used'
  if (code === 'invalid_code') return 'join.err.invalid'
  if (code === 'bad_name') return 'join.err.name'
  if (code === 'rate_limited') return 'pair.err.rateLimited'
  return 'join.err.failed'
}

/** Opens a joined share: checks its host answers first, so an away machine is a clear line, never a blank window. */
export async function openJoined(j: Pick<JoinedShareView, 'id' | 'title' | 'ownerName' | 'base'>): Promise<void> {
  const r = await postJson<{ base: string; session: string; title: string; ownerName: string }>(`/api/joined/${enc(j.id)}/open`, {})
  if (!r.body) {
    if (r.code === 'revoked') {
      void window.desktop?.envs?.remove?.(envIdOf(j.id)).catch(() => {})
      return toast({ key: 'join.app.revoked', vars: { title: j.title, owner: ownerOf(j) } })
    }
    return toast({ key: r.code === 'host_offline' || r.code === 'offline' ? 'join.app.away' : r.code === 'relay_unavailable' ? 'join.app.err.relay'
      : r.code === 'secrets_locked' ? 'join.app.err.locked' : 'join.err.failed', vars: { owner: ownerOf(j) } })
  }
  const open = window.desktop?.envs?.openShared
  if (!open) return void window.open(`${r.body.base}/`, '_blank', 'noopener')
  const res = await open({ id: j.id, base: r.body.base, session: r.body.session, title: r.body.title || j.title, owner: r.body.ownerName }).catch(() => null)
  if (!res?.ok) toast({ key: 'join.err.failed' })
}

async function leaveJoined(j: JoinedShareView): Promise<void> {
  const t = await postJson(`/api/joined/${enc(j.id)}/leave`, {})
  if (t.status !== 200) return toast({ key: 'join.err.failed' })
  await window.desktop?.envs?.remove?.(envIdOf(j.id)).catch(() => null)
}

async function setAIs(j: JoinedShareView, on: boolean): Promise<void> {
  const r = await postJson(`/api/joined/${enc(j.id)}/ais`, { on })
  if (r.body) return
  toast({ key: r.code === 'host_offline' ? 'join.app.away' : r.code === 'relay_unavailable' ? 'join.app.err.relay'
    : r.code === 'not_allowed' ? 'join.app.aisNotAllowed' : r.code === 'secrets_locked' ? 'join.app.err.locked' : 'join.err.failed', vars: { owner: ownerOf(j) } })
}

// --- "Entrar em projeto compartilhado" ----------------------------------------------------------------------------------

function JoinDialog({ initial, onClose }: { initial: string; onClose(): void }) {
  const t = useT()
  const titleId = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const [invite, setInvite] = useState(initial)
  const [name, setName] = useState(() => String(getClientSetting('displayName') ?? '').slice(0, GUEST_NAME_MAX))
  const [useAIs, setUseAIs] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<Key | null>(null)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (!d.open) d.showModal()
    return () => {
      if (d.open) d.close()
    }
  }, [])

  const onBackdrop = (e: MouseEvent<HTMLDialogElement>) => {
    if (busy || e.target !== e.currentTarget) return
    const r = e.currentTarget.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose()
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !invite.trim() || !name.trim()) return
    setBusy(true)
    setErr(null)
    const r = await postJson<{ id: string }>('/api/joined', { invite: invite.trim(), name: name.trim(), useAIs })
    setBusy(false)
    if (!r.body) return setErr(joinErrorKey(r.code))
    const id = r.body.id
    onClose()
    toast({ key: 'join.app.joined' })
    // One step: in the app it opens at once (the sidebar row arrives with the next state; opening needs only the id).
    if (window.desktop?.envs?.openShared) void openJoined({ id, title: '', ownerName: '', base: '' })
  }

  return (
    <dialog ref={ref} className="env-dialog" data-testid="join-app-dialog" aria-labelledby={titleId} aria-busy={busy || undefined}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
      onClick={onBackdrop}>
      <form className="env-dialog-form" onSubmit={(e) => void submit(e)}>
        <header className="env-dialog-head">
          <h2 id={titleId} className="env-dialog-title">{t('join.app.title')}</h2>
          <button type="button" className="icon-btn" aria-label={t('common.close')} title={t('common.close')} disabled={busy} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </header>
        <div className="env-dialog-body">
          {/* Opened by an invite link: the invite is already here, only the name is left. */}
          {!initial && <label className="field">
            <span className="row-title">{t('join.app.invite')}</span>
            <input data-testid="join-app-invite" autoFocus spellCheck={false} value={invite} placeholder={t('join.app.invitePh')} disabled={busy}
              onChange={(e) => (setInvite(e.target.value), setErr(null))} />
          </label>}
          {inviteHost(invite) && <p className="muted join-hint" data-testid="join-app-at">{t('join.app.at', { host: inviteHost(invite) })}</p>}
          <label className="field">
            <span className="row-title">{t('join.name')}</span>
            <input data-testid="join-app-name" autoFocus={!!initial} maxLength={GUEST_NAME_MAX} value={name} placeholder={t('join.namePh')} disabled={busy}
              onChange={(e) => (setName(e.target.value), setErr(null))} />
          </label>
          <div className="join-ais">
            <span className="join-ais-text">
              <span className="row-title">{t('join.app.ais')}</span>
              <span className="row-desc">{t('join.app.aisDesc')}</span>
            </span>
            <Switch testid="join-app-ais" label={t('join.app.ais')} on={useAIs} onChange={setUseAIs} />
          </div>
          <p className="muted join-hint">{t('join.app.hint')}</p>
          {err && <p className="pop-error" role="alert" data-testid="join-app-error">{t(err)}</p>}
        </div>
        <footer className="env-dialog-foot">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" data-testid="join-app-submit" disabled={busy || !invite.trim() || !name.trim()}>
            {t(busy ? 'pair.connecting' : 'join.enter')}
          </button>
        </footer>
      </form>
    </dialog>
  )
}

/** The join step's host: opens on openJoinDialog() and on an invite link the desktop hands over. Mounted once (sidebar). */
export function JoinDialogHost() {
  const [link, setLink] = useState<string | null>(null)
  useEffect(() => {
    const onOpen = (e: Event) => setLink(e instanceof CustomEvent && typeof e.detail === 'string' ? e.detail : '')
    addEventListener(OPEN_EVENT, onOpen)
    const off = window.desktop?.onJoinLink?.((l) => setLink(l))
    return () => {
      removeEventListener(OPEN_EVENT, onOpen)
      off?.()
    }
  }, [])
  return link === null ? null : <JoinDialog key={link} initial={link} onClose={() => setLink(null)} />
}

/** The sidebar's add-project button: open a folder, join someone else's project, or manage projects. */
export function SidePlus({ onPick }: { onPick(): void }) {
  const t = useT()
  return (
    <Pop className="icon-btn side-plus" testid="side-plus" label={t('side.addProject')} title={t('side.addProject')} align="right" width={224}
      button={<FolderPlusIcon size={14} />}>
      {(close) => (
        <div className="menu" role="menu">
          <button type="button" className="menu-item" role="menuitem" data-testid="side-plus-folder" onClick={() => (close(), onPick(), void openFolder())}>
            {t('proj.openFolder')}
          </button>
          <button type="button" className="menu-item" role="menuitem" data-testid="side-plus-join" onClick={() => (close(), onPick(), openJoinDialog())}>
            {t('join.app.title')}
          </button>
          <a className="menu-item" role="menuitem" href="#/configuracoes/projetos" data-testid="side-plus-projects" onClick={() => (close(), onPick())}>
            {t('side.manageProjects')}
          </a>
        </div>
      )}
    </Pop>
  )
}

// --- "Compartilhados comigo" --------------------------------------------------------------------------------------------

const PEER_KEY = { online: 'share.link.online', connecting: 'share.link.connecting', offline: 'share.link.offline' } as const

export function SharedWithMe({ onPick }: { onPick(): void }) {
  const t = useT()
  const list = useEngineState()?.joined ?? []
  if (!list.length) return null
  return (
    <div className="group shared-group" data-testid="side-shared">
      <div className="side-section">{t('join.app.group')}</div>
      <div className="shared-rows">
        {list.map((j) => (
          <div key={j.id} className="shared-row-wrap">
            <button type="button" className="shared-row" data-testid="shared-row" data-joined-id={j.id} title={t('join.app.by', { owner: ownerOf(j) })}
              onClick={() => (onPick(), void openJoined(j))}>
              <span className="share-avatar shared-owner" data-testid="shared-owner" aria-hidden="true">{ownerOf(j).slice(0, 1).toUpperCase()}</span>
              <span className="shared-text">
                <span className="shared-title">{j.title || t('chat.newTitle')}</span>
                <span className="shared-sub" data-testid="shared-via" data-via={j.via}>
                  {ownerOf(j)} · {t(j.via === 'relay' ? 'join.via.relay' : 'join.via.direct')}
                </span>
              </span>
              {j.peer && j.aisAllowed && <span className="shared-dot" data-state={j.peer} role="img" aria-label={t(PEER_KEY[j.peer])} />}
            </button>
            <Pop className="icon-btn shared-more" testid="shared-more" label={t('env.actions', { name: j.title })} align="right" width={280}
              button={<MoreIcon size={14} />}>
              {(close) => (
                <div className="menu shared-menu" role="menu">
                  <div className="join-ais">
                    <span className="join-ais-text">
                      <span className="row-title">{t('join.app.ais')}</span>
                      <span className="row-desc">{j.aisAllowed ? t(j.peer ? PEER_KEY[j.peer] : 'join.app.aisOff') : t('join.app.aisNotAllowed')}</span>
                    </span>
                    {j.aisAllowed && <Switch testid="shared-ais" label={t('join.app.ais')} on={j.useAIs} onChange={(on) => void setAIs(j, on)} />}
                  </div>
                  <button type="button" className="menu-item danger" role="menuitem" data-testid="shared-leave"
                    onClick={() => (close(), confirm(t('join.app.leaveAsk', { title: j.title, owner: ownerOf(j) })) && void leaveJoined(j))}>
                    {t('join.app.leave')}
                  </button>
                </div>
              )}
            </Pop>
          </div>
        ))}
      </div>
    </div>
  )
}
