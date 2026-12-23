// Settings → Navegador → Navegação: the browser profiles (each keeps its own cookies and sign-ins). The default profile is
// always there; the private one lives only in the panel's tab menu. Rename, use as default, clear data, remove.
import { useState } from 'react'
import { parseAllowedBrowserSites, removeAllowedBrowserSite, serializeAllowedBrowserSites } from '../../shared/browserControl.js'
import { browserPartition, freeProfileName, parseProfiles, PROFILE_MAX, PROFILE_NAME_MAX, type BrowserProfile } from '../../shared/browserPrefs.js'
import { useT } from './i18n.js'
import { setExtra, setSetting, useExtra, useSetting } from './settingsStore.js'
import { toast } from './store.js'

const desktop = typeof window !== 'undefined' && !!window.desktop?.browserClear
const newId = () => `p${Math.random().toString(36).slice(2, 10)}`

export function BrowserProfiles() {
  const t = useT()
  const profiles = useExtra('browserProfiles', parseProfiles)
  const current = String(useSetting('browserDefaultProfileId')).trim().toLowerCase() || 'default'
  const [removing, setRemoving] = useState<string | null>(null)
  const save = (next: BrowserProfile[]) => setExtra('browserProfiles', next, parseProfiles)
  const add = () => profiles.length < PROFILE_MAX && save([...profiles, { id: newId(), name: freeProfileName(t('sp.prof.newName'), ['Default', t('sp.prof.default'), ...profiles.map((p) => p.name)]) }])
  const rename = (id: string, raw: string) => {
    const name = raw.trim().slice(0, PROFILE_NAME_MAX)
    if (name) save(profiles.map((p) => (p.id === id ? { ...p, name } : p)))
  }
  const clear = async (p: { id: string; name: string }) =>
    toast({ key: (await window.desktop?.browserClear?.(browserPartition(p.id), 'all')) ? 'sp.prof.cleared' : 'sp.prof.clearFailed', vars: { name: p.name } })
  const remove = async (p: BrowserProfile) => {
    if (desktop && !(await window.desktop?.browserClear?.(browserPartition(p.id), 'all'))) return toast({ key: 'sp.prof.clearFailed', vars: { name: p.name } })
    save(profiles.filter((x) => x.id !== p.id))
    if (current === p.id) void setSetting('browserDefaultProfileId', undefined)
    setRemoving(null)
  }
  const all = [{ id: 'default', name: t('sp.prof.default') }, ...profiles]
  return (
    <div className="row" data-testid="browser-profiles">
      <div className="row-text">
        <div className="row-title">{t('sp.prof.builtin')}</div>
        <div className="row-desc">{t('sp.prof.desc')}{desktop ? '' : ` ${t('sp.prof.desktopOnly')}`}</div>
        <div className="prof-list">
          {all.map((p, i) => (
            <div key={p.id} className="prof-item" data-testid="browser-profile">
              {i === 0 ? <span className="prof-name">{p.name}</span>
                : <input className="set-text prof-name" defaultValue={p.name} maxLength={PROFILE_NAME_MAX} aria-label={t('sp.prof.rename', { name: p.name })} spellCheck={false}
                    onBlur={(e) => rename(p.id, e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />}
              {current === p.id ? <span className="set-chip">{t('sp.prof.default')}</span>
                : <button type="button" className="btn" onClick={() => void setSetting('browserDefaultProfileId', p.id)}>{t('sp.prof.setDefault')}</button>}
              <button type="button" className="btn" disabled={!desktop} onClick={() => void clear(p)}>{t('sp.prof.clear')}</button>
              {i > 0 && (removing === p.id
                ? <button type="button" className="btn danger" data-testid="browser-profile-remove-confirm" onClick={() => void remove(p)} onBlur={() => setRemoving(null)}>{t('sp.prof.removeConfirm')}</button>
                : <button type="button" className="btn" data-testid="browser-profile-remove" onClick={() => setRemoving(p.id)}>{t('sp.prof.remove')}</button>)}
            </div>
          ))}
        </div>
      </div>
      <button type="button" className="btn" data-testid="browser-profile-add" disabled={profiles.length >= PROFILE_MAX} title={profiles.length >= PROFILE_MAX ? t('sp.prof.limit') : undefined} onClick={add}>{t('sp.prof.add')}</button>
    </div>
  )
}

export function BrowserAllowedSites() {
  const t = useT()
  const raw = useSetting('browserAllowedSites')
  const sites = parseAllowedBrowserSites(raw)
  const revoke = (site: string) => {
    const next = removeAllowedBrowserSite(sites, site)
    void setSetting('browserAllowedSites', serializeAllowedBrowserSites(next))
  }
  // The row's title and text come from its setting; this is only its control.
  return sites.length > 0 ? (
    <div className="prof-list" data-testid="browser-allowed-sites">
      {sites.map((site) => (
        <div key={site} className="prof-item" data-testid="browser-allowed-site">
          <span className="prof-name">{site}</span>
          <button type="button" className="btn" data-testid="browser-allowed-site-revoke" onClick={() => revoke(site)}>
            {t('br.allowedSites.revoke')}
          </button>
        </div>
      ))}
    </div>
  ) : (
    <span className="muted" data-testid="browser-allowed-sites">{t('br.allowedSites.empty')}</span>
  )
}
