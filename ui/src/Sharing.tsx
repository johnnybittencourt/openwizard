// Sharing: Configurações → Compartilhamento (the owner's shares, links, people, held messages and log, plus this machine's
// links to other people's projects), the /join page a guest opens, the /peer page, and the band a guest sees on top.
// Rules live in engine/shares.ts and shared/share.ts; nothing here polls: lists reload when the state does (share.changed).
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { BRAND } from '../../shared/brand.js'
import type { Key } from '../../shared/i18n/index.js'
import { DEFAULT_INVITE_TTL, GUEST_NAME_MAX, INVITE_TTLS, inviteAppLink, type InviteTtl } from '../../shared/share.js'
import type { PeerLinkView, ShareAuditView, ShareKind, SharePersonView, ShareScope, ShareView } from '../../shared/views.js'
import { Pop } from './App.js'
import { EmptyState } from './EmptyState.js'
import { guideUrl } from './EnvSwitcher.js'
import { once } from '../../shared/once.js'
import { enc, getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { LinkIcon, UsersIcon, WizardMark } from './icons.js'
import { defaultDeviceName } from './Pair.js'
import { usePrefs } from './prefs.js'
import { SelectMenu, type SelectOption } from './SelectMenu.js'
import { Row, Switch } from './Settings.js'
import { Advanced } from './SettingsPages.js'
import { getClientSetting, setSetting } from './settingsStore.js'
import { errorKey, useTime } from './status.js'
import { failed, useEngineState, useStore } from './store.js'
import './sharing.css'

type RelayState = 'online' | 'connecting' | 'off' | 'disabled'
type Shares = { shares: ShareView[]; mode: 'peer' | 'host'; base: string | null; relay?: RelayState }
type Link = { relay?: boolean /* other computers can use it */; url: string; expiresAt: number; app?: string /* the same invite as an openwizard:// link that opens the app */
  code?: string /* the short code (OW-…) people type or paste; through the relay it works from anywhere */
  lan?: string /* the clickable link for people on the same network: it opens their app (the code alone does not lead here) */ }
const RELAY_KEY: Record<RelayState, Key> = { online: 'share.relay.online', connecting: 'share.relay.connecting', off: 'share.relay.off',
  disabled: 'share.relay.disabled' }
/** Scopes the owner turns on; 'view' is always there. A shared conversation has no team to edit. */
const SCOPES_FOR: Record<ShareKind, ShareScope[]> = { project: ['chat', 'team', 'run'], conversation: ['chat', 'run'] }

/** The owner sends or drops a guest's held message (Settings and the composer line). */
export async function resolveHeld(id: string, act: 'send' | 'dismiss'): Promise<void> {
  const r = await postJson<{ ok: boolean }>(`/api/shares/requests/${enc(id)}/${act}`, {})
  if (!r.body) failed({ ok: false, code: r.code, receipt: null, status: r.status })
}

/** Copies text; true for 1.5 s after. */
function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false)
  const copy = (text: string) => void navigator.clipboard.writeText(text).then(() => {
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }, () => {})
  return [copied, copy]
}

/** An address that means "this very computer" wherever it is opened. */
export const onlyHere = (url: string): boolean => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(url).hostname)

