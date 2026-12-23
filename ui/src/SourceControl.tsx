// Configurações → IA → Conectores → Código-fonte: which code hosts are connected. GitHub's sign-in is the `gh` CLI's (read here, signed in
// by the GitHub connector below or the terminal); GitLab signs in here with a personal access token (any host, self-hosted too) that goes
// straight to `glab auth login --stdin`: it is never stored by the app and never read back.
import { useEffect, useState, type FormEvent } from 'react'
import { BRANDS } from './brandIcons.js'
import { getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { toast } from './store.js'

type Host = { host: string; account: string | null }
type Services = { github: 'missing' | 'no_login' | 'ok'; gitlab: { state: 'missing' | 'no_login' | 'ok'; hosts: Host[] } }
const GH_URL = 'https://cli.github.com'
const GLAB_URL = 'https://gitlab.com/gitlab-org/cli'

/** The service's logo: the simple-icons path in its colour (the page's own tile, small). */
export function ServiceMark({ service, size = 16 }: { service: 'github' | 'gitlab'; size?: number }) {
  const b = BRANDS[service]
  return <svg width={size} height={size} viewBox="0 0 24 24" role="img" aria-label={service === 'github' ? 'GitHub' : 'GitLab'}><path d={b.d} fill={b.dark ? 'currentColor' : b.hex} /></svg>
}

export function SourceControlSection({ onConnectGithub }: { onConnectGithub?: () => void }) {
  const t = useT()
  const [svc, setSvc] = useState<Services | null>(null)
  const [host, setHost] = useState('gitlab.com')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  useEffect(() => {
    let live = true
    void getJson<Services>('/api/pulls/services').then((r) => live && setSvc(r.body))
    return () => void (live = false)
  }, [])
  if (!svc) return null
  const hosts = svc.gitlab.hosts
  const showForm = svc.gitlab.state !== 'missing' && (hosts.length === 0 || adding)
  const signIn = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    const r = await postJson<Services['gitlab']>('/api/gitlab/login', { host, token })
    setBusy(false)
    if (!r.body) return setErr(t(r.code === 'bad_token' ? 'conn.scm.badToken' : 'conn.scm.failed'))
    setToken('')
    setAdding(false)
    setSvc({ ...svc, gitlab: r.body })
    toast({ text: t('conn.scm.signedIn', { host: host.trim().toLowerCase() }) })
  }
  const signOut = async (h: string) => {
    setBusy(true)
    const r = await postJson<Services['gitlab']>('/api/gitlab/logout', { host: h })
    setBusy(false)
    if (r.body) {
      setSvc({ ...svc, gitlab: r.body })
      toast({ text: t('conn.scm.signedOut', { host: h }) })
    }
  }
  const dot = (on: boolean) => <span className="conn-dot" data-off={on ? undefined : ''} aria-hidden="true" />
  return (
    <section className="conn-sec conn-sec-scm" aria-label={t('conn.scm.title')} data-testid="source-control">
      <h3 className="conn-sec-title">{t('conn.scm.title')}</h3>
      <p className="muted conn-scm-desc">{t('conn.scm.desc')}</p>
      <div className="conn-saved-list">
        <div className="conn-item" data-testid="scm-github">
          <ServiceMark service="github" size={20} />
          <div className="conn-item-main">
            <div className="conn-item-top"><span className="conn-item-name">GitHub</span></div>
            <span className="muted conn-scm-line">{svc.github === 'ok' ? t('conn.scm.connected') : t(svc.github === 'missing' ? 'conn.scm.ghMissing' : 'conn.scm.ghOff')}</span>
          </div>
          <div className="conn-item-actions">
            {svc.github === 'ok' ? (
              <span className="conn-connected-inline">{dot(true)}{t('conn.scm.connected')}</span>
            ) : svc.github === 'missing' ? (
              <a className="btn conn-small-btn conn-ext-link" href={GH_URL} target="_blank" rel="noopener noreferrer">{t('conn.cliInstallLink')}</a>
            ) : onConnectGithub ? (
              <button type="button" className="btn conn-small-btn" onClick={onConnectGithub}>{t('conn.connect')}</button>
            ) : null}
          </div>
        </div>
        <div className="conn-item conn-scm-gitlab" data-testid="scm-gitlab">
          <ServiceMark service="gitlab" size={20} />
          <div className="conn-item-main">
            <div className="conn-item-top"><span className="conn-item-name">GitLab</span></div>
            {hosts.map((h) => (
              <span key={h.host} className="conn-scm-host" data-testid="scm-gitlab-host">
                <span className="conn-connected-inline">{dot(true)}{h.host}{h.account ? ` · ${t('conn.scm.connectedAs', { account: h.account })}` : ''}</span>
                <button type="button" className="link-btn" disabled={busy} onClick={() => void signOut(h.host)}>{t('conn.scm.signOut')}</button>
              </span>
            ))}
            {svc.gitlab.state === 'missing' && (
              <span className="muted conn-scm-line">{t('conn.scm.glMissing')}</span>
            )}
            {svc.gitlab.state === 'no_login' && <span className="muted conn-scm-line">{t('conn.scm.glOff')}</span>}
            {showForm && (
              <form className="conn-scm-form" onSubmit={(e) => void signIn(e)}>
                <input className="conn-input" value={host} spellCheck={false} placeholder={t('conn.scm.hostPh')} aria-label={t('conn.scm.host')} data-testid="scm-gitlab-host-input" onChange={(e) => setHost(e.target.value)} />
                <input className="conn-input conn-mono" type="password" autoComplete="off" value={token} placeholder="glpat-…" aria-label={t('conn.scm.token')} data-testid="scm-gitlab-token" onChange={(e) => setToken(e.target.value)} />
                <button type="submit" className="btn primary" data-testid="scm-gitlab-signin" disabled={busy || !host.trim() || token.trim().length < 8}>{busy ? t('conn.scm.signingIn') : t('conn.scm.signIn')}</button>
                <span className="muted conn-scm-line">{t('conn.scm.tokenHelp')}</span>
                {err && <span className="pop-error" role="alert">{err}</span>}
              </form>
            )}
          </div>
          <div className="conn-item-actions">
            {svc.gitlab.state === 'ok' && !adding && (
              <button type="button" className="btn conn-small-btn" onClick={() => (setHost(''), setAdding(true))}>{t('conn.scm.addHost')}</button>
            )}
            {svc.gitlab.state === 'missing' && (
              <a className="btn conn-small-btn conn-ext-link" href={GLAB_URL} target="_blank" rel="noopener noreferrer">{t('conn.scm.glInstall')}</a>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
