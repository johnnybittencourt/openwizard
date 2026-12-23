// Settings → Servidor → Servidores: this app's OpenWizard servers (a VPS, an always-on computer). The guide says
// how to start one; the link or the short code it prints adds it here, paired by the desktop shell. Each one is an environment of the
// switcher in the sidebar. Status: one look when the page opens or after a change, never polled.
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { isShortCode, serverPairLink } from '../../shared/serverPair.js'
import { EmptyState } from './EmptyState.js'
import { guideUrl } from './EnvSwitcher.js'
import { useT } from './i18n.js'
import { PlusIcon, ServerIcon } from './icons.js'
import { usePrefs, type Env, type EnvStatus } from './prefs.js'
import { Row, SettingsIntro } from './Settings.js'

const ERRORS = ['need_address', 'invalid_link', 'invalid_pair_path', 'invalid_code', 'expired_code', 'used_code', 'rate_limited', 'unreachable'] as const
const errKey = (code: string | undefined): Key => {
  const known = ERRORS.find((c) => c === code)
  return known ? `env.err.${known}` : 'env.err.failed'
}
const BADGE: Record<EnvStatus | 'checking', string | undefined> = { online: 'ok', unpaired: 'needs_login', offline: undefined, checking: undefined }

export function Servers() {
  const t = useT()
  const { lang } = usePrefs()
  const api = window.desktop?.envs
  const [items, setItems] = useState<Env[] | null>(null)
  const [status, setStatus] = useState<Record<string, EnvStatus | 'checking'>>({})
  const [adding, setAdding] = useState(false)
  const [input, setInput] = useState('')
  const [address, setAddress] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<Key | null>(null)

  const load = useCallback(async () => {
    const list = await api?.list().catch(() => null)
    const own = (list?.items ?? []).filter((e) => !e.shared) // shares joined from this app live in Compartilhar
    setItems(own)
    if (!api?.status) return
    setStatus(Object.fromEntries(own.map((e) => [e.id, 'checking' as const])))
    for (const e of own) {
      const set = (s: EnvStatus) => setStatus((m) => ({ ...m, [e.id]: s }))
      void api.status(e.id).then((s) => set(s ?? 'offline'), () => set('offline'))
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  const close = () => {
    setAdding(false)
    setInput('')
    setAddress('')
    setName('')
    setErr(null)
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !api?.pair) return
    const p = serverPairLink(input, address)
    if (!p.ok) {
      setErr(errKey(p.error))
      return
    }
    setBusy(true)
    setErr(null)
    const r = await api.pair(p.link, name.trim() || undefined).catch(() => null)
    setBusy(false)
    if (!r?.ok) {
      setErr(errKey(r?.error))
      return
    }
    close()
    await load()
  }

  const remove = async (env: Env) => {
    if (!api?.remove || !confirm(t('env.removeAsk', { name: env.name }))) return
    await api.remove(env.id).catch(() => null)
    await load()
  }

  const withCode = isShortCode(input)

  // As in production: what an environment is, then the list with "Adicionar ambiente" in its heading and an empty card when
  // there is none. (Production's "Este app → Ambiente local" switch is left out: this app always runs its agents here.)
  return (
    <>
      <SettingsIntro what={t('sp.env.intro')} how={t('sp.env.how')} testid="servers-intro" />
      <p className="muted env-guide">
        <a className="link-btn" href={guideUrl(lang)} target="_blank" rel="noreferrer" data-testid="servers-guide">{t('env.guideLink')}</a>
      </p>

      <div className="set-sec-head">
        <h3 className="group-title">{t('sp.page.servidores')}</h3>
        <button className="btn set-sec-btn" type="button" data-testid="servers-add-open" disabled={!api?.pair || adding} onClick={() => setAdding(true)}>
          <PlusIcon size={13} />{t('sp.env.add')}
        </button>
      </div>
      <div className="card" data-testid="servers-list">
        {adding && (
          <form className="dev-link-box srv-form" data-testid="servers-add-form" aria-busy={busy || undefined} onSubmit={(e) => void submit(e)}>
            <p className="row-desc">{t('env.addDesc')}</p>
            <label className="field">
              <span className="row-title">{t('env.codeLabel')}</span>
              <input data-testid="servers-add-input" autoFocus spellCheck={false} autoComplete="off" value={input} placeholder={t('env.codePh')}
                disabled={busy} onChange={(e) => (setInput(e.target.value), setErr(null))} />
            </label>
            {withCode && (
              <label className="field">
                <span className="row-title">{t('env.addressLabel')}</span>
                <input data-testid="servers-add-address" spellCheck={false} autoComplete="off" value={address} placeholder={t('env.addressPh')}
                  disabled={busy} onChange={(e) => (setAddress(e.target.value), setErr(null))} />
              </label>
            )}
            <label className="field">
              <span className="row-title">{t('env.nameLabel')}</span>
              <input data-testid="servers-add-name" maxLength={80} value={name} placeholder={t('env.namePh')} disabled={busy}
                onChange={(e) => setName(e.target.value)} />
            </label>
            {err && <p className="pop-error" role="alert" data-testid="servers-add-error">{t(err)}</p>}
            <div className="srv-actions">
              <button type="submit" className="btn primary" data-testid="servers-add-submit" disabled={busy || !input.trim() || (withCode && !address.trim())}>
                {t(busy ? 'env.pairing' : 'env.add')}
              </button>
              <button type="button" className="btn" disabled={busy} onClick={close}>{t('common.cancel')}</button>
            </div>
          </form>
        )}
        {items === null ? (
          <p className="muted dev-empty">{t('common.loading')}</p>
        ) : !items.length ? (
          !adding && <EmptyState bare icon={<ServerIcon size={18} />} title={t('sp.env.empty')} hint={t('sp.env.emptyHint')} testid="servers-empty" />
        ) : (
          items.map((env) => {
            const s = status[env.id]
            return (
              <div className="row dev-row" key={env.id} data-testid="server-row">
                <div className="row-text">
                  <div className="row-title dev-name">
                    <span>{env.name}</span>
                    {s && <span className="badge" data-status={BADGE[s]} data-testid={`server-status-${env.id}`}>{t(`env.status.${s}`)}</span>}
                  </div>
                  <div className="row-desc">{env.origin.replace(/^https?:\/\//, '')}</div>
                </div>
                <div className="srv-actions">
                  <button className="btn" type="button" data-testid={`server-open-${env.id}`} onClick={() => void api?.switch(env.id).catch(() => null)}>
                    {t('env.open')}
                  </button>
                  <button className="btn danger" type="button" data-testid={`server-remove-${env.id}`} onClick={() => void remove(env)}>
                    {t('env.remove')}
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>
    </>
  )
}