function LinkBox({ link, testid, note, project }: { link: Link; testid: string; note: string; project?: string }) {
  const t = useT()
  const [copied, copy] = useCopy()
  const [appCopied, copyApp] = useCopy()
  const [codeCopied, copyCode] = useCopy()
  const web = !link.code || !onlyHere(link.url) // the desktop app answers on this computer alone: that address opens nowhere else
  const appButton = link.app && (
    <button className="btn" type="button" data-testid={`${testid}-app`} onClick={() => copyApp(link.app ?? '')} aria-live="polite">
      {t(appCopied ? 'common.copied' : 'share.inviteApp')}
    </button>
  )
  return (
    <div className="dev-link-box share-link-box" data-testid={testid}>
      {/* An invite is for one project: say which, so the owner never sends the wrong one. */}
      {project !== undefined && <p className="row-title" data-testid={`${testid}-project`}>{t('share.inviteFor', { name: project })}</p>}
      {/* The short code first: what people send, read out or type; the app link and the web page are the same invite. */}
      {link.lan && (
        <div className="dev-link-row">
          <code className="dev-link-url" data-testid={`${testid}-lan`} title={link.lan}>{link.lan}</code>
          <button className="btn primary" type="button" data-testid={`${testid}-app`} onClick={() => copyApp(link.lan ?? '')} aria-live="polite">
            {t(appCopied ? 'common.copied' : 'common.copy')}
          </button>
        </div>
      )}
      {link.code && !link.lan && (
        <div className="dev-link-row share-code-row">
          <span className="share-code-text">
            <span className="row-desc">{t('share.inviteCode')}</span>
            <code className="share-code" data-testid={`${testid}-code`}>{link.code}</code>
          </span>
          <button className="btn primary" type="button" data-testid={`${testid}-code-copy`} onClick={() => copyCode(link.code ?? '')} aria-live="polite">
            {t(codeCopied ? 'common.copied' : 'common.copy')}
          </button>
          {appButton}
        </div>
      )}
      {link.code && !web && !link.relay && <p className="pop-error" role="status" data-testid={`${testid}-local`}>{t('share.inviteLocal')}</p>}
      {link.code && web && <p className="row-desc">{t('share.inviteWeb')}</p>}
      {web && <div className="dev-link-row">
        <code className="dev-link-url" data-testid={`${testid}-url`} title={link.url}>{link.url}</code>
        <button className="btn" type="button" data-testid={`${testid}-copy`} onClick={() => copy(link.url)} aria-live="polite">
          {t(copied ? 'common.copied' : 'common.copy')}
        </button>
        {!link.code && appButton}
      </div>}
      <p className="muted">{note}</p>
      {link.app && (link.relay || web) && <p className="muted">{t(link.lan ? 'share.inviteLanNote' : 'share.inviteAppNote')}</p>}
    </div>
  )
}

// --- Configurações → Compartilhamento ------------------------------------------------------------------------------------

export function Sharing() {
  const t = useT()
  const { lang } = usePrefs()
  const s = useEngineState()
  const [data, setData] = useState<Shares | null>(null)
  const [links, setLinks] = useState<PeerLinkView[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [n, setN] = useState(0)
  const reload = () => setN((x) => x + 1)
  const [made, setMade] = useState('') // the share just created: its card, where the invite is, comes into view
  // A new object after each share.changed refetch of the state: the lists follow it, never a timer.
  const tick = s?.sharing
  useEffect(() => {
    let alive = true
    void getJson<Shares>('/api/shares').then((r) => {
      if (!alive) return
      if (r.body) setData(r.body)
      setErr(r.body ? null : r.status ? String(r.status) : 'offline')
    })
    void getJson<{ links: PeerLinkView[] }>('/api/peer-links').then((r) => {
      if (alive && r.body) setLinks(r.body.links)
    })
    return () => {
      alive = false
    }
  }, [tick, n])

  const rename = async (name: string) => {
    if (name === String(getClientSetting('displayName') ?? '')) return
    await setSetting('displayName', name)
  }
  return (
    <>
      <div className="card">
        <Row title={t('share.mode')} desc={t(data?.mode === 'host' ? 'share.mode.hostDesc' : 'share.mode.peerDesc')}>
          {data?.mode === 'peer' && <a className="link-btn" href={guideUrl(lang)} target="_blank" rel="noreferrer" data-testid="share-guide">{t('share.guide')}</a>}
          <span className="badge" data-testid="share-mode" data-status={data?.mode === 'host' ? 'ok' : undefined}>
            {t(data?.mode === 'host' ? 'share.mode.host' : 'share.mode.peer')}
          </span>
        </Row>
        <Row title={t('sp.displayName.t')} desc={t('share.ownerNameDesc')}>
          <input className="set-text" data-testid="share-owner-name" aria-label={t('sp.displayName.t')} maxLength={GUEST_NAME_MAX} placeholder={t('join.namePh')}
            defaultValue={String(getClientSetting('displayName') ?? '')} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} onBlur={(e) => void rename(e.target.value.trim())} />
        </Row>
        {data?.relay && data.relay !== 'disabled' && (
          <Row title={t('share.relay')} desc={t('share.relayDesc')}>
            <span className="badge" data-testid="share-relay" data-state={data.relay} data-status={data.relay === 'online' ? 'ok' : undefined}>
              {t(RELAY_KEY[data.relay])}
            </span>
          </Row>
        )}
      </div>

      <h3 className="group-title">{t('share.new')}</h3>
      <NewShare onDone={(id) => (setMade(id), reload())} />

      {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}

      <h3 className="group-title">{t('share.list')}</h3>
      <div className="share-list" data-testid="share-list">
        {data === null ? (
          <p className="muted dev-empty">{t('common.loading')}</p>
        ) : !data.shares.length ? (
          <div className="card">
            <EmptyState icon={<UsersIcon size={18} />} title={t('share.empty')} hint={t('share.emptyHint')} testid="share-empty" compact bare />
          </div>
        ) : (
          data.shares.map((sh) => <ShareCard key={sh.id} sh={sh} fresh={sh.id === made} onChange={reload} />)
        )}
      </div>

      {links?.length ? (
        <>
          <h3 className="group-title">{t('share.peerLinks')}</h3>
          <PeerLinks links={links} onChange={reload} />
        </>
      ) : <Advanced name={t('share.peerLinks')} what={t('share.peerLinksWhat')} testid="peer-links-fold"><PeerLinks links={links} onChange={reload} /></Advanced>}
    </>
  )
}

