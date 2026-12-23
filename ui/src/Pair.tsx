// Remote pairing screen (/pair#<code>) and full-page unpaired notice when a remote browser gets 401.
import { useEffect, useState, type FormEvent } from 'react'
import { BRAND } from '../../shared/brand.js'
import type { Key } from '../../shared/i18n/index.js'
import { useT } from './i18n.js'
import { WizardMark } from './icons.js'

export function defaultDeviceName(ua: string): string {
  const browser =
    /Edg\//i.test(ua) ? 'Edge'
    : /OPR\//i.test(ua) ? 'Opera'
    : /Firefox\//i.test(ua) ? 'Firefox'
    : /CriOS\/|Chrome\//i.test(ua) ? 'Chrome'
    : /Safari\//i.test(ua) ? 'Safari'
    : 'Navegador'
  const os =
    /iPhone/i.test(ua) ? 'iPhone'
    : /iPad/i.test(ua) ? 'iPad'
    : /Android/i.test(ua) ? 'Android'
    : /Windows/i.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/i.test(ua) ? 'macOS'
    : /Linux/i.test(ua) ? 'Linux'
    : ''
  return os ? `${browser} · ${os}` : browser
}

function pairErrorKey(code: string | null): Key {
  if (code === 'expired_code') return 'pair.err.expired'
  if (code === 'used_code') return 'pair.err.used'
  if (code === 'invalid_code') return 'pair.err.invalid'
  if (code === 'rate_limited') return 'pair.err.rateLimited'
  return 'pair.err.failed'
}

export function PairPage() {
  const t = useT()
  const [code] = useState(() => location.hash.replace(/^#/, '').trim())
  const [name, setName] = useState(() => defaultDeviceName(navigator.userAgent))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<Key | null>(code ? null : 'pair.noCode')

  useEffect(() => {
    if (location.hash) history.replaceState(null, '', location.pathname + location.search)
  }, [])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!code || busy) return
    setBusy(true)
    setErr(null)
    try {
      const r = await fetch('/api/pair/redeem', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'X-OpenWizard': '1' },
        body: JSON.stringify({ code, deviceName: name.trim() }),
      })
      if (r.ok) {
        location.assign('/')
        return
      }
      const body = (await r.json().catch(() => null)) as { error?: unknown } | null
      setErr(pairErrorKey(typeof body?.error === 'string' ? body.error : null))
    } catch {
      setErr('pair.err.failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="pair-page" data-testid="pair-page">
      <div className="card pair-card">
        <div className="pair-brand">
          <WizardMark size={26} />
          <span>{BRAND.name}</span>
        </div>
        <h1 className="pair-title">{t('pair.title')}</h1>
        <p className="muted pair-desc">{t('pair.desc')}</p>
        <form className="pair-form" onSubmit={submit}>
          <label className="field">
            <span className="row-title">{t('pair.deviceName')}</span>
            <input
              data-testid="pair-name"
              autoFocus
              maxLength={80}
              value={name}
              placeholder={t('pair.deviceNamePh')}
              disabled={!code || busy}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {err && <p className="pop-error" role="alert" data-testid="pair-error">{t(err)}</p>}
          <button className="btn primary" type="submit" data-testid="pair-submit" disabled={!code || busy}>
            {t(busy ? 'pair.connecting' : 'pair.connect')}
          </button>
          {window.desktop?.envs && (
            <button
              className="btn"
              type="button"
              data-testid="pair-back-local"
              disabled={busy}
              onClick={() => void window.desktop?.envs?.switch('local')}
            >
              {t('env.backToLocal')}
            </button>
          )}
        </form>
      </div>
    </main>
  )
}

const GUEST = 'openwizard.guest'
/** This page belongs to a guest: when it is shut out, the share ended (a new pairing link would be the wrong advice). */
export const noteGuest = (on: boolean): void => {
  try {
    if (on) localStorage.setItem(GUEST, '1')
    else localStorage.removeItem(GUEST)
  } catch {
    // storage blocked: the general text
  }
}
const wasGuest = (): boolean => {
  try {
    return localStorage.getItem(GUEST) === '1'
  } catch {
    return false
  }
}

export function UnpairedPage() {
  const t = useT()
  return (
    <main className="pair-page" data-testid="unpaired-page">
      <div className="card pair-card">
        <div className="pair-brand">
          <WizardMark size={26} />
          <span>{BRAND.name}</span>
        </div>
        <p className="pair-unpaired" role="alert" data-testid="unpaired-msg">{t(wasGuest() ? 'share.ended' : 'pair.unpaired')}</p>
        {window.desktop?.envs && (
          <button
            className="btn"
            type="button"
            data-testid="unpaired-back-local"
            onClick={() => void window.desktop?.envs?.switch('local')}
          >
            {t('env.backToLocal')}
          </button>
        )}
      </div>
    </main>
  )
}
