// Settings → Servidor → Aparelhos: pair the owner's own devices (owner link) and list them with last seen and revoke.
// People are never paired to the whole app: they are invited to one project (Configurações → Compartilhamento).
import { useCallback, useEffect, useState } from 'react'
import type { DeviceView } from '../../shared/views.js'
import { getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { Row } from './Settings.js'
import { onlyHere } from './Sharing.js'
import { errorKey, useTime } from './status.js'
import { useEngineState } from './store.js'

type PairingLink = { url: string; expiresAt: number }

export function Devices() {
  const t = useT()
  const time = useTime()
  const [list, setList] = useState<DeviceView[] | null>(null)
  const [link, setLink] = useState<PairingLink | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState<'owner' | 'revoke' | null>(null)
  const [err, setErr] = useState<string | null>(null)

  // The desktop app answers on this computer alone; a server with a public address says so (mode host).
  const mode = useEngineState()?.sharing?.mode
  const local = onlyHere(location.href) && mode !== 'host'

  const load = useCallback(async () => {
    const r = await getJson<{ devices: DeviceView[] }>('/api/devices')
    if (r.body) {
      setList(r.body.devices)
      setErr(null)
    } else if (r.status) {
      setErr(String(r.status))
    } else {
      setErr('offline')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const generate = async () => {
    if (busy) return
    setBusy('owner')
    setErr(null)
    setCopied(false)
    const r = await postJson<PairingLink>('/api/devices/pairing', { role: 'owner' })
    setBusy(null)
    if (r.body) setLink(r.body)
    else setErr(r.code ?? 'offline')
  }

  const copyText = (text: string) => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      },
      () => {},
    )
  }

  const revoke = async (d: DeviceView) => {
    if (!confirm(t(d.current ? 'devices.revokeSelfAsk' : 'devices.revokeAsk', { name: d.name }))) return
    setBusy('revoke')
    setErr(null)
    const r = await postJson<{ ok: boolean }>('/api/devices/revoke', { id: d.id })
    setBusy(null)
    if (!r.body) {
      setErr(r.code ?? 'offline')
      return
    }
    if (d.current) {
      location.reload()
      return
    }
    await load()
  }

  const owners = (list ?? []).filter((d) => d.role === 'owner')

  return (
    <>
      <div className="card">
        <Row title={t('team.invite')} desc={t('team.inviteDesc')}>
          <a className="btn primary" data-testid="team-invite-btn" href="#/configuracoes/compartilhar">{t('team.inviteGo')}</a>
        </Row>
        {local ? (
          <Row title={t('team.pairOwn')} desc={t('team.pairLocal')}>
            {window.desktop?.envs?.pair && <a className="btn" data-testid="devices-servers" href="#/configuracoes/servidores">{t('sp.page.servidores')}</a>}
          </Row>
        ) : <Row title={t('team.pairOwn')} desc={t('team.pairOwnDesc')}>
          <button
            className="btn"
            type="button"
            data-testid="devices-pair-btn"
            disabled={busy !== null}
            onClick={() => void generate()}
          >
            {t(busy === 'owner' ? 'devices.generating' : 'devices.generate')}
          </button>
        </Row>}
        {link && (
          <div className="dev-link-box" data-testid="devices-pair-link">
            <div className="dev-link-row">
              <code className="dev-link-url" title={link.url}>{link.url}</code>
              <button
                className="btn"
                type="button"
                data-testid="devices-pair-copy"
                onClick={() => copyText(link.url)}
                aria-live="polite"
              >
                {t(copied ? 'common.copied' : 'common.copy')}
              </button>
            </div>
            <p className="muted">{t('devices.expiresAt', { time: time(link.expiresAt) })}</p>
          </div>
        )}
      </div>

      {err && <p className="pop-error dev-err" role="alert">{t(errorKey(err))}</p>}

      <div data-testid="devices-list">
        <h3 className="group-title">{t('team.owners')}</h3>
        <div className="card" data-testid="devices-owners">
          {list === null ? (
            <p className="muted dev-empty">{t('common.loading')}</p>
          ) : !owners.length ? (
            <p className="muted dev-empty">{t('team.ownersEmpty')}</p>
          ) : (
            owners.map((d) => (
              <div className="row dev-row" key={d.id} data-testid="device-row">
                <div className="row-text">
                  <div className="row-title dev-name">
                    <span>{d.name}</span>
                    {d.current && <span className="badge" data-status="ok">{t('devices.thisDevice')}</span>}
                  </div>
                  <div className="row-desc">
                    {t('devices.lastSeen', { time: time(d.lastSeenAt) })} · {t('devices.created', { time: time(d.createdAt) })}
                  </div>
                </div>
                <button
                  className="btn danger"
                  type="button"
                  data-testid={`device-revoke-${d.id}`}
                  disabled={busy !== null}
                  onClick={() => void revoke(d)}
                >
                  {t('devices.revoke')}
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </>
  )
}