function ScopeRows({ kind, scopes, onChange, prefix }: { kind: ShareKind; scopes: readonly ShareScope[]; onChange(next: ShareScope[]): void; prefix: string }) {
  const t = useT()
  return (
    <>
      {SCOPES_FOR[kind].map((sc) => (
        <Row key={sc} title={t(`share.scope.${sc}`)} desc={t(`share.scopeDesc.${sc}`)}>
          <Switch testid={`${prefix}-${sc}`} label={t(`share.scope.${sc}`)} on={scopes.includes(sc)}
            onChange={(on) => onChange(['view', ...SCOPES_FOR[kind].filter((x) => (x === sc ? on : scopes.includes(x)))])} />
        </Row>
      ))}
    </>
  )
}

function NewShare({ onDone }: { onDone(id: string): void }) {
  const t = useT()
  const s = useEngineState()
  // Sharing is per project: the guest sees that project (its chats, team, brain) and nothing else of this machine.
  const options: SelectOption[] = (s?.projects ?? []).filter((p) => !p.archived)
    .map((p): SelectOption => ({ value: p.id, label: t('share.kind.project', { name: p.name }) }))
  const [picked, setPicked] = useState('')
  const [scopes, setScopes] = useState<ShareScope[]>(['view', 'chat'])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const target = options.find((o) => o.value === picked)?.value ?? options[0]?.value ?? ''
  const kind: ShareKind = 'project'
  const submit = async () => {
    if (!target || busy) return
    setBusy(true)
    setErr(null)
    const r = await postJson<{ id: string }>('/api/shares', { kind, targetId: target, scopes: scopes.filter((x) => x === 'view' || SCOPES_FOR[kind].includes(x)) })
    setBusy(false)
    if (r.body) onDone(r.body.id)
    else setErr(r.code ?? 'offline')
  }
  if (!options.length) {
    return (
      <div className="card">
        <EmptyState icon={<LinkIcon size={18} />} title={t('share.nothing')} hint={t('share.nothingHint')} testid="share-nothing" compact bare />
      </div>
    )
  }
  return (
    <div className="card" data-testid="share-new">
      <Row title={t('share.what')} desc={t('share.whatDesc')}>
        <SelectMenu value={target} options={options} onChange={setPicked} label={t('share.what')} testid="share-new-target" align="right" width={280} />
      </Row>
      <ScopeRows kind={kind} scopes={scopes} onChange={setScopes} prefix="share-new-scope" />
      <div className="share-actions">
        {err && <span className="pop-error" role="alert">{t(errorKey(err))}</span>}
        <button className="btn primary" type="button" data-testid="share-create" disabled={busy} onClick={() => void once('share', submit)}>
          {t('share.create')}
        </button>
      </div>
    </div>
  )
}

function ShareCard({ sh, fresh, onChange }: { sh: ShareView; fresh: boolean; onChange(): void }) {
  const t = useT()
  const card = useRef<HTMLElement>(null)
  useEffect(() => { if (fresh) card.current?.scrollIntoView({ block: 'start' }) }, [fresh])
  const time = useTime()
  const [ttl, setTtl] = useState<InviteTtl>(DEFAULT_INVITE_TTL)
  const [link, setLink] = useState<Link | null>(null)
  const [audit, setAudit] = useState<ShareAuditView[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const post = async <T,>(path: string, body: unknown = {}): Promise<T | null> => {
    setBusy(true)
    setErr(null)
    const r = await postJson<T>(path, body)
    setBusy(false)
    if (!r.body) setErr(r.code ?? 'offline')
    return r.body
  }
  const base = `/api/shares/${enc(sh.id)}`
  const invite = async () => {
    // The owner's name rides along: people who join from their app see whose project it is.
    const from = String(getClientSetting('displayName') ?? '').trim()
    const out = await post<Link>(`${base}/invite`, { ttl, ...(from && { from }) })
    if (out) setLink(out)
  }
  const loadAudit = async () => {
    const r = await getJson<{ audit: ShareAuditView[] }>(`${base}/audit`)
    setAudit(r.body?.audit ?? [])
  }
  const ttlOptions = (Object.keys(INVITE_TTLS) as InviteTtl[]).map((v): SelectOption<InviteTtl> => ({ value: v, label: t(`share.ttl.${v}`) }))
  return (
    <section ref={card} className="card share-card" data-testid="share-card" data-share-id={sh.id}>
      <header className="share-card-head">
        <span className="share-card-icon" aria-hidden="true">{sh.kind === 'project' ? <UsersIcon size={15} /> : <LinkIcon size={15} />}</span>
        <span className="share-card-title">
          <span className="row-title">{sh.title || t('chat.newTitle')}</span>
          <span className="row-desc">{t(sh.kind === 'project' ? 'share.kindProject' : 'share.kindConversation')} · {t('share.since', { time: time(sh.createdAt) })}</span>
        </span>
        <button className="btn danger" type="button" data-testid="share-revoke" disabled={busy}
          onClick={() => confirm(t('share.revokeAsk', { title: sh.title })) && void post(`${base}/revoke`).then(onChange)}>
          {t('share.revoke')}
        </button>
      </header>

      <Advanced inCard name={t('share.can')} what={sh.scopes.map((x) => t(`share.scope.${x}`)).join(' · ')} testid="share-card-scopes">
        <ScopeRows kind={sh.kind} scopes={sh.scopes} prefix="share-scope" onChange={(scopes) => void post(`${base}/scopes`, { scopes }).then(onChange)} />
      </Advanced>

      <Row title={t('share.invite')} desc={sh.invites.length ? t('share.invitesOpen', { n: sh.invites.length }) : t('share.inviteDesc')}>
        <span className="share-invite">
          {sh.invites.length > 0 && (
            <button className="btn" type="button" data-testid="share-invites-cancel" disabled={busy}
              onClick={() => confirm(t('share.invitesCancelAsk')) && void post(`${base}/cancel-invites`).then((r) => (r && setLink(null), onChange()))}>
              {t('share.invitesCancel')}
            </button>
          )}
          <SelectMenu<InviteTtl> value={ttl} options={ttlOptions} onChange={(v) => setTtl(v)} label={t('share.ttl')} testid="share-invite-ttl" align="right" width={180} />
          <button className="btn" type="button" data-testid="share-invite-btn" disabled={busy} onClick={() => void once('invite', invite)}>{t('share.inviteMake')}</button>
        </span>
      </Row>
      {link && <LinkBox link={link} testid="share-invite-link" project={sh.title} note={t('share.inviteNote', { time: time(link.expiresAt) })} />}
      {err && <p className="pop-error share-err" role="alert">{t(errorKey(err))}</p>}

      <div className="share-sub">
        <p className="share-sub-title">{t('share.people', { n: sh.people.length })}</p>
        {!sh.people.length ? (
          <p className="muted">{t('share.peopleEmpty')}</p>
        ) : (
          <ul className="share-people">
            {sh.people.map((p) => <PersonRow key={p.id} p={p} busy={busy} onRevoke={() => void post(`/api/shares/people/${enc(p.id)}/revoke`).then(onChange)} />)}
          </ul>
        )}
      </div>

      {sh.pending.length > 0 && (
        <div className="share-sub" data-testid="share-pending">
          <p className="share-sub-title">{t('share.pending', { n: sh.pending.length })}</p>
          <ul className="share-people">
            {sh.pending.map((r) => (
              <li key={r.id} className="share-held">
                <span className="share-held-text"><strong>{r.personName}</strong> · <span className="muted">{time(r.createdAt)}</span><br />{r.text}</span>
                <span className="share-held-acts">
                  <button className="btn" type="button" data-testid="share-pending-send" onClick={() => void resolveHeld(r.id, 'send').then(onChange)}>{t('common.send')}</button>
                  <button className="btn" type="button" data-testid="share-pending-dismiss" onClick={() => void resolveHeld(r.id, 'dismiss').then(onChange)}>{t('share.dismiss')}</button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <details className="share-audit" data-testid="share-audit" onToggle={(e) => e.currentTarget.open && audit === null && void loadAudit()}>
        <summary>{t('share.audit')}</summary>
        {audit === null ? <p className="muted">{t('common.loading')}</p> : !audit.length ? <p className="muted">{t('share.auditEmpty')}</p> : (
          <ol className="share-audit-list">
            {audit.map((a) => (
              <li key={a.id} data-testid="share-audit-row" data-action={a.action}>
                <span className="share-audit-time">{time(a.at)}</span>
                <span>{a.actor === 'owner' ? t('share.you') : a.actor}</span>
                <span className="muted">{t(`share.audit.${a.action}`)}{a.detail ? ` · ${a.detail}` : ''}</span>
              </li>
            ))}
          </ol>
        )}
      </details>
    </section>
  )
}

const PEER_KEY: Record<SharePersonView['peer'], Key> = { online: 'share.peer.online', offline: 'share.peer.offline', none: 'share.peer.none' }

function PersonRow({ p, busy, onRevoke }: { p: SharePersonView; busy: boolean; onRevoke(): void }) {
  const t = useT()
  const time = useTime()
  return (
    <li className="share-person" data-testid="share-person">
      <span className="share-avatar" aria-hidden="true">{p.name.slice(0, 1).toUpperCase()}</span>
      <span className="share-person-text">
        <span className="row-title dev-name">
          <span>{p.name}</span>
          <span className="badge" data-status={p.peer === 'online' ? 'ok' : p.peer === 'offline' ? 'needs_login' : undefined} data-testid="share-person-peer">
            {p.peer === 'offline' ? t('share.peerOffline', { name: p.name }) : t(PEER_KEY[p.peer])}
          </span>
        </span>
        <span className="row-desc">
          {p.devices.map((d) => `${d.name} · ${t('devices.lastSeen', { time: time(d.lastSeenAt) })}`).join(' — ') || t('share.noDevice')}
          {p.agentIds.length > 0 && ` · ${t('share.ais', { n: p.agentIds.length })}`}
        </span>
      </span>
      <button className="btn danger" type="button" data-testid="share-person-revoke" disabled={busy}
        onClick={() => confirm(t('share.removeAsk', { name: p.name })) && onRevoke()}>
        {t('share.remove')}
      </button>
    </li>
  )
}

/** This machine's AIs lent to other people's projects: paste the link their guest page gave, then it stays connected while both are on. */
function PeerLinks({ links, onChange }: { links: PeerLinkView[] | null; onChange(): void }) {
  const t = useT()
  const time = useTime()
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const add = async (e: FormEvent) => {
    e.preventDefault()
    if (!url.trim() || busy) return
    setBusy(true)
    setErr(null)
    const r = await postJson<{ id: string }>('/api/peer-links', { url: url.trim() })
    setBusy(false)
    if (r.body) {
      setUrl('')
      onChange()
    } else setErr(r.code ?? 'offline')
  }
  const act = async (id: string, what: 'connect' | 'remove') => {
    const r = await postJson(`/api/peer-links/${enc(id)}/${what}`, {})
    if (r.status !== 200) setErr(r.code ?? 'offline')
    onChange()
  }
  const errText = (code: string) => t(code === 'bad_link' ? 'share.err.badLink' : code === 'host_offline' ? 'share.err.hostOffline'
    : code === 'invalid_code' || code === 'expired_code' ? 'share.err.peerCode' : errorKey(code))
  return (
    <div className="card" data-testid="peer-links">
      <form className="row share-peer-form" onSubmit={add}>
        <div className="row-text">
          <div className="row-title">{t('share.peerAdd')}</div>
          <div className="row-desc">{t('share.peerAddDesc')}</div>
        </div>
        <span className="share-invite">
          <input className="set-text" data-testid="peer-link-input" value={url} placeholder={t('share.peerAddPh')} spellCheck={false}
            aria-label={t('share.peerAdd')} onChange={(e) => (setUrl(e.target.value), setErr(null))} />
          <button className="btn" type="submit" data-testid="peer-link-add" disabled={busy || !url.trim()}>{t('share.peerConnect')}</button>
        </span>
      </form>
      {err && <p className="pop-error share-err" role="alert">{errText(err)}</p>}
      {links?.map((l) => (
        <div className="row" key={l.id} data-testid="peer-link-row" data-state={l.state}>
          <div className="row-text">
            <div className="row-title dev-name">
              <span>{l.title || l.base}</span>
              <span className="badge" data-status={l.state === 'online' ? 'ok' : l.state === 'offline' ? 'needs_login' : undefined}>{t(`share.link.${l.state}`)}</span>
            </div>
            <div className="row-desc">{t('share.linkAs', { name: l.personName, base: l.base })} · {t('share.since', { time: time(l.createdAt) })}</div>
          </div>
          {l.state === 'offline' && <button className="btn" type="button" data-testid="peer-link-connect" onClick={() => void act(l.id, 'connect')}>{t('share.reconnect')}</button>}
          <button className="btn danger" type="button" data-testid="peer-link-remove" onClick={() => void act(l.id, 'remove')}>{t('share.remove')}</button>
        </div>
      ))}
      {links !== null && !links.length && <p className="muted dev-empty">{t('share.peerEmpty')}</p>}
    </div>
  )
}

// --- the guest's side ------------------------------------------------------------------------------------------------------

function joinErrorKey(code: string | null): Key {
  if (code === 'expired_code') return 'join.err.expired'
  if (code === 'used_code') return 'join.err.used'
  if (code === 'invalid_code') return 'join.err.invalid'
  if (code === 'bad_name') return 'join.err.name'
  if (code === 'rate_limited') return 'pair.err.rateLimited'
  return 'join.err.failed'
}

/** /join#<code>: the invite link. A name, then the app opens shut in the share. */
export function JoinPage() {
  const t = useT()
  const [code] = useState(() => location.hash.replace(/^#/, '').trim())
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<Key | null>(code ? null : 'join.noCode')
  useEffect(() => {
    if (location.hash) history.replaceState(null, '', location.pathname + location.search)
  }, [])
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!code || busy || !name.trim()) return
    setBusy(true)
    setErr(null)
    try {
      const r = await fetch('/api/share/join', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'X-OpenWizard': '1' },
        body: JSON.stringify({ code, name: name.trim(), deviceName: defaultDeviceName(navigator.userAgent) }) })
      if (r.ok) return location.assign('/')
      const body = (await r.json().catch(() => null)) as { error?: unknown } | null
      setErr(joinErrorKey(typeof body?.error === 'string' ? body.error : null))
    } catch {
      setErr('join.err.failed')
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="pair-page" data-testid="join-page">
      <div className="card pair-card">
        <div className="pair-brand"><WizardMark size={26} /><span>{BRAND.name}</span></div>
        <h1 className="pair-title">{t('join.title')}</h1>
        <p className="muted pair-desc">{t('join.desc')}</p>
        <form className="pair-form" onSubmit={submit}>
          <label className="field">
            <span className="row-title">{t('join.name')}</span>
            <input data-testid="join-name" autoFocus maxLength={GUEST_NAME_MAX} value={name} placeholder={t('join.namePh')} disabled={!code || busy}
              onChange={(e) => setName(e.target.value)} />
          </label>
          {err && <p className="pop-error" role="alert" data-testid="join-error">{t(err)}</p>}
          <button className="btn primary" type="submit" data-testid="join-submit" disabled={!code || busy || !name.trim()}>
            {t(busy ? 'pair.connecting' : 'join.enter')}
          </button>
        </form>
        {/* This page is the fallback for people without the app; with it, the same invite opens there. */}
        {code && (
          <a className="link-btn" data-testid="join-open-app" href={inviteAppLink(`${location.origin}${location.pathname.replace(/\/join\/?$/, '')}`, code)}>
            {t('join.openApp')}
          </a>
        )}
      </div>
    </main>
  )
}

/** /peer#<code> opened in a browser: the link belongs in the guest's own app, so say where to paste it. */
export function PeerPage() {
  const t = useT()
  const [url] = useState(() => location.href)
  return (
    <main className="pair-page" data-testid="peer-page">
      <div className="card pair-card">
        <div className="pair-brand"><WizardMark size={26} /><span>{BRAND.name}</span></div>
        <h1 className="pair-title">{t('share.peerAdd')}</h1>
        <p className="muted pair-desc">{t('share.peerPage')}</p>
        <LinkBox link={{ url, expiresAt: 0 }} testid="peer-page-link" note={t('share.peerCodeNote')} />
      </div>
    </main>
  )
}

/** On top of a guest's app: what was shared with them and what they may do, and the link that lends their own AIs to it. */
export function GuestBand() {
  const t = useT()
  const s = useEngineState()
  const g = s?.caller?.guest
  const envs = window.desktop?.envs
  if (!g) return null
  const peer = s?.sharing?.people.find((p) => p.personId === g.personId)?.peer
  return (
    <div className="bands">
      <div className="band share-guest-band" role="status" data-testid="guest-band">
        <UsersIcon size={14} />
        <span className="share-guest-text" title={g.scopes.map((sc) => t(`share.scope.${sc}`)).join(' · ')}>{t('share.guestBand', { title: g.title || t('chat.newTitle') })}</span>
        {peer === 'offline' && <span className="badge" data-testid="guest-peer">{t('share.peerOffline', { name: g.name })}</span>}
        {/* Lending their AIs is offered until it is done. The link carries this page's address: it helps only when the guest's own app can reach it. */}
        {(peer ?? 'none') === 'none' && <Pop className="btn band-btn" testid="guest-connect" label={t('share.guestConnect')} width={360} align="right" button={t('share.guestConnect')}>
          {() => g.via === 'relay' || onlyHere(location.href) ? <p className="muted" data-testid="guest-connect-hint">{t('share.guestLend')}</p> : <PeerCode />}
        </Pop>}
        {envs && <button type="button" className="btn band-btn" data-testid="guest-back" onClick={() => void envs.switch('local').catch(() => {})}>{t('share.guestBack')}</button>}
      </div>
    </div>
  )
}

function PeerCode() {
  const t = useT()
  const time = useTime()
  const [link, setLink] = useState<Link | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const make = async () => {
    const r = await postJson<Link>('/api/share/peer-code', {})
    if (r.body) setLink(r.body)
    else setErr(r.code ?? 'offline')
  }
  return (
    <div className="pop-form share-peer-pop" data-testid="guest-connect-pop">
      <p className="row-title">{t('share.guestConnect')}</p>
      <p className="muted">{t('share.guestConnectDesc')}</p>
      {link ? <LinkBox link={link} testid="guest-peer-link" note={t('share.peerCodeExpires', { time: time(link.expiresAt) })} /> : (
        <button className="btn primary" type="button" data-testid="guest-peer-make" onClick={() => void make()}>{t('share.inviteMake')}</button>
      )}
      {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}
    </div>
  )
}
